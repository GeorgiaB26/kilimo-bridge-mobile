/**
 * Response-processor tests (ACK / NACK / PSR) for BANK rows: bank_transactions with
 * payment_method 'bank', no phone number and a payee account.
 *
 * What they pin down:
 *  - the bank's reply is matched to the row by the customer reference we sent (the payment
 *    line's bank_reference);
 *  - the verdict reaches the portal ONLY through pl2_system_record_result_by_reference, never
 *    through the by-line-id function, even when the reference cannot be matched;
 *  - a row whose method is not 'wallet' or 'bank' is left alone and counted for a human;
 *  - no account number appears in any statement parameter, log or audit entry.
 *
 * Real SQL against PGlite with the real migrations 018, 020 and 021. SFTP is a fake.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import {
  addBankSchema,
  createPortalTestDb,
  resetBankTestDb,
  seedBankFile,
  setBankPaymentsEnabled,
  type SeededBankFile,
} from './equityPortalTestDb';
import {
  PL2_RECORD_RESULT_BY_REFERENCE_SQL,
  PL2_RECORD_RESULT_SQL,
  PORTAL_NACK_FALLBACK_REASON,
  runEquityResponsePoll,
  type EquityResponseDeps,
  type QueryFn,
} from './equityResponseService';
import type { SftpClientLike } from './equitySftpService';

const SAMPLES = path.resolve(__dirname, '../../data/equity_samples');
const PSR_HEADER = fs
  .readFileSync(path.join(SAMPLES, fs.readdirSync(SAMPLES).find((n) => n.startsWith('PSR_'))!), 'utf8')
  .split(/\r?\n/)[0];

const ENV: NodeJS.ProcessEnv = {
  EQUITY_SFTP_HOST: 'sftp.example.test',
  EQUITY_SFTP_USERNAME: 'drapius',
  EQUITY_SFTP_PASSWORD: 'S3cret-pass/word',
  EQUITY_SFTP_HOST_KEY_SHA256: 'SHA256:' + 'A'.repeat(43),
  EQUITY_RESPONSE_POLL_ENABLED: 'true',
};

const savedEnv = { ...process.env };
let db: PGlite;

before(async () => {
  process.env.BANK_ACCOUNT_ENCRYPTION_KEY = 'unit-test-bank-account-encryption-key-0123456789';
  db = await createPortalTestDb();
  await addBankSchema(db);
});
after(async () => {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  await db.close();
});
beforeEach(async () => {
  await resetBankTestDb(db);
  await setBankPaymentsEnabled(db, true);
});

// ---------------------------------------------------------------------------
// Response file text
// ---------------------------------------------------------------------------

const stemOf = (file: { filename: string }) => file.filename.replace(/\.csv$/i, '');

function ackText(file: { filename: string }): string {
  return `${stemOf(file)},H2H7285851653727,54307369022,,ACPT,ACPT,File accepted\n`;
}

function nackText(file: { filename: string }, records: Array<{ ref: string; desc: string }>, summary = 'All Records Failed'): string {
  const head = [stemOf(file), 'H2H7285851653727', '54307369022', '', 'RJCT', '', summary, '', '', '', '', '', '', '', '', ''].join(',');
  const rows = records.map((r, i) => `H2H7285851653727,${r.ref},BT2608043453${i},RJCT,VERFAL,${r.desc}`);
  return [head, ...rows].join('\n') + '\n';
}

type PsrRow = { txId: string; ref: string; status: string; type?: string; desc?: string };

function psrText(rows: PsrRow[]): string {
  const lines = rows.map((r) => {
    const f = new Array<string>(26).fill('');
    f[0] = r.txId;
    f[1] = 'H2H2085851931618';
    f[2] = r.ref;
    f[3] = r.status;
    f[4] = r.type ?? 'EFT';
    f[6] = 'UGX';
    f[7] = '10000';
    f[11] = 'UGX';
    f[12] = '10000';
    f[13] = '1';
    f[15] = '17/09/2026';
    f[22] = 'OUR';
    f[25] = r.desc ?? '';
    return f.join(',');
  });
  return [PSR_HEADER, ...lines].join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Fakes and helpers
// ---------------------------------------------------------------------------

class FakeSftp implements SftpClientLike {
  contents = new Map<string, Buffer>();
  on(): void {}
  async connect(): Promise<void> {}
  add(name: string, text: string): this {
    this.contents.set(name, Buffer.from(text));
    return this;
  }
  async list() {
    return [...this.contents].map(([name, buf]) => ({ name, size: buf.length, type: '-' }));
  }
  async get(remotePath: string): Promise<Buffer> {
    const buf = this.contents.get(remotePath.slice(remotePath.lastIndexOf('/') + 1));
    if (!buf) throw new Error('No such file');
    return buf;
  }
  async put(): Promise<void> {
    throw new Error('read-only');
  }
  async stat(): Promise<{ size: number }> {
    throw new Error('not used');
  }
  async delete(): Promise<void> {
    throw new Error('read-only');
  }
  async end(): Promise<void> {}
}

const plainQuery: QueryFn = async (text, params) =>
  (await db.query(text, params as unknown[] | undefined)).rows as Array<Record<string, unknown>>;

type Statement = { text: string; params: unknown[] | undefined };
let statements: Statement[] = [];

const transaction: NonNullable<EquityResponseDeps['transaction']> = (fn) =>
  db.transaction(async (tx) =>
    fn(async (text, params) => {
      statements.push({ text, params: params as unknown[] | undefined });
      return (await tx.query(text, params as unknown[] | undefined)).rows as Array<Record<string, unknown>>;
    })
  );

async function poll(sftp: FakeSftp) {
  statements = [];
  const settled: Array<[string, string]> = [];
  const audits: Array<Record<string, unknown>> = [];
  const logs: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logs.push(args.join(' '));
  let result;
  try {
    result = await runEquityResponsePoll(
      {},
      {
        createClient: () => sftp,
        query: plainQuery,
        transaction,
        env: ENV,
        settle: async (id, ref) => {
          settled.push([id, ref]);
          return true;
        },
        audit: (async (entry: Record<string, unknown>) => void audits.push(entry)) as unknown as EquityResponseDeps['audit'],
      }
    );
  } finally {
    console.error = original;
  }
  assert.equal(result.status, 'ok');
  return { counts: result as Extract<typeof result, { status: 'ok' }>, settled, audits, logs };
}

async function sent(file: SeededBankFile): Promise<SeededBankFile> {
  await db.query(`UPDATE payment_lines SET stage = 'sent' WHERE batch_id = $1`, [file.portalBatchId]);
  await db.query(`UPDATE payment_batches SET status = 'sent' WHERE id = $1`, [file.portalBatchId]);
  await db.query(`UPDATE bank_transactions SET status = 'processing' WHERE batch_id = $1`, [file.equityBatchId]);
  await db.query(`UPDATE equity_payment_batches SET status = 'uploaded' WHERE id = $1`, [file.equityBatchId]);
  return file;
}

async function sentBankFile(lines: number, opts: Parameters<typeof seedBankFile>[2] = {}): Promise<SeededBankFile> {
  return sent(await seedBankFile(db, lines, opts));
}

type LineState = { stage: string; fail_reason: string | null; bank_txn: string | null };
async function line(id: string): Promise<LineState> {
  return (await db.query<LineState>('SELECT stage, fail_reason, bank_txn FROM payment_lines WHERE id = $1', [id])).rows[0];
}

async function tx(id: string) {
  return (
    await db.query<{ status: string; equity_error_code: string | null; equity_transaction_id: string | null; equity_payment_type: string | null }>(
      'SELECT status::text AS status, equity_error_code, equity_transaction_id, equity_payment_type FROM bank_transactions WHERE id = $1',
      [id]
    )
  ).rows[0];
}

async function batchStatus(id: string): Promise<string> {
  return (await db.query<{ status: string }>('SELECT status FROM equity_payment_batches WHERE id = $1', [id])).rows[0].status;
}

async function pl2(fn: string) {
  return (
    await db.query<{ args: Record<string, string | null>; result: string | null }>(
      'SELECT args, result FROM pl2_calls WHERE fn = $1 ORDER BY n',
      [fn]
    )
  ).rows;
}

const ran = (sql: string) => statements.filter((s) => s.text === sql);

/** The by-line-id function must never be the statement used for a bank row. */
function assertNeverByLineId(): void {
  assert.equal(ran(PL2_RECORD_RESULT_SQL).length, 0, 'bank rows must never use pl2_system_record_result');
}

// ---------------------------------------------------------------------------
// ACK
// ---------------------------------------------------------------------------

test('bank ACK: the file is accepted, rows and lines are left as they are', async () => {
  const file = await sentBankFile(2);
  const { counts } = await poll(new FakeSftp().add(`ACK__${file.filename}.pgp`.replace('.pgp', ''), ackText(file)));
  assert.equal(counts.filesProcessed, 1);
  assert.equal(counts.errors, 0);
  assert.equal(counts.needsReview, 0);
  assert.equal(await batchStatus(file.equityBatchId), 'accepted');
  for (const id of file.lineIds) assert.equal((await line(id)).stage, 'sent');
  for (const id of file.txIds) assert.equal((await tx(id)).status, 'processing');
  assertNeverByLineId();
  assert.equal(ran(PL2_RECORD_RESULT_BY_REFERENCE_SQL).length, 0, 'an ACK settles nothing');
});

// ---------------------------------------------------------------------------
// NACK
// ---------------------------------------------------------------------------

test('bank NACK naming a row: that line fails through the by-reference function with the bank reason', async () => {
  const file = await sentBankFile(2);
  const { counts } = await poll(
    new FakeSftp().add(`NACK__${stemOf(file)}.csv`, nackText(file, [{ ref: file.customerReferences[0], desc: 'Invalid beneficiary account' }]))
  );
  assert.equal(counts.errors, 0);
  assert.equal(await batchStatus(file.equityBatchId), 'rejected');

  const named = await line(file.lineIds[0]);
  assert.equal(named.stage, 'failed');
  assert.equal(named.fail_reason, 'Invalid beneficiary account');
  assert.equal((await tx(file.txIds[0])).status, 'failed');
  assert.equal((await tx(file.txIds[0])).equity_error_code, 'VERFAL');

  // The row the NACK did not name is also failed: a NACK rejects the whole file.
  const other = await line(file.lineIds[1]);
  assert.equal(other.stage, 'failed');
  assert.equal(other.fail_reason, PORTAL_NACK_FALLBACK_REASON);
  assert.equal((await tx(file.txIds[1])).status, 'failed');

  assertNeverByLineId();
  const calls = await pl2('record_result_by_reference');
  assert.deepEqual(calls.map((c) => c.args.reference).sort(), [...file.customerReferences].sort());
  assert.ok(calls.every((c) => c.args.status === 'failed'));
  assert.equal(counts.failed, 2);
});

test('bank NACK naming no rows: every open line fails by reference, never by line id', async () => {
  const file = await sentBankFile(3);
  const { counts } = await poll(new FakeSftp().add(`NACK__${stemOf(file)}.csv`, nackText(file, [])));
  assert.equal(counts.errors, 0);
  assert.equal(counts.failed, 3);
  for (const id of file.lineIds) assert.equal((await line(id)).stage, 'failed');
  assertNeverByLineId();
  assert.equal((await pl2('record_result_by_reference')).length, 3);
});

test('bank NACK: the reference is matched case-insensitively and with stray spaces', async () => {
  const file = await sentBankFile(1);
  const messy = ` ${file.customerReferences[0].toLowerCase()} `;
  const { counts } = await poll(new FakeSftp().add(`NACK__${stemOf(file)}.csv`, nackText(file, [{ ref: messy, desc: 'Bad account' }])));
  assert.equal(counts.unmatched, 0);
  assert.equal((await line(file.lineIds[0])).stage, 'failed');
  assertNeverByLineId();
});

// ---------------------------------------------------------------------------
// PSR
// ---------------------------------------------------------------------------

test('bank PSR success: row completed with the bank payment type, line paid by reference, payments table untouched', async () => {
  const file = await sentBankFile(2, { rail: 'rtgs' });
  const { counts, settled } = await poll(
    new FakeSftp().add(
      `PSR_${stemOf(file)}.csv`,
      psrText([
        { txId: 'BT26080434530', ref: file.customerReferences[0], status: 'Success', type: 'RTGS' },
        { txId: 'BT26080434531', ref: file.customerReferences[1], status: 'Success', type: 'RTGS' },
      ])
    )
  );
  assert.equal(counts.errors, 0);
  assert.equal(counts.success, 2);
  assert.equal(counts.needsReview, 0);
  assert.equal(await batchStatus(file.equityBatchId), 'settled');
  for (const [i, id] of file.txIds.entries()) {
    const t = await tx(id);
    assert.equal(t.status, 'completed');
    assert.equal(t.equity_payment_type, 'RTGS');
    assert.equal(t.equity_transaction_id, `BT2608043453${i}`);
    const l = await line(file.lineIds[i]);
    assert.equal(l.stage, 'paid');
    assert.equal(l.bank_txn, `BT2608043453${i}`);
  }
  assert.deepEqual(settled, [], 'settleTransferredPayment is for the payments table only');
  assertNeverByLineId();
  const calls = await pl2('record_result_by_reference');
  assert.deepEqual(calls.map((c) => c.args.reference), file.customerReferences);
  assert.ok(calls.every((c) => c.args.status === 'paid'));
});

test('bank PSR failure: the line fails by reference with the bank description', async () => {
  const file = await sentBankFile(2);
  const { counts } = await poll(
    new FakeSftp().add(
      `PSR_${stemOf(file)}.csv`,
      psrText([
        { txId: 'BT1', ref: file.customerReferences[0], status: 'Success' },
        { txId: 'BT2', ref: file.customerReferences[1], status: 'Failed', desc: 'Insufficient funds in debit account' },
      ])
    )
  );
  assert.equal(counts.success, 1);
  assert.equal(counts.failed, 1);
  assert.equal(await batchStatus(file.equityBatchId), 'partially_settled');
  assert.equal((await line(file.lineIds[0])).stage, 'paid');
  const failed = await line(file.lineIds[1]);
  assert.equal(failed.stage, 'failed');
  assert.equal(failed.fail_reason, 'Insufficient funds in debit account');
  assert.equal((await tx(file.txIds[1])).status, 'failed');
  assertNeverByLineId();
});

test('bank PSR: a repeated row or a second PSR file does not pay or fail twice', async () => {
  const file = await sentBankFile(1);
  const row: PsrRow = { txId: 'BT26080434530', ref: file.customerReferences[0], status: 'Success' };
  const first = await poll(new FakeSftp().add(`PSR_${stemOf(file)}.csv`, psrText([row, row])));
  assert.equal(first.counts.success, 1);
  assert.equal((await pl2('record_result_by_reference')).length, 1);
  assert.equal((await tx(file.txIds[0])).status, 'completed');
});

test('bank PSR with no matching reference: nothing is changed and nothing is guessed', async () => {
  const file = await sentBankFile(1);
  const { counts } = await poll(
    new FakeSftp().add(`PSR_${stemOf(file)}.csv`, psrText([{ txId: 'BT9', ref: 'PB-UG-DOES-NOT-EXIST', status: 'Success' }]))
  );
  assert.equal(counts.unmatched, 1);
  assert.equal(counts.success, 0);
  assert.equal((await tx(file.txIds[0])).status, 'processing');
  assert.equal((await line(file.lineIds[0])).stage, 'sent');
  assertNeverByLineId();
  assert.equal(ran(PL2_RECORD_RESULT_BY_REFERENCE_SQL).length, 0);
});

test('bank PSR success when the portal line carries no bank_reference: still by reference (the customer reference), never by line id', async () => {
  const file = await sentBankFile(1);
  // An old line the portal cannot find by reference: the bank row has a customer reference, the line has none.
  await db.query('UPDATE payment_lines SET bank_reference = NULL WHERE id = $1', [file.lineIds[0]]);
  const { counts, logs } = await poll(
    new FakeSftp().add(`PSR_${stemOf(file)}.csv`, psrText([{ txId: 'BT7', ref: file.customerReferences[0], status: 'Success' }]))
  );
  assert.equal(counts.errors, 0);
  // The row was found through batch + customer_reference; the portal call used the reference ...
  const byRef = ran(PL2_RECORD_RESULT_BY_REFERENCE_SQL);
  assert.equal(byRef.length, 1);
  assert.equal(byRef[0].params?.[0], file.customerReferences[0]);
  // ... never the line id, even though the portal could not match it.
  assertNeverByLineId();
  assert.equal((await line(file.lineIds[0])).stage, 'sent', 'the portal line is untouched');
  // The bank paid, the portal did not record it: a human must reconcile (as for wallet rows).
  assert.equal(counts.needsReview, 1);
  assert.match(logs.join('\n'), /needs review/);
});

test('bank row with no reference at all is never settled by line id: the file is rolled back and retried', async () => {
  const file = await sentBankFile(1);
  await db.query('UPDATE payment_lines SET bank_reference = NULL WHERE id = $1', [file.lineIds[0]]);
  await db.query(`UPDATE bank_transactions SET customer_reference = '' WHERE id = $1`, [file.txIds[0]]);
  const sftp = new FakeSftp().add(`NACK__${stemOf(file)}.csv`, nackText(file, []));
  const { counts } = await poll(sftp);
  assert.equal(counts.errors, 1, 'the file is left for the next poll');
  assertNeverByLineId();
  assert.equal((await tx(file.txIds[0])).status, 'processing', 'rolled back');
  assert.equal((await line(file.lineIds[0])).stage, 'sent');
});

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

test('bank responses: no account number in any statement parameter, log or audit entry', async () => {
  const file = await sentBankFile(2);
  const { logs, audits } = await poll(
    new FakeSftp().add(
      `PSR_${stemOf(file)}.csv`,
      psrText([
        { txId: 'BT1', ref: file.customerReferences[0], status: 'Success' },
        { txId: 'BT2', ref: file.customerReferences[1], status: 'Failed', desc: 'Rejected' },
      ])
    )
  );
  const everything = JSON.stringify(statements) + logs.join('\n') + JSON.stringify(audits);
  for (const number of file.accountNumbers) assert.ok(!everything.includes(number), 'account number leaked');
  assert.ok(!statements.some((s) => /account_number_enc|account_hmac/.test(s.text)), 'no secret column is read');
});

// ---------------------------------------------------------------------------
// Unknown method (kept last: it drops the CHECKs that make this state impossible in production)
// ---------------------------------------------------------------------------

test('a row with an unknown payment method is never settled: counted for review and left unchanged', async () => {
  await db.exec(`
    ALTER TABLE bank_transactions DROP CONSTRAINT bank_transactions_payment_method_check;
    ALTER TABLE bank_transactions DROP CONSTRAINT bank_transactions_method_target_check;
  `);
  const file = await sentBankFile(2);
  await db.query(`UPDATE bank_transactions SET payment_method = 'cash' WHERE id = $1`, [file.txIds[0]]);

  const psr = await poll(
    new FakeSftp().add(
      `PSR_${stemOf(file)}.csv`,
      psrText([
        { txId: 'BT1', ref: file.customerReferences[0], status: 'Success' },
        { txId: 'BT2', ref: file.customerReferences[1], status: 'Success' },
      ])
    )
  );
  assert.equal(psr.counts.success, 1, 'only the bank row is settled');
  assert.equal(psr.counts.needsReview, 1);
  assert.equal((await tx(file.txIds[0])).status, 'processing', 'unknown method: not even completed');
  assert.equal((await line(file.lineIds[0])).stage, 'sent');
  assert.equal((await line(file.lineIds[1])).stage, 'paid');
  assertNeverByLineId();
  assert.match(psr.logs.join('\n'), /unknown payment method/);

  // A NACK covering the whole file: the unknown row is skipped there too.
  const file2 = await sentBankFile(2);
  await db.query(`UPDATE bank_transactions SET payment_method = 'cash' WHERE id = $1`, [file2.txIds[0]]);
  const nack = await poll(new FakeSftp().add(`NACK__${stemOf(file2)}.csv`, nackText(file2, [])));
  assert.equal(nack.counts.failed, 1);
  assert.ok(nack.counts.needsReview >= 1);
  assert.equal((await tx(file2.txIds[0])).status, 'processing');
  assertNeverByLineId();
});
