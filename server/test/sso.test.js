import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { demoPortal, SUPER, ADMIN } from './helpers/demo.js';
import { allMail } from './helpers/mail.js';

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
// What the portal emails, as files: nothing leaves this machine.
const outbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sso-outbox-'));
before(async () => {
  await startIdp();
  portal = await demoPortal({ prefix: 'sso-', env: { PUBLIC_BASE_URL: 'http://portal.test', OIDC_ALLOW_HTTP_FOR_TESTS: '1', MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox } });
});
after(() => {
  portal?.stop();
  idp?.close();
  fs.rmSync(outbox, { recursive: true, force: true });
});
const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });

/** The browser's round trip: start, the provider's answer, the callback, the exchange. */
async function signIn(email, { override = {}, key, expiresIn, tamper, browser } = {}) {
  const start = await portal.call(`/sso/start?email=${encodeURIComponent(email)}`);
  if (!start.body.data.sso) return { sso: false };
  // The cookie the starting browser was given; `browser` stands in for a different one.
  const cookie = browser ?? String(start.headers.get('set-cookie') ?? '').split(';')[0];
  assert.match(String(start.headers.get('set-cookie')), /HttpOnly/i);
  const url = new URL(start.body.data.url);
  const state = url.searchParams.get('state');
  const nonce = url.searchParams.get('nonce');
  const code = crypto.randomBytes(8).toString('hex');
  codes.set(code, { email: override.email ?? email, nonce: tamper === 'nonce' ? 'not-it' : nonce, override, key, expiresIn });
  const callback = async () => {
    const res = await fetch(`${portal.base}/sso/callback?code=${code}&state=${encodeURIComponent(state)}`, { redirect: 'manual', headers: { cookie } });
    return new URLSearchParams(new URL(res.headers.get('location'), 'http://x').hash.slice(1));
  };
  const back = await callback();
  if (back.get('sso_error')) return { error: back.get('sso_error'), replay: callback };
  const exchange = await portal.call('/sso/exchange', { method: 'POST', body: { code: back.get('sso') }, headers: { cookie } });
  return { exchange, code: back.get('sso'), cookie, replay: callback };
}

describe('the provider address', () => {
  test('a provider on this machine or a private network is never fetched on a live server', async () => {
    const saved = process.env.OIDC_ALLOW_HTTP_FOR_TESTS;
    delete process.env.OIDC_ALLOW_HTTP_FOR_TESTS;
    try {
      const { discover, issuerFor } = await import('../src/lib/oidc.js');
      assert.throws(() => issuerFor({ provider: 'oidc', issuer: 'http://idp.example' }), /Validation/);
      for (const url of ['https://127.0.0.1', 'https://10.1.2.3', 'https://169.254.169.254', 'https://[::1]', 'https://localhost']) {
        await assert.rejects(discover(url), (err) => err.status === 422, url);
      }
    } finally {
      if (saved !== undefined) process.env.OIDC_ALLOW_HTTP_FOR_TESTS = saved;
    }
  });
});

describe('setting it up', () => {
  test('only an account administrator, and the secret never comes back', async () => {
    const body = { provider: 'oidc', issuer, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, domains: 'acme.demo.com', enabled: true };
    // A customer's own administrator works on their own account whatever the link says.
    const own = await as('admin@sunrise.demo.com', '/sso/config?tenantId=1', { method: 'PUT', body: { ...body, domains: 'sunrise.demo.com' } });
    assert.equal(own.body.data?.domains, 'sunrise.demo.com', own.text);
    const put = await as(ADMIN, '/sso/config', { method: 'PUT', body });
    assert.equal(put.status, 200, put.text);
    assert.equal(put.body.data.has_secret, true);
    assert.ok(!put.text.includes(CLIENT_SECRET));
    const stored = portal.inDb(`return db.prepare('SELECT client_secret FROM tenant_sso WHERE tenant_id = 1').get().client_secret`);
    assert.match(stored, /^enc:v1:/);
    const log = portal.inDb(`return db.prepare("SELECT detail FROM audit_log WHERE action = 'sso.configured'").all().map(r => r.detail).join()`);
    assert.ok(!log.includes(CLIENT_SECRET));
    // Another account cannot claim the same domain, a public mailbox domain,
    // or a domain none of its own logins use.
    for (const domains of ['acme.demo.com', 'gmail.com', 'some-other-company.example', 'sunrise.demo.com, acme.demo.com']) {
      const clash = await as('admin@sunrise.demo.com', '/sso/config', { method: 'PUT', body: { ...body, domains } });
      assert.equal(clash.status, 422, `${domains}: ${clash.text}`);
    }
    assert.equal(portal.inDb(`return db.prepare('SELECT domains FROM tenant_sso WHERE tenant_id = 2').get().domains`), 'sunrise.demo.com');
  });

  test('an unchecked self-service sign-up cannot set it up', async () => {
    portal.inDb(`db.prepare("UPDATE tenants SET calling_restricted = 1, restricted_by = 'signup' WHERE id = 2").run(); return 1`);
    const body = { provider: 'oidc', issuer, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, domains: 'sunrise.demo.com', enabled: true };
    assert.equal((await as('admin@sunrise.demo.com', '/sso/config', { method: 'PUT', body })).status, 403);
    portal.inDb(`db.prepare("UPDATE tenants SET calling_restricted = 0, restricted_by = '' WHERE id = 2").run(); return 1`);
  });
});

describe('signing in', () => {
  test('an address in no configured domain is told there is no single sign-on', async () => {
    assert.deepEqual(await signIn('someone@nowhere.example'), { sso: false });
    // A LIKE wildcard is just a character.
    assert.deepEqual(await signIn('x@%'), { sso: false });
    assert.deepEqual(await signIn('x@acme.demo.co_'), { sso: false });
  });

  test('only the browser that started a sign-in can finish it', async () => {
    const elsewhere = await signIn(ADMIN, { browser: 'sso_bind=someone-elses-browser-cookie-value' });
    assert.equal(elsewhere.error, 'other_browser');
    const none = await signIn(ADMIN, { browser: '' });
    assert.equal(none.error, 'other_browser');
    // A finished callback's code is no use in a browser without the cookie.
    const r = await signIn(ADMIN);
    assert.equal(r.exchange.status, 200);
    const start = await portal.call(`/sso/start?email=${encodeURIComponent(ADMIN)}`);
    const url = new URL(start.body.data.url);
    const code = crypto.randomBytes(8).toString('hex');
    codes.set(code, { email: ADMIN, nonce: url.searchParams.get('nonce'), override: {} });
    const cookie = String(start.headers.get('set-cookie')).split(';')[0];
    const res = await fetch(`${portal.base}/sso/callback?code=${code}&state=${encodeURIComponent(url.searchParams.get('state'))}`, { redirect: 'manual', headers: { cookie } });
    const handed = new URLSearchParams(new URL(res.headers.get('location'), 'http://x').hash.slice(1)).get('sso');
    assert.ok(handed);
    assert.equal((await portal.call('/sso/exchange', { method: 'POST', body: { code: handed } })).status, 401);
  });

  test('anything else in the error is replaced by a fixed word', async () => {
    const start = await portal.call(`/sso/start?email=${encodeURIComponent(ADMIN)}`);
    const state = new URL(start.body.data.url).searchParams.get('state');
    const res = await fetch(`${portal.base}/sso/callback?state=${encodeURIComponent(state)}&error=x&error_description=${encodeURIComponent('Call 555-0100 now')}`, { redirect: 'manual' });
    const location = res.headers.get('location');
    assert.ok(!location.includes('555'), location);
    assert.equal(new URLSearchParams(new URL(location, 'http://x').hash.slice(1)).get('sso_error'), 'refused');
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
    assert.equal(again.get('sso_error'), 'expired');
    assert.equal((await portal.call('/sso/exchange', { method: 'POST', body: { code: r.code } })).status, 401);
  });

  test('a token signed with another key, for another client, with the wrong nonce or expired is refused', async () => {
    assert.equal((await signIn(ADMIN, { key: otherKey })).error, 'refused');
    assert.equal((await signIn(ADMIN, { override: { aud: 'someone-else' } })).error, 'refused');
    assert.equal((await signIn(ADMIN, { tamper: 'nonce' })).error, 'refused');
    assert.equal((await signIn(ADMIN, { expiresIn: -120 })).error, 'refused');
  });

  test('an address outside the account, or with no login there, gets nobody', async () => {
    // A person on another account with an address in this domain would be the
    // danger; the provider here vouches for an address that has no login.
    assert.equal((await signIn('nobody@acme.demo.com')).error, 'no_login');
    assert.equal((await signIn(ADMIN, { override: { email: 'admin@sunrise.demo.com' } })).error, 'no_email');
    // A general provider must say plainly that it checked the address.
    assert.equal((await signIn(ADMIN, { override: { email_verified: false, email: ADMIN } })).error, 'no_email');
    assert.equal((await signIn(ADMIN, { override: { email_verified: 'true', email: ADMIN } })).error, 'no_email');
  });

  test('the second factor is asked for as after a password; skipping it is limited', async () => {
    portal.inDb(`db.prepare("UPDATE users SET mfa_enabled = 1, mfa_secret = 'JBSWY3DPEHPK3PXP' WHERE email = '${ADMIN}'").run(); return 1`);
    const held = await signIn(ADMIN);
    assert.equal(held.exchange.body.mfa, 'required');
    // A general provider is the account's own, so "rely on the provider's
    // second step" is not honoured for it.
    const config = { provider: 'oidc', issuer, client_id: CLIENT_ID, domains: 'acme.demo.com', enabled: true, skip_mfa: true };
    assert.equal((await as(SUPER, '/sso/config?tenantId=1', { method: 'PUT', body: config })).status, 200);
    assert.equal((await signIn(ADMIN)).exchange.body.mfa, 'required');
    portal.inDb(`db.prepare("UPDATE users SET mfa_enabled = 0, mfa_secret = '' WHERE email = '${ADMIN}'").run(); return 1`);
    assert.equal((await as(SUPER, '/sso/config?tenantId=1', { method: 'PUT', body: { ...config, skip_mfa: false } })).status, 200);
  });

  test('password sign-in is untouched for an account with single sign-on', async () => {
    const res = await portal.call('/auth/login', { method: 'POST', body: { email: ADMIN, password: 'demo1234' } });
    assert.equal(res.status, 200);
    assert.ok(res.body.token);
  });

  test('somebody who only has a phone is refused, unless they have a web page of their own', async () => {
    const PHONE = 'user@acme.demo.com';
    const refused = await signIn(PHONE);
    assert.equal(refused.exchange.status, 403);
    assert.match(refused.exchange.body.error, /phone account/);
    const id = portal.inDb(`return db.prepare("SELECT id FROM users WHERE email = '${PHONE}'").get().id`);
    assert.equal((await as(ADMIN, `/users/personal-portal/${id}`, { method: 'PUT', body: { setting: 'on' } })).status, 200);
    const { exchange } = await signIn(PHONE);
    assert.equal(exchange.status, 200, exchange.text);
    // Their company vouched for them: nobody asks for a password they did not use.
    assert.ok(!('password_due' in exchange.body.user));
    assert.equal((await portal.call('/my', { token: exchange.body.token })).status, 200);
    assert.equal((await portal.call('/users', { token: exchange.body.token })).status, 403);
    await as(ADMIN, `/users/personal-portal/${id}`, { method: 'PUT', body: { setting: 'account' } });
  });

  test('a plain user cannot read or change the set-up', async () => {
    portal.inDb(`const b = (await import('bcryptjs')).default;
      db.prepare("INSERT INTO users (email, name, password_hash, role, tenant_id, reseller_id) VALUES ('plain.sso@acme.demo.com', 'Plain', ?, 'customer_user', 1, 1)").run(b.hashSync('demo1234', 4)); return 1;`);
    assert.equal((await as('plain.sso@acme.demo.com', '/sso/config')).status, 403);
  });
});

describe('telling the account', () => {
  // Whoever can set it up can point it at a provider of their own and sign in
  // through it as anybody on the account, so the account is told when that is
  // somebody other than its own administrators.
  const mail = () => allMail(outbox).map((m) => ({ to: String(m.headers.to), subject: String(m.subject ?? m.headers.subject), text: String(m.text ?? '') }));
  const ssoMail = () => mail().filter((m) => /single sign-on/i.test(m.subject));
  const settle = async (n) => {
    for (let i = 0; i < 50 && ssoMail().length < n; i += 1) await new Promise((r) => setTimeout(r, 100));
    // And a little longer, for one that should not come.
    await new Promise((r) => setTimeout(r, 300));
    return ssoMail();
  };
  const logOf = (action) => portal.inDb(`return db.prepare("SELECT actor_email, detail FROM audit_log WHERE action = '${action}' ORDER BY id DESC LIMIT 1").get()`);
  const host = () => new URL(issuer).host;
  let admins;
  let reseller;
  let config;
  before(() => {
    admins = portal.inDb(`return db.prepare("SELECT email FROM users WHERE tenant_id = 1 AND role = 'customer_admin' AND status = 'active' ORDER BY id").all().map((r) => r.email)`);
    reseller = portal.inDb(`return db.prepare("SELECT email, name FROM staff WHERE role = 'reseller_admin' AND reseller_id = (SELECT reseller_id FROM tenants WHERE id = 1)").get()`);
    config = { provider: 'oidc', issuer, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, domains: 'acme.demo.com', enabled: true };
    assert.ok(admins.length >= 1 && reseller, 'the demo account has administrators and a reseller');
  });

  test('its only administrator sets it up: there is nobody else to email, and the log has the provider', async () => {
    const before = ssoMail().length;
    assert.equal((await as(ADMIN, '/sso/config', { method: 'DELETE' })).status, 200);
    assert.equal((await as(ADMIN, '/sso/config', { method: 'PUT', body: config })).status, 200);
    assert.equal((await settle(before + 1)).length, before);
    const log = logOf('sso.configured');
    assert.equal(log.actor_email, ADMIN);
    assert.equal(JSON.parse(log.detail).issuer_host, host());
    assert.equal(JSON.parse(log.detail).administrators_emailed, 0);
    assert.ok(!('by_outside_the_account' in JSON.parse(log.detail)));
  });

  test('its reseller changes it: every administrator is emailed who, in which role, the provider, and how to switch it off', async () => {
    const before = ssoMail().length;
    const res = await as(reseller.email, '/sso/config?tenantId=1', { method: 'PUT', body: { ...config, client_id: 'their-own-client' } });
    assert.equal(res.status, 200, res.text);
    const sent = (await settle(before + admins.length)).slice(before);
    assert.deepEqual(sent.map((m) => m.to).sort(), [...admins].sort());
    for (const m of sent) {
      assert.match(m.subject, /Single sign-on for your account was changed/);
      assert.ok(m.text.includes(reseller.email), 'who it was');
      assert.ok(m.text.includes(reseller.name), 'by name');
      assert.match(m.text, /an administrator at your provider/);
      assert.ok(m.text.includes(host()), 'the provider it trusts');
      assert.match(m.text, /switch it off now: open Settings, then Account, then Single sign-on \(http:\/\/portal\.test\/settings\?tab=account\)/);
      assert.match(m.text, /voicemail, recordings and team chat/);
      assert.ok(!m.text.includes(CLIENT_SECRET) && !m.text.includes('their-own-client'), 'nothing that opens it');
    }
    const detail = JSON.parse(logOf('sso.configured').detail);
    assert.equal(detail.issuer_host, host());
    assert.equal(detail.administrators_emailed, admins.length);
    assert.equal(detail.by_outside_the_account, true);
  });

  test('saved again as it was, by the reseller: no second email, still in the log', async () => {
    const before = ssoMail().length;
    const count = portal.inDb(`return db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'sso.configured'").get().n`);
    assert.equal((await as(reseller.email, '/sso/config?tenantId=1', { method: 'PUT', body: { ...config, client_secret: undefined, client_id: 'their-own-client' } })).status, 200);
    assert.equal((await settle(before + 1)).length, before);
    assert.equal(portal.inDb(`return db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'sso.configured'").get().n`), count + 1);
  });

  test('the platform switches it off, and then removes it: the administrators are told each time', async () => {
    let before = ssoMail().length;
    assert.equal((await as(SUPER, '/sso/config?tenantId=1', { method: 'PUT', body: { ...config, enabled: false } })).status, 200);
    let sent = (await settle(before + admins.length)).slice(before);
    assert.equal(sent.length, admins.length);
    assert.match(sent[0].subject, /was switched off/);
    assert.match(sent[0].text, /a full administrator of the platform/);
    assert.ok(sent[0].text.includes(SUPER));
    assert.match(sent[0].text, /Not offered/);

    // Set up again by the platform, which is a new way in.
    before = ssoMail().length;
    assert.equal((await as(SUPER, '/sso/config?tenantId=1', { method: 'PUT', body: config })).status, 200);
    sent = (await settle(before + admins.length)).slice(before);
    assert.match(sent[0].subject, /was set up/);

    before = ssoMail().length;
    assert.equal((await as(SUPER, '/sso/config?tenantId=1', { method: 'DELETE' })).status, 200);
    sent = (await settle(before + admins.length)).slice(before);
    assert.equal(sent.length, admins.length);
    assert.match(sent[0].subject, /was switched off/);
    assert.ok(sent[0].text.includes(host()));
    const detail = JSON.parse(logOf('sso.removed').detail);
    assert.equal(detail.issuer_host, host());
    assert.equal(detail.administrators_emailed, admins.length);

    // Removing what is not there tells nobody.
    before = ssoMail().length;
    assert.equal((await as(SUPER, '/sso/config?tenantId=1', { method: 'DELETE' })).status, 200);
    assert.equal((await settle(before + 1)).length, before);
    // And sign-in with it works as before, once its administrator has it back.
    assert.equal((await as(ADMIN, '/sso/config', { method: 'PUT', body: config })).status, 200);
    assert.equal((await signIn(ADMIN)).exchange.status, 200);
  });

  // A reseller or the platform can make an administrator's login on the
  // account, with a password of its own choosing, and change it from there:
  // that is told to the others as any change is.
  const GHOST = 'ghost@elsewhere-owned.example';
  const GHOST_PASSWORD = `Gh0st-${crypto.randomBytes(9).toString('hex')}`;
  const adminMail = () => mail().filter((m) => /administrator access/.test(m.subject));
  const signInAs = async (email, password) => {
    const res = await portal.call('/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(res.status, 200, res.text);
    return res.body.token;
  };

  test('an administrator the reseller made for itself is no way round it: the others are told of both', async () => {
    let before = adminMail().length;
    const made = await as(reseller.email, '/users', { method: 'POST', body: { email: GHOST, name: 'Ghost Admin', password: GHOST_PASSWORD, role: 'customer_admin', tenant_id: 1 } });
    assert.equal(made.status, 201, made.text);
    for (let i = 0; i < 50 && adminMail().length < before + admins.length; i += 1) await new Promise((r) => setTimeout(r, 100));
    const told = adminMail().slice(before);
    assert.deepEqual(told.map((m) => m.to).sort(), [...admins].sort(), 'not to the address the reseller typed');
    assert.ok(told[0].text.includes(reseller.email) && told[0].text.includes(GHOST));

    before = ssoMail().length;
    const token = await signInAs(GHOST, GHOST_PASSWORD);
    const res = await portal.call('/sso/config', { method: 'PUT', token, body: { ...config, client_id: 'the-ghosts-own' } });
    assert.equal(res.status, 200, res.text);
    const sent = (await settle(before + admins.length)).slice(before);
    assert.deepEqual(sent.map((m) => m.to).sort(), [...admins].sort());
    assert.ok(sent[0].text.includes(GHOST), 'who it was');
    assert.match(sent[0].text, /Ghost Admin \(ghost@elsewhere-owned\.example\), an administrator of this account/);
    const detail = JSON.parse(logOf('sso.configured').detail);
    assert.equal(detail.administrators_emailed, admins.length);
    assert.ok(!('by_outside_the_account' in detail));
  });

  test('nor is a plain login it makes an administrator: the others are told of both, and the one who did it is not', async () => {
    const PLAIN = 'plain.sso@acme.demo.com';
    const id = portal.inDb(`return db.prepare("SELECT id FROM users WHERE email = '${PLAIN}'").get().id`);
    let before = adminMail().length;
    const res = await as(reseller.email, `/users/${id}`, { method: 'PATCH', body: { role: 'customer_admin' } });
    assert.equal(res.status, 200, res.text);
    const everyone = [...admins, GHOST];
    for (let i = 0; i < 50 && adminMail().length < before + everyone.length; i += 1) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(adminMail().slice(before).map((m) => m.to).sort(), everyone.sort());
    assert.match(adminMail().at(-1).text, /An existing login made an administrator/);

    before = ssoMail().length;
    const token = await signInAs(PLAIN, 'demo1234');
    assert.equal((await portal.call('/sso/config', { method: 'PUT', token, body: { ...config, client_id: 'the-plain-ones' } })).status, 200);
    const sent = (await settle(before + everyone.length)).slice(before);
    assert.deepEqual(sent.map((m) => m.to).sort(), everyone.sort());
  });

  test('the email says whether the second step is left to the provider, and its labels stand apart from their values', async () => {
    const now = portal.inDb(`return db.prepare("SELECT count(*) AS n FROM users WHERE tenant_id = 1 AND role = 'customer_admin' AND status = 'active'").get().n`);
    /** One change by the reseller, once every administrator has been told of it: what the account's first administrator was sent. */
    const change = async (method, body) => {
      const before = ssoMail().length;
      const res = await as(reseller.email, '/sso/config?tenantId=1', { method, body });
      assert.equal(res.status, 200, res.text);
      const sent = (await settle(before + now)).slice(before);
      assert.equal(sent.length, now);
      return sent.find((m) => m.to === ADMIN);
    };
    // A general provider never has it left to it, whatever is ticked.
    let sent = await change('PUT', { ...config, client_id: 'ticked', skip_mfa: true });
    assert.match(sent.text, /Second step: +Asked here as usual/);
    assert.match(sent.text, /still asked for its code/);
    assert.match(sent.text, /Signs in through: +\S/);
    assert.match(sent.text, /On the sign-in page: +Offered/);

    // Microsoft, with its own second step relied on: saved switched off, so
    // that nothing is fetched from Microsoft.
    const microsoft = { provider: 'microsoft', directory: '0f0e0d0c-0b0a-4909-8807-060504030201', client_id: 'ms-client', client_secret: 'x', domains: 'acme.demo.com', enabled: false, skip_mfa: true };
    await change('DELETE');
    sent = await change('PUT', microsoft);
    assert.match(sent.text, /Second step: +Left to the identity provider/);
    assert.match(sent.text, /includes the people who have an authenticator here/);
    assert.match(sent.text, /login\.microsoftonline\.com/);
    // A change of that alone says what it means.
    sent = await change('PUT', { ...microsoft, skip_mfa: false });
    assert.match(sent.subject, /was changed/);
    assert.match(sent.text, /Second step: +Asked here as usual/);
  });

  test('the notice is one of the samples the operator can see', async () => {
    const samples = await import('../src/services/email-samples.js');
    const { text, subject } = samples.renderSample('notice-sso');
    assert.match(subject, /Single sign-on was set up/);
    assert.match(text, /login\.microsoftonline\.com/);
    assert.match(text, /Jamie Chen/);
  });
});
