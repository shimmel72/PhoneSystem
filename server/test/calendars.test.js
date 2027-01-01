import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ADMIN, SUPER, USER, demoPortal } from './helpers/demo.js';
import { calendarStandIn } from './helpers/calendar-stand-in.js';

/**
 * People's own calendars, for "In a meeting" (services/calendars.js,
 * docs/integrations.md#calendars).
 *
 * What has to hold. Nobody hears of it before the owner has registered an app
 * (or an account its own). Each person connects only their own, and the way
 * back has to be finished by the window that began it. Only start and end of
 * what is busy is kept: a meeting's name, place or anybody in it is in no
 * table. Tentative, free, out of office and all-day are not a meeting. It
 * shows below do not disturb and above away. It changes nothing a phone or the
 * switch reads: the switch's files are the same with it as without, and 911
 * goes where it went. Keys are never in an answer, the activity log or the
 * server's log. Erasing a person, or their taking it away, tells the service.
 *
 * Every calendar here is a stand-in on this machine.
 */

const cal = await calendarStandIn();
const AT = 'https://portal.example.com';
// The snippets run against the database (inDb) reach the stand-in too.
Object.assign(process.env, cal.env);
let portal;
const as = {};
const call = (who, method, url, body) => portal.call(url, { token: as[who], method, body });
const inDb = (src) => portal.inDb(src);
const hop = (address, headers = {}) => fetch(address.replace(AT, portal.origin), { redirect: 'manual', headers });
const HOUR = 3_600_000;
let ids;
let calendars;

before(async () => {
  portal = await demoPortal({ prefix: 'calendars-', env: { ...cal.env, PUBLIC_BASE_URL: AT, LOGIN_ACCOUNT_RATE_LIMIT: '200', AUTH_RATE_LIMIT: '500', WEB_DIST_DIR: '/nonexistent' } });
  ids = inDb(`
    const user = db.prepare("SELECT * FROM users WHERE email = '${USER}'").get();
    const admin = db.prepare("SELECT * FROM users WHERE email = '${ADMIN}'").get();
    const other = db.prepare("SELECT * FROM users WHERE role = 'customer_admin' AND status = 'active' AND tenant_id != ? ORDER BY id").get(user.tenant_id);
    // Who is available is shown on both accounts.
    db.prepare('UPDATE tenants SET presence_enabled = 1 WHERE id IN (?, ?)').run(user.tenant_id, other.tenant_id);
    return { user: user.id, admin: admin.id, acme: user.tenant_id, other: other.email, otherTenant: other.tenant_id };`);
  // The ten-minute look, run here, where the stand-in can answer it: a snippet would hold this process up while it waits.
  Object.assign(process.env, { DB_PATH: portal.dbPath, JWT_SECRET: 'demo-portal-test-secret-0123456789abcdefghijkl', ASTERISK_DRIVER: 'mock', CDR_BACKFILL_FILE: 'off' });
  calendars = await import('../src/services/calendars.js');
  for (const [name, email] of [['super', SUPER], ['admin', ADMIN], ['user', USER], ['other', ids.other]]) as[name] = await portal.login(email);
});
after(() => {
  portal?.stop();
  cal.close();
});
beforeEach(() => {
  inDb("db.prepare('DELETE FROM calendar_connections').run()");
  Object.assign(cal, { deny: false, googleBusy: [], msItems: [] });
  cal.renewals.length = 0;
  cal.reads.length = 0;
  cal.revoked.length = 0;
});

const owner = (provider, enabled = true) =>
  call('super', 'PUT', `/platform/connectors/${provider}`, { enabled, client_id: cal[provider.split('_')[0]].clientId, client_secret: cal[provider.split('_')[0]].clientSecret });

/** The whole way there and back, as a browser goes it, finished by the page with what its window kept. */
async function connect(who, provider, { secret, change = (a) => a } = {}) {
  const started = await call(who, 'POST', '/my/calendars', { provider });
  assert.equal(started.status, 200, started.text);
  const first = await hop(started.body.data.url);
  const there = first.headers.get('location');
  const back = (await hop(there)).headers.get('location');
  const last = (await hop(change(back), { cookie: first.headers.get('set-cookie').split(';')[0] })).headers.get('location');
  const q = new URL(last).searchParams;
  if (!q.get('calendar_finish')) return { last, error: q.get('calendar_error') };
  const done = await call(who, 'POST', '/my/calendars/finish', { finish: q.get('calendar_finish'), window_secret: secret ?? started.body.data.window_secret });
  return { last, there, done };
}

const stateOf = async (who, userId) => (await call(who, 'GET', '/presence')).body.data.people.find((p) => p.user_id === userId);
const now = Date.now;

test('nobody hears of it until the owner registers an app, and then only where the account shows who is available', async () => {
  const before = (await call('user', 'GET', '/my/calendars')).body.data;
  assert.deepEqual([before.available, before.services, before.connections], [true, [], []]);
  assert.equal((await call('user', 'POST', '/my/calendars', { provider: 'google_calendar' })).status, 404);
  const listed = (await call('super', 'GET', '/platform/connectors')).body.data.filter((a) => a.calendar).map((a) => [a.provider, a.name, a.offered]);
  assert.deepEqual(listed, [['google_calendar', 'Google Calendar', false], ['microsoft_calendar', 'Outlook calendar (Microsoft 365)', false]]);
  assert.equal((await call('super', 'PUT', '/platform/connectors/google_calendar', { enabled: true, client_id: 'not-a-google-id', client_secret: 'x' })).status, 422);
  assert.equal((await owner('google_calendar')).status, 200);
  assert.equal((await owner('microsoft_calendar')).status, 200);
  assert.deepEqual((await call('user', 'GET', '/my/calendars')).body.data.services.map((s) => s.id), ['google_calendar', 'microsoft_calendar']);
  // Nothing about them among what an account's administrator connects for the account.
  assert.ok(!(await call('admin', 'GET', '/connectors')).body.data.services.some((s) => /calendar/.test(s.id)));
  inDb(`db.prepare('UPDATE tenants SET presence_enabled = 0 WHERE id = ${ids.acme}').run()`);
  const off = (await call('user', 'GET', '/my/calendars')).body.data;
  assert.deepEqual([off.available, off.services], [false, []]);
  assert.match(off.why, /does not show who is available/);
  assert.equal((await call('user', 'POST', '/my/calendars', { provider: 'google_calendar' })).status, 409);
  inDb(`db.prepare('UPDATE tenants SET presence_enabled = 1 WHERE id = ${ids.acme}').run()`);
});

test('Google: asked for free and busy only, with a proof key, and "In a meeting" shows at once', async () => {
  cal.googleBusy = [{ start: now() - 10 * 60_000, end: now() + 20 * 60_000, subject: 'Salary review: Dana' }, { start: now() + 2 * HOUR, end: now() + 3 * HOUR, subject: 'Later' }];
  const { there, done } = await connect('user', 'google_calendar');
  const asked = cal.asked.google;
  assert.deepEqual([asked.scope, asked.access_type, asked.code_challenge_method, asked.redirect_uri], ['https://www.googleapis.com/auth/calendar.freebusy', 'offline', 'S256', `${AT}/api/connectors/callback`]);
  assert.ok(!there.includes('code_verifier'));
  assert.equal(done.status, 200, done.text);
  const [c] = done.body.data.connections;
  assert.deepEqual([c.provider, c.service, c.status, c.busy_now], ['google_calendar', 'Google Calendar', 'ok', true]);
  const p = await stateOf('admin', ids.user);
  assert.deepEqual([p.state, p.says], ['meeting', 'In a meeting']);
  assert.equal(inDb(`return db.prepare('SELECT COUNT(*) AS n FROM calendar_busy WHERE user_id = ${ids.user}').get().n`), 2);
  // A whole page for the person's own settings: back where they began.
  assert.equal((await connect('user', 'google_calendar')).last.startsWith(`${AT}/settings?`), true);
});

test('Microsoft: work accounts, and only start and end of what is busy is kept', async () => {
  const items = [
    { status: 'busy', start: now() - 5 * 60_000, end: now() + 25 * 60_000, subject: 'Layoffs: who goes', location: 'Zqx board room' },
    { status: 'tentative', start: now() + HOUR, end: now() + 2 * HOUR, subject: 'Maybe lunch', location: 'Zqx cafe annex' },
    { status: 'free', start: now() + 3 * HOUR, end: now() + 4 * HOUR, subject: 'Focus time', location: '' },
    { status: 'oof', start: now() + 5 * HOUR, end: now() + 6 * HOUR, subject: 'Dentist', location: 'Zqx dental, Elm' },
    { status: 'busy', start: now() - HOUR, end: now() + 23 * HOUR, subject: 'Conference (all day)', location: 'Zqx Berlin hall' },
    { status: 'busy', start: now() + 7 * HOUR, end: now() + 8 * HOUR, subject: 'Interview: Jane Roe', location: 'Zqx interview room' },
  ];
  cal.msItems = items;
  const { done } = await connect('user', 'microsoft_calendar');
  assert.equal(done.status, 200, done.text);
  assert.deepEqual(cal.asked.microsoft.scope.split(' ').sort(), ['Calendars.ReadBasic', 'User.Read', 'offline_access']);
  const [c] = done.body.data.connections;
  assert.deepEqual([c.service, c.name, c.busy_now], ['Outlook calendar (Microsoft 365)', 'dana@contoso.example', true]);
  const kept = inDb(`return db.prepare('SELECT starts_at, ends_at FROM calendar_busy WHERE user_id = ${ids.user} ORDER BY starts_at').all()`);
  assert.deepEqual(kept.map((k) => [k.starts_at, k.ends_at]), [[items[0].start, items[0].end], [items[5].start, items[5].end]]);
  // Nowhere in the database, under any name.
  const words = items.flatMap((i) => [i.subject, i.location]).filter(Boolean);
  const found = inDb(`
    const words = ${JSON.stringify(words)};
    const found = new Set();
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
      for (const row of db.prepare('SELECT * FROM "' + name + '"').iterate()) {
        const text = JSON.stringify(row);
        for (const w of words) if (text.includes(w)) found.add(name + ': ' + w);
      }
    }
    return [...found];`);
  assert.deepEqual(found, []);
  assert.ok(!portal.output.join('').includes('Layoffs'));
  assert.equal((await stateOf('admin', ids.user)).state, 'meeting');
});

test('below do not disturb and above away; and nothing from it reaches the switch, so a phone rings and 911 goes where it went', async () => {
  const etc = (n) => path.join(portal.dir, `etc-${n}`);
  const render = (n) => {
    fs.mkdirSync(etc(n), { recursive: true });
    execFileSync(process.execPath, ['scripts/sync-asterisk.mjs', '--no-reload'], { cwd: path.join(import.meta.dirname, '..', '..'), env: { ...process.env, NODE_PATH: '', DB_PATH: portal.dbPath, ASTERISK_ETC: etc(n), RECORDINGS_DIR: path.join(portal.dir, 'r'), VOICEMAIL_DIR: path.join(portal.dir, 'v'), FAX_DIR: path.join(portal.dir, 'f') }, stdio: 'pipe' });
    const files = {};
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : (files[path.relative(etc(n), path.join(d, e.name))] = fs.readFileSync(path.join(d, e.name), 'utf8').replace(/^; (generated )?\d{4}-\d\d-\d\dT[\d:.]+Z$/gm, ''))));
    walk(etc(n));
    return files;
  };
  const without = render('without');
  cal.googleBusy = [{ start: now() - 60_000, end: now() + HOUR }];
  await connect('admin', 'google_calendar');
  assert.equal((await stateOf('admin', ids.admin)).state, 'meeting');
  const withIt = render('with');
  assert.deepEqual(withIt, without);
  assert.ok(Object.values(withIt).join('').includes('911'), 'the files were read with the emergency routes in them');
  // The person's own choices still come first.
  assert.equal((await call('admin', 'PUT', '/presence/me', { manual: 'dnd' })).status, 200);
  assert.equal((await stateOf('admin', ids.admin)).state, 'dnd');
  assert.equal((await call('admin', 'PUT', '/presence/me', { manual: 'away' })).status, 200);
  assert.equal((await stateOf('admin', ids.admin)).state, 'meeting');
  assert.equal((await call('admin', 'PUT', '/presence/me', { manual: '' })).status, 200);
  // Every line of theirs on do not disturb shows as that, above the meeting; and the line itself is as it was.
  const lines = inDb(`return db.prepare("SELECT id, dnd FROM extensions WHERE user_id = ${ids.admin} AND status = 'active'").all()`);
  inDb(`db.prepare("UPDATE extensions SET dnd = 1 WHERE user_id = ${ids.admin} AND status = 'active'").run()`);
  if (lines.length) assert.equal((await stateOf('admin', ids.admin)).state, 'dnd');
  for (const l of lines) inDb(`db.prepare('UPDATE extensions SET dnd = ${l.dnd} WHERE id = ${l.id}').run()`);
});

test('only by the window that began it, only for oneself, and only on one’s own account', async () => {
  cal.googleBusy = [{ start: now() - 60_000, end: now() + HOUR }];
  assert.equal((await connect('user', 'google_calendar', { secret: 'somebody-else' })).done.body.data.calendar_error, 'other_browser');
  assert.equal((await connect('user', 'google_calendar', { change: (a) => a.replace(/code=[^&]+/, 'code=forged') })).done.body.data.calendar_error, 'failed');
  cal.deny = true;
  assert.equal((await connect('user', 'google_calendar')).error, 'refused');
  assert.equal(inDb('return db.prepare("SELECT COUNT(*) AS n FROM calendar_connections").get().n'), 0);
  // Somebody else's way back, finished by another person, is nothing.
  const started = await call('user', 'POST', '/my/calendars', { provider: 'google_calendar' });
  const first = await hop(started.body.data.url);
  const back = (await hop(first.headers.get('location'))).headers.get('location');
  const last = (await hop(back, { cookie: first.headers.get('set-cookie').split(';')[0] })).headers.get('location');
  const finish = new URL(last).searchParams.get('calendar_finish');
  assert.equal((await call('admin', 'POST', '/my/calendars/finish', { finish, window_secret: started.body.data.window_secret })).body.data.calendar_error, 'expired');
  assert.equal((await call('user', 'POST', '/my/calendars/finish', { finish, window_secret: started.body.data.window_secret })).status, 200);
  const [c] = (await call('user', 'GET', '/my/calendars')).body.data.connections;
  // Nobody else sees it or takes it away, the account's administrator included.
  assert.deepEqual((await call('admin', 'GET', '/my/calendars')).body.data.connections, []);
  for (const who of ['admin', 'other']) assert.equal((await call(who, 'DELETE', `/my/calendars/${c.id}`)).status, 404, who);
  assert.equal((await call('super', 'GET', '/my/calendars')).status, 403);
  // The other account sees nobody of this one, meeting or not.
  assert.equal((await stateOf('other', ids.user)), undefined);
  assert.equal((await call('user', 'DELETE', `/my/calendars/${c.id}`)).status, 200);
  assert.ok(cal.revoked.length === 1, 'and Google was given it back');
  assert.equal(inDb(`return db.prepare('SELECT COUNT(*) AS n FROM calendar_busy').get().n`), 0);
  assert.equal((await stateOf('admin', ids.user)).state === 'meeting', false);
});

test('every ten minutes: replaced whole, renewed as each service does, and a calendar that is taken away there shows nothing', async () => {
  cal.msItems = [{ status: 'busy', start: now() - 60_000, end: now() + HOUR, subject: 'A' }];
  await connect('user', 'microsoft_calendar');
  const look = async () => (calendars.forgetKeys(), calendars.lookAtCalendars());
  const credential = () => inDb(`return db.prepare("SELECT credential FROM calendar_connections WHERE user_id = ${ids.user}").get().credential`);
  const before = credential();
  // One that cannot be opened (a copy with another key) holds up nobody else's, and has to be connected again.
  inDb(`db.prepare("INSERT INTO calendar_connections (tenant_id, user_id, provider, credential) VALUES (${ids.acme}, ${ids.admin}, 'google_calendar', 'enc:v1:not-a-key')").run()`);
  cal.msItems = [{ status: 'busy', start: now() + 2 * HOUR, end: now() + 3 * HOUR, subject: 'B' }];
  assert.equal(await look(), 1);
  assert.equal(inDb(`return db.prepare("SELECT status FROM calendar_connections WHERE user_id = ${ids.admin}").get().status`), 'reconnect');
  assert.notEqual(credential(), before, 'the new key Microsoft gave to renew with is kept');
  assert.equal((await stateOf('admin', ids.user)).state === 'meeting', false, 'the meeting it said before is gone');
  assert.equal(inDb('return db.prepare("SELECT COUNT(*) AS n FROM calendar_busy").get().n'), 1);
  // Not answering: what it said last stays, until it ends.
  cal.renewals.push({ status: 503, body: { error: 'temporarily_unavailable' } });
  assert.equal(await look(), 0);
  assert.equal(inDb('return db.prepare("SELECT COUNT(*) AS n FROM calendar_busy").get().n'), 1);
  // Taken away there: connect again, and nothing is shown meanwhile.
  cal.renewals.push({ status: 400, body: { error: 'invalid_grant', error_description: 'AADSTS70008' } });
  assert.equal(await look(), 0);
  const [c] = (await call('user', 'GET', '/my/calendars')).body.data.connections;
  assert.deepEqual([c.status, c.busy_now], ['reconnect', false]);
  assert.equal(inDb('return db.prepare("SELECT COUNT(*) AS n FROM calendar_busy").get().n'), 0);
  // Connected again, it is the same row, working.
  cal.msItems = [{ status: 'busy', start: now() - 60_000, end: now() + HOUR, subject: 'C' }];
  await connect('user', 'microsoft_calendar');
  const again = (await call('user', 'GET', '/my/calendars')).body.data.connections;
  assert.deepEqual([again.length, again[0].id, again[0].status, again[0].busy_now], [1, c.id, 'ok', true]);
  // Somebody whose login is off shows nothing, and keeps it for when they are back.
  inDb(`db.prepare("UPDATE users SET status = 'suspended' WHERE id = ${ids.user}").run()`);
  await look();
  assert.equal(inDb('return db.prepare("SELECT COUNT(*) AS n FROM calendar_busy").get().n'), 0);
  inDb(`db.prepare("UPDATE users SET status = 'active' WHERE id = ${ids.user}").run()`);
  assert.equal(await look(), 1);
  // The account stops showing who is available: nothing is read.
  inDb(`db.prepare('UPDATE tenants SET presence_enabled = 0 WHERE id = ${ids.acme}').run()`);
  const asked = cal.got.length;
  assert.equal(await look(), 0);
  assert.deepEqual([cal.got.length, inDb('return db.prepare("SELECT COUNT(*) AS n FROM calendar_busy").get().n')], [asked, 0]);
  inDb(`db.prepare('UPDATE tenants SET presence_enabled = 1 WHERE id = ${ids.acme}').run()`);
});

/** What a look wrote to the server's log, with what it answered. */
async function logged(fn) {
  const lines = [];
  const was = console.error;
  console.error = (...a) => lines.push(a.join(' '));
  try {
    return { read: await fn(), said: lines.join('\n') };
  } finally {
    console.error = was;
  }
}

test('a quota used up is a wait, not a reason to connect again; a real refusal is; the platform\'s own project is neither', async () => {
  await owner('google_calendar');
  cal.googleBusy = [{ start: now() - 60_000, end: now() + HOUR }];
  const { done } = await connect('user', 'google_calendar');
  assert.equal(done.status, 200, done.text);
  const look = () => calendars.lookAtCalendars();
  const status = () => inDb(`return db.prepare("SELECT status, status_reason FROM calendar_connections WHERE user_id = ${ids.user}").get()`);
  // Google says a quota is used up with 403 and its reason, in each of the ways its pages list.
  const quota = (reason, domain = 'usageLimits') => ({ status: 403, body: { error: { code: 403, message: 'Rate Limit Exceeded', errors: [{ domain, reason, message: 'Rate Limit Exceeded' }] } } });
  for (const answer of [quota('rateLimitExceeded'), quota('userRateLimitExceeded'), quota('quotaExceeded', 'global'), quota('dailyLimitExceeded'),
    { status: 403, body: { error: { code: 403, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } } }, { status: 429, body: { error: { code: 429 } }, headers: { 'retry-after': '30' } }]) {
    cal.reads.push(answer);
    const { read, said } = await logged(look);
    assert.equal(read, 0, JSON.stringify(answer));
    assert.deepEqual(status(), { status: 'ok', status_reason: '' }, JSON.stringify(answer));
    assert.match(said, /not read: wait .*(quota|429)/, JSON.stringify(answer));
  }
  // The Calendar API switched off in the platform's own Google project says usageLimits too, but it
  // is no quota: a wait would hide it for good. It is not the person's to mend either, so the
  // connection stays as it is, and the log says plainly whose it is to mend, without Google's words.
  const off = 'Google Calendar API has not been used in project 123456789 before or it is disabled.';
  for (const [answer, reason] of [
    [{ status: 403, body: { error: { code: 403, message: off, errors: [{ domain: 'usageLimits', reason: 'accessNotConfigured', message: off, extendedHelp: 'https://console.developers.google.com/apis/api/calendar-json.googleapis.com/overview?project=123456789' }], status: 'PERMISSION_DENIED', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', domain: 'googleapis.com' }] } } }, 'accessNotConfigured'],
    [quota('somethingNew'), 'somethingNew'],
    [{ status: 403, body: { error: { code: 403, status: 'PERMISSION_DENIED', message: off, details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED' }] } } }, 'SERVICE_DISABLED'],
  ]) {
    cal.reads.push(answer);
    const { read, said } = await logged(look);
    assert.equal(read, 0, reason);
    assert.deepEqual(status(), { status: 'ok', status_reason: '' }, reason);
    assert.match(said, new RegExp(`not read: later Google answered 403 ${reason} -- the platform's own Google Calendar app is not allowed to use the calendar API`), reason);
    assert.doesNotMatch(said, /quota|123456789|has not been used/, reason);
  }
  // What it said last is still shown meanwhile, and the next look reads it again.
  assert.equal((await stateOf('admin', ids.user)).state, 'meeting');
  assert.equal(await look(), 1);
  // Microsoft says so with 429 and 503 and a time to wait: a wait too.
  await owner('microsoft_calendar');
  await call('user', 'DELETE', `/my/calendars/${inDb(`return db.prepare("SELECT id FROM calendar_connections WHERE user_id = ${ids.user}").get().id`)}`);
  cal.msItems = [{ status: 'busy', start: now() - 60_000, end: now() + HOUR, subject: 'A' }];
  await connect('user', 'microsoft_calendar');
  for (const answer of [{ status: 429, body: { error: { code: 'TooManyRequests' } }, headers: { 'retry-after': '10' } }, { status: 503, body: { error: { code: 'serviceNotAvailable' } }, headers: { 'retry-after': '10' } }]) {
    cal.reads.push(answer);
    assert.equal(await look(), 0);
    assert.equal(status().status, 'ok');
  }
  // A 403 from Microsoft is a real refusal: connect again.
  cal.reads.push({ status: 403, body: { error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } } });
  assert.equal(await look(), 0);
  assert.deepEqual(status(), { status: 'reconnect', status_reason: 'no_permission' });
  // And so is Google's, when it is not about a quota.
  await call('user', 'DELETE', `/my/calendars/${inDb(`return db.prepare("SELECT id FROM calendar_connections WHERE user_id = ${ids.user}").get().id`)}`);
  await connect('user', 'google_calendar');
  cal.reads.push({ status: 403, body: { error: { code: 403, status: 'PERMISSION_DENIED', errors: [{ domain: 'global', reason: 'insufficientPermissions' }] } } });
  assert.equal(await look(), 0);
  assert.deepEqual(status(), { status: 'reconnect', status_reason: 'no_permission' });
});

test('an account on Google Workspace can use its own app, set by its own administrators', async () => {
  const own = { client_id: '999999999999-acme.apps.googleusercontent.com', client_secret: 'acme-own-secret' };
  cal.apps.set(own.client_id, own.client_secret);
  assert.equal((await call('user', 'PUT', '/connectors/calendar-apps/google_calendar', { enabled: true, ...own })).status, 403);
  assert.equal((await call('super', 'PUT', `/connectors/calendar-apps/google_calendar?tenantId=${ids.acme}`, { enabled: true, ...own })).status, 403);
  assert.equal((await call('admin', 'PUT', '/connectors/calendar-apps/microsoft_calendar', { enabled: true, ...own })).status, 404);
  const saved = await call('admin', 'PUT', '/connectors/calendar-apps/google_calendar', { enabled: true, ...own });
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual([saved.body.data.enabled, saved.body.data.has_secret, 'client_secret' in saved.body.data], [true, true, false]);
  // Offered with it even where the platform's is off; the other account is not touched.
  await owner('google_calendar', false);
  assert.deepEqual((await call('user', 'GET', '/my/calendars')).body.data.services.map((s) => s.id), ['google_calendar', 'microsoft_calendar']);
  assert.deepEqual((await call('other', 'GET', '/my/calendars')).body.data.services.map((s) => s.id), ['microsoft_calendar']);
  cal.googleBusy = [{ start: now() - 60_000, end: now() + HOUR }];
  const { done } = await connect('user', 'google_calendar');
  assert.equal(done.status, 200);
  assert.equal(cal.asked.google.client_id, own.client_id);
  // The API switched off in the account's own project is for its administrators to mend, and the log says so.
  cal.reads.push({ status: 403, body: { error: { code: 403, errors: [{ domain: 'usageLimits', reason: 'accessNotConfigured' }] } } });
  const { said } = await logged(() => calendars.lookAtCalendars());
  assert.match(said, new RegExp(`accessNotConfigured -- account ${ids.acme}'s own Google Calendar app is not allowed`));
  assert.equal((await call('user', 'GET', '/my/calendars')).body.data.connections[0].status, 'ok');
  // Taken away again: what was connected with it has to be connected again.
  await call('admin', 'PUT', '/connectors/calendar-apps/google_calendar', { enabled: false, client_id: own.client_id });
  await owner('google_calendar');
  await calendars.lookAtCalendars();
  assert.equal((await call('user', 'GET', '/my/calendars')).body.data.connections[0].status, 'reconnect');
  const audit = inDb("return db.prepare(\"SELECT action FROM audit_log WHERE action LIKE 'calendar%'\").all().map((r) => r.action)");
  assert.ok(audit.includes('calendar_app.updated') && audit.includes('calendar.connected'));
});

test('deleting a person tells the service and leaves nothing; no key is in an answer, the log or the activity log', async () => {
  await owner('google_calendar');
  const person = inDb(`
    const acme = ${ids.acme};
    const id = db.prepare("INSERT INTO users (tenant_id, email, name, password_hash, role, status) SELECT tenant_id, 'leaving@acme.demo.com', 'Leaving', password_hash, 'customer_admin', 'active' FROM users WHERE id = ${ids.admin}").run().lastInsertRowid;
    return id;`);
  as.leaving = await portal.login('leaving@acme.demo.com');
  cal.googleBusy = [{ start: now() - 60_000, end: now() + HOUR }];
  const { done } = await connect('leaving', 'google_calendar');
  assert.equal(done.status, 200, done.text);
  const refresh = [...cal.refresh.keys()].at(-1);
  const seen = JSON.stringify([done.body, (await call('leaving', 'GET', '/my/calendars')).body, inDb('return db.prepare("SELECT * FROM audit_log").all()'), inDb('return db.prepare("SELECT * FROM calendar_connections").all()')])
    + portal.output.join('') + fs.readFileSync(path.join(portal.dir, 'audit.log'), 'utf8');
  for (const word of [refresh, cal.google.clientSecret, 'google-access-', 'google-refresh-']) assert.ok(!seen.includes(word), word);
  assert.equal((await call('admin', 'DELETE', `/users/${person}`)).status, 200);
  assert.ok(cal.revoked.includes(refresh));
  assert.deepEqual(inDb(`return [db.prepare('SELECT COUNT(*) AS n FROM calendar_connections WHERE user_id = ${person}').get().n, db.prepare('SELECT COUNT(*) AS n FROM calendar_busy WHERE user_id = ${person}').get().n]`), [0, 0]);
});
