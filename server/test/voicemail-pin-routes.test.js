import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * Every door that sets a voicemail PIN, and whether the phone hears about it.
 *
 * There were two places a PIN lived and only one of them was real.
 *
 *   `voicemail_boxes.pin` is what voicemail.conf renders and what secret.conf
 *   in the spool is written from. app_voicemail reads secret.conf in
 *   preference to voicemail.conf, so this is the number the phone wants.
 *
 *   `extensions.voicemail_pin` is a *seed*. It is read once, when a mailbox is
 *   created for that line, and by nothing else ever again.
 *
 * The profile page wrote the seed and read the mailbox back. So setting a PIN
 * there saved cleanly, reported success, displayed the mailbox's entirely
 * different number, and never reached the switch -- which from a desk is a
 * PIN that will not stick, with nothing anywhere disagreeing.
 *
 * The rule now is that there is one store and one function that writes it, so
 * these tests go through the HTTP routes rather than the service: what has to
 * hold is that *whichever screen* somebody uses, all four things happen --
 * the mailbox row, the seed, the spool file, and the generated voicemail.conf.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let dbPath;
let spool;
let proc;
let BASE;
let token;

const api = async (p, { method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const text = async (p) => {
  const res = await fetch(`${BASE}${p}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.text() };
};

/** What app_voicemail would read for this mailbox. */
const spoolPin = (mailbox, tenant = 1) => {
  const file = path.join(spool, `tenant-${tenant}`, mailbox, 'secret.conf');
  if (!fs.existsSync(file)) return null;
  return /^\s*password\s*=\s*(\S+)/m.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? null;
};

/** Both stored copies, decrypted, straight out of the database. */
const stored = (extensionNumber) =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db } = await import('./src/db/index.js');
         const { decrypt } = await import('./src/lib/secrets.js');
         const e = db.prepare('SELECT * FROM extensions WHERE number = ?').get(${JSON.stringify(extensionNumber)});
         const b = db.prepare('SELECT * FROM voicemail_boxes WHERE extension_id = ?').get(e.id);
         process.stdout.write('@@' + JSON.stringify({
           line: decrypt(e.voicemail_pin), box: b ? decrypt(b.pin) : null,
           raw_line: e.voicemail_pin, box_id: b?.id ?? null, ext_id: e.id,
         }));`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath, VOICEMAIL_DIR: spool }, encoding: 'utf8' },
    ).split('@@')[1],
  );

describe('a voicemail PIN, from every screen that sets one', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmpinroutes-'));
    dbPath = path.join(dir, 'test.db');
    spool = path.join(dir, 'spool');
    fs.mkdirSync(spool, { recursive: true });

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role)
                     VALUES ('s@x.com','S',?,'super_admin')\`)
           .run(bcrypt.hashSync('test-password-1234', 4));
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();
         db.prepare(\`INSERT INTO extensions (id,tenant_id,number,display_name,voicemail_enabled)
                     VALUES (11,1,'1001','Reception',1)\`).run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath, VOICEMAIL_DIR: spool }, stdio: 'pipe' },
    );

    const port = await new Promise((resolve) => {
      const s = net.createServer();
      s.listen(0, () => {
        const { port: p } = s.address();
        s.close(() => resolve(p));
      });
    });
    BASE = `http://127.0.0.1:${port}/api`;
    proc = spawn(process.execPath, ['src/index.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        VOICEMAIL_DIR: spool,
        PORT: String(port),
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        // Not a test about the second factor. Enrolment is required platform-wide
        // by default now, and it would hold every sign-in below at the enrol
        // step -- see mfaRequirement() in middleware/auth.js.
        MFA_REQUIRED: 'false',
        AUTH_RATE_LIMIT: '500',
        LOGIN_ACCOUNT_RATE_LIMIT: '500',
      },
      stdio: 'ignore',
    });

    for (let i = 0; i < 60; i++) {
      try {
        await fetch(`${BASE}/health`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    const login = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 's@x.com', password: 'test-password-1234' }),
    });
    token = (await login.json()).token;
  });

  after(() => {
    proc?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the mailbox screen sets it everywhere at once', async () => {
    const { box_id } = stored('1001');
    const saved = await api(`/voicemail/boxes/${box_id}`, { method: 'PUT', body: { pin: '525419' } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.warning ?? null, null, 'the spool should have been writable');

    const after = stored('1001');
    assert.equal(after.box, '525419', 'the mailbox row is what voicemail.conf renders');
    assert.equal(after.line, '525419', 'the seed on the line has to move with it');
    assert.equal(spoolPin('1001'), '525419', 'app_voicemail reads the spool, not the conf');
  });

  test('and it is the PIN the switch is handed', async () => {
    const conf = await text('/system/config/voicemail');
    assert.equal(conf.status, 200);
    assert.match(conf.body, /^1001 => 525419,/m);
    // The spool is authoritative, so the conf being right is necessary and
    // not sufficient -- which is why the test above checks the file too.
    assert.match(conf.body, /passwordlocation=spooldir/);
  });

  test('the line screen sets the same PIN, not a second one', async () => {
    // The bug this file exists for. `voicemail_pin` on an extension used to
    // be written to the column and stop there: nothing renders that column,
    // so the PIN was saved, shown as the mailbox's different number, and the
    // phone went on wanting the old one.
    const { ext_id } = stored('1001');
    const saved = await api(`/extensions/${ext_id}`, {
      method: 'PATCH',
      body: { voicemail_pin: '806134' },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));

    const after = stored('1001');
    assert.equal(after.box, '806134', 'the mailbox never got the new PIN');
    assert.equal(after.line, '806134');
    assert.equal(spoolPin('1001'), '806134', 'the phone still wants the old PIN');
  });

  test('a PIN anybody would guess is refused at every door', async () => {
    const { ext_id, box_id } = stored('1001');
    for (const [where, call] of [
      ['the mailbox', () => api(`/voicemail/boxes/${box_id}`, { method: 'PUT', body: { pin: '1234' } })],
      ['the line', () => api(`/extensions/${ext_id}`, { method: 'PATCH', body: { voicemail_pin: '1234' } })],
      [
        'a new line',
        () =>
          api('/extensions?tenantId=1', {
            method: 'POST',
            body: { number: '1099', display_name: 'New', voicemail_pin: '1234' },
          }),
      ],
    ]) {
      const res = await call();
      assert.equal(res.status, 422, `${where} accepted 1234`);
      assert.match(res.body.error ?? '', /anybody tries|guessed/i);
    }
    // And nothing moved.
    assert.equal(stored('1001').box, '806134');
  });

  test('the extension number itself is refused, because it is on the phone', async () => {
    const { ext_id } = stored('1001');
    const res = await api(`/extensions/${ext_id}`, { method: 'PATCH', body: { voicemail_pin: '1001' } });
    assert.equal(res.status, 422);
    assert.match(res.body.error ?? '', /extension number/i);
  });

  test('a new line stores its PIN encrypted, never as typed', async () => {
    const made = await api('/extensions?tenantId=1', {
      method: 'POST',
      body: { number: '1002', display_name: 'Sales', voicemail_pin: '739205' },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));

    const row = stored('1002');
    assert.equal(row.line, '739205', 'it should decrypt back to what was set');
    assert.notEqual(row.raw_line, '739205', 'the PIN was stored in clear');
    assert.match(row.raw_line, /^enc:v1:/);
  });

  test('a PIN on a line with no mailbox says so rather than pretending', async () => {
    // A line that takes no messages has nowhere to keep a PIN. Held as the
    // seed, and the answer says it is not in effect yet -- the alternative is
    // a screen reporting a saved PIN for a mailbox that does not exist.
    const made = await api('/extensions?tenantId=1', {
      method: 'POST',
      body: { number: '1003', display_name: 'Fax line', voicemail_enabled: false },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));

    const { ext_id } = stored('1003');
    const res = await api(`/extensions/${ext_id}`, { method: 'PATCH', body: { voicemail_pin: '441277' } });
    assert.equal(res.status, 200);
    assert.match(res.body.warning ?? '', /no mailbox/i);
    assert.equal(stored('1003').line, '441277');

    // And when voicemail is switched on, the mailbox is built from it.
    const on = await api(`/extensions/${ext_id}`, { method: 'PATCH', body: { voicemail_enabled: true } });
    assert.equal(on.status, 200);
    assert.equal(stored('1003').box, '441277', 'the held PIN should have seeded the new mailbox');
  });

  test('the PIN never reaches the audit log', async () => {
    // A log people read is not a place to keep a credential that opens a
    // mailbox from any phone in the world.
    const log = await api('/system/audit?limit=200');
    assert.equal(log.status, 200);
    const body = JSON.stringify(log.body);
    for (const pin of ['525419', '806134', '739205', '441277']) {
      assert.ok(!body.includes(pin), `the audit log carries the PIN ${pin} in clear`);
    }
    assert.match(body, /\(changed\)/, 'it should still record that a PIN moved');
  });
});
