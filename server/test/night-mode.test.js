import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * After-hours operation.
 *
 * Three decisions in a fixed order, and the order is the whole thing: a manual
 * override beats a holiday, and a holiday beats the weekly schedule. Get that
 * backwards and a business open on Christmas Eve because it falls on a Tuesday
 * finds out from a customer.
 *
 * The other half is what happens with a schedule and no destination. That has
 * to be a no-op -- an account that switches hours on and has not yet chosen
 * where calls go should see no change, not discover at 6pm that its calls have
 * started disappearing.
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

describe('night mode', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightmode-'));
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
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone)
                     VALUES (1,1,'Acme','acme','acme.example.com','America/Chicago')\`).run();

         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','Day')").run();
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (12,1,'1002','Night')").run();
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (13,1,'1003','Xmas')").run();
         db.prepare(\`INSERT INTO dids (reseller_id,tenant_id,e164,status,destination_type,destination_id)
                     VALUES (1,1,'+13035550001','active','extension',11)\`).run();`,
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

  test('hours with nowhere to send a call change nothing', async () => {
    // The one that has to be a no-op. Switching hours on without choosing a
    // destination should not make calls start disappearing at 6pm.
    const saved = await api('/tenants/1/hours', {
      method: 'PUT',
      body: {
        days: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, open_time: '09:00', close_time: '17:00' })),
      },
    });
    assert.equal(saved.status, 200);

    const dp = await plan();
    const did = dp.split('exten => +13035550001,1')[1]?.split('\nexten =>')[0] ?? '';
    assert.doesNotMatch(did, /Gosub\(hours-1/, 'a schedule with no destination must not divert calls');
    assert.doesNotMatch(dp, /\[afterhours-1\]/, 'there is nothing for an after-hours context to do');
  });

  test('once a destination is set, every number checks the clock first', async () => {
    const saved = await api('/tenants/1', {
      method: 'PATCH',
      body: { after_hours_type: 'extension', after_hours_id: 12 },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));

    const dp = await plan();
    const did = dp.split('exten => +13035550001,1')[1]?.split('\nexten =>')[0] ?? '';
    // Before the number's own destination, because after hours the answer
    // replaces it rather than following it.
    const hours = did.indexOf('Gosub(hours-1');
    const dest = did.indexOf('Goto(tenant-1,1001,1)');
    assert.ok(hours >= 0, 'the clock is never consulted');
    assert.ok(dest === -1 || hours < dest, 'the day destination was taken before checking the clock');
    assert.match(did, /GotoIf\(\$\["\$\{NIGHT\}" = "1"\]\?afterhours-1,s,1\)/);
    assert.match(dp, /Goto\(tenant-1,1002,1\)/, 'the after-hours destination is not routed');
  });

  test('the schedule carries the account timezone, not the server one', async () => {
    // Storing UTC would be wrong twice a year, and an account that says "we
    // open at nine" means nine where they are.
    const dp = await plan();
    assert.match(dp, /GotoIfTime\(09:00-17:00,mon,\*,\*,America\/Chicago\?open,1\)/);
  });

  test('a day with no row is closed, not open around the clock', async () => {
    const dp = await plan();
    const hours = dp.split('[hours-1]')[1]?.split('\n[')[0] ?? '';
    for (const day of ['sat', 'sun']) {
      assert.doesNotMatch(hours, new RegExp(`,${day},`), `${day} was given hours nobody entered`);
    }
    // Everything the schedule did not claim falls through to closed.
    assert.match(hours, /same => n,Goto\(closed,1\)/);
  });

  test('the override is read live, not compiled in', async () => {
    // Somebody closing the office early presses a button and the next call is
    // answered by the night greeting. Compiled into the dialplan it would wait
    // for a config sync -- a minute on a cron, and forever after a failed one.
    const dp = await plan();
    assert.match(dp, /Set\(OVERRIDE=\$\{DB\(nightmode\/tenant-1\)\}\)/);
    assert.match(dp, /GotoIf\(\$\["\$\{OVERRIDE\}" = "closed"\]\?closed,1\)/);
    assert.match(dp, /GotoIf\(\$\["\$\{OVERRIDE\}" = "open"\]\?open,1\)/);
  });

  test('the override is checked before the schedule', async () => {
    const hours = (await plan()).split('[hours-1]')[1]?.split('\n[')[0] ?? '';
    const override = hours.indexOf('${OVERRIDE}');
    const schedule = hours.indexOf('GotoIfTime(09:00-17:00');
    assert.ok(override >= 0 && schedule >= 0);
    assert.ok(override < schedule, 'the schedule would win over somebody closing the office by hand');
  });

  test('closing by hand reports whether the switch actually heard it', async () => {
    const res = await api('/tenants/1/night-mode', { method: 'POST', body: { mode: 'closed' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.night_mode, 'closed');
    // An override the portal shows and the switch never heard about is the
    // worst of both, so the answer says which happened.
    assert.ok('pushed' in res.body, 'the response must say whether the switch was told');

    const back = await api('/tenants/1/hours');
    assert.equal(back.body.data.night_mode, 'closed');
  });

  test('a holiday beats the weekday it falls on', async () => {
    const made = await api('/tenants/1/holidays', {
      method: 'POST',
      body: { name: 'Christmas', on_date: '12-25', recurring: true, dest_type: 'extension', dest_id: 13 },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));

    const hours = (await plan()).split('[hours-1]')[1]?.split('\n[')[0] ?? '';
    const holiday = hours.indexOf('GotoIfTime(*,*,25,dec');
    const weekday = hours.indexOf('GotoIfTime(09:00-17:00');
    assert.ok(holiday >= 0, 'the holiday is not in the schedule');
    assert.ok(holiday < weekday, 'a holiday falling on a Tuesday would lose to Tuesday');
  });

  test('a holiday can answer with its own greeting', async () => {
    // "Closed for Christmas, back on the 2nd" and "closed for the evening"
    // want different greetings, and a business that cannot say the first ends
    // up saying neither.
    const dp = await plan();
    assert.match(dp, /exten => holiday-\d+,1,NoOp\(Christmas\)/);
    assert.match(dp, /Set\(__NIGHT_DEST=1003\)/);
    // And the after-hours context prefers it over the account default.
    assert.match(dp, /GotoIf\(\$\["\$\{NIGHT_DEST\}" != ""\]\?tenant-1,\$\{NIGHT_DEST\},1\)/);
  });

  test('a half-day holiday needs both ends of it', async () => {
    const bad = await api('/tenants/1/holidays', {
      method: 'POST',
      body: { name: 'Christmas Eve', on_date: '12-24', closed: false, open_time: '09:00' },
    });
    assert.equal(bad.status, 422);
    assert.match(bad.body.error ?? '', /both an opening and a closing time/);
  });

  test('a day that closes before it opens is refused', async () => {
    const bad = await api('/tenants/1/hours', {
      method: 'PUT',
      body: { days: [{ weekday: 1, open_time: '17:00', close_time: '09:00' }] },
    });
    assert.equal(bad.status, 422);
    assert.match(bad.body.error ?? '', /not after opening/);
  });

  test('a holiday destination that is not on the account is refused', async () => {
    const bad = await api('/tenants/1/holidays', {
      method: 'POST',
      body: { name: 'Bad', on_date: '07-04', dest_type: 'extension', dest_id: 9999 },
    });
    assert.equal(bad.status, 422);
  });

  test('the whole week is replaced, not merged', async () => {
    // A partial save would leave a schedule half old and half new with nothing
    // saying which half.
    await api('/tenants/1/hours', {
      method: 'PUT',
      body: { days: [{ weekday: 3, open_time: '10:00', close_time: '14:00' }] },
    });
    const back = await api('/tenants/1/hours');
    assert.equal(back.body.data.days.length, 1);
    assert.equal(back.body.data.days[0].weekday, 3);
  });
});
