import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { finished } from './helpers/connect-finish.js';
import { demoPortal, ADMIN, SUPER, USER } from './helpers/demo.js';
import { salesforceStandIn } from './helpers/salesforce-stand-in.js';

/**
 * Connecting Salesforce over the portal's own address, as each kind of login.
 *
 * What is new beside Zendesk and Zoho: the person chooses where they sign in,
 * Salesforce names the customer's address on the way back, and the code is
 * redeemed with a proof key that the server kept and nobody's browser has.
 */

const sf = await salesforceStandIn();
const AT = 'https://portal.example.com';
let portal;
let id;
const as = {};
const call = (who, method, url, body) => portal.call(url, { token: as[who], method, body });
const inDb = (sql, ...args) => portal.inDb(`const s = db.prepare(${JSON.stringify(sql)}); const a = ${JSON.stringify(args)}; return s.reader ? s.all(...a) : s.run(...a);`);
const on = (enabled) => call('super', 'PUT', '/platform/connectors/salesforce', { enabled, client_id: sf.clientId, client_secret: sf.clientSecret });
const list = async (who = 'admin') => (await call(who, 'GET', '/connectors')).body.data;
const start = (body, who = 'admin') => call(who, 'POST', '/connectors/salesforce/start', body);
const hop = (address, headers = {}) => fetch(address.replace(AT, portal.origin), { redirect: 'manual', headers });
const settled = () => new Promise((r) => setTimeout(r, 200));

before(async () => {
  portal = await demoPortal({ prefix: 'connector-salesforce-', env: { ...sf.env, PUBLIC_BASE_URL: AT, LOGIN_ACCOUNT_RATE_LIMIT: '100', AUTH_RATE_LIMIT: '500', WEB_DIST_DIR: '/nonexistent' } });
  id = portal.inDb(`
    const acme = db.prepare("SELECT * FROM users WHERE email = '${ADMIN}'").get();
    const boss = db.prepare("SELECT * FROM users WHERE role = 'customer_admin' AND status = 'active' AND tenant_id != ? ORDER BY id").get(acme.tenant_id);
    return { acme: acme.tenant_id, admin: acme.id, boss: boss.email, reseller: db.prepare("SELECT email FROM staff WHERE role = 'reseller_admin' ORDER BY id").get().email };`);
  for (const [name, email] of [['super', SUPER], ['admin', ADMIN], ['user', USER], ['boss', id.boss], ['reseller', id.reseller]]) as[name] = await portal.login(email);
  assert.equal((await start({ place: 'production' })).status, 404, 'nobody hears of it before the owner has set it up');
  assert.ok(!(await list()).services.some((s) => s.id === 'salesforce'));
  await on(true);
});
after(() => {
  portal.stop();
  sf.close();
});
beforeEach(() => {
  inDb('DELETE FROM connections');
  sf.removeApp();
  Object.assign(sf, { instance: 'acme.my.salesforce.com', instanceUrl: null });
  for (const k of ['next', 'strays', 'got']) sf[k].length = 0;
});

/** The way there and back, as a browser goes it. `change` is what somebody does to the address in between. */
async function walk(place = 'production', change = (address) => address, o = {}) {
  const started = await start({ place });
  assert.equal(started.status, 200, started.text);
  const first = await hop(started.body.data.url);
  const there = first.headers.get('location');
  const back = (await hop(there)).headers.get('location');
  const last = (await hop(change(back), { cookie: first.headers.get('set-cookie').split(';')[0] })).headers.get('location');
  return { there, end: await finished(last, (url, body) => call('admin', 'POST', url, body), started.body.data.window_secret, o) };
}

test('there and back, to where they sign in, with a proof key that never leaves the server', async () => {
  const [offered] = (await list()).services;
  assert.deepEqual(offered, {
    id: 'salesforce', name: 'Salesforce', max: 1, by_approval: true, by_address: false, crm: true, by_place: true,
    place_choices: [{ value: 'production', label: 'Production' }, { value: 'sandbox', label: 'Sandbox' }],
  });
  const { there, end } = await walk('sandbox');
  assert.equal(end, `${AT}/settings?tab=integrations&connected=salesforce`);
  const asked = new URL(there);
  assert.match(asked.pathname, /^\/test\.salesforce\.com\/services\/oauth2\/authorize$/);
  assert.deepEqual([sf.asked.scope, sf.asked.redirect_uri, sf.asked.code_challenge_method, sf.asked.response_type], ['api refresh_token', `${AT}/api/connectors/callback`, 'S256', 'code']);
  // The key itself was sent to Salesforce only with the code, from the server.
  const redeemed = sf.got.find((g) => g.path === '/services/oauth2/token');
  assert.equal(redeemed.host, 'test.salesforce.com');
  assert.ok(redeemed.body.get('code_verifier').length >= 43);
  assert.ok(!there.includes(redeemed.body.get('code_verifier')));
  const [c] = (await list()).connections;
  assert.deepEqual([c.service, c.name, c.company, c.place, c.status, c.events, c.crm.unknown], ['Salesforce', 'Acme Manufacturing', 'Organization 00D5e000000AbCdEAK', 'test.salesforce.com|acme.my.salesforce.com', 'ok', ['answered', 'outbound', 'missed', 'voicemail'], 'skip']);
  assert.equal((await call('admin', 'POST', `/connectors/${c.id}/test`)).body.data.status, 'done');
  // Connected again from what the page keeps: the same place, the same connection.
  await walk(c.place);
  assert.equal((await list()).connections.length, 1);
  await settled();
  assert.equal(sf.refresh.size, 1, 'and the approval it had before was given back');
  assert.deepEqual(inDb("SELECT COUNT(*) AS n FROM connector_logins WHERE verifier != '' AND verifier NOT LIKE 'enc:v1:%'"), [{ n: 0 }], 'a proof key waiting is kept encrypted');
  sf.next.push({ deny: true });
  assert.equal((await walk()).end, `${AT}/settings?tab=integrations&connect_error=refused`);
});

test('whatever is typed, it is a place of Salesforce’s or nothing', async () => {
  for (const place of ['', 'example.com', 'acme.my.salesforce.com.example.com', 'https://example.com/?.my.salesforce.com', '127.0.0.1', 'x'.repeat(201), 'acme.my.salesforce.com:443', 'login.salesforce.com.evil']) {
    const said = await start({ place });
    assert.equal(said.status, 422, place);
  }
  for (const body of [undefined, {}, { place: 5 }, { place: ['production'] }]) assert.equal((await start(body)).status, 422);
  assert.equal(inDb('SELECT COUNT(*) AS n FROM connector_logins')[0].n, 0);
});

test('an address on the way back, or one Salesforce names, changes nothing about where the secret and the keys go', async () => {
  const added = (address) => `${address}&instance_url=https%3A%2F%2Fevil.example&place=evil.example&code_verifier=x`;
  assert.equal((await walk('production', added)).end, `${AT}/settings?tab=integrations&connected=salesforce`);
  assert.deepEqual(sf.strays, []);
  inDb('DELETE FROM connections');
  sf.removeApp();
  sf.instanceUrl = 'https://evil.example';
  assert.equal((await walk()).end, `${AT}/settings?tab=integrations&connect_error=failed`);
  await settled();
  assert.deepEqual([sf.strays, sf.refresh.size, (await list()).connections], [[], 0, []]);
});

test('for the account’s own administrator; whoever looks after it can only take it away', async () => {
  await walk();
  const [c] = (await list()).connections;
  const named = { super: `?tenantId=${id.acme}`, reseller: `?tenantId=${id.acme}` };
  for (const who of ['user', 'boss', 'super', 'reseller']) {
    if (who !== 'boss') assert.ok([403, 404].includes((await call(who, 'POST', `/connectors/salesforce/start${named[who] ?? ''}`, { place: 'production' })).status), who);
    for (const [method, url, body] of [['PUT', `/connectors/${c.id}`, { events: [], lines: null, crm: { unknown: 'skip', recording_link: false, words: false } }], ['GET', `/connectors/${c.id}/people`], ['POST', `/connectors/${c.id}/test`], ['GET', `/connectors/${c.id}/activity`]]) {
      assert.ok([403, 404].includes((await call(who, method, url + (named[who] ?? ''), body)).status), `${who} ${method} ${url}`);
    }
  }
  assert.deepEqual((await list('boss')).connections, []);
  const people = (await call('admin', 'GET', `/connectors/${c.id}/people`)).body.data;
  assert.deepEqual(people.owners.map((o) => o.id), ['0055e000001DanaAAA']);
  assert.equal((await call('admin', 'PUT', `/connectors/${c.id}/people`, { people: [{ user_id: id.admin, owner_id: '0055e000001DanaAAA' }] })).body.data.people.find((u) => u.id === id.admin).chosen, '0055e000001DanaAAA');
  for (const who of ['user', 'boss']) assert.ok([403, 404].includes((await call(who, 'DELETE', `/connectors/${c.id}`)).status), who);
  assert.equal((await call('super', 'DELETE', `/connectors/${c.id}${named.super}`)).status, 200);
  await settled();
  assert.equal(sf.access.size, 0, 'the approval was given back');
});

test('nothing that opens it is in an answer, the activity log or the server’s log', async () => {
  await walk();
  const seen = JSON.stringify([await list(), inDb('SELECT * FROM audit_log'), inDb('SELECT * FROM connections'), inDb('SELECT * FROM connector_logins')]) + portal.output.join('') + fs.readFileSync(path.join(portal.dir, 'audit.log'), 'utf8');
  for (const word of [sf.clientSecret, 'sf-access', 'sf-refresh', 'sf-code']) assert.ok(!seen.includes(word), word);
});
