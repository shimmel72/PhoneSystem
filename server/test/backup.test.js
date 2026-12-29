import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

/**
 * The nightly backup, and the restore that proves it.
 *
 * Nothing used to take a copy of the database: losing the one server lost
 * every customer's configuration, voicemail and billing history. So what is
 * tested here is not the parts of scripts/backup.mjs and scripts/restore.mjs
 * but the scripts themselves, run as the timer and the owner run them,
 * against a deployment in a scratch directory: a database built by the seed
 * and encrypted by the migration, a server/.env with credentials in it, an
 * /etc/asterisk with passwords in clear, a spool. Every path is handed in
 * through the environment, and systemctl, restorecon, rsync and rclone are
 * stood in for by scripts on PATH, so none of it touches this machine or
 * needs another one.
 *
 * The ways it could go wrong are the tests: a copy taken while the portal is
 * writing, a key that travels with the data it unlocks, pruning that removes
 * the only good copy, a disk it would fill, a snapshot that fails its check,
 * a restore over a running portal, a secret in something it prints.
 */

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.join(SERVER, '..');
const BACKUP = path.join(ROOT, 'scripts', 'backup.mjs');
const RESTORE = path.join(ROOT, 'scripts', 'restore.mjs');

// What must never be in a data bundle, a status file or anything printed.
const ENV_SECRETS = {
  JWT_SECRET: 'jwt-Zq7-scratch-secret-value-0001',
  AMI_PASSWORD: 'ami-Zq7-scratch-secret-0002',
  TELNYX_API_KEY: 'KEYZq7scratch0003',
};
const CLEAR_SIP = 'clear-Zq7-sip-password-0004';
const CLEAR_PIN = '90417';
const UNIT_KEY = 'unit-Zq7-passphrase-0005';
const EMERGENCY_PASSWORD = 'telnyx-Zq7-emergency-0007';
const APNS_P8 = 'apns-Zq7-p8-body-0008';
const FCM_JSON = '{"type":"service_account","private_key":"fcm-Zq7-0009"}';

let dir;
let template; // { plain, encrypted, key, sipPassword, counts }
/** Everything any script printed, for the last test: none of it may hold a secret. */
const printed = [];

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const mode = (file) => fs.statSync(file).mode & 0o777;

function node(args, { cwd = ROOT, env }) {
  const r = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8' });
  const out = `${r.stdout}${r.stderr}`;
  printed.push(out);
  return { status: r.status, out };
}

/** Opens a database nobody else has, reads from it, and closes it. */
function read(file, work) {
  const db = new Database(file, { fileMustExist: true });
  try {
    return work(db);
  } finally {
    db.close();
  }
}

const COUNTS = (db) => ({
  accounts: db.prepare('SELECT count(*) AS n FROM tenants').get().n,
  lines: db.prepare('SELECT count(*) AS n FROM extensions').get().n,
  numbers: db.prepare('SELECT count(*) AS n FROM dids').get().n,
  invoices: db.prepare('SELECT count(*) AS n FROM invoices').get().n,
});

/** A bundle's contents, unpacked into a new directory. */
function unpack(bundle, into) {
  fs.mkdirSync(into, { recursive: true });
  const r = spawnSync('tar', ['-xzf', bundle, '-C', into], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return into;
}

/** Every regular file under a directory, relative. */
function filesUnder(root, relative = '') {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...filesUnder(root, rel));
    else out.push(rel);
  }
  return out;
}

/** Whether any file under a directory holds any of the strings. */
function holding(root, needles) {
  const found = [];
  for (const rel of filesUnder(root)) {
    const body = fs.readFileSync(path.join(root, rel));
    for (const needle of needles) if (body.includes(needle)) found.push(`${rel}: ${needle.slice(0, 8)}...`);
  }
  return found;
}

/**
 * A deployment in a scratch directory, and the two scripts aimed at it.
 *
 * `keyIn` says where its encryption key is: 'file' (data/secret.key, what an
 * install that set nothing has) or 'env' (SECRET_KEY in server/.env).
 */
function deployment(name, { keyIn = 'file' } = {}) {
  const root = path.join(dir, name);
  const p = (...parts) => path.join(root, ...parts);
  for (const d of [
    'data', 'app/server', 'bin', 'etc/asterisk/pjsip.d', 'etc/asterisk/keys', 'host/etc/nginx/conf.d',
    'host/etc/systemd/system', 'host/etc/letsencrypt/renewal', 'spool/monitor/2026/12', 'spool/voicemail/default/1001/INBOX', 'spool/fax',
  ]) fs.mkdirSync(p(d), { recursive: true });

  const source = keyIn === 'env' ? template.passphrase : template.encrypted;
  fs.copyFileSync(source, p('data/phonesystem.db'));
  if (keyIn === 'file') fs.copyFileSync(`${path.dirname(template.encrypted)}/secret.key`, p('data/secret.key'));
  fs.writeFileSync(p('data/audit.log'), '{"at":"2026-12-08T10:00:00.000Z","action":"extension.update"}\n', { mode: 0o600 });

  const envFile = p('app/server/.env');
  fs.writeFileSync(envFile, [
    'NODE_ENV=production',
    `DB_PATH=${p('data/phonesystem.db')}`,
    ...Object.entries(ENV_SECRETS).map(([k, v]) => `${k}=${v}`),
    ...(keyIn === 'env' ? [`SECRET_KEY=${UNIT_KEY}`] : []),
    `RECORDINGS_DIR=${p('spool/monitor')}`,
    `VOICEMAIL_DIR=${p('spool/voicemail')}`,
    `FAX_DIR=${p('spool/fax')}`,
    '',
  ].join('\n'), { mode: 0o600 });

  // The switch's configuration: what the owner installed by hand, what the
  // sync writes with passwords in it, and the certificate's private key.
  fs.writeFileSync(p('etc/asterisk/pjsip.conf'), '#include "pjsip.d/*.conf"\n');
  fs.writeFileSync(p('etc/asterisk/extensions.conf'), '#include "extensions.d/*.conf"\n', { mode: 0o640 });
  fs.writeFileSync(p('etc/asterisk/pjsip.d/00-transports.conf'), '[transport-tls]\ntype=transport\n');
  fs.writeFileSync(p('etc/asterisk/pjsip.d/tenant-1.conf'), `[acme-1001]\ntype=auth\npassword=${CLEAR_SIP}\n`);
  fs.writeFileSync(p('etc/asterisk/pjsip.d/trunks.conf'), `[trunk-1-auth]\npassword=${CLEAR_SIP}\n`);
  fs.writeFileSync(p('etc/asterisk/pjsip.d/portal-probe.conf'), `[portal-probe]\npassword=${CLEAR_SIP}\n`);
  fs.writeFileSync(p('etc/asterisk/voicemail.conf'), `[default]\n1001 => ${CLEAR_PIN},Front Desk\n`);
  fs.writeFileSync(p('etc/asterisk/manager.conf'), `[general]\nenabled = yes\n[portal]\nsecret = ${ENV_SECRETS.AMI_PASSWORD}\n`);
  // Split so that this file does not itself look like a committed key to
  // the scan in secrets.test.js.
  fs.writeFileSync(p('etc/asterisk/keys/privkey.pem'), '-----BEGIN ' + 'PRIVATE KEY-----\nZq7-private-key-0006\n');

  // The host's own settings.
  fs.writeFileSync(p('host/etc/nginx/conf.d/portal.conf'), 'server { listen 443 ssl; server_name portal.example.test; }\n');
  fs.writeFileSync(p('host/etc/systemd/system/phonesystem.service'), '[Service]\nExecStart=/usr/bin/node server/src/index.js\n');
  fs.writeFileSync(p('host/etc/letsencrypt/renewal/portal.example.test.conf'), 'domains = portal.example.test\n');

  // The spool: a recording, a message, a fax, and a mailbox's PIN in clear.
  fs.writeFileSync(p('spool/monitor/2026/12/call-1.wav'), 'RIFF call one');
  fs.writeFileSync(p('spool/monitor/2026/12/call-2.wav'), 'RIFF call two');
  fs.writeFileSync(p('spool/voicemail/default/1001/INBOX/msg0000.wav'), 'RIFF a message');
  fs.writeFileSync(p('spool/voicemail/default/1001/secret.conf'), `${CLEAR_PIN}\n`);
  fs.writeFileSync(p('spool/fax/fax-1.tif'), 'II* a fax');
  fs.mkdirSync(p('data/chat/1'), { recursive: true });
  fs.writeFileSync(p('data/chat/1/0a1b.enc'), 'PSMV1 a file sent in chat');

  // systemd, as this deployment's: what `is-active` answers is in a file a
  // test can change, and every call is written down.
  fs.writeFileSync(p('unit-state'), 'inactive\n');
  fs.writeFileSync(p('bin/systemctl'), [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> ${q(p('systemctl.log'))}`,
    `if [ "$1" = is-active ]; then cat ${q(p('unit-state'))}; fi`,
    '',
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(p('bin/restorecon'), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${q(p('restorecon.log'))}\n`, { mode: 0o755 });

  const env = (extra = {}) => ({
    PATH: `${p('bin')}:${process.env.PATH}`,
    TZ: 'UTC',
    HOME: p('home'),
    PHONESYSTEM_ENV_FILE: envFile,
    PHONESYSTEM_HOST_ROOT: p('host'),
    ASTERISK_ETC: p('etc/asterisk'),
    BACKUP_DIR: p('backups'),
    BACKUP_KEY_DIR: p('keys'),
    BACKUP_STATUS_FILE: p('state/backup-status.json'),
    // The floor is measured against the real disk under the scratch
    // directory, so it is set rather than left to how full this machine is.
    BACKUP_MIN_FREE_MB: '1',
    RESTORE_SCRATCH_DIR: p('scratch'),
    RESTORE_KEEP_DIR: p('keep'),
    ...extra,
  });
  const bundles = (sub, prefix) =>
    (fs.existsSync(p(sub)) ? fs.readdirSync(p(sub)) : []).filter((n) => n.startsWith(prefix) && n.endsWith('.tar.gz')).sort().map((n) => p(sub, n));

  return {
    root,
    p,
    envFile,
    env,
    db: p('data/phonesystem.db'),
    backup: (extra, args = []) => node([BACKUP, ...args], { env: env(extra) }),
    restore: (args, extra) => node([RESTORE, ...args], { env: env(extra) }),
    status: () => JSON.parse(fs.readFileSync(p('state/backup-status.json'), 'utf8')),
    data: () => bundles('backups', 'phonesystem-data-'),
    keys: () => bundles('keys', 'phonesystem-keys-'),
    /** Every call a stand-in was given, each as its list of arguments. */
    calls: (cmd) => fs.readFileSync(p(`${cmd}.calls`), 'utf8').split('--\n').filter(Boolean).map((c) => c.trim().split('\n')),
    /** A stand-in for a command the backup runs: it writes down what it was given, and what it could see. */
    tool: (cmd, body = 'exit 0') => {
      fs.writeFileSync(p('bin', cmd), [
        '#!/bin/sh',
        `printf '%s\\n' "$@" > ${q(p(`${cmd}.args`))}`,
        `{ printf '%s\\n' "$@"; echo '--'; } >> ${q(p(`${cmd}.calls`))}`,
        `env > ${q(p(`${cmd}.env`))}`,
        body,
        '',
      ].join('\n'), { mode: 0o755 });
    },
  };
}

/** A bundle that is nothing but its name, from `days` ago: retention goes by the name. */
function oldBundle(d, days, { hour = 3 } = {}) {
  const at = new Date(Date.UTC(2026, 11, 9, hour, 30, 0) - days * 86_400_000);
  const stamp = at.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  fs.mkdirSync(d.p('backups'), { recursive: true });
  const file = d.p('backups', `phonesystem-data-${stamp}.tar.gz`);
  fs.writeFileSync(file, `not really a bundle, from ${days} day(s) ago\n`);
  return file;
}

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-backup-'));
  const built = path.join(dir, 'template');
  fs.mkdirSync(path.join(built, 'spool'), { recursive: true });
  const seedEnv = {
    PATH: process.env.PATH,
    DB_PATH: path.join(built, 'plain', 'phonesystem.db'),
    RECORDINGS_DIR: path.join(built, 'spool', 'monitor'),
    VOICEMAIL_DIR: path.join(built, 'spool', 'voicemail'),
    FAX_DIR: path.join(built, 'spool', 'fax'),
  };
  // The database the demo is built from, as the seed writes it...
  const seeded = spawnSync(process.execPath, ['src/db/seed.js'], { cwd: SERVER, env: seedEnv, encoding: 'utf8' });
  assert.equal(seeded.status, 0, seeded.stderr);
  const plain = seedEnv.DB_PATH;
  const sipPassword = read(plain, (db) => {
    db.pragma('wal_checkpoint(TRUNCATE)');
    return db.prepare("SELECT sip_password AS v FROM devices WHERE sip_password != '' LIMIT 1").get().v;
  });
  assert.ok(sipPassword && !sipPassword.startsWith('enc:v1:'), 'the seed stores SIP passwords for the migration to encrypt');

  // ...and as a portal leaves it after its first start: every credential
  // encrypted, with a key it generated beside the database (`encrypted`), or
  // with the SECRET_KEY its server/.env sets (`passphrase`).
  const migrate = "const m = await import('./src/db/index.js'); m.migrate(); m.db.pragma('wal_checkpoint(TRUNCATE)'); m.db.close();";
  for (const [name, extra] of [['encrypted', {}], ['passphrase', { SECRET_KEY: UNIT_KEY }]]) {
    fs.mkdirSync(path.join(built, name));
    fs.copyFileSync(plain, path.join(built, name, 'phonesystem.db'));
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', migrate], {
      cwd: SERVER, env: { PATH: process.env.PATH, DB_PATH: path.join(built, name, 'phonesystem.db'), ...extra }, encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
  }
  const encrypted = path.join(built, 'encrypted', 'phonesystem.db');
  assert.ok(!fs.existsSync(path.join(built, 'passphrase', 'secret.key')), 'with SECRET_KEY set no key file is made');
  template = {
    encrypted,
    passphrase: path.join(built, 'passphrase', 'phonesystem.db'),
    key: fs.readFileSync(path.join(built, 'encrypted', 'secret.key'), 'utf8').trim(),
    sipPassword,
    counts: read(encrypted, COUNTS),
  };
  assert.ok(template.counts.accounts > 0 && template.counts.lines > 0 && template.counts.invoices > 0);
  assert.ok(read(encrypted, (db) => db.prepare("SELECT count(*) AS n FROM devices WHERE sip_password LIKE 'enc:v1:%'").get().n) > 0);
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Everything that must not leak, once the template has been built. */
const secrets = () => [
  ...Object.values(ENV_SECRETS), template.key, template.sipPassword, CLEAR_SIP, UNIT_KEY, 'Zq7-private-key-0006',
  EMERGENCY_PASSWORD, APNS_P8, 'fcm-Zq7-0009',
];

describe('the data bundle', () => {
  test('is a snapshot taken while the portal is writing, and it opens and passes the integrity check', async () => {
    const d = deployment('writer');
    // A second process writing the way the portal does: pairs of rows, each
    // pair in one transaction, without a pause. A copy of the file would
    // miss what is still in the write-ahead log, or catch a pair half
    // written; a snapshot has every pair whole.
    const writer = spawn(process.execPath, ['-e', `
      const Database = require('better-sqlite3');
      const db = new Database(process.argv[1]);
      db.pragma('journal_mode = WAL');
      db.pragma('busy_timeout = 5000');
      db.exec('CREATE TABLE IF NOT EXISTS writer_a (n INTEGER); CREATE TABLE IF NOT EXISTS writer_b (n INTEGER)');
      const a = db.prepare('INSERT INTO writer_a VALUES (?)');
      const b = db.prepare('INSERT INTO writer_b VALUES (?)');
      const pair = db.transaction((n) => { a.run(n); b.run(n); });
      let n = 0;
      const tick = () => {
        for (let i = 0; i < 25; i++) pair(++n);
        if (n === 250) console.log('ready');
        setImmediate(tick);
      };
      tick();
    `, d.db], { cwd: SERVER, stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise((resolve, reject) => {
        writer.stdout.on('data', (chunk) => String(chunk).includes('ready') && resolve());
        writer.on('exit', (code) => reject(new Error(`the writer stopped (${code}) before it had written anything`)));
      });
      const r = d.backup();
      assert.equal(r.status, 0, r.out);
      assert.equal(writer.exitCode, null, 'the writer was still writing when the backup finished');
    } finally {
      writer.removeAllListeners('exit');
      writer.kill();
    }

    const [bundle] = d.data();
    assert.ok(bundle, 'a data bundle was written');
    const inside = unpack(bundle, d.p('unpacked'));
    assert.deepEqual(fs.readdirSync(inside).filter((n) => /phonesystem\.db/.test(n)), ['phonesystem.db'], 'the database, and no log beside it');
    read(path.join(inside, 'phonesystem.db'), (db) => {
      assert.deepEqual(db.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
      const a = db.prepare('SELECT count(*) AS n FROM writer_a').get().n;
      const b = db.prepare('SELECT count(*) AS n FROM writer_b').get().n;
      assert.equal(a, b, 'every pair the writer committed is whole');
      assert.ok(a >= 250, `what was written before the backup began is in it (${a})`);
      assert.deepEqual(COUNTS(db), template.counts);
    });
    const manifest = JSON.parse(fs.readFileSync(path.join(inside, 'MANIFEST.json'), 'utf8'));
    assert.equal(manifest.database.integrity, 'ok');
    assert.equal(manifest.database.sha256, sha(path.join(inside, 'phonesystem.db')));
    assert.deepEqual(manifest.database.counts, template.counts);
  });

  test('holds the audit log, the hand-installed switch configuration and the host\'s own settings', () => {
    const d = deployment('contents');
    // The 911 trunk as the deploy guide has the owner install it, carrier
    // password and all, and a file the sync was stopped half-way through.
    const emergency = fs.readFileSync(path.join(ROOT, 'deploy/asterisk/pjsip-emergency.conf'), 'utf8');
    assert.match(emergency, /^password=YOUR_TELNYX_SIP_PASSWORD$/m, 'the file this test fills in');
    fs.writeFileSync(d.p('etc/asterisk/pjsip-emergency.conf'), emergency.replace('YOUR_TELNYX_SIP_PASSWORD', EMERGENCY_PASSWORD));
    fs.writeFileSync(d.p('etc/asterisk/pjsip.d/tenant-9.conf.tmp-4242'), `[acme-1009]\ntype=auth\npassword=${CLEAR_SIP}\n`);
    // A password commented out is not one.
    fs.writeFileSync(d.p('etc/asterisk/rtp.conf'), '[general]\n;password=not-a-real-one\nrtpstart=10000\n');
    const r = d.backup();
    assert.equal(r.status, 0, r.out);
    const inside = unpack(d.data()[0], d.p('unpacked'));
    const has = (rel) => fs.existsSync(path.join(inside, rel));

    assert.equal(fs.readFileSync(path.join(inside, 'audit.log'), 'utf8'), fs.readFileSync(d.p('data/audit.log'), 'utf8'));
    for (const rel of [
      'asterisk/pjsip.conf', 'asterisk/extensions.conf', 'asterisk/pjsip.d/00-transports.conf',
      'host/etc/nginx/conf.d/portal.conf', 'host/etc/systemd/system/phonesystem.service',
      'host/etc/letsencrypt/renewal/portal.example.test.conf',
    ]) assert.ok(has(rel), `${rel} is in the bundle`);
    // A file goes back as it was: its mode travels with it.
    assert.equal(mode(path.join(inside, 'asterisk/extensions.conf')), 0o640);

    // What is left out, and said to be: the files with passwords in clear
    // that the sync writes again, the certificate's key, and the AMI
    // password, which goes with the key.
    for (const rel of [
      'asterisk/pjsip.d/tenant-1.conf', 'asterisk/pjsip.d/trunks.conf', 'asterisk/pjsip.d/portal-probe.conf', 'asterisk/voicemail.conf',
      'asterisk/keys', 'asterisk/manager.conf', 'asterisk/pjsip-emergency.conf', 'asterisk/pjsip.d/tenant-9.conf.tmp-4242',
      'secret.key', 'server.env',
    ]) assert.ok(!has(rel), `${rel} is not in the data bundle`);
    assert.ok(has('asterisk/rtp.conf'), 'a file with no password in it is');
    const manifest = JSON.parse(fs.readFileSync(path.join(inside, 'MANIFEST.json'), 'utf8'));
    const leftOut = manifest.leftOut.flatMap((g) => g.examples);
    for (const rel of [
      'asterisk/pjsip.d/tenant-1.conf', 'asterisk/voicemail.conf', 'asterisk/keys', 'asterisk/manager.conf',
      'asterisk/pjsip-emergency.conf', 'asterisk/pjsip.d/tenant-9.conf.tmp-4242',
    ]) {
      assert.ok(leftOut.includes(rel), `the manifest says ${rel} was left out`);
    }

    // The 911 trunk's file is the owner's own and is not written again by
    // anything, so it travels with the key; the sync's leftover does not.
    const keys = unpack(d.keys()[0], d.p('unpacked-keys'));
    assert.match(fs.readFileSync(path.join(keys, 'asterisk/pjsip-emergency.conf'), 'utf8'), new RegExp(`password=${EMERGENCY_PASSWORD}`));
    assert.ok(!fs.existsSync(path.join(keys, 'asterisk/pjsip.d/tenant-9.conf.tmp-4242')));

    // And the point of leaving them out: nothing in the data bundle is a
    // credential anybody could use.
    assert.deepEqual(holding(inside, secrets()), []);
  });
});

describe('the key bundle', () => {
  test('is written somewhere else, for root only, and holds the key, server/.env and the AMI password', () => {
    const d = deployment('keys');
    const r = d.backup();
    assert.equal(r.status, 0, r.out);

    const [bundle] = d.keys();
    assert.ok(bundle, 'a key bundle was written');
    assert.notEqual(path.dirname(bundle), path.dirname(d.data()[0]));
    assert.equal(mode(bundle), 0o600);
    assert.equal(mode(d.p('keys')), 0o700);
    assert.equal(mode(d.data()[0]), 0o600, 'the data bundle is every customer\'s data: root only as well');
    assert.equal(mode(d.p('backups')), 0o700);

    const inside = unpack(bundle, d.p('unpacked-keys'));
    assert.equal(fs.readFileSync(path.join(inside, 'secret.key'), 'utf8').trim(), template.key);
    assert.equal(fs.readFileSync(path.join(inside, 'server.env'), 'utf8'), fs.readFileSync(d.envFile, 'utf8'));
    assert.match(fs.readFileSync(path.join(inside, 'asterisk/manager.conf'), 'utf8'), new RegExp(ENV_SECRETS.AMI_PASSWORD));
    for (const rel of filesUnder(inside)) assert.equal(mode(path.join(inside, rel)), 0o600, rel);

    const status = d.status();
    assert.equal(status.keys.state, 'written');
    assert.equal(status.keys.proof, 'proved', 'the key was tried on a stored credential before it was bundled');
    assert.equal(status.keys.sameDirectory, false);
  });

  test('on the same disk as the data: still written, and said loudly every run', () => {
    const d = deployment('same-disk');
    for (const run of [1, 2]) {
      const r = d.backup();
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /WARNING: THE KEY BUNDLE IS ON THE SAME DISK AS THE DATA BUNDLES/, `run ${run}`);
    }
    assert.equal(d.status().keys.sameFilesystem, true);
    assert.equal(d.keys().length, 1, 'a second run the same day replaces the first');
  });

  test('in the same directory as the data: still written, and said louder', () => {
    const d = deployment('same-dir');
    const r = d.backup({ BACKUP_KEY_DIR: d.p('backups') });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /WARNING: THE KEY BUNDLE IS IN THE SAME DIRECTORY AS THE DATA IT UNLOCKS/);
    assert.equal(d.status().keys.sameDirectory, true);
    assert.equal(fs.readdirSync(d.p('backups')).filter((n) => n.endsWith('.tar.gz')).length, 2);
  });

  test('a key set in server/.env, or handed to the portal by its unit, is in the key bundle and not the data bundle', () => {
    const d = deployment('env-key', { keyIn: 'env' });
    fs.mkdirSync(d.p('host/etc/systemd/system/phonesystem.service.d'));
    fs.writeFileSync(d.p('host/etc/systemd/system/phonesystem.service.d/key.conf'), `[Service]\nEnvironment=SECRET_KEY=${UNIT_KEY}\n`);
    const r = d.backup();
    assert.equal(r.status, 0, r.out);
    assert.equal(d.status().keys.keySource, 'env');
    assert.equal(d.status().keys.proof, 'proved');

    const data = unpack(d.data()[0], d.p('unpacked'));
    assert.deepEqual(holding(data, [UNIT_KEY]), []);
    const keys = unpack(d.keys()[0], d.p('unpacked-keys'));
    assert.ok(!fs.existsSync(path.join(keys, 'secret.key')), 'there is no key file to bundle');
    assert.match(fs.readFileSync(path.join(keys, 'server.env'), 'utf8'), new RegExp(`SECRET_KEY=${UNIT_KEY}`));
    assert.ok(fs.existsSync(path.join(keys, 'host/etc/systemd/system/phonesystem.service.d/key.conf')));
  });

  test('a key that does not open the database is bundled, and said to be the wrong one', () => {
    const d = deployment('wrong-key');
    fs.writeFileSync(d.p('data/secret.key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    const r = d.backup();
    assert.equal(r.status, 0, 'the database itself is backed up');
    assert.match(r.out, /THE ENCRYPTION KEY ON THIS SERVER DOES NOT OPEN THE PASSWORDS STORED IN THE DATABASE/);
    assert.equal(d.status().keys.proof, 'wrong-key');
  });
});

describe('how many are kept', () => {
  test('the newest of each of the last days, then of each of the weeks before, and the rest are removed', () => {
    const d = deployment('retention');
    // One a night for the forty nights before this one, and a second on one
    // of them, earlier the same night.
    const old = [];
    for (let days = 1; days <= 40; days++) old.push(oldBundle(d, days));
    const earlier = oldBundle(d, 2, { hour: 1 });

    const r = d.backup({ BACKUP_KEEP_DAILY: '3', BACKUP_KEEP_WEEKLY: '2' });
    assert.equal(r.status, 0, r.out);
    const kept = d.data();
    const [fresh] = kept.slice(-1);
    assert.ok(read(path.join(unpack(fresh, d.p('unpacked')), 'phonesystem.db'), (db) => COUNTS(db).accounts) > 0, 'the newest is the one just taken');

    // Tonight's and the two nights before it; then the newest of each of the
    // two weeks before the weeks those are in.
    const dayOf = (file) => /-(\d{8})T/.exec(file)[1];
    const days = kept.map(dayOf);
    assert.equal(kept.length, 5, kept.map((f) => path.basename(f)).join('\n'));
    assert.equal(new Set(days).size, 5, 'one a day');
    assert.ok(kept.includes(old[0]) && kept.includes(old[1]), 'the two nights before tonight');
    assert.ok(!kept.includes(earlier), 'the earlier of two the same night is not the one kept');
    const weekly = kept.slice(0, 2).map((f) => new Date(`${dayOf(f).replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3')}T12:00:00Z`));
    for (const at of weekly) assert.equal(at.getUTCDay(), 0, `a weekly copy is its week's last night, a Sunday: ${at.toISOString()}`);
    assert.equal((weekly[1] - weekly[0]) / 86_400_000, 7, 'two weeks running');
    assert.equal(d.status().data.kept, 5);
    assert.equal(d.status().data.pruned.length, 37);
  });

  test('never the only good one: a run that fails removes nothing, however old what is there', () => {
    const d = deployment('last-good');
    assert.equal(d.backup().status, 0);
    const [good] = d.data();
    // The good one is now a year old by its name, and the count is one.
    const aged = path.join(path.dirname(good), 'phonesystem-data-20251209T033000Z.tar.gz');
    fs.renameSync(good, aged);

    const refused = d.backup({ BACKUP_KEEP_DAILY: '1', BACKUP_KEEP_WEEKLY: '0', BACKUP_MIN_FREE_MB: '999999999' });
    assert.equal(refused.status, 1);
    assert.deepEqual(d.data(), [aged], 'the old one is still the only one, and still there');

    // And a run that works replaces it, as the count says.
    const worked = d.backup({ BACKUP_KEEP_DAILY: '1', BACKUP_KEEP_WEEKLY: '0' });
    assert.equal(worked.status, 0, worked.out);
    assert.equal(d.data().length, 1);
    assert.ok(!d.data().includes(aged));
  });

  test('a count that is not a number is not "keep none"', () => {
    const d = deployment('bad-count');
    oldBundle(d, 1);
    const r = d.backup({ BACKUP_KEEP_DAILY: 'none', BACKUP_KEEP_WEEKLY: '-1' });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /BACKUP_KEEP_DAILY=none is not a whole number of at least 1; using 14/);
    assert.equal(d.data().length, 2);
  });
});

describe('a backup that should not be kept', () => {
  test('one that would leave the disk too full is refused: nothing written, nothing removed, and it is recorded', () => {
    const d = deployment('low-disk');
    assert.equal(d.backup().status, 0);
    const before = d.status();
    const had = fs.readdirSync(d.p('backups')).sort();

    const r = d.backup({ BACKUP_MIN_FREE_MB: '999999999' });
    assert.equal(r.status, 1, 'no usable data bundle came of the run');
    assert.match(r.out, /NO BACKUP WAS TAKEN: there is .* free where .* is, and this backup needs up to .* and must leave .* free/);
    assert.match(r.out, /The last good one is still .*phonesystem-data-/);
    assert.deepEqual(fs.readdirSync(d.p('backups')).sort(), had, 'no bundle, and nothing half-made left behind');

    const status = d.status();
    assert.equal(status.ok, false);
    assert.equal(status.refused, true);
    assert.match(status.error, /must leave .* free/);
    assert.deepEqual(status.lastGood, before.lastGood, 'the last good backup is still the one it was');
  });

  test('a snapshot that fails the integrity check is not kept', () => {
    const d = deployment('corrupt');
    assert.equal(d.backup().status, 0);
    const good = d.data();

    // A row that breaks its own table's rule: SQLite copies it faithfully
    // and its integrity check objects to it, as it would to a damaged page.
    read(d.db, (db) => {
      db.exec('CREATE TABLE damaged (n INTEGER CHECK (n > 0))');
      db.pragma('ignore_check_constraints = ON');
      db.exec('INSERT INTO damaged VALUES (-1)');
    });

    const r = d.backup();
    assert.equal(r.status, 1);
    assert.match(r.out, /NO BACKUP WAS TAKEN: the copy of the database failed SQLite's integrity check \(CHECK constraint failed in damaged\), so it was not kept/);
    assert.deepEqual(d.data(), good, 'the good one from before is the only one');
    assert.deepEqual(fs.readdirSync(d.p('backups')).filter((n) => !n.endsWith('.tar.gz')), [], 'nothing half-made left behind');
    assert.equal(d.status().ok, false);
    assert.equal(d.status().refused, false);
    assert.equal(d.status().lastGood.file, good[0]);
  });

  test('no database where server/.env says: said, and nothing is created there', () => {
    const d = deployment('no-db');
    fs.rmSync(d.db);
    const r = d.backup();
    assert.equal(r.status, 1);
    assert.match(r.out, /NO BACKUP WAS TAKEN: there is no database at /);
    assert.ok(!fs.existsSync(d.db), 'an empty database was not made in its place');
    assert.equal(d.status().lastGood, null);
  });

  test('what a run that died left half-made is removed by the next, and a second run does not start over the first', () => {
    const d = deployment('leftovers');
    fs.mkdirSync(d.p('backups/.staging-20261201T031500Z'), { recursive: true });
    fs.writeFileSync(d.p('backups/.staging-20261201T031500Z/phonesystem.db'), 'half a database');
    fs.writeFileSync(d.p('backups/phonesystem-data-20261201T031500Z.tar.gz.partial'), 'half a bundle');
    assert.equal(d.backup().status, 0);
    assert.deepEqual(fs.readdirSync(d.p('backups')).filter((n) => !/^phonesystem-data-\d{8}T\d{6}Z\.tar\.gz$/.test(n)), []);

    // A lock held by a process that is running: this one.
    fs.writeFileSync(d.p('backups/.backup.lock'), String(process.pid));
    const second = d.backup();
    assert.equal(second.status, 0);
    assert.match(second.out, /Another backup is running/);
    assert.equal(d.data().length, 1);
  });
});

describe('the status file', () => {
  test('says when it ran, what it wrote and how large, what it skipped and why -- and holds no secret', () => {
    const d = deployment('status');
    const started = Date.now();
    const r = d.backup();
    assert.equal(r.status, 0, r.out);

    const file = d.p('state/backup-status.json');
    assert.equal(mode(file), 0o644, 'the doctor reads it as the service account');
    const status = d.status();
    assert.equal(status.version, 1);
    assert.equal(status.ok, true);
    assert.equal(status.error, null);
    assert.ok(Math.abs(new Date(status.startedAt) - started) < 60_000);
    assert.ok(new Date(status.finishedAt) >= new Date(status.startedAt));

    const [bundle] = d.data();
    assert.equal(status.lastGood.file, bundle);
    assert.equal(status.lastGood.bytes, fs.statSync(bundle).size);
    assert.equal(status.lastGood.at, status.startedAt);
    assert.deepEqual(status.lastGood.counts, template.counts);
    assert.equal(status.keys.file, d.keys()[0]);
    assert.equal(status.keys.bytes, fs.statSync(d.keys()[0]).size);

    const skipped = Object.fromEntries(status.skipped.map((s) => [s.what, s.why]));
    assert.equal(skipped['call recordings, voicemail and faxes'], 'BACKUP_MEDIA_DIR is not set');
    assert.ok(status.skipped.some((s) => /manager\.conf/.test(s.what) && /key bundle/.test(s.why)));
    assert.equal(status.media.state, 'not-configured');
    assert.equal(status.offsite.configured, false);

    const text = fs.readFileSync(file, 'utf8');
    for (const secret of secrets()) assert.ok(!text.includes(secret));
  });
});

describe('recordings, voicemail and faxes', () => {
  test('with no destination named they are skipped, and that is said every run', () => {
    const d = deployment('no-media');
    for (const run of [1, 2]) {
      const r = d.backup();
      assert.equal(r.status, 0);
      assert.match(r.out, /NOT BACKED UP: call recordings, voicemail and faxes\. No destination is named for them/, `run ${run}`);
    }
  });

  test('with one named they are copied, and the next night an unchanged file is not copied again', () => {
    const d = deployment('media');
    const media = d.p('media');
    fs.mkdirSync(media);
    const first = d.backup({ BACKUP_MEDIA_DIR: media });
    assert.equal(first.status, 0, first.out);
    let status = d.status().media;
    assert.equal(status.state, 'copied');
    assert.equal(status.files, 5);
    assert.equal(status.copied, 5);
    assert.equal(status.linked, 0);

    const [copy] = fs.readdirSync(media);
    for (const rel of ['recordings/2026/12/call-1.wav', 'recordings/2026/12/call-2.wav', 'voicemail/default/1001/INBOX/msg0000.wav', 'fax/fax-1.tif', 'chat/1/0a1b.enc']) {
      assert.ok(fs.existsSync(path.join(media, copy, rel)), rel);
    }
    assert.ok(!fs.existsSync(path.join(media, copy, 'voicemail/default/1001/secret.conf')), 'a mailbox PIN in clear is not copied');
    assert.equal(mode(path.join(media, copy)), 0o700);

    // That copy becomes last night's. Since then: one recording added, one
    // deleted by retention, one message changed.
    const lastNight = '20261208T033000Z';
    fs.renameSync(path.join(media, copy), path.join(media, lastNight));
    fs.writeFileSync(d.p('spool/monitor/2026/12/call-3.wav'), 'RIFF call three');
    fs.rmSync(d.p('spool/monitor/2026/12/call-2.wav'));
    fs.writeFileSync(d.p('spool/voicemail/default/1001/INBOX/msg0000.wav'), 'RIFF a message, sealed since');

    const second = d.backup({ BACKUP_MEDIA_DIR: media });
    assert.equal(second.status, 0, second.out);
    status = d.status().media;
    assert.equal(status.files, 5);
    assert.equal(status.copied, 2, 'the new recording and the changed message');
    assert.equal(status.linked, 3, 'the rest cost nothing');
    assert.match(second.out, /2 new or changed .* 3 unchanged and not copied again/);

    const tonight = fs.readdirSync(media).filter((n) => n !== lastNight)[0];
    const ino = (copyName, rel) => fs.statSync(path.join(media, copyName, rel)).ino;
    assert.equal(ino(tonight, 'recordings/2026/12/call-1.wav'), ino(lastNight, 'recordings/2026/12/call-1.wav'), 'the same file on disk, not a second copy');
    assert.equal(ino(tonight, 'fax/fax-1.tif'), ino(lastNight, 'fax/fax-1.tif'));
    assert.notEqual(ino(tonight, 'voicemail/default/1001/INBOX/msg0000.wav'), ino(lastNight, 'voicemail/default/1001/INBOX/msg0000.wav'));
    assert.equal(fs.readFileSync(path.join(media, lastNight, 'voicemail/default/1001/INBOX/msg0000.wav'), 'utf8'), 'RIFF a message', 'last night\'s copy is as it was');
    // Each night's copy is whole on its own: the deleted recording is in
    // last night's and not in tonight's.
    assert.ok(fs.existsSync(path.join(media, lastNight, 'recordings/2026/12/call-2.wav')));
    assert.ok(!fs.existsSync(path.join(media, tonight, 'recordings/2026/12/call-2.wav')));
  });

  test('a copy a stopped run left unfinished is carried on from, not started again, and is not left behind', () => {
    const d = deployment('media-resume');
    const media = d.p('media');
    fs.mkdirSync(media);
    assert.equal(d.backup({ BACKUP_MEDIA_DIR: media }).status, 0);
    const [copy] = fs.readdirSync(media);
    // The same copy, as a run stopped before the end would have left it.
    fs.renameSync(path.join(media, copy), path.join(media, '20261208T033000Z'));
    fs.rmSync(path.join(media, '20261208T033000Z', '.complete'));
    fs.rmSync(path.join(media, '20261208T033000Z', 'fax'), { recursive: true });

    const r = d.backup({ BACKUP_MEDIA_DIR: media });
    assert.equal(r.status, 0, r.out);
    assert.equal(d.status().media.copied, 1, 'only what the stopped run had not reached');
    assert.equal(d.status().media.linked, 4);
    assert.equal(fs.readdirSync(media).length, 1, 'the unfinished one is gone');
  });

  test('a destination inside the recordings is refused, and the database is backed up all the same', () => {
    const d = deployment('media-inside');
    const r = d.backup({ BACKUP_MEDIA_DIR: d.p('spool/monitor/backup') });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /NOT COPIED this time: call recordings, voicemail and faxes -- BACKUP_MEDIA_DIR .* is inside the recordings directory/);
    assert.equal(d.status().media.state, 'failed');
    assert.ok(!fs.existsSync(d.p('spool/monitor/backup')));
    assert.equal(d.data().length, 1);
  });

  test('a destination with no room is refused, and the database is backed up all the same', () => {
    const d = deployment('media-full');
    // Room enough for the bundle, by a floor the scratch disk can meet, and
    // not for the media, by one it cannot: two runs, so the floor can differ.
    assert.equal(d.backup().status, 0);
    fs.mkdirSync(d.p('media'));
    const r = d.backup({ BACKUP_MEDIA_DIR: d.p('media'), BACKUP_MIN_FREE_MB: '999999999' });
    assert.equal(r.status, 1, 'the same floor refuses the bundle too, on the same disk');
    assert.match(r.out, /NOT COPIED this time: call recordings, voicemail and faxes -- there is .* free/);
    assert.equal(d.status().media.state, 'refused');
    assert.deepEqual(fs.readdirSync(d.p('media')), []);
  });
});

describe('a second place', () => {
  test('with none named the backup succeeds here, and says it is nowhere else', () => {
    const d = deployment('no-offsite');
    const r = d.backup();
    assert.equal(r.status, 0);
    assert.match(r.out, /NOT SENT ANYWHERE: every copy is on this server/);
  });

  test('the bundles are sent with rsync and rclone, which are given a target and none of the portal\'s secrets', () => {
    const d = deployment('offsite');
    d.tool('rsync');
    d.tool('rclone');
    const r = d.backup({
      BACKUP_OFFSITE_RSYNC: 'backup@backup.example.test:/srv/phonesystem',
      BACKUP_OFFSITE_RCLONE: 'offsite:bucket/phonesystem',
      BACKUP_KEYS_OFFSITE_RSYNC: 'keys@keys.example.test:/srv/keys',
    });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /Sent the data bundles to backup@backup\.example\.test:\/srv\/phonesystem \(rsync\)/);
    assert.match(r.out, /Sent the data bundles to offsite:bucket\/phonesystem \(rclone\)/);
    assert.match(r.out, /Sent the key bundles to keys@keys\.example\.test:\/srv\/keys \(rsync\)/);

    // Each send is a copy, never a mirror: nothing at the far end is removed
    // by it. The key bundles went from their own directory, to their own
    // target, and without a password prompt to hang on.
    const rsync = d.calls('rsync');
    const sends = rsync.filter((c) => !c.includes('--list-only'));
    assert.equal(sends.length, 2, 'the data bundles, then the key bundles');
    for (const call of rsync) assert.ok(!call.includes('--delete'), call.join(' '));
    const keySend = sends[1];
    assert.deepEqual(keySend.slice(-2), [`${d.p('keys')}/`, 'keys@keys.example.test:/srv/keys']);
    assert.deepEqual(keySend.slice(keySend.indexOf('--include'), keySend.indexOf('--include') + 4), ['--include', 'phonesystem-keys-*.tar.gz', '--exclude', '*']);
    assert.ok(keySend.includes('ssh -o BatchMode=yes -o ConnectTimeout=20'));
    const rclone = d.calls('rclone');
    assert.deepEqual(rclone[0].slice(0, 5), ['copy', d.p('backups'), 'offsite:bucket/phonesystem', '--include', 'phonesystem-data-*.tar.gz']);
    assert.ok(!rclone.some((c) => c[0] === 'sync'), 'rclone sync would delete at the far end what is not here');

    // server/.env has been read by then. None of it is handed on.
    for (const tool of ['rsync', 'rclone']) {
      const seen = fs.readFileSync(d.p(`${tool}.env`), 'utf8');
      for (const secret of secrets()) assert.ok(!seen.includes(secret), `${tool} was not given a secret`);
      assert.doesNotMatch(seen, /JWT_SECRET|AMI_PASSWORD|TELNYX_API_KEY|DB_PATH/);
    }

    const status = d.status();
    assert.equal(status.offsite.ok, true);
    assert.deepEqual(status.offsite.results.map((x) => [x.tool, x.target, x.ok]), [
      ['rsync', 'backup@backup.example.test:/srv/phonesystem', true],
      ['rclone', 'offsite:bucket/phonesystem', true],
    ]);
    assert.equal(status.keysOffsite.ok, true);
    assert.match(status.keys.copiedOffServer.how, /sent to keys@keys\.example\.test/);
  });

  test('a send that fails is said and recorded, and the backup here still counts', () => {
    const d = deployment('offsite-fails');
    d.tool('rsync', 'echo "backup@backup.example.test: Permission denied (publickey)." >&2; exit 255');
    const r = d.backup({ BACKUP_OFFSITE_RSYNC: 'backup@backup.example.test:/srv/phonesystem' });
    assert.equal(r.status, 0, 'a usable data bundle was produced');
    assert.match(r.out, /NOT SENT: the data bundles did not reach backup@backup\.example\.test:\/srv\/phonesystem -- .*Permission denied \(publickey\)/);
    const status = d.status();
    assert.equal(status.ok, true);
    assert.equal(status.offsite.ok, false);
    assert.equal(status.offsite.lastOkAt, null);
    assert.match(status.offsite.results[0].detail, /Permission denied/);
  });

  test('a tool that is not installed is said to be not installed', () => {
    const d = deployment('offsite-missing');
    // Only what the backup itself needs is on PATH, so this does not depend
    // on whether the machine running the tests has rsync.
    for (const cmd of ['tar', 'gzip']) {
      const real = spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).stdout.trim();
      fs.symlinkSync(real, d.p('bin', cmd));
    }
    const r = d.backup({ PATH: d.p('bin'), BACKUP_OFFSITE_RSYNC: 'backup@backup.example.test:/srv/phonesystem' });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /NOT SENT: .* rsync is not installed on this server/);
  });

  test('a target that rsync would take for an option is not handed to it', () => {
    const d = deployment('offsite-option');
    d.tool('rsync');
    const r = d.backup({ BACKUP_OFFSITE_RSYNC: '-e sh -c id' });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /BACKUP_OFFSITE_RSYNC is not a target rsync or rclone can be given/);
    assert.ok(!fs.existsSync(d.p('rsync.args')), 'rsync was not run');
    assert.match(r.out, /NOT SENT ANYWHERE/);
  });

  test('key bundles sent to the same place as the data are sent, and said to be', () => {
    const d = deployment('offsite-same');
    d.tool('rsync');
    const target = 'backup@backup.example.test:/srv/phonesystem';
    const r = d.backup({ BACKUP_OFFSITE_RSYNC: target, BACKUP_KEYS_OFFSITE_RSYNC: target });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /WARNING: THE KEY BUNDLES ARE SENT TO THE SAME PLACE AS THE DATA BUNDLES/);
  });
});

describe('--keys-copied', () => {
  test('records that this key has been taken off the server, until the key changes', () => {
    const d = deployment('ack');
    assert.equal(d.backup().status, 0);
    assert.equal(d.status().keys.copiedOffServer, null);

    const ack = d.backup({}, ['--keys-copied']);
    assert.equal(ack.status, 0, ack.out);
    assert.match(ack.out, /Recorded: the encryption key .* has been copied off this server/);
    assert.equal(d.status().keys.copiedOffServer.how, 'by hand', 'the doctor knows at once, not after the next backup');
    assert.equal(d.data().length, 1, 'it does not take a backup');

    assert.equal(d.backup().status, 0);
    assert.equal(d.status().keys.copiedOffServer.how, 'by hand');

    fs.writeFileSync(d.p('data/secret.key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    assert.equal(d.backup().status, 0);
    assert.equal(d.status().keys.copiedOffServer, null, 'a different key has not been copied anywhere');
  });
});

describe('verify', () => {
  test('a backup and its key: opens, checks, counts, and proves the key by opening a credential', () => {
    const d = deployment('verify');
    assert.equal(d.backup().status, 0);
    const before = { db: sha(d.db), bundle: sha(d.data()[0]) };

    const r = d.restore(['verify', d.data()[0], '--keys', d.keys()[0]]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /the database opens and passes SQLite's integrity check/);
    assert.match(r.out, new RegExp(`it holds ${template.counts.accounts} account\\(s\\), ${template.counts.lines} line\\(s\\), ${template.counts.numbers} number\\(s\\), ${template.counts.invoices} invoice\\(s\\), as it did`));
    assert.match(r.out, /opens a stored credential \(devices\.sip_password\): it is the key for this database/);
    assert.match(r.out, /This backup can be restored\. Nothing on this server was changed\./);

    assert.deepEqual({ db: sha(d.db), bundle: sha(d.data()[0]) }, before);
    assert.deepEqual(fs.readdirSync(d.p('scratch')), [], 'what it unpacked is gone');
    assert.ok(!fs.existsSync(d.p('keep')));
  });

  test('--latest finds the newest of each without being told', () => {
    const d = deployment('verify-latest');
    oldBundle(d, 3);
    assert.equal(d.backup().status, 0);
    const r = d.restore(['verify', '--latest']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, new RegExp(`Checking ${d.data().slice(-1)[0].replace(/[.]/g, '\\.')}`));
    assert.match(r.out, /it is the key for this database/);
  });

  test('a key set in server/.env proves itself the same way', () => {
    const d = deployment('verify-env', { keyIn: 'env' });
    assert.equal(d.backup().status, 0);
    const r = d.restore(['verify', d.data()[0], '--keys', d.keys()[0]]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /it is the key for this database/);
  });

  test('the wrong key fails, loudly', () => {
    const d = deployment('verify-right');
    const other = deployment('verify-other');
    fs.writeFileSync(other.p('data/secret.key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    assert.equal(d.backup().status, 0);
    assert.equal(other.backup().status, 0);

    const r = d.restore(['verify', d.data()[0], '--keys', other.keys()[0]]);
    assert.equal(r.status, 1);
    assert.match(r.out, /THIS BACKUP CANNOT BE RELIED ON: THE KEY IN .* DOES NOT OPEN THIS DATABASE\./);
    assert.match(r.out, /could not read back one SIP password/);
    assert.doesNotMatch(r.out, /This backup can be restored/);

    // And a key bundle with no key in it at all.
    fs.rmSync(other.p('data/secret.key'));
    fs.rmSync(other.keys()[0]);
    assert.equal(other.backup().status, 0);
    const none = d.restore(['verify', d.data()[0], '--keys', other.keys()[0]]);
    assert.equal(none.status, 1);
    assert.match(none.out, /It holds no usable key at all/);
  });

  test('without a key bundle the key is said not to have been checked', () => {
    const d = deployment('verify-nokey');
    assert.equal(d.backup().status, 0);
    const r = d.restore(['verify', d.data()[0]]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /THE KEY WAS NOT CHECKED/);
    assert.doesNotMatch(r.out, /This backup can be restored/);
  });

  test('a damaged bundle, a bundle whose database was changed, and the two bundles the wrong way round all fail', () => {
    const d = deployment('verify-damaged');
    assert.equal(d.backup().status, 0);
    const [bundle] = d.data();

    const cut = d.p('cut.tar.gz');
    fs.writeFileSync(cut, fs.readFileSync(bundle).subarray(0, 20_000));
    const truncated = d.restore(['verify', cut]);
    assert.equal(truncated.status, 1);
    assert.match(truncated.out, /THIS BACKUP CANNOT BE RELIED ON: .* is not a backup this can read/);

    // The same bundle with one row gone from its database: it still opens
    // and still passes SQLite's check, and it is not what was backed up.
    const inside = unpack(bundle, d.p('tampered'));
    read(path.join(inside, 'phonesystem.db'), (db) => db.exec('DELETE FROM invoices WHERE id = (SELECT max(id) FROM invoices)'));
    const tampered = d.p('tampered.tar.gz');
    assert.equal(spawnSync('tar', ['-czf', tampered, '-C', inside, '.']).status, 0);
    const changed = d.restore(['verify', tampered]);
    assert.equal(changed.status, 1);
    assert.match(changed.out, /THIS BACKUP CANNOT BE RELIED ON: the database in the bundle is not the one that was put into it/);

    const swapped = d.restore(['verify', d.keys()[0], '--keys', bundle]);
    assert.equal(swapped.status, 1);
    assert.match(swapped.out, /is a key bundle, not a data bundle/);
    assert.deepEqual(fs.readdirSync(d.p('scratch')), []);
  });
});

describe('restore', () => {
  /** A deployment with a backup, and one invoice deleted since: what a restore is for. */
  function damagedSince(name, options) {
    const d = deployment(name, options);
    assert.equal(d.backup().status, 0);
    read(d.db, (db) => db.exec('DELETE FROM invoices'));
    return d;
  }

  test('refuses while the portal is running, and changes nothing', () => {
    const d = damagedSince('restore-running');
    const before = sha(d.db);
    fs.writeFileSync(d.p('unit-state'), 'active\n');
    const r = d.restore(['restore', d.data()[0], '--keys', d.keys()[0]]);
    assert.equal(r.status, 1);
    assert.match(r.out, /NOT RESTORED -- nothing on this server was changed: phonesystem\.service is active/);
    assert.match(r.out, /sudo systemctl stop phonesystem\.service phonesystem-sync\.timer phonesystem-sync\.service\n/);
    assert.equal(sha(d.db), before);
    assert.deepEqual(fs.readdirSync(d.p('data')).filter((n) => /before-restore|restoring/.test(n)), []);
    assert.match(fs.readFileSync(d.p('systemctl.log'), 'utf8'), /^is-active phonesystem\.service$/m);
  });

  test('refuses when systemd cannot be asked, until told the portal is stopped', () => {
    const d = damagedSince('restore-unasked');
    fs.writeFileSync(d.p('unit-state'), '');
    const r = d.restore(['restore', d.data()[0]]);
    assert.equal(r.status, 1);
    assert.match(r.out, /systemd could not be asked whether the portal is running/);
    assert.equal(read(d.db, COUNTS).invoices, 0, 'nothing was changed');

    const told = d.restore(['restore', d.data()[0], '--service-stopped']);
    assert.equal(told.status, 0, told.out);
    assert.equal(read(d.db, COUNTS).invoices, template.counts.invoices);
  });

  test('moves the database that was there aside, puts the backup in its place as it was owned, and says what to run next', () => {
    const d = damagedSince('restore');
    fs.chmodSync(d.db, 0o640);
    // Owned by the service account, where this may say so.
    const owner = process.getuid() === 0 ? { uid: 12345, gid: 23456 } : null;
    if (owner) fs.chownSync(d.p('data'), owner.uid, owner.gid);
    const was = sha(d.db);
    const hadLog = fs.existsSync(`${d.db}-wal`);

    const r = d.restore(['restore', d.data()[0]]);
    assert.equal(r.status, 0, r.out);

    // What was there is still there, under another name, log and all.
    const aside = fs.readdirSync(d.p('data')).filter((n) => /^phonesystem\.db\.before-restore-\d{8}T\d{6}Z$/.test(n));
    assert.equal(aside.length, 1);
    assert.equal(sha(d.p('data', aside[0])), was);
    assert.equal(fs.existsSync(d.p('data', `${aside[0]}-wal`)), hadLog);
    assert.ok(!fs.existsSync(`${d.db}-wal`) && !fs.existsSync(`${d.db}-shm`), 'no log of the old database is left beside the new one');
    assert.equal(read(d.p('data', aside[0]), COUNTS).invoices, 0, 'and it still opens as what it was');

    // What is there now is the backup.
    read(d.db, (db) => {
      assert.deepEqual(COUNTS(db), template.counts);
      assert.deepEqual(db.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
    });
    assert.equal(mode(d.db), 0o640);
    if (owner) assert.deepEqual([fs.statSync(d.db).uid, fs.statSync(d.db).gid], [owner.uid, owner.gid]);
    assert.equal(fs.readFileSync(d.p('data/audit.log'), 'utf8'), '{"at":"2026-12-08T10:00:00.000Z","action":"extension.update"}\n');
    assert.equal(mode(d.p('data/audit.log')), 0o600);

    // SELinux's labels are put right on it, where SELinux is.
    assert.match(fs.readFileSync(d.p('restorecon.log'), 'utf8'), new RegExp(`^-RF ${d.p('data')}$`, 'm'));

    // The next commands, in the order they are to be run.
    const start = r.out.indexOf('sudo systemctl start phonesystem ');
    const sync = r.out.indexOf('sudo systemctl start phonesystem-sync.timer phonesystem-sync ');
    const doctor = r.out.indexOf(`sudo node ${path.join(ROOT, 'scripts', 'asterisk-doctor.mjs')}`);
    assert.ok(start > 0 && sync > start && doctor > sync, r.out);
    assert.match(r.out, /Moved aside, not deleted/);

    // /etc is not touched unasked: the switch's files are laid out to copy from.
    const [kept] = fs.readdirSync(d.p('keep'));
    assert.ok(fs.existsSync(d.p('keep', kept, 'asterisk/pjsip.conf')));
    assert.ok(fs.existsSync(d.p('keep', kept, 'host/etc/nginx/conf.d/portal.conf')));
    assert.equal(mode(d.p('keep', kept)), 0o700);
    assert.ok(!fs.existsSync(`${d.p('etc/asterisk')}.before-restore-${kept.replace('phonesystem-restored-', '')}`));
  });

  test('onto a server with nothing on it: the configuration, the key and the database come back, each as it must be', () => {
    const d = deployment('restore-blank');
    assert.equal(d.backup().status, 0);
    const [data] = d.data();
    const [keys] = d.keys();
    const env = fs.readFileSync(d.envFile, 'utf8');
    // The server is gone: no data directory, no server/.env, and an
    // /etc/asterisk with nothing in it but what a fresh install put there.
    fs.rmSync(d.p('data'), { recursive: true });
    fs.rmSync(d.envFile);
    fs.rmSync(d.p('etc/asterisk'), { recursive: true });
    fs.mkdirSync(d.p('etc/asterisk'));
    fs.writeFileSync(d.p('etc/asterisk/pjsip.conf'), '; the sample\n');

    const r = d.restore(['restore', data, '--keys', keys, '--switch-config']);
    assert.equal(r.status, 0, r.out);

    assert.equal(fs.readFileSync(d.envFile, 'utf8'), env);
    assert.equal(mode(d.envFile), 0o600);
    assert.equal(fs.readFileSync(d.p('data/secret.key'), 'utf8').trim(), template.key);
    assert.equal(mode(d.p('data/secret.key')), 0o600);
    assert.deepEqual(read(d.db, COUNTS), template.counts);

    // The switch's hand-installed files are back, the AMI password with
    // them, and the sample that was there was copied aside first.
    assert.equal(fs.readFileSync(d.p('etc/asterisk/pjsip.conf'), 'utf8'), '#include "pjsip.d/*.conf"\n');
    assert.equal(mode(d.p('etc/asterisk/extensions.conf')), 0o640);
    assert.match(fs.readFileSync(d.p('etc/asterisk/manager.conf'), 'utf8'), new RegExp(ENV_SECRETS.AMI_PASSWORD));
    const aside = fs.readdirSync(d.p('etc')).find((n) => /^asterisk\.before-restore-/.test(n));
    assert.equal(fs.readFileSync(d.p('etc', aside, 'pjsip.conf'), 'utf8'), '; the sample\n');
    assert.match(fs.readFileSync(d.p('restorecon.log'), 'utf8'), new RegExp(` ${d.p('etc/asterisk')}$`, 'm'));

    // And the portal can read its credentials: the restored key opens the
    // restored database, by the server's own code.
    const opened = spawnSync(process.execPath, ['--input-type=module', '-e', `
      const { decrypt } = await import('./src/lib/secrets.js');
      const { default: Database } = await import('better-sqlite3');
      const db = new Database(process.env.DB_PATH, { readonly: true });
      const row = db.prepare("SELECT sip_password AS v FROM devices WHERE sip_password LIKE 'enc:v1:%' LIMIT 1").get();
      process.stdout.write(decrypt(row.v).length > 8 ? 'opened' : 'empty');
    `], { cwd: SERVER, env: { PATH: process.env.PATH, DB_PATH: d.db }, encoding: 'utf8' });
    assert.equal(opened.stdout, 'opened', opened.stderr);
  });

  test('without the key bundle, on a server whose key is not this backup\'s: refused before anything is touched', () => {
    const d = damagedSince('restore-nokey');
    const [bundle] = d.data();
    fs.writeFileSync(d.p('data/secret.key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    const before = sha(d.db);
    const r = d.restore(['restore', bundle]);
    assert.equal(r.status, 1);
    assert.match(r.out, /NOT RESTORED -- nothing on this server was changed: the key the portal would read after this restore does not open/);
    assert.match(r.out, /Give the key bundle that goes with this backup: --keys/);
    assert.equal(sha(d.db), before);

    // With it, the key that was there is moved aside, not written over.
    const wrong = fs.readFileSync(d.p('data/secret.key'), 'utf8');
    const ok = d.restore(['restore', bundle, '--keys', d.keys()[0]]);
    assert.equal(ok.status, 0, ok.out);
    assert.equal(fs.readFileSync(d.p('data/secret.key'), 'utf8').trim(), template.key);
    const aside = fs.readdirSync(d.p('data')).find((n) => /^secret\.key\.before-restore-/.test(n));
    assert.equal(fs.readFileSync(d.p('data', aside), 'utf8'), wrong);
  });

  test('a server/.env that differs from the backup\'s is kept unless asked, with the backup\'s beside it', () => {
    const d = damagedSince('restore-env');
    const backedUp = fs.readFileSync(d.envFile, 'utf8');
    const edited = `${backedUp}MAIL_FROM=changed-since@example.test\n`;
    fs.writeFileSync(d.envFile, edited, { mode: 0o600 });

    const kept = d.restore(['restore', d.data()[0], '--keys', d.keys()[0]]);
    assert.equal(kept.status, 0, kept.out);
    assert.equal(fs.readFileSync(d.envFile, 'utf8'), edited);
    assert.match(kept.out, /\.env: KEPT as it is here/);
    const beside = fs.readdirSync(d.p('app/server')).find((n) => /^\.env\.from-backup-/.test(n));
    assert.equal(fs.readFileSync(d.p('app/server', beside), 'utf8'), backedUp);
    assert.equal(mode(d.p('app/server', beside)), 0o600);

    const replaced = d.restore(['restore', d.data()[0], '--keys', d.keys()[0], '--replace-env']);
    assert.equal(replaced.status, 0, replaced.out);
    assert.equal(fs.readFileSync(d.envFile, 'utf8'), backedUp);
    const aside = fs.readdirSync(d.p('app/server')).find((n) => /^\.env\.before-restore-/.test(n));
    assert.equal(fs.readFileSync(d.p('app/server', aside), 'utf8'), edited, 'the one that was there is moved aside, not deleted');
  });

  test('a SECRET_KEY in the server/.env here that is not this backup\'s is caught before the portal starts on it', () => {
    const d = damagedSince('restore-shadow');
    fs.appendFileSync(d.envFile, 'SECRET_KEY=some-other-key-entirely\n');
    const before = sha(d.db);
    const r = d.restore(['restore', d.data()[0], '--keys', d.keys()[0]]);
    assert.equal(r.status, 1);
    assert.match(r.out, /sets a SECRET_KEY, which the portal uses in preference to secret\.key/);
    assert.match(r.out, /--replace-env/);
    assert.equal(sha(d.db), before);
  });

  test('a bundle that fails its check is not restored', () => {
    const d = damagedSince('restore-damaged');
    const cut = d.p('cut.tar.gz');
    fs.writeFileSync(cut, fs.readFileSync(d.data()[0]).subarray(0, 20_000));
    const r = d.restore(['restore', cut]);
    assert.equal(r.status, 1);
    assert.match(r.out, /NOT RESTORED -- nothing on this server was changed/);
    assert.equal(read(d.db, COUNTS).invoices, 0);
  });
});

describe('what the review found', () => {
  const has = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0;

  /**
   * ssh as far as rsync can tell: the remote command is run here, so the
   * real rsync is at both ends and "the other machine" is a directory.
   */
  function fakeSsh(d) {
    fs.writeFileSync(d.p('bin/ssh'), [
      '#!/bin/sh',
      'while [ $# -gt 0 ]; do',
      '  case "$1" in',
      '    -o|-l|-p) shift 2 ;;',
      '    -*) shift ;;',
      '    *) shift; break ;;',
      '  esac',
      'done',
      'exec sh -c "$*"',
      '',
    ].join('\n'), { mode: 0o755 });
  }

  /** Forty nights of bundles at the far end, none of them on this server, and a file that is not ours. */
  function farHistory(far) {
    fs.mkdirSync(far, { recursive: true });
    const names = [];
    for (let days = 1; days <= 40; days++) {
      const at = new Date(Date.now() - days * 86_400_000);
      const name = `phonesystem-data-${at.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}.tar.gz`;
      fs.writeFileSync(path.join(far, name), `from ${days} night(s) ago\n`);
      names.push(name);
    }
    fs.writeFileSync(path.join(far, 'notes.txt'), 'the owner\'s own file\n');
    return names;
  }

  /** What the far end must hold after one backup from an empty BACKUP_DIR, with 3 daily and 2 weekly. */
  function assertFarKept(far, history, d) {
    const there = fs.readdirSync(far).sort();
    const [tonight] = d.data().map((f) => path.basename(f));
    assert.ok(there.includes(tonight), 'tonight\'s bundle arrived');
    assert.ok(there.includes('notes.txt'), 'nothing that is not a bundle is touched');
    // The history this server no longer has is kept there, on the same count
    // as here: the two nights before tonight, then two weeks' newest.
    assert.ok(there.includes(history[0]) && there.includes(history[1]), there.join('\n'));
    assert.equal(there.filter((n) => n.startsWith('phonesystem-data-')).length, 5, there.join('\n'));
    assert.ok(!there.includes(history[39]), 'and what is past the count there is removed there');
  }

  test('a rebuilt server sending to a far end that holds more than it does keeps the far end\'s history (rsync)', { skip: !has('rsync') && 'rsync is not installed here' }, () => {
    const d = deployment('far-rsync');
    fakeSsh(d);
    const far = d.p('far');
    const history = farHistory(far);
    // BACKUP_DIR is empty: the state the rebuild runbook leaves a server in.
    const r = d.backup({ BACKUP_OFFSITE_RSYNC: `backup@far-host:${far}`, BACKUP_KEEP_DAILY: '3', BACKUP_KEEP_WEEKLY: '2' });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /Sent the data bundles to backup@far-host:.* \(rsync\); 36 older one\(s\) there removed on the same count as here/);
    assertFarKept(far, history, d);
    assert.deepEqual(d.status().offsite.results[0].pruned.length, 36);
    assert.deepEqual(fs.readdirSync(d.p('backups')).filter((n) => n.startsWith('.staging')), [], 'nothing of the removal left behind');

    // A second night: nothing more is removed than the count says.
    const again = d.backup({ BACKUP_OFFSITE_RSYNC: `backup@far-host:${far}`, BACKUP_KEEP_DAILY: '3', BACKUP_KEEP_WEEKLY: '2' });
    assert.equal(again.status, 0, again.out);
    assert.ok(fs.readdirSync(far).includes(history[0]));
  });

  test('a rebuilt server sending to a far end that holds more than it does keeps the far end\'s history (rclone)', { skip: !has('rclone') && 'rclone is not installed here' }, () => {
    const d = deployment('far-rclone');
    const far = d.p('far');
    const history = farHistory(far);
    fs.writeFileSync(d.p('rclone.conf'), '[offsite]\ntype = local\n', { mode: 0o600 });
    const r = d.backup({
      RCLONE_CONFIG: d.p('rclone.conf'), BACKUP_OFFSITE_RCLONE: `offsite:${far}`, BACKUP_KEEP_DAILY: '3', BACKUP_KEEP_WEEKLY: '2',
    });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /Sent the data bundles to offsite:.* \(rclone\); 36 older one\(s\) there removed/);
    assertFarKept(far, history, d);
  });

  test('a far end that cannot be listed: the bundles count as sent, and nothing there is removed', () => {
    const d = deployment('far-unlisted');
    d.tool('rsync', 'case "$*" in *--list-only*) echo "rsync: connection unexpectedly closed" >&2; exit 12 ;; esac; exit 0');
    const r = d.backup({ BACKUP_OFFSITE_RSYNC: 'backup@far-host:/srv/phonesystem' });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /Sent the data bundles to backup@far-host:\/srv\/phonesystem \(rsync\)\./);
    assert.match(r.out, /could not list what is there, so nothing there was removed/);
    assert.equal(d.status().offsite.ok, true);
    assert.ok(!d.calls('rsync').some((c) => c.includes('--delete')));
  });

  test('a target with the colon left out is not sent to: rsync and rclone would write it to this server\'s own disk', () => {
    const d = deployment('no-colon');
    d.tool('rsync');
    d.tool('rclone');
    const cwd = d.p('cwd');
    fs.mkdirSync(cwd);
    const r = node([BACKUP], { cwd, env: d.env({ BACKUP_OFFSITE_RSYNC: 'backup@other-host', BACKUP_OFFSITE_RCLONE: 'offsite/my-bucket/phonesystem' }) });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /BACKUP_OFFSITE_RSYNC=backup@other-host names no other machine/);
    assert.match(r.out, /BACKUP_OFFSITE_RCLONE=offsite\/my-bucket\/phonesystem names no rclone remote/);
    assert.match(r.out, /NOT SENT ANYWHERE/);
    assert.ok(!fs.existsSync(d.p('rsync.args')) && !fs.existsSync(d.p('rclone.args')), 'neither tool was run');
    assert.deepEqual(fs.readdirSync(cwd), []);
    assert.equal(d.status().offsite.configured, false);
    assert.ok(d.status().warnings.some((w) => /names no other machine/.test(w)));
  });

  test('push keys that server/.env names by path go in the key bundle, and come back on a blank server', () => {
    const d = deployment('push-keys');
    // One relative, measured from server/.env as the portal measures it;
    // one absolute.
    fs.mkdirSync(d.p('app/server/keys'));
    fs.writeFileSync(d.p('app/server/keys/AuthKey_ABC123.p8'), `-----BEGIN ${'PRIVATE KEY'}-----\n${APNS_P8}\n`, { mode: 0o600 });
    fs.mkdirSync(d.p('push'));
    fs.writeFileSync(d.p('push/fcm.json'), FCM_JSON, { mode: 0o600 });
    fs.appendFileSync(d.envFile, `APNS_KEY=keys/AuthKey_ABC123.p8\nFCM_SERVICE_ACCOUNT=${d.p('push/fcm.json')}\n`);

    const r = d.backup();
    assert.equal(r.status, 0, r.out);
    const keys = unpack(d.keys()[0], d.p('unpacked-keys'));
    assert.match(fs.readFileSync(path.join(keys, 'push/APNS_KEY'), 'utf8'), new RegExp(APNS_P8));
    assert.equal(fs.readFileSync(path.join(keys, 'push/FCM_SERVICE_ACCOUNT'), 'utf8'), FCM_JSON);
    const manifest = JSON.parse(fs.readFileSync(path.join(keys, 'MANIFEST.json'), 'utf8'));
    assert.equal(manifest.restoresTo['push/APNS_KEY'], d.p('app/server/keys/AuthKey_ABC123.p8'));
    assert.equal(manifest.restoresTo['push/FCM_SERVICE_ACCOUNT'], d.p('push/fcm.json'));
    assert.deepEqual(holding(unpack(d.data()[0], d.p('unpacked')), [APNS_P8, 'fcm-Zq7-0009']), [], 'not in the data bundle');

    // The server is gone, the push keys with it.
    const [data] = d.data();
    const [bundle] = d.keys();
    fs.rmSync(d.p('data'), { recursive: true });
    fs.rmSync(d.envFile);
    fs.rmSync(d.p('app/server/keys'), { recursive: true });
    fs.rmSync(d.p('push'), { recursive: true });
    const restored = d.restore(['restore', data, '--keys', bundle]);
    assert.equal(restored.status, 0, restored.out);
    assert.match(restored.out, /AuthKey_ABC123\.p8: put back from the backup \(APNS_KEY/);
    assert.match(fs.readFileSync(d.p('app/server/keys/AuthKey_ABC123.p8'), 'utf8'), new RegExp(APNS_P8));
    assert.equal(fs.readFileSync(d.p('push/fcm.json'), 'utf8'), FCM_JSON);
    assert.equal(mode(d.p('push/fcm.json')), 0o600);

    // One that is not where server/.env says is said, every run.
    fs.rmSync(d.p('push/fcm.json'));
    const missing = d.backup();
    assert.equal(missing.status, 0, missing.out);
    assert.match(missing.out, /WARNING: FCM_SERVICE_ACCOUNT names .*fcm\.json, and there is no file there/);
  });

  test('a media destination that is not there is not made: a share that is not mounted must not fill the system disk', () => {
    const d = deployment('media-unmounted');
    const media = d.p('mnt/backup/phonesystem-media');
    for (const run of [1, 2]) {
      const r = d.backup({ BACKUP_MEDIA_DIR: media });
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /NOT COPIED this time: call recordings, voicemail and faxes -- BACKUP_MEDIA_DIR is .*phonesystem-media, and there is no directory there/, `run ${run}`);
      assert.match(r.out, /sudo mkdir -m 700 /);
    }
    assert.ok(!fs.existsSync(d.p('mnt')), 'nothing was made where the share should be');
    assert.equal(d.status().media.state, 'missing');
    assert.equal(d.data().length, 1);
  });

  test('media on the disk the data bundles are on leaves room for the next database backup', () => {
    const d = deployment('media-reserve');
    // A database of 48 MB, and a recording of 200 MB that takes no room
    // until it is copied: the copy may not take what tomorrow's backup needs.
    read(d.db, (db) => db.exec('CREATE TABLE ballast (b BLOB); INSERT INTO ballast VALUES (zeroblob(48 * 1024 * 1024));'));
    const big = d.p('spool/monitor/2026/12/long-call.wav');
    fs.closeSync(fs.openSync(big, 'w'));
    fs.truncateSync(big, 200 * 1024 * 1024);
    const media = d.p('media');
    fs.mkdirSync(media);
    // A floor that leaves 200 MB + 24 MB to write: room for the recording
    // alone, not for it and twice the database.
    const st = fs.statfsSync(d.p('.'));
    const free = Number(st.bavail) * Number(st.bsize);
    const floor = Math.floor((free - 224 * 1024 * 1024) / (1024 * 1024));
    assert.ok(floor > 0, 'this test needs some room on the disk under the scratch directory');
    const r = d.backup({ BACKUP_MEDIA_DIR: media, BACKUP_MIN_FREE_MB: String(floor) });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /NOT COPIED this time: .* is kept back for the next database backup on the same disk/);
    assert.equal(d.status().media.state, 'refused');
    assert.deepEqual(fs.readdirSync(media), []);
  });

  test('an old bundle that cannot be removed is said, and the rest of the run goes on', () => {
    const d = deployment('stuck');
    const removable = oldBundle(d, 5);
    // Something rm will not take as a bundle: what a file made immutable to
    // keep that night amounts to, for a test run as root.
    const stuck = oldBundle(d, 6);
    fs.rmSync(stuck);
    fs.mkdirSync(stuck);
    fs.writeFileSync(path.join(stuck, 'kept'), 'x');

    const r = d.backup({ BACKUP_KEEP_DAILY: '1', BACKUP_KEEP_WEEKLY: '0' });
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /at .*backup\.mjs:\d+/, 'no stack trace');
    assert.match(r.out, /WARNING: an old data bundle could not be removed, and is still there: .*phonesystem-data-/);
    assert.ok(!fs.existsSync(removable), 'the one that could be removed was');
    assert.ok(fs.existsSync(path.join(stuck, 'kept')), 'and the one that could not is untouched');

    // Everything after the pruning happened: the key bundle, the status file.
    const status = d.status();
    assert.equal(status.ok, true);
    assert.equal(status.keys.state, 'written');
    assert.equal(d.keys().length, 1);
    assert.equal(status.lastGood.file, d.data().find((f) => !f.includes(path.basename(stuck)) && f !== removable));
    assert.ok(status.warnings.some((w) => /could not be removed/.test(w)));
    assert.deepEqual(status.data.pruned, [path.basename(removable)]);
  });
});

describe('what the scripts print', () => {
  test('is never a secret: not the key, not a line of server/.env, not a password', () => {
    assert.ok(printed.length > 60, `every run above is looked at (${printed.length})`);
    const all = printed.join('\n');
    for (const secret of secrets()) {
      assert.ok(!all.includes(secret), `something printed ${secret.slice(0, 6)}...`);
    }
    assert.doesNotMatch(all, /enc:v1:/, 'nor a stored credential, encrypted as it is');
  });

  test('and with no arguments it understands, says how it is used', () => {
    const d = deployment('usage');
    const backup = d.backup({}, ['--everything']);
    assert.equal(backup.status, 2);
    assert.match(backup.out, /--keys-copied/);
    assert.equal(d.data().length, 0, 'a mistyped option does not take a backup');
    const restore = d.restore([]);
    assert.equal(restore.status, 2);
    assert.match(restore.out, /verify --latest/);
  });
});
