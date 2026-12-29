import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { SAME_ACCOUNTS, sameNumbers } from './helpers/same-numbers.js';

/**
 * What the browser phone takes for a call to 911 (web/src/lib/dial.ts), held
 * against what the switch answers as one.
 *
 * The page treats such a call differently: nobody is signed out of it, no
 * button drops it, and the person is told where the dispatcher will think they
 * are. A form the switch knows and the page does not is a 911 call the page
 * hangs up on, so the forms are read from the file the switch is given.
 */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-dial-'));
Object.assign(process.env, { NODE_ENV: 'test', DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: dir, VOICEMAIL_DIR: dir, FAX_DIR: dir, JWT_SECRET: 'test-secret-test-secret-test-secret-1234' });
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const page = async (file) => {
  const source = fs.readFileSync(new URL(`../../web/src/lib/${file}`, import.meta.url), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { module: 'ESNext', target: 'ES2022' } }).outputText;
  return import(`data:text/javascript,${encodeURIComponent(js)}`);
};
const { cleanDial, isEmergency, isTestCall, numberToCall } = await page('dial.ts');
const { db, migrate } = await import('../src/db/index.js');
const { renderDialplan } = await import('../src/services/asterisk.js');
const { EMERGENCY_NUMBERS, SERVICE_NUMBERS, emergencyNumberIn } = await import('../src/lib/service-numbers.js');

migrate();
sameNumbers(db);

test('every number the switch answers as 911 or 933, the page knows for one, and no other', () => {
  for (const t of SAME_ACCOUNTS) {
    const text = renderDialplan(t).split(`[tenant-${t}]`)[1].split(/^\[/m)[0];
    const goes = new Map();
    for (const [, dialled, app] of text.matchAll(/^exten => ([^,]+),1,(.*)$/gm)) goes.set(dialled, app);
    const reached = (n, seen = 0) => {
      const next = /^Goto\((\S+),1\)$/.exec(goes.get(n) ?? '')?.[1];
      return next && next !== n && seen < 5 ? reached(next, seen + 1) : n;
    };
    const numbers = [...goes.keys()].filter((n) => !n.startsWith('_') && /^[+*0-9]+$/.test(n));
    const emergency = numbers.filter((n) => ['911', '933'].includes(reached(n)));
    for (const n of ['911', '+911', '+1911', '9911', '933', '+1933', '*67911', '*67+1911', '*679911', '*67*67911']) assert.ok(emergency.includes(n), n);
    for (const n of numbers) assert.equal(isEmergency(n), emergency.includes(n), `account ${t}: ${n}`);
    // And what the page then dials is one of them, and reaches the same place.
    for (const n of emergency) assert.equal(reached(cleanDial(n)), reached(n), n);
  }
});

test('as people type it', () => {
  for (const typed of ['9-1-1', ' 911 ', '9 911', '+1 (911)', '*67 911', '*6 7 9-1-1', '*67*67 911', '*67+1 911']) assert.ok(isEmergency(typed), typed);
  for (const typed of ['1911', '91', '9111', '2125550911', '*67', '', '988', '*78']) assert.ok(!isEmergency(typed), typed);
  // A test is not called a 911 call, nor a 911 call a test.
  for (const typed of ['933', '+1 933', '*67 933']) assert.ok(isTestCall(typed), typed);
  for (const typed of ['911', '9911', '+1911', '3105550933', '1933', '']) assert.ok(!isTestCall(typed), typed);
  assert.equal(cleanDial('*67 (310) 555-0100'), '*673105550100');
  assert.equal(cleanDial('*67*67 +1 310 555 0100'), '*67+13105550100');
  assert.equal(cleanDial('+1 (310) 555-0100'), '+13105550100');
  assert.equal(cleanDial('*98#'), '*98#');
  assert.equal(cleanDial('*679911'), '9911');
});

test('a press on a number never calls 911, 933, 988, 711 or another short number, in any form', () => {
  const shown = new Set();
  const forms = ['', '+', '1', '+1', '9', '91', '9 1', '*67', '*67 ', '*67+1', '*679', '*67*67', '011', '9011', '00', '+1 ', '*82'];
  // The others only as they are: 9211 and 1311 are extensions like any other.
  const short = SERVICE_NUMBERS.map((s) => s.number).filter((n) => !EMERGENCY_NUMBERS.has(n));
  assert.ok(short.includes('9911') && short.includes('411'));
  for (const [n, before] of [...[...EMERGENCY_NUMBERS].map((n) => [n, forms]), ...short.map((n) => [n, ['', '+', '*67', '*82']])].flatMap(([n, all]) => all.map((b) => [n, b]))) {
    for (const written of [n, [...n].join('-'), `(${n})`, `${n.slice(0, 1)} ${n.slice(1)} `, `${n}#`]) shown.add(before + written);
  }
  for (const n of shown) for (const is of [undefined, 'outside', 'extension']) assert.equal(numberToCall(n, is), null, `${n} as ${is}`);
  // Nor anything the switch itself answers as one.
  for (const t of SAME_ACCOUNTS) {
    for (const [, n] of renderDialplan(t).matchAll(/^exten => ([+*0-9]+),1,/gm)) {
      if (!emergencyNumberIn(n) && !isEmergency(n)) continue;
      assert.equal(numberToCall(n), null, n);
    }
  }
  // And whatever it does give is not one, however it is dialled.
  for (let n = 0; n < 200_000; n += 7) {
    const to = numberToCall(String(n));
    if (to !== null) assert.ok(!emergencyNumberIn(to) && !isEmergency(to) && !/^[2-9]11$/.test(to), to);
  }
});

test('what a press on a number does call', () => {
  for (const [shown, to] of [
    ['(216) 555-0143', '2165550143'], ['12165550143', '12165550143'], ['+12165550143', '+12165550143'], ['+1 216-555-0143', '+12165550143'],
    ['216.555.0143', '2165550143'], ['+44 20 7123 4567', '+442071234567'], ['011442071234567', '011442071234567'], ['1002', '1002'], ['2911', '2911'],
  ]) assert.equal(numberToCall(shown), to, shown);
  // Not somebody to call: withheld, a feature, a number that cannot be, words.
  for (const shown of [null, undefined, '', 's', '—', 'anonymous', 'Dana', '*97', '*67 2165550143', '7', '1165550143', '9115550143', '2169110143', '+1216555014', '+1234', '2165550143 x5', '1'.repeat(30), '100\n200']) {
    assert.equal(numberToCall(shown), null, String(shown));
  }
  // Five digits that sent a text are nobody's extension; and the account's own number is nobody to ring back.
  assert.equal(numberToCall('72345', 'outside'), null);
  assert.equal(numberToCall('72345', 'extension'), '72345');
  assert.equal(numberToCall('+12165550100', 'extension'), null);
  assert.equal(numberToCall('+12165550143', 'outside'), '+12165550143');
});

test('signing out, or a session that has ended, waits for a 911 call; and why it ended is kept for the sign-in page', async (t) => {
  const kept = new Map();
  const storage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k) };
  const place = { pathname: '/phone', href: '/phone' };
  const why = 'The web page was switched off by an administrator.';
  const were = Object.fromEntries(['localStorage', 'sessionStorage', 'location', 'fetch'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  t.after(() => { for (const [k, d] of Object.entries(were)) if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; });
  const put = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  put('localStorage', storage);
  put('sessionStorage', storage);
  put('location', place);
  put('fetch', async () => new Response(JSON.stringify({ error: why }), { status: 401 }));
  const { api, holdPage, leavePage, setToken, whyEnded } = await page('api.ts');
  const soon = () => new Promise((r) => setTimeout(r, 20));

  let left = 0;
  assert.equal(leavePage(() => { left++; }), true, 'with no such call, at once');
  assert.equal(left, 1);
  holdPage(true);
  assert.equal(leavePage(() => { left++; }), false);
  await soon();
  assert.equal(left, 1, 'not while it is up');
  holdPage(false);
  // The page still asks whoever leaves during a call: that is taken down first.
  assert.equal(left, 1);
  await soon();
  assert.equal(left, 2);

  setToken('t');
  holdPage(true);
  await assert.rejects(api('/organisation/directory'));
  await soon();
  assert.equal(place.href, '/phone');
  holdPage(false);
  await soon();
  assert.equal(place.href, '/login');
  assert.equal(whyEnded(), why);
});

test('neither Connect nor Disconnect stops the phone before looking for a 911 call', () => {
  // Pressed on a real one in a browser when this was written. The switch can
  // refuse the phone in the middle of a call, and Connect is offered then.
  // test/browser-phone.test.js presses both.
  const read = (file) => fs.readFileSync(new URL(`../../web/src/${file}`, import.meta.url), 'utf8');
  const phone = read('components/softphone.tsx');
  for (const [name, ends] of [['connect', 'stop();'], ['disconnect', 'drop();']]) {
    const start = phone.indexOf(`const ${name} = useCallback(`);
    const looks = phone.indexOf("if (phoneBusy('911')", start);
    assert.ok(start > 0 && looks > start && looks < phone.indexOf(ends, start), name);
  }
  assert.match(read('pages/Phone.tsx'), /disabled=\{phone\.onEmergency \|\| callGoesOn\} onClick=\{connect\}/);
});
