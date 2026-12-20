import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

/**
 * Rotating the encryption key.
 *
 * What has to hold: it refuses while the portal or the sync is running; it
 * changes nothing without --yes; with it, a backup is taken first, every
 * stored credential and every sealed file opens with the new key to exactly
 * what it held before, and no key is printed; an interrupted run carries on
 * from where it stopped; and --to-env leaves the key in server/.env and none
 * beside the database.
 */

const ROOT = path.join(import.meta.dirname, '..');
const REPO = path.join(ROOT, '..');
const SCRIPT = path.join(REPO, 'scripts', 'rotate-key.mjs');

function openValue(stored, key) {
  const [iv, tag, body] = String(stored).slice('enc:v1:'.length).split(':');
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8');
}

function openFile(file, key) {
  const raw = fs.readFileSync(file);
  const iv = raw.subarray(13, 25);
  const tag = raw.subarray(25, 41);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(raw.subarray(41)), d.final()]).toString('utf8');
}

/** A deployment in a directory: seeded database, a sealed recording, a .env, a stand-in systemctl. */
function deployment() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rotate-'));
  const p = (...parts) => path.join(root, ...parts);
  fs.mkdirSync(p('data/recordings/2026/12'), { recursive: true });
  fs.mkdirSync(p('bin'));
  const base = { ...process.env };
  delete base.NODE_PATH;
  delete base.SECRET_KEY;
  execFileSync(process.execPath, ['src/db/seed.js', '--force'], {
    cwd: ROOT,
    env: { ...base, DB_PATH: p('data/db.sqlite') },
    stdio: 'ignore',
  });
  // The seed writes credentials as typed; the server encrypts them on its
  // first start, which is when the key is made.
  execFileSync(process.execPath, ['--input-type=module', '-e', "const { migrate } = await import('./src/db/index.js'); migrate();"], {
    cwd: ROOT,
    env: { ...base, DB_PATH: p('data/db.sqlite') },
    stdio: 'ignore',
  });
  // A sealed file, written by the server's own vault with the key above.
  fs.writeFileSync(p('data/recordings/2026/12/call.wav'), 'RIFF-pretend-audio');
  execFileSync(
    process.execPath,
    ['--input-type=module', '-e', `const v = await import('./src/lib/media-vault.js'); v.sealFile(${JSON.stringify(p('data/recordings/2026/12/call.wav'))});`],
    { cwd: ROOT, env: { ...base, DB_PATH: p('data/db.sqlite') }, stdio: 'ignore' },
  );
  const envFile = p('server.env');
  fs.writeFileSync(
    envFile,
    [
      `DB_PATH=${p('data/db.sqlite')}`,
      `RECORDINGS_DIR=${p('data/recordings')}`,
      `VOICEMAIL_DIR=${p('data/voicemail')}`,
      `FAX_DIR=${p('data/fax')}`,
      // Nothing listens here, so the portal reads as stopped.
      'PORT=1',
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  fs.writeFileSync(p('unit-state'), 'inactive\n');
  fs.writeFileSync(p('bin/systemctl'), `#!/bin/sh\nif [ "$1" = is-active ]; then cat ${JSON.stringify(p('unit-state'))}; fi\n`, { mode: 0o755 });

  const env = {
    ...base,
    PATH: `${p('bin')}:${process.env.PATH}`,
    PHONESYSTEM_ENV_FILE: envFile,
    PHONESYSTEM_HOST_ROOT: p('host'),
    ASTERISK_ETC: p('etc-asterisk'),
    BACKUP_DIR: p('backups'),
    BACKUP_KEY_DIR: p('keys'),
    BACKUP_STATUS_FILE: p('state/backup-status.json'),
    BACKUP_MIN_FREE_MB: '1',
  };
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: 'utf8' });
  const key = () => Buffer.from(fs.readFileSync(p('data/secret.key'), 'utf8').trim(), 'hex');
  const secrets = () => {
    const out = execFileSync(
      process.execPath,
      [
        '-e',
        `const D = require('better-sqlite3'); const db = new D(${JSON.stringify(p('data/db.sqlite'))});
         process.stdout.write(JSON.stringify(db.prepare("SELECT id, sip_password FROM devices WHERE sip_password LIKE 'enc:v1:%' ORDER BY id").all()));`,
      ],
      { cwd: ROOT, encoding: 'utf8' },
    );
    return JSON.parse(out);
  };
  return { root, p, env, run, key, secrets, envFile, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

describe('rotating the encryption key', () => {
  test('refuses while the portal or the sync is running, and changes nothing', () => {
    const d = deployment();
    try {
      fs.writeFileSync(d.p('unit-state'), 'active\n');
      const before = fs.readFileSync(d.p('data/secret.key'), 'utf8');
      const r = d.run('--yes');
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stdout, /Stop the portal and the switch sync first/);
      assert.match(r.stdout, /sudo systemctl stop phonesystem\.service/);
      assert.equal(fs.readFileSync(d.p('data/secret.key'), 'utf8'), before);
      assert.ok(!fs.existsSync(d.p('backups')), 'a backup was taken anyway');
    } finally {
      d.done();
    }
  });

  test('without --yes it only says what it would do', () => {
    const d = deployment();
    try {
      const before = fs.readFileSync(d.p('data/secret.key'), 'utf8');
      const r = d.run();
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /With --yes this will/);
      assert.equal(fs.readFileSync(d.p('data/secret.key'), 'utf8'), before);
      assert.ok(!fs.existsSync(d.p('data/secret.key.next')));
    } finally {
      d.done();
    }
  });

  test('backs up first, moves every credential and sealed file to the new key, and prints no key', () => {
    const d = deployment();
    try {
      const oldKey = d.key();
      const plain = d.secrets().map((r) => [r.id, openValue(r.sip_password, oldKey)]);
      assert.ok(plain.length > 5);
      const audio = openFile(d.p('data/recordings/2026/12/call.wav.enc'), oldKey);

      const r = d.run('--yes');
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const newKey = d.key();
      assert.ok(!newKey.equals(oldKey), 'the key did not change');
      for (const k of [oldKey, newKey]) {
        assert.ok(!(r.stdout + r.stderr).includes(k.toString('hex')), 'a key was printed');
      }
      assert.ok(fs.readdirSync(d.p('backups')).some((n) => n.endsWith('.tar.gz')), 'no backup was taken');
      assert.deepEqual(d.secrets().map((x) => [x.id, openValue(x.sip_password, newKey)]), plain);
      assert.throws(() => openValue(d.secrets()[0].sip_password, oldKey));
      assert.equal(openFile(d.p('data/recordings/2026/12/call.wav.enc'), newKey), audio);
      assert.ok(!fs.existsSync(d.p('data/secret.key.next')));
      assert.ok(!fs.existsSync(d.p('data/key-rotation.json')));
      assert.equal(fs.statSync(d.p('data/secret.key')).mode & 0o777, 0o600);

      // The portal's own code reads the database with the new key.
      const opened = execFileSync(
        process.execPath,
        ['--input-type=module', '-e', `const { decrypt } = await import('./src/lib/secrets.js'); const D = (await import('better-sqlite3')).default; const db = new D(${JSON.stringify(d.p('data/db.sqlite'))}); process.stdout.write(decrypt(db.prepare("SELECT sip_password FROM devices WHERE id = ?").get(${plain[0][0]}).sip_password));`],
        { cwd: ROOT, env: { ...d.env, DB_PATH: d.p('data/db.sqlite') }, encoding: 'utf8' },
      );
      assert.equal(opened, plain[0][1]);
    } finally {
      d.done();
    }
  });

  test('an interrupted rotation is finished by running it again', async () => {
    const d = deployment();
    try {
      const oldKey = d.key();
      const plain = d.secrets().map((r) => [r.id, openValue(r.sip_password, oldKey)]);
      // What a run that died in the middle of the database leaves: the new
      // key beside the old, its progress file, and part of the data moved.
      const { rekeyValue } = await import('../../scripts/lib/key-rotation.mjs');
      const { keyFingerprint } = await import('../../scripts/lib/backup.mjs');
      const newKey = crypto.randomBytes(32);
      fs.writeFileSync(d.p('data/secret.key.next'), newKey.toString('hex'), { mode: 0o600 });
      fs.writeFileSync(
        d.p('data/key-rotation.json'),
        JSON.stringify({ started: 'earlier', phase: 'database', to: 'file', oldFingerprint: keyFingerprint(oldKey), newFingerprint: keyFingerprint(newKey) }),
      );
      const first = d.secrets()[0];
      execFileSync(
        process.execPath,
        ['-e', `const D = require('better-sqlite3'); const db = new D(${JSON.stringify(d.p('data/db.sqlite'))}); db.prepare('UPDATE devices SET sip_password = ? WHERE id = ?').run(${JSON.stringify(rekeyValue(first.sip_password, oldKey, newKey).value)}, ${first.id});`],
        { cwd: ROOT },
      );

      const r = d.run('--yes');
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /interrupted/);
      assert.ok(d.key().equals(newKey), 'the interrupted run\'s key was not the one installed');
      assert.deepEqual(d.secrets().map((x) => [x.id, openValue(x.sip_password, newKey)]), plain);
      assert.ok(!fs.existsSync(d.p('backups')), 'a resumed run took a second backup over the half-moved data');
    } finally {
      d.done();
    }
  });

  test('--to-env keeps the new key in server/.env and none beside the database', () => {
    const d = deployment();
    try {
      const oldKey = d.key();
      const plain = d.secrets().map((r) => [r.id, openValue(r.sip_password, oldKey)]);
      const r = d.run('--yes', '--to-env');
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.ok(!fs.existsSync(d.p('data/secret.key')));
      const env = fs.readFileSync(d.envFile, 'utf8');
      const set = /^SECRET_KEY=([0-9a-f]{64})$/m.exec(env);
      assert.ok(set, 'SECRET_KEY was not written');
      assert.match(env, /^PORT=1$/m, 'the rest of server/.env was lost');
      const newKey = Buffer.from(set[1], 'hex');
      assert.deepEqual(d.secrets().map((x) => [x.id, openValue(x.sip_password, newKey)]), plain);
      assert.ok(!(r.stdout + r.stderr).includes(set[1]), 'the key was printed');
    } finally {
      d.done();
    }
  });
});
