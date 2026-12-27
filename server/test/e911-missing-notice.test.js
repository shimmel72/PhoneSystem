import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { demoPortal, SUPER, ADMIN, USER } from './helpers/demo.js';
import { allMail } from './helpers/mail.js';

/**
 * Saying that a phone has no 911 address.
 *
 * A new phone goes into service at once and a 911 call from it connects with
 * no address. Only the Emergency page said so. It is now said in the answer
 * that makes the phone, and by email to the account's administrators and the
 * reseller: once when found, weekly while it lasts, and not at all once it is
 * put right. Nothing here may refuse a phone.
 */

const ELSEWHERE = 'admin@sunrise.demo.com';
let portal;
let db;
let tell;
let dir;
let outbox;

before(async () => {
  portal = await demoPortal({ prefix: 'e911-missing-', env: { MAIL_DRIVER: 'none' } });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e911-missing-mail-'));
  outbox = path.join(dir, 'outbox');
  Object.assign(process.env, {
    DB_PATH: portal.dbPath, RECORDINGS_DIR: path.join(dir, 'rec'), VOICEMAIL_DIR: path.join(dir, 'vm'), FAX_DIR: path.join(dir, 'fax'),
    MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox, ALERT_EMAIL: 'platform@skyway.example', PUBLIC_BASE_URL: 'https://portal.example.com',
  });
  ({ db } = await import('../src/db/index.js'));
  ({ tellOfMissingAddresses: tell } = await import('../src/services/e911-missing.js'));
});
after(() => {
  portal?.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });
const mail = () => allMail(outbox).map((m) => ({ to: m.headers.to, subject: m.subject, text: m.text }));
const clear = () => fs.rmSync(outbox, { recursive: true, force: true });

/** Moves the clocks these emails go by back, as though that long had passed. */
function pass(ago) {
  db.prepare("UPDATE e911_missing SET since = datetime(since, ?), told_at = datetime(told_at, ?)").run(ago, ago);
  db.prepare(
    "UPDATE e911_missing_mail SET sent_at = datetime(sent_at, ?), tried_at = datetime(tried_at, ?), notice_since = datetime(notice_since, ?), notice_told_at = datetime(notice_told_at, ?)",
  ).run(ago, ago, ago, ago);
}
const locate = (deviceId, tenantId) =>
  db.prepare(
    `INSERT INTO e911_locations (device_id, tenant_id, street, city, state, postal_code, status, provider, provider_endpoint_id, sip_from_id)
     VALUES (?, ?, '1 Main St', 'Cleveland', 'OH', '44101', 'verified', 'simulated', 'ep', 'from-x')
     ON CONFLICT(device_id) DO UPDATE SET street = excluded.street, city = excluded.city, state = excluded.state,
       postal_code = excluded.postal_code, status = excluded.status, provider_endpoint_id = excluded.provider_endpoint_id, sip_from_id = excluded.sip_from_id`,
  ).run(deviceId, tenantId);
/** Every phone on every account registered, and every alert with somewhere to go. */
function allWell() {
  for (const d of db.prepare('SELECT id, tenant_id FROM devices').all()) locate(d.id, d.tenant_id);
  db.prepare("UPDATE tenants SET emergency_notify = 'frontdesk@site.example'").run();
  db.prepare('DELETE FROM e911_missing').run();
  db.prepare('DELETE FROM e911_missing_mail').run();
  clear();
}
const phoneOn = (tenantId, label) =>
  Number(db.prepare(
    `INSERT INTO devices (tenant_id, label, kind, sip_username, sip_password) VALUES (?, ?, 'desk_phone', ?, 'x')`,
  ).run(tenantId, label, `t${tenantId}-${label.toLowerCase().replace(/\W+/g, '-')}`).lastInsertRowid);

describe('the emails', () => {
  beforeEach(allWell);

  test('nothing wrong, nothing sent', async () => {
    await tell();
    pass('-30 days');
    assert.deepEqual(await tell(), { told: 0, errors: [] });
    assert.equal(mail().length, 0);
  });

  test('the first look after an update: one message for each account, however many phones, and only its own phones', async () => {
    for (let i = 1; i <= 30; i++) phoneOn(1, `Old phone ${i}`);
    phoneOn(2, 'Elsewhere phone');
    await tell();
    assert.equal(mail().length, 0, 'not in the first quarter of an hour');
    pass('-16 minutes');
    assert.equal((await tell()).told, 2);
    const admins = db.prepare("SELECT email FROM users WHERE tenant_id = 1 AND role = 'customer_admin' AND status = 'active'").all().map((u) => u.email);
    const reseller = db.prepare('SELECT r.support_email FROM resellers r JOIN tenants t ON t.reseller_id = r.id WHERE t.id = 1').get().support_email;
    const mine = mail().filter((m) => /Old phone 1\b/.test(m.text));
    assert.deepEqual(mine.map((m) => m.to).sort(), [...admins, reseller || 'platform@skyway.example'].sort());
    for (const m of mine) {
      assert.match(m.subject, /^30 phones at .* have no 911 address$/);
      assert.doesNotMatch(m.text, /Elsewhere phone/);
      assert.match(m.text, /And 5 more/);
      // Each reader is sent to a page they can open.
      assert.match(m.text, admins.includes(m.to) ? /portal\.example\.com\/emergency/ : /portal\.example\.com\/customers\/1\b/);
    }
    assert.equal(mail().filter((m) => /Elsewhere phone/.test(m.text) && /Old phone/.test(m.text)).length, 0);
    clear();
    await tell();
    pass('-1 day');
    await tell();
    assert.equal(mail().length, 0, 'told once');
  });

  test('a week later it is said again, and it stops when every phone has its address', async () => {
    const a = phoneOn(1, 'Dock');
    const b = phoneOn(1, 'Lobby');
    await tell();
    pass('-1 hour');
    await tell();
    clear();
    locate(a, 1);
    pass('-6 days');
    await tell();
    assert.equal(mail().length, 0);
    pass('-1 day');
    await tell();
    assert.ok(mail().length);
    for (const m of mail()) {
      assert.match(m.subject, /^Reminder: 1 phone at /);
      assert.match(m.text, /Lobby/);
      assert.doesNotMatch(m.text, /Dock/);
    }
    clear();
    locate(b, 1);
    pass('-8 days');
    await tell();
    assert.equal(mail().length, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM e911_missing_mail WHERE tenant_id = 1').get().n, 0, 'forgotten, so the next gap is news');
    // The same phone loses its address: said again, as new.
    db.prepare('DELETE FROM e911_locations WHERE device_id = ?').run(b);
    await tell();
    pass('-16 minutes');
    await tell();
    assert.match(mail()[0].subject, /^1 phone at /);
  });

  test('an address set within the quarter of an hour sends nothing', async () => {
    const id = phoneOn(1, 'Quick');
    await tell();
    locate(id, 1);
    pass('-16 minutes');
    await tell();
    assert.equal(mail().length, 0);
  });

  test('phones added one after another are not one message each', async () => {
    phoneOn(1, 'First');
    await tell();
    pass('-16 minutes');
    await tell();
    clear();
    phoneOn(1, 'Second');
    phoneOn(1, 'Third');
    await tell();
    pass('-20 minutes');
    await tell();
    assert.equal(mail().length, 0, 'not yet: told less than four hours ago');
    pass('-4 hours');
    await tell();
    const got = mail();
    assert.equal(new Set(got.map((m) => m.to)).size, got.length, 'one each');
    assert.match(got[0].text, /2 of them are new since the last message/);
  });

  test('a disabled phone, a test phone and a cancelled account are left alone', async () => {
    db.prepare("UPDATE devices SET status = 'disabled' WHERE id = ?").run(phoneOn(1, 'Drawer'));
    db.prepare("UPDATE devices SET kind = 'test_phone' WHERE id = ?").run(phoneOn(1, 'Tester'));
    phoneOn(3, 'Gone');
    const was = db.prepare('SELECT status FROM tenants WHERE id = 3').get().status;
    db.prepare("UPDATE tenants SET status = 'cancelled' WHERE id = 3").run();
    await tell();
    pass('-1 day');
    await tell();
    db.prepare('UPDATE tenants SET status = ? WHERE id = 3').run(was);
    assert.equal(mail().length, 0);
  });

  test('an alert that reaches nobody is said too, on an account with phones, and stops when it is set', async () => {
    db.prepare("UPDATE tenants SET emergency_notify = '' WHERE id = 1").run();
    await tell();
    pass('-16 minutes');
    await tell();
    assert.ok(mail().length);
    for (const m of mail()) {
      assert.match(m.subject, /^Nobody at .* would be told of a 911 call$/);
      assert.match(m.text, /Send the alert to/);
    }
    clear();
    pass('-1 day');
    await tell();
    assert.equal(mail().length, 0);
    pass('-7 days');
    await tell();
    assert.match(mail()[0].subject, /^Reminder: /);
    clear();
    db.prepare("UPDATE tenants SET emergency_notify = 'desk@site.example' WHERE id = 1").run();
    pass('-8 days');
    await tell();
    assert.equal(mail().length, 0);
  });

  test('mail switched off marks nothing as told; mail that fails is tried again in an hour, and said once', async () => {
    phoneOn(1, 'Waiting');
    await tell();
    pass('-16 minutes');
    process.env.MAIL_DRIVER = 'none';
    await tell();
    // A path that cannot be a folder: every send fails.
    process.env.MAIL_DRIVER = 'file';
    process.env.MAIL_OUTBOX = '/dev/null/outbox';
    const first = await tell();
    assert.equal(first.told, 0);
    assert.equal(first.errors.length, 1);
    assert.deepEqual(await tell(), { told: 0, errors: [] }, 'not every five minutes');
    pass('-61 minutes');
    assert.deepEqual((await tell()).errors, [], 'the same trouble is logged once');
    process.env.MAIL_OUTBOX = outbox;
    pass('-61 minutes');
    assert.equal((await tell()).told, 1);
    assert.match(mail()[0].text, /Waiting/);
  });

  test('only administrators of the account: not its plain users, not staff who share an id, not a disabled one', async () => {
    const admin = db.prepare("SELECT id, email FROM users WHERE tenant_id = 1 AND role = 'customer_admin' AND status = 'active'").get();
    const staff = db.prepare('SELECT email FROM staff WHERE id = ?').get(admin.id)
      ?? (db.prepare("INSERT INTO staff (id, name, email, password_hash) VALUES (?, 'Same Id', 'same-id@platform.example', 'x')").run(admin.id), { email: 'same-id@platform.example' });
    phoneOn(1, 'Whose');
    await tell();
    pass('-16 minutes');
    db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(admin.id);
    await tell();
    db.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(admin.id);
    const to = mail().map((m) => m.to);
    assert.ok(to.length, 'the provider still hears');
    for (const nobody of [admin.email, staff.email, USER]) assert.ok(!to.includes(nobody), nobody);
  });
});

describe('the answer that makes a phone', () => {
  test('a phone is made, and the answer says what is wrong beside what it always said', async () => {
    db.prepare("UPDATE tenants SET emergency_notify = '' WHERE id = 1").run();
    const r = await as(ADMIN, '/devices', { method: 'POST', body: { label: 'New lobby phone', kind: 'desk_phone' } });
    assert.equal(r.status, 201, r.text);
    assert.ok(r.body.data.id);
    assert.ok('redirect' in r.body);
    assert.deepEqual(Object.keys(r.body).sort(), ['data', 'e911', 'redirect']);
    assert.equal(r.body.e911.registered, false);
    assert.match(r.body.e911.warning, /^New lobby phone has no registered 911 address/);
    assert.match(r.body.e911.notice_warning, /^Nobody on site would be told/);
    assert.equal(r.body.e911.link, '/emergency');

    db.prepare("UPDATE tenants SET emergency_notify = 'desk@site.example' WHERE id = 1").run();
    const again = await as(ADMIN, '/devices', { method: 'POST', body: { label: 'Second lobby phone', kind: 'desk_phone' } });
    assert.equal(again.body.e911.notice_warning, '');
  });

  test('a line for a person says it about the phone that comes with it', async () => {
    const person = db.prepare("SELECT id FROM users WHERE tenant_id = 1 AND role = 'customer_user' AND status = 'active'").get();
    const r = await as(SUPER, '/extensions?tenantId=1', { method: 'POST', body: { number: '4877', display_name: 'Extra line', user_id: person.id } });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.body.data.number, '4877');
    if (db.prepare('SELECT 1 FROM devices WHERE extension_id = ?').get(r.body.data.id)) assert.equal(r.body.e911.registered, false);
    else assert.equal(r.body.e911, undefined);
  });

  test('another account is not mixed in', async () => {
    const r = await as(ELSEWHERE, '/devices', { method: 'POST', body: { label: 'Sunrise phone', kind: 'desk_phone' } });
    assert.equal(r.status, 201, r.text);
    assert.match(r.body.e911.warning, /^Sunrise phone has/);
  });
});
