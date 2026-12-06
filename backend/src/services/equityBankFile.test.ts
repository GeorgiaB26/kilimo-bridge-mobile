/**
 * Pure tests for bank file generation: one row per rail, file naming, and that an account
 * number never appears in an error.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildBankRow,
  generateBankBatchFile,
  rowErrorCodes,
  type BankFileLine,
  type BankFileSettings,
} from './equityBankFile';
import { generateUgandaBatchFile } from './equityBatchService';

const AT = new Date('2026-11-23T09:15:30Z'); // Kampala 12:15:30, 23 November 2026
const ACCOUNT = '0100123456789';

function settings(over: Partial<BankFileSettings> = {}): BankFileSettings {
  return {
    customerId: '56010646936',
    templateId: 'TMP224',
    entityCode: 'DRAPIUSUG',
    filenameMiddleSegment: 'MD',
    rail: 'eft',
    currency: 'UGX',
    debitAccountNo: '1003200930075',
    purposeCode: '58',
    purposeOfPayment: null,
    ...over,
  };
}

function line(over: Partial<BankFileLine> = {}): BankFileLine {
  return {
    customerReference: 'PB-UG-UGX-20261123-001-001',
    beneficiaryName: 'Zuberi Mwesigwa',
    accountNumber: ACCOUNT,
    bankCode: '0401',
    swiftBic: null,
    amount: 25000,
    ...over,
  };
}

test('file: each rail fills the confirmed columns', () => {
  const bt = buildBankRow(settings({ rail: 'within_bank', purposeCode: null }), line({ bankCode: null }), AT);
  assert.equal(bt['Transaction Type Code'], 'BT');
  assert.equal(bt['Payment Type'], '');
  assert.equal(bt['Beneficiary Bank Swift Code / Local Bank Code'], '');

  const eft = buildBankRow(settings(), line(), AT);
  assert.equal(eft['Transaction Type Code'], 'LBT');
  assert.equal(eft['Payment Type'], 'EFT');
  assert.equal(eft['Beneficiary Bank Swift Code / Local Bank Code'], '0401'); // leading zero kept
  assert.equal(eft['Purpose Code'], '58');

  const rtgs = buildBankRow(settings({ rail: 'rtgs', purposeCode: 'SUPP' }), line(), AT);
  assert.equal(rtgs['Transaction Type Code'], 'LBT');
  assert.equal(rtgs['Payment Type'], 'RTGS');

  const swift = buildBankRow(
    settings({ rail: 'swift', currency: 'USD', purposeCode: 'SUPP', purposeOfPayment: 'FARM PRODUCE' }),
    line({ bankCode: null, swiftBic: 'CITITZTZXXX', amount: 120 }),
    AT
  );
  assert.equal(swift['Transaction Type Code'], 'TT');
  assert.equal(swift['Payment Type'], '');
  assert.equal(swift['Beneficiary Bank Swift Code / Local Bank Code'], 'CITITZTZXXX');
  assert.equal(swift['Purpose Of Payment'], 'FARM PRODUCE');
  assert.equal(swift['Transaction Currency'], 'USD');

  for (const row of [bt, eft, rtgs, swift]) {
    assert.equal(row['Beneficiary Account No.'], ACCOUNT); // string, leading zero preserved
    assert.equal(row['Value Date'], '23-11-2026'); // Kampala date
    assert.equal(row['Beneficiary Mobile No'], '');
    assert.equal(row['Service Provider'], '');
    assert.equal(row['Charge Type'], 'OUR');
  }
  assert.equal(eft['Customer Reference No'], 'PB-UG-UGX-20261123-001-001');
  assert.equal(eft['Beneficiary Name'], 'Zuberi Mwesigwa');
});

test('file: the file name uses the existing MD bulk convention, identical to a wallet file name', () => {
  const bank = generateBankBatchFile(settings(), AT, [line()]);
  const wallet = generateUgandaBatchFile(
    {
      customerId: '56010646936',
      templateId: 'TMP224',
      debitAccountNo: '1003200930075',
      entityCode: 'DRAPIUSUG',
      filenameMiddleSegment: 'MD',
    },
    AT,
    [{ bankTransactionId: 'x', beneficiaryName: 'A B', beneficiaryMobileNo: '0751000001', amount: 1000 }]
  );
  assert.equal(bank.filename, wallet.filename);
  assert.match(bank.filename, /^TMP224_56010646936_56010646936_MD_23112026_DRAPIUSUG_ALL20261123121530\.csv$/);
});

test('file: content is CRLF CSV with the 16-column header and one row per line, sha256 of the content', () => {
  const file = generateBankBatchFile(settings(), AT, [
    line(),
    line({ customerReference: 'PB-UG-UGX-20261123-001-002', amount: 5000, accountNumber: '0100987654321' }),
  ]);
  const rows = file.content.split('\r\n');
  assert.equal(rows.length, 4); // header + 2 + trailing empty
  assert.equal(rows[0].split(',').length, 16);
  assert.equal(file.rows.length, 2);
  assert.deepEqual(file.customerReferences, ['PB-UG-UGX-20261123-001-001', 'PB-UG-UGX-20261123-001-002']);
  assert.match(file.sha256, /^[0-9a-f]{64}$/);
  assert.equal(file.sequenceNo, null);
  assert.equal(file.valueDateFormatted, '23-11-2026');
});

test('file: CSV-hostile names are escaped', () => {
  const file = generateBankBatchFile(settings(), AT, [line({ beneficiaryName: 'Okello, Peter "PJ"' })]);
  assert.match(file.content, /"Okello, Peter ""PJ"""/);
});

test('file: duplicate customer references are refused', () => {
  assert.throws(() => generateBankBatchFile(settings(), AT, [line(), line()]), /Duplicate customer reference/);
});

test('file: zero lines are refused', () => {
  assert.throws(() => generateBankBatchFile(settings(), AT, []), /zero payment lines/);
});

test('file: an unknown rail throws and never builds a row', () => {
  assert.throws(
    () => buildBankRow(settings({ rail: 'mobile' as never }), line(), AT),
    /Unsupported bank payment rail/
  );
});

test('file: validation errors carry codes and never the full account number', () => {
  const cases: Array<[BankFileSettings, BankFileLine]> = [
    [settings(), line({ accountNumber: `${ACCOUNT}!!` })], // not alphanumeric
    [settings(), line({ bankCode: '12' })], // bad bank code
    [settings({ rail: 'rtgs', purposeCode: '58' }), line()], // RTGS purpose must be alphabetic
    [settings({ rail: 'rtgs', purposeCode: 'SUPP' }), line({ amount: 500 })], // below RTGS minimum
    [settings({ purposeCode: null }), line()], // missing purpose code
  ];
  for (const [s, l] of cases) {
    try {
      buildBankRow(s, l, AT);
      assert.fail('expected a validation error');
    } catch (err) {
      const text = `${(err as Error).message} ${rowErrorCodes(err)}`;
      assert.doesNotMatch(text, new RegExp(ACCOUNT), 'full account number leaked');
      assert.match(rowErrorCodes(err), /^EQ_[A-Z_]+(,EQ_[A-Z_]+)*$/);
    }
  }
});
