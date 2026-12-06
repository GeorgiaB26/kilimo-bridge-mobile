/**
 * Input validation for creating a payee bank account. Pure: no I/O, no logging.
 * Issues carry a stable code; account numbers appear in messages only masked to the last 4.
 */
import { maskAccountNumber } from './equityNonWalletRows';

export const PAYEE_ACCOUNT_ISSUE_CODES = [
  'PBA_FARMER_ID_INVALID',
  'PBA_HOLDER_NAME_REQUIRED',
  'PBA_BANK_NAME_REQUIRED',
  'PBA_ACCOUNT_REQUIRED',
  'PBA_ACCOUNT_NOT_STRING',
  'PBA_ACCOUNT_INVALID',
  'PBA_BANK_CODE_NOT_STRING',
  'PBA_BANK_CODE_INVALID',
  'PBA_BIC_INVALID',
  'PBA_IBAN_INVALID',
  'PBA_COUNTRY_INVALID',
  'PBA_CURRENCY_INVALID',
  'PBA_FIELD_TOO_LONG',
] as const;
export type PayeeAccountIssueCode = (typeof PAYEE_ACCOUNT_ISSUE_CODES)[number];

export type PayeeAccountIssue = { code: PayeeAccountIssueCode; field: string; message: string };

export type PayeeBankAccountInput = {
  farmerId: string;
  holderName: string;
  bankName: string;
  /** String, never a number: a leading zero (0401) must survive. */
  accountNumber: string;
  bankCode?: string | null;
  branch?: string | null;
  swiftBic?: string | null;
  iban?: string | null;
  /** ISO 3166-1 alpha-2, e.g. UG. */
  country: string;
  /** ISO 4217, e.g. UGX. */
  currency: string;
};

export type ValidPayeeBankAccount = {
  farmerId: string;
  holderName: string;
  bankName: string;
  accountNumber: string; // trimmed, original case
  bankCode: string | null;
  branch: string | null;
  swiftBic: string | null;
  iban: string | null;
  country: string;
  currency: string;
};

export const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Alphanumeric only, 4 to 34 characters (4 so a last-4 always exists; 34 is the IBAN maximum). */
export const ACCOUNT_NUMBER_SHAPE = /^[A-Za-z0-9]{4,34}$/;
/** Local bank/branch code: 4 to 6 digits, kept as text. */
export const BANK_CODE_SHAPE = /^\d{4,6}$/;
/** BIC: 8 or 11 characters. */
export const BIC_SHAPE = /^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/;
const IBAN_SHAPE = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;
const COUNTRY_SHAPE = /^[A-Z]{2}$/;
const CURRENCY_SHAPE = /^[A-Z]{3}$/;

const MAX_NAME_LENGTH = 140;
const MAX_BRANCH_LENGTH = 140;

function issue(code: PayeeAccountIssueCode, field: string, message: string): PayeeAccountIssue {
  return { code, field, message };
}

function optionalText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return v === '' ? null : v;
}

export function validatePayeeBankAccountInput(
  raw: unknown
): { ok: true; value: ValidPayeeBankAccount } | { ok: false; issues: PayeeAccountIssue[] } {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const issues: PayeeAccountIssue[] = [];

  const farmerId = typeof input.farmerId === 'string' ? input.farmerId.trim() : '';
  if (!UUID_SHAPE.test(farmerId)) {
    issues.push(issue('PBA_FARMER_ID_INVALID', 'farmerId', 'farmerId must be a valid id'));
  }

  const holderName = typeof input.holderName === 'string' ? input.holderName.trim() : '';
  if (!holderName) {
    issues.push(issue('PBA_HOLDER_NAME_REQUIRED', 'holderName', 'Account holder name is required'));
  } else if (holderName.length > MAX_NAME_LENGTH) {
    issues.push(issue('PBA_FIELD_TOO_LONG', 'holderName', `Holder name is longer than ${MAX_NAME_LENGTH}`));
  }

  const bankName = typeof input.bankName === 'string' ? input.bankName.trim() : '';
  if (!bankName) {
    issues.push(issue('PBA_BANK_NAME_REQUIRED', 'bankName', 'Bank name is required'));
  } else if (bankName.length > MAX_NAME_LENGTH) {
    issues.push(issue('PBA_FIELD_TOO_LONG', 'bankName', `Bank name is longer than ${MAX_NAME_LENGTH}`));
  }

  // Account number: a string, alphanumeric, 4 to 34 characters.
  let accountNumber = '';
  if (input.accountNumber === undefined || input.accountNumber === null) {
    issues.push(issue('PBA_ACCOUNT_REQUIRED', 'accountNumber', 'Account number is required'));
  } else if (typeof input.accountNumber !== 'string') {
    issues.push(
      issue(
        'PBA_ACCOUNT_NOT_STRING',
        'accountNumber',
        'Account number must be a string so leading zeros are preserved'
      )
    );
  } else {
    accountNumber = input.accountNumber.trim();
    if (accountNumber === '') {
      issues.push(issue('PBA_ACCOUNT_REQUIRED', 'accountNumber', 'Account number is required'));
    } else if (!ACCOUNT_NUMBER_SHAPE.test(accountNumber)) {
      issues.push(
        issue(
          'PBA_ACCOUNT_INVALID',
          'accountNumber',
          `Account number ${maskAccountNumber(accountNumber)} must be alphanumeric, 4 to 34 characters`
        )
      );
    }
  }

  // Bank code: optional, but when present a string of 4 to 6 digits.
  let bankCode: string | null = null;
  if (input.bankCode !== undefined && input.bankCode !== null && input.bankCode !== '') {
    if (typeof input.bankCode !== 'string') {
      issues.push(
        issue(
          'PBA_BANK_CODE_NOT_STRING',
          'bankCode',
          'Bank code must be a string (e.g. "0401"); a number loses its leading zero'
        )
      );
    } else if (!BANK_CODE_SHAPE.test(input.bankCode.trim())) {
      issues.push(issue('PBA_BANK_CODE_INVALID', 'bankCode', 'Bank code must be 4 to 6 digits'));
    } else {
      bankCode = input.bankCode.trim();
    }
  }

  let swiftBic: string | null = null;
  const bicRaw = optionalText(input.swiftBic);
  if (bicRaw !== null) {
    if (!BIC_SHAPE.test(bicRaw.toUpperCase())) {
      issues.push(issue('PBA_BIC_INVALID', 'swiftBic', 'BIC must be 8 or 11 characters'));
    } else {
      swiftBic = bicRaw.toUpperCase();
    }
  } else if (input.swiftBic !== undefined && input.swiftBic !== null && typeof input.swiftBic !== 'string') {
    issues.push(issue('PBA_BIC_INVALID', 'swiftBic', 'BIC must be a string'));
  }

  let iban: string | null = null;
  const ibanRaw = optionalText(input.iban);
  if (ibanRaw !== null) {
    const compact = ibanRaw.replace(/\s+/g, '').toUpperCase();
    if (!IBAN_SHAPE.test(compact)) {
      issues.push(issue('PBA_IBAN_INVALID', 'iban', `IBAN ${maskAccountNumber(compact)} is not valid`));
    } else {
      iban = compact;
    }
  } else if (input.iban !== undefined && input.iban !== null && typeof input.iban !== 'string') {
    issues.push(issue('PBA_IBAN_INVALID', 'iban', 'IBAN must be a string'));
  }

  const country = typeof input.country === 'string' ? input.country.trim().toUpperCase() : '';
  if (!COUNTRY_SHAPE.test(country)) {
    issues.push(issue('PBA_COUNTRY_INVALID', 'country', 'Country must be a 2-letter ISO code, e.g. UG'));
  }

  const currency = typeof input.currency === 'string' ? input.currency.trim().toUpperCase() : '';
  if (!CURRENCY_SHAPE.test(currency)) {
    issues.push(issue('PBA_CURRENCY_INVALID', 'currency', 'Currency must be a 3-letter ISO code, e.g. UGX'));
  }

  const branch = optionalText(input.branch);
  if (branch !== null && branch.length > MAX_BRANCH_LENGTH) {
    issues.push(issue('PBA_FIELD_TOO_LONG', 'branch', `Branch is longer than ${MAX_BRANCH_LENGTH}`));
  }

  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    value: {
      farmerId,
      holderName,
      bankName,
      accountNumber,
      bankCode,
      branch,
      swiftBic,
      iban,
      country,
      currency,
    },
  };
}
