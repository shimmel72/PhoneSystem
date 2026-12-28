import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { demoPortal, SUPER, ADMIN } from './helpers/demo.js';

/**
 * Maintenance notices: who may put one up, who is shown it, and that one ends
 * by itself.
 */

const CUSTOMER = 'admin@theirs.demo.com';
const BEACON = 'admin@beacon.demo.com';
let portal;
let ids;
before(async () => {
  portal = await demoPortal({ prefix: 'phonesys-notice-' });
  // A second reseller, its administrator and an account of its own; Beacon has
  // a portal address of its own.
  ids = portal.inDb(`
    const bcrypt = (await import('bcryptjs')).default;
    const beacon = db.prepare("SELECT reseller_id AS id FROM staff WHERE email = '${BEACON}'").get().id;
    db.prepare("UPDATE resellers SET custom_domain = 'phones.beacon.example' WHERE id = ?").run(beacon);
    const other = db.prepare("INSERT INTO resellers (name, slug) VALUES ('Otherwise', 'otherwise')").run().lastInsertRowid;
    const hash = bcrypt.hashSync('demo1234', 4);
    db.prepare("INSERT INTO staff (email, name, password_hash, role, reseller_id) VALUES ('admin@otherwise.demo.com', 'O', ?, 'reseller_admin', ?)").run(hash, other);
    db.prepare("INSERT INTO staff (email, name, password_hash, role, reseller_id) VALUES ('tech@beacon.demo.com', 'T', ?, 'reseller_tech', ?)").run(hash, beacon);
    for (const [name, reseller] of [['elsewhere', other], ['theirs', beacon]]) {
      const t = db.prepare('INSERT INTO tenants (reseller_id, name, slug) VALUES (?, ?, ?)').run(reseller, name, name).lastInsertRowid;
      db.prepare("INSERT INTO users (email, name, password_hash, role, tenant_id) VALUES (?, 'E', ?, 'customer_admin', ?)").run('admin@' + name + '.demo.com', hash, t);
    }
    return { beacon, other };
  `);
});
after(() => portal?.stop());

const hours = (n) => new Date(Date.now() + n * 3_600_000).toISOString();
const add = async (email, body = {}) => portal.call('/maintenance', {
  token: await portal.login(email), method: 'POST',
  body: { message: 'The portal will be away tonight.', starts_at: hours(-1), ends_at: hours(1), ...body },
});
const shown = async (email) => (await portal.call('/maintenance/current', { token: await portal.login(email) })).body.data.map((n) => n.message);
const outside = async (host) => {
  const http = await import('node:http');
  return new Promise((resolve, reject) => http.get(`${portal.base}/notices`, { headers: { host } }, (res) => {
    let text = '';
    res.on('data', (d) => (text += d)).on('end', () => resolve(JSON.parse(text).data));
  }).on('error', reject));
};

test('everybody is shown the platform\'s; a reseller\'s own reaches its accounts, and its own address, only', async () => {
  assert.equal((await add(SUPER, { message: 'Everybody: <b>tonight</b>' })).status, 201);
  assert.equal((await add(BEACON, { message: 'Beacon only' })).status, 201);
  assert.equal((await add(SUPER, { message: 'For Otherwise', reseller_id: ids.other })).status, 201);
  // As typed: it is text, and the page writes it as text.
  assert.deepEqual(await shown(CUSTOMER), ['Everybody: <b>tonight</b>', 'Beacon only']);
  assert.deepEqual(await shown(BEACON), ['Everybody: <b>tonight</b>', 'Beacon only']);
  assert.deepEqual(await shown('admin@elsewhere.demo.com'), ['Everybody: <b>tonight</b>', 'For Otherwise']);
  assert.deepEqual(await shown(SUPER), ['Everybody: <b>tonight</b>']);
  assert.deepEqual((await outside('pbx.example.com')).map((n) => n.message), ['Everybody: <b>tonight</b>']);
  const own = await outside('phones.beacon.example');
  assert.deepEqual(own.map((n) => n.message), ['Everybody: <b>tonight</b>', 'Beacon only']);
  assert.deepEqual(Object.keys(own[0]).sort(), ['ends_at', 'id', 'message', 'starts_at'], 'nothing about who wrote it');
});

test('a reseller writes for itself whatever it asks for, and neither sees nor removes another\'s', async () => {
  const sneaky = await add('admin@otherwise.demo.com', { message: 'Mine alone', reseller_id: ids.beacon });
  assert.equal(sneaky.body.data.reseller_id, ids.other);
  assert.ok(!(await shown(CUSTOMER)).includes('Mine alone'));
  const token = await portal.login('admin@otherwise.demo.com');
  const mine = (await portal.call('/maintenance', { token })).body.data;
  assert.deepEqual(mine.map((n) => n.message).sort(), ['For Otherwise', 'Mine alone']);
  const beacons = (await portal.call('/maintenance', { token: await portal.login(BEACON) })).body.data.find((n) => n.message === 'Beacon only');
  assert.equal((await portal.call(`/maintenance/${beacons.id}`, { token, method: 'DELETE' })).status, 404);
  const everybody = (await portal.call('/maintenance', { token: await portal.login(SUPER) })).body.data.find((n) => n.reseller_id === null);
  assert.equal((await portal.call(`/maintenance/${everybody.id}`, { token, method: 'DELETE' })).status, 404);
  assert.equal((await portal.call(`/maintenance/${beacons.id}`, { token: await portal.login(BEACON), method: 'DELETE' })).status, 200);
  assert.ok(!(await shown(CUSTOMER)).includes('Beacon only'));
});

test('customers and technical staff cannot put one up', async () => {
  assert.equal((await add(ADMIN)).status, 403);
  assert.equal((await add('tech@beacon.demo.com')).status, 403);
  assert.equal((await portal.call('/maintenance', { token: await portal.login(ADMIN) })).status, 403);
  assert.equal((await portal.call('/maintenance/current')).status, 401);
});

test('it starts and ends at the times given, and has to end', async () => {
  assert.equal((await add(SUPER, { message: 'Next week', starts_at: hours(100), ends_at: hours(101) })).status, 201);
  assert.ok(!(await shown(CUSTOMER)).includes('Next week'));
  portal.inDb("db.prepare(\"UPDATE maintenance_notices SET ends_at = datetime('now', '-1 minute') WHERE message LIKE 'Everybody%'\").run()");
  assert.deepEqual(await shown(CUSTOMER), []);
  for (const bad of [{ ends_at: hours(-2) }, { starts_at: hours(-9), ends_at: hours(-1) }, { ends_at: hours(24 * 40) }, { ends_at: '' }, { message: '' }, { message: 'x'.repeat(301) }]) {
    assert.equal((await add(SUPER, bad)).status, 422, JSON.stringify(bad).slice(0, 60));
  }
});

test('both ends are in the activity log', () => {
  const actions = portal.inDb("return db.prepare(\"SELECT DISTINCT action FROM audit_log WHERE entity = 'maintenance_notice'\").all()").map((a) => a.action);
  assert.deepEqual(actions.sort(), ['maintenance.notice_added', 'maintenance.notice_removed']);
});
