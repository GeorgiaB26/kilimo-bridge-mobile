/**
 * Equity UAT: fetch a NON-response file (for example the UAT pack: CSV layout, purpose-code
 * workbook, ACK/NACK/PSR examples) that Equity left in the SFTP INBOUND folder.
 *
 * READ-ONLY on the server. The script can list the inbound folder and download one file that is in
 * that listing. It can never write, delete, move or rename anything remotely: after login it only
 * keeps a handle that exposes list(), get() and end(). It touches no database table.
 *
 * RUNBOOK (run from backend/ in a Render shell on the Equity UAT service):
 *   1. Turn the scheduler jobs off, because Equity allows ONE SFTP login at a time:
 *        EQUITY_AUTO_SEND_ENABLED=false and EQUITY_RESPONSE_POLL_ENABLED=false
 *   2. Restart the service so the running scheduler stops using the login.
 *   3. List the inbound folder (names, sizes, modified times; nothing else is printed):
 *        npx tsx scripts/fetch-equity-inbound-pack.ts --list
 *   4. Download ONE file, copying its name exactly from the listing:
 *        npx tsx scripts/fetch-equity-inbound-pack.ts --download "<exact filename>" --confirm
 *      It prints the file name, the size and a private download link valid for 15 minutes.
 *      A PGP-encrypted file is decrypted first (the stored copy is the decrypted file).
 *   5. Turn the flags back on (EQUITY_AUTO_SEND_ENABLED / EQUITY_RESPONSE_POLL_ENABLED = true)
 *      and restart the service.
 *
 * Needs: EQUITY_SFTP_HOST / USERNAME / PASSWORD / HOST_KEY_SHA256 (and optionally
 * EQUITY_SFTP_INBOUND_DIR). For --download also the R2 variables (CLOUDFLARE_R2_*) and, for an
 * encrypted file, EQUITY_PGP_PRIVATE_KEY_PATH and EQUITY_PGP_PASSPHRASE.
 *
 * Hard refusals, thrown before any SFTP connection:
 *   - EQUITY_SFTP_HOST must be exactly the Equity UAT host (production and any other host refused)
 *   - EQUITY_AUTO_SEND_ENABLED and EQUITY_RESPONSE_POLL_ENABLED must both be off
 *   - --download needs --confirm and an exact file name that is in the inbound listing
 *   - --download also refuses (before connecting) when R2 is not configured
 *
 * Output is file names, sizes, times and the download link only. File contents and account
 * numbers are never printed. The SFTP connection is closed in every path, errors included.
 */
import { config as loadEnv } from 'dotenv';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import path from 'path';
import * as openpgp from 'openpgp';
import { decryptEquityResponse } from '../src/services/equityPgpService';
import { classifyInboundFile } from '../src/services/equityResponseService';
import {
  connectEquitySftp,
  describeError,
  EQUITY_SFTP_OPERATION_TIMEOUT_MS,
  loadEquitySftpConfig,
  remoteFilePath,
  withTimeout,
  type RemoteFileInfo,
  type SftpClientLike,
} from '../src/services/equitySftpService';
import { getR2ConfigStatus, isR2Configured } from '../src/services/r2StorageService';

/** Equity UAT SFTP host. Any other host (including Equity production) is refused. */
export const INBOUND_PACK_UAT_HOST = '196.216.242.36';
/** Presigned read link lifetime: 15 minutes. */
export const PACK_URL_EXPIRES_SECONDS = 15 * 60;
/** Private R2 prefix for these files. */
export const PACK_KEY_PREFIX = 'equity-pack';
/** Larger files are refused before download (they are held in memory). */
export const MAX_PACK_FILE_BYTES = 25 * 1024 * 1024;

const SCHEDULER_FLAGS = ['EQUITY_AUTO_SEND_ENABLED', 'EQUITY_RESPONSE_POLL_ENABLED'] as const;

export class InboundPackRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InboundPackRefusal';
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type InboundPackMode = { kind: 'list' } | { kind: 'download'; filename: string };

/** The only SFTP operations this tool can use after login. No put, delete, rename or mkdir. */
export interface ReadOnlySftp {
  list(remotePath: string): Promise<unknown>;
  get(remotePath: string): Promise<unknown>;
  close(): Promise<void>;
}

/** Private object storage for the fetched file. Tests pass a fake; the real one is R2. */
export interface PackStorage {
  putObject(key: string, body: Buffer, contentType: string): Promise<void>;
  presignedGetUrl(key: string, expiresInSeconds: number): Promise<string>;
}

export type InboundPackDeps = {
  /** Fake SFTP client for tests; the real one is used when absent. */
  createClient?: () => SftpClientLike;
  /** Fake storage for tests; real R2 is used when absent. */
  storage?: PackStorage;
  /** Defaults to the existing Equity PGP decryption (our private key from the environment). */
  decrypt?: (input: Buffer) => Promise<Buffer>;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  log?: (line: string) => void;
};

export type InboundPackResult =
  | { mode: 'list'; files: Array<{ name: string; size: number; looksLikeResponse: boolean }> }
  | {
      mode: 'download';
      filename: string;
      downloadedBytes: number;
      decrypted: boolean;
      storedBytes: number;
      key: string;
      url: string;
    };

type InboundEntry = RemoteFileInfo & { modifyTime?: number };

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

/** The configured SFTP host must be exactly Equity UAT. Production and unknown hosts are refused. */
export function assertUatHost(env: NodeJS.ProcessEnv): void {
  if (env.EQUITY_SFTP_HOST?.trim() !== INBOUND_PACK_UAT_HOST) {
    throw new InboundPackRefusal(
      'Refused: EQUITY_SFTP_HOST is not the Equity UAT host. This tool only runs against UAT; the production host and any other host are refused.'
    );
  }
}

/**
 * Equity allows one SFTP login at a time, so the scheduler's send and poll jobs must be off.
 * Unset or "false" counts as off; anything else ("true", "TRUE", "1", ...) is refused.
 */
export function assertSchedulerFlagsOff(env: NodeJS.ProcessEnv): void {
  const notOff = SCHEDULER_FLAGS.filter((name) => {
    const value = env[name]?.trim().toLowerCase();
    return value !== undefined && value !== '' && value !== 'false';
  });
  if (notOff.length > 0) {
    throw new InboundPackRefusal(
      `Refused: ${notOff.join(' and ')} must be false (and the service restarted) before this runs`
    );
  }
}

/** Parse the command line. Exactly one of --list, or --download <name> --confirm. */
export function parseInboundPackArgs(argv: readonly string[]): InboundPackMode {
  let list = false;
  let confirm = false;
  let download = false;
  let filename = '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--list') list = true;
    else if (arg === '--confirm') confirm = true;
    else if (arg === '--download') {
      download = true;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        filename = next;
        i++;
      }
    } else if (arg.startsWith('--download=')) {
      download = true;
      filename = arg.slice('--download='.length);
    } else throw new InboundPackRefusal(`Refused: unknown argument ${printable(arg)}`);
  }

  const usage =
    'Usage: fetch-equity-inbound-pack.ts --list | --download <exact filename> --confirm';
  if (list === download) throw new InboundPackRefusal(`Refused: use exactly one of --list or --download. ${usage}`);
  if (list) {
    if (confirm) throw new InboundPackRefusal('Refused: --confirm only goes with --download');
    return { kind: 'list' };
  }
  if (!filename) throw new InboundPackRefusal(`Refused: --download needs the exact file name. ${usage}`);
  if (!confirm) throw new InboundPackRefusal('Refused: --download needs --confirm');
  return { kind: 'download', filename };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Remote names are untrusted: keep printable ASCII only so nothing odd reaches the terminal. */
function printable(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, '?');
}

function isFileEntry(entry: InboundEntry): boolean {
  return entry.type !== 'd' && entry.type !== 'l';
}

function modifiedIso(entry: InboundEntry): string {
  const ms = Number(entry.modifyTime);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : 'unknown';
}

const CONTENT_TYPES: Record<string, string> = {
  csv: 'text/csv',
  txt: 'text/plain',
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  zip: 'application/zip',
  json: 'application/json',
  xml: 'application/xml',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

export function contentTypeFor(filename: string): string {
  const ext = /\.([A-Za-z0-9]+)$/.exec(filename)?.[1]?.toLowerCase() ?? '';
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

/** The remote name as a safe object-key segment. */
export function safeKeySegment(filename: string): string {
  const cleaned = filename.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
  return cleaned || 'file';
}

const PGP_EXTENSION = /\.(pgp|gpg|asc)$/i;
const PGP_ARMOR_HEADER = '-----BEGIN PGP MESSAGE-----';

/**
 * True when the file is a PGP message: a .pgp / .gpg / .asc name, an armoured header, or a binary
 * OpenPGP message that is encrypted to at least one key. Reads the file header only; no key is used.
 */
export async function looksPgpEncrypted(filename: string, bytes: Buffer): Promise<boolean> {
  if (PGP_EXTENSION.test(filename)) return true;
  const head = bytes.subarray(0, 256).toString('latin1').replace(/^[\s\uFEFF]+/, '');
  if (head.startsWith(PGP_ARMOR_HEADER)) return true;
  // OpenPGP packet headers always have the top bit set. Zip/xlsx ("PK"), csv, pdf do not.
  if (bytes.length === 0 || (bytes[0] & 0x80) === 0) return false;
  try {
    const message = await openpgp.readMessage({ binaryMessage: new Uint8Array(bytes) });
    return message.getEncryptionKeyIDs().length > 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Real R2 storage (private objects, presigned read)
// ---------------------------------------------------------------------------

/**
 * Private R2 uploads and presigned reads under equity-pack/. The existing r2StorageService only
 * accepts images/PDFs, three fixed key prefixes and a 1 hour link, so it is not reused for this.
 * Throws a refusal (names only) when R2 is not configured.
 */
export function createR2PackStorage(env: NodeJS.ProcessEnv = process.env): PackStorage {
  if (!isR2Configured()) {
    throw new InboundPackRefusal(
      `Refused: Cloudflare R2 is not configured (missing: ${getR2ConfigStatus().missing.join(', ')})`
    );
  }
  const bucket = env.CLOUDFLARE_R2_BUCKET_NAME!.trim();
  const client = new S3Client({
    region: 'auto',
    endpoint: env.CLOUDFLARE_R2_ENDPOINT!.trim().replace(/\/$/, ''),
    credentials: {
      accessKeyId: env.CLOUDFLARE_R2_ACCESS_KEY_ID!.trim(),
      secretAccessKey: env.CLOUDFLARE_R2_SECRET_ACCESS_KEY!.trim(),
    },
  });
  return {
    async putObject(key, body, contentType) {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          ContentDisposition: 'attachment',
        })
      );
    },
    presignedGetUrl(key, expiresInSeconds) {
      return getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: key }), {
        expiresIn: expiresInSeconds,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

/** Hide every write method: only list, get and close are reachable from here on. */
function readOnlyHandle(client: SftpClientLike): ReadOnlySftp {
  let closed = false;
  return {
    list: (p) => client.list(p),
    get: (p) => client.get(p),
    async close() {
      if (closed) return;
      closed = true;
      await client.end().catch(() => undefined);
    },
  };
}

export async function runInboundPack(
  mode: InboundPackMode,
  deps: InboundPackDeps = {}
): Promise<InboundPackResult> {
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((line: string) => console.log(line));

  // Refusals that need only the environment: before any connection.
  assertUatHost(env);
  assertSchedulerFlagsOff(env);
  const config = loadEquitySftpConfig(env);
  if (config.host !== INBOUND_PACK_UAT_HOST) {
    throw new InboundPackRefusal('Refused: the SFTP host in use is not the Equity UAT host');
  }
  // Fail before logging in to Equity if we could not store the file afterwards.
  const storage = mode.kind === 'download' ? deps.storage ?? createR2PackStorage(env) : null;

  const client = await connectEquitySftp(config, deps);
  const sftp = readOnlyHandle(client);
  try {
    const listing = (await withTimeout(
      sftp.list(config.inboundDir),
      EQUITY_SFTP_OPERATION_TIMEOUT_MS,
      'list'
    )) as InboundEntry[];
    if (!Array.isArray(listing)) throw new Error('the inbound listing was not readable');

    if (mode.kind === 'list') {
      const files = [...listing].sort((a, b) => a.name.localeCompare(b.name)).map((entry) => {
        const looksLikeResponse = isFileEntry(entry) && classifyInboundFile(entry.name) !== null;
        const tag = !isFileEntry(entry)
          ? '[folder]'
          : looksLikeResponse
          ? '[looks like ACK/NACK/PSR]'
          : '[NOT an ACK/NACK/PSR response]';
        log(`${printable(entry.name)}  ${Number(entry.size)} bytes  modified ${modifiedIso(entry)}  ${tag}`);
        return { name: entry.name, size: Number(entry.size), looksLikeResponse };
      });
      if (files.length === 0) log('(the inbound folder is empty)');
      return { mode: 'list', files };
    }

    // Download: only a regular file that is in this listing.
    const entry = listing.find((e) => e.name === mode.filename);
    if (!entry) {
      throw new InboundPackRefusal('Refused: that file name is not in the inbound listing (run --list and copy it exactly)');
    }
    if (!isFileEntry(entry)) throw new InboundPackRefusal('Refused: that name is a folder or link, not a file');
    if (Number(entry.size) > MAX_PACK_FILE_BYTES) {
      throw new InboundPackRefusal(`Refused: the file is larger than ${MAX_PACK_FILE_BYTES} bytes`);
    }
    const remotePath = remoteFilePath(config.inboundDir, entry.name);

    const downloaded = await withTimeout(sftp.get(remotePath), EQUITY_SFTP_OPERATION_TIMEOUT_MS, 'download');
    if (!Buffer.isBuffer(downloaded)) throw new Error('download did not return file contents');
    if (downloaded.length > MAX_PACK_FILE_BYTES) {
      throw new Error(`the downloaded file is larger than ${MAX_PACK_FILE_BYTES} bytes`);
    }
    // Everything we need from Equity is in memory: release the one login now.
    await sftp.close();

    const encrypted = await looksPgpEncrypted(entry.name, downloaded);
    const body = encrypted ? await (deps.decrypt ?? decryptEquityResponse)(downloaded) : downloaded;
    const storedName = encrypted
      ? PGP_EXTENSION.test(entry.name)
        ? entry.name.replace(PGP_EXTENSION, '')
        : `${entry.name}.decrypted`
      : entry.name;

    const date = (deps.now ?? (() => new Date()))().toISOString().slice(0, 10);
    const key = `${PACK_KEY_PREFIX}/${date}/${safeKeySegment(storedName)}`;
    await storage!.putObject(key, body, contentTypeFor(storedName));
    const url = await storage!.presignedGetUrl(key, PACK_URL_EXPIRES_SECONDS);

    log(`Downloaded: ${printable(entry.name)} (${downloaded.length} bytes)`);
    if (encrypted) log(`Decrypted: ${printable(storedName)} (${body.length} bytes)`);
    if (classifyInboundFile(entry.name)) {
      log('NOTE: this name looks like an ACK/NACK/PSR response, so the response poller will also read it.');
    }
    log(`Stored (private): ${key}`);
    log('Link valid for 15 minutes:');
    log(url);

    return {
      mode: 'download',
      filename: entry.name,
      downloadedBytes: downloaded.length,
      decrypted: encrypted,
      storedBytes: body.length,
      key,
      url,
    };
  } finally {
    await sftp.close();
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  loadEnv({ path: path.resolve(process.cwd(), '.env') });
  const mode = parseInboundPackArgs(process.argv.slice(2));
  await runInboundPack(mode);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(
      err instanceof InboundPackRefusal
        ? err.message
        : `Failed: ${describeError(err, process.env.EQUITY_SFTP_PASSWORD)}`
    );
    process.exitCode = 1;
  });
}
