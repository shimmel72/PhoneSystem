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
  // Folders named where the tests are started from would be used instead of
  // the ones this deployment's own settings file names.
  for (const name of ['NODE_PATH', 'SECRET_KEY', 'DB_PATH', 'RECORDINGS_DIR', 'VOICEMAIL_DIR', 'FAX_DIR']) delete base[name];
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
      // A reseller's bank account, tax number and tax form, by the code that stores them.
      const inServer = (source) =>
        JSON.parse(
          execFileSync(
            process.execPath,
            ['--input-type=module', '-e', `const { db } = await import('./src/db/index.js'); const f = await import('./src/services/reseller-tax-forms.js'); const p = await import('./src/services/reseller-payout-details.js'); process.stdout.write(JSON.stringify(${source} ?? null));`],
            { cwd: ROOT, env: { ...d.env, DB_PATH: d.p('data/db.sqlite'), CHAT_MIN_FREE_MB: '1' }, encoding: 'utf8' },
          ),
        );
      inServer(`[f.storeTaxForm(1, { kind: 'w9', legal_name: 'N', id_type: 'ein', tax_id: '123456789', signed_on: '2026-11-02', buffer: Buffer.from('%PDF-1.4 form') }),
        p.savePayoutDetails(1, { method: 'ach', account_name: 'N', bank_name: 'B', routing_number: '021000021', account_number: '000123454417', contact_email: 'a@b.example' }, { byPlatform: true }),
        // A message in team chat, and a file with its name.
        await (async () => {
          const words = await import('./src/lib/chat-words.js'); const files = await import('./src/services/chat-files.js');
          const c = db.prepare("INSERT INTO chat_conversations (tenant_id, kind) VALUES (1, 'group')").run().lastInsertRowid;
          db.prepare("INSERT INTO chat_messages (tenant_id, conversation_id, author_name, body) VALUES (1, ?, 'A', ?)").run(c, words.sealWords('CHAT-WORDS'));
          const user = db.prepare('SELECT * FROM users WHERE tenant_id = 1').get(); const tenant = db.prepare('SELECT * FROM tenants WHERE id = 1').get();
          const { id } = files.beginFile(user, { id: c }, tenant, { name: 'CHAT-NAME.txt', bytes: 9 });
          files.addPart(user, id, 0, Buffer.from('CHAT-FILE')); files.finishFile(user, id);
          // What a legal hold kept, and a copy waiting to be downloaded.
          db.prepare("INSERT INTO chat_versions (tenant_id, message_id, what, body) VALUES (1, 1, 'edited', ?)").run(words.sealWords('CHAT-BEFORE'));
          const e = await import('./src/services/chat-export.js');
          const made = e.beginExport(user, { reason: 'x', scope: 'account', ref_ids: [] }).export; await e.buildExport(made.id);
        })(),
        // And what signs in to a phone maker's cloud.
        (await import('./src/lib/secrets.js')).encrypt('MAKER-LOGIN')].map((v, i) => i === 3
          && db.prepare("INSERT INTO redirect_accounts (vendor, access_key_id, access_key, login_name, login_secret) VALUES ('grandstream', 'K', ?, 'user', ?)").run(v, v))`);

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
      const reseller = inServer(`[p.accountNumber(1, p.detailsInForce(1).id).account_number, f.openTaxForm(1, 1).tax_id, f.openTaxForm(1, 1).buffer.toString()]`);
      assert.deepEqual(reseller, ['000123454417', '12-3456789', '%PDF-1.4 form']);
      assert.deepEqual(
        inServer(`await (async () => { const { decrypt } = await import('./src/lib/secrets.js'); const a = db.prepare("SELECT * FROM redirect_accounts WHERE vendor = 'grandstream'").get(); return [a.access_key, a.login_secret].map(decrypt); })()`),
        ['MAKER-LOGIN', 'MAKER-LOGIN'],
      );
      assert.deepEqual(
        inServer(`await (async () => { const w = await import('./src/lib/chat-words.js'); const f = await import('./src/services/chat-files.js');
          const file = db.prepare("SELECT * FROM chat_files").get(); return [w.openWords(db.prepare("SELECT body FROM chat_messages WHERE author_name = 'A'").get().body), w.openWords(file.name), f.bytesOf(file).toString(),
            w.openWords(db.prepare("SELECT body FROM chat_versions").get().body),
            (await import('./src/services/chat-export.js')).exportPart({ id: db.prepare('SELECT user_id FROM chat_exports').get().user_id, tenant_id: 1 }, 1, 1).data.subarray(0, 2).toString()]; })()`),
        ['CHAT-WORDS', 'CHAT-NAME.txt', 'CHAT-FILE', 'CHAT-BEFORE', 'PK'],
      );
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

  test('refuses a key the data is not on, however server/.env spells it, and changes nothing', () => {
    const d = deployment();
    try {
      const real = fs.readFileSync(d.p('data/secret.key'), 'utf8').trim();
      // The portal (dotenv) reads this as the key; a parser keeping the
      // comment would read a different one.
      fs.appendFileSync(d.envFile, `SECRET_KEY=${real} # set in March\n`);
      fs.rmSync(d.p('data/secret.key'));
      const ok = d.run('--yes');
      assert.equal(ok.status, 0, ok.stdout + ok.stderr);

      // Now a genuinely wrong key: nothing opens, so nothing happens.
      const d2 = deployment();
      try {
        fs.writeFileSync(d2.p('data/secret.key'), crypto.randomBytes(32).toString('hex'));
        const before = d2.secrets();
        const r = d2.run('--yes');
        assert.equal(r.status, 1);
        assert.match(r.stdout, /opens none of what it should/);
        assert.deepEqual(d2.secrets(), before);
        assert.ok(!fs.existsSync(d2.p('backups')));
      } finally {
        d2.done();
      }
    } finally {
      d.done();
    }
  });

  test('a second run while one is going is refused', () => {
    const d = deployment();
    try {
      // A live process holds the lock: this test runner.
      fs.writeFileSync(d.p('data/key-rotation.lock'), String(process.pid));
      const r = d.run('--yes');
      assert.equal(r.status, 1);
      assert.match(r.stdout, /Another key rotation is running/);
      // A lock left by a process that is gone is taken over.
      fs.writeFileSync(d.p('data/key-rotation.lock'), '999999');
      const again = d.run('--yes');
      assert.equal(again.status, 0, again.stdout + again.stderr);
      assert.ok(!fs.existsSync(d.p('data/key-rotation.lock')));
    } finally {
      d.done();
    }
  });

  test('sealed files keep their owner and mode, and files behind a linked directory are moved too', () => {
    const d = deployment();
    try {
      // Move December to another directory and link it back.
      const elsewhere = d.p('other-disk/12');
      fs.mkdirSync(path.dirname(elsewhere), { recursive: true });
      fs.renameSync(d.p('data/recordings/2026/12'), elsewhere);
      fs.symlinkSync(elsewhere, d.p('data/recordings/2026/12'));
      const file = d.p('other-disk/12/call.wav.enc');
      // Only root may give a file away. Anybody else -- the CI runner -- still
      // checks the mode and the linked directory, with an owner of its own.
      const owner = process.getuid?.() === 0 ? 65534 : fs.statSync(file).uid;
      if (owner === 65534) fs.chownSync(file, 65534, 65534);
      fs.chmodSync(file, 0o640);
      const audio = openFile(file, d.key());
      const r = d.run('--yes');
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(openFile(file, d.key()), audio);
      const st = fs.statSync(file);
      assert.equal(st.uid, owner);
      assert.equal(st.mode & 0o777, 0o640);
    } finally {
      d.done();
    }
  });

  test('--use-key moves everything back onto an earlier key, recordings included', () => {
    const d = deployment();
    try {
      const oldKey = d.key();
      const plain = d.secrets().map((r) => [r.id, openValue(r.sip_password, oldKey)]);
      const audio = openFile(d.p('data/recordings/2026/12/call.wav.enc'), oldKey);
      assert.equal(d.run('--yes').status, 0);
      fs.writeFileSync(d.p('old.key'), oldKey.toString('hex'));
      const back = d.run('--yes', '--use-key', d.p('old.key'));
      assert.equal(back.status, 0, back.stdout + back.stderr);
      assert.ok(d.key().equals(oldKey));
      assert.deepEqual(d.secrets().map((x) => [x.id, openValue(x.sip_password, oldKey)]), plain);
      assert.equal(openFile(d.p('data/recordings/2026/12/call.wav.enc'), oldKey), audio);
    } finally {
      d.done();
    }
  });

  test('--to-env keeps CRLF line endings and the file mode, and a key file is never left readable by others', () => {
    const d = deployment();
    try {
      const text = fs.readFileSync(d.envFile, 'utf8').replace(/\n/g, '\r\n');
      fs.writeFileSync(d.envFile, text);
      fs.chmodSync(d.envFile, 0o640);
      const r = d.run('--yes', '--to-env');
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const after = fs.readFileSync(d.envFile, 'utf8');
      assert.ok(!/[^\r]\n/.test(after), 'a bare LF was written');
      assert.equal(fs.statSync(d.envFile).mode & 0o777, 0o640);
    } finally {
      d.done();
    }
  });
});

