import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { setTimeout as wait } from 'node:timers/promises';
import { ADMIN, SUPER, USER, demoPortal } from './helpers/demo.js';

/**
 * The key a browser holds to place somebody's calls (lib/calling-browsers.js,
 * routes/click.js, extension/).
 *
 * It lies in a browser for months, so what has to hold is: it opens a call from
 * its own person's phones and who is ringing them, and no other route there is;
 * it never dials 911 in any form; and it is worth nothing any more the moment
 * its person's password, login or account is not what it was.
 */

const ROOT = path.join(import.meta.dirname, '..');
const EXTENSION = path.join(ROOT, '..', 'extension');
const PASSWORD = 'demo1234';
let portal;
let admin;
let user; // the ordinary person, on a web page of their own
let ids;
const open = new Set();

const run = (sql, ...a) => portal.inDb(`return db.prepare(${JSON.stringify(sql)}).run(...${JSON.stringify(a)}).changes`);
const rows = (sql, ...a) => portal.inDb(`return db.prepare(${JSON.stringify(sql)}).all(...${JSON.stringify(a)})`);
const signIn = async (email, password = PASSWORD) => (await portal.call('/auth/login', { method: 'POST', body: { email, password } })).body?.token;
const connect = (code, name = 'Chrome on Windows') => portal.call('/click/connect', { method: 'POST', body: { code, name } });
const codeFor = async (token) => {
  const res = await portal.call('/calling-browsers/code', { method: 'POST', token });
  assert.equal(res.status, 201, res.text);
  return res.body.data.code;
};
const newKey = async (token = user) => {
  const res = await connect(await codeFor(token));
  assert.equal(res.status, 201, res.text);
  return res.body.data.token;
};
const me = (token) => portal.call('/click/me', { token });
const call = (token, to, extra = {}) => portal.call('/click/call', { method: 'POST', token, body: { to, ...extra } });
const works = async (token) => (await me(token)).status === 200;
const account = (body, token = admin) => portal.call('/calling-browsers/account', { method: 'PUT', token, body });

/** An open connection for the ring notice: { status, said, over }. */
function listen(token) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${portal.base}/click/stream`, { agent: false, headers: { authorization: `Bearer ${token}` } });
    req.on('error', reject);
    req.on('response', (res) => {
      const s = { status: res.statusCode, said: '', close: () => req.destroy(), over: new Promise((r) => res.on('close', r)) };
      res.on('error', () => {});
      res.on('data', (d) => { s.said += d; });
      open.add(s);
      resolve(s);
    });
  });
}

before(async () => {
  portal = await demoPortal({ prefix: 'click-tokens-', env: { PUBLIC_BASE_URL: 'https://phones.example.com/' } });
  ids = portal.inDb(`
    const u = db.prepare('SELECT id, tenant_id FROM users WHERE email = ?').get('${USER}');
    const boss = db.prepare('SELECT id FROM users WHERE email = ?').get('${ADMIN}');
    const line = db.prepare("SELECT id, number FROM extensions WHERE user_id = ? AND status = 'active' ORDER BY CAST(number AS INTEGER)").get(u.id);
    db.prepare('UPDATE tenants SET personal_portal = 1, browser_calling = 0 WHERE id = ?').run(u.tenant_id);
    db.prepare("UPDATE users SET portal_password_at = datetime('now')").run();
    // A phone the simulated switch says is on.
    db.prepare("INSERT INTO devices (id, tenant_id, extension_id, user_id, label, kind, sip_username, sip_password) VALUES (1000, ?, ?, ?, 'My desk phone', 'desk_phone', 'click-on', 'x')").run(u.tenant_id, line.id, u.id);
    const theirs = db.prepare("SELECT d.id, e.number FROM devices d JOIN extensions e ON e.id = d.extension_id WHERE e.tenant_id = ? AND e.user_id != ? LIMIT 1").get(u.tenant_id, u.id);
    return { user: u.id, tenant: u.tenant_id, boss: boss.id, line: line.number, theirs };`);
  admin = await portal.login(ADMIN);
  user = await signIn(USER);
  assert.ok(user);
});
after(() => {
  for (const s of open) s.close();
  portal?.stop();
});

describe('switching it on', () => {
  test('is off for every account an update finds, and then nobody can connect a browser', async () => {
    assert.deepEqual(rows('SELECT DISTINCT browser_calling AS v FROM tenants'), [{ v: 0 }]);
    const mine = await portal.call('/calling-browsers', { token: user });
    assert.match(mine.body.data.problem, /has not switched this on/);
    assert.equal((await portal.call('/calling-browsers/code', { method: 'POST', token: user })).status, 403);
  });

  test("by an administrator of the account, and by no ordinary person", async () => {
    assert.equal((await account({ on: true }, user)).status, 403);
    assert.equal((await account({ on: 'yes' })).status, 422);
    const on = await account({ on: true });
    assert.deepEqual([on.status, on.body.data.on], [200, true], on.text);
    assert.equal(rows('SELECT count(*) AS n FROM tenants WHERE browser_calling = 1')[0].n, 1, 'and on that account only');
  });

  test("by a full administrator of the platform as well, and by no reseller's staff, who see it and can end one browser", async () => {
    const boss = await portal.login(SUPER);
    const at = `?tenantId=${ids.tenant}`;
    const [{ reseller_id: reseller }] = rows('SELECT reseller_id FROM tenants WHERE id = ?', ids.tenant);
    const [{ email: theirs }] = rows("SELECT email FROM staff WHERE role = 'reseller_admin' AND reseller_id = ? ORDER BY id", reseller);
    const made = await portal.call('/staff', { token: boss, method: 'POST', body: { email: 'tech@click-tokens.demo.com', name: 'Tech', password: 'violet harbour kettle 9', role: 'reseller_tech', reseller_id: reseller } });
    assert.equal(made.status, 201, made.text);
    const tech = await signIn('tech@click-tokens.demo.com', 'violet harbour kettle 9');
    for (const [who, token] of [['reseller admin', await portal.login(theirs)], ['reseller technician', tech]]) {
      assert.equal((await portal.call(`/calling-browsers/account${at}`, { token })).status, 200, `${who} sees it`);
      for (const on of [false, true]) assert.equal((await portal.call(`/calling-browsers/account${at}`, { method: 'PUT', token, body: { on } })).status, 403, `${who}: ${on}`);
      assert.equal(rows('SELECT browser_calling AS v FROM tenants WHERE id = ?', ids.tenant)[0].v, 1, `${who} left it as it was`);
    }
    const res = await portal.call(`/calling-browsers/account${at}`, { method: 'PUT', token: boss, body: { on: true } });
    assert.deepEqual([res.status, res.body.data?.on], [200, true], res.text);
    // And the page offers them no switch the server refuses.
    const page = fs.readFileSync(path.join(ROOT, '..', 'web', 'src', 'components', 'calling-browsers.tsx'), 'utf8');
    assert.match(page, /const maySwitch = canEdit && \(isCustomer \|\| isSuper\);/);
    assert.match(page, /disabled=\{!maySwitch \|\| save\.isPending/);
  });
});

describe('a code', () => {
  test('connects one browser, once, and is kept nowhere it can be read', async () => {
    const code = await codeFor(user);
    assert.match(code, /^[2-9A-Z]{4}-[2-9A-Z]{4}$/);
    const made = await connect(code.toLowerCase().replace('-', ' '));
    assert.equal(made.status, 201, made.text);
    const { token, person, phones, line } = made.body.data;
    assert.match(token, /^pdk_[\w-]{43}$/);
    assert.equal(line, ids.line);
    assert.ok(person && phones.some((p) => p.id === 1000));
    assert.equal((await connect(code)).status, 422, 'once');
    const { data } = (await portal.call('/calling-browsers', { token: user })).body;
    assert.equal(data.browsers.length, 1);
    assert.equal(data.browsers[0].name, 'Chrome on Windows');
    // Not in the database, the activity log, its file, the service log, or any answer after that one.
    const everywhere = [
      fs.readFileSync(portal.dbPath), fs.readFileSync(`${portal.dbPath}-wal`), fs.readFileSync(path.join(portal.dir, 'audit.log')), Buffer.from(portal.output.join('')), Buffer.from(JSON.stringify(data)), Buffer.from((await me(token)).text),
    ].map((b) => b.toString('latin1')).join('\n');
    assert.ok(!everywhere.includes(token.slice(4)), 'the key');
    assert.ok(!everywhere.includes(code) && !everywhere.includes(code.replace('-', '')), 'the code');
    assert.deepEqual(rows("SELECT DISTINCT action FROM audit_log WHERE action LIKE 'calling_browser%' ORDER BY action").map((r) => r.action),
      ['calling_browser.code_made', 'calling_browser.connected', 'calling_browsers.on']);
  });

  test('ends after ten minutes, when another is made, and when the password changes', async () => {
    const first = await codeFor(user);
    const second = await codeFor(user);
    assert.equal((await connect(first)).status, 422);
    run("UPDATE calling_browser_codes SET expires_at = datetime('now', '-1 second')");
    assert.equal((await connect(second)).status, 422);
    const third = await codeFor(user);
    const [{ password_hash: had }] = rows('SELECT password_hash FROM users WHERE id = ?', ids.user);
    run('UPDATE users SET password_hash = ? WHERE id = ?', 'another', ids.user);
    assert.equal((await connect(third)).status, 422);
    run('UPDATE users SET password_hash = ? WHERE id = ?', had, ids.user);
  });

  test('for somebody else is made by an administrator of their account, for people on it, and by nobody above', async () => {
    const make = (token, id, query = '') => portal.call(`/calling-browsers/account/code${query}`, { method: 'POST', token, body: { user_id: id } });
    const made = await make(admin, ids.user);
    assert.equal(made.status, 201, made.text);
    const theirs = await connect(made.body.data.code, 'Edge');
    assert.equal(theirs.body.data.line, ids.line, "it is that person's, not the administrator's");
    const [other] = rows('SELECT id FROM users WHERE tenant_id != ? LIMIT 1', ids.tenant);
    assert.equal((await make(admin, other.id)).status, 404);
    assert.equal((await make(user, ids.boss)).status, 403);
    assert.equal((await make(await portal.login(SUPER), ids.user, `?tenantId=${ids.tenant}`)).status, 403);
    // They see it and can end it, and it is said who made it.
    const { browsers } = (await portal.call('/calling-browsers', { token: user })).body.data;
    assert.equal(browsers.find((b) => b.name === 'Edge').made_by, ADMIN);
  });

  test('cannot be guessed at, and a wrong one uses nothing up for the right one until then', async () => {
    const own = await demoPortal({ prefix: 'click-guess-' });
    try {
      own.inDb('db.prepare("UPDATE tenants SET browser_calling = 1").run()');
      const boss = await own.login(ADMIN);
      const right = (await own.call('/calling-browsers/code', { method: 'POST', token: boss })).body.data.code;
      const attempt = (code) => own.call('/click/connect', { method: 'POST', body: { code } });
      for (let n = 0; n < 20; n += 1) assert.equal((await attempt(`2222-22${22 + n}`)).status, 422);
      assert.equal((await attempt(right)).status, 429, 'and then not even the right one, or guessing would show');
    } finally {
      own.stop();
    }
  });
});

describe('what the key opens', () => {
  let key;
  before(async () => { key = await newKey(); });

  test('is these and no other route there is, whatever is sent with it', async () => {
    const script = `
      const { app } = await import('./src/index.js');
      const { mountPath } = await import('./src/middleware/platform-gate.js');
      const all = [];
      const look = (stack, base) => { for (const l of stack) {
        if (l.route) for (const m of Object.keys(l.route.methods)) all.push([m.toUpperCase(), base + l.route.path]);
        else if (l.handle?.stack) look(l.handle.stack, base + mountPath(l));
      } };
      look(app._router.stack, '');
      process.stdout.write('@@' + JSON.stringify(all) + '@@', () => process.exit(0));`;
    const { NODE_PATH, ...env } = process.env;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT, encoding: 'utf8', stdio: 'pipe',
      env: { ...env, DB_PATH: path.join(portal.dir, 'walk.db'), PORT: '0', KNOWN_ADDRESSES_FILE: '/dev/null/x', ASTERISK_DRIVER: 'mock', APPLY_SPOOL: '/dev/null/apply', JWT_SECRET: 'walk-0123456789abcdefghijklmnopqrstuv' },
    });
    const all = JSON.parse(out.split('@@')[1]).filter(([, p]) => p.startsWith('/api'));
    assert.ok(all.length > 600, `only ${all.length} routes were found`);
    // What a stranger with no key at all gets is not opened by this one either:
    // the answers have to be the same, or an outright refusal.
    const opened = [];
    const ask = (method, at, token) => portal.call(at, { method, token, ...(method === 'GET' ? {} : { body: { tenant_id: ids.tenant } }) }).catch(() => ({ status: 0 }));
    for (let i = 0; i < all.length; i += 25) {
      await Promise.all(all.slice(i, i + 25).map(async ([m, p]) => {
        if (p.startsWith('/api/click/')) return;
        const method = m === '_ALL' ? 'GET' : m;
        const at = `${p.slice(4).replace(/:\w+(\([^)]*\))?/g, '1').replace(/[*^$\\]/g, '')}?tenantId=${ids.tenant}`;
        const { status } = await ask(method, at, key);
        if (status === 401) return;
        const nobody = await ask(method, at);
        if (nobody.status !== status && status !== 429 && nobody.status !== 429) opened.push(`${method} ${at}: ${nobody.status} for nobody, ${status} with the key`);
      }));
    }
    assert.deepEqual(opened, []);
    assert.ok(await works(key), 'and it is still good for what it is for');
    for (const at of ['/live/stream', '/my', '/my/phones', '/calling-browsers', '/cdrs', '/voicemail', '/users', '/app/me', '/auth/me']) assert.equal((await portal.call(at, { token: key })).status, 401, at);
    assert.equal((await portal.call('/system/originate', { method: 'POST', token: key, body: { from: ids.line, to: '2165550143' } })).status, 401);
  });

  test('a session or an API key does not open what is for it', async () => {
    for (const token of [admin, user, undefined, 'pdk_', `pdk_${'A'.repeat(43)}`, `${key}x`]) {
      for (const [method, at] of [['GET', '/click/me'], ['POST', '/click/call'], ['GET', '/click/stream'], ['DELETE', '/click/me'], ['GET', '/click/call/1']]) {
        assert.equal((await portal.call(at, { method, token, ...(method === 'POST' ? { body: { to: '2165550143' } } : {}) })).status, 401, `${method} ${at}`);
      }
    }
  });

  test("a call from its person's own phone, and the person's own only", async () => {
    const said = await call(key, '(216) 555-0143', { device_id: 1000 });
    assert.equal(said.status, 200, said.text);
    assert.equal(said.body.data.to, '2165550143');
    assert.equal(said.body.data.device.id, 1000);
    const at = `/click/call/${said.body.data.call_id ?? said.body.data.id}`;
    assert.equal((await portal.call(at, { token: key })).status, 200);
    // Neither another browser of theirs nor their page is told how it went.
    assert.equal((await portal.call(at, { token: await newKey() })).status, 404);
    assert.equal((await portal.call(`/system/originate/${at.split('/').pop()}`, { token: user })).status, 404);
    // Whatever else is asked for.
    assert.equal((await call(key, '2165550143', { device_id: ids.theirs.id })).status, 422);
    const [log] = rows("SELECT detail, actor_id FROM audit_log WHERE action = 'call.originated' ORDER BY id DESC LIMIT 1");
    assert.equal(JSON.parse(log.detail).from, ids.line);
    assert.equal(JSON.parse(log.detail).asked_from, 'Chrome on Windows');
    await wait(1100);
    const other = await call(key, '2165550144', { from: ids.theirs.number, line: ids.theirs.number, tenant_id: 2, extension: ids.theirs.number });
    if (other.status === 200) assert.equal(JSON.parse(rows("SELECT detail FROM audit_log WHERE action = 'call.originated' ORDER BY id DESC LIMIT 1")[0].detail).from, ids.line);
    else assert.equal(other.status, 409, other.text);
  });

  test("an administrator's browser rings the administrator's own phone and nobody else's either", async () => {
    const theirs = await newKey(admin);
    assert.equal((await call(theirs, '2165550143', { device_id: 1000 })).status, 422);
    const { phones } = (await me(theirs)).body.data;
    assert.ok(phones.every((p) => rows('SELECT 1 AS y FROM extensions WHERE number = ? AND tenant_id = ? AND user_id = ?', p.line, ids.tenant, ids.boss).length), 'only their own are offered');
  });

  test('never 911, 933, 988, 711 or another short number, in any form', async () => {
    const forms = [
      '911', '933', '988', '711', '112', '999', '411', '211', '*67911', '*67 933', '*67+1911', '*679911', '9911', '1911', '+911', '+1911', '+1 911', '9-1-1', '(911)', '911#', '*911', '91911', '011911', '9011911',
      '00911', '+933', '+1933', '9933', '1988', '+988', '+1711', '9711', '+112', '+999', '1999', '+1 (911)', '１１', 'tel:911', '911;ext=1', '911 x1', '0119 11', '011 1 911', '011 1 911 555 0143', '+1 911 555 0143', '216 911 0143', '911 555 0143',
      '100', '1001', ids.line, '*97', '*72', '*672165550143', '5550143', '12345', '21655501431', '', '2165550143\r\nExten: 911', '2165550143,,911', '2165550143#911',
    ];
    const placed = () => rows("SELECT count(*) AS n FROM audit_log WHERE action = 'call.originated'")[0].n;
    const before = placed();
    for (const to of forms) assert.equal((await call(key, to)).status, 422, JSON.stringify(to));
    assert.equal(placed(), before);
  });

  test('the limits are the ones of the person, however many browsers they have', async () => {
    const keys = [key, await newKey()];
    const answers = [];
    for (let n = 0; n < 24; n += 1) answers.push((await call(keys[n % 2], `21655502${10 + n}`)).status);
    assert.ok(answers.includes(429), `all of ${answers}`);
  });

  test('who is ringing its person: at once, and until it is ended', async () => {
    const s = await listen(key);
    assert.equal(s.status, 200);
    for (let n = 0; n < 100 && !/ring/.test(s.said); n += 1) await wait(20);
    // What rings now, which is nothing unless the simulated switch has just
    // made up a call to one of this person's own lines.
    const [, first] = /^event: hello\ndata: \{\}\n\nevent: ring\ndata: (\{"ringing":\[.*?\]\})\n\n/.exec(s.said) ?? [];
    assert.ok(first, s.said);
    const own = rows('SELECT number FROM extensions WHERE user_id = ?', ids.user).map((e) => e.number);
    assert.deepEqual(JSON.parse(first).ringing.filter((r) => !own.includes(r.line)), []);
    // What is told to their open page is not told to it.
    run('UPDATE users SET ring_notice = 0 WHERE id = ?', ids.user);
    const { browsers } = (await portal.call('/calling-browsers', { token: user })).body.data;
    for (const b of browsers) assert.equal((await portal.call(`/calling-browsers/${b.id}`, { method: 'DELETE', token: user })).status, 200);
    await Promise.race([s.over, wait(4000).then(() => assert.fail('it stayed open'))]);
    assert.equal(await works(key), false);
  });
});

describe('it ends', () => {
  const freshUser = async () => { user = await signIn(USER); };

  test('when the browser says so itself, and when its person or their administrator does, and by nobody else', async () => {
    const one = await newKey();
    assert.equal((await portal.call('/click/me', { method: 'DELETE', token: one })).status, 200);
    assert.equal(await works(one), false);
    const two = await newKey();
    const [{ id }] = rows('SELECT id FROM calling_browsers WHERE user_id = ? ORDER BY id DESC LIMIT 1', ids.user);
    // The administrator's own list is theirs, and another account's administrator finds nothing.
    assert.equal((await portal.call(`/calling-browsers/${id}`, { method: 'DELETE', token: admin })).status, 404);
    const [stranger] = rows("SELECT email FROM users WHERE tenant_id != ? AND role = 'customer_admin' AND status = 'active' LIMIT 1", ids.tenant);
    const elsewhere = await signIn(stranger.email);
    assert.equal((await portal.call(`/calling-browsers/account/${id}`, { method: 'DELETE', token: elsewhere })).status, 404);
    assert.deepEqual((await portal.call('/calling-browsers/account', { token: elsewhere })).body.data.browsers, []);
    assert.equal((await portal.call(`/calling-browsers/account/${id}`, { method: 'DELETE', token: user })).status, 403);
    assert.ok(await works(two));
    assert.equal((await portal.call(`/calling-browsers/account/${id}`, { method: 'DELETE', token: admin })).status, 200);
    assert.equal(await works(two), false);
  });

  test('is not somebody on the staff with the same number', async () => {
    const [staff] = rows('SELECT id FROM staff WHERE email = ?', SUPER);
    const boss = await portal.login(SUPER);
    portal.inDb(`db.prepare("INSERT INTO calling_browsers (tenant_id, user_id, name, token_hash, password_mark) SELECT tenant_id, id, 'Theirs', 'x' || id, 'x' FROM users WHERE id = ?").run(${staff.id})`);
    const [{ id }] = rows("SELECT id FROM calling_browsers WHERE name = 'Theirs'");
    assert.deepEqual((await portal.call('/calling-browsers', { token: boss })).body.data.browsers, []);
    assert.equal((await portal.call(`/calling-browsers/${id}`, { method: 'DELETE', token: boss })).status, 404);
    assert.equal((await portal.call('/calling-browsers/code', { method: 'POST', token: boss })).status, 403);
    assert.equal(run("DELETE FROM calling_browsers WHERE name = 'Theirs'"), 1);
  });

  test('when the person changes their password, or an administrator sets one', async () => {
    const one = await newKey();
    const changed = await portal.call('/auth/change-password', { method: 'POST', token: user, body: { current_password: PASSWORD, new_password: 'a much longer one 77' } });
    assert.equal(changed.status, 200, changed.text);
    assert.equal(await works(one), false);
    user = await signIn(USER, 'a much longer one 77');
    const two = await newKey();
    const s = await listen(two);
    const reset = await portal.call(`/users/${ids.user}/reset-password`, { method: 'POST', token: admin, body: { password: 'and another one 78' } });
    assert.equal(reset.status, 200, reset.text);
    await Promise.race([s.over, wait(6000).then(() => assert.fail('the connection stayed open'))]);
    assert.equal(await works(two), false);
    portal.inDb(`const b = (await import('bcryptjs')).default; db.prepare("UPDATE users SET password_hash = ?, portal_password_at = datetime('now') WHERE id = ?").run(b.hashSync('${PASSWORD}', 4), ${ids.user})`);
    await freshUser();
  });

  test('when they sign out everywhere else, and when somebody clears their authenticator', async () => {
    const one = await newKey();
    const ended = await portal.call('/auth/sessions/end-others', { method: 'POST', token: user });
    assert.equal(ended.status, 200, ended.text);
    assert.equal(await works(one), false);
    assert.ok(await signIn(USER));
  });

  test('when their login is switched off, and does not come back with it', async () => {
    const one = await newKey();
    const code = await codeFor(user);
    const off = await portal.call(`/users/${ids.user}`, { method: 'PATCH', token: admin, body: { status: 'disabled' } });
    assert.equal(off.status, 200, off.text);
    assert.equal(await works(one), false);
    assert.equal((await connect(code)).status, 422);
    assert.equal((await portal.call(`/users/${ids.user}`, { method: 'PATCH', token: admin, body: { status: 'active' } })).status, 200);
    assert.equal(await works(one), false);
    assert.equal((await connect(code)).status, 422);
    await freshUser();
  });

  test('for as long as the account is suspended or holds health information, and is there again after', async () => {
    const one = await newKey();
    for (const [set, back, why] of [
      ["UPDATE tenants SET status = 'suspended' WHERE id = ?", "UPDATE tenants SET status = 'active' WHERE id = ?", /not in service/],
      ["UPDATE tenants SET calling_restricted = 1, restricted_by = 'signup' WHERE id = ?", "UPDATE tenants SET calling_restricted = 0, restricted_by = '' WHERE id = ?", /has been checked/],
      ['UPDATE tenants SET phi_mode = 1 WHERE id = ?', 'UPDATE tenants SET phi_mode = 0 WHERE id = ?', /health information/],
    ]) {
      run(set, ids.tenant);
      const refused = [await me(one), await call(one, '2165550143'), await portal.call('/click/stream', { token: one })];
      for (const res of refused) {
        assert.equal(res.status, 403, res.text);
        assert.match(res.body.error, why);
      }
      run(back, ids.tenant);
      assert.ok(await works(one));
    }
  });

  test('after three months unused; and after the account switches it off, for everybody on it', async () => {
    const one = await newKey();
    run("UPDATE calling_browsers SET last_seen_at = datetime('now', '-91 days')");
    assert.equal(await works(one), false);
    assert.deepEqual((await portal.call('/calling-browsers/account', { token: admin })).body.data.browsers, [], 'nor are the others listed');
    const two = await newKey();
    const code = await codeFor(user);
    assert.equal((await account({ on: false })).body.data.on, false);
    assert.equal(await works(two), false);
    assert.equal((await account({ on: true })).status, 200);
    assert.equal(await works(two), false, 'and switching it on again brings none back');
    assert.equal((await connect(code)).status, 422);
  });

  test('with no more than eight at once', async () => {
    for (let n = 0; n < 8; n += 1) await newKey();
    const ninth = await connect(await codeFor(user));
    assert.equal(ninth.status, 409, ninth.text);
    run('DELETE FROM calling_browsers');
  });
});

describe('the extension', () => {
  const context = {};
  context.self = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(EXTENSION, 'numbers.js'), 'utf8'), context);
  const { numberToCall, numberInLink, numbersIn, numberInSelection, asksFirst } = context.CallingNumbers;
  const found = (text) => [...numbersIn(text)].map((n) => text.slice(n.index, n.index + n.length));

  test('finds telephone numbers as people write them', () => {
    for (const n of ['(216) 555-0143', '216-555-0143', '216.555.0143', '216 555 0143', '+1 216 555 0143', '1-216-555-0143', '+12165550143', '+44 20 7946 0958', '+49 (0)30 123456']) {
      assert.deepEqual(found(`Call ${n}, or write.`), [n]);
    }
  });

  test('and leaves alone what only looks like one', () => {
    for (const text of [
      '2026-12-29 10:15:30', '12/29/2026', '29.12.2026', '4111 1111 1111 1111', '4111-1111-1111-1111', '3782 822463 10005', '378-282-2463-10005', '2165550143', 'SSN 123-45-6789', '$216 555-0143', 'order 123-456-7890-12',
      '2024-216-555-0143', '216-555-0143-2024', 'https://example.com/216-555-0143', '911', '9-1-1', '+1 911', '911-555-0143', '216-911-0143', '192.168.100.2000', '988', '1 (800) 911-0000 0',
    ]) assert.deepEqual(found(text), [], text);
  });

  test('calls from a link or a marked number what the server would, and never 911', async () => {
    const { outsideNumber } = await import('../src/lib/click-call.js').catch(() => ({}));
    const both = (n) => { const it = numberToCall(n); if (it && outsideNumber) assert.equal(outsideNumber(it), it, n); return it; };
    for (const n of ['911', '+911', '1911', '9911', '*67911', '011911', '933', '988', '711', '112', '999', '+1 911 555 0143', '100', '', null, '5550143', '0111911']) assert.equal(both(n), null, String(n));
    for (const [n, to] of [['(216) 555-0143', '2165550143'], ['+1 216 555 0143', '+12165550143'], ['+44 (0)20 7946 0958', '+442079460958'], ['011 44 20 7946 0958', '011442079460958'], ['+65 6123 4567', '+6561234567']]) assert.equal(both(n), to);
    for (const h of ['tel:911', 'tel:+1911', 'tel:9911', 'tel:*67911', 'tel:%39%31%31', 'TEL://911', 'tel:911;ext=1', 'tel:5550143;phone-context=+1216', 'tel:%', 'mailto:a@b.c', '']) assert.equal(numberInLink(h), null, h);
    assert.deepEqual({ ...numberInLink('tel:+1-216-555-0143;ext=12') }, { number: '+12165550143', extension: '12' });
    assert.deepEqual({ ...numberInLink('tel:2165550143,,34') }, { number: '2165550143', extension: '34' });
    assert.equal(numberInSelection(' Dana, 216-555-0143 (desk)'), '2165550143');
    assert.equal(numberInSelection('216-555-0143 or 216-555-0144'), null);
    for (const n of ['+442079460958', '8765550143', '9005550143', '011442079460958']) assert.ok(asksFirst(n), n);
    for (const n of ['2165550143', '+12165550143', '18005550143']) assert.ok(!asksFirst(n), n);
  });

  test('asks for no site when it is installed, and runs nothing it did not bring', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(EXTENSION, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.permissions, ['storage', 'contextMenus', 'notifications', 'alarms', 'activeTab', 'scripting']);
    for (const none of ['host_permissions', 'content_scripts', 'web_accessible_resources', 'externally_connectable']) assert.ok(!(none in manifest), none);
    for (const file of fs.readdirSync(EXTENSION).filter((f) => /\.(js|html)$/.test(f))) {
      const text = fs.readFileSync(path.join(EXTENSION, file), 'utf8');
      assert.ok(!/\beval\(|new Function|innerHTML|insertAdjacentHTML|document\.write/.test(text), file);
      assert.ok(!/<script(?![^>]*src=")|src="https?:/.test(text), file);
    }
    // The page's own script has no way out but the worker, and asks it for a call and nothing else.
    const page = fs.readFileSync(path.join(EXTENSION, 'page.js'), 'utf8');
    assert.ok(!/\bfetch\b|XMLHttpRequest|WebSocket|sendBeacon|chrome\.storage|location\.|document\.title|\.cookie/.test(page));
    assert.deepEqual([...page.matchAll(/sendMessage\(([^)]*)\)/g)].map((m) => m[1]), ['{ call: number }']);
  });

  test('is handed out by the portal and by the script, with its name and address in it', async () => {
    const res = await fetch(`${portal.base}/click/extension.zip`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition'), /calling-extension\.zip"$/);
    const zip = path.join(portal.dir, 'got.zip');
    fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
    const byScript = path.join(portal.dir, 'made.zip');
    execFileSync(process.execPath, [path.join(ROOT, '..', 'scripts', 'build-extension.mjs'), '--name', "Dana's \"Phones\" </script>", '--address', 'https://portal.example.com/', '--out', byScript], { stdio: 'pipe' });
    const unpack = (file) => {
      const buffer = fs.readFileSync(file);
      return JSON.parse(execFileSync('python3', ['-I', '-c', 'import sys,zipfile,json\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(json.dumps({n:z.read(n).decode("latin1") for n in z.namelist()}))', file], { encoding: 'utf8', maxBuffer: buffer.length * 20 }));
    };
    const given = unpack(zip);
    assert.deepEqual(Object.keys(given).sort(), fs.readdirSync(EXTENSION, { recursive: true }).filter((f) => fs.statSync(path.join(EXTENSION, f)).isFile()).sort());
    assert.match(JSON.parse(given['manifest.json']).name, / calling$/);
    const portalOf = (files) => { const c = {}; c.self = c; vm.runInNewContext(files['portal.js'], c); return { ...c.PORTAL }; };
    assert.equal(portalOf(given).address, 'https://phones.example.com');
    assert.deepEqual(portalOf(unpack(byScript)), { name: "Dana's \"Phones\" </script>", address: 'https://portal.example.com' });
  });
});
