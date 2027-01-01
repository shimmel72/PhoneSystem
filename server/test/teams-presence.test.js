import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { challengeFor } from '../src/lib/oidc.js';
import { finished } from './helpers/connect-finish.js';
import { ADMIN, SUPER, USER, demoPortal } from './helpers/demo.js';
import { microsoftStandIn } from './helpers/microsoft-stand-in.js';
import { sameNumbers } from './helpers/same-numbers.js';

/**
 * "In a call" in Microsoft Teams (services/connectors/microsoft.js, docs/teams.md).
 *
 * What has to hold. It is shown only for people an account matched, while they
 * are on an ordinary call, and only while the account wants it and the person
 * has not switched it off. Never while they are on a call with 911, 933, 988 or
 * 711, and for nobody on the account for an hour after somebody there called
 * 911, when a dispatcher may call back. It goes when the connection goes. A
 * Microsoft that refuses, is slow, or does not answer at all stops nothing else.
 * One organization is one account's.
 *
 * Every request goes to a stand-in for Microsoft on this machine.
 */

const ms = await microsoftStandIn();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teams-presence-'));
const AT = 'https://portal.example.com';
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
  JWT_SECRET: 'a-secret-for-this-test-only-0123456789', CDR_BACKFILL_FILE: 'off', ASTERISK_DRIVER: 'mock', PUBLIC_BASE_URL: AT, MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'mail'), ...ms.env,
});
const { db, migrate } = await import('../src/db/index.js');
const services = await import('../src/services/connectors/index.js');
const presence = await import('../src/services/connectors/microsoft.js');
const graphKeys = await import('../src/services/connectors/microsoft-graph.js');
const microsoft = services.PROVIDERS.microsoft;

const [OURS, NEXT] = [1, 11];
const ORG = ms.tenant;
const OTHER_ORG = 'b2c3d4e5-0000-4000-8000-00000000bbbb';
migrate();
sameNumbers(db, { accounts: [OURS, NEXT] });
const owner = db.prepare("INSERT INTO users (email, name, password_hash, role) VALUES ('owner@platform.example.com', 'Owner', 'x', 'super_admin')").run().lastInsertRowid;
services.saveApp('microsoft', { enabled: true, client_id: ms.clientId, client_secret: ms.clientSecret }, owner);
const holder = (tenant, n) => db.prepare('SELECT u.* FROM users u JOIN extensions e ON e.user_id = u.id WHERE e.tenant_id = ? AND e.number = ?').get(tenant, String(n));
const [dana, lee, sam] = [holder(OURS, 1001), holder(OURS, 1002), holder(OURS, 1003)];
const theirs = holder(NEXT, 1001);
const msOf = { [dana.id]: '11111111-1111-4111-8111-111111111111', [lee.id]: '22222222-2222-4222-8222-222222222222', [sam.id]: '33333333-3333-4333-8333-333333333333' };
ms.people(ORG, [
  { id: msOf[dana.id], displayName: 'Dana', mail: dana.email.toUpperCase(), userPrincipalName: 'dana@contoso.onmicrosoft.com' },
  { id: msOf[lee.id], displayName: 'Lee', mail: null, userPrincipalName: lee.email },
  { id: msOf[sam.id], displayName: 'Sam', mail: 'somebody-else@contoso.example' },
  { id: '44444444-4444-4444-8444-444444444444', displayName: 'Gone', mail: theirs.email, accountEnabled: false },
]);

/** What the switch says, as call-watch would: who is on a call, and whether it is one of the four. */
const watch = {
  people: new Map(),
  listeners: new Set(),
  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
  stateOf(id) { const p = this.people.get(Number(id)); return { tenantId: p?.tenantId ?? null, onCall: Boolean(p), ringing: [] }; },
  onQuietCall(id) { return Boolean(this.people.get(Number(id))?.quiet); },
  peopleBusy() { return [...this.people.keys()]; },
  call(person, { quiet = false, tenantId = person.tenant_id } = {}) { this.people.set(person.id, { tenantId, quiet }); for (const fn of this.listeners) fn(person.id, this.stateOf(person.id)); },
  hang(person) { this.people.delete(person.id); for (const fn of this.listeners) fn(person.id, this.stateOf(person.id)); },
};
const look = () => presence.lookAgain(watch);
const shown = (person) => ms.shownFor(ORG, msOf[person.id]);
const sets = () => ms.asks(/setPresence$/).length;

/** Connected as the way back from Microsoft does it: with what it really said. */
async function connect(tenantId = OURS, { on = true } = {}) {
  const verifier = 'v'.repeat(48);
  const url = new URL(microsoft.authorizeUrl({ clientId: ms.clientId, redirectUri: `${AT}/api/connectors/callback`, state: 's', challenge: challengeFor(verifier) }));
  const query = Object.fromEntries(new URL((await fetch(url, { redirect: 'manual' })).headers.get('location')).searchParams);
  const place = await microsoft.redeem({ ...services.appFor('microsoft'), redirectUri: `${AT}/api/connectors/callback`, query, code: query.code, verifier });
  const { connection: c } = services.connect({ tenantId, provider: 'microsoft', ...place, by: 'boss' });
  db.prepare('UPDATE connections SET settings = ? WHERE id = ?').run(JSON.stringify({ events: [], lines: null, presence: on }), c.id);
  return db.prepare('SELECT * FROM connections WHERE id = ?').get(c.id);
}

describe('what Teams is told', () => {
  let stop;
  let c;
  before(async () => {
    stop = presence.startTeamsPresence({ watch, every: 3_600_000 });
    c = await connect();
  });
  after(() => stop());
  beforeEach(async () => {
    ms.next.length = 0;
    ms.granted.add(ORG);
    db.prepare("UPDATE connections SET status = 'ok', status_reason = '', blocked_until = 0, settings = ? WHERE id = ?").run(JSON.stringify({ events: [], lines: null, presence: true }), c.id);
    db.prepare('UPDATE users SET teams_presence = 1').run();
    db.prepare('DELETE FROM connection_people').run();
    db.prepare('DELETE FROM emergency_calls').run();
    presence.forgetAll();
  });
  afterEach(async () => {
    watch.people.clear();
    ms.next.length = 0;
    await look();
    ms.presence.clear();
    ms.got.length = 0;
  });

  test('what was granted says whose organization it is, and nothing of the customer is kept but that', () => {
    assert.equal(c.external_id, ORG);
    assert.equal(c.name, 'In a call');
    assert.equal(c.external_name, 'contoso.onmicrosoft.com');
    assert.doesNotMatch(c.credential, /a1b2c3d4/, 'kept encrypted');
    assert.deepEqual(ms.asked && Object.keys(ms.asked).sort(), ['client_id', 'code_challenge', 'code_challenge_method', 'prompt', 'redirect_uri', 'response_mode', 'response_type', 'scope', 'state']);
    assert.equal(ms.asked.scope, 'openid profile https://graph.microsoft.com/.default');
  });

  test('an ordinary call is "In a call", for ten minutes at a time, and the last call ending clears it', async () => {
    watch.call(dana);
    await look();
    assert.deepEqual(shown(dana) && { a: shown(dana).availability, b: shown(dana).activity }, { a: 'Busy', b: 'InACall' });
    const [asked] = ms.asks(/setPresence$/);
    assert.deepEqual(asked.body, { sessionId: ms.clientId, availability: 'Busy', activity: 'InACall', expirationDuration: 'PT10M' });
    assert.equal(asked.path, `/v1.0/users/${msOf[dana.id]}/presence/setPresence`);
    // Looked at again within five minutes: Microsoft is not asked again.
    await look();
    assert.equal(sets(), 1);
    // Five minutes on, it is said again so that it does not run out.
    mock.timers.enable({ apis: ['Date'], now: Date.now() + 5 * 60_000 + 1000 });
    try {
      await look();
    } finally {
      mock.timers.reset();
    }
    assert.equal(sets(), 2);
    watch.hang(dana);
    await look();
    assert.equal(shown(dana), null);
    assert.equal(ms.asks(/clearPresence$/).length, 1);
  });

  test('heard from the switch as it happens, without waiting for the next look', async () => {
    watch.call(lee);
    const { until } = await import('./helpers/real-switch.js');
    await until('Teams to be told', () => shown(lee));
    watch.hang(lee);
    await until('it to be cleared', () => !shown(lee));
  });

  test('matched by email, as a person in Microsoft 365 has it, or as an administrator chose', async () => {
    watch.call(dana);
    watch.call(lee);
    watch.call(sam);
    await look();
    assert.ok(shown(dana), 'same address in other letters');
    assert.ok(shown(lee), 'the sign-in address, where there is no mail address');
    assert.equal(shown(sam), null, 'nobody there has their address');
    // Chosen: Sam is the one there with another address, and Dana is nobody.
    db.prepare("INSERT INTO connection_people (connection_id, user_id, owner_id) VALUES (?, ?, ?), (?, ?, 'none')").run(c.id, sam.id, msOf[sam.id], c.id, dana.id);
    await look();
    assert.ok(shown(sam));
    assert.equal(shown(dana), null, 'taken away when somebody said nobody');
  });

  test('a call with 911, 933, 988 or 711 is never shown, and one that begins takes away what was', async () => {
    watch.call(dana, { quiet: true });
    await look();
    assert.equal(sets(), 0);
    assert.equal(shown(dana), null);
    // On an ordinary call, then on 911 as well.
    watch.call(lee);
    await look();
    assert.ok(shown(lee));
    watch.people.get(lee.id).quiet = true;
    await look();
    assert.equal(shown(lee), null);
  });

  test('for an hour after somebody on the account called 911 nobody there is shown, whoever calls whom', async () => {
    watch.call(dana);
    await look();
    assert.ok(shown(dana));
    db.prepare("INSERT INTO emergency_calls (tenant_id, kind, endpoint, caller_id, at) VALUES (?, '911', 'same-1-p1003', '+12165550103', datetime('now', '-50 minutes'))").run(OURS);
    await look();
    assert.equal(shown(dana), null, 'a dispatcher calling back can ring anybody there');
    watch.call(lee);
    await look();
    assert.equal(sets(), 1);
    // A test of 933 is not a call to 911.
    db.prepare("UPDATE emergency_calls SET kind = '933'").run();
    await look();
    assert.ok(shown(lee));
    // Another account's 911 is not this account's.
    db.prepare("UPDATE emergency_calls SET kind = '911', tenant_id = ?").run(NEXT);
    await look();
    assert.ok(shown(lee));
    // More than an hour ago.
    db.prepare("UPDATE emergency_calls SET tenant_id = ?, at = datetime('now', '-61 minutes')").run(OURS);
    await look();
    assert.ok(shown(lee));
  });

  test('somebody of another account, or of the same number on another account, is never written for this one', async () => {
    watch.call(theirs);
    // The same person's number, said to be on this account.
    watch.call({ id: theirs.id, tenant_id: OURS });
    watch.people.set(dana.id + 100000, { tenantId: OURS });
    await look();
    assert.equal(sets(), 0);
  });

  test('switched off by the account, or by the person, or the person no longer active: taken away', async () => {
    watch.call(dana);
    watch.call(lee);
    await look();
    assert.ok(shown(dana) && shown(lee));
    db.prepare('UPDATE users SET teams_presence = 0 WHERE id = ?').run(dana.id);
    await look();
    assert.equal(shown(dana), null);
    assert.ok(shown(lee));
    db.prepare('UPDATE connections SET settings = ? WHERE id = ?').run(JSON.stringify({ events: [], lines: null, presence: false }), c.id);
    await look();
    assert.equal(shown(lee), null);
  });

  test('the owner switching Microsoft off takes it away for everybody', async () => {
    watch.call(dana);
    await look();
    assert.ok(shown(dana));
    db.prepare("UPDATE connector_apps SET enabled = 0 WHERE provider = 'microsoft'").run();
    try {
      await look();
    } finally {
      db.prepare("UPDATE connector_apps SET enabled = 1 WHERE provider = 'microsoft'").run();
    }
    // Nothing more is written. What was shown runs out in Teams within ten minutes.
    assert.equal(sets(), 1);
    await look();
    assert.ok(shown(dana), 'shown again once it is on again');
  });

  test('Microsoft asking to wait: nothing is asked until then, and what is shown runs out by itself', async () => {
    ms.next.push({ on: /setPresence$/, status: 429, headers: { 'retry-after': '30' }, body: { error: { code: 'TooManyRequests' } } });
    watch.call(dana);
    await look();
    const blocked = db.prepare('SELECT blocked_until FROM connections WHERE id = ?').get(c.id).blocked_until;
    assert.ok(blocked > Date.now() + 25_000 && blocked < Date.now() + 31_000, String(blocked - Date.now()));
    const asked = ms.got.length;
    watch.call(lee);
    await look();
    assert.equal(ms.got.length, asked, 'not asked again before it said');
  });

  test('slow, silent or refusing, for one person: nobody else waits for it, and nothing is thrown', async () => {
    ms.next.push({ on: new RegExp(`${msOf[dana.id]}/presence/setPresence$`), wait: 12_000, status: 200 });
    const began = Date.now();
    watch.call(dana);
    watch.call(lee);
    const lees = presence.lookAgain(watch);
    const { until } = await import('./helpers/real-switch.js');
    await until('Lee to be shown', () => shown(lee), 5000);
    assert.ok(Date.now() - began < 5000, 'Lee was not held up by Dana');
    await lees;
    assert.ok(Date.now() - began < 11_000, 'Dana was given up within the deadline');
    assert.equal(shown(dana), null);
    // Gone silent: the connection broke, and nothing else does.
    watch.hang(dana);
    watch.hang(lee);
    await look();
    presence.forgetAll();
    ms.next.length = 0;
    ms.next.push({ on: /setPresence$/, silent: true });
    db.prepare('INSERT INTO connection_people (connection_id, user_id, owner_id) VALUES (?, ?, ?)').run(c.id, sam.id, msOf[sam.id]);
    watch.call(sam);
    await look();
    assert.equal(shown(sam), null);
    // A fault there is not tried again every fifteen seconds.
    const asked = ms.got.length;
    await look();
    assert.equal(ms.got.length, asked);
  });

  test('the grant taken back in Microsoft 365: the account is asked to connect it again, and nothing more is tried', async () => {
    ms.revoke(ORG);
    microsoft.owners(c, { fresh: true }).catch(() => {});
    watch.call(dana);
    await look();
    const now = db.prepare('SELECT status FROM connections WHERE id = ?').get(c.id);
    assert.equal(now.status, 'reconnect');
    const asked = ms.got.length;
    await look();
    assert.equal(ms.got.length, asked);
  });

  /** Connected again, so that nothing is kept of who works there, and no key for the organization either. */
  async function cold() {
    services.disconnect(db.prepare('SELECT * FROM connections WHERE id = ?').get(c.id));
    c = await connect();
    graphKeys.forget(ORG);
    presence.forgetAll();
    return ms.got.length;
  }

  test('several people on calls at once, with nothing kept: one read of who works there, and one key', async () => {
    const from = await cold();
    for (const p of [dana, lee, sam]) watch.call(p);
    await look();
    const asked = ms.got.slice(from);
    assert.equal(asked.filter((g) => g.path === '/v1.0/users').length, 1, 'who works there is read once for the three');
    assert.equal(asked.filter((g) => /\/oauth2\/v2\.0\/token$/.test(g.path)).length, 1, 'and one key is asked for');
    assert.ok(shown(dana) && shown(lee), 'and both who are matched are shown');
  });

  test('the key run out while who works there is still kept: those on calls at once wait for one new key between them', async () => {
    await cold();
    for (const p of [dana, lee, sam]) watch.call(p);
    await look();
    assert.ok(shown(dana) && shown(lee), 'who works there is read, and kept');
    // Only the key goes, and what was shown: each of them is to be told again, all at once.
    watch.people.clear();
    graphKeys.forget(ORG);
    presence.forgetAll();
    const from = ms.got.length;
    for (const p of [dana, lee, sam]) watch.call(p);
    await look();
    const asked = ms.got.slice(from);
    assert.equal(asked.filter((g) => g.path === '/v1.0/users').length, 0, 'who works there was still kept');
    assert.equal(asked.filter((g) => /setPresence$/.test(g.path)).length, 2, 'both who are matched are told');
    assert.equal(asked.filter((g) => /\/oauth2\/v2\.0\/token$/.test(g.path)).length, 1, 'and one key is asked for between them');
  });

  /** Who works there, asked for by an administrator's page (no deadline in all) and by a look (a short one), in the order given. */
  async function bothAsk(first) {
    const from = await cold();
    ms.next.push({ on: /^\/v1\.0\/users$/, wait: 2000 });
    const began = Date.now();
    const page = () => microsoft.owners(c);
    const aLook = () => microsoft.owners(c, { by: Date.now() + 500 });
    const [one, two] = first === 'page' ? [page(), aLook()] : [aLook(), page()];
    const [forPage, forLook] = first === 'page' ? [one, two] : [two, one];
    await assert.rejects(forLook, (err) => err.meaning === 'later', 'the look is given up at its own deadline');
    assert.ok(Date.now() - began < 1500, `the look did not wait for the whole list: ${Date.now() - began} ms`);
    const list = await forPage;
    assert.ok(list.some((p) => p.id === msOf[dana.id]), 'the page has the whole list');
    assert.ok(Date.now() - began >= 1900, 'which took as long as Microsoft took');
    assert.equal(ms.got.slice(from).filter((g) => g.path === '/v1.0/users').length, 1, 'read once for both');
    // And kept: the next look has it at once.
    assert.ok((await microsoft.owners(c, { by: Date.now() + 500 })).length);
    assert.equal(ms.got.slice(from).filter((g) => g.path === '/v1.0/users').length, 1);
  }

  test('a look that joins an administrator\'s read of who works there still gives up at its own deadline', () => bothAsk('page'));

  test('an administrator\'s page that joins a look\'s read of who works there is not cut short by the look\'s deadline', () => bothAsk('look'));

  test('who works there not read, with nothing shown yet: Microsoft is not asked again at the next look, until the pause is over', async () => {
    const from = await cold();
    ms.next.push({ on: /^\/v1\.0\/users$/, status: 500, body: { error: { code: 'generalException' } } });
    for (const p of [dana, lee, sam]) watch.call(p);
    await look();
    assert.equal(ms.got.slice(from).filter((g) => g.path === '/v1.0/users').length, 1, 'read once for the three, and it failed');
    assert.deepEqual([shown(dana), shown(lee)], [null, null]);
    const asked = ms.got.length;
    await look();
    assert.equal(ms.got.length, asked, 'nothing is asked within the pause');
    // Once the pause is over it is read again, and shown.
    presence.forgetAll();
    await look();
    assert.ok(shown(dana) && shown(lee));
  });

  test('disconnected here: what was shown is taken away at once', async () => {
    watch.call(dana);
    await look();
    assert.ok(shown(dana));
    services.disconnect(db.prepare('SELECT * FROM connections WHERE id = ?').get(c.id));
    const { until } = await import('./helpers/real-switch.js');
    await until('it to be cleared', () => !shown(dana));
    await look();
    assert.equal(sets(), 1, 'and nothing is written after');
    c = await connect();
  });
});

describe('connecting it, through the portal', () => {
  let portal;
  const as = {};
  const call = (who, method, url, body) => portal.call(url, { token: as[who], method, body });
  let ids;

  /** The way there and back, as a browser goes it. */
  async function walk(who = 'admin', { deny = false } = {}) {
    const started = await call(who, 'POST', '/connectors/microsoft/start');
    if (started.status !== 200) return started;
    const hop = (address, headers = {}) => fetch(address.replace(AT, portal.origin), { redirect: 'manual', headers });
    const first = await hop(started.body.data.url);
    const set = first.headers.get('set-cookie') ?? '';
    if (deny) ms.next.unshift({ deny: true });
    const back = (await hop(first.headers.get('location'))).headers.get('location');
    const last = await hop(back, { cookie: set.split(';')[0] });
    return finished(last.headers.get('location'), (p, body) => call(who, 'POST', p, body), started.body.data.window_secret);
  }

  before(async () => {
    portal = await demoPortal({ prefix: 'teams-presence-', env: { ...ms.env, PUBLIC_BASE_URL: AT, WEB_DIST_DIR: '/nonexistent' } });
    ids = portal.inDb(`
      const acme = db.prepare("SELECT * FROM users WHERE email = '${ADMIN}'").get();
      const person = db.prepare("SELECT * FROM users WHERE email = '${USER}'").get();
      const boss = db.prepare("SELECT * FROM users WHERE role = 'customer_admin' AND status = 'active' AND tenant_id != ? ORDER BY id").get(acme.tenant_id);
      db.prepare("UPDATE users SET portal_password_at = datetime('now')").run();
      db.prepare('UPDATE tenants SET personal_portal = 1').run();
      // Somebody on the staff with the same number as the person.
      const staff = db.prepare("SELECT * FROM staff WHERE role = 'super_admin'").get();
      db.prepare('UPDATE staff SET id = id + 1000 WHERE id = ? AND id != ?').run(person.id, staff.id);
      const cols = Object.keys(staff).filter((k) => k !== 'id' && k !== 'email' && k !== 'role');
      const had = db.prepare('SELECT 1 FROM staff WHERE id = ?').get(person.id);
      if (!had) db.prepare('INSERT INTO staff (id, email, role, ' + cols.join(',') + ') SELECT ?, ?, ?, ' + cols.join(',') + ' FROM staff WHERE id = ?').run(person.id, 'same-id@platform.demo.com', 'support', staff.id);
      return { acme: acme.tenant_id, person: person.id, personEmail: person.email, adminEmail: acme.email, boss: boss.email, sameId: !had };`);
    for (const [name, email] of [['super', SUPER], ['admin', ADMIN], ['boss', ids.boss], ...(ids.sameId ? [['support', 'same-id@platform.demo.com']] : [])]) as[name] = await portal.login(email);
    as.user = (await portal.call('/auth/login', { method: 'POST', body: { email: USER, password: 'demo1234' } })).body.token;
    ms.people(ORG, [
      { id: '55555555-5555-4555-8555-555555555555', displayName: 'Admin', mail: ids.adminEmail, userPrincipalName: 'admin@contoso.onmicrosoft.com' },
      { id: '66666666-6666-4666-8666-666666666666', displayName: 'Person', mail: ids.personEmail },
    ]);
  });
  after(() => portal?.stop());

  test('not offered before the owner switches it on, and then only by approving it at Microsoft', async () => {
    assert.equal((await call('admin', 'POST', '/connectors/microsoft/start')).status, 404);
    assert.equal((await call('super', 'PUT', '/platform/connectors/microsoft', { enabled: true, client_id: ms.clientId, client_secret: ms.clientSecret })).status, 200);
    const services = (await call('admin', 'GET', '/connectors')).body.data.services;
    assert.deepEqual(services.map((s) => [s.id, s.presence, s.by_address]), [['microsoft', true, false]]);
    assert.equal((await call('admin', 'POST', '/connectors/microsoft/address', { name: 'x', webhook_secret: 'y' })).status, 404);
  });

  test('refused at Microsoft: nothing is connected', async () => {
    const end = await walk('admin', { deny: true });
    assert.match(end, /connect_error=refused/);
    assert.equal(portal.inDb("return db.prepare(\"SELECT COUNT(*) AS n FROM connections WHERE provider = 'microsoft'\").get().n"), 0);
  });

  const microsoftConnections = () => portal.inDb("return db.prepare(\"SELECT COUNT(*) AS n FROM connections WHERE provider = 'microsoft'\").get().n");

  test('a way back written by hand names no organization: another company that granted it once cannot be claimed', async () => {
    // Organization IDs are public, and Microsoft's admin-consent page sends one
    // back unsigned. A company that granted the app and later disconnected
    // still has it granted there.
    const VICTIM = 'c3c3c3c3-0000-4000-8000-00000000cccc';
    ms.granted.add(VICTIM);
    ms.people(VICTIM, [{ id: '77777777-7777-4777-8777-777777777777', displayName: 'Victim', mail: 'ceo@victim.example', userPrincipalName: 'ceo@victim.onmicrosoft.com' }]);
    const started = await call('admin', 'POST', '/connectors/microsoft/start');
    const hop = (address, headers = {}) => fetch(address.replace(AT, portal.origin), { redirect: 'manual', headers });
    const first = await hop(started.body.data.url);
    const toMicrosoft = new URL(first.headers.get('location'));
    assert.equal(toMicrosoft.pathname, '/login.microsoftonline.com/organizations/oauth2/v2.0/authorize');
    // Never at Microsoft: the way back is made by hand, as the consent page would have said it.
    const back = new URL(toMicrosoft.searchParams.get('redirect_uri'));
    back.searchParams.set('state', toMicrosoft.searchParams.get('state'));
    back.searchParams.set('admin_consent', 'True');
    back.searchParams.set('tenant', VICTIM);
    back.searchParams.set('code', 'made-up');
    const last = await hop(back.toString(), { cookie: (first.headers.get('set-cookie') ?? '').split(';')[0] });
    const end = await finished(last.headers.get('location'), (p, body) => call('admin', 'POST', p, body), started.body.data.window_secret);
    assert.match(end, /connect_error=failed/);
    assert.equal(microsoftConnections(), 0);
    assert.deepEqual(ms.asks(new RegExp(VICTIM)), [], 'nothing was asked of that organization');
  });

  test('somebody there who may not grant it for the organization connects nothing, and is told why', async () => {
    const was = ms.signIn;
    try {
      for (const wids of [['b79fbf4d-3ef9-4689-8143-76b194e85509'], ['9b895d92-2cd3-44c7-9d02-a6ac2d5ea5c3'], null]) {
        // An ordinary member; an Application Administrator, who cannot grant what Graph gives an app; and a token that names no roles.
        ms.signIn = { ...was, wids };
        assert.match(await walk('admin'), /connect_error=not_admin/, JSON.stringify(wids));
      }
    } finally {
      ms.signIn = was;
    }
    assert.equal(microsoftConnections(), 0);
  });

  test('an administrator whose sign-in did not grant it for the organization is told to grant it there first', async () => {
    const was = ms.signIn;
    ms.granted.delete(ORG);
    ms.signIn = { ...was, grants: false };
    try {
      assert.match(await walk('admin'), /connect_error=not_granted/);
    } finally {
      ms.signIn = was;
    }
    assert.equal(microsoftConnections(), 0);
  });

  test('what the administrator is asked to approve says it is a Microsoft 365 organization, and which', async () => {
    const started = await call('admin', 'POST', '/connectors/microsoft/start');
    const hop = (address, headers = {}) => fetch(address.replace(AT, portal.origin), { redirect: 'manual', headers });
    const first = await hop(started.body.data.url);
    const back = (await hop(first.headers.get('location'))).headers.get('location');
    const last = await hop(back, { cookie: (first.headers.get('set-cookie') ?? '').split(';')[0] });
    const finish = new URL(last.headers.get('location')).searchParams.get('connect_finish');
    const said = (await call('admin', 'POST', '/connectors/finish', { finish, window_secret: started.body.data.window_secret })).body.data;
    assert.deepEqual({ ...said, confirm: Boolean(said.confirm) }, { confirm: true, service: 'Microsoft Teams', name: 'In a call', company: 'contoso.onmicrosoft.com', account: said.account, presence: true });
    assert.deepEqual((await call('admin', 'POST', '/connectors/confirm', { confirm: said.confirm, connect: false })).body.data, { connect_error: 'declined' });
    assert.equal(microsoftConnections(), 0);
  });

  test('granted: connected, with the people matched by email, and "In a call" off until it is ticked', async () => {
    const end = await walk('admin');
    assert.match(end, /connected=microsoft/, String(end?.text ?? end));
    const { connections } = (await call('admin', 'GET', '/connectors')).body.data;
    assert.equal(connections.length, 1);
    const [c] = connections;
    assert.equal(c.presence, false);
    assert.equal(c.company, 'contoso.onmicrosoft.com');
    const people = (await call('admin', 'GET', `/connectors/${c.id}/people`)).body.data;
    assert.equal(people.people.find((p) => p.id === ids.person).by_email, '66666666-6666-4666-8666-666666666666');
    assert.equal((await call('admin', 'PUT', `/connectors/${c.id}`, { events: [], lines: null, presence: true })).body.data.presence, true);
    // What it is told is nothing else, and a tick for something else is refused.
    assert.equal((await call('admin', 'PUT', `/connectors/${c.id}`, { events: ['missed'], lines: null, presence: true })).status, 422);
    // Kept as it was where it was not sent.
    assert.equal((await call('admin', 'PUT', `/connectors/${c.id}`, { events: [], lines: null })).body.data.presence, true);
    assert.equal((await call('admin', 'POST', `/connectors/${c.id}/test`)).body.data.status, 'done');
  });

  test('the same organization cannot be connected to another account', async () => {
    const end = await walk('boss');
    assert.match(end, /connect_error=taken/);
    assert.equal(portal.inDb("return db.prepare(\"SELECT COUNT(*) AS n FROM connections WHERE provider = 'microsoft'\").get().n"), 1);
  });

  test('each person sees whether it is on for them, and switches it off for themselves alone', async () => {
    assert.deepEqual((await call('user', 'GET', '/my/teams-presence')).body.data, { account: true, on: true });
    assert.deepEqual((await call('user', 'PUT', '/my/teams-presence', { on: false })).body.data, { account: true, on: false });
    assert.equal(portal.inDb(`return db.prepare('SELECT teams_presence FROM users WHERE id = ${ids.person}').get().teams_presence`), 0);
    assert.equal(portal.inDb("return db.prepare(\"SELECT COUNT(*) AS n FROM users WHERE teams_presence = 0\").get().n"), 1, 'nobody else');
    // A staff login with the same number is not that person.
    if (as.support) assert.equal((await call('support', 'PUT', '/my/teams-presence', { on: true })).status, 403);
    assert.equal(portal.inDb(`return db.prepare('SELECT teams_presence FROM users WHERE id = ${ids.person}').get().teams_presence`), 0);
    const logged = portal.inDb("return db.prepare(\"SELECT COUNT(*) AS n FROM audit_log WHERE action = 'teams_presence.off'\").get().n");
    assert.equal(logged, 1);
  });

  test('only the account’s own administrators connect it or tick it, and once it is gone nobody is asked', async () => {
    const [c] = (await call('admin', 'GET', '/connectors')).body.data.connections;
    assert.equal((await call('user', 'PUT', `/connectors/${c.id}${'?tenantId=' + ids.acme}`, { events: [], lines: null, presence: false })).status, 403);
    if (as.support) {
      assert.notEqual((await call('support', 'PUT', `/connectors/${c.id}?tenantId=${ids.acme}`, { events: [], lines: null, presence: false })).status, 200);
      assert.notEqual((await call('support', 'POST', `/connectors/microsoft/start?tenantId=${ids.acme}`)).status, 200);
    }
    const res = await call('boss', 'DELETE', `/connectors/${c.id}`);
    assert.equal(res.status, 404, 'another account’s is not there for them');
    assert.equal((await call('super', 'DELETE', `/connectors/${c.id}?tenantId=${ids.acme}`)).status, 200);
    assert.deepEqual((await call('user', 'GET', '/my/teams-presence')).body.data, { account: false, on: false });
  });
});

after(() => {
  ms.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
