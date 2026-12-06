/**
 * /api/payee-bank-accounts: role gates, responses and no-decrypt guarantees. Runs the real router
 * and authenticate middleware behind a real express server on an ephemeral port. pg's
 * Pool.prototype.query/.connect are stubbed with a tiny in-memory fake; the database is never touched.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, afterEach, before, beforeEach, mock, test } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import { Pool } from 'pg';

process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test';
process.env.JWT_SECRET = 'payee-route-test-secret-not-for-production-use-0123456789';
process.env.BANK_ACCOUNT_ENCRYPTION_KEY = 'r'.repeat(48);

const FARMER = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '0460193871411';

const USERS: Record<string, { role: string; district?: string }> = {
  'u-farmer': { role: 'farmer' },
  'u-agent': { role: 'agent', district: 'Kampala' },
  'u-banking-agent': { role: 'banking_agent' },
  'u-banking-admin': { role: 'banking_admin' },
  'u-admin': { role: 'admin' },
  'u-super-admin': { role: 'super_admin' },
  'u-platform-admin': { role: 'platform_admin' },
};

type Row = Record<string, any>;
let rows: Row[] = [];
let sqlLog: string[] = [];
let server: Server;
let baseUrl: string;

const PUBLIC = ['id', 'holder_name', 'bank_name', 'bank_code', 'account_last4', 'currency', 'status'];
const pick = (r: Row, cols: string[]): Row => Object.fromEntries(cols.map((c) => [c, r[c]]));

function exec(text: string, params: unknown[] = []): { rows: Row[] } {
  const sql = text.replace(/\s+/g, ' ').trim();
  sqlLog.push(sql);
  if (/FROM users WHERE user_id = \$1/.test(sql)) {
    const u = USERS[String(params[0])];
    if (!u) return { rows: [] };
    return {
      rows: [{
        user_id: String(params[0]), phone_number: '+256700000000', name: 'Test User', role: u.role,
        farmer_id: null, district: u.district ?? null, region: null, aggregation_center: null,
      }],
    };
  }
  if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] };
  if (/^SELECT farmer_id FROM farmers WHERE farmer_id = \$1 AND district = \$2$/.test(sql)) {
    return { rows: params[0] === FARMER && params[1] === 'Kampala' ? [{ farmer_id: FARMER }] : [] };
  }
  if (/^SELECT farmer_id FROM farmers WHERE farmer_id = \$1$/.test(sql)) {
    return { rows: params[0] === FARMER ? [{ farmer_id: FARMER }] : [] };
  }
  if (/^INSERT INTO audit_logs/.test(sql)) return { rows: [] };
  if (/^SELECT id FROM payee_bank_accounts WHERE account_hmac/.test(sql)) {
    return { rows: rows.filter((r) => r.account_hmac === params[0]).map((r) => ({ id: r.id })) };
  }
  if (/^INSERT INTO payee_bank_accounts/.test(sql)) {
    const p = params as any[];
    const row: Row = {
      id: p[0], farmer_id: p[1], holder_name: p[2], bank_name: p[3], bank_code: p[4], currency: p[9],
      account_number_enc: p[10], account_last4: p[12], account_hmac: p[13], status: 'pending', created_by: p[14],
    };
    rows.push(row);
    return { rows: [pick(row, PUBLIC)] };
  }
  if (/FROM payee_bank_accounts WHERE id = \$1 FOR UPDATE$/.test(sql)) {
    const r = rows.find((x) => x.id === params[0]);
    return { rows: r ? [pick(r, ['id', 'farmer_id', 'status', 'created_by', 'account_last4'])] : [] };
  }
  if (/^UPDATE payee_bank_accounts SET status = 'verified'/.test(sql)) {
    const r = rows.find((x) => x.id === params[0])!;
    r.status = 'verified';
    return { rows: [pick(r, PUBLIC)] };
  }
  if (/^UPDATE payee_bank_accounts SET status = 'retired'/.test(sql)) {
    const r = rows.find((x) => x.id === params[0])!;
    r.status = 'retired';
    return { rows: [pick(r, PUBLIC)] };
  }
  if (/^SELECT id, holder_name, bank_name, bank_code, account_last4, currency, status FROM payee_bank_accounts WHERE farmer_id/.test(sql)) {
    return { rows: rows.filter((r) => r.farmer_id === params[0]).map((r) => pick(r, PUBLIC)) };
  }
  return { rows: [] };
}

before(async () => {
  const { default: payeeRoutes } = await import('./payeeBankAccounts');
  const app = express();
  app.set('trust proxy', true); // lets each call use its own client IP, so the rate limiter does not interfere
  app.use(express.json());
  app.use('/api/payee-bank-accounts', payeeRoutes);
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  rows = [];
  sqlLog = [];
  mock.method(Pool.prototype, 'query', async (text: unknown, params?: unknown) =>
    exec(String(text), (params as unknown[]) ?? [])
  );
  mock.method(Pool.prototype, 'connect', async () => ({
    query: async (text: unknown, params?: unknown) => exec(String(text), (params as unknown[]) ?? []),
    release: () => undefined,
  }));
});

afterEach(() => {
  mock.restoreAll();
});

function tokenFor(userId: string): string {
  return jwt.sign({ userId }, process.env.JWT_SECRET as string, { expiresIn: '5m' });
}

let clientCounter = 0;

async function call(
  method: 'GET' | 'POST',
  route: string,
  userId?: string,
  body?: unknown
): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`${baseUrl}/api/payee-bank-accounts${route}`, {
    method,
    headers: {
      'X-Forwarded-For': `10.${Math.floor(clientCounter / 250)}.${clientCounter++ % 250}.1`,
      ...(userId ? { Authorization: `Bearer ${tokenFor(userId)}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: res.status, json, text };
}

const BODY = {
  farmerId: FARMER,
  holderName: 'Jane Farmer',
  bankName: 'Equity Bank',
  accountNumber: ACCOUNT,
  bankCode: '0401',
  country: 'UG',
  currency: 'UGX',
};

const SOME_ID = '99999999-9999-4999-8999-999999999999';
const touchedPayeeData = (): boolean => sqlLog.some((s) => /payee_bank_accounts/.test(s));
const roleDenied = (r: { status: number; json: any }): boolean => r.status === 403 && !r.json?.code;

// ---------------------------------------------------------------------------

test('unauthenticated requests get 401 on every route', async () => {
  for (const [m, p, b] of [
    ['POST', '/', BODY],
    ['GET', `/?farmer_id=${FARMER}`],
    ['POST', `/${SOME_ID}/verify`, {}],
    ['POST', `/${SOME_ID}/retire`, {}],
  ] as const) {
    assert.equal((await call(m, p, undefined, b)).status, 401, `${m} ${p}`);
  }
  assert.equal(touchedPayeeData(), false);
});

const ALLOWED: Record<string, string[]> = {
  create: ['u-agent', 'u-admin', 'u-super-admin', 'u-platform-admin'],
  verify: ['u-banking-admin', 'u-admin', 'u-super-admin', 'u-platform-admin'],
  retire: ['u-agent', 'u-banking-admin', 'u-admin', 'u-super-admin', 'u-platform-admin'],
  list: ['u-agent', 'u-banking-agent', 'u-banking-admin', 'u-admin', 'u-super-admin', 'u-platform-admin'],
};

test('role gates: each route allows exactly its roles; others get 403 without touching payee data', async () => {
  for (const user of Object.keys(USERS)) {
    const attempts: Array<[string, () => Promise<{ status: number; json: any }>]> = [
      ['create', () => call('POST', '/', user, BODY)],
      ['verify', () => call('POST', `/${SOME_ID}/verify`, user, {})],
      ['retire', () => call('POST', `/${SOME_ID}/retire`, user, {})],
      ['list', () => call('GET', `/?farmer_id=${FARMER}`, user)],
    ];
    for (const [route, run] of attempts) {
      sqlLog = [];
      const r = await run();
      const allowed = ALLOWED[route].includes(user);
      assert.equal(roleDenied(r), !allowed, `${user} ${route}: status ${r.status}`);
      if (!allowed) assert.equal(touchedPayeeData(), false, `${user} ${route} touched payee data`);
    }
  }
});

test('create returns 201 with the public fields only', async () => {
  const r = await call('POST', '/', 'u-admin', BODY);
  assert.equal(r.status, 201);
  assert.deepEqual(Object.keys(r.json.account).sort(), [...PUBLIC].sort());
  assert.equal(r.json.account.status, 'pending');
  assert.equal(r.json.account.account_last4, '1411');
  assert.ok(!r.text.includes(ACCOUNT));
  assert.ok(!r.text.includes('v1:'));
  assert.ok(!/hmac|_enc|iban/i.test(r.text));
});

test('create with a bad body is 400 with issue codes and a masked number', async () => {
  const r = await call('POST', '/', 'u-admin', { ...BODY, accountNumber: '0460-1938-7141', bankCode: 401 });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'PBA_VALIDATION');
  assert.deepEqual(r.json.issues.map((i: any) => i.code), ['PBA_ACCOUNT_INVALID', 'PBA_BANK_CODE_NOT_STRING']);
  assert.ok(!r.text.includes('0460-1938'));
});

test('duplicate account is 409', async () => {
  assert.equal((await call('POST', '/', 'u-admin', BODY)).status, 201);
  const r = await call('POST', '/', 'u-super-admin', BODY);
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'PBA_DUPLICATE_ACCOUNT');
});

test('full lifecycle over HTTP: create, list, creator cannot verify, other admin verifies, retire', async () => {
  const created = (await call('POST', '/', 'u-admin', BODY)).json.account;

  const listed = await call('GET', `/?farmer_id=${FARMER}`, 'u-banking-agent');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json.accounts, [created]);
  assert.ok(!listed.text.includes(ACCOUNT));

  const self = await call('POST', `/${created.id}/verify`, 'u-admin', {});
  assert.equal(self.status, 403);
  assert.equal(self.json.code, 'PBA_SELF_VERIFY');

  const verified = await call('POST', `/${created.id}/verify`, 'u-banking-admin', {});
  assert.equal(verified.status, 200);
  assert.equal(verified.json.account.status, 'verified');
  assert.deepEqual(Object.keys(verified.json.account).sort(), [...PUBLIC].sort());

  const again = await call('POST', `/${created.id}/verify`, 'u-super-admin', {});
  assert.equal(again.status, 409);

  const retired = await call('POST', `/${created.id}/retire`, 'u-super-admin', {});
  assert.equal(retired.status, 200);
  assert.equal(retired.json.account.status, 'retired');
  assert.equal((await call('POST', `/${created.id}/retire`, 'u-super-admin', {})).status, 409);
});

test('list needs a valid farmer_id and status filter', async () => {
  assert.equal((await call('GET', '/', 'u-admin')).status, 400);
  assert.equal((await call('GET', `/?farmer_id=${FARMER}&status=bogus`, 'u-admin')).status, 400);
  assert.equal((await call('GET', `/?farmer_id=${SOME_ID}`, 'u-admin')).status, 404);
});

test('no route can decrypt: the router never references the decrypt helper or crypto', () => {
  const src = readFileSync(path.resolve(__dirname, 'payeeBankAccounts.ts'), 'utf8');
  assert.doesNotMatch(src, /decryptPayeeAccountForFileBuild|decryptPayeeValue|payeeBankAccountCrypto/);
  assert.doesNotMatch(src, /router\.(get|post|put|patch|delete)\(\s*['"][^'"]*(decrypt|reveal|full|number)/i);
  const idx = readFileSync(path.resolve(__dirname, '../index.ts'), 'utf8');
  assert.match(idx, /app\.use\('\/api\/payee-bank-accounts', payeeBankAccountRoutes\)/);
});

test('the decrypt helper is only referenced from the service module and tests', () => {
  const root = path.resolve(__dirname, '..');
  const files = ['routes/payeeBankAccounts.ts', 'routes/banking.ts', 'routes/farmer.ts', 'routes/adminDashboard.ts', 'routes/agents.ts', 'routes/api.ts'];
  for (const f of files) {
    assert.doesNotMatch(readFileSync(path.join(root, f), 'utf8'), /decryptPayeeAccountForFileBuild/, f);
  }
});
