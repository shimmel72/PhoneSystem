import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * Numbers being paid for that carry nothing.
 *
 * Every one of these is silent by construction -- a number whose destination
 * was deleted raises nothing, points at nothing, and invoices every month --
 * so the report is the only thing that will ever mention them. What matters is
 * that it catches each way a number goes quiet, and that it does not cry wolf
 * over numbers that are working, because a report with false positives in it
 * is one nobody opens twice.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
let token;
let customerToken;

const api = async (p, { method = 'GET', body, as } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${as ?? token}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

describe('the idle-number report', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-numbers-'));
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
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (2,'Other','o')").run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id)
                     VALUES ('r@x.com','R',?,'reseller_admin',1)\`).run(pw);

         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Working Co','work','work.example.com')\`).run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,status)
                     VALUES (2,1,'Gone Co','gone','gone.example.com','cancelled')\`).run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id)
                     VALUES ('c@x.com','C',?,'customer_admin',1,1)\`).run(pw);

         // A line that answers, and one whose holder is switched off.
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,status)
                     VALUES (50,'off@x.com','Switched Off',?,'user',1,1,'disabled')\`).run(pw);
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','Live')").run();
         db.prepare(\`INSERT INTO extensions (id,tenant_id,number,display_name,user_id)
                     VALUES (12,1,'1002','Held by nobody',50)\`).run();

         // A mailbox that exists and is switched off. Deleted destinations are
         // swept at boot; disabled ones are not, and must not be -- disabling
         // is reversible and unrouting a number over it would throw away the
         // routing somebody will want back.
         db.prepare(\`INSERT INTO voicemail_boxes (id,tenant_id,mailbox,name,status)
                     VALUES (30,1,'3000','Closed for the season','disabled')\`).run();

         const did = db.prepare(\`INSERT INTO dids
             (reseller_id,tenant_id,e164,status,destination_type,destination_id,monthly_price_cents)
             VALUES (?,?,?,?,?,?,?)\`);
         // Earning its rent: routed at a line that answers.
         did.run(1, 1, '+13035550001', 'active', 'extension', 11, 100);
         // Every way of going quiet, one each.
         did.run(1, null, '+13035550002', 'active', 'unrouted', null, 100);           // stock
         did.run(1, 1,    '+13035550003', 'active', 'unrouted', null, 250);           // held, unrouted
         did.run(1, 1,    '+13035550004', 'active', 'voicemail', 30, 100);            // mailbox disabled
         did.run(1, 1,    '+13035550005', 'active', 'extension', 12, 100);            // holder disabled
         did.run(1, 2,    '+13035550006', 'active', 'unrouted', null, 100);           // cancelled account
         did.run(1, 1,    '+13035550007', 'suspended', 'extension', 11, 100);         // switched off
         // Pointed at a mailbox that is not there at all. The boot sweep
         // unroutes it before the server finishes starting, so the report
         // should see a plainly unrouted number rather than a dead end.
         did.run(1, 1,    '+13035550008', 'active', 'voicemail', 999, 100);
         // Another reseller's, which must never appear in reseller 1's report.
         did.run(2, null, '+13035559999', 'active', 'unrouted', null, 5000);`,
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
      await api('/auth/login', { method: 'POST', body: { email: 'r@x.com', password: 'test-password-1234' } })
    ).body.token;
    customerToken = (
      await api('/auth/login', { method: 'POST', body: { email: 'c@x.com', password: 'test-password-1234' } })
    ).body.token;
  });

  after(() => {
    proc?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('every way a number goes quiet is caught, once each', async () => {
    const res = await api('/dids/idle');
    assert.equal(res.status, 200);

    const byNumber = Object.fromEntries(res.body.data.numbers.map((n) => [n.e164, n.reason]));
    assert.deepEqual(byNumber, {
      '+13035550002': 'stock',
      '+13035550003': 'unrouted',
      '+13035550004': 'dead_end',
      '+13035550005': 'dead_end',
      '+13035550006': 'account_cancelled',
      // Started as a number pointing at a mailbox that does not exist. The
      // boot sweep unrouted it, which is why it reads as merely unrouted here.
      '+13035550008': 'unrouted',
      '+13035550007': 'disabled',
    });
  });

  test('a number pointing at a mailbox that is gone is swept, not just reported', async () => {
    // The sweep used to know about extensions, ring groups, queues and menus
    // and nothing else, so a number pointing at a deleted mailbox, fax line or
    // receptionist dangled forever -- rendering a not-in-service prompt while
    // the Phone numbers page showed it routed and healthy.
    const did = (await api('/dids')).body.data.find((d) => d.e164 === '+13035550008');
    assert.equal(did.destination_type, 'unrouted', 'the dangling mailbox route survived the sweep');
    assert.equal(did.destination_id, null);
  });

  test('a destination that is merely disabled is left routed', async () => {
    // The other half, and the reason the sweep cannot just unroute anything
    // the report flags: disabling is reversible, and throwing away the routing
    // would lose what somebody will want back when they re-enable it.
    const did = (await api('/dids')).body.data.find((d) => d.e164 === '+13035550004');
    assert.equal(did.destination_type, 'voicemail');
    assert.equal(did.destination_id, 30);
  });

  test('a number that reaches a working line is not in it', async () => {
    // The half that decides whether anybody opens this twice. A report that
    // flags numbers doing their job is one people learn to close.
    const res = await api('/dids/idle');
    assert.ok(
      !res.body.data.numbers.some((n) => n.e164 === '+13035550001'),
      'a number routed at a line that answers was reported as idle',
    );
  });

  test('a dead end says which kind of dead end it is', async () => {
    const res = await api('/dids/idle');
    const numbers = res.body.data.numbers;

    const off = numbers.find((n) => n.e164 === '+13035550004');
    assert.match(off.detail, /mailbox is disabled/);

    // Different cause, different fix: this line is fine and its person is
    // switched off, so re-enabling the login is the whole repair.
    const holder = numbers.find((n) => n.e164 === '+13035550005');
    assert.match(holder.detail, /Switched Off/);
    assert.match(holder.detail, /login is disabled/);
  });

  test('the money is the headline, and it adds up', async () => {
    const res = await api('/dids/idle');
    const d = res.body.data;

    // 100 + 250 + 100 + 100 + 100 + 100 + 100 -- the seven idle ones, not the
    // eighth that is working, and not the other reseller's $50.
    assert.equal(d.monthly_cents, 850);
    assert.equal(d.count, 7);
    // Weighed against what the whole inventory costs, so the figure means
    // something: 8 numbers at 950 total for this reseller.
    assert.equal(d.total_numbers, 8);
    assert.equal(d.total_monthly_cents, 950);
  });

  test("another reseller's inventory is not in it", async () => {
    // The report is scoped exactly like the numbers list. A reseller who
    // cannot see another's numbers there must not see them here -- and an
    // unrouted number is precisely the kind that would show up.
    const res = await api('/dids/idle');
    assert.ok(
      !res.body.data.numbers.some((n) => n.e164 === '+13035559999'),
      "another reseller's number appeared in this reseller's report",
    );
    assert.equal(res.body.data.total_monthly_cents, 950, 'the totals counted outside this reseller');
  });

  test('a customer is not offered it at all', async () => {
    // What a number costs and whether to keep it is the operator's question.
    const res = await api('/dids/idle', { as: customerToken });
    assert.equal(res.status, 403);
  });

  test('numbers are grouped, and each group carries its own total', async () => {
    const res = await api('/dids/idle');
    const dead = res.body.data.groups.find((g) => g.reason === 'dead_end');
    assert.equal(dead.count, 2);
    assert.equal(dead.monthly_cents, 200);
    assert.equal(dead.label, 'Rings nothing');
  });

  test('the report changes nothing', async () => {
    // It is a report and not a sweep: every category has a legitimate version,
    // and deciding between them is not something to do without a person.
    const before = (await api('/dids')).body.data.map((d) => `${d.e164}:${d.destination_type}:${d.status}`);
    await api('/dids/idle');
    const after = (await api('/dids')).body.data.map((d) => `${d.e164}:${d.destination_type}:${d.status}`);
    assert.deepEqual(after, before);
  });
});
