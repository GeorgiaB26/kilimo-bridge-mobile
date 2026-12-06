import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import {
  DEV_ENCRYPTION_KEY_FALLBACK,
  decryptField,
  encryptField,
  hashIdNumber,
  resolveEncryptionSecret,
} from './encryptionService';

const saved = { ...process.env };

beforeEach(() => {
  delete process.env.ENCRYPTION_KEY;
  delete process.env.ID_NUMBER_HMAC_KEY;
  process.env.NODE_ENV = 'test';
});

afterEach(() => {
  for (const k of ['ENCRYPTION_KEY', 'ID_NUMBER_HMAC_KEY', 'NODE_ENV']) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

test('production without ENCRYPTION_KEY refuses to use the dev fallback', () => {
  const env = { NODE_ENV: 'production' } as NodeJS.ProcessEnv;
  assert.throws(() => resolveEncryptionSecret(env), /ENCRYPTION_KEY is required in production/);
  assert.throws(() => resolveEncryptionSecret({ ...env, ENCRYPTION_KEY: '   ' }), /required in production/);

  process.env.NODE_ENV = 'production';
  assert.throws(() => encryptField('secret value'), /required in production/);
  assert.throws(() => decryptField('enc:00:00:00'), /required in production/);
  assert.throws(() => hashIdNumber('12345678'), /required in production/);
});

test('production with ENCRYPTION_KEY round-trips and never uses the fallback', () => {
  process.env.NODE_ENV = 'production';
  process.env.ENCRYPTION_KEY = 'p'.repeat(64);
  process.env.ID_NUMBER_HMAC_KEY = 'h'.repeat(64);
  const enc = encryptField('0460193871411');
  assert.equal(decryptField(enc), '0460193871411');
  assert.equal(resolveEncryptionSecret(), 'p'.repeat(64));

  // Prove the fallback key cannot decrypt production data.
  delete process.env.ENCRYPTION_KEY;
  process.env.NODE_ENV = 'test';
  assert.equal(resolveEncryptionSecret(), DEV_ENCRYPTION_KEY_FALLBACK);
  assert.throws(() => decryptField(enc));
});

test('outside production the dev fallback still works, exactly as before', () => {
  for (const nodeEnv of ['development', 'test', undefined]) {
    const env = { NODE_ENV: nodeEnv } as NodeJS.ProcessEnv;
    assert.equal(resolveEncryptionSecret(env), DEV_ENCRYPTION_KEY_FALLBACK);
  }
  const enc = encryptField('value');
  assert.equal(decryptField(enc), 'value');
  assert.ok(hashIdNumber('12345678').length > 0);
});

test('a configured ENCRYPTION_KEY is used verbatim (existing ciphertexts keep decrypting)', () => {
  const env = { NODE_ENV: 'production', ENCRYPTION_KEY: 'abc-real-key-0123456789' } as NodeJS.ProcessEnv;
  assert.equal(resolveEncryptionSecret(env), 'abc-real-key-0123456789');
});
