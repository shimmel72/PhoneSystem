import { HttpError } from '../lib/http.js';

/**
 * A fixed-window limiter for the handful of routes a stranger can reach.
 *
 * In memory, and that is a deliberate limit rather than an oversight: it
 * counts per process, so two instances behind a load balancer allow twice
 * what one does. Anything stronger needs shared state, and a portal running
 * one process -- which this one is designed to -- gets the real benefit
 * without it. Said out loud here so nobody discovers it during an incident.
 *
 * What it is for is not stopping a determined attacker. Sign-in is protected
 * by bcrypt and quote links by 256 bits of randomness; neither falls to
 * volume. It is for the ordinary case: a broken client retrying in a loop, a
 * scanner walking the API, somebody working through a password list slowly
 * enough that nothing else notices.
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
 * @param name    groups the counter, so two routes do not share a budget
 * @param limit   requests allowed per window
 * @param windowMs
 * @param keyBy   what to count per; defaults to the client address
 */
export function throttle({ name, limit = 30, windowMs = 60_000, keyBy }) {
  return (req, res, next) => {
    // `trust proxy` is on, so req.ip is the client rather than the balancer.
    const who = keyBy ? keyBy(req) : req.ip;
    const { allowed, remaining, retryAfter } = hit(`${name}:${who}`, limit, windowMs);

    res.setHeader('RateLimit-Limit', String(limit));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, remaining)));
    if (allowed) return next();

    res.setHeader('Retry-After', String(retryAfter));
    next(new HttpError(429, `Too many requests. Try again in ${retryAfter} second${retryAfter === 1 ? '' : 's'}.`));
  };
}

/** Only used by tests, which would otherwise inherit each other's counters. */
export const resetThrottles = () => buckets.clear();

/**
 * Headers every response carries.
 *
 * Deliberately hand-rolled and short rather than a dependency: this app
 * serves its own SPA and a JSON API from one origin, so most of what a
 * general-purpose helmet turns on is either irrelevant or would break the
 * page. Each of these earns its place.
 */
export function securityHeaders(req, res, next) {
  // Stops a browser second-guessing a Content-Type -- which is how a stored
  // fax image gets interpreted as script.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // The portal has no business being framed; neither does a quote link.
  res.setHeader('X-Frame-Options', 'DENY');
  // Full URLs leak media tokens and quote tokens into other people's logs.
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  // Nothing here uses any of them.
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');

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
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' blob:",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "media-src 'self' blob:",
      "font-src 'self' data:",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      // The same statement as X-Frame-Options, for browsers that read this one
      // instead. Both are sent because neither covers every browser in use.
      "frame-ancestors 'none'",
    ].join('; '),
  );

  // Only over HTTPS: sending HSTS on a plain-HTTP dev server would pin a
  // developer's browser to a scheme their laptop is not serving.
  if (req.secure || req.get('x-forwarded-proto') === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}
