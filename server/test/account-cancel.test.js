import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';
import { calendarStandIn } from './helpers/calendar-stand-in.js';

/**
 * Cancelling an account instead of deleting it.
 *
 * Deleting takes the invoices, payments and call records with the phone
 * system, and those are records somebody may have to produce years later. So
 * an account with any of them is cancelled: service stops, sign-in stops,
 * billing stops, and the rows stay. What this file holds the change to:
 *
 *   - the switch is given nothing for a cancelled account, and nothing else
 *     about the rendered configuration moves;
 *   - its people are refused at every door, and sessions they already hold
 *     stop -- the apps with the 401 they sign out on;
 *   - the billing run makes nothing for it, and what it was billed stays;
 *   - its numbers and its 911 registrations are left exactly where they were,
 *     and the reports say so;
 *   - delete is refused while there is history, allowed without it, and a
 *     purge is the platform's super administrator's alone, after retention;
 *   - a reseller reaches only its own customers;
 *   - reactivating brings all of it back;
 *   - the contract a quote was sold on reaches the account.
 */

const SERVER = path.join(import.meta.dirname, '..');
const ROOT = path.join(SERVER, '..');
const SYNC = path.join(ROOT, 'scripts', 'sync-asterisk.mjs');
const PASSWORD = 'test-password-1234';

let dir;
let dbPath;
let etc;
let proc;
let BASE;
const tokens = {};
// Google's and Microsoft's calendars, on this machine: nothing here reaches either.
const cal = await calendarStandIn();

const api = async (p, { method = 'GET', body, token = tokens.r1 } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const login = async (email, door = '/auth/login', extra = {}) =>
  api(door, { method: 'POST', token: null, body: { email, password: PASSWORD, ...extra } });

/** Runs a script against the scratch database and returns what it printed after @@, parsed. */
const inDb = (source) => {
  const out = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { db, migrate } = await import('./src/db/index.js');
       const say = (v) => process.stdout.write('@@' + JSON.stringify(v ?? null));
       ${source}`,
    ],
    { cwd: SERVER, env: { ...process.env, DB_PATH: dbPath }, encoding: 'utf8', stdio: 'pipe' },
  );
  const at = out.indexOf('@@');
  return at >= 0 ? JSON.parse(out.slice(at + 2)) : null;
};

/** The configuration push, against a scratch /etc/asterisk. */
const sync = () =>
  execFileSync(process.execPath, [SYNC, '--no-reload'], {
    cwd: ROOT,
    env: { ...process.env, DB_PATH: dbPath, ASTERISK_ETC: etc },
    encoding: 'utf8',
  });

/** Every file the sync wrote, by path, with the generated-at line taken out. */
const rendered = () => {
  const files = {};
  for (const sub of ['', 'pjsip.d', 'extensions.d']) {
    const d = path.join(etc, sub);
    if (!fs.existsSync(d)) continue;
    for (const name of fs.readdirSync(d)) {
      const file = path.join(d, name);
      if (!fs.statSync(file).isFile() || !name.endsWith('.conf')) continue;
      files[path.join(sub, name)] = fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => !/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(l));
    }
  }
  return files;
};

const CLOSING = /tenant-1\b|5550100|closing/i;
const NEIGHBOUR = /tenant-3\b|5550300|neighbour/i;

/**
 * A rendered line with the checkout's and the scratch directory's own paths
 * taken out. The dialplan carries absolute paths (recordings, voicemail), and
 * a checkout that happens to sit under a folder called "closing" must not
 * read as the cancelled account still being there.
 */
const own = (line) => line.replaceAll(ROOT, '<root>').replaceAll(dir, '<tmp>');

describe('cancelling an account', () => {
  let beforeFiles;
  let portalToken;
  let mobileToken;

  // Calendar arithmetic for the renewal date, done the simple way.
  const today = new Date().toISOString().slice(0, 10);

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-cancel-'));
    dbPath = path.join(dir, 'test.db');
    etc = path.join(dir, 'etc');
    fs.mkdirSync(etc, { recursive: true });

    inDb(`
      migrate();
      const bcrypt = (await import('bcryptjs')).default;
      const h = bcrypt.hashSync('${PASSWORD}', 4);
      db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'Reseller One','r1'),(2,'Reseller Two','r2')").run();
      const staff = db.prepare('INSERT INTO staff (email,name,password_hash,role,reseller_id) VALUES (?,?,?,?,?)');
      staff.run('ops@x.com', 'Ops', h, 'super_admin', null);
      staff.run('r1@x.com', 'R One', h, 'reseller_admin', 1);
      staff.run('r2@x.com', 'R Two', h, 'reseller_admin', 2);
      db.prepare("INSERT INTO plans (id,reseller_id,name,monthly_price_cents,max_extensions) VALUES (1,1,'Std',2500,25)").run();

      const tenant = db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,service_start,created_at)
                                  VALUES (?,?,?,?,?,?,'2025-06-01 12:00:00')\`);
      tenant.run(1, 1, 'Closing Co', 'closing', 'closing.example.com', '2026-01-05');
      tenant.run(2, 1, 'Mistake Co', 'mistake', 'mistake.example.com', null);
      tenant.run(3, 1, 'Neighbour Co', 'neighbour', 'neighbour.example.com', null);
      tenant.run(4, 2, 'Elsewhere Co', 'elsewhere', 'elsewhere.example.com', null);

      // A person on each account that has a phone system, holding its line.
      const user = db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,plan_id)
                                VALUES (?,?,?,?,'customer_admin',1,?,1)\`);
      user.run(10, 'admin@closing.example', 'Casey Close', h, 1);
      user.run(30, 'admin@neighbour.example', 'Nia Bour', h, 3);
      for (const [t, uid, num, slug, e164] of [[1, 10, '1001', 'closing', '+13035550100'], [3, 30, '3001', 'neighbour', '+13035550300']]) {
        const ext = db.prepare(\`INSERT INTO extensions (tenant_id,user_id,number,display_name,status)
                                VALUES (?,?,?,?,'active')\`).run(t, uid, num, 'Desk ' + num).lastInsertRowid;
        db.prepare(\`INSERT INTO devices (tenant_id,extension_id,user_id,label,sip_username,sip_password,status)
                    VALUES (?,?,?,'Desk phone',?,'s3cret-pass','active')\`).run(t, ext, uid, slug + '-' + num);
        db.prepare(\`INSERT INTO dids (reseller_id,tenant_id,e164,destination_type,destination_id,status)
                    VALUES (1,?,?,'extension',?,'active')\`).run(t, e164, Number(num));
      }

      // Closing Co's history: what was billed, what was paid, a call, a 911
      // acknowledgement, and a 911 address the carrier holds.
      const inv = db.prepare(\`INSERT INTO invoices (tenant_id,reseller_id,number,period_start,period_end,status,
                                                     subtotal_cents,total_cents,due_date)
                               VALUES (1,1,'INV-1','2026-01-05','2026-02-05','open',2500,2500,'2026-02-20')\`).run().lastInsertRowid;
      db.prepare("INSERT INTO payments (tenant_id,invoice_id,amount_cents,method) VALUES (1,?,1000,'check')").run(inv);
      db.prepare(\`INSERT INTO cdrs (tenant_id,uniqueid,calldate,src,dst) VALUES (1,'u-1','2026-02-01 10:00:00','1001','3035559999')\`).run();
      db.prepare(\`INSERT INTO legal_acceptances (tenant_id,tenant_name,reseller_id,user_id,user_email,document,version,content_hash)
                  VALUES (1,'Closing Co',1,10,'admin@closing.example','911-notice','1','abc')\`).run();
      const dev = db.prepare("SELECT id FROM devices WHERE tenant_id = 1").get().id;
      db.prepare(\`INSERT INTO e911_locations (tenant_id,device_id,caller_name,street,city,state,postal_code,status,
                                               provider,provider_address_id,provider_endpoint_id,sip_from_id)
                  VALUES (1,?,'Casey Close','1 Main St','Denver','CO','80202','verified','telnyx','addr-1','ep-1','from-1')\`).run(dev);
    `);

    proc = await startServer({
      cwd: SERVER,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        ASTERISK_DRIVER: 'mock',
        MFA_REQUIRED: 'false',
        LOGIN_ACCOUNT_RATE_LIMIT: '500',
        AUTH_RATE_LIMIT: '1000',
        AUTO_APPLY: 'off',
        ...cal.env,
      },
    });
    BASE = proc.base;
    for (const [k, email] of [['ops', 'ops@x.com'], ['r1', 'r1@x.com'], ['r2', 'r2@x.com'], ['c3', 'admin@neighbour.example']]) {
      const res = await login(email);
      assert.equal(res.status, 200, `${email} could not sign in: ${JSON.stringify(res.body)}`);
      tokens[k] = res.body.token;
    }
  });

  after(() => {
    proc?.stop();
    cal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // ------------------------------------------------------------- who may ---

  test("a reseller cannot cancel, reactivate or delete another reseller's customer", async () => {
    for (const [p, method] of [['/tenants/1/cancel', 'POST'], ['/tenants/1/reactivate', 'POST'], ['/tenants/1', 'DELETE']]) {
      const res = await api(p, { method, token: tokens.r2, body: { reason: 'Not mine', confirm: 'Closing Co' } });
      assert.equal(res.status, 404, `${method} ${p} reached another reseller's customer`);
    }
    // Nor can the account's own administrator close it.
    const own = await api('/tenants/3/cancel', { method: 'POST', token: tokens.c3, body: { reason: 'Leaving' } });
    assert.equal(own.status, 403);
  });

  // --------------------------------------------------------------- delete ---

  test('deleting an account with history is refused, says to cancel instead, and touches nothing', async () => {
    const preview = await api('/tenants/1/deletion');
    assert.equal(preview.status, 200);
    assert.equal(preview.body.data.deletable, false);
    assert.deepEqual(
      preview.body.data.records_kept.map((r) => r.name).sort(),
      ['cdrs', 'invoices', 'legal_acceptances', 'payments'],
    );
    assert.match(preview.body.data.refusal, /Cancel the account instead/);

    const res = await api('/tenants/1', { method: 'DELETE', body: { confirm: 'Closing Co' } });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /Cancel the account instead/);
    // Refused before the carrier: the number and the account are both there.
    assert.equal(inDb(`say(db.prepare("SELECT count(*) AS n FROM dids WHERE tenant_id = 1").get().n)`), 1);
    assert.equal((await api('/tenants/1')).body.data.status, 'active');
  });

  test('an account with no history is deleted exactly as before', async () => {
    const preview = await api('/tenants/2/deletion');
    assert.equal(preview.body.data.deletable, true);
    const res = await api('/tenants/2', { method: 'DELETE', body: { confirm: 'Mistake Co' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await api('/tenants/2')).status, 404);
  });

  // --------------------------------------------------------------- cancel ---

  test('a cancellation needs a reason and a date that has come', async () => {
    const noReason = await api('/tenants/1/cancel', { method: 'POST', body: {} });
    assert.equal(noReason.status, 422);
    const future = await api('/tenants/1/cancel', { method: 'POST', body: { reason: 'Leaving', effective_date: '2999-01-01' } });
    assert.equal(future.status, 422);
    assert.match(future.body.error, /has not come yet/);
    const beforeOpening = await api('/tenants/1/cancel', { method: 'POST', body: { reason: 'Leaving', effective_date: '2020-01-01' } });
    assert.equal(beforeOpening.status, 422);
    // And the edit form cannot set it either: cancelling records a date and a reason.
    const patched = await api('/tenants/3', { method: 'PATCH', body: { status: 'cancelled' } });
    assert.equal(patched.status, 422);
    assert.match(patched.body.error, /Cancel account/);
    assert.equal((await api('/tenants/1')).body.data.status, 'active');
  });

  test('cancelling stops the service and says what stays behind', async () => {
    // What everybody holds before: a portal session, an app session, and the switch's files.
    portalToken = (await login('admin@closing.example')).body.token;
    const app = await login('admin@closing.example', '/auth/mobile/login', { install_id: 'casey-phone' });
    assert.equal(app.status, 200, JSON.stringify(app.body));
    assert.ok(app.body.config, 'the app was not given its configuration before the cancel');
    mobileToken = app.body.token;
    assert.equal((await api('/mobile/config?install_id=casey-phone', { token: mobileToken })).status, 200);
    sync();
    beforeFiles = rendered();
    assert.ok(beforeFiles['pjsip.d/tenant-1.conf'], 'the cancelled account had no endpoints to begin with');

    const res = await api('/tenants/1/cancel', { method: 'POST', body: { reason: 'Moved to another provider' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.status, 'cancelled');
    assert.match(res.body.data.cancelled_on, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(res.body.closure.effective_date, res.body.data.cancelled_on);
    assert.equal(res.body.data.cancel_reason, 'Moved to another provider');
    assert.deepEqual(res.body.closure.numbers_kept.map((n) => n.e164), ['+13035550100']);
    assert.equal(res.body.closure.e911_registered.length, 1, 'the 911 registration the carrier holds was not reported');
    assert.equal(res.body.closure.open_invoices, 1);
    assert.match(res.body.closure.what_happens.join(' '), /stay with the account until you release or port them/);
    assert.match(res.body.closure.what_happens.join(' '), /911 registration\(s\) are still held by the carrier/);
    assert.match(res.body.closure.purge_after, /^\d{4}-\d{2}-\d{2}$/);

    const audited = inDb(`say(db.prepare("SELECT detail FROM audit_log WHERE action = 'tenant.cancelled'").get())`);
    assert.ok(audited, 'the cancel was not audited');
    assert.match(audited.detail, /Moved to another provider/);

    const again = await api('/tenants/1/cancel', { method: 'POST', body: { reason: 'Twice' } });
    assert.equal(again.status, 409);
  });

  test("the rendered configuration loses the cancelled account's parts and nothing else", () => {
    const out = sync();
    assert.match(out, /removed .*tenant-1\.conf/);
    const after = rendered();
    assert.ok(!after['pjsip.d/tenant-1.conf'], 'its endpoints are still there to register to');
    assert.ok(!after['extensions.d/tenant-1.conf'], 'its dialplan is still there');

    // The neighbour's own files are byte for byte what they were.
    for (const f of ['pjsip.d/tenant-3.conf', 'extensions.d/tenant-3.conf']) {
      assert.deepEqual(after[f], beforeFiles[f], `${f} changed when another account was cancelled`);
    }
    assert.deepEqual(Object.keys(after).sort(), Object.keys(beforeFiles).filter((f) => !/tenant-1\.conf$/.test(f)).sort());

    for (const [file, lines] of Object.entries(after)) {
      // Nothing added or changed: every line now was a line before.
      const was = [...beforeFiles[file]];
      for (const line of lines) {
        const i = was.indexOf(line);
        assert.ok(i >= 0, `${file} gained a line it did not have: ${line}`);
        was.splice(i, 1);
      }
      // Nothing of the cancelled account is left: its number routes nowhere.
      const left = lines.find((l) => CLOSING.test(own(l)));
      assert.ok(!left, `${file} still carries the cancelled account: ${left}`);
      // And everything of the neighbour's is still there.
      for (const line of beforeFiles[file].filter((l) => NEIGHBOUR.test(l))) {
        assert.ok(lines.includes(line), `${file} lost the active account's line: ${line}`);
      }
    }
    assert.match(after['extensions.d/from-pstn.conf'].join('\n'), /\+13035550300/);
  });

  test('its people cannot sign in, on the web or the apps, and their sessions stop', async () => {
    for (const door of ['/auth/login', '/auth/app/login', '/auth/mobile/login']) {
      const res = await login('admin@closing.example', door, { install_id: 'casey-phone' });
      assert.equal(res.status, 403, `${door} let a cancelled account's person in`);
      assert.match(res.body.error, /closed/);
      assert.match(res.body.error, /Contact Reseller One|Contact /);
    }
    const portal = await api('/tenants/1', { token: portalToken });
    assert.equal(portal.status, 403, 'a portal session held from before the cancel still works');
    assert.match(portal.body.error, /closed/);
    // 401 to the app: the answer every build of it signs out on.
    const app = await api('/mobile/config?install_id=casey-phone', { token: mobileToken });
    assert.equal(app.status, 401, 'the app session held from before the cancel still works');
    // Staff are not on the account and are not stopped.
    assert.equal((await api('/tenants/1')).status, 200);
    // And a neighbour on another account signs in as ever.
    assert.equal((await login('admin@neighbour.example')).status, 200);
  });

  test('no new invoice is made for it, and what it was billed and paid stays', async () => {
    const byHand = await api('/billing/invoices/generate', { method: 'POST', body: { tenant_id: 1 } });
    assert.equal(byHand.status, 200, JSON.stringify(byHand.body));
    assert.equal(byHand.body.data.created.length, 0);
    assert.match(byHand.body.data.skipped[0].reason, /cancelled/);

    const auto = inDb(`
      const { runAutomaticBilling } = await import('./src/services/billing.js');
      say(runAutomaticBilling({ now: new Date() }));`);
    assert.ok(!auto.created.some((c) => c.tenant_id === 1), 'the automatic run billed a cancelled account');

    const kept = inDb(`say({
      invoices: db.prepare("SELECT count(*) AS n FROM invoices WHERE tenant_id = 1").get().n,
      open: db.prepare("SELECT status FROM invoices WHERE number = 'INV-1'").get().status,
      payments: db.prepare("SELECT count(*) AS n FROM payments WHERE tenant_id = 1").get().n,
      cdrs: db.prepare("SELECT count(*) AS n FROM cdrs WHERE tenant_id = 1").get().n,
    })`);
    assert.deepEqual(kept, { invoices: 1, open: 'open', payments: 1, cdrs: 1 });
  });

  test('its number stays on it, and the reports say so beside its 911 registration', async () => {
    const idle = await api('/dids/idle');
    const n = idle.body.data.numbers.find((x) => x.e164 === '+13035550100');
    assert.ok(n, 'the cancelled account\'s number is not on the idle report');
    assert.equal(n.reason, 'account_cancelled');
    assert.equal(n.label, 'Account cancelled');
    assert.equal(n.tenant_id, 1, 'the number was taken off the account');
    assert.equal(n.e911_registered, 1);
    assert.match(n.detail, /release or port/);
    assert.match(n.detail, /911 registration/);

    const coverage = await api('/e911/coverage?tenantId=1');
    assert.equal(coverage.status, 200);
    assert.equal(coverage.body.data.account_cancelled, true);
    assert.equal(coverage.body.data.cancelled_registrations, 1);
    const loc = inDb(`say(db.prepare("SELECT provider_address_id, provider_endpoint_id FROM e911_locations WHERE tenant_id = 1").get())`);
    assert.deepEqual(loc, { provider_address_id: 'addr-1', provider_endpoint_id: 'ep-1' });
  });

  test("the edit form can still save a cancelled account's other fields", async () => {
    const res = await api('/tenants/1', { method: 'PATCH', body: { status: 'cancelled', phone: '303-555-0199' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.status, 'cancelled');
    assert.equal(res.body.data.phone, '303-555-0199');
  });

  test('a purge is refused before the retention period, and to anybody but the super administrator', async () => {
    const early = await api('/tenants/1', { method: 'DELETE', token: tokens.ops, body: { confirm: 'Closing Co' } });
    assert.equal(early.status, 409);
    assert.match(early.body.error, /kept for 7 years/);
    const reseller = await api('/tenants/1', { method: 'DELETE', body: { confirm: 'Closing Co' } });
    assert.equal(reseller.status, 403);
    assert.equal((await api('/tenants/1')).body.data.status, 'cancelled');
  });

  // ----------------------------------------------------------- reactivate ---

  test('reactivating brings everything back', async () => {
    const res = await api('/tenants/1/reactivate', { method: 'POST', body: {} });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.status, 'active');
    assert.equal(res.body.data.cancelled_on, null);
    assert.equal(res.body.data.cancel_reason, '');
    assert.ok(inDb(`say(db.prepare("SELECT 1 AS y FROM audit_log WHERE action = 'tenant.reactivated'").get())`));

    assert.equal((await login('admin@closing.example')).status, 200, 'its people still cannot sign in');
    sync();
    const back = rendered();
    for (const f of ['pjsip.d/tenant-1.conf', 'extensions.d/tenant-1.conf', 'extensions.d/from-pstn.conf']) {
      assert.deepEqual(back[f], beforeFiles[f], `${f} did not come back as it was`);
    }
    const again = await api('/tenants/1/reactivate', { method: 'POST', body: {} });
    assert.equal(again.status, 409);
  });

  test('the account does not read in its own log why staff closed it or stopped its calls', async () => {
    const stop = await api('/billing/collections/account/1/restriction', { method: 'PUT', body: { restricted: true, reason: 'Moved money about, says Pat' } });
    assert.equal(stop.status, 200, JSON.stringify(stop.body));
    const mine = (await login('admin@closing.example')).body.token;
    const actions = ['tenant.cancelled', 'tenant.reactivated', 'tenant.calling_restricted'];
    for (const [token, told] of [[mine, false], [undefined, true]]) {
      const log = await api('/system/audit?limit=500&tenantId=1', { token });
      assert.equal(log.status, 200, JSON.stringify(log.body));
      const about = actions.map((x) => log.body.data.find((r) => r.action === x));
      assert.ok(about.every(Boolean), 'a row is missing');
      assert.deepEqual(about.map((r) => 'reason' in JSON.parse(r.detail)), actions.map(() => told));
      assert.equal(/Moved (to another|money)/.test(JSON.stringify(log.body)), told);
      // Nor by searching for it.
      const found = await api('/system/audit?q=Moved', { token });
      assert.equal(found.body.total > 0, told, JSON.stringify(found.body));
    }
    assert.equal((await api('/billing/collections/account/1/restriction', { method: 'PUT', body: { restricted: false } })).status, 200);
  });

  test('a backdated effective date does not bring the purge forward', async () => {
    // A long-standing account, as the oldest ones on a real server are, so
    // an effective date years back is one the cancel accepts.
    inDb(`db.prepare("UPDATE tenants SET created_at = '2015-01-01 12:00:00' WHERE id = 1").run()`);
    const res = await api('/tenants/1/cancel', {
      method: 'POST',
      body: { reason: 'Year mistyped in the date picker', effective_date: '2015-06-01' },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.cancelled_on, '2015-06-01');
    // Counted from today, when the cancel was recorded -- not from 2015,
    // which would have made it purgeable in 2022.
    const year = Number(today.slice(0, 4));
    assert.equal(res.body.closure.purge_after.slice(0, 4), String(year + 7), res.body.closure.purge_after);
    assert.equal((await api('/tenants/1')).body.data.purge_after, res.body.closure.purge_after);

    const preview = await api('/tenants/1/deletion', { token: tokens.ops });
    assert.equal(preview.body.data.deletable, false);
    assert.equal(preview.body.data.purge_after, res.body.closure.purge_after);
    const purge = await api('/tenants/1', { method: 'DELETE', token: tokens.ops, body: { confirm: 'Closing Co' } });
    assert.equal(purge.status, 409, 'a backdated cancel let the super administrator purge this year\'s records');
    assert.match(purge.body.error, /kept for 7 years/);
    const kept = inDb(`say({
      invoices: db.prepare("SELECT count(*) AS n FROM invoices WHERE tenant_id = 1").get().n,
      cdrs: db.prepare("SELECT count(*) AS n FROM cdrs WHERE tenant_id = 1").get().n,
      numbers: db.prepare("SELECT count(*) AS n FROM dids WHERE tenant_id = 1").get().n,
    })`);
    assert.deepEqual(kept, { invoices: 1, cdrs: 1, numbers: 1 });

    assert.equal((await api('/tenants/1/reactivate', { method: 'POST', body: {} })).status, 200);
  });

  test('once the records have been kept long enough, the super administrator can purge it', async () => {
    // Two registrations its deleted phones left at the carrier: one the
    // carrier can still be asked about, and one under a carrier the portal is
    // no longer set to, which nothing here can remove.
    inDb(`db.prepare(\`INSERT INTO e911_carrier_leftovers
            (tenant_id, device_id, device_label, address, provider, provider_endpoint_id, provider_address_id, reason, status, error, attempts)
          VALUES (1, 901, 'Casey old softphone', '9 Home Rd, Denver, CO, 80203', 'simulated', 'sim-ep-gone', 'sim-addr-gone', 'device deleted', 'failed', 'ECONNREFUSED', 1),
                 (1, 902, 'Casey laptop', '9 Home Rd, Denver, CO, 80203', 'telnyx', 'ep-left', 'addr-left', 'device deleted', 'failed', 'refused', 1)\`).run();`);
    const cancelled = await api('/tenants/1/cancel', { method: 'POST', body: { reason: 'Gone for good' } });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    // The closure list whoever closes the account works from has them, beside the phone's own.
    const listed = cancelled.body.closure.e911_registered;
    assert.equal(listed.length, 3, JSON.stringify(listed));
    assert.deepEqual(
      listed.filter((r) => r.left_at_carrier).map((r) => [r.device_id, r.label]),
      [[901, 'Casey old softphone'], [902, 'Casey laptop']],
    );
    assert.equal((await api('/dids/idle')).body.data.numbers.find((x) => x.e164 === '+13035550100').e911_registered, 3);
    assert.equal((await api('/e911/coverage?tenantId=1')).body.data.cancelled_registrations, 3);
    // Cancelled eight years ago, as far as the cancellation itself goes...
    inDb(`db.prepare("UPDATE tenants SET cancelled_on = '2018-01-01', cancelled_at = '2018-01-01 09:00:00' WHERE id = 1").run()`);
    // ...but a payment it made this year is a record that has to be kept its
    // full term, so the purge still waits for that.
    const waiting = await api('/tenants/1/deletion', { token: tokens.ops });
    assert.equal(waiting.body.data.deletable, false);
    assert.ok(waiting.body.data.purge_after > today, waiting.body.data.purge_after);
    const tooSoon = await api('/tenants/1', { method: 'DELETE', token: tokens.ops, body: { confirm: 'Closing Co' } });
    assert.equal(tooSoon.status, 409, 'the purge ignored records newer than the cancellation');
    // Every record it holds is from eight years ago too.
    inDb(`
      db.prepare(\`UPDATE invoices SET period_start = '2017-11-05', period_end = '2017-12-05', issued_at = '2017-12-05',
                                       due_date = '2017-12-20', paid_at = NULL WHERE tenant_id = 1\`).run();
      db.prepare("UPDATE payments SET created_at = '2017-12-10 10:00:00' WHERE tenant_id = 1").run();
      db.prepare("UPDATE cdrs SET calldate = '2017-12-01 10:00:00' WHERE tenant_id = 1").run();`);

    // People's own calendars, for "In a meeting": Casey's, a colleague's whose
    // Google does not answer, and one on the neighbouring account.
    inDb(`
      const { encrypt } = await import('./src/lib/secrets.js');
      db.prepare("INSERT INTO connector_apps (provider, client_id, client_secret, enabled) VALUES ('google_calendar', ?, ?, 1)").run('${cal.google.clientId}', encrypt('${cal.google.clientSecret}'));
      db.prepare("INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id) VALUES (11,'dale@closing.example','Dale Close','x','customer_user',1,1)").run();
      const add = db.prepare("INSERT INTO calendar_connections (tenant_id, user_id, provider, credential) VALUES (?, ?, 'google_calendar', ?)");
      for (const [t, u, key] of [[1, 10, 'google-refresh-casey'], [1, 11, 'google-refresh-dale'], [3, 30, 'google-refresh-nia']]) {
        const id = add.run(t, u, encrypt(JSON.stringify({ refresh: key }))).lastInsertRowid;
        db.prepare('INSERT INTO calendar_busy (user_id, connection_id, starts_at, ends_at) VALUES (?, ?, ?, ?)').run(u, id, Date.now(), Date.now() + 3600000);
      }`);
    cal.unrevocable.add('google-refresh-dale');

    const reseller = await api('/tenants/1', { method: 'DELETE', body: { confirm: 'Closing Co' } });
    assert.equal(reseller.status, 403, 'a reseller purged its customer\'s records');
    const untyped = await api('/tenants/1', { method: 'DELETE', token: tokens.ops, body: { confirm: 'closing' } });
    assert.equal(untyped.status, 422);
    assert.deepEqual(cal.revoked, [], 'a purge that was refused lets no calendar go');

    const preview = await api('/tenants/1/deletion', { token: tokens.ops });
    assert.equal(preview.body.data.deletable, true);
    const res = await api('/tenants/1', { method: 'DELETE', token: tokens.ops, body: { confirm: 'Closing Co' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const left = inDb(`say({
      tenant: db.prepare("SELECT count(*) AS n FROM tenants WHERE id = 1").get().n,
      invoices: db.prepare("SELECT count(*) AS n FROM invoices WHERE tenant_id = 1").get().n,
      acceptances: db.prepare("SELECT count(*) AS n FROM legal_acceptances WHERE tenant_id = 1").get().n,
      purged: db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'tenant.purged'").get().n,
    })`);
    // The acceptance is evidence the database itself refuses to delete.
    assert.deepEqual(left, { tenant: 0, invoices: 0, acceptances: 1, purged: 1 });

    // The leftovers were asked about once more, and their rows -- a phone's
    // label and what may be a home address -- went with the account. What the
    // carrier still holds is in the answer and the audit, by its ids alone.
    const e911 = inDb(`say({
      leftovers: db.prepare("SELECT count(*) AS n FROM e911_carrier_leftovers WHERE tenant_id = 1").get().n,
      removed: db.prepare("SELECT detail FROM audit_log WHERE action = 'e911.removed_at_carrier'").all().map((r) => r.detail),
      purge: db.prepare("SELECT detail FROM audit_log WHERE action = 'tenant.purged'").get().detail,
    })`);
    assert.equal(e911.leftovers, 0, 'leftover rows outlived the account');
    assert.equal(e911.removed.length, 1);
    assert.match(e911.removed[0], /sim-ep-gone/);
    const ids = res.body.e911_left_at_carrier.map((r) => [r.endpoint_id, r.address_id]).sort();
    assert.deepEqual(ids, [['ep-1', 'addr-1'], ['ep-left', 'addr-left']]);
    assert.match(e911.purge, /e911_left_at_carrier.*ep-left/);
    assert.doesNotMatch(e911.purge, /9 Home Rd|Casey laptop/);

    // Google was told to forget Casey's key, and the purge did not wait on, or
    // fail for, the one Google did not answer. The neighbour's is untouched.
    assert.deepEqual(cal.revoked, ['google-refresh-casey']);
    assert.ok(cal.got.some((g) => g.path === '/revoke' && g.body.includes('google-refresh-dale')), 'Google was asked for Dale\'s too');
    const calendars = inDb(`say({
      closing: db.prepare('SELECT count(*) AS n FROM calendar_connections WHERE tenant_id = 1').get().n,
      neighbour: db.prepare('SELECT count(*) AS n FROM calendar_connections WHERE tenant_id = 3').get().n,
      busy: db.prepare('SELECT user_id FROM calendar_busy').all().map((r) => r.user_id),
    })`);
    assert.deepEqual(calendars, { closing: 0, neighbour: 1, busy: [30] });
    assert.match(e911.purge, /"calendars_let_go":2/);
    assert.doesNotMatch(e911.purge, /google-refresh/);
  });

  // ------------------------------------------------------------- contract ---

  test('the contract is set by the reseller and read, not changed, by the account', async () => {
    const year = Number(today.slice(0, 4));
    const start = `${year - 1}-01-15`;
    const res = await api('/tenants/3', {
      method: 'PATCH',
      body: { contract_start: start, contract_term_months: 12, trial_ends: `${year + 1}-02-01` },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const detail = (await api('/tenants/3')).body.data;
    assert.equal(detail.contract_start, start);
    assert.equal(detail.contract_term_months, 12);
    assert.equal(detail.trial_ends, `${year + 1}-02-01`);
    // The end of the term today falls in.
    const expected = today < `${year}-01-15` ? `${year}-01-15` : `${year + 1}-01-15`;
    assert.equal(detail.contract_renews_on, expected);

    const bad = await api('/tenants/3', { method: 'PATCH', body: { contract_start: '2026-02-30' } });
    assert.equal(bad.status, 422);

    // The account's own administrator sees it and cannot change it.
    const theirs = await api('/tenants/3', { token: tokens.c3 });
    assert.equal(theirs.body.data.contract_term_months, 12);
    assert.equal(theirs.body.data.contract_renews_on, expected);
    const change = await api('/tenants/3', { method: 'PATCH', token: tokens.c3, body: { contract_term_months: 1 } });
    assert.equal(change.status, 400);
    assert.equal((await api('/tenants/3')).body.data.contract_term_months, 12);

    // Month to month has no renewal date.
    await api('/tenants/3', { method: 'PATCH', body: { contract_term_months: 0 } });
    assert.equal((await api('/tenants/3')).body.data.contract_renews_on, null);
  });

  test("converting a quote carries its term to the new account", async () => {
    const id = inDb(`
      const q = db.prepare(\`INSERT INTO quotes (reference,reseller_id,prospect_name,prospect_email,status,term_months,decided_at)
                             VALUES ('Q-TERM',1,'Signed Co','buyer@signed.example','accepted',24,'2026-03-15 10:00:00')\`).run().lastInsertRowid;
      db.prepare(\`INSERT INTO quote_items (quote_id,kind,plan_id,description,quantity,unit_cents)
                  VALUES (?,'seat',1,'Std seat',3,2500)\`).run(q);
      say(q);`);
    const res = await api(`/quotes/${id}/convert`, { method: 'POST', body: {} });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const tenantId = res.body.data.converted_tenant_id;
    const account = (await api(`/tenants/${tenantId}`)).body.data;
    assert.equal(account.contract_term_months, 24);
    assert.equal(account.contract_start, '2026-03-15');
  });
});
