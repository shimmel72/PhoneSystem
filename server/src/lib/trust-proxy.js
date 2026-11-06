/**
 * Which hops in front of the portal are believed about the visitor's address.
 *
 * Express reads the client's address from X-Forwarded-For only from a proxy
 * it trusts. This used to be `true` -- trust every hop -- which is right only
 * when nothing can reach the portal except through a proxy. Anybody who could
 * reach port 4000 directly could then send their own X-Forwarded-For and be
 * whoever they liked: a fresh address for every sign-in attempt, past the
 * per-address limit, and somebody else's address in the audit log.
 *
 * Now the default is the proxies a deployment actually has: nginx or
 * cloudflared on the same machine (loopback), a container network or a load
 * balancer on a private address (linklocal, uniquelocal). A request arriving
 * straight from the internet is its own address, whatever it claims.
 *
 * TRUST_PROXY overrides, in Express's own terms: a list of addresses or
 * subnets ("10.0.0.5, 192.168.1.0/24"), a number of hops, "true" for the old
 * trust-everything (only safe when the port is unreachable except through the
 * proxy), or "false" for none.
 */
export const DEFAULT_TRUST = 'loopback, linklocal, uniquelocal';

export function trustProxySetting(raw = process.env.TRUST_PROXY) {
  const v = String(raw ?? '').trim();
  if (!v) return DEFAULT_TRUST;
  if (/^(true|all|yes|on)$/i.test(v)) return true;
  if (/^(false|none|no|off)$/i.test(v)) return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

/**
 * Applies the setting to an Express app. A value Express cannot read (a
 * mistyped address) falls back to the default with a warning rather than
 * stopping the portal from starting.
 */
export function applyTrustProxy(app, raw = process.env.TRUST_PROXY) {
  const wanted = trustProxySetting(raw);
  try {
    app.set('trust proxy', wanted);
  } catch (err) {
    console.warn(`[config] TRUST_PROXY=${raw} is not something Express can read (${err.message}) -- trusting ${DEFAULT_TRUST}`);
    app.set('trust proxy', DEFAULT_TRUST);
  }
  return app.get('trust proxy');
}

/** Whether the hop this request came from is one the app trusts. */
export function fromTrustedProxy(req) {
  const trusted = req.app?.get?.('trust proxy fn');
  return typeof trusted === 'function' && Boolean(trusted(req.socket?.remoteAddress ?? '', 0));
}
