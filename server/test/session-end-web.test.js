import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanDial, isEmergency } from '../../web/src/lib/dial.ts';

/**
 * What a page does when the server says 401 (web/src/lib/api.ts).
 *
 * Going to the sign-in page stops the browser phone, which lives in the page.
 * So it must not happen while a call to 911 is up, whoever ended the session;
 * for half an hour after one it must not happen by itself; it must happen in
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
async function page(signedIn = DANA) {
  store = new Map(signedIn ? [['phonesystem.token', signedIn]] : []);
  asked = [];
  answer = () => [200, { data: {} }];
  const area = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  Object.defineProperty(globalThis, 'localStorage', { value: area, configurable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: area, configurable: true });
  globalThis.location = { pathname: '/devices', href: '/devices' };
  globalThis.fetch = async (url, { headers }) => {
    const sent = headers.authorization?.slice(7);
    asked.push({ url, token: sent, background: headers['x-background'] === '1' });
    if (answer === null) throw new TypeError('fetch failed');
    const [status, body] = answer(url, sent);
    return new Response(JSON.stringify(body), { status });
  };
  return import(`${API}?page=${(count += 1)}`);
}
const over = (session) => () => [401, { error: `over: ${session}`, session }];
const left = () => location.href === '/login';
const soon = () => new Promise((r) => setTimeout(r, 5));
const BY_SOMEBODY = ['revoked', 'password_changed', 'mfa_reset', 'gone', 'disabled', 'closed', 'portal_off'];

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

test('a session that ran out waits for a call, and for the dispatcher to ring back', async () => {
  for (const [doing, words] of [['911', /when this call is over/], ['call', /when this call is over/], ['callback', /Sign in again/]]) {
    web = await page();
    let phone = [doing];
    let told = 0;
    web.holdPage(() => phone);
    web.onSessionOver(() => (told += 1));
    answer = over('idle');
    await assert.rejects(web.api('/devices'), words);
    assert.ok(!left(), `${doing}: the page went, and the phone with it`);
    assert.ok(web.sessionOver() && told === 1, 'the page can say so');
    assert.ok(web.staysForRingBack());
    web.leaveIfOver();
    await soon();
    assert.ok(!left());
    // Nothing more is asked by it, whoever signs in in another tab meanwhile.
    store.set('phonesystem.token', token(8));
    const before = asked.length;
    await assert.rejects(web.api('/devices'), words);
    assert.equal(asked.length, before);
    phone = [];
    web.leaveIfOver();
    await soon();
    assert.ok(left(), doing);
  }
});

test('a call that ends while the session is good goes nowhere', async () => {
  web.holdPage(() => ['911', 'call']);
  web.holdPage(false);
  web.leaveIfOver();
  await soon();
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
  for (const why of ['signed_out', ...BY_SOMEBODY]) {
    web = await page();
    answer = over(why);
    await assert.rejects(web.api('/maintenance/current', { background: true }));
    assert.ok(left(), why);
    assert.equal(web.whyEnded(), `over: ${why}`, 'and the sign-in page can say why');
  }
});

test('why it ended is still there for the sign-in page, however long that takes to load', async () => {
  // What the next page to load finds: the same storage, and nothing else.
  const loaded = (pathname) => {
    globalThis.location = { pathname, href: pathname };
    return import(`${API}?page=${(count += 1)}`);
  };
  answer = over('revoked');
  await assert.rejects(web.api('/auth/me'));
  assert.ok(left());
  // The form is drawn on the page that is leaving as well, and is gone with it.
  assert.equal(web.whyEnded(), 'over: revoked');
  web.saidWhyEnded();
  web = await loaded('/login');
  assert.equal(web.whyEnded(), 'over: revoked');
  web.saidWhyEnded();
  assert.equal(web.whyEnded(), '', 'said once');
  assert.equal((await loaded('/login')).whyEnded(), '');
});

test('and is never said of somebody who signs in there', async () => {
  const LEE = token(8);
  // Before it was read, on the page that is leaving.
  answer = over('disabled');
  await assert.rejects(web.api('/devices'));
  web.setToken(LEE);
  assert.equal(web.whyEnded(), '');
  // An answer about the last person that comes in only now changes nothing.
  web = await page();
  answer = () => {
    web.setToken(LEE);
    return over('disabled')();
  };
  await assert.rejects(web.api('/devices'));
  assert.deepEqual([web.whyEnded(), web.getToken(), left()], ['', LEE, false]);
});

test('the sign-in page opened with a session that is over says why, and a sign-in that failed there is not one', async () => {
  globalThis.location = { pathname: '/login', href: '/login' };
  answer = over('disabled');
  await assert.rejects(web.api('/auth/me'));
  assert.deepEqual([web.whyEnded(), web.getToken()], ['over: disabled', null]);
  web.saidWhyEnded();
  // Half signed in on this page for too long: the form says so itself.
  web.setToken(token(8));
  answer = over('expired');
  await assert.rejects(web.api('/auth/mfa/verify', { method: 'POST', body: {} }));
  assert.equal(web.whyEnded(), '');
});

test('a page opened with a session that is over goes on as one nobody is signed in on', async () => {
  for (const why of ['idle', 'expired', undefined, ...BY_SOMEBODY]) {
    for (const pathname of ['/set-password', '/recordings', '/login']) {
      web = await page();
      globalThis.location = { pathname, href: pathname };
      answer = ['disabled', 'closed'].includes(why) ? () => [403, { error: `over: ${why}`, session: why }] : over(why);
      await assert.rejects(web.api('/auth/me', { opening: true }), /over/);
      assert.equal(location.href, pathname, `${why}: the link that was opened stays open`);
      assert.deepEqual([web.getToken(), web.hasSession(), web.sessionOver()], [null, false, false]);
      assert.equal(web.whyEnded(), `over: ${why}`, 'for the sign-in form, where it comes to one');
      // Setting the password is asked with nothing, and signs in like any other.
      answer = () => [200, { data: { token: token(8) } }];
      await web.api('/auth/set-password', { method: 'POST', body: {} });
      assert.equal(asked.at(-1).token, undefined);
      web.setToken(token(8));
      answer = over('idle');
      await assert.rejects(web.api('/devices'));
      assert.equal(left(), true, 'and that session ends like any other');
    }
  }
  // No answer is not a refusal, and neither is a session another tab has stored.
  for (const reply of [() => [502, {}], null]) {
    web = await page();
    answer = reply;
    await assert.rejects(web.api('/auth/me', { opening: true }));
    assert.deepEqual([web.getToken(), left()], [DANA, false]);
  }
  web = await page();
  answer = () => {
    store.set('phonesystem.token', HALF);
    return over('idle')();
  };
  await assert.rejects(web.api('/auth/me', { opening: true }));
  assert.equal(web.getToken(), HALF);
});

test('ended by somebody, only a 911 call keeps the page', async () => {
  for (const why of BY_SOMEBODY) {
    for (const [phone, stays] of [[['911', 'call'], true], [['call'], false], [['callback'], false], [['call', 'callback'], false]]) {
      web = await page();
      let doing = phone;
      web.holdPage(() => doing);
      answer = over(why);
      await assert.rejects(web.api('/devices'));
      assert.equal(!left(), stays, `${why}, ${phone}`);
      if (!stays) continue;
      assert.ok(!web.staysForRingBack(), 'and it says that 911 will not reach it afterwards');
      doing = ['callback'];
      web.leaveIfOver();
      await soon();
      assert.ok(left(), `${why}: gone when the call is over`);
    }
  }
});

test('a login that is switched off answers 403, and is over all the same', async () => {
  for (const why of ['disabled', 'closed']) {
    web = await page();
    answer = () => [403, { error: `This account is ${why}`, session: why }];
    await assert.rejects(web.api('/devices'));
    assert.ok(left() && web.whyEnded() === `This account is ${why}`);
  }
  web = await page();
  answer = () => [403, { error: 'Only an administrator can do that' }];
  await assert.rejects(web.api('/devices'), /Only an administrator/);
  assert.ok(!left() && web.getToken() === DANA, 'any other refusal ends nothing');
});

test('switched off after it ran out: the half hour for ringing back ends', async () => {
  web.holdPage(() => ['callback']);
  answer = over('idle');
  await assert.rejects(web.api('/devices'));
  assert.ok(!left());
  answer = () => [403, { error: 'This account is disabled', session: 'disabled' }];
  await assert.rejects(web.api('/auth/me', { background: true }));
  assert.equal(asked.at(-1).token, DANA, 'the timer still asks about the session that ended');
  assert.ok(left());
});

test('Sign out ends the session at once, and the page waits for 911 and for nothing else', async () => {
  for (const [phone, stays] of [[['911', 'call'], true], [['call'], false], [['callback'], false], [[], false]]) {
    web = await page();
    let doing = phone;
    let gone = 0;
    web.holdPage(() => doing);
    web.forgetSession();
    assert.equal(web.leavePage(() => { gone += 1; web.startAfresh(); }), !stays, String(phone));
    assert.deepEqual(asked, [{ url: '/api/auth/logout', token: DANA, background: false }]);
    assert.equal(web.getToken(), null);
    assert.equal(gone, stays ? 0 : 1);
    if (!stays) continue;
    assert.ok(web.sessionOver());
    doing = ['callback'];
    web.leaveIfOver();
    await soon();
    assert.equal(gone, 1, 'when the call is over');
    assert.ok(!left(), 'by the way it was asked to');
  }
});

test('from a page that was held, anybody can sign in without loading it again', async () => {
  let doing = ['911', 'call'];
  web.holdPage(() => doing);
  web.forgetSession();
  web.leavePage(() => web.startAfresh());
  await assert.rejects(web.api('/auth/login', { method: 'POST', body: {} }), /when this call is over/);
  doing = [];
  web.leaveIfOver();
  await soon();
  assert.ok(!web.sessionOver());
  answer = () => [200, { token: token(8) }];
  assert.equal((await web.api('/auth/login', { method: 'POST', body: {} })).token, token(8));
  web.setToken(token(8));
  answer = over('idle');
  await assert.rejects(web.api('/devices'));
  assert.ok(left(), 'and their session is one like any other');
});

test('a session another tab has stored since is neither signed out nor ended from here', async () => {
  store.set('phonesystem.token', token(8));
  web.forgetSession();
  assert.deepEqual(asked.map((a) => [a.url, a.token]), [['/api/auth/logout', DANA]], 'its own is');
  assert.equal(web.getToken(), token(8));

  // Refused while somebody is half way through signing in in the other tab.
  web = await page();
  store.set('phonesystem.token', HALF);
  answer = halfAnd(over('idle'));
  await assert.rejects(web.api('/devices'));
  assert.ok(left());
  assert.equal(web.getToken(), HALF);
});

// The password typed in another tab, and not the code: that session is stored,
// and says nothing about this page's.
const HALF = token(7, 2);
const halfAnd = (own) => (url, sent) => {
  if (sent !== HALF) return own(url);
  return url === '/api/auth/me' ? [200, { user: {} }] : [401, { error: 'Finish signing in with your authenticator app' }];
};

test('with half a sign-in in another tab, the page goes on asking about its own session', async () => {
  store.set('phonesystem.token', HALF);
  answer = halfAnd(() => [200, { data: ['mine'] }]);
  assert.deepEqual(await web.api('/devices'), ['mine']);
  assert.equal(await web.stillSignedIn(), true);

  // Ran out: nobody but 911 is called, whether or not 911 may ring back.
  for (const [phone, stays] of [[[], false], [['callback'], true]]) {
    web = await page();
    web.holdPage(() => phone);
    store.set('phonesystem.token', HALF);
    answer = halfAnd(over('idle'));
    assert.equal(await web.stillSignedIn(), false);
    assert.equal(!left(), stays);
    assert.equal(web.getToken(), HALF, 'and the other tab can finish');
  }

  // Ended by somebody, before or after it ran out: the timer ends the page.
  for (const first of ['', 'idle']) {
    for (const why of BY_SOMEBODY) {
      web = await page();
      web.holdPage(() => ['callback']);
      store.set('phonesystem.token', HALF);
      if (first) {
        answer = halfAnd(over(first));
        await web.askAboutSession({ background: true });
        assert.ok(!left() && !web.sessionOver(), 'time alone ends nothing by itself');
        assert.equal(await web.stillSignedIn(), false);
      }
      answer = halfAnd(() => [['disabled', 'closed'].includes(why) ? 403 : 401, { error: why, session: why }]);
      await web.askAboutSession({ background: true });
      assert.ok(left() && web.sessionOver(), `${first} ${why}`);
      assert.equal(web.whyEnded(), why);
    }
  }
});

test('a session finished in another tab is found by the question itself', async () => {
  store.set('phonesystem.token', HALF);
  answer = (url, sent) => (sent === HALF ? [200, { data: {} }] : over('revoked')());
  assert.equal(await web.stillSignedIn(), true);
  assert.ok(!left());
  await web.api('/devices');
  assert.equal(asked.at(-1).token, HALF);
});

test('a page that was signed out and stays for its call asks nothing with the next person’s session', async () => {
  web.holdPage(() => ['911']);
  web.forgetSession();
  web.leavePage(() => {});
  store.set('phonesystem.token', token(8));
  answer = over('none');
  await assert.rejects(web.api('/softphone', { background: true }));
  assert.equal(asked.at(-1).token, undefined);
  assert.equal(web.getToken(), token(8));
});

test('half signed in here, what another tab does to the stored session is put right at the end', async () => {
  web.setToken(HALF);
  store.delete('phonesystem.token');
  assert.ok(web.hasSession());
  answer = () => [200, { data: {} }];
  await web.api('/auth/mfa/verify', { method: 'POST', body: { code: '123456' } });
  assert.equal(asked.at(-1).token, HALF);
  web.keepSession();
  assert.equal(web.getToken(), HALF);

  globalThis.location.pathname = '/login';
  answer = over('idle');
  await assert.rejects(web.api('/auth/mfa/verify', { method: 'POST', body: { code: '123456' } }));
  assert.ok(!web.hasSession(), 'too old: from the password again');
});

test('before the phone calls anybody but 911, the server is asked whether the person is signed in', async () => {
  assert.equal(await web.stillSignedIn(), true);
  assert.deepEqual(asked, [{ url: '/api/softphone', token: DANA, background: false }]);
  answer = () => [502, {}];
  assert.equal(await web.stillSignedIn(), true, 'a portal that is restarting does not stop the phones');
  answer = null;
  assert.equal(await web.stillSignedIn(), true);
  web.holdPage(() => ['callback']);
  answer = over('idle');
  assert.equal(await web.stillSignedIn(), false);
  const before = asked.length;
  assert.equal(await web.stillSignedIn(), false);
  assert.equal(asked.length, before);
  assert.ok(!left(), 'and the phone stays for the dispatcher');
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
  web.holdPage(() => ['call']);
  answer = over('idle');
  await assert.rejects(web.api('/devices'));
  assert.ok(web.sessionOver());
  // Not with the password alone: that session opens nothing yet.
  store.set('phonesystem.token', token(7, 3));
  await web.sessionChangedElsewhere();
  assert.ok(web.sessionOver());
  answer = () => [200, { data: {} }];
  await web.sessionChangedElsewhere();
  assert.ok(!web.sessionOver());
  assert.equal(web.whyEnded(), '', 'nor is it said later that the session ended');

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

test('signed out in another tab, a 911 call and the half hour after it keep the page', async () => {
  for (const phone of ['911', 'callback']) {
    web = await page();
    web.holdPage(() => [phone]);
    answer = over('signed_out');
    store.delete('phonesystem.token');
    await web.sessionChangedElsewhere();
    assert.ok(!left() && web.sessionOver() && web.staysForRingBack(), phone);
  }
});

test('911 and 933 are known in every form people type', () => {
  for (const n of ['911', '9911', '+911', '+1911', '9-1-1', '*67911', '*67 911', '*679911', '*67+1911', '*67*67911', '933', '+1933']) assert.ok(isEmergency(n), n);
  for (const n of ['1911', '91', '9111', '2125550911', '988', '*67', '']) assert.ok(!isEmergency(n), n);
  assert.equal(cleanDial('+1 (310) 555-0100'), '+13105550100');
});

test('the pages use it', async () => {
  const read = (f) => fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'web', 'src', f), 'utf8');
  const phone = read('components/softphone.tsx');
  assert.match(phone, /holdPage\(\(\) => \{/);
  assert.match(phone, /window\.setTimeout\(leaveIfOver, READ_MS\)/);
  // Who may be ringing back is not known, so any call in that time is one.
  assert.match(phone, /emergency: direction === 'out' \? isEmergency\(target\) : phoneBusy\('911'\) \|\| ringBackRef\.current > Date\.now\(\)/);
  // Only a call to 911 starts the time, never one that came in.
  assert.match(phone, /if \(\/911\$\/\.test\(target\) && direction === 'out'/);
  // Disconnect does nothing during one, and every number goes through the question.
  assert.match(phone, /const disconnect = useCallback\(\(\) => \{[^}]*?if \(phoneBusy\('911'\)\) return;/);
  assert.match(phone, /if \(isEmergency\(target\) \|\| \(await stillSignedIn\(\)\)\) go\(\);/);
  assert.equal(phone.match(/void ifAllowed\(target, \(\) =>/g).length, 4);
  assert.match(phone, /void askAboutSession\(\{ background: true \}\)/);
  assert.equal(phone.match(/uaRef\.current\.call\(|\.refer\(/g).length, 3, 'a new way of calling a number has to go through ifAllowed');
  // A number on a page calls by the keypad's own way in, or rings the person's
  // phone; and what it calls is asked at the moment of the press.
  const numbers = read('components/PhoneNumber.tsx');
  assert.equal(numbers.match(/\.dial\(|post\(/g).length, 2);
  assert.match(numbers, /const number = numberToCall\(shownNumber, is\);\s+if \(!number\) return;[\s\S]*web\.dial\(number\);[\s\S]*post\('\/system\/originate', \{ from: line, to: number,/);
  assert.ok(!/uaRef|jssip|\.refer\(|tel:/i.test(numbers));
  assert.match(read('components/voicemail-parts.tsx'), /const number = numberToCall\(m\.caller_id_num\);[\s\S]*\{number && \([\s\S]*onCall\(number\)/);
  assert.match(read('pages/Phone.tsx'), /<Button disabled=\{phone\.onEmergency\} onClick=\{phone\.disconnect\}>Disconnect/);
  assert.match(read('pages/Phone.tsx'), /\{!config && phone\.call && \(/);
  assert.match(read('pages/Login.tsx'), /useState\(whyEnded\);\s+useEffect\(saidWhyEnded, \[\]\)/);
  // Nor is it there to come back to once somebody has typed a password.
  assert.equal(read('pages/Login.tsx').match(/await login\([^\n]*\n\s+setEnded\(''\)|\.then\(\(res\) => \{\s+setEnded\(''\)/g)?.length, 2);
  assert.match(read('lib/auth.tsx'), /forgetSession\(\);\s+return leavePage\(\(\) => \{\s+arrive\(null\);\s+startAfresh\(\);/);
  assert.match(read('lib/auth.tsx'), /addEventListener\('storage', changed\)/);
  // Only the first question of all is asked as one: later there may be a phone.
  assert.equal(read('lib/auth.tsx').match(/opening: true/g).length, 2);
  assert.match(read('lib/auth.tsx'), /const restore = [^\n]*\n\s+stillGood\(\)/);
  assert.match(read('lib/auth.tsx'), /if \(location\.pathname === '\/set-password'\) \{\s+await api\('\/softphone', \{ opening: true \}\)/);
  assert.match(read('pages/SetPassword.tsx'), /useEffect\(saidWhyEnded, \[\]\)/);
  // For somebody signed in, Back must not come to a page that takes the phone
  // down: the phone is around every route, and signing in leaves no /login behind.
  const app = read('App.tsx');
  assert.match(app, /<SoftphoneProvider key=\{[^\n]*user\.id\}`\}>\s*<Routes>[\s\S]*<\/Routes>\s*<\/SoftphoneProvider>/);
  assert.match(app, /<Route element=\{<><Outlet \/><SoftphoneDock \/><\/>\}>\s*<Route path="\/q\/:token"/);
  // The same for somebody who only has a phone, who has routes of their own.
  const personal = app.slice(app.indexOf("if (user.role === 'customer_user')"), app.indexOf('const isAdmin'));
  assert.match(personal, /<SoftphoneProvider key=\{[^\n]*user\.id\}`\}>\s*(?:\{\/\*[^{}]*\*\/\}\s*)?\{user\.password_due && pathname !== '\/set-password' \? <><ChoosePassword \/><SoftphoneDock \/><\/> : \(\s*<Routes>/);
  assert.match(personal, /<Route element=\{<><Outlet \/><SoftphoneDock \/><\/>\}>\s*<Route path="\/q\/:token"/);
  for (const [f, to] of [['pages/Login.tsx', 'afterSignIn()'], ['pages/SetPassword.tsx', "'/'"]]) {
    const went = read(f).match(/navigate\([^\n]*/g);
    assert.ok(went.length && went.every((n) => n.startsWith(`navigate(${to}, { replace: true })`)), `${f}: ${went}`);
  }
  // Where that is: the recording a link was about, and otherwise the front page.
  const { cameFor, afterSignIn } = await import(path.join(import.meta.dirname, '..', '..', 'web', 'src', 'lib', 'after-sign-in.ts'));
  for (const [address, to] of [['/recordings?id=12', '/recordings?id=12'], ['/calls', '/'], ['/recordings?id=12', '/recordings?id=12'], ['//evil.example/recordings?id=1', '/'], ['/recordings?id=1&x=//evil', '/'], ['/', '/']]) {
    cameFor(address);
    assert.equal(afterSignIn(), to, address);
  }
  assert.equal(app.match(/<Route path="\/login" element=\{<Navigate to=\{afterSignIn\(\)\} replace \/>\} \/>/g).length, 2);
  assert.match(read('pages/SetPassword.tsx'), /if \(phoneBusy\('911'\)\) return setError/);
  const layout = read('components/Layout.tsx');
  assert.ok(!layout.includes('<SoftphoneProvider'));
  assert.match(layout, /phoneBusy\('callback'\) && !phoneBusy\('911'\) \? setAsking\(true\) : leave\(\)/);
  assert.match(layout, /if \(logout\(\)\) navigate\('\/login'\)/);
  assert.equal(layout.match(/logout\(\)/g).length, 1);
  // A held page shows its phone and nothing else.
  assert.match(layout, /onlyPhone && location\.pathname !== '\/phone' \? <Phone \/> : <Outlet \/>/);
  // The 911 terms do not take the page away from one.
  assert.match(read('components/Acknowledgement.tsx'), /phoneBusy\('911'\)/);
  // Nothing else in the portal goes to the sign-in page by itself.
  const files = fs.readdirSync(path.join(import.meta.dirname, '..', '..', 'web', 'src'), { recursive: true }).filter((f) => /\.tsx?$/.test(f));
  assert.deepEqual(files.filter((f) => /location\.(href|assign|replace)[^\n]*\/login/.test(read(f))), [path.join('lib', 'api.ts')]);
});
