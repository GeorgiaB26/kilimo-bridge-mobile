/**
 * Salary template (TMP221) for Equity Uganda BANK batches: a portal batch whose id is in
 * equity_salary_batches (migration 022) is built with template TMP221 instead of the configured
 * TMP224. No _SD_ marker: the file name middle segment stays the configured default (MD). The CSV,
 * PGP and SFTP handling are identical. Covers build, stored template_id/filename, upload name,
 * rebuild and the fail-closed lookup.
 * (Named equitySftpService.* because it imports the SFTP service, like equitySftpService.bank.test.ts;
 * the SFTP-import safety test only allows files with that prefix.)
 *
 * Real SQL against PGlite (real migrations 018, 020, 021, 022), real AES-GCM payee ciphertext and
 * PGP encryption; the SFTP client is a fake. Nothing here touches a real database, key or bank.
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
import { buildUgandaBankBatches, buildUgandaPortalAndBankBatches } from './equityBankBatchService';
import { rebuildBatchFile, type BuiltUgandaBatch } from './equityBatchService';
import {
  addBankSchema,
  createPortalTestDb,
  resetBankTestDb,
  seedPayeeAccount,
  setBankPaymentsEnabled,
  type SeededPayee,
} from './equityPortalTestDb';
import {
  sendBuiltBatches,
  type EquitySftpDeps,
  type SftpClientLike,
} from './equitySftpService';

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
/** When true, every statement that touches equity_salary_batches throws (simulated lookup failure). */
let failSalaryLookup = false;
const failIfSalaryLookup = (text: string) => {
  if (failSalaryLookup && /equity_salary_batches/.test(text)) throw new Error('simulated salary lookup failure');
};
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
        failIfSalaryLookup(text);
        return db.query(text, params);
      },
      release: () => undefined,
    };
  };
  (Pool.prototype as unknown as { query: unknown }).query = async function (text: string, params?: unknown[]) {
    record(text);
    failIfSalaryLookup(text);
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
  failSalaryLookup = false;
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
// Send-time gate
// ---------------------------------------------------------------------------

class FakeClient implements SftpClientLike {
  putCalls: string[] = [];
  files = new Map<string, number>();
  on(): void {}
  async connect(): Promise<void> {}
  async put(input: Buffer, remotePath: string): Promise<void> {
    this.putCalls.push(remotePath);
    this.files.set(remotePath, input.length);
  }
  async stat(remotePath: string): Promise<{ size: number }> {
    const size = this.files.get(remotePath);
    if (size === undefined) throw Object.assign(new Error('No such file'), { code: 2 });
    return { size };
  }
  async list(): Promise<Array<{ name: string; size: number }>> {
    return [];
  }
  async get(): Promise<Buffer> {
    throw new Error('not used');
  }
  async delete(): Promise<void> {}
  async end(): Promise<void> {}
}

const HOST_KEY = Buffer.from('pretend-this-is-the-server-host-key');
const SEND_ENV: NodeJS.ProcessEnv = {
  EQUITY_SFTP_HOST: 'sftp.example.test',
  EQUITY_SFTP_USERNAME: 'drapius',
  EQUITY_SFTP_PASSWORD: 'S3cret-pass/word',
  EQUITY_SFTP_HOST_KEY_SHA256: `SHA256:${createHash('sha256').update(HOST_KEY).digest('base64').replace(/=+$/, '')}`,
};
let sendStatements: string[] = [];
const sendQuery: NonNullable<EquitySftpDeps['query']> = async (text, params) => {
  sendStatements.push(text);
  return (await db.query(text, params as unknown[] | undefined)).rows as Array<Record<string, unknown>>;
};

async function count(table: string): Promise<number> {
  return (await rows<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${table}`))[0].n;
}

async function decryptBuilt(batch: BuiltUgandaBatch): Promise<string> {
  const message = await openpgp.readMessage({ armoredMessage: batch.encrypted as string });
  const { data } = await openpgp.decrypt({ message, decryptionKeys: privateKey, format: 'binary' });
  return Buffer.from(data as Uint8Array).toString('utf8');
}

async function flagSalary(portalBatchId: string): Promise<void> {
  await db.query(`INSERT INTO equity_salary_batches (portal_batch_id, created_by) VALUES ($1, 'test')`, [portalBatchId]);
}

/** A fixed one-batch scenario (same payees, amounts and references every time). */
async function seedFixedBatch(): Promise<{ portalBatchId: string }> {
  const b = await seedBankBatch({
    lines: [
      { amount: 25000, ref: 'SAL-REF-001', payee: { holderName: 'Zuberi Mwesigwa', accountNumber: '0100123456789' } },
      { amount: 8000, ref: 'SAL-REF-002', payee: { holderName: 'Amina Nakato', accountNumber: '0100987654321' } },
    ],
  });
  return { portalBatchId: b.portalBatchId };
}

/** Reset, seed the fixed batch, optionally flag it as salary, build and read everything back. */
async function buildFixed(salary: boolean) {
  await resetBankTestDb(db);
  await setBankPaymentsEnabled(db, true);
  const { portalBatchId } = await seedFixedBatch();
  if (salary) await flagSalary(portalBatchId);
  const result = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  assert.equal(result.batches.length, 1);
  const built = result.batches[0];
  const stored = (
    await rows<{ filename: string; outbound_sha256: string; template_id: string }>(
      'SELECT filename, outbound_sha256, template_id FROM equity_payment_batches WHERE id = $1',
      [built.batchId]
    )
  )[0];
  const refs = (
    await rows<{ customer_reference: string }>(
      'SELECT customer_reference FROM bank_transactions WHERE batch_id = $1 ORDER BY customer_reference',
      [built.batchId]
    )
  ).map((r) => r.customer_reference);
  return { portalBatchId, built, plaintext: await decryptBuilt(built), stored, refs };
}

// ---------------------------------------------------------------------------
// Build: TMP224 by default, TMP221 for a flagged portal batch
// ---------------------------------------------------------------------------

test('salary: a portal batch with no salary row keeps TMP224 and _MD_ (unchanged output)', async () => {
  const r = await buildFixed(false);
  assert.match(r.built.filename, /^TMP224_/);
  assert.match(r.built.filename, /_MD_/);
  assert.doesNotMatch(r.built.filename, /_SD_/);
  assert.equal(r.stored.template_id, 'TMP224');
  assert.equal(r.stored.filename, r.built.filename.replace(/\.pgp$/, ''), 'stored name = uploaded name');
  // Golden values captured from main before this change: an unflagged batch is byte-identical to today.
  assert.equal(r.built.filename, 'TMP224_56010646936_56010646936_MD_23112026_DRAPIUSUG_ALL20261123121530.csv.pgp');
  assert.equal(r.stored.outbound_sha256, '97291a5076fb8e60cbad1721625da9bfb0de4e8027f9b27b99eb7a962422c4c7');
});

test('salary: a flagged portal batch uses TMP221, keeps _MD_, never _SD_, and the CSV is identical', async () => {
  const plain = await buildFixed(false);
  const salary = await buildFixed(true);

  assert.match(salary.built.filename, /^TMP221_/);
  assert.match(salary.built.filename, /_MD_/);
  assert.doesNotMatch(salary.built.filename, /_SD_/);
  assert.equal(salary.stored.template_id, 'TMP221', 'stored template is the effective one');
  // The only difference in the name is the template.
  assert.equal(salary.built.filename, plain.built.filename.replace(/^TMP224_/, 'TMP221_'));
  assert.equal(salary.stored.filename, salary.built.filename.replace(/\.pgp$/, ''), 'stored name = uploaded name');

  // CSV bytes, hash and references identical to the unflagged build of the same lines.
  assert.equal(salary.plaintext, plain.plaintext);
  assert.equal(salary.stored.outbound_sha256, plain.stored.outbound_sha256);
  assert.equal(createHash('sha256').update(salary.plaintext, 'utf8').digest('hex'), salary.stored.outbound_sha256);
  assert.deepEqual(salary.refs, plain.refs);
  assert.deepEqual(salary.refs, ['SAL-REF-001', 'SAL-REF-002']);
  assert.equal(salary.built.rowCount, plain.built.rowCount);
  assert.equal(salary.built.totalAmount, plain.built.totalAmount);
});

test('salary: TMP221 is exactly "TMP221" whatever the configured template or filename segment is', async () => {
  process.env.EQUITY_SFTP_TEMPLATE_ID = 'TMP999';
  process.env.EQUITY_SFTP_FILENAME_MD = 'XX';
  const plain = await buildFixed(false);
  assert.match(plain.built.filename, /^TMP999_.*_XX_/);
  assert.equal(plain.stored.template_id, 'TMP999');
  const salary = await buildFixed(true);
  assert.match(salary.built.filename, /^TMP221_.*_XX_/, 'template replaced, segment stays the configured one');
  assert.equal(salary.stored.template_id, 'TMP221');
});

test('salary: the uploaded file name, the stored name and the rebuilt name agree for a flagged batch', async () => {
  const r = await buildFixed(true);
  const client = new FakeClient();
  const sent = await sendBuiltBatches([r.built], { createClient: () => client, query: sendQuery, env: SEND_ENV });
  assert.equal(sent.uploaded, 1);
  assert.equal(client.putCalls.length, 1);
  assert.match(client.putCalls[0], /\/TMP221_/);
  assert.equal(client.putCalls[0].split('/').pop(), `${r.stored.filename}.pgp`);

  const rebuilt = await rebuildBatchFile(r.built.batchId as string);
  assert.equal(rebuilt.filename, `${r.stored.filename}.pgp`, 'rebuilt name equals the stored name exactly');
  assert.equal(rebuilt.plaintext, r.plaintext);
  assert.equal(rebuilt.sha256, r.stored.outbound_sha256);
});

test('salary: two portal batches in one run, one flagged, each get their own template', async () => {
  const plain = await seedBankBatch({ lines: [{ ref: 'PLAIN-001' }] });
  const salary = await seedBankBatch({ lines: [{ ref: 'SALARY-001' }] });
  await flagSalary(salary.portalBatchId);

  const result = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  assert.equal(result.batches.length, 2);

  const byPortal = new Map<string, { filename: string; template: string }>();
  for (const b of result.batches) {
    const row = (
      await rows<{ portal_batch_id: string; filename: string; template_id: string }>(
        'SELECT portal_batch_id, filename, template_id FROM equity_payment_batches WHERE id = $1',
        [b.batchId]
      )
    )[0];
    assert.equal(row.filename, b.filename.replace(/\.pgp$/, ''));
    assert.ok(row.filename.startsWith(`${row.template_id}_`), 'stored template matches the file name');
    byPortal.set(row.portal_batch_id, { filename: b.filename, template: row.template_id });
  }
  const p = byPortal.get(plain.portalBatchId)!;
  const sal = byPortal.get(salary.portalBatchId)!;
  assert.equal(p.template, 'TMP224');
  assert.match(p.filename, /^TMP224_.*_MD_/);
  assert.equal(sal.template, 'TMP221');
  assert.match(sal.filename, /^TMP221_.*_MD_/);
  assert.doesNotMatch(p.filename + sal.filename, /_SD_/);

  // Both go out under their own names.
  const client = new FakeClient();
  const sent = await sendBuiltBatches(result.batches, { createClient: () => client, query: sendQuery, env: SEND_ENV });
  assert.equal(sent.uploaded, 2);
  assert.equal(client.putCalls.filter((p) => /\/TMP221_/.test(p)).length, 1);
  assert.equal(client.putCalls.filter((p) => /\/TMP224_/.test(p)).length, 1);
});

test('salary: a salary row for a different portal batch does not affect this one', async () => {
  const mine = await seedBankBatch({ lines: [{ ref: 'MINE-001' }] });
  const other = await seedBankBatch({ released: false, lines: [{ ref: 'OTHER-001' }] });
  await flagSalary(other.portalBatchId);
  await flagSalary(uuidv4()); // an id that is not a batch at all
  assert.notEqual(mine.portalBatchId, other.portalBatchId);

  const result = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  assert.equal(result.batches.length, 1);
  assert.match(result.batches[0].filename, /^TMP224_.*_MD_/);
  assert.doesNotMatch(result.batches[0].filename, /TMP221|_SD_/);
  const t = await rows<{ template_id: string }>('SELECT template_id FROM equity_payment_batches');
  assert.deepEqual(t.map((x) => x.template_id), ['TMP224']);
});

test('salary: a dry run reports the TMP221 name too and still writes nothing', async () => {
  const b = await seedBankBatch({ lines: [{}] });
  await flagSalary(b.portalBatchId);
  const result = ok(await buildUgandaBankBatches({ dryRun: true, now: NOW }));
  assert.match(result.batches[0].filename, /^TMP221_.*_MD_/);
  assert.equal(await count('equity_payment_batches'), 0);
  assert.equal(await count('bank_transactions'), 0);
});

test('salary: the lookup runs inside the build transaction, on the same connection', async () => {
  await seedBankBatch({ lines: [{}] });
  ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  const begin = executed.findIndex((s) => /^BEGIN/i.test(s.trim()));
  const lookup = executed.findIndex((s) => /FROM equity_salary_batches/.test(s));
  const commit = executed.findIndex((s) => /^COMMIT/i.test(s.trim()));
  assert.ok(begin >= 0 && lookup > begin && commit > lookup, 'BEGIN < salary lookup < COMMIT');
});

// ---------------------------------------------------------------------------
// Fail closed
// ---------------------------------------------------------------------------

test('salary: a failing lookup fails the batch, builds and uploads nothing, and never falls back to TMP224', async () => {
  await seedBankBatch({ lines: [{}, {}] });
  failSalaryLookup = true;

  await assert.rejects(buildUgandaBankBatches({ dryRun: false, now: NOW }), /simulated salary lookup failure/);
  assert.equal(await count('equity_payment_batches'), 0);
  assert.equal(await count('bank_transactions'), 0);
  assert.equal((await rows<{ stage: string }>('SELECT stage FROM payment_lines'))[0].stage, 'payment_approved');

  // Through the combined cycle build the bank failure is contained: no file at all, so no upload.
  const { result } = await captureConsole(() => buildUgandaPortalAndBankBatches({ dryRun: false, now: NOW }));
  assert.equal(result.status, 'ok');
  const built = result as Extract<typeof result, { status: 'ok' }>;
  assert.equal(built.batches.length, 0, 'no TMP224 file was produced as a fallback');
  const client = new FakeClient();
  const sent = await sendBuiltBatches(built.batches, { createClient: () => client, query: sendQuery, env: SEND_ENV });
  assert.equal(sent.uploaded, 0);
  assert.equal(client.putCalls.length, 0, 'nothing uploaded');
  assert.equal(await count('equity_payment_batches'), 0);

  // The flag was never consulted successfully, so once it works the batch builds normally.
  failSalaryLookup = false;
  const again = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  assert.equal(again.batches.length, 1);
});

test('salary: a failing lookup for a SALARY batch also builds nothing (never a TMP224 salary file)', async () => {
  const b = await seedBankBatch({ lines: [{}] });
  await flagSalary(b.portalBatchId);
  failSalaryLookup = true;
  await assert.rejects(buildUgandaBankBatches({ dryRun: false, now: NOW }), /simulated salary lookup failure/);
  assert.equal(await count('equity_payment_batches'), 0);
});

test('salary: a missing equity_salary_batches table (migration 022 not applied) fails closed too', async () => {
  await seedBankBatch({ lines: [{}] });
  await db.exec('ALTER TABLE equity_salary_batches RENAME TO equity_salary_batches_gone');
  try {
    await assert.rejects(buildUgandaBankBatches({ dryRun: false, now: NOW }), /equity_salary_batches/);
    assert.equal(await count('equity_payment_batches'), 0);
  } finally {
    await db.exec('ALTER TABLE equity_salary_batches_gone RENAME TO equity_salary_batches');
  }
});

test('salary: a failing lookup in a run with a wallet batch leaves the wallet file untouched', async () => {
  await seedBankBatch({ lines: [{}] });
  await seedWalletBatch(1);
  failSalaryLookup = true;
  const { result } = await captureConsole(() => buildUgandaPortalAndBankBatches({ dryRun: false, now: NOW }));
  const built = result as Extract<typeof result, { status: 'ok' }>;
  assert.equal(built.batches.length, 1, 'only the wallet file');
  const client = new FakeClient();
  const sent = await sendBuiltBatches(built.batches, { createClient: () => client, query: sendQuery, env: SEND_ENV });
  assert.equal(sent.uploaded, 1);
  assert.equal(client.putCalls.length, 1);
  assert.equal(await count('equity_payment_batches'), 1);
});

// ---------------------------------------------------------------------------
// Rebuild
// ---------------------------------------------------------------------------

test('salary: rebuilding an unflagged batch is unchanged (name and bytes)', async () => {
  const r = await buildFixed(false);
  const rebuilt = await rebuildBatchFile(r.built.batchId as string);
  assert.equal(rebuilt.filename, r.built.filename);
  assert.match(rebuilt.filename, /^TMP224_.*_MD_/);
  assert.equal(rebuilt.plaintext, r.plaintext);
});

test('salary: a flag change after the build never renames a rebuilt file', async () => {
  // Flagged at build, flag removed afterwards: still TMP221, same name, same bytes.
  const sal = await buildFixed(true);
  await db.query('DELETE FROM equity_salary_batches WHERE portal_batch_id = $1', [sal.portalBatchId]);
  const rebuiltSal = await rebuildBatchFile(sal.built.batchId as string);
  assert.equal(rebuiltSal.filename, `${sal.stored.filename}.pgp`);
  assert.match(rebuiltSal.filename, /^TMP221_/);
  assert.equal(rebuiltSal.plaintext, sal.plaintext);

  // Unflagged at build, flagged afterwards: still TMP224.
  const plain = await buildFixed(false);
  await flagSalary(plain.portalBatchId);
  const rebuiltPlain = await rebuildBatchFile(plain.built.batchId as string);
  assert.equal(rebuiltPlain.filename, `${plain.stored.filename}.pgp`);
  assert.match(rebuiltPlain.filename, /^TMP224_/);
});

test('salary: a rebuild reads the stored template and does not consult the salary flag at all', async () => {
  const r = await buildFixed(true);
  executed = [];
  failSalaryLookup = true; // would throw if the rebuild touched equity_salary_batches
  const rebuilt = await rebuildBatchFile(r.built.batchId as string);
  assert.equal(rebuilt.filename, `${r.stored.filename}.pgp`);
  assert.ok(!executed.some((q) => /equity_salary_batches/.test(q)));
});
