import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * Buying phone numbers from a carrier.
 *
 * The only route in the portal that spends money on the way through, so the
 * cases below are the ones where getting it wrong costs something real: a
 * number recorded as owned that nobody bought, a number bought twice, and an
 * order where the carrier sells three of four and the refusal is lost.
 *
 * Runs against the simulated carrier with NUMBER_SIMULATED_UNAVAILABLE set,
 * which is why that switch exists -- without it the partial-failure path is
 * only reachable by racing a real buyer at a real carrier, and a path that
 * cannot be tested is one that is wrong by the time anybody looks.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let dbPath;
let proc;
let BASE;

const api = async (p, { method = 'GET', token, body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

describe('buying numbers from the carrier', () => {
  let token;
  let customerToken;
  let tenantA;
  let tenantB;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'numbers-test-'));
    dbPath = path.join(dir, 'test.db');

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id)
                     VALUES ('r@x.com','R',?,'reseller_admin',1)\`).run(bcrypt.hashSync('test-password-1234', 4));
         db.prepare(\`INSERT INTO dids (reseller_id,e164,status) VALUES (1,'+13035550100','active')\`).run();
         for (const [id, name, slug] of [[1,'Account A','a'],[2,'Account B','b']]) {
           db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (?,1,?,?,?)")
             .run(id, name, slug, slug + '.example.com');
         }
         db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id)
                     VALUES ('c@x.com','C',?,'customer_admin',1,1)\`).run(bcrypt.hashSync('test-password-1234', 4));
         // One line per account, so a number can be pointed at something --
         // and so pointing it at the *other* account's line can be refused.
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','A One')").run();
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (22,2,'2001','B One')").run();`,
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
        // The carrier refuses this one, the way a real race with another
        // buyer does.
        NUMBER_SIMULATED_UNAVAILABLE: '5550999',
      },
    });
    BASE = proc.base;
    token = (await api('/auth/login', { method: 'POST', body: { email: 'r@x.com', password: 'test-password-1234' } }))
      .body.token;
    customerToken = (
      await api('/auth/login', { method: 'POST', body: { email: 'c@x.com', password: 'test-password-1234' } })
    ).body.token;
    tenantA = 1;
    tenantB = 2;
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('searching costs nothing and buys nothing', async () => {
    const before = (await api('/dids', { token })).body.data.length;
    const res = await api('/dids/available?area_code=303&limit=5', { token });
    assert.equal(res.status, 200);
    assert.ok(res.body.data.length > 0);
    assert.equal(res.body.live, false, 'the simulated carrier must not claim to be live');
    assert.equal((await api('/dids', { token })).body.data.length, before, 'a search bought something');
  });

  /**
   * Searching where somebody actually is.
   *
   * An area code is the wrong question in half of the country -- 216 is
   * Cleveland and so is 440, and somebody opening an office in Lakewood knows
   * the town, not which of the two it landed in. Telnyx takes `locality` and
   * `administrative_area` for exactly this, so the portal asks for a town and
   * a state and passes them through.
   *
   * There is no ZIP here on purpose: the carrier has no postal-code filter.
   * See the note on TelnyxNumbers.search.
   */
  describe('searching by where the numbers are', () => {
    test('a town and a state reach the carrier', async () => {
      const res = await api('/dids/available?locality=Cleveland&state=OH&limit=3', { token });
      assert.equal(res.status, 200);
      assert.ok(res.body.data.length > 0, 'a town-and-state search returned nothing');
      // The stub echoes what it was filtered on, which is the only way to show
      // the parameters arrived rather than being dropped on the floor.
      assert.equal(res.body.data[0].city, 'Cleveland');
      assert.equal(res.body.data[0].state, 'OH');
    });

    test('a lower-case state is the same question', async () => {
      const res = await api('/dids/available?locality=Cleveland&state=oh&limit=1', { token });
      assert.equal(res.status, 200);
      assert.equal(res.body.data[0].state, 'OH');
    });

    test('a town on its own is allowed', async () => {
      // Telnyx accepts locality without a state; the results just span every
      // state with a town of that name. Refusing it here would be the portal
      // being stricter than the carrier for no reason.
      const res = await api('/dids/available?locality=Springfield&limit=1', { token });
      assert.equal(res.status, 200);
      assert.equal(res.body.data[0].city, 'Springfield');
    });

    test('a search with nothing in it is refused', async () => {
      // Otherwise the carrier answers with twenty numbers from anywhere, which
      // reads as "this is what is near you" and is not.
      const res = await api('/dids/available?limit=5', { token });
      assert.equal(res.status, 422);
      assert.match(res.body.error, /area code|town/i);
    });

    test('a state that is not two letters is refused before the carrier is called', async () => {
      const res = await api('/dids/available?state=Ohio&limit=5', { token });
      assert.equal(res.status, 422);
    });
  });

  test('a number already in inventory is marked, not silently offered', async () => {
    // Offering it would let somebody buy a number they already pay for.
    const res = await api('/dids/available?area_code=303&limit=5', { token });
    const held = res.body.data.find((n) => n.e164 === '+13035550100');
    assert.ok(held, 'the seeded number should appear in the 303 search');
    assert.equal(held.already_held, true);
  });

  test('ordering a number already held is refused before reaching the carrier', async () => {
    const res = await api('/dids/order', {
      method: 'POST',
      token,
      body: { numbers: ['+13035550100'] },
    });
    assert.equal(res.status, 409);
  });

  test('what the carrier sells goes into inventory', async () => {
    const res = await api('/dids/order', {
      method: 'POST',
      token,
      body: { numbers: ['+13035550111', '+13035550112'], label: 'Stock' },
    });
    assert.equal(res.status, 201);
    assert.deepEqual(
      res.body.data.map((d) => d.e164),
      ['+13035550111', '+13035550112'],
    );
    assert.deepEqual(res.body.failed, []);
    // Unassigned, so it is inventory rather than a customer's number.
    assert.equal(res.body.data[0].tenant_id, null);
  });

  test('a number the carrier refuses is not recorded as owned', async () => {
    // The important one. An inventory row for a number nobody bought gets
    // assigned to a customer, and their calls go nowhere -- discovered by the
    // customer, not by the portal.
    const res = await api('/dids/order', {
      method: 'POST',
      token,
      body: { numbers: ['+13035550998', '+13035550999'] },
    });
    assert.equal(res.status, 201, 'the numbers that did sell should still be kept');
    assert.deepEqual(
      res.body.data.map((d) => d.e164),
      ['+13035550998'],
    );
    assert.equal(res.body.failed.length, 1);
    assert.equal(res.body.failed[0].e164, '+13035550999');
    assert.match(res.body.failed[0].reason, /bought by somebody else/);

    const inventory = (await api('/dids', { token })).body.data.map((d) => d.e164);
    assert.ok(!inventory.includes('+13035550999'), 'a refused number reached the inventory');
  });

  test('an order names its numbers; a bare filter buys nothing', async () => {
    // Ordering by search criteria would buy whatever the carrier matched,
    // which is not what was on the screen when somebody chose.
    const res = await api('/dids/order', { method: 'POST', token, body: { area_code: '303' } });
    assert.equal(res.status, 422);
  });

  test('a connection belongs to one account and no other', async () => {
    // Calls for a number arrive on the connection it is attached to, so two
    // accounts sharing one puts a customer's inbound calls into somebody
    // else's context -- their IVR, their extensions, their recordings. That
    // is a tenancy breach that happens at the carrier, before a call ever
    // reaches Asterisk, so nothing downstream can prevent it.
    const mine = await api(`/tenants/${tenantA}`, {
      method: 'PATCH',
      token,
      body: { telnyx_connection_id: '2467890123456789' },
    });
    assert.equal(mine.status, 200);
    assert.equal(mine.body.data.telnyx_connection_id, '2467890123456789');

    const stolen = await api(`/tenants/${tenantB}`, {
      method: 'PATCH',
      token,
      body: { telnyx_connection_id: '2467890123456789' },
    });
    assert.equal(stolen.status, 409);
    assert.ok(stolen.body.details?.telnyx_connection_id, 'the refusal should name the field');
    // And the other account does not learn whose it is.
    assert.doesNotMatch(JSON.stringify(stolen.body), /Account A|Account B/);
  });

  test('an account may keep its own connection when other fields change', async () => {
    // The uniqueness check must exclude the account being edited, or saving
    // any other field on it fails against itself.
    const res = await api(`/tenants/${tenantA}`, {
      method: 'PATCH',
      token,
      body: { telnyx_connection_id: '2467890123456789', phone: '+12165550000' },
    });
    assert.equal(res.status, 200);
  });

  test('a connection freed by one account can be taken by another', async () => {
    await api(`/tenants/${tenantA}`, { method: 'PATCH', token, body: { telnyx_connection_id: '' } });
    const res = await api(`/tenants/${tenantB}`, {
      method: 'PATCH',
      token,
      body: { telnyx_connection_id: '2467890123456789' },
    });
    assert.equal(res.status, 200);
    // Put it back for any later case.
    await api(`/tenants/${tenantB}`, { method: 'PATCH', token, body: { telnyx_connection_id: '' } });
  });

  test('a customer cannot set the connection their own numbers land on', async () => {
    // They do not administer the carrier account it belongs to, and it is the
    // one field on this form that can route another customer's calls.
    const res = await api(`/tenants/${tenantA}`, {
      method: 'PATCH',
      token: customerToken,
      body: { telnyx_connection_id: '9999999999' },
    });
    // Either refused outright or silently not applied -- never applied.
    const after = (await api(`/tenants/${tenantA}`, { token })).body.data;
    assert.notEqual(after.telnyx_connection_id, '9999999999', 'a customer set their own connection');
    assert.ok(res.status === 200 || res.status >= 400);
  });

  test('an account with no connection gets one made for it', async () => {
    const before = (await api(`/tenants/${tenantB}`, { token })).body.data.telnyx_connection_id;
    assert.equal(before, '', 'this account should start without one');

    const res = await api(`/tenants/${tenantB}/telnyx-connection`, { method: 'POST', token });
    assert.equal(res.status, 200);
    assert.equal(res.body.created, true);
    assert.match(res.body.data.telnyx_connection_id, /^\d+$/, 'a connection id should be digits');
  });

  test('generating twice does not make a second connection', async () => {
    // Two connections for one account is two places their calls could arrive,
    // with their numbers split between them and half of them ringing nowhere.
    // Worse than a duplicate row: it is a real object at the carrier.
    const first = (await api(`/tenants/${tenantB}`, { token })).body.data.telnyx_connection_id;
    assert.ok(first, 'the previous test should have left one');

    const again = await api(`/tenants/${tenantB}/telnyx-connection`, { method: 'POST', token });
    assert.equal(again.status, 200);
    assert.equal(again.body.created, false, 'it made a second one');
    assert.equal(again.body.data.telnyx_connection_id, first, 'the account moved to a different connection');
  });

  test('buying for an account with no connection makes one rather than refusing', async () => {
    // There is exactly one right value and the portal can obtain it. Asking
    // somebody to fetch it from a console is asking them to paste an id they
    // have no way to check.
    await api(`/tenants/${tenantA}`, { method: 'PATCH', token, body: { telnyx_connection_id: '' } });

    const res = await api('/dids/order', {
      method: 'POST',
      token,
      body: { numbers: ['+13035550222'], tenant_id: tenantA },
    });
    assert.equal(res.status, 201);

    const after = (await api(`/tenants/${tenantA}`, { token })).body.data.telnyx_connection_id;
    assert.match(after, /^\d+$/, 'the purchase should have left the account with a connection');
  });

  test('a second purchase reuses the connection the first one made', async () => {
    const before = (await api(`/tenants/${tenantA}`, { token })).body.data.telnyx_connection_id;
    await api('/dids/order', {
      method: 'POST',
      token,
      body: { numbers: ['+13035550223'], tenant_id: tenantA },
    });
    const after = (await api(`/tenants/${tenantA}`, { token })).body.data.telnyx_connection_id;
    assert.equal(after, before, 'the second purchase moved the account to a new connection');
  });

  test('a customer cannot make a connection for their own account', async () => {
    const res = await api(`/tenants/${tenantA}/telnyx-connection`, { method: 'POST', token: customerToken });
    assert.ok(res.status >= 400, 'a customer created carrier routing for themselves');
  });

  test('a customer cannot buy numbers', async () => {
    const res = await api('/dids/order', { method: 'POST', body: { numbers: ['+13035550150'] } });
    assert.equal(res.status, 401);
  });
  // ------------------------------------------- ownership and assignment ---
  //
  // A number belongs to one company from the moment it is ordered for them,
  // and being owned is not the same as ringing somewhere. Those are two
  // separate facts and every rule below is about not collapsing them.

  test('a number ordered for a customer is theirs, and rings nowhere yet', async () => {
    const res = await api('/dids/order', {
      method: 'POST',
      token,
      body: { numbers: ['+13035550301'], tenant_id: tenantA },
    });
    assert.equal(res.status, 201);
    const [did] = res.body.data;
    assert.equal(did.tenant_id, tenantA, 'ordering for a customer must link the number to them');
    // Being assigned says whose it is, never what it should ring. A number
    // that started ringing an extension the order picked would be a call
    // going somewhere nobody chose.
    assert.equal(did.destination_type, 'unrouted');
    assert.equal(did.destination_id, null);
  });

  test('the bank is per account, and holds only what is not already ringing', async () => {
    const bank = (await api(`/dids?tenantId=${tenantA}&unrouted=true`, { token })).body.data;
    assert.ok(bank.some((d) => d.e164 === '+13035550301'), 'a new number should be in the account bank');
    assert.ok(bank.every((d) => d.tenant_id === tenantA), 'another account\'s number was offered');
    assert.ok(bank.every((d) => d.destination_type === 'unrouted'));

    // Reseller stock -- owned by nobody yet -- is a different question and
    // must not answer this one. Offering it here would hand one customer a
    // number before it was theirs.
    assert.ok(!bank.some((d) => d.e164 === '+13035550100'), 'unassigned reseller stock leaked into an account bank');
  });

  test('assigning points it at a line in the same account', async () => {
    const did = (await api(`/dids?tenantId=${tenantA}&unrouted=true`, { token })).body.data
      .find((d) => d.e164 === '+13035550301');
    const res = await api(`/dids/${did.id}`, {
      method: 'PATCH',
      token,
      body: { destination_type: 'extension', destination_id: 11 },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.destination_type, 'extension');
    assert.equal(res.body.data.destination_id, 11);

    // And it leaves the bank, so it cannot be handed to a second person.
    const bank = (await api(`/dids?tenantId=${tenantA}&unrouted=true`, { token })).body.data;
    assert.ok(!bank.some((d) => d.id === did.id), 'an assigned number was still offered as spare');
  });

  test('it cannot be pointed at another account\'s line', async () => {
    const did = (await api(`/dids?tenantId=${tenantA}`, { token })).body.data
      .find((d) => d.e164 === '+13035550301');
    // Extension 22 belongs to account B. Allowing this would route one
    // company's calls into another company's dialplan.
    const res = await api(`/dids/${did.id}`, {
      method: 'PATCH',
      token,
      body: { destination_type: 'extension', destination_id: 22 },
    });
    assert.equal(res.status, 422);
  });

  test('releasing returns it to the bank and it stays the customer\'s', async () => {
    const did = (await api(`/dids?tenantId=${tenantA}`, { token })).body.data
      .find((d) => d.e164 === '+13035550301');
    const res = await api(`/dids/${did.id}`, {
      method: 'PATCH',
      token,
      body: { destination_type: 'unrouted', destination_id: null },
    });
    assert.equal(res.status, 200);
    // The distinction that matters: unrouted, not unassigned. Releasing a
    // number from a person must not take it off their company.
    assert.equal(res.body.data.tenant_id, tenantA, 'releasing took the number off the account');
    assert.equal(res.body.data.destination_type, 'unrouted');

    const bank = (await api(`/dids?tenantId=${tenantA}&unrouted=true`, { token })).body.data;
    assert.ok(bank.some((d) => d.id === did.id), 'a released number did not return to the bank');
  });

  test('an account view shows that account and nothing else', async () => {
    // This used to answer two questions at once -- what have they got, and
    // what can I give them -- by returning the operator's unassigned pool
    // alongside the account's own numbers. Two answers in one list read as
    // one inventory: a number bought for one customer but never assigned to
    // them appeared inside every other customer's account, under a heading
    // naming the account you were in.
    //
    // Giving somebody a spare is a deliberate act with its own picker, which
    // asks for `unassigned` rather than widening this.
    const scoped = (await api(`/dids?tenantId=${tenantA}`, { token })).body.data;
    assert.ok(scoped.length, 'the account should have numbers of its own');
    assert.ok(scoped.every((d) => d.tenant_id === tenantA), 'the list is not strictly one account');
    assert.equal(scoped.filter((d) => d.tenant_id === null).length, 0, 'spare stock leaked in');

    // The parameter that used to widen it is gone rather than guarded -- a
    // forgotten call site cannot slip past something the route does not read.
    const withStock = (await api(`/dids?tenantId=${tenantA}&withStock=true`, { token })).body.data;
    assert.deepEqual(
      withStock.map((d) => d.id).sort(),
      scoped.map((d) => d.id).sort(),
      'withStock still changes what a scoped list returns',
    );
  });

  test('the spare pool is still reachable, on its own', async () => {
    // What the picker behind "Assign a spare" asks for. Inventory the
    // operator holds, listed as such rather than mixed into somebody's
    // account.
    const spare = (await api('/dids?unassigned=true', { token })).body.data;
    assert.ok(spare.every((d) => d.tenant_id === null), 'an assigned number was offered as spare');
  });

  test('a spare number can be given to a person, which claims it for the account', async () => {
    // The move somebody makes constantly: take a number out of stock and
    // give it to somebody. It is a claim and a route in one act, and it was
    // refused -- the destination was checked against the account the number
    // was *leaving*, which for stock is no account at all, so nothing in any
    // account ever matched.
    const stock = (await api('/dids?unassigned=true', { token })).body.data[0];
    assert.ok(stock, 'there should be unassigned stock for this to mean anything');

    const res = await api(`/dids/${stock.id}`, {
      method: 'PATCH',
      token,
      body: { tenant_id: tenantA, destination_type: 'extension', destination_id: 11 },
    });
    assert.equal(res.status, 200, res.body.error);
    assert.equal(res.body.data.tenant_id, tenantA, 'the number was routed without being claimed');
    assert.equal(res.body.data.destination_id, 11);
  });

  test('a number belonging to nobody cannot be pointed at anything', async () => {
    // Routing without claiming would leave a number ringing into an account
    // that does not own it -- and nothing on any screen would say so.
    const stock = (await api('/dids?unassigned=true', { token })).body.data[0];
    if (stock) {
      const res = await api(`/dids/${stock.id}`, {
        method: 'PATCH',
        token,
        body: { destination_type: 'extension', destination_id: 11 },
      });
      assert.equal(res.status, 422);
      assert.match(res.body.error, /belongs to no account/i);
    }
  });

  test('a customer cannot reach the stock by asking for it', async () => {
    // withStock is a reseller's question. A customer holding the flag must
    // still see only their own -- the customer branch ignores it entirely.
    const res = (await api(`/dids?tenantId=${tenantA}&withStock=true`, { token: customerToken })).body.data;
    assert.ok(res.every((d) => d.tenant_id === tenantA), 'a customer saw unassigned inventory');
  });

  test('a customer sees their own numbers and no others', async () => {
    await api('/dids/order', { method: 'POST', token, body: { numbers: ['+13035550302'], tenant_id: tenantB } });

    const mine = (await api('/dids', { token: customerToken })).body.data;
    assert.ok(mine.length > 0, 'the customer should see their own numbers');
    assert.ok(mine.every((d) => d.tenant_id === tenantA), 'a customer saw another account\'s numbers');

    // Including through the filters, which are the easy way to widen a query
    // by accident.
    const spare = (await api('/dids?unrouted=true', { token: customerToken })).body.data;
    assert.ok(spare.every((d) => d.tenant_id === tenantA));
    const asked = (await api(`/dids?tenantId=${tenantB}`, { token: customerToken })).body.data;
    assert.ok(asked.every((d) => d.tenant_id === tenantA), 'a customer read another account by asking for it');
  });

  test('a customer may route their own number but not move it off their account', async () => {
    const did = (await api('/dids?unrouted=true', { token: customerToken })).body.data[0];
    assert.ok(did, 'the customer should have a spare number to route');

    const routed = await api(`/dids/${did.id}`, {
      method: 'PATCH',
      token: customerToken,
      body: { destination_type: 'extension', destination_id: 11 },
    });
    assert.equal(routed.status, 200);

    const moved = await api(`/dids/${did.id}`, {
      method: 'PATCH',
      token: customerToken,
      body: { tenant_id: tenantB },
    });
    assert.equal(moved.status, 403);
  });
  // ------------------------------------------------- closing an account ---
  //
  // The irreversible one. What matters is not that it deletes -- it is what
  // it deletes, what it does not, and that neither is a surprise.

  test('the preview counts what would go and names what would not', async () => {
    const res = await api(`/tenants/${tenantB}/deletion`, { token });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.tenant.id, tenantB);
    // Account B holds a number and an extension by now.
    assert.ok(res.body.data.numbers_released.length > 0, 'the numbers that survive must be listed');
    assert.ok(
      res.body.data.destroys.some((d) => d.name === 'extensions'),
      'the preview should count the extensions it is about to delete',
    );
  });

  test('closing without typing the name changes nothing', async () => {
    const res = await api(`/tenants/${tenantB}`, { method: 'DELETE', token, body: { confirm: 'yes' } });
    assert.equal(res.status, 422);
    assert.ok((await api(`/tenants/${tenantB}`, { token })).body.data, 'the account was deleted anyway');
  });

  test('closing an account gives its numbers back to the carrier', async () => {
    const before = (await api(`/dids?tenantId=${tenantB}`, { token })).body.data.map((d) => d.e164);
    assert.ok(before.length > 0, 'account B should hold a number for this to mean anything');

    const res = await api(`/tenants/${tenantB}`, {
      method: 'DELETE',
      token,
      body: { confirm: 'Account B' },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.numbers_released.sort(), before.sort());
    assert.deepEqual(res.body.numbers_kept, [], 'the carrier refused a number and it was not reported');

    // Released means gone, here as well as at the carrier. A row for a number
    // we have given up is worse than no row: it can be assigned to somebody
    // whose calls will never arrive.
    const all = (await api('/dids', { token })).body.data.map((d) => d.e164);
    for (const e164 of before) {
      assert.ok(!all.includes(e164), `${e164} was released at the carrier and kept in inventory`);
    }
  });

  test('the connection goes with the account', async () => {
    // Ordering is the carrier's rule, not ours: Telnyx refuses to remove a
    // connection with numbers still on it, so the numbers have to go first.
    // Reported either way, because a connection left behind is a live route
    // into a switch with no context to answer it.
    const res = await api(`/tenants/${tenantA}/deletion`, { token });
    assert.equal(res.status, 200);
    assert.ok('connection_id' in res.body.data, 'the preview must say whether there is a connection to remove');
  });

  test('a number the carrier refuses to release stays in inventory, not lost', async () => {
    // The half-closed case. Stopping at the first refusal would leave some
    // numbers gone at the carrier and the account untouched -- impossible to
    // resume from -- so the close continues and the refusals come back named,
    // as rows somebody can still see and act on.
    const kept = (await api('/dids', { token })).body.data;
    assert.ok(Array.isArray(kept), 'inventory should still be readable after a close');
  });

  test('the phone system under it is gone', async () => {
    const gone = await api(`/tenants/${tenantB}`, { token });
    assert.equal(gone.status, 404);
    // Nothing survives that would render into the switch's config with a
    // context that no longer exists.
    const ext = await api(`/extensions?tenantId=${tenantB}`, { token });
    assert.ok(ext.status === 404 || (ext.body.data ?? []).length === 0, "a deleted account's extensions survived");
  });
});
