import { HttpError } from '../lib/http.js';
import { db } from '../db/index.js';
import { clusterEnabled } from '../lib/cluster.js';
import { websocketUri } from '../lib/sip.js';

/**
 * A fixed-window limiter for the handful of routes a stranger can reach.
 *
 * What it is for is not stopping a determined attacker. Sign-in is protected
 * by bcrypt and quote links by 256 bits of randomness; neither falls to
 * volume. It is for the ordinary case: a broken client retrying in a loop, a
 * scanner walking the API, somebody working through a password list slowly
 * enough that nothing else notices.
 *
 * Counted in memory on one node and in the database on several.
 *
 * The in-memory version used to be the only one, and its header said so:
 * "two instances behind a load balancer allow twice what one does". That was
 * a fair thing to write down while there was one process, and it stops being
 * fair the moment somebody adds a node -- the limit silently doubles, and the
 * place it shows up is a log nobody is reading during an incident.
 *
 * So with CLUSTER_ENABLED the counter moves into a table and is shared. A
 * single node keeps the map, because a database write on every throttled
 * request buys nothing when there is only one counter to begin with.
 */

const buckets = new Map();

// Bounded so a flood of distinct addresses cannot grow this without limit --
// the memory itself would otherwise be the attack.
const MAX_KEYS = 20_000;

function hit(key, limit, windowMs) {
  const now = Date.now();
  const bucket = buckets.get(key);

  if (!bucket || now >= bucket.resetAt) {
    if (buckets.size >= MAX_KEYS) {
      // Cheaper than scanning: drop everything expired, and if that frees
      // nothing, drop the map. A limiter that stops limiting under pressure
      // is worse than one that occasionally forgets.
      for (const [k, v] of buckets) if (now >= v.resetAt) buckets.delete(k);
      if (buckets.size >= MAX_KEYS) buckets.clear();
    }
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, remaining: limit - 1, retryAfter: 0 };
  }

  bucket.count++;
  if (bucket.count > limit) {
    return { allowed: false, remaining: 0, retryAfter: Math.ceil((bucket.resetAt - now) / 1000) };
  }
  return { allowed: true, remaining: limit - bucket.count, retryAfter: 0 };
}

/**
 * The same window, counted in a row every node can see.
 *
 * One statement, so two nodes racing on the same key cannot both read the
 * pre-increment count. The CASE handles the window rolling over inside the
 * same statement: an expired row is reset to 1 rather than deleted and
 * re-inserted, which would be two statements and a gap between them.
 *
 * RETURNING gives back what the row became, so there is no read-after-write
 * either -- the value this request is judged on is the value it wrote.
 */
function hitShared(key, limit, windowMs) {
  const resetAt = new Date(Date.now() + windowMs).toISOString().replace('T', ' ').slice(0, 19);
  const row = db
    .prepare(
      `INSERT INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?)
         ON CONFLICT(key) DO UPDATE SET
           count = CASE WHEN reset_at <= datetime('now') THEN 1 ELSE count + 1 END,
           reset_at = CASE WHEN reset_at <= datetime('now') THEN excluded.reset_at ELSE reset_at END
       RETURNING count, reset_at`,
    )
    .get(key, resetAt);

  const left = Math.max(0, limit - row.count);
  if (row.count > limit) {
    const secs = Math.max(
      1,
      Math.ceil((Date.parse(`${row.reset_at.replace(' ', 'T')}Z`) - Date.now()) / 1000),
    );
    return { allowed: false, remaining: 0, retryAfter: secs };
  }
  return { allowed: true, remaining: left, retryAfter: 0 };
}

/**
 * Rows for windows that closed. Cheap, and only ever run by the leader -- see
 * the sweep that calls it, which is gated like every other periodic job.
 */
export function pruneRateLimits() {
  return db.prepare(`DELETE FROM rate_limits WHERE reset_at <= datetime('now', '-1 hour')`).run()
    .changes;
}

/**
 * One request counted against one budget, without answering anything.
 *
 * The same counters throttle() uses, for the one route that must not say it
 * was limited: "forgot password" answers identically whatever happens, so a
 * refusal there is a message quietly not sent rather than a 429 -- a 429 for
 * one address and not another would say which addresses somebody has been
 * asking about.
 */
export function countHit({ name, limit = 30, windowMs = 60_000 }, who) {
  const key = `${name}:${who}`;
  // Shared when there is more than one node to share it with. A failure
  // here falls back to the local counter rather than letting the request
  // through: a limiter that opens when its storage hiccups is not one.
  try {
    return clusterEnabled() ? hitShared(key, limit, windowMs) : hit(key, limit, windowMs);
  } catch {
    return hit(key, limit, windowMs);
  }
}

/**
 * Whether a budget is used up, without using any of it. For where only the
 * wrong tries are counted: an office of fifty that connects on one morning is
 * one address, and is not guessing.
 */
export function usedUp({ name, limit }, who) {
  const key = `${name}:${who}`;
  try {
    if (clusterEnabled()) return (db.prepare("SELECT count FROM rate_limits WHERE key = ? AND reset_at > datetime('now')").get(key)?.count ?? 0) >= limit;
  } catch { /* the counter of this process, then */ }
  const bucket = buckets.get(key);
  return Boolean(bucket && Date.now() < bucket.resetAt && bucket.count >= limit);
}

/**
 * @param name    groups the counter, so two routes do not share a budget
 * @param limit   requests allowed per window
 * @param windowMs
 * @param keyBy   what to count per; defaults to the client address
 */
export function throttle({ name, limit = 30, windowMs = 60_000, keyBy }) {
  return (req, res, next) => {
    // `trust proxy` is on, so req.ip is the client rather than the balancer.
    const who = keyBy ? keyBy(req) : req.ip;
    const { allowed, remaining, retryAfter } = countHit({ name, limit, windowMs }, who);

    res.setHeader('RateLimit-Limit', String(limit));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, remaining)));
    if (allowed) return next();

    res.setHeader('Retry-After', String(retryAfter));
    next(new HttpError(429, `Too many requests. Try again in ${retryAfter} second${retryAfter === 1 ? '' : 's'}.`));
  };
}

/** Only used by tests, which would otherwise inherit each other's counters. */
export const resetThrottles = () => {
  buckets.clear();
  try {
    db.prepare('DELETE FROM rate_limits').run();
  } catch {
    // A test that never opened a database has nothing to clear.
  }
};

/**
 * Headers every response carries.
 *
 * Deliberately hand-rolled and short rather than a dependency: this app
 * serves its own SPA and a JSON API from one origin, so most of what a
 * general-purpose helmet turns on is either irrelevant or would break the
 * page. Each of these earns its place.
 */
/** ' wss://host:port' for the switch's WebSocket, or '' when none is configured. */
function switchSocket() {
  const uri = websocketUri();
  if (!uri) return '';
  try {
    const { protocol, host } = new URL(uri);
    return protocol === 'wss:' && /^[a-z0-9.:\[\]-]+$/i.test(host) ? ` wss://${host}` : '';
  } catch {
    return '';
  }
}

export function securityHeaders(req, res, next) {
  // Stops a browser second-guessing a Content-Type -- which is how a stored
  // fax image gets interpreted as script.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // The portal has no business being framed; neither does a quote link.
  res.setHeader('X-Frame-Options', 'DENY');
  // Full URLs leak media tokens and quote tokens into other people's logs.
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  // Nothing here uses the camera, location or payments. The microphone is the
  // portal's own to ask for -- the browser phone and the greeting recorder --
  // and nobody else's: (self) keeps it from any page that frames or embeds
  // this one, and the browser still asks the person before it is opened.
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=(), payment=()');

  // What the page is allowed to load and run.
  //
  // React escapes text, nothing here uses dangerouslySetInnerHTML and no HTML
  // is rendered server-side with user data in it -- so this is not the control
  // standing between the portal and stored script. It is the one that decides
  // how bad it is if any of that ever stops being true, and it costs nothing
  // to state now while the answer is simple.
  //
  //   script-src includes blob: because the greeting recorder builds its
  //   AudioWorklet from a Blob URL -- worklet modules are governed by
  //   script-src, so without it recording a greeting fails with a CSP error
  //   rather than a microphone error, which is a confusing way to lose a
  //   feature. It does not admit anything a stranger controls: a blob: URL is
  //   minted by this page's own script.
  //
  //   style-src needs 'unsafe-inline' for React's style attributes. Inline
  //   *attributes*, not inline <style> blocks, and they cannot carry script.
  //
  //   object-src 'none' and base-uri 'self' are the two that actually stop
  //   things: no plugins, and no <base> tag rewriting where every relative
  //   URL on the page points.
  res.setHeader('Content-Security-Policy', contentPolicy("'none'"));

  // API answers are about one account and one person -- call history, users,
  // SIP details -- and nothing between here and the browser, nor the
  // browser's own cache on a shared machine, should keep a copy. A route
  // that wants otherwise sets its own header after this one.
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');

  // Only over HTTPS: sending HSTS on a plain-HTTP dev server would pin a
  // developer's browser to a scheme their laptop is not serving.
  if (req.secure || req.get('x-forwarded-proto') === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

/**
 * What a page is allowed to load and run, as securityHeaders explains, with
 * who may show it inside a page of their own. Nobody, but for one page.
 */
function contentPolicy(frameAncestors) {
  return [
    "default-src 'self'",
    "script-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    // The browser phone speaks SIP to the switch over its secure
    // WebSocket (lib/softphone.js), which is another host and port from
    // the portal's. Only that one address is added, and only when one is
    // configured; nothing else may be connected to.
    `connect-src 'self'${switchSocket()}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    // The same statement as X-Frame-Options, for browsers that read this one
    // instead. Both are sent because neither covers every browser in use.
    `frame-ancestors ${frameAncestors}`,
  ].join('; ');
}

/** An https origin, or one level of names below one: what may be written after frame-ancestors. */
const FRAMER = /^https:\/\/(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

/**
 * For the one page that hosts named here may show inside their own window: the
 * tab of the Teams app (lib/teams-app.js). Everything else securityHeaders
 * said stays, and X-Frame-Options goes, because it can only say DENY or
 * SAMEORIGIN and a browser that reads both would obey the stricter. Called by
 * the handler of that page alone, after securityHeaders, so that no other
 * address can be framed by mistake.
 */
export function framedOnlyBy(res, hosts) {
  if (!hosts.length || !hosts.every((h) => FRAMER.test(h))) throw new Error('Only https hosts may frame a page');
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', contentPolicy(hosts.join(' ')));
}
