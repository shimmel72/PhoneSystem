import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, SUPER, USER, demoPortal } from './helpers/demo.js';

/**
 * The switch for "who is calling" on a running portal: each person's own, off
 * until they turn it on, for an ordinary person with a page of their own too,
 * and never set or read for somebody else through a number that is the same.
 */

let portal;
const token = {};
before(async () => {
  portal = await demoPortal({ prefix: 'ring-notice-api-' });
  portal.inDb(`db.prepare('UPDATE tenants SET personal_portal = 1').run(); db.prepare("UPDATE users SET portal_password_at = datetime('now')").run();`);
  for (const [who, email] of Object.entries({ ADMIN, SUPER })) token[who] = await portal.login(email);
  token.USER = await portal.login(USER);
});
after(() => portal?.stop());
const query = (sql, ...a) => portal.inDb(`return db.prepare(${JSON.stringify(sql)}).all(...${JSON.stringify(a)})`);
const ask = (who) => portal.call('/my/ring-notice', { token: token[who] });
const set = (who, body) => portal.call('/my/ring-notice', { token: token[who], method: 'PUT', body });
const on = () => query('SELECT email FROM users WHERE ring_notice = 1 ORDER BY email').map((u) => u.email);

test('off for everybody, and each turns it on for themselves', async () => {
  assert.deepEqual(on(), []);
  for (const [who, email] of [['ADMIN', ADMIN], ['USER', USER]]) {
    const before = await ask(who);
    assert.equal(before.status, 200, before.text);
    assert.deepEqual(before.body.data, { on: false, line: true, ringing: [] });
    const said = await set(who, { on: true });
    assert.deepEqual([said.status, said.body.data], [200, { on: true, line: true, ringing: [] }]);
    assert.deepEqual(on(), [email]);
    assert.equal((await set(who, { on: false })).status, 200);
    assert.deepEqual(on(), []);
  }
  assert.deepEqual(query("SELECT DISTINCT action FROM audit_log WHERE action LIKE 'ring_notice%' ORDER BY action").map((a) => a.action), ['ring_notice.off', 'ring_notice.on']);
});

test('a login of the platform changes nothing of the customer with its number; nobody signed out gets in', async () => {
  const staff = query("SELECT id FROM staff WHERE email = ?", SUPER)[0].id;
  assert.equal(query('SELECT count(*) AS n FROM users WHERE id = ?', staff)[0].n, 1, 'there is one with its number');
  assert.equal((await set('SUPER', { on: true })).status, 403);
  assert.deepEqual((await ask('SUPER')).body.data, { on: false, line: false, ringing: [] });
  assert.equal((await portal.call('/my/ring-notice')).status, 401);
  assert.deepEqual(on(), []);
  assert.equal((await set('USER', { on: 'yes' })).status, 422);
  assert.equal((await set('USER', { on: true, user_id: 1 })).status, 200, 'somebody else named in it is not read');
  assert.deepEqual(on(), [USER]);
});
