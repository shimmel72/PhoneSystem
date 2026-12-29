import { db } from '../db/index.js';
import { HttpError } from './http.js';
import { authenticate, requireMfaComplete } from '../middleware/auth.js';

/**
 * The live connection: an open page of the portal is told of something at once
 * instead of asking for it every few seconds.
 *
 * It is one long answer to an ordinary GET, a few lines at a time (server-sent
 * events), and nothing is ever sent the other way. So it needs no port, no
 * library and no setting in the proxy in front.
 *
 * It is a hint and never the only way. Every page that listens also finds out
 * by asking, only later, so a connection that cannot be had, or that a proxy
 * holds back, costs a second or two and is not an error anybody sees.
 *
 * What has to hold:
 *
 *   A thing is told to the people it names, on the account it names, and to
 *   nobody else. Whoever calls publish() decides who that is; there is no
 *   "everybody on the account".
 *
 *   A connection is worth what a request would be worth at that moment. The
 *   checks every request gets are made again before each thing that is sent,
 *   after anything in the portal was changed, and every few seconds besides.
 *
 *   A browser that places calls for somebody (lib/calling-browsers.js) has a
 *   connection too, and is not a page of theirs. It is told only what is
 *   published to 'browsers'. What is published says nothing of them unless
 *   whoever publishes it wrote that word, so whatever is told to pages next
 *   year does not go there.
 *
 *   It is not somebody using the portal. Neither opening it nor holding it puts
 *   off the automatic sign-out.
 *
 * Kept in this process and written nowhere: what is not heard is asked for.
 */

/** Often enough for nginx, which hangs up after a minute of silence, and Cloudflare after 100 seconds. */
const PULSE_MS = 20_000;
/** What has been sent and not taken. A page that far behind has stopped reading, and asks when it is back. */
const MAX_WAITING = 256 * 1024;
/** Browsers of one person. A browser shares one connection between its tabs (web/src/lib/live.ts). */
const PER_PERSON = 8;
/**
 * On this server. Each takes two of nginx's connections, and nginx is installed
 * with 1,024 to a worker: this many leaves the rest of the portal its share. 0
 * switches the live connection off. See docs/live-connection.md before raising it.
 */
export const MAX_STREAMS = (() => {
  const n = Number(process.env.LIVE_STREAMS_MAX ?? 300);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 300;
})();
/** Of those, so many are for the browsers. Theirs are open all day, and the pages of the portal must find a place. */
export const MAX_FOR_BROWSERS = Math.floor((MAX_STREAMS * 2) / 3);
/** The least time between two looks at all of them, however many changes are made. */
const LOOK_AGAIN_MS = 1000;
/** So many are looked at in one go, and then whatever else is waiting gets its turn. */
const IN_ONE_GO = 25;
/** How long the last words may take to go out when the portal stops. */
const LAST_WORDS_MS = 500;

/** Person -> their connections, oldest first. Only people on an account, so the number is of the users table. */
const people = new Map();
let count = 0;
let forBrowsers = 0;
let pulse = null;
let closing = false;

const listeners = new Set();

/**
 * fn(userId, tenantId, here) when somebody's first page opens, and when their
 * last one is gone. For showing who is about (services/presence.js). A browser
 * that places calls for them is not a page: it is connected all day, with
 * nobody looking at it, and counting it would have them available at a desk
 * they left hours ago.
 */
export const onPeople = (fn) => void listeners.add(fn);

const pages = (userId) => [...(people.get(userId) ?? [])].filter((s) => s.to === 'pages');

function say(stream, here) {
  for (const fn of listeners) {
    try {
      fn(stream.userId, stream.tenantId, here);
    } catch (err) {
      console.error(`[live] somebody listening for open pages failed: ${err.message}`);
    }
  }
}

/** Whether this person has a page open that is told things. */
export const hasStream = (userId) => pages(userId).length > 0;
/** Everybody on this account who has one. */
export const peopleOn = (tenantId) => [...people].filter(([, theirs]) => [...theirs].some((s) => s.to === 'pages' && s.tenantId === tenantId)).map(([id]) => id);

const all = () => [...people.values()].flatMap((set) => [...set]);

/** Whether this login may have one, as the refusal where it may not. */
function whyNot({ user, audience, apiKey }) {
  if (apiKey || audience !== 'portal') return 'Only an open page of the portal can be told things live.';
  // Nothing that is told is about them, and their number may be a customer's.
  if (user.is_staff || !user.tenant_id) return 'Nothing is told live to this login.';
  const { status } = db.prepare('SELECT status FROM tenants WHERE id = ?').get(user.tenant_id) ?? {};
  if (status !== 'active' && status !== 'trial') return 'The account is not in service.';
  return '';
}

/**
 * The same questions a request is asked, by the same code, without anybody
 * being there. Answers null where all is well, and otherwise why not.
 */
function refusal(stream) {
  try {
    if (stream.check) {
      stream.check();
      return null;
    }
    const req = { method: 'GET', originalUrl: '/api/live/stream', query: {}, headers: { authorization: stream.authorization, 'x-background': '1' } };
    let refused = null;
    const next = (err) => { refused = err ?? null; };
    authenticate(req, null, next);
    if (!refused) requireMfaComplete(req, null, next);
    if (refused) return refused;
    if (req.user.id !== stream.userId || req.user.tenant_id !== stream.tenantId) return new Error('somebody else');
    const why = whyNot({ user: req.user, audience: req.tokenAudience, apiKey: req.apiKey });
    return why ? new Error(why) : null;
  } catch (err) {
    // The database is busy, or worse. The page asks again and is answered then.
    return err;
  }
}

function forget(stream) {
  const theirs = people.get(stream.userId);
  if (!theirs?.delete(stream)) return;
  if (!theirs.size) people.delete(stream.userId);
  if (stream.to === 'pages' && !closing && !pages(stream.userId).length) say(stream, false);
  count -= 1;
  if (stream.to === 'browsers') forBrowsers -= 1;
  if (!count) {
    clearInterval(pulse);
    pulse = null;
  }
}

/** Says why, and hangs up. `why` is for the page: it decides when to come back. */
function end(stream, why) {
  forget(stream);
  try {
    stream.res.end(`event: end\ndata: ${JSON.stringify({ why })}\n\n`);
  } catch {
    stream.res.destroy();
  }
}

function send(stream, text) {
  if (stream.res.destroyed || stream.res.writableLength > MAX_WAITING) {
    forget(stream);
    stream.res.destroy();
    return false;
  }
  stream.res.write(text);
  return true;
}

/** Ends it if its person may no longer have it. Says whether they still may. */
function stillGood(stream) {
  const refused = refusal(stream);
  if (!refused) return true;
  end(stream, 'session');
  return false;
}

function beat() {
  const due = Date.now() - PULSE_MS;
  for (const stream of all()) {
    if (stream.saidAt > due) continue;
    stream.saidAt = Date.now();
    if (stillGood(stream)) send(stream, ':\n\n');
  }
}

/** Answers a request with a connection that stays open. */
export function openStream(req, res) {
  const why = whyNot({ user: req.user, audience: req.tokenAudience, apiKey: req.apiKey });
  if (why) throw new HttpError(403, why);
  open(res, { to: 'pages', user: req.user, authorization: req.headers.authorization });
}

/**
 * The same for a browser that places calls, whose right to it is looked at by
 * `check`, which throws when it is over. `first` is told at once.
 */
export function openBrowserStream(res, { user, check, first }) {
  open(res, { to: 'browsers', user, check, first });
}

function open(res, { to, user, first = [], ...how }) {
  if (closing || count >= MAX_STREAMS || (to === 'browsers' && forBrowsers >= MAX_FOR_BROWSERS)) {
    // Quietly: the page goes on asking, as it did before there was this.
    res.status(503).set('Retry-After', closing ? '5' : '120').json({ error: 'No live connection is free right now. The page goes on without one.' });
    return;
  }
  const theirs = [...(people.get(user.id) ?? [])].filter((s) => s.to === to);
  // The one that has been open longest is the one most likely forgotten.
  if (theirs.length >= PER_PERSON) end(theirs[0], 'too_many');

  res.writeHead(200, {
    // Cloudflare passes this type on as it comes, and `no-transform` keeps it
    // from being compressed, which would hold it back.
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    // nginx keeps an answer until it has a page of it, unless it is told.
    'X-Accel-Buffering': 'no',
    // So that the line is free the moment this ends, and the portal can stop.
    Connection: 'close',
  });
  const stream = { res, to, userId: user.id, tenantId: user.tenant_id, ...how, saidAt: Date.now() };
  // end() above may have emptied the set and taken it out.
  const arrived = to === 'pages' && !pages(stream.userId).length;
  people.set(stream.userId, (people.get(stream.userId) ?? new Set()).add(stream));
  if (arrived) say(stream, true);
  count += 1;
  if (to === 'browsers') forBrowsers += 1;
  pulse ??= setInterval(beat, 1000).unref();
  res.on('close', () => forget(stream));
  res.on('error', () => forget(stream));
  // The first word, at once: a page that does not get it knows that something
  // on the way holds the rest back as well, and stops trying.
  res.write('event: hello\ndata: {}\n\n');
  for (const { event, data } of first) res.write(asText(event, data));
}

const asText = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/**
 * Tells these people on this account that something happened. Never throws, and
 * is nothing to wait for: it answers how many connections it went to.
 */
export function publish({ tenantId, userIds, event, data = {}, to = 'pages' }) {
  if (!count) return 0;
  let told = 0;
  try {
    const text = asText(event, data);
    for (const id of new Set(userIds)) {
      for (const stream of [...(people.get(id) ?? [])]) {
        if (stream.to === to && stream.tenantId === tenantId && stillGood(stream) && send(stream, text)) told += 1;
      }
    }
  } catch (err) {
    console.error(`[live] could not tell of ${event}: ${err.message}`);
  }
  return told;
}

let looking = null;
let lookedAt = 0;

function lookAtAll() {
  looking = setTimeout(() => {
    lookedAt = Date.now();
    const waiting = all();
    const go = () => {
      for (const stream of waiting.splice(0, IN_ONE_GO)) if (people.get(stream.userId)?.has(stream)) stillGood(stream);
      if (waiting.length) setImmediate(go);
    };
    looking = null;
    go();
  }, Math.max(20, lookedAt + LOOK_AGAIN_MS - Date.now()));
  looking.unref();
}

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
/** What people write to each other, and that they are there. It changes nobody's right to anything, and there can be a great deal of it. */
const TALK = /^\/api\/(chat\/(conversations|messages|files|search)|presence\/(active|me))(\/|$|\?)/i;

/**
 * After anything in the portal was changed, everybody's right to their
 * connection is looked at again. Signing out, switching a login off, a new
 * password, a suspended account: each is a change somebody made here, and none
 * of the places that make them has to remember this.
 */
export function watchForChanges() {
  return (req, res, next) => {
    if (count && !READS.has(req.method) && !TALK.test(req.originalUrl)) res.on('finish', () => { if (count && !looking) lookAtAll(); });
    next();
  };
}

/** How many are open: all of them, or those of one kind. */
export const openStreams = (to) => (!to ? count : to === 'browsers' ? forBrowsers : count - forBrowsers);

/**
 * Hangs up on everybody, for the portal to stop. The pages come back by
 * themselves, not all in the same second.
 */
export function closeStreams() {
  closing = true;
  const open = all();
  for (const stream of open) end(stream, 'restart');
  // One whose page takes nothing any more would hold the portal up.
  setTimeout(() => { for (const { res } of open) res.destroy(); }, LAST_WORDS_MS).unref();
}
