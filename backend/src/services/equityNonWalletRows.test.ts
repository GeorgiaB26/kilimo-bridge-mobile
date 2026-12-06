import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { EQUITY_CSV_HEADERS, type EquityCsvRow } from './equityCsvGenerator';
import {
  buildEftCsvRow,
  buildNonWalletCsvRows,
  buildRtgsCsvRow,
  buildSwiftCsvRow,
  buildWithinBankCsvRow,
  escapeEquityCsvFieldSafe,
  EquityRowValidationError,
  maskAccountNumber,
  serializeEquityNonWalletCsv,
  validateCustomerReferencesUnique,
  validateEftInput,
  validateRtgsInput,
  validateSwiftInput,
  validateWithinBankInput,
  type EquityEftInput,
  type EquityRowErrorCode,
  type EquityRowIssue,
  type EquityRtgsInput,
  type EquitySwiftInput,
  type EquityWithinBankInput,
} from './equityNonWalletRows';

// 2026-11-06 22:30 UTC is already 07-11-2026 01:30 in Kampala (UTC+3).
const CTX = { generatedAt: new Date('2026-11-06T22:30:00Z') };

const BT: EquityWithinBankInput = {
  debitAccountNo: '1003200930075',
  beneficiaryName: 'John Doe',
  beneficiaryAccountNo: '0460193871411',
  amount: 100,
  currency: 'UGX',
  customerReference: 'PB-UG-UGX-20261107-001-001',
};

const EFT: EquityEftInput = {
  ...BT,
  beneficiaryName: 'Kanda Bongoman',
  beneficiaryAccountNo: '0992000088727',
  beneficiaryBankCode: '0401',
  purposeCode: '58',
  amount: 5000,
  customerReference: 'REF-EFT-1',
};

const RTGS: EquityRtgsInput = {
  ...BT,
  beneficiaryName: 'Ferre Gola',
  beneficiaryAccountNo: '0992000088727',
  beneficiaryBankCode: '0401',
  purposeCode: 'SALA',
  amount: 5000,
  customerReference: 'REF-RTGS-1',
};

const SWIFT: EquitySwiftInput = {
  ...BT,
  debitAccountNo: '0560299427842',
  beneficiaryName: 'Franco Luambo',
  beneficiaryAccountNo: '3454353453453',
  beneficiaryBic: 'CITITZTZXXX',
  purposeCode: 'UBIL',
  purposeOfPayment: 'UTILITIES',
  currency: 'USD',
  amount: 10,
  customerReference: 'REF-SWIFT-1',
};

function codes(issues: EquityRowIssue[]): EquityRowErrorCode[] {
  return issues.map((i) => i.code);
}

function filledColumns(row: EquityCsvRow): string[] {
  return EQUITY_CSV_HEADERS.filter((h) => row[h] !== '');
}

function expectThrowsCode(fn: () => unknown, code: EquityRowErrorCode): void {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof EquityRowValidationError, 'throws EquityRowValidationError');
    assert.ok(err.codes.includes(code), `expected ${code}, got ${err.codes.join(',')}`);
    return;
  }
  assert.fail(`expected ${code} to be thrown`);
}

// ---------------------------------------------------------------------------
// Transaction type / payment type mapping and columns
// ---------------------------------------------------------------------------

test('within-bank row: BT, blank payment type, no bank code', () => {
  const row = buildWithinBankCsvRow(BT, CTX);
  assert.equal(row['Transaction Type Code'], 'BT');
  assert.equal(row['Payment Type'], '');
  assert.equal(row['Beneficiary Bank Swift Code / Local Bank Code'], '');
  assert.equal(row['Beneficiary Account No.'], '0460193871411');
  assert.equal(row['Charge Type'], 'OUR');
  assert.deepEqual(filledColumns(row), [
    'Transaction Type Code',
    'Debit Account No.',
    'Beneficiary Account No.',
    'Beneficiary Name',
    'Transaction Currency',
    'Payment Amount',
    'Charge Type',
    'Value Date',
    'Customer Reference No',
  ]);
});

test('EFT row: LBT with Payment Type EFT and numeric purpose code', () => {
  const row = buildEftCsvRow(EFT, CTX);
  assert.equal(row['Transaction Type Code'], 'LBT');
  assert.equal(row['Payment Type'], 'EFT');
  assert.equal(row['Beneficiary Bank Swift Code / Local Bank Code'], '0401');
  assert.equal(row['Purpose Code'], '58');
  assert.equal(row['Purpose Of Payment'], '');
});

test('RTGS row: LBT with Payment Type RTGS and alphabetic purpose code', () => {
  const row = buildRtgsCsvRow({ ...RTGS, purposeCode: 'supp' }, CTX);
  assert.equal(row['Transaction Type Code'], 'LBT');
  assert.equal(row['Payment Type'], 'RTGS');
  assert.equal(row['Beneficiary Bank Swift Code / Local Bank Code'], '0401');
  assert.equal(row['Purpose Code'], 'SUPP');
});

test('SWIFT row: TT, blank payment type, BIC in bank column, purpose fields filled', () => {
  const row = buildSwiftCsvRow(SWIFT, CTX);
  assert.equal(row['Transaction Type Code'], 'TT');
  assert.equal(row['Payment Type'], '');
  assert.equal(row['Beneficiary Bank Swift Code / Local Bank Code'], 'CITITZTZXXX');
  assert.equal(row['Purpose Code'], 'UBIL');
  assert.equal(row['Purpose Of Payment'], 'UTILITIES');
  assert.equal(row['Transaction Currency'], 'USD');
});

test('none of the non-wallet rows fill mobile, service provider or deal reference', () => {
  for (const row of [
    buildWithinBankCsvRow(BT, CTX),
    buildEftCsvRow(EFT, CTX),
    buildRtgsCsvRow(RTGS, CTX),
    buildSwiftCsvRow(SWIFT, CTX),
  ]) {
    assert.equal(row['Beneficiary Mobile No'], '');
    assert.equal(row['Service Provider'], '');
    assert.equal(row['Deal Reference No'], '');
    assert.deepEqual(Object.keys(row), [...EQUITY_CSV_HEADERS]);
  }
});

// ---------------------------------------------------------------------------
// Ground truth: columns filled in backend/data/equity_samples
// ---------------------------------------------------------------------------

function loadSampleRows(): Record<string, EquityCsvRow[]> {
  const file = path.join(
    __dirname,
    '../../data/equity_samples/TMP224_56010646936_56010646936_MD_17092026_DRAPIUS_001.csv'
  );
  const [, ...lines] = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  const byKey: Record<string, EquityCsvRow[]> = {};
  for (const line of lines) {
    const cells = line.split(','); // the sample has no quoted fields
    const row = Object.fromEntries(EQUITY_CSV_HEADERS.map((h, i) => [h, cells[i] ?? ''])) as EquityCsvRow;
    const key = row['Payment Type'] ? `${row['Transaction Type Code']}/${row['Payment Type']}` : row['Transaction Type Code'];
    (byKey[key] ??= []).push(row);
  }
  return byKey;
}

test('each type fills the same columns as its sample row (Purpose Code / Purpose Of Payment compared by presence)', () => {
  const sample = loadSampleRows();
  const cases: Array<[string, EquityCsvRow]> = [
    ['BT', buildWithinBankCsvRow(BT, CTX)],
    ['LBT/EFT', buildEftCsvRow(EFT, CTX)],
    ['LBT/RTGS', buildRtgsCsvRow(RTGS, CTX)],
    ['TT', buildSwiftCsvRow(SWIFT, CTX)],
  ];
  for (const [key, built] of cases) {
    const sampleRow = sample[key]?.[0];
    assert.ok(sampleRow, `sample has a ${key} row`);
    assert.deepEqual(filledColumns(built), filledColumns(sampleRow), `columns for ${key}`);
    assert.equal(built['Transaction Type Code'], sampleRow['Transaction Type Code']);
    assert.equal(built['Payment Type'], sampleRow['Payment Type']);
  }
});

// ---------------------------------------------------------------------------
// Bank code is a string
// ---------------------------------------------------------------------------

test('bank code keeps its leading zero in the row and in the CSV text', () => {
  const row = buildEftCsvRow(EFT, CTX);
  assert.equal(row['Beneficiary Bank Swift Code / Local Bank Code'], '0401');
  const csv = serializeEquityNonWalletCsv([row]);
  assert.ok(csv.includes(',0401,58,'), csv);
});

test('a numeric bank code is refused, not coerced', () => {
  const asNumber = { ...EFT, beneficiaryBankCode: 401 } as unknown as EquityEftInput;
  assert.deepEqual(codes(validateEftInput(asNumber)), ['EQ_BANK_CODE_NOT_STRING']);
  expectThrowsCode(() => buildEftCsvRow(asNumber, CTX), 'EQ_BANK_CODE_NOT_STRING');
  const rtgsNumber = { ...RTGS, beneficiaryBankCode: 401 } as unknown as EquityRtgsInput;
  assert.deepEqual(codes(validateRtgsInput(rtgsNumber)), ['EQ_BANK_CODE_NOT_STRING']);
});

test('numeric beneficiary account is refused', () => {
  const asNumber = { ...BT, beneficiaryAccountNo: 460193871411 } as unknown as EquityWithinBankInput;
  assert.deepEqual(codes(validateWithinBankInput(asNumber)), ['EQ_ACCOUNT_NOT_STRING']);
});

test('bank code required and shape-checked for EFT and RTGS', () => {
  assert.deepEqual(codes(validateEftInput({ ...EFT, beneficiaryBankCode: '' })), ['EQ_BANK_CODE_REQUIRED']);
  assert.deepEqual(codes(validateRtgsInput({ ...RTGS, beneficiaryBankCode: ' ' })), ['EQ_BANK_CODE_REQUIRED']);
  assert.deepEqual(codes(validateEftInput({ ...EFT, beneficiaryBankCode: '04A1' })), ['EQ_BANK_CODE_INVALID']);
  assert.deepEqual(codes(validateRtgsInput({ ...RTGS, beneficiaryBankCode: '59000' })), []);
});

// ---------------------------------------------------------------------------
// Required fields per type
// ---------------------------------------------------------------------------

test('within-bank needs only account and name', () => {
  assert.deepEqual(validateWithinBankInput(BT), []);
  assert.deepEqual(codes(validateWithinBankInput({ ...BT, beneficiaryAccountNo: '' })), ['EQ_ACCOUNT_REQUIRED']);
  assert.deepEqual(codes(validateWithinBankInput({ ...BT, beneficiaryName: '  ' })), ['EQ_NAME_REQUIRED']);
  // Not required for BT: bank code, purpose. Passing none is fine.
  assert.doesNotThrow(() => buildWithinBankCsvRow(BT, CTX));
});

test('EFT and RTGS require beneficiary account', () => {
  assert.deepEqual(codes(validateEftInput({ ...EFT, beneficiaryAccountNo: '' })), ['EQ_ACCOUNT_REQUIRED']);
  assert.deepEqual(codes(validateRtgsInput({ ...RTGS, beneficiaryAccountNo: '' })), ['EQ_ACCOUNT_REQUIRED']);
});

test('SWIFT requires account, BIC, name, purpose code and purpose description', () => {
  assert.deepEqual(validateSwiftInput(SWIFT), []);
  assert.deepEqual(codes(validateSwiftInput({ ...SWIFT, beneficiaryAccountNo: '' })), ['EQ_ACCOUNT_REQUIRED']);
  assert.deepEqual(codes(validateSwiftInput({ ...SWIFT, beneficiaryBic: '' })), ['EQ_BIC_REQUIRED']);
  assert.deepEqual(codes(validateSwiftInput({ ...SWIFT, beneficiaryName: '' })), ['EQ_NAME_REQUIRED']);
  assert.deepEqual(codes(validateSwiftInput({ ...SWIFT, purposeCode: '' })), ['EQ_PURPOSE_CODE_REQUIRED']);
  assert.deepEqual(codes(validateSwiftInput({ ...SWIFT, purposeOfPayment: ' ' })), ['EQ_PURPOSE_DESCRIPTION_REQUIRED']);
});

test('BIC must be 8 or 11 characters of the right shape', () => {
  assert.deepEqual(validateSwiftInput({ ...SWIFT, beneficiaryBic: 'CITITZTZ' }), []);
  assert.deepEqual(validateSwiftInput({ ...SWIFT, beneficiaryBic: 'cititztzxxx' }), []);
  assert.deepEqual(codes(validateSwiftInput({ ...SWIFT, beneficiaryBic: 'CITI' })), ['EQ_BIC_INVALID']);
  assert.deepEqual(codes(validateSwiftInput({ ...SWIFT, beneficiaryBic: '12345678' })), ['EQ_BIC_INVALID']);
});

test('debit account is required', () => {
  assert.deepEqual(codes(validateWithinBankInput({ ...BT, debitAccountNo: '' })), ['EQ_DEBIT_ACCOUNT_REQUIRED']);
});

// ---------------------------------------------------------------------------
// Charge type
// ---------------------------------------------------------------------------

test('charge type allows OUR and SHA, defaults to OUR, refuses BEN', () => {
  assert.equal(buildEftCsvRow({ ...EFT, chargeType: 'SHA' }, CTX)['Charge Type'], 'SHA');
  assert.equal(buildEftCsvRow({ ...EFT, chargeType: 'our' }, CTX)['Charge Type'], 'OUR');
  assert.equal(buildEftCsvRow(EFT, CTX)['Charge Type'], 'OUR');
  for (const bad of ['BEN', 'ben', ' BEN ']) {
    assert.deepEqual(codes(validateEftInput({ ...EFT, chargeType: bad })), ['EQ_CHARGE_TYPE_BEN_REFUSED']);
  }
  expectThrowsCode(() => buildSwiftCsvRow({ ...SWIFT, chargeType: 'BEN' }, CTX), 'EQ_CHARGE_TYPE_BEN_REFUSED');
  expectThrowsCode(() => buildWithinBankCsvRow({ ...BT, chargeType: 'BEN' }, CTX), 'EQ_CHARGE_TYPE_BEN_REFUSED');
  assert.deepEqual(codes(validateEftInput({ ...EFT, chargeType: 'XYZ' })), ['EQ_CHARGE_TYPE_INVALID']);
  assert.deepEqual(codes(validateEftInput({ ...EFT, chargeType: '' })), ['EQ_CHARGE_TYPE_INVALID']);
});

// ---------------------------------------------------------------------------
// Purpose codes
// ---------------------------------------------------------------------------

test('EFT purpose code accepts a numeric or an alphabetic code (temporarily permissive)', () => {
  assert.deepEqual(validateEftInput({ ...EFT, purposeCode: '58' }), []);
  assert.deepEqual(validateEftInput({ ...EFT, purposeCode: '7' }), []);
  assert.deepEqual(validateEftInput({ ...EFT, purposeCode: 'SALA' }), []);
  assert.deepEqual(validateEftInput({ ...EFT, purposeCode: 'sala' }), []);
  assert.equal(buildEftCsvRow({ ...EFT, purposeCode: '58' }, CTX)['Purpose Code'], '58');
  assert.equal(buildEftCsvRow({ ...EFT, purposeCode: 'sala' }, CTX)['Purpose Code'], 'SALA');
});

test('EFT purpose code rejects empty and malformed codes', () => {
  for (const empty of ['', '   ']) {
    assert.deepEqual(codes(validateEftInput({ ...EFT, purposeCode: empty })), ['EQ_PURPOSE_CODE_REQUIRED']);
  }
  for (const bad of ['5 8', 'SA1A', 'S', '1234567', 'SALA!', '-58']) {
    assert.deepEqual(codes(validateEftInput({ ...EFT, purposeCode: bad })), ['EQ_PURPOSE_CODE_INVALID'], bad);
  }
  expectThrowsCode(() => buildEftCsvRow({ ...EFT, purposeCode: 'SA1A' }, CTX), 'EQ_PURPOSE_CODE_INVALID');
});

test('RTGS and SWIFT purpose codes must be alphabetic; any code of that shape is accepted', () => {
  for (const code of ['SALA', 'UBIL', 'SUPP', 'ZZZZ']) {
    assert.deepEqual(validateRtgsInput({ ...RTGS, purposeCode: code }), []);
    assert.deepEqual(validateSwiftInput({ ...SWIFT, purposeCode: code }), []);
  }
  for (const bad of ['58', 'SA1A', 'SA LA']) {
    assert.deepEqual(codes(validateRtgsInput({ ...RTGS, purposeCode: bad })), ['EQ_PURPOSE_CODE_INVALID']);
    assert.deepEqual(codes(validateSwiftInput({ ...SWIFT, purposeCode: bad })), ['EQ_PURPOSE_CODE_INVALID']);
  }
  assert.deepEqual(codes(validateRtgsInput({ ...RTGS, purposeCode: '' })), ['EQ_PURPOSE_CODE_REQUIRED']);
});

// ---------------------------------------------------------------------------
// Minimums and currencies
// ---------------------------------------------------------------------------

test('RTGS minimum is UGX 1,000', () => {
  assert.deepEqual(validateRtgsInput({ ...RTGS, amount: 1000 }), []);
  assert.deepEqual(codes(validateRtgsInput({ ...RTGS, amount: 999 })), ['EQ_AMOUNT_BELOW_MINIMUM']);
  // The minimum we were given is UGX only; other currencies are not checked against it.
  assert.deepEqual(validateRtgsInput({ ...RTGS, currency: 'USD', amount: 5 }), []);
});

test('SWIFT minimum is USD 1', () => {
  assert.deepEqual(validateSwiftInput({ ...SWIFT, amount: 1 }), []);
  assert.deepEqual(codes(validateSwiftInput({ ...SWIFT, amount: 0 })), ['EQ_AMOUNT_INVALID']);
  assert.deepEqual(validateSwiftInput({ ...SWIFT, currency: 'JPY', amount: 1 }), []);
});

test('amount must be a positive whole number', () => {
  for (const bad of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(codes(validateWithinBankInput({ ...BT, amount: bad })), ['EQ_AMOUNT_INVALID']);
  }
  const asString = { ...BT, amount: '100' } as unknown as EquityWithinBankInput;
  assert.deepEqual(codes(validateWithinBankInput(asString)), ['EQ_AMOUNT_INVALID']);
});

test('RTGS currency list', () => {
  for (const c of ['UGX', 'USD', 'EUR', 'GBP', 'KES']) {
    assert.deepEqual(validateRtgsInput({ ...RTGS, currency: c, amount: 5000 }), []);
  }
  for (const c of ['CHF', 'JPY', 'ZAR', 'TZS']) {
    assert.deepEqual(codes(validateRtgsInput({ ...RTGS, currency: c })), ['EQ_CURRENCY_UNSUPPORTED']);
  }
  assert.deepEqual(codes(validateRtgsInput({ ...RTGS, currency: '' })), ['EQ_CURRENCY_REQUIRED']);
});

test('SWIFT currency list', () => {
  for (const c of ['CHF', 'EUR', 'GBP', 'JPY', 'KES', 'USD', 'ZAR']) {
    assert.deepEqual(validateSwiftInput({ ...SWIFT, currency: c }), []);
  }
  for (const c of ['UGX', 'TZS', 'AUD']) {
    assert.deepEqual(codes(validateSwiftInput({ ...SWIFT, currency: c })), ['EQ_CURRENCY_UNSUPPORTED']);
  }
});

// ---------------------------------------------------------------------------
// Customer reference and value date
// ---------------------------------------------------------------------------

test('customer reference is required and at most 35 characters', () => {
  assert.deepEqual(validateWithinBankInput({ ...BT, customerReference: 'A'.repeat(35) }), []);
  assert.deepEqual(
    codes(validateWithinBankInput({ ...BT, customerReference: 'A'.repeat(36) })),
    ['EQ_REFERENCE_TOO_LONG']
  );
  assert.deepEqual(codes(validateWithinBankInput({ ...BT, customerReference: '  ' })), ['EQ_REFERENCE_REQUIRED']);
});

test('customer references must be unique across a batch and against other rows', () => {
  assert.deepEqual(validateCustomerReferencesUnique(['a', 'b', 'c']), []);
  assert.deepEqual(codes(validateCustomerReferencesUnique(['a', 'b', ' a '])), ['EQ_REFERENCE_DUPLICATE']);
  assert.deepEqual(codes(validateCustomerReferencesUnique(['a'], ['a'])), ['EQ_REFERENCE_DUPLICATE']);

  expectThrowsCode(
    () =>
      buildNonWalletCsvRows([
        { type: 'BT', ...BT, customerReference: 'DUP' },
        { type: 'EFT', ...EFT, customerReference: 'DUP' },
      ]),
    'EQ_REFERENCE_DUPLICATE'
  );
  expectThrowsCode(
    () => buildNonWalletCsvRows([{ type: 'BT', ...BT }], { alreadyUsedReferences: [BT.customerReference] }),
    'EQ_REFERENCE_DUPLICATE'
  );
});

test('value date is the Kampala date at build time', () => {
  // 22:30 UTC on 6 Nov is 01:30 on 7 Nov in Kampala.
  assert.equal(buildWithinBankCsvRow(BT, CTX)['Value Date'], '07-11-2026');
  assert.equal(buildSwiftCsvRow(SWIFT, { generatedAt: new Date('2026-11-06T20:59:59Z') })['Value Date'], '06-11-2026');
  assert.equal(buildSwiftCsvRow(SWIFT, { generatedAt: new Date('2026-11-06T21:00:00Z') })['Value Date'], '07-11-2026');
});

// ---------------------------------------------------------------------------
// Batch helper and CSV escaping
// ---------------------------------------------------------------------------

test('buildNonWalletCsvRows builds a mixed list in order and reports every issue at once', () => {
  const rows = buildNonWalletCsvRows(
    [
      { type: 'BT', ...BT },
      { type: 'EFT', ...EFT },
      { type: 'RTGS', ...RTGS },
      { type: 'SWIFT', ...SWIFT },
    ],
    CTX
  );
  assert.deepEqual(
    rows.map((r) => [r['Transaction Type Code'], r['Payment Type']]),
    [['BT', ''], ['LBT', 'EFT'], ['LBT', 'RTGS'], ['TT', '']]
  );

  try {
    buildNonWalletCsvRows([
      { type: 'RTGS', ...RTGS, amount: 1, customerReference: 'one' },
      { type: 'SWIFT', ...SWIFT, beneficiaryBic: '', customerReference: 'two' },
    ]);
    assert.fail('should throw');
  } catch (err) {
    assert.ok(err instanceof EquityRowValidationError);
    assert.deepEqual(err.codes, ['EQ_AMOUNT_BELOW_MINIMUM', 'EQ_BIC_REQUIRED']);
  }
});

test('CSV escaping: commas, quotes, line breaks and formula prefixes', () => {
  assert.equal(escapeEquityCsvFieldSafe('plain'), 'plain');
  assert.equal(escapeEquityCsvFieldSafe('Doe, John'), '"Doe, John"');
  assert.equal(escapeEquityCsvFieldSafe('say "hi"'), '"say ""hi"""');
  assert.equal(escapeEquityCsvFieldSafe('a\nb'), '"a\nb"');
  assert.equal(escapeEquityCsvFieldSafe('=1+1'), "'=1+1");
  assert.equal(escapeEquityCsvFieldSafe('+256700000000'), "'+256700000000");
  assert.equal(escapeEquityCsvFieldSafe('-2+3'), "'-2+3");
  assert.equal(escapeEquityCsvFieldSafe('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(escapeEquityCsvFieldSafe('\t=cmd'), "'\t=cmd");
  assert.equal(escapeEquityCsvFieldSafe('=HYPERLINK("x","y")'), '"\'=HYPERLINK(""x"",""y"")"');
  assert.equal(escapeEquityCsvFieldSafe('a=b'), 'a=b');
  assert.equal(escapeEquityCsvFieldSafe(''), '');
});

test('hostile beneficiary name is neutralised in the serialised CSV', () => {
  const row = buildWithinBankCsvRow({ ...BT, beneficiaryName: '=cmd|"/c calc"!A1, x' }, CTX);
  const csv = serializeEquityNonWalletCsv([row]);
  const dataLine = csv.split('\r\n')[1];
  assert.ok(dataLine.includes(`"'=cmd|""/c calc""!A1, x"`), dataLine);
  assert.ok(csv.endsWith('\r\n'));
  assert.equal(csv.split('\r\n')[0], EQUITY_CSV_HEADERS.join(','));
});

// ---------------------------------------------------------------------------
// Account masking
// ---------------------------------------------------------------------------

test('maskAccountNumber keeps only the last 4 characters', () => {
  assert.equal(maskAccountNumber('0460193871411'), '*********1411');
  assert.equal(maskAccountNumber('1234'), '****');
  assert.equal(maskAccountNumber('12'), '**');
  assert.equal(maskAccountNumber(''), '');
  assert.equal(maskAccountNumber(460193871411), '****');
  assert.equal(maskAccountNumber(undefined), '****');
});

test('error text never contains a full account number', () => {
  const badBeneficiary = '04601938-71411';
  const badDebit = '1003 2009 30075';
  const input = { ...BT, beneficiaryAccountNo: badBeneficiary, debitAccountNo: badDebit, chargeType: 'BEN' };
  const issues = validateWithinBankInput(input);
  assert.deepEqual(codes(issues).sort(), ['EQ_ACCOUNT_INVALID', 'EQ_CHARGE_TYPE_BEN_REFUSED', 'EQ_DEBIT_ACCOUNT_INVALID']);

  let thrown = '';
  try {
    buildWithinBankCsvRow(input, CTX);
  } catch (err) {
    thrown = (err as Error).message;
  }
  const all = `${JSON.stringify(issues)} ${thrown}`;
  assert.ok(all.includes('1411'), 'last 4 shown');
  for (const secret of [badBeneficiary, badDebit, '0460193871', '04601938', '1003 2009', '1003200930']) {
    assert.ok(!all.includes(secret), `leaked ${secret}`);
  }
});
