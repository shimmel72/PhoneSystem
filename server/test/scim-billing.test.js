import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { demoPortal } from './helpers/demo.js';

/**
 * What a staff directory may add to a bill: nothing, unless an administrator
 * chose phone service for the people it adds, with the plan, the price they
 * agreed to and the most seats it may start. Every other case waits.
 *
 * Stand-ins only. The tokens are made here, and the "numbers" are rows on the
 * account: nothing is ordered from a carrier.
 */

let portal;
let spool;
let acme;
let sunrise;

before(async () => {
  spool = fs.mkdtempSync(path.join(os.tmpdir(), 'scimbill-vm-'));
  portal = await demoPortal({ prefix: 'scimbill-', env: { VOICEMAIL_DIR: spool, PUBLIC_BASE_URL: 'https://portal.example.com', SCIM_RATE_LIMIT: '100000' } });
  acme = setUp(1);
  sunrise = setUp(2);
});
after(() => {
  portal?.stop();
  fs.rmSync(spool, { recursive: true, force: true });
});

function setUp(tenant) {
  return portal.inDb(`
    const d = await import('./src/services/directory.js');
    db.prepare('INSERT OR REPLACE INTO scim_settings (tenant_id, enabled) VALUES (?, 1)').run(${tenant});
    return d.createToken({ tenantId: ${tenant}, name: 'Entra', by: 'test' }).token;`);
}

async function scim(token, p, { method = 'GET', body } = {}) {
  const res = await fetch(`${portal.origin}/scim/v2${p}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/scim+json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, body: json, text };
}

const make = (token, email, extra = {}) =>
  scim(token, '/Users', { method: 'POST', body: { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: email, active: true, emails: [{ type: 'work', primary: true, value: email }], displayName: email.split('@')[0], ...extra } });
const off = (token, id, active = false) => scim(token, `/Users/${id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', path: 'active', value: active }] } });

const seats = (t = 1) => portal.inDb(`return db.prepare('SELECT user_id, change FROM seat_events WHERE tenant_id = ${t} ORDER BY id').all()`);
const user = (email) => portal.inDb(`return db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(${JSON.stringify(email)})`);
const waiting = (email) => portal.inDb(`return db.prepare('SELECT p.pending FROM scim_people p JOIN users u ON u.id = p.user_id WHERE lower(u.email) = lower(?) ORDER BY p.id DESC').get(${JSON.stringify(email)})?.pending`);
const lineOf = (email) => portal.inDb(`return db.prepare('SELECT e.number, e.status, (SELECT e164 FROM dids WHERE destination_type = \\'extension\\' AND destination_id = e.id) AS did FROM extensions e JOIN users u ON u.id = e.user_id WHERE lower(u.email) = lower(?)').get(${JSON.stringify(email)})`);
const numbers = () => portal.inDb("return db.prepare('SELECT id, tenant_id, e164, destination_type, destination_id FROM dids ORDER BY id').all()");
// What the next invoice would bill: the seats and the numbers (services/billing.js).
const preview = async () => ({ body: portal.inDb("const b = await import('./src/services/billing.js'); return { seats: b.subscriptions(1), numbers: b.numberLines(1) }") });

describe('a login only, which is what the directory gives unless told otherwise', () => {
  test('adds nobody to a bill: no plan, no seat, no line, no number, and the invoice preview is the same', async () => {
    const before = { seats: seats(), numbers: numbers(), preview: (await preview()).body };
    const res = await make(acme, 'login.only@acme.example');
    assert.equal(res.status, 201, res.text);
    const u = user('login.only@acme.example');
    assert.equal(u.plan_id, null);
    assert.equal(lineOf('login.only@acme.example'), null);
    assert.deepEqual(seats(), before.seats);
    assert.deepEqual(numbers(), before.numbers);
    assert.deepEqual((await preview()).body, before.preview);
    assert.equal(waiting('login.only@acme.example'), '');
  });
});

describe('phone service, inside the limits an administrator set', () => {
  let spare;
  before(() => {
    // Three spare numbers on the account, one of which is what its calls
    // show: that one must never be handed to a new starter. And some in the
    // reseller's stock, which the directory must never take.
    spare = portal.inDb(`
      const add = (e164, tenant) => db.prepare("INSERT INTO dids (reseller_id, tenant_id, e164, destination_type, status) VALUES (1, ?, ?, 'unrouted', 'active')").run(tenant, e164).lastInsertRowid;
      add('+12125550901', 1); add('+12125550902', 1); add('+12125550903', 1); add('+12125550999', null);
      db.prepare("UPDATE tenants SET default_outbound_cid = '+12125550901' WHERE id = 1").run();
      db.prepare("UPDATE scim_settings SET auto_service = 1, service_plan_id = 2, service_price_cents = 2995, service_max_seats = 2, ext_from = '3000', ext_to = '3009', service_allowed_by = 'admin@acme.demo.com' WHERE tenant_id = 1").run();
      return db.prepare('SELECT * FROM dids WHERE e164 LIKE ?').all('+1212555090%');`);
  });

  test('the first two are given a line, a mailbox, a spare number and the plan; the shown number is never one of them', async () => {
    const start = seats().length;
    for (const email of ['first@acme.example', 'second@acme.example']) {
      const res = await make(acme, email);
      assert.equal(res.status, 201, res.text);
      const u = user(email);
      assert.equal(u.plan_id, 2, email);
      const line = lineOf(email);
      assert.match(line.number, /^300\d$/);
      assert.ok(['+12125550902', '+12125550903'].includes(line.did), line.did);
    }
    assert.equal(seats().length, start + 2);
    assert.ok(portal.inDb("return db.prepare(\"SELECT count(*) n FROM voicemail_boxes b JOIN extensions e ON e.id = b.extension_id WHERE e.number IN ('3000', '3001')\").get().n") >= 2);
    // No desk phone was made: its 911 address is asked for where a phone is added.
    assert.equal(portal.inDb("return db.prepare(\"SELECT count(*) n FROM devices d JOIN extensions e ON e.id = d.extension_id WHERE e.number IN ('3000', '3001')\").get().n"), 0);
  });

  test('the third waits: the limit of seats is used', async () => {
    const start = seats().length;
    await make(acme, 'third@acme.example');
    assert.equal(user('third@acme.example').plan_id, null);
    assert.equal(waiting('third@acme.example'), 'service_limit');
    assert.equal(seats().length, start);
  });

  test('with room but no spare number, it waits rather than ordering one, or taking the reseller’s', async () => {
    portal.inDb("db.prepare('UPDATE scim_settings SET service_max_seats = 10 WHERE tenant_id = 1').run()");
    const before = numbers();
    await make(acme, 'fourth@acme.example');
    assert.equal(waiting('fourth@acme.example'), 'no_number');
    assert.equal(user('fourth@acme.example').plan_id, null);
    assert.deepEqual(numbers(), before);
    assert.equal(numbers().find((d) => d.e164 === '+12125550999').tenant_id, null);
    assert.equal(numbers().find((d) => d.e164 === '+12125550901').destination_type, 'unrouted');
  });

  test('a plan whose price went up waits for the administrator to agree', async () => {
    portal.inDb("db.prepare(\"INSERT INTO dids (reseller_id, tenant_id, e164, destination_type, status) VALUES (1, 1, '+12125550904', 'unrouted', 'active')\").run(); db.prepare('UPDATE plans SET monthly_price_cents = 3200 WHERE id = 2').run()");
    const start = seats().length;
    await make(acme, 'fifth@acme.example');
    assert.equal(waiting('fifth@acme.example'), 'price_changed');
    assert.equal(seats().length, start);
    portal.inDb("db.prepare('UPDATE plans SET monthly_price_cents = 2995 WHERE id = 2').run()");
  });

  test('the account’s own limit of subscriptions is kept', async () => {
    portal.inDb("db.prepare('UPDATE tenants SET max_subscriptions = (SELECT count(*) FROM users WHERE tenant_id = 1 AND plan_id IS NOT NULL) WHERE id = 1').run()");
    await make(acme, 'sixth@acme.example');
    assert.equal(waiting('sixth@acme.example'), 'account_limit');
    assert.equal(user('sixth@acme.example').plan_id, null);
    portal.inDb("db.prepare('UPDATE tenants SET max_subscriptions = NULL WHERE id = 1').run()");
  });

  test('a group that gives service decides, once there is one, and membership arriving later is enough', async () => {
    const g = await scim(acme, '/Groups', { method: 'POST', body: { displayName: 'Phones' } });
    portal.inDb(`db.prepare('UPDATE scim_groups SET gives_service = 1 WHERE public_id = ?').run(${JSON.stringify(g.body.id)})`);
    const made = await make(acme, 'seventh@acme.example');
    assert.equal(user('seventh@acme.example').plan_id, null);
    assert.equal(waiting('seventh@acme.example'), '', 'outside the group, a login only');
    const add = await scim(acme, `/Groups/${g.body.id}`, { method: 'PATCH', body: { Operations: [{ op: 'add', path: 'members', value: [{ value: made.body.id }] }] } });
    assert.equal(add.status, 204, add.text);
    assert.equal(user('seventh@acme.example').plan_id, 2);
    assert.match(lineOf('seventh@acme.example').number, /^300\d$/);
    portal.inDb("db.prepare('DELETE FROM scim_groups WHERE tenant_id = 1').run()");
  });
});

describe('leaving and coming back', () => {
  test('switched off: the seat stops and is remembered; back without room: billed for nothing until somebody says', async () => {
    const id = (await scim(acme, `/Users?filter=${encodeURIComponent('userName eq "first@acme.example"')}`)).body.Resources[0].id;
    const uid = user('first@acme.example').id;
    const mine = () => seats().filter((s) => s.user_id === uid).map((s) => s.change);
    const before = mine();
    assert.equal((await off(acme, id)).status, 200);
    assert.equal(user('first@acme.example').plan_id, null);
    assert.equal(lineOf('first@acme.example').status, 'disabled');
    assert.equal(mine().length, before.length + 1);
    // The administrator switches directory service off: coming back costs
    // money, so the seat waits for them.
    portal.inDb("db.prepare('UPDATE scim_settings SET auto_service = 0 WHERE tenant_id = 1').run()");
    assert.equal((await off(acme, id, true)).status, 200);
    const u = user('first@acme.example');
    assert.equal(u.status, 'active');
    assert.equal(u.plan_id, null);
    assert.equal(waiting('first@acme.example'), 'back');
    assert.equal(lineOf('first@acme.example').status, 'disabled');
    assert.equal(mine().length, before.length + 1, 'coming back was billed');
  });

  test('back with room: the same line and number and the same plan, billed again', async () => {
    const was = lineOf('second@acme.example');
    const id = (await scim(acme, `/Users?filter=${encodeURIComponent('userName eq "second@acme.example"')}`)).body.Resources[0].id;
    await off(acme, id);
    portal.inDb("db.prepare('UPDATE scim_settings SET auto_service = 1 WHERE tenant_id = 1').run()");
    await off(acme, id, true);
    assert.equal(user('second@acme.example').plan_id, 2);
    assert.deepEqual(lineOf('second@acme.example'), was);
    assert.equal(waiting('second@acme.example'), '');
  });

  test('an account without directory service gives nothing on either side', async () => {
    const before = seats(2);
    const res = await make(sunrise, 'nobody.billed@sunrise.example');
    assert.equal(res.status, 201);
    const id = res.body.id;
    await off(sunrise, id);
    await off(sunrise, id, true);
    assert.deepEqual(seats(2), before);
  });
});
