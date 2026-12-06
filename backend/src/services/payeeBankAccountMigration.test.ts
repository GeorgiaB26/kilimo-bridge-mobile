/** Static checks on migrations/021_payee_bank_accounts.sql. The file is never executed here. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const SQL = readFileSync(
  path.resolve(__dirname, '../../migrations/021_payee_bank_accounts.sql'),
  'utf8'
);
const CODE = SQL.split('\n')
  .filter((l) => !l.trim().startsWith('--'))
  .join('\n');
const HEADER = SQL.split('\n')
  .filter((l) => l.trim().startsWith('--'))
  .join('\n');

test('header carries a pre-flight SELECT for rows that would violate the CHECK', () => {
  assert.match(HEADER, /PRE-FLIGHT/);
  assert.match(
    HEADER,
    /SELECT[\s\S]*FROM public\.bank_transactions\s*--\s*WHERE recipient_phone IS NULL OR btrim\(recipient_phone\) = ''/
  );
});

test('payee_bank_accounts has every requested column', () => {
  const table = /CREATE TABLE IF NOT EXISTS public\.payee_bank_accounts \(([\s\S]*?)\n\);/.exec(CODE);
  assert.ok(table);
  for (const col of [
    'id', 'farmer_id', 'payee_type', 'holder_name', 'bank_name', 'bank_code', 'branch', 'swift_bic',
    'iban_enc', 'country', 'currency', 'account_number_enc', 'key_version', 'account_last4',
    'account_hmac', 'status', 'created_by', 'verified_by', 'verified_at', 'retired_at', 'created_at',
  ]) {
    assert.match(table![1], new RegExp(`^\\s+${col} `, 'm'), col);
  }
  assert.match(table![1], /payee_type TEXT NOT NULL DEFAULT 'farmer'/);
  assert.match(table![1], /bank_code TEXT,/);
  assert.match(table![1], /'pending', 'verified', 'rejected', 'retired'/);
  assert.match(table![1], /CHECK \(verified_by IS NULL OR verified_by <> created_by\)/);
});

test('RLS is enabled and no policy is created for any role', () => {
  assert.match(CODE, /ALTER TABLE public\.payee_bank_accounts ENABLE ROW LEVEL SECURITY/);
  assert.doesNotMatch(CODE, /CREATE POLICY/i);
  assert.match(CODE, /REVOKE ALL ON TABLE public\.payee_bank_accounts FROM anon, authenticated/);
});

test('rows are immutable: guard trigger blocks delete and edits', () => {
  assert.match(CODE, /CREATE TRIGGER payee_bank_accounts_guard\s+BEFORE UPDATE OR DELETE/);
  assert.match(CODE, /immutable/);
});

test('bank_transactions changes are additive and carry the method CHECK', () => {
  assert.match(CODE, /ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'wallet'/);
  assert.match(CODE, /ADD COLUMN IF NOT EXISTS payee_bank_account_id UUID/);
  assert.match(CODE, /ADD COLUMN IF NOT EXISTS bank_code TEXT,/);
  assert.match(CODE, /ADD COLUMN IF NOT EXISTS account_last4 TEXT/);
  assert.match(CODE, /ALTER COLUMN recipient_phone DROP NOT NULL/);
  assert.match(CODE, /payment_method = 'wallet'\s+AND recipient_phone IS NOT NULL/);
  assert.match(CODE, /payment_method = 'bank' AND payee_bank_account_id IS NOT NULL/);
});

test('nothing destructive and Lovable-owned tables are not touched', () => {
  assert.doesNotMatch(CODE, /DROP TABLE|DROP COLUMN|TRUNCATE|DELETE FROM/i);
  assert.doesNotMatch(CODE, /payment_lines|payment_batches/);
  // Every ALTER TABLE targets bank_transactions or the new table only.
  for (const m of CODE.matchAll(/ALTER TABLE (?:IF EXISTS )?(?:ONLY )?([\w.]+)/g)) {
    assert.ok(
      ['public.bank_transactions', 'public.payee_bank_accounts'].includes(m[1]),
      `unexpected ALTER TABLE ${m[1]}`
    );
  }
});
