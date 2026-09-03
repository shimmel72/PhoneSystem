import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * Callers this account does not want to hear from.
 *
 * The failure worth testing for is not "the rule did not save" -- it is the
 * rule that saves, appears on the page, and matches nothing. Carriers disagree
 * about how a calling number is presented: the same caller arrives as
 * +13035551212, 13035551212 or 3035551212 depending on the trunk and the day,
 * so a rule that matches only the form somebody typed blocks that caller on
 * Tuesdays and nobody can work out why.
 *
 * The other half is the catch-all. Screening is a Gosub, and a Gosub into a
 * context with no matching extension is an error that drops the call -- so a
 * missing `_.` would block every caller instead of the listed ones.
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

describe('call blocking', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blocking-'));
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
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','Reception')").run();
         db.prepare(\`INSERT INTO voicemail_boxes (id,tenant_id,extension_id,mailbox,name)
                     VALUES (30,1,11,'1001','Reception')\`).run();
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

  test('no rules means no screening at all', async () => {
    // Not an empty context: every inbound call would pay for a Gosub that can
    // only ever Return.
    const dp = await plan();
    assert.doesNotMatch(dp, /\[screen-1\]/);
    assert.doesNotMatch(dp, /Gosub\(screen-1/);
  });

  test('one number blocks every form the carrier might send it in', async () => {
    const made = await api('/call-blocks?tenantId=1', {
      method: 'POST',
      body: { kind: 'number', value: '(303) 555-1212', note: 'Vehicle warranties' },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));

    // Typed with brackets and dashes; matched as digits, three ways.
    assert.deepEqual(made.body.data.patterns, ['_3035551212', '_13035551212', '_+13035551212']);

    const dp = await plan();
    for (const p of ['_3035551212', '_13035551212', '_+13035551212']) {
      assert.match(dp, new RegExp(`exten => \\${p},1,Goto\\(block-\\d+,1\\)`.replace('\\_', '_')));
    }
  });

  test('screening runs before everything else on the call', async () => {
    const dp = await plan();
    const did = dp.split('exten => +13035550001,1')[1]?.split('\nexten =>')[0] ?? '';
    const screen = did.indexOf('Gosub(screen-1,s,1)');
    const dest = did.indexOf('Goto(tenant-1,1001,1)');
    assert.ok(screen >= 0, 'the number is never screened');
    assert.ok(dest === -1 || screen < dest, 'a blocked caller would reach the destination first');
  });

  test('the catch-all exists, or every caller is blocked', async () => {
    // Gosub into a context with no matching extension is an error that drops
    // the call. Without this, screening blocks everybody rather than the list.
    const dp = await plan();
    const ctx = dp.split('[screenmatch-1]')[1]?.split('\n[')[0] ?? '';
    assert.match(ctx, /exten => _\.,1,Return\(\)/, 'unblocked callers would be dropped');
  });

  test('an area code matches seven digits after it, not anything', async () => {
    const made = await api('/call-blocks?tenantId=1', {
      method: 'POST',
      body: { kind: 'area_code', value: '900', action: 'busy' },
    });
    assert.equal(made.status, 201);
    // A dot would also catch a longer international number that happens to
    // start with the same three digits.
    assert.deepEqual(made.body.data.patterns, ['_900NXXXXXX', '_1900NXXXXXX', '_+1900NXXXXXX']);
  });

  test('a prefix does not match the prefix itself', async () => {
    const made = await api('/call-blocks?tenantId=1', {
      method: 'POST',
      body: { kind: 'prefix', value: '1876' },
    });
    assert.equal(made.status, 201);
    // `!` would match zero more characters, so a rule for 1876 would block a
    // call from the literal number 1876.
    for (const p of made.body.data.patterns) {
      assert.ok(p.endsWith('.'), `${p} should require at least one more digit`);
      assert.ok(!p.includes('!'), `${p} must not match the prefix alone`);
    }
  });

  test('a pattern that matches everybody is refused', async () => {
    // It would block every inbound call, and the block list is the last place
    // anybody would look for the reason.
    const bad = await api('/call-blocks?tenantId=1', {
      method: 'POST',
      body: { kind: 'pattern', value: '.' },
    });
    assert.equal(bad.status, 422);
    assert.match(bad.body.error ?? '', /every caller/i);
  });

  test('a pattern with nonsense in it is refused, not saved and skipped', async () => {
    const bad = await api('/call-blocks?tenantId=1', {
      method: 'POST',
      body: { kind: 'pattern', value: 'drop table' },
    });
    assert.equal(bad.status, 422);
  });

  test('anonymous callers are caught by every spelling', async () => {
    const made = await api('/call-blocks?tenantId=1', {
      method: 'POST',
      body: { kind: 'anonymous', action: 'message' },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));

    const dp = await plan();
    // Carriers disagree: some send an empty From user, some the literal word.
    // Catching only the empty case would let the others through while the
    // screen says anonymous callers are blocked.
    for (const spelling of ['""', '"anonymous"', '"unavailable"']) {
      assert.match(dp, new RegExp(`\\$\\{CALLERID\\(num\\)\\}" = ${spelling.replace(/"/g, '"')}`));
    }
  });

  test('an anonymous rule takes no number', async () => {
    const bad = await api('/call-blocks?tenantId=1', {
      method: 'POST',
      body: { kind: 'anonymous', value: '3035551212' },
    });
    assert.equal(bad.status, 422);
  });

  test('each rule can end the call its own way', async () => {
    const dp = await plan();
    // hangup: dropped without answering. Answering tells a dialler the number
    // is live, which is the opposite of what blocking is for.
    assert.match(dp, /exten => block-1,1,NoOp\(blocked[^\n]*\n same => n,Set\(CDR\(userfield\)=blocked:1\)\n same => n,Hangup\(\)/);
    // busy: an engaged tone for the area-code rule.
    assert.match(dp, /Busy\(5\)/);
    // message: answered and told.
    assert.match(dp, /Playback\(ss-noservice\)/);
  });

  test('every blocked call is tagged so the account can see what it caught', async () => {
    // A block list nobody can see the effect of grows until it is blocking
    // customers, and the only other way to find that out is somebody
    // complaining they cannot get through.
    const dp = await plan();
    const blocks = dp.split('\n').filter((l) => l.includes('CDR(userfield)=blocked:'));
    assert.ok(blocks.length >= 4, `every rule should tag the CDR, found ${blocks.length}`);
  });

  test('voicemail as an action needs a mailbox that works', async () => {
    const noBox = await api('/call-blocks?tenantId=1', {
      method: 'POST',
      body: { kind: 'number', value: '2125550000', action: 'voicemail' },
    });
    assert.equal(noBox.status, 422);
    assert.match(noBox.body.error ?? '', /mailbox/i);

    const good = await api('/call-blocks?tenantId=1', {
      method: 'POST',
      body: { kind: 'number', value: '2125550000', action: 'voicemail', action_id: 30 },
    });
    assert.equal(good.status, 201, JSON.stringify(good.body));
  });

  test('the same caller cannot be blocked twice', async () => {
    const again = await api('/call-blocks?tenantId=1', {
      method: 'POST',
      body: { kind: 'area_code', value: '900' },
    });
    assert.equal(again.status, 409);
  });

  test('removing a rule takes it out of the dialplan', async () => {
    const list = (await api('/call-blocks?tenantId=1')).body.data;
    const rule = list.find((r) => r.kind === 'area_code');
    const gone = await api(`/call-blocks/${rule.id}`, { method: 'DELETE' });
    assert.equal(gone.status, 200);

    const dp = await plan();
    assert.doesNotMatch(dp, /_900NXXXXXX/);
  });
});
