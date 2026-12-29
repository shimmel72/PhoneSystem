import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { finished } from './helpers/connect-finish.js';
import { demoPortal, ADMIN, SUPER, USER } from './helpers/demo.js';
import { hubspotStandIn } from './helpers/hubspot-stand-in.js';

/**
 * Connecting HubSpot over the portal's own address, as each kind of login.
 *
 * What has to hold beyond what connectors.test.js shows for every service. It
 * is offered only when the owner has set it up. One HubSpot account at a time,
 * and the same one again is the same connection. Who is whom is for the
 * account's own administrator, and only for people of that account. And none of
 * the keys is in an answer, the activity log or the server's log.
 */

const hub = await hubspotStandIn();
const AT = 'https://portal.example.com';
let portal;
const as = {};
const ID = {};
const call = (who, method, url, body) => portal.call(url, { token: as[who], method, body });
const inDb = (sql, ...args) => portal.inDb(`const s = db.prepare(${JSON.stringify(sql)}); const a = ${JSON.stringify(args)}; return s.reader ? s.all(...a) : s.run(...a);`);

before(async () => {
  portal = await demoPortal({ prefix: 'connector-hubspot-', env: { ...hub.env, PUBLIC_BASE_URL: AT, LOGIN_ACCOUNT_RATE_LIMIT: '100', AUTH_RATE_LIMIT: '500', WEB_DIST_DIR: '/nonexistent' } });
  Object.assign(ID, portal.inDb(`
    const acme = db.prepare("SELECT * FROM users WHERE email = '${ADMIN}'").get();
    const boss = db.prepare("SELECT * FROM users WHERE role = 'customer_admin' AND status = 'active' AND tenant_id != ? ORDER BY id").get(acme.tenant_id);
    // Somebody on the staff with the same number as the account's administrator.
    const staff = db.prepare("SELECT * FROM staff WHERE role = 'super_admin'").get();
    const cols = Object.keys(staff).filter((k) => !['id', 'email', 'role'].includes(k));
    db.prepare('UPDATE staff SET id = id + 1000 WHERE id = ? AND id != ?').run(acme.id, staff.id);
    if (staff.id !== acme.id) db.prepare('INSERT INTO staff (id, email, role, ' + cols.join(',') + ') SELECT ?, ?, ?, ' + cols.join(',') + ' FROM staff WHERE id = ?').run(acme.id, 'same-id@platform.demo.com', 'support', staff.id);
    return { acme: acme.tenant_id, admin: acme.id, other: boss.tenant_id, bossId: boss.id, boss: boss.email, sameId: staff.id !== acme.id, reseller: db.prepare("SELECT email FROM staff WHERE role = 'reseller_admin' ORDER BY id").get()?.email };`));
  for (const [name, email] of [['super', SUPER], ['admin', ADMIN], ['user', USER], ['boss', ID.boss], ['reseller', ID.reseller], ...(ID.sameId ? [['support', 'same-id@platform.demo.com']] : [])]) as[name] = await portal.login(email);
});
after(() => {
  portal.stop();
  hub.close();
});
beforeEach(() => {
  inDb('DELETE FROM connections');
  Object.assign(hub, { hub: 4401, domain: 'acme.example', owners: [{ id: '901', email: ADMIN.toUpperCase(), firstName: 'Ada', lastName: 'Min' }, { id: '902', email: 'x@y.example', firstName: 'Xen' }, { id: '903', email: 'left@y.example', archived: true }] });
  hub.next.length = 0;
});

/** The way there and back, as a browser goes it. */
async function walk(who = 'admin') {
  const started = await call(who, 'POST', '/connectors/hubspot/start');
  assert.equal(started.status, 200, started.text);
  const hop = (address, headers = {}) => fetch(address.replace(AT, portal.origin), { redirect: 'manual', headers });
  const first = await hop(started.body.data.url);
  const back = (await hop(first.headers.get('location'))).headers.get('location');
  const last = (await hop(back, { cookie: first.headers.get('set-cookie').split(';')[0] })).headers.get('location');
  return finished(last, (url, body) => call(who, 'POST', url, body), started.body.data.window_secret);
}
/** Whoever looks after the account names it; the account's own people cannot name another. */
const named = (who) => (['super', 'reseller', 'support'].includes(who) ? `?tenantId=${ID.acme}` : '');
const list = async (who = 'admin') => (await call(who, 'GET', '/connectors')).body.data;
const on = (enabled) => call('super', 'PUT', '/platform/connectors/hubspot', { enabled, client_id: hub.clientId, client_secret: hub.clientSecret });

test('nobody hears of it until the owner has set it up, and only a super administrator can', async () => {
  assert.deepEqual((await list()).services, []);
  assert.equal((await call('admin', 'POST', '/connectors/hubspot/start')).status, 404);
  const body = { enabled: true, client_id: hub.clientId, client_secret: hub.clientSecret };
  for (const who of ['admin', 'user', 'reseller', ...(ID.sameId ? ['support'] : [])]) assert.equal((await call(who, 'PUT', '/platform/connectors/hubspot', body)).status, 403, who);
  const saved = await on(true);
  assert.equal(saved.body.data.offered, true);
  assert.ok(!saved.text.includes(hub.clientSecret));
  assert.deepEqual((await list()).services, [{ id: 'hubspot', name: 'HubSpot', max: 1, by_approval: true, by_address: false, crm: true }]);
});

test('there and back, with the least that is needed, and nothing pasted', async () => {
  assert.equal(await walk(), `${AT}/settings?tab=integrations&connected=hubspot`);
  assert.equal(hub.asked.scope, 'oauth crm.objects.contacts.read crm.objects.contacts.write crm.objects.owners.read');
  assert.equal(hub.asked.redirect_uri, `${AT}/api/connectors/callback`);
  const [c] = (await list()).connections;
  assert.deepEqual([c.service, c.name, c.status, c.events, c.crm], ['HubSpot', 'acme.example', 'ok', ['answered', 'outbound', 'missed', 'voicemail'], { unknown: 'skip', recording_link: false, words: false }]);
  assert.ok(!('credential' in c));
  assert.equal((await call('admin', 'POST', `/connectors/${c.id}/test`)).body.data.status, 'done');
  assert.equal((await call('admin', 'POST', '/connectors/hubspot/address', { name: 'x', webhook_secret: 'https://hooks.slack.com/services/T0001/B0001/abcdefgh' })).status, 404);
  // The same one again, and another one.
  await walk();
  assert.equal((await list()).connections.length, 1);
  // The approval that was for nothing is given back, unless another account here lives by it.
  const givenBack = async () => {
    await new Promise((r) => setTimeout(r, 200));
    return hub.got.filter((g) => g.method === 'DELETE').length;
  };
  assert.equal(await givenBack(), 0);
  hub.hub = 9999;
  assert.equal(await walk('boss'), `${AT}/settings?tab=integrations&connected=hubspot`);
  assert.equal(await walk(), `${AT}/settings?tab=integrations&connect_error=full`);
  assert.equal(await givenBack(), 0);
  hub.hub = 9998;
  assert.equal(await walk(), `${AT}/settings?tab=integrations&connect_error=full`);
  assert.equal(await givenBack(), 1);
  hub.next.push({ deny: true });
  assert.equal(await walk(), `${AT}/settings?tab=integrations&connect_error=refused`);
  hub.next.push({ on: /introspect$/, status: 500 });
  hub.hub = undefined;
  assert.equal(await walk(), `${AT}/settings?tab=integrations&connect_error=failed`);
});

test('what it is told: its own choices, checked', async () => {
  await walk();
  const [{ id }] = (await list()).connections;
  const good = { events: ['missed', 'text'], lines: null, crm: { unknown: 'create', recording_link: true, words: true } };
  const saved = await call('admin', 'PUT', `/connectors/${id}`, good);
  assert.deepEqual([saved.body.data.events, saved.body.data.crm], [good.events, good.crm]);
  for (const bad of [{ ...good, events: ['fax'] }, { ...good, crm: undefined }, { ...good, crm: { ...good.crm, unknown: 'all' } }]) assert.equal((await call('admin', 'PUT', `/connectors/${id}`, bad)).status, 422);
  for (const who of ['user', 'boss', 'super', 'reseller', ...(ID.sameId ? ['support'] : [])]) assert.ok([403, 404].includes((await call(who, 'PUT', `/connectors/${id}${named(who)}`, good)).status), who);
});

test('who is whom: the account’s own people, for its own administrator', async () => {
  await walk();
  const [{ id }] = (await list()).connections;
  const at = `/connectors/${id}/people`;
  const seen = (await call('admin', 'GET', at)).body.data;
  assert.deepEqual(seen.owners.map((o) => o.id), ['901', '902']);
  const count = inDb("SELECT COUNT(*) AS n FROM users WHERE tenant_id = ? AND status = 'active'", ID.acme)[0].n;
  assert.equal(seen.people.length, count);
  assert.deepEqual((({ chosen, by_email: e }) => [chosen, e])(seen.people.find((p) => p.id === ID.admin)), ['', '901']);
  const put = (who, people) => call(who, 'PUT', at + named(who), { people });
  assert.equal((await put('admin', [{ user_id: ID.admin, owner_id: '902' }])).body.data.people.find((p) => p.id === ID.admin).chosen, '902');
  assert.equal((await put('admin', [{ user_id: ID.bossId, owner_id: '902' }])).status, 422);
  assert.equal((await put('admin', [{ user_id: ID.admin, owner_id: '903' }])).status, 422);
  assert.equal(inDb('SELECT COUNT(*) AS n FROM connection_people')[0].n, 1);
  assert.equal((await put('admin', [{ user_id: ID.admin, owner_id: '' }])).body.data.people.find((p) => p.id === ID.admin).chosen, '');
  for (const who of ['user', 'boss', 'super', 'reseller', ...(ID.sameId ? ['support'] : [])]) {
    assert.ok([403, 404].includes((await call(who, 'GET', at + named(who))).status), who);
    assert.ok([403, 404].includes((await put(who, [])).status), who);
  }
  hub.next.push({ on: /owners/, status: 500 });
  assert.equal((await call('admin', 'GET', at)).status, 502);
});

test('switched off by the owner, and disconnected', async () => {
  await walk();
  const [{ id }] = (await list()).connections;
  await on(false);
  assert.equal((await list()).connections[0].status, 'off');
  assert.equal((await call('admin', 'GET', `/connectors/${id}/people`)).status, 404);
  await on(true);
  assert.equal((await call('admin', 'DELETE', `/connectors/${id}`)).status, 200);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(hub.refresh.size, 0, 'the approval was given back');
});

test('nothing that opens it is in the activity log, or in the server’s log', async () => {
  await walk();
  const seen = JSON.stringify(inDb('SELECT * FROM audit_log')) + portal.output.join('') + fs.readFileSync(path.join(portal.dir, 'audit.log'), 'utf8') + JSON.stringify(inDb('SELECT * FROM connections'));
  for (const word of [hub.clientSecret, 'CPj-access', 'na1-refresh', 'hub-code']) assert.ok(!seen.includes(word), word);
  assert.ok(seen.includes('connection.people'));
});
