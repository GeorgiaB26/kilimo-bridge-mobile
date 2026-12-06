/**
 * Equity file generation for BANK payment lines (within-bank, EFT, RTGS, SWIFT) in the Uganda
 * portal flow. Pure: no database, no decryption. The caller hands in the already-decrypted
 * account number; this module only turns it into a CSV row and never logs or echoes it.
 *
 * Rows come from the merged equityNonWalletRows builders (validated, safely escaped). The file
 * name keeps the existing MD bulk convention (buildEquityBatchFilename), so a bank file is named
 * exactly like a wallet file; only the debit account, rows and content differ.
 *
 * The wallet generator (equityCsvGenerator.ts) is not touched.
 */

import { createHash } from 'crypto';
import { getEastAfricaTimeParts } from './equityCountryConfig';
import {
  buildEquityBatchFilename,
  formatEquityUgandaValueDate,
  type EquityBatchFileConfig,
  type EquityCsvRow,
  type EquityGeneratedBatchFile,
} from './equityCsvGenerator';
import {
  buildEftCsvRow,
  buildRtgsCsvRow,
  buildSwiftCsvRow,
  buildWithinBankCsvRow,
  EquityRowValidationError,
  serializeEquityNonWalletCsv,
  validateCustomerReferencesUnique,
} from './equityNonWalletRows';
import type { BankRail } from './equityBankPlanner';

export type BankFileSettings = {
  customerId: string;
  templateId: string;
  entityCode: string;
  filenameMiddleSegment: string;
  rail: BankRail;
  currency: string;
  /** The debit account for this currency (from the environment, or the batch row on rebuild). */
  debitAccountNo: string;
  /** EFT / RTGS / SWIFT only. */
  purposeCode: string | null;
  /** SWIFT only. */
  purposeOfPayment: string | null;
};

export type BankFileLine = {
  /** Sent as the Customer Reference No: the payment line's bank_reference. */
  customerReference: string;
  /** The payee account's holder name (not the farmer's name). */
  beneficiaryName: string;
  /** Secret. Never logged, never placed in an error. */
  accountNumber: string;
  bankCode: string | null;
  swiftBic: string | null;
  amount: number;
};

/**
 * One validated row. Throws EquityRowValidationError (its text never contains a full account
 * number) when the line is not acceptable for the rail.
 */
export function buildBankRow(
  settings: BankFileSettings,
  line: BankFileLine,
  generatedAt: Date
): EquityCsvRow {
  const common = {
    debitAccountNo: settings.debitAccountNo,
    beneficiaryName: line.beneficiaryName,
    beneficiaryAccountNo: line.accountNumber,
    amount: line.amount,
    currency: settings.currency,
    customerReference: line.customerReference,
  };
  const ctx = { generatedAt };
  switch (settings.rail) {
    case 'within_bank':
      return buildWithinBankCsvRow(common, ctx);
    case 'eft':
      return buildEftCsvRow(
        { ...common, beneficiaryBankCode: line.bankCode ?? '', purposeCode: settings.purposeCode ?? '' },
        ctx
      );
    case 'rtgs':
      return buildRtgsCsvRow(
        { ...common, beneficiaryBankCode: line.bankCode ?? '', purposeCode: settings.purposeCode ?? '' },
        ctx
      );
    case 'swift':
      return buildSwiftCsvRow(
        {
          ...common,
          beneficiaryBic: line.swiftBic ?? '',
          purposeCode: settings.purposeCode ?? '',
          purposeOfPayment: settings.purposeOfPayment ?? '',
        },
        ctx
      );
    default:
      // Unknown rail: never fall back to anything else.
      throw new Error('Unsupported bank payment rail');
  }
}

/** Short text for a failed row: the error CODES only (safe for logs and audit). */
export function rowErrorCodes(err: unknown): string {
  return err instanceof EquityRowValidationError ? err.codes.join(',') : 'ROW_BUILD_FAILED';
}

/**
 * Generate one file from already-decrypted lines. All-or-nothing: any invalid line or duplicate
 * customer reference throws. All lines and the file name share `generatedAt`.
 */
export function generateBankBatchFile(
  settings: BankFileSettings,
  generatedAt: Date,
  lines: readonly BankFileLine[]
): EquityGeneratedBatchFile {
  if (lines.length === 0) {
    throw new Error('Cannot generate an Equity batch with zero payment lines');
  }
  const duplicates = validateCustomerReferencesUnique(lines.map((l) => l.customerReference));
  if (duplicates.length > 0) throw new EquityRowValidationError(duplicates);

  const rows = lines.map((line) => buildBankRow(settings, line, generatedAt));
  const fileConfig: EquityBatchFileConfig = {
    country: 'UG',
    templateId: settings.templateId,
    customerId: settings.customerId,
    entityCode: settings.entityCode,
    filenameMiddleSegment: settings.filenameMiddleSegment,
    debitAccountNo: settings.debitAccountNo,
    generatedAt,
  };
  const content = serializeEquityNonWalletCsv(rows);
  return {
    filename: buildEquityBatchFilename(fileConfig),
    content,
    sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
    valueDateFormatted: formatEquityUgandaValueDate(getEastAfricaTimeParts(generatedAt)),
    sequenceNo: null,
    rows,
    customerReferences: lines.map((l) => l.customerReference.trim()),
  };
}
