import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  validatePayeeBankAccountInput,
  type PayeeAccountIssue,
  type PayeeAccountIssueCode,
} from './payeeBankAccountValidation';

const GOOD = {
  farmerId: '11111111-1111-4111-8111-111111111111',
  holderName: 'Jane Farmer',
  bankName: 'Equity Bank',
  accountNumber: '0460193871411',
  bankCode: '0401',
  branch: 'Kampala Road',
  swiftBic: 'EQBLUGKA',
  country: 'ug',
  currency: 'ugx',
};

function codes(raw: unknown): PayeeAccountIssueCode[] {
  const r = validatePayeeBankAccountInput(raw);
  return r.ok ? [] : r.issues.map((i: PayeeAccountIssue) => i.code);
}

test('a good input is accepted and normalised; leading zeros survive', () => {
  const r = validatePayeeBankAccountInput(GOOD);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.value.accountNumber, '0460193871411');
    assert.equal(r.value.bankCode, '0401');
    assert.equal(r.value.country, 'UG');
    assert.equal(r.value.currency, 'UGX');
    assert.equal(r.value.swiftBic, 'EQBLUGKA');
    assert.equal(r.value.iban, null);
  }
});

test('bank code and BIC are optional', () => {
  assert.deepEqual(codes({ ...GOOD, bankCode: undefined, swiftBic: undefined }), []);
  assert.deepEqual(codes({ ...GOOD, bankCode: '', swiftBic: '' }), []);
});

test('account number: required, string, alphanumeric, 4 to 34 characters', () => {
  assert.deepEqual(codes({ ...GOOD, accountNumber: undefined }), ['PBA_ACCOUNT_REQUIRED']);
  assert.deepEqual(codes({ ...GOOD, accountNumber: '  ' }), ['PBA_ACCOUNT_REQUIRED']);
  assert.deepEqual(codes({ ...GOOD, accountNumber: 460193871411 }), ['PBA_ACCOUNT_NOT_STRING']);
  assert.deepEqual(codes({ ...GOOD, accountNumber: '0460-1938-7141' }), ['PBA_ACCOUNT_INVALID']);
  assert.deepEqual(codes({ ...GOOD, accountNumber: '04601 93871411' }), ['PBA_ACCOUNT_INVALID']);
  assert.deepEqual(codes({ ...GOOD, accountNumber: '123' }), ['PBA_ACCOUNT_INVALID']);
  assert.deepEqual(codes({ ...GOOD, accountNumber: 'A'.repeat(34) }), []);
  assert.deepEqual(codes({ ...GOOD, accountNumber: 'A'.repeat(35) }), ['PBA_ACCOUNT_INVALID']);
  assert.deepEqual(codes({ ...GOOD, accountNumber: 'GB29NWBK60161331926819' }), []);
});

test('bank code: a string of 4 to 6 digits, never a number', () => {
  assert.deepEqual(codes({ ...GOOD, bankCode: 401 }), ['PBA_BANK_CODE_NOT_STRING']);
  for (const bad of ['040', '1234567', '04A1', '04-01']) {
    assert.deepEqual(codes({ ...GOOD, bankCode: bad }), ['PBA_BANK_CODE_INVALID'], bad);
  }
  for (const ok of ['0401', '59000', '012345']) assert.deepEqual(codes({ ...GOOD, bankCode: ok }), []);
});

test('BIC: 8 or 11 characters', () => {
  assert.deepEqual(codes({ ...GOOD, swiftBic: 'CITITZTZXXX' }), []);
  assert.deepEqual(codes({ ...GOOD, swiftBic: 'cititztz' }), []);
  for (const bad of ['CITI', 'CITITZTZX', 'CITITZTZXXXX', '12345678']) {
    assert.deepEqual(codes({ ...GOOD, swiftBic: bad }), ['PBA_BIC_INVALID'], bad);
  }
});

test('other required fields', () => {
  assert.deepEqual(codes({ ...GOOD, farmerId: 'nope' }), ['PBA_FARMER_ID_INVALID']);
  assert.deepEqual(codes({ ...GOOD, holderName: ' ' }), ['PBA_HOLDER_NAME_REQUIRED']);
  assert.deepEqual(codes({ ...GOOD, bankName: '' }), ['PBA_BANK_NAME_REQUIRED']);
  assert.deepEqual(codes({ ...GOOD, country: 'UGA' }), ['PBA_COUNTRY_INVALID']);
  assert.deepEqual(codes({ ...GOOD, currency: 'US' }), ['PBA_CURRENCY_INVALID']);
  assert.deepEqual(codes({ ...GOOD, holderName: 'x'.repeat(141) }), ['PBA_FIELD_TOO_LONG']);
  assert.deepEqual(codes(null), [
    'PBA_FARMER_ID_INVALID',
    'PBA_HOLDER_NAME_REQUIRED',
    'PBA_BANK_NAME_REQUIRED',
    'PBA_ACCOUNT_REQUIRED',
    'PBA_COUNTRY_INVALID',
    'PBA_CURRENCY_INVALID',
  ]);
});

test('an IBAN is validated and compacted', () => {
  const r = validatePayeeBankAccountInput({ ...GOOD, iban: 'gb29 nwbk 6016 1331 9268 19' });
  assert.ok(r.ok);
  if (r.ok) assert.equal(r.value.iban, 'GB29NWBK60161331926819');
  assert.deepEqual(codes({ ...GOOD, iban: 'NOT AN IBAN' }), ['PBA_IBAN_INVALID']);
});

test('issue text never contains a full account number', () => {
  const bad = '0460-1938-7141';
  const r = validatePayeeBankAccountInput({ ...GOOD, accountNumber: bad, iban: 'GB29-BAD-0000-1234' });
  assert.ok(!r.ok);
  if (!r.ok) {
    const text = JSON.stringify(r.issues);
    assert.ok(text.includes('7141'));
    assert.ok(!text.includes(bad));
    assert.ok(!text.includes('0460-1938'));
    assert.ok(!text.includes('GB29-BAD-0000'));
  }
});
