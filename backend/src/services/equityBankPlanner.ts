/**
 * Bank (non-wallet) payments for the Uganda portal flow: selection SQL, configuration and the
 * pure planner. No database access and no decryption here.
 *
 * A portal batch holds ONE payment method and ONE rail (payment_batches.payment_method /
 * payment_rail). The planner works per portal batch and refuses a batch whose lines disagree
 * with it. Anything that is not exactly 'bank' with a known rail is refused: it never falls back
 * to wallet. Nothing in this file ever sees an account number; the planner only sees the payee
 * account's status, holder name, bank code, BIC, currency and key version.
 *
 * Assumption (flagged in the PR): payment_lines and payment_batches carry the columns Lovable
 * added: payment_method, payment_rail, payee_bank_account_id (lines) and payment_method,
 * payment_rail (batches).
 */

import {
  EQUITY_RTGS_CURRENCIES,
  EQUITY_SWIFT_CURRENCIES,
} from './equityNonWalletRows';

// ---------------------------------------------------------------------------
// Rails, currencies, configuration
// ---------------------------------------------------------------------------

export const BANK_RAILS = ['within_bank', 'eft', 'rtgs', 'swift'] as const;
export type BankRail = (typeof BANK_RAILS)[number];

export function isBankRail(value: unknown): value is BankRail {
  return typeof value === 'string' && (BANK_RAILS as readonly string[]).includes(value);
}

/**
 * Currencies a portal bank batch may use, per rail. RTGS and SWIFT use the bank's lists (see
 * equityNonWalletRows.ts). Within-bank and EFT are UGX only until Equity confirms more: a wider
 * list is a one-line change here.
 */
export const BANK_RAIL_CURRENCIES: Readonly<Record<BankRail, readonly string[]>> = {
  within_bank: ['UGX'],
  eft: ['UGX'],
  rtgs: EQUITY_RTGS_CURRENCIES,
  swift: EQUITY_SWIFT_CURRENCIES,
};

/** UGX keeps today's variable names; every other currency gets a suffixed one. */
export function debitAccountEnvName(currency: string): string {
  return currency === 'UGX' ? 'EQUITY_UG_DEBIT_ACCOUNT' : `EQUITY_UG_DEBIT_ACCOUNT_${currency}`;
}

/** Per-run cap on the total amount of one currency (UGX uses the existing variable). */
export function maxTotalEnvName(currency: string): string {
  return currency === 'UGX' ? 'EQUITY_AUTO_SEND_MAX_TOTAL' : `EQUITY_AUTO_SEND_MAX_TOTAL_${currency}`;
}

/** Purpose code per rail that needs one (within-bank has none). Fail closed when missing. */
export const PURPOSE_CODE_ENV: Readonly<Record<Exclude<BankRail, 'within_bank'>, string>> = {
  eft: 'EQUITY_UG_BANK_PURPOSE_CODE_EFT',
  rtgs: 'EQUITY_UG_BANK_PURPOSE_CODE_RTGS',
  swift: 'EQUITY_UG_BANK_PURPOSE_CODE_SWIFT',
};
export const SWIFT_PURPOSE_DESCRIPTION_ENV = 'EQUITY_UG_BANK_PURPOSE_DESCRIPTION_SWIFT';

export type BankRailSettings = {
  rail: BankRail;
  currency: string;
  debitAccountNo: string;
  purposeCode: string | null;
  purposeOfPayment: string | null;
};

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return env[name]?.trim() || undefined;
}

/**
 * The environment-derived settings for one rail and currency, or the NAMES of the variables
 * that are missing (never their values). Never throws.
 */
export function resolveBankRailSettings(
  rail: BankRail,
  currency: string,
  env: NodeJS.ProcessEnv = process.env
): { ok: true; settings: BankRailSettings } | { ok: false; missing: string[] } {
  const missing: string[] = [];
  const debitAccountNo = envValue(env, debitAccountEnvName(currency));
  if (!debitAccountNo) missing.push(debitAccountEnvName(currency));

  let purposeCode: string | null = null;
  let purposeOfPayment: string | null = null;
  if (rail !== 'within_bank') {
    purposeCode = envValue(env, PURPOSE_CODE_ENV[rail]) ?? null;
    if (!purposeCode) missing.push(PURPOSE_CODE_ENV[rail]);
  }
  if (rail === 'swift') {
    purposeOfPayment = envValue(env, SWIFT_PURPOSE_DESCRIPTION_ENV) ?? null;
    if (!purposeOfPayment) missing.push(SWIFT_PURPOSE_DESCRIPTION_ENV);
  }
  if (missing.length > 0) return { ok: false, missing };
  return {
    ok: true,
    settings: { rail, currency, debitAccountNo: debitAccountNo!, purposeCode, purposeOfPayment },
  };
}

/** Per-currency run caps from the environment: only currencies that have a valid cap appear. */
export function bankMaxTotalsFromEnv(
  currencies: Iterable<string>,
  env: NodeJS.ProcessEnv = process.env
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const currency of currencies) {
    const raw = envValue(env, maxTotalEnvName(currency));
    if (raw && /^\d+$/.test(raw)) {
      const n = Number(raw);
      if (Number.isSafeInteger(n) && n > 0) out[currency] = n;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Selection SQL
// ---------------------------------------------------------------------------

/**
 * Portal lines that are released, approved, not held and not yet sent, in a batch that is NOT
 * clearly wallet: the batch says anything other than 'wallet', or ANY line of the batch does
 * (including a missing or unknown method). Those are the only batches the bank path looks at;
 * the wallet path selects the complementary set (UGANDA_PORTAL_CANDIDATES_SQL requires wallet
 * on the batch and on every line of it), so a batch is never visible to both, a mixed batch is
 * refused as a whole, and an unknown method is never built as wallet.
 *
 * The payee account is LEFT JOINed so a line without one (or with an unknown one) is reported
 * with a reason instead of vanishing. Only non-secret columns are read: the account number
 * ciphertext is never selected here and nothing is decrypted in SQL.
 *
 * Same live-transaction and bank-rejection exclusions as the wallet query. A bank rejection (a
 * failed sftp_file row with any error code but our own UPLOAD_FAILED) blocks the line unless the
 * rejected file is positively linked to a DIFFERENT portal batch: when Accounts re-signs a
 * rejected line the portal puts it in a NEW payment batch, and then it may be sent again. No
 * file batch row, a file batch with no portal link (e.g. built by the old payments path) and the
 * same portal batch all still block (fail closed). Only locks the lines
 * (`FOR UPDATE OF pl SKIP LOCKED`); nothing here writes to payment_lines or payment_batches.
 */
export const UGANDA_BANK_CANDIDATES_SQL = `SELECT pl.id AS line_id, pl.batch_id AS portal_batch_id, pl.farmer_id,
            pb.payment_method AS batch_method, pb.payment_rail AS batch_rail, pb.currency AS batch_currency,
            pl.payment_method AS line_method, pl.payment_rail AS line_rail, pl.currency AS line_currency,
            pl.amount, pl.bank_reference, pl.payee_bank_account_id,
            pba.id AS account_id, pba.status AS account_status, pba.holder_name AS account_holder_name,
            pba.bank_code AS account_bank_code, pba.swift_bic AS account_swift_bic,
            pba.currency AS account_currency, pba.key_version AS account_key_version,
            pba.account_last4 AS account_last4
       FROM payment_lines pl
       JOIN payment_batches pb ON pb.id = pl.batch_id
       LEFT JOIN payee_bank_accounts pba ON pba.id = pl.payee_bank_account_id
      WHERE pb.released_at IS NOT NULL
        AND pb.status IN ('approved', 'sent')
        AND LOWER(TRIM(pb.country)) = 'uganda'
        AND pl.stage = 'payment_approved'
        AND pl.hold_kind IS NULL
        AND (
          pb.payment_method IS DISTINCT FROM 'wallet'
          OR EXISTS (
            SELECT 1 FROM payment_lines pm
             WHERE pm.batch_id = pb.id AND pm.payment_method IS DISTINCT FROM 'wallet'
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM bank_transactions bt
           WHERE bt.payment_line_id = pl.id
             AND bt.status::text = ANY($1::text[])
        )
        AND NOT EXISTS (
          SELECT 1 FROM bank_transactions bf
           LEFT JOIN equity_payment_batches epb ON epb.id = bf.batch_id
           WHERE bf.payment_line_id = pl.id
             AND bf.channel = 'sftp_file'
             AND bf.status::text = 'failed'
             AND bf.equity_error_code IS DISTINCT FROM 'UPLOAD_FAILED'
             AND (epb.portal_batch_id IS NULL OR epb.portal_batch_id = pl.batch_id)
        )
      ORDER BY pb.released_at ASC, pb.id ASC, pl.created_at ASC, pl.id ASC
      FOR UPDATE OF pl SKIP LOCKED`;

// ---------------------------------------------------------------------------
// Planning (pure)
// ---------------------------------------------------------------------------

export type BankPaymentCandidate = {
  lineId: string;
  portalBatchId: string;
  farmerId: string | null;
  batchMethod: string | null;
  batchRail: string | null;
  batchCurrency: string | null;
  lineMethod: string | null;
  lineRail: string | null;
  lineCurrency: string | null;
  /** Whole currency units; NaN when the stored amount is not a positive whole number. */
  amount: number;
  bankReference: string | null;
  payeeAccountId: string | null;
  /** null = the line has no payee account, or it does not exist. */
  account: null | {
    id: string;
    status: string;
    holderName: string;
    bankCode: string | null;
    swiftBic: string | null;
    currency: string;
    keyVersion: number;
    accountLast4: string;
  };
};

export type BankSkipReason =
  /** The line or batch method is missing or neither 'wallet' nor 'bank'. */
  | 'UNKNOWN_METHOD'
  /** Lines (or the batch) disagree on method, rail or currency: the whole batch is refused. */
  | 'MIXED_BATCH'
  | 'UNSUPPORTED_RAIL'
  | 'ACCOUNT_MISSING'
  | 'ACCOUNT_UNVERIFIED'
  | 'ACCOUNT_RETIRED'
  | 'CURRENCY_NOT_ALLOWED'
  | 'CURRENCY_MISMATCH'
  /** No debit account / purpose settings / run cap for this rail and currency in the environment. */
  | 'CURRENCY_NOT_CONFIGURED'
  | 'MISSING_BANK_CODE'
  | 'MISSING_BIC'
  | 'MISSING_REFERENCE'
  | 'INVALID_AMOUNT'
  /** Build time: the account could not be read (no longer verified, or could not be decrypted). */
  | 'ACCOUNT_UNREADABLE'
  /** Build time: the Equity row builder refused the line (codes in `detail`). */
  | 'ROW_INVALID';

export type BankSkippedPayment = {
  lineId: string;
  portalBatchId: string;
  reason: BankSkipReason;
  /** Optional extra: error CODES only (e.g. EQ_BANK_CODE_INVALID). Never an account number. */
  detail?: string;
};

export type BankDeferredPayment = {
  lineId: string;
  portalBatchId: string;
  amount: number;
  reason: 'MAX_PAYMENTS' | 'MAX_TOTAL_AMOUNT' | 'EXCEEDS_MAX_TOTAL_AMOUNT';
};

export type PlannedBankPayment = {
  lineId: string;
  farmerId: string | null;
  payeeAccountId: string;
  amount: number;
  bankReference: string;
  /** Snapshot for bank_transactions: bank code (EFT/RTGS), BIC (SWIFT), null for within-bank. */
  bankCodeSnapshot: string | null;
  accountLast4: string;
};

export type PlannedBankFile = {
  portalBatchId: string;
  rail: BankRail;
  currency: string;
  /** At most `maxLinesPerFile` payments, in input order. */
  payments: PlannedBankPayment[];
};

export type BankPlan = {
  files: PlannedBankFile[];
  skipped: BankSkippedPayment[];
  deferred: BankDeferredPayment[];
};

export type PlanBankBatchesOptions = {
  maxPayments: number;
  /** Total cap per currency. A currency that is absent is not configured (refused). */
  maxTotalByCurrency: Readonly<Record<string, number>>;
  /** True when the debit account (and purpose settings) exist for this rail and currency. */
  isRailCurrencyConfigured: (rail: BankRail, currency: string) => boolean;
  maxLinesPerFile: number;
};

function isPositiveSafeInteger(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
}

function same(values: ReadonlyArray<string | null>): boolean {
  return values.every((v) => v === values[0]);
}

/**
 * Validate, cap and split bank candidates into files. Pure: no database, no clock, no secrets.
 *
 * Per portal batch (lines are grouped by their portal batch id, in first-seen order):
 *  1. Method. The batch and every line must say 'bank'. A method that is not 'wallet' or 'bank'
 *     (or missing) is UNKNOWN_METHOD for the whole batch; a mix of wallet and bank is MIXED_BATCH.
 *  2. Rail. The batch rail must be one of the four; every line's rail must equal it, else
 *     MIXED_BATCH. An unknown or missing rail is UNSUPPORTED_RAIL.
 *  3. Currency. The batch currency must be allowed for the rail (CURRENCY_NOT_ALLOWED), every
 *     line's currency must equal it (MIXED_BATCH) and so must the payee account's
 *     (CURRENCY_MISMATCH). It must also be configured (CURRENCY_NOT_CONFIGURED).
 *  A refused batch is refused as a whole: one reason for each of its lines, nothing built.
 *  4. Per line: reference, amount, payee account (missing, unverified, retired), bank code
 *     (EFT/RTGS) or BIC (SWIFT).
 *  5. Caps (payments per run, total per currency), oldest batch first, as the wallet planner does.
 */
export function planBankBatches(
  candidates: readonly BankPaymentCandidate[],
  options: PlanBankBatchesOptions
): BankPlan {
  if (!isPositiveSafeInteger(options.maxPayments)) {
    throw new Error('maxPayments must be a positive integer');
  }
  if (!isPositiveSafeInteger(options.maxLinesPerFile)) {
    throw new Error('maxLinesPerFile must be a positive integer');
  }

  const skipped: BankSkippedPayment[] = [];
  const deferred: BankDeferredPayment[] = [];
  const files: PlannedBankFile[] = [];

  const groups = new Map<string, BankPaymentCandidate[]>();
  for (const c of candidates) {
    const g = groups.get(c.portalBatchId);
    if (g) g.push(c);
    else groups.set(c.portalBatchId, [c]);
  }

  let acceptedCount = 0;
  const totals = new Map<string, number>();
  let runCapReason: 'MAX_PAYMENTS' | 'MAX_TOTAL_AMOUNT' | null = null;

  for (const [portalBatchId, lines] of groups) {
    const refuseBatch = (reason: BankSkipReason) => {
      for (const l of lines) skipped.push({ lineId: l.lineId, portalBatchId, reason });
    };
    const first = lines[0];

    // 1. Method
    const methods = [first.batchMethod, ...lines.map((l) => l.lineMethod)];
    if (methods.some((m) => m !== 'bank' && m !== 'wallet')) {
      refuseBatch('UNKNOWN_METHOD');
      continue;
    }
    if (methods.some((m) => m !== 'bank')) {
      refuseBatch('MIXED_BATCH');
      continue;
    }

    // 2. Rail
    const rail = first.batchRail;
    if (!isBankRail(rail)) {
      refuseBatch('UNSUPPORTED_RAIL');
      continue;
    }
    if (!same([rail, ...lines.map((l) => l.lineRail)])) {
      refuseBatch('MIXED_BATCH');
      continue;
    }

    // 3. Currency
    const currency = first.batchCurrency;
    if (!currency || !BANK_RAIL_CURRENCIES[rail].includes(currency)) {
      refuseBatch('CURRENCY_NOT_ALLOWED');
      continue;
    }
    if (!same([currency, ...lines.map((l) => l.lineCurrency)])) {
      refuseBatch('MIXED_BATCH');
      continue;
    }
    if (!options.isRailCurrencyConfigured(rail, currency) || !isPositiveSafeInteger(options.maxTotalByCurrency[currency])) {
      refuseBatch('CURRENCY_NOT_CONFIGURED');
      continue;
    }
    const maxTotal = options.maxTotalByCurrency[currency];

    // 4 + 5. Lines
    const accepted: PlannedBankPayment[] = [];
    for (const c of lines) {
      const skip = (reason: BankSkipReason) =>
        skipped.push({ lineId: c.lineId, portalBatchId, reason });

      const reference = c.bankReference?.trim() ?? '';
      if (!reference) {
        skip('MISSING_REFERENCE');
        continue;
      }
      if (!isPositiveSafeInteger(c.amount)) {
        skip('INVALID_AMOUNT');
        continue;
      }
      const account = c.account;
      if (!c.payeeAccountId || !account) {
        skip('ACCOUNT_MISSING');
        continue;
      }
      if (account.status === 'retired') {
        skip('ACCOUNT_RETIRED');
        continue;
      }
      if (account.status !== 'verified') {
        skip('ACCOUNT_UNVERIFIED'); // pending, rejected or anything unknown
        continue;
      }
      if (account.currency !== currency) {
        skip('CURRENCY_MISMATCH');
        continue;
      }
      let bankCodeSnapshot: string | null = null;
      if (rail === 'eft' || rail === 'rtgs') {
        if (!account.bankCode?.trim()) {
          skip('MISSING_BANK_CODE');
          continue;
        }
        bankCodeSnapshot = account.bankCode.trim();
      } else if (rail === 'swift') {
        if (!account.swiftBic?.trim()) {
          skip('MISSING_BIC');
          continue;
        }
        bankCodeSnapshot = account.swiftBic.trim().toUpperCase();
      }

      const defer = (reason: BankDeferredPayment['reason']) =>
        deferred.push({ lineId: c.lineId, portalBatchId, amount: c.amount, reason });

      if (runCapReason) {
        defer(runCapReason);
        continue;
      }
      if (c.amount > maxTotal) {
        defer('EXCEEDS_MAX_TOTAL_AMOUNT');
        continue;
      }
      if (acceptedCount >= options.maxPayments) {
        runCapReason = 'MAX_PAYMENTS';
        defer(runCapReason);
        continue;
      }
      const soFar = totals.get(currency) ?? 0;
      if (soFar + c.amount > maxTotal) {
        // Only this currency is full; other currencies keep going.
        defer('MAX_TOTAL_AMOUNT');
        continue;
      }

      totals.set(currency, soFar + c.amount);
      acceptedCount++;
      accepted.push({
        lineId: c.lineId,
        farmerId: c.farmerId,
        payeeAccountId: c.payeeAccountId,
        amount: c.amount,
        bankReference: reference,
        bankCodeSnapshot,
        accountLast4: account.accountLast4,
      });
    }

    for (let i = 0; i < accepted.length; i += options.maxLinesPerFile) {
      files.push({
        portalBatchId,
        rail,
        currency,
        payments: accepted.slice(i, i + options.maxLinesPerFile),
      });
    }
  }

  return { files, skipped, deferred };
}
