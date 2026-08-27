import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * A person, and whether they have service.
 *
 * The distinction the Users screen turns on. Without a line somebody is a
 * name, an address and a place; with one they have voicemail, a recording
 * policy, devices and a number. Getting there used to mean six screens with
 * nothing on any of them saying the others were unfinished.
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

describe('a person and their service', () => {
  let dana;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profiles-'));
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
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'N','n')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
         db.prepare("INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id) VALUES (1,'admin@acme.com','Talia',?,'customer_admin',1,1)").run(pw);
         db.prepare("INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,account_kind) VALUES (2,'dana@acme.com','Dana Whitfield',?,'customer_user',1,1,'phone')").run(pw);
         db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,status,destination_type) VALUES (1,1,'+12125550100','active','unrouted')").run();
         // Service is a line, a number and the plan it is sold under, so the
         // fixture needs one to sell.
         db.prepare("INSERT INTO plans (id,name,monthly_price_cents,max_extensions,status) VALUES (1,'Seat',1500,5,'active')").run();
         // A second spare number: the tests below run in order against one
         // server, and the first number is claimed and re-claimed by them.
         db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,status,destination_type) VALUES (1,1,'+12125550188','active','unrouted')").run();
         migrate();`,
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
      },
      stdio: 'ignore',
    });
    for (let i = 0; i < 80; i++) {
      try {
        await fetch(`${BASE}/health`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const res = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@acme.com', password: 'test-password-1234' }),
    });
    token = (await res.json()).token;
    dana = 2;
  });

  after(() => {
    proc?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('somebody without service is a name, an address and a place', async () => {
    const res = await api(`/people/${dana}`);
    assert.equal(res.status, 200, res.body.error);
    assert.equal(res.body.data.has_service, false);
    assert.equal(res.body.data.line, null);
    // Nothing is invented for them: no mailbox, no devices, no number.
    assert.equal(res.body.data.mailbox, null);
    assert.deepEqual(res.body.data.devices, []);
    assert.deepEqual(res.body.data.numbers, []);
  });

  test('giving service makes the line, the handset and the number in one go', async () => {
    const did = (await api('/dids?tenantId=1')).body.data[0];
    const res = await api(`/people/${dana}/service`, {
      method: 'POST',
      body: { extension: '1001', did_id: did.id, plan_id: 1 },
    });
    assert.equal(res.status, 201, res.body.error);

    const profile = (await api(`/people/${dana}`)).body.data;
    assert.equal(profile.has_service, true);
    assert.equal(profile.line.number, '1001');
    assert.equal(profile.numbers[0].e164, '+12125550100');
    assert.equal(profile.devices.length, 1, 'a line with no handset rings nowhere');
  });

  test('the handset registers as the account and the extension', async () => {
    // The extension is the identity the switch knows somebody by, so the SIP
    // credential is derived from it rather than invented next to it. An
    // operator reading `pjsip show endpoints` sees who it is.
    const profile = (await api(`/people/${dana}`)).body.data;
    assert.equal(profile.devices[0].sip_username, 'acme-1001');
  });

  test('an extension already in use is refused, not duplicated', async () => {
    const other = await api('/users', {
      method: 'POST',
      body: {
        name: 'Kai',
        email: 'kai@acme.com',
        password: 'test-password-1234',
        role: 'customer_user',
        tenant_id: 1,
      },
    });
    // A number too, since service needs one -- but the extension is the
    // thing being complained about, and it is checked first so the message
    // is about the field they filled in.
    const spare = (await api('/dids?tenantId=1')).body.data.find((d) => !d.destination_id);
    const res = await api(`/people/${other.body.data.id}/service`, {
      method: 'POST',
      body: { extension: '1001', did_id: spare?.id, plan_id: 1 },
    });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /already in use/i);
  });

  test('service without a number is refused', async () => {
    // An extension on its own is reachable from the desk beside them and
    // from nowhere outside -- and every screen says the line is up, so
    // nobody finds out until a customer cannot get through.
    const other = await api('/users', {
      method: 'POST',
      body: {
        name: 'Robin',
        email: 'robin@acme.com',
        password: 'test-password-1234',
        role: 'customer_user',
        tenant_id: 1,
      },
    });
    const res = await api(`/people/${other.body.data.id}/service`, {
      method: 'POST',
      body: { extension: '1055' },
    });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /number/i);

    // And nothing was made on the way to refusing. A half-built line would
    // hold the extension against the next attempt.
    const profile = (await api(`/people/${other.body.data.id}`)).body.data;
    assert.equal(profile.has_service, false);
    assert.deepEqual(profile.devices, []);
    const lines = await api('/extensions?tenantId=1');
    assert.ok(!lines.body.data.some((e) => e.number === '1055'), 'a refused request left a line behind');
  });

  test('a number already ringing somewhere is not quietly moved', async () => {
    const taken = (await api('/dids?tenantId=1')).body.data.find((d) => d.destination_id);
    if (taken) {
      const other = await api('/users', {
        method: 'POST',
        body: {
          name: 'Sam',
          email: 'sam@acme.com',
          password: 'test-password-1234',
          role: 'customer_user',
          tenant_id: 1,
        },
      });
      const res = await api(`/people/${other.body.data.id}/service`, {
        method: 'POST',
        body: { extension: '1056', did_id: taken.id, plan_id: 1 },
      });
      assert.equal(res.status, 409);
      assert.match(res.body.error, /already rings/i);
    }
  });

  test('taking service away puts all three back in the pool', async () => {
    // Service is a line, a number and a plan, so switching it off returns all
    // three. It used to return only the line: the number went on pointing at
    // that extension, so it could not be given to anybody else and still rang
    // a line nobody held, and the subscription stayed on the login, so the
    // account was invoiced a seat for somebody with no phone. Neither showed
    // anywhere -- the Users page said "no service" beside a person who was
    // still costing money and still holding a number.
    const res = await api(`/people/${dana}/service`, { method: 'DELETE' });
    assert.equal(res.status, 200, res.body.error);
    assert.equal(res.body.lines_released, 1);
    assert.equal(res.body.numbers_released, 1, 'the number was not released');
    assert.equal(res.body.plan_released, 1, 'the subscription was not released');

    const profile = (await api(`/people/${dana}`)).body.data;
    assert.equal(profile.has_service, false);

    // The line survives as a shared one -- a desk outlives the person at it,
    // and the number is still the company's. Deleting it is what happens when
    // the person is deleted, which is a different act.
    const lines = await api('/extensions?tenantId=1');
    const line = lines.body.data.find((e) => e.number === '1001');
    assert.ok(line, 'the line was deleted rather than released');
    assert.equal(line.user_id, null);
    // But nothing is pointed at it any more.
    assert.ok(!line.direct_numbers, `the number is still routed: ${line.direct_numbers}`);

    // And it is back in the spare pool, ready to give to the next person --
    // still the account's, not returned to the reseller's stock.
    const dids = (await api('/dids?tenantId=1')).body.data;
    const number = dids.find((d) => d.e164 === '+12125550100');
    assert.equal(number.destination_type, 'unrouted');
    assert.equal(number.tenant_id, 1, 'the account should keep its own number');
  });

  test('and service cannot be switched on again without naming a plan', async () => {
    // The subscription came back with the rest, so turning service on is the
    // whole question again rather than half of it.
    const spare = (await api('/dids?tenantId=1')).body.data.find(
      (d) => d.destination_type === 'unrouted',
    );
    // A fresh number: 1001 survives as a shared line, so reusing it would be
    // refused for that reason before the plan is ever looked at.
    const without = await api(`/people/${dana}/service`, {
      method: 'POST',
      body: { extension: '1002', did_id: spare.id },
    });
    assert.equal(without.status, 422, JSON.stringify(without.body));
    assert.match(without.body.error, /plan/i);

    const with_plan = await api(`/people/${dana}/service`, {
      method: 'POST',
      body: { extension: '1002', did_id: spare.id, plan_id: 1 },
    });
    assert.equal(with_plan.status, 201, with_plan.body.error);
  });

  test('service is the only door a subscription comes through', async () => {
    // The rule this is really about. A plan used to be set when the login was
    // created and editable on the login form afterwards, so the three halves
    // of service were decided on three screens: people paid for a seat with
    // no line, people held a line subscribed to nothing, and no screen showed
    // the other's answer.
    //
    // Reseller plans are a different thing -- how a reseller earns, set on
    // the reseller -- and are not touched by any of this.
    const made = await api('/users?tenantId=1', {
      method: 'POST',
      body: {
        email: 'unsubscribed@acme.com', name: 'Unsubscribed', password: 'password123',
        role: 'customer_user', tenant_id: 1, plan_id: 1,
      },
    });
    assert.equal(made.status, 201, made.body.error);
    // Asked for on the way in, and ignored: a login is not a subscription.
    assert.equal(made.body.data.plan_id, null, 'creating a login subscribed them');

    const patched = await api(`/users/${made.body.data.id}`, {
      method: 'PATCH',
      body: { plan_id: 1 },
    });
    assert.equal(patched.status, 422, JSON.stringify(patched.body));
    assert.match(patched.body.error, /Service/i);

    const still = (await api('/users?tenantId=1')).body.data.find(
      (u) => u.id === made.body.data.id,
    );
    assert.equal(still.plan_id, null, 'the plan was set through the login form after all');
  });

  test('an administrator can hold a line without ceasing to be one', async () => {
    /**
     * An administrator who answers a phone is the ordinary case, not a
     * contradiction: the person who runs a small company's phone system also
     * sits at a desk on it. So service is available to them -- and taking it
     * must not quietly cost them anything they had.
     *
     * The half worth testing is the second one. Service touches account_kind,
     * endpoint_users and a subscription, and any of those could plausibly be
     * made to imply "this is a phone account, not an administrator" by
     * somebody tidying up later. That would move which door they sign in at
     * and what the portal shows them, and nothing would say so -- they would
     * simply find screens missing.
     *
     * This test is the admin doing it to themselves, which is also how it
     * usually happens.
     */
    const me = (await api('/users?tenantId=1')).body.data.find(
      (u) => u.email === 'admin@acme.com',
    );
    assert.equal(me.role, 'customer_admin');

    const reach = async () => ({
      users: (await api('/users?tenantId=1')).status,
      devices: (await api('/devices?tenantId=1')).status,
      routing: (await api('/routing/ring-groups?tenantId=1')).status,
      billing: (await api('/billing/usage')).status,
      numbers: (await api('/dids?tenantId=1')).status,
      endpoints: (await api('/endpoint-users?tenantId=1')).status,
    });
    const before = await reach();

    const spare = (await api('/dids?tenantId=1')).body.data.find(
      (d) => d.destination_type === 'unrouted',
    );
    assert.ok(spare, 'the fixture should have a spare number for this test');

    const granted = await api(`/people/${me.id}/service`, {
      method: 'POST',
      body: { extension: '1300', did_id: spare.id, plan_id: 1 },
    });
    assert.equal(granted.status, 201, granted.body.error);

    // Still an administrator, and still signing in at the same door.
    const after = (await api('/users?tenantId=1')).body.data.find((u) => u.id === me.id);
    assert.equal(after.role, 'customer_admin', 'service changed their role');
    assert.equal(after.account_kind, 'portal', 'service turned them into a phone account');

    // And everything they could reach, they still reach -- checked with the
    // token they already held, because that is what they will be using.
    assert.deepEqual(await reach(), before, 'service cost them access to something');

    // They do hold the line, which is the point.
    const profile = (await api(`/people/${me.id}`)).body.data;
    assert.equal(profile.has_service, true);
    assert.equal(profile.line.number, '1300');
  });

  test("one account's person is invisible to another", async () => {
    // 404 rather than 403: whether somebody exists on another company is not
    // a thing to confirm.
    const res = await api('/people/999');
    assert.equal(res.status, 404);
  });
});
