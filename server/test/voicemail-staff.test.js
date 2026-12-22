import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * Who may act as the account on its voicemail.
 *
 * Three lines, and each is a rule somebody relied on:
 *
 *   the platform operator can do anything for any customer or reseller. A
 *   platform admin refused on a customer's IVR greeting -- "only the
 *   account may set it" -- was the operator locked out of their own switch.
 *
 *   a reseller records the greeting on a mailbox that is not a person's. A
 *   menu's greeting is the menu, and whoever builds the menu records it.
 *
 *   a reseller still does not speak as a person, read their PIN, redirect
 *   their messages, or delete them. Support is not the same as being the
 *   customer, however much of the switch the provider runs.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
const tokens = {};

const api = async (p, { method = 'GET', token, body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

/** One second of silence as 16-bit mono PCM at 8 kHz, with a proper header. */
function wavSecond() {
  const samples = 8000;
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(Math.sin(i / 10) * 3000), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(8000, 24);
  h.writeUInt32LE(16000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]).toString('base64');
}

describe('who may act as the account on its voicemail', () => {
  let personal;
  let menu;
  let message;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-staff-'));
    const dbPath = path.join(dir, 'test.db');
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const pw = bcrypt.hashSync('test-password-1234', 4);
         db.prepare("INSERT INTO users (email,name,password_hash,role) VALUES ('s@x.com','S',?,'super_admin')").run(pw);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare("INSERT INTO users (email,name,password_hash,role,reseller_id) VALUES ('r@x.com','R',?,'reseller_admin',1)").run(pw);
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
         db.prepare("INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id) VALUES (10,'c@x.com','C',?,'customer_admin',1,1)").run(pw);
         db.prepare("INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id) VALUES (11,'d@x.com','Dana',?,'customer_user',1,1)").run(pw);
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name,user_id) VALUES (1,1,'1001','Dana',11)").run();
         db.prepare("INSERT INTO voicemail_boxes (id,tenant_id,extension_id,mailbox,name,pin,email) VALUES (100,1,1,'1001','Dana','2468','')").run();
         db.prepare("INSERT INTO voicemail_boxes (id,tenant_id,extension_id,mailbox,name,pin) VALUES (101,1,NULL,'500','Main menu','1357')").run();
         db.prepare(\`INSERT INTO voicemail_messages (id,tenant_id,box_id,caller_id_num,path,status,received_at)
                     VALUES (7,1,100,'2165550100','tenant-1/1001/INBOX/msg0000.wav','stored',datetime('now'))\`).run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );
    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        VOICEMAIL_DIR: path.join(dir, 'spool'),
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        MFA_REQUIRED: 'false',
        SIP_REGISTRAR_HOST: 'sip.example.com',
      },
    });
    BASE = proc.base;
    const login = async (email) =>
      (await api('/auth/login', { method: 'POST', body: { email, password: 'test-password-1234' } })).body.token;
    tokens.super = await login('s@x.com');
    tokens.reseller = await login('r@x.com');
    tokens.customer = await login('c@x.com');
    for (const [k, v] of Object.entries(tokens)) assert.ok(v, `${k} could not sign in`);
    personal = 100;
    menu = 101;
    message = 7;
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const greet = (box, token) =>
    api(`/voicemail/boxes/${box}/greetings/unavail`, {
      method: 'POST',
      token,
      body: { audio: wavSecond(), filename: 'greeting.wav' },
    });
  const clear = (box, token) => api(`/voicemail/boxes/${box}/greetings/unavail`, { method: 'DELETE', token });

  test('the platform admin records and clears a greeting on any mailbox', async () => {
    for (const box of [personal, menu]) {
      const set = await greet(box, tokens.super);
      assert.equal(set.status, 200, `box ${box}: ${JSON.stringify(set.body)}`);
      const gone = await clear(box, tokens.super);
      assert.equal(gone.status, 200, `box ${box}: ${JSON.stringify(gone.body)}`);
    }
  });

  test('a reseller records the greeting on a menu’s mailbox, and not on a person’s', async () => {
    const onMenu = await greet(menu, tokens.reseller);
    assert.equal(onMenu.status, 200, JSON.stringify(onMenu.body));
    assert.equal((await clear(menu, tokens.reseller)).status, 200);

    const onPerson = await greet(personal, tokens.reseller);
    assert.equal(onPerson.status, 403);
    assert.match(onPerson.body.error, /person's greeting/i);
    assert.equal((await clear(personal, tokens.reseller)).status, 403);
  });

  test('the account itself still records both, as it always could', async () => {
    for (const box of [personal, menu]) {
      assert.equal((await greet(box, tokens.customer)).status, 200);
      assert.equal((await clear(box, tokens.customer)).status, 200);
    }
  });

  test('the PIN: the platform may read it, a reseller may only reset it', async () => {
    const asSuper = await api(`/voicemail/boxes/${personal}/pin`, { token: tokens.super });
    assert.equal(asSuper.status, 200, JSON.stringify(asSuper.body));
    assert.equal(asSuper.body.data.pin, '2468');
    const asReseller = await api(`/voicemail/boxes/${personal}/pin`, { token: tokens.reseller });
    assert.equal(asReseller.status, 403);
    assert.match(asReseller.body.error, /reset it instead/);
  });

  test('where messages are sent: the platform may change it, a reseller may not', async () => {
    const asReseller = await api(`/voicemail/boxes/${personal}`, {
      method: 'PUT',
      token: tokens.reseller,
      body: { email: 'elsewhere@example.com' },
    });
    assert.equal(asReseller.status, 403);
    assert.match(asReseller.body.error, /account’s own setting/);
    const asSuper = await api(`/voicemail/boxes/${personal}`, {
      method: 'PUT',
      token: tokens.super,
      body: { email: 'elsewhere@example.com' },
    });
    assert.equal(asSuper.status, 200, JSON.stringify(asSuper.body));
  });

  test('a message: the platform may delete it without the account’s playback grant; a reseller may not', async () => {
    // No grant on this account (allow_provider_playback is off by default),
    // which is what keeps a reseller out. The platform runs the switch the
    // message sits on.
    const asReseller = await api(`/voicemail/${message}`, { method: 'DELETE', token: tokens.reseller });
    assert.equal(asReseller.status, 403);
    const asSuper = await api(`/voicemail/${message}`, { method: 'DELETE', token: tokens.super });
    assert.equal(asSuper.status, 200, JSON.stringify(asSuper.body));
  });

  test('a time zone: the person may set one on their own mailbox, and it has to be one', async () => {
    // Written at the start of a line of voicemail.conf, which every mailbox
    // on the switch shares: "Exec (x)" there stopped the file being written
    // for all of them. See config-injection.test.js.
    // A person's own account signs in through the app's door; the portal's refuses it.
    const dana = (await api('/auth/app/login', { method: 'POST', body: { email: 'd@x.com', password: 'test-password-1234' } })).body.token;
    assert.ok(dana, 'Dana could not sign in');
    for (const timezone of ['Exec (x)', 'externnotify', '+05:00', '']) {
      const refused = await api(`/voicemail/boxes/${personal}`, { method: 'PUT', token: dana, body: { timezone } });
      assert.equal(refused.status, 422, `${JSON.stringify(timezone)}: ${JSON.stringify(refused.body)}`);
      assert.ok(refused.body.details?.timezone, JSON.stringify(refused.body));
    }
    // Stored the way the zone database spells it, which is how the switch opens it.
    const saved = await api(`/voicemail/boxes/${personal}`, { method: 'PUT', token: dana, body: { timezone: 'america/chicago' } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.data.timezone, 'America/Chicago');
  });
});
