/**
 * Equity Bank TMP224 row builders and validators for the non-wallet payment types:
 * within-bank (BT), EFT, RTGS and SWIFT. Wallet (MW) rows stay in equityCsvGenerator.ts
 * and are not touched here.
 *
 * Everything in this module is pure: no I/O, no logging, no database. Validators return a
 * list of issues with stable error codes; builders throw EquityRowValidationError when any
 * issue is found. Account numbers never appear in full in an issue or error message.
 *
 * Mappings confirmed by Equity UAT (same 16-column layout as MW):
 *   Within-bank  Transaction Type Code BT,  Payment Type blank, no bank code
 *   EFT          Transaction Type Code LBT, Payment Type EFT
 *   RTGS         Transaction Type Code LBT, Payment Type RTGS
 *   SWIFT        Transaction Type Code TT,  Payment Type blank
 *
 * Which of the 16 columns each type fills comes from backend/data/equity_samples/.
 * Open questions for Equity are listed in the PR description, not guessed here.
 */

import {
  EQUITY_CSV_HEADERS,
  formatEquityUgandaValueDate,
  type EquityCsvRow,
} from './equityCsvGenerator';
import { getEastAfricaTimeParts } from './equityCountryConfig';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const EQUITY_TX_TYPE_WITHIN_BANK = 'BT';
export const EQUITY_TX_TYPE_LOCAL_BANK_TRANSFER = 'LBT';
export const EQUITY_TX_TYPE_TELEGRAPHIC = 'TT';

export const EQUITY_PAYMENT_TYPE_EFT = 'EFT';
export const EQUITY_PAYMENT_TYPE_RTGS = 'RTGS';

/** BEN is deliberately absent: the bank currently rejects it. */
export const EQUITY_ALLOWED_CHARGE_TYPES = ['OUR', 'SHA'] as const;
export type EquityNonWalletChargeType = (typeof EQUITY_ALLOWED_CHARGE_TYPES)[number];
export const EQUITY_DEFAULT_NON_WALLET_CHARGE_TYPE: EquityNonWalletChargeType = 'OUR';

export const EQUITY_RTGS_CURRENCIES = ['UGX', 'USD', 'EUR', 'GBP', 'KES'] as const;
export const EQUITY_SWIFT_CURRENCIES = ['CHF', 'EUR', 'GBP', 'JPY', 'KES', 'USD', 'ZAR'] as const;

/** Minimum amounts, in whole currency units. Only the minimums Equity has given us. */
export const EQUITY_RTGS_MIN_UGX = 1000;
export const EQUITY_SWIFT_MIN_USD = 1;

export const EQUITY_CUSTOMER_REFERENCE_MAX_LENGTH = 35;

/** Purpose code shapes. The bank's full list is not in the repo, so we only check shape. */
const NUMERIC_PURPOSE_CODE_SHAPE = /^\d{1,6}$/;
const ALPHA_PURPOSE_CODE_SHAPE = /^[A-Z]{2,10}$/;

/**
 * Local bank/branch code shape. Observed: 59000 and 11000 in the Equity sample, 0401 in UAT.
 * Digits only, kept as a string. pending Equity confirmation of exact length.
 */
const BANK_CODE_SHAPE = /^\d{4,6}$/;

/** BIC / SWIFT code: 8 or 11 characters (4 bank letters, 2 country letters, 2 location, optional 3 branch). */
const BIC_SHAPE = /^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/;

/** Account numbers: alphanumeric (digits locally, possibly IBAN-style abroad), up to 34 characters. */
const ACCOUNT_SHAPE = /^[A-Za-z0-9]{1,34}$/;

const CURRENCY_SHAPE = /^[A-Z]{3}$/;

// ---------------------------------------------------------------------------
// Error codes and issues
// ---------------------------------------------------------------------------

export const EQUITY_ROW_ERROR_CODES = [
  'EQ_DEBIT_ACCOUNT_REQUIRED',
  'EQ_DEBIT_ACCOUNT_INVALID',
  'EQ_ACCOUNT_REQUIRED',
  'EQ_ACCOUNT_NOT_STRING',
  'EQ_ACCOUNT_INVALID',
  'EQ_NAME_REQUIRED',
  'EQ_BANK_CODE_REQUIRED',
  'EQ_BANK_CODE_NOT_STRING',
  'EQ_BANK_CODE_INVALID',
  'EQ_BIC_REQUIRED',
  'EQ_BIC_INVALID',
  'EQ_PURPOSE_CODE_REQUIRED',
  'EQ_PURPOSE_CODE_INVALID',
  'EQ_PURPOSE_DESCRIPTION_REQUIRED',
  'EQ_CHARGE_TYPE_BEN_REFUSED',
  'EQ_CHARGE_TYPE_INVALID',
  'EQ_CURRENCY_REQUIRED',
  'EQ_CURRENCY_UNSUPPORTED',
  'EQ_AMOUNT_INVALID',
  'EQ_AMOUNT_BELOW_MINIMUM',
  'EQ_REFERENCE_REQUIRED',
  'EQ_REFERENCE_TOO_LONG',
  'EQ_REFERENCE_DUPLICATE',
] as const;

export type EquityRowErrorCode = (typeof EQUITY_ROW_ERROR_CODES)[number];

export type EquityRowIssue = {
  code: EquityRowErrorCode;
  /** The CSV column (or input field) the issue is about. */
  field: string;
  /** Human-readable text. Never contains a full account number. */
  message: string;
};

export class EquityRowValidationError extends Error {
  readonly issues: EquityRowIssue[];

  constructor(issues: EquityRowIssue[]) {
    super(
      `Equity row validation failed: ${issues.map((i) => `${i.code} (${i.message})`).join('; ')}`
    );
    this.name = 'EquityRowValidationError';
    this.issues = issues;
  }

  get codes(): EquityRowErrorCode[] {
    return this.issues.map((i) => i.code);
  }
}

/**
 * Mask an account number for logs and error text: everything except the last 4 characters
 * becomes `*`. Values of 4 characters or fewer are masked completely, and anything that is
 * not a string is shown as `****` without echoing it.
 */
export function maskAccountNumber(value: unknown): string {
  if (typeof value !== 'string') return '****';
  const v = value.trim();
  if (v.length === 0) return '';
  if (v.length <= 4) return '*'.repeat(v.length);
  return `${'*'.repeat(v.length - 4)}${v.slice(-4)}`;
}

// ---------------------------------------------------------------------------
// Input types
// ---------------------------------------------------------------------------

type EquityNonWalletCommonInput = {
  /** Account the money leaves. A string, so leading zeros survive. */
  debitAccountNo: string;
  beneficiaryName: string;
  /** Account the money goes to. A string, so leading zeros survive. */
  beneficiaryAccountNo: string;
  /** Whole currency units (same integer rule as the MW builder until Equity confirms decimals). */
  amount: number;
  currency: string;
  /** OUR (default) or SHA. BEN is refused. */
  chargeType?: string;
  /** Unique within the file, at most 35 characters. */
  customerReference: string;
};

export type EquityWithinBankInput = EquityNonWalletCommonInput;

export type EquityEftInput = EquityNonWalletCommonInput & {
  /** Bank and branch code as a STRING, e.g. "0401". Never a number. */
  beneficiaryBankCode: string;
  /** Numeric (e.g. "58") or alphabetic (e.g. "SALA") purpose code; temporarily permissive. */
  purposeCode: string;
};

export type EquityRtgsInput = EquityNonWalletCommonInput & {
  /** Bank and branch code as a STRING, e.g. "0401". Never a number. */
  beneficiaryBankCode: string;
  /** Alphabetic purpose code, e.g. "SALA", "UBIL", "SUPP". */
  purposeCode: string;
};

export type EquitySwiftInput = EquityNonWalletCommonInput & {
  /** Beneficiary bank BIC / SWIFT code, e.g. "CITITZTZXXX". */
  beneficiaryBic: string;
  /** Alphabetic purpose code, e.g. "SALA", "UBIL", "SUPP". */
  purposeCode: string;
  /** Free-text payment purpose description (Purpose Of Payment column), e.g. "UTILITIES". */
  purposeOfPayment: string;
};

export type EquityNonWalletBuildContext = {
  /**
   * The instant the row is built. Value Date is the Africa/Kampala calendar date of this
   * instant (defaults to now), exactly like the Uganda MW rows. Settable so tests can fix it.
   */
  generatedAt?: Date;
};

// ---------------------------------------------------------------------------
// Field validators (pure helpers)
// ---------------------------------------------------------------------------

function issue(code: EquityRowErrorCode, field: string, message: string): EquityRowIssue {
  return { code, field, message };
}

function trimmedString(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() : null;
}

function validateDebitAccount(value: unknown): EquityRowIssue[] {
  const v = trimmedString(value);
  if (v === null || v === '') {
    return [issue('EQ_DEBIT_ACCOUNT_REQUIRED', 'Debit Account No.', 'Debit account is required')];
  }
  if (!ACCOUNT_SHAPE.test(v)) {
    return [
      issue(
        'EQ_DEBIT_ACCOUNT_INVALID',
        'Debit Account No.',
        `Debit account ${maskAccountNumber(v)} must be alphanumeric, up to 34 characters`
      ),
    ];
  }
  return [];
}

function validateBeneficiaryAccount(value: unknown): EquityRowIssue[] {
  const field = 'Beneficiary Account No.';
  if (value === undefined || value === null) {
    return [issue('EQ_ACCOUNT_REQUIRED', field, 'Beneficiary account is required')];
  }
  if (typeof value !== 'string') {
    // A number would have lost any leading zero already, so refuse rather than guess.
    return [
      issue(
        'EQ_ACCOUNT_NOT_STRING',
        field,
        'Beneficiary account must be a string so leading zeros are preserved'
      ),
    ];
  }
  const v = value.trim();
  if (v === '') return [issue('EQ_ACCOUNT_REQUIRED', field, 'Beneficiary account is required')];
  if (!ACCOUNT_SHAPE.test(v)) {
    return [
      issue(
        'EQ_ACCOUNT_INVALID',
        field,
        `Beneficiary account ${maskAccountNumber(v)} must be alphanumeric, up to 34 characters`
      ),
    ];
  }
  return [];
}

function validateBeneficiaryName(value: unknown): EquityRowIssue[] {
  const v = trimmedString(value);
  if (v === null || v === '') {
    return [issue('EQ_NAME_REQUIRED', 'Beneficiary Name', 'Beneficiary name is required')];
  }
  return [];
}

function validateBankCode(value: unknown): EquityRowIssue[] {
  const field = 'Beneficiary Bank Swift Code / Local Bank Code';
  if (value === undefined || value === null) {
    return [issue('EQ_BANK_CODE_REQUIRED', field, 'Bank and branch code is required')];
  }
  if (typeof value !== 'string') {
    return [
      issue(
        'EQ_BANK_CODE_NOT_STRING',
        field,
        'Bank and branch code must be a string (e.g. "0401"); a number loses its leading zero'
      ),
    ];
  }
  const v = value.trim();
  if (v === '') return [issue('EQ_BANK_CODE_REQUIRED', field, 'Bank and branch code is required')];
  if (!BANK_CODE_SHAPE.test(v)) {
    return [
      issue('EQ_BANK_CODE_INVALID', field, 'Bank and branch code must be 4 to 6 digits, as text'),
    ];
  }
  return [];
}

function validateBic(value: unknown): EquityRowIssue[] {
  const field = 'Beneficiary Bank Swift Code / Local Bank Code';
  const v = trimmedString(value);
  if (v === null || v === '') {
    return [issue('EQ_BIC_REQUIRED', field, 'Beneficiary bank BIC is required')];
  }
  if (!BIC_SHAPE.test(v.toUpperCase())) {
    return [issue('EQ_BIC_INVALID', field, 'BIC must be 8 or 11 characters, e.g. CITITZTZXXX')];
  }
  return [];
}

function validatePurposeCode(value: unknown, shape: 'numeric-or-alpha' | 'alpha'): EquityRowIssue[] {
  const field = 'Purpose Code';
  const v = trimmedString(value);
  if (v === null || v === '') {
    return [issue('EQ_PURPOSE_CODE_REQUIRED', field, 'Purpose code is required')];
  }
  if (shape === 'numeric-or-alpha') {
    // TEMPORARILY PERMISSIVE for EFT: accept either a numeric code (e.g. 58) or an alphabetic
    // one (e.g. SALA) until we have Equity's purpose-code workbook. The bank's sample has SALA
    // on an EFT row, while UAT guidance quotes 58 for salary. Tighten once the workbook is in.
    return NUMERIC_PURPOSE_CODE_SHAPE.test(v) || ALPHA_PURPOSE_CODE_SHAPE.test(v.toUpperCase())
      ? []
      : [
          issue(
            'EQ_PURPOSE_CODE_INVALID',
            field,
            'EFT purpose code must be numeric (e.g. 58) or alphabetic (e.g. SALA)'
          ),
        ];
  }
  return ALPHA_PURPOSE_CODE_SHAPE.test(v.toUpperCase())
    ? []
    : [
        issue(
          'EQ_PURPOSE_CODE_INVALID',
          field,
          'Purpose code must be alphabetic (e.g. SALA, UBIL, SUPP)'
        ),
      ];
}

function validateChargeType(value: unknown): EquityRowIssue[] {
  const field = 'Charge Type';
  if (value === undefined || value === null) return []; // defaults to OUR
  const v = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (v === 'BEN') {
    return [
      issue('EQ_CHARGE_TYPE_BEN_REFUSED', field, 'Charge type BEN is currently rejected by Equity'),
    ];
  }
  if (!(EQUITY_ALLOWED_CHARGE_TYPES as readonly string[]).includes(v)) {
    return [issue('EQ_CHARGE_TYPE_INVALID', field, 'Charge type must be OUR or SHA')];
  }
  return [];
}

function validateCurrency(
  value: unknown,
  allowed: readonly string[] | null
): { issues: EquityRowIssue[]; currency: string | null } {
  const field = 'Transaction Currency';
  const v = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (v === '') {
    return {
      issues: [issue('EQ_CURRENCY_REQUIRED', field, 'Currency is required')],
      currency: null,
    };
  }
  if (allowed ? !allowed.includes(v) : !CURRENCY_SHAPE.test(v)) {
    const detail = allowed ? `supported: ${allowed.join(', ')}` : 'expected a 3-letter ISO code';
    return {
      issues: [issue('EQ_CURRENCY_UNSUPPORTED', field, `Currency ${v} not allowed (${detail})`)],
      currency: null,
    };
  }
  return { issues: [], currency: v };
}

function validateAmount(
  value: unknown,
  currency: string | null,
  minimum: { currency: string; amount: number } | null
): EquityRowIssue[] {
  const field = 'Payment Amount';
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return [issue('EQ_AMOUNT_INVALID', field, 'Amount must be a positive number')];
  }
  if (!Number.isInteger(value)) {
    return [
      issue(
        'EQ_AMOUNT_INVALID',
        field,
        'Amount must be a whole number until Equity confirms decimal handling'
      ),
    ];
  }
  if (minimum && currency === minimum.currency && value < minimum.amount) {
    return [
      issue(
        'EQ_AMOUNT_BELOW_MINIMUM',
        field,
        `Minimum is ${minimum.currency} ${minimum.amount.toLocaleString('en-US')}`
      ),
    ];
  }
  return [];
}

export function validateCustomerReference(value: unknown): EquityRowIssue[] {
  const field = 'Customer Reference No';
  const v = trimmedString(value);
  if (v === null || v === '') {
    return [issue('EQ_REFERENCE_REQUIRED', field, 'Customer reference is required')];
  }
  if (v.length > EQUITY_CUSTOMER_REFERENCE_MAX_LENGTH) {
    return [
      issue(
        'EQ_REFERENCE_TOO_LONG',
        field,
        `Customer reference is ${v.length} characters; the maximum is ${EQUITY_CUSTOMER_REFERENCE_MAX_LENGTH}`
      ),
    ];
  }
  return [];
}

/**
 * Check a set of customer references for duplicates. Pass `alreadyUsed` to include references
 * from other rows in the same file (for example MW rows). Comparison is exact after trimming.
 */
export function validateCustomerReferencesUnique(
  references: readonly string[],
  alreadyUsed: readonly string[] = []
): EquityRowIssue[] {
  const seen = new Set(alreadyUsed.map((r) => r.trim()));
  const issues: EquityRowIssue[] = [];
  for (const raw of references) {
    const ref = raw.trim();
    if (seen.has(ref)) {
      issues.push(
        issue('EQ_REFERENCE_DUPLICATE', 'Customer Reference No', `Duplicate customer reference ${ref}`)
      );
    }
    seen.add(ref);
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Per-type validators
// ---------------------------------------------------------------------------

function commonIssues(input: EquityNonWalletCommonInput): EquityRowIssue[] {
  return [
    ...validateDebitAccount(input.debitAccountNo),
    ...validateBeneficiaryAccount(input.beneficiaryAccountNo),
    ...validateBeneficiaryName(input.beneficiaryName),
    ...validateChargeType(input.chargeType),
    ...validateCustomerReference(input.customerReference),
  ];
}

/** Within-bank (BT) needs only the beneficiary account and name (plus the always-needed amount, currency, reference). */
export function validateWithinBankInput(input: EquityWithinBankInput): EquityRowIssue[] {
  const cur = validateCurrency(input.currency, null);
  return [
    ...commonIssues(input),
    ...cur.issues,
    ...validateAmount(input.amount, cur.currency, null),
  ];
}

export function validateEftInput(input: EquityEftInput): EquityRowIssue[] {
  // pending Equity confirmation: EFT currency list and minimum are not specified yet.
  const cur = validateCurrency(input.currency, null);
  return [
    ...commonIssues(input),
    ...validateBankCode(input.beneficiaryBankCode),
    ...validatePurposeCode(input.purposeCode, 'numeric-or-alpha'),
    ...cur.issues,
    ...validateAmount(input.amount, cur.currency, null),
  ];
}

export function validateRtgsInput(input: EquityRtgsInput): EquityRowIssue[] {
  const cur = validateCurrency(input.currency, EQUITY_RTGS_CURRENCIES);
  return [
    ...commonIssues(input),
    ...validateBankCode(input.beneficiaryBankCode),
    ...validatePurposeCode(input.purposeCode, 'alpha'),
    ...cur.issues,
    ...validateAmount(input.amount, cur.currency, { currency: 'UGX', amount: EQUITY_RTGS_MIN_UGX }),
  ];
}

export function validateSwiftInput(input: EquitySwiftInput): EquityRowIssue[] {
  const cur = validateCurrency(input.currency, EQUITY_SWIFT_CURRENCIES);
  const description = trimmedString(input.purposeOfPayment);
  return [
    ...commonIssues(input),
    ...validateBic(input.beneficiaryBic),
    ...validatePurposeCode(input.purposeCode, 'alpha'),
    ...(description === null || description === ''
      ? [
          issue(
            'EQ_PURPOSE_DESCRIPTION_REQUIRED',
            'Purpose Of Payment',
            'Payment purpose description is required for SWIFT'
          ),
        ]
      : []),
    ...cur.issues,
    ...validateAmount(input.amount, cur.currency, { currency: 'USD', amount: EQUITY_SWIFT_MIN_USD }),
  ];
}

// ---------------------------------------------------------------------------
// Row builders
// ---------------------------------------------------------------------------

function valueDateFor(ctx: EquityNonWalletBuildContext): string {
  return formatEquityUgandaValueDate(getEastAfricaTimeParts(ctx.generatedAt ?? new Date()));
}

function throwIfInvalid(issues: EquityRowIssue[]): void {
  if (issues.length > 0) throw new EquityRowValidationError(issues);
}

function chargeTypeOf(input: EquityNonWalletCommonInput): string {
  return input.chargeType === undefined || input.chargeType === null
    ? EQUITY_DEFAULT_NON_WALLET_CHARGE_TYPE
    : input.chargeType.trim().toUpperCase();
}

/** A row with every column blank, to be filled in by each builder. */
function blankRow(): EquityCsvRow {
  return Object.fromEntries(EQUITY_CSV_HEADERS.map((h) => [h, ''])) as EquityCsvRow;
}

/**
 * Within-bank. Fills: type (BT), debit account, beneficiary account, name, currency, amount,
 * charge type, value date, customer reference. Bank code, purpose, payment type, mobile,
 * service provider and deal reference stay blank.
 */
export function buildWithinBankCsvRow(
  input: EquityWithinBankInput,
  ctx: EquityNonWalletBuildContext = {}
): EquityCsvRow {
  throwIfInvalid(validateWithinBankInput(input));
  return {
    ...blankRow(),
    'Transaction Type Code': EQUITY_TX_TYPE_WITHIN_BANK,
    'Debit Account No.': input.debitAccountNo.trim(),
    'Beneficiary Account No.': input.beneficiaryAccountNo.trim(),
    'Beneficiary Name': input.beneficiaryName.trim(),
    'Transaction Currency': input.currency.trim().toUpperCase(),
    'Payment Amount': String(input.amount),
    'Charge Type': chargeTypeOf(input),
    'Value Date': valueDateFor(ctx),
    'Customer Reference No': input.customerReference.trim(),
  };
}

/**
 * EFT. Same columns as within-bank plus bank/branch code, Purpose Code (numeric or alphabetic) and
 * Payment Type EFT; Transaction Type Code is LBT. Purpose Of Payment is blank in the sample.
 */
export function buildEftCsvRow(
  input: EquityEftInput,
  ctx: EquityNonWalletBuildContext = {}
): EquityCsvRow {
  throwIfInvalid(validateEftInput(input));
  return {
    ...blankRow(),
    'Transaction Type Code': EQUITY_TX_TYPE_LOCAL_BANK_TRANSFER,
    'Debit Account No.': input.debitAccountNo.trim(),
    'Beneficiary Account No.': input.beneficiaryAccountNo.trim(),
    'Beneficiary Name': input.beneficiaryName.trim(),
    'Beneficiary Bank Swift Code / Local Bank Code': input.beneficiaryBankCode.trim(),
    'Purpose Code': input.purposeCode.trim().toUpperCase(),
    'Transaction Currency': input.currency.trim().toUpperCase(),
    'Payment Amount': String(input.amount),
    'Payment Type': EQUITY_PAYMENT_TYPE_EFT,
    'Charge Type': chargeTypeOf(input),
    'Value Date': valueDateFor(ctx),
    'Customer Reference No': input.customerReference.trim(),
  };
}

/** RTGS. Same columns as EFT, with an alphabetic Purpose Code and Payment Type RTGS. */
export function buildRtgsCsvRow(
  input: EquityRtgsInput,
  ctx: EquityNonWalletBuildContext = {}
): EquityCsvRow {
  throwIfInvalid(validateRtgsInput(input));
  return {
    ...blankRow(),
    'Transaction Type Code': EQUITY_TX_TYPE_LOCAL_BANK_TRANSFER,
    'Debit Account No.': input.debitAccountNo.trim(),
    'Beneficiary Account No.': input.beneficiaryAccountNo.trim(),
    'Beneficiary Name': input.beneficiaryName.trim(),
    'Beneficiary Bank Swift Code / Local Bank Code': input.beneficiaryBankCode.trim(),
    'Purpose Code': input.purposeCode.trim().toUpperCase(),
    'Transaction Currency': input.currency.trim().toUpperCase(),
    'Payment Amount': String(input.amount),
    'Payment Type': EQUITY_PAYMENT_TYPE_RTGS,
    'Charge Type': chargeTypeOf(input),
    'Value Date': valueDateFor(ctx),
    'Customer Reference No': input.customerReference.trim(),
  };
}

/**
 * SWIFT. Transaction Type Code TT, Payment Type blank. The bank column holds the BIC, and
 * both Purpose Code and Purpose Of Payment are filled.
 */
export function buildSwiftCsvRow(
  input: EquitySwiftInput,
  ctx: EquityNonWalletBuildContext = {}
): EquityCsvRow {
  throwIfInvalid(validateSwiftInput(input));
  return {
    ...blankRow(),
    'Transaction Type Code': EQUITY_TX_TYPE_TELEGRAPHIC,
    'Debit Account No.': input.debitAccountNo.trim(),
    'Beneficiary Account No.': input.beneficiaryAccountNo.trim(),
    'Beneficiary Name': input.beneficiaryName.trim(),
    'Beneficiary Bank Swift Code / Local Bank Code': input.beneficiaryBic.trim().toUpperCase(),
    'Purpose Code': input.purposeCode.trim().toUpperCase(),
    'Purpose Of Payment': input.purposeOfPayment.trim(),
    'Transaction Currency': input.currency.trim().toUpperCase(),
    'Payment Amount': String(input.amount),
    'Charge Type': chargeTypeOf(input),
    'Value Date': valueDateFor(ctx),
    'Customer Reference No': input.customerReference.trim(),
  };
}

// ---------------------------------------------------------------------------
// Batch helper
// ---------------------------------------------------------------------------

export type EquityNonWalletLine =
  | ({ type: 'BT' } & EquityWithinBankInput)
  | ({ type: 'EFT' } & EquityEftInput)
  | ({ type: 'RTGS' } & EquityRtgsInput)
  | ({ type: 'SWIFT' } & EquitySwiftInput);

/**
 * Build rows for a mixed list of BT/EFT/RTGS/SWIFT lines. Every line is validated and
 * customer references are checked for uniqueness across the list (and against
 * `alreadyUsedReferences`, e.g. MW rows in the same file). Throws one error listing all issues.
 */
export function buildNonWalletCsvRows(
  lines: readonly EquityNonWalletLine[],
  ctx: EquityNonWalletBuildContext & { alreadyUsedReferences?: readonly string[] } = {}
): EquityCsvRow[] {
  const issues: EquityRowIssue[] = [];
  for (const line of lines) {
    switch (line.type) {
      case 'BT':
        issues.push(...validateWithinBankInput(line));
        break;
      case 'EFT':
        issues.push(...validateEftInput(line));
        break;
      case 'RTGS':
        issues.push(...validateRtgsInput(line));
        break;
      case 'SWIFT':
        issues.push(...validateSwiftInput(line));
        break;
      default:
        throw new Error('Unsupported Equity non-wallet line type');
    }
  }
  const refs = lines
    .map((l) => l.customerReference)
    .filter((r): r is string => typeof r === 'string');
  issues.push(...validateCustomerReferencesUnique(refs, ctx.alreadyUsedReferences));
  throwIfInvalid(issues);

  return lines.map((line) => {
    switch (line.type) {
      case 'BT':
        return buildWithinBankCsvRow(line, ctx);
      case 'EFT':
        return buildEftCsvRow(line, ctx);
      case 'RTGS':
        return buildRtgsCsvRow(line, ctx);
      case 'SWIFT':
        return buildSwiftCsvRow(line, ctx);
    }
  });
}

// ---------------------------------------------------------------------------
// Safe CSV serialisation
// ---------------------------------------------------------------------------

/**
 * Escape one CSV field for the non-wallet rows. Quotes the field when it contains a comma,
 * double quote, CR or LF (doubling inner quotes). A value starting with `=`, `+`, `-`, `@`,
 * TAB or CR is prefixed with a single quote so spreadsheet software cannot read it as a
 * formula. pending Equity confirmation: that their file parser accepts the literal prefix.
 *
 * This is separate from escapeCsvField in equityCsvGenerator.ts so the existing wallet
 * output is byte-for-byte unchanged.
 */
export function escapeEquityCsvFieldSafe(value: string): string {
  const neutralised = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  if (/[",\r\n]/.test(neutralised)) {
    return `"${neutralised.replace(/"/g, '""')}"`;
  }
  return neutralised;
}

/** CRLF CSV with the 16-column header, using the safe escaper. Not wired into any upload path yet. */
export function serializeEquityNonWalletCsv(rows: readonly EquityCsvRow[]): string {
  const headerLine = EQUITY_CSV_HEADERS.join(',');
  const body = rows.map((row) =>
    EQUITY_CSV_HEADERS.map((h) => escapeEquityCsvFieldSafe(row[h] ?? '')).join(',')
  );
  return `${[headerLine, ...body].join('\r\n')}\r\n`;
}
