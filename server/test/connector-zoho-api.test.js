import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { finished } from './helpers/connect-finish.js';
import { demoPortal, ADMIN, SUPER, USER } from './helpers/demo.js';
import { zohoStandIn } from './helpers/zoho-stand-in.js';

/**
 * Connecting Zoho CRM over the portal's own address, as each kind of login.
 *
 * What is new here is that Zoho says on the way back which of its data centres
 * the customer is in. The browser carries that, so anybody can write something
 * else there: whatever it says, the client secret goes to Zoho or nowhere.
 */

const zoho = await zohoStandIn();
const AT = 'https://portal.example.com';
let portal;
let id;
const as = {};
const call = (who, method, url, body) => portal.call(url, { token: as[who], method, body });
const inDb = (sql, ...args) => portal.inDb(`const s = db.prepare(${JSON.stringify(sql)}); const a = ${JSON.stringify(args)}; return s.reader ? s.all(...a) : s.run(...a);`);
const list = async (who = 'admin') => (await call(who, 'GET', '/connectors')).body.data;
const start = (who = 'admin', more = '') => call(who, 'POST', `/connectors/zoho/start${more}`);
const hop = (address, headers = {}) => fetch(address.replace(AT, portal.origin), { redirect: 'manual', headers });
const settled = () => new Promise((r) => setTimeout(r, 200));

before(async () => {
  portal = await demoPortal({ prefix: 'connector-zoho-', env: { ...zoho.env, PUBLIC_BASE_URL: AT, LOGIN_ACCOUNT_RATE_LIMIT: '100', AUTH_RATE_LIMIT: '500', WEB_DIST_DIR: '/nonexistent' } });
  id = portal.inDb(`
    const acme = db.prepare("SELECT * FROM users WHERE email = '${ADMIN}'").get();
    const boss = db.prepare("SELECT * FROM users WHERE role = 'customer_admin' AND status = 'active' AND tenant_id != ? ORDER BY id").get(acme.tenant_id);
    return { acme: acme.tenant_id, admin: acme.id, boss: boss.email, reseller: db.prepare("SELECT email FROM staff WHERE role = 'reseller_admin' ORDER BY id").get().email };`);
  for (const [name, email] of [['super', SUPER], ['admin', ADMIN], ['user', USER], ['boss', id.boss], ['reseller', id.reseller]]) as[name] = await portal.login(email);
  assert.equal((await start()).status, 404, 'nobody hears of it before the owner has set it up');
  await call('super', 'PUT', '/platform/connectors/zoho', { enabled: true, client_id: zoho.clientId, client_secret: zoho.clientSecret });
});
after(() => {
  portal.stop();
  zoho.close();
});
beforeEach(() => {
  inDb('DELETE FROM connections');
  zoho.removeApp();
  Object.assign(zoho, { place: 'us', org: { zgid: '808232144', company_name: 'Acme Manufacturing' } });
  for (const k of ['next', 'strays', 'got']) zoho[k].length = 0;
});

/** The way there and back, as a browser goes it. `change` is what somebody does to the address in between. */
async function wayBack(change = (address) => address) {
  const started = await start();
  assert.equal(started.status, 200, started.text);
  const first = await hop(started.body.data.url);
  const back = (await hop(first.headers.get('location'))).headers.get('location');
  const last = (await hop(change(back), { cookie: first.headers.get('set-cookie').split(';')[0] })).headers.get('location');
  return { last, secret: started.body.data.window_secret };
}
async function walk(change, how) {
  const { last, secret } = await wayBack(change);
  return finished(last, (url, body) => call('admin', 'POST', url, body), secret, how);
}
const DONE = `${AT}/settings?tab=integrations&connected=zoho`;
const FAILED = `${AT}/settings?tab=integrations&connect_error=failed`;

test('there and back, to the customer’s own data centre, with the least that is needed', async () => {
  assert.deepEqual((await list()).services, [{ id: 'zoho', name: 'Zoho CRM', max: 1, by_approval: true, by_address: false, crm: true }]);
  zoho.place = 'eu';
  assert.equal(await walk(), DONE);
  assert.deepEqual([zoho.asked.access_type, zoho.asked.prompt, zoho.asked.redirect_uri, /ALL|UPDATE|DELETE|leads\.CREATE/.test(zoho.asked.scope)], ['offline', 'consent', `${AT}/api/connectors/callback`, false]);
  const [c] = (await list()).connections;
  assert.deepEqual([c.service, c.name, c.company, c.status, 'place' in c, c.crm.unknown], ['Zoho CRM', 'Acme Manufacturing', 'Organization 808232144', 'ok', false, 'skip']);
  assert.equal((await call('admin', 'POST', `/connectors/${c.id}/test`)).body.data.status, 'done');
  assert.deepEqual([new Set(zoho.got.map((g) => g.host)), zoho.strays], [new Set(['accounts.zoho.eu', 'www.zohoapis.eu']), []]);
  await walk();
  await settled();
  assert.deepEqual([(await list()).connections.length, zoho.refresh.size], [1, 1], 'the same one again is the same connection, and the approval before is given back');
  zoho.org = { zgid: '5', company_name: 'Another' };
  assert.equal(await walk(), `${AT}/settings?tab=integrations&connect_error=full`);
  await settled();
  assert.equal(zoho.refresh.size, 1, 'nor is one kept that was for nothing');
  inDb('DELETE FROM connections');
  assert.equal(await walk(undefined, { yes: false }), `${AT}/settings?tab=integrations&connect_error=declined`);
  await settled();
  assert.deepEqual([(await list()).connections, zoho.refresh.size], [[], 1], 'nor one the person said no to');
  zoho.next.push({ deny: true });
  assert.equal(await walk(), `${AT}/settings?tab=integrations&connect_error=refused`);
});

test('one the person was shown and never said yes to is given back once its ten minutes are over', async () => {
  const { last, secret } = await wayBack();
  const asked = await call('admin', 'POST', '/connectors/finish', { finish: new URL(last).searchParams.get('connect_finish'), window_secret: secret });
  assert.deepEqual([asked.body.data.service, asked.body.data.name, asked.body.data.company], ['Zoho CRM', 'Acme Manufacturing', 'Organization 808232144']);
  assert.deepEqual([(await list()).connections, zoho.refresh.size], [[], 1]);
  inDb('UPDATE connector_logins SET expires_at = 1');
  // The server's own sweep, in a process of its own that is pointed at the stand-in as well.
  portal.inDb(`Object.assign(process.env, ${JSON.stringify(zoho.env)});
    const { sweepConnectors } = await import('./src/services/connectors/jobs.js');
    sweepConnectors();`);
  await settled();
  assert.deepEqual([inDb('SELECT COUNT(*) AS n FROM connector_logins')[0].n, zoho.refresh.size], [0, 0]);
  assert.deepEqual((await call('admin', 'POST', '/connectors/confirm', { confirm: asked.body.data.confirm, connect: true })).body.data, { connect_error: 'expired' });
  assert.deepEqual((await list()).connections, []);
});

test('whatever is written on the way back, the secret goes to Zoho or nowhere', async () => {
  const set = (more) => (address) => {
    const url = new URL(address);
    for (const [k, v] of Object.entries(more)) url.searchParams.set(k, v);
    return url.toString();
  };
  assert.equal(await walk(set({ 'accounts-server': 'https://evil.example.com', api_domain: 'https://evil.example.com', place: 'evil' })), DONE, 'the name counts and no address does');
  inDb('DELETE FROM connections');
  zoho.got.length = 0;
  for (const more of [{ location: 'evil.example.com' }, { location: '__proto__' }, { location: 'us/../eu' }, { location: 'US' }]) assert.equal(await walk(set(more)), FAILED, JSON.stringify(more));
  assert.equal(await walk((address) => `${address}&location=eu`), FAILED, 'said twice');
  assert.equal(await walk((address) => address.replace('location=', 'location[__proto__]=')), FAILED);
  assert.deepEqual([zoho.got, zoho.strays, (await list()).connections], [[], [], []]);
  // Another one of Zoho's, where nobody knows the code.
  assert.equal(await walk(set({ location: 'jp' })), FAILED);
  assert.deepEqual(zoho.strays, ['accounts.zoho.jp']);
});

test('for the account’s own administrator; whoever looks after it can only take it away', async () => {
  await walk();
  const [c] = (await list()).connections;
  const named = { super: `?tenantId=${id.acme}`, reseller: `?tenantId=${id.acme}` };
  for (const who of ['user', 'boss', 'super', 'reseller']) {
    if (who !== 'boss') assert.ok([403, 404].includes((await start(who, named[who])).status), who);
    for (const [method, url, body] of [['PUT', `/connectors/${c.id}`, { events: [], lines: null, crm: { unknown: 'skip', recording_link: false, words: false } }], ['GET', `/connectors/${c.id}/people`], ['POST', `/connectors/${c.id}/test`], ['GET', `/connectors/${c.id}/activity`]]) {
      assert.ok([403, 404].includes((await call(who, method, url + (named[who] ?? ''), body)).status), `${who} ${method} ${url}`);
    }
  }
  assert.deepEqual((await list('boss')).connections, []);
  const people = (await call('admin', 'GET', `/connectors/${c.id}/people`)).body.data;
  assert.deepEqual(people.owners.map((o) => o.id), ['554023000000235011'], 'every figure of it');
  assert.equal((await call('admin', 'PUT', `/connectors/${c.id}/people`, { people: [{ user_id: id.admin, owner_id: '554023000000235011' }] })).body.data.people.find((u) => u.id === id.admin).chosen, '554023000000235011');
  for (const who of ['user', 'boss']) assert.ok([403, 404].includes((await call(who, 'DELETE', `/connectors/${c.id}`)).status), who);
  assert.equal((await call('super', 'DELETE', `/connectors/${c.id}${named.super}`)).status, 200);
  await settled();
  assert.equal(zoho.refresh.size, 0, 'the approval was given back');
});

test('nothing that opens it is in an answer, the activity log or the server’s log', async () => {
  await walk();
  const seen = JSON.stringify([await list(), inDb('SELECT * FROM audit_log'), inDb('SELECT * FROM connections')]) + portal.output.join('') + fs.readFileSync(path.join(portal.dir, 'audit.log'), 'utf8');
  for (const word of [zoho.clientSecret, 'zoho-access', 'zoho-refresh', 'zoho-code']) assert.ok(!seen.includes(word), word);
});
