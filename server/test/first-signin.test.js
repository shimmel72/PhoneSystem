import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import os from 'node:os';
import path from 'node:path';
import { demoPortal, ADMIN, SUPER, USER } from './helpers/demo.js';
import { allMail } from './helpers/mail.js';
import { assertionXml, encode, makeIdentity, readRequest, responseXml, signRoot } from './helpers/saml-idp.js';

/**
 * A login made at somebody's first single sign-on, through the real routes,
 * with a stand-in SAML provider and a stand-in OpenID provider.
 *
 * What has to hold: nothing is made unless the account's own administrator
 * switched it on; what is made is an ordinary person's phone login -- no line,
 * no number, no plan, no charge, never an administrator; never for an address
 * used anywhere else, one the staff directory knows or knew, on an account
 * that is closed or not checked, or past the day's limit; an existing login,
 * disabled, stays disabled; the person who is refused hears only that there
 * is no login for them; and the administrators get a list once a day.
 */

const outbox = fs.mkdtempSync(path.join(os.tmpdir(), 'first-signin-outbox-'));
const keys = fs.mkdtempSync(path.join(os.tmpdir(), 'first-signin-keys-'));
process.env.MAIL_DRIVER = 'file';
process.env.MAIL_OUTBOX = outbox;

const IDP = 'https://sts.acme-idp.example/first';
const SSO_URL = 'https://login.acme-idp.example/saml2';
const idp = makeIdentity(keys, 'first-idp');
const RESELLER = 'admin@northwind.demo.com';

// ------------------------------------------------- an OpenID stand-in ---
const CLIENT_ID = 'portal-client';
const CLIENT_SECRET = 'idp-client-secret-value';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
const codes = new Map();
let oidc;
let issuer;
function startOidc() {
  return new Promise((resolve) => {
    oidc = http.createServer((req, res) => {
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
          const entry = codes.get(new URLSearchParams(body).get('code'));
          if (!entry) return send(400, { error: 'invalid_grant' });
          const token = jwt.sign({ iss: issuer, aud: CLIENT_ID, sub: entry.email, email: entry.email, email_verified: true, nonce: entry.nonce }, privateKey, { algorithm: 'RS256', keyid: 'k1', expiresIn: 300 });
          send(200, { id_token: token, access_token: 'x', token_type: 'Bearer' });
        });
        return;
      }
      send(404, {});
    });
    oidc.listen(0, '127.0.0.1', () => {
      issuer = `http://127.0.0.1:${oidc.address().port}`;
      resolve();
    });
  });
}

let portal;
before(async () => {
  await startOidc();
  portal = await demoPortal({ prefix: 'first-signin-', env: { PUBLIC_BASE_URL: 'http://portal.test', OIDC_ALLOW_HTTP_FOR_TESTS: '1' } });
});
after(() => {
  portal?.stop();
  oidc?.close();
  fs.rmSync(outbox, { recursive: true, force: true });
  fs.rmSync(keys, { recursive: true, force: true });
});

const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });
const pathOf = (url) => new URL(url).pathname.replace(/^\/api/, '');
const SAML = { provider: 'saml', domains: 'acme.demo.com', idp_entity_id: IDP, idp_sso_url: SSO_URL, idp_cert: idp.cert, enabled: true };
let acme;

/** The whole round trip through SAML: start, the provider's signed answer, the ACS. Answers what the sign-in page is sent. */
async function samlSignIn(email) {
  const start = await portal.call(`/sso/start?email=${encodeURIComponent(email)}`);
  assert.equal(start.status, 200, start.text);
  const cookie = String(start.headers.get('set-cookie') ?? '').split(';')[0];
  const req = readRequest(start.body.data.url);
  const inner = signRoot(assertionXml({ email, issuer: IDP, acs: acme.acs_url, audience: acme.entity_id, inResponseTo: req.id }), idp);
  const xml = responseXml({ inner, issuer: IDP, acs: acme.acs_url, inResponseTo: req.id });
  const res = await fetch(`${portal.base}${pathOf(acme.acs_url)}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ SAMLResponse: encode(xml), RelayState: req.relayState }).toString(),
  });
  const hash = new URLSearchParams(new URL(res.headers.get('location') ?? '/', 'http://x').hash.slice(1));
  return { hash, cookie, error: hash.get('sso_error'), phone: hash.get('sso_phone'), code: hash.get('sso') };
}

/** The same through OpenID Connect. */
async function oidcSignIn(email) {
  const start = await portal.call(`/sso/start?email=${encodeURIComponent(email)}`);
  const cookie = String(start.headers.get('set-cookie') ?? '').split(';')[0];
  const url = new URL(start.body.data.url);
  const code = crypto.randomBytes(8).toString('hex');
  codes.set(code, { email, nonce: url.searchParams.get('nonce') });
  const res = await fetch(`${portal.base}/sso/callback?code=${code}&state=${encodeURIComponent(url.searchParams.get('state'))}`, { redirect: 'manual', headers: { cookie } });
  const hash = new URLSearchParams(new URL(res.headers.get('location'), 'http://x').hash.slice(1));
  return { hash, cookie, error: hash.get('sso_error'), phone: hash.get('sso_phone'), code: hash.get('sso') };
}

const userRow = (email) => portal.inDb(`return db.prepare("SELECT * FROM users WHERE lower(email) = lower(?)").get(${JSON.stringify(email)}) ?? null`);
const lastAudit = (action) => portal.inDb(`return db.prepare("SELECT * FROM audit_log WHERE action = ? ORDER BY id DESC LIMIT 1").get(${JSON.stringify(action)}) ?? null`);
const setting = (body, who = ADMIN, query = '') => as(who, `/sso/config${query}`, { method: 'PUT', body: { ...SAML, idp_cert: undefined, ...body } });

describe('switched off', () => {
  test('off by default: an address with no login gets no login, as before', async () => {
    const saved = await as(ADMIN, '/sso/config', { method: 'PUT', body: SAML });
    assert.equal(saved.status, 200, saved.text);
    acme = saved.body.data.saml;
    assert.equal(saved.body.data.create_people, false);
    assert.equal(saved.body.data.create_limit, 25);
    const r = await samlSignIn('newcomer@acme.demo.com');
    assert.equal(r.error, 'no_login');
    assert.equal(userRow('newcomer@acme.demo.com'), null);
    // The log says nothing was refused for a reason: it was never asked.
    assert.ok(!/not_created/.test(lastAudit('auth.sso_no_login').detail));
  });
});

describe('who may switch it on', () => {
  test('neither the reseller nor the platform may switch it on or raise the limit; the account\'s administrator may', async () => {
    const reseller = await setting({ create_people: true }, RESELLER, '?tenantId=1');
    assert.equal(reseller.status, 403, reseller.text);
    assert.match(reseller.body.error, /own administrator/);
    const platform = await setting({ create_people: true }, SUPER, '?tenantId=1');
    assert.equal(platform.status, 403, platform.text);
    assert.equal((await as(ADMIN, '/sso/config')).body.data.create_people, false);
    for (const bad of [0, 501, 2.5]) {
      assert.equal((await setting({ create_people: true, create_limit: bad })).status, 422, `limit ${bad}`);
    }

    // A second administrator, who is told of the change.
    portal.inDb(`db.prepare("INSERT INTO users (email, name, password_hash, role, tenant_id, status) VALUES ('deputy@acme.demo.com', 'Deputy', 'x', 'customer_admin', 1, 'active')").run(); return 1`);
    const before = allMail(outbox).length;
    const on = await setting({ create_people: true, create_limit: 3 });
    assert.equal(on.status, 200, on.text);
    assert.equal(on.body.data.create_people, true);
    assert.equal(on.body.data.create_limit, 3);
    // Leaving the fields out keeps them as they are (an older client's PUT).
    const kept = await as(ADMIN, '/sso/config', { method: 'PUT', body: { ...SAML, idp_cert: undefined } });
    assert.equal(kept.body.data.create_people, true);
    assert.equal(kept.body.data.create_limit, 3);
    // The change notice says so, to the other administrators.
    // Sent after the answer: waited for, a little.
    let told = [];
    for (let i = 0; i < 30 && !told.length; i++) {
      await new Promise((r) => setTimeout(r, 100));
      told = allMail(outbox).slice(before).filter((m) => /single sign-on/i.test(String(m.subject)));
    }
    assert.ok(told.some((m) => m.headers.to?.includes('deputy@acme.demo.com')), 'the other administrator is told');
    for (const m of told) assert.match(String(m.text), /at most 3 a day/);
    assert.equal(lastAudit('sso.configured').actor_email, ADMIN);
    // Raising the limit is the account's too; lowering or switching off is anybody's who may change the set-up.
    assert.equal((await setting({ create_people: true, create_limit: 10 }, SUPER, '?tenantId=1')).status, 403);
    const lower = await setting({ create_people: true, create_limit: 2 }, SUPER, '?tenantId=1');
    assert.equal(lower.status, 200, lower.text);
    assert.equal(lower.body.data.create_limit, 2);
    assert.equal((await setting({ create_people: true, create_limit: 3 })).status, 200);
  });
});

describe('switched on', () => {
  let made;
  test('a new address in the account\'s domains gets an ordinary phone login: no line, no number, no plan, no charge, never an administrator', async () => {
    const counts = () => portal.inDb(`return {
      extensions: db.prepare('SELECT count(*) AS n FROM extensions').get().n,
      dids: db.prepare('SELECT count(*) AS n FROM dids').get().n,
      devices: db.prepare('SELECT count(*) AS n FROM devices').get().n,
      invoice_items: db.prepare('SELECT count(*) AS n FROM invoice_items').get().n,
      admins: db.prepare("SELECT count(*) AS n FROM users WHERE role != 'customer_user'").get().n,
      planned: db.prepare('SELECT count(*) AS n FROM users WHERE plan_id IS NOT NULL').get().n,
      audit_billing: db.prepare("SELECT count(*) AS n FROM audit_log WHERE action LIKE 'billing.%' OR action LIKE 'invoice%' OR action LIKE 'charge%'").get().n,
    }`);
    const was = counts();
    const r = await samlSignIn('Newcomer@acme.demo.com');
    assert.equal(r.error, null, r.hash.toString());
    // No portal of their own on this account: a set-password link for the app instead.
    assert.ok(r.phone, r.hash.toString());
    assert.equal(r.code, null);
    made = userRow('newcomer@acme.demo.com');
    assert.ok(made);
    assert.equal(made.email, 'newcomer@acme.demo.com');
    assert.equal(made.tenant_id, 1);
    assert.equal(made.role, 'customer_user');
    assert.equal(made.account_kind, 'phone');
    assert.equal(made.plan_id, null);
    assert.equal(made.status, 'active');
    assert.equal(made.can_price, 0);
    assert.equal(made.welcome_status, 'skipped');
    assert.deepEqual(counts(), was, 'no line, number, plan, charge or administrator');
    assert.ok(portal.inDb(`return db.prepare('SELECT 1 FROM endpoint_users WHERE user_id = ${made.id} AND tenant_id = 1').get() ?? null`));
    assert.equal(lastAudit('auth.sso_person_created').entity_id, String(made.id));
    // No welcome email to an address nobody here typed.
    assert.ok(!allMail(outbox).some((m) => String(m.headers.to).includes('newcomer@')));

    // The code is for the link, not a session: /exchange does not take it.
    assert.equal((await portal.call('/sso/exchange', { method: 'POST', body: { code: r.phone }, headers: { cookie: r.cookie } })).status, 401);
  });

  test('the set-password link: in the browser that signed in, once, within the minute, until a password is chosen', async () => {
    let r = await samlSignIn('newcomer@acme.demo.com');
    assert.ok(r.phone, r.hash.toString());
    assert.equal((await portal.call('/sso/app-password', { method: 'POST', body: { code: r.phone }, headers: { cookie: 'sso_binding=another' } })).status, 401);
    r = await samlSignIn('newcomer@acme.demo.com');
    const res = await portal.call('/sso/app-password', { method: 'POST', body: { code: r.phone }, headers: { cookie: r.cookie } });
    assert.equal(res.status, 200, res.text);
    assert.match(res.body.data.link, /^http:\/\/portal\.test\/set-password\?token=/);
    assert.equal((await portal.call('/sso/app-password', { method: 'POST', body: { code: r.phone }, headers: { cookie: r.cookie } })).status, 401, 'once');
    // A code a minute old is refused.
    r = await samlSignIn('newcomer@acme.demo.com');
    portal.inDb(`db.prepare("UPDATE sso_exchanges SET created_at = datetime('now', '-2 minutes')").run(); return 1`);
    assert.equal((await portal.call('/sso/app-password', { method: 'POST', body: { code: r.phone }, headers: { cookie: r.cookie } })).status, 401);
    // An ordinary sign-in's code is not one for a link.
    const admin = await samlSignIn(ADMIN);
    assert.ok(admin.code);
    assert.equal((await portal.call('/sso/app-password', { method: 'POST', body: { code: admin.code }, headers: { cookie: admin.cookie } })).status, 401);

    // They choose the password; from then on the link is not offered, and the portal answers as for any phone account.
    const token = decodeURIComponent(new URL(res.body.data.link).searchParams.get('token'));
    const set = await portal.call('/auth/set-password', { method: 'POST', body: { token, password: 'a-long-new-passphrase-1' } });
    assert.equal(set.status, 200, set.text);
    r = await samlSignIn('newcomer@acme.demo.com');
    assert.equal(r.phone, null);
    assert.ok(r.code);
    const ex = await portal.call('/sso/exchange', { method: 'POST', body: { code: r.code }, headers: { cookie: r.cookie } });
    assert.equal(ex.status, 403);
    assert.match(ex.body.error, /phone account/);
    // The app takes the password they chose.
    const app = await portal.call('/auth/app/login', { method: 'POST', body: { email: 'newcomer@acme.demo.com', password: 'a-long-new-passphrase-1' } });
    assert.equal(app.status, 200, app.text);
  });

  test('where people have a portal of their own, they simply land in it, as an ordinary person', async () => {
    assert.equal((await as(ADMIN, '/users/personal-portal', { method: 'PUT', body: { enabled: true } })).status, 200);
    try {
      const r = await samlSignIn('second@acme.demo.com');
      assert.ok(r.code, r.hash.toString());
      const ex = await portal.call('/sso/exchange', { method: 'POST', body: { code: r.code }, headers: { cookie: r.cookie } });
      assert.equal(ex.status, 200, ex.text);
      assert.equal(ex.body.user.role, 'customer_user');
      assert.ok(ex.body.token);
      assert.equal((await portal.call('/my', { token: ex.body.token })).status, 200, 'their own portal');
      assert.equal((await portal.call('/users', { token: ex.body.token })).status, 403, 'never an administrator');
    } finally {
      await as(ADMIN, '/users/personal-portal', { method: 'PUT', body: { enabled: false } });
    }
  });

  test('at most so many a day: past the limit nobody is made, and the person is told only that there is no login', async () => {
    // Two made so far today, the limit is three.
    assert.ok(userRow('second@acme.demo.com'));
    assert.ok((await samlSignIn('third@acme.demo.com')).phone);
    const r = await samlSignIn('fourth@acme.demo.com');
    assert.equal(r.error, 'no_login');
    assert.equal(userRow('fourth@acme.demo.com'), null);
    assert.match(lastAudit('auth.sso_no_login').detail, /daily_limit/);
    // A day later there is room again.
    portal.inDb(`db.prepare("UPDATE sso_people SET created_at = datetime('now', '-25 hours')").run(); return 1`);
    assert.ok((await samlSignIn('fourth@acme.demo.com')).phone);
  });
});

describe('never for', () => {
  test('an address another account uses, or the platform\'s staff', async () => {
    portal.inDb(`
      db.prepare("INSERT INTO users (email, name, password_hash, role, tenant_id, status, account_kind) VALUES ('elsewhere@acme.demo.com', 'Elsewhere', 'x', 'customer_user', 2, 'active', 'phone')").run();
      db.prepare("INSERT INTO staff (email, name, password_hash, role) VALUES ('staffer@acme.demo.com', 'Staffer', 'x', 'super_admin')").run();
      return 1`);
    for (const email of ['elsewhere@acme.demo.com', 'staffer@acme.demo.com']) {
      const r = await samlSignIn(email);
      assert.equal(r.error, 'no_login', email);
      assert.match(lastAudit('auth.sso_no_login').detail, /address_in_use/);
    }
    // The other account's login is untouched, and none was made here.
    assert.equal(userRow('elsewhere@acme.demo.com').tenant_id, 2);
    assert.equal(portal.inDb(`return db.prepare("SELECT count(*) AS n FROM users WHERE lower(email) = 'staffer@acme.demo.com'").get().n`), 0);
    // Gone again, so that the domain stays this account's alone for what follows.
    portal.inDb(`db.prepare("DELETE FROM users WHERE email = 'elsewhere@acme.demo.com'").run(); db.prepare("DELETE FROM staff WHERE email = 'staffer@acme.demo.com'").run(); return 1`);
  });

  test('somebody the staff directory removed, or knows, in any state', async () => {
    portal.inDb(`
      db.prepare("INSERT INTO scim_people (tenant_id, user_id, public_id, user_name, state) VALUES (1, NULL, 'gone-1', 'Gone@acme.demo.com', 'removed')").run();
      db.prepare("INSERT INTO scim_people (tenant_id, user_id, public_id, user_name, state) VALUES (1, NULL, 'listed-1', 'listed@acme.demo.com', 'listed')").run();
      return 1`);
    for (const email of ['gone@acme.demo.com', 'listed@acme.demo.com']) {
      const r = await samlSignIn(email);
      assert.equal(r.error, 'no_login', email);
      assert.match(lastAudit('auth.sso_no_login').detail, /directory/);
      assert.equal(userRow(email), null);
    }
  });

  test('an account that is suspended, cancelled, or a sign-up nobody has checked', async () => {
    portal.inDb(`db.prepare("UPDATE sso_people SET created_at = datetime('now', '-25 hours')").run(); return 1`);
    for (const [change, word] of [
      ["status = 'suspended'", 'account_closed'],
      ["calling_restricted = 1, restricted_by = 'signup'", 'account_unchecked'],
    ]) {
      portal.inDb(`db.prepare("UPDATE tenants SET ${change} WHERE id = 1").run(); return 1`);
      try {
        const r = await samlSignIn('closed@acme.demo.com');
        assert.equal(r.error, 'no_login', change);
        assert.match(lastAudit('auth.sso_no_login').detail, new RegExp(word));
        assert.equal(userRow('closed@acme.demo.com'), null);
      } finally {
        portal.inDb(`db.prepare("UPDATE tenants SET status = 'active', calling_restricted = 0, restricted_by = '' WHERE id = 1").run(); return 1`);
      }
    }
  });

  test('an existing login that is switched off stays switched off', async () => {
    portal.inDb(`db.prepare("UPDATE users SET status = 'disabled' WHERE email = '${USER}'").run(); return 1`);
    try {
      const r = await samlSignIn(USER);
      assert.ok(r.code, r.hash.toString());
      const ex = await portal.call('/sso/exchange', { method: 'POST', body: { code: r.code }, headers: { cookie: r.cookie } });
      assert.equal(ex.status, 403);
      assert.equal(userRow(USER).status, 'disabled');
      assert.equal(portal.inDb(`return db.prepare("SELECT count(*) AS n FROM users WHERE lower(email) = '${USER}'").get().n`), 1);
    } finally {
      portal.inDb(`db.prepare("UPDATE users SET status = 'active' WHERE email = '${USER}'").run(); return 1`);
    }
  });

  test('a test sign-in, which signs nobody in and makes nobody', async () => {
    const t = await as(ADMIN, '/sso/config/test', { method: 'POST' });
    assert.equal(t.status, 200, t.text);
    const req = readRequest(t.body.data.url);
    const inner = signRoot(assertionXml({ email: 'tester@acme.demo.com', issuer: IDP, acs: acme.acs_url, audience: acme.entity_id, inResponseTo: req.id }), idp);
    const res = await fetch(`${portal.base}${pathOf(acme.acs_url)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ SAMLResponse: encode(responseXml({ inner, issuer: IDP, acs: acme.acs_url, inResponseTo: req.id })), RelayState: req.relayState }).toString(),
    });
    assert.equal(res.status, 200);
    assert.equal((await as(ADMIN, '/sso/config')).body.data.last_test.email, 'tester@acme.demo.com');
    assert.equal(userRow('tester@acme.demo.com'), null);
  });
});

describe('the administrators are told', () => {
  test('once a day, a list of who was made', async () => {
    const sweep = (at) =>
      portal.inDb(`const { runSsoSweep } = await import('./src/routes/sso.js');
        const errs = []; console.error = (...a) => errs.push(a.join(' '));
        const { noticesSettled } = await import('./src/services/account-notices.js');
        await runSsoSweep({ now: ${at} }); await noticesSettled(); return errs`);
    const before = allMail(outbox).length;
    assert.deepEqual(sweep(Date.now()), []);
    const lists = allMail(outbox).slice(before).filter((m) => /New logins were made at first sign-in/.test(String(m.subject)));
    assert.ok(lists.length >= 1, 'sent');
    for (const m of lists) {
      assert.match(String(m.headers.to), /@acme\.demo\.com/);
      for (const email of ['newcomer@acme.demo.com', 'second@acme.demo.com', 'third@acme.demo.com', 'fourth@acme.demo.com']) {
        assert.ok(String(m.text).includes(email), email);
      }
      assert.match(String(m.text), /never an administrator/);
    }
    // Not again the same day, even with somebody new.
    assert.ok((await samlSignIn('fifth@acme.demo.com')).phone);
    sweep(Date.now() + 2 * 3600_000);
    assert.equal(allMail(outbox).slice(before).filter((m) => /New logins were made/.test(String(m.subject))).length, lists.length);
    // The next day, only the new one.
    sweep(Date.now() + 25 * 3600_000);
    const next = allMail(outbox).slice(before).filter((m) => /New logins were made/.test(String(m.subject))).slice(lists.length);
    assert.ok(next.length >= 1);
    assert.ok(String(next[0].text).includes('fifth@acme.demo.com'));
    assert.ok(!String(next[0].text).includes('newcomer@acme.demo.com'));
  });
});

describe('the other kind, and a change of provider', () => {
  test('OpenID Connect makes logins the same way', async () => {
    const res = await as(ADMIN, '/sso/config', {
      method: 'PUT',
      body: { provider: 'oidc', issuer, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, domains: 'acme.demo.com', enabled: true },
    });
    assert.equal(res.status, 200, res.text);
    // Kept across the change of kind, since the account's administrator made it.
    assert.equal(res.body.data.create_people, true);
    portal.inDb(`db.prepare("UPDATE sso_people SET created_at = datetime('now', '-25 hours')").run(); return 1`);
    const r = await oidcSignIn('openid@acme.demo.com');
    assert.ok(r.phone, r.hash.toString());
    assert.equal(userRow('openid@acme.demo.com').role, 'customer_user');
  });

  test('somebody from outside the account changing whose word is taken switches it off', async () => {
    const res = await as(SUPER, '/sso/config?tenantId=1', {
      method: 'PUT',
      body: { provider: 'oidc', issuer, client_id: 'another-client', client_secret: CLIENT_SECRET, domains: 'acme.demo.com', enabled: true, create_people: true, create_limit: 3 },
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.create_people, false);
    // Changing something else leaves it alone: put back by the administrator, then the domains touched by the platform.
    await as(ADMIN, '/sso/config', { method: 'PUT', body: { provider: 'oidc', issuer, client_id: CLIENT_ID, domains: 'acme.demo.com', enabled: true, create_people: true } });
    const other = await as(SUPER, '/sso/config?tenantId=1', { method: 'PUT', body: { provider: 'oidc', issuer, client_id: CLIENT_ID, domains: 'acme.demo.com', enabled: false } });
    assert.equal(other.status, 200, other.text);
    assert.equal(other.body.data.create_people, true);
  });

  test('passwords work throughout', async () => {
    const res = await portal.call('/auth/login', { method: 'POST', body: { email: ADMIN, password: 'demo1234' } });
    assert.equal(res.status, 200);
  });
});
