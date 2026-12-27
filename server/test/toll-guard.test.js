import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';
import { tollKind, platformLimits, limitsFor } from '../src/services/toll-guard.js';

/**
 * A daily limit on international and premium calling.
 *
 *   - only international and premium calls count, never domestic, internal
 *     or emergency numbers;
 *   - the alert is on by default, at 80% and past the limit, once each a day;
 *   - blocking is off by default; turned on, an account past its limit loses
 *     international and premium dialling and nothing else -- the rendered
 *     configuration changes only in those gates, and only for that account;
 *   - a reseller administrator or the platform unblocks it, recorded, and it
 *     is not blocked again that day; nobody else can.
 */

const SERVER = path.join(import.meta.dirname, '..');
const ROOT = path.join(SERVER, '..');
const PASSWORD = 'test-password-1234';

describe('what counts', () => {
  test('international and premium numbers, and nothing else', () => {
    assert.equal(tollKind('+442071234567'), 'international');
    assert.equal(tollKind('011442071234567'), 'international');
    assert.equal(tollKind('+18765551234'), 'international', 'Jamaica is +1 and still international');
    assert.equal(tollKind('+19005551234'), 'premium');
    assert.equal(tollKind('9765551234'), 'premium');
    for (const domestic of ['+13035551234', '13035551234', '3035551234', '911', '933', '988', '711', '1001', '*97', '']) {
      assert.equal(tollKind(domestic), null, domestic);
    }
  });

  test('the alert is on and blocking is off unless somebody says otherwise', () => {
    assert.deepEqual(platformLimits({}), { limit_cents: 5000, limit_minutes: 120, alert_percent: 80, auto_block: false });
    assert.equal(platformLimits({ TOLL_AUTO_BLOCK: 'on' }).auto_block, true);
    assert.equal(platformLimits({ TOLL_DAILY_LIMIT_DOLLARS: 'lots' }).limit_cents, 5000, 'a typo is the default, not no limit');
    assert.equal(limitsFor({ toll_limit_cents: 1000, toll_auto_block: 1 }, {}).auto_block, true);
    assert.equal(limitsFor({ toll_auto_block: 0 }, { TOLL_AUTO_BLOCK: 'on' }).auto_block, false, 'the account’s own choice wins');
    assert.equal(limitsFor({}, {}).limit_minutes, 120);
  });
});

describe('an account past its limit', () => {
  let dir;
  let dbPath;
  let outbox;
  let etc;
  let proc;
  let BASE;
  const tokens = {};

  const inDb = (source, env = {}) => {
    const out = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `const { db, migrate } = await import('./src/db/index.js');
         const say = (v) => process.stdout.write('@@' + JSON.stringify(v ?? null));
         ${source}`],
      { cwd: SERVER, env: { ...process.env, DB_PATH: dbPath, MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox, ALERT_EMAIL: 'alerts@platform.example', ...env }, encoding: 'utf8', stdio: 'pipe' },
    );
    const at = out.indexOf('@@');
    return at >= 0 ? JSON.parse(out.slice(at + 2)) : null;
  };
  const check = (env = {}) => inDb(`
    const { checkTollUsage } = await import('./src/services/toll-guard.js');
    say(await checkTollUsage(1));`, env);
  const call = (dst, minutes, cents) => inDb(`
    db.prepare("INSERT INTO cdrs (tenant_id,uniqueid,calldate,src,dst,direction,billsec,cost_cents) VALUES (1,?,datetime('now','-5 minutes'),'1001',?,'outbound',?,?)")
      .run('u-' + Math.random(), '${dst}', ${minutes * 60}, ${cents});`);
  const mails = () => (fs.existsSync(outbox) ? fs.readdirSync(outbox).map((f) => fs.readFileSync(path.join(outbox, f), 'utf8')) : []);
  const sync = () =>
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-asterisk.mjs'), '--no-reload'], {
      cwd: ROOT, env: { ...process.env, DB_PATH: dbPath, ASTERISK_ETC: etc, RECORDINGS_DIR: path.join(dir, 'rec'), FAX_DIR: path.join(dir, 'fax'), VOICEMAIL_DIR: path.join(dir, 'vm') }, encoding: 'utf8',
    });
  const rendered = () => {
    const files = {};
    for (const sub of ['', 'pjsip.d', 'extensions.d']) {
      const d = path.join(etc, sub);
      if (!fs.existsSync(d)) continue;
      for (const name of fs.readdirSync(d)) {
        const f = path.join(d, name);
        if (fs.statSync(f).isFile() && name.endsWith('.conf')) {
          files[path.join(sub, name)] = fs.readFileSync(f, 'utf8').split('\n').filter((l) => !/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(l));
        }
      }
    }
    return files;
  };

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toll-guard-'));
    dbPath = path.join(dir, 'test.db');
    outbox = path.join(dir, 'outbox');
    etc = path.join(dir, 'etc');
    fs.mkdirSync(etc);
    inDb(`
      migrate();
      const bcrypt = (await import('bcryptjs')).default;
      const h = bcrypt.hashSync('${PASSWORD}', 4);
      db.prepare("INSERT INTO resellers (id,name,slug,support_email) VALUES (1,'R1','r1','support@r1.example'),(2,'R2','r2','')").run();
      const staff = db.prepare('INSERT INTO staff (email,name,password_hash,role,reseller_id) VALUES (?,?,?,?,?)');
      staff.run('ops@x.com', 'Ops', h, 'super_admin', null);
      staff.run('r1@x.com', 'R One', h, 'reseller_admin', 1);
      staff.run('tech@x.com', 'Tech', h, 'reseller_tech', 1);
      staff.run('r2@x.com', 'R Two', h, 'reseller_admin', 2);
      db.prepare("INSERT INTO plans (id,reseller_id,name,monthly_price_cents,max_extensions) VALUES (1,1,'Std',2500,25)").run();
      db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone,international_enabled,premium_enabled)
                  VALUES (1,1,'Acme','acme','acme.example','UTC',1,1),(2,1,'Calm','calm','calm.example','UTC',1,0)\`).run();
      db.prepare("INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,plan_id) VALUES (10,'admin@acme.example','Ada',?,'customer_admin',1,1,1)").run(h);
      // A carrier trunk each, which is what an outbound context needs to
      // render its dial permissions at all.
      for (const t of [1, 2]) {
        db.prepare("INSERT INTO trunks (owner_type, owner_id, name, provider, host, port, username, password, status) VALUES ('tenant', ?, ?, 'telnyx', 'sip.telnyx.com', 5060, ?, 'trunk-pass-123', 'registered')")
          .run(t, 'trunk-' + t, 'user' + t);
      }
      for (const [t, n] of [[1, '1001'], [2, '2001']]) {
        const ext = db.prepare("INSERT INTO extensions (tenant_id,user_id,number,display_name,status) VALUES (?,?,?,?,'active')").run(t, t === 1 ? 10 : null, n, 'Line ' + n).lastInsertRowid;
        db.prepare("INSERT INTO devices (tenant_id,extension_id,label,sip_username,sip_password,status) VALUES (?,?,'Desk',?,'pw-123456789','active')").run(t, ext, 'dev-' + n);
      }
    `);
    proc = await startServer({
      cwd: SERVER,
      env: {
        ...process.env, DB_PATH: dbPath, JWT_SECRET: 'f'.repeat(48), DEMO_MODE: 'false', SKIP_WEB_BUILD: '1',
        ASTERISK_DRIVER: 'mock', MFA_REQUIRED: 'false', AUTO_APPLY: 'off', LOGIN_ACCOUNT_RATE_LIMIT: '500', AUTH_RATE_LIMIT: '1000',
      },
    });
    BASE = proc.base;
    for (const [k, email] of [['ops', 'ops@x.com'], ['r1', 'r1@x.com'], ['tech', 'tech@x.com'], ['r2', 'r2@x.com'], ['admin', 'admin@acme.example']]) {
      const res = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: PASSWORD }) });
      tokens[k] = (await res.json()).token;
      assert.ok(tokens[k], email);
    }
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const api = async (p, { method = 'GET', body, token } = {}) => {
    const res = await fetch(`${BASE}${p}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  let before911;
  test('domestic calls count for nothing', () => {
    sync();
    before911 = rendered();
    call('+13035551234', 500, 9000);
    const r = check();
    assert.equal(r.usage.calls, 0);
    assert.equal(r.level ?? null, null);
    assert.equal(mails().length, 0);
  });

  test('a call that was refused or never went through is not a call that was made', () => {
    // As the portal files one: FAILED, no seconds. An account with international
    // off was shown these as calls, and its provider was emailed the number.
    inDb(`for (const [dst, how, seconds] of [['+18765551234', 'FAILED', 0], ['+18765551234', 'FAILED', 0], ['+442071234567', 'NO ANSWER', 0]]) {
      db.prepare("INSERT INTO cdrs (tenant_id,uniqueid,calldate,src,dst,direction,disposition,billsec) VALUES (2,?,datetime('now','-5 minutes'),'2001',?,'outbound',?,?)").run('f-' + Math.random(), dst, how, seconds);
    }`);
    const usage = () => inDb(`
      const { usageToday } = await import('./src/services/toll-guard.js');
      say(usageToday(db.prepare('SELECT * FROM tenants WHERE id = 2').get()));`);
    assert.deepEqual([usage().calls, usage().failed], [1, 2], 'one rang and was not answered; two were refused');
    const said = inDb(`
      const { tollAlertEmail } = await import('./src/services/email-templates.js');
      const limits = { limit_cents: 5000, limit_minutes: 120, alert_percent: 80 };
      const mail = (failed) => tollAlertEmail({ name: 'Calm', tenantId: 2, usage: { day: '2026-12-27', calls: 1, failed, minutes: 100, cost_cents: 10 }, limits, level: 'threshold' }).text;
      say([mail(2), mail(0)]);`);
    assert.match(said[0], /made 1 international or premium call\(s\) today \(2026-12-27\)\. 2 more did not go through\./);
    assert.doesNotMatch(said[1], /did not go through/);
    inDb('db.prepare("DELETE FROM cdrs WHERE tenant_id = 2").run();');
  });

  test('at 80% the provider is emailed once, and nothing is blocked', () => {
    call('+442071234567', 100, 1000); // 100 of 120 minutes
    const first = check();
    assert.equal(first.level, 'threshold');
    assert.equal(first.alerted, true);
    assert.equal(first.blocked, false);
    const again = check();
    assert.equal(again.alerted, false, 'the same alert went twice in a day');
    const sent = mails();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /support@r1\.example/);
    assert.match(sent[0], /alerts@platform\.example/);
  });

  test('past the limit with blocking off: emailed again, still not blocked', () => {
    call('+19005551234', 30, 500); // premium; now 130 minutes
    const r = check();
    assert.equal(r.level, 'limit');
    assert.equal(r.blocked, false);
    assert.equal(mails().length, 2);
    assert.equal(inDb('say(db.prepare("SELECT toll_blocked_at FROM tenants WHERE id = 1").get().toll_blocked_at);'), null);
  });

  test('with blocking on, international and premium dialling is switched off and nothing else changes', () => {
    const r = check({ TOLL_AUTO_BLOCK: 'on' });
    assert.equal(r.blocked, true);
    assert.equal(inDb(`say(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'international.blocked' AND tenant_id = 1").get().n);`), 1);
    sync();
    const after = rendered();
    // Compared context by context: what is allowed to change is the blocked
    // account's own outbound context, and in it only the two gates.
    const byContext = (files) => {
      const out = {};
      for (const [file, lines] of Object.entries(files)) {
        let ctx = `${file}:<top>`;
        for (const l of lines) {
          const head = /^\[([^\]]+)\]/.exec(l);
          if (head) ctx = `${file}:${head[1]}`;
          (out[ctx] ??= []).push(l);
        }
      }
      return out;
    };
    const was = byContext(before911);
    const now = byContext(after);
    const changed = [...new Set([...Object.keys(was), ...Object.keys(now)])]
      .filter((c) => JSON.stringify(was[c] ?? []) !== JSON.stringify(now[c] ?? []));
    assert.deepEqual(changed, ['extensions.d/outbound.conf:outbound-tenant-1'], 'something other than the blocked account’s outbound gates changed');
    const ctx = 'extensions.d/outbound.conf:outbound-tenant-1';
    const gone = was[ctx].filter((l) => !now[ctx].includes(l));
    const added = now[ctx].filter((l) => !was[ctx].includes(l));
    // Each emergency and relay number gets an entry of its own that goes
    // straight to the carrier: whatever brings it here, the gates are not in
    // its way.
    const entry = (number) => {
      const at = now[ctx].findIndex((l) => l.startsWith(`exten => ${number},1,`));
      assert.ok(at >= 0, `no entry for ${number}`);
      const body = [];
      for (let i = at; i < now[ctx].length && (i === at || now[ctx][i].startsWith(' same')); i++) body.push(now[ctx][i]);
      return body;
    };
    for (const number of ['911', '933', '988', '711']) {
      const body = entry(number);
      assert.ok(body.some((l) => /Dial\(PJSIP\/\$\{DIALNUM\}@/.test(l)), `${number} does not dial`);
      assert.ok(!body.some((l) => /intl|premium|GROUP_COUNT|REGEX/.test(l)), `${number} passes a gate: ${body.join(' | ')}`);
    }
    const emergencyLines = new Set(['911', '933', '988', '711'].flatMap(entry));
    for (const l of gone) assert.match(l, /intl|premium|International|Premium|Progress\(\)|Playback\(cannot-complete-as-dialed,noanswer\)|Hangup\(21\)|DIALNUM|^$/, `unexpected removal: ${l}`);
    for (const l of added.filter((x) => !emergencyLines.has(x))) {
      assert.match(l, /intl|premium|International|Premium|Progress\(\)|Playback\(cannot-complete-as-dialed,noanswer\)|Hangup\(21\)|DIALNUM|^$/, `unexpected change: ${l}`);
    }
    assert.ok(added.some((l) => /intl,1/.test(l)), 'the international gate was not rendered');
    assert.ok(added.some((l) => /premium,1/.test(l)), 'the premium gate was not rendered');
  });

  test('the account sees that it is blocked, and not what its calls cost the platform', async () => {
    // One as it was written before, with the figures in it.
    inDb(`db.prepare("INSERT INTO audit_log (actor_email, actor_role, tenant_id, reseller_id, action, entity, entity_id, detail) VALUES ('system','system',1,1,'international.blocked','tenant','1',?)")
      .run(JSON.stringify({ usage: { day: '2026-01-02', calls: 3, minutes: 7, cost_cents: 4321 }, limits: { limit_cents: 4322, limit_minutes: 5, auto_block: true } }));
      db.prepare("INSERT INTO audit_log (actor_email, actor_role, tenant_id, reseller_id, action, entity, entity_id, detail) VALUES ('p@x.com','reseller_admin',1,1,'outside_calls.unblocked','tenant','1',?)")
      .run(JSON.stringify({ was_reason: 'Past it: $43.21', reason: 'Busy day' }));`);
    const FIGURES = /toll_blocked_reason|toll_limit|toll_auto|toll_unblocked|cost_cents|limit_cents|\$\d|4321|4322/;
    for (const p of ['/tenants', '/tenants/1', '/dashboard']) {
      const said = JSON.stringify((await api(p, { token: tokens.admin })).body.data);
      assert.match(said, /"toll_blocked_at":"2/, p);
      assert.doesNotMatch(said.replace(/"recent_calls":\[.*?\]/, ''), /toll_blocked_reason|toll_limit|toll_auto|toll_unblocked/, p);
    }
    const log = await api('/system/audit?action=international.&limit=50', { token: tokens.admin });
    assert.equal(log.body.data.length, 2);
    assert.doesNotMatch(JSON.stringify(log.body), FIGURES);
    assert.deepEqual(JSON.parse(log.body.data[0].detail), { usage: { day: '2026-01-02', calls: 3, minutes: 7 }, limits: { limit_minutes: 5, auto_block: true } });
    assert.deepEqual(Object.keys(JSON.parse(log.body.data[1].detail)), ['day', 'minutes', 'limit_minutes']);
    const lifted = (await api('/system/audit?action=outside_calls.unblocked', { token: tokens.admin })).body.data;
    assert.deepEqual(lifted.map((r) => JSON.parse(r.detail)), [{ reason: 'Busy day' }]);
    // Nor by looking for one: a search that finds the row has said what is in it.
    assert.equal((await api('/system/audit?q=4321', { token: tokens.admin })).body.total, 0);
    const csv = await fetch(`${BASE}/system/audit?format=csv`, { headers: { Authorization: `Bearer ${tokens.admin}` } }).then((r) => r.text());
    assert.match(csv, /international\.blocked/);
    assert.doesNotMatch(csv, FIGURES);
    // Its provider goes on seeing all of it.
    assert.match((await api('/tenants/1', { token: tokens.r1 })).body.data.toll_blocked_reason, /\$/);
    assert.equal((await api('/system/audit?q=4321', { token: tokens.r1 })).body.total, 1);
    assert.match(JSON.stringify((await api('/system/audit?q=4321', { token: tokens.r1 })).body.data), /4321/);
    inDb(`db.prepare("DELETE FROM audit_log WHERE action = 'outside_calls.unblocked' OR detail LIKE '%4321%'").run();`);
  });

  test('a plain account administrator, a technician and another reseller cannot unblock it', async () => {
    assert.equal((await api('/tenants/1/toll-guard/unblock', { method: 'POST', token: tokens.admin })).status, 403);
    assert.equal((await api('/tenants/1/toll-guard', { token: tokens.admin })).status, 403);
    assert.equal((await api('/tenants/1/toll-guard/unblock', { method: 'POST', token: tokens.tech })).status, 403);
    assert.equal((await api('/tenants/1/toll-guard/unblock', { method: 'POST', token: tokens.r2 })).status, 404);
    const seen = await api('/tenants/1/toll-guard', { token: tokens.tech });
    assert.equal(seen.status, 200);
    assert.ok(seen.body.data.blocked);
  });

  test('the reseller unblocks it, it is recorded, and it is not blocked again today', async () => {
    const res = await api('/tenants/1/toll-guard/unblock', { method: 'POST', token: tokens.r1, body: { reason: 'Customer confirmed the calls' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.blocked, null);
    assert.equal(inDb(`say(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'international.unblocked'").get().n);`), 1);
    call('+442071234567', 10, 100);
    const r = check({ TOLL_AUTO_BLOCK: 'on' });
    assert.equal(r.blocked, false);
    assert.equal((await api('/tenants/1/toll-guard/unblock', { method: 'POST', token: tokens.r1 })).status, 409);
  });

  test('a restricted account’s 911, 933, 988 and 711 go straight to the carrier', () => {
    inDb(`db.prepare("UPDATE tenants SET calling_restricted = 1, international_enabled = 0 WHERE id = 2").run();`);
    sync();
    const lines = fs.readFileSync(path.join(etc, 'extensions.d', 'outbound.conf'), 'utf8').split('\n');
    const start = lines.findIndex((l) => l.startsWith('[outbound-tenant-2]'));
    const ctx = lines.slice(start, lines.findIndex((l, i) => i > start && l.startsWith('[')));
    for (const number of ['911', '933', '988', '711']) {
      const at = ctx.findIndex((l) => l.startsWith(`exten => ${number},1,`));
      assert.ok(at >= 0, `no entry for ${number}`);
      const body = [ctx[at]];
      for (let i = at + 1; ctx[i]?.startsWith(' same'); i++) body.push(ctx[i]);
      assert.ok(body.some((l) => /Dial\(/.test(l)), `${number} does not dial`);
      assert.ok(!body.some((l) => /intl|premium|GROUP_COUNT/.test(l)), `${number} passes a gate on a restricted account: ${body.join(' | ')}`);
    }
    inDb(`db.prepare("UPDATE tenants SET calling_restricted = 0, international_enabled = 1 WHERE id = 2").run();`);
  });

  test('toll-free numbers never count', () => {
    for (const n of ['+18005551234', '18885551234', '8445551234']) assert.equal(tollKind(n), null, n);
  });

  test('after an unblock, passing the limit again that day is emailed again', async () => {
    inDb(`db.prepare("UPDATE tenants SET toll_auto_block = 0, toll_blocked_at = datetime('now'), toll_blocked_reason = 'test' WHERE id = 1").run();`);
    const claimed = () => inDb(`say(db.prepare("SELECT count(*) AS n FROM toll_alerts WHERE tenant_id = 1").get().n);`);
    assert.ok(claimed() > 0, 'today’s alerts should already be claimed');
    assert.equal((await api('/tenants/1/toll-guard/unblock', { method: 'POST', token: tokens.ops })).status, 200);
    assert.equal(claimed(), 0, 'the unblock did not let the day’s alerts go again');
    const before = mails().length;
    call('+33123456789', 5, 100);
    const r = check();
    assert.equal(r.level, 'limit');
    assert.equal(r.alerted, true);
    assert.equal(mails().length, before + 1);
  });

  test('limits are set per account, and a negative one is refused', async () => {
    const res = await api('/tenants/2/toll-guard', { method: 'PATCH', token: tokens.r1, body: { limit_dollars: 10, limit_minutes: 0, auto_block: true } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.limits.limit_cents, 1000);
    assert.equal(res.body.data.limits.auto_block, true);
    for (const body of [{ limit_dollars: -1 }, { limit_dollars: '' }, { limit_dollars: 'lots' }, { limit_minutes: 1.5 }, { limit_dollars: 0.004 }, { limit_minutes: [7] }]) {
      assert.equal((await api('/tenants/2/toll-guard', { method: 'PATCH', token: tokens.r1, body })).status, 422, JSON.stringify(body));
    }
    assert.equal((await api('/tenants/2/toll-guard', { method: 'PATCH', token: tokens.tech, body: { limit_dollars: 5 } })).status, 403);
  });

  describe('the limit on every outside call, in the portal', () => {
    const limits = (token, more = {}) => api('/calling-limits', { token, ...more });
    const guard = (body, token = tokens.r1, t = 2) => api(`/tenants/${t}/toll-guard`, { method: 'PATCH', token, body });

    test('an account’s own answer has what it had, and the total beside it', async () => {
      const { body } = await api('/tenants/2/toll-guard', { token: tokens.tech });
      assert.deepEqual(Object.keys(body.data), ['usage', 'limits', 'own', 'blocked', 'platform', 'total']);
      const { total } = body.data;
      assert.deepEqual(total.own, { limit_cents: null, limit_minutes: null, auto_block: null });
      assert.equal(total.blocked, null);
      assert.deepEqual([total.limits.auto_block, total.limits.blocks, total.limits.chosen], [false, false, { cents: false, minutes: false }]);
    });

    test('the platform’s figures are its administrators’ alone', async () => {
      for (const who of ['r1', 'tech', 'r2', 'admin']) {
        assert.equal((await limits(tokens[who])).status, 403, who);
        assert.equal((await limits(tokens[who], { method: 'PUT', body: { total_limit_minutes: 5 } })).status, 403, who);
      }
    });

    test('blocking needs a figure somebody chose, for the platform and for an account', async () => {
      const on = await limits(tokens.ops, { method: 'PUT', body: { total_auto_block: true } });
      assert.equal(on.status, 422);
      assert.match(on.body.error, /figure/);
      assert.equal((await limits(tokens.ops)).body.data.total.auto_block, false, 'the refusal was saved anyway');
      assert.equal((await limits(tokens.ops, { method: 'PUT', body: { total_auto_block: true, total_limit_minutes: 0 } })).status, 422);
      assert.equal((await guard({ total_auto_block: true })).status, 422);
      assert.equal((await api('/tenants/2/toll-guard', { token: tokens.r1 })).body.data.total.own.auto_block, null);
      const both = await guard({ total_auto_block: true, total_limit_minutes: 300 });
      assert.equal(both.status, 200, JSON.stringify(both.body));
      assert.equal(both.body.data.total.limits.blocks, true);
      // The international limit beside it was not touched.
      assert.equal(both.body.data.own.limit_cents, 1000);
      assert.equal((await guard({ total_auto_block: null, total_limit_minutes: null })).body.data.total.limits.blocks, false);
      for (const body of [{ total_limit_dollars: -1 }, { total_limit_dollars: '' }, { total_limit_minutes: 1.5 }]) assert.equal((await guard(body)).status, 422, JSON.stringify(body));
      for (const [who, status] of [['tech', 403], ['admin', 403], ['r2', 404]]) assert.equal((await guard({ total_limit_minutes: 5 }, tokens[who])).status, status, who);
    });

    test('what the platform saves applies to an account with nothing of its own, and is recorded', async () => {
      const saved = await limits(tokens.ops, { method: 'PUT', body: { total_limit_dollars: 12.5, total_limit_minutes: 700, total_auto_block: true, limit_minutes: 60 } });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.deepEqual(saved.body.data.saved, { limit_dollars: null, limit_minutes: 60, auto_block: null, total_limit_dollars: 12.5, total_limit_minutes: 700, total_auto_block: true });
      assert.deepEqual(saved.body.data.env, {});
      const { data } = (await api('/tenants/1/toll-guard', { token: tokens.ops })).body;
      assert.deepEqual([data.total.limits.limit_cents, data.total.limits.limit_minutes, data.total.limits.blocks], [1250, 700, true]);
      assert.equal(data.limits.limit_minutes, 60, 'the international limit is set there as well');
      assert.equal(inDb(`say(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'calling_limits.changed' AND actor_email = 'ops@x.com'").get().n);`), 1);
      await limits(tokens.ops, { method: 'PUT', body: { total_limit_dollars: null, total_limit_minutes: null, total_auto_block: null, limit_minutes: null } });
      assert.equal((await api('/tenants/1/toll-guard', { token: tokens.ops })).body.data.limits.limit_minutes, 120);
    });

    test('stopped: the account sees that, not what its calls cost; only its provider lets it go on', async () => {
      inDb(`db.prepare("UPDATE tenants SET spend_blocked_at = datetime('now'), spend_blocked_reason = 'Past it: $12.00' WHERE id = 1").run();
            db.prepare("INSERT OR IGNORE INTO toll_alerts (tenant_id, day, level) VALUES (1, date('now'), 'total-limit'), (1, date('now'), 'limit')").run();`);
      const seen = JSON.stringify((await api('/tenants/1', { token: tokens.admin })).body.data);
      assert.match(seen, /"spend_blocked_at":"2/);
      assert.doesNotMatch(seen, /spend_blocked_reason|spend_limit|spend_auto|12\.00/);
      inDb(`db.prepare("INSERT INTO cdrs (tenant_id,uniqueid,calldate,src,dst,direction,billsec,sent_out,sent_out_cents) VALUES (1,'leg',datetime('now'),'+13035550100','+13035551000','inbound',60,'+13035550111',7.77)").run();`);
      const home = (await api('/dashboard', { token: tokens.admin })).body.data;
      assert.ok(home.tenant.spend_blocked_at, 'their home page says so');
      const lists = [home, (await api('/cdrs?limit=500', { token: tokens.admin })).body.data];
      assert.match(JSON.stringify(lists[1]), /"sent_out":"\+13035550111"/);
      assert.doesNotMatch(JSON.stringify(lists), /spend_blocked_reason|spend_limit|spend_auto|spend_unblocked|12\.00|sent_out_cents|7\.77/);
      const lift = (token) => api('/tenants/1/toll-guard/total/unblock', { method: 'POST', token, body: { reason: 'Busy day' } });
      for (const [who, status] of [['admin', 403], ['tech', 403], ['r2', 404]]) assert.equal((await lift(tokens[who])).status, status, who);
      const res = await lift(tokens.r1);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.data.total.blocked, null);
      assert.equal((await lift(tokens.r1)).status, 409);
      assert.deepEqual(inDb(`say(db.prepare("SELECT level FROM toll_alerts WHERE tenant_id = 1 AND day = date('now') AND level LIKE '%limit'").all());`), [{ level: 'limit' }], 'it is the total’s marks that are taken off');
      assert.match(inDb(`say(db.prepare("SELECT detail FROM audit_log WHERE action = 'outside_calls.unblocked'").get().detail);`), /Busy day/);
    });
  });
});
