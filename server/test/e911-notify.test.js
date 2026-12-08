import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * The on-site notification, set from the Emergency page.
 *
 * Kari's Law: somebody at the site is told the moment 911 is dialled, so
 * they can meet the responders. The value is one place the switch's
 * notify-911.sh can deliver to -- an email address, or an extension to ring
 * with the spoken alert -- and it is checked on the way in, because a typo
 * here is a 911 call nobody was told about.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
const tokens = {};

const api = async (p, { token, method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = {};
  }
  return { status: res.status, body: parsed, text };
};

describe('the on-site 911 notification', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e911-notify-'));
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
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
         const mk = db.prepare('INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,account_kind) VALUES (?,?,?,?,?,?,?)');
         mk.run('c@x.com','C',pw,'customer_admin',1,1,'portal');
         mk.run('u@x.com','U',pw,'customer_user',1,1,'portal');
         // Another account, with a 911 call of its own that this one must not see.
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (2,1,'Other','other','o.x')").run();
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (10,1,'1001','Dana')").run();
         db.prepare("INSERT INTO devices (id,tenant_id,extension_id,label,kind,sip_username,sip_password,status) VALUES (20,1,10,'Desk','desk_phone','acme-1001','pw','active')").run();
         const call = db.prepare(\`INSERT INTO emergency_calls
           (tenant_id,kind,uniqueid,extension,device_label,caller_name,location,at,notify_target,notify_path,notify_status,notify_error)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)\`);
         call.run(1,'933','17.1','1001','Desk','Dana','1 Main St Columbus OH 43215','2026-12-08 20:14:05','frontdesk@acme.example','email','sent','');
         call.run(1,'911','17.2','1001','Desk','Dana','UNREGISTERED','2026-12-08 20:20:00','','none','no_target','No on-site alert is set.');
         call.run(2,'911','17.3','2002','Other desk','Sam','9 Elm St','2026-12-08 21:00:00','x@other.example','email','sent','');`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );
    proc = await startServer({
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath, JWT_SECRET: 'a'.repeat(48), DEMO_MODE: 'false', SKIP_WEB_BUILD: '1', MFA_REQUIRED: 'false' },
    });
    BASE = proc.base;
    // A plain user is a phone account: it signs in at the app's door, and
    // its token reaches the same API.
    for (const [who, email, door] of [['admin', 'c@x.com', 'login'], ['user', 'u@x.com', 'app/login']]) {
      const res = await fetch(`${BASE}/auth/${door}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: 'test-password-1234' }),
      });
      tokens[who] = (await res.json()).token;
    }
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('starts unset, and the coverage says so', async () => {
    const cov = await api('/e911/coverage', { token: tokens.admin });
    assert.equal(cov.status, 200, cov.text);
    assert.equal(cov.body.data.emergency_notify, '');
  });

  test('an account administrator sets an email address, and the page sees it', async () => {
    const r = await api('/tenants/1', { token: tokens.admin, method: 'PATCH', body: { emergency_notify: 'frontdesk@acme.example' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.data.emergency_notify, 'frontdesk@acme.example');
    const cov = await api('/e911/coverage', { token: tokens.admin });
    assert.equal(cov.body.data.emergency_notify, 'frontdesk@acme.example');
  });

  test('or an extension to ring', async () => {
    const r = await api('/tenants/1', { token: tokens.admin, method: 'PATCH', body: { emergency_notify: '100' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.data.emergency_notify, '100');
  });

  test('anything else is refused by name, now rather than on the day', async () => {
    // The last three have an @ in them and used to pass. The value is put on
    // a command line on the switch, so a backtick or $( ) in it was a command.
    for (const bad of ['front desk', 'frontdesk@acme', '+12165550123', 'a@b.c, d@e.f', 'x`id`@acme.example', 'a$(id)@acme.example', 'a@acme.example;id']) {
      const r = await api('/tenants/1', { token: tokens.admin, method: 'PATCH', body: { emergency_notify: bad } });
      assert.equal(r.status, 422, `${bad}: ${r.text}`);
      assert.match(JSON.stringify(r.body), /emergency_notify/);
    }
  });

  test('an extension the account does not have is accepted, and the page is told it reaches nobody', async () => {
    // Saving is not refused: nothing about the on-site alert blocks anything.
    // But "set" is not "working", and the coverage says which this is.
    const r = await api('/tenants/1', { token: tokens.admin, method: 'PATCH', body: { emergency_notify: '555' } });
    assert.equal(r.status, 200, r.text);
    const cov = await api('/e911/coverage', { token: tokens.admin });
    assert.match(cov.body.data.notify_problem, /rings extension 555, and there is no extension 555 on the account/);
    // The line that does exist, with a phone on it, is somewhere to go.
    await api('/tenants/1', { token: tokens.admin, method: 'PATCH', body: { emergency_notify: '1001' } });
    assert.equal((await api('/e911/coverage', { token: tokens.admin })).body.data.notify_problem, '');
  });

  test('an administrator sees the 911 calls and tests on their own account, newest first', async () => {
    const r = await api('/e911/calls', { token: tokens.admin });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body.data.map((c) => [c.kind, c.test, c.notify_status]), [['911', false, 'no_target'], ['933', true, 'sent']]);
    const [real, trial] = r.body.data;
    assert.equal(real.notify_error, 'No on-site alert is set.');
    assert.equal(trial.notify_target, 'frontdesk@acme.example');
    assert.equal(trial.extension, '1001');
    assert.equal(trial.location, '1 Main St Columbus OH 43215');
    // In the account's own timezone, as the emailed notice carried it.
    assert.equal(trial.at_local, 'Tue, Dec 8, 2026, 3:14:05 PM EST');
    // Nothing of another account's.
    assert.ok(!JSON.stringify(r.body).includes('9 Elm St'));
  });

  test('a plain user does not, and neither does anybody signed out', async () => {
    const r = await api('/e911/calls', { token: tokens.user });
    assert.equal(r.status, 403, r.text);
    assert.match(JSON.stringify(r.body), /Only account administrators can see the 911 call record/);
    assert.equal((await api('/e911/calls')).status, 401);
  });

  test('blank switches it off', async () => {
    const r = await api('/tenants/1', { token: tokens.admin, method: 'PATCH', body: { emergency_notify: '' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.data.emergency_notify, '');
  });
});
