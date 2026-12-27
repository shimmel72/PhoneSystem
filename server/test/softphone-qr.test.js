import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { demoPortal, ADMIN, SUPER, USER } from './helpers/demo.js';
import { qrModules, qrPath } from '../src/lib/qr.js';

/**
 * Setting up a softphone by scanning a code (lib/setup-code.js, lib/qr.js and
 * /prov/app/<code>).
 *
 * What has to hold: the picture holds an address and never the password; the
 * address works once, for ten minutes, and only for the device it was made
 * for as that device was; a browser or a chat preview opening it neither sees
 * the settings nor uses it up; and nobody but the people who may read that
 * device's password can make one.
 */

let portal;
let device;
let adminId;
const LINPHONE = { 'user-agent': 'LinphoneAndroid/6.0.0 (Pixel) LinphoneSDK/5.4.0', 'x-forwarded-proto': 'https' };

before(async () => {
  portal = await demoPortal({
    prefix: 'softphone-qr-',
    env: { SIP_REGISTRAR_HOST: 'sip.example.test', PUBLIC_BASE_URL: 'https://portal.example.test', PROVISIONING_RATE_LIMIT: '1000' },
  });
  adminId = portal.inDb(`return db.prepare("SELECT id FROM users WHERE email = '${ADMIN}'").get().id`);
  device = await add({ label: 'Talia & "Co" <mobile>', transport: 'transport-tls' });
});
after(() => portal?.stop());

const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });
async function add(fields) {
  const r = await as(ADMIN, '/devices', { method: 'POST', body: { kind: 'softphone', user_id: adminId, ...fields } });
  assert.equal(r.status, 201, r.text);
  return r.body.data;
}
const make = async (id = device.id, email = ADMIN) => as(email, `/devices/${id}/setup-code`, { method: 'POST', body: { address_seen: true } });
const state = async (id = device.id) => (await as(ADMIN, `/devices/${id}/setup-code`)).body.data;
/** Fetches the address in a code the way a phone would, from this test's own server. */
async function fetchCode(url, { headers = LINPHONE, method = 'GET' } = {}) {
  const res = await fetch(portal.origin + new URL(url).pathname, { headers, method });
  return { status: res.status, type: res.headers.get('content-type') ?? '', cache: res.headers.get('cache-control') ?? '', text: await res.text() };
}
const entry = (xml, name) => xml.match(new RegExp(`<entry name="${name}" overwrite="true">([^<]*)</entry>`))?.[1];
const passwordOf = (id) =>
  portal.inDb(`const { decrypt } = await import('./src/lib/secrets.js'); return decrypt(db.prepare('SELECT sip_password FROM devices WHERE id = ?').get(${id}).sip_password)`);

describe('the picture', () => {
  // Three drawings that two independent readers agreed on when this was
  // written, one of each kind of size: small, with one alignment square, and
  // large enough for the size to be written in it.
  test('draws what a scanner reads', () => {
    const print = (text) => {
      const g = qrModules(text);
      return [g.length, createHash('sha256').update(g.map((r) => r.map((v) => (v ? 1 : 0)).join('')).join('\n')).digest('hex').slice(0, 24)];
    };
    assert.deepEqual(print('x'), [21, '1968f60e7135599755aeeb18']);
    assert.deepEqual(print(`https://portal.example.test/prov/app/${'A'.repeat(32)}`), [37, '77d0ce5bba451120d918fd07']);
    assert.deepEqual(print('é'.repeat(200)), [77, '68017767791728fff17fa359']);
  });

  test('is drawn with white around it, and says when there is too much to draw', () => {
    const { size, path } = qrPath('x');
    assert.equal(size, 29);
    assert.match(path, /^M4 4h7v1h-7z/);
    assert.throws(() => qrModules('x'.repeat(667)), /Too much/);
  });
});

describe('a code', () => {
  test('asks for the 911 step first', async () => {
    const r = await as(ADMIN, `/devices/${device.id}/setup-code`, { method: 'POST', body: {} });
    assert.equal(r.status, 422);
    assert.match(r.body.error, /911/);
    assert.equal((await state()).state, 'none');
  });

  test('holds an address, and nothing kept or logged holds the code', async () => {
    const r = await make();
    assert.equal(r.status, 201);
    const { url, picture, state: now, seconds_left } = r.body.data;
    assert.match(url, /^https:\/\/portal\.example\.test\/prov\/app\/[A-Za-z0-9_-]{32}$/);
    assert.equal(now, 'waiting');
    assert.ok(seconds_left > 590 && seconds_left <= 600);
    assert.deepEqual(picture, qrPath(url));
    assert.ok(!r.text.includes(passwordOf(device.id)), 'the password is not in the answer');
    const code = url.split('/').pop();
    const kept = portal.inDb(`return JSON.stringify([db.prepare('SELECT * FROM setup_codes').all(), db.prepare('SELECT * FROM audit_log').all()])`);
    assert.ok(!kept.includes(code));
    assert.match(kept, /device\.setup_code_made/);
    assert.ok(!(await as(ADMIN, `/devices/${device.id}/setup-code`)).text.includes(code), 'asked again, it is not shown');
  });

  test('gives Linphone its settings, once', async () => {
    const { url } = (await make()).body.data;
    const first = await fetchCode(url);
    assert.equal(first.status, 200);
    assert.match(first.type, /application\/xml/);
    assert.match(first.cache, /no-store/);
    assert.equal(entry(first.text, 'reg_proxy'), '&lt;sip:sip.example.test:5061;transport=tls&gt;');
    assert.equal(entry(first.text, 'username'), device.sip_username);
    assert.equal(entry(first.text, 'passwd'), passwordOf(device.id));
    assert.equal(entry(first.text, 'media_encryption'), 'srtp');
    // Without this the app asks again at every start, for a code that is gone.
    assert.equal(entry(first.text, 'transient_provisioning'), '1');
    const second = await fetchCode(url);
    assert.equal(second.status, 404);
    assert.ok(!second.text.includes('passwd'));
    const now = await state();
    assert.equal(now.state, 'used');
    assert.match(now.used_agent, /Linphone/);
    assert.ok(now.used_at && now.used_ip);
    assert.equal(portal.inDb(`return db.prepare("SELECT count(*) n FROM audit_log WHERE action = 'device.setup_code_used' AND entity_id = '${device.id}' AND tenant_id = 1").get().n`), 1);
  });

  test('gives it to one of two asking at the same moment', async () => {
    const { url } = (await make()).body.data;
    const answers = await Promise.all(Array.from({ length: 8 }, () => fetchCode(url)));
    assert.equal(answers.filter((a) => a.status === 200).length, 1);
  });

  test('is not used up, or answered with the settings, by a browser, a preview or a HEAD', async () => {
    const { url } = (await make()).body.data;
    const pages = [];
    for (const agent of ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 'WhatsApp/2.24', '']) {
      const r = await fetchCode(url, { headers: { 'x-forwarded-proto': 'https', 'user-agent': agent } });
      assert.match(r.type, /text\/html/);
      assert.ok(!r.text.includes(device.sip_username));
      pages.push(r.text);
    }
    // The page does not tell a good code from an invented one.
    const invented = await fetchCode(url.replace(/.{32}$/, 'A'.repeat(32)), { headers: { 'x-forwarded-proto': 'https', 'user-agent': 'Mozilla/5.0' } });
    assert.equal(invented.text, pages[0]);
    await fetchCode(url, { method: 'HEAD' });
    // The header newer versions send, and the name one gives while starting.
    assert.equal((await fetchCode(url, { headers: { 'x-forwarded-proto': 'https', 'user-agent': 'Unknown' } })).status, 200);
    const again = (await make()).body.data.url;
    assert.equal((await fetchCode(again, { headers: { 'x-forwarded-proto': 'https', 'user-agent': 'Branded/1', 'x-linphone-provisioning': '1' } })).status, 200);
  });

  test('is refused without encryption, and still good afterwards', async () => {
    const { url } = (await make()).body.data;
    const plain = await fetchCode(url, { headers: { ...LINPHONE, 'x-forwarded-proto': 'http' } });
    assert.equal(plain.status, 403);
    assert.ok(!plain.text.includes(device.sip_username));
    assert.equal((await fetchCode(url)).status, 200);
  });

  test('ends when another is made, the button is pressed, ten minutes pass or the password changes', async () => {
    const first = (await make()).body.data.url;
    const second = (await make()).body.data.url;
    assert.equal((await fetchCode(first)).status, 404);
    assert.equal((await as(ADMIN, `/devices/${device.id}/setup-code`, { method: 'DELETE' })).body.data.state, 'none');
    assert.equal((await fetchCode(second)).status, 404);

    const third = (await make()).body.data.url;
    portal.inDb(`db.prepare("UPDATE setup_codes SET expires_at = datetime('now', '-1 second') WHERE device_id = ?").run(${device.id})`);
    assert.equal((await fetchCode(third)).status, 404);
    assert.equal((await state()).state, 'expired');

    const fourth = (await make()).body.data.url;
    await as(ADMIN, `/devices/${device.id}/regenerate-secret`, { method: 'POST' });
    assert.equal((await fetchCode(fourth)).status, 404);
  });

  test('ends when the device is switched off, changes hands, or its account is cancelled', async () => {
    const other = portal.inDb(`return db.prepare("SELECT u.id FROM users u JOIN extensions e ON e.user_id = u.id WHERE u.tenant_id = 1 AND u.id != ${adminId} ORDER BY u.id LIMIT 1").get().id`);
    const url = (await make()).body.data.url;
    const change = (sql) => portal.inDb(`db.prepare("${sql}").run()`);
    for (const [now, back] of [
      [`UPDATE devices SET status = 'disabled' WHERE id = ${device.id}`, `UPDATE devices SET status = 'active' WHERE id = ${device.id}`],
      [`UPDATE devices SET user_id = ${other} WHERE id = ${device.id}`, `UPDATE devices SET user_id = ${adminId} WHERE id = ${device.id}`],
      [`UPDATE tenants SET status = 'cancelled' WHERE id = 1`, `UPDATE tenants SET status = 'active' WHERE id = 1`],
    ]) {
      change(now);
      assert.equal((await fetchCode(url)).status, 404, now);
      change(back);
    }
    assert.equal((await fetchCode(url)).status, 200, 'and it was never used up by the refusals');
  });
});

describe('the person it is for', () => {
  test('switched off: the code out is dead, and no other can be made; the same for their line', async () => {
    const sofia = portal.inDb(`return db.prepare("SELECT u.id, e.id AS line FROM users u JOIN extensions e ON e.user_id = u.id WHERE u.tenant_id = 1 AND u.role = 'customer_user' AND u.email != '${USER}' AND u.status = 'active' AND e.status = 'active' GROUP BY u.id HAVING count(*) = 1 ORDER BY u.id LIMIT 1").get()`);
    const own = await add({ label: 'Hers', user_id: sofia.id });
    const login = (status) => as(ADMIN, `/users/${sofia.id}`, { method: 'PATCH', body: { status } });
    const first = (await make(own.id)).body.data.url;
    assert.equal((await login('disabled')).status, 200);
    assert.equal(portal.inDb(`return db.prepare('SELECT status FROM devices WHERE id = ${own.id}').get().status`), 'active', 'the device itself says nothing');
    const refused = await fetchCode(first);
    assert.equal(refused.status, 404);
    assert.ok(!refused.text.includes('passwd'));
    const again = await make(own.id);
    assert.equal(again.status, 409);
    assert.match(again.body.error, /login is switched off/);
    assert.equal((await login('active')).status, 200);
    assert.equal((await fetchCode(first)).status, 404, 'and does not come back with the login');
    // Written off some other way than by the button: the code asks for itself.
    for (const [table, id] of [['users', sofia.id], ['extensions', sofia.line]]) {
      const { url } = (await make(own.id)).body.data;
      const was = portal.inDb(`const s = db.prepare('SELECT status FROM ${table} WHERE id = ${id}').get().status; db.prepare("UPDATE ${table} SET status = 'disabled' WHERE id = ${id}").run(); return s`);
      assert.equal((await fetchCode(url)).status, 404, table);
      portal.inDb(`db.prepare("UPDATE ${table} SET status = '${was}' WHERE id = ${id}").run()`);
      assert.equal((await fetchCode(url)).status, 200, table);
    }
  });
});

describe('who and what', () => {
  test('another account can neither make one, see one nor end one', async () => {
    const elsewhere = portal.inDb(`return db.prepare("SELECT email FROM users WHERE tenant_id = 2 AND role = 'customer_admin' AND status = 'active' LIMIT 1").get().email`);
    await make();
    for (const method of ['GET', 'POST', 'DELETE']) {
      const r = await as(elsewhere, `/devices/${device.id}/setup-code`, { method, ...(method === 'POST' ? { body: { address_seen: true } } : {}) });
      assert.ok([403, 404].includes(r.status), `${method} ${r.status}`);
    }
    assert.equal((await state()).state, 'waiting');
  });

  test('a plain user can for their own softphone and not for a colleague’s', async () => {
    const r = await make(device.id, USER);
    assert.equal(r.status, 403);
    const own = await add({ label: 'Their own', user_id: portal.inDb(`return db.prepare("SELECT id FROM users WHERE email = '${USER}'").get().id`) });
    assert.equal((await make(own.id, USER)).status, 201);
  });

  test('staff may, as with the password it leads to', async () => {
    assert.equal((await make(device.id, SUPER)).status, 201);
  });

  test('only a softphone somebody would otherwise type the settings into', async () => {
    const ids = portal.inDb(`return Object.fromEntries(['desk_phone', 'mobile'].map((k) => [k, db.prepare("SELECT id FROM devices WHERE tenant_id = 1 AND kind = ? LIMIT 1").get(k)?.id]))`);
    for (const id of Object.values(ids).filter(Boolean)) {
      assert.equal((await make(id)).status, 409);
      assert.match((await state(id)).problem, /Only a softphone/);
    }
    const ws = await add({ label: 'On a socket', transport: 'transport-wss' });
    assert.match((await make(ws.id)).body.error, /TLS/);
  });

  test('a phone on plain UDP is not told to encrypt its sound, which the switch would refuse', async () => {
    const udp = await add({ label: 'On UDP', transport: 'transport-udp' });
    const xml = (await fetchCode((await make(udp.id)).body.data.url)).text;
    assert.equal(entry(xml, 'media_encryption'), 'none');
    assert.equal(entry(xml, 'reg_proxy'), '&lt;sip:sip.example.test:5060;transport=udp&gt;');
  });

  test('says so when the portal has no https address to put in it', () => {
    const say = (value) =>
      portal.inDb(`process.env.SIP_REGISTRAR_HOST = 'sip.example.test'; process.env.PUBLIC_BASE_URL = ${JSON.stringify(value)};
        const { whyNoCode } = await import('./src/lib/setup-code.js');
        return whyNoCode(db.prepare('SELECT * FROM devices WHERE id = ${device.id}').get())`);
    assert.match(say(''), /PUBLIC_BASE_URL/);
    assert.match(say('http://portal.example.test'), /not https/);
    assert.equal(say('https://portal.example.test/'), '');
  });
});
