import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * Who may read a voicemail PIN back.
 *
 * A person's PIN opens their messages from any phone, so reading it is the
 * account's own business or the platform's: a reseller can reset it and
 * cannot learn it. A mailbox that is not a person's -- a ring group's, a
 * menu's, a department box -- is programming, and its PIN is what lets
 * whoever builds the menu re-record its greetings from a handset. That
 * follows the same rule as recording the greeting, so a reseller building a
 * customer's menu can read the menu's PIN and still not Dana's.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
const tokens = {};

const api = async (p, { token } = {}) => {
  const res = await fetch(`${BASE}${p}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  const text = await res.text();
  let body = {};
  try {
    body = JSON.parse(text);
  } catch {
    body = {};
  }
  return { status: res.status, body, text };
};

describe('reading a voicemail PIN', () => {
  let personBox;
  let groupBox;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmpin-vis-'));
    const dbPath = path.join(dir, 'test.db');
    const spool = path.join(dir, 'spool');
    fs.mkdirSync(spool, { recursive: true });
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const { encrypt } = await import('./src/lib/secrets.js');
         const pw = bcrypt.hashSync('test-password-1234', 4);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name,voicemail_enabled) VALUES (1,1,'1001','Dana',1)").run();
         db.prepare("INSERT INTO voicemail_boxes (id,tenant_id,extension_id,mailbox,name,pin) VALUES (10,1,1,'1001','Dana',?)").run(encrypt('4821'));
         db.prepare("INSERT INTO ring_groups (id,tenant_id,name,number) VALUES (12,1,'Sales','600')").run();
         const mk = db.prepare('INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id) VALUES (?,?,?,?,?,?)');
         mk.run('s@x.com','S',pw,'super_admin',null,null);
         mk.run('r@x.com','R',pw,'reseller_admin',1,null);
         mk.run('c@x.com','C',pw,'customer_admin',1,1);`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath, VOICEMAIL_DIR: spool }, stdio: 'pipe' },
    );
    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        VOICEMAIL_DIR: spool,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        MFA_REQUIRED: 'false',
      },
    });
    BASE = proc.base;
    for (const [who, email] of [['super', 's@x.com'], ['reseller', 'r@x.com'], ['customer', 'c@x.com']]) {
      const res = await fetch(`${BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: 'test-password-1234' }),
      });
      tokens[who] = (await res.json()).token;
    }
    personBox = 10;
    // The group's mailbox is made the first time anybody asks for it.
    const made = await api('/routing/ring-groups/12/mailbox?tenantId=1', { token: tokens.super });
    assert.equal(made.status, 200, made.text);
    groupBox = made.body.data.id;
    assert.ok(made.body.data.has_pin, 'a group mailbox is minted with a PIN');
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("the platform and the account read a person's PIN; a reseller cannot", async () => {
    for (const who of ['super', 'customer']) {
      const r = await api(`/voicemail/boxes/${personBox}/pin`, { token: tokens[who] });
      assert.equal(r.status, 200, `${who}: ${r.text}`);
      assert.equal(r.body.data.pin, '4821');
    }
    const r = await api(`/voicemail/boxes/${personBox}/pin`, { token: tokens.reseller });
    assert.equal(r.status, 403, r.text);
    assert.match(r.body.error, /person/);
  });

  test("a routing item's PIN is programming, and a reseller may read it too", async () => {
    for (const who of ['super', 'customer', 'reseller']) {
      const r = await api(`/voicemail/boxes/${groupBox}/pin`, { token: tokens[who] });
      assert.equal(r.status, 200, `${who}: ${r.text}`);
      assert.match(r.body.data.pin, /^\d{4,10}$/);
    }
  });

  test('reading one is written down, without the PIN', async () => {
    const log = await api('/system/audit?tenantId=1', { token: tokens.super });
    assert.equal(log.status, 200, log.text);
    const reads = (log.body.data ?? []).filter((a) => a.action === 'voicemail.pin_read');
    assert.ok(reads.length >= 4, `expected the reads above to be audited, got ${reads.length}`);
    assert.doesNotMatch(JSON.stringify(reads), /4821/);
  });
});
