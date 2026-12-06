/**
 * Helpers that keep secret farmer columns out of API responses.
 *
 * Several farmer queries use `SELECT f.*`, which would otherwise carry every column of the
 * farmers table into the JSON the browser receives. Strip here, at the service boundary, so a
 * future column added to `f.*` is not silently exposed by the columns listed below only.
 */

/** Farmer columns that must never reach an API response. */
export const FARMER_RESPONSE_HIDDEN_COLUMNS = ['bank_account_encrypted'] as const;

/** Return a copy of a farmer row without the hidden columns. Does not mutate the input. */
export function stripFarmerSecrets<T extends Record<string, unknown>>(row: T): T {
  const copy: Record<string, unknown> = { ...row };
  for (const column of FARMER_RESPONSE_HIDDEN_COLUMNS) delete copy[column];
  return copy as T;
}
