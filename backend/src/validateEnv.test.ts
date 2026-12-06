import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { DEV_JWT_SECRET_FALLBACK, validateProductionEnv } from './validateEnv';

const GOOD_JWT = 'a'.repeat(64);
const GOOD_ENC = 'b'.repeat(64);
const GOOD_BANK = 'c'.repeat(64);

let exits: number[] = [];
const exit = (code: number): void => {
  exits.push(code);
};

beforeEach(() => {
  exits = [];
  mock.method(console, 'error', () => {});
});

afterEach(() => {
  mock.restoreAll();
});

test('production with JWT_SECRET unset exits with code 1', () => {
  validateProductionEnv({ NODE_ENV: 'production', ENCRYPTION_KEY: GOOD_ENC, BANK_ACCOUNT_ENCRYPTION_KEY: GOOD_BANK }, exit);
  assert.deepEqual(exits, [1]);
});

test('production with JWT_SECRET empty or whitespace exits with code 1', () => {
  validateProductionEnv({ NODE_ENV: 'production', JWT_SECRET: '   ', ENCRYPTION_KEY: GOOD_ENC, BANK_ACCOUNT_ENCRYPTION_KEY: GOOD_BANK }, exit);
  assert.deepEqual(exits, [1]);
});

test('production with JWT_SECRET equal to the hardcoded fallback exits with code 1', () => {
  validateProductionEnv(
    { NODE_ENV: 'production', JWT_SECRET: DEV_JWT_SECRET_FALLBACK, ENCRYPTION_KEY: GOOD_ENC, BANK_ACCOUNT_ENCRYPTION_KEY: GOOD_BANK },
    exit
  );
  assert.deepEqual(exits, [1]);
});

test('production with a real JWT_SECRET does not exit', () => {
  validateProductionEnv({ NODE_ENV: 'production', JWT_SECRET: GOOD_JWT, ENCRYPTION_KEY: GOOD_ENC, BANK_ACCOUNT_ENCRYPTION_KEY: GOOD_BANK }, exit);
  assert.deepEqual(exits, []);
});

test('production with a weak (short) JWT_SECRET only warns, as before', () => {
  validateProductionEnv({ NODE_ENV: 'production', JWT_SECRET: 'short-secret', ENCRYPTION_KEY: GOOD_ENC, BANK_ACCOUNT_ENCRYPTION_KEY: GOOD_BANK }, exit);
  assert.deepEqual(exits, []);
});

test('production with a missing or blank ENCRYPTION_KEY exits with code 1', () => {
  validateProductionEnv(
    { NODE_ENV: 'production', JWT_SECRET: GOOD_JWT, BANK_ACCOUNT_ENCRYPTION_KEY: GOOD_BANK },
    exit
  );
  validateProductionEnv(
    {
      NODE_ENV: 'production',
      JWT_SECRET: GOOD_JWT,
      ENCRYPTION_KEY: '   ',
      BANK_ACCOUNT_ENCRYPTION_KEY: GOOD_BANK,
    },
    exit
  );
  assert.deepEqual(exits, [1, 1]);
});

test('production with a placeholder ENCRYPTION_KEY only warns (changing a live key orphans data)', () => {
  validateProductionEnv(
    {
      NODE_ENV: 'production',
      JWT_SECRET: GOOD_JWT,
      ENCRYPTION_KEY: 'change-this-32-char-encryption-key!',
      BANK_ACCOUNT_ENCRYPTION_KEY: GOOD_BANK,
    },
    exit
  );
  assert.deepEqual(exits, []);
});

test('production with a missing or blank BANK_ACCOUNT_ENCRYPTION_KEY exits with code 1', () => {
  validateProductionEnv({ NODE_ENV: 'production', JWT_SECRET: GOOD_JWT, ENCRYPTION_KEY: GOOD_ENC }, exit);
  validateProductionEnv(
    {
      NODE_ENV: 'production',
      JWT_SECRET: GOOD_JWT,
      ENCRYPTION_KEY: GOOD_ENC,
      BANK_ACCOUNT_ENCRYPTION_KEY: ' ',
    },
    exit
  );
  assert.deepEqual(exits, [1, 1]);
});

test('production with a short or placeholder BANK_ACCOUNT_ENCRYPTION_KEY exits with code 1', () => {
  for (const bad of ['short', 'change-this-bank-account-encryption-key!!']) {
    validateProductionEnv(
      {
        NODE_ENV: 'production',
        JWT_SECRET: GOOD_JWT,
        ENCRYPTION_KEY: GOOD_ENC,
        BANK_ACCOUNT_ENCRYPTION_KEY: bad,
      },
      exit
    );
  }
  assert.deepEqual(exits, [1, 1]);
});

test('production with BANK_ACCOUNT_ENCRYPTION_KEY equal to ENCRYPTION_KEY only warns', () => {
  validateProductionEnv(
    {
      NODE_ENV: 'production',
      JWT_SECRET: GOOD_JWT,
      ENCRYPTION_KEY: GOOD_ENC,
      BANK_ACCOUNT_ENCRYPTION_KEY: GOOD_ENC,
    },
    exit
  );
  assert.deepEqual(exits, []);
});

test('non-production never exits, even with no JWT_SECRET', () => {
  validateProductionEnv({ NODE_ENV: 'development' }, exit);
  validateProductionEnv({}, exit);
  assert.deepEqual(exits, []);
});

test('the error output never contains the secret values', () => {
  const secret = 'x'.repeat(20);
  const seen: string[] = [];
  mock.restoreAll();
  mock.method(console, 'error', (...args: unknown[]) => {
    seen.push(args.map(String).join(' '));
  });
  validateProductionEnv({ NODE_ENV: 'production', JWT_SECRET: secret, ENCRYPTION_KEY: GOOD_ENC, BANK_ACCOUNT_ENCRYPTION_KEY: GOOD_BANK }, exit);
  assert.ok(!seen.join('\n').includes(secret));
});
