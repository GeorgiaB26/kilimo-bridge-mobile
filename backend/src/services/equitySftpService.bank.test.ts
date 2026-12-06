/**
 * Bank (non-wallet) batches at send time: the bank-payments switch, mixed-file refusal and the
 * end-to-end build -> send path.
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
import { buildUgandaBankBatches } from './equityBankBatchService';
import { buildUgandaPortalBatches, type BuiltUgandaBatch } from './equityBatchService';
import {
  addBankSchema,
  createPortalTestDb,
  resetBankTestDb,
  seedBankFile,
  seedPayeeAccount,
  setBankPaymentsEnabled,
  type SeededPayee,
} from './equityPortalTestDb';
import {
  PORTAL_SEND_ERROR_BANK_DISABLED,
  PORTAL_SEND_ERROR_UPLOAD_FAILED,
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

function asBuilt(file: { uploadName: string; equityBatchId: string }, rows: number): BuiltUgandaBatch {
  return {
    batchId: file.equityBatchId,
    filename: file.uploadName,
    rowCount: rows,
    totalAmount: rows * 10000,
    encrypted: `-----BEGIN PGP MESSAGE-----\nbody-${file.uploadName}\n-----END PGP MESSAGE-----\n`,
  };
}

test('send: a bank file is uploaded and its lines marked sent while bank payments are ON', async () => {
  sendStatements = [];
  const file = await seedBankFile(db, 2);
  const client = new FakeClient();
  const result = await sendBuiltBatches([asBuilt(file, 2)], { createClient: () => client, query: sendQuery, env: SEND_ENV });
  assert.equal(result.uploaded, 1);
  assert.equal(client.putCalls.length, 1);
  const stages = await rows<{ stage: string }>('SELECT stage FROM payment_lines WHERE batch_id = $1', [file.portalBatchId]);
  assert.deepEqual(stages.map((s) => s.stage), ['sent', 'sent']);
  const txs = await rows<{ status: string }>('SELECT status::text AS status FROM bank_transactions WHERE batch_id = $1', [file.equityBatchId]);
  assert.deepEqual([...new Set(txs.map((t) => t.status))], ['processing']);
});

test('send: with bank payments OFF nothing is uploaded, the payments are released and the agent sees why', async () => {
  await setBankPaymentsEnabled(db, false);
  const file = await seedBankFile(db, 2);
  const client = new FakeClient();
  const result = await sendBuiltBatches([asBuilt(file, 2)], { createClient: () => client, query: sendQuery, env: SEND_ENV });
  assert.equal(result.uploaded, 0);
  assert.equal(result.failed, 1);
  assert.equal(client.putCalls.length, 0, 'no upload');
  const batch = (await rows<{ status: string; error_message: string }>('SELECT status, error_message FROM equity_payment_batches WHERE id = $1', [file.equityBatchId]))[0];
  assert.equal(batch.status, 'failed');
  assert.match(batch.error_message, /bank payments are not enabled/);
  const portal = (await rows<{ send_error: string }>('SELECT send_error FROM payment_batches WHERE id = $1', [file.portalBatchId]))[0];
  assert.equal(portal.send_error, PORTAL_SEND_ERROR_BANK_DISABLED);
  assert.notEqual(portal.send_error, PORTAL_SEND_ERROR_UPLOAD_FAILED);
  const txs = await rows<{ status: string; equity_error_code: string }>('SELECT status::text AS status, equity_error_code FROM bank_transactions WHERE batch_id = $1', [file.equityBatchId]);
  assert.ok(txs.every((t) => t.status === 'failed' && t.equity_error_code === 'UPLOAD_FAILED'));
  const stages = await rows<{ stage: string }>('SELECT stage FROM payment_lines WHERE batch_id = $1', [file.portalBatchId]);
  assert.deepEqual(stages.map((s) => s.stage), ['payment_approved', 'payment_approved']);
});

test('send: a missing settings row also blocks the upload', async () => {
  await db.exec('TRUNCATE bank_release_settings');
  const file = await seedBankFile(db, 1);
  const client = new FakeClient();
  const { result } = await captureConsole(() =>
    sendBuiltBatches([asBuilt(file, 1)], { createClient: () => client, query: sendQuery, env: SEND_ENV })
  );
  assert.equal(result.uploaded, 0);
  assert.equal(client.putCalls.length, 0);
});

test('send: a wallet file is unaffected by the switch and never even asks for it', async () => {
  await setBankPaymentsEnabled(db, false);
  sendStatements = [];
  const w = await seedWalletBatch(1);
  const built = ok(await buildUgandaPortalBatches({ dryRun: false, now: NOW }));
  assert.equal(built.batches.length, 1);
  const client = new FakeClient();
  const result = await sendBuiltBatches(built.batches, { createClient: () => client, query: sendQuery, env: SEND_ENV });
  assert.equal(result.uploaded, 1);
  assert.equal(client.putCalls.length, 1);
  assert.ok(!sendStatements.some((s) => s.includes('bank_release_settings')), 'wallet sends do not read the bank switch');
  const stage = (await rows<{ stage: string }>('SELECT stage FROM payment_lines WHERE id = $1', [w.lineIds[0]]))[0];
  assert.equal(stage.stage, 'sent');
});

test('send: a file that mixes wallet and bank transactions is never uploaded', async () => {
  const file = await seedBankFile(db, 2);
  await db.query(
    `UPDATE bank_transactions SET payment_method = 'wallet', recipient_phone = '0751000001'
      WHERE id = $1`,
    [file.txIds[0]]
  );
  const client = new FakeClient();
  const { result } = await captureConsole(() =>
    sendBuiltBatches([asBuilt(file, 2)], { createClient: () => client, query: sendQuery, env: SEND_ENV })
  );
  assert.equal(result.uploaded, 0);
  assert.equal(client.putCalls.length, 0);
  assert.equal(result.failed, 1);
});

test('send: the real build -> send path for a bank batch, end to end', async () => {
  await seedBankBatch({ lines: [{}, {}] });
  const built = ok(await buildUgandaBankBatches({ dryRun: false, now: NOW }));
  const client = new FakeClient();
  const result = await sendBuiltBatches(built.batches, { createClient: () => client, query: sendQuery, env: SEND_ENV });
  assert.equal(result.uploaded, 1);
  assert.equal(client.putCalls.length, 1);
  const stages = await rows<{ stage: string }>('SELECT stage FROM payment_lines');
  assert.deepEqual(stages.map((s) => s.stage), ['sent', 'sent']);
});
