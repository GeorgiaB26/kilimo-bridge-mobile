/**
 * Pure tests for the bank-payment planner, its configuration and its selection SQL text.
 * No database.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  UGANDA_BANK_CANDIDATES_SQL,
  bankMaxTotalsFromEnv,
  debitAccountEnvName,
  planBankBatches,
  resolveBankRailSettings,
  type BankPaymentCandidate,
  type BankRail,
  type PlanBankBatchesOptions,
} from './equityBankPlanner';
import { UGANDA_PORTAL_CANDIDATES_SQL } from './equityBatchService';

const BATCH_A = '11111111-1111-4111-8111-111111111111';
const BATCH_B = '22222222-2222-4222-8222-222222222222';

let n = 0;
function candidate(over: Partial<BankPaymentCandidate> & { rail?: BankRail; currency?: string } = {}): BankPaymentCandidate {
  const k = ++n;
  const rail = over.rail ?? 'eft';
  const currency = over.currency ?? 'UGX';
  const { rail: _r, currency: _c, ...rest } = over;
  return {
    lineId: `line-${k}`,
    portalBatchId: BATCH_A,
    farmerId: `farmer-${k}`,
    batchMethod: 'bank',
    batchRail: rail,
    batchCurrency: currency,
    lineMethod: 'bank',
    lineRail: rail,
    lineCurrency: currency,
    amount: 10000,
    bankReference: `PB-UG-${k}`,
    payeeAccountId: `payee-${k}`,
    account: {
      id: `payee-${k}`,
      status: 'verified',
      holderName: 'Zuberi Mwesigwa',
      bankCode: '0401',
      swiftBic: 'CITITZTZXXX',
      currency,
      keyVersion: 1,
      accountLast4: '4567',
    },
    ...rest,
  };
}

const options = (over: Partial<PlanBankBatchesOptions> = {}): PlanBankBatchesOptions => ({
  maxPayments: 500,
  maxTotalByCurrency: { UGX: 1_000_000_000, USD: 1_000_000 },
  isRailCurrencyConfigured: () => true,
  maxLinesPerFile: 99,
  ...over,
});

const reasons = (plan: ReturnType<typeof planBankBatches>) => plan.skipped.map((s) => s.reason);

test('planner: a clean eft batch is planned with the bank code snapshot and last 4', () => {
  const plan = planBankBatches([candidate(), candidate()], options());
  assert.equal(plan.skipped.length, 0);
  assert.equal(plan.files.length, 1);
  assert.equal(plan.files[0].rail, 'eft');
  assert.equal(plan.files[0].currency, 'UGX');
  assert.equal(plan.files[0].payments.length, 2);
  assert.equal(plan.files[0].payments[0].bankCodeSnapshot, '0401');
  assert.equal(plan.files[0].payments[0].accountLast4, '4567');
});

test('planner: swift snapshots the BIC, within_bank snapshots nothing', () => {
  const swift = planBankBatches([candidate({ rail: 'swift', currency: 'USD' })], options());
  assert.equal(swift.files[0].payments[0].bankCodeSnapshot, 'CITITZTZXXX');
  const bt = planBankBatches([candidate({ rail: 'within_bank' })], options());
  assert.equal(bt.files[0].payments[0].bankCodeSnapshot, null);
});

test('planner: a wallet line inside a bank batch refuses the WHOLE batch (MIXED_BATCH)', () => {
  const lines = [candidate(), candidate({ lineMethod: 'wallet' }), candidate()];
  const plan = planBankBatches(lines, options());
  assert.equal(plan.files.length, 0);
  assert.deepEqual(reasons(plan), ['MIXED_BATCH', 'MIXED_BATCH', 'MIXED_BATCH']);
});

test('planner: a batch that says wallet but has a bank line is refused as mixed', () => {
  const plan = planBankBatches([candidate({ batchMethod: 'wallet' })], options());
  assert.deepEqual(reasons(plan), ['MIXED_BATCH']);
});

test('planner: lines with different rails in one batch refuse the whole batch', () => {
  const plan = planBankBatches([candidate(), candidate({ lineRail: 'rtgs' })], options());
  assert.equal(plan.files.length, 0);
  assert.deepEqual(reasons(plan), ['MIXED_BATCH', 'MIXED_BATCH']);
});

test('planner: lines with different currencies in one batch refuse the whole batch', () => {
  const plan = planBankBatches([candidate({ rail: 'rtgs' }), candidate({ rail: 'rtgs', lineCurrency: 'USD' })], options());
  assert.deepEqual(reasons(plan), ['MIXED_BATCH', 'MIXED_BATCH']);
});

test('planner: unknown, NULL or other methods are UNKNOWN_METHOD, never wallet and never bank', () => {
  for (const method of [null, '', 'cash', 'WALLET', 'Bank']) {
    const plan = planBankBatches([candidate({ lineMethod: method }), candidate({ batchMethod: method })], options());
    assert.equal(plan.files.length, 0, `method ${String(method)}`);
    assert.ok(reasons(plan).every((r) => r === 'UNKNOWN_METHOD'), `method ${String(method)}`);
  }
});

test('planner: unknown or missing rail is UNSUPPORTED_RAIL', () => {
  for (const rail of [null, '', 'mobile', 'RTGS', 'pesalink']) {
    const plan = planBankBatches([candidate({ batchRail: rail, lineRail: rail })], options());
    assert.deepEqual(reasons(plan), ['UNSUPPORTED_RAIL'], `rail ${String(rail)}`);
    assert.equal(plan.files.length, 0);
  }
});

test('planner: currency must be allowed for the rail', () => {
  assert.deepEqual(reasons(planBankBatches([candidate({ rail: 'eft', currency: 'USD' })], options())), ['CURRENCY_NOT_ALLOWED']);
  assert.deepEqual(reasons(planBankBatches([candidate({ rail: 'within_bank', currency: 'KES' })], options())), ['CURRENCY_NOT_ALLOWED']);
  assert.deepEqual(reasons(planBankBatches([candidate({ rail: 'rtgs', currency: 'JPY' })], options())), ['CURRENCY_NOT_ALLOWED']);
  assert.deepEqual(reasons(planBankBatches([candidate({ rail: 'swift', currency: 'UGX' })], options())), ['CURRENCY_NOT_ALLOWED']);
  assert.deepEqual(reasons(planBankBatches([candidate({ rail: 'swift', currency: null as unknown as string, batchCurrency: null })], options())), ['CURRENCY_NOT_ALLOWED']);
  assert.equal(planBankBatches([candidate({ rail: 'rtgs', currency: 'USD' })], options()).files.length, 1);
  assert.equal(planBankBatches([candidate({ rail: 'swift', currency: 'ZAR' })], options({ maxTotalByCurrency: { ZAR: 50000 } })).files.length, 1);
});

test('planner: the payee account currency must match the batch (CURRENCY_MISMATCH)', () => {
  const c = candidate({ rail: 'rtgs', currency: 'USD' });
  c.account = { ...c.account!, currency: 'UGX' };
  assert.deepEqual(reasons(planBankBatches([c], options())), ['CURRENCY_MISMATCH']);
});

test('planner: a currency with no debit account / settings / cap is CURRENCY_NOT_CONFIGURED, nothing built', () => {
  const noUsd = options({ isRailCurrencyConfigured: (_rail, currency) => currency === 'UGX' });
  assert.deepEqual(reasons(planBankBatches([candidate({ rail: 'swift', currency: 'USD' })], noUsd)), ['CURRENCY_NOT_CONFIGURED']);
  const noCap = options({ maxTotalByCurrency: { UGX: 1000000 } });
  const plan = planBankBatches([candidate({ rail: 'rtgs', currency: 'USD' })], noCap);
  assert.deepEqual(reasons(plan), ['CURRENCY_NOT_CONFIGURED']);
  assert.equal(plan.files.length, 0);
});

test('planner: payee account problems have their own reasons', () => {
  const missing = candidate({ payeeAccountId: null, account: null });
  const notFound = candidate({ account: null });
  const pending = candidate();
  pending.account = { ...pending.account!, status: 'pending' };
  const rejected = candidate();
  rejected.account = { ...rejected.account!, status: 'rejected' };
  const retired = candidate();
  retired.account = { ...retired.account!, status: 'retired' };
  const weird = candidate();
  weird.account = { ...weird.account!, status: 'VERIFIED ' };
  const plan = planBankBatches([missing, notFound, pending, rejected, retired, weird], options());
  assert.deepEqual(reasons(plan), [
    'ACCOUNT_MISSING',
    'ACCOUNT_MISSING',
    'ACCOUNT_UNVERIFIED',
    'ACCOUNT_UNVERIFIED',
    'ACCOUNT_RETIRED',
    'ACCOUNT_UNVERIFIED',
  ]);
  assert.equal(plan.files.length, 0);
});

test('planner: a bad line is skipped on its own and the good lines of the batch still go', () => {
  const bad = candidate();
  bad.account = { ...bad.account!, status: 'retired' };
  const plan = planBankBatches([candidate(), bad, candidate()], options());
  assert.equal(plan.files[0].payments.length, 2);
  assert.deepEqual(reasons(plan), ['ACCOUNT_RETIRED']);
});

test('planner: missing bank code for EFT/RTGS and missing BIC for SWIFT', () => {
  for (const rail of ['eft', 'rtgs'] as const) {
    const c = candidate({ rail });
    c.account = { ...c.account!, bankCode: null };
    const blank = candidate({ rail });
    blank.account = { ...blank.account!, bankCode: '  ' };
    assert.deepEqual(reasons(planBankBatches([c, blank], options())), ['MISSING_BANK_CODE', 'MISSING_BANK_CODE']);
  }
  const swift = candidate({ rail: 'swift', currency: 'USD' });
  swift.account = { ...swift.account!, swiftBic: null };
  assert.deepEqual(reasons(planBankBatches([swift], options())), ['MISSING_BIC']);
  // within_bank needs neither
  const bt = candidate({ rail: 'within_bank' });
  bt.account = { ...bt.account!, bankCode: null, swiftBic: null };
  assert.equal(planBankBatches([bt], options()).files.length, 1);
});

test('planner: a missing reference or a bad amount is skipped', () => {
  const noRef = candidate({ bankReference: null });
  const blankRef = candidate({ bankReference: '   ' });
  const decimal = candidate({ amount: NaN });
  const zero = candidate({ amount: 0 });
  const negative = candidate({ amount: -5 });
  const plan = planBankBatches([noRef, blankRef, decimal, zero, negative], options());
  assert.deepEqual(reasons(plan), ['MISSING_REFERENCE', 'MISSING_REFERENCE', 'INVALID_AMOUNT', 'INVALID_AMOUNT', 'INVALID_AMOUNT']);
});

test('planner: two portal batches never share a file; each keeps its own rail and currency', () => {
  const a = [candidate({ portalBatchId: BATCH_A }), candidate({ portalBatchId: BATCH_A })];
  const b = [candidate({ portalBatchId: BATCH_B, rail: 'rtgs', currency: 'USD' })];
  const plan = planBankBatches([...a, ...b], options());
  assert.equal(plan.files.length, 2);
  assert.deepEqual(plan.files.map((f) => [f.portalBatchId, f.rail, f.currency, f.payments.length]), [
    [BATCH_A, 'eft', 'UGX', 2],
    [BATCH_B, 'rtgs', 'USD', 1],
  ]);
});

test('planner: one refused batch does not stop a clean one', () => {
  const bad = [candidate({ portalBatchId: BATCH_A, lineMethod: 'wallet' })];
  const good = [candidate({ portalBatchId: BATCH_B })];
  const plan = planBankBatches([...bad, ...good], options());
  assert.deepEqual(reasons(plan), ['MIXED_BATCH']);
  assert.equal(plan.files.length, 1);
  assert.equal(plan.files[0].portalBatchId, BATCH_B);
});

test('planner: a batch of 100 lines becomes files of 99 + 1', () => {
  const lines = Array.from({ length: 100 }, () => candidate());
  const plan = planBankBatches(lines, options());
  assert.deepEqual(plan.files.map((f) => f.payments.length), [99, 1]);
});

test('planner: caps — payments per run, total per currency, and one payment bigger than the cap', () => {
  const four = [candidate(), candidate(), candidate(), candidate()];
  const byCount = planBankBatches(four, options({ maxPayments: 2 }));
  assert.equal(byCount.files[0].payments.length, 2);
  assert.deepEqual(byCount.deferred.map((d) => d.reason), ['MAX_PAYMENTS', 'MAX_PAYMENTS']);

  const byTotal = planBankBatches(four, options({ maxTotalByCurrency: { UGX: 25000 } }));
  assert.equal(byTotal.files[0].payments.length, 2);
  assert.equal(byTotal.deferred.length, 2);
  assert.equal(byTotal.deferred[0].reason, 'MAX_TOTAL_AMOUNT');

  const tooBig = planBankBatches([candidate({ amount: 99999 }), candidate()], options({ maxTotalByCurrency: { UGX: 50000 } }));
  assert.deepEqual(tooBig.deferred.map((d) => d.reason), ['EXCEEDS_MAX_TOTAL_AMOUNT']);
  assert.equal(tooBig.files[0].payments.length, 1);
});

test('planner: a full UGX cap does not block a USD batch', () => {
  const ugx = [candidate({ portalBatchId: BATCH_A, amount: 900 }), candidate({ portalBatchId: BATCH_A, amount: 900 })];
  const usd = [candidate({ portalBatchId: BATCH_B, rail: 'swift', currency: 'USD', amount: 50 })];
  const plan = planBankBatches([...ugx, ...usd], options({ maxTotalByCurrency: { UGX: 1000, USD: 100 } }));
  assert.equal(plan.files.length, 2);
  assert.equal(plan.deferred.length, 1);
});

test('planner: bad option values throw', () => {
  assert.throws(() => planBankBatches([], options({ maxPayments: 0 })), /maxPayments/);
  assert.throws(() => planBankBatches([], options({ maxLinesPerFile: 0 })), /maxLinesPerFile/);
});

test('planner: the output never contains an account number field', () => {
  const plan = planBankBatches([candidate()], options());
  assert.doesNotMatch(JSON.stringify(plan), /accountNumber|account_number|iban/i);
});

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

test('config: UGX keeps EQUITY_UG_DEBIT_ACCOUNT, other currencies use a suffixed variable', () => {
  assert.equal(debitAccountEnvName('UGX'), 'EQUITY_UG_DEBIT_ACCOUNT');
  assert.equal(debitAccountEnvName('USD'), 'EQUITY_UG_DEBIT_ACCOUNT_USD');
});

test('config: a missing debit account or purpose setting fails closed and names the variable only', () => {
  const none = resolveBankRailSettings('swift', 'USD', {});
  assert.equal(none.ok, false);
  if (!none.ok) {
    assert.deepEqual(none.missing, [
      'EQUITY_UG_DEBIT_ACCOUNT_USD',
      'EQUITY_UG_BANK_PURPOSE_CODE_SWIFT',
      'EQUITY_UG_BANK_PURPOSE_DESCRIPTION_SWIFT',
    ]);
  }
  const noDebit = resolveBankRailSettings('within_bank', 'UGX', {});
  assert.deepEqual(noDebit, { ok: false, missing: ['EQUITY_UG_DEBIT_ACCOUNT'] });
  // A UGX debit account does not satisfy USD: no cross-currency fallback.
  const ugxOnly = resolveBankRailSettings('rtgs', 'USD', {
    EQUITY_UG_DEBIT_ACCOUNT: '1003200930075',
    EQUITY_UG_BANK_PURPOSE_CODE_RTGS: 'SUPP',
  });
  assert.deepEqual(ugxOnly, { ok: false, missing: ['EQUITY_UG_DEBIT_ACCOUNT_USD'] });
});

test('config: a complete environment resolves per rail', () => {
  const env = {
    EQUITY_UG_DEBIT_ACCOUNT: '1003200930075',
    EQUITY_UG_DEBIT_ACCOUNT_USD: '2003200930075',
    EQUITY_UG_BANK_PURPOSE_CODE_EFT: '58',
    EQUITY_UG_BANK_PURPOSE_CODE_SWIFT: 'SUPP',
    EQUITY_UG_BANK_PURPOSE_DESCRIPTION_SWIFT: 'FARM PRODUCE',
  };
  const eft = resolveBankRailSettings('eft', 'UGX', env);
  assert.deepEqual(eft, {
    ok: true,
    settings: { rail: 'eft', currency: 'UGX', debitAccountNo: '1003200930075', purposeCode: '58', purposeOfPayment: null },
  });
  const swift = resolveBankRailSettings('swift', 'USD', env);
  assert.deepEqual(swift, {
    ok: true,
    settings: {
      rail: 'swift',
      currency: 'USD',
      debitAccountNo: '2003200930075',
      purposeCode: 'SUPP',
      purposeOfPayment: 'FARM PRODUCE',
    },
  });
  assert.equal(resolveBankRailSettings('within_bank', 'UGX', env).ok, true);
});

test('config: per-currency caps come from EQUITY_AUTO_SEND_MAX_TOTAL[_CCY], invalid values are absent', () => {
  const caps = bankMaxTotalsFromEnv(['UGX', 'USD', 'EUR', 'GBP'], {
    EQUITY_AUTO_SEND_MAX_TOTAL: '5000000',
    EQUITY_AUTO_SEND_MAX_TOTAL_USD: '2500',
    EQUITY_AUTO_SEND_MAX_TOTAL_EUR: 'lots',
    EQUITY_AUTO_SEND_MAX_TOTAL_GBP: '0',
  });
  assert.deepEqual(caps, { UGX: 5000000, USD: 2500 });
});

// ---------------------------------------------------------------------------
// SQL text
// ---------------------------------------------------------------------------

test('sql: the bank query reads only non-secret payee columns and decrypts nothing', () => {
  assert.doesNotMatch(UGANDA_BANK_CANDIDATES_SQL, /account_number_enc|iban_enc|account_hmac/);
  assert.doesNotMatch(UGANDA_BANK_CANDIDATES_SQL, /decrypt|pgp_sym|crypt\(/i);
  assert.match(UGANDA_BANK_CANDIDATES_SQL, /LEFT JOIN payee_bank_accounts/);
  assert.match(UGANDA_BANK_CANDIDATES_SQL, /FOR UPDATE OF pl SKIP LOCKED/);
  // A bank rejection only blocks while the line is still in the rejected portal batch.
  const flat = UGANDA_BANK_CANDIDATES_SQL.replace(/\s+/g, ' ');
  assert.match(
    flat,
    /FROM bank_transactions bf LEFT JOIN equity_payment_batches epb ON epb\.id = bf\.batch_id WHERE bf\.payment_line_id = pl\.id AND bf\.channel = 'sftp_file' AND bf\.status::text = 'failed' AND bf\.equity_error_code IS DISTINCT FROM 'UPLOAD_FAILED' AND \(epb\.id IS NULL OR epb\.portal_batch_id IS NOT DISTINCT FROM pl\.batch_id\)/
  );
  for (const col of ['holder_name', 'bank_code', 'swift_bic', 'currency', 'key_version', 'status']) {
    assert.match(UGANDA_BANK_CANDIDATES_SQL, new RegExp(`pba\\.${col}`));
  }
});

test('sql: the wallet query requires wallet on the batch and on every line; the bank query takes the complement', () => {
  assert.match(UGANDA_PORTAL_CANDIDATES_SQL, /payment_method/);
  assert.match(UGANDA_PORTAL_CANDIDATES_SQL, /= 'wallet'/);
  assert.match(UGANDA_PORTAL_CANDIDATES_SQL, /NOT EXISTS \(\s*SELECT 1 FROM payment_lines pm/);
  assert.match(UGANDA_BANK_CANDIDATES_SQL, /pb\.payment_method IS DISTINCT FROM 'wallet'/);
  assert.match(UGANDA_BANK_CANDIDATES_SQL, /pm\.payment_method IS DISTINCT FROM 'wallet'/);
});
