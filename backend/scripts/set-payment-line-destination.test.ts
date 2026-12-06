/**
 * Tests for the UAT set-payment-line-destination script: argument parsing, the production refusal,
 * every pre-check refusal, masking and the runner (injected fakes, so no database is touched).
 * Run: npx tsx --test scripts/set-payment-line-destination.test.ts   (from backend/)
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test';

import {
  assertUatRunAllowed,
  DESTINATION_SETTABLE_STAGES,
  DestinationRefusal,
  maskLast4,
  parseDestinationArgs,
  railAccountProblem,
  runSetDestination,
  scrubText,
  type AccountRow,
  type DestinationDeps,
  type LineRow,
} from './set-payment-line-destination';
import { BANK_RAILS } from '../src/services/equityBankPlanner';

const LINE = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const FARMER = '33333333-3333-4333-8333-333333333333';
const OTHER_FARMER = '44444444-4444-4444-8444-444444444444';

const baseLine = (over: Partial<LineRow> = {}): LineRow => ({
  id: LINE,
  farmer_id: FARMER,
  farmer_name: 'John Doe',
  currency: 'UGX',
  amount: '50000',
  stage: 'ready',
  hold_kind: null,
  payment_method: 'wallet',
  payment_rail: null,
  payee_bank_account_id: null,
  ...over,
});

const baseAccount = (over: Partial<AccountRow> = {}): AccountRow => ({
  id: ACCOUNT,
  farmer_id: FARMER,
  status: 'verified',
  currency: 'UGX',
  bank_code: '0401',
  swift_bic: null,
  account_last4: '5536',
  ...over,
});

const args = (rail = 'eft', extra: string[] = []) =>
  parseDestinationArgs(['--line', LINE, '--account', ACCOUNT, '--rail', rail, ...extra]);

// --- arguments -------------------------------------------------------------

test('parses the three required flags and defaults to a dry run', () => {
  assert.deepEqual(args(), {
    confirm: false,
    acknowledgeUat: false,
    lineId: LINE,
    accountId: ACCOUNT,
    rail: 'eft',
  });
});

test('parses the = forms, --confirm and --i-know-this-is-uat', () => {
  const a = parseDestinationArgs([
    `--line=${LINE}`,
    `--account=${ACCOUNT}`,
    '--rail=swift',
    '--confirm',
    '--i-know-this-is-uat',
  ]);
  assert.deepEqual(a, { confirm: true, acknowledgeUat: true, lineId: LINE, accountId: ACCOUNT, rail: 'swift' });
});

test('accepts exactly the four rails the planner knows', () => {
  assert.deepEqual([...BANK_RAILS], ['within_bank', 'eft', 'rtgs', 'swift']);
  for (const rail of BANK_RAILS) assert.equal(args(rail).rail, rail);
});

test('rejects a missing required flag', () => {
  assert.throws(() => parseDestinationArgs(['--account', ACCOUNT, '--rail', 'eft']), /--line .* is required/);
  assert.throws(() => parseDestinationArgs(['--line', LINE, '--rail', 'eft']), /--account .* is required/);
  assert.throws(() => parseDestinationArgs(['--line', LINE, '--account', ACCOUNT]), /--rail is required/);
});

test('rejects a missing value, a bad UUID, an unknown rail, an unknown option and --confirm with --dry-run', () => {
  assert.throws(() => parseDestinationArgs(['--line']), /--line needs a value/);
  assert.throws(() => parseDestinationArgs(['--line', '--confirm']), /--line needs a value/);
  assert.throws(() => parseDestinationArgs(['--line', 'abc', '--account', ACCOUNT, '--rail', 'eft']), /valid payment line id/);
  assert.throws(() => parseDestinationArgs(['--line', LINE, '--account', 'abc', '--rail', 'eft']), /valid payee bank account id/);
  for (const rail of ['wallet', 'EFT', 'ach', 'within-bank']) {
    assert.throws(() => args(rail), /--rail must be one of within_bank, eft, rtgs, swift/);
  }
  assert.throws(() => args('eft', ['--force']), /Unknown option --force/);
  assert.throws(() => args('eft', ['--confirm', '--dry-run']), /not both/);
});

// --- production refusal ----------------------------------------------------

test('refuses in production unless --i-know-this-is-uat is passed', () => {
  assert.throws(() => assertUatRunAllowed({ NODE_ENV: 'production' }, args()), DestinationRefusal);
  assert.throws(() => assertUatRunAllowed({ NODE_ENV: ' Production ' }, args()), DestinationRefusal);
  assert.doesNotThrow(() => assertUatRunAllowed({ NODE_ENV: 'production' }, args('eft', ['--i-know-this-is-uat'])));
});

test('runs when NODE_ENV is not production (including unset)', () => {
  assert.doesNotThrow(() => assertUatRunAllowed({ NODE_ENV: 'development' }, args()));
  assert.doesNotThrow(() => assertUatRunAllowed({}, args()));
});

// --- masking ---------------------------------------------------------------

test('masks the account to its last 4 only', () => {
  assert.equal(maskLast4('5536'), '****5536');
});

test('scrubText masks long digit runs but leaves UUIDs alone', () => {
  assert.equal(scrubText('bad 9030016855536 here'), 'bad *********5536 here');
  assert.equal(scrubText(`line ${LINE}`), `line ${LINE}`);
  assert.equal(scrubText('55555555-5555-4555-8555-555555555555'), '55555555-5555-4555-8555-555555555555');
});

// --- the rail suits the account --------------------------------------------

test('rail versus account: swift needs a BIC, eft and rtgs need a bank code, within_bank needs neither', () => {
  const none = { bank_code: null, swift_bic: null };
  const code = { bank_code: '0401', swift_bic: null };
  const bic = { bank_code: null, swift_bic: 'CITITZTZXXX' };
  assert.match(railAccountProblem('swift', none) ?? '', /needs an account with a BIC/);
  assert.match(railAccountProblem('swift', code) ?? '', /needs an account with a BIC/);
  assert.equal(railAccountProblem('swift', bic), null);
  assert.match(railAccountProblem('eft', none) ?? '', /needs an account with a bank\/branch code/);
  assert.match(railAccountProblem('rtgs', bic) ?? '', /needs an account with a bank\/branch code/);
  assert.equal(railAccountProblem('eft', code), null);
  assert.equal(railAccountProblem('rtgs', code), null);
  assert.equal(railAccountProblem('within_bank', none), null);
  assert.equal(railAccountProblem('within_bank', code), null);
  assert.match(railAccountProblem('swift', { bank_code: null, swift_bic: '  ' }) ?? '', /BIC/);
});

// --- runner ----------------------------------------------------------------

type Calls = { set: unknown[][]; lines: string[]; lineReads: number };

function makeDeps(over: Partial<DestinationDeps> & { line?: LineRow | null; account?: AccountRow | null } = {}) {
  const calls: Calls = { set: [], lines: [], lineReads: 0 };
  let line: LineRow | null = over.line === undefined ? baseLine() : over.line;
  const account = over.account === undefined ? baseAccount() : over.account;
  const deps: DestinationDeps = {
    findLine: async () => {
      calls.lineReads += 1;
      return line;
    },
    findAccount: async () => account,
    setDestination: async (lineId, method, rail, accountId) => {
      calls.set.push([lineId, method, rail, accountId]);
      if (line) {
        line = { ...line, payment_method: method, payment_rail: rail, payee_bank_account_id: accountId };
      }
    },
    log: (l) => calls.lines.push(l),
  };
  if (over.findLine) deps.findLine = over.findLine;
  if (over.findAccount) deps.findAccount = over.findAccount;
  if (over.setDestination) deps.setDestination = over.setDestination;
  return { deps, calls };
}

const refused = (re: RegExp) => (err: unknown) => err instanceof DestinationRefusal && re.test(err.message);

test('dry run prints the line and the change, masks the account and writes nothing', async () => {
  const { deps, calls } = makeDeps();
  const result = await runSetDestination(args(), deps);
  assert.deepEqual(result, { ok: true, changed: false });
  assert.equal(calls.set.length, 0);
  const out = calls.lines.join('\n');
  assert.match(out, /MODE: DRY RUN/);
  assert.match(out, /stage ready, currency UGX, amount 50000, payee John Doe/);
  assert.match(out, /method wallet, rail \(none\), account \(none\)  ->  method bank, rail eft, account 2222.*\(\*\*\*\*5536\)/);
  assert.match(out, /Dry run: no change made/);
});

test('--confirm calls the function once, re-reads the line and prints the new destination', async () => {
  const { deps, calls } = makeDeps();
  const result = await runSetDestination(args('eft', ['--confirm']), deps);
  assert.deepEqual(result, { ok: true, changed: true });
  assert.deepEqual(calls.set, [[LINE, 'bank', 'eft', ACCOUNT]]);
  assert.equal(calls.lineReads, 2);
  assert.ok(calls.lines.some((l) => l === `Now: method bank, rail eft, account ${ACCOUNT}, stage ready`));
});

test('1. refuses when the line does not exist', async () => {
  const { deps, calls } = makeDeps({ line: null });
  await assert.rejects(runSetDestination(args('eft', ['--confirm']), deps), refused(/does not exist/));
  assert.equal(calls.set.length, 0);
});

test('2. refuses every stage the function refuses, and names the allowed stages', async () => {
  assert.deepEqual([...DESTINATION_SETTABLE_STAGES], ['ready', 'project_approved', 'centre_signed']);
  for (const stage of ['payment_approved', 'sent', 'paid', 'void', 'unknown']) {
    const { deps, calls } = makeDeps({ line: baseLine({ stage }) });
    await assert.rejects(
      runSetDestination(args('eft', ['--confirm']), deps),
      refused(new RegExp(`"${stage}".*ready, project_approved, centre_signed`))
    );
    assert.equal(calls.set.length, 0);
  }
  for (const stage of DESTINATION_SETTABLE_STAGES) {
    const { deps } = makeDeps({ line: baseLine({ stage }) });
    await runSetDestination(args(), deps);
  }
});

test('2b. refuses a line that is on hold', async () => {
  const { deps, calls } = makeDeps({ line: baseLine({ hold_kind: 'compliance' }) });
  await assert.rejects(runSetDestination(args('eft', ['--confirm']), deps), refused(/on hold \(compliance\)/));
  assert.equal(calls.set.length, 0);
});

test('3. refuses an account that does not exist', async () => {
  const { deps, calls } = makeDeps({ account: null });
  await assert.rejects(runSetDestination(args('eft', ['--confirm']), deps), refused(/Bank account .* does not exist/));
  assert.equal(calls.set.length, 0);
});

test('3. refuses every status except verified', async () => {
  for (const status of ['pending', 'rejected', 'retired']) {
    const { deps, calls } = makeDeps({ account: baseAccount({ status }) });
    await assert.rejects(runSetDestination(args('eft', ['--confirm']), deps), refused(new RegExp(`"${status}", not "verified"`)));
    assert.equal(calls.set.length, 0);
  }
});

test('3. refuses an account that belongs to a different payee (or has none)', async () => {
  for (const farmer_id of [OTHER_FARMER, null]) {
    const { deps, calls } = makeDeps({ account: baseAccount({ farmer_id }) });
    await assert.rejects(runSetDestination(args('eft', ['--confirm']), deps), refused(/different payee/));
    assert.equal(calls.set.length, 0);
  }
  const { deps } = makeDeps({ line: baseLine({ farmer_id: null }) });
  await assert.rejects(runSetDestination(args(), deps), refused(/different payee/));
});

test('4. refuses a currency mismatch', async () => {
  const { deps, calls } = makeDeps({ account: baseAccount({ currency: 'USD' }) });
  await assert.rejects(
    runSetDestination(args('eft', ['--confirm']), deps),
    refused(/line is UGX and the account is USD/)
  );
  assert.equal(calls.set.length, 0);
});

test('5. refuses a rail the account does not suit', async () => {
  const swift = makeDeps({ account: baseAccount({ bank_code: null, swift_bic: null }), line: baseLine() });
  await assert.rejects(runSetDestination(args('swift', ['--confirm']), swift.deps), refused(/needs an account with a BIC/));
  const rtgs = makeDeps({ account: baseAccount({ bank_code: null }) });
  await assert.rejects(runSetDestination(args('rtgs', ['--confirm']), rtgs.deps), refused(/bank\/branch code/));
  assert.equal(swift.calls.set.length + rtgs.calls.set.length, 0);
});

test('within_bank is accepted for an account with no bank code and no BIC', async () => {
  const { deps, calls } = makeDeps({ account: baseAccount({ bank_code: null, swift_bic: null }) });
  const result = await runSetDestination(args('within_bank', ['--confirm']), deps);
  assert.ok(result.ok);
  assert.deepEqual(calls.set, [[LINE, 'bank', 'within_bank', ACCOUNT]]);
});

test('swift is accepted for an account with a BIC', async () => {
  const { deps, calls } = makeDeps({
    account: baseAccount({ bank_code: null, swift_bic: 'CITITZTZXXX', currency: 'USD' }),
    line: baseLine({ currency: 'USD' }),
  });
  const result = await runSetDestination(args('swift', ['--confirm']), deps);
  assert.ok(result.ok);
  assert.deepEqual(calls.set, [[LINE, 'bank', 'swift', ACCOUNT]]);
});

test('an identical destination is reported and not rewritten', async () => {
  const { deps, calls } = makeDeps({
    line: baseLine({ payment_method: 'bank', payment_rail: 'eft', payee_bank_account_id: ACCOUNT }),
  });
  const result = await runSetDestination(args('eft', ['--confirm']), deps);
  assert.deepEqual(result, { ok: true, changed: false });
  assert.equal(calls.set.length, 0);
  assert.ok(calls.lines.some((l) => /Already set/.test(l)));
});

test('a database refusal is reported, with digits scrubbed, and nothing is read back', async () => {
  const { deps, calls } = makeDeps({
    setDestination: async () => {
      throw new Error('Destination can only be set before payment approval. 9030016855536');
    },
  });
  await assert.rejects(
    runSetDestination(args('eft', ['--confirm']), deps),
    (err: unknown) =>
      err instanceof DestinationRefusal &&
      /The database refused the change: Destination can only be set before payment approval\./.test(err.message) &&
      !err.message.includes('9030016855536')
  );
  assert.equal(calls.lineReads, 1);
});

test('a line that does not show the new destination after the write is flagged as not ok', async () => {
  const { deps, calls } = makeDeps({ setDestination: async () => {} });
  const result = await runSetDestination(args('eft', ['--confirm']), deps);
  assert.equal(result.ok, false);
  assert.ok(calls.lines.some((l) => /WARNING/.test(l)));
});

test('nothing printed contains a full account number (the number is never read)', async () => {
  const { deps, calls } = makeDeps();
  await runSetDestination(args('eft', ['--confirm']), deps);
  for (const l of calls.lines) assert.ok(!/\d{9,}/.test(l.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '')), l);
});
