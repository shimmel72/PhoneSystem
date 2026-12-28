import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { startServer } from './helpers/server.js';

/**
 * The spreadsheets: queue figures and the invoice list, and the contract on
 * an account's record.
 *
 * A download is the page it came from in another shape. So it takes the
 * page's filters, gives nobody a row the page would not, says nothing about
 * what anything costs to an account, and adds up to what the screen shows.
 */

const ROOT = path.join(import.meta.dirname, '..');
let proc;
let BASE;
let dbPath;
const tokens = {};

const api = async (p, { token = tokens.super, method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch { json = {}; }
  return { status: res.status, body: json, text, headers: res.headers };
};
/** A CSV as rows of cells, quotes undone. */
const parseCsv = (text) => {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 1; } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; } else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else if (ch !== '\r') cell += ch;
  }
  const [head, ...rest] = rows;
  return { head, rows: rest.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]]))) };
};
const sum = (rows, key) => rows.reduce((t, r) => t + Number(r[key]), 0);

describe('spreadsheets', () => {
  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exports-'));
    dbPath = path.join(dir, 'test.db');
    const env = {
      ...process.env, DB_PATH: dbPath, JWT_SECRET: 'a'.repeat(48), DEMO_MODE: 'false', SKIP_WEB_BUILD: '1', MFA_REQUIRED: 'false',
      MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), AUDIT_LOG_FILE: 'off', BILLING_AUTO: 'false', AUTO_APPLY: 'off',
    };
    delete env.PAYMENT_PROVIDER;
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      const { db, migrate } = await import('./src/db/index.js');
      migrate();
      const bcrypt = (await import('bcryptjs')).default;
      const hash = bcrypt.hashSync('test-password-1234', 4);
      db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R1','r1'),(2,'R2','r2')").run();
      db.prepare("INSERT INTO plans (id,name,monthly_price_cents,wholesale_price_cents,max_extensions) VALUES (1,'Standard',2500,1571,25)").run();
      db.prepare(\`INSERT INTO tenants (id,reseller_id,plan_id,name,slug,sip_domain,service_start,timezone) VALUES
        (1,1,1,'=HYPERLINK("http://x")','acme','acme.x','2027-01-05','America/New_York'),
        (2,2,1,'Other','other','other.x','2027-01-05','UTC')\`).run();
      const user = db.prepare('INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,plan_id) VALUES (?,?,?,?,?,?,?,?)');
      user.run(1,'super@x.com','S',hash,'super_admin',null,null,null);
      user.run(2,'r1@x.com','R1',hash,'reseller_admin',1,null,null);
      user.run(3,'r2@x.com','R2',hash,'reseller_admin',2,null,null);
      user.run(4,'admin@acme.example','A',hash,'customer_admin',1,1,1);
      user.run(5,'admin@other.example','O',hash,'customer_admin',2,2,1);
      user.run(6,'user@acme.example','U',hash,'customer_user',1,1,1);
      const ext = db.prepare("INSERT INTO extensions (id,tenant_id,user_id,number,display_name) VALUES (?,?,?,?,?)");
      ext.run(1,1,4,'101','@SUM(A1)'); ext.run(2,1,6,'102','Uma'); ext.run(3,2,5,'101','Olga');
      db.prepare("INSERT INTO queues (id,tenant_id,name,number,service_level) VALUES (1,1,'Sales','700',20),(2,1,'Quiet','701',20),(3,2,'Theirs','700',20)").run();
      const call = db.prepare("INSERT INTO queue_calls (tenant_id,queue_id,caller_num,caller_name,entered_at,outcome,wait_seconds,talk_seconds,extension_id,agent_number) VALUES (?,?,?,?,datetime('now',?),?,?,?,?,?)");
      call.run(1,1,'+12165550101','-1+1','-1 hours','answered',10,60,1,'101');
      call.run(1,1,'+12165550102','Bea','-26 hours','answered',30,120,2,'102');
      call.run(1,1,'+12165550103','Cal','-27 hours','abandoned',45,0,null,'');
      call.run(1,1,'+12165550104','Dee','-28 hours','timeout',90,0,null,'');
      call.run(1,1,'+12165550105','Eve','-1 minutes','waiting',0,0,null,'');
      call.run(1,1,'+12165550106','Old','-40 days','answered',5,5,1,'101');
      db.prepare("UPDATE queue_calls SET entered_at = replace(entered_at, ' ', 'T') || '.000Z' WHERE caller_name = 'Bea'").run();
      call.run(2,3,'+12165550107','Theirs','-1 hours','answered',5,5,3,'101');
      const b = await import('./src/services/billing.js');
      const one = b.generateInvoice(1, '2027-01-05');
      b.payInvoice(one.id, { amountCents: 1000, method: 'check', reference: '1' });
      const two = b.generateInvoice(1, '2027-02-05');
      const acct = await import('./src/services/account-billing.js');
      acct.voidInvoice(b.generateInvoice(1, '2027-03-05').id);
      b.generateInvoice(2, '2027-01-05');`], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'inherit'] });
    proc = await startServer({ cwd: ROOT, env });
    BASE = proc.base;
    for (const [k, email] of Object.entries({ super: 'super@x.com', r1: 'r1@x.com', r2: 'r2@x.com', acme: 'admin@acme.example', other: 'admin@other.example' })) {
      const r = await api('/auth/login', { method: 'POST', token: null, body: { email, password: 'test-password-1234' } });
      tokens[k] = r.body.token ?? r.body.data?.token;
      assert.ok(tokens[k], `${email} could not sign in`);
    }
    // Ordinary staff sign in to the apps, and ask the same addresses.
    tokens.user = (await api('/auth/mobile/login', { method: 'POST', token: null, body: { email: 'user@acme.example', password: 'test-password-1234', install_id: 'uma' } })).body.token;
    assert.ok(tokens.user, 'the plain user could not sign in');
  });
  after(() => proc?.stop());

  test('the invoices a person can list are the ones they can download, with the filter they set', async () => {
    for (const who of ['super', 'r1', 'r2', 'acme', 'other']) {
      for (const q of ['', '?status=open', '?status=void']) {
        const list = (await api(`/billing/invoices${q}`, { token: tokens[who] })).body.data;
        const file = await api(`/billing/invoices.csv${q}`, { token: tokens[who] });
        assert.equal(file.status, 200, who);
        assert.match(file.headers.get('content-type'), /text\/csv/);
        assert.deepEqual(parseCsv(file.text).rows.map((r) => r.Invoice), list.map((i) => i.number), `${who} ${q}`);
      }
    }
    assert.equal((await api('/billing/invoices.csv?tenantId=2', { token: tokens.r1 })).status, 404);
    assert.equal((await api('/billing/invoices.csv', { token: null })).status, 401);
  });

  test('the money adds up, a void owes nothing, and an account reads no wholesale price', async () => {
    const list = (await api('/billing/invoices', { token: tokens.acme })).body.data;
    const { head, rows } = parseCsv((await api('/billing/invoices.csv', { token: tokens.acme })).text);
    assert.ok(!head.some((h) => /wholesale|cost|reseller|account/i.test(h)), head.join());
    for (const r of rows) {
      const i = list.find((x) => x.number === r.Invoice);
      assert.equal(Math.round(Number(r['Before tax (USD)']) * 100) + Math.round(Number(r['Tax (USD)']) * 100), i.total_cents);
      assert.equal(Math.round(Number(r['Balance (USD)']) * 100), i.status === 'void' ? 0 : i.total_cents - i.paid_cents);
    }
    assert.equal(rows.filter((r) => r['Paid (USD)'] === '10.00').length, 1);
  });

  test('a name that is a formula is text in the file', async () => {
    const csv = (await api('/billing/invoices.csv', { token: tokens.r1 })).text;
    assert.match(parseCsv(csv).rows[0].Account, /^\t'=HYPERLINK/);
    const agents = parseCsv((await api('/queues/1/export.csv?what=agents', { token: tokens.acme })).text).rows;
    assert.ok(agents.some((a) => a.Agent.startsWith("\t'@SUM")));
    const calls = parseCsv((await api('/queues/1/export.csv?what=calls', { token: tokens.acme })).text).rows;
    assert.ok(calls.some((a) => a['Caller name'].startsWith("\t'-1+1")));
  });

  test('queue figures are the ones on the screen, by day, agent and hour', async () => {
    const screen = (await api('/queues/1/stats?days=7', { token: tokens.acme })).body.data;
    const get = async (what) => parseCsv((await api(`/queues/1/export.csv?days=7&what=${what}`, { token: tokens.acme })).text).rows;
    const days = await get('days');
    assert.equal(sum(days, 'Calls offered'), 4);
    for (const [col, key] of [['Calls offered', 'offered'], ['Answered', 'answered'], ['Gave up', 'abandoned'], ['Sent elsewhere', 'overflowed'], ['Answered in target', 'within_sla'], ['Total talk (s)', 'talk_seconds']]) {
      assert.equal(sum(days, col), screen[key], col);
    }
    assert.equal(sum(await get('agents'), 'Answered'), screen.answered);
    assert.equal(sum(await get('hours'), 'Calls offered'), screen.offered);
    assert.equal((await get('calls')).length, 5, 'the list shows the one still waiting too');

    const all = parseCsv((await api('/queues/export.csv?days=7', { token: tokens.acme })).text).rows;
    assert.deepEqual(all.map((q) => [q.Queue, q['Calls offered'], q['Service level (%)']]), [['700', '4', '25'], ['701', '0', '']]);
    assert.equal(parseCsv((await api('/queues/export.csv?days=90', { token: tokens.acme })).text).rows[0]['Calls offered'], '5');
    assert.equal((await api('/queues/1/export.csv?what=everything', { token: tokens.acme })).status, 422);
  });

  test('another account’s queue is not there, and a download is in the activity log', async () => {
    assert.equal((await api('/queues/1/export.csv', { token: tokens.other })).status, 404);
    assert.equal((await api('/queues/1/export.csv', { token: tokens.r2 })).status, 404);
    assert.equal((await api('/queues/export.csv?tenantId=1', { token: tokens.other })).text.includes('Sales'), false);
    const db = new Database(dbPath, { readonly: true });
    const n = (a) => db.prepare('SELECT count(*) AS n FROM audit_log WHERE action = ?').get(a).n;
    assert.ok(n('queue.exported') > 0 && n('queues.exported') > 0 && n('invoices.exported') > 0);
    db.close();
  });

  test('somebody who is not an administrator takes only their own lines’ rows, and no invoices', async () => {
    const agents = parseCsv((await api('/queues/1/export.csv?what=agents', { token: tokens.user })).text).rows;
    assert.deepEqual(agents.map((a) => a.Extension), ['102']);
    const calls = parseCsv((await api('/queues/1/export.csv?what=calls', { token: tokens.user })).text).rows;
    assert.deepEqual(calls.map((a) => a['Caller name']), ['Bea']);
    assert.equal((await api('/billing/invoices.csv', { token: tokens.user })).status, 403);
  });

  test('whether a contract renews is recorded upstream and read by the account', async () => {
    const start = `${new Date().getUTCFullYear() - 2}-01-15`;
    const set = (body, token = tokens.r1) => api('/tenants/1', { method: 'PATCH', token, body });
    await set({ contract_start: start, contract_term_months: 12 });
    let read = (await api('/tenants/1', { token: tokens.acme })).body.data;
    assert.deepEqual([read.contract_state, read.contract_ends_on, read.contract_renew_months], ['out_of_term', `${new Date().getUTCFullYear() - 1}-01-15`, null]);
    assert.equal((await api('/tenants', { token: tokens.r1 })).body.data[0].contract_state, 'out_of_term');
    await set({ contract_renew_months: 12 });
    read = (await api('/tenants/1', { token: tokens.acme })).body.data;
    assert.equal(read.contract_state, 'in_term');
    assert.equal((await set({ contract_renew_months: null }, tokens.acme)).status, 400);
    assert.equal((await set({ contract_renew_months: 200 })).status, 422);
    assert.equal((await set({ contract_renew_months: '' })).status, 200);
    assert.equal((await api('/tenants/1', { token: tokens.acme })).body.data.contract_state, 'out_of_term');
  });

  test('customers are emailed about contracts only with words to send them, and only by the platform’s choice', async () => {
    const put = (body, token = tokens.super) => api('/billing/collections/settings', { method: 'PUT', token, body });
    const fresh = (await api('/billing/collections/settings')).body.data;
    assert.deepEqual([fresh.contract_reminders, fresh.contract_customer_emails, fresh.contract_words], [true, false, '']);
    assert.equal((await put({ contract_customer_emails: true })).status, 422);
    assert.equal((await put({ contract_customer_emails: true, contract_words: 'Call us.' })).status, 200);
    assert.equal((await put({ contract_words: '' })).status, 422, 'the words cannot be taken away while it is on');
    assert.equal((await put({ contract_reminders: false }, tokens.r1)).status, 403);
  });
});
