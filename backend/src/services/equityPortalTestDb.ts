/**
 * Test-only fixture: an in-process Postgres (PGlite) holding the Equity tables (real migrations
 * 018 + 020), a minimal copy of the portal tables, and simple SQL stand-ins for the two Lovable
 * functions our role may call:
 *
 *   pl2_system_mark_lines_sent(_batch uuid, _lines uuid[], _file_ref text) returns integer
 *   pl2_system_record_result(_line uuid, _status text, _reason text, _txn text) returns text
 *   pl2_system_record_result_by_reference(_reference text, _status text, _reason text, _txn text) returns text
 *
 * The stand-ins also write every call to `pl2_calls`, and raise when the batch / line id is in
 * `pl2_poison`, so tests can check the arguments and simulate a failing function.
 *
 * Not imported by production code.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { v4 as uuidv4 } from 'uuid';
import { splitSqlStatements } from './equityBatchSchema';
import { accountLast4, computeAccountHmac, encryptPayeeValue } from './payeeBankAccountCrypto';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

const FIXTURE_SCHEMA = `
CREATE TYPE bank_transaction_status AS ENUM ('pending', 'processing', 'completed', 'failed');
CREATE TABLE users (user_id UUID PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE farmers (
  farmer_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  phone_number TEXT,
  country TEXT
);
CREATE TABLE payments (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), status TEXT);
CREATE TABLE bank_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id UUID NOT NULL REFERENCES payments(id),
  farmer_id UUID REFERENCES farmers(farmer_id),
  amount INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'KES',
  recipient_phone TEXT NOT NULL,
  status bank_transaction_status NOT NULL DEFAULT 'pending',
  initiated_by UUID REFERENCES users(user_id),
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE payment_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_ref TEXT,
  status TEXT,
  country TEXT,
  currency TEXT,
  released_by UUID,
  released_at TIMESTAMPTZ,
  send_error TEXT
);
CREATE TABLE payment_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id UUID REFERENCES payment_batches(id),
  farmer_id UUID,
  farmer_name TEXT,
  amount NUMERIC,
  currency TEXT,
  country TEXT,
  stage TEXT,
  hold_kind TEXT,
  file_ref TEXT,
  fail_reason TEXT,
  bank_txn TEXT,
  bank_reference TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE audit_logs (
  id UUID PRIMARY KEY,
  user_id UUID,
  user_role TEXT,
  action TEXT NOT NULL,
  category TEXT,
  resource_type TEXT,
  resource_id TEXT,
  details TEXT,
  ip_address TEXT,
  success BOOLEAN,
  created_at TIMESTAMPTZ
);

-- Stand-in bookkeeping
CREATE TABLE pl2_calls (
  n SERIAL PRIMARY KEY,
  fn TEXT NOT NULL,
  args JSONB NOT NULL,
  result TEXT
);
CREATE TABLE pl2_poison (id UUID PRIMARY KEY);

CREATE FUNCTION pl2_system_mark_lines_sent(_batch uuid, _lines uuid[], _file_ref text)
RETURNS integer LANGUAGE plpgsql AS $fn$
DECLARE n integer;
BEGIN
  IF EXISTS (SELECT 1 FROM pl2_poison WHERE id = _batch) THEN
    RAISE EXCEPTION 'pl2_system_mark_lines_sent: simulated failure';
  END IF;
  UPDATE payment_lines
     SET stage = 'sent', file_ref = _file_ref
   WHERE id = ANY(_lines) AND batch_id = _batch AND stage = 'payment_approved';
  GET DIAGNOSTICS n = ROW_COUNT;
  UPDATE payment_batches SET status = 'sent' WHERE id = _batch AND status = 'approved';
  INSERT INTO pl2_calls (fn, args, result)
    VALUES ('mark_lines_sent', jsonb_build_object('batch', _batch, 'lines', to_jsonb(_lines), 'file_ref', _file_ref), n::text);
  RETURN n;
END $fn$;

CREATE FUNCTION pl2_system_record_result(_line uuid, _status text, _reason text, _txn text)
RETURNS text LANGUAGE plpgsql AS $fn$
DECLARE out text;
BEGIN
  IF EXISTS (SELECT 1 FROM pl2_poison WHERE id = _line) THEN
    RAISE EXCEPTION 'pl2_system_record_result: simulated failure';
  END IF;
  IF _status NOT IN ('paid', 'failed') THEN
    RAISE EXCEPTION 'bad status';
  END IF;
  IF _status = 'failed' AND (_reason IS NULL OR btrim(_reason) = '') THEN
    RAISE EXCEPTION 'failed needs a reason';
  END IF;
  out := NULL;
  UPDATE payment_lines
     SET stage = CASE WHEN _status = 'paid' THEN 'paid' ELSE 'failed' END,
         fail_reason = _reason,
         bank_txn = _txn
   WHERE id = _line AND stage = 'sent'
  RETURNING _status INTO out;
  INSERT INTO pl2_calls (fn, args, result)
    VALUES ('record_result', jsonb_build_object('line', _line, 'status', _status, 'reason', _reason, 'txn', _txn), out);
  RETURN out;
END $fn$;

-- Mirrors the production function: only 'sent' lines; case-insensitive bank_reference match;
-- NULL when nothing matches; raises when the reference matches more than one sent line.
CREATE FUNCTION pl2_system_record_result_by_reference(_reference text, _status text, _reason text, _txn text)
RETURNS text LANGUAGE plpgsql AS $fn$
DECLARE matches integer := 0; line_id uuid; out text;
BEGIN
  IF nullif(trim(coalesce(_reference, '')), '') IS NULL THEN RETURN NULL; END IF;
  SELECT count(*), min(l.id::text)::uuid INTO matches, line_id
    FROM payment_lines l
   WHERE l.stage = 'sent' AND l.bank_reference IS NOT NULL
     AND upper(l.bank_reference) = upper(trim(_reference));
  IF matches > 1 THEN RAISE EXCEPTION 'Bank reference matches more than one sent payment line.'; END IF;
  INSERT INTO pl2_calls (fn, args, result)
    VALUES ('record_result_by_reference', jsonb_build_object('reference', _reference, 'status', _status, 'reason', _reason, 'txn', _txn), NULL);
  IF matches = 0 OR line_id IS NULL THEN RETURN NULL; END IF;
  out := pl2_system_record_result(line_id, _status, _reason, _txn);
  RETURN out;
END $fn$;
`;

export async function createPortalTestDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(FIXTURE_SCHEMA);
  for (const file of ['018_equity_sftp_batches.sql', '020_equity_portal_batches.sql']) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    for (const statement of splitSqlStatements(sql)) await db.query(statement);
  }
  return db;
}

export async function resetPortalTestDb(db: PGlite): Promise<void> {
  await db.exec(
    `TRUNCATE pl2_calls, pl2_poison, audit_logs, bank_transactions, equity_response_files,
              equity_payment_batches, payment_lines, payment_batches, payments, farmers, users CASCADE`
  );
}

export type SeededPortalFile = {
  /** equity_payment_batches.id */
  equityBatchId: string;
  /** payment_batches.id (the portal batch) */
  portalBatchId: string;
  /** Plaintext outbound name, as stored in equity_payment_batches.filename. */
  filename: string;
  /** Name of the encrypted file that is uploaded (filename + '.pgp'). */
  uploadName: string;
  customerReferences: string[];
  lineIds: string[];
  txIds: string[];
};

let seq = 0;

/**
 * One portal batch with `lines` released payment lines and ONE generated Equity file holding all
 * of them, as buildUgandaPortalBatches leaves things: file 'generated', transactions 'pending'.
 */
export async function seedPortalFile(
  db: PGlite,
  lines: number,
  opts: {
    filename?: string;
    txStatus?: string;
    /**
     * Per-line bank_reference (null = older line without one). A line with a bank_reference is sent
     * with it as the Customer Reference No, like the generator does; others keep the DU... one.
     */
    bankReferences?: Array<string | null>;
    /** Give every line the same farmer (one member with several lines in the batch). */
    sameMember?: boolean;
  } = {}
): Promise<SeededPortalFile> {
  const n = ++seq;
  const portalBatchId = uuidv4();
  await db.query(
    `INSERT INTO payment_batches (id, batch_ref, status, country, currency, released_at, send_error)
     VALUES ($1, $2, 'approved', 'Uganda', 'UGX', now(), NULL)`,
    [portalBatchId, `PB-${n}`]
  );

  const equityBatchId = uuidv4();
  const filename = opts.filename ?? `TMP224_56010646936_MD_17092026_DRAPIUSUG_ALL2026091712${String(n).padStart(4, '0')}.csv`;
  await db.query(
    `INSERT INTO equity_payment_batches
       (id, customer_id, template_id, entity_code, filename, sequence_no, value_date,
        debit_account_no, status, row_count, portal_batch_id)
     VALUES ($1, '56010646936', 'TMP224', 'DRAPIUSUG', $2, $3, '2026-09-17', '1003200930075',
             'generated', $4, $5)`,
    [equityBatchId, filename, n, lines, portalBatchId]
  );

  const lineIds: string[] = [];
  const txIds: string[] = [];
  const customerReferences: string[] = [];
  const memberId = uuidv4();
  for (let i = 0; i < lines; i++) {
    const lineId = uuidv4();
    const bankReference = opts.bankReferences?.[i] ?? null;
    await db.query(
      `INSERT INTO payment_lines (id, batch_id, farmer_id, amount, currency, country, stage, bank_reference)
       VALUES ($1, $2, $3, 10000, 'UGX', 'Uganda', 'payment_approved', $4)`,
      [lineId, portalBatchId, opts.sameMember ? memberId : uuidv4(), bankReference]
    );
    const txId = uuidv4();
    const ref = bankReference ?? `DU20260917120000${String(n * 100 + i).padStart(4, '0')}`;
    await db.query(
      `INSERT INTO bank_transactions
         (id, payment_line_id, amount, currency, recipient_phone, status, batch_id, customer_reference, channel)
       VALUES ($1, $2, 10000, 'UGX', '0751000000', $3, $4, $5, 'sftp_file')`,
      [txId, lineId, opts.txStatus ?? 'pending', equityBatchId, ref]
    );
    lineIds.push(lineId);
    txIds.push(txId);
    customerReferences.push(ref);
  }
  return { equityBatchId, portalBatchId, filename, uploadName: `${filename}.pgp`, customerReferences, lineIds, txIds };
}

/** Same shape, but built from the payments table (no payment_line_id, no portal_batch_id). */
export async function seedPaymentsFile(
  db: PGlite,
  rows: number,
  opts: { filename?: string; txStatus?: string } = {}
): Promise<{ equityBatchId: string; filename: string; uploadName: string; paymentIds: string[]; customerReferences: string[]; txIds: string[] }> {
  const n = ++seq;
  const equityBatchId = uuidv4();
  const filename = opts.filename ?? `TMP224_56010646936_MD_17092026_DRAPIUSUG_ALL2026091713${String(n).padStart(4, '0')}.csv`;
  await db.query(
    `INSERT INTO equity_payment_batches
       (id, customer_id, template_id, entity_code, filename, sequence_no, value_date,
        debit_account_no, status, row_count)
     VALUES ($1, '56010646936', 'TMP224', 'DRAPIUSUG', $2, $3, '2026-09-17', '1003200930075',
             'generated', $4)`,
    [equityBatchId, filename, n, rows]
  );
  const paymentIds: string[] = [];
  const txIds: string[] = [];
  const customerReferences: string[] = [];
  for (let i = 0; i < rows; i++) {
    const paymentId = uuidv4();
    await db.query(`INSERT INTO payments (id, status) VALUES ($1, 'pending')`, [paymentId]);
    const txId = uuidv4();
    const ref = `DU20260917130000${String(n * 100 + i).padStart(4, '0')}`;
    await db.query(
      `INSERT INTO bank_transactions
         (id, payment_id, amount, currency, recipient_phone, status, batch_id, customer_reference, channel)
       VALUES ($1, $2, 10000, 'UGX', '0751000000', $3, $4, $5, 'sftp_file')`,
      [txId, paymentId, opts.txStatus ?? 'pending', equityBatchId, ref]
    );
    paymentIds.push(paymentId);
    txIds.push(txId);
    customerReferences.push(ref);
  }
  return { equityBatchId, filename, uploadName: `${filename}.pgp`, paymentIds, customerReferences, txIds };
}

// ---------------------------------------------------------------------------
// Bank payments (additive: nothing above changes, wallet tests never call these)
// ---------------------------------------------------------------------------

/**
 * Adds what bank batches need on top of the wallet fixture: the columns Lovable added to the
 * portal tables (nullable here so a test can also store NULL or an unknown value), the
 * per-country setting table (bank payments OFF by default, like production), and the REAL
 * migration 021 (payee_bank_accounts, bank_transactions payment_method / payee columns and the
 * wallet-vs-bank CHECK) and the REAL migration 022 (equity_salary_batches).
 */
export async function addBankSchema(db: PGlite): Promise<void> {
  await db.exec(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
    END $$;
    ALTER TABLE payment_batches
      ADD COLUMN payment_method TEXT DEFAULT 'wallet',
      ADD COLUMN payment_rail TEXT;
    ALTER TABLE payment_lines
      ADD COLUMN payment_method TEXT DEFAULT 'wallet',
      ADD COLUMN payment_rail TEXT,
      ADD COLUMN payee_bank_account_id UUID;
    CREATE TABLE bank_release_settings (
      country TEXT PRIMARY KEY,
      bank_payments_enabled BOOLEAN NOT NULL DEFAULT FALSE
    );
  `);
  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, '021_payee_bank_accounts.sql'), 'utf8');
  for (const statement of splitSqlStatements(sql)) {
    if (/^(BEGIN|COMMIT)$/i.test(statement.trim())) continue;
    await db.query(statement);
  }
  // Migration 022 (equity_salary_batches). Its RLS policies call the portal's is_banking() /
  // is_platform(); stand-ins here so the REAL file runs unchanged.
  await db.exec(`
    CREATE FUNCTION is_banking() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
    CREATE FUNCTION is_platform() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
  `);
  const salarySql = fs.readFileSync(path.join(MIGRATIONS_DIR, '022_equity_salary_batches.sql'), 'utf8');
  for (const statement of splitSqlStatements(salarySql)) await db.query(statement);
}

export async function resetBankTestDb(db: PGlite): Promise<void> {
  await resetPortalTestDb(db);
  await db.exec('TRUNCATE bank_release_settings, payee_bank_accounts, equity_salary_batches CASCADE');
}

export async function setBankPaymentsEnabled(db: PGlite, enabled: boolean, country = 'Uganda'): Promise<void> {
  await db.query(
    `INSERT INTO bank_release_settings (country, bank_payments_enabled) VALUES ($1, $2)
     ON CONFLICT (country) DO UPDATE SET bank_payments_enabled = EXCLUDED.bank_payments_enabled`,
    [country, enabled]
  );
}

export type SeededPayee = {
  id: string;
  farmerId: string | null;
  accountNumber: string;
  last4: string;
  holderName: string;
};

let payeeSeq = 0;

/**
 * A payee account with REAL ciphertext (needs BANK_ACCOUNT_ENCRYPTION_KEY in the environment).
 * 'retired' = verified, then retired (an edit); 'retired_unverified' = retired before any verifier.
 */
export async function seedPayeeAccount(
  db: PGlite,
  opts: {
    status?: 'pending' | 'verified' | 'rejected' | 'retired' | 'retired_unverified';
    holderName?: string;
    bankName?: string;
    bankCode?: string | null;
    swiftBic?: string | null;
    currency?: string;
    accountNumber?: string;
    farmerId?: string | null;
  } = {}
): Promise<SeededPayee> {
  const n = ++payeeSeq;
  const id = uuidv4();
  const creator = uuidv4();
  const verifier = uuidv4();
  await db.query('INSERT INTO users (user_id) VALUES ($1), ($2)', [creator, verifier]);
  const accountNumber = opts.accountNumber ?? `0100${String(n).padStart(9, '0')}`;
  const holderName = opts.holderName ?? `Holder Number${n}`;
  const status = opts.status ?? 'verified';
  const farmerId = opts.farmerId === undefined ? uuidv4() : opts.farmerId;
  if (farmerId) {
    await db.query(
      `INSERT INTO farmers (farmer_id, name, phone_number, country) VALUES ($1, $2, $3, 'Uganda')
       ON CONFLICT (farmer_id) DO NOTHING`,
      [farmerId, holderName, `0751${String(n).padStart(6, '0')}`]
    );
  }
  await db.query(
    `INSERT INTO payee_bank_accounts
       (id, farmer_id, holder_name, bank_name, bank_code, swift_bic, country, currency,
        account_number_enc, key_version, account_last4, account_hmac, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, 'UG', $7, $8, 1, $9, $10, 'pending', $11)`,
    [
      id,
      farmerId,
      holderName,
      opts.bankName ?? 'Test Bank',
      opts.bankCode === undefined ? '0401' : opts.bankCode,
      opts.swiftBic === undefined ? null : opts.swiftBic,
      opts.currency ?? 'UGX',
      encryptPayeeValue(accountNumber, id, 'account_number'),
      accountLast4(accountNumber),
      computeAccountHmac(accountNumber),
      creator,
    ]
  );
  if (status === 'verified' || status === 'retired') {
    await db.query(
      `UPDATE payee_bank_accounts SET status = 'verified', verified_by = $2, verified_at = now() WHERE id = $1`,
      [id, verifier]
    );
  } else if (status === 'rejected') {
    await db.query(
      `UPDATE payee_bank_accounts SET status = 'rejected', verified_by = $2, verified_at = now() WHERE id = $1`,
      [id, verifier]
    );
  }
  if (status === 'retired' || status === 'retired_unverified') {
    await db.query(`UPDATE payee_bank_accounts SET status = 'retired', retired_at = now() WHERE id = $1`, [id]);
  }
  return { id, farmerId, accountNumber, last4: accountLast4(accountNumber), holderName };
}

export type SeededBankFile = SeededPortalFile & { payeeIds: string[]; accountNumbers: string[] };

/**
 * One bank portal batch (payment_method 'bank', the given rail and currency) with `lines` lines
 * and ONE generated file holding them, as the bank builder leaves things: file 'generated',
 * transactions 'pending', payment_method 'bank', recipient_phone NULL. bank_reference doubles as
 * the Customer Reference No.
 */
export async function seedBankFile(
  db: PGlite,
  lines: number,
  opts: {
    rail?: string;
    currency?: string;
    txStatus?: string;
    bankReferences?: string[];
    bankCode?: string | null;
    swiftBic?: string | null;
  } = {}
): Promise<SeededBankFile> {
  const n = ++seq;
  const rail = opts.rail ?? 'eft';
  const currency = opts.currency ?? 'UGX';
  const portalBatchId = uuidv4();
  await db.query(
    `INSERT INTO payment_batches (id, batch_ref, status, country, currency, released_at, send_error, payment_method, payment_rail)
     VALUES ($1, $2, 'approved', 'Uganda', $3, now(), NULL, 'bank', $4)`,
    [portalBatchId, `PB-BANK-${n}`, currency, rail]
  );
  const equityBatchId = uuidv4();
  const filename = `TMP224_56010646936_MD_17092026_DRAPIUSUG_ALL2026091714${String(n).padStart(4, '0')}.csv`;
  await db.query(
    `INSERT INTO equity_payment_batches
       (id, customer_id, template_id, entity_code, filename, sequence_no, value_date,
        debit_account_no, status, row_count, portal_batch_id)
     VALUES ($1, '56010646936', 'TMP224', 'DRAPIUSUG', $2, $3, '2026-09-17', '1003200930075',
             'generated', $4, $5)`,
    [equityBatchId, filename, n, lines, portalBatchId]
  );
  const lineIds: string[] = [];
  const txIds: string[] = [];
  const customerReferences: string[] = [];
  const payeeIds: string[] = [];
  const accountNumbers: string[] = [];
  for (let i = 0; i < lines; i++) {
    const payee = await seedPayeeAccount(db, {
      currency,
      bankCode: rail === 'swift' || rail === 'within_bank' ? null : (opts.bankCode ?? '0401'),
      swiftBic: rail === 'swift' ? (opts.swiftBic ?? 'CITITZTZXXX') : null,
    });
    const ref = opts.bankReferences?.[i] ?? `PB-UG-${currency}-20260917-${String(n).padStart(3, '0')}-${String(i + 1).padStart(3, '0')}`;
    const lineId = uuidv4();
    await db.query(
      `INSERT INTO payment_lines
         (id, batch_id, farmer_id, amount, currency, country, stage, bank_reference,
          payment_method, payment_rail, payee_bank_account_id)
       VALUES ($1, $2, $3, 10000, $4, 'Uganda', 'payment_approved', $5, 'bank', $6, $7)`,
      [lineId, portalBatchId, payee.farmerId, currency, ref, rail, payee.id]
    );
    const txId = uuidv4();
    await db.query(
      `INSERT INTO bank_transactions
         (id, payment_line_id, amount, currency, recipient_phone, status, batch_id, customer_reference,
          channel, payment_method, payee_bank_account_id, bank_code, account_last4)
       VALUES ($1, $2, 10000, $3, NULL, $4, $5, $6, 'sftp_file', 'bank', $7, $8, $9)`,
      [
        txId,
        lineId,
        currency,
        opts.txStatus ?? 'pending',
        equityBatchId,
        ref,
        payee.id,
        rail === 'within_bank' ? null : rail === 'swift' ? (opts.swiftBic ?? 'CITITZTZXXX') : (opts.bankCode ?? '0401'),
        payee.last4,
      ]
    );
    lineIds.push(lineId);
    txIds.push(txId);
    customerReferences.push(ref);
    payeeIds.push(payee.id);
    accountNumbers.push(payee.accountNumber);
  }
  return {
    equityBatchId,
    portalBatchId,
    filename,
    uploadName: `${filename}.pgp`,
    customerReferences,
    lineIds,
    txIds,
    payeeIds,
    accountNumbers,
  };
}
