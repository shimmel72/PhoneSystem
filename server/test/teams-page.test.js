import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { ADMIN, SUPER, USER, demoPortal } from './helpers/demo.js';

/**
 * The Teams app (lib/teams-app.js, teams/): one page Microsoft's hosts may show
 * inside Teams, and a tab there that places calls with a key no wider than the
 * browser extension's.
 *
 * What has to hold: nothing of it until the platform's owner has registered the
 * portal at Microsoft; then /teams, at that exact address, may be framed by the
 * hosts Microsoft names and by no other, and every other route there is still
 * refuses to be framed at all; and the tab's key places a call from its own
 * person's phone and does nothing else, never 911 in any form.
 */

const ROOT = path.join(import.meta.dirname, '..');
const PASSWORD = 'demo1234';
const APP_ID = '6b1d4e7a-3c2f-4a51-9e0b-2f7c8d9a1b3e';
const FRAMERS = "frame-ancestors https://teams.microsoft.com https://*.teams.microsoft.com https://*.cloud.microsoft https://*.microsoft365.com https://*.office.com https://outlook.office.com https://outlook.office365.com";

let portal;
let admin;
let boss;
let user;
let ids;

const signIn = async (email) => (await portal.call('/auth/login', { method: 'POST', body: { email, password: PASSWORD } })).body?.token;
const owner = (body) => portal.call('/platform/connectors/microsoft', { method: 'PUT', token: boss, body });
const page = (at, init = {}) => fetch(`${portal.origin}${at}`, { redirect: 'manual', ...init });
const framing = (res) => ({ xfo: res.headers.get('x-frame-options'), ancestors: /frame-ancestors [^;]*/.exec(res.headers.get('content-security-policy') ?? '')?.[0] ?? null });
const shut = { xfo: 'DENY', ancestors: "frame-ancestors 'none'" };

/** The files of a zip, by name. Only what zipFiles writes: stored or deflated, no zip64. */
function unzip(buffer) {
  const files = {};
  let at = 0;
  while (buffer.readUInt32LE(at) === 0x04034b50) {
    const method = buffer.readUInt16LE(at + 8);
    const size = buffer.readUInt32LE(at + 18);
    const nameLength = buffer.readUInt16LE(at + 26);
    const extra = buffer.readUInt16LE(at + 28);
    const name = buffer.subarray(at + 30, at + 30 + nameLength).toString();
    const body = buffer.subarray(at + 30 + nameLength + extra, at + 30 + nameLength + extra + size);
    files[name] = method === 8 ? zlib.inflateRawSync(body) : body;
    at += 30 + nameLength + extra + size;
  }
  return files;
}

before(async () => {
  portal = await demoPortal({ prefix: 'teams-page-', env: { PUBLIC_BASE_URL: 'https://phones.example.com/' } });
  ids = portal.inDb(`
    const u = db.prepare('SELECT id, tenant_id FROM users WHERE email = ?').get('${USER}');
    const line = db.prepare("SELECT id, number FROM extensions WHERE user_id = ? AND status = 'active' ORDER BY CAST(number AS INTEGER)").get(u.id);
    db.prepare('UPDATE tenants SET personal_portal = 1, browser_calling = 1 WHERE id = ?').run(u.tenant_id);
    db.prepare("UPDATE users SET portal_password_at = datetime('now')").run();
    // A phone the simulated switch says is on.
    db.prepare("INSERT INTO devices (id, tenant_id, extension_id, user_id, label, kind, sip_username, sip_password) VALUES (1000, ?, ?, ?, 'My desk phone', 'desk_phone', 'teams-on', 'x')").run(u.tenant_id, line.id, u.id);
    const theirs = db.prepare("SELECT d.id FROM devices d JOIN extensions e ON e.id = d.extension_id WHERE e.tenant_id = ? AND e.user_id != ? LIMIT 1").get(u.tenant_id, u.id);
    return { user: u.id, tenant: u.tenant_id, line: line.number, theirs: theirs.id };`);
  admin = await portal.login(ADMIN);
  boss = await portal.login(SUPER);
  user = await signIn(USER);
  assert.ok(user);
});
after(() => portal?.stop());

describe('before the owner has registered the portal at Microsoft', () => {
  test('there is no tab, no app and no word of either', async () => {
    const res = await page('/teams');
    assert.deepEqual(framing(res), shut, 'framed by nobody');
    assert.doesNotMatch(await res.text(), /MicrosoftTeams\.min\.js/);
    for (const at of ['/teams/tab.js', '/teams/MicrosoftTeams.min.js', '/teams/numbers.js', '/teams/color.png']) {
      const file = await page(at);
      assert.doesNotMatch(file.headers.get('content-type') ?? '', /javascript|image\/png/, at);
    }
    assert.deepEqual((await portal.call('/connectors/teams', { token: admin })).body.data, { offered: false });
    assert.equal((await portal.call('/connectors/teams-app.zip', { token: admin })).status, 404);
    const listed = (await portal.call('/connectors', { token: admin })).body.data;
    assert.deepEqual(listed.services.map((s) => s.id), []);
  });

  test('is registered with the ID Microsoft gives, and its secret is never shown', async () => {
    const wrong = await owner({ enabled: true, client_id: 'not-a-registration', client_secret: 'abc' });
    assert.equal(wrong.status, 422);
    assert.match(wrong.text, /Application \(client\) ID/);
    assert.equal((await owner({ enabled: true, client_id: APP_ID })).status, 422, 'and not without its secret');
    for (const token of [admin, user]) assert.equal((await portal.call('/platform/connectors/microsoft', { method: 'PUT', token, body: { enabled: true, client_id: APP_ID, client_secret: 's' } })).status, 403);
    const saved = await owner({ enabled: true, client_id: APP_ID, client_secret: 'Teams-Secret-Value-1' });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.body.data.has_secret, true);
    assert.doesNotMatch(saved.text, /Teams-Secret-Value-1/);
    const listed = await portal.call('/platform/connectors', { token: boss });
    assert.doesNotMatch(listed.text, /Teams-Secret-Value-1/);
    assert.ok(listed.body.data.some((a) => a.provider === 'microsoft' && a.offered));
    const stored = portal.inDb("return db.prepare(\"SELECT client_secret FROM connector_apps WHERE provider = 'microsoft'\").get().client_secret");
    assert.doesNotMatch(stored, /Teams-Secret-Value-1/, 'kept encrypted');
  });
});

describe('once it is registered', () => {
  test('/teams may be shown by Microsoft’s hosts for Teams and Office, and the rest of what it says is the same', async () => {
    const tab = await page('/teams');
    assert.equal(tab.status, 200);
    assert.deepEqual(framing(tab), { xfo: null, ancestors: FRAMERS });
    const html = await tab.text();
    assert.match(html, /<script src="\/teams\/MicrosoftTeams\.min\.js"><\/script>/);
    assert.doesNotMatch(html, /<script>(?!<)/, 'no script of its own in the page, which the policy would refuse');
    const other = await page('/settings');
    const policy = (res) => res.headers.get('content-security-policy').replace(/frame-ancestors [^;]*/, '');
    assert.equal(policy(tab), policy(other));
    for (const name of ['x-content-type-options', 'referrer-policy', 'cross-origin-opener-policy', 'permissions-policy']) {
      assert.equal(tab.headers.get(name), other.headers.get(name), name);
    }
    // The same page with something after it in the address.
    assert.deepEqual(framing(await page('/teams?from=teams')), { xfo: null, ancestors: FRAMERS });
  });

  test('what the page loads is the library Microsoft publishes, unchanged', async () => {
    const lib = await page('/teams/MicrosoftTeams.min.js');
    assert.equal(lib.status, 200);
    assert.match(lib.headers.get('content-type'), /javascript/);
    const sum = crypto.createHash('sha256').update(Buffer.from(await lib.arrayBuffer())).digest('hex');
    // @microsoft/teams-js 2.60.0, dist/umd/MicrosoftTeams.min.js, from the package npm publishes.
    assert.equal(sum, 'ebe74a6d9409c740bb508a4c83ac82c702808552a0421a5353b8a5c4abdec056');
    const numbers = await (await page('/teams/numbers.js')).text();
    assert.equal(numbers, fs.readFileSync(path.join(ROOT, '..', 'extension', 'numbers.js'), 'utf8'), 'the extension’s own rule for numbers');
    for (const at of ['/teams/tab.js', '/teams/tab.css']) assert.equal((await page(at)).status, 200, at);
  });

  test('every other route there is refuses to be framed by anybody', async () => {
    const script = `
      const { app } = await import('./src/index.js');
      const { mountPath } = await import('./src/middleware/platform-gate.js');
      const all = [];
      const look = (stack, base) => { for (const l of stack) {
        if (l.route) for (const m of Object.keys(l.route.methods)) all.push([m.toUpperCase(), base + (typeof l.route.path === 'string' ? l.route.path : '/x')]);
        else if (l.handle?.stack) look(l.handle.stack, base + mountPath(l));
      } };
      look(app._router.stack, '');
      process.stdout.write('@@' + JSON.stringify(all) + '@@', () => process.exit(0));`;
    const { NODE_PATH, ...env } = process.env;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT, encoding: 'utf8', stdio: 'pipe',
      env: { ...env, DB_PATH: path.join(portal.dir, 'walk.db'), PORT: '0', KNOWN_ADDRESSES_FILE: '/dev/null/x', ASTERISK_DRIVER: 'mock', APPLY_SPOOL: '/dev/null/apply', JWT_SECRET: 'walk-0123456789abcdefghijklmnopqrstuv' },
    });
    const routes = JSON.parse(out.split('@@')[1]);
    assert.ok(routes.length > 600, `only ${routes.length} routes were found`);
    assert.ok(routes.some(([m, p]) => m === 'GET' && p === '/teams'), 'the walk sees the page');
    // The staff directory and SAML sign-on are answered outside /api, or before the gate: framed by nobody either.
    assert.ok(routes.some(([m, p]) => m === 'PATCH' && p === '/scim/v2/Users/:id'), 'the walk sees the staff directory');
    assert.ok(routes.some(([m, p]) => m === 'POST' && p === '/api/sso/saml/:publicId/acs'), 'the walk sees SAML sign-on');
    const near = ['/Teams', '/TEAMS', '/teams/', '/teams/tab.html', '/teams/tab.js', '/teams/numbers.js', '/teams/MicrosoftTeams.min.js', '/teams.html', '/teams%2F', '/teams/x/..', '/api/teams', '/api/connectors/teams', '/api/connectors/teams-app.zip', '/', '/settings', '/login', '/q/abc',
      '/scim/v2', '/scim/v2/', '/scim/v2/Users?filter=x', '/scim/v2/teams', '/api/sso/saml/x/metadata', '/api/sso/saml/x/acs', '/directory', '/settings?tab=you'];
    const asked = [
      ...routes.filter(([m, p]) => !(m === 'GET' && p === '/teams')).map(([m, p]) => [m === '_ALL' ? 'GET' : m, p.replace(/:\w+(\([^)]*\))?/g, '1').replace(/[*^$\\]/g, '')]),
      ...near.map((p) => ['GET', p]),
      ['HEAD', '/'],
    ];
    const framed = [];
    for (let i = 0; i < asked.length; i += 25) {
      await Promise.all(asked.slice(i, i + 25).map(async ([method, at]) => {
        const res = await page(at, { method, ...(['GET', 'HEAD'].includes(method) ? {} : { headers: { 'content-type': 'application/json' }, body: '{}' }) }).catch(() => null);
        if (!res) return;
        await res.arrayBuffer().catch(() => {});
        const f = framing(res);
        if (res.status !== 429 && (f.xfo !== shut.xfo || f.ancestors !== shut.ancestors)) framed.push(`${method} ${at}: ${res.status} ${JSON.stringify(f)}`);
      }));
    }
    assert.deepEqual(framed, []);
  });

  test('the account’s administrators are told of it, and can download the app with this portal in it', async () => {
    const said = (await portal.call('/connectors/teams', { token: admin })).body.data;
    assert.deepEqual(said, { offered: true, calling_on: true, problem: '', download: '/api/connectors/teams-app.zip' });
    assert.equal((await portal.call('/connectors/teams', { token: user })).status, 403, 'not somebody with a page of their own only');
    // The app is downloaded. What is connected is "In a call" (teams-presence.test.js), by approving it at Microsoft.
    assert.deepEqual((await portal.call('/connectors', { token: admin })).body.data.services.map((s) => [s.id, s.presence, s.by_address]), [['microsoft', true, false]]);

    const res = await fetch(`${portal.base}/connectors/teams-app.zip`, { headers: { authorization: `Bearer ${admin}` } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition'), /attachment; filename="[a-z0-9-]*teams-app\.zip"/);
    const files = unzip(Buffer.from(await res.arrayBuffer()));
    assert.deepEqual(Object.keys(files).sort(), ['color.png', 'manifest.json', 'outline.png']);
    const manifest = JSON.parse(files['manifest.json']);
    assert.equal(manifest.manifestVersion, '1.17');
    assert.equal(manifest.id, APP_ID);
    assert.ok(manifest.name.short.length <= 30 && manifest.description.short.length <= 80 && manifest.description.full.length <= 4000);
    assert.deepEqual(manifest.staticTabs, [{ entityId: 'calls', name: 'Calls', contentUrl: 'https://phones.example.com/teams', websiteUrl: 'https://phones.example.com/teams', scopes: ['personal'] }]);
    assert.deepEqual(manifest.validDomains, ['phones.example.com']);
    assert.match(manifest.accentColor, /^#[0-9a-fA-F]{6}$/);
    // No microphone, no camera, no sign-in with the person's Microsoft account.
    assert.equal(manifest.devicePermissions, undefined);
    assert.equal(manifest.permissions, undefined);
    assert.equal(manifest.webApplicationInfo, undefined);
    const side = (png) => [png.readUInt32BE(16), png.readUInt32BE(20)];
    assert.deepEqual(side(files['color.png']), [192, 192]);
    assert.deepEqual(side(files['outline.png']), [32, 32]);
    assert.doesNotMatch(JSON.stringify(manifest), /Teams-Secret-Value-1/);

    // Teams opens nothing but https at a name, so an address that is not one is said, not made.
    const refused = portal.inDb(`
      const { teamsAppZip } = await import('./src/lib/teams-app.js');
      return ['http://phones.example.com', 'https://10.0.0.4', 'https://phones.example.com:8443', ''].map((address) => {
        try { teamsAppZip({ name: 'X', address }); return 'made'; } catch (err) { return err.status; }
      });`);
    assert.deepEqual(refused, [409, 409, 409, 409]);
  });

  test('Support and Read-only staff download it for a customer as the zip it is, and Billing does not', async () => {
    // The platform's gate lets only the routes it knows answer with a file through
    // (lib/platform-policy.js FILES); any other non-JSON answer it turns into a refusal.
    const got = {};
    for (const role of ['platform_support', 'platform_readonly', 'platform_billing']) {
      const email = `${role}@platform.demo.com`;
      const made = await portal.call('/staff', { token: boss, method: 'POST', body: { email, name: role, password: 'violet harbour kettle 9', role } });
      assert.equal(made.status, 201, made.text);
      const signed = await portal.call('/auth/login', { method: 'POST', body: { email, password: 'violet harbour kettle 9' } });
      const res = await fetch(`${portal.base}/connectors/teams-app.zip?tenantId=${ids.tenant}`, { headers: { authorization: `Bearer ${signed.body.token}` } });
      got[role] = [res.status, res.headers.get('content-type')?.split(';')[0]];
      if (res.status === 200) assert.deepEqual(Object.keys(unzip(Buffer.from(await res.arrayBuffer()))).sort(), ['color.png', 'manifest.json', 'outline.png']);
    }
    assert.deepEqual(got, { platform_support: [200, 'application/zip'], platform_readonly: [200, 'application/zip'], platform_billing: [403, 'application/json'] });
  });
});

describe('the tab’s key', () => {
  let key;
  before(async () => {
    const code = (await portal.call('/calling-browsers/code', { method: 'POST', token: user })).body.data.code;
    const made = await portal.call('/click/connect', { method: 'POST', body: { code, name: 'Microsoft Teams' } });
    assert.equal(made.status, 201, made.text);
    key = made.body.data.token;
  });

  test('is a connected browser like any other, which its person and the administrators see and end', async () => {
    const mine = (await portal.call('/calling-browsers', { token: user })).body.data.browsers;
    assert.ok(mine.some((b) => b.name === 'Microsoft Teams'));
    assert.equal((await portal.call('/click/me', { token: key })).status, 200);
  });

  test('places a call from its own person’s phone, and never on a colleague’s', async () => {
    const placed = await portal.call('/click/call', { method: 'POST', token: key, body: { to: '(216) 555-0143' } });
    assert.equal(placed.status, 200, placed.text);
    assert.equal(placed.body.data.state, 'ringing');
    const theirs = await portal.call('/click/call', { method: 'POST', token: key, body: { to: '2165550143', device_id: ids.theirs } });
    assert.equal(theirs.status, 422);
  });

  test('never dials 911, 933, 988, 711 or any short number, however it is written', async () => {
    for (const to of ['911', '+1911', '1911', '9911', '933', '988', '+1988', '711', '112', '999', '411', '*67911', '*69', '1001', '#911', '9-1-1', '(911)', '+911']) {
      const res = await portal.call('/click/call', { method: 'POST', token: key, body: { to } });
      assert.equal(res.status, 422, `${to}: ${res.text}`);
    }
  });

  test('opens nothing of the portal itself', async () => {
    for (const at of ['/my', '/cdrs', '/voicemail', '/connectors/teams', '/connectors/teams-app.zip', '/calling-browsers', '/live/stream', '/auth/me']) {
      assert.equal((await portal.call(at, { token: key })).status, 401, at);
    }
    assert.equal((await portal.call('/system/originate', { method: 'POST', token: key, body: { from: ids.line, to: '2165550143' } })).status, 401);
  });

  test('is held to the limits of every click to call', async () => {
    const statuses = [];
    for (let n = 0; n < 12; n += 1) statuses.push((await portal.call('/click/call', { method: 'POST', token: key, body: { to: `216555${String(1000 + n)}` } })).status);
    assert.ok(statuses.includes(429), `ten a minute at most: ${statuses}`);
  });
});

describe('switched off again by the owner', () => {
  test('the page is framed by nobody and the app is gone from the account’s page', async () => {
    assert.equal((await owner({ enabled: false, client_id: APP_ID })).status, 200);
    assert.deepEqual(framing(await page('/teams')), shut);
    assert.deepEqual((await portal.call('/connectors/teams', { token: admin })).body.data, { offered: false });
    assert.equal((await portal.call('/connectors/teams-app.zip', { token: admin })).status, 404);
  });
});
