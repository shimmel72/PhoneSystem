import { fromTrustedProxy } from '../lib/trust-proxy.js';

/**
 * Establishing the scheme the visitor actually used, once, for everything.
 *
 * Express derives `req.protocol` and `req.secure` from X-Forwarded-Proto when
 * `trust proxy` is on. That is correct when the last hop sets the header from
 * the visitor's connection -- and wrong the moment anything in the chain sets
 * it from *its own*. An nginx left in front of the app from when it terminated
 * TLS does exactly that with the stock
 *
 *     proxy_set_header X-Forwarded-Proto $scheme;
 *
 * which reports the loopback hop, not the browser. `cloudflared` has been seen
 * to send `http` for a request the visitor made over TLS as well. On a
 * deployment behind a Cloudflare Tunnel the result is an app that believes
 * every request is plaintext while every request is in fact encrypted.
 *
 * That belief is load-bearing in more than one place -- HSTS is withheld,
 * provisioning refuses to hand a phone its config file -- and each of those
 * failures looks like a different bug. So the correction belongs here, ahead
 * of all of them, rather than in each thing that reads the scheme.
 *
 * `CF-Visitor` is Cloudflare's own statement of the scheme the visitor used,
 * added at the edge. Nothing between the edge and here has a reason to rewrite
 * it, which is exactly what makes it worth more than the header everything
 * rewrites by convention.
 *
 * Two rules keep this from being a way in:
 *
 *   - it only ever *upgrades*. A request that already looks encrypted is left
 *     alone, and nothing here can make an https request look like http.
 *   - it is only believed behind a proxy the deployment has chosen to trust.
 *     That is the same condition Express already puts on X-Forwarded-Proto, so
 *     this reads the same fact from a second place rather than trusting
 *     anything new. With `trust proxy` off, a forged CF-Visitor does nothing.
 */
export function forwardedScheme(req, _res, next) {
  // Kept before anything is rewritten, so a diagnostic can report what really
  // arrived rather than what this concluded.
  req.rawForwarded = {
    'x-forwarded-proto': req.get('x-forwarded-proto') || null,
    'cf-visitor': req.get('cf-visitor') || null,
  };

  // From a hop the app trusts, and no other: a visitor connecting directly
  // must not be able to claim a scheme any more than an address.
  if (!fromTrustedProxy(req)) return next();
  if (req.get('x-forwarded-proto') === 'https') return next();

  try {
    const visitor = JSON.parse(req.get('cf-visitor') || '{}');
    if (String(visitor.scheme).toLowerCase() === 'https') {
      req.headers['x-forwarded-proto'] = 'https';
      req.schemeFixedFromVisitor = true;
    }
  } catch {
    // Not JSON: some other proxy's header, or nothing. A malformed hint is not
    // evidence of anything, so it changes nothing.
  }
  next();
}
