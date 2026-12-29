import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { finished } from './helpers/connect-finish.js';
import { demoPortal, ADMIN, SUPER, USER } from './helpers/demo.js';
import { zendeskStandIn } from './helpers/zendesk-stand-in.js';

/**
 * Connecting Zendesk over the portal's own address, as each kind of login.
 *
 * What is new beside HubSpot is that somebody types which Zendesk is theirs.
 * Whatever they type, the browser and the server are sent to Zendesk or
 * nowhere, and the address on the way back cannot change where.
 */

const zen = await zendeskStandIn();
const AT = 'https://portal.example.com';
let portal;
let id;
const as = {};
const call = (who, method, url, body) => portal.call(url, { token: as[who], method, body });
const inDb = (sql, ...args) => portal.inDb(`const s = db.prepare(${JSON.stringify(sql)}); const a = ${JSON.stringify(args)}; return s.reader ? s.all(...a) : s.run(...a);`);
const on = (enabled) => call('super', 'PUT', '/platform/connectors/zendesk', { enabled, client_id: zen.clientId, client_secret: zen.clientSecret });
const list = async (who = 'admin') => (await call(who, 'GET', '/connectors')).body.data;
const start = (body, who = 'admin') => call(who, 'POST', '/connectors/zendesk/start', body);
const hop = (address, headers = {}) => fetch(address.replace(AT, portal.origin), { redirect: 'manual', headers });

before(async () => {
  portal = await demoPortal({ prefix: 'connector-zendesk-', env: { ...zen.env, PUBLIC_BASE_URL: AT, LOGIN_ACCOUNT_RATE_LIMIT: '100', AUTH_RATE_LIMIT: '500', WEB_DIST_DIR: '/nonexistent' } });
  id = portal.inDb(`
    const acme = db.prepare("SELECT * FROM users WHERE email = '${ADMIN}'").get();
    const boss = db.prepare("SELECT * FROM users WHERE role = 'customer_admin' AND status = 'active' AND tenant_id != ? ORDER BY id").get(acme.tenant_id);
    return { acme: acme.tenant_id, admin: acme.id, boss: boss.email, reseller: db.prepare("SELECT email FROM staff WHERE role = 'reseller_admin' ORDER BY id").get().email };`);
  for (const [name, email] of [['super', SUPER], ['admin', ADMIN], ['user', USER], ['boss', id.boss], ['reseller', id.reseller]]) as[name] = await portal.login(email);
  assert.equal((await start({ place: 'acme' })).status, 404, 'nobody hears of it before the owner has set it up');
  await on(true);
});
after(() => {
  portal.stop();
  zen.close();
});
const settled = () => new Promise((r) => setTimeout(r, 200));
beforeEach(() => {
  inDb('DELETE FROM connections');
  zen.removeApp();
  Object.assign(zen, { place: 'acme' });
  for (const k of ['next', 'strays', 'got']) zen[k].length = 0;
});

/** The way there and back, as a browser goes it. `change` is what somebody does to the address in between. */
async function walk(place = 'acme', change = (address) => address) {
  const started = await start({ place });
  assert.equal(started.status, 200, started.text);
  const first = await hop(started.body.data.url);
  const back = (await hop(first.headers.get('location'))).headers.get('location');
  const last = (await hop(change(back), { cookie: first.headers.get('set-cookie').split(';')[0] })).headers.get('location');
  return finished(last, (url, body) => call('admin', 'POST', url, body), started.body.data.window_secret);
}

test('there and back, to the Zendesk that was typed, with the least that is needed', async () => {
  assert.deepEqual((await list()).services, [{ id: 'zendesk', name: 'Zendesk', max: 1, by_approval: true, by_address: false, crm: true, by_place: true }]);
  assert.equal(await walk('https://Acme.zendesk.com/agent'), `${AT}/settings?tab=integrations&connected=zendesk`);
  assert.deepEqual([zen.asked.scope, zen.asked.redirect_uri, zen.asked.response_type], ['users:read users:write tickets:read tickets:write', `${AT}/api/connectors/callback`, 'code']);
  const [c] = (await list()).connections;
  assert.deepEqual([c.service, c.name, c.place, c.status, c.events, c.crm.unknown], ['Zendesk', 'acme.zendesk.com', 'acme', 'ok', ['missed', 'voicemail'], 'skip']);
  assert.equal((await call('admin', 'POST', `/connectors/${c.id}/test`)).body.data.status, 'done');
  await walk();
  assert.equal((await list()).connections.length, 1, 'the same one again is the same connection');
  await settled();
  assert.equal(zen.refresh.size, 1, 'and the approval it had before was given back');
  zen.place = 'other';
  assert.equal(await walk('other'), `${AT}/settings?tab=integrations&connect_error=full`);
  await settled();
  assert.equal(zen.refresh.size, 1, 'nor is one kept that was for nothing');
  zen.next.push({ deny: true });
  assert.equal(await walk('other'), `${AT}/settings?tab=integrations&connect_error=refused`);
});

test('whatever is typed, it is Zendesk or nothing', async () => {
  for (const place of ['', 'example.com', 'acme.zendesk.com.example.com', 'https://example.com/?.zendesk.com', '127.0.0.1', 'acme@example.com', 'x'.repeat(201), 'acme:80']) {
    const said = await start({ place });
    assert.equal(said.status, 422, place);
    assert.ok(said.body.details?.place ?? said.body.error?.details?.place ?? /place/.test(said.text), said.text);
  }
  for (const body of [undefined, {}, { place: 5 }, { place: ['acme'] }, { place: { toString: 'acme' } }]) assert.equal((await start(body)).status, 422);
  assert.equal(inDb('SELECT COUNT(*) AS n FROM connector_logins')[0].n, 0);
});

test('an address changed on the way back changes nothing about where the secret goes', async () => {
  const added = (address) => `${address}&place=evil&location=evil&accounts-server=https%3A%2F%2Fexample.com&place[]=x`;
  assert.equal(await walk('acme', added), `${AT}/settings?tab=integrations&connected=zendesk`);
  assert.deepEqual(zen.strays, []);
  assert.equal((await list()).connections[0].place, 'acme');
  // A Zendesk that is not there.
  zen.place = 'gone';
  const started = await start({ place: 'acme' });
  const first = await hop(started.body.data.url);
  const state = new URL(first.headers.get('location')).searchParams.get('state');
  const last = await hop(`${AT}/api/connectors/callback?state=${state}&code=x`, { cookie: first.headers.get('set-cookie').split(';')[0] });
  assert.equal(await finished(last.headers.get('location'), (url, body) => call('admin', 'POST', url, body), started.body.data.window_secret), `${AT}/settings?tab=integrations&connect_error=failed`);
});

test('for the account’s own administrator; whoever looks after it can only take it away', async () => {
  await walk();
  const [c] = (await list()).connections;
  const named = { super: `?tenantId=${id.acme}`, reseller: `?tenantId=${id.acme}` };
  for (const who of ['user', 'boss', 'super', 'reseller']) {
    if (who !== 'boss') assert.ok([403, 404].includes((await call(who, 'POST', `/connectors/zendesk/start${named[who] ?? ''}`, { place: 'acme' })).status), who);
    for (const [method, url, body] of [['PUT', `/connectors/${c.id}`, { events: [], lines: null, crm: { unknown: 'skip', recording_link: false, words: false } }], ['GET', `/connectors/${c.id}/people`], ['POST', `/connectors/${c.id}/test`], ['GET', `/connectors/${c.id}/activity`]]) {
      assert.ok([403, 404].includes((await call(who, method, url + (named[who] ?? ''), body)).status), `${who} ${method} ${url}`);
    }
  }
  assert.deepEqual((await list('boss')).connections, []);
  const people = (await call('admin', 'GET', `/connectors/${c.id}/people`)).body.data;
  assert.deepEqual(people.owners.map((o) => o.id), ['901']);
  assert.equal((await call('admin', 'PUT', `/connectors/${c.id}/people`, { people: [{ user_id: id.admin, owner_id: '901' }] })).body.data.people.find((u) => u.id === id.admin).chosen, '901');
  for (const who of ['user', 'boss']) assert.ok([403, 404].includes((await call(who, 'DELETE', `/connectors/${c.id}`)).status), who);
  assert.equal((await call('super', 'DELETE', `/connectors/${c.id}${named.super}`)).status, 200);
  await settled();
  assert.equal(zen.access.size, 0, 'the approval was given back');
});

test('nothing that opens it is in an answer, the activity log or the server’s log', async () => {
  await walk();
  const seen = JSON.stringify([await list(), inDb('SELECT * FROM audit_log'), inDb('SELECT * FROM connections')]) + portal.output.join('') + fs.readFileSync(path.join(portal.dir, 'audit.log'), 'utf8');
  for (const word of [zen.clientSecret, 'zen-access', 'zen-refresh', 'zen-code']) assert.ok(!seen.includes(word), word);
});
