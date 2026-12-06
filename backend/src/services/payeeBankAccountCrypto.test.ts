import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import {
  accountLast4,
  computeAccountHmac,
  decryptPayeeValue,
  encryptPayeeValue,
  normalizeAccountNumber,
  payeeCiphertextVersion,
  PayeeKeyConfigError,
} from './payeeBankAccountCrypto';

const ENV = { BANK_ACCOUNT_ENCRYPTION_KEY: 'k'.repeat(48) } as NodeJS.ProcessEnv;
const OTHER_ENV = { BANK_ACCOUNT_ENCRYPTION_KEY: 'z'.repeat(48) } as NodeJS.ProcessEnv;
const ROW = '22222222-2222-4222-8222-222222222222';
const ACCOUNT = '0460193871411';

test('ciphertext has the v1: prefix and round-trips, leading zero kept', () => {
  const ct = encryptPayeeValue(ACCOUNT, ROW, 'account_number', ENV);
  assert.ok(ct.startsWith('v1:'));
  assert.equal(payeeCiphertextVersion(ct), 1);
  assert.equal(ct.split(':').length, 4);
  assert.ok(!ct.includes(ACCOUNT));
  assert.equal(decryptPayeeValue(ct, ROW, 'account_number', 1, ENV), ACCOUNT);
});

test('encryption is randomised: same input gives different ciphertext', () => {
  const a = encryptPayeeValue(ACCOUNT, ROW, 'account_number', ENV);
  const b = encryptPayeeValue(ACCOUNT, ROW, 'account_number', ENV);
  assert.notEqual(a, b);
});

test('ciphertext is bound to its row and field, and to the key', () => {
  const ct = encryptPayeeValue(ACCOUNT, ROW, 'account_number', ENV);
  assert.throws(() => decryptPayeeValue(ct, '33333333-3333-4333-8333-333333333333', 'account_number', 1, ENV), /could not be decrypted/);
  assert.throws(() => decryptPayeeValue(ct, ROW, 'iban', 1, ENV), /could not be decrypted/);
  assert.throws(() => decryptPayeeValue(ct, ROW, 'account_number', 1, OTHER_ENV), /could not be decrypted/);
});

test('tampered or malformed ciphertext fails with a generic error', () => {
  const ct = encryptPayeeValue(ACCOUNT, ROW, 'account_number', ENV);
  const parts = ct.split(':');
  const tampered = [parts[0], parts[1], parts[2], Buffer.from('zzzz').toString('base64url')].join(':');
  assert.throws(() => decryptPayeeValue(tampered, ROW, 'account_number', 1, ENV), /could not be decrypted/);
  assert.throws(() => decryptPayeeValue('enc:aa:bb:cc', ROW, 'account_number', 1, ENV), /malformed/);
  assert.throws(() => decryptPayeeValue('v1:onlythree:parts', ROW, 'account_number', 1, ENV), /malformed/);
  // key_version column must agree with the prefix
  assert.throws(() => decryptPayeeValue(ct, ROW, 'account_number', 2, ENV), /wrong key version/);
  for (const t of [tampered, 'enc:aa:bb:cc']) {
    try {
      decryptPayeeValue(t, ROW, 'account_number', 1, ENV);
    } catch (err) {
      assert.ok(!(err as Error).message.includes(ACCOUNT));
    }
  }
});

test('a missing, blank or short key is refused, with no fallback', () => {
  for (const env of [{}, { BANK_ACCOUNT_ENCRYPTION_KEY: '  ' }, { BANK_ACCOUNT_ENCRYPTION_KEY: 'short' }]) {
    assert.throws(() => encryptPayeeValue(ACCOUNT, ROW, 'account_number', env as NodeJS.ProcessEnv), PayeeKeyConfigError);
    assert.throws(() => computeAccountHmac(ACCOUNT, env as NodeJS.ProcessEnv), PayeeKeyConfigError);
  }
  // ENCRYPTION_KEY alone is not enough
  assert.throws(
    () => encryptPayeeValue(ACCOUNT, ROW, 'account_number', { ENCRYPTION_KEY: 'e'.repeat(64) } as NodeJS.ProcessEnv),
    PayeeKeyConfigError
  );
});

test('HMAC is deterministic, normalised, keyed, and independent of the encryption key', () => {
  const h1 = computeAccountHmac(ACCOUNT, ENV);
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.equal(computeAccountHmac(`  ${ACCOUNT}  `, ENV), h1);
  assert.equal(computeAccountHmac('gb29nwbk60161331926819', ENV), computeAccountHmac('GB29NWBK60161331926819', ENV));
  assert.notEqual(computeAccountHmac(ACCOUNT, OTHER_ENV), h1);
  assert.notEqual(computeAccountHmac('0460193871412', ENV), h1);
  // The HMAC key is derived from the secret, not the secret itself, and is not the encryption key.
  const naive = createHmac('sha256', ENV.BANK_ACCOUNT_ENCRYPTION_KEY as string)
    .update(ACCOUNT, 'utf8')
    .digest('hex');
  assert.notEqual(h1, naive);
  assert.ok(!h1.includes(ACCOUNT));
});

test('normalise and last4', () => {
  assert.equal(normalizeAccountNumber(' ab12cd34 '), 'AB12CD34');
  assert.equal(accountLast4(ACCOUNT), '1411');
  assert.equal(accountLast4(' gb29nwbk6016 '), '6016');
});
