/**
 * scripts/fetch-equity-inbound-pack.ts with a fake SFTP client and a fake R2 client.
 * Run: npx tsx --test src/services/equityInboundPackScript.test.ts
 *
 * The fake SFTP client is wrapped in a Proxy: any method other than on / connect / list / get / end
 * is recorded as FORBIDDEN and throws, so a test fails if the tool ever tries to write, delete,
 * move or rename anything remotely.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import * as openpgp from 'openpgp';
import {
  contentTypeFor,
  createR2PackStorage,
  InboundPackRefusal,
  INBOUND_PACK_UAT_HOST,
  looksPgpEncrypted,
  MAX_PACK_FILE_BYTES,
  PACK_URL_EXPIRES_SECONDS,
  parseInboundPackArgs,
  runInboundPack,
  safeKeySegment,
  type InboundPackDeps,
  type PackStorage,
} from '../../scripts/fetch-equity-inbound-pack';
import { EQUITY_UAT_SFTP_HOST } from './equityZeroAmountUat';
import type { SftpClientLike } from './equitySftpService';

const PASSWORD = 'Sup3r-Secret-Pa55';
const ACCOUNT_NUMBER = '1234567890123';
const NOW = new Date('2026-12-06T10:00:00Z');

const BASE_ENV: NodeJS.ProcessEnv = {
  EQUITY_SFTP_HOST: INBOUND_PACK_UAT_HOST,
  EQUITY_SFTP_USERNAME: 'drapius',
  EQUITY_SFTP_PASSWORD: PASSWORD,
  EQUITY_SFTP_HOST_KEY_SHA256: `SHA256:${'A'.repeat(43)}`,
  EQUITY_AUTO_SEND_ENABLED: 'false',
  EQUITY_RESPONSE_POLL_ENABLED: 'false',
};

type Entry = { name: string; size: number; type?: string; modifyTime?: number };

type Harness = {
  clients: number;
  /** Every method name called on a client, in order. */
  calls: string[];
  gets: string[];
  ends: number;
  logs: string[];
  stored: Array<{ key: string; body: Buffer; contentType: string }>;
  presigned: Array<{ key: string; expires: number }>;
  deps: InboundPackDeps;
};

const ALLOWED = new Set(['on', 'connect', 'list', 'get', 'end']);

function harness(
  opts: {
    listing?: Entry[];
    files?: Record<string, Buffer>;
    env?: NodeJS.ProcessEnv;
    connectError?: Error;
    listError?: Error;
    getError?: Error;
    decrypt?: (input: Buffer) => Promise<Buffer>;
    storage?: PackStorage;
    useDefaultDecrypt?: boolean;
  } = {}
): Harness {
  const h: Harness = {
    clients: 0,
    calls: [],
    gets: [],
    ends: 0,
    logs: [],
    stored: [],
    presigned: [],
    deps: {},
  };
  const files = opts.files ?? {};
  const listing: Entry[] =
    opts.listing ?? Object.entries(files).map(([name, buf]) => ({ name, size: buf.length, type: '-' }));

  const impl: Record<string, (...args: any[]) => unknown> = {
    on: () => undefined,
    connect: async () => {
      if (opts.connectError) throw opts.connectError;
    },
    list: async () => {
      if (opts.listError) throw opts.listError;
      return listing;
    },
    get: async (remotePath: string) => {
      h.gets.push(remotePath);
      if (opts.getError) throw opts.getError;
      const name = remotePath.slice(remotePath.lastIndexOf('/') + 1);
      const buf = files[name];
      if (!buf) throw new Error('No such file');
      return buf;
    },
    end: async () => {
      h.ends++;
    },
  };

  const storage: PackStorage = opts.storage ?? {
    async putObject(key, body, contentType) {
      h.stored.push({ key, body, contentType });
    },
    async presignedGetUrl(key, expires) {
      h.presigned.push({ key, expires });
      return `https://r2.example/signed/${key}?X-Amz-Expires=${expires}`;
    },
  };

  h.deps = {
    createClient: () => {
      h.clients++;
      return new Proxy({} as SftpClientLike, {
        get(_t, prop) {
          if (typeof prop === 'symbol' || prop === 'then') return undefined;
          return (...args: unknown[]) => {
            if (!ALLOWED.has(prop)) {
              h.calls.push(`FORBIDDEN:${prop}`);
              throw new Error(`forbidden remote operation: ${prop}`);
            }
            h.calls.push(prop);
            return impl[prop](...args);
          };
        },
      });
    },
    storage,
    env: opts.env ?? BASE_ENV,
    now: () => NOW,
    log: (line) => h.logs.push(line),
    ...(opts.decrypt ? { decrypt: opts.decrypt } : {}),
  };
  return h;
}

async function refused(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof InboundPackRefusal, `expected InboundPackRefusal, got ${String(err)}`);
    assert.match((err as Error).message, pattern);
    return true;
  });
}

const LIST = { kind: 'list' } as const;
const download = (filename: string) => ({ kind: 'download', filename } as const);

const savedEnv: Record<string, string | undefined> = {};
const R2_VARS = [
  'CLOUDFLARE_R2_ACCOUNT_ID',
  'CLOUDFLARE_R2_ACCESS_KEY_ID',
  'CLOUDFLARE_R2_SECRET_ACCESS_KEY',
  'CLOUDFLARE_R2_BUCKET_NAME',
  'CLOUDFLARE_R2_ENDPOINT',
  'EQUITY_PGP_PRIVATE_KEY_PATH',
  'EQUITY_PGP_PASSPHRASE',
];
beforeEach(() => {
  for (const name of R2_VARS) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
});
afterEach(() => {
  for (const name of R2_VARS) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});

// ---------------------------------------------------------------------------
// Refusals: every one happens before any SFTP client exists
// ---------------------------------------------------------------------------

test('refuses the production host, unknown hosts and a missing host, in both modes', async () => {
  const hosts = [
    'sftp.equitybank.co.ug',
    '196.216.242.37',
    '196.216.242.36.example.com',
    '10.0.0.5',
    'localhost',
    '',
    undefined,
  ];
  for (const host of hosts) {
    for (const mode of [LIST, download('pack.zip')]) {
      const env = { ...BASE_ENV, EQUITY_SFTP_HOST: host };
      const h = harness({ env, files: { 'pack.zip': Buffer.from('x') } });
      await refused(runInboundPack(mode, h.deps), /not the Equity UAT host/);
      assert.equal(h.clients, 0, `no client for host ${String(host)}`);
      assert.deepEqual(h.calls, []);
    }
  }
});

test('the UAT host constant matches the one the zero-amount guard uses', () => {
  assert.equal(INBOUND_PACK_UAT_HOST, EQUITY_UAT_SFTP_HOST);
  assert.equal(INBOUND_PACK_UAT_HOST, '196.216.242.36');
});

test('refuses when either scheduler flag is on, however it is spelled, in both modes', async () => {
  const bad = ['true', 'TRUE', ' true ', '1', 'yes', 'on'];
  for (const flag of ['EQUITY_AUTO_SEND_ENABLED', 'EQUITY_RESPONSE_POLL_ENABLED']) {
    for (const value of bad) {
      for (const mode of [LIST, download('pack.zip')]) {
        const h = harness({ env: { ...BASE_ENV, [flag]: value }, files: { 'pack.zip': Buffer.from('x') } });
        await refused(runInboundPack(mode, h.deps), new RegExp(`${flag} must be false`));
        assert.equal(h.clients, 0);
      }
    }
  }
  const both = harness({
    env: { ...BASE_ENV, EQUITY_AUTO_SEND_ENABLED: 'true', EQUITY_RESPONSE_POLL_ENABLED: 'true' },
  });
  await refused(
    runInboundPack(LIST, both.deps),
    /EQUITY_AUTO_SEND_ENABLED and EQUITY_RESPONSE_POLL_ENABLED must be false/
  );
  assert.equal(both.clients, 0);
});

test('flags that are "false" or unset are accepted', async () => {
  const env = { ...BASE_ENV };
  delete env.EQUITY_AUTO_SEND_ENABLED;
  delete env.EQUITY_RESPONSE_POLL_ENABLED;
  const h = harness({ env, files: { 'a.csv': Buffer.from('x') } });
  const r = await runInboundPack(LIST, h.deps);
  assert.equal(r.mode, 'list');
});

test('refuses incomplete SFTP settings before connecting', async () => {
  const env = { ...BASE_ENV, EQUITY_SFTP_PASSWORD: undefined };
  const h = harness({ env });
  await assert.rejects(runInboundPack(LIST, h.deps), /Invalid Equity SFTP configuration/);
  assert.equal(h.clients, 0);
});

test('refuses bad command lines', () => {
  const cases: Array<[string[], RegExp]> = [
    [[], /exactly one of --list or --download/],
    [['--list', '--download', 'a.zip', '--confirm'], /exactly one of --list or --download/],
    [['--download', 'a.zip'], /needs --confirm/],
    [['--download', '--confirm'], /needs the exact file name/],
    [['--download'], /needs the exact file name/],
    [['--list', '--confirm'], /--confirm only goes with --download/],
    [['--list', '--delete'], /unknown argument/],
    [['--download', 'a.zip', '--confirm', '--force'], /unknown argument/],
    [['a.zip'], /unknown argument/],
  ];
  for (const [argv, pattern] of cases) {
    assert.throws(() => parseInboundPackArgs(argv), (e: unknown) => {
      assert.ok(e instanceof InboundPackRefusal);
      assert.match((e as Error).message, pattern, argv.join(' '));
      return true;
    });
  }
  assert.deepEqual(parseInboundPackArgs(['--list']), { kind: 'list' });
  assert.deepEqual(parseInboundPackArgs(['--download', 'UAT pack.zip', '--confirm']), {
    kind: 'download',
    filename: 'UAT pack.zip',
  });
  assert.deepEqual(parseInboundPackArgs(['--confirm', '--download=UAT pack.zip']), {
    kind: 'download',
    filename: 'UAT pack.zip',
  });
});

test('--download refuses before any login when R2 is not configured', async () => {
  const h = harness({ files: { 'pack.zip': Buffer.from('x') } });
  delete h.deps.storage; // use the real storage factory, with R2 variables absent
  await refused(runInboundPack(download('pack.zip'), h.deps), /R2 is not configured \(missing: CLOUDFLARE_R2_ACCOUNT_ID/);
  assert.equal(h.clients, 0);
  assert.throws(() => createR2PackStorage({}), InboundPackRefusal);
});

test('--download refuses a name that is not in the listing and never fetches it', async () => {
  for (const name of ['missing.zip', '../etc/passwd', 'sub/pack.zip', '..', 'PACK.ZIP', '']) {
    const h = harness({ files: { 'pack.zip': Buffer.from('x') } });
    await assert.rejects(runInboundPack(download(name), h.deps), InboundPackRefusal);
    assert.deepEqual(h.gets, [], `no get for "${name}"`);
    assert.deepEqual(h.stored, []);
    assert.equal(h.ends, 1, 'disconnected');
    assert.ok(!h.calls.some((c) => c.startsWith('FORBIDDEN')));
  }
});

test('--download refuses a folder, a link and an oversize file without fetching', async () => {
  const listing: Entry[] = [
    { name: 'archive', size: 0, type: 'd' },
    { name: 'link.csv', size: 5, type: 'l' },
    { name: 'huge.zip', size: MAX_PACK_FILE_BYTES + 1, type: '-' },
  ];
  for (const [name, pattern] of [
    ['archive', /folder or link/],
    ['link.csv', /folder or link/],
    ['huge.zip', /larger than/],
  ] as const) {
    const h = harness({ listing });
    await refused(runInboundPack(download(name), h.deps), pattern);
    assert.deepEqual(h.gets, []);
    assert.deepEqual(h.stored, []);
    assert.equal(h.ends, 1);
  }
});

// ---------------------------------------------------------------------------
// --list
// ---------------------------------------------------------------------------

test('--list prints names, sizes and times only, marks non-responses, and is read-only', async () => {
  const modifyTime = Date.parse('2026-12-05T08:30:00Z');
  const h = harness({
    listing: [
      { name: 'UAT_PACK.zip', size: 2048, type: '-', modifyTime },
      { name: 'ACK__TMP224_20261205.csv.pgp', size: 300, type: '-', modifyTime },
      { name: 'PSR_x.csv', size: 77, type: '-' },
      { name: 'Purpose Codes.xlsx', size: 9000, type: '-', modifyTime },
      { name: 'old', size: 0, type: 'd', modifyTime },
      { name: 'evil\u001b[31mname.csv', size: 1, type: '-' },
    ],
  });
  const result = await runInboundPack(LIST, h.deps);

  assert.equal(result.mode, 'list');
  assert.equal(h.logs.length, 6, 'one line per entry and nothing else');
  const line = (needle: string) => h.logs.find((l) => l.includes(needle))!;
  assert.match(line('UAT_PACK.zip'), /2048 bytes {2}modified 2026-12-05T08:30:00\.000Z {2}\[NOT an ACK\/NACK\/PSR response\]/);
  assert.match(line('Purpose Codes.xlsx'), /\[NOT an ACK\/NACK\/PSR response\]/);
  assert.match(line('ACK__TMP224'), /\[looks like ACK\/NACK\/PSR\]/);
  assert.match(line('PSR_x.csv'), /modified unknown {2}\[looks like ACK\/NACK\/PSR\]/);
  assert.match(line('old'), /\[folder\]/);
  assert.ok(!h.logs.some((l) => l.includes('\u001b')), 'control characters are not printed');

  assert.deepEqual(h.calls, ['on', 'connect', 'list', 'end']);
  assert.equal(h.clients, 1);
  assert.equal(h.ends, 1);
  assert.deepEqual(h.gets, []);
  assert.deepEqual(h.stored, []);
});

test('--list on an empty folder says so; a failing list still disconnects once', async () => {
  const empty = harness({ listing: [] });
  await runInboundPack(LIST, empty.deps);
  assert.deepEqual(empty.logs, ['(the inbound folder is empty)']);
  assert.equal(empty.ends, 1);

  const broken = harness({ listError: new Error(`boom ${PASSWORD}`) });
  await assert.rejects(runInboundPack(LIST, broken.deps), /boom/);
  assert.equal(broken.ends, 1);
});

test('a failed login makes one attempt and ends the client', async () => {
  const h = harness({ connectError: new Error(`auth failed for ${PASSWORD}`) });
  await assert.rejects(runInboundPack(LIST, h.deps), (e: Error) => {
    assert.match(e.message, /SFTP connection failed/);
    assert.ok(!e.message.includes(PASSWORD), 'password is redacted');
    return true;
  });
  assert.equal(h.clients, 1);
  assert.equal(h.calls.filter((c) => c === 'connect').length, 1);
  assert.ok(h.ends >= 1);
});

// ---------------------------------------------------------------------------
// --download
// ---------------------------------------------------------------------------

test('--download of a plain file stores it privately and prints a 15 minute link', async () => {
  const content = Buffer.from(`PK-pretend-workbook account ${ACCOUNT_NUMBER}`);
  const h = harness({ files: { 'Purpose Codes.xlsx': content, 'other.csv': Buffer.from('x') } });
  const result = await runInboundPack(download('Purpose Codes.xlsx'), h.deps);

  assert.equal(result.mode, 'download');
  assert.deepEqual(h.gets, ['/upload/INBOUND/Purpose Codes.xlsx']);
  assert.equal(h.stored.length, 1);
  assert.equal(h.stored[0].key, 'equity-pack/2026-12-06/Purpose_Codes.xlsx');
  assert.deepEqual(h.stored[0].body, content);
  assert.equal(
    h.stored[0].contentType,
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  assert.deepEqual(h.presigned, [{ key: h.stored[0].key, expires: 900 }]);
  assert.equal(PACK_URL_EXPIRES_SECONDS, 900);
  if (result.mode === 'download') {
    assert.equal(result.decrypted, false);
    assert.match(result.url, /^https:\/\/r2\.example\/signed\/equity-pack\//);
  }

  assert.deepEqual(h.calls, ['on', 'connect', 'list', 'get', 'end']);
  assert.equal(h.ends, 1, 'disconnected exactly once');
  assert.ok(h.logs.some((l) => l.startsWith('Downloaded: Purpose Codes.xlsx (')));
  assert.ok(h.logs.some((l) => l.includes('equity-pack/2026-12-06/Purpose_Codes.xlsx')));
  assert.ok(h.logs.some((l) => l.startsWith('https://r2.example/signed/')));
  const printed = h.logs.join('\n');
  assert.ok(!printed.includes(ACCOUNT_NUMBER), 'no file contents or account numbers are printed');
  assert.ok(!printed.includes(PASSWORD));
});

test('--download of an encrypted file decrypts it and stores only the decrypted copy', async () => {
  const cipher = Buffer.from('-----BEGIN PGP MESSAGE-----\nfake\n-----END PGP MESSAGE-----\n');
  const plain = Buffer.from(`id,account\n1,${ACCOUNT_NUMBER}\n`);
  const seen: Buffer[] = [];
  const h = harness({
    files: { 'UAT_samples.csv.pgp': cipher },
    decrypt: async (input) => {
      seen.push(input);
      return plain;
    },
  });
  const result = await runInboundPack(download('UAT_samples.csv.pgp'), h.deps);

  assert.deepEqual(seen, [cipher]);
  assert.equal(h.stored.length, 1);
  assert.equal(h.stored[0].key, 'equity-pack/2026-12-06/UAT_samples.csv');
  assert.equal(h.stored[0].contentType, 'text/csv');
  assert.deepEqual(h.stored[0].body, plain);
  assert.ok(result.mode === 'download' && result.decrypted);
  assert.ok(h.logs.some((l) => l.startsWith('Decrypted: UAT_samples.csv (')));
  assert.ok(!h.logs.join('\n').includes(ACCOUNT_NUMBER));
  assert.equal(h.ends, 1);
});

test('an armoured message without a .pgp name is still decrypted', async () => {
  const cipher = Buffer.from('-----BEGIN PGP MESSAGE-----\nfake\n-----END PGP MESSAGE-----\n');
  const h = harness({ files: { 'pack.bin': cipher }, decrypt: async () => Buffer.from('plain') });
  await runInboundPack(download('pack.bin'), h.deps);
  assert.equal(h.stored[0].key, 'equity-pack/2026-12-06/pack.bin.decrypted');
});

test('real PGP round trip with the existing key code (armoured and binary)', async () => {
  const passphrase = 'key-passphrase-xyz';
  const { privateKey, publicKey } = await openpgp.generateKey({
    type: 'ecc',
    curve: 'curve25519Legacy',
    userIDs: [{ name: 'kilimo test' }],
    passphrase,
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-pgp-'));
  try {
    const keyPath = path.join(dir, 'private.asc');
    fs.writeFileSync(keyPath, privateKey);
    process.env.EQUITY_PGP_PRIVATE_KEY_PATH = keyPath;
    process.env.EQUITY_PGP_PASSPHRASE = passphrase;

    const secret = `account,${ACCOUNT_NUMBER}\n`;
    const encryptionKeys = await openpgp.readKey({ armoredKey: publicKey });
    const armoured = await openpgp.encrypt({
      message: await openpgp.createMessage({ binary: Buffer.from(secret) }),
      encryptionKeys,
    });
    const binary = Buffer.from(
      (await openpgp.encrypt({
        message: await openpgp.createMessage({ binary: Buffer.from(secret) }),
        encryptionKeys,
        format: 'binary',
      })) as Uint8Array
    );

    const h = harness({
      files: { 'a.csv.pgp': Buffer.from(armoured as string), 'b-no-extension': binary, 'c.csv': Buffer.from('plain') },
    });
    delete h.deps.decrypt; // use the real decryptEquityResponse

    await runInboundPack(download('a.csv.pgp'), h.deps);
    await runInboundPack(download('b-no-extension'), h.deps);
    assert.deepEqual(
      h.stored.map((s) => [s.key, s.body.toString('utf8')]),
      [
        ['equity-pack/2026-12-06/a.csv', secret],
        ['equity-pack/2026-12-06/b-no-extension.decrypted', secret],
      ]
    );
    assert.ok(!h.logs.join('\n').includes(ACCOUNT_NUMBER));
    assert.equal(await looksPgpEncrypted('c.csv', Buffer.from('plain')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a file that is not encrypted to us is not stored, and the login is closed', async () => {
  const h = harness({
    files: { 'x.csv.pgp': Buffer.from('-----BEGIN PGP MESSAGE-----\nfake\n') },
    decrypt: async () => {
      throw new Error('Equity response decryption failed: no matching key');
    },
  });
  await assert.rejects(runInboundPack(download('x.csv.pgp'), h.deps), /decryption failed/);
  assert.deepEqual(h.stored, []);
  assert.deepEqual(h.presigned, []);
  assert.equal(h.ends, 1);
});

test('a failed download stores nothing and disconnects once', async () => {
  const h = harness({ files: { 'a.zip': Buffer.from('x') }, getError: new Error('read failed') });
  await assert.rejects(runInboundPack(download('a.zip'), h.deps), /read failed/);
  assert.deepEqual(h.stored, []);
  assert.equal(h.ends, 1);
});

test('a failed R2 upload disconnects once and prints no link', async () => {
  const storage: PackStorage = {
    async putObject() {
      throw new Error('R2 unavailable');
    },
    async presignedGetUrl() {
      throw new Error('should not be reached');
    },
  };
  const h = harness({ files: { 'a.zip': Buffer.from('x') }, storage });
  await assert.rejects(runInboundPack(download('a.zip'), h.deps), /R2 unavailable/);
  assert.equal(h.ends, 1);
  assert.ok(!h.logs.some((l) => l.startsWith('http')));
});

test('a response-looking name is downloaded with a note that the poller also reads it', async () => {
  const h = harness({ files: { 'PSR_sample.csv': Buffer.from('x') } });
  await runInboundPack(download('PSR_sample.csv'), h.deps);
  assert.ok(h.logs.some((l) => /response poller will also read it/.test(l)));
});

test('only the listed names reach the server: list and get, never a write', async () => {
  const h = harness({ files: { 'a.zip': Buffer.from('x') } });
  await runInboundPack(download('a.zip'), h.deps);
  await runInboundPack(LIST, h.deps);
  assert.ok(h.calls.every((c) => ['on', 'connect', 'list', 'get', 'end'].includes(c)));
  assert.deepEqual(h.gets, ['/upload/INBOUND/a.zip']);
});

// ---------------------------------------------------------------------------
// Helpers and source guard
// ---------------------------------------------------------------------------

test('key and content-type helpers', () => {
  assert.equal(safeKeySegment('UAT pack (v2).zip'), 'UAT_pack__v2_.zip');
  assert.equal(safeKeySegment(''), 'file');
  assert.ok(!safeKeySegment('../../x').includes('/'));
  assert.ok(!safeKeySegment('.hidden').startsWith('.'));
  assert.equal(contentTypeFor('a.CSV'), 'text/csv');
  assert.equal(contentTypeFor('a.unknown'), 'application/octet-stream');
});

test('looksPgpEncrypted: by name, armour header, binary packet; not for zip or text', async () => {
  assert.equal(await looksPgpEncrypted('a.csv.pgp', Buffer.from('anything')), true);
  assert.equal(await looksPgpEncrypted('a.gpg', Buffer.from('anything')), true);
  assert.equal(await looksPgpEncrypted('x', Buffer.from('\n-----BEGIN PGP MESSAGE-----\n')), true);
  assert.equal(await looksPgpEncrypted('x.zip', Buffer.from('PK\u0003\u0004rest')), false);
  assert.equal(await looksPgpEncrypted('x.csv', Buffer.from('a,b\n1,2\n')), false);
  assert.equal(await looksPgpEncrypted('x', Buffer.from([0x85, 0x01, 0x02])), false);
  assert.equal(await looksPgpEncrypted('x', Buffer.alloc(0)), false);
});

test('source guard: the script never calls a remote write and nothing else imports it', () => {
  const scriptPath = path.resolve(__dirname, '../../scripts/fetch-equity-inbound-pack.ts');
  const source = fs.readFileSync(scriptPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/\.(put|delete|rename|mkdir|rmdir|fastPut|append|chmod|uploadDir)\s*\(/.test(source));

  const srcDir = path.resolve(__dirname, '..');
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) {
        if (/fetch-equity-inbound-pack/.test(fs.readFileSync(full, 'utf8'))) offenders.push(entry.name);
      }
    }
  };
  walk(srcDir);
  assert.deepEqual(offenders, [], 'the scheduler, routes and services must not import this script');
});
