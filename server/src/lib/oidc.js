import crypto from 'node:crypto';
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
  const scheme = process.env.OIDC_ALLOW_HTTP_FOR_TESTS ? /^https?:\/\/[^\s/]+/ : /^https:\/\/[^\s/]+/;
  if (!scheme.test(url)) {
    throw new HttpError(422, 'Validation failed', { issuer: 'The issuer URL, starting https://' });
  }
  return url;
}

const cache = new Map();
const TTL = 60 * 60_000;

async function getJson(url, what) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  } catch (err) {
    throw new HttpError(502, `Could not reach the identity provider for its ${what}: ${err.message}`);
  }
  if (!res.ok) throw new HttpError(502, `The identity provider answered ${res.status} for its ${what}`);
  return res.json();
}

/** The provider's endpoints, from its discovery document. */
export async function discover(issuer) {
  const hit = cache.get(`d:${issuer}`);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  const doc = await getJson(`${issuer}/.well-known/openid-configuration`, 'settings');
  if (doc.issuer !== issuer) {
    throw new HttpError(502, `The identity provider says its issuer is "${String(doc.issuer).slice(0, 120)}", not ${issuer}`);
  }
  for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
    if (!/^https:\/\//.test(String(doc[k] ?? '')) && !process.env.OIDC_ALLOW_HTTP_FOR_TESTS) {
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
  let res;
  try {
    res = await fetch(doc.token_endpoint, {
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
    throw new HttpError(502, `Could not reach the identity provider to finish signing in: ${err.message}`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.id_token) {
    throw new HttpError(401, `The identity provider refused the sign-in${body.error ? ` (${String(body.error).slice(0, 80)})` : ''}`);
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
    throw new HttpError(401, `The sign-in from the identity provider did not check out: ${err.message}`);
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
  const email = String(claims.email ?? '').trim().toLowerCase();
  if (email && claims.email_verified !== false) return email;
  if (provider === 'microsoft') {
    const upn = String(claims.preferred_username ?? '').trim().toLowerCase();
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(upn)) return upn;
  }
  return '';
}
