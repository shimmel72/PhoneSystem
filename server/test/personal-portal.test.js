import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { demoPortal, ADMIN, USER, SUPER } from './helpers/demo.js';
import { totp } from '../src/lib/totp.js';

/**
 * A web page of their own for people who only have a phone.
 *
 * This opens the portal to every ordinary employee, so what is held here is
 * mostly what they cannot do:
 *
 *   - off until an administrator switches it on, with the words it always had;
 *   - the first web sign-in with a telephone's password can do nothing but
 *     choose another one, and not before the second factor;
 *   - every route the server mounts is refused by name unless it is on the
 *     list, and on the ones that are, a colleague's id, another account's and
 *     a member of staff who happens to share the person's id get nothing;
 *   - switching it off ends the web session and the browser phone, and the
 *     apps' own sign-in never notices any of it.
 */

const COLE = 'cole.league@acme.demo.com';
const OTHER_ADMIN = 'admin@sunrise.demo.com';
const OLD = 'demo1234';
const NEW = 'harbour-violet-lantern-42';
const SECRET = 'NOT-FOR-PAT';
const REFUSED = /not part of your own page/;

let portal;
let ids;
const call = (p, token, opts = {}) => portal.call(p, { ...opts, token });
const signIn = (email, password, extra = {}) =>
  portal.call('/auth/login', { method: 'POST', body: { email, password, ...extra } });
const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });
const account = (enabled) => as(ADMIN, '/users/personal-portal', { method: 'PUT', body: { enabled } });
const person = (id, setting, who = ADMIN) =>
  as(who, `/users/personal-portal/${id}`, { method: 'PUT', body: { setting } });

before(async () => {
  portal = await demoPortal({ prefix: 'personal-', env: {
    SIP_REGISTRAR_HOST: 'sip.example.test',
    SMS_PROVIDER: 'simulated',
    LOGIN_ACCOUNT_RATE_LIMIT: '1000',
    // The voicemail planted below has no audio on disk. The portal's sweep,
    // every 60 s, rightly marks such a message missing and stops listing it,
    // so on a slow machine it was gone by the time the lists were read.
    VOICEMAIL_SWEEP_SECONDS: '3600',
  } });
  ids = portal.inDb(`
    const b = (await import('bcryptjs')).default;
    const pat = db.prepare("SELECT * FROM users WHERE email = '${USER}'").get();
    const h = b.hashSync('${OLD}', 4);
    const cole = db.prepare("INSERT INTO users (email,name,password_hash,role,account_kind,tenant_id,reseller_id) VALUES ('${COLE}','Cole League',?,'customer_user','phone',1,1)").run(h).lastInsertRowid;
    // A member of staff whose id is Pat's.
    if (!db.prepare('SELECT 1 FROM staff WHERE id = ?').get(pat.id)) {
      db.prepare("INSERT INTO staff (id,email,name,password_hash,role) VALUES (?,'same-id@platform.demo.com','${SECRET} staff',?,'super_admin')").run(pat.id, h);
    }
    db.prepare("INSERT INTO sessions (id,actor,actor_id,audience,ip,mfa_ok) VALUES ('staff-same-id','staff',?,'portal','203.0.113.99',1)").run(pat.id);
    const line = (tenant, user, number, name) => db.prepare("INSERT INTO extensions (tenant_id,user_id,number,display_name,status,voicemail_enabled) VALUES (?,?,?,?,'active',1)").run(tenant, user, number, name).lastInsertRowid;
    const other = db.prepare("SELECT * FROM users WHERE tenant_id = 2 ORDER BY id LIMIT 1").get();
    const out = { pat: pat.id, cole, other: other.id };
    const patLine = db.prepare('SELECT * FROM extensions WHERE user_id = ? ORDER BY id LIMIT 1').get(pat.id);
    const make = (key, tenant, user, number, name) => {
      const mark = key === 'mine' ? 'MINE' : '${SECRET}';
      const ext = key === 'mine' ? patLine.id : line(tenant, user, number, name);
      const box = (db.prepare('SELECT id FROM voicemail_boxes WHERE extension_id = ?').get(ext)
        ?? { id: db.prepare("INSERT INTO voicemail_boxes (tenant_id,extension_id,mailbox,name,email,pin) VALUES (?,?,?,?,?,'')").run(tenant, ext, number, mark + ' box', mark + '@example.test').lastInsertRowid }).id;
      const message = db.prepare("INSERT INTO voicemail_messages (tenant_id,box_id,msg_id,caller_id_num,caller_id_name,path,transcript,received_at) VALUES (?,?,?,'+12125550001',?,'none/' || ? || '.wav',?,datetime('now'))").run(tenant, box, key, mark, key, mark).lastInsertRowid;
      const uid = 'call-' + key;
      const num = key === 'mine' ? patLine.number : number;
      const cdr = db.prepare("INSERT INTO cdrs (tenant_id,uniqueid,calldate,clid,src,dst,direction,disposition,duration,billsec,line_extension) VALUES (?,?,datetime('now','-1 hour'),?,'12125550001',?,'inbound','ANSWERED',60,50,?)").run(tenant, uid, mark, num, num).lastInsertRowid;
      const recording = db.prepare("INSERT INTO recordings (tenant_id,cdr_id,extension_id,user_id,uniqueid,src,dst,extension_number,started_at,duration,path) VALUES (?,?,?,?,?,?,?,?,datetime('now'),50,'none/' || ? || '.wav')").run(tenant, cdr, ext, user, uid, mark, num, num, key).lastInsertRowid;
      const desk = db.prepare("INSERT INTO devices (tenant_id,extension_id,user_id,label,kind,sip_username,sip_password,status) VALUES (?,?,?,?,'desk_phone',?,'x','active')").run(tenant, ext, user, mark + ' desk', 'psi-desk-' + key).lastInsertRowid;
      const web = key === 'mine' ? null : db.prepare("INSERT INTO devices (tenant_id,extension_id,user_id,label,kind,sip_username,sip_password,transport,status) VALUES (?,?,?,?,'webrtc',?,'x','transport-wss','active')").run(tenant, ext, user, mark + ' browser', 'psi-web-' + key).lastInsertRowid;
      for (const d of [desk, web].filter(Boolean)) {
        db.prepare("INSERT INTO e911_locations (tenant_id,device_id,caller_name,street,city,state,postal_code,status) VALUES (?,?,?,?,'Denver','CO','80202','unverified') ON CONFLICT DO NOTHING").run(tenant, d, mark, mark + ' street');
      }
      const did = db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,label,status,sms_enabled,destination_type,destination_id) VALUES (1,?,?,?,'active',1,'extension',?)").run(tenant, key === 'mine' ? '+13035550911' : key === 'colleague' ? '+13035550912' : '+13035550913', key === 'mine' ? 'Pat direct' : 'x', ext).lastInsertRowid;
      db.prepare("INSERT INTO sms_messages (tenant_id,purpose,to_number,body,direction,did_id,peer_number) VALUES (?,'texting','+12125550001',?,'out',?,'+12125550001')").run(tenant, mark, did);
      const chat = db.prepare("INSERT INTO chat_conversations (tenant_id,kind,name,created_by) VALUES (?,'channel',?,?)").run(tenant, mark, user).lastInsertRowid;
      db.prepare('INSERT INTO chat_members (tenant_id,conversation_id,user_id) VALUES (?,?,?)').run(tenant, chat, user);
      const said = db.prepare("INSERT INTO chat_messages (tenant_id,conversation_id,user_id,author_name,body) VALUES (?,?,?,?,'')").run(tenant, chat, user, mark).lastInsertRowid;
      const file = db.prepare("INSERT INTO chat_files (tenant_id,conversation_id,message_id,user_id,bytes,path,status) VALUES (?,?,?,?,1,?,'stored')").run(tenant, chat, said, user, tenant + '/none-' + key).lastInsertRowid;
      out[key] = { ext, box, message, recording, desk, web, did, chat, said, file };
    };
    make('mine', 1, pat.id, patLine.number, '');
    make('colleague', 1, cole, '2877', 'Cole League');
    make('elsewhere', 2, other.id, '2878', '${SECRET}');
    db.prepare('UPDATE tenants SET texting_enabled = 1, chat_allowed = 1, chat_enabled = 1').run();
    return out;`);
});
after(() => portal?.stop());

describe('off, as every account starts', () => {
  test('the portal’s door says what it always said, and the app’s is open', async () => {
    const res = await signIn(USER, OLD);
    assert.equal(res.status, 403);
    assert.equal(
      res.body.error,
      'This is a phone account, for the desktop app. It cannot sign in to the portal — ask your administrator for a portal login.',
    );
    const app = await portal.call('/auth/app/login', { method: 'POST', body: { email: USER, password: OLD } });
    assert.equal(app.status, 200, app.text);
    assert.ok(!('password_due' in app.body.user));
    const seen = await as(ADMIN, '/users/personal-portal');
    assert.equal(seen.body.data.enabled, false);
    assert.deepEqual(seen.body.data.people.map((p) => [p.setting, p.on]), seen.body.data.people.map(() => ['account', false]));
    assert.ok(!seen.body.data.people.some((p) => p.email === ADMIN), 'administrators have the portal already');
  });

  test('only an account administrator switches it on, for their own account and nobody else’s', async () => {
    const app = await portal.call('/auth/app/login', { method: 'POST', body: { email: USER, password: OLD } });
    for (const [method, p, body] of [
      ['GET', '/users/personal-portal'],
      ['PUT', '/users/personal-portal', { enabled: true }],
      ['PUT', `/users/personal-portal/${ids.pat}`, { setting: 'on' }],
    ]) assert.equal((await call(p, app.body.token, { method, body })).status, 403, `${method} ${p}`);
    assert.equal((await person(ids.pat, 'on', OTHER_ADMIN)).status, 404);
    assert.equal((await as(ADMIN, `/users/personal-portal/${ids.other}`, { method: 'PUT', body: { setting: 'on' } })).status, 404);
    const admin = portal.inDb(`return db.prepare("SELECT id FROM users WHERE email = '${ADMIN}'").get().id`);
    assert.equal((await person(admin, 'on')).status, 422);
    assert.equal((await person(ids.pat, 'maybe')).status, 422);
    assert.equal((await signIn(USER, OLD)).status, 403, 'and none of that opened the door');
  });
});

describe('the first sign-in on the web', () => {
  test('a telephone’s password opens nothing but the choosing of another', async () => {
    assert.equal((await person(ids.pat, 'on')).status, 200);
    // One person's switch is one person's.
    assert.equal((await signIn(COLE, OLD)).status, 403);
    const first = await signIn(USER, OLD);
    assert.equal(first.status, 200, first.text);
    assert.equal(first.body.user.password_due, true);
    const t = first.body.token;
    assert.equal((await call('/auth/me', t)).body.user.password_due, true);
    for (const p of ['/my', '/voicemail', '/cdrs', '/softphone', '/organisation/directory', '/auth/sessions']) {
      const res = await call(p, t);
      assert.equal(res.status, 403, p);
      assert.match(res.body.error, /new password first/);
    }
    const change = (current_password, new_password) =>
      call('/auth/change-password', t, { method: 'POST', body: { current_password, new_password } });
    assert.equal((await change('wrong-password-1', NEW)).status, 400);
    assert.equal((await change(OLD, OLD)).status, 422, 'the same one again is not a new one');
    const done = await change(OLD, NEW);
    assert.equal(done.status, 200, done.text);
    assert.equal((await call('/my', t)).status, 401, 'the old session is over');
    const me = await call('/auth/me', done.body.token);
    assert.equal(me.status, 200);
    assert.ok(!('password_due' in me.body.user));
    assert.equal((await call('/my', done.body.token)).status, 200);
    const again = await signIn(USER, NEW);
    assert.ok(!('password_due' in again.body.user), 'and it is asked once');
  });

  test('an administrator’s reset is a telephone’s password again', async () => {
    const id = ids.cole;
    await person(id, 'on');
    const first = await signIn(COLE, OLD);
    const done = await call('/auth/change-password', first.body.token, { method: 'POST', body: { current_password: OLD, new_password: NEW } });
    assert.equal(done.status, 200, done.text);
    // A reset ends every session older than it, to the second.
    await new Promise((r) => setTimeout(r, 1100));
    const reset = await as(ADMIN, `/users/${id}/reset-password`, { method: 'POST', body: { password: 'orchard-slate-window-77' } });
    assert.equal(reset.status, 200, reset.text);
    assert.equal((await call('/my', done.body.token)).status, 401);
    assert.equal((await signIn(COLE, 'orchard-slate-window-77')).body.user.password_due, true);
    await person(id, 'account');
  });

  test('a password chosen from an emailed link while the page is on is their own already', async () => {
    // Signed as the running server signs its own (helpers/demo.js).
    const link = () => portal.inDb(`process.env.JWT_SECRET = 'demo-portal-test-secret-0123456789abcdefghijkl';
      const { setupToken } = await import('./src/lib/setup-token.js');
      return setupToken('user', ${ids.cole});`);
    const off = await portal.call('/auth/set-password', { method: 'POST', body: { token: link(), password: 'gravel-lemon-turbine-61' } });
    assert.equal(off.status, 200, off.text);
    assert.equal(off.body.data.portal, false);
    assert.ok(!('personal_portal' in off.body.data), 'the answer the page has always had');
    await person(ids.cole, 'on');
    assert.equal((await signIn(COLE, 'gravel-lemon-turbine-61')).body.user.password_due, true);
    const on = await portal.call('/auth/set-password', { method: 'POST', body: { token: link(), password: 'gravel-lemon-turbine-62' } });
    assert.equal(on.status, 200, on.text);
    assert.equal(on.body.data.personal_portal, true);
    assert.ok(!('password_due' in (await signIn(COLE, 'gravel-lemon-turbine-62')).body.user));
    await person(ids.cole, 'account');
  });

  test('the second factor comes before the new password, and changing it does not skip the second factor', async () => {
    const h = `(await import('bcryptjs')).default.hashSync('${OLD}', 4)`;
    portal.inDb(`db.prepare("UPDATE users SET password_hash = ?, portal_password_at = NULL WHERE id = ${ids.cole}").run(${h})`);
    await person(ids.cole, 'on');
    let t = (await signIn(COLE, OLD)).body.token;
    const setup = await call('/auth/mfa/setup', t, { method: 'POST', body: { password: OLD } });
    assert.equal(setup.status, 200, setup.text);
    const secret = setup.body.secret;
    const enabled = await call('/auth/mfa/enable', t, { method: 'POST', body: { secret, code: totp(secret) } });
    assert.equal(enabled.status, 200, enabled.text);

    const half = await signIn(COLE, OLD);
    assert.equal(half.body.mfa, 'required');
    assert.equal(half.body.user.password_due, true);
    t = half.body.token;
    const early = await call('/auth/change-password', t, { method: 'POST', body: { current_password: OLD, new_password: NEW } });
    assert.equal(early.status, 401);
    assert.match(early.body.error, /authenticator/);
    for (const p of ['/my', '/voicemail', '/e911']) assert.ok([401, 403].includes((await call(p, t)).status), p);
    // A step ahead, because the step just used is spent.
    const verified = await call('/auth/mfa/verify', t, { method: 'POST', body: { code: totp(secret, Date.now() + 30_000) } });
    assert.equal(verified.status, 200, verified.text);
    assert.equal(verified.body.user.password_due, true);
    assert.equal((await call('/my', t)).status, 403, 'still owes a password');
    const done = await call('/auth/change-password', t, { method: 'POST', body: { current_password: OLD, new_password: NEW } });
    assert.equal(done.status, 200, done.text);
    assert.equal((await call('/my', done.body.token)).status, 200);
    portal.inDb(`db.prepare("UPDATE users SET mfa_enabled = 0, mfa_secret = '' WHERE id = ${ids.cole}").run()`);
    await person(ids.cole, 'account');
  });

  test('nobody turns a half-finished sign-in into a whole one by changing the password', async () => {
    // An administrator: the session handed back is as far in as the one it replaces.
    const admin = 'admin@sunrise.demo.com';
    portal.inDb(`const { encrypt } = await import('./src/lib/secrets.js');
      db.prepare("UPDATE users SET mfa_enabled = 1, mfa_secret = ? WHERE email = '${admin}'").run(encrypt('JBSWY3DPEHPK3PXP'))`);
    const half = await signIn(admin, OLD);
    assert.equal(half.body.mfa, 'required');
    const res = await call('/auth/change-password', half.body.token, { method: 'POST', body: { current_password: OLD, new_password: 'copper-meadow-signal-19' } });
    if (res.status === 200) assert.equal((await call('/users', res.body.token)).status, 401, 'still waiting for the code');
    portal.inDb(`db.prepare("UPDATE users SET mfa_enabled = 0, mfa_secret = '', password_hash = ? WHERE email = '${admin}'").run((await import('bcryptjs')).default.hashSync('${OLD}', 4))`);
  });
});

/** Every route behind the sign-in, from the source that mounts them and the routers themselves. */
function everyRoute() {
  const index = fs.readFileSync(path.join(import.meta.dirname, '../src/index.js'), 'utf8');
  const from = {};
  for (const m of index.matchAll(/import \{([^}]+)\} from '(\.\/routes\/[^']+)'/g)) {
    for (const part of m[1].split(',')) {
      const [name, alias] = part.trim().split(/\s+as\s+/);
      if (name) from[alias ?? name] = [m[2], name];
    }
  }
  const mounts = [...index.matchAll(/^secured\.use\(\s*'([^']+)',([^;]*)\);/gm)].map((m) => {
    const router = [...m[2].matchAll(/\b(\w+)\b/g)].map((x) => x[1]).filter((n) => from[n]);
    return { at: `/api${m[1]}`, router: router.at(-1) };
  });
  // A mount this cannot read would be a router this test never walks.
  assert.equal(mounts.length, [...index.matchAll(/^secured\.use\(/gm)].length - 1, 'every secured mount is read (one is the sign-in itself)');
  for (const m of mounts) assert.ok(m.router, `the router at ${m.at}`);
  mounts.push({ at: '/api/auth', router: 'authRoutes' });
  const rows = portal.inDb(`
    setTimeout(() => process.exit(0), 1500).unref();
    const out = [];
    for (const m of ${JSON.stringify(mounts.map((m) => ({ at: m.at, file: from[m.router][0].replace('./', './src/'), name: from[m.router][1] })))}) {
      const router = (await import(m.file))[m.name];
      const walk = (stack, base) => {
        for (const layer of stack) {
          if (layer.route) {
            const names = layer.route.stack.map((s) => s.name);
            for (const p of [].concat(layer.route.path)) for (const method of Object.keys(layer.route.methods)) {
              out.push({ method: method.toUpperCase(), path: (base + p).replace(/\\/$/, ''), signedIn: m.at !== '/api/auth' || names.includes('authenticate') });
            }
          } else if (layer.handle?.stack) throw new Error('a router inside a router at ' + m.at + ': teach this test to walk it');
        }
      };
      walk(router.stack, m.at);
    }
    return out;`);
  return rows;
}

describe('what the page may reach', () => {
  let token;
  before(async () => {
    token = (await signIn(USER, NEW)).body.token;
  });

  test('every route the server has is refused unless it is named', async () => {
    const { PERSONAL_ROUTES, personalMayCall } = await import('../src/lib/personal-portal.js');
    const routes = everyRoute().filter((r) => r.signedIn);
    assert.ok(routes.length > 500, `${routes.length} routes`);
    const key = (r) => `${r.method} ${r.path.replace(/:[A-Za-z]+/g, ':x')}`;
    const named = new Set(PERSONAL_ROUTES.map((l) => l.replace(/:[A-Za-z]+/g, ':x')));
    const real = new Set(routes.map(key));
    for (const n of named) assert.ok(real.has(n), `${n} is on the list and is not a route`);

    let refused = 0;
    for (const r of routes) {
      if (named.has(key(r))) continue;
      for (const id of [ids.mine.ext, ids.colleague.ext, ids.elsewhere.ext]) {
        const url = r.path.replace(/:[A-Za-z]+/g, String(id));
        assert.ok(!personalMayCall(r.method, url), `${r.method} ${url}`);
        const res = await portal.call(url.replace(/^\/api/, ''), { method: r.method, token, ...(['GET', 'HEAD'].includes(r.method) ? {} : { body: {} }) });
        assert.equal(res.status, 403, `${r.method} ${url} answered ${res.status} ${res.text.slice(0, 120)}`);
        assert.match(res.body.error, REFUSED);
        refused++;
        if (!r.path.includes(':')) break;
      }
    }
    assert.ok(refused > 500, `${refused} refusals`);
    // Mounted on its own, with its own sign-in.
    assert.match((await call('/sso/config', token)).body.error, REFUSED);
  });

  test('a different spelling of an address is not a way round', async () => {
    for (const p of ['/users', '/USERS', '/users/', '/users?x=/api/my', '/my/../users', '/my%2f..%2fusers', '//users', '/voicemail/%73ync', '/voicemail/sync', '/recordings/settings', '/recordings/people', '/e911/coverage', '/cdrs/reports/users', '/softphone/settings', '/extensions', `/extensions/${ids.mine.ext}`]) {
      const res = await fetch(portal.base + p, { headers: { authorization: `Bearer ${token}` } });
      assert.ok([403, 404].includes(res.status), `${p} answered ${res.status}`);
      assert.ok(!(await res.text()).includes('"data"'), p);
    }
    const post = await call('/voicemail/sync', token, { method: 'POST' });
    assert.match(post.body.error, REFUSED);
  });

  test('on the routes that are named, a colleague’s things and another account’s are not there', async () => {
    const { PERSONAL_ROUTES } = await import('../src/lib/personal-portal.js');
    const what = [
      [/\/extensions\/:id/, 'ext'],
      [/\/voicemail\/boxes\/:id/, 'box'],
      [/\/voicemail\/:id/, 'message'],
      [/\/recordings\/:id/, 'recording'],
      [/\/e911\/:id/, 'web'],
      [/\/texting\/numbers\/:id/, 'did'],
      [/\/texting\/media\/:id/, 'did'],
      [/\/system\/originate\/:call/, 'call'],
      [/\/calling-browsers\/:id/, 'browser'],
      [/\/my\/calendars\/:id/, 'calendar'],
      [/\/chat\/conversations\/:id/, 'chat'],
      [/\/chat\/messages\/:id/, 'said'],
      [/\/chat\/files\/:id/, 'file'],
    ];
    const BODY = {
      'PATCH /api/extensions/:id': { dnd: true },
      'PUT /api/voicemail/boxes/:id': { name: 'taken' },
      'PUT /api/e911/:id': { caller_name: 'Pat', street: '1 Main St', city: 'Denver', state: 'CO', postal_code: '80202' },
      'POST /api/voicemail/:id/forward': { to: [ids.mine.box], box_id: ids.mine.box },
      'POST /api/texting/numbers/:id/messages': { to: '+12125550001', body: 'hello', text: 'hello' },
      'POST /api/chat/conversations/:id/members': { user_ids: [ids.pat] },
      'POST /api/chat/conversations/:id/messages': { text: 'hello' },
      'POST /api/chat/conversations/:id/read': { message_id: 1 },
      'POST /api/chat/conversations/:id/files': { name: 'a.txt', bytes: 1 },
      'PATCH /api/chat/messages/:id': { text: 'hello' },
    };
    // A call is asked after by a number nobody can guess, and by whoever placed it.
    const lines = (await as(ADMIN, '/system/registrations')).body.data.filter((r) => r.registered && r.extension);
    const placed = await as(ADMIN, '/system/originate', { method: 'POST', body: { from: lines[0].extension, to: '2165550143' } });
    assert.equal(placed.status, 200, placed.text);
    ids.colleague.call = placed.body.data.call_id;
    ids.elsewhere.call = randomUUID();
    [ids.colleague.browser, ids.elsewhere.browser] = portal.inDb(`return [
      db.prepare('SELECT id, tenant_id FROM users WHERE id = ?').get(${ids.cole}), db.prepare('SELECT u.id, u.tenant_id FROM users u JOIN extensions e ON e.user_id = u.id WHERE e.id = ?').get(${ids.elsewhere.ext}),
    ].map((u, n) => db.prepare("INSERT INTO calling_browsers (tenant_id, user_id, name, token_hash, password_mark) VALUES (?, ?, '${SECRET}', ?, 'x')").run(u.tenant_id, u.id, 'fingerprint' + n).lastInsertRowid)`);
    // A colleague's calendar and one on another account: theirs alone to take away.
    [ids.colleague.calendar, ids.elsewhere.calendar] = portal.inDb(`return [
      db.prepare('SELECT id, tenant_id FROM users WHERE id = ?').get(${ids.cole}), db.prepare('SELECT u.id, u.tenant_id FROM users u JOIN extensions e ON e.user_id = u.id WHERE e.id = ?').get(${ids.elsewhere.ext}),
    ].map((u) => db.prepare("INSERT INTO calendar_connections (tenant_id, user_id, provider, name, credential) VALUES (?, ?, 'google_calendar', '${SECRET}', 'x')").run(u.tenant_id, u.id).lastInsertRowid)`);
    let asked = 0;
    for (const line of PERSONAL_ROUTES) {
      const [method, pattern] = line.split(' ');
      if (!pattern.includes(':') || pattern.startsWith('/api/auth')) continue;
      const kind = what.find(([re]) => re.test(pattern));
      assert.ok(kind, `${line}: say whose id this takes`);
      const targets = [ids.colleague[kind[1]], ids.elsewhere[kind[1]]];
      // For the browser phone's address, a colleague's desk phone too.
      if (kind[1] === 'web') targets.push(ids.colleague.desk, ids.elsewhere.desk);
      for (const id of targets) {
        const url = pattern.replaceAll(':id', id).replace(':call', id).replace(':kind', 'unavail').replace(':folder', 'old').replace(':peer', '%2B12125550001').replace('/api', '');
        const res = await call(url, token, { method, ...(method === 'GET' ? {} : { body: BODY[line] ?? {} }) });
        assert.ok([403, 404].includes(res.status), `${method} ${url} answered ${res.status} ${res.text.slice(0, 160)}`);
        assert.ok(!res.text.includes(SECRET), `${method} ${url}`);
        asked++;
      }
    }
    assert.ok(asked > 50, `${asked} asked`);
    const left = portal.inDb(`return {
      dnd: db.prepare('SELECT max(dnd) AS n FROM extensions WHERE id IN (${ids.colleague.ext},${ids.elsewhere.ext})').get().n,
      kept: db.prepare("SELECT count(*) AS n FROM voicemail_messages WHERE id IN (${ids.colleague.message},${ids.elsewhere.message}) AND status = 'stored' AND folder = 'INBOX'").get().n,
      boxes: db.prepare("SELECT count(*) AS n FROM voicemail_boxes WHERE name = 'taken'").get().n,
      browsers: db.prepare('SELECT count(*) AS n FROM calling_browsers').get().n,
      calendars: db.prepare('SELECT count(*) AS n FROM calendar_connections').get().n }`);
    assert.deepEqual(left, { dnd: 0, kept: 2, boxes: 0, browsers: 2, calendars: 2 });
  });

  test('the lists hold their own things, whatever filter is asked for', async () => {
    const lists = [
      '/my', '/my/phones', '/my/ring-notice', '/my/calendars', '/calling-browsers', '/voicemail', '/voicemail/summary', '/voicemail/boxes', '/cdrs', '/cdrs/summary', '/cdrs/timeseries', '/cdrs/export',
      '/recordings', '/recordings/summary', '/e911', '/softphone', '/texting', '/organisation/directory', '/organisation/directory.csv',
      '/auth/me', '/auth/sessions', '/auth/devices', '/legal/pending', '/legal/notice',
      '/chat/me', '/chat/people', '/chat/sync', '/chat/channels', '/chat/conversations',
    ];
    const filters = ['', '?tenantId=2', '?tenant_id=2', `?user_id=${ids.cole}`, `?extension=2877`, `?extension_id=${ids.colleague.ext}`, `?box_id=${ids.colleague.box}`, `?box=${ids.colleague.box}`, '?mine=0', `?search=${SECRET}`, `?q=${SECRET}`];
    for (const p of lists) {
      for (const f of filters) {
        const res = await call(p + f, token);
        assert.ok([200, 403, 404].includes(res.status), `${p}${f} answered ${res.status} ${res.text.slice(0, 200)}`);
        assert.ok(!res.text.includes(SECRET), `${p}${f} answered with somebody else’s`);
        assert.ok(!/enc:v1:|"sip_password"|"sip_username"|"password_hash"/.test(res.text), `${p}${f} carries a credential`);
      }
      assert.equal((await call(p, token)).status, 200, p);
    }
    const mine = (await call('/voicemail', token)).body.data;
    assert.ok(mine.some((m) => m.id === ids.mine.message));
    assert.ok((await call('/cdrs', token)).body.data.some((c) => c.uniqueid === 'call-mine'));
    // The member of staff who shares the id has a session: not this person's.
    assert.ok(!(await call('/auth/sessions', token)).text.includes('203.0.113.99'));
  });

  test('who is calling is switched on for oneself, and for nobody else whatever is sent', async () => {
    const on = () => portal.inDb(`return db.prepare('SELECT id FROM users WHERE ring_notice = 1 ORDER BY id').all().map((u) => u.id)`);
    assert.deepEqual(on(), []);
    const me = (await call('/my', token)).body.data.person.id;
    for (const body of [{ on: true, user_id: ids.cole }, { on: true, tenant_id: 2 }]) {
      const r = await call(`/my/ring-notice?user_id=${ids.cole}&tenantId=2`, token, { method: 'PUT', body });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.body.data.on, true);
    }
    assert.deepEqual(on(), [me]);
    // And an account's own switch for browsers is an administrator's.
    for (const [method, p] of [['GET', '/calling-browsers/account'], ['PUT', '/calling-browsers/account'], ['POST', '/calling-browsers/account/code']]) {
      const r = await call(p, token, { method, ...(method === 'GET' ? {} : { body: { on: true, user_id: me } }) });
      assert.equal(r.status, 403, `${method} ${p}`);
      assert.match(r.body.error, REFUSED);
    }
    assert.equal((await call('/my/ring-notice', token, { method: 'PUT', body: { on: false } })).body.data.on, false);
    assert.deepEqual(on(), []);
  });

  test('one’s own line, mailbox and nothing written on it that is not theirs', async () => {
    const my = (await call('/my', token)).body.data;
    assert.equal(my.person.email, USER);
    const line = my.lines.find((l) => l.id === ids.mine.ext);
    assert.deepEqual(line.numbers.includes('+13035550911'), true);
    assert.equal(line.mailbox_id, ids.mine.box);
    assert.ok(my.phones.some((d) => d.id === ids.mine.desk && d.what === 'Desk phone'));
    assert.match(my.browser_phone_cost, /adds nothing/);
    const set = await call(`/extensions/${ids.mine.ext}`, token, { method: 'PATCH', body: { dnd: true, forward_busy: line.number === '2877' ? '' : '2877' } });
    assert.equal(set.status, 200, set.text);
    assert.deepEqual(Object.keys(set.body.data).sort(), ['id', 'number']);
    assert.equal((await call('/my', token)).body.data.lines.find((l) => l.id === ids.mine.ext).dnd, true);
    // Nothing an administrator sets can be set from here.
    portal.inDb(`db.prepare('UPDATE extensions SET dnd = 0, forward_busy = ? WHERE id = ?').run('', ${ids.mine.ext})`);
    const before = portal.inDb(`return db.prepare('SELECT * FROM extensions WHERE id = ${ids.mine.ext}').get()`);
    for (const body of [{ user_id: ids.cole }, { status: 'disabled' }, { number: '2999' }, { call_recording: 'always' }, { display_name: 'Boss' }]) {
      await call(`/extensions/${ids.mine.ext}`, token, { method: 'PATCH', body });
    }
    assert.deepEqual(portal.inDb(`return db.prepare('SELECT * FROM extensions WHERE id = ${ids.mine.ext}').get()`), before);
  });

  test('a desk phone’s 911 address is not theirs to change here', async () => {
    const e911 = await call('/e911', token);
    assert.deepEqual(e911.body.data, [], 'no browser phone yet, so nothing listed');
    for (const [method, tail, body] of [['GET', ''], ['PUT', '', { caller_name: 'Pat', street: '9 Elsewhere', city: 'Denver', state: 'CO', postal_code: '80202' }], ['POST', '/validate', {}], ['POST', '/register', {}], ['GET', '/carrier']]) {
      const res = await call(`/e911/${ids.mine.desk}${tail}`, token, { method, body });
      assert.equal(res.status, 403, `${method} ${tail}`);
      assert.match(res.body.error, /browser phone/);
    }
    assert.equal(portal.inDb(`return db.prepare('SELECT street FROM e911_locations WHERE device_id = ${ids.mine.desk}').get().street`), 'MINE street');
  });
});

describe('the browser phone', () => {
  test('an administrator can give one, and it asks for its own 911 notice and address', async () => {
    const people = async () => (await as(ADMIN, '/softphone/settings')).body.data.people.map((p) => p.id);
    assert.ok((await people()).includes(ids.pat));
    assert.ok(!(await people()).includes(ids.cole), 'nobody without the web page is offered one');
    assert.equal((await as(ADMIN, `/softphone/people/${ids.cole}`, { method: 'PUT', body: { enabled: true } })).status, 422);
    await as(ADMIN, '/softphone/settings', { method: 'PUT', body: { enabled: true } });
    assert.equal((await as(ADMIN, `/softphone/people/${ids.pat}`, { method: 'PUT', body: { enabled: true } })).status, 200);

    const token = (await signIn(USER, NEW)).body.token;
    const start = await call('/softphone/start', token, { method: 'POST' });
    assert.equal(start.status, 201, start.text);
    const id = start.body.data.device.id;
    assert.equal(start.body.data.config.emergency.dispatchable, false);
    assert.equal(start.body.data.device.notice_accepted, false);
    const listed = (await call('/e911', token)).body.data;
    assert.deepEqual(listed.map((d) => d.device_id), [id]);
    const put = await call(`/e911/${id}`, token, { method: 'PUT', body: { caller_name: 'Pat', street: '1 Main St', city: 'Denver', state: 'CO', postal_code: '80202' } });
    assert.equal(put.status, 200, put.text);
    // An administrator puts it on a site: theirs to ask about, and not this page's.
    const site = await as(ADMIN, '/organisation/sites', { method: 'POST', body: { name: 'Akron office', street: '2 High St', city: 'Akron', state: 'OH', postal_code: '44308' } });
    assert.equal(site.status, 201, site.text);
    assert.equal((await as(ADMIN, `/organisation/devices/${id}`, { method: 'PUT', body: { site_id: site.body.data.id } })).status, 200);
    assert.match((await as(ADMIN, '/e911')).text, /2 High St/);
    for (const p of ['/e911', `/e911/${id}`, '/softphone', '/my']) assert.doesNotMatch((await call(p, token)).text, /Akron|High St|site_check/, p);
    const answer = await call(`/e911/${id}/site-address`, token, { method: 'POST', body: { answer: 'keep' } });
    assert.equal(answer.status, 403);
    assert.match(answer.body.error, REFUSED);
    await as(ADMIN, `/organisation/sites/${site.body.data.id}`, { method: 'DELETE' });
    assert.equal((await call('/softphone/notice', token, { method: 'POST', body: { version: start.body.data.notice?.version } })).status < 500, true);
    // Which browser it is connected in, so that it connects by itself after a reload.
    const browser = '00112233445566778899aabb';
    assert.equal((await call('/softphone/browser', token, { method: 'POST', body: { browser, connected: true } })).status, 200);
    assert.equal((await call('/softphone', token)).body.data.config.browser, browser);
  });

  test('an administrator correcting their name leaves the browser phone alone', async () => {
    const res = await as(ADMIN, `/users/${ids.pat}`, { method: 'PATCH', body: { name: 'Pat Renamed', role: 'customer_user' } });
    assert.equal(res.status, 200, res.text);
    const now = portal.inDb(`return { on: db.prepare('SELECT softphone_enabled FROM users WHERE id = ${ids.pat}').get().softphone_enabled,
      phone: db.prepare("SELECT status FROM devices WHERE user_id = ${ids.pat} AND kind = 'webrtc'").get().status }`);
    assert.deepEqual(now, { on: 1, phone: 'active' });
  });
});

describe('switching it off', () => {
  test('ends the web session and the browser phone at once, and leaves the apps signed in', async () => {
    const token = (await signIn(USER, NEW)).body.token;
    const app = await portal.call('/auth/app/login', { method: 'POST', body: { email: USER, password: NEW } });
    assert.equal(app.status, 200, app.text);
    assert.equal((await call('/my', token)).status, 200);
    // Another page of theirs, which had run out a moment before.
    const idle = (await signIn(USER, NEW)).body.token;
    const jti = JSON.parse(Buffer.from(idle.split('.')[1], 'base64url')).jti;
    portal.inDb(`db.prepare("UPDATE sessions SET ended_at = datetime('now'), ended_reason = 'idle' WHERE id = '${jti}'").run()`);
    assert.equal((await call('/softphone', idle)).body.session, 'idle');
    const off = await person(ids.pat, 'off');
    assert.equal(off.status, 200);
    const gone = await call('/my', token);
    assert.equal(gone.status, 401);
    // What the page's browser phone goes by: ended by somebody, and not by time.
    assert.equal(gone.body.session, 'portal_off');
    assert.equal((await call('/softphone', idle)).body.session, 'portal_off');
    assert.equal((await signIn(USER, NEW)).status, 403);
    assert.equal((await call('/auth/me', app.body.token)).status, 200);
    assert.deepEqual(
      portal.inDb(`return { on: db.prepare('SELECT softphone_enabled FROM users WHERE id = ${ids.pat}').get().softphone_enabled,
        phone: db.prepare("SELECT status FROM devices WHERE user_id = ${ids.pat} AND kind = 'webrtc'").get().status }`),
      { on: 0, phone: 'disabled' },
    );
    const log = portal.inDb(`return db.prepare("SELECT detail FROM audit_log WHERE action = 'personal_portal.person_set' ORDER BY id DESC LIMIT 1").get().detail`);
    assert.match(log, /"browser_phones_off":1/);
  });

  test('a person’s own setting stands against the account’s, either way', async () => {
    const on = await account(true);
    assert.equal(on.body.data.enabled, true);
    assert.equal((await signIn(USER, NEW)).status, 403, 'off for this one');
    assert.equal((await signIn(COLE, NEW)).status, 200, 'and on for the rest');
    await person(ids.pat, 'on');
    assert.equal((await account(false)).status, 200);
    assert.equal((await signIn(COLE, NEW)).status, 403);
    assert.equal((await signIn(USER, NEW)).status, 200);
  });

  test('an app’s session reaches what it always reached', async () => {
    const app = await portal.call('/auth/app/login', { method: 'POST', body: { email: USER, password: NEW } });
    for (const p of ['/extensions', '/dids', '/devices', '/contacts', '/e911', '/app/config', '/cdrs']) {
      const res = await call(p, app.body.token);
      assert.ok(!REFUSED.test(res.body?.error ?? ''), p);
      if (p !== '/app/config') assert.equal(res.status, 200, p);
    }
  });

  test('an administrator made an ordinary person loses the portal at once', async () => {
    const id = portal.inDb(`return db.prepare("INSERT INTO users (email,name,password_hash,role,tenant_id,reseller_id) VALUES ('was.admin@acme.demo.com','Was Admin',?,'customer_admin',1,1)").run((await import('bcryptjs')).default.hashSync('${OLD}', 4)).lastInsertRowid`);
    const token = (await signIn('was.admin@acme.demo.com', OLD)).body.token;
    assert.equal((await call('/users', token)).status, 200);
    assert.equal((await as(ADMIN, `/users/${id}`, { method: 'PATCH', body: { role: 'customer_user' } })).status, 200);
    assert.equal((await call('/users', token)).status, 401);
    assert.equal((await call('/auth/me', token)).status, 401);
  });

  test('the platform’s own staff can set it for an account they look after', async () => {
    const res = await as(SUPER, '/users/personal-portal?tenantId=2', { method: 'PUT', body: { enabled: true } });
    assert.equal(res.status, 200, res.text);
    const theirs = (await signIn(OTHER_ADMIN, OLD)).body.token;
    assert.equal((await call('/users/personal-portal', theirs)).body.data.enabled, true);
    assert.equal((await as(ADMIN, '/users/personal-portal')).body.data.enabled, false);
  });
});
