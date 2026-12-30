import { after, afterEach, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ADMIN, SUPER, USER, demoPortal } from './helpers/demo.js';

/**
 * The live connection between the portal and an open page.
 *
 * What has to hold. It is as good as a request at that moment and no better:
 * gone the moment the session, the login or the account is, and it does not
 * keep anybody signed in. It tells a person what is theirs and nobody else's.
 * The portal stops in time with hundreds of them open. And where it cannot be
 * had, the page goes on without it and nobody sees an error.
 */

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const open = new Set();

/** One connection, read as it comes in: { status, said: [{event, data}], over: promise, headers, close }. */
function listenTo(portal, token, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${portal.base}/live/stream`, { agent: false, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
    req.on('error', reject);
    req.on('response', (res) => {
      const said = [];
      let text = '';
      let body = '';
      const over = new Promise((r) => res.on('close', r));
      res.on('error', () => {});
      res.on('data', (d) => {
        body += d;
        text += d;
        for (let at = text.indexOf('\n\n'); at >= 0; at = text.indexOf('\n\n')) {
          const [, event, data] = /^event: (.*)\ndata: (.*)$/s.exec(text.slice(0, at)) ?? [];
          if (event) said.push({ event, data: JSON.parse(data) });
          text = text.slice(at + 2);
        }
      });
      const s = { status: res.statusCode, headers: res.headers, said, over, close: () => req.destroy(), get body() { return body; } };
      open.add(s);
      resolve(s);
    });
  });
}
const until = async (what, done, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await done())) {
    assert.ok(Date.now() < end, `gave up waiting for ${what}`);
    await wait(10);
  }
};
const events = (s) => s.said.map((x) => x.event);
afterEach(() => {
  for (const s of open) s.close();
  open.clear();
});

describe('through the portal', () => {
  let portal;
  let admin;
  let staff;
  let ids;
  let person; // an ordinary person's own web page
  let shop; // the administrator of another account
  const signIn = async (email) => {
    const { body } = await portal.call('/auth/login', { method: 'POST', body: { email, password: 'demo1234' } });
    assert.ok(body.token, `${email} signs in: ${JSON.stringify(body)}`);
    return body.token;
  };
  const change = () => portal.call('/auth/timezone', { method: 'PUT', token: staff, body: { timezone: '' } });
  const live = async (token, headers) => {
    const s = await listenTo(portal, token, headers);
    assert.equal(s.status, 200, s.body);
    await until('the first word', () => events(s).includes('hello'));
    return s;
  };
  /** Presses a number, as the page does. */
  const press = (token, from) => portal.call('/system/originate', { method: 'POST', token, body: { from, to: '2165550143' } });

  before(async () => {
    portal = await demoPortal({ prefix: 'live-', env: { SESSION_MAX_HOURS: '12', IDLE_MINUTES: '60', LOGIN_ACCOUNT_RATE_LIMIT: '100' } });
    staff = await portal.login(SUPER);
    admin = await portal.login(ADMIN);
    ids = portal.inDb(`
      const admin = db.prepare("SELECT id, tenant_id FROM users WHERE email = '${ADMIN}'").get();
      const user = db.prepare("SELECT id FROM users WHERE email = '${USER}'").get();
      const other = db.prepare("SELECT id, email, tenant_id FROM users WHERE role = 'customer_admin' AND tenant_id != ? AND status = 'active'").get(admin.tenant_id);
      // A line of the administrator's own with a phone on it, and the web page for the ordinary person.
      db.prepare('UPDATE tenants SET personal_portal = 1 WHERE id = ?').run(admin.tenant_id);
      db.prepare("UPDATE users SET portal_password_at = datetime('now') WHERE id = ?").run(user.id);
      const [mine, theirs] = db.prepare("SELECT id, number FROM extensions WHERE tenant_id = ? AND status = 'active' ORDER BY id").all(admin.tenant_id);
      db.prepare('UPDATE extensions SET user_id = NULL WHERE user_id IN (?, ?)').run(admin.id, user.id);
      for (const [person, line, id] of [[admin.id, mine.id, 1000], [user.id, theirs.id, 1004]]) {
        db.prepare('UPDATE extensions SET user_id = ? WHERE id = ?').run(person, line);
        // An id the simulated switch shows as connected.
        db.prepare("INSERT INTO devices (id, tenant_id, extension_id, label, kind, sip_username, sip_password) VALUES (?, ?, ?, 'Desk', 'desk_phone', ?, 'x')").run(id, admin.tenant_id, line, 'live-' + id);
      }
      return { admin: admin.id, tenant: admin.tenant_id, user: user.id, other, mine: mine.number, theirs: theirs.number };`);
    person = await signIn(USER);
    shop = await signIn(ids.other.email);
    assert.ok(person && shop, 'the ordinary person and the other account can sign in');
  });
  after(() => portal.stop());

  test('opens with what a proxy needs to let it through as it comes', async () => {
    const s = await live(admin);
    assert.match(s.headers['content-type'], /^text\/event-stream/);
    assert.equal(s.headers['x-accel-buffering'], 'no');
    assert.match(s.headers['cache-control'], /no-transform/);
    const head = await fetch(`${portal.base}/live/stream`, { method: 'HEAD', headers: { authorization: `Bearer ${admin}` } });
    assert.equal(head.status, 200, 'and a question about it is answered');
  });

  test('is only for a person on an account, signed in to the portal all the way', async () => {
    for (const [who, token, status] of [
      ['nobody', null, 401],
      ['staff', staff, 403],
      ['made up', 'x.y.z', 401],
    ]) assert.equal((await listenTo(portal, token)).status, status, who);
    // Ordinary people without a web page of their own, whose session is the app's.
    const app = await portal.call('/auth/app/login', { method: 'POST', body: { email: USER, password: 'demo1234' } });
    assert.equal((await listenTo(portal, app.body.token)).status, 403, 'the app');
    const key = await portal.call('/integrations/keys', { method: 'POST', token: admin, body: { name: 'k', access: 'write' } });
    assert.equal((await listenTo(portal, key.body.data.key)).status, 403, 'an API key');
    // A password without the second step.
    const half = await signIn(ADMIN);
    portal.inDb(`db.prepare("UPDATE sessions SET mfa_ok = 0 WHERE id = (SELECT id FROM sessions WHERE actor_id = ${ids.admin} AND actor = 'user' ORDER BY rowid DESC LIMIT 1)").run()`);
    assert.equal((await listenTo(portal, half)).status, 401, 'half signed in');
  });

  test('tells the person who pressed a number what became of the call, and nobody else', async () => {
    const [mine, tab, colleague, elsewhere] = [await live(admin), await live(admin), await live(person), await live(shop)];
    const placed = await press(admin, ids.mine);
    assert.equal(placed.status, 200, placed.text);
    await until('the result', () => events(mine).includes('click.result') && events(tab).includes('click.result'));
    const { data } = mine.said.find((x) => x.event === 'click.result');
    assert.equal(data.call_id, placed.body.data.call_id);
    assert.equal(data.state, 'answered');
    assert.deepEqual(Object.keys(data).sort(), ['call_id', 'device', 'from', 'message', 'state', 'to'], 'what asking would have said');
    const theirs = await press(person, ids.theirs);
    assert.equal(theirs.status, 200, theirs.text);
    await until('the ordinary person’s own', () => events(colleague).includes('click.result'));
    await wait(100);
    assert.deepEqual(events(elsewhere), ['hello']);
    assert.deepEqual(events(mine), ['hello', 'click.result'], 'not the colleague’s call, though they administer the account');
    assert.deepEqual(events(colleague), ['hello', 'click.result']);
    assert.equal(colleague.said[1].data.call_id, theirs.body.data.call_id);
  });

  test('a member of staff with the same number placing a call reaches no customer', async () => {
    portal.inDb(`
      db.pragma('foreign_keys = OFF');
      const s = db.prepare("SELECT * FROM staff WHERE email = '${SUPER}'").get();
      const cols = Object.keys(s).filter((c) => c !== 'id' && c !== 'email');
      db.prepare('DELETE FROM staff WHERE id = ?').run(${ids.admin});
      db.prepare(\`INSERT INTO staff (id, email, \${cols.join(', ')}) VALUES (${ids.admin}, 'same.number@platform.demo.com', \${cols.map((c) => '@' + c).join(', ')})\`).run(s);`);
    const same = await signIn('same.number@platform.demo.com');
    const s = await live(admin);
    const placed = await portal.call(`/system/originate?tenantId=${ids.tenant}`, { method: 'POST', token: same, body: { from: ids.mine, to: '2165550143' } });
    assert.equal(placed.status, 200, placed.text);
    await wait(200);
    assert.deepEqual(events(s), ['hello']);
  });

  test('does not count as somebody using the portal, whatever the page says of it', async () => {
    const token = await signIn(ADMIN);
    const row = `(SELECT id FROM sessions WHERE actor = 'user' AND actor_id = ${ids.admin} ORDER BY rowid DESC LIMIT 1)`;
    const id = portal.inDb(`db.prepare("UPDATE sessions SET last_seen_at = datetime('now', '-50 minutes') WHERE id = ${row}").run(); return db.prepare("SELECT id FROM sessions WHERE id = ${row}").get().id`);
    const seen = () => portal.inDb(`return Date.now() - Date.parse(db.prepare('SELECT last_seen_at FROM sessions WHERE id = ?').get('${id}').last_seen_at + 'Z')`);
    // With no word that it asks by itself.
    const s = await live(token);
    await change();
    await wait(300);
    assert.deepEqual(events(s), ['hello']);
    assert.ok(seen() > 49 * 60_000, 'the clock was put back');
    // And when the hour is up, the page loses it with the session.
    portal.inDb(`db.prepare("UPDATE sessions SET last_seen_at = datetime('now', '-61 minutes') WHERE id = '${id}'").run()`);
    await change();
    await s.over;
    assert.deepEqual(events(s), ['hello', 'end']);
    assert.equal(portal.inDb(`return db.prepare('SELECT ended_reason FROM sessions WHERE id = ?').get('${id}').ended_reason`), 'idle');
  });

  test('is gone with the session, the login, the password, the web page and the account', async () => {
    const tenant = `/tenants/${ids.tenant}`;
    const user = `/users/${ids.user}`;
    const web = (setting) => portal.call(`/users/personal-portal/${ids.user}`, { method: 'PUT', token: admin, body: { setting } });
    // A new password ends the sessions from before it, the suite's own among them.
    const again = async () => {
      portal.inDb(`db.prepare("UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE id = ${ids.user}), password_changed_at = NULL WHERE id = ${ids.admin}").run()`);
      admin = await signIn(ADMIN);
    };
    // Whatever fails below, the account is put back in service at the end, so
    // that one failure here is not reported again by every test after it.
    let restored;
    try {
      for (const [what, who, end, back] of [
        ['signed out', ADMIN, (token) => portal.call('/auth/logout', { method: 'POST', token })],
        ['signed out everywhere else', ADMIN, () => portal.call('/auth/sessions/end-others', { method: 'POST', token: admin })],
        ['the login switched off', USER, () => portal.call(`${user}?tenantId=${ids.tenant}`, { method: 'PATCH', token: admin, body: { status: 'disabled' } }), () => portal.call(`${user}?tenantId=${ids.tenant}`, { method: 'PATCH', token: admin, body: { status: 'active' } })],
        ['a new password', ADMIN, (token) => portal.call('/auth/change-password', { method: 'POST', token, body: { current_password: 'demo1234', new_password: 'plum tractor window' } }), again],
        ['the web page switched off', USER, () => web('off'), () => web('on')],
        ['the account suspended', ADMIN, () => portal.call(tenant, { method: 'PATCH', token: staff, body: { status: 'suspended' } })],
      ]) {
        const token = await signIn(who);
        assert.ok(token, `${what}: signs in first`);
        const s = await live(token);
        const began = Date.now();
        const done = await end(token);
        // Timed apart from the close, so that a slow run says which of the two
        // was slow: the change itself being answered, or the connection ending.
        const answered = Date.now() - began;
        assert.ok(done.status < 300, `${what}: ${done.text}`);
        await s.over;
        const took = Date.now() - began;
        assert.ok(took < 2500, `${what}: took ${took} ms (answered in ${answered} ms, closed ${took - answered} ms after that)`);
        assert.deepEqual(events(s), ['hello', 'end'], what);
        if (back) assert.ok(((await back())?.status ?? 200) < 300, `${what}: put back`);
      }
      assert.equal((await listenTo(portal, await signIn(ADMIN))).status, 403, 'nor is another one had while it is suspended');
    } finally {
      restored = await portal.call(tenant, { method: 'PATCH', token: staff, body: { status: 'active' } });
    }
    assert.equal(restored.status, 200);
  });

  test('tells nothing to a session that ended without anybody here ending it', async () => {
    const [first, second] = [await signIn(ADMIN), await signIn(ADMIN)];
    const stale = await live(first);
    const fresh = await live(second);
    // As another process does it: scripts/, a second server, the database itself.
    portal.inDb(`db.prepare("UPDATE sessions SET ended_at = datetime('now'), ended_reason = 'revoked' WHERE id = ?").run(JSON.parse(atob('${first.split('.')[1]}')).jti)`);
    await press(second, ids.mine);
    await until('the result', () => events(fresh).includes('click.result'));
    await stale.over;
    assert.deepEqual(events(stale), ['hello', 'end']);
  });

  test('a ninth browser takes the place of the one open longest', async () => {
    const token = await signIn(ADMIN);
    const nine = [];
    for (let i = 0; i < 9; i++) nine.push(await live(token));
    await nine[0].over;
    assert.deepEqual(nine[0].said.at(-1), { event: 'end', data: { why: 'too_many' } });
    assert.ok(nine.slice(1).every((s) => events(s).at(-1) === 'hello'));
  });

  test('stops at once with 200 of them open, and takes no new one meanwhile', async () => {
    const own = await demoPortal({ prefix: 'live-stop-', env: { SHUTDOWN_GRACE_MS: '5000' } });
    try {
      // 25 people with the eight browsers each that a person may have open.
      // Two hundred people signing in was nearly all of this test's time: a
      // sign-in is two bcrypt comparisons at full cost on purpose, which is
      // half a minute of the one server's processor on a quiet machine and
      // nearly two on a busy one, slowing every suite running beside it.
      // Stopping hangs up on each connection, whoever's it is.
      const people = own.inDb(`
        const t = db.prepare("SELECT tenant_id, password_hash FROM users WHERE email = '${ADMIN}'").get();
        const add = db.prepare("INSERT INTO users (tenant_id, email, name, role, account_kind, password_hash) VALUES (?, ?, ?, 'customer_admin', 'portal', ?)");
        return Array.from({ length: 25 }, (_, i) => (add.run(t.tenant_id, 'live' + i + '@acme.demo.com', 'Live ' + i, t.password_hash), 'live' + i + '@acme.demo.com'));`);
      const tokens = await Promise.all(people.map((e) => own.login(e)));
      const streams = await Promise.all(tokens.flatMap((t) => Array.from({ length: 8 }, () => listenTo(own, t))));
      assert.equal(streams.length, 200);
      await until('all of them', () => streams.every((s) => events(s).includes('hello')));
      // All still open: none took the place of another of the same person's.
      await wait(100);
      assert.ok(streams.every((s) => events(s).length === 1), 'every one of them is open');
      // With all of them open, the portal answers as it did.
      const asked = Date.now();
      for (let i = 0; i < 20; i++) assert.equal((await own.call('/auth/me', { token: tokens[i] })).status, 200);
      assert.ok(Date.now() - asked < 2000, `twenty answers took ${Date.now() - asked} ms`);
      const began = Date.now();
      const exit = own.exited();
      own.kill('SIGTERM');
      assert.equal(await exit, 0);
      assert.ok(Date.now() - began < 2500, `took ${Date.now() - began} ms to stop`);
      await Promise.all(streams.map((s) => s.over));
      assert.ok(streams.every((s) => s.said.at(-1).data.why === 'restart'), 'and each page was told why');
      assert.ok(!own.output.join('').includes('still had open connections'));
    } finally {
      own.stop();
    }
  });

  test('switched off, it says so quietly and everything else goes on', async () => {
    const own = await demoPortal({ prefix: 'live-off-', env: { LIVE_STREAMS_MAX: '0' } });
    try {
      const token = await own.login(ADMIN);
      const s = await listenTo(own, token);
      assert.equal(s.status, 503);
      assert.equal(s.headers['retry-after'], '120');
      assert.equal((await own.call('/auth/me', { token })).status, 200);
      assert.ok(!own.output.join('').includes('[error]'), 'and fills no log');
    } finally {
      own.stop();
    }
  });
});

describe('a page that has stopped reading', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-unit-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  test('is hung up on, and holds up nobody', async () => {
    Object.assign(process.env, { DB_PATH: path.join(dir, 'test.db'), ASTERISK_DRIVER: 'mock', AUDIT_LOG_FILE: 'off' });
    const { db, migrate } = await import('../src/db/index.js');
    migrate();
    const { sameNumbers } = await import('./helpers/same-numbers.js');
    if (!db.prepare('SELECT 1 FROM tenants').get()) sameNumbers(db, { accounts: [1] });
    const id = db.prepare("INSERT INTO users (tenant_id, email, name, role, account_kind, password_hash) VALUES (1, 'slow@example.com', 'Slow', 'customer_admin', 'portal', 'x')").run().lastInsertRowid;
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    const { signToken } = await import('../src/middleware/auth.js');
    const { openStream, openStreams, publish } = await import('../src/lib/live-stream.js');
    const page = (waiting) => ({
      written: [], writableLength: waiting, destroyed: false,
      on() {}, writeHead() {}, write(t) { this.written.push(t); }, end(t) { this.written.push(t); }, destroy() { this.destroyed = true; },
    });
    const [slow, quick] = [page(300 * 1024), page(0)];
    for (const res of [slow, quick]) openStream({ user, tokenAudience: 'portal', headers: { authorization: `Bearer ${signToken(user, 'portal', { mfaOk: true })}` } }, res);
    assert.equal(publish({ tenantId: 2, userIds: [id], event: 'x' }), 0, 'another account’s');
    assert.equal(publish({ tenantId: 1, userIds: [id, id], event: 'x', data: { line: 'a\n\nevent: y' } }), 1);
    assert.equal(slow.destroyed, true);
    assert.equal(quick.written.at(-1), 'event: x\ndata: {"line":"a\\n\\nevent: y"}\n\n', 'words with line ends in them stay one message');
    assert.equal(openStreams(), 1);
  });

  test('browsers that place calls leave room for the pages of the portal', async () => {
    const { MAX_FOR_BROWSERS, MAX_STREAMS, openBrowserStream, openStreams } = await import('../src/lib/live-stream.js');
    assert.ok(MAX_FOR_BROWSERS > 0 && MAX_FOR_BROWSERS < MAX_STREAMS);
    const opened = [];
    const one = (id) => {
      const res = { on(what, f) { if (what === 'close') res.over = f; }, writeHead() {}, write() { return true; }, end() { res.ended = true; }, destroy() {}, status(n) { res.code = n; return res; }, set: () => res, json: () => res };
      openBrowserStream(res, { user: { id, tenant_id: 1 }, check: () => {} });
      opened.push(res);
      return res;
    };
    // Nine of one person: the ninth takes the place of the first, and of no page.
    const pages = openStreams('pages');
    for (let n = 0; n < 9; n += 1) one(5000);
    assert.equal(openStreams('browsers'), 8);
    assert.equal(opened[0].ended, true);
    for (let n = 8; n < MAX_FOR_BROWSERS; n += 1) one(6000 + n);
    assert.equal(openStreams('browsers'), MAX_FOR_BROWSERS);
    assert.equal(one(9999).code, 503);
    assert.equal(openStreams('pages'), pages);
    for (const res of opened) res.over?.();
    assert.equal(openStreams('browsers'), 0);
  });

  test('a browser that places calls is not somebody at a page, and hears nothing of chat or who is about', async () => {
    const { hasStream, onPeople, openBrowserStream, openStream, openStreams, peopleOn, publish } = await import('../src/lib/live-stream.js');
    const { db } = await import('../src/db/index.js');
    const { signToken } = await import('../src/middleware/auth.js');
    const id = db.prepare("INSERT INTO users (tenant_id, email, name, role, account_kind, password_hash) VALUES (1, 'both@example.com', 'Both', 'customer_admin', 'portal', 'x')").run().lastInsertRowid;
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    const heard = [];
    onPeople((who, tenantId, here) => who === id && heard.push(here));
    const res = () => {
      const r = { written: [], writableLength: 0, destroyed: false, on(what, f) { if (what === 'close') r.over = f; }, writeHead() {}, write(t) { r.written.push(t); return true; }, end() {}, destroy() {}, status() { return r; }, set: () => r, json: () => r };
      return r;
    };
    const before = openStreams();
    const extension = res();
    openBrowserStream(extension, { user, check: () => {} });
    assert.equal(hasStream(id), false, 'the extension alone has them at their desk');
    assert.ok(!peopleOn(1).includes(id));
    assert.deepEqual(heard, []);
    const page = res();
    openStream({ user, tokenAudience: 'portal', headers: { authorization: `Bearer ${signToken(user, 'portal', { mfaOk: true })}` } }, page);
    assert.equal(hasStream(id), true);
    assert.deepEqual(heard, [true]);
    // Counted once each, against the one number for the server.
    assert.equal(openStreams(), before + 2);
    // Chat and who is about go to the page; the ring notice to whichever it is published for.
    publish({ tenantId: 1, userIds: [id], event: 'chat', data: { id: 1, kind: 'message', conversation_id: 1, message_id: 1 } });
    publish({ tenantId: 1, userIds: [id], event: 'presence', data: { again: true } });
    publish({ tenantId: 1, userIds: [id], event: 'ring', data: { ringing: [] } });
    publish({ tenantId: 1, userIds: [id], event: 'ring', data: { ringing: [] }, to: 'browsers' });
    assert.deepEqual(page.written.slice(1).map((t) => t.split('\n')[0]), ['event: chat', 'event: presence', 'event: ring']);
    assert.deepEqual(extension.written.slice(1).map((t) => t.split('\n')[0]), ['event: ring']);
    // The page goes: they are gone, though the extension is still connected.
    page.over();
    assert.deepEqual(heard, [true, false]);
    assert.equal(hasStream(id), false);
    extension.over();
    assert.deepEqual(heard, [true, false], 'the extension going says nothing of them');
    assert.equal(openStreams(), before);
  });
});
