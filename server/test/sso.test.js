import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import { demoPortal, SUPER, ADMIN } from './helpers/demo.js';

/**
 * Single sign-on against a stand-in identity provider.
 *
 * What has to hold: a sign-in is believed only when the provider's token is
 * signed with its published key, for this client, with the nonce this
 * server made; state and the one-time code work once; a person is matched by
 * email on the configured account only; the second factor is asked for as
 * after a password unless the administrator chose otherwise; the client
 * secret never comes back; and password sign-in is untouched.
 */

const CLIENT_ID = 'portal-client';
const CLIENT_SECRET = 'idp-client-secret-value';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const { privateKey: otherKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };

let idp;
let issuer;
const codes = new Map(); // code -> claims overrides
let lastTokenRequest = null;

function startIdp() {
  return new Promise((resolve) => {
    idp = http.createServer((req, res) => {
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.url === '/.well-known/openid-configuration') {
        return send(200, { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` });
      }
      if (req.url === '/jwks') return send(200, { keys: [jwk] });
      if (req.url === '/token' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const form = new URLSearchParams(body);
          lastTokenRequest = Object.fromEntries(form);
          const entry = codes.get(form.get('code'));
          if (!entry || form.get('client_secret') !== CLIENT_SECRET) return send(400, { error: 'invalid_grant' });
          const claims = { iss: issuer, aud: CLIENT_ID, sub: 'u-1', email: entry.email, email_verified: true, nonce: entry.nonce, ...entry.override };
          const token = jwt.sign(claims, entry.key ?? privateKey, { algorithm: 'RS256', keyid: 'k1', expiresIn: entry.expiresIn ?? 300 });
          send(200, { id_token: token, access_token: 'x', token_type: 'Bearer' });
        });
        return;
      }
      send(404, {});
    });
    idp.listen(0, '127.0.0.1', () => {
      issuer = `http://127.0.0.1:${idp.address().port}`;
      resolve();
    });
  });
}

let portal;
before(async () => {
  await startIdp();
  portal = await demoPortal({ prefix: 'sso-', env: { PUBLIC_BASE_URL: 'http://portal.test', OIDC_ALLOW_HTTP_FOR_TESTS: '1' } });
});
after(() => {
  portal?.stop();
  idp?.close();
});
const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });

/** The browser's round trip: start, the provider's answer, the callback, the exchange. */
async function signIn(email, { override = {}, key, expiresIn, tamper } = {}) {
  const start = await portal.call(`/sso/start?email=${encodeURIComponent(email)}`);
  if (!start.body.data.sso) return { sso: false };
  const url = new URL(start.body.data.url);
  const state = url.searchParams.get('state');
  const nonce = url.searchParams.get('nonce');
  const code = crypto.randomBytes(8).toString('hex');
  codes.set(code, { email: override.email ?? email, nonce: tamper === 'nonce' ? 'not-it' : nonce, override, key, expiresIn });
  const callback = async () => {
    const res = await fetch(`${portal.base}/sso/callback?code=${code}&state=${encodeURIComponent(state)}`, { redirect: 'manual' });
    return new URLSearchParams(new URL(res.headers.get('location'), 'http://x').hash.slice(1));
  };
  const back = await callback();
  if (back.get('sso_error')) return { error: back.get('sso_error'), replay: callback };
  const exchange = await portal.call('/sso/exchange', { method: 'POST', body: { code: back.get('sso') } });
  return { exchange, code: back.get('sso'), replay: callback };
}

describe('setting it up', () => {
  test('only an account administrator, and the secret never comes back', async () => {
    const body = { provider: 'oidc', issuer, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, domains: 'acme.demo.com', enabled: true };
    assert.equal((await as('admin@sunrise.demo.com', '/sso/config?tenantId=1', { method: 'PUT', body: { ...body, domains: 'sunrise.example' } })).body.data?.domains, 'sunrise.example');
    const put = await as(ADMIN, '/sso/config', { method: 'PUT', body });
    assert.equal(put.status, 200, put.text);
    assert.equal(put.body.data.has_secret, true);
    assert.ok(!put.text.includes(CLIENT_SECRET));
    const stored = portal.inDb(`return db.prepare('SELECT client_secret FROM tenant_sso WHERE tenant_id = 1').get().client_secret`);
    assert.match(stored, /^enc:v1:/);
    const log = portal.inDb(`return db.prepare("SELECT detail FROM audit_log WHERE action = 'sso.configured'").all().map(r => r.detail).join()`);
    assert.ok(!log.includes(CLIENT_SECRET));
    // Another account cannot claim the same domain.
    const clash = await as('admin@sunrise.demo.com', '/sso/config', { method: 'PUT', body: { ...body, domains: 'acme.demo.com' } });
    assert.equal(clash.status, 409);
  });
});

describe('signing in', () => {
  test('an address in no configured domain is told there is no single sign-on', async () => {
    assert.deepEqual(await signIn('someone@nowhere.example'), { sso: false });
  });

  test('the full round trip signs an existing person in, with PKCE and the client secret', async () => {
    const r = await signIn(ADMIN);
    assert.equal(r.exchange.status, 200, r.exchange.text);
    // The demo administrator has no second factor and none is required here.
    assert.ok(r.exchange.body.token);
    assert.equal(r.exchange.body.user.email, ADMIN);
    assert.ok(lastTokenRequest.code_verifier, 'no PKCE verifier was sent');
    const me = await portal.call('/auth/me', { token: r.exchange.body.token });
    assert.equal(me.status, 200);
    // State and the one-time code each work once.
    const again = await r.replay();
    assert.ok(again.get('sso_error'));
    assert.equal((await portal.call('/sso/exchange', { method: 'POST', body: { code: r.code } })).status, 401);
  });

  test('a token signed with another key, for another client, with the wrong nonce or expired is refused', async () => {
    assert.match((await signIn(ADMIN, { key: otherKey })).error, /did not check out/);
    assert.match((await signIn(ADMIN, { override: { aud: 'someone-else' } })).error, /did not check out/);
    assert.match((await signIn(ADMIN, { tamper: 'nonce' })).error, /not the one/);
    assert.match((await signIn(ADMIN, { expiresIn: -120 })).error, /did not check out/);
  });

  test('an address outside the account, or with no login there, gets nobody', async () => {
    // A person on another account with an address in this domain would be the
    // danger; the provider here vouches for an address that has no login.
    assert.match((await signIn('nobody@acme.demo.com')).error, /no portal login/);
    assert.match((await signIn(ADMIN, { override: { email: 'admin@sunrise.demo.com' } })).error, /did not give an email address/);
    assert.match((await signIn(ADMIN, { override: { email_verified: false, email: ADMIN } })).error, /did not give an email address/);
  });

  test('the second factor is asked for as after a password, unless the administrator chose otherwise', async () => {
    portal.inDb(`db.prepare("UPDATE users SET mfa_enabled = 1, mfa_secret = 'JBSWY3DPEHPK3PXP' WHERE email = '${ADMIN}'").run(); return 1`);
    const held = await signIn(ADMIN);
    assert.equal(held.exchange.body.mfa, 'required');
    const config = { provider: 'oidc', issuer, client_id: CLIENT_ID, domains: 'acme.demo.com', enabled: true, skip_mfa: true };
    const token = (await portal.call('/auth/login', { method: 'POST', body: { email: 'admin@sunrise.demo.com', password: 'demo1234' } })).body.token;
    assert.ok(token);
    // Set by Acme's own administrator: a super admin's session does it here.
    assert.equal((await as(SUPER, '/sso/config?tenantId=1', { method: 'PUT', body: config })).status, 200);
    const skipped = await signIn(ADMIN);
    assert.ok(skipped.exchange.body.token);
    assert.equal(skipped.exchange.body.mfa, undefined);
    portal.inDb(`db.prepare("UPDATE users SET mfa_enabled = 0, mfa_secret = '' WHERE email = '${ADMIN}'").run(); return 1`);
  });

  test('password sign-in is untouched for an account with single sign-on', async () => {
    const res = await portal.call('/auth/login', { method: 'POST', body: { email: ADMIN, password: 'demo1234' } });
    assert.equal(res.status, 200);
    assert.ok(res.body.token);
  });

  test('a plain user cannot read or change the set-up', async () => {
    portal.inDb(`const b = (await import('bcryptjs')).default;
      db.prepare("INSERT INTO users (email, name, password_hash, role, tenant_id, reseller_id) VALUES ('plain.sso@acme.demo.com', 'Plain', ?, 'customer_user', 1, 1)").run(b.hashSync('demo1234', 4)); return 1;`);
    assert.equal((await as('plain.sso@acme.demo.com', '/sso/config')).status, 403);
  });
});
