/**
 * Development-only signing secret used when JWT_SECRET is unset. It is public (it lives in the
 * repo), so production must never run with it — validateProductionEnv() refuses to start.
 */
export const DEV_JWT_SECRET_FALLBACK = 'kilimo-bridge-dev-secret-change-in-production';

/**
 * Validate production env vars on startup.
 *
 * Fatal (process exits):
 *  - JWT_SECRET missing or equal to the hardcoded dev fallback — anyone could forge tokens.
 *  - ENCRYPTION_KEY missing — field encryption would silently use a key that lives in the repo.
 *  - BANK_ACCOUNT_ENCRYPTION_KEY missing, shorter than 32 characters or a placeholder — payee
 *    bank accounts cannot be encrypted safely. (New key, no existing data, so strict is free.)
 * Everything else is a warning only.
 *
 * `env` and `exit` are injectable for tests.
 */
export function validateProductionEnv(
  env: NodeJS.ProcessEnv = process.env,
  exit: (code: number) => void = (code) => process.exit(code)
): void {
  if (env.NODE_ENV !== 'production') return;

  const problems: string[] = [];
  const fatal: string[] = [];

  const jwt = (env.JWT_SECRET ?? '').trim();
  if (!jwt || jwt === DEV_JWT_SECRET_FALLBACK) {
    fatal.push(
      'JWT_SECRET is missing or equals the built-in development fallback. Refusing to start in production.'
    );
  } else if (jwt.length < 32 || /openssl|change-this|<run:/i.test(jwt)) {
    problems.push(
      'JWT_SECRET is missing or still a placeholder. Run: openssl rand -hex 32 — paste the output in Render.'
    );
  }

  const enc = env.ENCRYPTION_KEY ?? '';
  if (!enc.trim()) {
    fatal.push(
      'ENCRYPTION_KEY is missing. Refusing to start in production (no development fallback is used).'
    );
  } else if (enc.length < 16 || /openssl|change-this|<run:/i.test(enc)) {
    problems.push(
      'ENCRYPTION_KEY is still a placeholder or too short. Changing it would orphan existing encrypted data — rotate with the key-rotation script.'
    );
  }

  const bankKey = env.BANK_ACCOUNT_ENCRYPTION_KEY ?? '';
  if (!bankKey.trim()) {
    fatal.push(
      'BANK_ACCOUNT_ENCRYPTION_KEY is missing. Refusing to start in production. Generate with: openssl rand -hex 32'
    );
  } else if (bankKey.length < 32 || /openssl|change-this|<run:/i.test(bankKey)) {
    fatal.push(
      'BANK_ACCOUNT_ENCRYPTION_KEY is a placeholder or shorter than 32 characters. Refusing to start. Run: openssl rand -hex 32'
    );
  } else if (bankKey === enc) {
    problems.push(
      'BANK_ACCOUNT_ENCRYPTION_KEY equals ENCRYPTION_KEY. Use a separate secret so the two can be rotated independently.'
    );
  }

  if (problems.length > 0 || fatal.length > 0) {
    console.error('\n=== Render environment misconfiguration ===');
    for (const p of fatal) console.error(`  • FATAL: ${p}`);
    for (const p of problems) console.error(`  • ${p}`);
    console.error('============================================\n');
  }

  if (fatal.length > 0) {
    exit(1);
  }
}
