-- Equity Bank (Uganda): flag a portal batch as SALARY so its file is built with template TMP221
-- instead of TMP224. Per Equity no _SD_ filename marker is required with TMP221, so the file name
-- middle segment stays the configured default (MD). The CSV layout, field mapping, PGP and SFTP
-- handling are identical; only the template differs.
--
-- UAT-LEVEL MECHANISM: a salary batch is flagged by inserting its portal batch id here BEFORE the
-- batch is released/built. The bank builder looks the id up; a row means TMP221, no row means the
-- configured template (TMP224). The effective template is stored in
-- equity_payment_batches.template_id when the file is built, and a rebuild reads it from there.
-- A proper salary type in the portal is a later change.
--
-- payment_batches is owned by the portal and is NOT touched. portal_batch_id is a plain UUID with
-- no foreign key, for the same reason as in 020: the portal tables may be reshaped there, and this
-- flag (and the files derived from it) must outlive any portal-side clean-up.
--
-- Additive and idempotent. Apply via: npx tsx scripts/apply-equity-batches-migration.ts
-- (runs after 018 / 019 / 020). The new table is created here, so RLS is enabled in this file.
--
-- Flag a batch (run by hand, before release):
--   INSERT INTO public.equity_salary_batches (portal_batch_id, created_by)
--   VALUES ('<payment_batches.id>', '<who>')
--   ON CONFLICT (portal_batch_id) DO NOTHING;
--
-- Rollback (manual): DROP TABLE IF EXISTS public.equity_salary_batches;

CREATE TABLE IF NOT EXISTS public.equity_salary_batches (
  portal_batch_id UUID PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by TEXT
);

-- RLS: same posture as 019 (is_banking() OR is_platform() for SELECT and all writes).
ALTER TABLE public.equity_salary_batches ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS equity_salary_batches_read ON public.equity_salary_batches;
DROP POLICY IF EXISTS equity_salary_batches_write ON public.equity_salary_batches;

CREATE POLICY equity_salary_batches_read
  ON public.equity_salary_batches
  FOR SELECT
  TO authenticated
  USING (is_banking() OR is_platform());

CREATE POLICY equity_salary_batches_write
  ON public.equity_salary_batches
  FOR ALL
  TO authenticated
  USING (is_banking() OR is_platform())
  WITH CHECK (is_banking() OR is_platform());
