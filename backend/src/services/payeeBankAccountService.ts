/**
 * Payee bank accounts: create (pending), verify (four-eyes), retire, list (masked).
 *
 * Rows are immutable: an edit retires the old row and creates a new one. Account numbers are
 * stored only as AES-256-GCM ciphertext plus last 4 and a keyed HMAC (see payeeBankAccountCrypto).
 *
 * What leaves this module:
 *   - Public shape only (id, holder name, bank name, bank code, last 4, currency, status).
 *   - decryptPayeeAccountForFileBuild() is the single place a full number is decrypted. It is for
 *     the payment file builder and is NOT reachable from any route.
 *
 * Every create, verify and retire writes an audit_logs row in the same transaction, carrying ids
 * and the last 4 only.
 */
import { v4 as uuidv4 } from 'uuid';
import type { PoolClient } from 'pg';
import { getPool, query, queryOne } from '../db/database';
import { logAudit, type AuditDb } from './auditService';
import { isFarmerVisibleToAgent } from './agentService';
import {
  accountLast4,
  computeAccountHmac,
  decryptPayeeValue,
  encryptPayeeValue,
  normalizeAccountNumber,
  PAYEE_ACCOUNT_CURRENT_KEY_VERSION,
  PayeeKeyConfigError,
} from './payeeBankAccountCrypto';
import {
  UUID_SHAPE,
  validatePayeeBankAccountInput,
  type PayeeAccountIssue,
} from './payeeBankAccountValidation';
import { isAgentRole, normalizeRole } from '../../../shared/src/roles';

export type PayeeAccountStatus = 'pending' | 'verified' | 'rejected' | 'retired';
export const PAYEE_ACCOUNT_STATUSES: readonly PayeeAccountStatus[] = [
  'pending',
  'verified',
  'rejected',
  'retired',
];

/** The only fields ever returned to a caller. No ciphertext, no full number, no HMAC. */
export type PayeeBankAccountPublic = {
  id: string;
  holder_name: string;
  bank_name: string;
  bank_code: string | null;
  account_last4: string;
  currency: string;
  status: PayeeAccountStatus;
};

const PUBLIC_COLUMNS = 'id, holder_name, bank_name, bank_code, account_last4, currency, status';

export type PayeeActor = {
  userId: string;
  role: string;
  region?: string | null;
  district?: string | null;
  ip?: string;
};

export type PayeeErrorCode =
  | 'PBA_VALIDATION'
  | 'PBA_FARMER_NOT_FOUND'
  | 'PBA_FARMER_OUT_OF_SCOPE'
  | 'PBA_DUPLICATE_ACCOUNT'
  | 'PBA_NOT_FOUND'
  | 'PBA_INVALID_STATE'
  | 'PBA_SELF_VERIFY'
  | 'PBA_NOT_VERIFIED'
  | 'PBA_KEY_NOT_CONFIGURED';

const HTTP_STATUS: Record<PayeeErrorCode, number> = {
  PBA_VALIDATION: 400,
  PBA_FARMER_NOT_FOUND: 404,
  PBA_FARMER_OUT_OF_SCOPE: 403,
  PBA_DUPLICATE_ACCOUNT: 409,
  PBA_NOT_FOUND: 404,
  PBA_INVALID_STATE: 409,
  PBA_SELF_VERIFY: 403,
  PBA_NOT_VERIFIED: 409,
  PBA_KEY_NOT_CONFIGURED: 503,
};

export class PayeeBankAccountError extends Error {
  readonly code: PayeeErrorCode;
  readonly httpStatus: number;
  readonly issues?: PayeeAccountIssue[];

  constructor(code: PayeeErrorCode, message: string, issues?: PayeeAccountIssue[]) {
    super(message);
    this.name = 'PayeeBankAccountError';
    this.code = code;
    this.httpStatus = HTTP_STATUS[code];
    this.issues = issues;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* the original error matters more */
    }
    throw err;
  } finally {
    client.release();
  }
}

function requireUuid(id: string, what: string): void {
  if (typeof id !== 'string' || !UUID_SHAPE.test(id)) {
    throw new PayeeBankAccountError('PBA_VALIDATION', `${what} must be a valid id`);
  }
}

/** Agents may only touch farmers inside their own region/district. Everyone else is unscoped here. */
async function assertFarmerAccess(actor: PayeeActor, farmerId: string): Promise<void> {
  const farmer = await queryOne<{ farmer_id: string }>(
    'SELECT farmer_id FROM farmers WHERE farmer_id = $1',
    [farmerId]
  );
  if (!farmer) throw new PayeeBankAccountError('PBA_FARMER_NOT_FOUND', 'Farmer not found');
  if (isAgentRole(normalizeRole(actor.role))) {
    const visible = await isFarmerVisibleToAgent(
      farmerId,
      actor.region ?? '',
      actor.district ?? undefined
    );
    if (!visible) {
      throw new PayeeBankAccountError(
        'PBA_FARMER_OUT_OF_SCOPE',
        'Farmer is outside your assigned region'
      );
    }
  }
}

function audit(
  db: AuditDb,
  actor: PayeeActor,
  action: 'payee_bank_account.create' | 'payee_bank_account.verify' | 'payee_bank_account.retire',
  accountId: string,
  details: { farmer_id: string | null; account_last4: string; created_by?: string }
): Promise<string> {
  // Ids and last 4 only: no names, no bank code, no number, no ciphertext.
  return logAudit(
    {
      userId: actor.userId,
      userRole: actor.role,
      action,
      category: 'financial',
      resourceType: 'payee_bank_account',
      resourceId: accountId,
      details: { payee_bank_account_id: accountId, ...details },
      ipAddress: actor.ip,
      success: true,
    },
    db
  );
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505';
}

const DUPLICATE_MESSAGE = 'This account number is already registered';

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

export async function createPayeeBankAccount(
  actor: PayeeActor,
  rawInput: unknown
): Promise<PayeeBankAccountPublic> {
  const parsed = validatePayeeBankAccountInput(rawInput);
  if (!parsed.ok) {
    throw new PayeeBankAccountError('PBA_VALIDATION', 'Invalid bank account details', parsed.issues);
  }
  const v = parsed.value;

  await assertFarmerAccess(actor, v.farmerId);

  const id = uuidv4();
  let accountEnc: string;
  let ibanEnc: string | null = null;
  let hmac: string;
  try {
    accountEnc = encryptPayeeValue(normalizeAccountNumber(v.accountNumber), id, 'account_number');
    ibanEnc = v.iban ? encryptPayeeValue(v.iban, id, 'iban') : null;
    hmac = computeAccountHmac(v.accountNumber);
  } catch (err) {
    if (err instanceof PayeeKeyConfigError) {
      throw new PayeeBankAccountError('PBA_KEY_NOT_CONFIGURED', 'Bank account encryption is not configured');
    }
    throw err;
  }
  const last4 = accountLast4(v.accountNumber);

  try {
    return await withTransaction(async (client) => {
      // Refuse an account number that is already live (pending or verified) on any payee. The
      // unique index uq_payee_bank_accounts_live_hmac is the race-proof backstop for this check.
      const dup = await client.query(
        `SELECT id FROM payee_bank_accounts
          WHERE account_hmac = $1 AND status IN ('pending', 'verified')
          LIMIT 1`,
        [hmac]
      );
      if (dup.rows.length > 0) {
        throw new PayeeBankAccountError('PBA_DUPLICATE_ACCOUNT', DUPLICATE_MESSAGE);
      }

      const inserted = await client.query<PayeeBankAccountPublic>(
        `INSERT INTO payee_bank_accounts (
           id, farmer_id, payee_type, holder_name, bank_name, bank_code, branch, swift_bic,
           iban_enc, country, currency, account_number_enc, key_version, account_last4,
           account_hmac, status, created_by
         ) VALUES ($1, $2, 'farmer', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'pending', $15)
         RETURNING ${PUBLIC_COLUMNS}`,
        [
          id,
          v.farmerId,
          v.holderName,
          v.bankName,
          v.bankCode,
          v.branch,
          v.swiftBic,
          ibanEnc,
          v.country,
          v.currency,
          accountEnc,
          PAYEE_ACCOUNT_CURRENT_KEY_VERSION,
          last4,
          hmac,
          actor.userId,
        ]
      );
      await audit(client, actor, 'payee_bank_account.create', id, {
        farmer_id: v.farmerId,
        account_last4: last4,
      });
      return inserted.rows[0];
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new PayeeBankAccountError('PBA_DUPLICATE_ACCOUNT', DUPLICATE_MESSAGE);
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Verify / retire
// ---------------------------------------------------------------------------

type LockedRow = {
  id: string;
  farmer_id: string | null;
  status: PayeeAccountStatus;
  created_by: string;
  account_last4: string;
};

async function lockRow(client: PoolClient, id: string): Promise<LockedRow> {
  const res = await client.query<LockedRow>(
    `SELECT id, farmer_id, status, created_by, account_last4
       FROM payee_bank_accounts WHERE id = $1 FOR UPDATE`,
    [id]
  );
  const row = res.rows[0];
  if (!row) throw new PayeeBankAccountError('PBA_NOT_FOUND', 'Bank account not found');
  return row;
}

/** Four-eyes: the verifier must be a different user from the creator. */
export async function verifyPayeeBankAccount(
  actor: PayeeActor,
  accountId: string
): Promise<PayeeBankAccountPublic> {
  requireUuid(accountId, 'Bank account id');
  return withTransaction(async (client) => {
    const row = await lockRow(client, accountId);
    if (String(row.created_by).toLowerCase() === actor.userId.toLowerCase()) {
      throw new PayeeBankAccountError(
        'PBA_SELF_VERIFY',
        'A bank account cannot be verified by the user who created it'
      );
    }
    if (row.status !== 'pending') {
      throw new PayeeBankAccountError(
        'PBA_INVALID_STATE',
        `Only a pending bank account can be verified (current status: ${row.status})`
      );
    }
    const updated = await client.query<PayeeBankAccountPublic>(
      `UPDATE payee_bank_accounts
          SET status = 'verified', verified_by = $2, verified_at = NOW()
        WHERE id = $1
        RETURNING ${PUBLIC_COLUMNS}`,
      [accountId, actor.userId]
    );
    await audit(client, actor, 'payee_bank_account.verify', accountId, {
      farmer_id: row.farmer_id,
      account_last4: row.account_last4,
      created_by: row.created_by,
    });
    return updated.rows[0];
  });
}

export async function retirePayeeBankAccount(
  actor: PayeeActor,
  accountId: string
): Promise<PayeeBankAccountPublic> {
  requireUuid(accountId, 'Bank account id');
  return withTransaction(async (client) => {
    const row = await lockRow(client, accountId);
    if (row.farmer_id && isAgentRole(normalizeRole(actor.role))) {
      // Agents only act inside their own region.
      await assertFarmerAccess(actor, row.farmer_id);
    }
    if (row.status === 'retired') {
      throw new PayeeBankAccountError('PBA_INVALID_STATE', 'Bank account is already retired');
    }
    const updated = await client.query<PayeeBankAccountPublic>(
      `UPDATE payee_bank_accounts
          SET status = 'retired', retired_at = NOW()
        WHERE id = $1
        RETURNING ${PUBLIC_COLUMNS}`,
      [accountId]
    );
    await audit(client, actor, 'payee_bank_account.retire', accountId, {
      farmer_id: row.farmer_id,
      account_last4: row.account_last4,
    });
    return updated.rows[0];
  });
}

// ---------------------------------------------------------------------------
// List (masked)
// ---------------------------------------------------------------------------

export async function listPayeeBankAccounts(
  actor: PayeeActor,
  opts: { farmerId: string; status?: string }
): Promise<PayeeBankAccountPublic[]> {
  requireUuid(opts.farmerId, 'farmer_id');
  if (opts.status !== undefined && !PAYEE_ACCOUNT_STATUSES.includes(opts.status as PayeeAccountStatus)) {
    throw new PayeeBankAccountError('PBA_VALIDATION', 'Unknown status filter');
  }
  await assertFarmerAccess(actor, opts.farmerId);
  const params: unknown[] = [opts.farmerId];
  let statusSql = '';
  if (opts.status) {
    params.push(opts.status);
    statusSql = ' AND status = $2';
  }
  // Explicit column list: ciphertext, HMAC and snapshots are never selected here.
  return query<PayeeBankAccountPublic>(
    `SELECT ${PUBLIC_COLUMNS}
       FROM payee_bank_accounts
      WHERE farmer_id = $1${statusSql}
      ORDER BY created_at DESC`,
    params
  );
}

// ---------------------------------------------------------------------------
// Internal: decrypt for file building. NOT exposed by any route.
// ---------------------------------------------------------------------------

export type PayeeAccountForFileBuild = {
  id: string;
  farmerId: string | null;
  holderName: string;
  bankName: string;
  bankCode: string | null;
  branch: string | null;
  swiftBic: string | null;
  iban: string | null;
  country: string;
  currency: string;
  accountLast4: string;
  /** The full account number. Handle like a secret: never log it, never return it from an API. */
  accountNumber: string;
};

/**
 * Decrypt a VERIFIED payee account for the payment file builder. Throws if the account does not
 * exist or is not verified. Call only from server-side file building; do not wire to a route.
 *
 * `forRebuild` is for regenerating the file of a batch that was ALREADY built: an account that
 * was verified and has since been retired (an edit retires the old row) is accepted, because the
 * rebuilt file must be byte-identical to what was built while the account was verified. A
 * retired account that was never verified, and pending or rejected ones, are still refused.
 * New batches never pass this option.
 */
export async function decryptPayeeAccountForFileBuild(
  accountId: string,
  options: { forRebuild?: boolean } = {}
): Promise<PayeeAccountForFileBuild> {
  requireUuid(accountId, 'Bank account id');
  const row = await queryOne<{
    id: string;
    farmer_id: string | null;
    holder_name: string;
    bank_name: string;
    bank_code: string | null;
    branch: string | null;
    swift_bic: string | null;
    iban_enc: string | null;
    country: string;
    currency: string;
    account_number_enc: string;
    key_version: number;
    account_last4: string;
    status: PayeeAccountStatus;
    verified_at: Date | string | null;
  }>(
    `SELECT id, farmer_id, holder_name, bank_name, bank_code, branch, swift_bic, iban_enc,
            country, currency, account_number_enc, key_version, account_last4, status, verified_at
       FROM payee_bank_accounts WHERE id = $1`,
    [accountId]
  );
  if (!row) throw new PayeeBankAccountError('PBA_NOT_FOUND', 'Bank account not found');
  const usable =
    row.status === 'verified' ||
    (options.forRebuild === true && row.status === 'retired' && row.verified_at != null);
  if (!usable) {
    throw new PayeeBankAccountError('PBA_NOT_VERIFIED', 'Bank account is not verified');
  }
  try {
    return {
      id: row.id,
      farmerId: row.farmer_id,
      holderName: row.holder_name,
      bankName: row.bank_name,
      bankCode: row.bank_code,
      branch: row.branch,
      swiftBic: row.swift_bic,
      iban: row.iban_enc
        ? decryptPayeeValue(row.iban_enc, row.id, 'iban', row.key_version)
        : null,
      country: row.country,
      currency: row.currency,
      accountLast4: row.account_last4,
      accountNumber: decryptPayeeValue(row.account_number_enc, row.id, 'account_number', row.key_version),
    };
  } catch (err) {
    if (err instanceof PayeeKeyConfigError) {
      throw new PayeeBankAccountError('PBA_KEY_NOT_CONFIGURED', 'Bank account encryption is not configured');
    }
    throw err;
  }
}
