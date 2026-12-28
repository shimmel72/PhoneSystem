import { test, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as dial from '../../web/src/lib/dial.ts';

/**
 * The browser phone's own rules (web/src/components/softphone.tsx), run as they
 * are in the page: which call the buttons work on, and what the phone may call
 * for somebody whose session is over.
 *
 * No browser is installed here, so the provider is run by a few lines that do
 * what React does for it, against a phone library that writes down what it is
 * told. What only a browser and a switch can show is in docs/browser-phone.md.
 */

const SRC = path.join(import.meta.dirname, '..', '..', 'web', 'src');
const ts = createRequire(path.join(SRC, '..', 'package.json'))('typescript');
const compiled = (file) => ts.transpileModule(fs.readFileSync(path.join(SRC, 'components', file), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText;
const code = compiled('softphone.tsx');
const jsx = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: '' };

const kept = Object.fromEntries(
  ['fetch', 'localStorage', 'sessionStorage', 'location', 'window', 'navigator', 'MediaStream', 'AudioContext'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
);
const put = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

/** What the provider needs of React: state, and effects that run when what they look at has changed. */
function react(component) {
  const slots = [];
  let at = 0;
  let busy = false;
  let stale = false;
  let shown;
  const effects = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const slot = (first) => (slots[at] ??= first()) && slots[at++];
  const draw = () => {
    if (busy) return void (stale = true);
    busy = true;
    do {
      stale = false;
      at = 0;
      shown = component({ children: null });
      for (const s of effects.splice(0)) {
        s.stop?.();
        s.stop = s.run();
      }
    } while (stale);
    busy = false;
  };
  const hooks = {
    createContext: () => ({ Provider: 'provider' }),
    useContext: () => null,
    useState(first) {
      const s = slot(() => ({ value: typeof first === 'function' ? first() : first }));
      s.set ??= (next) => {
        const value = typeof next === 'function' ? next(s.value) : next;
        if (Object.is(value, s.value)) return;
        s.value = value;
        draw();
      };
      return [s.value, s.set];
    },
    useRef: (first) => slot(() => ({ current: first })),
    useMemo(make, deps) {
      const s = slot(() => ({}));
      if (!same(s.deps, deps)) Object.assign(s, { deps, value: make() });
      return s.value;
    },
    useCallback: (fn, deps) => hooks.useMemo(() => fn, deps),
    useEffect(run, deps) {
      const s = slot(() => ({}));
      if (!same(s.deps, deps)) effects.push(Object.assign(s, { deps, run }));
    },
    useSyncExternalStore: (_listen, read) => read(),
  };
  return { hooks, draw, phone: () => shown.props.value, close: () => slots.forEach((s) => s.stop?.()) };
}

/** One call, as the phone library has it. */
class Call {
  on = (name, fn) => void (this.told[name] = fn);
  told = {};
  keys = '';
  up = false;
  held = false;
  constructor(from = '') {
    this.id = `call${Math.random()}`;
    this.remote_identity = { uri: { user: from }, display_name: '' };
  }
  answer() { this.up = true; this.told.accepted?.(); }
  isEstablished() { return this.up; }
  isOnHold() { return { local: this.held }; }
  hold() { this.held = true; this.told.hold(); }
  unhold() { this.held = false; this.told.unhold(); }
  sendDTMF(tone) { this.keys += tone; }
  refer(to) { this.sentTo = to; }
  terminate() { this.up = false; this.over = true; this.told.ended({ cause: 'Terminated' }); }
}

const token = `h.${Buffer.from(JSON.stringify({ sub: 7, actor: 'user' })).toString('base64url')}.s`;
const settled = () => new Promise((r) => setTimeout(r, 5));
const waits = [];
let loads = 0;
let page;
let phone;
let placed;
let ring;
let reply;
/** What the page does every so many milliseconds, and how often it has made its ringing tone. */
let repeats;
let tones;

beforeEach(async () => {
  const store = new Map([['phonesystem.token', token]]);
  const area = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  put('localStorage', area);
  put('sessionStorage', area);
  put('location', { pathname: '/phone', href: '/phone' });
  const timers = {
    setTimeout: (f, ms) => (waits.push(setTimeout(f, ms)), waits.at(-1)), clearTimeout,
    setInterval: (f, ms) => (waits.push(setInterval(f, ms)), repeats.set(waits.at(-1), { f, ms }), waits.at(-1)),
    clearInterval: (t) => (repeats.delete(t), clearInterval(t)),
  };
  repeats = new Map();
  tones = 0;
  const node = { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, frequency: {}, start() {}, stop() {}, connect: (next) => next };
  put('AudioContext', class { currentTime = 0; resume() {} createOscillator() { tones += 0.5; return node; } createGain() { return node; } });
  put('window', { ...timers, addEventListener() {}, removeEventListener() {} });
  put('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } });
  put('MediaStream', class { addTrack() {} });
  reply = () => [200, {}];
  put('fetch', async (url) => {
    const [status, body] = await reply(url);
    return new Response(JSON.stringify(body), { status });
  });

  placed = [];
  class UA {
    told = {};
    on(name, fn) { this.told[name] = fn; }
    start() { ring = (session) => this.told.newRTCSession({ originator: 'remote', session }); this.told.registered(); }
    stop() {}
    call(to) { placed.push(Object.assign(new Call(), { to: /^sip:(.*)@/.exec(to)[1] })); return placed.at(-1); }
  }
  const status = {
    config: { device_id: 1, sip: { ws_uri: 'wss://x', domain: 'x', ice_servers: [] }, emergency: { dispatchable: true, address: '' }, notice: { accepted: true, text: [] }, warnings: [] },
  };
  const api = await import(`../../web/src/lib/api.ts?phone=${(loads += 1)}`);
  const parts = new Proxy({}, { get: (_, name) => (name === '__esModule' ? true : () => null) });
  const exports = {};
  let drawn;
  const mocks = {
    react: new Proxy({}, { get: (_, name) => (name === '__esModule' ? true : (...a) => page.hooks[name](...a)) }),
    'react/jsx-runtime': jsx,
    '@tanstack/react-query': { useQuery: () => ({ data: status }), useQueryClient: () => ({ invalidateQueries: async () => {} }) },
    jssip: { __esModule: true, default: { UA, WebSocketInterface: class {} } },
    '../lib/api': api,
    '../lib/auth': { useAuth: () => ({ user: { id: 7, tenant_id: 1 } }) },
    '../lib/dial': dial,
  };
  page = react((props) => drawn(props));
  new Function('exports', 'require', code)(exports, (name) => mocks[name] ?? parts);
  drawn = exports.SoftphoneProvider;
  page.draw();
  phone = page.phone;
  await phone().connect();
  assert.equal(phone().line, 'ready', phone().lineError);
});
afterEach(async () => {
  page.close();
  waits.splice(0).forEach((t) => clearTimeout(t));
  // A page that was held goes now, and needs its address for it.
  await settled();
});
after(() => {
  for (const [name, was] of Object.entries(kept)) {
    if (was) Object.defineProperty(globalThis, name, was);
    else delete globalThis[name];
  }
});

const ranOut = (why = 'idle') => () => [401, { error: why, session: why }];
const press = (keys) => [...keys].forEach((k) => phone().dtmf(k));

/** 911 is up, somebody else rang and was answered, and 911 is on hold. */
async function onHold() {
  phone().dial('911');
  await settled();
  placed[0].answer();
  const second = new Call('3035550100');
  ring(second);
  phone().answerWaiting();
  assert.ok(second.up && placed[0].held && phone().waiting.emergency);
  return [placed[0], second];
}

test('a 911 call on hold is the call again when the other one ends, whoever ended it', async () => {
  for (const end of [(second) => second.terminate(), () => phone().hangup()]) {
    const [to911, second] = await onHold();
    end(second);
    assert.ok(to911.up, 'it goes on');
    assert.equal(phone().waiting, null);
    assert.deepEqual([phone().call.remote, phone().call.held, phone().call.phase, phone().onEmergency], ['911', true, 'up', true]);
    phone().toggleHold();
    assert.ok(!to911.held && !phone().call.held, 'Resume works on it');
    phone().disconnect();
    assert.ok(to911.up, 'and nothing but Hang up ends it');
    phone().hangup();
    assert.ok(to911.over);
    placed.length = 0;
  }
});

test('so is an ordinary caller, and one who is still ringing can be answered', async () => {
  const [first, second] = [new Call('3035550101'), new Call('3035550102')];
  ring(first);
  phone().answer();
  ring(second);
  first.terminate();
  assert.deepEqual([phone().call.remote, phone().call.phase, phone().waiting], ['3035550102', 'ringing', null]);
  phone().answer();
  assert.ok(second.up);
});

test('the one on hold that hangs up leaves the other call alone', async () => {
  const [to911, second] = await onHold();
  to911.terminate();
  assert.deepEqual([phone().call.remote, phone().waiting], ['3035550100', null]);
  assert.ok(second.up);
});

test('* and # are asked about each time, and the keys arrive in the order they were pressed', async () => {
  const caller = new Call('3035550101');
  ring(caller);
  phone().answer();
  reply = async () => { await new Promise((r) => setTimeout(r, 20)); return [200, {}]; };
  press('12#1004');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(caller.keys, '12#1004');

  // The keypad was open when the session ran out, and the page has not heard.
  reply = ranOut();
  press('#1004*2');
  await settled();
  assert.equal(caller.keys, '12#100410042', 'the digits are for a menu, and without the # they call nobody');
  assert.match(phone().lineError, /only call 911 and 933/);
  assert.ok(caller.up);
});

test('on a call to 911 every key is sent at once, session or not', async () => {
  phone().dial('911');
  await settled();
  placed[0].answer();
  reply = ranOut();
  press('1*#');
  assert.equal(placed[0].keys, '1*#');
});

test('when the session is over 911 and 933 are called, and no other number by any way', async () => {
  phone().dial('911');
  placed[0].answer();
  placed[0].terminate();
  reply = ranOut();
  for (const n of ['14155550123', '1004', '*97', '1911']) {
    phone().dial(n);
    await settled();
  }
  assert.equal(placed.length, 1);
  const back = new Call('3035550101');
  ring(back);
  phone().answer();
  phone().transfer('1004');
  await settled();
  assert.equal(back.sentTo, undefined);
  back.terminate();
  phone().dial('933');
  phone().hangup();
  phone().dial('+1 911');
  assert.deepEqual(placed.map((c) => c.to), ['911', '933', '+1911']);
});

/** How many times the phone is heard to ring in the next four seconds: 1 when it rings, 0 when it is quiet. */
function rings() {
  const before = tones;
  for (const { f, ms } of [...repeats.values()]) if (ms === 4000) f();
  return tones - before;
}

test('it goes on ringing for the first caller when a second gives up or is declined, 911 above all', async () => {
  for (const back of [true, false]) {
    if (back) {
      phone().dial('911');
      placed[0].answer();
      placed[0].terminate();
    }
    for (const goes of [(second) => second.terminate(), () => phone().declineWaiting()]) {
      const [first, second] = [new Call('3035550101'), new Call('3035550102')];
      ring(first);
      assert.equal(rings(), 1);
      ring(second);
      assert.equal(rings(), 1, 'one sound for the two of them');
      goes(second);
      assert.ok(second.over && !first.over);
      assert.deepEqual([phone().call.phase, phone().call.emergency, phone().waiting], ['ringing', back, null]);
      assert.equal(rings(), 1, 'the first is still ringing');
      phone().answer();
      assert.equal(rings(), 0, 'and is not once it is answered');
      first.terminate();
    }
    phone().disconnect();
    await phone().connect();
  }
});

test('and for the second when the first gives up, is declined or is answered', async () => {
  for (const goes of [(first) => first.terminate(), () => phone().decline(), () => phone().answer()]) {
    const [first, second] = [new Call('3035550101'), new Call('3035550102')];
    ring(first);
    ring(second);
    goes(first);
    assert.equal(rings(), 1);
    if (first.up) phone().declineWaiting();
    else phone().decline();
    assert.ok(second.over);
    assert.equal(rings(), 0);
    if (first.up) first.terminate();
  }
});

test('a call where Answer was pressed does not ring while it is being set up, nor one made from here', async () => {
  const [first, second] = [new Call('3035550101'), new Call('3035550102')];
  first.answer = () => {};
  ring(first);
  phone().answer();
  ring(second);
  assert.equal(rings(), 1);
  second.terminate();
  assert.equal(rings(), 0);
  first.terminate();

  phone().dial('911');
  const caller = new Call('3035550103');
  ring(caller);
  phone().answerWaiting();
  caller.terminate();
  assert.equal(phone().call.remote, '911');
  assert.equal(rings(), 0);
});

test('disconnecting quiets it, whoever was ringing', async () => {
  ring(new Call('3035550101'));
  ring(new Call('3035550102'));
  phone().disconnect();
  assert.equal(rings(), 0);
});

test('the notice and the terms never take the place of the call', () => {
  const Outlet = () => null;
  const SoftphoneDock = () => null;
  let asked;
  let busy = '';
  const mocks = {
    react: {},
    'react/jsx-runtime': jsx,
    'react-router-dom': { Outlet },
    '@tanstack/react-query': { useQuery: () => asked },
    '../lib/api': { phoneBusy: (what) => what === busy },
    '../lib/auth': { useAuth: () => ({ user: { id: 7, role: 'customer_admin' } }) },
    './softphone': { SoftphoneDock },
  };
  const exports = {};
  new Function('exports', 'require', compiled('Acknowledgement.tsx'))(exports, (name) => mocks[name] ?? {});
  const has = (tree, type) => Boolean(tree) && (Array.isArray(tree) ? tree.some((t) => has(t, type)) : tree.type === type || has(tree.props?.children, type));
  const documents = [{ document: 'terms', version: '2' }];
  for (const [answer, portal] of [
    [{ isPending: true }, false],
    [{ data: { documents } }, false],
    [{ data: { documents: [] } }, true],
    [{ isError: true }, true],
  ]) {
    asked = answer;
    const shown = exports.AcknowledgementGate();
    // The portal has the call in its own layout.
    assert.deepEqual([has(shown, Outlet), has(shown, SoftphoneDock)], [portal, !portal], JSON.stringify(answer));
  }
  for (busy of ['911', 'callback']) {
    asked = { data: { documents } };
    assert.ok(has(exports.AcknowledgementGate(), Outlet), busy);
  }
});
