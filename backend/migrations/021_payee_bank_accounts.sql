-- Payee bank accounts + bank-payment support on bank_transactions.
--
-- STATUS: file only. Do NOT run from CI or on deploy. A person applies it by hand (Supabase SQL
-- editor) after the pre-flight below returns zero rows, and after BANK_ACCOUNT_ENCRYPTION_KEY is set.
--
-- UAT and prod share ONE Supabase database, so everything here is additive and backward
-- compatible with the code that is live today:
--   * new table only; no existing table loses a column, a default or data
--   * bank_transactions only gains columns that are nullable or have a default
--   * recipient_phone loses NOT NULL (wallet code keeps writing it, nothing breaks)
--   * old code inserting wallet rows (no payment_method) still works: payment_method defaults to
--     'wallet' and those rows carry a phone, so the new CHECK passes
-- payment_lines and payment_batches are owned by Lovable and are NOT touched.
--
-- ---------------------------------------------------------------------------
-- PRE-FLIGHT (run first; must return zero rows)
-- ---------------------------------------------------------------------------
-- Every existing bank_transactions row becomes payment_method = 'wallet', so the only way the new
-- CHECK can fail is a row with no usable phone. This finds them. Fix or delete them (ask first)
-- before applying, otherwise the ADD CONSTRAINT below fails and the whole file rolls back.
--
--   SELECT id, status, channel, recipient_phone, created_at
--   FROM public.bank_transactions
--   WHERE recipient_phone IS NULL OR btrim(recipient_phone) = '';
--
-- Also confirm none of the new column names already exist with a different meaning (zero rows):
--
--   SELECT column_name FROM information_schema.columns
--   WHERE table_schema = 'public'
--     AND table_name = 'bank_transactions'
--     AND column_name IN ('payment_method', 'payee_bank_account_id', 'bank_code', 'account_last4');
--
--   SELECT 1 FROM information_schema.tables
--   WHERE table_schema = 'public' AND table_name = 'payee_bank_accounts';
--
-- ---------------------------------------------------------------------------
-- ROLLBACK (manual; only safe while no bank rows exist)
-- ---------------------------------------------------------------------------
--   ALTER TABLE public.bank_transactions DROP CONSTRAINT IF EXISTS bank_transactions_method_target_check;
--   ALTER TABLE public.bank_transactions DROP CONSTRAINT IF EXISTS bank_transactions_payment_method_check;
--   ALTER TABLE public.bank_transactions DROP COLUMN IF EXISTS payee_bank_account_id,
--     DROP COLUMN IF EXISTS bank_code, DROP COLUMN IF EXISTS account_last4,
--     DROP COLUMN IF EXISTS payment_method;
--   -- recipient_phone: only re-add NOT NULL once no row has a NULL phone.
--   DROP TABLE IF EXISTS public.payee_bank_accounts;
--   DROP FUNCTION IF EXISTS public.payee_bank_accounts_guard();

BEGIN;

-- ---------------------------------------------------------------------------
-- payee_bank_accounts
--
-- Account numbers are stored only as AES-256-GCM ciphertext (account_number_enc, iban_enc, format
-- "v<key_version>:...") plus account_last4 for display and account_hmac (keyed HMAC-SHA256 of the
-- normalised number) for duplicate detection. Rows are immutable: to change an account, retire the
-- old row and insert a new one. Only status/verified_*/retired_at move, and only forwards.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payee_bank_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  farmer_id UUID REFERENCES public.farmers(farmer_id),
  payee_type TEXT NOT NULL DEFAULT 'farmer',
  holder_name TEXT NOT NULL,
  bank_name TEXT NOT NULL,
  -- Local bank/branch code. TEXT so a leading zero (e.g. 0401) is never lost.
  bank_code TEXT,
  branch TEXT,
  swift_bic TEXT,
  iban_enc TEXT,
  country TEXT NOT NULL,
  currency TEXT NOT NULL,
  account_number_enc TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  account_last4 TEXT NOT NULL,
  account_hmac TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_by UUID NOT NULL REFERENCES public.users(user_id),
  verified_by UUID REFERENCES public.users(user_id),
  verified_at TIMESTAMPTZ,
  retired_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT payee_bank_accounts_status_check
    CHECK (status IN ('pending', 'verified', 'rejected', 'retired')),
  -- Four-eyes rule: whoever created the account cannot be the one who verifies it.
  CONSTRAINT payee_bank_accounts_verifier_differs_check
    CHECK (verified_by IS NULL OR verified_by <> created_by),
  CONSTRAINT payee_bank_accounts_farmer_payee_check
    CHECK (payee_type <> 'farmer' OR farmer_id IS NOT NULL),
  CONSTRAINT payee_bank_accounts_verified_fields_check
    CHECK (status NOT IN ('verified', 'rejected') OR (verified_by IS NOT NULL AND verified_at IS NOT NULL)),
  CONSTRAINT payee_bank_accounts_pending_fields_check
    CHECK (status <> 'pending' OR (verified_by IS NULL AND verified_at IS NULL AND retired_at IS NULL)),
  CONSTRAINT payee_bank_accounts_retired_at_check
    CHECK ((status = 'retired') = (retired_at IS NOT NULL)),
  CONSTRAINT payee_bank_accounts_bank_code_check
    CHECK (bank_code IS NULL OR bank_code ~ '^[0-9]{4,6}$'),
  CONSTRAINT payee_bank_accounts_swift_bic_check
    CHECK (swift_bic IS NULL OR swift_bic ~ '^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$'),
  CONSTRAINT payee_bank_accounts_country_check CHECK (country ~ '^[A-Z]{2}$'),
  CONSTRAINT payee_bank_accounts_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT payee_bank_accounts_last4_check CHECK (account_last4 ~ '^[A-Za-z0-9]{4}$'),
  CONSTRAINT payee_bank_accounts_key_version_check CHECK (key_version >= 1),
  CONSTRAINT payee_bank_accounts_ciphertext_check
    CHECK (account_number_enc ~ '^v[0-9]+:' AND (iban_enc IS NULL OR iban_enc ~ '^v[0-9]+:'))
);

CREATE INDEX IF NOT EXISTS idx_payee_bank_accounts_farmer
  ON public.payee_bank_accounts (farmer_id, status);

-- One live (pending or verified) row per account number across all payees. This is the
-- database-level backstop for the service's duplicate check, and it is race-proof.
CREATE UNIQUE INDEX IF NOT EXISTS uq_payee_bank_accounts_live_hmac
  ON public.payee_bank_accounts (account_hmac)
  WHERE status IN ('pending', 'verified');

-- ---------------------------------------------------------------------------
-- Immutability guard: no DELETE, and UPDATE may only move the lifecycle forwards
-- (pending -> verified | rejected | retired, verified | rejected -> retired).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.payee_bank_accounts_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payee_bank_accounts rows are immutable; retire the row instead of deleting it'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.farmer_id IS DISTINCT FROM OLD.farmer_id
     OR NEW.payee_type IS DISTINCT FROM OLD.payee_type
     OR NEW.holder_name IS DISTINCT FROM OLD.holder_name
     OR NEW.bank_name IS DISTINCT FROM OLD.bank_name
     OR NEW.bank_code IS DISTINCT FROM OLD.bank_code
     OR NEW.branch IS DISTINCT FROM OLD.branch
     OR NEW.swift_bic IS DISTINCT FROM OLD.swift_bic
     OR NEW.iban_enc IS DISTINCT FROM OLD.iban_enc
     OR NEW.country IS DISTINCT FROM OLD.country
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.account_number_enc IS DISTINCT FROM OLD.account_number_enc
     OR NEW.key_version IS DISTINCT FROM OLD.key_version
     OR NEW.account_last4 IS DISTINCT FROM OLD.account_last4
     OR NEW.account_hmac IS DISTINCT FROM OLD.account_hmac
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'payee_bank_accounts rows are immutable; retire the row and add a new one'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF NEW.status = OLD.status THEN
    RAISE EXCEPTION 'payee_bank_accounts: status must change on update (%)', OLD.status
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF NOT (
    (OLD.status = 'pending' AND NEW.status IN ('verified', 'rejected', 'retired'))
    OR (OLD.status IN ('verified', 'rejected') AND NEW.status = 'retired')
  ) THEN
    RAISE EXCEPTION 'payee_bank_accounts: invalid status change % -> %', OLD.status, NEW.status
      USING ERRCODE = 'restrict_violation';
  END IF;

  -- Verification details are written once, on the first transition out of pending.
  IF OLD.verified_by IS NOT NULL
     AND (NEW.verified_by IS DISTINCT FROM OLD.verified_by
          OR NEW.verified_at IS DISTINCT FROM OLD.verified_at) THEN
    RAISE EXCEPTION 'payee_bank_accounts: verification details cannot be changed'
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS payee_bank_accounts_guard ON public.payee_bank_accounts;
CREATE TRIGGER payee_bank_accounts_guard
  BEFORE UPDATE OR DELETE ON public.payee_bank_accounts
  FOR EACH ROW EXECUTE FUNCTION public.payee_bank_accounts_guard();

-- ---------------------------------------------------------------------------
-- RLS: enabled with NO policies. The anon and authenticated roles (PostgREST) get no access at
-- all; only the backend's database role (which bypasses RLS) can read or write this table.
-- The explicit REVOKE is belt and braces in case a policy is ever added by mistake.
-- ---------------------------------------------------------------------------
ALTER TABLE public.payee_bank_accounts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.payee_bank_accounts FROM anon, authenticated;

-- ---------------------------------------------------------------------------
-- bank_transactions: bank-payment support (all additive)
-- ---------------------------------------------------------------------------
ALTER TABLE public.bank_transactions
  ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'wallet',
  ADD COLUMN IF NOT EXISTS payee_bank_account_id UUID REFERENCES public.payee_bank_accounts(id),
  -- Snapshots taken when the payment is created, so history survives later account changes.
  ADD COLUMN IF NOT EXISTS bank_code TEXT,
  ADD COLUMN IF NOT EXISTS account_last4 TEXT;

-- Bank rows have no phone. Wallet code keeps writing it exactly as before.
ALTER TABLE public.bank_transactions ALTER COLUMN recipient_phone DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'bank_transactions_payment_method_check'
      AND conrelid = 'public.bank_transactions'::regclass
  ) THEN
    ALTER TABLE public.bank_transactions
      ADD CONSTRAINT bank_transactions_payment_method_check
      CHECK (payment_method IN ('wallet', 'bank'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'bank_transactions_method_target_check'
      AND conrelid = 'public.bank_transactions'::regclass
  ) THEN
    -- Wallet rows need a phone; bank rows need a payee bank account. Fails here (and rolls the
    -- whole file back) if the pre-flight query above was not clean.
    ALTER TABLE public.bank_transactions
      ADD CONSTRAINT bank_transactions_method_target_check
      CHECK (
        (payment_method = 'wallet'
          AND recipient_phone IS NOT NULL AND btrim(recipient_phone) <> '')
        OR
        (payment_method = 'bank' AND payee_bank_account_id IS NOT NULL)
      );
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_bank_transactions_payee_bank_account
  ON public.bank_transactions (payee_bank_account_id)
  WHERE payee_bank_account_id IS NOT NULL;

COMMIT;
