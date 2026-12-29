import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

/**
 * The page's side of the live connection (web/src/lib/live.ts).
 *
 * It must be of use where it works and unnoticed where it does not: a proxy
 * that keeps the answer, a server with no room for it, one from before it. It
 * must not come back again and again to a server that said no. And it says of
 * itself that nobody is there, or an open page would never be signed out.
 */

// The page's files name each other the way its build reads them, without the ending.
registerHooks({ resolve: (name, from, next) => next(/^\.\/\w+$/.test(name) && /\/web\/src\//.test(from.parentURL ?? '') ? `${name}.ts` : name, from) });

const token = (sub, n = 1) => `h.${Buffer.from(JSON.stringify({ sub, actor: 'user', n })).toString('base64url')}.s`;
const HELLO = 'event: hello\ndata: {}\n\n';
let asked;
let answers;
let store;
let api;
let live;
let page = 0;

/** An answer that stays open: { response, say, end }. */
function stream() {
  let to;
  const body = new ReadableStream({ start: (c) => { to = c; } });
  return {
    response: new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } }),
    say: (text) => to.enqueue(new TextEncoder().encode(text)),
    end: () => to.close(),
    // A browser that hangs up ends the body with it.
    cut: () => { try { to.error(new DOMException('Aborted', 'AbortError')); } catch { /* over already */ } },
  };
}
const breath = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
const pass = async (ms) => { mock.timers.tick(ms); await breath(); };
const streams = () => asked.filter((a) => a.url === '/api/live/stream');

beforeEach(async () => {
  store = new Map([['phonesystem.token', token(7)]]);
  const area = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  Object.defineProperty(globalThis, 'localStorage', { value: area, configurable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: area, configurable: true });
  // The browser without a way for its tabs to settle who holds it, whatever this Node has.
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
  globalThis.location = { pathname: '/calls', href: '/calls' };
  asked = [];
  answers = [];
  globalThis.fetch = (url, { headers, signal } = {}) => {
    asked.push({ url, headers, signal });
    if (url !== '/api/live/stream') return Promise.resolve(new Response('{"data":{}}', { status: 200 }));
    const next = answers.shift() ?? new Response('{"error":"No"}', { status: 404 });
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => (reject(new DOMException('Aborted', 'AbortError')), next.cut?.()));
      if (next !== 'nothing') resolve(next.response ?? next);
    });
  };
  // As one page loads them: live.ts asks the api.ts beside it, whichever test this is.
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  api ??= await import('../../web/src/lib/api.ts');
  await openPage();
});
const openPage = async () => {
  live = await import(`../../web/src/lib/live.ts?page=${(page += 1)}`);
  asked = [];
  api.setToken(token(7));
};
/** Signed out: whatever the page had going stops. */
const closePage = async () => {
  api.forgetSession();
  api.leavePage(() => api.startAfresh());
  await pass(60 * 60_000);
  await pass(50);
};
afterEach(async () => {
  await closePage();
  mock.timers.reset();
});

test('nothing is opened until something listens, and it says nobody is there', async () => {
  await breath();
  assert.equal(streams().length, 0);
  const s = stream();
  answers.push(s);
  const got = [];
  const stop = live.listen('click.result', (d) => got.push(d));
  await breath();
  assert.equal(streams().length, 1);
  assert.equal(streams()[0].headers['x-background'], '1');
  assert.equal(streams()[0].headers.authorization, `Bearer ${token(7)}`);
  assert.equal(live.isLive(), false, 'not before the first word');
  // Cut wherever the network likes.
  s.say(HELLO + ':\n\nevent: click.re');
  await breath();
  assert.equal(live.isLive(), true);
  s.say('sult\ndata: {"call_id":"a"}\n\nevent: other\ndata: {}\n\nevent: click.result\nda');
  s.say('ta: {"call_id":"b"}\n\n');
  await breath();
  assert.deepEqual(got.map((d) => d.call_id), ['a', 'b']);
  // Kept a little for the next one that listens, and then let go.
  stop();
  await pass(10_000);
  live.listen('click.result', (d) => got.push(d))();
  assert.equal(streams().length, 1);
  await pass(31_000);
  assert.equal(streams()[0].signal.aborted, true);
  assert.equal(live.isLive(), false);
  // And had again at once.
  answers.push(stream());
  live.listen('click.result', () => {});
  await pass(50);
  assert.equal(streams().length, 2);
});

test('whoever wants to know hears that it is there, and that it is there again', async () => {
  const s = stream();
  answers.push(s, new Response('', { status: 502 }), stream());
  let there = 0;
  live.listen('live', () => (there += 1));
  await breath();
  assert.equal(there, 0, 'not before the first word');
  s.say(HELLO);
  await breath();
  assert.equal(there, 1);
  const last = answers.at(-1);
  s.end();
  await breath();
  for (let i = 0; i < 20 && streams().length < 3; i++) await pass(2000);
  assert.equal(there, 1);
  last.say(HELLO);
  await breath();
  assert.equal(there, 2);
});

test('an answer that is held back on the way is given up, for ten minutes', async () => {
  // The status and the headers come, and never a word.
  answers.push(stream(), stream());
  live.listen('x', () => {});
  await breath();
  await pass(10_100);
  assert.equal(streams()[0].signal.aborted, true);
  await pass(9 * 60_000);
  assert.equal(streams().length, 1);
  await pass(20 * 60_000);
  await pass(50);
  assert.equal(streams().length, 2);
});

test('one that has fallen silent is taken for dead', async () => {
  const s = stream();
  answers.push(s, stream());
  live.listen('x', () => {});
  await breath();
  s.say(HELLO);
  await breath();
  await pass(40_000);
  s.say(':\n\n');
  await breath();
  await pass(40_000);
  assert.equal(live.isLive(), true, 'a sign of life counts');
  await pass(11_000);
  assert.equal(live.isLive(), false);
  await pass(2000);
  await pass(50);
  assert.equal(streams().length, 2, 'and another is had');
});

test('a server that says no is left alone, one that is starting again is asked again', async () => {
  answers.push(new Response('{"error":"Not for you"}', { status: 403 }));
  live.listen('x', () => {});
  await breath();
  await pass(4 * 60_000);
  assert.equal(streams().length, 1);

  await closePage();
  await openPage();
  answers = [new Response('{}', { status: 503, headers: { 'retry-after': '120' } })];
  live.listen('x', () => {});
  await breath();
  await pass(119_000);
  assert.equal(streams().length, 1, 'as long as it asked for');

  await closePage();
  await openPage();
  answers = Array.from({ length: 40 }, () => new Response('<html>502', { status: 502 }));
  live.listen('x', () => {});
  await breath();
  for (let i = 0; i < 600; i++) await pass(500);
  assert.ok(streams().length >= 6 && streams().length <= 15, `${streams().length} tries in five minutes`);
  assert.equal(location.href, '/calls', 'and nobody is signed out by a portal that is not there');
});

test('told that the session is over, the page finds out why at once', async () => {
  const s = stream();
  answers.push(s);
  live.listen('x', () => {});
  await breath();
  globalThis.fetch = ((was) => (url, o) => {
    if (url === '/api/live/stream') return was(url, o);
    asked.push({ url, headers: o.headers });
    return Promise.resolve(new Response('{"error":"Off","session":"disabled"}', { status: 403 }));
  })(globalThis.fetch);
  s.say(`${HELLO}event: end\ndata: {"why":"session"}\n\n`);
  s.end();
  await breath();
  await pass(10);
  const why = asked.find((a) => a.url === '/api/softphone');
  assert.equal(why?.headers['x-background'], '1');
  assert.equal(location.href, '/login');
  await pass(20 * 60_000);
  assert.equal(streams().length, 1, 'and nothing is opened for a page that has only stayed for its phone');
});
