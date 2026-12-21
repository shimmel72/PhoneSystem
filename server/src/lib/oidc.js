import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import jwt from 'jsonwebtoken';
import { HttpError } from './http.js';

/**
 * The OpenID Connect half of single sign-on: finding a provider's
 * endpoints, and checking the identity token it sends back.
 *
 * Kept to the authorisation-code flow with PKCE and a client secret, which
 * is what Microsoft Entra ID, Google Workspace and every general OIDC
 * provider support. The identity token is checked in full -- signature
 * against the provider's published keys, issuer, audience, expiry and the
 * nonce this server made -- before anything in it is believed.
 */

/** The issuer each named provider uses. Microsoft's is per directory (tenant). */
export function issuerFor({ provider, issuer = '', directory = '' }) {
  if (provider === 'google') return 'https://accounts.google.com';
  if (provider === 'microsoft') {
    if (!/^[0-9a-f-]{36}$/i.test(String(directory))) {
      throw new HttpError(422, 'Validation failed', { directory: 'The Directory (tenant) ID from Entra ID: 36 characters, letters, digits and dashes' });
    }
    return `https://login.microsoftonline.com/${directory.toLowerCase()}/v2.0`;
  }
  const url = String(issuer).trim().replace(/\/$/, '');
  const scheme = testing() ? /^https?:\/\/[^\s/]+/ : /^https:\/\/[^\s/]+/;
  if (!scheme.test(url)) {
    throw new HttpError(422, 'Validation failed', { issuer: 'The issuer URL, starting https://' });
  }
  return url;
}

/**
 * The test suite's stand-in provider runs over plain http on this machine.
 * Honoured only off a production server, so no setting on a live one can
 * open the checks below.
 */
const testing = () => Boolean(process.env.OIDC_ALLOW_HTTP_FOR_TESTS) && process.env.NODE_ENV !== 'production';

/** Addresses a provider can never be: this machine, private networks, cloud metadata. */
function privateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith('::ffff:')) return privateAddress(v6.slice(7));
  return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80');
}

/**
 * Refuses to fetch anything that is not a public https address. An account
 * administrator chooses the issuer, and without this the portal could be
 * pointed at its own internal services and made to read them back.
 */
async function assertPublic(url) {
  if (testing()) return;
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new HttpError(422, 'That is not a web address the identity provider could have.');
  }
  if (u.protocol !== 'https:') throw new HttpError(422, 'The identity provider must be reached over https.');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => []);
  if (!addresses.length) throw new HttpError(422, 'The identity provider\'s address could not be found.');
  if (addresses.some((a) => privateAddress(a.address))) {
    throw new HttpError(422, 'The identity provider must be on the public internet.');
  }
}

const cache = new Map();
const TTL = 60 * 60_000;

/**
 * What the provider publishes. No redirects are followed (a redirect is how
 * a public address is turned into an internal one), and nothing it says is
 * repeated back in an error: the person is told what kind of thing failed,
 * and the detail goes to the server's log.
 */
async function getJson(url, what) {
  await assertPublic(url);
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: 'error' });
  } catch (err) {
    console.error(`[sso] fetching the provider's ${what} failed: ${err.message}`);
    throw new HttpError(502, `Could not get the identity provider's ${what}.`);
  }
  if (!res.ok) {
    console.error(`[sso] the provider answered ${res.status} for its ${what}`);
    throw new HttpError(502, `Could not get the identity provider's ${what}.`);
  }
  try {
    return await res.json();
  } catch {
    throw new HttpError(502, `The identity provider's ${what} could not be read.`);
  }
}

/** The provider's endpoints, from its discovery document. */
export async function discover(issuer) {
  const hit = cache.get(`d:${issuer}`);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  const doc = await getJson(`${issuer}/.well-known/openid-configuration`, 'settings');
  if (doc.issuer !== issuer) {
    throw new HttpError(502, 'The identity provider\'s settings are for a different issuer than the one entered.');
  }
  for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
    if (!/^https:\/\//.test(String(doc[k] ?? '')) && !testing()) {
      throw new HttpError(502, `The identity provider's settings have no usable ${k}`);
    }
  }
  cache.set(`d:${issuer}`, { at: Date.now(), value: doc });
  return doc;
}

async function signingKey(jwksUri, kid) {
  const find = (set) => (set.keys ?? []).find((k) => (kid ? k.kid === kid : true) && (k.use ?? 'sig') === 'sig');
  let hit = cache.get(`k:${jwksUri}`);
  let key = hit && Date.now() - hit.at < TTL ? find(hit.value) : null;
  if (!key) {
    // A key we have not seen is how a provider rotates: fetch again once.
    const set = await getJson(jwksUri, 'signing keys');
    cache.set(`k:${jwksUri}`, { at: Date.now(), value: set });
    key = find(set);
  }
  if (!key) throw new HttpError(401, 'The identity provider signed the sign-in with a key it does not publish');
  return crypto.createPublicKey({ key, format: 'jwk' });
}

export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const challengeFor = (verifier) => crypto.createHash('sha256').update(verifier).digest('base64url');

/** Where to send the browser to sign in. */
export function authorizeUrl(doc, { clientId, redirectUri, state, nonce, verifier, loginHint }) {
  const url = new URL(doc.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: 'openid email profile',
    state,
    nonce,
    code_challenge: challengeFor(verifier),
    code_challenge_method: 'S256',
    ...(loginHint ? { login_hint: loginHint } : {}),
  }).toString();
  return url.toString();
}

/**
 * Trades the code for tokens and checks the identity token. Returns its
 * claims, or throws with what was wrong.
 */
export async function redeem(doc, { issuer, clientId, clientSecret, redirectUri, code, verifier, nonce }) {
  await assertPublic(doc.token_endpoint);
  let res;
  try {
    res = await fetch(doc.token_endpoint, {
      redirect: 'error',
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        client_secret: clientSecret,
        code_verifier: verifier,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    console.error(`[sso] the token request failed: ${err.message}`);
    throw new HttpError(502, 'Could not reach the identity provider to finish signing in.');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.id_token) {
    console.error(`[sso] the provider refused the code: ${res.status} ${String(body.error ?? '').slice(0, 80)}`);
    throw new HttpError(401, 'The identity provider refused the sign-in.');
  }
  const decoded = jwt.decode(body.id_token, { complete: true });
  if (!decoded?.header) throw new HttpError(401, 'The identity provider sent a sign-in that could not be read');
  const key = await signingKey(doc.jwks_uri, decoded.header.kid);
  let claims;
  try {
    claims = jwt.verify(body.id_token, key, {
      algorithms: ['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'PS256'],
      issuer,
      audience: clientId,
      clockTolerance: 60,
    });
  } catch (err) {
    console.error(`[sso] an identity token was refused: ${err.message}`);
    throw new HttpError(401, 'The sign-in from the identity provider did not check out.');
  }
  if (!nonce || claims.nonce !== nonce) throw new HttpError(401, 'The sign-in from the identity provider was not the one this page asked for');
  return claims;
}

/**
 * The email address the provider vouches for. Google says whether it has
 * checked it; Entra ID puts the sign-in name in preferred_username, which is
 * an address in the organisation's own domain -- accepted only there, and
 * only when that domain is one the account's administrator listed.
 */
export function vouchedEmail(claims, provider) {
  // Entra ID's email claim is a field any directory administrator can type
  // into; the sign-in name (UPN) is the account itself. So for Microsoft it
  // is the UPN, and only that.
  if (provider === 'microsoft') {
    const upn = String(claims.preferred_username ?? '').trim().toLowerCase();
    return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(upn) ? upn : '';
  }
  // Everybody else must say they have checked the address.
  const email = String(claims.email ?? '').trim().toLowerCase();
  return email && claims.email_verified === true ? email : '';
}
