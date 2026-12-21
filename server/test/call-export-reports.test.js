import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * Call history as a spreadsheet, and call summaries emailed on a schedule.
 *
 *   - the export holds exactly what the page's filters match, and a plain
 *     user's export is their own lines, like their list;
 *   - a cell a spreadsheet would run as a formula is written as text;
 *   - downloading call detail is recorded in the activity log;
 *   - reports exist only once an administrator adds one, go only to the
 *     account's own administrators, and are refused to a plain user, to
 *     another account and to another reseller;
 *   - with no mail transport, "send now" says so and nothing else fails;
 *   - the sweep sends a finished period once and never twice.
 */

const SERVER = path.join(import.meta.dirname, '..');
const PASSWORD = 'test-password-1234';

let dir;
let dbPath;
let outbox;
let proc;
let mailProc;
let BASE;
let MAIL_BASE;
const tokens = {};

const call = async (base, p, { method = 'GET', body, token, raw = false } = {}) => {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (raw) return { status: res.status, headers: res.headers, text: await res.text() };
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const api = (p, opts) => call(BASE, p, opts);

const inDb = (source, env = {}) => {
  const out = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', `const { db, migrate } = await import('./src/db/index.js');
       const say = (v) => process.stdout.write('@@' + JSON.stringify(v ?? null));
       ${source}`],
    { cwd: SERVER, env: { ...process.env, DB_PATH: dbPath, ...env }, encoding: 'utf8', stdio: 'pipe' },
  );
  const at = out.indexOf('@@');
  return at >= 0 ? JSON.parse(out.slice(at + 2)) : null;
};

const serverEnv = (extra = {}) => ({
  ...process.env,
  DB_PATH: dbPath,
  JWT_SECRET: 'c'.repeat(48),
  DEMO_MODE: 'false',
  SKIP_WEB_BUILD: '1',
  ASTERISK_DRIVER: 'mock',
  MFA_REQUIRED: 'false',
  LOGIN_ACCOUNT_RATE_LIMIT: '500',
  AUTH_RATE_LIMIT: '1000',
  AUTO_APPLY: 'off',
  MAIL_DRIVER: 'none',
  ...extra,
});

describe('call history export and scheduled reports', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-export-'));
    dbPath = path.join(dir, 'test.db');
    // This process imports a module that opens the database too; it must be
    // this one, never the developer's own.
    process.env.DB_PATH = dbPath;
    outbox = path.join(dir, 'outbox');
    inDb(`
      migrate();
      const bcrypt = (await import('bcryptjs')).default;
      const h = bcrypt.hashSync('${PASSWORD}', 4);
      db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R1','r1'),(2,'R2','r2')").run();
      const staff = db.prepare('INSERT INTO staff (email,name,password_hash,role,reseller_id) VALUES (?,?,?,?,?)');
      staff.run('r1@x.com', 'R One', h, 'reseller_admin', 1);
      staff.run('r2@x.com', 'R Two', h, 'reseller_admin', 2);
      db.prepare("INSERT INTO plans (id,reseller_id,name,monthly_price_cents,max_extensions) VALUES (1,1,'Std',2500,25)").run();
      db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone) VALUES (1,1,'Acme','acme','acme.example','America/New_York'),(2,1,'Other','other','other.example','UTC')").run();
      const user = db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,account_kind,reseller_id,tenant_id,plan_id,status)
                                VALUES (?,?,?,?,?,?,1,?,1,?)\`);
      user.run(10, 'admin@acme.example', 'Ada Admin', h, 'customer_admin', 'portal', 1, 'active');
      user.run(13, 'second@acme.example', 'Sam Second', h, 'customer_admin', 'portal', 1, 'active');
      user.run(14, 'gone@acme.example', 'Gil Gone', h, 'customer_admin', 'portal', 1, 'disabled');
      user.run(11, 'pat@acme.example', 'Pat Plain', h, 'customer_user', 'phone', 1, 'active');
      user.run(20, 'admin@other.example', 'Oz Other', h, 'customer_admin', 'portal', 2, 'active');
      const ext = db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name,status) VALUES (?,?,?,?,?,'active')\`);
      ext.run(1, 1, 11, '1001', 'Pat');
      ext.run(2, 1, 10, '1002', 'Ada');
      const cdr = db.prepare(\`INSERT INTO cdrs (tenant_id,uniqueid,calldate,clid,src,dst,direction,disposition,
                                                 duration,billsec,cost_cents,line_extension)
                               VALUES (?,?,?,?,?,?,?,?,60,50,2.5,?)\`);
      cdr.run(1, 'a-in', '2026-12-01 15:00:00', '=HYPERLINK(1)', '12125551234', '13035550100', 'inbound', 'ANSWERED', '1001');
      cdr.run(1, 'a-out', '2026-12-01 16:00:00', '', '13035550100', '12125559999', 'outbound', 'ANSWERED', '1002');
      cdr.run(1, 'a-miss', '2026-12-02 04:30:00', '', '12125557777', '13035550100', 'inbound', 'NO ANSWER', '1002');
      cdr.run(2, 'o-in', '2026-12-01 15:00:00', '', '12125551111', '13035550200', 'inbound', 'ANSWERED', '');
    `);

    proc = await startServer({ cwd: SERVER, env: serverEnv() });
    BASE = proc.base;
    // A second server on the same database with mail going to files, for
    // the half of this that is about mail actually being sent.
    mailProc = await startServer({ cwd: SERVER, env: serverEnv({ MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox }) });
    MAIL_BASE = mailProc.base;

    const login = async (email, door = '/auth/login', extra = {}) =>
      api(door, { method: 'POST', body: { email, password: PASSWORD, ...extra } });
    for (const [k, email] of [['r1', 'r1@x.com'], ['r2', 'r2@x.com'], ['admin', 'admin@acme.example'], ['other', 'admin@other.example']]) {
      const res = await login(email);
      assert.equal(res.status, 200, `${email}: ${JSON.stringify(res.body)}`);
      tokens[k] = res.body.token;
    }
    const app = await login('pat@acme.example', '/auth/mobile/login', { install_id: 'pat-phone' });
    assert.equal(app.status, 200, JSON.stringify(app.body));
    tokens.pat = app.body.token;
  });

  after(() => {
    proc?.stop();
    mailProc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const lines = (text) => text.trim().split('\r\n');

  test('the export is the filtered list, as a file', async () => {
    const all = await api('/cdrs/export', { token: tokens.admin, raw: true });
    assert.equal(all.status, 200);
    assert.match(all.headers.get('content-type'), /text\/csv/);
    assert.match(all.headers.get('content-disposition'), /attachment; filename="call-history-\d{4}-\d{2}-\d{2}\.csv"/);
    const rows = lines(all.text);
    assert.equal(rows[0], 'when (UTC),from,to,direction,result,line,caller id,duration (s),talk time (s),cost ($),call id');
    assert.equal(rows.length, 4, 'three of Acme’s calls and a header, nothing of the other account');
    const inbound = lines((await api('/cdrs/export?direction=inbound', { token: tokens.admin, raw: true })).text);
    assert.equal(inbound.length, 3);
    const day = lines((await api('/cdrs/export?from=2026-12-02&to=2026-12-02', { token: tokens.admin, raw: true })).text);
    assert.equal(day.length, 2);
    assert.match(day[1], /a-miss$/);
  });

  test('a formula in a caller id is written as text', async () => {
    const text = (await api('/cdrs/export', { token: tokens.admin, raw: true })).text;
    assert.ok(!/,=HYPERLINK/.test(text), text);
    assert.match(text, /,"\t'=HYPERLINK\(1\)",/);
  });

  test('a plain user’s export is their own lines only', async () => {
    const res = await api('/cdrs/export', { token: tokens.pat, raw: true });
    assert.equal(res.status, 200);
    const rows = lines(res.text);
    assert.equal(rows.length, 2);
    assert.match(rows[1], /a-in$/);
  });

  test('a reseller’s export names the account, and reaches only its own book', async () => {
    const mine = lines((await api('/cdrs/export', { token: tokens.r1, raw: true })).text);
    assert.match(mine[0], /^when \(UTC\),account,/);
    assert.equal(mine.length, 5);
    assert.equal(lines((await api('/cdrs/export', { token: tokens.r2, raw: true })).text).length, 1);
    assert.equal((await api('/cdrs/export?tenantId=1', { token: tokens.r2, raw: true })).status, 404);
  });

  test('downloading call detail is recorded', async () => {
    const entry = inDb(`say(db.prepare("SELECT * FROM audit_log WHERE action = 'cdrs.exported' AND actor_email = 'admin@acme.example' ORDER BY id DESC LIMIT 1").get());`);
    assert.ok(entry, 'no audit entry for the export');
    assert.equal(entry.tenant_id, 1);
    const detail = JSON.parse(entry.detail);
    assert.equal(typeof detail.rows, 'number');
  });

  test('no account has a report until somebody adds one', async () => {
    const res = await api('/cdrs/reports', { token: tokens.admin });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data, []);
    assert.equal(res.body.mail_configured, false);
    assert.deepEqual(res.body.recipients.map((u) => u.id).sort(), [10, 13], 'only active administrators can be chosen');
  });

  let reportId;
  test('an administrator adds a weekly report for themselves and a colleague', async () => {
    const res = await api('/cdrs/reports', { method: 'POST', token: tokens.admin, body: { frequency: 'weekly', recipients: [10, 13] } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    reportId = res.body.data.id;
    assert.equal(res.body.data.enabled, true);
    assert.match(res.body.data.last_period, /^weekly:\d{4}-\d{2}-\d{2}$/, 'the period that just ended is not sent the moment it is created');
    assert.equal(res.body.data.sends_to.length, 2);
    const logged = inDb(`say(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'call_report.created'").get().n);`);
    assert.equal(logged, 1);
  });

  test('a report goes only to the account’s own active administrators', async () => {
    for (const recipients of [[11], [14], [20], [999], []]) {
      const res = await api('/cdrs/reports', { method: 'POST', token: tokens.admin, body: { frequency: 'daily', recipients } });
      assert.equal(res.status, 422, `${recipients}: ${JSON.stringify(res.body)}`);
    }
    const bad = await api('/cdrs/reports', { method: 'POST', token: tokens.admin, body: { frequency: 'hourly', recipients: [10] } });
    assert.equal(bad.status, 422);
  });

  test('a plain user, another account and another reseller cannot touch it', async () => {
    assert.equal((await api('/cdrs/reports', { token: tokens.pat })).status, 403);
    assert.equal((await api(`/cdrs/reports/${reportId}`, { method: 'PATCH', token: tokens.pat, body: { enabled: false } })).status, 403);
    assert.equal((await api(`/cdrs/reports/${reportId}`, { method: 'PATCH', token: tokens.other, body: { enabled: false } })).status, 404);
    assert.equal((await api(`/cdrs/reports/${reportId}`, { method: 'DELETE', token: tokens.r2 })).status, 404);
    assert.equal((await api(`/cdrs/reports/${reportId}/send`, { method: 'POST', token: tokens.other })).status, 404);
    // Other's own list is its own.
    assert.deepEqual((await api('/cdrs/reports', { token: tokens.other })).body.data, []);
    // The account's reseller can see it, naming the account.
    assert.equal((await api('/cdrs/reports?tenantId=1', { token: tokens.r1 })).body.data.length, 1);
    assert.equal((await api('/cdrs/reports?tenantId=1', { token: tokens.r2 })).status, 404);
  });

  test('with no mail transport, sending says so and nothing else fails', async () => {
    const res = await api(`/cdrs/reports/${reportId}/send`, { method: 'POST', token: tokens.admin });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /Email is not set up/);
    // The rest of the page still answers.
    assert.equal((await api('/cdrs', { token: tokens.admin })).status, 200);
  });

  test('with mail, send now delivers the summary and leaves the schedule alone', async () => {
    const before = inDb(`say(db.prepare('SELECT last_period FROM call_reports WHERE id = ?').get(${reportId}).last_period);`);
    const res = await call(MAIL_BASE, `/cdrs/reports/${reportId}/send`, { method: 'POST', token: tokens.admin });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.data.to.sort(), ['admin@acme.example', 'second@acme.example']);
    const files = fs.readdirSync(outbox);
    assert.equal(files.length, 1);
    const eml = fs.readFileSync(path.join(outbox, files[0]), 'utf8');
    assert.match(eml, /Weekly call summary for Acme/);
    assert.equal(inDb(`say(db.prepare('SELECT last_period FROM call_reports WHERE id = ?').get(${reportId}).last_period);`), before);
  });

  test('the sweep sends a finished period once, and an account’s day is its own', async () => {
    const out = inDb(`
      migrate();
      const { runCallReportSweep, lastFinishedPeriod, summarisePeriod } = await import('./src/services/call-reports.js');
      const now = new Date('2026-12-03T12:00:00Z');
      // A daily report for the 1st of December in New York.
      db.prepare("UPDATE call_reports SET frequency = 'daily', last_period = '' WHERE id = ${reportId}").run();
      const period = lastFinishedPeriod('daily', 'America/New_York', new Date('2026-12-02T12:00:00Z'));
      const summary = summarisePeriod(1, 'America/New_York', period);
      const first = await runCallReportSweep(new Date('2026-12-02T12:00:00Z'));
      const second = await runCallReportSweep(new Date('2026-12-02T13:00:00Z'));
      const third = await runCallReportSweep(now);
      say({ period, summary, first, second, third, row: db.prepare('SELECT * FROM call_reports WHERE id = ${reportId}').get() });
    `, { MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox });
    assert.deepEqual(out.period, { key: 'daily:2026-12-01', start: '2026-12-01', end: '2026-12-02', label: '2026-12-01' });
    // 04:30 UTC on the 2nd is 23:30 on the 1st in New York: three calls on the 1st.
    assert.equal(out.summary.calls, 3);
    assert.equal(out.summary.missed_inbound, 1);
    assert.equal(out.first.sent, 1);
    assert.equal(out.second.sent, 0, 'the same period went twice');
    assert.equal(out.third.sent, 1, 'the next day’s period did not go');
    assert.equal(out.row.last_period, 'daily:2026-12-02');
  });

  test('two servers sweeping at once send a period once', async () => {
    inDb(`db.prepare("UPDATE call_reports SET frequency = 'daily', last_period = '', enabled = 1 WHERE id = ${reportId}").run();`);
    const before = fs.readdirSync(outbox).length;
    const sweep = () => new Promise((resolve, reject) => execFile(
      process.execPath,
      ['--input-type=module', '-e', `const { runCallReportSweep } = await import('./src/services/call-reports.js');
         const r = await runCallReportSweep(new Date('2026-12-05T12:00:00Z')); process.stdout.write(JSON.stringify(r));`],
      { cwd: SERVER, env: { ...process.env, DB_PATH: dbPath, MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox } },
      (err, stdout) => (err ? reject(err) : resolve(JSON.parse(stdout))),
    ));
    const results = await Promise.all([sweep(), sweep(), sweep()]);
    assert.equal(results.reduce((n, r) => n + (r.sent ?? 0), 0), 1, JSON.stringify(results));
    assert.equal(fs.readdirSync(outbox).length - before, 1);
  });

  test('moving the account’s time zone back does not send a day again', async () => {
    const out = inDb(`
      const { runCallReportSweep } = await import('./src/services/call-reports.js');
      db.prepare("UPDATE call_reports SET frequency = 'daily', last_period = '' WHERE id = ${reportId}").run();
      db.prepare("UPDATE tenants SET timezone = 'Pacific/Kiritimati' WHERE id = 1").run();
      const first = await runCallReportSweep(new Date('2026-12-11T03:00:00Z'));
      const sent = db.prepare('SELECT last_period FROM call_reports WHERE id = ${reportId}').get().last_period;
      db.prepare("UPDATE tenants SET timezone = 'Pacific/Pago_Pago' WHERE id = 1").run();
      const second = await runCallReportSweep(new Date('2026-12-11T03:10:00Z'));
      db.prepare("UPDATE tenants SET timezone = 'America/New_York' WHERE id = 1").run();
      say({ first, second, sent, after: db.prepare('SELECT last_period FROM call_reports WHERE id = ${reportId}').get().last_period });
    `, { MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox });
    assert.equal(out.first.sent, 1);
    assert.equal(out.sent, 'daily:2026-12-10');
    assert.equal(out.second.sent, 0, 'an earlier day was sent after a later one');
    assert.equal(out.after, 'daily:2026-12-10');
  });

  test('a report that cannot be sent lets its period go again', async () => {
    const out = inDb(`
      const { runCallReportSweep } = await import('./src/services/call-reports.js');
      db.prepare("UPDATE call_reports SET frequency = 'daily', last_period = 'daily:2026-01-01' WHERE id = ${reportId}").run();
      const r = await runCallReportSweep(new Date('2026-12-11T12:00:00Z'));
      say({ r, row: db.prepare('SELECT last_period, last_error FROM call_reports WHERE id = ${reportId}').get() });
    `, { MAIL_DRIVER: 'none' });
    assert.equal(out.r.failed, 1);
    assert.equal(out.row.last_period, 'daily:2026-01-01');
    assert.match(out.row.last_error, /Email is not set up/);
  });

  test('periods: weeks run Monday to Sunday, months are calendar months', async () => {
    const { lastFinishedPeriod } = await import('../src/services/call-reports.js');
    // Wednesday 16 December 2026.
    const wed = new Date('2026-12-16T15:00:00Z');
    assert.deepEqual(lastFinishedPeriod('weekly', 'UTC', wed), { key: 'weekly:2026-12-07', start: '2026-12-07', end: '2026-12-14', label: '2026-12-07 to 2026-12-13' });
    // A Monday is the start of a week, so last week is the one just before.
    assert.equal(lastFinishedPeriod('weekly', 'UTC', new Date('2026-12-14T01:00:00Z')).start, '2026-12-07');
    assert.deepEqual(lastFinishedPeriod('monthly', 'UTC', new Date('2026-01-10T00:00:00Z')), { key: 'monthly:2025-12', start: '2025-12-01', end: '2026-01-01', label: '2025-12' });
    // Five in the morning UTC on the 1st is still the 31st in New York.
    assert.equal(lastFinishedPeriod('monthly', 'America/New_York', new Date('2026-01-01T03:00:00Z')).key, 'monthly:2025-11');
  });

  test('an administrator removes the report', async () => {
    const res = await api(`/cdrs/reports/${reportId}`, { method: 'DELETE', token: tokens.admin });
    assert.equal(res.status, 200);
    assert.deepEqual((await api('/cdrs/reports', { token: tokens.admin })).body.data, []);
  });
});
