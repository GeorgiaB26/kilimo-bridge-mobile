/**
 * Salary flag for Equity Uganda bank files (UAT-level mechanism).
 *
 * A portal batch whose id is in equity_salary_batches (migration 022) is a salary batch: its
 * file name carries `_SD_` (Single Debit, Multiple Credit) instead of the configured `_MD_`
 * segment. Nothing else about the file changes (same CSV layout, rows, charge type, purpose
 * handling, value date and references).
 *
 * The lookup FAILS CLOSED: a query error is thrown to the caller, never turned into "not salary".
 * Falling back to MD for a batch that might be salary would upload a mislabelled file.
 */

/** Exactly this string, used only in the file name. */
export const EQUITY_SALARY_FILENAME_SEGMENT = 'SD';

export const SALARY_BATCH_LOOKUP_SQL =
  'SELECT 1 AS flagged FROM equity_salary_batches WHERE portal_batch_id = $1 LIMIT 1';

/** The same lookup keyed by an equity_payment_batches id (used when an existing file is rebuilt). */
export const SALARY_BATCH_LOOKUP_BY_EQUITY_BATCH_SQL = `SELECT 1 AS flagged
  FROM equity_payment_batches eb
  JOIN equity_salary_batches s ON s.portal_batch_id = eb.portal_batch_id
 WHERE eb.id = $1
 LIMIT 1`;

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> };

/** True when the portal batch is flagged as salary. Throws when the lookup fails. */
export async function isSalaryPortalBatch(db: Queryable, portalBatchId: string): Promise<boolean> {
  const res = await db.query(SALARY_BATCH_LOOKUP_SQL, [portalBatchId]);
  return res.rows.length > 0;
}

/** True when the portal batch behind an equity_payment_batches row is flagged as salary. Throws on failure. */
export async function isSalaryEquityBatch(db: Queryable, equityBatchId: string): Promise<boolean> {
  const res = await db.query(SALARY_BATCH_LOOKUP_BY_EQUITY_BATCH_SQL, [equityBatchId]);
  return res.rows.length > 0;
}
