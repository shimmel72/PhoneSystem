import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * A cap on how many times one call may be handed on.
 *
 * The failure this prevents is drawn by the customer and refused by nothing:
 * a menu whose "press 2" is a ring group whose no-answer fallback is that
 * menu. Each hop is individually valid, so every screen accepts it, and
 * Asterisk has no hop count of its own -- the caller hears greeting, ringing,
 * greeting, ringing until they give up, holding a channel throughout.
 *
 * What matters here is the shape of the generated dialplan, because that is
 * the only thing that actually stops the call: the counter has to be
 * inherited across contexts, the guard has to exist even when the cap is off,
 * and it has to count hand-offs rather than keypresses.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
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

const plan = async (tenantId = 1) => {
  const res = await fetch(`${BASE}/system/config/dialplan?tenantId=${tenantId}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return res.text();
};

describe('loop protection', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hops-'));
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
         // Two accounts: one with the cap on, one with it switched off.
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,max_hops)
                     VALUES (1,1,'Capped','capped','a.example.com',6)\`).run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,max_hops)
                     VALUES (2,1,'Uncapped','uncapped','b.example.com',0)\`).run();

         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','Reception')").run();
         db.prepare(\`INSERT INTO ring_groups (id,tenant_id,name,number,members)
                     VALUES (21,1,'Sales','600','["1001"]')\`).run();
         db.prepare(\`INSERT INTO ivrs (id,tenant_id,name,number,greeting,options)
                     VALUES (31,1,'Main','500','custom/welcome','[]')\`).run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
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
        PORT: String(port),
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        // Not a test about the second factor. Enrolment is required platform-wide
        // by default now, and it would hold every sign-in below at the enrol
        // step -- see mfaRequirement() in middleware/auth.js.
        MFA_REQUIRED: 'false',
      },
      stdio: 'ignore',
    });

    for (let i = 0; i < 60; i++) {
      try {
        await fetch(`${BASE}/health`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    token = (
      await api('/auth/login', { method: 'POST', body: { email: 's@x.com', password: 'test-password-1234' } })
    ).body.token;
  });

  after(() => {
    proc?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the counter is inherited, not per context', async () => {
    const dp = await plan(1);
    // `__HOPS` with two underscores survives Goto, the bridge and the
    // transfer. A plain HOPS would reset the moment the call entered another
    // context -- which is the same moment the loop closes, so the guard would
    // count to one forever and never fire.
    assert.match(dp, /Set\(__HOPS=/, 'the hop counter must be inherited across contexts');
    assert.doesNotMatch(dp, /Set\(HOPS=/, 'a per-context counter can never detect a loop');
  });

  test('the cap is the number the account set', async () => {
    const dp = await plan(1);
    assert.match(dp, /\[hops-1\]/);
    assert.match(dp, /GotoIf\(\$\[\$\{HOPS\} > 6\]\?limit,1\)/);
  });

  test('every hand-off is counted', async () => {
    const dp = await plan(1);
    // A ring group, a menu -- reaching either is a hop.
    const group = dp.split('exten => 600,1')[1]?.split('\nexten =>')[0] ?? '';
    assert.match(group, /Gosub\(hops-1,s,1\)/, 'a ring group is a hand-off and must be counted');

    const menu = dp.split('exten => 500,1')[1]?.split('\nexten =>')[0] ?? '';
    assert.match(menu, /Gosub\(hops-1,s,1\)/, 'a menu is a hand-off and must be counted');
  });

  test('pressing keys inside one menu is not a hop', async () => {
    // A caller going round a menu because they cannot decide is not looping.
    // Counting keypresses would cut them off, and it would look exactly like
    // this feature working correctly -- which is why it is worth pinning.
    const dp = await plan(1);
    const menuContext = dp.split('[ivr-31]')[1]?.split('\n[')[0] ?? '';
    assert.doesNotMatch(menuContext, /Gosub\(hops-/, 'keypresses inside a menu must not count as hops');
  });

  test('the guard exists even with the cap switched off', async () => {
    // Every hand-off in the generated dialplan gosubs into this context. If
    // an account with no cap simply omitted it, each of those would fail with
    // a warning and drop the call -- a far worse outcome than the loop.
    const dp = await plan(2);
    assert.match(dp, /\[hops-2\]/, 'the subroutine must exist even when the cap is off');
    assert.match(dp, /exten => s,1,Return\(\)/);
    assert.doesNotMatch(dp, /hop limit/, 'an uncapped account should have no limit branch');
  });

  test('hitting the limit says so and hangs up by default', async () => {
    const dp = await plan(1);
    const limit = dp.split('exten => limit,1')[1]?.split('\n[')[0] ?? '';
    // Logged, because a call cut off here is a routing bug and this is the
    // only trace anybody gets that it happened.
    assert.match(limit, /Log\(WARNING/);
    assert.match(limit, /Playback\(ss-noservice\)/);
    assert.match(limit, /Hangup\(\)/);
  });

  test('the account can send a capped call somewhere instead', async () => {
    const saved = await api('/tenants/1', {
      method: 'PATCH',
      body: { hop_limit_type: 'extension', hop_limit_id: 11 },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));

    const dp = await plan(1);
    const limit = dp.split('exten => limit,1')[1]?.split('\n[')[0] ?? '';
    assert.match(limit, /Goto\(tenant-1,1001,1\)/);
    assert.doesNotMatch(limit, /Playback\(ss-noservice\)/);
  });

  test('a limit destination that is not on the account is refused', async () => {
    const bad = await api('/tenants/1', {
      method: 'PATCH',
      body: { hop_limit_type: 'extension', hop_limit_id: 9999 },
    });
    assert.equal(bad.status, 422);
  });

  test('the cap cannot be set so low that nothing works', async () => {
    // 1 would cut off a DID landing on a menu -- the first hop -- and produce
    // a phone system where every inbound call fails.
    const bad = await api('/tenants/1', { method: 'PATCH', body: { max_hops: 1 } });
    assert.equal(bad.status, 422);
  });
});
