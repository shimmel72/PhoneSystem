import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * What a page does when the server says 401 (web/src/lib/api.ts).
 *
 * Going to the sign-in page stops the browser phone, which lives in the page.
 * So it must not happen while a call is up, 911 above all; it must happen in
 * every tab once somebody signed out; and a mistyped code is no reason for it.
 */

const API = '../../web/src/lib/api.ts';
const token = (sub, n = 1) => `h.${Buffer.from(JSON.stringify({ sub, actor: 'user', n })).toString('base64url')}.s`;
const DANA = token(7);

let asked;
let answer;
let store;
let count = 0;
const real = { fetch: globalThis.fetch, localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), location: globalThis.location };

/** The module as a page loads it, with Dana signed in. */
async function page() {
  store = new Map([['phonesystem.token', DANA]]);
  asked = [];
  answer = () => [200, { data: {} }];
  const area = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  Object.defineProperty(globalThis, 'localStorage', { value: area, configurable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: area, configurable: true });
  globalThis.location = { pathname: '/devices', href: '/devices' };
  globalThis.fetch = async (url, { headers }) => {
    asked.push({ url, token: headers.authorization?.slice(7), background: headers['x-background'] === '1' });
    const [status, body] = answer(url);
    return new Response(JSON.stringify(body), { status });
  };
  return import(`${API}?page=${(count += 1)}`);
}
const over = (session) => () => [401, { error: `over: ${session}`, session }];
const left = () => location.href === '/login';

let web;
beforeEach(async () => {
  web = await page();
});
after(() => {
  globalThis.fetch = real.fetch;
  globalThis.location = real.location;
  if (real.localStorage) Object.defineProperty(globalThis, 'localStorage', real.localStorage);
});

test('a click after the session ran out goes to the sign-in page', async () => {
  answer = over('idle');
  await assert.rejects(web.api('/devices'), /session has expired/);
  assert.ok(left());
  assert.equal(web.getToken(), null);
});

test('it does not while a call is up, and it does when the call is over', async () => {
  for (const [doing, words] of [['911', /when this call is over/], ['call', /when this call is over/], ['callback', /Sign in again/]]) {
    web = await page();
    let phone = doing;
    let told = 0;
    web.askPhone(() => phone);
    web.onSessionOver(() => (told += 1));
    answer = over('idle');
    await assert.rejects(web.api('/devices'), words);
    assert.ok(!left(), `${doing}: the page went, and the phone with it`);
    assert.ok(web.sessionOver() && told === 1, 'the page can say so');
    web.leaveIfOver();
    assert.ok(!left());
    // Nothing more is asked by it, whoever signs in in another tab meanwhile.
    store.set('phonesystem.token', token(8));
    const before = asked.length;
    await assert.rejects(web.api('/devices'), words);
    assert.equal(asked.length, before);
    phone = '';
    web.leaveIfOver();
    assert.ok(left(), doing);
  }
});

test('a call that ends while the session is good goes nowhere', () => {
  web.leaveIfOver();
  assert.ok(!left());
});

test('a timer leaves the page alone when time ended the session, and not when somebody did', async () => {
  for (const why of ['idle', 'expired', 'none', undefined]) {
    web = await page();
    answer = over(why);
    await assert.rejects(web.api('/maintenance/current', { background: true }), /over/);
    assert.ok(!left(), String(why));
    assert.equal(web.getToken(), DANA);
  }
  for (const why of ['signed_out', 'revoked', 'password_changed', 'mfa_reset', 'gone']) {
    web = await page();
    answer = over(why);
    await assert.rejects(web.api('/maintenance/current', { background: true }));
    assert.ok(left(), why);
    // And with 911 on the line it waits.
    web = await page();
    web.askPhone(() => '911');
    answer = over(why);
    await assert.rejects(web.api('/maintenance/current', { background: true }));
    assert.ok(!left() && web.sessionOver(), why);
  }
});

test('signing out in one tab ends the others, and one that only sat idle does not', async () => {
  const taken = async (reply) => {
    web = await page();
    answer = reply;
    store.delete('phonesystem.token');
    await web.sessionChangedElsewhere();
    assert.deepEqual(asked, [{ url: '/api/auth/me', token: DANA, background: true }], 'asked about its own session');
    return left();
  };
  assert.equal(await taken(over('signed_out')), true);
  assert.equal(await taken(() => [200, { user: {} }]), true, 'before the server had heard of it');
  assert.equal(await taken(over('idle')), false);
  assert.equal(await taken(() => [502, {}]), false);
});

test('the same person signed in again is carried on with, somebody else is not', async () => {
  store.set('phonesystem.token', token(7, 2));
  await web.sessionChangedElsewhere();
  assert.ok(!left() && !web.sessionOver());
  // Also while a call held a page whose session was over.
  web.askPhone(() => 'call');
  answer = over('idle');
  await assert.rejects(web.api('/devices'));
  assert.ok(web.sessionOver());
  store.set('phonesystem.token', token(7, 3));
  await web.sessionChangedElsewhere();
  assert.ok(!web.sessionOver());

  web = await page();
  store.set('phonesystem.token', token(8));
  await web.sessionChangedElsewhere();
  assert.ok(left());
  assert.equal(store.get('phonesystem.token'), token(8), 'and their session is left alone');
});

test('a mistyped code keeps the half-signed-in session and says what the server said', async () => {
  answer = () => [401, { error: 'That code is not right.', session: 'kept' }];
  await assert.rejects(web.api('/auth/mfa/verify', { method: 'POST', body: { code: '000000' } }), /That code is not right/);
  assert.equal(web.getToken(), DANA);
  assert.ok(!left());
});

test('the pages use it', () => {
  const read = (f) => fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'web', 'src', f), 'utf8');
  const phone = read('components/softphone.tsx');
  assert.match(phone, /askPhone\(\(\) => \{\s+if \(emergencyRef\.current\) return '911';/);
  assert.match(phone, /window\.setTimeout\(leaveIfOver, 2000\)/);
  assert.match(phone, /EMERGENCY = \/\^\(9\?911\|933\)\$\//);
  assert.match(read('lib/auth.tsx'), /phoneBusy\(\) === '911'\) \{\s+endSession\(\);\s+return false;/);
  assert.match(read('lib/auth.tsx'), /addEventListener\('storage', changed\)/);
  assert.match(read('components/Layout.tsx'), /if \(logout\(\)\) navigate\('\/login'\)/);
  // Nothing else in the portal goes to the sign-in page by itself.
  const files = fs.readdirSync(path.join(import.meta.dirname, '..', '..', 'web', 'src'), { recursive: true }).filter((f) => /\.tsx?$/.test(f));
  assert.deepEqual(files.filter((f) => /location\.(href|assign|replace)[^\n]*\/login/.test(read(f))), [path.join('lib', 'api.ts')]);
});
