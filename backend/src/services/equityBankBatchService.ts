/**
 * Equity Bank (Uganda) batch builder for BANK payment lines released in the portal.
 *
 * The bank counterpart of buildUgandaPortalBatches (wallet), side by side with it and sharing its
 * advisory lock, caps, file naming, 99-line files, PGP encryption and bookkeeping tables. The
 * wallet builder is not changed by this module.
 *
 * - Refuses (builds nothing, reads no candidates) unless bank_release_settings.bank_payments_enabled
 *   is true for Uganda. Same check again at send time, in the SFTP upload step.
 * - Per portal batch: one method ('bank'), one rail, one currency. A batch that disagrees with
 *   itself is refused as a whole (see planBankBatches). Unknown method or rail never becomes wallet.
 * - Account numbers are decrypted here, per line, only at build time, through
 *   decryptPayeeAccountForFileBuild. They live in memory long enough to become a CSV row. They are
 *   never logged, audited, stored in an error or sent to the database.
 * - bank_transactions rows are inserted with NAMED columns: payment_method 'bank',
 *   payee_bank_account_id, bank_code and account_last4 snapshots, recipient_phone NULL.
 * - NEVER writes to payment_lines or payment_batches. Never uploads anything.
 */

import { v4 as uuidv4 } from 'uuid';
import type { PoolClient } from 'pg';
import { getPool } from '../db/database';
import { logAudit } from './auditService';
import {
  EQUITY_BATCH_BUILD_LOCK_KEY,
  buildUgandaPortalBatches,
  chunkGeneratedAt,
  eastAfricaValueDateIso,
  equityUgandaBatchConfigFromEnv,
  parsePortalAmount,
  shouldWriteBuildAudit,
  type BuildUgandaBatchesResult,
  type BuiltUgandaBatch,
  type EquityUgandaBatchConfig,
} from './equityBatchService';
import {
  BANK_RAIL_CURRENCIES,
  BANK_RAILS,
  UGANDA_BANK_CANDIDATES_SQL,
  bankMaxTotalsFromEnv,
  planBankBatches,
  resolveBankRailSettings,
  type BankPaymentCandidate,
  type BankRail,
  type BankRailSettings,
  type BankSkippedPayment,
  type BankSkipReason,
} from './equityBankPlanner';
import {
  buildBankRow,
  generateBankBatchFile,
  rowErrorCodes,
  type BankFileLine,
  type BankFileSettings,
} from './equityBankFile';
import { isBankPaymentsEnabled } from './equityBankGate';
import { EQUITY_UG_MAX_LINES_PER_FILE, type EquityGeneratedBatchFile } from './equityCsvGenerator';
import { encryptPayloadForEquity, loadEquityPublicKeyFromEnv } from './equityPgpService';
import { PayeeBankAccountError, decryptPayeeAccountForFileBuild } from './payeeBankAccountService';
import { EQUITY_SALARY_TEMPLATE_ID, isSalaryPortalBatch } from './equitySalaryBatch';

/** Same channel and blocking statuses as the wallet builder (kept local so that file is untouched). */
const SFTP_CHANNEL = 'sftp_file';
const BLOCKING_TX_STATUSES = ['pending', 'processing', 'completed'] as const;
const AUDIT_SKIPPED_SAMPLE_LIMIT = 50;

type BankCandidateRow = {
  line_id: string;
  portal_batch_id: string;
  farmer_id: string | null;
  batch_method: string | null;
  batch_rail: string | null;
  batch_currency: string | null;
  line_method: string | null;
  line_rail: string | null;
  line_currency: string | null;
  amount: number | string | null;
  bank_reference: string | null;
  payee_bank_account_id: string | null;
  account_id: string | null;
  account_status: string | null;
  account_holder_name: string | null;
  account_bank_code: string | null;
  account_swift_bic: string | null;
  account_currency: string | null;
  account_key_version: number | null;
  account_last4: string | null;
};

export function mapBankCandidateRow(r: BankCandidateRow): BankPaymentCandidate {
  return {
    lineId: String(r.line_id),
    portalBatchId: String(r.portal_batch_id),
    farmerId: r.farmer_id ? String(r.farmer_id) : null,
    batchMethod: r.batch_method,
    batchRail: r.batch_rail,
    batchCurrency: r.batch_currency,
    lineMethod: r.line_method,
    lineRail: r.line_rail,
    lineCurrency: r.line_currency,
    amount: parsePortalAmount(r.amount),
    bankReference: r.bank_reference,
    payeeAccountId: r.payee_bank_account_id ? String(r.payee_bank_account_id) : null,
    account: r.account_id
      ? {
          id: String(r.account_id),
          status: String(r.account_status ?? ''),
          holderName: r.account_holder_name ?? '',
          bankCode: r.account_bank_code,
          swiftBic: r.account_swift_bic,
          currency: String(r.account_currency ?? ''),
          keyVersion: Number(r.account_key_version ?? 0),
          accountLast4: String(r.account_last4 ?? ''),
        }
      : null,
  };
}

export type BankBuildOk = Extract<BuildUgandaBatchesResult, { status: 'ok' }> & {
  /** False: the country switch was off, so nothing was read or built. */
  bankPaymentsEnabled: boolean;
  /**
   * `totalAmount` counts UGX only (the cycle summaries and caps are in UGX); other currencies
   * are never added to it. Every currency's total is here.
   */
  totalsByCurrency: Record<string, number>;
};
export type BuildBankBatchesResult = { status: 'locked' } | BankBuildOk;

function countReasons(skipped: readonly BankSkippedPayment[]): Partial<Record<BankSkipReason, number>> {
  const out: Partial<Record<BankSkipReason, number>> = {};
  for (const s of skipped) out[s.reason] = (out[s.reason] ?? 0) + 1;
  return out;
}

function totalsByCurrency(generated: readonly { currency: string; totalAmount: number }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const g of generated) out[g.currency] = (out[g.currency] ?? 0) + g.totalAmount;
  return out;
}

/** Everything the walk over the planned files needs, per file. */
type GeneratedBankBatch = {
  batchId: string | null;
  portalBatchId: string;
  rail: BankRail;
  currency: string;
  file: EquityGeneratedBatchFile;
  totalAmount: number;
};

/**
 * Build Equity files from bank payment lines released in the portal.
 *
 * `chunkOffset` shifts the per-file timestamp so a bank file built in the same run as wallet
 * files never gets the same file name (the name carries a one-second-resolution timestamp).
 */
export async function buildUgandaBankBatches(params: {
  dryRun: boolean;
  now?: Date;
  initiatedBy?: string | null;
  chunkOffset?: number;
}): Promise<BuildBankBatchesResult> {
  const { dryRun } = params;
  const now = params.now ?? new Date();
  const initiatedBy = params.initiatedBy ?? null;
  const chunkOffset = params.chunkOffset ?? 0;

  const emptyOk = (enabled: boolean): BankBuildOk => ({
    status: 'ok',
    dryRun,
    candidateCount: 0,
    batches: [],
    totalAmount: 0,
    skippedCount: 0,
    skippedByReason: {},
    deferredCount: 0,
    bankPaymentsEnabled: enabled,
    totalsByCurrency: {},
  });

  // Safety switch first: before config, before the key, before any candidate is read.
  if (!(await isBankPaymentsEnabled())) return emptyOk(false);

  const config = equityUgandaBatchConfigFromEnv();
  if (!dryRun) await loadEquityPublicKeyFromEnv();

  const client = await getPool().connect();
  const generated: GeneratedBankBatch[] = [];
  let candidateCount = 0;
  const skipped: BankSkippedPayment[] = [];
  let deferredCount = 0;

  try {
    await client.query('BEGIN');

    const lockRes = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_xact_lock($1::bigint) AS locked',
      [EQUITY_BATCH_BUILD_LOCK_KEY]
    );
    if (!lockRes.rows[0]?.locked) {
      await client.query('ROLLBACK');
      return { status: 'locked' };
    }

    const res = await client.query<BankCandidateRow>(UGANDA_BANK_CANDIDATES_SQL, [
      [...BLOCKING_TX_STATUSES],
    ]);
    const candidates = res.rows.map(mapBankCandidateRow);
    candidateCount = candidates.length;

    // Settings per (rail, currency), resolved once. Names of missing variables are never logged
    // with values; the planner only learns "configured or not".
    const settingsCache = new Map<string, ReturnType<typeof resolveBankRailSettings>>();
    const settingsFor = (rail: BankRail, currency: string) => {
      const key = `${rail}/${currency}`;
      let v = settingsCache.get(key);
      if (!v) {
        v = resolveBankRailSettings(rail, currency);
        settingsCache.set(key, v);
      }
      return v;
    };
    const currencies = new Set<string>();
    for (const rail of BANK_RAILS) for (const c of BANK_RAIL_CURRENCIES[rail]) currencies.add(c);

    const plan = planBankBatches(candidates, {
      maxPayments: config.maxPayments,
      maxTotalByCurrency: { ...bankMaxTotalsFromEnv(currencies), UGX: config.maxTotalAmount },
      isRailCurrencyConfigured: (rail, currency) => settingsFor(rail, currency).ok,
      maxLinesPerFile: EQUITY_UG_MAX_LINES_PER_FILE,
    });
    skipped.push(...plan.skipped);
    deferredCount = plan.deferred.length;

    let fileIndex = 0;
    for (const planned of plan.files) {
      const resolved = settingsFor(planned.rail, planned.currency);
      if (!resolved.ok) throw new Error('bank rail settings changed during the run'); // cannot happen
      // Salary batches (portal batch id in equity_salary_batches) use template TMP221 instead of
      // the configured one (TMP224); the file name segment stays the configured default. Same
      // connection and transaction as the rest of the build. A failing lookup throws: the run is
      // rolled back and nothing is built or uploaded, never silently falling back to TMP224.
      const isSalary = await isSalaryPortalBatch(client, planned.portalBatchId);
      const settings: BankFileSettings = fileSettings(config, resolved.settings, isSalary);
      const generatedAt = chunkGeneratedAt(now, chunkOffset + fileIndex);

      // Decrypt and validate line by line, so one bad account only skips its own line.
      const kept: { payment: (typeof planned.payments)[number]; line: BankFileLine }[] = [];
      for (const p of planned.payments) {
        let line: BankFileLine;
        try {
          const account = await decryptPayeeAccountForFileBuild(p.payeeAccountId);
          if (account.currency !== planned.currency) {
            skipped.push({ lineId: p.lineId, portalBatchId: planned.portalBatchId, reason: 'CURRENCY_MISMATCH' });
            continue;
          }
          line = {
            customerReference: p.bankReference,
            beneficiaryName: account.holderName,
            accountNumber: account.accountNumber,
            bankCode: account.bankCode,
            swiftBic: account.swiftBic,
            amount: p.amount,
          };
        } catch (err) {
          if (err instanceof PayeeBankAccountError && err.code === 'PBA_KEY_NOT_CONFIGURED') throw err;
          skipped.push({
            lineId: p.lineId,
            portalBatchId: planned.portalBatchId,
            reason: 'ACCOUNT_UNREADABLE',
            detail: err instanceof PayeeBankAccountError ? err.code : 'DECRYPT_FAILED',
          });
          continue;
        }
        try {
          buildBankRow(settings, line, generatedAt); // validates the line on its own
        } catch (err) {
          skipped.push({
            lineId: p.lineId,
            portalBatchId: planned.portalBatchId,
            reason: 'ROW_INVALID',
            detail: rowErrorCodes(err),
          });
          continue;
        }
        kept.push({ payment: p, line });
      }
      if (kept.length === 0) continue;

      const file = generateBankBatchFile(settings, generatedAt, kept.map((k) => k.line));
      const totalAmount = kept.reduce((acc, k) => acc + k.payment.amount, 0);
      fileIndex++;

      if (dryRun) {
        generated.push({
          batchId: null,
          portalBatchId: planned.portalBatchId,
          rail: planned.rail,
          currency: planned.currency,
          file,
          totalAmount,
        });
        continue;
      }

      const batchId = await insertBatch(client, config, settings, file, generatedAt, initiatedBy, planned.portalBatchId, kept.length);
      for (let i = 0; i < kept.length; i++) {
        const p = kept[i].payment;
        await client.query(
          `INSERT INTO bank_transactions (
             id, payment_line_id, farmer_id, amount, currency, recipient_phone, status,
             initiated_by, batch_id, customer_reference, channel,
             payment_method, payee_bank_account_id, bank_code, account_last4
           ) VALUES (
             $1, $2, $3, $4, $5, NULL, 'pending',
             $6, $7, $8, $9,
             'bank', $10, $11, $12
           )`,
          [
            uuidv4(),
            p.lineId,
            p.farmerId,
            p.amount,
            planned.currency,
            initiatedBy,
            batchId,
            file.customerReferences[i],
            SFTP_CHANNEL,
            p.payeeAccountId,
            p.bankCodeSnapshot,
            p.accountLast4,
          ]
        );
      }
      generated.push({
        batchId,
        portalBatchId: planned.portalBatchId,
        rail: planned.rail,
        currency: planned.currency,
        file,
        totalAmount,
      });
    }

    if (dryRun) await client.query('ROLLBACK');
    else await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  const totals = totalsByCurrency(generated);
  const summaryBase = {
    status: 'ok' as const,
    dryRun,
    candidateCount,
    totalAmount: totals.UGX ?? 0,
    totalsByCurrency: totals,
    skippedCount: skipped.length,
    skippedByReason: countReasons(skipped),
    deferredCount,
    bankPaymentsEnabled: true,
  };

  if (dryRun) {
    return {
      ...summaryBase,
      batches: generated.map((g) => ({
        batchId: null,
        filename: `${g.file.filename}.pgp`,
        rowCount: g.file.rows.length,
        totalAmount: g.totalAmount,
      })),
    };
  }

  // Committed. Encrypt now; on failure the rows exist and rebuildBatchFile(batchId) recreates them.
  const batches: BuiltUgandaBatch[] = [];
  try {
    for (const g of generated) {
      const { armoredMessage } = await encryptPayloadForEquity(g.file.content, {
        filename: g.file.filename,
      });
      batches.push({
        batchId: g.batchId,
        filename: `${g.file.filename}.pgp`,
        rowCount: g.file.rows.length,
        totalAmount: g.totalAmount,
        encrypted: armoredMessage,
      });
    }
  } catch (err) {
    const ids = generated.map((g) => g.batchId).join(', ');
    const reason = err instanceof Error ? err.message : 'unknown error';
    throw new Error(
      `Equity bank batches were saved (batch ids: ${ids}) but encryption failed: ${reason}. Use rebuildBatchFile(batchId) to regenerate each file.`
    );
  }

  if (
    shouldWriteBuildAudit({ batchCount: batches.length, skippedCount: skipped.length, deferredCount })
  ) {
    try {
      await logAudit({
        userId: initiatedBy ?? undefined,
        action: 'banking.batch_built',
        category: 'financial',
        resourceType: 'equity_payment_batch',
        resourceId: batches[0]?.batchId ?? undefined,
        details: {
          country: 'UG',
          source: 'portal',
          paymentMethod: 'bank',
          candidateCount,
          batchCount: batches.length,
          batchIds: batches.map((b) => b.batchId),
          portalBatchIds: [...new Set(generated.map((g) => g.portalBatchId))],
          rails: [...new Set(generated.map((g) => g.rail))],
          currencies: [...new Set(generated.map((g) => g.currency))],
          rowCounts: batches.map((b) => b.rowCount),
          totalAmount: summaryBase.totalAmount,
          totalsByCurrency: totals,
          skippedCount: skipped.length,
          skippedByReason: summaryBase.skippedByReason,
          // Line ids, reasons and error codes only: no names, no account numbers, not even last 4.
          skippedSample: skipped.slice(0, AUDIT_SKIPPED_SAMPLE_LIMIT).map((s) => ({
            paymentLineId: s.lineId,
            reason: s.reason,
            ...(s.detail ? { detail: s.detail } : {}),
          })),
          deferredCount,
        },
        success: true,
      });
    } catch (err) {
      console.error(
        '[equityBankBatchService] audit log write failed:',
        err instanceof Error ? err.message : 'unknown error'
      );
    }
  }

  return { ...summaryBase, batches };
}

function fileSettings(
  config: EquityUgandaBatchConfig,
  rail: BankRailSettings,
  isSalary: boolean
): BankFileSettings {
  return {
    customerId: config.customerId,
    templateId: isSalary ? EQUITY_SALARY_TEMPLATE_ID : config.templateId,
    entityCode: config.entityCode,
    filenameMiddleSegment: config.filenameMiddleSegment,
    rail: rail.rail,
    currency: rail.currency,
    debitAccountNo: rail.debitAccountNo,
    purposeCode: rail.purposeCode,
    purposeOfPayment: rail.purposeOfPayment,
  };
}

async function insertBatch(
  client: PoolClient,
  config: EquityUgandaBatchConfig,
  settings: BankFileSettings,
  file: EquityGeneratedBatchFile,
  generatedAt: Date,
  initiatedBy: string | null,
  portalBatchId: string,
  rowCount: number
): Promise<string> {
  const valueDate = eastAfricaValueDateIso(generatedAt);
  // Daily counter per customer/value date. Safe: we hold the run-level advisory lock.
  const seqRes = await client.query<{ next_seq: number }>(
    `SELECT COALESCE(MAX(sequence_no), 0) + 1 AS next_seq
       FROM equity_payment_batches
      WHERE customer_id = $1 AND value_date = $2::date`,
    [config.customerId, valueDate]
  );
  const sequenceNo = Number(seqRes.rows[0].next_seq);
  const batchId = uuidv4();
  await client.query(
    `INSERT INTO equity_payment_batches (
       id, customer_id, template_id, entity_code, filename, sequence_no, value_date,
       debit_account_no, status, row_count, outbound_sha256, generated_at, created_by,
       portal_batch_id
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8, 'generated', $9, $10, $11, $12, $13)`,
    [
      batchId,
      config.customerId,
      // The EFFECTIVE template of this file (TMP221 for salary), so the stored row matches the
      // uploaded name and a rebuild reads the same value back.
      settings.templateId,
      config.entityCode,
      file.filename,
      sequenceNo,
      valueDate,
      settings.debitAccountNo,
      rowCount,
      file.sha256,
      generatedAt,
      initiatedBy,
      portalBatchId,
    ]
  );
  return batchId;
}

// ---------------------------------------------------------------------------
// Combined cycle build: wallet files first, then bank files
// ---------------------------------------------------------------------------

/**
 * The build used by runEquityPortalBatchCycle: the unchanged wallet builder, then the bank
 * builder. A bank problem (switch off, no key, a thrown error) NEVER stops or hides the wallet
 * files already committed by the first step: it is logged (no secrets) and the wallet result is
 * returned as it was. If the bank builder is locked out, the wallet result is returned too.
 */
export async function buildUgandaPortalAndBankBatches(params: {
  dryRun: boolean;
  now?: Date;
  initiatedBy?: string | null;
}): Promise<BuildUgandaBatchesResult> {
  const now = params.now ?? new Date();
  const wallet = await buildUgandaPortalBatches({ ...params, now });
  if (wallet.status === 'locked') return wallet;

  let bank: BuildBankBatchesResult;
  try {
    bank = await buildUgandaBankBatches({ ...params, now, chunkOffset: wallet.batches.length });
  } catch (err) {
    console.error(
      '[equityBankBatchService] bank batch build failed; wallet batches are unaffected:',
      err instanceof PayeeBankAccountError ? err.code : err instanceof Error ? err.message.slice(0, 200) : 'unknown error'
    );
    return wallet;
  }
  if (bank.status === 'locked') return wallet;

  const skippedByReason: Record<string, number> = { ...wallet.skippedByReason };
  for (const [reason, n] of Object.entries(bank.skippedByReason)) {
    skippedByReason[reason] = (skippedByReason[reason] ?? 0) + (n ?? 0);
  }
  return {
    ...wallet,
    candidateCount: wallet.candidateCount + bank.candidateCount,
    batches: [...wallet.batches, ...bank.batches],
    totalAmount: wallet.totalAmount + bank.totalAmount,
    skippedCount: wallet.skippedCount + bank.skippedCount,
    skippedByReason,
    deferredCount: wallet.deferredCount + bank.deferredCount,
  };
}

export type { BankSkipReason };
