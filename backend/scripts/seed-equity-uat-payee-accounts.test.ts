/**
 * Tests for the UAT payee-account seed script: argument handling, masking, the production refusal
 * and the runner (with injected fakes, so no database is touched).
 * Run: npx tsx --test scripts/seed-equity-uat-payee-accounts.test.ts   (from backend/)
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test';

import {
  assertUatRunAllowed,
  isIdenticalAccount,
  maskAccount,
  parseSeedArgs,
  runSeed,
  scrubText,
  SEED_ACCOUNTS,
  SeedRefusal,
  type SeedDeps,
} from './seed-equity-uat-payee-accounts';
import type { PayeeBankAccountPublic } from '../src/services/payeeBankAccountService';

const U1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const U2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const U3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const F1 = '11111111-1111-4111-8111-111111111111';

// --- arguments -------------------------------------------------------------

test('defaults to a dry run with no users chosen', () => {
  assert.deepEqual(parseSeedArgs([]), { confirm: false, acknowledgeUat: false });
});

test('parses --confirm, --i-know-this-is-uat and both user flags (spaced and = forms)', () => {
  const args = parseSeedArgs(['--confirm', '--i-know-this-is-uat', '--creator', U1, `--verifier=${U2}`]);
  assert.deepEqual(args, { confirm: true, acknowledgeUat: true, creator: U1, verifier: U2 });
});

test('rejects unknown options, missing values, bad ids and --confirm with --dry-run', () => {
  assert.throws(() => parseSeedArgs(['--force']), /Unknown option --force/);
  assert.throws(() => parseSeedArgs(['--creator']), /needs a user id/);
  assert.throws(() => parseSeedArgs(['--creator', '--confirm']), /needs a user id/);
  assert.throws(() => parseSeedArgs(['--verifier', 'not-a-uuid']), /valid user id/);
  assert.throws(() => parseSeedArgs(['--confirm', '--dry-run']), /not both/);
});

test('--farmer parses in spaced and = forms, and combines with the other flags', () => {
  assert.deepEqual(parseSeedArgs(['--farmer', F1]), { confirm: false, acknowledgeUat: false, farmer: F1 });
  assert.equal(parseSeedArgs([`--farmer=${F1}`, '--confirm']).farmer, F1);
  assert.equal(parseSeedArgs(['--creator', U1, '--farmer', F1, '--verifier', U2]).farmer, F1);
});

test('--farmer rejects a missing value and a bad UUID', () => {
  assert.throws(() => parseSeedArgs(['--farmer']), /--farmer needs a farmer id/);
  assert.throws(() => parseSeedArgs(['--farmer', '--confirm']), /--farmer needs a farmer id/);
  assert.throws(() => parseSeedArgs(['--farmer=']), /--farmer needs a farmer id/);
  assert.throws(() => parseSeedArgs(['--farmer', 'john-doe']), /--farmer must be a valid farmer id/);
});

test('rejects the same user as creator and verifier, whatever the case', () => {
  assert.throws(
    () => parseSeedArgs(['--creator', U1, '--verifier', U1.toUpperCase()]),
    /must be different users/
  );
});

// --- masking ---------------------------------------------------------------

test('masks to the last 4 digits only', () => {
  assert.equal(maskAccount('1004202892580'), '*********2580');
  assert.equal(maskAccount('9030016855536'), '*********5536');
  assert.equal(maskAccount('3454353453453'), '*********3453');
});

test('scrubText removes every full seed account number from free text', () => {
  const text = SEED_ACCOUNTS.map((a) => `bad ${a.accountNumber} here`).join(' / ');
  const cleaned = scrubText(text);
  for (const a of SEED_ACCOUNTS) assert.ok(!cleaned.includes(a.accountNumber));
  assert.ok(cleaned.includes('*********2580'));
});

// --- production refusal ----------------------------------------------------

test('refuses in production unless --i-know-this-is-uat is passed', () => {
  const plain = parseSeedArgs([]);
  assert.throws(() => assertUatRunAllowed({ NODE_ENV: 'production' }, plain), SeedRefusal);
  assert.throws(() => assertUatRunAllowed({ NODE_ENV: ' Production ' }, plain), SeedRefusal);
  assert.doesNotThrow(() =>
    assertUatRunAllowed({ NODE_ENV: 'production' }, parseSeedArgs(['--i-know-this-is-uat']))
  );
});

test('runs when NODE_ENV is not production (including unset)', () => {
  assert.doesNotThrow(() => assertUatRunAllowed({ NODE_ENV: 'development' }, parseSeedArgs([])));
  assert.doesNotThrow(() => assertUatRunAllowed({}, parseSeedArgs([])));
});

// --- the accounts ----------------------------------------------------------

test('seeds three accounts; EFT and RTGS share one, with no rail stored', () => {
  assert.equal(SEED_ACCOUNTS.length, 3);
  assert.deepEqual(
    SEED_ACCOUNTS.map((a) => a.rail),
    ['within_bank', 'eft+rtgs', 'swift']
  );
  const numbers = SEED_ACCOUNTS.map((a) => a.accountNumber);
  assert.equal(new Set(numbers).size, 3);
  const eft = SEED_ACCOUNTS[1];
  assert.equal(eft.bankName, 'Stanbic Bank Uganda');
  assert.equal(eft.bankCode, '0401');
  assert.equal(eft.branch, 'IBC BRANCH');
  assert.equal(SEED_ACCOUNTS[2].swiftBic, 'CITITZTZXXX');
});

// --- runner ----------------------------------------------------------------

type Calls = { created: Record<string, unknown>[]; verified: string[]; lines: string[] };

function makeDeps(over: Partial<SeedDeps> = {}): { deps: SeedDeps; calls: Calls } {
  const calls: Calls = { created: [], verified: [], lines: [] };
  let n = 0;
  const deps: SeedDeps = {
    findActiveUsers: async (ids) => ids.map((id) => ({ userId: id, role: 'banking_admin' })),
    listPickableUsers: async () => [
      { userId: U1, role: 'banking_admin' },
      { userId: U2, role: 'admin' },
    ],
    listTestFarmers: async () => [{ farmerId: F1, name: 'TEST Farmer One' }],
    findFarmer: async () => null,
    listAccounts: async () => [],
    createAccount: async (_actor, input) => {
      calls.created.push(input);
      n += 1;
      return {
        id: `00000000-0000-4000-8000-00000000000${n}`,
        holder_name: String(input.holderName),
        bank_name: String(input.bankName),
        bank_code: (input.bankCode as string | null) ?? null,
        account_last4: String(input.accountNumber).slice(-4),
        currency: String(input.currency),
        status: 'pending',
      };
    },
    verifyAccount: async (_actor, id) => {
      calls.verified.push(id);
      return {
        id,
        holder_name: '',
        bank_name: '',
        bank_code: null,
        account_last4: '',
        currency: '',
        status: 'verified',
      };
    },
    log: (line) => calls.lines.push(line),
    ...over,
  };
  return { deps, calls };
}

test('dry run writes nothing and prints a three-row masked table', async () => {
  const { deps, calls } = makeDeps();
  const result = await runSeed(parseSeedArgs([]), deps);
  assert.equal(calls.created.length, 0);
  assert.equal(calls.verified.length, 0);
  assert.equal(result.rows.length, 3);
  assert.ok(result.rows.every((r) => r.status === 'would create and verify'));
  const output = calls.lines.join('\n');
  assert.ok(output.includes('Picked users: creator ' + U1));
  for (const a of SEED_ACCOUNTS) assert.ok(!output.includes(a.accountNumber), 'full number leaked');
  assert.ok(output.includes('*********5536'));
});

test('--confirm creates with one user and verifies with a different one', async () => {
  const seen: { create: string[]; verify: string[] } = { create: [], verify: [] };
  const { deps } = makeDeps({
    createAccount: async (actor, input) => {
      seen.create.push(actor.userId);
      return makeDeps().deps.createAccount(actor, input);
    },
    verifyAccount: async (actor, id) => {
      seen.verify.push(actor.userId);
      return makeDeps().deps.verifyAccount(actor, id);
    },
  });
  const result = await runSeed(parseSeedArgs(['--confirm']), deps);
  assert.ok(result.ok);
  assert.equal(seen.create.length, 3);
  assert.ok(seen.create.every((id) => id === U1));
  assert.ok(seen.verify.every((id) => id === U2));
  assert.ok(result.rows.every((r) => r.status === 'created and verified'));
});

test('passes the bank code, branch and BIC through for the right accounts only', async () => {
  const { deps } = makeDeps();
  const created: Record<string, unknown>[] = [];
  deps.createAccount = async (actor, input) => {
    created.push(input);
    return makeDeps().deps.createAccount(actor, input);
  };
  await runSeed(parseSeedArgs(['--confirm']), deps);
  assert.deepEqual(
    created.map((c) => [c.bankCode, c.branch, c.swiftBic, c.country, c.currency]),
    [
      [null, null, null, 'UG', 'UGX'],
      ['0401', 'IBC BRANCH', null, 'UG', 'UGX'],
      [null, null, 'CITITZTZXXX', 'TZ', 'USD'],
    ]
  );
});

test('an identical verified account is skipped and nothing is written', async () => {
  const verified = (a: (typeof SEED_ACCOUNTS)[number], i: number): PayeeBankAccountPublic => ({
    id: `99999999-9999-4999-8999-99999999999${i}`,
    holder_name: a.holderName,
    bank_name: a.bankName,
    bank_code: a.bankCode ?? null,
    account_last4: a.accountNumber.slice(-4),
    currency: a.currency,
    status: 'verified',
  });
  const { deps, calls } = makeDeps({
    listAccounts: async () => SEED_ACCOUNTS.map(verified),
  });
  const result = await runSeed(parseSeedArgs(['--confirm']), deps);
  assert.equal(calls.created.length, 0);
  assert.equal(calls.verified.length, 0);
  assert.ok(result.rows.every((r) => r.status === 'skipped (already verified)'));
});

test('an identical pending account is verified, not created again', async () => {
  const a = SEED_ACCOUNTS[0];
  const pending: PayeeBankAccountPublic = {
    id: '88888888-8888-4888-8888-888888888888',
    holder_name: a.holderName,
    bank_name: a.bankName,
    bank_code: null,
    account_last4: a.accountNumber.slice(-4),
    currency: a.currency,
    status: 'pending',
  };
  const { deps, calls } = makeDeps({
    listAccounts: async () => [pending],
  });
  const result = await runSeed(parseSeedArgs(['--confirm']), deps);
  assert.ok(calls.verified.includes(pending.id));
  assert.equal(result.rows[0].status, 'verified (was pending)');
  assert.equal(calls.created.length, 2);
});

test('isIdenticalAccount compares holder, bank, code, last 4 and currency', () => {
  const a = SEED_ACCOUNTS[1];
  const base: PayeeBankAccountPublic = {
    id: U3,
    holder_name: a.holderName,
    bank_name: a.bankName,
    bank_code: '0401',
    account_last4: '5536',
    currency: 'UGX',
    status: 'verified',
  };
  assert.ok(isIdenticalAccount(base, a));
  assert.ok(!isIdenticalAccount({ ...base, bank_name: 'Equity Bank Uganda' }, a));
  assert.ok(!isIdenticalAccount({ ...base, bank_code: null }, a));
  assert.ok(!isIdenticalAccount({ ...base, currency: 'USD' }, a));
});

test('stops with a clear message when fewer than two users exist', async () => {
  const { deps, calls } = makeDeps({ listPickableUsers: async () => [{ userId: U1, role: 'admin' }] });
  await assert.rejects(runSeed(parseSeedArgs(['--confirm']), deps), /fewer than two/);
  assert.equal(calls.created.length, 0);
});

test('picks a different verifier when only --creator is given', async () => {
  const { deps, calls } = makeDeps();
  await runSeed(parseSeedArgs(['--creator', U2]), deps);
  assert.ok(calls.lines.some((l) => l.includes(`creator ${U2}`) && l.includes(`verifier ${U1}`)));
});

test('stops when an explicit user is not an existing active user', async () => {
  const { deps } = makeDeps({ findActiveUsers: async () => [] });
  await assert.rejects(runSeed(parseSeedArgs(['--creator', U1, '--verifier', U2]), deps), /not an existing active user/);
});

test('stops, without writing or inventing farmers, when there are no TEST farmers', async () => {
  const { deps, calls } = makeDeps({ listTestFarmers: async () => [] });
  await assert.rejects(runSeed(parseSeedArgs(['--confirm']), deps), /No TEST farmers found/);
  assert.equal(calls.created.length, 0);
});

test('a failing account is reported with its error, masked, and the run is not ok', async () => {
  const { deps } = makeDeps({
    createAccount: async (_actor, input) => {
      throw new Error(`boom for ${String(input.accountNumber)}`);
    },
  });
  const result = await runSeed(parseSeedArgs(['--confirm']), deps);
  assert.equal(result.ok, false);
  for (const row of result.rows) {
    assert.ok(row.status.startsWith('FAILED'));
    for (const a of SEED_ACCOUNTS) assert.ok(!row.status.includes(a.accountNumber));
  }
});

// --- --farmer --------------------------------------------------------------

const F_DEMO = '55555555-5555-4555-8555-555555555555';

test('--farmer attaches all three accounts to that one farmer and never searches for TEST farmers', async () => {
  const farmersUsed: string[] = [];
  let searched = false;
  const base = makeDeps();
  const deps: SeedDeps = {
    ...base.deps,
    listTestFarmers: async () => {
      searched = true;
      return [
        { farmerId: F1, name: 'TEST Farmer One' },
        { farmerId: U3, name: 'TEST Farmer Two' },
      ];
    },
    findFarmer: async (id) => (id === F_DEMO ? { farmerId: F_DEMO, name: 'John Doe' } : null),
    createAccount: async (actor, input) => {
      farmersUsed.push(String(input.farmerId));
      return base.deps.createAccount(actor, input);
    },
  };
  const result = await runSeed(parseSeedArgs(['--confirm', '--farmer', F_DEMO]), deps);
  assert.ok(result.ok);
  assert.equal(searched, false);
  assert.deepEqual(farmersUsed, [F_DEMO, F_DEMO, F_DEMO]);
  assert.ok(result.rows.every((r) => r.payeeName === 'John Doe'));
  assert.ok(base.calls.lines.some((l) => l.includes('John Doe') && l.includes(F_DEMO)));
});

test('--farmer stops with a clear message and writes nothing when the farmer does not exist', async () => {
  const { deps, calls } = makeDeps({ findFarmer: async () => null });
  await assert.rejects(
    runSeed(parseSeedArgs(['--confirm', '--farmer', F_DEMO]), deps),
    (err: Error) => err instanceof SeedRefusal && /does not match any farmer/.test(err.message) && err.message.includes(F_DEMO)
  );
  assert.equal(calls.created.length, 0);
  assert.equal(calls.verified.length, 0);
});

test('without --farmer the TEST farmer behaviour is unchanged (round-robin, findFarmer unused)', async () => {
  const used: string[] = [];
  const base = makeDeps();
  let looked = false;
  const deps: SeedDeps = {
    ...base.deps,
    listTestFarmers: async () => [
      { farmerId: F1, name: 'TEST A' },
      { farmerId: U3, name: 'TEST B' },
    ],
    findFarmer: async () => {
      looked = true;
      return null;
    },
    createAccount: async (actor, input) => {
      used.push(String(input.farmerId));
      return base.deps.createAccount(actor, input);
    },
  };
  await runSeed(parseSeedArgs(['--confirm']), deps);
  assert.equal(looked, false);
  assert.deepEqual(used, [F1, U3, F1]);
});
