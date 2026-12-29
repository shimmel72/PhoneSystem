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
 * told; where what matters is what the library itself does, against that and a
 * made-up switch. What only a browser and a switch can show is in
 * docs/browser-phone.md.
 */

const SRC = path.join(import.meta.dirname, '..', '..', 'web', 'src');
const ts = createRequire(path.join(SRC, '..', 'package.json'))('typescript');
const compiled = (file) => ts.transpileModule(fs.readFileSync(path.join(SRC, 'components', file), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText;
const code = compiled('softphone.tsx');
const jsx = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: '' };

const kept = Object.fromEntries(
  ['fetch', 'localStorage', 'sessionStorage', 'location', 'window', 'navigator', 'MediaStream', 'AudioContext', 'BroadcastChannel', 'WebSocket', 'RTCSessionDescription', 'RTCPeerConnection', 'setTimeout'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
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
    this.remote_identity = { uri: { user: from, toString: () => `sip:${from}@x` }, display_name: '' };
  }
  answer() { this.up = true; this.told.accepted?.(); }
  isEstablished() { return this.up; }
  isOnHold() { return { local: this.held }; }
  hold() { this.held = true; this.told.hold(); }
  unhold() { this.held = false; this.told.unhold(); }
  sendDTMF(tone) { this.keys += tone; }
  refer(to, how) { this.sentTo = String(to); this.sentHow = how; }
  isEnded() { return Boolean(this.over); }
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
/** How often the phone was stopped, what this tab said to the others, and a word from one of them. */
let stops;
let said;
let hears;
/** As the server has it now; a test changes it. */
let status;
/** The phone library the page is given. */
let library;

beforeEach(() => open());
async function open(real = null) {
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
  stops = 0;
  said = [];
  put('BroadcastChannel', class {
    constructor() { hears = (data) => this.onmessage({ data }); }
    postMessage(words) { said.push(words); }
    close() {}
  });
  const node = { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, frequency: {}, start() {}, stop() {}, connect: (next) => next };
  put('AudioContext', class { currentTime = 0; state = 'running'; resume() {} createOscillator() { tones += 0.5; return node; } createGain() { return node; } });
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
    stop() { stops += 1; }
    register() {}
    call(to) { placed.push(Object.assign(new Call(), { to: /^sip:(.*)@/.exec(to)[1] })); return placed.at(-1); }
  }
  library = real ?? { UA, WebSocketInterface: class {} };
  status = {
    config: { device_id: 1, sip: { ws_uri: 'wss://x', domain: 'x', username: 'web', password: 'x', ice_servers: [] }, emergency: { dispatchable: true, address: '' }, notice: { accepted: true, text: [] }, warnings: [] },
  };
  const api = await import(`../../web/src/lib/api.ts?phone=${(loads += 1)}`);
  const parts = new Proxy({}, { get: (_, name) => (name === '__esModule' ? true : () => null) });
  const exports = {};
  let drawn;
  const mocks = {
    react: new Proxy({}, { get: (_, name) => (name === '__esModule' ? true : (...a) => page.hooks[name](...a)) }),
    'react/jsx-runtime': jsx,
    '@tanstack/react-query': { useQuery: () => ({ data: status }), useQueryClient: () => ({ invalidateQueries: async () => {}, refetchQueries: async () => {}, getQueryData: () => status }) },
    jssip: { __esModule: true, default: library },
    '../lib/api': api,
    '../lib/auth': { useAuth: () => ({ user: { id: 7, tenant_id: 1 } }) },
    '../lib/dial': dial,
    '../lib/hooks': { post: async () => ({}) },
  };
  page = react((props) => drawn(props));
  new Function('exports', 'require', code)(exports, (name) => mocks[name] ?? parts);
  drawn = exports.SoftphoneProvider;
  page.draw();
  phone = page.phone;
  await phone().connect();
  await settled();
  assert.equal(phone().line, 'ready', phone().lineError);
}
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

test('asking a colleague first, and passing on to them, are ways of calling a number too', async () => {
  const caller = new Call('3035550101');
  ring(caller);
  phone().answer();
  phone().consult('1004');
  await settled();
  assert.deepEqual([placed[0].to, caller.held, phone().waiting.remote, phone().call.consult], ['1004', true, '3035550101', true]);
  placed[0].answer();

  // The session runs out between the two.
  reply = ranOut();
  phone().putThrough();
  await settled();
  assert.equal(caller.sentTo, undefined);
  assert.match(phone().lineError, /only call 911 and 933/);
  phone().takeBack();
  assert.deepEqual([phone().call.remote, phone().waiting, caller.held], ['3035550101', null, false], 'the caller is still there');
  phone().consult('1005');
  await settled();
  assert.equal(placed.length, 1);
  assert.ok(!caller.held);

  // 911 can be asked, and the caller put through to it.
  phone().consult('911');
  assert.equal(placed[1].to, '911');
  placed[1].answer();
  phone().takeBack();
  assert.ok(placed[1].up, 'only Hang up ends it');
  phone().putThrough();
  assert.ok(caller.sentTo);
  assert.equal(caller.sentHow.replaces, placed[1]);
});

test('a call that ends while the session is asked about is not passed on, and one to 911 never is without speaking first', async () => {
  const caller = new Call('3035550101');
  ring(caller);
  phone().answer();
  reply = async () => { await new Promise((r) => setTimeout(r, 20)); return [200, {}]; };
  phone().consult('1004');
  caller.terminate();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(placed.length, 0);

  phone().dial('911');
  placed[0].answer();
  phone().transfer('1004');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(placed[0].sentTo, undefined);
  phone().consult('1004');
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual([placed[1].to, placed[0].held], ['1004', true]);
  placed[1].answer();
  phone().putThrough();
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(placed[0].sentTo);
});

test('during a 911 or 933 call, or one that may be 911 ringing back, nothing but Hang up ends it', async () => {
  for (const n of ['911', '9911', '+911', '+1911', '*67911', '933', 'back']) {
    if (n === 'back') ring(new Call('3035550101'));
    else phone().dial(n);
    const it = n === 'back' ? null : placed.at(-1);
    if (it) it.answer();
    else phone().answer();
    assert.ok(phone().onEmergency, n);
    const were = stops;
    phone().disconnect();
    await phone().connect();
    // Switched off by an administrator, and asked for by another tab.
    const { config } = status;
    status = { config: null };
    page.draw();
    hears('hand it over 2');
    assert.equal(stops, were, n);
    assert.equal(phone().call.phase, 'up', n);
    assert.equal(said.at(-1), 'on a call');
    status = { config };
    page.draw();
    phone().hangup();
    await settled();
    if (n === '933') phone().dial('911'), placed.at(-1).terminate();
  }
});

test('the half hour in which 911 may ring back outlives a reload, and nobody else’s phone takes over in it', async () => {
  phone().dial('911');
  assert.match(localStorage.getItem('phonesystem.browserphone.911'), /^1 \d+$/, 'from the moment it is placed');
  placed[0].terminate();
  const until = phone().ringBackUntil;
  assert.ok(until > Date.now());

  hears('hand it over 2');
  assert.equal(said.at(-1), 'waits for 911');
  assert.equal(phone().line, 'ready');
  // The same person in another tab: that one is rung, and knows of the call.
  hears('hand it over 1');
  assert.equal(phone().line, 'elsewhere');

  // As after a reload: nothing left but what the browser kept.
  await phone().connect();
  assert.equal(phone().ringBackUntil, until);
  ring(new Call('3035550101'));
  assert.ok(phone().call.emergency);
  phone().hangup();

  phone().disconnect();
  assert.equal(localStorage.getItem('phonesystem.browserphone.911'), null);
  await phone().connect();
  ring(new Call('3035550101'));
  assert.ok(!phone().call.emergency);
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

/**
 * The switch at the other end of the connection of the real library, far enough
 * for one call: `answers()` is the answer leaving it, and what it is sent
 * afterwards reaches it. `up` is whether it still has the call.
 */
class Switch {
  via_transport = 'WSS';
  sip_uri = 'sip:x;transport=ws';
  url = 'wss://x';
  got = [];
  up = false;
  constructor() { Switch.last = this; }
  isConnected() { return true; }
  connect() { queueMicrotask(() => this.onconnect()); }
  disconnect() {}
  tell(m, status, extra = [], body = '') {
    const kept = m.split('\r\n').filter((l) => /^(Via|From|Call-ID|CSeq):/i.test(l));
    const to = /^To: .*$/im.exec(m)[0];
    this.ondata([`SIP/2.0 ${status}`, ...kept, /;tag=/.test(to) ? to : `${to};tag=there`, 'Contact: <sip:x@x>', ...extra, `Content-Length: ${body.length}`, '', body].join('\r\n'));
  }
  send(message) {
    const m = String(message);
    const method = m.split(' ', 1)[0];
    if (method !== 'REGISTER') this.got.push(method);
    if (method === 'REGISTER') queueMicrotask(() => this.tell(m, '200 OK', [`${/^Contact: .*$/im.exec(m)[0]}`]));
    if (method === 'INVITE') {
      this.invite = m;
      this.up = true;
      this.tell(m, '100 Trying');
      this.tell(m, '180 Ringing');
    }
    if (method === 'CANCEL') {
      queueMicrotask(() => {
        this.tell(m, '200 OK');
        if (!this.answered) this.up = false;
        if (!this.answered) this.tell(this.invite, '487 Request Terminated');
      });
    }
    if (method === 'BYE') {
      this.up = false;
      queueMicrotask(() => this.tell(m, '200 OK'));
    }
    return true;
  }
  /** Its answer on the way: it arrives when what this returns is called. */
  answers() {
    this.answered = true;
    return () => this.tell(this.invite, '200 OK', ['Content-Type: application/sdp'], 'v=0\r\n');
  }
}

/** The page on the library that is really used. Its timers, half a minute long, must not keep the tests waiting. */
async function openWithLibrary() {
  page.close();
  put('WebSocket', class {});
  put('RTCSessionDescription', class { constructor(d) { Object.assign(this, d); } });
  put('RTCPeerConnection', class {
    iceGatheringState = 'complete';
    signalingState = 'have-local-offer';
    localDescription = { type: 'offer', sdp: 'v=0\r\n' };
    addEventListener() {}
    addTrack() {}
    getReceivers() { return []; }
    getSenders() { return []; }
    async createOffer() { return this.localDescription; }
    async setLocalDescription() {}
    async setRemoteDescription() { if (this.signalingState === 'closed') throw new Error('closed'); }
    close() { this.signalingState = 'closed'; }
  });
  const wait = kept.setTimeout.value;
  put('setTimeout', (f, ms, ...rest) => (ms > 1000 ? wait(f, ms, ...rest).unref() : wait(f, ms, ...rest)));
  const JsSIP = createRequire(path.join(SRC, '..', 'package.json'))('jssip');
  await open({ UA: JsSIP.UA, WebSocketInterface: Switch });
  window.RTCPeerConnection = RTCPeerConnection;
  return Switch.last;
}

test('Hang up in the moment of the answer ends the call on the switch, 911 as well', async () => {
  for (const number of ['911', '933', '3035550100']) {
    // Disconnect ends an ordinary call in the same way, and takes the phone down with it.
    for (const leave of [() => phone().hangup(), ...(number === '3035550100' ? [() => phone().disconnect()] : [])]) {
      const there = await openWithLibrary();
      phone().dial(number);
      await settled();
      assert.equal(phone().call.phase, 'early', number);
      const arrive = there.answers();
      leave();
      assert.equal(phone().call.phase, 'ended');
      await settled();
      assert.ok(there.up, 'the answer had left before the switch heard of it');
      arrive();
      await settled();
      assert.deepEqual(there.got.slice(-3), ['CANCEL', 'ACK', 'BYE'], number);
      assert.ok(!there.up, `${number}: over where the page says it is`);
      // The switch says it again until it has heard that the answer arrived.
      arrive();
      await settled();
      assert.deepEqual(there.got.slice(-2), ['BYE', 'ACK'], 'and is told, not hung up on twice');
      assert.equal(phone().call.phase, 'ended');
    }
  }
});

test('an answer nobody crossed is a call, and a call given up before the answer is only taken back', async () => {
  const there = await openWithLibrary();
  phone().dial('911');
  await settled();
  there.answers()();
  await settled();
  assert.equal(phone().call.phase, 'up');
  assert.ok(there.up && there.got.at(-1) === 'ACK', 'nobody hangs up on it');
  phone().disconnect();
  await settled();
  assert.ok(there.up, 'nothing but Hang up ends it');
  phone().hangup();
  await settled();
  assert.deepEqual([there.up, there.got.at(-1)], [false, 'BYE']);

  const other = await openWithLibrary();
  phone().dial('911');
  await settled();
  phone().hangup();
  await settled();
  assert.ok(!other.up);
  assert.deepEqual(other.got.slice(-2), ['CANCEL', 'ACK'], 'the last being for the 487');
});

test('Hang up as the answer is being taken in is said once, and not as a failure', async () => {
  const there = await openWithLibrary();
  phone().dial('911');
  await settled();
  there.answers()();
  phone().hangup();
  await settled();
  assert.ok(!there.up);
  assert.deepEqual([phone().call.phase, phone().call.endedReason], ['ended', '']);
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
