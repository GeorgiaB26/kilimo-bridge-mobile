/**
 * Service tests against an in-memory fake of the three tables involved. pg's Pool.prototype.query
 * and .connect are stubbed (same approach as the other service tests); the real database is never
 * touched and DATABASE_URL points nowhere.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { Pool } from 'pg';

process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test';
const KEY = 'k'.repeat(48);
process.env.BANK_ACCOUNT_ENCRYPTION_KEY = KEY;

import {
  createPayeeBankAccount,
  decryptPayeeAccountForFileBuild,
  listPayeeBankAccounts,
  PayeeBankAccountError,
  retirePayeeBankAccount,
  verifyPayeeBankAccount,
  type PayeeActor,
  type PayeeErrorCode,
} from './payeeBankAccountService';

const FARMER_A = '11111111-1111-4111-8111-111111111111';
const FARMER_B = '22222222-2222-4222-8222-222222222222';
const FARMER_NORTH = '33333333-3333-4333-8333-333333333333';
const CREATOR = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const VERIFIER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const ADMIN_CREATOR: PayeeActor = { userId: CREATOR, role: 'admin', ip: '10.0.0.1' };
const ADMIN_VERIFIER: PayeeActor = { userId: VERIFIER, role: 'banking_admin' };
const AGENT: PayeeActor = { userId: CREATOR, role: 'agent', region: 'Central', district: 'Kampala' };

const ACCOUNT = '0460193871411';
const INPUT = {
  farmerId: FARMER_A,
  holderName: 'Jane Farmer',
  bankName: 'Equity Bank',
  accountNumber: ACCOUNT,
  bankCode: '0401',
  country: 'UG',
  currency: 'UGX',
};

type Row = Record<string, any>;
type Db = { rows: Row[]; audits: Row[] };

let db: Db;
let snapshots: Db[];
let failAuditInsert = false;
let forceUniqueViolation = false;
let sqlLog: string[] = [];
let consoleOutput: string[] = [];

const FARMERS: Record<string, { district: string }> = {
  [FARMER_A]: { district: 'Kampala' },
  [FARMER_B]: { district: 'Kampala' },
  [FARMER_NORTH]: { district: 'Gulu' },
};

const PUBLIC = ['id', 'holder_name', 'bank_name', 'bank_code', 'account_last4', 'currency', 'status'];
const pick = (row: Row, cols: string[]): Row => Object.fromEntries(cols.map((c) => [c, row[c]]));

function exec(text: string, params: unknown[] = []): { rows: Row[] } {
  const sql = text.replace(/\s+/g, ' ').trim();
  sqlLog.push(sql);

  if (sql === 'BEGIN') {
    snapshots.push({ rows: db.rows.map((r) => ({ ...r })), audits: db.audits.map((a) => ({ ...a })) });
    return { rows: [] };
  }
  if (sql === 'COMMIT') {
    snapshots.pop();
    return { rows: [] };
  }
  if (sql === 'ROLLBACK') {
    const snap = snapshots.pop();
    if (snap) db = snap;
    return { rows: [] };
  }

  // farmer lookups
  let m = /^SELECT farmer_id FROM farmers WHERE farmer_id = \$1 AND district = \$2$/.exec(sql);
  if (m) {
    const f = FARMERS[String(params[0])];
    return { rows: f && f.district === params[1] ? [{ farmer_id: params[0] }] : [] };
  }
  if (/^SELECT farmer_id FROM farmers WHERE farmer_id = \$1$/.test(sql)) {
    return { rows: FARMERS[String(params[0])] ? [{ farmer_id: params[0] }] : [] };
  }

  if (/^INSERT INTO audit_logs/.test(sql)) {
    if (failAuditInsert) throw new Error('audit insert failed');
    db.audits.push({
      user_id: params[1], user_role: params[2], action: params[3], category: params[4],
      resource_type: params[5], resource_id: params[6], details: params[7], ip_address: params[8],
    });
    return { rows: [] };
  }

  if (/^SELECT id FROM payee_bank_accounts WHERE account_hmac = \$1/.test(sql)) {
    return {
      rows: db.rows
        .filter((r) => r.account_hmac === params[0] && ['pending', 'verified'].includes(r.status))
        .map((r) => ({ id: r.id })),
    };
  }

  if (/^INSERT INTO payee_bank_accounts/.test(sql)) {
    if (forceUniqueViolation) {
      const err = new Error('duplicate key value violates unique constraint') as Error & { code: string };
      err.code = '23505';
      throw err;
    }
    const [id, farmer_id, holder_name, bank_name, bank_code, branch, swift_bic, iban_enc, country,
      currency, account_number_enc, key_version, account_last4, account_hmac, created_by] = params as any[];
    const row: Row = {
      id, farmer_id, payee_type: 'farmer', holder_name, bank_name, bank_code, branch, swift_bic,
      iban_enc, country, currency, account_number_enc, key_version, account_last4, account_hmac,
      status: 'pending', created_by, verified_by: null, verified_at: null, retired_at: null,
    };
    db.rows.push(row);
    return { rows: [pick(row, PUBLIC)] };
  }

  if (/^SELECT id, farmer_id, status, created_by, account_last4 FROM payee_bank_accounts WHERE id = \$1 FOR UPDATE$/.test(sql)) {
    const r = db.rows.find((x) => x.id === params[0]);
    return { rows: r ? [pick(r, ['id', 'farmer_id', 'status', 'created_by', 'account_last4'])] : [] };
  }

  if (/^UPDATE payee_bank_accounts SET status = 'verified'/.test(sql)) {
    const r = db.rows.find((x) => x.id === params[0])!;
    r.status = 'verified';
    r.verified_by = params[1];
    r.verified_at = new Date();
    return { rows: [pick(r, PUBLIC)] };
  }
  if (/^UPDATE payee_bank_accounts SET status = 'retired'/.test(sql)) {
    const r = db.rows.find((x) => x.id === params[0])!;
    r.status = 'retired';
    r.retired_at = new Date();
    return { rows: [pick(r, PUBLIC)] };
  }

  if (/^SELECT id, holder_name, bank_name, bank_code, account_last4, currency, status FROM payee_bank_accounts WHERE farmer_id = \$1/.test(sql)) {
    return {
      rows: db.rows
        .filter((r) => r.farmer_id === params[0] && (params[1] === undefined || r.status === params[1]))
        .map((r) => pick(r, PUBLIC)),
    };
  }

  if (/^SELECT id, farmer_id, holder_name, bank_name, bank_code, branch, swift_bic, iban_enc,/.test(sql)) {
    const r = db.rows.find((x) => x.id === params[0]);
    return { rows: r ? [{ ...r }] : [] };
  }

  throw new Error(`Unexpected SQL in test: ${sql}`);
}

beforeEach(() => {
  db = { rows: [], audits: [] };
  snapshots = [];
  failAuditInsert = false;
  forceUniqueViolation = false;
  sqlLog = [];
  consoleOutput = [];
  process.env.BANK_ACCOUNT_ENCRYPTION_KEY = KEY;
  mock.method(Pool.prototype, 'query', async (text: unknown, params?: unknown) =>
    exec(String(text), (params as unknown[]) ?? [])
  );
  mock.method(Pool.prototype, 'connect', async () => ({
    query: async (text: unknown, params?: unknown) => exec(String(text), (params as unknown[]) ?? []),
    release: () => undefined,
  }));
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    mock.method(console, level, (...args: unknown[]) => {
      consoleOutput.push(args.map(String).join(' '));
    });
  }
});

afterEach(() => {
  mock.restoreAll();
});

async function expectCode(promise: Promise<unknown>, code: PayeeErrorCode): Promise<PayeeBankAccountError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof PayeeBankAccountError, `expected PayeeBankAccountError, got ${String(err)}`);
    assert.equal(err.code, code);
    return err;
  }
  assert.fail(`expected ${code}`);
}

const writes = (): string[] => sqlLog.filter((s) => /^(INSERT|UPDATE)/.test(s));

// ---------------------------------------------------------------------------

test('create stores a pending row, returns only the public fields, and encrypts the number', async () => {
  const out = await createPayeeBankAccount(ADMIN_CREATOR, INPUT);
  assert.deepEqual(Object.keys(out).sort(), [...PUBLIC].sort());
  assert.equal(out.status, 'pending');
  assert.equal(out.account_last4, '1411');
  assert.equal(out.bank_code, '0401');
  assert.equal(out.holder_name, 'Jane Farmer');

  const row = db.rows[0];
  assert.ok(row.account_number_enc.startsWith('v1:'));
  assert.equal(row.key_version, 1);
  assert.equal(row.created_by, CREATOR);
  assert.match(row.account_hmac, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(row).includes(ACCOUNT), 'full number is not stored anywhere in the row');
  assert.ok(!JSON.stringify(out).includes(ACCOUNT));
  assert.ok(!JSON.stringify(out).includes('v1:'));
});

test('create writes one audit row with ids and last 4 only, in the same transaction', async () => {
  const out = await createPayeeBankAccount(ADMIN_CREATOR, INPUT);
  assert.equal(db.audits.length, 1);
  const a = db.audits[0];
  assert.equal(a.action, 'payee_bank_account.create');
  assert.equal(a.category, 'financial');
  assert.equal(a.resource_id, out.id);
  assert.equal(a.user_id, CREATOR);
  const details = JSON.parse(a.details as string);
  assert.deepEqual(details, { payee_bank_account_id: out.id, farmer_id: FARMER_A, account_last4: '1411' });
  const all = JSON.stringify(a);
  for (const secret of [ACCOUNT, '046019', 'Jane Farmer', 'Equity Bank', '0401', 'v1:']) {
    assert.ok(!all.includes(secret), `audit leaked ${secret}`);
  }
  const begin = sqlLog.indexOf('BEGIN');
  const commit = sqlLog.indexOf('COMMIT');
  const auditAt = sqlLog.findIndex((s) => s.startsWith('INSERT INTO audit_logs'));
  assert.ok(begin >= 0 && auditAt > begin && commit > auditAt, 'audit is inside the transaction');
});

test('if the audit row cannot be written, the account is not created', async () => {
  failAuditInsert = true;
  await assert.rejects(createPayeeBankAccount(ADMIN_CREATOR, INPUT), /audit insert failed/);
  assert.equal(db.rows.length, 0);
});

test('invalid input is rejected before anything is written', async () => {
  const err = await expectCode(
    createPayeeBankAccount(ADMIN_CREATOR, { ...INPUT, accountNumber: 460193871411, bankCode: 401 }),
    'PBA_VALIDATION'
  );
  assert.deepEqual(err.issues?.map((i) => i.code), ['PBA_ACCOUNT_NOT_STRING', 'PBA_BANK_CODE_NOT_STRING']);
  assert.deepEqual(writes(), []);
  assert.equal(sqlLog.length, 0, 'no database access at all');
});

test('the same account number cannot be registered for another payee (HMAC), or twice for one', async () => {
  await createPayeeBankAccount(ADMIN_CREATOR, INPUT);
  const other = await expectCode(
    createPayeeBankAccount(ADMIN_CREATOR, { ...INPUT, farmerId: FARMER_B, accountNumber: ` ${ACCOUNT} ` }),
    'PBA_DUPLICATE_ACCOUNT'
  );
  assert.ok(!other.message.includes(ACCOUNT));
  await expectCode(createPayeeBankAccount(ADMIN_CREATOR, INPUT), 'PBA_DUPLICATE_ACCOUNT');
  assert.equal(db.rows.length, 1);
  // a different number is fine
  await createPayeeBankAccount(ADMIN_CREATOR, { ...INPUT, farmerId: FARMER_B, accountNumber: '0460193871412' });
  assert.equal(db.rows.length, 2);
});

test('a retired account frees its number for a replacement row (edit = retire + add)', async () => {
  const first = await createPayeeBankAccount(ADMIN_CREATOR, INPUT);
  await retirePayeeBankAccount(ADMIN_VERIFIER, first.id);
  const second = await createPayeeBankAccount(ADMIN_CREATOR, { ...INPUT, holderName: 'Jane A. Farmer' });
  assert.notEqual(second.id, first.id);
  assert.equal(db.rows.length, 2);
  assert.equal(db.rows[0].holder_name, 'Jane Farmer', 'old row is never edited');
});

test('the unique-index backstop is mapped to a duplicate error', async () => {
  forceUniqueViolation = true;
  await expectCode(createPayeeBankAccount(ADMIN_CREATOR, INPUT), 'PBA_DUPLICATE_ACCOUNT');
  assert.equal(db.rows.length, 0);
});

test('unknown farmer is 404; an agent outside their district is refused', async () => {
  await expectCode(
    createPayeeBankAccount(ADMIN_CREATOR, { ...INPUT, farmerId: '99999999-9999-4999-8999-999999999999' }),
    'PBA_FARMER_NOT_FOUND'
  );
  await expectCode(createPayeeBankAccount(AGENT, { ...INPUT, farmerId: FARMER_NORTH }), 'PBA_FARMER_OUT_OF_SCOPE');
  assert.deepEqual(writes(), []);
  const ok = await createPayeeBankAccount(AGENT, INPUT);
  assert.equal(ok.status, 'pending');
});

test('create fails closed with a clear code when the encryption key is not configured', async () => {
  delete process.env.BANK_ACCOUNT_ENCRYPTION_KEY;
  await expectCode(createPayeeBankAccount(ADMIN_CREATOR, INPUT), 'PBA_KEY_NOT_CONFIGURED');
  assert.equal(db.rows.length, 0);
});

// ---------------------------------------------------------------------------

test('verify: a different user verifies a pending account and it is audited', async () => {
  const created = await createPayeeBankAccount(ADMIN_CREATOR, INPUT);
  const out = await verifyPayeeBankAccount(ADMIN_VERIFIER, created.id);
  assert.equal(out.status, 'verified');
  assert.deepEqual(Object.keys(out).sort(), [...PUBLIC].sort());
  assert.equal(db.rows[0].verified_by, VERIFIER);

  const a = db.audits[1];
  assert.equal(a.action, 'payee_bank_account.verify');
  assert.equal(a.user_id, VERIFIER);
  assert.deepEqual(JSON.parse(a.details as string), {
    payee_bank_account_id: created.id,
    farmer_id: FARMER_A,
    account_last4: '1411',
    created_by: CREATOR,
  });
  assert.ok(!JSON.stringify(a).includes(ACCOUNT));
});

test('verify: the creator cannot verify their own account (any case of the id)', async () => {
  const created = await createPayeeBankAccount(ADMIN_CREATOR, INPUT);
  await expectCode(verifyPayeeBankAccount({ userId: CREATOR, role: 'super_admin' }, created.id), 'PBA_SELF_VERIFY');
  await expectCode(
    verifyPayeeBankAccount({ userId: CREATOR.toUpperCase(), role: 'super_admin' }, created.id),
    'PBA_SELF_VERIFY'
  );
  assert.equal(db.rows[0].status, 'pending');
  assert.equal(db.audits.length, 1, 'no verify audit for a refused attempt');
});

test('verify: only pending accounts, and unknown ids are 404', async () => {
  const created = await createPayeeBankAccount(ADMIN_CREATOR, INPUT);
  await verifyPayeeBankAccount(ADMIN_VERIFIER, created.id);
  await expectCode(verifyPayeeBankAccount({ userId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', role: 'admin' }, created.id), 'PBA_INVALID_STATE');
  await expectCode(verifyPayeeBankAccount(ADMIN_VERIFIER, '99999999-9999-4999-8999-999999999999'), 'PBA_NOT_FOUND');
  await expectCode(verifyPayeeBankAccount(ADMIN_VERIFIER, 'not-a-uuid'), 'PBA_VALIDATION');
});

test('retire: pending or verified accounts retire once, with an audit row', async () => {
  const created = await createPayeeBankAccount(ADMIN_CREATOR, INPUT);
  const out = await retirePayeeBankAccount(ADMIN_VERIFIER, created.id);
  assert.equal(out.status, 'retired');
  assert.ok(db.rows[0].retired_at);
  const a = db.audits[1];
  assert.equal(a.action, 'payee_bank_account.retire');
  assert.deepEqual(JSON.parse(a.details as string), {
    payee_bank_account_id: created.id,
    farmer_id: FARMER_A,
    account_last4: '1411',
  });
  await expectCode(retirePayeeBankAccount(ADMIN_VERIFIER, created.id), 'PBA_INVALID_STATE');
  await expectCode(verifyPayeeBankAccount(ADMIN_VERIFIER, created.id), 'PBA_INVALID_STATE');
});

test('retire: an agent cannot retire an account outside their district', async () => {
  const created = await createPayeeBankAccount(ADMIN_CREATOR, { ...INPUT, farmerId: FARMER_NORTH });
  await expectCode(retirePayeeBankAccount(AGENT, created.id), 'PBA_FARMER_OUT_OF_SCOPE');
  assert.equal(db.rows[0].status, 'pending');
});

// ---------------------------------------------------------------------------

test('list returns masked public rows only and never selects ciphertext', async () => {
  const created = await createPayeeBankAccount(ADMIN_CREATOR, { ...INPUT, iban: 'GB29NWBK60161331926819' });
  const rows = await listPayeeBankAccounts(ADMIN_VERIFIER, { farmerId: FARMER_A });
  assert.deepEqual(rows, [
    {
      id: created.id,
      holder_name: 'Jane Farmer',
      bank_name: 'Equity Bank',
      bank_code: '0401',
      account_last4: '1411',
      currency: 'UGX',
      status: 'pending',
    },
  ]);
  const listSql = sqlLog.find((s) => /FROM payee_bank_accounts WHERE farmer_id/.test(s))!;
  assert.doesNotMatch(listSql, /\*|_enc|hmac|iban/);
  assert.ok(!JSON.stringify(rows).includes(ACCOUNT));
  assert.deepEqual(await listPayeeBankAccounts(ADMIN_VERIFIER, { farmerId: FARMER_A, status: 'verified' }), []);
  await expectCode(listPayeeBankAccounts(ADMIN_VERIFIER, { farmerId: FARMER_A, status: 'bogus' }), 'PBA_VALIDATION');
  await expectCode(listPayeeBankAccounts(ADMIN_VERIFIER, { farmerId: '' }), 'PBA_VALIDATION');
  await expectCode(listPayeeBankAccounts(AGENT, { farmerId: FARMER_NORTH }), 'PBA_FARMER_OUT_OF_SCOPE');
});

// ---------------------------------------------------------------------------

test('decryptPayeeAccountForFileBuild returns the full number for a verified account only', async () => {
  const created = await createPayeeBankAccount(ADMIN_CREATOR, { ...INPUT, iban: 'gb29 nwbk 6016 1331 9268 19' });
  await expectCode(decryptPayeeAccountForFileBuild(created.id), 'PBA_NOT_VERIFIED');
  await verifyPayeeBankAccount(ADMIN_VERIFIER, created.id);
  const full = await decryptPayeeAccountForFileBuild(created.id);
  assert.equal(full.accountNumber, ACCOUNT, 'leading zero preserved');
  assert.equal(full.iban, 'GB29NWBK60161331926819');
  assert.equal(full.bankCode, '0401');
  assert.equal(full.accountLast4, '1411');
  await retirePayeeBankAccount(ADMIN_VERIFIER, created.id);
  await expectCode(decryptPayeeAccountForFileBuild(created.id), 'PBA_NOT_VERIFIED');
  await expectCode(decryptPayeeAccountForFileBuild('99999999-9999-4999-8999-999999999999'), 'PBA_NOT_FOUND');
});

test('a ciphertext copied onto another row does not decrypt', async () => {
  const a = await createPayeeBankAccount(ADMIN_CREATOR, INPUT);
  const b = await createPayeeBankAccount(ADMIN_CREATOR, { ...INPUT, farmerId: FARMER_B, accountNumber: '0460193871412' });
  await verifyPayeeBankAccount(ADMIN_VERIFIER, b.id);
  db.rows.find((r) => r.id === b.id)!.account_number_enc = db.rows.find((r) => r.id === a.id)!.account_number_enc;
  await assert.rejects(decryptPayeeAccountForFileBuild(b.id), /could not be decrypted/);
});

test('without the key a verified account cannot be decrypted (fails closed)', async () => {
  const created = await createPayeeBankAccount(ADMIN_CREATOR, INPUT);
  await verifyPayeeBankAccount(ADMIN_VERIFIER, created.id);
  delete process.env.BANK_ACCOUNT_ENCRYPTION_KEY;
  await expectCode(decryptPayeeAccountForFileBuild(created.id), 'PBA_KEY_NOT_CONFIGURED');
});

test('nothing is ever written to the console with the account number or ciphertext in it', async () => {
  const created = await createPayeeBankAccount(ADMIN_CREATOR, INPUT);
  await verifyPayeeBankAccount(ADMIN_VERIFIER, created.id);
  await decryptPayeeAccountForFileBuild(created.id);
  await createPayeeBankAccount(ADMIN_CREATOR, INPUT).catch(() => undefined);
  const out = consoleOutput.join('\n');
  assert.ok(!out.includes(ACCOUNT));
  assert.ok(!out.includes('v1:'));
});
