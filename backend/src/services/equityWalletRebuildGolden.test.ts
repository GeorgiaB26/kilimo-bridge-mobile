/**
 * Golden-file regression for WALLET (MW) batches.
 *
 * rebuildBatchFile() must keep producing exactly the same plaintext, file name and hash for
 * wallet batches, whatever is added around it for bank batches. The expected output lives in
 * ./golden/ and was generated from the code BEFORE the bank-batch work (commit 89b615a), so a
 * change to wallet output makes this test fail.
 *
 * Two scenarios, both on an in-process Postgres (PGlite):
 *   1. a portal batch built by the real buildUgandaPortalBatches (some lines with a bank_reference,
 *      some with the legacy generated DU... reference, a name needing CSV quoting);
 *   2. an older payments-table batch (no payment_line_id) written with the real file generator.
 *
 * To regenerate (only when a wallet output change is intended and reviewed):
 *   UPDATE_WALLET_GOLDEN=1 npx tsx --test src/services/equityWalletRebuildGolden.test.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { PGlite } from '@electric-sql/pglite';
import * as openpgp from 'openpgp';
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import {
  buildUgandaPortalBatches,
  generateUgandaBatchFile,
  rebuildBatchFile,
} from './equityBatchService';
import { createPortalTestDb } from './equityPortalTestDb';

const GOLDEN_DIR = path.resolve(__dirname, 'golden');
const NOW = new Date('2026-11-23T09:15:30Z');
/** Different instant so the two scenarios never share a file name. */
const NOW_PAYMENTS = new Date('2026-11-24T07:05:09Z');

let db: PGlite;
let tmpDir: string;
const originalConnect = Pool.prototype.connect;
const originalQuery = Pool.prototype.query;
const savedEnv = { ...process.env };

before(async () => {
  db = await createPortalTestDb();
  (Pool.prototype as unknown as { connect: unknown }).connect = async function () {
    return {
      query: async (text: string, params?: unknown[]) => db.query(text, params),
      release: () => undefined,
    };
  };
  (Pool.prototype as unknown as { query: unknown }).query = async function (
    text: string,
    params?: unknown[]
  ) {
    return db.query(text, params);
  };
  const { publicKey } = await openpgp.generateKey({
    type: 'ecc',
    curve: 'ed25519Legacy',
    userIDs: [{ name: 'Equity Test', email: 'equity@example.test' }],
    format: 'armored',
  });
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'equity-golden-'));
  const keyPath = path.join(tmpDir, 'equity-public.asc');
  fs.writeFileSync(keyPath, publicKey);
  process.env.DATABASE_URL = 'postgres://stub:stub@127.0.0.1:1/stub';
  process.env.EQUITY_SFTP_CUSTOMER_ID = '56010646936';
  process.env.EQUITY_UG_DEBIT_ACCOUNT = '1003200930075';
  process.env.EQUITY_BANK_PUBLIC_KEY_PATH = keyPath;
  process.env.EQUITY_AUTO_SEND_MAX_TOTAL = '1000000000000';
  delete process.env.EQUITY_AUTO_SEND_MAX_PAYMENTS;
  delete process.env.EQUITY_SFTP_FILENAME_MD;
  delete process.env.EQUITY_SFTP_TEMPLATE_ID;
  delete process.env.EQUITY_UG_ENTITY_CODE;
});

after(async () => {
  (Pool.prototype as unknown as { connect: unknown }).connect = originalConnect;
  (Pool.prototype as unknown as { query: unknown }).query = originalQuery;
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  await db.close();
});

type Meta = Record<string, { filename: string; rowCount: number; totalAmount: number; sha256: string }>;

function compareToGolden(
  scenario: string,
  csvName: string,
  actual: {
    plaintext: string;
    filename: string;
    rowCount: number;
    totalAmount: number;
    sha256: string;
  }
): void {
  const csvPath = path.join(GOLDEN_DIR, csvName);
  const metaPath = path.join(GOLDEN_DIR, 'wallet-rebuild.meta.json');
  const meta: Meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : {};
  // Only the deterministic parts: batchId (random) and the PGP ciphertext differ on every run.
  const { plaintext } = actual;
  const rest = {
    filename: actual.filename,
    rowCount: actual.rowCount,
    totalAmount: actual.totalAmount,
    sha256: actual.sha256,
  };

  if (process.env.UPDATE_WALLET_GOLDEN === '1') {
    fs.mkdirSync(GOLDEN_DIR, { recursive: true });
    fs.writeFileSync(csvPath, plaintext);
    meta[scenario] = rest;
    fs.writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
    return;
  }

  assert.ok(fs.existsSync(csvPath), `golden file ${csvName} is missing`);
  assert.equal(plaintext, fs.readFileSync(csvPath, 'utf8'), `${scenario}: plaintext differs from golden`);
  assert.deepEqual(rest, meta[scenario], `${scenario}: file name, counts or hash differ from golden`);
}

test('golden: rebuildBatchFile of a wallet batch built from portal lines is byte-identical', async () => {
  const portalBatchId = uuidv4();
  await db.query(
    `INSERT INTO payment_batches (id, batch_ref, status, country, currency, released_by, released_at)
     VALUES ($1, 'PB-GOLDEN-1', 'approved', 'Uganda', 'UGX', $2, '2026-11-23T08:00:00Z')`,
    [portalBatchId, uuidv4()]
  );
  const members = [
    { name: 'Zuberi Mwesigwa', phone: '0751000001', amount: '10000.00', ref: 'PB-UG-UGX-20261123-001-001' },
    { name: 'Amina Nakato', phone: '0772000002', amount: '25000', ref: null },
    { name: 'Okello, Peter "PJ"', phone: '0751000003', amount: '1500', ref: 'PB-UG-UGX-20261123-001-003' },
    { name: 'Grace Atim', phone: '0701000004', amount: '300000.00', ref: null },
  ];
  for (const [i, m] of members.entries()) {
    const farmerId = uuidv4();
    await db.query(
      `INSERT INTO farmers (farmer_id, name, phone_number, country) VALUES ($1, $2, $3, 'Uganda')`,
      [farmerId, m.name, m.phone]
    );
    await db.query(
      `INSERT INTO payment_lines (id, batch_id, farmer_id, farmer_name, amount, currency, country, stage, bank_reference, created_at)
       VALUES ($1, $2, $3, $4, $5, 'UGX', 'Uganda', 'payment_approved', $6, $7)`,
      [uuidv4(), portalBatchId, farmerId, m.name, m.amount, m.ref, new Date(NOW.getTime() - (10 - i) * 1000)]
    );
  }

  const built = await buildUgandaPortalBatches({ dryRun: false, now: NOW });
  assert.equal(built.status, 'ok');
  if (built.status !== 'ok') return;
  assert.equal(built.batches.length, 1);

  const rebuilt = await rebuildBatchFile(built.batches[0].batchId as string);
  compareToGolden('portal', 'wallet-portal-rebuild.csv', rebuilt);
});

test('golden: rebuildBatchFile of an older payments-table wallet batch is byte-identical', async () => {
  const batchId = uuidv4();
  const settings = {
    customerId: '56010646936',
    templateId: 'TMP224',
    debitAccountNo: '1003200930075',
    entityCode: 'DRAPIUSUG',
    filenameMiddleSegment: 'MD',
  };
  const people = [
    { name: 'Joseph Kato', phone: '0751000011', amount: 5000 },
    { name: 'Rose Namubiru', phone: '0772000012', amount: 42000 },
  ];
  const file = generateUgandaBatchFile(
    settings,
    NOW_PAYMENTS,
    people.map((p, i) => ({
      bankTransactionId: `${batchId}:${i}`,
      beneficiaryName: p.name,
      beneficiaryMobileNo: p.phone,
      amount: p.amount,
    }))
  );
  await db.query(
    `INSERT INTO equity_payment_batches
       (id, customer_id, template_id, entity_code, filename, sequence_no, value_date, debit_account_no,
        status, row_count, outbound_sha256, generated_at)
     VALUES ($1, $2, $3, $4, $5, 1, '2026-11-24', $6, 'generated', $7, $8, $9)`,
    [
      batchId,
      settings.customerId,
      settings.templateId,
      settings.entityCode,
      file.filename,
      settings.debitAccountNo,
      people.length,
      file.sha256,
      NOW_PAYMENTS,
    ]
  );
  for (const [i, p] of people.entries()) {
    const farmerId = uuidv4();
    const paymentId = uuidv4();
    await db.query(
      `INSERT INTO farmers (farmer_id, name, phone_number, country) VALUES ($1, $2, $3, 'Uganda')`,
      [farmerId, p.name, p.phone]
    );
    await db.query(`INSERT INTO payments (id, status) VALUES ($1, 'pending')`, [paymentId]);
    await db.query(
      `INSERT INTO bank_transactions
         (payment_id, farmer_id, amount, currency, recipient_phone, status, batch_id, customer_reference, channel)
       VALUES ($1, $2, $3, 'UGX', $4, 'pending', $5, $6, 'sftp_file')`,
      [paymentId, farmerId, p.amount, p.phone, batchId, file.customerReferences[i]]
    );
  }

  const rebuilt = await rebuildBatchFile(batchId);
  compareToGolden('payments', 'wallet-payments-rebuild.csv', rebuilt);
});
