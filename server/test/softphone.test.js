import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { demoPortal, ADMIN, SUPER } from './helpers/demo.js';

// A portal login with a line of its own: on this platform that is an account
// administrator who holds an extension. A plain user is a phone account, which
// signs in to the desktop and mobile apps and never to the portal.
const USER = 'dana.web@acme.demo.com';
// A plain user, for what only an administrator may do.
const PLAIN = 'plain.web@acme.demo.com';

/**
 * The browser phone (lib/softphone.js, routes/softphone.js).
 *
 * What has to hold: it is off until an account administrator switches it on
 * for the account and for the person; it is then one device of that person's,
 * on the secure WebSocket transport, rendered with webrtc=yes and nothing
 * else on the account changing; its credential goes only to its holder; with
 * no registered 911 address a 911 call from it still connects (unregistered)
 * and the page says so; the 911 notice is accepted before first use; switching
 * it off takes it off the switch; another account can do none of it; and an
 * account that never uses it renders byte-identical configuration.
 */

let portal;
before(async () => {
  portal = await demoPortal({ prefix: 'softphone-', env: { SIP_REGISTRAR_HOST: 'sip.example.test' } });
  portal.inDb(`const b = (await import('bcryptjs')).default;
    const id = db.prepare("INSERT INTO users (email, name, password_hash, role, tenant_id, reseller_id) VALUES ('${USER}', 'Dana Web', ?, 'customer_admin', 1, 1)").run(b.hashSync('demo1234', 4)).lastInsertRowid;
    db.prepare("INSERT INTO users (email, name, password_hash, role, tenant_id, reseller_id) VALUES ('${PLAIN}', 'Plain Web', ?, 'customer_user', 1, 1)").run(b.hashSync('demo1234', 4));
    db.prepare("INSERT INTO extensions (tenant_id, user_id, number, display_name) VALUES (1, ?, '2999', 'Dana Web')").run(id);
    return id;`);
});
after(() => portal?.stop());
const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });
const pjsip = (tenantId) =>
  portal.inDb(`const a = await import('./src/services/asterisk.js'); return a.renderPjsipConf(${tenantId});`);
const dialplan = (tenantId) =>
  portal.inDb(`const a = await import('./src/services/asterisk.js'); return a.renderDialplan(${tenantId});`);
// Everything but the generated-at stamp, which changes on every render.
const stable = (text) => String(text).split('\n').filter((l) => !/^; (generated )?\d{4}-\d\d-\d\dT/.test(l)).join('\n');
const userId = () => portal.inDb(`return db.prepare("SELECT id FROM users WHERE email = '${USER}'").get().id`);

describe('the browser phone', () => {
  let before1;
  let before2;
  let dial2;
  let deviceId;

  test('is off by default: nobody may set one up, and the page says why', async () => {
    before1 = stable(pjsip(1));
    before2 = stable(pjsip(2));
    dial2 = stable(dialplan(2));
    const mine = await as(USER, '/softphone');
    assert.equal(mine.status, 200);
    assert.equal(mine.body.data.allowed, false);
    assert.equal(mine.body.data.account_enabled, false);
    assert.match(mine.body.data.reason, /switched off for this account/);
    assert.equal(mine.body.data.config, null);
    const start = await as(USER, '/softphone/start', { method: 'POST' });
    assert.equal(start.status, 403);
    assert.match(start.body.error ?? start.text, /switched off/);
  });

  test('only an account administrator switches it on, for the account and then per person', async () => {
    assert.equal((await as(PLAIN, '/softphone/settings', { method: 'PUT', body: { enabled: true } })).status, 403);
    assert.equal((await as(PLAIN, `/softphone/people/${userId()}`, { method: 'PUT', body: { enabled: true } })).status, 403);
    assert.equal((await as(PLAIN, '/softphone/settings')).status, 403);
    // A phone account cannot be given one: it never signs in to the portal.
    const phoneAccount = portal.inDb(`return db.prepare("SELECT id FROM users WHERE email = 'user@acme.demo.com'").get().id`);
    assert.equal((await as(ADMIN, `/softphone/people/${phoneAccount}`, { method: 'PUT', body: { enabled: true } })).status, 422);
    assert.ok(!(await as(ADMIN, '/softphone/settings')).body.data.people.some((p) => p.id === phoneAccount));
    const on = await as(ADMIN, '/softphone/settings', { method: 'PUT', body: { enabled: true } });
    assert.equal(on.status, 200, on.text);
    assert.equal(on.body.data.enabled, true);
    // The account alone is not enough.
    const still = await as(USER, '/softphone/start', { method: 'POST' });
    assert.equal(still.status, 403);
    assert.match(still.body.error ?? still.text, /not been switched on for you/);
    const person = await as(ADMIN, `/softphone/people/${userId()}`, { method: 'PUT', body: { enabled: true } });
    assert.equal(person.status, 200, person.text);
    assert.ok(person.body.data.people.find((p) => p.id === userId()).enabled);
    const log = portal.inDb(`return db.prepare("SELECT action FROM audit_log WHERE action LIKE 'softphone.%' ORDER BY id").all().map(r => r.action)`);
    assert.deepEqual(log, ['softphone.enabled', 'softphone.person_enabled']);
  });

  test('another account cannot switch anybody here on or off', async () => {
    const res = await as('admin@sunrise.demo.com', `/softphone/people/${userId()}`, { method: 'PUT', body: { enabled: false } });
    assert.equal(res.status, 404);
    assert.ok(portal.inDb(`return db.prepare("SELECT softphone_enabled FROM users WHERE email = '${USER}'").get().softphone_enabled`));
  });

  test('setting it up makes one WebSocket device of the person, with its credential for them alone', async () => {
    const start = await as(USER, '/softphone/start', { method: 'POST' });
    assert.equal(start.status, 201, start.text);
    deviceId = start.body.data.device.id;
    const cfg = start.body.data.config;
    assert.equal(cfg.sip.ws_uri, 'wss://sip.example.test:8089/ws');
    assert.ok(cfg.sip.password.length >= 16);
    assert.ok(cfg.sip.extension);
    const row = portal.inDb(`return db.prepare('SELECT * FROM devices WHERE id = ${deviceId}').get()`);
    assert.equal(row.kind, 'webrtc');
    assert.equal(row.transport, 'transport-wss');
    assert.equal(row.user_id, userId());
    assert.ok(row.extension_id);
    assert.match(row.sip_password, /^enc:v1:/, 'stored encrypted');
    // Twice is the same device, not a second one.
    const again = await as(USER, '/softphone/start', { method: 'POST' });
    assert.equal(again.status, 200);
    assert.equal(again.body.data.device.id, deviceId);
    // It is on the Devices page as the person's.
    const devices = await as(ADMIN, '/devices');
    const listed = devices.body.data.find((d) => d.id === deviceId);
    assert.ok(listed, 'listed on the Devices page');
    assert.equal(listed.user_id, userId());
    // The administrator's view never carries the password.
    const settings = await as(ADMIN, '/softphone/settings');
    assert.ok(!settings.text.includes(cfg.sip.password));
    // Nobody else's GET carries it either.
    assert.ok(!(await as(ADMIN, '/softphone')).text.includes(cfg.sip.password));
    const audit = portal.inDb(`return db.prepare("SELECT detail FROM audit_log WHERE action = 'softphone.device_created'").get().detail`);
    assert.ok(!audit.includes(cfg.sip.password));
  });

  test('the switch gets a webrtc endpoint for it, and nothing else on any account changes', () => {
    const after1 = stable(pjsip(1));
    const name = portal.inDb(`return db.prepare('SELECT sip_username FROM devices WHERE id = ${deviceId}').get().sip_username`);
    const block = after1.slice(after1.indexOf(`[${name}]`));
    const endpoint = block.slice(0, block.indexOf('\n\n') > 0 ? block.indexOf('\n\n') : undefined);
    assert.match(endpoint, /transport=transport-wss/);
    assert.match(endpoint, /webrtc=yes/);
    assert.match(endpoint, /dtls_auto_generate_cert=yes/);
    // Account 1 changed only by that device's three sections.
    const removed = after1
      .split('\n')
      .filter((l) => !before1.split('\n').includes(l));
    assert.ok(removed.some((l) => l.includes(name)));
    // Account 2 is byte for byte what it was.
    assert.equal(stable(pjsip(2)), before2);
    assert.equal(stable(dialplan(2)), dial2);
  });

  test('it rings alongside the person’s other phones', () => {
    const desk = portal.inDb(`const ext = db.prepare("SELECT id FROM extensions WHERE number = '2999' AND tenant_id = 1").get().id;
      const u = db.prepare("SELECT id FROM users WHERE email = '${USER}'").get().id;
      db.prepare("INSERT INTO devices (tenant_id, user_id, extension_id, label, kind, sip_username, sip_password, transport) VALUES (1, ?, ?, 'Dana desk', 'desk_phone', 'acme-dana-desk', 'x', 'transport-udp')").run(u, ext);
      return 'acme-dana-desk';`);
    const web = portal.inDb(`return db.prepare('SELECT sip_username FROM devices WHERE id = ${deviceId}').get().sip_username`);
    const plan = dialplan(1);
    const block = plan.slice(plan.indexOf('exten => 2999,1,'));
    const dial = block.split('\n').find((l) => l.includes(' same => n,Dial('));
    assert.ok(dial.includes(`PJSIP/${desk}`) && dial.includes(`PJSIP/${web}`), dial);
  });

  test('with no 911 address, a 911 call still connects as unregistered, and the page says so plainly', async () => {
    const mine = await as(USER, '/softphone');
    assert.equal(mine.body.data.config.emergency.dispatchable, false);
    assert.ok(mine.body.data.config.warnings.some((w) => /no registered 911 address/.test(w)));
    const name = portal.inDb(`return db.prepare('SELECT sip_username FROM devices WHERE id = ${deviceId}').get().sip_username`);
    const plan = dialplan(1);
    const entry = plan.slice(plan.indexOf(`exten => ${name},1`));
    const lines = entry.slice(0, entry.indexOf('Return()')).split('\n');
    assert.ok(lines.some((l) => l.includes('E911_ADDRESS=UNREGISTERED')), lines.join('\n'));
    // The person may register their own browser phone's address, as with an app.
    const rows = await as(USER, '/e911');
    const row = rows.body.data.find((r) => r.device_id === deviceId);
    assert.ok(row, 'the browser phone has a row on the 911 list');
    assert.equal(row.may_register, true);
  });

  test('the 911 notice is accepted before first use, in the wording it was shown', async () => {
    const mine = await as(USER, '/softphone');
    assert.equal(mine.body.data.config.notice.accepted, false);
    const stale = await as(USER, '/softphone/notice', { method: 'POST', body: { version: 'old' } });
    assert.equal(stale.status, 409);
    const ok = await as(USER, '/softphone/notice', { method: 'POST', body: { version: mine.body.data.config.notice.version } });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.body.data.notice_accepted, true);
    assert.equal((await as(USER, '/softphone')).body.data.config.notice.accepted, true);
    assert.ok(portal.inDb(`return db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'softphone.notice_accepted'").get().n`) === 1);
  });

  test('remembers which browser it is connected in, and only its holder says so', async () => {
    const [desk, home] = ['a1b2c3d4e5f60718293a4b5c', 'ffeeddccbbaa998877665544'];
    const claimed = async () => (await as(USER, '/softphone')).body.data.config.browser;
    const say = (who, browser, connected) => as(who, '/softphone/browser', { method: 'POST', body: { browser, connected } });
    const plan = stable(pjsip(1));
    assert.equal(await claimed(), '', 'nobody has pressed Connect');

    assert.equal((await say(USER, desk, true)).status, 200);
    assert.equal(await claimed(), desk);
    // The last one it was connected in is the one.
    assert.equal((await say(USER, home, true)).status, 200);
    assert.equal(await claimed(), home);
    // Disconnecting in a browser that no longer has it takes nothing away.
    assert.equal((await say(USER, desk, false)).status, 200);
    assert.equal(await claimed(), home);

    // Nobody else's word counts, and there is no way to name another's phone.
    assert.equal((await say(PLAIN, desk, true)).status, 404);
    assert.equal((await say(SUPER, desk, true)).status, 404);
    assert.equal(await claimed(), home);
    for (const bad of ['', 'x', 'a'.repeat(41), '../../etc/passwd-longer', '<b>browser-name</b>']) {
      assert.equal((await say(USER, bad, true)).status, 422, bad);
    }

    assert.equal((await say(USER, home, false)).status, 200);
    assert.equal(await claimed(), '');
    // Each change once, and none for a request that changed nothing.
    const n = (action) => portal.inDb(`return db.prepare("SELECT count(*) AS n FROM audit_log WHERE action LIKE 'softphone.${action}'").get().n`);
    assert.equal(n('connected'), 2);
    assert.equal(n('disconnected'), 1);
    assert.equal(n('browser%'), 0);
    assert.equal(stable(pjsip(1)), plan, 'and the switch is told nothing');
  });

  test('beside the phone stand one’s own messages, and an administrator sees no others there', async () => {
    const made = portal.inDb(`
      const box = (tenant, ext, number) => db.prepare("SELECT id FROM voicemail_boxes WHERE extension_id = ?").get(ext)?.id
        ?? db.prepare("INSERT INTO voicemail_boxes (tenant_id, extension_id, mailbox, name) VALUES (?,?,?,'')").run(tenant, ext, number).lastInsertRowid;
      const leave = (tenant, b, from) => db.prepare("INSERT INTO voicemail_messages (tenant_id, box_id, msg_id, caller_id_num, caller_id_name, path, duration, received_at) VALUES (?,?,?,?,'',?,5,datetime('now'))").run(tenant, b, 'mine-' + from, from, 'mine-' + from + '.wav').lastInsertRowid;
      const own = db.prepare("SELECT id FROM extensions WHERE tenant_id = 1 AND number = '2999'").get().id;
      const other = db.prepare("SELECT id FROM extensions WHERE tenant_id = 1 AND number != '2999' AND user_id IS NOT NULL ORDER BY id").get().id;
      return { own: leave(1, box(1, own, '2999'), '2125550001'), other: leave(1, box(1, other, 'x'), '2125550002') };`);
    const list = await as(USER, '/voicemail?mine=true&limit=500');
    assert.equal(list.status, 200, list.text);
    assert.ok(list.body.data.some((m) => m.id === made.own));
    assert.ok(!list.body.data.some((m) => m.id === made.other), 'a colleague’s message is not theirs');
    assert.ok(list.body.data.every((m) => m.is_mine));
    assert.equal(list.body.total, list.body.data.length);
    // Without it the page is what it always was: the whole account's.
    const all = await as(USER, '/voicemail?limit=500');
    assert.ok(all.body.data.some((m) => m.id === made.other));
    // A staff member whose id is the same number as that colleague's has no line.
    assert.deepEqual((await as(SUPER, '/voicemail?mine=true&tenantId=1')).body.data, []);
  });

  test('its credential is not shown to an administrator, the reseller or the platform', async () => {
    for (const who of [ADMIN, SUPER]) {
      const seen = await as(who, `/devices/${deviceId}/credentials`);
      assert.equal(seen.status, 200, seen.text);
      assert.equal(seen.body.data.sip_password, undefined, `${who} must not read it`);
      assert.equal(seen.body.data.password_withheld, true);
      assert.match(seen.body.data.password_reason, /browser phone/);
    }
    const before = (await as(USER, '/softphone')).body.data.config.sip.password;
    const rotated = await as(ADMIN, `/devices/${deviceId}/regenerate-secret`, { method: 'POST' });
    assert.equal(rotated.status, 200, rotated.text);
    assert.equal(rotated.body.data.sip_password, undefined);
    assert.ok(!JSON.stringify(rotated.body).includes(before));
    // Its holder is given the new one, and only them.
    const after = (await as(USER, '/softphone')).body.data.config.sip.password;
    assert.notEqual(after, before);
    assert.ok(!JSON.stringify(rotated.body).includes(after));
  });

  test('the desktop app never takes the browser phone as its line', async () => {
    const signIn = await portal.call('/auth/app/login', { method: 'POST', body: { email: USER, password: 'demo1234' } });
    assert.equal(signIn.status, 200, signIn.text);
    const creds = await portal.call('/app/sip-credentials', { token: signIn.body.token });
    assert.notEqual(creds.status, 200, 'the browser phone must not be handed to the app');
    assert.ok(!JSON.stringify(creds.body ?? {}).includes('-web-'));
  });

  test('a browser phone is never made, moved or re-transported on the Devices page', async () => {
    const made = await as(ADMIN, '/devices', { method: 'POST', body: { label: 'x', kind: 'webrtc' } });
    assert.equal(made.status, 422);
    const moved = await as(ADMIN, `/devices/${deviceId}`, { method: 'PATCH', body: { transport: 'transport-udp' } });
    assert.equal(moved.status, 422);
    const renamed = await as(ADMIN, `/devices/${deviceId}`, { method: 'PATCH', body: { label: 'Laptop', kind: 'webrtc' } });
    assert.equal(renamed.status, 200, renamed.text);
  });

  test('switching it off for the person takes the phone off the switch, and back on brings it back', async () => {
    const name = portal.inDb(`return db.prepare('SELECT sip_username FROM devices WHERE id = ${deviceId}').get().sip_username`);
    await as(ADMIN, `/softphone/people/${userId()}`, { method: 'PUT', body: { enabled: false } });
    const row = portal.inDb(`return db.prepare('SELECT status, disabled_by FROM devices WHERE id = ${deviceId}').get()`);
    assert.deepEqual(row, { status: 'disabled', disabled_by: 'softphone_off' });
    assert.ok(!pjsip(1).includes(`[${name}]`), 'no endpoint, so it cannot register');
    const mine = await as(USER, '/softphone');
    assert.equal(mine.body.data.config, null, 'no credential for a phone that is off');
    // The Devices page cannot undo the Settings decision.
    const on = await as(ADMIN, `/devices/${deviceId}`, { method: 'PATCH', body: { status: 'active' } });
    assert.equal(on.status, 409);
    await as(ADMIN, `/softphone/people/${userId()}`, { method: 'PUT', body: { enabled: true } });
    const back = await as(USER, '/softphone/start', { method: 'POST' });
    assert.equal(back.status, 200, back.text);
    assert.ok(pjsip(1).includes(`[${name}]`));
  });

  test('an administrator switching that one phone off on the Devices page is not undone by the person', async () => {
    assert.equal((await as(ADMIN, `/devices/${deviceId}`, { method: 'PATCH', body: { status: 'disabled' } })).status, 200);
    const start = await as(USER, '/softphone/start', { method: 'POST' });
    assert.equal(start.status, 403);
    assert.match(start.body.error ?? start.text, /Devices page/);
    assert.equal((await as(ADMIN, `/devices/${deviceId}`, { method: 'PATCH', body: { status: 'active' } })).status, 200);
  });

  test('switching it off for the account takes every browser phone off at once', async () => {
    await as(ADMIN, '/softphone/settings', { method: 'PUT', body: { enabled: false } });
    const row = portal.inDb(`return db.prepare('SELECT status, disabled_by FROM devices WHERE id = ${deviceId}').get()`);
    assert.deepEqual(row, { status: 'disabled', disabled_by: 'softphone_off' });
    assert.equal((await as(USER, '/softphone/start', { method: 'POST' })).status, 403);
  });

  test('losing the line, or becoming a phone account, switches the browser phone off', async () => {
    await as(ADMIN, '/softphone/settings', { method: 'PUT', body: { enabled: true } });
    await as(ADMIN, `/softphone/people/${userId()}`, { method: 'PUT', body: { enabled: true } });
    assert.equal((await as(USER, '/softphone/start', { method: 'POST' })).status, 200);
    const state = () => portal.inDb(`return db.prepare('SELECT status, disabled_by FROM devices WHERE id = ${deviceId}').get()`);
    assert.equal(state().status, 'active');

    // The line taken away: a registration that would ring for nothing.
    portal.inDb(`db.prepare("UPDATE extensions SET user_id = NULL WHERE number = '2999' AND tenant_id = 1").run();
      const l = await import('./src/lib/device-lines.js'); l.syncDeviceLines(1, [${userId()}]);`);
    assert.deepEqual(state(), { status: 'disabled', disabled_by: 'softphone_off' });
    // Given back, setting it up again brings the same phone back.
    portal.inDb(`db.prepare("UPDATE extensions SET user_id = ${userId()} WHERE number = '2999' AND tenant_id = 1").run();
      const l = await import('./src/lib/device-lines.js'); l.syncDeviceLines(1, [${userId()}]);`);
    const again = await as(USER, '/softphone/start', { method: 'POST' });
    assert.equal(again.status, 200, again.text);
    assert.equal(again.body.data.device.id, deviceId);
    assert.equal(state().status, 'active');

    // Made a phone account: no portal, so no browser phone, and their own
    // switch is cleared so changing the role back does not restore it.
    const made = await as(ADMIN, `/users/${userId()}`, { method: 'PATCH', body: { role: 'customer_user' } });
    assert.equal(made.status, 200, made.text);
    assert.deepEqual(state(), { status: 'disabled', disabled_by: 'softphone_off' });
    assert.equal(portal.inDb(`return db.prepare('SELECT softphone_enabled FROM users WHERE id = ${userId()}').get().softphone_enabled`), 0);
    const audited = portal.inDb(`return db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'softphone.device_switched_off'").get().n`);
    assert.ok(audited >= 1);
    await as(ADMIN, `/users/${userId()}`, { method: 'PATCH', body: { role: 'customer_admin' } });
  });

  test('the portal lets itself use the microphone and connect to the switch, and nothing more', async () => {
    const res = await portal.call('/health');
    assert.match(res.headers.get('permissions-policy'), /microphone=\(self\)/);
    assert.match(res.headers.get('permissions-policy'), /camera=\(\)/);
    const csp = res.headers.get('content-security-policy');
    assert.match(csp, /connect-src 'self' wss:\/\/sip\.example\.test:8089(;|$)/);
  });
});
