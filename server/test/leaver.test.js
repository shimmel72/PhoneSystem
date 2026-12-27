import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADMIN, SUPER, USER, demoPortal } from './helpers/demo.js';
import { allMail } from './helpers/mail.js';

/**
 * Somebody leaves, and comes back.
 *
 * Asked of the running portal, through the requests its pages make: what a
 * login or a line takes with it when it is switched off, that a phone on a
 * wall keeps 911, that everything comes back and only what went, and that the
 * last person who can run an account cannot be switched off.
 *
 * What the phones do with it is in emergency-only-switch.test.js, on a switch.
 */

const OTHER = 'admin@sunrise.demo.com';
let portal;
let spool;
let mailDir;
before(async () => {
  spool = fs.mkdtempSync(path.join(os.tmpdir(), 'leaver-vm-'));
  mailDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaver-mail-'));
  portal = await demoPortal({
    prefix: 'leaver-',
    env: { VOICEMAIL_DIR: spool, MAIL_DRIVER: 'file', MAIL_OUTBOX: mailDir, PUBLIC_BASE_URL: 'https://portal.example.com' },
  });
  // Sofia (login 2) holds 1002 and 1003. Beside her own desk phones: one in
  // the lobby with nobody's name on it, an app and a browser phone of hers, a
  // softphone of nobody's, a speaker, and a desk phone somebody had already
  // switched off by hand.
  portal.inDb(`
    const { encrypt } = await import('./src/lib/secrets.js');
    const add = (o) => db.prepare('INSERT INTO devices (' + Object.keys(o) + ') VALUES (' + Object.keys(o).map(() => '?') + ')').run(...Object.values(o));
    const base = (label, kind, more = {}) => add({ tenant_id: 1, extension_id: 2, label, kind, sip_username: 'acme-' + label, sip_password: encrypt('scratch-' + label), status: 'active', ...more });
    base('lobby', 'desk_phone');
    base('softphone', 'softphone');
    base('horn', 'paging');
    base('app', 'mobile', { user_id: 2, install_id: 'install-1' });
    base('drawer', 'desk_phone', { status: 'disabled', disabled_by: 'admin' });
    db.prepare("UPDATE voicemail_boxes SET pin = ? WHERE extension_id = 2").run(encrypt('482913'));
    db.prepare("INSERT INTO voicemail_messages (tenant_id, box_id, caller_id_num, path) SELECT 1, id, '2125550199', 'none' FROM voicemail_boxes WHERE extension_id = 2").run();
    db.prepare("INSERT INTO e911_locations (tenant_id, device_id, street, city, state, postal_code, status) SELECT 1, id, '1 Main St', 'New York', 'NY', '10001', 'unverified' FROM devices WHERE label = 'lobby'").run();
    db.prepare("INSERT INTO users (tenant_id, email, password_hash, name, role) SELECT 1, 'second@acme.demo.com', password_hash, 'Second Admin', 'customer_admin' FROM users WHERE id = 1").run();
  `);
});
after(() => {
  portal?.stop();
  for (const dir of [spool, mailDir]) fs.rmSync(dir, { recursive: true, force: true });
});

// Sofia signs in with the app: hers is a phone account.
const appLogin = async () => (await portal.call('/auth/app/login', { method: 'POST', body: { email: USER, password: 'demo1234' } })).body.token;
const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: email === USER ? await appLogin() : await portal.login(email) });
const change = (email, p, body, method = 'PATCH') => as(email, p, { method, body });
const phones = () => Object.fromEntries(portal.inDb("return db.prepare('SELECT sip_username, status, disabled_by FROM devices WHERE tenant_id = 1 AND (extension_id IN (2, 3) OR user_id = 2) ORDER BY id').all().map((d) => [d.sip_username.replace('acme-', ''), d.status + (d.disabled_by ? '/' + d.disabled_by : '')])"));
const kept = () =>
  portal.inDb(`
    const n = (sql) => db.prepare(sql).get().n;
    const { voicemail_pin, ...line } = db.prepare('SELECT * FROM extensions WHERE id = 2').get();
    return { line, numbers: db.prepare('SELECT * FROM dids WHERE tenant_id = 1 ORDER BY id').all(),
      messages: n("SELECT count(*) n FROM voicemail_messages WHERE tenant_id = 1"), recordings: n('SELECT count(*) n FROM recordings WHERE tenant_id = 1'),
      calls: n('SELECT count(*) n FROM cdrs WHERE tenant_id = 1'), addresses: db.prepare('SELECT * FROM e911_locations WHERE tenant_id = 1').all(),
      groups: db.prepare('SELECT * FROM ring_groups').all() };`);
const pin = () => portal.inDb("const { decrypt } = await import('./src/lib/secrets.js'); return decrypt(db.prepare('SELECT pin FROM voicemail_boxes WHERE extension_id = 2').get().pin)");
const config = (t = 1) =>
  portal.inDb(`const a = await import('./src/services/asterisk.js'); return { pjsip: a.renderPjsipConf(${t}), plan: a.renderDialplan(${t}) }`);
const clean = (text) => text.replace(/^;.*\d{4}-\d\d-\d\d.*$/gm, '');
const contextOf = (pjsip, name) => new RegExp(`^\\[acme-${name}\\]\\ntype=endpoint(?:\\n(?!\\[).*)*?\\ncontext=(\\S+)`, 'm').exec(pjsip)?.[1];

describe('a login switched off', () => {
  let was;
  let theirs;
  let session;
  let answer;

  test('the phone in the lobby and those on her desk are kept for emergency calls, and what is not a phone on a wall goes off', async () => {
    was = { config: config(), kept: kept() };
    theirs = config(2);
    session = await appLogin();
    assert.equal((await portal.call('/auth/me', { token: session })).status, 200);
    assert.equal(contextOf(was.config.pjsip, 'lobby'), 'tenant-1');
    answer = await change(ADMIN, '/users/2', { name: 'Sofia Delgado', status: 'disabled' });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.data.status, 'disabled');
    assert.deepEqual(phones(), {
      1002: 'emergency_only/login_off', 1003: 'emergency_only/login_off', lobby: 'emergency_only/login_off',
      // Hers, and never known to the switch while her login is off.
      '1002-soft': 'active', '1002-mob': 'active',
      softphone: 'disabled/login_off', horn: 'disabled/login_off', app: 'active', drawer: 'disabled/admin',
    });
    assert.deepEqual(answer.body.phones.emergency_only.map((p) => p.label).sort(), ['Sofia Delgado desk phone', 'Sofia Delgado desk phone', 'lobby']);
    assert.deepEqual(answer.body.phones.switched_off.map((p) => p.label).sort(), ['horn', 'softphone']);
  });

  test('the switch is told: emergency calls only for those, and nothing at all for the rest', () => {
    const { pjsip, plan } = config();
    for (const name of ['lobby', '1002', '1003']) assert.equal(contextOf(pjsip, name), 'emergency-only-1', name);
    for (const name of ['softphone', 'horn', 'app', 'drawer']) assert.ok(!pjsip.includes(`[acme-${name}]`), name);
    assert.equal(contextOf(pjsip, '1004'), 'tenant-1');
    assert.ok(/^\[emergency-only-1\]/m.test(plan));
    assert.ok(!/emergency-only|e911-back/.test(was.config.plan));
    // The account beside it is written as it was.
    const now = config(2);
    assert.equal(clean(now.pjsip), clean(theirs.pjsip));
    assert.equal(clean(now.plan), clean(theirs.plan));
  });

  test('nothing of hers is lost: the line, its number, messages, recordings, calls, addresses and groups', () => {
    assert.deepEqual(kept(), was.kept);
  });

  test('her session ends at once, and her PIN opens nothing', async () => {
    assert.equal((await portal.call('/auth/me', { token: session })).status, 401);
    assert.notEqual(pin(), '482913');
    assert.match(pin(), /^\d{6}$/);
    // And neither PIN is anywhere a page or the log could show it.
    const out = JSON.stringify([(await as(ADMIN, '/system/audit?limit=300')).body, (await as(ADMIN, '/voicemail/boxes')).body, answer.body]);
    assert.ok(!out.includes('482913') && !out.includes(pin()));
  });

  test('the administrators are told which phones, by email and in the log', async () => {
    const mail = allMail(mailDir).filter((m) => /emergency calls only/i.test(JSON.stringify(m)));
    assert.ok(mail.length >= 2, `${mail.length} messages`);
    const log = (await as(ADMIN, '/system/audit?limit=300')).body.data.find((a) => a.action === 'phones.out_of_service');
    assert.match(JSON.stringify(log.detail), /lobby \(extension 1002\)/);
  });

  test('the lobby phone still counts as one that needs a 911 address', async () => {
    const { body } = await as(ADMIN, '/e911/coverage');
    assert.equal(body.data.devices.find((d) => d.label === 'lobby').device_status, 'emergency_only');
    assert.ok(body.data.gaps.some((g) => g.label === 'lobby'));
  });

  test('saving the same form again does nothing more', async () => {
    const held = pin();
    const again = await change(ADMIN, '/users/2', { name: 'Sofia Delgado', status: 'disabled' });
    assert.equal(again.body.phones, undefined);
    assert.equal(pin(), held);
  });

  test('it cannot be switched on by itself while the line has no service, only moved or switched off', async () => {
    const id = portal.inDb("return db.prepare(\"SELECT id FROM devices WHERE label = 'lobby'\").get().id");
    const refused = await change(ADMIN, `/devices/${id}`, { status: 'active' });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /Sofia Delgado's login is switched off/);
    // Saved as it stands, it is still one the login brings back.
    assert.equal((await change(ADMIN, `/devices/${id}`, { status: 'emergency_only', vendor: 'Yealink' })).status, 200);
    assert.equal(phones().lobby, 'emergency_only/login_off');
  });

  test('on again: what went comes back, and not what somebody had switched off or decided since', async () => {
    const horn = portal.inDb("return db.prepare(\"SELECT id FROM devices WHERE label = 'horn'\").get().id");
    assert.equal((await change(ADMIN, `/devices/${horn}`, { status: 'emergency_only' })).status, 422);
    portal.inDb("db.prepare(\"UPDATE devices SET disabled_by = 'admin' WHERE label = 'horn'\").run()");
    const back = await change(ADMIN, '/users/2', { status: 'active' });
    assert.equal(back.status, 200);
    assert.deepEqual(back.body.phones.pins_to_set, []);
    assert.deepEqual(phones(), { 1002: 'active', 1003: 'active', '1002-soft': 'active', '1002-mob': 'active', lobby: 'active', softphone: 'active', horn: 'disabled/admin', app: 'active', drawer: 'disabled/admin' });
    assert.equal(pin(), '482913');
    assert.deepEqual(portal.inDb('return db.prepare("SELECT * FROM voicemail_pins_held").all()'), []);
    portal.inDb("return db.prepare(\"UPDATE devices SET status = 'active', disabled_by = '' WHERE label = 'horn'\").run().changes");
    const now = config();
    assert.equal(clean(now.pjsip), clean(was.config.pjsip));
    assert.equal(clean(now.plan), clean(was.config.plan));
    // The old session does not come back with the login.
    assert.equal((await portal.call('/auth/me', { token: session })).status, 401);
  });

  test('a PIN an administrator set meanwhile is the one that stands', async () => {
    await change(ADMIN, '/users/2', { status: 'disabled' });
    const box = portal.inDb('return db.prepare("SELECT id FROM voicemail_boxes WHERE extension_id = 2").get().id');
    assert.equal((await change(ADMIN, `/voicemail/boxes/${box}`, { pin: '739154' }, 'PUT')).status, 200);
    await change(ADMIN, '/users/2', { status: 'active' });
    assert.equal(pin(), '739154');
  });
});

describe('a line switched off', () => {
  test('takes the phones on it, and not a phone whose person has another line in service', async () => {
    const off = await change(ADMIN, '/extensions/2', { status: 'disabled' });
    assert.equal(off.status, 200);
    assert.equal(off.body.data.status, 'disabled');
    const now = phones();
    assert.deepEqual([now.lobby, now.softphone, now.horn], ['emergency_only/line_off', 'disabled/line_off', 'disabled/line_off']);
    // Her desk phone and her app follow her to 1003.
    assert.deepEqual([now['1002'], now['1003'], now.app], ['active', 'active', 'active']);
    const on = await change(ADMIN, '/extensions/2', { status: 'active' });
    assert.ok(on.body.phones.back.some((p) => p.label === 'lobby'));
    assert.equal(phones().lobby, 'active');
    assert.equal(portal.inDb("return db.prepare(\"SELECT extension_id FROM devices WHERE sip_username = 'acme-1002'\").get().extension_id"), 2);
  });

  test('taking away and giving back a subscription does the same, and her app is switched off with it', async () => {
    portal.inDb("db.prepare(\"INSERT INTO devices (tenant_id, extension_id, user_id, label, kind, install_id, sip_username, sip_password) VALUES (1, 4, 3, 'Her app', 'mobile', 'install-3', 'acme-app3', 'x')\").run()");
    const { phones: went } = (await as(ADMIN, '/people/3/subscription', { method: 'DELETE' })).body;
    assert.deepEqual([went.emergency_only.length, went.switched_off.map((p) => p.label)], [1, ['Her app']]);
    const state = () => portal.inDb('return db.prepare("SELECT status FROM devices WHERE user_id = 3 ORDER BY id").all().map((d) => d.status)');
    assert.deepEqual(state(), ['emergency_only', 'disabled']);
    assert.equal((await as(ADMIN, '/people/3/subscription', { method: 'POST', body: { plan_id: 1 } })).status, 200);
    assert.deepEqual(state(), ['active', 'active']);
  });

  test('moved to somebody whose line is in service, the phone is an ordinary phone again', async () => {
    await change(ADMIN, '/extensions/2', { status: 'disabled' });
    const id = portal.inDb("return db.prepare(\"SELECT id FROM devices WHERE label = 'lobby'\").get().id");
    const moved = await change(ADMIN, `/devices/${id}`, { user_id: 4, status: 'emergency_only' });
    assert.equal(moved.status, 200);
    assert.deepEqual([moved.body.data.status, moved.body.data.extension_id, moved.body.data.disabled_by], ['active', 5, '']);
    await change(ADMIN, '/extensions/2', { status: 'active' });
  });

  test('an ordinary edit answers as it always did', async () => {
    const { body } = await change(ADMIN, '/extensions/5', { ring_timeout: 25 });
    assert.equal('phones' in body, false);
  });
});

describe('a phone chosen for emergency calls by hand', () => {
  test('stays so until somebody chooses otherwise, and an app cannot be', async () => {
    const refused = await change(ADMIN, '/devices', { label: 'Laptop', kind: 'softphone', status: 'emergency_only', transport: 'transport-udp' }, 'POST');
    assert.equal(refused.status, 422);
    assert.match(JSON.stringify(refused.body), /Switch this one off instead/);
    assert.equal((await change(ADMIN, '/devices/9', { status: 'emergency_only' })).body.data.disabled_by, 'admin');
    assert.equal((await change(ADMIN, '/devices/9', { kind: 'softphone' })).status, 422);
    await change(ADMIN, '/extensions/9', { status: 'disabled' });
    await change(ADMIN, '/extensions/9', { status: 'active' });
    assert.equal(portal.inDb('return db.prepare("SELECT status FROM devices WHERE id = 9").get().status'), 'emergency_only');
    assert.equal((await change(ADMIN, '/devices/9', { status: 'active' })).body.data.disabled_by, '');
  });

  test('is an administrator’s to choose, and only on their own account', async () => {
    await change(USER, '/devices/2', { status: 'emergency_only' });
    assert.equal(portal.inDb('return db.prepare("SELECT status FROM devices WHERE id = 2").get().status'), 'active');
    assert.ok((await change(OTHER, '/devices/9', { status: 'emergency_only' })).status >= 400);
  });
});

describe('phones on a dark line from before', () => {
  test('are listed for the administrators and changed only when one says so', async () => {
    // Iris was switched off long ago, and so was the line of the break room.
    portal.inDb("db.prepare(\"UPDATE extensions SET status = 'disabled' WHERE id = 11\").run()");
    const { body } = await as(ADMIN, '/e911/dark-phones');
    assert.deepEqual(body.data.map((p) => [p.label, p.because, p.calls_out]), [['Iris Lindqvist desk phone', 'login_off', false], ['Break Room phone', 'line_off', true]]);
    assert.equal(portal.inDb('return db.prepare("SELECT status FROM devices WHERE id = 11").get().status'), 'active');
    assert.equal((await as(USER, '/e911/dark-phones')).status, 403);
    assert.equal((await as(USER, '/e911/dark-phones/settle', { method: 'POST' })).status, 403);
    // Another account's administrator sees and settles only their own.
    await as(OTHER, '/e911/dark-phones/settle?tenantId=1', { method: 'POST' });
    assert.equal((await as(ADMIN, '/e911/dark-phones')).body.data.length, 2);
    const done = await as(ADMIN, '/e911/dark-phones/settle', { method: 'POST' });
    assert.equal(done.body.phones.emergency_only.length, 2);
    assert.deepEqual(done.body.data, []);
    assert.equal((await change(ADMIN, '/extensions/11', { status: 'active' })).body.phones.back[0].label, 'Break Room phone');
  });
});

describe('the last one who can run it', () => {
  test('an account keeps one administrator, by whichever door', async () => {
    const second = portal.inDb("return db.prepare(\"SELECT id FROM users WHERE email = 'second@acme.demo.com'\").get().id");
    assert.equal((await change(ADMIN, `/users/${second}`, { status: 'disabled' })).status, 200);
    for (const [method, body] of [['PATCH', { status: 'disabled' }], ['PATCH', { role: 'customer_user' }], ['DELETE']]) {
      const refused = await change(SUPER, '/users/1', body, method);
      assert.equal(refused.status, 409, method);
      assert.match(refused.body.error, /Talia Moreau is the only administrator on this account/);
    }
    // An edit that leaves them in charge is an ordinary edit.
    assert.equal((await change(SUPER, '/users/1', { name: 'Talia Moreau', status: 'active' })).status, 200);
    await change(ADMIN, `/users/${second}`, { status: 'active' });
    assert.equal((await change(SUPER, '/users/1', { status: 'disabled' })).status, 200);
    assert.equal((await change(SUPER, '/users/1', { status: 'active' })).status, 200);
  });

  test('a member of staff is not the user who happens to have the same number', async () => {
    // A reseller's own login, numbered like somebody on another reseller's account.
    const [staff, user] = portal.inDb(`
      const him = db.prepare("SELECT id FROM staff WHERE email = 'admin@beacon.demo.com'").get();
      return [him.id, db.prepare('SELECT u.id, t.reseller_id FROM users u JOIN tenants t ON t.id = u.tenant_id WHERE u.id = ?').get(him.id)];`);
    const his = portal.inDb(`return db.prepare('SELECT reseller_id FROM staff WHERE id = ${staff}').get().reseller_id`);
    assert.notEqual(his, user.reseller_id);
    assert.equal((await change('admin@beacon.demo.com', `/users/${staff}`, { status: 'disabled' })).status, 404);
  });

  test('and so does the platform', async () => {
    const boss = portal.inDb("return db.prepare(\"SELECT id FROM staff WHERE role = 'super_admin'\").get().id");
    for (const [method, body] of [['PATCH', { status: 'disabled' }], ['PATCH', { role: 'platform_manager' }], ['DELETE']]) {
      const refused = await change(SUPER, `/staff/${boss}`, body, method);
      assert.ok(refused.status >= 400, `${method} ${JSON.stringify(refused.body)}`);
    }
    assert.equal(portal.inDb("return db.prepare(\"SELECT count(*) n FROM staff WHERE role = 'super_admin' AND status = 'active'\").get().n"), 1);
  });
});
