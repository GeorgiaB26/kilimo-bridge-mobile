/**
 * UAT ONLY: set the BANK destination (method 'bank', a rail and a verified payee bank account) on
 * ONE payment line, using the existing database function public.pl2_system_set_destination.
 * Run from backend/:
 *
 *   npx tsx scripts/set-payment-line-destination.ts --line <lineId> --account <accountId> --rail <rail>             # dry run
 *   npx tsx scripts/set-payment-line-destination.ts --line <lineId> --account <accountId> --rail <rail> --confirm   # writes
 *   ... --i-know-this-is-uat                                                                                        # NODE_ENV=production
 *
 * Rails: within_bank, eft, rtgs, swift (the same four the planner, the function and the table accept).
 *
 * The database function does the final enforcement and the write (and its audit entry). This script
 * only adds friendlier checks in front of it, and each check is the same as or stricter than the
 * function, never looser. Nothing here writes to payment_lines or payee_bank_accounts directly.
 *
 *   pl2_system_set_destination(_line uuid, _method text, _rail text, _account uuid) RETURNS void
 *     - the line must exist
 *     - the stage must be ready, project_approved or centre_signed, so the destination has to be set
 *       BEFORE payment approval
 *     - the line must not be on hold (hold_kind NULL)
 *     - method 'bank' needs a rail from the four above and an account that exists, is 'verified',
 *       belongs to the line's farmer and has the same currency as the line (no conversion)
 *
 * Extra checks here (not in the function): the rail must suit the account. swift needs a BIC on the
 * account; eft and rtgs need a bank code; within_bank needs neither.
 *
 * Rules:
 *   - Dry run by default. Nothing is written without --confirm.
 *   - Refuses to run when NODE_ENV is "production" unless --i-know-this-is-uat is passed.
 *   - The account number is never selected, decrypted or printed. Only the last 4 digits (already
 *     stored for display) are shown, masked.
 *   - After a --confirm write the line is read again and its new method, rail, account id and stage
 *     are printed.
 *
 * Needs DATABASE_URL. Note: UAT and production share one Supabase database.
 */
import { config as loadEnv } from 'dotenv';
import path from 'path';
import { closeDatabase, query as dbQuery } from '../src/db/database';
import { BANK_RAILS, isBankRail, type BankRail } from '../src/services/equityBankPlanner';
import { maskAccountNumber } from '../src/services/equityNonWalletRows';
import { UUID_SHAPE } from '../src/services/payeeBankAccountValidation';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Stages in which pl2_system_set_destination accepts a destination. Anything later is refused. */
export const DESTINATION_SETTABLE_STAGES = ['ready', 'project_approved', 'centre_signed'] as const;

// ---------------------------------------------------------------------------
// Pure helpers (unit tested)
// ---------------------------------------------------------------------------

export class DestinationRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DestinationRefusal';
  }
}

export type DestinationArgs = {
  confirm: boolean;
  acknowledgeUat: boolean;
  lineId: string;
  accountId: string;
  rail: BankRail;
};

/** The stored last 4 digits, masked. The full number is never read, so the length is not known. */
export function maskLast4(last4: string): string {
  return `****${last4}`;
}

/** Mask any long digit run (a possible account number) in free text. UUID segments are left alone. */
export function scrubText(text: string): string {
  return text.replace(/(?<![0-9a-fA-F-])\d{9,}(?![0-9a-fA-F-])/g, (m) => maskAccountNumber(m));
}

export function parseDestinationArgs(argv: readonly string[]): DestinationArgs {
  let confirm = false;
  let dryRun = false;
  let acknowledgeUat = false;
  let lineId: string | undefined;
  let accountId: string | undefined;
  let rail: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);

    if (flag === '--confirm') confirm = true;
    else if (flag === '--dry-run') dryRun = true;
    else if (flag === '--i-know-this-is-uat') acknowledgeUat = true;
    else if (flag === '--line' || flag === '--account' || flag === '--rail') {
      const next = argv[i + 1];
      const value = (inline ?? next)?.trim();
      if (value === undefined || value === '' || value.startsWith('--')) {
        throw new DestinationRefusal(`${flag} needs a value`);
      }
      if (inline === undefined) i += 1;
      if (flag === '--rail') {
        rail = value;
      } else {
        if (!UUID_SHAPE.test(value)) {
          throw new DestinationRefusal(
            `${flag} must be a valid ${flag === '--line' ? 'payment line' : 'payee bank account'} id (UUID)`
          );
        }
        if (flag === '--line') lineId = value;
        else accountId = value;
      }
    } else {
      throw new DestinationRefusal(`Unknown option ${flag}`);
    }
  }

  if (confirm && dryRun) throw new DestinationRefusal('Use either --confirm or --dry-run, not both');
  if (!lineId) throw new DestinationRefusal('--line <paymentLineId> is required');
  if (!accountId) throw new DestinationRefusal('--account <payeeBankAccountId> is required');
  if (!rail) throw new DestinationRefusal(`--rail is required (${BANK_RAILS.join(' | ')})`);
  if (!isBankRail(rail)) {
    throw new DestinationRefusal(`--rail must be one of ${BANK_RAILS.join(', ')} (got "${scrubText(rail)}")`);
  }
  return { confirm, acknowledgeUat, lineId, accountId, rail };
}

/** Throws unless the run is allowed: NODE_ENV is not production, or --i-know-this-is-uat is given. */
export function assertUatRunAllowed(
  env: Record<string, string | undefined>,
  args: Pick<DestinationArgs, 'acknowledgeUat'>
): void {
  const isProduction = (env.NODE_ENV ?? '').trim().toLowerCase() === 'production';
  if (isProduction && !args.acknowledgeUat) {
    throw new DestinationRefusal(
      'Refusing to run: NODE_ENV is "production". This script is for UAT only. ' +
        'If this really is the UAT service, pass --i-know-this-is-uat.'
    );
  }
}

// ---------------------------------------------------------------------------
// Runner (dependencies injected so it can be tested without a database)
// ---------------------------------------------------------------------------

export type LineRow = {
  id: string;
  farmer_id: string | null;
  farmer_name: string | null;
  currency: string;
  amount: string | number;
  stage: string;
  hold_kind: string | null;
  payment_method: string | null;
  payment_rail: string | null;
  payee_bank_account_id: string | null;
};

/** Non-secret account columns only: no number, no ciphertext, no HMAC. */
export type AccountRow = {
  id: string;
  farmer_id: string | null;
  status: string;
  currency: string;
  bank_code: string | null;
  swift_bic: string | null;
  account_last4: string;
};

export type DestinationDeps = {
  findLine(lineId: string): Promise<LineRow | null>;
  findAccount(accountId: string): Promise<AccountRow | null>;
  /** SELECT public.pl2_system_set_destination($1, $2, $3, $4). Throws what the database raises. */
  setDestination(lineId: string, method: 'bank', rail: BankRail, accountId: string): Promise<void>;
  log(line: string): void;
};

const same = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

const show = (v: string | null | undefined): string => (v === null || v === undefined || v === '' ? '(none)' : v);

/** Rail-versus-account check. Returns a refusal message, or null when the account suits the rail. */
export function railAccountProblem(rail: BankRail, account: Pick<AccountRow, 'bank_code' | 'swift_bic'>): string | null {
  const hasBic = !!account.swift_bic && account.swift_bic.trim() !== '';
  const hasCode = !!account.bank_code && account.bank_code.trim() !== '';
  if (rail === 'swift' && !hasBic) {
    return 'Rail swift needs an account with a BIC (swift_bic), and this account has none.';
  }
  if ((rail === 'eft' || rail === 'rtgs') && !hasCode) {
    return `Rail ${rail} needs an account with a bank/branch code (bank_code), and this account has none.`;
  }
  return null;
}

export async function runSetDestination(
  args: DestinationArgs,
  deps: DestinationDeps
): Promise<{ ok: boolean; changed: boolean }> {
  deps.log(args.confirm ? 'MODE: CONFIRM (writing)' : 'MODE: DRY RUN (nothing is written; pass --confirm to write)');

  // 1. The line exists.
  const line = await deps.findLine(args.lineId);
  if (!line) throw new DestinationRefusal(`Payment line ${args.lineId} does not exist. Nothing was written.`);
  deps.log(
    `Line ${line.id}: stage ${line.stage}, currency ${line.currency}, amount ${String(line.amount)}, ` +
      `payee ${show(line.farmer_name)}`
  );

  // 2. The stage allows a destination, and the line is not on hold.
  if (!(DESTINATION_SETTABLE_STAGES as readonly string[]).includes(line.stage)) {
    throw new DestinationRefusal(
      `Line is at stage "${line.stage}". A destination can only be set at stage ` +
        `${DESTINATION_SETTABLE_STAGES.join(', ')} (before payment approval). Nothing was written.`
    );
  }
  if (line.hold_kind !== null && line.hold_kind !== undefined) {
    throw new DestinationRefusal(
      `Line is on hold (${line.hold_kind}). The destination cannot be set until the hold is released. Nothing was written.`
    );
  }

  // 3. The account exists, is verified and belongs to the same payee as the line.
  const account = await deps.findAccount(args.accountId);
  if (!account) throw new DestinationRefusal(`Bank account ${args.accountId} does not exist. Nothing was written.`);
  if (account.status !== 'verified') {
    throw new DestinationRefusal(
      `Bank account ${account.id} is "${account.status}", not "verified". Nothing was written.`
    );
  }
  if (!same(account.farmer_id, line.farmer_id)) {
    throw new DestinationRefusal(
      `Bank account ${account.id} belongs to a different payee than the line ` +
        `(account farmer ${show(account.farmer_id)}, line farmer ${show(line.farmer_id)}). Nothing was written.`
    );
  }

  // 4. Currency matches (exact, as the function compares it: no conversion).
  if (account.currency !== line.currency) {
    throw new DestinationRefusal(
      `Currency mismatch: the line is ${line.currency} and the account is ${account.currency}. Nothing was written.`
    );
  }

  // 5. The rail suits the account.
  const problem = railAccountProblem(args.rail, account);
  if (problem) throw new DestinationRefusal(`${problem} Nothing was written.`);

  // 6. What would change.
  const before = `method ${show(line.payment_method)}, rail ${show(line.payment_rail)}, account ${show(line.payee_bank_account_id)}`;
  const after = `method bank, rail ${args.rail}, account ${account.id} (${maskLast4(account.account_last4)})`;
  deps.log(`Change: ${before}  ->  ${after}`);

  const unchanged =
    line.payment_method === 'bank' &&
    line.payment_rail === args.rail &&
    same(line.payee_bank_account_id, account.id);
  if (unchanged) {
    deps.log('Already set to exactly this destination. Nothing to change.');
    return { ok: true, changed: false };
  }
  if (!args.confirm) {
    deps.log('Dry run: no change made.');
    return { ok: true, changed: false };
  }

  try {
    await deps.setDestination(line.id, 'bank', args.rail, account.id);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new DestinationRefusal(`The database refused the change: ${scrubText(message)}`);
  }

  const after2 = await deps.findLine(line.id);
  if (!after2) throw new DestinationRefusal(`Line ${line.id} could not be read back after the write.`);
  deps.log(
    `Now: method ${show(after2.payment_method)}, rail ${show(after2.payment_rail)}, ` +
      `account ${show(after2.payee_bank_account_id)}, stage ${after2.stage}`
  );
  const ok =
    after2.payment_method === 'bank' &&
    after2.payment_rail === args.rail &&
    same(after2.payee_bank_account_id, account.id);
  if (!ok) deps.log('WARNING: the line does not show the destination that was requested.');
  return { ok, changed: true };
}

// ---------------------------------------------------------------------------
// Real dependencies (two read-only SELECTs; the database function does the write)
// ---------------------------------------------------------------------------

export const realDeps: DestinationDeps = {
  async findLine(lineId) {
    const rows = await dbQuery<LineRow>(
      `SELECT id, farmer_id, farmer_name, currency, amount, stage, hold_kind,
              payment_method, payment_rail, payee_bank_account_id
         FROM payment_lines WHERE id = $1::uuid`,
      [lineId]
    );
    return rows[0] ?? null;
  },
  async findAccount(accountId) {
    const rows = await dbQuery<AccountRow>(
      `SELECT id, farmer_id, status, currency, bank_code, swift_bic, account_last4
         FROM payee_bank_accounts WHERE id = $1::uuid`,
      [accountId]
    );
    return rows[0] ?? null;
  },
  async setDestination(lineId, method, rail, accountId) {
    await dbQuery('SELECT public.pl2_system_set_destination($1::uuid, $2::text, $3::text, $4::uuid)', [
      lineId,
      method,
      rail,
      accountId,
    ]);
  },
  log: (line) => console.log(line),
};

async function main(): Promise<void> {
  loadEnv({ path: path.resolve(process.cwd(), '.env') });
  const args = parseDestinationArgs(process.argv.slice(2));
  assertUatRunAllowed(process.env, args);
  const result = await runSetDestination(args, realDeps);
  if (!result.ok) process.exitCode = 1;
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error(
        err instanceof DestinationRefusal
          ? err.message
          : `Failed: ${scrubText(err instanceof Error ? err.message : String(err))}`
      );
      process.exitCode = 1;
    })
    .finally(() => closeDatabase());
}
