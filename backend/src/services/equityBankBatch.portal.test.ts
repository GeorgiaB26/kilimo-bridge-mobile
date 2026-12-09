/**
 * Bank (non-wallet) batches in the Uganda portal flow: selection, building and rebuilding. (The send-time
 * gate is tested in the SFTP service's own bank test file.)
 *
 * Real SQL against PGlite: the real migrations 018, 020 and 021 (payee accounts and the
 * wallet-vs-bank CHECK on bank_transactions), the portal tables with the columns Lovable added,
 * and real AES-GCM payee ciphertext. The SFTP client is a fake. Nothing here touches a real
 * database, key or bank.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import * as openpgp from 'openpgp';
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import {
  buildUgandaBankBatches,
  buildUgandaPortalAndBankBatches,
} from './equityBankBatchService';
import { BANK_PAYMENTS_ENABLED_SQL, isBankPaymentsEnabled } from './equityBankGate';
import { UGANDA_BANK_CANDIDATES_SQL } from './equityBankPlanner';
import { buildUgandaPortalBatches, rebuildBatchFile, type BuiltUgandaBatch } from './equityBatchService';
import { decryptPayeeAccountForFileBuild } from './payeeBankAccountService';
import {
  addBankSchema,
  createPortalTestDb,
  resetBankTestDb,
  seedPayeeAccount,
  setBankPaymentsEnabled,
  type SeededPayee,
} from './equityPortalTestDb';

const NOW = new Date('2026-11-23T09:15:30Z');
const ACCOUNT_KEY = 'unit-test-bank-account-encryption-key-0123456789';

const BASE_ENV: Record<string, string> = {
  DATABASE_URL: 'postgres://stub:stub@127.0.0.1:1/stub',
  EQUITY_SFTP_CUSTOMER_ID: '56010646936',
  EQUITY_UG_DEBIT_ACCOUNT: '1003200930075',
  EQUITY_UG_DEBIT_ACCOUNT_USD: '2003200930075',
  EQUITY_UG_BANK_PURPOSE_CODE_EFT: '58',
  EQUITY_UG_BANK_PURPOSE_CODE_RTGS: 'SUPP',
  EQUITY_UG_BANK_PURPOSE_CODE_SWIFT: 'SUPP',
  EQUITY_UG_BANK_PURPOSE_DESCRIPTION_SWIFT: 'FARM PRODUCE',
  EQUITY_AUTO_SEND_MAX_TOTAL: '1000000000000',
  EQUITY_AUTO_SEND_MAX_TOTAL_USD: '1000000',
  BANK_ACCOUNT_ENCRYPTION_KEY: ACCOUNT_KEY,
};

let db: PGlite;
let tmpDir: string;
let privateKey: openpgp.PrivateKey;
let executed: string[] = [];
const originalConnect = Pool.prototype.connect;
const originalQuery = Pool.prototype.query;
const savedEnv = { ...process.env };

before(async () => {
  db = await createPortalTestDb();
  await addBankSchema(db);
  const record = (text: string) => void executed.push(text);
  (Pool.prototype as unknown as { connect: unknown }).connect = async function () {
    return {
      query: async (text: string, params?: unknown[]) => {
        record(text);
        return db.query(text, params);
      },
      release: () => undefined,
    };
  };
  (Pool.prototype as unknown as { query: unknown }).query = async function (text: string, params?: unknown[]) {
    record(text);
    return db.query(text, params);
  };
  const generated = await openpgp.generateKey({
    type: 'ecc',
    curve: 'ed25519Legacy',
    userIDs: [{ name: 'Equity Test', email: 'equity@example.test' }],
    format: 'object',
  });
  privateKey = generated.privateKey;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'equity-bank-test-'));
  const keyPath = path.join(tmpDir, 'equity-public.asc');
  fs.writeFileSync(keyPath, generated.publicKey.armor());
  BASE_ENV.EQUITY_BANK_PUBLIC_KEY_PATH = keyPath;
});

after(async () => {
  (Pool.prototype as unknown as { connect: unknown }).connect = originalConnect;
  (Pool.prototype as unknown as { query: unknown }).query = originalQuery;
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  await db.close();
});

beforeEach(async () => {
  await resetBankTestDb(db);
  await setBankPaymentsEnabled(db, true);
  executed = [];
  for (const k of Object.keys(process.env)) {
    if (/^EQUITY_(UG_|AUTO_SEND_MAX|SFTP_FILENAME|SFTP_TEMPLATE)/.test(k)) delete process.env[k];
  }
  Object.assign(process.env, BASE_ENV);
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type LineSpec = {
  amount?: string | number | null;
  ref?: string | null;
  method?: string | null;
  rail?: string | null;
  currency?: string;
  payee?: Parameters<typeof seedPayeeAccount>[1] | 'none';
};

type SeededLine = { id: string; ref: string | null; payee: SeededPayee | null };

let seq = 0;

async function seedBankBatch(
  opts: {
    rail?: string | null;
    currency?: string;
    method?: string | null;
    released?: boolean;
    lines?: LineSpec[];
  } = {}
): Promise<{ portalBatchId: string; lines: SeededLine[] }> {
  const n = ++seq;
  const rail = opts.rail === undefined ? 'eft' : opts.rail;
  const currency = opts.currency ?? 'UGX';
  const portalBatchId = uuidv4();
  await db.query(
    `INSERT INTO payment_batches (id, batch_ref, status, country, currency, released_by, released_at, payment_method, payment_rail)
     VALUES ($1, $2, 'approved', 'Uganda', $3, $4, $5, $6, $7)`,
    [
      portalBatchId,
      `PB-B-${n}`,
      currency,
      uuidv4(),
      opts.released === false ? null : new Date('2026-11-10T08:00:00Z'),
      opts.method === undefined ? 'bank' : opts.method,
      rail,
    ]
  );
  const specs = opts.lines ?? [{}];
  const lines: SeededLine[] = [];
  for (const [i, spec] of specs.entries()) {
    const lineCurrency = spec.currency ?? currency;
    let payee: SeededPayee | null = null;
    if (spec.payee !== 'none') {
      const lineRail = spec.rail === undefined ? rail : spec.rail;
      payee = await seedPayeeAccount(db, {
        currency: lineCurrency,
        bankCode: lineRail === 'swift' || lineRail === 'within_bank' ? null : '0401',
        swiftBic: lineRail === 'swift' ? 'CITITZTZXXX' : null,
        ...(spec.payee ?? {}),
      });
    }
    const ref = spec.ref === undefined ? `PB-UG-${lineCurrency}-20261110-${String(n).padStart(3, '0')}-${String(i + 1).padStart(3, '0')}` : spec.ref;
    const id = uuidv4();
    await db.query(
      `INSERT INTO payment_lines
         (id, batch_id, farmer_id, amount, currency, country, stage, bank_reference,
          payment_method, payment_rail, payee_bank_account_id)
       VALUES ($1, $2, $3, $4, $5, 'Uganda', 'payment_approved', $6, $7, $8, $9)`,
      [
        id,
        portalBatchId,
        payee?.farmerId ?? null,
        spec.amount === undefined ? '25000.00' : spec.amount,
        lineCurrency,
        ref,
        spec.method === undefined ? 'bank' : spec.method,
        spec.rail === undefined ? rail : spec.rail,
        payee?.id ?? null,
      ]
    );
    lines.push({ id, ref, payee });
  }
  return { portalBatchId, lines };
}

async function seedWalletBatch(lines = 2): Promise<{ portalBatchId: string; lineIds: string[] }> {
  const n = ++seq;
  const portalBatchId = uuidv4();
  await db.query(
    `INSERT INTO payment_batches (id, batch_ref, status, country, currency, released_by, released_at, payment_method)
     VALUES ($1, $2, 'approved', 'Uganda', 'UGX', $3, '2026-11-10T07:00:00Z', 'wallet')`,
    [portalBatchId, `PB-W-${n}`, uuidv4()]
  );
  const lineIds: string[] = [];
  for (let i = 0; i < lines; i++) {
    const farmerId = uuidv4();
    await db.query(
      `INSERT INTO farmers (farmer_id, name, phone_number, country) VALUES ($1, $2, $3, 'Uganda')`,
      [farmerId, `Wallet Farmer${n}${i}`, `0751${String(n * 10 + i).padStart(6, '0')}`]
    );
    const id = uuidv4();
    await db.query(
      `INSERT INTO payment_lines (id, batch_id, farmer_id, farmer_name, amount, currency, country, stage, payment_method)
       VALUES ($1, $2, $3, 'x', '10000', 'UGX', 'Uganda', 'payment_approved', 'wallet')`,
      [id, portalBatchId, farmerId]
    );
    lineIds.push(id);
  }
  return { portalBatchId, lineIds };
}

async function rows<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await db.query<T>(sql, params)).rows;
}

async function count(table: string): Promise<number> {
  return (await rows<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${table}`))[0].n;
}

async function snapshot(table: string): Promise<string> {
  return JSON.stringify(await rows(`SELECT * FROM ${table} ORDER BY id`));
}

async function decryptBuilt(batch: BuiltUgandaBatch): Promise<string> {
  const message = await openpgp.readMessage({ armoredMessage: batch.encrypted as string });
  const { data } = await openpgp.decrypt({ message, decryptionKeys: privateKey, format: 'binary' });
  return Buffer.from(data as Uint8Array).toString('utf8');
}

function ok<T extends { status: string }>(r: T): Extract<T, { status: 'ok' }> {
  assert.equal(r.status, 'ok');
  return r as Extract<T, { status: 'ok' }>;
}

/** Everything written to the console while `fn` runs. */
async function captureConsole<T>(fn: () => Promise<T>): Promise<{ result: T; logs: string[] }> {
  const logs: string[] = [];
  const saved = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  const grab = (...args: unknown[]) => void logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  console.log = grab;
  console.error = grab;
  console.warn = grab;
  console.info = grab;
  try {
    return { result: await fn(), logs };
  } finally {
    Object.assign(console, saved);
  }
}

// ---------------------------------------------------------------------------
// Re-sending a bank-rejected line after it is re-signed into a NEW portal batch
// ---------------------------------------------------------------------------

/** A generated file batch (equity_payment_batches row) built from the given portal batch. */
async function seedFileBatch(portalBatchId: string | null): Promise<string> {
  const n = ++seq;
  const id = uuidv4();
  await db.query(
    `INSERT INTO equity_payment_batches
       (id, customer_id, template_id, entity_code, filename, sequence_no, value_date,
        debit_account_no, status, row_count, portal_batch_id)
     VALUES ($1, '56010646936', 'TMP224', 'DRAPIUSUG', $2, $3, '2026-12-09', '1003200930075',
             'rejected', 1, $4)`,
    [id, `REBATCH_BANK_TEST_${n}.csv`, 9000 + n, portalBatchId]
  );
  return id;
}

async function seedLineTx(
  line: SeededLine,
  status: 'pending' | 'processing' | 'completed' | 'failed',
  extra: { errorCode?: string | null; fileBatchId?: string | null; channel?: string } = {}
): Promise<void> {
  await db.query(
    `INSERT INTO bank_transactions
       (payment_line_id, amount, currency, recipient_phone, status, batch_id, channel,
        equity_error_code, payment_method, payee_bank_account_id)
     VALUES ($1, 25000, 'UGX', NULL, $2, $3, $4, $5, 'bank', $6)`,
    [
      line.id,
      status,
      extra.fileBatchId ?? null,
      extra.channel ?? 'sftp_file',
      extra.errorCode ?? null,
      line.payee?.id ?? null,
    ]
  );
}

/** Candidate line ids, optionally limited to the lines of one portal batch. */
async function selectedBankLineIds(portalBatchId: string): Promise<string[]> {
  const res = await db.query<{ line_id: string; portal_batch_id: string }>(UGANDA_BANK_CANDIDATES_SQL, [
    ['pending', 'processing', 'completed'],
  ]);
  return res.rows
    .filter((r) => r.portal_batch_id === portalBatchId)
    .map((r) => r.line_id)
    .sort();
}

test('rebatch: a bank-rejected line is selected again in a NEW portal batch, and stays excluded in the batch that was rejected', async () => {
  process.env.BANK_ACCOUNT_ENCRYPTION_KEY = ACCOUNT_KEY;
  const old = await seedBankBatch({ lines: [{}] });
  const fresh = await seedBankBatch({ lines: [{}, {}, {}, {}, {}, {}] });
  const fileOld = await seedFileBatch(old.portalBatchId);
  const fileFresh = await seedFileBatch(fresh.portalBatchId);
  const [resigned, rejectedTwice, rejectedHere, unlinked, uploadFailed, noPortalLink] = fresh.lines;

  // (a) rejected in the old batch, now in the fresh one: selected
  await seedLineTx(resigned, 'failed', { errorCode: 'VERFAL', fileBatchId: fileOld });
  // rejected in the old batch, re-sent and rejected again in the fresh one: excluded
  await seedLineTx(rejectedTwice, 'failed', { errorCode: 'VERFAL', fileBatchId: fileOld });
  await seedLineTx(rejectedTwice, 'failed', { errorCode: 'VERFAL', fileBatchId: fileFresh });
  // (b) rejected in the batch it is still in: excluded
  await seedLineTx(rejectedHere, 'failed', { errorCode: 'VERFAL', fileBatchId: fileFresh });
  // (c) rejected with no batch link: excluded (fail closed)
  await seedLineTx(unlinked, 'failed', { errorCode: 'VERFAL', fileBatchId: null });
  // (c2) rejected, and the file batch exists but has no portal link (old payments path): excluded
  await seedLineTx(noPortalLink, 'failed', { errorCode: 'VERFAL', fileBatchId: await seedFileBatch(null) });
  // our own upload failure never blocked
  await seedLineTx(uploadFailed, 'failed', { errorCode: 'UPLOAD_FAILED', fileBatchId: fileFresh });

  assert.deepEqual(await selectedBankLineIds(fresh.portalBatchId), [resigned.id, uploadFailed.id].sort());
});

test('rebatch: a live transaction still blocks a bank line, whatever its rejection history', async () => {
  process.env.BANK_ACCOUNT_ENCRYPTION_KEY = ACCOUNT_KEY;
  const old = await seedBankBatch({ lines: [{}] });
  const fresh = await seedBankBatch({ lines: [{}, {}, {}, {}, {}] });
  const fileOld = await seedFileBatch(old.portalBatchId);
  const fileFresh = await seedFileBatch(fresh.portalBatchId);
  const [control, pending, processing, completed, resentLive] = fresh.lines;

  // (d)
  await seedLineTx(pending, 'pending', { fileBatchId: fileFresh });
  await seedLineTx(processing, 'processing', { fileBatchId: fileFresh });
  await seedLineTx(completed, 'completed', { fileBatchId: fileFresh });
  await seedLineTx(resentLive, 'failed', { errorCode: 'VERFAL', fileBatchId: fileOld });
  await seedLineTx(resentLive, 'pending', { fileBatchId: fileFresh });

  assert.deepEqual(await selectedBankLineIds(fresh.portalBatchId), [control.id]);
});

// ---------------------------------------------------------------------------
// The safety switch
// ---------------------------------------------------------------------------

test('gate: no row, false, NULL-like, a failing query and a mixed set all mean OFF; only true means ON', async () => {
  const run = async (text: string, params?: unknown[]) => (await db.query(text, params)).rows as Array<Record<string, unknown>>;
  await db.exec('TRUNCATE bank_release_settings');
  assert.equal(await isBankPaymentsEnabled(run), false, 'no row');

  await setBankPaymentsEnabled(db, false);
  assert.equal(await isBankPaymentsEnabled(run), false, 'explicit false');

  await setBankPaymentsEnabled(db, true);
  assert.equal(await isBankPaymentsEnabled(run), true, 'true');

  await setBankPaymentsEnabled(db, true, 'Kenya');
  await setBankPaymentsEnabled(db, false, 'Kenya');
  assert.equal(await isBankPaymentsEnabled(run), true, 'another country does not matter');

  await setBankPaymentsEnabled(db, false, 'UG'); // both spellings of Uganda present, one off
  assert.equal(await isBankPaymentsEnabled(run), false, 'one matching row off => off');

  const { result } = await captureConsole(() =>
    isBankPaymentsEnabled(async () => {
      throw new Error('relation "bank_release_settings" does not exist');
    })
  );
  assert.equal(result, false, 'failing query');
  assert.match(BANK_PAYMENTS_ENABLED_SQL, /bank_payments_enabled IS TRUE/);
});

test('gate off: the bank builder reads nothing, builds nothing and writes nothing', async () => {
  await setBankPaymentsEnabled(db, false);
  const b = await seedBankBatch();
  const before = await Promise.all(['payment_lines', 'payment_batches'].map(snapshot));

  const result = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  assert.equal(result.bankPaymentsEnabled, false);
  assert.equal(result.batches.length, 0);
  assert.equal(result.candidateCount, 0);
  assert.equal(await count('bank_transactions'), 0);
  assert.equal(await count('equity_payment_batches'), 0);
  assert.equal(await count('audit_logs'), 0);
  assert.deepEqual(await Promise.all(['payment_lines', 'payment_batches'].map(snapshot)), before);
  assert.ok(!executed.some((s) => s.includes('payee_bank_accounts')), 'the candidate query must not run');
  assert.ok(b.lines.length === 1);
});

test('gate off: a missing settings row also builds nothing', async () => {
  await db.exec('TRUNCATE bank_release_settings');
  await seedBankBatch();
  const result = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  assert.equal(result.bankPaymentsEnabled, false);
  assert.equal(await count('bank_transactions'), 0);
});

// ---------------------------------------------------------------------------
// Building
// ---------------------------------------------------------------------------

test('build: an EFT batch becomes one file with real account numbers and named-column bank_transactions', async () => {
  const b = await seedBankBatch({
    rail: 'eft',
    lines: [
      { amount: '25000.00', payee: { holderName: 'Zuberi Mwesigwa', accountNumber: '0100123456789' } },
      { amount: 10000, payee: { holderName: 'Amina Nakato', accountNumber: '0100987654321', bankCode: '0402' } },
    ],
  });
  const before = await Promise.all(['payment_lines', 'payment_batches'].map(snapshot));

  const result = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  assert.equal(result.bankPaymentsEnabled, true);
  assert.equal(result.batches.length, 1);
  assert.equal(result.batches[0].rowCount, 2);
  assert.equal(result.batches[0].totalAmount, 35000);
  assert.equal(result.totalAmount, 35000);
  assert.deepEqual(result.totalsByCurrency, { UGX: 35000 });
  assert.equal(result.skippedCount, 0);
  assert.match(result.batches[0].filename, /^TMP224_56010646936_56010646936_MD_23112026_DRAPIUSUG_ALL20261123121530\.csv\.pgp$/);

  // The file: EFT rows, decrypted account number as a string with its leading zero, holder name.
  const plaintext = await decryptBuilt(result.batches[0]);
  const lines = plaintext.split('\r\n');
  assert.equal(lines.length, 4);
  assert.equal(
    lines[1],
    'LBT,1003200930075,0100123456789,Zuberi Mwesigwa,0401,58,,UGX,25000,EFT,,,OUR,23-11-2026,' + b.lines[0].ref + ','
  );
  assert.equal(
    lines[2],
    'LBT,1003200930075,0100987654321,Amina Nakato,0402,58,,UGX,10000,EFT,,,OUR,23-11-2026,' + b.lines[1].ref + ','
  );

  // The ledger rows.
  const tx = await rows<Record<string, unknown>>(
    `SELECT payment_line_id, payment_id, farmer_id, amount, currency, recipient_phone, status::text AS status,
            channel, payment_method, payee_bank_account_id, bank_code, account_last4, customer_reference, batch_id
       FROM bank_transactions ORDER BY customer_reference`
  );
  assert.equal(tx.length, 2);
  for (const [i, t] of tx.entries()) {
    assert.equal(t.payment_method, 'bank');
    assert.equal(t.recipient_phone, null);
    assert.equal(t.payment_id, null);
    assert.equal(t.status, 'pending');
    assert.equal(t.channel, 'sftp_file');
    assert.equal(t.currency, 'UGX');
    assert.equal(t.payment_line_id, b.lines[i].id);
    assert.equal(t.payee_bank_account_id, b.lines[i].payee!.id);
    assert.equal(t.account_last4, b.lines[i].payee!.last4);
    assert.equal(t.customer_reference, b.lines[i].ref); // the bank_reference IS the customer reference
    assert.equal(t.bank_code, i === 0 ? '0401' : '0402');
  }

  const batch = (await rows<{ debit_account_no: string; row_count: number; outbound_sha256: string; portal_batch_id: string; status: string; filename: string }>(
    'SELECT debit_account_no, row_count, outbound_sha256, portal_batch_id, status, filename FROM equity_payment_batches'
  ))[0];
  assert.equal(batch.debit_account_no, '1003200930075');
  assert.equal(batch.row_count, 2);
  assert.equal(batch.portal_batch_id, b.portalBatchId);
  assert.equal(batch.status, 'generated');
  assert.equal(batch.outbound_sha256, createHash('sha256').update(plaintext, 'utf8').digest('hex'));

  // Portal tables are never written by the builder.
  assert.deepEqual(await Promise.all(['payment_lines', 'payment_batches'].map(snapshot)), before);

  // Statements use named columns for the bank_transactions insert, including the new ones.
  const insert = executed.find((s) => /INSERT INTO bank_transactions/.test(s)) ?? '';
  for (const col of ['recipient_phone', 'payment_method', 'payee_bank_account_id', 'bank_code', 'account_last4']) {
    assert.match(insert, new RegExp(`\\b${col}\\b`));
  }
  assert.match(insert, /INSERT INTO bank_transactions \(\s*id,/);
});

test('build: the debit account follows the currency (UGX today, USD for SWIFT) and the rail decides the row type', async () => {
  await seedBankBatch({ rail: 'within_bank', lines: [{ amount: 3000 }] });
  await seedBankBatch({ rail: 'rtgs', lines: [{ amount: 5000000 }] });
  await seedBankBatch({ rail: 'swift', currency: 'USD', lines: [{ amount: 150, payee: { holderName: 'Dar Coffee Ltd', bankName: 'Citi' } }] });

  const result = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  assert.equal(result.batches.length, 3);
  assert.deepEqual(result.totalsByCurrency, { UGX: 5003000, USD: 150 });
  assert.equal(result.totalAmount, 5003000, 'totalAmount counts UGX only');

  // Batches come back in portal order (release time, then id), so pick each file by its content.
  const files = (await Promise.all(result.batches.map(decryptBuilt))).map((f) => f.split('\r\n')[1].split(','));
  const bt = files.find((f) => f[0] === 'BT')!;
  const rtgs = files.find((f) => f[9] === 'RTGS')!;
  const swift = files.find((f) => f[0] === 'TT')!;
  assert.deepEqual([bt[0], bt[1], bt[7], bt[9]], ['BT', '1003200930075', 'UGX', '']);
  assert.deepEqual([rtgs[0], rtgs[1], rtgs[9], rtgs[5]], ['LBT', '1003200930075', 'RTGS', 'SUPP']);
  assert.deepEqual([swift[0], swift[1], swift[7], swift[4], swift[6]], ['TT', '2003200930075', 'USD', 'CITITZTZXXX', 'FARM PRODUCE']);

  const batches = await rows<{ debit_account_no: string }>('SELECT debit_account_no FROM equity_payment_batches ORDER BY generated_at, filename');
  assert.deepEqual(batches.map((r) => r.debit_account_no).sort(), ['1003200930075', '1003200930075', '2003200930075']);

  const names = result.batches.map((b) => b.filename);
  assert.equal(new Set(names).size, 3, 'three distinct file names');
});

test('build: a missing USD debit account fails closed for that batch only (nothing built, UGX still goes)', async () => {
  delete process.env.EQUITY_UG_DEBIT_ACCOUNT_USD;
  await seedBankBatch({ rail: 'swift', currency: 'USD', lines: [{ amount: 100 }] });
  const ugx = await seedBankBatch({ rail: 'eft', lines: [{ amount: 7000 }] });

  const result = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  assert.equal(result.batches.length, 1);
  assert.equal(result.skippedByReason.CURRENCY_NOT_CONFIGURED, 1);
  const tx = await rows<{ payment_line_id: string }>('SELECT payment_line_id FROM bank_transactions');
  assert.deepEqual(tx.map((t) => t.payment_line_id), [ugx.lines[0].id]);
});

test('build: no USD debit account and no purpose settings never fall back to the UGX account', async () => {
  delete process.env.EQUITY_UG_DEBIT_ACCOUNT_USD;
  delete process.env.EQUITY_UG_BANK_PURPOSE_CODE_RTGS;
  await seedBankBatch({ rail: 'rtgs', currency: 'USD', lines: [{ amount: 100 }] });
  await seedBankBatch({ rail: 'rtgs', lines: [{ amount: 100000 }] }); // UGX but no RTGS purpose code
  const result = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  assert.equal(result.batches.length, 0);
  assert.equal(result.skippedByReason.CURRENCY_NOT_CONFIGURED, 2);
  assert.equal(await count('bank_transactions'), 0);
});

test('build: a mixed batch (one wallet line inside a bank batch) builds NOTHING, on either path', async () => {
  const mixed = await seedBankBatch({ lines: [{}, { method: 'wallet' }, {}] });
  const bank = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  assert.equal(bank.batches.length, 0);
  assert.equal(bank.skippedByReason.MIXED_BATCH, 3);
  const wallet = ok(await buildUgandaPortalBatches({ dryRun: false, now: NOW }));
  assert.equal(wallet.batches.length, 0);
  assert.equal(wallet.candidateCount, 0, 'the wallet path does not even see the batch');
  assert.equal(await count('bank_transactions'), 0);
  assert.equal(mixed.lines.length, 3);
});

test('build: a wallet batch that contains one bank line is refused as a whole by both paths', async () => {
  const w = await seedWalletBatch(2);
  await db.query(`UPDATE payment_lines SET payment_method = 'bank' WHERE id = $1`, [w.lineIds[0]]);
  const wallet = ok(await buildUgandaPortalBatches({ dryRun: false, now: NOW }));
  assert.equal(wallet.batches.length, 0, 'the wallet path must not pay the other wallet line');
  const bank = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  assert.equal(bank.batches.length, 0);
  assert.equal(bank.skippedByReason.MIXED_BATCH, 2);
  assert.equal(await count('bank_transactions'), 0);
});

test('build: unknown, NULL or odd methods and rails are never built, as wallet or as bank', async () => {
  const cases: Array<{ method?: string | null; rail?: string | null; reason: string }> = [
    { method: 'cash', reason: 'UNKNOWN_METHOD' },
    { method: null, reason: 'UNKNOWN_METHOD' },
    { method: 'Bank', reason: 'UNKNOWN_METHOD' },
    { rail: 'pesalink', reason: 'UNSUPPORTED_RAIL' },
    { rail: null, reason: 'UNSUPPORTED_RAIL' },
  ];
  for (const c of cases) {
    await resetBankTestDb(db);
    await setBankPaymentsEnabled(db, true);
    await seedBankBatch({
      ...(c.method !== undefined ? { method: c.method } : {}),
      ...(c.rail !== undefined ? { rail: c.rail } : {}),
      lines: [{ ...(c.method !== undefined ? { method: c.method } : {}), ...(c.rail !== undefined ? { rail: c.rail } : {}) }],
    });
    const wallet = ok(await buildUgandaPortalBatches({ dryRun: false, now: NOW }));
    assert.equal(wallet.batches.length, 0, `wallet must not build ${JSON.stringify(c)}`);
    assert.equal(wallet.candidateCount, 0, `wallet must not even select ${JSON.stringify(c)}`);
    const bank = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
    assert.equal(bank.batches.length, 0, JSON.stringify(c));
    assert.equal(bank.skippedByReason[c.reason as keyof typeof bank.skippedByReason], 1, JSON.stringify(c));
    assert.equal(await count('bank_transactions'), 0);
  }
});

test('build: payee account problems skip their own line with a reason; good lines still go', async () => {
  const b = await seedBankBatch({
    lines: [
      { payee: { accountNumber: '0100000000001' } },
      { payee: { status: 'pending' } },
      { payee: { status: 'rejected' } },
      { payee: { status: 'retired' } },
      { payee: 'none' },
      { payee: { accountNumber: '0100000000002' } },
    ],
  });
  const result = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  assert.equal(result.batches.length, 1);
  assert.equal(result.batches[0].rowCount, 2);
  assert.deepEqual(result.skippedByReason, { ACCOUNT_UNVERIFIED: 2, ACCOUNT_RETIRED: 1, ACCOUNT_MISSING: 1 });
  const built = await rows<{ payment_line_id: string }>('SELECT payment_line_id FROM bank_transactions ORDER BY customer_reference');
  assert.deepEqual(built.map((r) => r.payment_line_id), [b.lines[0].id, b.lines[5].id]);
});

test('build: the Equity row builder refusing a line skips it with the error codes only', async () => {
  const b = await seedBankBatch({
    rail: 'rtgs',
    lines: [{ amount: 500, payee: { accountNumber: '0100555555555' } }, { amount: 5000 }], // 500 is below the RTGS minimum
  });
  const { result, logs } = await captureConsole(() => buildUgandaBankBatches({ dryRun: false, now: NOW }));
  const ok1 = ok(result);
  assert.equal(ok1.batches[0].rowCount, 1);
  assert.equal(ok1.skippedByReason.ROW_INVALID, 1);
  const audit = await rows<{ details: string }>(`SELECT details FROM audit_logs WHERE action = 'banking.batch_built'`);
  assert.match(audit[0].details, /EQ_AMOUNT_BELOW_MINIMUM/);
  assert.doesNotMatch(audit[0].details + logs.join('\n'), /0100555555555/);
  assert.equal(b.lines.length, 2);
});

test('build: a numeric RTGS purpose code makes every RTGS line ROW_INVALID, nothing is built', async () => {
  process.env.EQUITY_UG_BANK_PURPOSE_CODE_RTGS = '58'; // RTGS purpose codes are alphabetic
  await seedBankBatch({ rail: 'rtgs', lines: [{ amount: 5000 }, { amount: 6000 }] });
  const result = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  assert.equal(result.batches.length, 0);
  assert.equal(result.skippedByReason.ROW_INVALID, 2);
  assert.equal(await count('bank_transactions'), 0);
  assert.equal(await count('equity_payment_batches'), 0);
});

test('build: amounts that are not whole positive numbers are INVALID_AMOUNT', async () => {
  await seedBankBatch({ lines: [{ amount: '1000.50' }, { amount: '0' }, { amount: null }, { amount: '25000' }] });
  const result = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  assert.equal(result.batches[0].rowCount, 1);
  assert.equal(result.skippedByReason.INVALID_AMOUNT, 3);
});

test('build: a dry run writes nothing (not even rows to roll back) and still reports the file', async () => {
  await seedBankBatch({ lines: [{}, {}] });
  const result = ok(await buildUgandaBankBatches({ dryRun: true, now: NOW }));
  assert.equal(result.batches.length, 1);
  assert.equal(result.batches[0].batchId, null);
  assert.equal(result.batches[0].encrypted, undefined);
  assert.equal(await count('bank_transactions'), 0);
  assert.equal(await count('equity_payment_batches'), 0);
  assert.equal(await count('audit_logs'), 0);
});

test('build: running twice does not rebuild lines that already have a live transaction', async () => {
  await seedBankBatch({ lines: [{}, {}] });
  ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  const again = ok(await buildUgandaBankBatches({ dryRun: false, now: new Date(NOW.getTime() + 60_000) }));
  assert.equal(again.batches.length, 0);
  assert.equal(again.candidateCount, 0);
  assert.equal(await count('bank_transactions'), 2);
});

test('build: more than 99 lines in one portal batch split into files of 99 + 1, each under its own name', async () => {
  const specs: LineSpec[] = [];
  for (let i = 0; i < 100; i++) specs.push({ amount: 10000 });
  await seedBankBatch({ lines: specs });
  const result = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  assert.deepEqual(result.batches.map((b) => b.rowCount), [99, 1]);
  assert.equal(new Set(result.batches.map((b) => b.filename)).size, 2);
});

test('build: audit entries and logs hold ids, counts and codes only (no names, account numbers or last 4)', async () => {
  const b = await seedBankBatch({
    lines: [
      { payee: { holderName: 'Zuberi Mwesigwa', accountNumber: '0100777788889999' } },
      { payee: { status: 'pending', holderName: 'Pending Person', accountNumber: '0100111122223333' } },
    ],
  });
  const { logs } = await captureConsole(() => buildUgandaBankBatches({ dryRun: false, now: NOW }));
  const audit = (await rows<{ details: string }>('SELECT details FROM audit_logs')).map((r) => r.details).join('\n');
  const everything = audit + '\n' + logs.join('\n') + '\n' + executed.filter((s) => !/account_number_enc/.test(s)).join('\n');
  for (const secret of ['0100777788889999', '0100111122223333', '9999', '3333', 'Zuberi', 'Pending Person']) {
    assert.ok(!everything.includes(secret), `leaked ${secret}`);
  }
  assert.match(audit, /"paymentMethod":"bank"/);
  assert.match(audit, new RegExp(b.lines[1].id));
});

test('build: no statement ever sent to the database carries a decrypted account number', async () => {
  await seedBankBatch({ lines: [{ payee: { accountNumber: '0100424242424242' } }] });
  // Statements are recorded without their parameters, but a number inside SQL text would show up.
  ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  assert.ok(!executed.some((s) => s.includes('0100424242424242')));
  assert.ok(!executed.some((s) => /decrypt|pgp_sym/i.test(s)), 'nothing is decrypted in SQL');
});

test('build: a missing bank-account key stops the bank run and writes nothing', async () => {
  await seedBankBatch({ lines: [{}] });
  delete process.env.BANK_ACCOUNT_ENCRYPTION_KEY;
  await assert.rejects(buildUgandaBankBatches({ dryRun: false, now: NOW }), /BANK_ACCOUNT_ENCRYPTION_KEY|not configured/);
  assert.equal(await count('bank_transactions'), 0);
  assert.equal(await count('equity_payment_batches'), 0);
});

// ---------------------------------------------------------------------------
// Wallet and bank side by side
// ---------------------------------------------------------------------------

test('combined: wallet and bank batches in one cycle each get their own file; neither path sees the other', async () => {
  const w = await seedWalletBatch(2);
  const b = await seedBankBatch({ lines: [{}, {}] });

  const result = ok(await buildUgandaPortalAndBankBatches({ dryRun: false, now: NOW }));
  assert.equal(result.batches.length, 2);
  const names = result.batches.map((x) => x.filename);
  assert.equal(new Set(names).size, 2, 'wallet and bank file names must differ');

  const walletFile = await decryptBuilt(result.batches[0]);
  const bankFile = await decryptBuilt(result.batches[1]);
  assert.match(walletFile.split('\r\n')[1], /^MW,/);
  assert.match(bankFile.split('\r\n')[1], /^LBT,.*,EFT,/);

  const tx = await rows<{ payment_line_id: string; payment_method: string; recipient_phone: string | null }>(
    'SELECT payment_line_id, payment_method, recipient_phone FROM bank_transactions'
  );
  const byLine = new Map(tx.map((t) => [t.payment_line_id, t]));
  for (const id of w.lineIds) {
    assert.equal(byLine.get(id)?.payment_method, 'wallet');
    assert.ok(byLine.get(id)?.recipient_phone);
  }
  for (const l of b.lines) {
    assert.equal(byLine.get(l.id)?.payment_method, 'bank');
    assert.equal(byLine.get(l.id)?.recipient_phone, null);
  }
});

test('combined: with the switch OFF the wallet batch is built exactly as before and the bank batch waits', async () => {
  await setBankPaymentsEnabled(db, false);
  const w = await seedWalletBatch(2);
  await seedBankBatch({ lines: [{}] });
  const result = ok(await buildUgandaPortalAndBankBatches({ dryRun: false, now: NOW }));
  assert.equal(result.batches.length, 1);
  const tx = await rows<{ payment_line_id: string; payment_method: string }>('SELECT payment_line_id, payment_method FROM bank_transactions');
  assert.deepEqual(tx.map((t) => t.payment_method), ['wallet', 'wallet']);
  assert.deepEqual(tx.map((t) => t.payment_line_id).sort(), [...w.lineIds].sort());
});

test('combined: a bank-side failure never hides or loses the wallet files', async () => {
  await seedWalletBatch(1);
  await seedBankBatch({ lines: [{}] });
  delete process.env.BANK_ACCOUNT_ENCRYPTION_KEY; // makes the bank step throw
  const { result, logs } = await captureConsole(() => buildUgandaPortalAndBankBatches({ dryRun: false, now: NOW }));
  const built = ok(result);
  assert.equal(built.batches.length, 1);
  assert.match(logs.join('\n'), /bank batch build failed; wallet batches are unaffected/);
});

// ---------------------------------------------------------------------------
// Rebuild
// ---------------------------------------------------------------------------

async function buildOneBankBatch(rail = 'eft', currency = 'UGX') {
  const b = await seedBankBatch({
    rail,
    currency,
    lines: [{ amount: 25000, payee: { holderName: 'Zuberi Mwesigwa', accountNumber: '0100123456789' } }, { amount: 8000 }],
  });
  const built = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  return { seeded: b, built, batchId: built.batches[0].batchId as string };
}

test('rebuild: a bank batch is regenerated byte-identically (same hash as stored, same plaintext as built)', async () => {
  const { built, batchId } = await buildOneBankBatch();
  const original = await decryptBuilt(built.batches[0]);
  const rebuilt = await rebuildBatchFile(batchId);
  assert.equal(rebuilt.plaintext, original);
  assert.equal(rebuilt.filename, built.batches[0].filename);
  assert.equal(rebuilt.rowCount, 2);
  assert.equal(rebuilt.totalAmount, 33000);
  const stored = (await rows<{ outbound_sha256: string }>('SELECT outbound_sha256 FROM equity_payment_batches WHERE id = $1', [batchId]))[0];
  assert.equal(rebuilt.sha256, stored.outbound_sha256);
  assert.match(rebuilt.encrypted, /BEGIN PGP MESSAGE/);
});

test('rebuild: every rail rebuilds identically', async () => {
  for (const [rail, currency] of [['within_bank', 'UGX'], ['rtgs', 'UGX'], ['swift', 'USD']] as const) {
    await resetBankTestDb(db);
    await setBankPaymentsEnabled(db, true);
    const { built, batchId } = await buildOneBankBatch(rail, currency);
    const rebuilt = await rebuildBatchFile(batchId);
    assert.equal(rebuilt.plaintext, await decryptBuilt(built.batches[0]), rail);
  }
});

test('rebuild: still works after the payee account is retired (an edit), because it was verified when built', async () => {
  const { seeded, batchId } = await buildOneBankBatch();
  await db.query(`UPDATE payee_bank_accounts SET status = 'retired', retired_at = now() WHERE id = $1`, [seeded.lines[0].payee!.id]);
  const rebuilt = await rebuildBatchFile(batchId);
  assert.equal(rebuilt.rowCount, 2);
});

test('rebuild: refused when bank payments are off', async () => {
  const { batchId } = await buildOneBankBatch();
  await setBankPaymentsEnabled(db, false);
  await assert.rejects(rebuildBatchFile(batchId), /Bank payments are not enabled/);
});

test('rebuild: refused when the stored hash no longer matches (changed purpose code), with no account number in the error', async () => {
  const { batchId } = await buildOneBankBatch();
  process.env.EQUITY_UG_BANK_PURPOSE_CODE_EFT = '59';
  await assert.rejects(rebuildBatchFile(batchId), (err: Error) => {
    assert.match(err.message, /does not match stored outbound_sha256/);
    assert.doesNotMatch(err.message, /0100123456789/);
    return true;
  });
});

test('rebuild: refused when the portal batch is no longer a bank batch, or its rail is unknown', async () => {
  const { seeded, batchId } = await buildOneBankBatch();
  await db.query(`UPDATE payment_batches SET payment_rail = 'pesalink' WHERE id = $1`, [seeded.portalBatchId]);
  await assert.rejects(rebuildBatchFile(batchId), /unsupported payment rail/);
  await db.query(`UPDATE payment_batches SET payment_method = 'wallet' WHERE id = $1`, [seeded.portalBatchId]);
  await assert.rejects(rebuildBatchFile(batchId), /not a bank batch/);
});

test('rebuild: a file mixing wallet and bank transactions is refused, never rebuilt as wallet', async () => {
  const { batchId } = await buildOneBankBatch();
  await db.query(
    `UPDATE bank_transactions SET payment_method = 'wallet', recipient_phone = '0751000001'
      WHERE id = (SELECT id FROM bank_transactions WHERE batch_id = $1 ORDER BY customer_reference LIMIT 1)`,
    [batchId]
  );
  await assert.rejects(rebuildBatchFile(batchId), /unknown or mixed payment methods/);
});

test('rebuild: refused when the stored account snapshot no longer matches the payee account', async () => {
  const { batchId } = await buildOneBankBatch();
  await db.query(`UPDATE bank_transactions SET account_last4 = 'ZZZZ' WHERE batch_id = $1`, [batchId]);
  await assert.rejects(rebuildBatchFile(batchId), /no longer matches its stored snapshot/);
});

test('decrypt helper: new builds need a verified account; only a rebuild accepts one that was verified and later retired', async () => {
  const verified = await seedPayeeAccount(db, { status: 'verified', accountNumber: '0100000011112222' });
  const retired = await seedPayeeAccount(db, { status: 'retired', accountNumber: '0100000033334444' });
  const neverVerified = await seedPayeeAccount(db, { status: 'retired_unverified' });
  const pending = await seedPayeeAccount(db, { status: 'pending' });
  const rejected = await seedPayeeAccount(db, { status: 'rejected' });

  assert.equal((await decryptPayeeAccountForFileBuild(verified.id)).accountNumber, '0100000011112222');
  await assert.rejects(decryptPayeeAccountForFileBuild(retired.id), /not verified/);
  assert.equal((await decryptPayeeAccountForFileBuild(retired.id, { forRebuild: true })).accountNumber, '0100000033334444');
  for (const p of [neverVerified, pending, rejected]) {
    await assert.rejects(decryptPayeeAccountForFileBuild(p.id, { forRebuild: true }), /not verified/);
  }
});

