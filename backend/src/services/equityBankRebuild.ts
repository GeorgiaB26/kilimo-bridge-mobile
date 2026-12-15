/**
 * Regenerate the file of an existing BANK batch (the bank-row counterpart of the wallet branch of
 * rebuildBatchFile). Called by rebuildBatchFile once it has seen that every transaction of the
 * batch has payment_method 'bank'.
 *
 * - Refuses unless bank payments are enabled for Uganda (same gate as building and sending).
 * - Account numbers are decrypted only here, one at a time, through the internal helper. A
 *   payee account that was verified and has since been retired still rebuilds (the file must be
 *   identical to what was built), a never-verified one does not.
 * - The result must match the stored file name, customer references and sha256, so a changed
 *   setting can never be uploaded unnoticed. Debit account, template, customer id and entity code
 *   come from the stored batch row; purpose codes come from the environment like at build time.
 * - Errors and logs carry ids and error codes only, never an account number.
 */

import { createHash } from 'crypto';
import { getPool } from '../db/database';
import { isBankRail, resolveBankRailSettings, type BankRail } from './equityBankPlanner';
import { generateBankBatchFile, type BankFileLine, type BankFileSettings } from './equityBankFile';
import { assertBankPaymentsEnabled } from './equityBankGate';
import { encryptPayloadForEquity } from './equityPgpService';
import { EQUITY_SALARY_FILENAME_SEGMENT, isSalaryEquityBatch } from './equitySalaryBatch';
import { PayeeBankAccountError, decryptPayeeAccountForFileBuild } from './payeeBankAccountService';

export type BankRebuildBatch = {
  id: string;
  customer_id: string;
  template_id: string;
  entity_code: string;
  filename: string;
  debit_account_no: string;
  row_count: number;
  outbound_sha256: string | null;
  generated_at: Date;
};

export type BankRebuildTx = {
  amount: number | string;
  currency: string | null;
  customer_reference: string;
  payee_bank_account_id: string | null;
  bank_code: string | null;
  account_last4: string | null;
};

export type RebuiltBankBatchFile = {
  batchId: string;
  filename: string;
  rowCount: number;
  totalAmount: number;
  sha256: string;
  plaintext: string;
  encrypted: string;
};

/** Method, rail and currency the portal recorded for the batch this file was built from. */
export const BANK_BATCH_SPEC_SQL = `SELECT to_jsonb(pb) ->> 'payment_method' AS payment_method,
       to_jsonb(pb) ->> 'payment_rail' AS payment_rail,
       pb.currency AS currency
  FROM equity_payment_batches eb
  JOIN payment_batches pb ON pb.id = eb.portal_batch_id
 WHERE eb.id = $1`;

export async function rebuildBankBatchFile(
  batch: BankRebuildBatch,
  txs: readonly BankRebuildTx[]
): Promise<RebuiltBankBatchFile> {
  const batchId = batch.id;
  await assertBankPaymentsEnabled();

  const spec = (await getPool().query(BANK_BATCH_SPEC_SQL, [batchId])).rows[0] as
    | { payment_method: string | null; payment_rail: string | null; currency: string | null }
    | undefined;
  if (!spec) throw new Error(`Equity batch ${batchId}: its portal batch was not found; cannot rebuild`);
  if (spec.payment_method !== 'bank') {
    throw new Error(`Equity batch ${batchId}: the portal batch is not a bank batch; refusing to rebuild`);
  }
  if (!isBankRail(spec.payment_rail)) {
    throw new Error(`Equity batch ${batchId}: unsupported payment rail; refusing to rebuild`);
  }
  const rail: BankRail = spec.payment_rail;
  const currency = spec.currency ?? '';
  if (txs.some((t) => t.currency !== currency)) {
    throw new Error(`Equity batch ${batchId}: transaction currencies do not match the batch; cannot rebuild`);
  }

  // Same salary lookup as at build time. A failing lookup throws (never a fallback to MD). If the
  // flag changed since the build, the rebuilt name no longer matches the stored one and the
  // check below refuses the rebuild.
  const isSalary = await isSalaryEquityBatch(getPool(), batchId);

  const resolved = resolveBankRailSettings(rail, currency);
  const settings: BankFileSettings = {
    customerId: batch.customer_id,
    templateId: batch.template_id,
    entityCode: batch.entity_code,
    filenameMiddleSegment: isSalary
      ? EQUITY_SALARY_FILENAME_SEGMENT
      : process.env.EQUITY_SFTP_FILENAME_MD?.trim() || 'MD',
    rail,
    currency,
    // The account the file was built with: stored on the batch, never re-read from the environment.
    debitAccountNo: batch.debit_account_no,
    purposeCode: resolved.ok ? resolved.settings.purposeCode : null,
    purposeOfPayment: resolved.ok ? resolved.settings.purposeOfPayment : null,
  };
  if (!resolved.ok && rail !== 'within_bank') {
    // Only purpose settings can be missing here that matter; the debit account comes from the batch.
    const needsPurpose = resolved.missing.some((m) => !m.startsWith('EQUITY_UG_DEBIT_ACCOUNT'));
    if (needsPurpose) {
      throw new Error(
        `Equity batch ${batchId}: bank payment settings are not configured (${resolved.missing
          .filter((m) => !m.startsWith('EQUITY_UG_DEBIT_ACCOUNT'))
          .join(', ')}); cannot rebuild`
      );
    }
  }

  const lines: BankFileLine[] = [];
  for (const [i, tx] of txs.entries()) {
    if (!tx.payee_bank_account_id) {
      throw new Error(`Equity batch ${batchId}: transaction ${i + 1} has no payee bank account; cannot rebuild`);
    }
    let account;
    try {
      account = await decryptPayeeAccountForFileBuild(tx.payee_bank_account_id, { forRebuild: true });
    } catch (err) {
      const code = err instanceof PayeeBankAccountError ? err.code : 'DECRYPT_FAILED';
      throw new Error(
        `Equity batch ${batchId}: payee account of transaction ${i + 1} cannot be read (${code}); cannot rebuild`
      );
    }
    const snapshotMatches =
      account.accountLast4 === tx.account_last4 &&
      (rail === 'within_bank'
        ? tx.bank_code === null
        : tx.bank_code === (rail === 'swift' ? account.swiftBic?.trim().toUpperCase() : account.bankCode?.trim()));
    if (!snapshotMatches) {
      throw new Error(
        `Equity batch ${batchId}: payee account of transaction ${i + 1} no longer matches its stored snapshot; cannot rebuild`
      );
    }
    lines.push({
      customerReference: tx.customer_reference,
      beneficiaryName: account.holderName,
      accountNumber: account.accountNumber,
      bankCode: account.bankCode,
      swiftBic: account.swiftBic,
      amount: Number(tx.amount),
    });
  }

  const file = generateBankBatchFile(settings, new Date(batch.generated_at), lines);
  if (file.filename !== batch.filename) {
    throw new Error(
      `Rebuilt file name ${file.filename} does not match stored ${batch.filename} for batch ${batchId}`
    );
  }
  if (file.customerReferences.some((ref, i) => ref !== txs[i].customer_reference.trim())) {
    throw new Error(`Rebuilt customer references do not match stored ones for batch ${batchId}`);
  }
  const actualSha = createHash('sha256').update(file.content, 'utf8').digest('hex');
  if (file.sha256 !== batch.outbound_sha256 || actualSha !== batch.outbound_sha256) {
    // The hashes are of the file (which holds account numbers) but a hash reveals nothing usable.
    throw new Error(
      `Rebuilt file for batch ${batchId} does not match stored outbound_sha256 (expected ${batch.outbound_sha256}, got ${file.sha256})`
    );
  }

  const { armoredMessage } = await encryptPayloadForEquity(file.content, { filename: file.filename });
  return {
    batchId,
    filename: `${file.filename}.pgp`,
    rowCount: txs.length,
    totalAmount: txs.reduce((acc, t) => acc + Number(t.amount), 0),
    sha256: file.sha256,
    plaintext: file.content,
    encrypted: armoredMessage,
  };
}
