import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { Pool } from 'pg';
import { FARMER_RESPONSE_HIDDEN_COLUMNS, stripFarmerSecrets } from './farmerResponse';

process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test';

const FARMER_ROW = {
  farmer_id: '11111111-1111-4111-8111-111111111111',
  name: 'Jane Farmer',
  phone_number: '+256700000001',
  district: 'Kampala',
  sub_county: 'Central',
  country: 'Uganda',
  status: 'verified',
  picture_url: null,
  pending_picture_url: null,
  bank_account_encrypted: 'enc:aa:bb:cc',
  membership_group_name: 'Coop',
};

beforeEach(() => {
  mock.method(Pool.prototype, 'query', async (text: unknown) => {
    const sql = String(text);
    if (/SELECT f\.\*/.test(sql)) return { rows: [{ ...FARMER_ROW }] };
    return { rows: [] };
  });
});

afterEach(() => {
  mock.restoreAll();
});

test('stripFarmerSecrets removes the hidden columns and does not mutate the input', () => {
  const input = { ...FARMER_ROW };
  const out = stripFarmerSecrets(input);
  for (const column of FARMER_RESPONSE_HIDDEN_COLUMNS) assert.ok(!(column in out));
  assert.equal(out.name, 'Jane Farmer');
  assert.equal(input.bank_account_encrypted, 'enc:aa:bb:cc');
});

test('listFarmers (f.*) never returns bank_account_encrypted', async () => {
  const { listFarmers } = await import('./farmerService');
  const rows = await listFarmers({ scope: { kind: 'unrestricted' }, limit: 10 });
  assert.equal(rows.length, 1);
  assert.ok(!('bank_account_encrypted' in rows[0]));
  assert.equal(rows[0].name, 'Jane Farmer');
});

test('getFarmerById (f.*) never returns bank_account_encrypted', async () => {
  const { getFarmerById } = await import('./farmerService');
  const farmer = await getFarmerById(FARMER_ROW.farmer_id);
  assert.ok(farmer);
  assert.ok(!('bank_account_encrypted' in farmer));
  assert.equal((farmer as { name: string }).name, 'Jane Farmer');
});

test('getFarmerByPhone (f.*) never returns bank_account_encrypted', async () => {
  const { getFarmerByPhone } = await import('./farmerService');
  const farmer = await getFarmerByPhone('+256700000001');
  assert.ok(farmer);
  assert.ok(!('bank_account_encrypted' in farmer));
});

test('farmer portal dashboard never returns bank_account_encrypted', async () => {
  const { getFarmerDashboard } = await import('./farmerPortalService');
  const data = await getFarmerDashboard(FARMER_ROW.farmer_id);
  assert.ok(data);
  assert.ok(!JSON.stringify(data).includes('bank_account_encrypted'));
  assert.ok(!JSON.stringify(data).includes('enc:aa:bb:cc'));
});
