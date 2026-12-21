import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * A plain user reads their own calls and no invoices.
 *
 * Call history and invoices were scoped to the account, so a `customer_user`
 * -- somebody who holds a phone and signs in only to the apps -- could read the
 * whole company's call log and its invoices with their app token, just by not
 * narrowing the request. What this file holds:
 *
 *   - the app's own request (one line's history) answers exactly as before;
 *   - without a filter, or asking for a colleague's line, a plain user gets
 *     their own calls only -- the same shape, fewer rows;
 *   - the totals, chart and busiest-lines endpoints narrow the same way;
 *   - invoices and payments come back as empty lists, and a named invoice is
 *     not found;
 *   - an account administrator, a reseller and the platform see exactly what
 *     they saw before.
 */

const SERVER = path.join(import.meta.dirname, '..');
const PASSWORD = 'test-password-1234';

let dir;
let dbPath;
let proc;
let BASE;
const tokens = {};

const api = async (p, { method = 'GET', body, token } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const login = async (email, door = '/auth/login', extra = {}) =>
  api(door, { method: 'POST', body: { email, password: PASSWORD, ...extra } });

const inDb = (source) =>
  execFileSync(
    process.execPath,
    ['--input-type=module', '-e', `const { db, migrate } = await import('./src/db/index.js');\n${source}`],
    { cwd: SERVER, env: { ...process.env, DB_PATH: dbPath }, encoding: 'utf8', stdio: 'pipe' },
  );

const uids = (rows) => rows.map((r) => r.uniqueid).sort();

describe('a plain user’s call history and invoices', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plain-user-'));
    dbPath = path.join(dir, 'test.db');
    inDb(`
      migrate();
      const bcrypt = (await import('bcryptjs')).default;
      const h = bcrypt.hashSync('${PASSWORD}', 4);
      db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R1','r1'),(2,'R2','r2')").run();
      const staff = db.prepare('INSERT INTO staff (email,name,password_hash,role,reseller_id) VALUES (?,?,?,?,?)');
      staff.run('ops@x.com', 'Ops', h, 'super_admin', null);
      staff.run('r1@x.com', 'R One', h, 'reseller_admin', 1);
      staff.run('r2@x.com', 'R Two', h, 'reseller_admin', 2);
      db.prepare("INSERT INTO plans (id,reseller_id,name,monthly_price_cents,max_extensions) VALUES (1,1,'Std',2500,25)").run();
      db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','acme.example'),(2,1,'Other','other','other.example')").run();
      const user = db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,account_kind,reseller_id,tenant_id,plan_id)
                                VALUES (?,?,?,?,?,?,1,?,1)\`);
      user.run(10, 'admin@acme.example', 'Ada Admin', h, 'customer_admin', 'portal', 1);
      user.run(11, 'pat@acme.example', 'Pat Plain', h, 'customer_user', 'phone', 1);
      user.run(12, 'cole@acme.example', 'Cole League', h, 'customer_user', 'phone', 1);
      user.run(20, 'admin@other.example', 'Oz Other', h, 'customer_admin', 'portal', 2);
      const ext = db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name,status) VALUES (?,?,?,?,?,'active')\`);
      ext.run(1, 1, 11, '1001', 'Pat');
      ext.run(2, 1, 12, '1002', 'Cole');
      // A shared line nobody holds outright; Pat carries a handset on it.
      ext.run(3, 1, null, '1003', 'Front desk');
      ext.run(4, 2, 20, '2001', 'Oz');
      db.prepare(\`INSERT INTO devices (tenant_id,extension_id,user_id,label,sip_username,sip_password,status)
                  VALUES (1,3,11,'Desk','acme-desk','s3cret-pass','active')\`).run();

      const cdr = db.prepare(\`INSERT INTO cdrs (tenant_id,uniqueid,calldate,clid,src,dst,direction,disposition,
                                                 duration,billsec,cost_cents,line_extension)
                               VALUES (?,?,datetime('now','-1 hour'),'',?,?,?,'ANSWERED',60,50,1.5,?)\`);
      cdr.run(1, 'pat-in', '12125551234', '13035550100', 'inbound', '1001');
      cdr.run(1, 'pat-out', '13035550100', '12125559999', 'outbound', '1001');
      cdr.run(1, 'desk-in', '12125557777', '13035550100', 'inbound', '1003');
      cdr.run(1, 'cole-in', '12125558888', '13035550100', 'inbound', '1002');
      cdr.run(1, 'cole-out', '13035550100', '12125556666', 'outbound', '1002');
      // Written before line_extension existed: only an internal call can be
      // placed, and only by its ends.
      cdr.run(1, 'old-pat', '1001', '1002', 'internal', '');
      cdr.run(1, 'old-cole', '1002', '1004', 'internal', '');
      cdr.run(1, 'unplaced', '12125550000', '13035550100', 'inbound', '');
      cdr.run(2, 'other-in', '12125551111', '13035550200', 'inbound', '2001');

      db.prepare(\`INSERT INTO invoices (id,tenant_id,reseller_id,number,period_start,period_end,status,subtotal_cents,total_cents,due_date)
                  VALUES (1,1,1,'INV-1','2026-01-01','2026-02-01','open',2500,2500,'2026-02-20')\`).run();
      db.prepare("INSERT INTO payments (tenant_id,invoice_id,amount_cents,method) VALUES (1,1,1000,'check')").run();
      db.prepare("UPDATE tenants SET balance_cents = 4444, discount_pct = 7, provisioning_token = 'prov-secret-token' WHERE id = 1").run();

      // A queue both of them answer for, and who took which call.
      db.prepare("INSERT INTO queues (id,tenant_id,name,number) VALUES (1,1,'Sales','6000')").run();
      const qc = db.prepare(\`INSERT INTO queue_calls (tenant_id,queue_id,caller_num,caller_name,entered_at,outcome,talk_seconds,extension_id,agent_number)
                              VALUES (1,1,?,?,datetime('now','-1 hour'),'answered',120,?,?)\`);
      qc.run('19995550001', 'For Pat', 1, '1001');
      qc.run('19995550002', 'For Cole', 2, '1002');

      // A fax line on Pat's line, and the office's own.
      db.prepare("INSERT INTO fax_lines (id,tenant_id,extension_id,name) VALUES (1,1,1,'Pat fax'),(2,1,NULL,'Office fax')").run();
      const fm = db.prepare("INSERT INTO fax_messages (id,tenant_id,fax_line_id,direction,from_number,to_number,path) VALUES (?,1,?,'inbound',?,'13035550100',?)");
      fm.run(1, 1, '12125550101', 'tenant-1/inbound/a.tif');
      fm.run(2, 2, '12125550202', 'tenant-1/inbound/b.tif');
    `);

    proc = await startServer({
      cwd: SERVER,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'b'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        ASTERISK_DRIVER: 'mock',
        MFA_REQUIRED: 'false',
        LOGIN_ACCOUNT_RATE_LIMIT: '500',
        AUTH_RATE_LIMIT: '1000',
        AUTO_APPLY: 'off',
      },
    });
    BASE = proc.base;
    for (const [k, email] of [['ops', 'ops@x.com'], ['r1', 'r1@x.com'], ['r2', 'r2@x.com'], ['admin', 'admin@acme.example']]) {
      const res = await login(email);
      assert.equal(res.status, 200, `${email} could not sign in: ${JSON.stringify(res.body)}`);
      tokens[k] = res.body.token;
    }
    const app = await login('pat@acme.example', '/auth/mobile/login', { install_id: 'pat-phone' });
    assert.equal(app.status, 200, `the plain user could not sign in to the app: ${JSON.stringify(app.body)}`);
    tokens.pat = app.body.token;
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the app’s own request for its line answers as before', async () => {
    const res = await api('/cdrs?extension=1001&limit=50', { token: tokens.pat });
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body).sort(), ['data', 'limit', 'offset', 'total']);
    assert.deepEqual(uids(res.body.data), ['old-pat', 'pat-in', 'pat-out']);
    assert.equal(res.body.total, 3);
    // The row keeps every column it had.
    for (const key of ['id', 'uniqueid', 'calldate', 'src', 'dst', 'direction', 'disposition', 'billsec', 'tenant_name', 'line_extension']) {
      assert.ok(key in res.body.data[0], `${key} is missing from a call row`);
    }
  });

  test('with no filter a plain user gets their own lines and nobody else’s', async () => {
    const res = await api('/cdrs', { token: tokens.pat });
    assert.equal(res.status, 200);
    assert.deepEqual(uids(res.body.data), ['desk-in', 'old-pat', 'pat-in', 'pat-out']);
    assert.equal(res.body.total, 4);
  });

  test('asking for a colleague’s line, or searching for it, finds nothing', async () => {
    // Only Pat's own old call to Cole, which is Pat's as much as Cole's.
    assert.deepEqual(uids((await api('/cdrs?extension=1002', { token: tokens.pat })).body.data), ['old-pat']);
    assert.equal((await api('/cdrs?extension=1002', { token: tokens.pat })).body.total, 1);
    assert.equal((await api('/cdrs?extension=2001', { token: tokens.pat })).body.total, 0);
    assert.deepEqual(uids((await api('/cdrs?q=1002', { token: tokens.pat })).body.data), ['old-pat']);
    // Another account's id is refused exactly as before.
    assert.equal((await api('/cdrs?tenantId=2', { token: tokens.pat })).status, 404);
  });

  test('totals, the chart and the busiest lines narrow too', async () => {
    const summary = (await api('/cdrs/summary', { token: tokens.pat })).body.data;
    assert.equal(summary.calls, 4);
    assert.equal(summary.inbound, 2);
    const series = (await api('/cdrs/timeseries?days=7', { token: tokens.pat })).body.data;
    assert.equal(series.reduce((n, d) => n + d.calls, 0), 4);
    const top = (await api('/cdrs/top-extensions', { token: tokens.pat })).body.data;
    assert.ok(top.every((r) => r.extension !== '13035550100' || r.calls === 1), JSON.stringify(top));
    assert.equal(top.reduce((n, r) => n + r.calls, 0), 1, 'only Pat’s one outbound call');
  });

  test('a plain user’s dashboard counts only their calls and lists no invoices', async () => {
    const d = (await api('/dashboard', { token: tokens.pat })).body.data;
    assert.equal(d.scope, 'customer');
    assert.deepEqual(uids(d.recent_calls), ['desk-in', 'old-pat', 'pat-in', 'pat-out']);
    assert.equal(d.today.calls + 0 <= 4, true);
    assert.deepEqual(d.open_invoices, []);
    assert.equal(d.usage, null);
    assert.equal(typeof d.counts.dids, 'number');
  });

  test('invoices and payments are empty lists, and a named invoice is not found', async () => {
    for (const p of ['/billing/invoices', '/billing/invoices?status=open', '/billing/payments', '/billing/payment-methods', '/Billing/Invoices', '/billing/invoices/']) {
      const res = await api(p, { token: tokens.pat });
      assert.equal(res.status, 200, p);
      assert.deepEqual(res.body, { data: [] }, p);
    }
    assert.equal((await api('/billing/invoices/1', { token: tokens.pat })).status, 404);
    assert.equal((await api('/billing/INVOICES/1', { token: tokens.pat })).status, 404);
    assert.equal((await api('/billing/usage', { token: tokens.pat })).status, 403);
    // Anything else under /billing is refused by default, so a billing
    // screen added later is closed to a plain user without anybody remembering.
    for (const p of ['/billing/charges', '/billing/credits']) {
      assert.deepEqual((await api(p, { token: tokens.pat })).body, { data: [] }, p);
    }
    for (const p of ['/billing/collections/account', '/billing/collections/settings', '/billing/card-payments', '/billing/anything-new', '/billing//usage']) {
      assert.equal((await api(p, { token: tokens.pat })).status, 403, p);
    }
    assert.equal((await api('/billing/invoices/1/pdf', { token: tokens.pat })).status, 404);
    assert.equal((await api('/billing/plans', { token: tokens.pat })).status, 200);
  });

  test('the account record keeps its shape and leaves out the bill and the keys', async () => {
    for (const p of ['/tenants', '/tenants/1']) {
      const res = await api(p, { token: tokens.pat });
      assert.equal(res.status, 200, p);
      const t = Array.isArray(res.body.data) ? res.body.data[0] : res.body.data;
      assert.equal(t.name, 'Acme');
      for (const key of ['balance_cents', 'discount_pct', 'provisioning_token']) {
        assert.ok(key in t, `${p}: ${key} was removed rather than left empty`);
        assert.equal(t[key], null, `${p}: ${key}`);
      }
      if ('balance_due_cents' in t) assert.equal(t.balance_due_cents, null);
    }
    assert.equal((await api('/dashboard', { token: tokens.pat })).body.data.tenant.balance_cents, null);
    // The administrator still reads all of it.
    const admin = (await api('/tenants/1', { token: tokens.admin })).body.data;
    assert.equal(admin.balance_cents, 4444);
    assert.equal(admin.provisioning_token, 'prov-secret-token');
    assert.equal((await api('/dashboard', { token: tokens.admin })).body.data.tenant.balance_cents, 4444);
  });

  test('queue calls and agent figures are a plain user’s own', async () => {
    const calls = (await api('/queues/1/calls', { token: tokens.pat })).body.data;
    assert.deepEqual(calls.map((c) => c.caller_name), ['For Pat']);
    const agents = (await api('/queues/1/stats', { token: tokens.pat })).body.data.agents;
    assert.deepEqual(agents.map((a) => a.agent_number), ['1001']);
    assert.equal((await api('/queues/1/calls', { token: tokens.admin })).body.data.length, 2);
    assert.equal((await api('/queues/1/stats', { token: tokens.admin })).body.data.agents.length, 2);
  });

  test('a plain user’s faxes are those on their own fax lines', async () => {
    const list = (await api('/resources/fax-messages', { token: tokens.pat })).body.data;
    assert.deepEqual(list.messages.map((m) => m.id), [1]);
    assert.equal(list.total, 1);
    assert.equal((await api('/resources/fax-messages?faxLineId=2', { token: tokens.pat })).body.data.messages.length, 0);
    assert.equal((await api('/resources/fax-messages/2/document-token', { method: 'POST', token: tokens.pat })).status, 404);
    assert.equal((await api('/resources/fax-messages/1/document-token', { method: 'POST', token: tokens.pat })).status, 200);
    assert.equal((await api('/resources/fax-messages', { token: tokens.admin })).body.data.messages.length, 2);
  });

  test('a filter given twice is a plain refusal, not a server error', async () => {
    const res = await api('/cdrs?direction=inbound&direction=outbound', { token: tokens.admin });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /direction/);
  });

  test('the account administrator sees the whole account as before', async () => {
    const res = await api('/cdrs', { token: tokens.admin });
    assert.deepEqual(uids(res.body.data), ['cole-in', 'cole-out', 'desk-in', 'old-cole', 'old-pat', 'pat-in', 'pat-out', 'unplaced']);
    assert.deepEqual(uids((await api('/cdrs?extension=1002', { token: tokens.admin })).body.data), ['cole-in', 'cole-out', 'old-cole', 'old-pat']);
    assert.equal((await api('/billing/invoices', { token: tokens.admin })).body.data.length, 1);
    assert.equal((await api('/billing/invoices/1', { token: tokens.admin })).status, 200);
    assert.equal((await api('/billing/payments', { token: tokens.admin })).body.data.length, 1);
    const d = (await api('/dashboard', { token: tokens.admin })).body.data;
    assert.equal(d.open_invoices.length, 1);
    assert.ok(d.usage && typeof d.usage.calls === 'number');
    assert.equal(d.recent_calls.length, 8);
  });

  test('resellers and the platform are unchanged', async () => {
    assert.equal((await api('/cdrs', { token: tokens.r1 })).body.total, 9);
    assert.equal((await api('/cdrs', { token: tokens.ops })).body.total, 9);
    assert.equal((await api('/cdrs', { token: tokens.r2 })).body.total, 0);
    assert.equal((await api('/billing/invoices', { token: tokens.r1 })).body.data.length, 1);
    assert.equal((await api('/billing/invoices', { token: tokens.r2 })).body.data.length, 0);
  });
});
