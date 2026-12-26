import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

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
let reseller;

/** The same call, as somebody else. */
const apiAs = async (tok, p, { method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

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
         // A third, for the person the subscription-limit tests try to seat.
         db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,status,destination_type) VALUES (1,1,'+12125550199','active','unrouted')").run();
         // The reseller who sold the account: the subscription limit is theirs to set.
         db.prepare("INSERT INTO staff (email,name,password_hash,role,reseller_id) VALUES ('rs@n.com','Robin',?,'reseller_admin',1)").run(pw);
         migrate();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        // Not a test about the second factor. Enrolment is required platform-wide
        // by default now, and it would hold every sign-in below at the enrol
        // step -- see mfaRequirement() in middleware/auth.js.
        MFA_REQUIRED: 'false',
      },
    });
    BASE = proc.base;
    const res = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@acme.com', password: 'test-password-1234' }),
    });
    token = (await res.json()).token;
    dana = 2;
    const rs = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'rs@n.com', password: 'test-password-1234' }),
    });
    reseller = (await rs.json()).token;
  });

  after(() => {
    proc?.stop();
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

  test('a mobile app install is a device on the line, and never counts against the plan', async () => {
    // The app is included with service. Signing in on a phone adds the
    // install to the line -- it has to, to ring -- but a person on a plan
    // that allows one device must not read as over the limit for it.
    const signin = await api('/auth/mobile/login', {
      method: 'POST',
      body: { email: 'dana@acme.com', password: 'test-password-1234', install_id: 'dana-phone-1' },
    });
    assert.equal(signin.status, 200, JSON.stringify(signin.body));

    const profile = (await api(`/people/${dana}`)).body.data;
    const install = profile.devices.find((d) => d.kind === 'mobile');
    assert.ok(install, 'the install is a device on the line');
    assert.equal(install.counts_against_plan, false);
    assert.equal(profile.devices.filter((d) => d.kind !== 'mobile').length, 1, 'the desk phone');
    assert.equal(profile.devices_counted, 1);
    assert.ok(profile.devices.length > profile.devices_counted);
  });

  test('an extension already in use is refused, not duplicated', async () => {
    const other = await api('/users', {
      method: 'POST',
      body: {
        name: 'Kai',
        email: 'kai@acme.com',
        password: 'lantern-kettle-29',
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
        password: 'lantern-kettle-29',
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
          password: 'lantern-kettle-29',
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

  test('taking service away takes the line with it', async () => {
    // Service is a line, a number and a plan. Switching it off deletes the
    // line and returns the other two.
    //
    // The line used to survive as a shared one, on the reasoning that a desk
    // outlives the person at it. That is retired: shared phones are Resources,
    // owned by nobody from the start, so a line with a holder is only ever
    // that person's. The leftover was also indistinguishable from a
    // deliberate shared line, so it kept their name and turned up in every
    // handset's Contacts, kept their address on the mailbox, and held the
    // number and SIP credential so neither could be reissued.
    const res = await api(`/people/${dana}/service`, { method: 'DELETE' });
    assert.equal(res.status, 200, res.body.error);
    assert.equal(res.body.lines_deleted.length, 1);
    assert.equal(res.body.lines_deleted[0].number, '1001');
    assert.equal(res.body.plan_released, 1, 'the subscription was not released');

    const profile = (await api(`/people/${dana}`)).body.data;
    assert.equal(profile.has_service, false);

    // Gone, not orphaned. This is the assertion the app's Contacts depends
    // on: there is no row left to list them by.
    const lines = await api('/extensions?tenantId=1');
    assert.equal(
      lines.body.data.find((e) => e.number === '1001'),
      undefined,
      'the line outlived the service',
    );

    // The number is back in the spare pool, ready to give to the next person
    // -- still the account's, not returned to the reseller's stock.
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
    // 1001 is free again now that the line went with the service, so this
    // could reuse it. A different number is used anyway, to keep the
    // assertion about the plan rather than about numbering.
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
        email: 'unsubscribed@acme.com', name: 'Unsubscribed', password: 'lantern-kettle-29',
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

  /**
   * How many subscriptions an account may have.
   *
   * What the customer bought is so many seats. The limit is set by the
   * platform or the reseller that sold the account, never by the account, and
   * it is checked at the one moment a seat is taken: when a subscription is
   * added. Two people hold one at this point -- Dana on 1002 and Talia on
   * 1300 -- and one login, made above, holds nothing.
   */
  test('the subscription limit is the reseller\'s to set, and not the account\'s', async () => {
    const set = await apiAs(reseller, '/tenants/1', { method: 'PATCH', body: { max_subscriptions: 2 } });
    assert.equal(set.status, 200, set.body.error);
    assert.equal(set.body.data.max_subscriptions, 2);

    const detail = (await apiAs(reseller, '/tenants/1')).body.data;
    assert.equal(detail.subscriptions_held, 2, 'Dana and Talia hold one each');

    // The account's own administrator can save its settings, and this one is
    // silently not among them -- the same as the channel cap and the plan.
    const tried = await api('/tenants/1', { method: 'PATCH', body: { max_subscriptions: 50, phone: '555-0100' } });
    assert.equal(tried.status, 200, tried.body.error);
    assert.equal((await apiAs(reseller, '/tenants/1')).body.data.max_subscriptions, 2, 'the account raised its own limit');
  });

  test('at the limit, nobody else can be given service', async () => {
    const third = (await api('/users?tenantId=1')).body.data.find((u) => u.email === 'unsubscribed@acme.com');
    const spare = (await api('/dids?tenantId=1')).body.data.find((d) => d.destination_type === 'unrouted');
    assert.ok(spare, 'the fixture should have a spare number for this');
    const refused = await api(`/people/${third.id}/service`, {
      method: 'POST',
      body: { extension: '1003', did_id: spare.id, plan_id: 1 },
    });
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(refused.body.error, /limit of 2 subscriptions/);
    // Refused before anything was written: no line, no seat.
    assert.equal((await api(`/people/${third.id}`)).body.data.has_service, false);
  });

  test('removing a subscription puts the line out of service and keeps it', async () => {
    const before = (await api(`/people/${dana}`)).body.data;
    assert.equal(before.plan.id, 1);
    assert.equal(before.line.status, 'active');
    assert.equal(before.numbers.length, 1);

    const removed = await api(`/people/${dana}/subscription`, { method: 'DELETE' });
    assert.equal(removed.status, 200, removed.body.error);
    assert.equal(removed.body.plan_released, 1);
    assert.deepEqual(removed.body.lines_out_of_service, ['1002']);

    const after = (await api(`/people/${dana}`)).body.data;
    // Still theirs: the line, the number, the handset. Just not in service.
    assert.equal(after.has_service, true);
    assert.equal(after.plan, null, 'the subscription was not released');
    assert.equal(after.line.status, 'disabled', 'the line stayed in service with nothing paying for it');
    assert.equal(after.numbers.length, 1, 'the number was taken away');
    assert.ok(after.devices.length >= 1, 'the handset was taken away');
    assert.equal(after.account.subscriptions_held, 1);
  });

  test('a line with no subscription cannot be switched on by hand', async () => {
    const { line } = (await api(`/people/${dana}`)).body.data;
    const res = await api(`/extensions/${line.id}`, { method: 'PATCH', body: { status: 'active' } });
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.match(res.body.error, /no subscription/);
    assert.equal((await api(`/people/${dana}`)).body.data.line.status, 'disabled');
  });

  test('the seat that was freed can go to somebody else, and then Dana cannot have it back', async () => {
    const third = (await api('/users?tenantId=1')).body.data.find((u) => u.email === 'unsubscribed@acme.com');
    const spare = (await api('/dids?tenantId=1')).body.data.find((d) => d.destination_type === 'unrouted');
    const given = await api(`/people/${third.id}/service`, {
      method: 'POST',
      body: { extension: '1003', did_id: spare.id, plan_id: 1 },
    });
    assert.equal(given.status, 201, given.body.error);

    const back = await api(`/people/${dana}/subscription`, { method: 'POST', body: { plan_id: 1 } });
    assert.equal(back.status, 422, JSON.stringify(back.body));
    assert.match(back.body.error, /limit of 2 subscriptions/);
  });

  test('raising the limit lets the subscription back, and the line comes back with it', async () => {
    const raised = await apiAs(reseller, '/tenants/1', { method: 'PATCH', body: { max_subscriptions: 3 } });
    assert.equal(raised.status, 200, raised.body.error);

    const back = await api(`/people/${dana}/subscription`, { method: 'POST', body: { plan_id: 1 } });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(back.body.state, 'subscribed');

    const after = (await api(`/people/${dana}`)).body.data;
    assert.equal(after.plan.id, 1);
    assert.equal(after.line.status, 'active', 'the line did not come back into service');
    assert.equal(after.account.subscriptions_held, 3);

    // Changing the plan of somebody who holds one is not taking a seat, so
    // it is not refused at the limit.
    const changed = await api(`/people/${dana}/subscription`, { method: 'POST', body: { plan_id: 1 } });
    assert.equal(changed.status, 200, changed.body.error);
    assert.equal(changed.body.state, 'plan_changed');
  });

  test('blank is no limit', async () => {
    const cleared = await apiAs(reseller, '/tenants/1', { method: 'PATCH', body: { max_subscriptions: '' } });
    assert.equal(cleared.status, 200, cleared.body.error);
    assert.equal(cleared.body.data.max_subscriptions, null);
  });
});
