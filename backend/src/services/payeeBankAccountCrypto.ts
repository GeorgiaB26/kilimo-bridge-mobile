/**
 * Encryption and duplicate-detection hashing for payee bank accounts.
 *
 * - Secret: BANK_ACCOUNT_ENCRYPTION_KEY (required; there is no development fallback). It is kept
 *   separate from ENCRYPTION_KEY so the two can be rotated independently.
 * - Two independent 256-bit keys are derived from that one secret with HKDF-SHA256, using
 *   different `info` labels: one for AES-256-GCM, one for the account HMAC. Neither key is ever
 *   used for the other purpose.
 * - Ciphertext format: `v<key_version>:<iv>:<tag>:<data>` (base64url parts). The version prefix
 *   says which key version produced it and is stored in payee_bank_accounts.key_version as well.
 * - Each ciphertext is bound (as GCM additional data) to its row id and field name, so a stored
 *   value copied onto another row, or into another column, fails to decrypt.
 *
 * Nothing here logs. Error messages never contain a secret or an account number.
 */
import crypto from 'crypto';

/** The key version new rows are written with. Only version 1 exists today. */
export const PAYEE_ACCOUNT_CURRENT_KEY_VERSION = 1;

export const BANK_ACCOUNT_KEY_MIN_LENGTH = 32;

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // recommended nonce size for GCM
const HKDF_SALT = 'kilimo-bridge:payee-bank-accounts';

export class PayeeKeyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayeeKeyConfigError';
  }
}

function readSecret(env: NodeJS.ProcessEnv): string {
  const secret = env.BANK_ACCOUNT_ENCRYPTION_KEY ?? '';
  if (!secret.trim()) {
    throw new PayeeKeyConfigError('BANK_ACCOUNT_ENCRYPTION_KEY is not set');
  }
  if (secret.length < BANK_ACCOUNT_KEY_MIN_LENGTH) {
    throw new PayeeKeyConfigError(
      `BANK_ACCOUNT_ENCRYPTION_KEY must be at least ${BANK_ACCOUNT_KEY_MIN_LENGTH} characters`
    );
  }
  return secret;
}

function derive(secret: string, info: string): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', secret, HKDF_SALT, info, 32));
}

function encryptionKey(version: number, env: NodeJS.ProcessEnv): Buffer {
  if (version !== PAYEE_ACCOUNT_CURRENT_KEY_VERSION) {
    throw new PayeeKeyConfigError(`No key is configured for payee account key version ${version}`);
  }
  return derive(readSecret(env), `aes-256-gcm:v${version}`);
}

function hmacKey(env: NodeJS.ProcessEnv): Buffer {
  // The HMAC key is deliberately not versioned with the encryption key: the unique index on
  // account_hmac must keep matching across an encryption key rotation.
  return derive(readSecret(env), 'hmac-sha256:account-number');
}

function aadFor(rowId: string, field: string): Buffer {
  return Buffer.from(`payee_bank_accounts|${rowId}|${field}`, 'utf8');
}

/** Encrypt one value for a given row and field. Returns `v1:iv:tag:data`. */
export function encryptPayeeValue(
  plaintext: string,
  rowId: string,
  field: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (!plaintext) throw new Error('Cannot encrypt an empty value');
  const version = PAYEE_ACCOUNT_CURRENT_KEY_VERSION;
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, encryptionKey(version, env), iv);
  cipher.setAAD(aadFor(rowId, field));
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v${version}:${iv.toString('base64url')}:${tag.toString('base64url')}:${data.toString('base64url')}`;
}

/** Version a ciphertext was written with, or null if it is not in our format. */
export function payeeCiphertextVersion(ciphertext: string): number | null {
  const match = /^v(\d+):/.exec(ciphertext);
  return match ? Number(match[1]) : null;
}

/**
 * Decrypt a value written by encryptPayeeValue. `expectedKeyVersion` is the row's key_version
 * column; it must match the ciphertext prefix. Throws a generic error on any failure.
 */
export function decryptPayeeValue(
  ciphertext: string,
  rowId: string,
  field: string,
  expectedKeyVersion: number,
  env: NodeJS.ProcessEnv = process.env
): string {
  const parts = ciphertext.split(':');
  const version = payeeCiphertextVersion(ciphertext);
  if (parts.length !== 4 || version === null || version !== expectedKeyVersion) {
    throw new Error('Payee account ciphertext is malformed or has the wrong key version');
  }
  const key = encryptionKey(version, env); // may throw PayeeKeyConfigError
  try {
    const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(parts[1], 'base64url'));
    decipher.setAAD(aadFor(rowId, field));
    decipher.setAuthTag(Buffer.from(parts[2], 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(parts[3], 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    // Never include the ciphertext, the row, or the library message.
    throw new Error('Payee account value could not be decrypted');
  }
}

/** Canonical form used for hashing and last-4: trimmed and upper-cased. */
export function normalizeAccountNumber(accountNumber: string): string {
  return accountNumber.trim().toUpperCase();
}

/** Keyed, deterministic HMAC-SHA256 (hex) of the normalised account number. */
export function computeAccountHmac(accountNumber: string, env: NodeJS.ProcessEnv = process.env): string {
  return crypto
    .createHmac('sha256', hmacKey(env))
    .update(normalizeAccountNumber(accountNumber), 'utf8')
    .digest('hex');
}

/** Last 4 characters of the normalised account number. */
export function accountLast4(accountNumber: string): string {
  return normalizeAccountNumber(accountNumber).slice(-4);
}
