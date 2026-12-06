/**
 * The per-country kill switch for bank payments: bank_release_settings.bank_payments_enabled.
 *
 * The portal owns this setting (Lovable). The backend checks it independently, at build time and
 * again at send time, so a bank batch is never built or uploaded while the country has bank
 * payments switched off, even if a line carries payment_method = 'bank'.
 *
 * Fails CLOSED: a missing table or column, no row for the country, a NULL, a query error or any
 * value other than boolean true means "not enabled". If several rows match (for example both
 * 'UG' and 'Uganda'), all of them must be true.
 *
 * Assumption (flagged in the PR): bank_release_settings has a `country` column holding the
 * country name or its ISO code, and a boolean `bank_payments_enabled`. The schema is not in this
 * repository.
 */

import { getPool } from '../db/database';

export type GateQuery = (
  text: string,
  params?: unknown[]
) => Promise<ReadonlyArray<Record<string, unknown>>>;

export const BANK_PAYMENTS_ENABLED_SQL = `SELECT COUNT(*)::int AS matching,
       COALESCE(bool_and(bank_payments_enabled IS TRUE), FALSE) AS enabled
  FROM bank_release_settings
 WHERE LOWER(TRIM(country)) = ANY($1::text[])`;

/** The spellings of Uganda the setting may be keyed by. */
export const UGANDA_SETTING_KEYS = ['uganda', 'ug'] as const;

async function defaultQuery(text: string, params?: unknown[]) {
  return (await getPool().query(text, params)).rows as Array<Record<string, unknown>>;
}

/** True only when the country's setting exists and is exactly true. Never throws. */
export async function isBankPaymentsEnabled(run: GateQuery = defaultQuery): Promise<boolean> {
  try {
    const rows = await run(BANK_PAYMENTS_ENABLED_SQL, [[...UGANDA_SETTING_KEYS]]);
    const row = rows[0];
    return Number(row?.matching ?? 0) >= 1 && row?.enabled === true;
  } catch (err) {
    // Includes "relation/column does not exist". Nothing sensitive is in the message, but keep
    // the log short and constant in shape.
    console.error(
      '[equityBankGate] could not read bank_payments_enabled; treating bank payments as OFF:',
      err instanceof Error ? err.message.slice(0, 200) : 'unknown error'
    );
    return false;
  }
}

export class BankPaymentsDisabledError extends Error {
  constructor() {
    super('Bank payments are not enabled for Uganda (bank_release_settings.bank_payments_enabled)');
    this.name = 'BankPaymentsDisabledError';
  }
}

/** Throws BankPaymentsDisabledError unless the setting is true. */
export async function assertBankPaymentsEnabled(run?: GateQuery): Promise<void> {
  if (!(await isBankPaymentsEnabled(run))) throw new BankPaymentsDisabledError();
}
