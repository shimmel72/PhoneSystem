import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * A save is live on the switch as soon as possible.
 *
 * The switch took changes once a minute on the sync timer, or at once at the
 * press of a button. Now a save asks the sync itself, the way the button
 * does -- a request file in the spool the path unit watches -- with a
 * request that says `sync` rather than `apply`, so the run reloads only what
 * changed, and without waiting for the answer. Debounced, so a form that
 * saves in three requests, or an administrator working through a menu, is
 * one run and not thirty.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const requests = () => fs.existsSync(spool) ? fs.readdirSync(spool).filter((n) => n.endsWith('.req')).sort() : [];

describe('a save reaches the switch without the button', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoapply-'));
    spool = path.join(dir, 'spool');
    const dbPath = path.join(dir, 'test.db');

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
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','Reception')").run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        APPLY_SPOOL: spool,
        // Short, so the test can watch a burst settle.
        AUTO_APPLY_DEBOUNCE_MS: '150',
        MFA_REQUIRED: 'false',
      },
    });
    BASE = proc.base;
    token = (
      await api('/auth/login', { method: 'POST', body: { email: 's@x.com', password: 'test-password-1234' } })
    ).body.token;
    assert.ok(token, 'login');
    // A login is a POST under /auth, which is skipped -- but let anything
    // else the start-up did settle before counting.
    await sleep(400);
    for (const n of requests()) fs.unlinkSync(path.join(spool, n));
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('signing in asks for nothing', () => {
    assert.deepEqual(requests(), [], 'a login is a POST, and not the switch\'s business');
  });

  test('one save, one request, and it says sync rather than apply', async () => {
    const made = await api('/routing/ring-groups?tenantId=1', {
      method: 'POST',
      body: { name: 'Sales', number: '600', members: ['1001'] },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    // Not there yet: the wait is what makes a burst one run.
    assert.deepEqual(requests(), []);
    await sleep(400);
    const reqs = requests();
    assert.equal(reqs.length, 1, `expected one request, got ${reqs.join(', ')}`);
    assert.match(reqs[0], /^[0-9a-f]{18}\.req$/);
    assert.equal(fs.readFileSync(path.join(spool, reqs[0]), 'utf8'), 'sync\n', 'a save must not force every module to reload');
    fs.unlinkSync(path.join(spool, reqs[0]));
  });

  test('a burst of saves is one request', async () => {
    const id = (await api('/routing/ring-groups?tenantId=1')).body.data.find((g) => g.number === '600').id;
    for (const name of ['Sales A', 'Sales B', 'Sales C']) {
      const r = await api(`/routing/ring-groups/${id}?tenantId=1`, { method: 'PATCH', body: { name } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      await sleep(40);
    }
    await sleep(400);
    assert.equal(requests().length, 1, 'three saves inside the wait are one run');
    for (const n of requests()) fs.unlinkSync(path.join(spool, n));
  });

  test('a refused save asks for nothing', async () => {
    const bad = await api('/routing/ring-groups?tenantId=1', {
      method: 'POST',
      body: { name: 'Clash', number: '600', members: ['1001'] },
    });
    assert.equal(bad.status, 409);
    await sleep(400);
    assert.deepEqual(requests(), [], 'nothing changed, so nothing to apply');
  });

  test('reading changes nothing', async () => {
    const r = await api('/routing/ring-groups?tenantId=1');
    assert.equal(r.status, 200);
    await sleep(400);
    assert.deepEqual(requests(), []);
  });
});

describe('the request itself', () => {
  test('is a sync request in the spool, and no spool is the timer\'s case', async () => {
    const { requestSync } = await import('../src/services/auto-apply.js');
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'autoapply-unit-'));
    const s = path.join(d, 'apply');
    const tok = requestSync(s);
    assert.match(tok, /^[0-9a-f]{18}$/);
    assert.equal(fs.readFileSync(path.join(s, `${tok}.req`), 'utf8'), 'sync\n');
    // 0700: a file here makes a root process rewrite the switch.
    assert.equal(fs.statSync(s).mode & 0o777, 0o700);
    // Somewhere that cannot be written is null, not a throw: the timer's
    // next run picks the change up, as it always did. (A spool under a
    // plain file, not under /proc: a recursive mkdir there never returns.)
    fs.writeFileSync(path.join(d, 'file'), '');
    assert.equal(requestSync(path.join(d, 'file', 'apply')), null);
    fs.rmSync(d, { recursive: true, force: true });
  });

  test('AUTO_APPLY=off is off', async () => {
    const { autoApplyEnabled } = await import('../src/services/auto-apply.js');
    assert.equal(autoApplyEnabled({}), true);
    assert.equal(autoApplyEnabled({ AUTO_APPLY: 'off' }), false);
    assert.equal(autoApplyEnabled({ AUTO_APPLY: 'OFF ' }), false);
    assert.equal(autoApplyEnabled({ AUTO_APPLY: 'on' }), true);
  });
});
