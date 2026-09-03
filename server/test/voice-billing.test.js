import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * Channel billing, and what a number's deletion does at the carrier.
 *
 * Two things are being defended here and they fail in opposite directions.
 *
 * Deleting a number used to remove the row and leave the number attached to
 * the customer's connection at Telnyx: still billed, still delivering calls
 * into that account's dialplan, and invisible because the portal no longer had
 * a row to show. Every consequence of that is silent, so the test has to check
 * the carrier's state rather than the response.
 *
 * Channel billing fails the other way -- loudly, at the customer. Telnyx
 * rejects outbound calls originated from a channel-billed number, so putting
 * every number on channel billing to save money on inbound would stop every
 * account dialling out. The rule is that a number the account can *present* on
 * an outbound call stays on pay-per-minute, and the tests that matter most are
 * the ones checking that a number becoming a caller ID comes back off channels
 * -- including when nobody chose it and it became the presented number by
 * falling back.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
let token;
let superToken;

const api = async (p, { method = 'GET', body, as } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${as ?? token}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const numbers = async () => (await api('/dids')).body.data ?? [];
const find = async (e164) => (await numbers()).find((d) => d.e164 === e164);

describe('channel billing and carrier detach', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-billing-'));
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
         db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id)
                     VALUES ('r@x.com','R',?,'reseller_admin',1)\`).run(pw);
         db.prepare(\`INSERT INTO users (email,name,password_hash,role)
                     VALUES ('s@x.com','S',?,'super_admin')\`).run(pw);

         // One account with a deliberate caller ID, so the presented number
         // and the merely-held numbers can be told apart.
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,default_outbound_cid,
                                          telnyx_connection_id)
                     VALUES (1,1,'Acme','acme','acme.example.com','+13035550001','conn-acme')\`).run();
         // A second account that has chosen nothing at all. Its lines present
         // its first number by falling back -- the case a hand-written rule
         // would miss.
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,telnyx_connection_id)
                     VALUES (2,1,'Fallback Co','fb','fb.example.com','conn-fb')\`).run();

         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','A')").run();
         db.prepare(\`INSERT INTO extensions (id,tenant_id,number,display_name,outbound_cid)
                     VALUES (12,1,'1002','B','+13035550002')\`).run();
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (21,2,'2001','C')").run();

         const did = db.prepare(\`INSERT INTO dids
             (reseller_id,tenant_id,e164,status,destination_type,destination_id,monthly_price_cents)
             VALUES (?,?,?,?,?,?,?)\`);
         did.run(1, 1, '+13035550001', 'active', 'extension', 11, 100);  // account default CID
         did.run(1, 1, '+13035550002', 'active', 'extension', 12, 100);  // line 1002's CID
         did.run(1, 1, '+13035550003', 'active', 'extension', 11, 100);  // presented by nobody
         did.run(1, 1, '+13035550004', 'active', 'unrouted', null, 100); // nor this one
         did.run(1, 2, '+13035550010', 'active', 'extension', 21, 100);  // Fallback Co's first
         did.run(1, 2, '+13035550011', 'active', 'unrouted', null, 100); // and its second
         did.run(1, null, '+13035559000', 'active', 'unrouted', null, 100); // reseller stock`,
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
        NUMBER_PROVIDER: 'simulated',
        TELNYX_CHANNEL_BILLING: 'true',
        // The carrier will not answer for this one, so the delete path's
        // refusal can be reached.
        NUMBER_SIMULATED_UNDETACHABLE: '+13035550004',
        // No channel product for this one, the way a real carrier answers for
        // a toll-free number.
        NUMBER_SIMULATED_UNBILLABLE: '+12125550101',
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
    assert.ok(token, 'the test server did not start');
    superToken = (
      await api('/auth/login', { method: 'POST', body: { email: 's@x.com', password: 'test-password-1234' } })
    ).body.token;
    assert.ok(superToken, 'the platform admin could not sign in');
  });

  after(() => {
    proc?.kill();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  // ------------------------------------------------------------- the rule ---

  test('a number the account presents outbound is not put on channel billing', async () => {
    // Telnyx rejects outbound calls from a channel-billed number, so these two
    // have to stay metered however much that costs.
    assert.equal((await find('+13035550001')).voice_billing, 'pay-per-minute');
    assert.equal((await find('+13035550002')).voice_billing, 'pay-per-minute');
  });

  test('a number nothing presents is billed by the channel', async () => {
    assert.equal((await find('+13035550003')).voice_billing, 'channel');
    assert.equal((await find('+13035550004')).voice_billing, 'channel');
  });

  test('reseller stock nobody holds is billed by the channel', async () => {
    assert.equal((await find('+13035559000')).voice_billing, 'channel');
  });

  test('a number presented only by falling back is still kept off channels', async () => {
    // Fallback Co chose nothing. `presentedBy` gives its lines the account's
    // first number anyway, so that number goes out on real calls even though
    // no field anywhere names it -- and a rule written by hand here, asking
    // only about configured caller IDs, would have put it on a channel and
    // stopped the account dialling out.
    assert.equal((await find('+13035550010')).voice_billing, 'pay-per-minute');
    assert.equal((await find('+13035550011')).voice_billing, 'channel');
  });

  test('the reason travels with the method', async () => {
    const presented = await find('+13035550001');
    assert.match(presented.voice_billing_reason, /outbound/i);
    assert.match((await find('+13035559000')).voice_billing_reason, /unassigned|nothing/i);
  });

  // ------------------------------------------------ caller ID moves both ---

  test('changing the account caller ID moves the old number and the new one', async () => {
    const before3 = await find('+13035550003');
    assert.equal(before3.voice_billing, 'channel');

    const customer = (
      await api('/auth/login', { method: 'POST', body: { email: 'r@x.com', password: 'test-password-1234' } })
    ).body.token;
    const res = await api('/caller-id/default?tenantId=1', {
      method: 'PUT',
      body: { e164: '+13035550003' },
      as: customer,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));

    // The number just chosen must come off channels before the next outbound
    // call, and the one it replaced is free to go back on. Doing only the
    // first leaves an account whose calls are rejected; doing only the second
    // leaves money on the table -- so both, and this is the assertion that
    // catches a reconcile that only looked at the number that was edited.
    assert.equal((await find('+13035550003')).voice_billing, 'pay-per-minute');
    assert.equal((await find('+13035550001')).voice_billing, 'channel');
  });

  test('a line caller ID does the same', async () => {
    const res = await api('/extensions/11', {
      method: 'PATCH',
      body: { outbound_cid: '+13035550004' },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await find('+13035550004')).voice_billing, 'pay-per-minute');
  });

  // ------------------------------------------------------------- deleting ---

  test('deleting a number takes it off the connection at the carrier first', async () => {
    const did = await find('+13035550011');
    const res = await api(`/dids/${did.id}`, { method: 'DELETE' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.detached?.detached, true);

    // Gone from the inventory, and gone from the connection. The second is the
    // half that used to be missed, and the only way to see it is to ask the
    // carrier what is still attached.
    assert.equal(await find('+13035550011'), undefined);
    const left = await api('/dids/carrier-inventory').catch(() => null);
    if (left?.status === 200) {
      const rows = left.body.data ?? [];
      assert.ok(
        !rows.some((r) => r.e164 === '+13035550011' && r.connection_id === 'conn-fb'),
        'the number was deleted but left attached to the account connection',
      );
    }
  });

  test('a number the carrier would not detach is not deleted either', async () => {
    const did = await find('+13035550004');
    const res = await api(`/dids/${did.id}`, { method: 'DELETE' });

    assert.equal(res.status, 502, JSON.stringify(res.body));
    // The row survives. Deleting it anyway is what produced a number that was
    // receiving a customer's calls with nothing recording that it existed --
    // the exact state this refusal exists to prevent, so it must not be
    // "delete and hope".
    assert.ok(await find('+13035550004'), 'the row was deleted despite the carrier refusing');
    assert.match(res.body.error ?? '', /connection/i);
  });

  // ---------------------------------------------------------- buying, off ---

  test('an ordered number is put on channel billing, and the order says so', async () => {
    const res = await api('/dids/order', {
      method: 'POST',
      body: { reseller_id: 1, numbers: ['+12125550100'] },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const billing = res.body.billing ?? [];
    assert.equal(billing.length, 1);
    assert.equal(billing[0].method, 'channel');
    assert.equal(billing[0].changed, true);
  });

  test('a purchase survives a carrier that refuses the billing change', async () => {
    // Toll-free and international numbers have no channel product, so a real
    // carrier refuses this while the purchase itself succeeded. The number is
    // bought and paid for either way: losing it because a follow-up PATCH was
    // refused would be a far worse trade than an hour on the wrong tariff.
    const res = await api('/dids/order', {
      method: 'POST',
      body: { reseller_id: 1, numbers: ['+12125550101'] },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.ok(await find('+12125550101'), 'the number was bought but not recorded');
  });

  test('the sweep reports what it moved', async () => {
    const res = await api('/platform/voice-billing/sweep', { method: 'POST', as: superToken });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(Number.isInteger(res.body.data.swept));
    assert.ok(Array.isArray(res.body.data.changed));
  });

  test('capacity is reported in channels, one call each', async () => {
    const res = await api('/platform/inbound-channels', { as: superToken });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    // The number that must not drift: one channel carries one simultaneous
    // inbound call. Telnyx's price list reads "first 10 channels $12.00 each",
    // which is easy to read as $12 buying ten calls, and that misreading sizes
    // a platform at a tenth of the capacity it needs.
    assert.equal(res.body.data.calls_per_channel, 1);
    assert.ok(res.body.data.needed >= res.body.data.seats * 0.15);
  });
});

/**
 * With the feature off, nothing should reach the carrier's billing settings at
 * all -- and numbers should still detach on delete, because that has nothing to
 * do with channel billing and was broken long before it existed.
 */
describe('with channel billing switched off', () => {
  let dir2;
  let proc2;
  let BASE2;
  let token2;
  let superToken2;

  const api2 = async (p, { method = 'GET', body, as } = {}) => {
    const res = await fetch(`${BASE2}${p}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${as ?? token2}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  before(async () => {
    dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-billing-off-'));
    const dbPath = path.join(dir2, 'test.db');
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
         db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id)
                     VALUES ('r@x.com','R',?,'reseller_admin',1)\`).run(pw);
         db.prepare(\`INSERT INTO users (email,name,password_hash,role)
                     VALUES ('s@x.com','S',?,'super_admin')\`).run(pw);
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,telnyx_connection_id)
                     VALUES (1,1,'Acme','acme','acme.example.com','conn-acme')\`).run();
         db.prepare(\`INSERT INTO dids (reseller_id,tenant_id,e164,status,destination_type,monthly_price_cents)
                     VALUES (1,1,'+14045550001','active','unrouted',100)\`).run();`,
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
    BASE2 = `http://127.0.0.1:${port}/api`;
    proc2 = spawn(process.execPath, ['src/index.js'], {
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
        NUMBER_PROVIDER: 'simulated',
        TELNYX_CHANNEL_BILLING: 'false',
      },
      stdio: 'ignore',
    });
    for (let i = 0; i < 60; i++) {
      try {
        await fetch(`${BASE2}/health`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    token2 = (
      await api2('/auth/login', { method: 'POST', body: { email: 'r@x.com', password: 'test-password-1234' } })
    ).body.token;
    assert.ok(token2, 'the second test server did not start');
    superToken2 = (
      await api2('/auth/login', { method: 'POST', body: { email: 's@x.com', password: 'test-password-1234' } })
    ).body.token;
  });

  after(() => {
    proc2?.kill();
    if (dir2) fs.rmSync(dir2, { recursive: true, force: true });
  });

  test('numbers carry no billing method', async () => {
    const [did] = (await api2('/dids')).body.data ?? [];
    assert.equal(did.voice_billing, '');
  });

  test('the sweep says why it did nothing', async () => {
    const res = await api2('/platform/voice-billing/sweep', { method: 'POST', as: superToken2 });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.match(res.body.data.skipped ?? '', /off/i);
  });

  test('deleting still detaches, because that was never about channels', async () => {
    const [did] = (await api2('/dids')).body.data ?? [];
    const res = await api2(`/dids/${did.id}`, { method: 'DELETE' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.detached?.detached, true);
  });
});
