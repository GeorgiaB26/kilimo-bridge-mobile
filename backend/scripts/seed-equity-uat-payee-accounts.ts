/**
 * UAT ONLY: seed Equity's bank-supplied UAT beneficiary accounts as payee bank accounts, then verify
 * them. Run from backend/:
 *
 *   npx tsx scripts/seed-equity-uat-payee-accounts.ts                       # dry run (default)
 *   npx tsx scripts/seed-equity-uat-payee-accounts.ts --confirm             # writes
 *   npx tsx scripts/seed-equity-uat-payee-accounts.ts --confirm --creator <userId> --verifier <userId>
 *   npx tsx scripts/seed-equity-uat-payee-accounts.ts --confirm --farmer <farmerId>   # one named farmer
 *   npx tsx scripts/seed-equity-uat-payee-accounts.ts --confirm --i-know-this-is-uat   # NODE_ENV=production
 *
 * THREE accounts are seeded, not four. EFT and RTGS use the same account (9030016855536, Stanbic
 * Bank Uganda, bank code 0401) because the rail is chosen per payment line and is NOT stored on
 * the account. The table has no rail column, and its unique index allows one live row per account
 * number, so a second row for the same number would be refused.
 *
 * Rules:
 *   - Dry run by default. Nothing is written without --confirm.
 *   - Refuses to run when NODE_ENV is "production" unless --i-know-this-is-uat is passed.
 *   - Creating and verifying go through createPayeeBankAccount and verifyPayeeBankAccount only, so
 *     encryption, immutability, auditing and the four-eyes rule all apply. No SQL is written
 *     around them. The only SQL here is read-only: picking users and looking up farmers.
 *   - The creator and the verifier must be two different, active users. Pass --creator and
 *     --verifier, or the script picks them (non-farmer, non-agent roles) and says which.
 *   - Payees are existing farmers whose name starts with TEST. If there are none, the script stops
 *     and does not create farmer records.
 *   - --farmer <farmerId> (or --farmer=<farmerId>) skips the TEST farmer search. The farmer is looked
 *     up by id (read-only), and ALL THREE accounts are attached to that one farmer. If the id does
 *     not exist, the script stops and writes nothing. This is the way to use the demo farmer
 *     John Doe: pass his farmer id. The run header prints the farmer's name and id.
 *   - Idempotent: an identical verified account on the payee is skipped. An identical account that
 *     is still pending is verified rather than created again.
 *   - Account numbers are masked to the last 4 digits in every line of output.
 *
 * Needs DATABASE_URL and BANK_ACCOUNT_ENCRYPTION_KEY (the key is only needed with --confirm).
 * Note: UAT and production share one Supabase database, so --confirm writes to that database.
 */
import { config as loadEnv } from 'dotenv';
import path from 'path';
import { closeDatabase, query as dbQuery } from '../src/db/database';
import {
  createPayeeBankAccount,
  listPayeeBankAccounts,
  PayeeBankAccountError,
  verifyPayeeBankAccount,
  type PayeeActor,
  type PayeeBankAccountPublic,
} from '../src/services/payeeBankAccountService';
import { maskAccountNumber } from '../src/services/equityNonWalletRows';
import { UUID_SHAPE } from '../src/services/payeeBankAccountValidation';

// ---------------------------------------------------------------------------
// The accounts
// ---------------------------------------------------------------------------

export type SeedAccount = {
  /** Display label only. Never stored: the rail is chosen per payment line. */
  rail: string;
  accountNumber: string;
  holderName: string;
  bankName: string;
  bankCode?: string;
  branch?: string;
  swiftBic?: string;
  country: string;
  currency: string;
};

export const SEED_ACCOUNTS: readonly SeedAccount[] = [
  {
    rail: 'within_bank',
    accountNumber: '1004202892580',
    holderName: 'JONISA BAKERS LIMITED',
    bankName: 'Equity Bank Uganda',
    country: 'UG',
    currency: 'UGX',
  },
  {
    // One account for both rails: the rail is set on the payment line.
    rail: 'eft+rtgs',
    accountNumber: '9030016855536',
    holderName: 'AUTOMATION BOT',
    bankName: 'Stanbic Bank Uganda',
    bankCode: '0401',
    branch: 'IBC BRANCH',
    country: 'UG',
    currency: 'UGX',
  },
  {
    rail: 'swift',
    accountNumber: '3454353453453',
    holderName: 'Franco Luambo',
    bankName: 'Citibank Tanzania',
    swiftBic: 'CITITZTZXXX',
    country: 'TZ',
    currency: 'USD',
  },
];

// ---------------------------------------------------------------------------
// Pure helpers (unit tested)
// ---------------------------------------------------------------------------

export class SeedRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SeedRefusal';
  }
}

export type SeedArgs = {
  confirm: boolean;
  acknowledgeUat: boolean;
  creator?: string;
  verifier?: string;
  /** When set, all accounts go to this one farmer and the TEST farmer search is skipped. */
  farmer?: string;
};

/** Mask to the last 4 characters. Used for every account number that is printed or logged. */
export function maskAccount(value: string): string {
  return maskAccountNumber(value);
}

/** Replace any full seed account number inside free text with its masked form. */
export function scrubText(text: string): string {
  let out = text;
  for (const a of SEED_ACCOUNTS) out = out.split(a.accountNumber).join(maskAccount(a.accountNumber));
  return out;
}

export function parseSeedArgs(argv: readonly string[]): SeedArgs {
  const args: SeedArgs = { confirm: false, acknowledgeUat: false };
  let dryRun = false;

  const takeValue = (flag: string, inline: string | undefined, next: string | undefined): [string, boolean] => {
    const noun = flag === '--farmer' ? 'farmer id' : 'user id';
    const value = inline ?? next;
    if (value === undefined || value.startsWith('--') || value.trim() === '') {
      throw new SeedRefusal(`${flag} needs a ${noun}`);
    }
    if (!UUID_SHAPE.test(value.trim())) throw new SeedRefusal(`${flag} must be a valid ${noun} (UUID)`);
    return [value.trim(), inline === undefined];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);

    if (flag === '--confirm') args.confirm = true;
    else if (flag === '--dry-run') dryRun = true;
    else if (flag === '--i-know-this-is-uat') args.acknowledgeUat = true;
    else if (flag === '--creator' || flag === '--verifier' || flag === '--farmer') {
      const [value, usedNext] = takeValue(flag, inline, argv[i + 1]);
      if (flag === '--creator') args.creator = value;
      else if (flag === '--verifier') args.verifier = value;
      else args.farmer = value;
      if (usedNext) i += 1;
    } else {
      throw new SeedRefusal(`Unknown option ${flag}`);
    }
  }

  if (args.confirm && dryRun) throw new SeedRefusal('Use either --confirm or --dry-run, not both');
  if (args.creator && args.verifier && args.creator.toLowerCase() === args.verifier.toLowerCase()) {
    throw new SeedRefusal('--creator and --verifier must be different users (four-eyes rule)');
  }
  return args;
}

/** Throws unless the run is allowed: NODE_ENV is not production, or --i-know-this-is-uat is given. */
export function assertUatRunAllowed(env: Record<string, string | undefined>, args: SeedArgs): void {
  const isProduction = (env.NODE_ENV ?? '').trim().toLowerCase() === 'production';
  if (isProduction && !args.acknowledgeUat) {
    throw new SeedRefusal(
      'Refusing to run: NODE_ENV is "production". This script is for UAT only. ' +
        'If this really is the UAT service, pass --i-know-this-is-uat.'
    );
  }
}

/** Identical means the same public fields. Full number, BIC, branch and country are not exposed by the service. */
export function isIdenticalAccount(existing: PayeeBankAccountPublic, wanted: SeedAccount): boolean {
  return (
    existing.holder_name === wanted.holderName &&
    existing.bank_name === wanted.bankName &&
    (existing.bank_code ?? null) === (wanted.bankCode ?? null) &&
    existing.account_last4 === wanted.accountNumber.slice(-4) &&
    existing.currency === wanted.currency
  );
}

// ---------------------------------------------------------------------------
// Runner (dependencies injected so it can be tested without a database)
// ---------------------------------------------------------------------------

export type SeedUser = { userId: string; role: string };
export type SeedFarmer = { farmerId: string; name: string };

export type SeedDeps = {
  /** Active users by id (explicit --creator/--verifier). */
  findActiveUsers(ids: string[]): Promise<SeedUser[]>;
  /** Candidate active users to pick from, in a stable order. */
  listPickableUsers(): Promise<SeedUser[]>;
  listTestFarmers(): Promise<SeedFarmer[]>;
  /** One farmer by id (explicit --farmer), or null if there is no such farmer. */
  findFarmer(farmerId: string): Promise<SeedFarmer | null>;
  listAccounts(actor: PayeeActor, farmerId: string): Promise<PayeeBankAccountPublic[]>;
  createAccount(actor: PayeeActor, input: Record<string, unknown>): Promise<PayeeBankAccountPublic>;
  verifyAccount(actor: PayeeActor, accountId: string): Promise<PayeeBankAccountPublic>;
  log(line: string): void;
};

export type SeedRow = {
  rail: string;
  maskedAccount: string;
  payeeName: string;
  accountId: string;
  status: string;
  ok: boolean;
};

const toActor = (u: SeedUser): PayeeActor => ({ userId: u.userId, role: u.role });

function describeFailure(err: unknown): string {
  if (err instanceof PayeeBankAccountError) return `FAILED ${err.code}: ${scrubText(err.message)}`;
  const message = err instanceof Error ? err.message : String(err);
  return `FAILED: ${scrubText(message)}`;
}

async function resolveUsers(
  args: SeedArgs,
  deps: SeedDeps
): Promise<{ creator: SeedUser; verifier: SeedUser }> {
  const wantedIds = [args.creator, args.verifier].filter((v): v is string => !!v);
  const found = wantedIds.length ? await deps.findActiveUsers(wantedIds) : [];
  const byId = (id: string): SeedUser | undefined =>
    found.find((u) => u.userId.toLowerCase() === id.toLowerCase());

  let creator: SeedUser | undefined;
  let verifier: SeedUser | undefined;
  if (args.creator) {
    creator = byId(args.creator);
    if (!creator) throw new SeedRefusal(`--creator ${args.creator} is not an existing active user`);
  }
  if (args.verifier) {
    verifier = byId(args.verifier);
    if (!verifier) throw new SeedRefusal(`--verifier ${args.verifier} is not an existing active user`);
  }

  if (!creator || !verifier) {
    const pool = await deps.listPickableUsers();
    const same = (a: SeedUser, b?: SeedUser): boolean =>
      !!b && a.userId.toLowerCase() === b.userId.toLowerCase();
    if (!creator) creator = pool.find((u) => !same(u, verifier));
    if (!verifier) verifier = pool.find((u) => !same(u, creator));
    if (!creator || !verifier) {
      throw new SeedRefusal(
        'Need two distinct active users (one to create, one to verify) but fewer than two were found. ' +
          'Create a second user, or pass --creator and --verifier.'
      );
    }
    deps.log(
      `Picked users: creator ${creator.userId} (${creator.role}), verifier ${verifier.userId} (${verifier.role})`
    );
  }

  if (creator.userId.toLowerCase() === verifier.userId.toLowerCase()) {
    throw new SeedRefusal('Creator and verifier must be different users (four-eyes rule)');
  }
  return { creator, verifier };
}

export async function runSeed(args: SeedArgs, deps: SeedDeps): Promise<{ ok: boolean; rows: SeedRow[] }> {
  deps.log(args.confirm ? 'MODE: CONFIRM (writing)' : 'MODE: DRY RUN (nothing is written; pass --confirm to write)');

  const { creator, verifier } = await resolveUsers(args, deps);

  let farmers: SeedFarmer[];
  if (args.farmer) {
    const farmer = await deps.findFarmer(args.farmer);
    if (!farmer) {
      throw new SeedRefusal(`--farmer ${args.farmer} does not match any farmer. Nothing was written.`);
    }
    farmers = [farmer];
    deps.log(`Using farmer: ${farmer.name} (${farmer.farmerId}); all three accounts attach to this farmer`);
  } else {
    farmers = await deps.listTestFarmers();
    if (farmers.length === 0) {
      throw new SeedRefusal(
        'No TEST farmers found (no farmer name starts with TEST). Nothing was written, and no farmer ' +
          'records are invented. Create or import TEST farmers first.'
      );
    }
    deps.log(`TEST farmers available: ${farmers.length}; accounts are spread across them in name order`);
  }

  const rows: SeedRow[] = [];
  for (const [index, account] of SEED_ACCOUNTS.entries()) {
    const farmer = farmers[index % farmers.length];
    const row: SeedRow = {
      rail: account.rail,
      maskedAccount: maskAccount(account.accountNumber),
      payeeName: farmer.name,
      accountId: '-',
      status: '',
      ok: true,
    };
    try {
      const existing = (await deps.listAccounts(toActor(creator), farmer.farmerId)).filter((e) =>
        isIdenticalAccount(e, account)
      );
      const verified = existing.find((e) => e.status === 'verified');
      const pending = existing.find((e) => e.status === 'pending');

      if (verified) {
        row.accountId = verified.id;
        row.status = args.confirm ? 'skipped (already verified)' : 'would skip (already verified)';
      } else if (!args.confirm) {
        row.accountId = pending?.id ?? '-';
        row.status = pending ? 'would verify (existing pending)' : 'would create and verify';
      } else {
        let target = pending;
        let created = false;
        if (!target) {
          target = await deps.createAccount(toActor(creator), {
            farmerId: farmer.farmerId,
            holderName: account.holderName,
            bankName: account.bankName,
            accountNumber: account.accountNumber,
            bankCode: account.bankCode ?? null,
            branch: account.branch ?? null,
            swiftBic: account.swiftBic ?? null,
            country: account.country,
            currency: account.currency,
          });
          created = true;
        }
        row.accountId = target.id;
        try {
          const done = await deps.verifyAccount(toActor(verifier), target.id);
          row.status = created ? 'created and verified' : 'verified (was pending)';
          row.accountId = done.id;
        } catch (err) {
          row.ok = false;
          row.status = `${created ? 'created, NOT verified' : 'NOT verified'} - ${describeFailure(err)}`;
        }
      }
    } catch (err) {
      row.ok = false;
      row.status = describeFailure(err);
    }
    rows.push(row);
  }

  printTable(rows, deps.log);
  return { ok: rows.every((r) => r.ok), rows };
}

export function printTable(rows: readonly SeedRow[], log: (line: string) => void): void {
  const head = ['rail', 'account', 'payee name', 'account id', 'status'];
  const body = rows.map((r) => [r.rail, r.maskedAccount, r.payeeName, r.accountId, r.status]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
  const fmt = (cells: string[]): string => cells.map((c, i) => c.padEnd(widths[i])).join(' | ');
  log('');
  log(fmt(head));
  log(widths.map((w) => '-'.repeat(w)).join('-+-'));
  for (const b of body) log(fmt(b));
}

// ---------------------------------------------------------------------------
// Real dependencies (read-only SQL for users and farmers; the service does all writes)
// ---------------------------------------------------------------------------

/** Roles that may act as creator/verifier when the script picks users itself. */
const PICKABLE_ROLES = ['banking_admin', 'platform_admin', 'super_admin', 'admin', 'banking_agent'];

export const realDeps: SeedDeps = {
  async findActiveUsers(ids) {
    const rows = await dbQuery<{ user_id: string; role: string }>(
      `SELECT user_id, role::text AS role FROM users WHERE status = 'active' AND user_id = ANY($1::uuid[])`,
      [ids]
    );
    return rows.map((r) => ({ userId: r.user_id, role: r.role }));
  },
  async listPickableUsers() {
    const rows = await dbQuery<{ user_id: string; role: string }>(
      `SELECT user_id, role::text AS role FROM users
        WHERE status = 'active' AND role::text = ANY($1::text[])
        ORDER BY created_at, user_id
        LIMIT 20`,
      [PICKABLE_ROLES]
    );
    return rows.map((r) => ({ userId: r.user_id, role: r.role }));
  },
  async listTestFarmers() {
    const rows = await dbQuery<{ farmer_id: string; name: string }>(
      `SELECT farmer_id, name FROM farmers WHERE starts_with(name, 'TEST') ORDER BY name, farmer_id LIMIT 20`
    );
    return rows.map((r) => ({ farmerId: r.farmer_id, name: r.name }));
  },
  async findFarmer(farmerId) {
    const rows = await dbQuery<{ farmer_id: string; name: string }>(
      `SELECT farmer_id, name FROM farmers WHERE farmer_id = $1::uuid`,
      [farmerId]
    );
    return rows[0] ? { farmerId: rows[0].farmer_id, name: rows[0].name } : null;
  },
  listAccounts: (actor, farmerId) => listPayeeBankAccounts(actor, { farmerId }),
  createAccount: (actor, input) => createPayeeBankAccount(actor, input),
  verifyAccount: (actor, accountId) => verifyPayeeBankAccount(actor, accountId),
  log: (line) => console.log(line),
};

async function main(): Promise<void> {
  loadEnv({ path: path.resolve(process.cwd(), '.env') });
  const args = parseSeedArgs(process.argv.slice(2));
  assertUatRunAllowed(process.env, args);
  const result = await runSeed(args, realDeps);
  if (!result.ok) process.exitCode = 1;
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error(
        err instanceof SeedRefusal
          ? err.message
          : `Failed: ${scrubText(err instanceof Error ? err.message : String(err))}`
      );
      process.exitCode = 1;
    })
    .finally(() => closeDatabase());
}
