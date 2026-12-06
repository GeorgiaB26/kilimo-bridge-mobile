import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { normalizeIdNumber } from '../../../shared/src/validation';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const SALT_ROUNDS = 12;

/**
 * Development-only secret used when ENCRYPTION_KEY is unset outside production. It is public
 * (it lives in the repo), so production must never use it: resolveEncryptionSecret() throws there.
 */
export const DEV_ENCRYPTION_KEY_FALLBACK = 'kilimo-bridge-dev-encryption-key-32b!';

/**
 * The secret behind field encryption. Outside production a missing ENCRYPTION_KEY falls back to
 * the dev constant, exactly as before. In production a missing or blank key is an error: the
 * hardcoded fallback is never used. `env` is injectable for tests.
 */
export function resolveEncryptionSecret(env: NodeJS.ProcessEnv = process.env): string {
  const key = env.ENCRYPTION_KEY;
  if (key && key.trim()) return key;
  if (env.NODE_ENV === 'production') {
    throw new Error('ENCRYPTION_KEY is required in production; refusing to use the development fallback');
  }
  return DEV_ENCRYPTION_KEY_FALLBACK;
}

function getEncryptionKey(): Buffer {
  return crypto.createHash('sha256').update(resolveEncryptionSecret()).digest();
}

/** AES-256-GCM encrypt sensitive field (ID numbers, bank accounts). Not reversible without key. */
export function encryptField(plaintext: string): string {
  if (!plaintext) return '';
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptField(ciphertext: string): string {
  if (!ciphertext || !ciphertext.startsWith('enc:')) return ciphertext;
  const [, ivHex, tagHex, dataHex] = ciphertext.split(':');
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const data = Buffer.from(dataHex, 'hex');
  const decipher = crypto.createDecipheriv(ALGORITHM, getEncryptionKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

export function isEncrypted(value: string): boolean {
  return value?.startsWith('enc:') ?? false;
}

/** bcrypt hash for passwords — one-way, not reversible */
export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, SALT_ROUNDS);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

/** Mask sensitive value for logs/display */
export function maskSensitive(value: string, visibleChars = 4): string {
  if (!value || value.length <= visibleChars) return '****';
  return '*'.repeat(value.length - visibleChars) + value.slice(-visibleChars);
}

function getIdNumberHmacKey(): Buffer {
  const dedicated = process.env.ID_NUMBER_HMAC_KEY?.trim();
  if (dedicated) {
    return crypto.createHash('sha256').update(dedicated).digest();
  }
  const secret = resolveEncryptionSecret();
  return crypto.createHash('sha256').update(`id-number-hmac-v1:${secret}`).digest();
}

/** Deterministic HMAC-SHA256 of normalized ID — used for duplicate detection only. */
export function hashIdNumber(idNumber: string): string {
  const normalized = normalizeIdNumber(idNumber);
  if (!normalized) return '';
  return crypto.createHmac('sha256', getIdNumberHmacKey()).update(normalized, 'utf8').digest('hex');
}
