import crypto from 'node:crypto';
import express, { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { encrypt, decrypt } from '../lib/secrets.js';
import { authenticate, requireMfaComplete, mfaRequirement } from '../middleware/auth.js';
import { attachScope } from '../middleware/scope.js';
import { throttle } from '../middleware/throttle.js';
import { authorizeUrl, discover, issuerFor, randomToken, redeem, vouchedEmail } from '../lib/oidc.js';
import { assertAccountOpen, finishSignIn } from './auth.js';
import { isPersonal, personalPortalOn } from '../lib/personal-portal.js';
import { requireCustomerAdmin } from './extensions.js';
import { isOwnAdministrator, noticeOfSsoAttention, noticeOfSsoChange } from '../services/account-notices.js';
import { directoryOpenFor } from '../lib/platform-settings.js';
import { createAtSignIn } from '../services/directory.js';
import { setupLink } from '../lib/setup-token.js';
import {
  LIMITS as SAML_LIMITS,
  SamlRefusal,
  addressesFor,
  authorizeUrl as samlAuthorizeUrl,
  checkSignInAddress,
  fetchMetadata,
  lastExpiry,
  newRequestId,
  readCertificate,
  readMetadata,
  samlAvailable,
  serviceMetadata,
  shownCertificates,
  storedCertificates,
  verifyResponse,
} from '../lib/saml.js';

/**
 * Single sign-on with an account's own identity provider.
 *
 * Set up per customer account by its administrator: which provider, the
 * client id and secret the provider issued, and the email domains it signs
 * in for. Somebody whose address is in one of those domains can then choose
 * "Sign in with your company account" and is matched, by email, to their
 * existing login on that account -- nobody is created this way, and a login
 * on another account with the same address is never reached.
 *
 * Password sign-in is untouched, for everybody, and the mobile app does not
 * use this at all. The second factor is asked for exactly as after a
 * password, unless the administrator has chosen to rely on the provider's
 * own (skip_mfa).
 *
 * The browser comes back from the provider to /api/sso/callback, which never
 * hands out a session itself: it redirects to the sign-in page with a
 * one-time code in the fragment (not sent to any server, not logged), and
 * the page trades that for a session at /api/sso/exchange.
 *
 * SAML 2.0 is the other kind (provider 'saml', lib/saml.js). The provider
 * posts its answer to /api/sso/saml/<public id>/acs, from its own page, so the
 * browser does not send our cookie with it (it is SameSite=Lax): the answer is
 * checked there, and the cookie at /api/sso/exchange, exactly as after
 * OpenID. Only sign-ins this server started are taken -- a sign-in begun from
 * the provider's own page has no request to match, and a stolen answer could
 * then be replayed into somebody's browser -- and there is no single log-out
 * and no encrypted assertion. The operator's directory_access setting covers
 * SAML as it covers the staff directory.
 */
export const router = Router();

const base = () => String(process.env.PUBLIC_BASE_URL ?? '').replace(/\/$/, '');
const redirectUri = () => `${base()}/api/sso/callback`;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const domainOf = (email) => String(email ?? '').trim().toLowerCase().split('@')[1] ?? '';

function configFor(tenantId) {
  return db.prepare('SELECT * FROM tenant_sso WHERE tenant_id = ?').get(Number(tenantId)) ?? null;
}

/** The account a SAML address is for, by the random id in it. */
function configForPublicId(publicId) {
  const id = String(publicId ?? '');
  if (!/^[0-9a-f]{32}$/.test(id)) return null;
  return db.prepare("SELECT * FROM tenant_sso WHERE public_id = ? AND public_id != ''").get(id) ?? null;
}

const tenantOf = (tenantId) => db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(tenantId)) ?? null;

/** Whether a SAML set-up has everything a sign-in needs. */
const samlComplete = (c) => Boolean(c?.public_id && c.idp_entity_id && c.idp_sso_url && storedCertificates(c).length);

const domainsOf = (c) => String(c?.domains ?? '').split(',').map((d) => d.trim()).filter(Boolean);

/** The enabled configuration that signs in for this email's domain, if any. Compared exactly. */
function configForDomain(domain) {
  if (!domain) return null;
  return db.prepare('SELECT * FROM tenant_sso WHERE enabled = 1').all().find((c) => domainsOf(c).includes(domain)) ?? null;
}

/**
 * The browser that started a sign-in is given a cookie, and only that
 * browser can finish it. Without this, somebody could complete a sign-in
 * as themselves and hand the link to somebody else, whose browser would then
 * be signed in to the wrong person's account without noticing.
 */
const COOKIE = 'sso_bind';
function bindingOf(req) {
  const raw = String(req.headers.cookie ?? '');
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{20,})`).exec(raw);
  return m ? sha(m[1]) : '';
}

/** The fixed things the sign-in page may say; nothing a provider or a link writes is shown. */
const ERRORS = ['expired', 'not_set_up', 'refused', 'no_email', 'no_login', 'other_browser', 'failed'];

// -------------------------------------------------------------- signing in ---

const limit = throttle({ name: 'sso', limit: Number(process.env.AUTH_RATE_LIMIT || 20), windowMs: 60_000 });

/** Whether this address signs in with a company account, and where to go if it does. */
router.get(
  '/start',
  limit,
  wrap(async (req, res) => {
    const email = String(req.query.email ?? '').trim().toLowerCase().slice(0, 200);
    const config = configForDomain(domainOf(email));
    if (!config || !base()) return res.json({ data: { sso: false } });
    if (config.provider === 'saml') return res.json({ data: { sso: true, url: await startSaml(res, config, { loginHint: email }) } });
    const issuer = issuerFor(config);
    const doc = await discover(issuer);
    const state = randomToken();
    const nonce = randomToken();
    const verifier = randomToken(48);
    const bind = randomToken();
    db.prepare("DELETE FROM sso_logins WHERE created_at < datetime('now', '-10 minutes')").run();
    db.prepare('INSERT INTO sso_logins (state, tenant_id, nonce, verifier, binding) VALUES (?, ?, ?, ?, ?)').run(sha(state), config.tenant_id, nonce, verifier, sha(bind));
    res.cookie(COOKIE, bind, {
      httpOnly: true,
      sameSite: 'lax',
      secure: base().startsWith('https://'),
      path: '/api/sso',
      maxAge: 10 * 60_000,
    });
    res.json({
      data: {
        sso: true,
        url: authorizeUrl(doc, { clientId: config.client_id, redirectUri: redirectUri(), state, nonce, verifier, loginHint: email }),
      },
    });
  }),
);

/** Gives the starting browser the cookie that alone can finish this sign-in. Answers its hash. */
function bindBrowser(res) {
  const bind = randomToken();
  res.cookie(COOKIE, bind, {
    httpOnly: true,
    sameSite: 'lax',
    secure: base().startsWith('https://'),
    path: '/api/sso',
    maxAge: 10 * 60_000,
  });
  return sha(bind);
}

/**
 * A SAML sign-in, started: the request's ID kept with the sign-in it belongs
 * to, and the address of the provider's page with the request on it. A test
 * from the set-up page is marked, and signs nobody in.
 */
async function startSaml(res, config, { loginHint = '', test = false } = {}) {
  if (!directoryOpenFor(tenantOf(config.tenant_id)) || !samlComplete(config)) {
    throw new HttpError(503, 'Company sign-in is not available for this account right now. Use your password.');
  }
  if (!(await samlAvailable())) {
    throw new HttpError(503, 'Company sign-in is not available on this server right now. Use your password.');
  }
  const state = randomToken();
  const requestId = newRequestId();
  const url = await samlAuthorizeUrl(config, { base: base(), requestId, relayState: state, loginHint });
  const binding = bindBrowser(res);
  db.prepare("DELETE FROM sso_logins WHERE created_at < datetime('now', '-10 minutes')").run();
  db.prepare(
    "INSERT INTO sso_logins (state, tenant_id, nonce, verifier, binding, kind, request_id, is_test) VALUES (?, ?, '', '', ?, 'saml', ?, ?)",
  ).run(sha(state), config.tenant_id, binding, requestId, test ? 1 : 0);
  return url;
}

function back(res, params, status = 302) {
  if (params.sso_error && !ERRORS.includes(params.sso_error)) params = { sso_error: 'failed' };
  res.redirect(status, `/login#${new URLSearchParams(params).toString()}`);
}

/**
 * The provider vouched for `email`: the login it is on this account, and the
 * one-time code the sign-in page trades for a session in the browser that
 * started it. The same for OpenID and SAML.
 */
async function vouched(req, res, config, login, email, status = 302) {
  // On this account only. The same address on another account is a
  // different login, and this provider does not speak for it.
  let user = db.prepare('SELECT * FROM users WHERE lower(email) = ? AND tenant_id = ?').get(email, config.tenant_id);
  if (!user) {
    // Made now only where the account's administrator switched that on, and
    // only for an address in the account's own domains; every other check is
    // createAtSignIn's. Refused, the person hears what they would have heard
    // anyway, never why.
    const made = config.create_people && domainsOf(config).includes(domainOf(email))
      ? await createAtSignIn({ tenantId: config.tenant_id, email, limit: config.create_limit })
      : { refused: config.create_people ? 'domain' : '' };
    if (!made.user) {
      audit(req, {
        action: 'auth.sso_no_login', entity: 'tenant', entityId: config.tenant_id, tenantId: config.tenant_id,
        detail: { email, ...(made.refused ? { not_created: made.refused } : {}) },
      });
      return back(res, { sso_error: 'no_login' }, status);
    }
    user = made.user;
    audit(req, {
      action: 'auth.sso_person_created', entity: 'user', entityId: user.id, tenantId: config.tenant_id,
      detail: { email, by: 'first single sign-on', kind: config.provider === 'saml' ? 'saml' : 'oidc' },
    });
  }
  const exchange = randomToken();
  db.prepare("DELETE FROM sso_exchanges WHERE created_at < datetime('now', '-2 minutes')").run();
  // A phone account made at first sign-in, with no portal of their own and no
  // password yet, is offered a set-password link for the phone app instead of
  // the portal's refusal. Everybody else signs in as before.
  const phoneOnly = isPersonal(user) && !personalPortalOn(user) && user.status === 'active' && !user.password_changed_at &&
    db.prepare('SELECT 1 FROM sso_people WHERE user_id = ? AND tenant_id = ?').get(user.id, config.tenant_id);
  db.prepare('INSERT INTO sso_exchanges (code_hash, user_id, tenant_id, binding, kind) VALUES (?, ?, ?, ?, ?)').run(
    sha(exchange), user.id, config.tenant_id, login.binding, phoneOnly ? 'app_password' : 'signin',
  );
  return back(res, phoneOnly ? { sso_phone: exchange } : { sso: exchange }, status);
}

router.get(
  '/callback',
  limit,
  wrap(async (req, res) => {
    const state = String(req.query.state ?? '');
    const code = String(req.query.code ?? '');
    const login = state ? db.prepare('SELECT * FROM sso_logins WHERE state = ?').get(sha(state)) : null;
    // Used once, whatever happens next.
    if (login) db.prepare('DELETE FROM sso_logins WHERE state = ?').run(sha(state));
    if (req.query.error) return back(res, { sso_error: 'refused' });
    if (!login || Date.parse(`${login.created_at}Z`) < Date.now() - 10 * 60_000) {
      return back(res, { sso_error: 'expired' });
    }
    if (!login.binding || bindingOf(req) !== login.binding) return back(res, { sso_error: 'other_browser' });
    const config = configFor(login.tenant_id);
    if (!config?.enabled) return back(res, { sso_error: 'not_set_up' });
    // A SAML sign-in comes back to its own address, never here.
    if ((login.kind ?? 'oidc') !== 'oidc' || config.provider === 'saml') return back(res, { sso_error: 'failed' });
    try {
      const issuer = issuerFor(config);
      const doc = await discover(issuer);
      const claims = await redeem(doc, {
        issuer,
        clientId: config.client_id,
        clientSecret: decrypt(config.client_secret),
        redirectUri: redirectUri(),
        code,
        verifier: login.verifier,
        nonce: login.nonce,
      });
      const email = vouchedEmail(claims, config.provider);
      if (!email || !domainsOf(config).includes(domainOf(email))) {
        return back(res, { sso_error: 'no_email' });
      }
      return await vouched(req, res, config, login, email);
    } catch (err) {
      console.error(`[sso] sign-in for account ${login.tenant_id} failed: ${err.message}`);
      return back(res, { sso_error: err.status === 401 ? 'refused' : 'failed' });
    }
  }),
);

/** What the test sign-in's tab shows: fixed words, nothing the provider sent. */
const testPage = (ok) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Test sign-in</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5;color:#1e293b;background:#fff}@media(prefers-color-scheme:dark){body{color:#e5e5e5;background:#171717}}</style></head>
<body><h1>${ok ? 'The test sign-in worked' : 'The test sign-in did not work'}</h1><p>Nobody was signed in. Close this tab: the Single sign-on card on the page you came from says ${ok ? 'which address your identity provider sent' : 'what was wrong'}.</p></body></html>`;

/**
 * Where the identity provider posts its SAML answer. Its own body parser, at
 * the size an answer can have, since the portal's takes JSON only. The cookie
 * cannot be checked here (it is not sent with a post from another site); it is
 * checked at /exchange, which only the browser that started the sign-in can
 * pass.
 */
router.post(
  '/saml/:publicId/acs',
  limit,
  express.urlencoded({ extended: false, limit: '256kb', parameterLimit: 10 }),
  wrap(async (req, res) => {
    const config = configForPublicId(req.params.publicId);
    const relayState = String(req.body?.RelayState ?? '');
    const login = relayState ? db.prepare('SELECT * FROM sso_logins WHERE state = ?').get(sha(relayState)) : null;
    // Used once, whatever happens next.
    if (login) db.prepare('DELETE FROM sso_logins WHERE state = ?').run(sha(relayState));
    if (!config || config.provider !== 'saml') return back(res, { sso_error: 'not_set_up' }, 303);
    // A sign-in of this account, started here as SAML, under ten minutes ago.
    // One of another account's is somebody else's answer, sent to the wrong door.
    if (!login || Number(login.tenant_id) !== Number(config.tenant_id) || login.kind !== 'saml' || !login.request_id ||
        Date.parse(`${login.created_at}Z`) < Date.now() - 10 * 60_000) {
      if (login && Number(login.tenant_id) !== Number(config.tenant_id)) {
        console.error(`[sso] a SAML answer for account ${config.tenant_id} came with a sign-in of account ${login.tenant_id}; refused`);
      }
      return back(res, { sso_error: 'expired' }, 303);
    }
    const test = Boolean(login.is_test);
    const record = (result) => {
      db.prepare('UPDATE tenant_sso SET saml_test = ? WHERE tenant_id = ?').run(JSON.stringify({ at: new Date().toISOString(), ...result }), config.tenant_id);
    };
    if (!test && (!config.enabled || !directoryOpenFor(tenantOf(config.tenant_id)))) return back(res, { sso_error: 'not_set_up' }, 303);
    let checked;
    try {
      checked = await verifyResponse(config, { samlResponse: req.body?.SAMLResponse, requestId: login.request_id, base: base() });
      // 7. Never the same assertion twice.
      const used = db
        .prepare('INSERT OR IGNORE INTO saml_used (tenant_id, assertion_hash, expires_at) VALUES (?, ?, ?)')
        .run(config.tenant_id, sha(`${checked.issuer}\n${checked.assertionId}`), checked.keepUntil.toISOString());
      if (!used.changes) throw new SamlRefusal('That assertion was already used.', 'expired');
      if (!domainsOf(config).includes(domainOf(checked.email))) {
        throw new SamlRefusal(`The provider sent ${checked.email}, which is not in this account's email domains.`, 'no_email');
      }
    } catch (err) {
      const known = err instanceof SamlRefusal;
      // The precise reason is for the log and the administrator's test, never
      // the page address. The assertion itself is never logged.
      console.error(`[sso] a SAML sign-in for account ${config.tenant_id} was refused: ${known ? err.message : `unexpected: ${err.message}`}`);
      if (test) {
        record({ ok: false, problem: known ? err.message : 'The answer could not be checked.' });
        return res.status(200).type('html').send(testPage(false));
      }
      return back(res, { sso_error: known ? err.code : 'failed' }, 303);
    }
    if (test) {
      record({ ok: true, email: checked.email });
      audit(req, { action: 'sso.tested', entity: 'tenant', entityId: config.tenant_id, tenantId: config.tenant_id, detail: { ok: true } });
      return res.status(200).type('html').send(testPage(true));
    }
    return await vouched(req, res, config, login, checked.email, 303);
  }),
);

/** This server's SAML metadata for an account, for providers that read it instead of having it typed. */
router.get(
  '/saml/:publicId/metadata',
  limit,
  wrap(async (req, res) => {
    const config = configForPublicId(req.params.publicId);
    if (!config || !base()) throw new HttpError(404, 'Not found');
    res.type('application/samlmetadata+xml').send(serviceMetadata(base(), config.public_id));
  }),
);

/** The one-time code from the callback, for a session -- the same answer a password sign-in gets. */
router.post(
  '/exchange',
  limit,
  wrap(async (req, res) => {
    const { code } = parse(z.object({ code: z.string().min(10).max(200) }), req.body ?? {});
    const row = db.prepare("SELECT * FROM sso_exchanges WHERE code_hash = ? AND kind = 'signin'").get(sha(code));
    if (row) db.prepare('DELETE FROM sso_exchanges WHERE code_hash = ?').run(sha(code));
    if (!row || Date.parse(`${row.created_at}Z`) < Date.now() - 60_000) {
      throw new HttpError(401, 'That sign-in had expired. Try again.');
    }
    // Only in the browser that started it: a code sent to somebody else is
    // useless to them.
    if (!row.binding || bindingOf(req) !== row.binding) {
      throw new HttpError(401, 'That sign-in was started in another browser. Start it again here.');
    }
    res.clearCookie(COOKIE, { path: '/api/sso' });
    const user = db.prepare('SELECT * FROM users WHERE id = ? AND tenant_id = ?').get(row.user_id, row.tenant_id);
    if (!user) throw new HttpError(401, 'That sign-in had expired. Try again.');
    if (user.status !== 'active') throw new HttpError(403, 'This account is disabled');
    assertAccountOpen(user);
    if (isPersonal(user) && !personalPortalOn(user)) {
      throw new HttpError(403, 'This is a phone account, for the desktop app. It cannot sign in to the portal.');
    }
    const config = configFor(row.tenant_id);
    req.user = user;
    // Relying on the provider's own second step is allowed only for the two
    // large providers -- an account running its own OpenID provider could
    // otherwise sign in as anybody on it, past their authenticator -- and
    // never where this platform requires a second factor (health
    // information, staff): that rule is not an account's to waive.
    const skip = leavesSecondStep(config) && !mfaRequirement(user).required;
    finishSignIn(req, res, user, { skipSecondFactor: skip, how: 'sso' });
  }),
);

/**
 * For a phone account made at first sign-in, on an account where people have
 * no portal of their own: the code the sign-in gave (a minute, once, in the
 * browser that started it) for a link to choose the password the phone app
 * signs in with. Only while they have not chosen one yet.
 */
router.post(
  '/app-password',
  limit,
  wrap(async (req, res) => {
    const { code } = parse(z.object({ code: z.string().min(10).max(200) }), req.body ?? {});
    const row = db.prepare("SELECT * FROM sso_exchanges WHERE code_hash = ? AND kind = 'app_password'").get(sha(code));
    if (row) db.prepare('DELETE FROM sso_exchanges WHERE code_hash = ?').run(sha(code));
    if (!row || Date.parse(`${row.created_at}Z`) < Date.now() - 60_000) {
      throw new HttpError(401, 'That sign-in had expired. Sign in with your company account again.');
    }
    if (!row.binding || bindingOf(req) !== row.binding) {
      throw new HttpError(401, 'That sign-in was started in another browser. Start it again here.');
    }
    res.clearCookie(COOKIE, { path: '/api/sso' });
    const user = db.prepare('SELECT * FROM users WHERE id = ? AND tenant_id = ?').get(row.user_id, row.tenant_id);
    const madeHere = user && db.prepare('SELECT 1 FROM sso_people WHERE user_id = ? AND tenant_id = ?').get(user.id, row.tenant_id);
    if (!user || !madeHere || user.status !== 'active' || user.password_changed_at) {
      throw new HttpError(403, 'Your login already has a password. Use it in the phone app, or ask your administrator.');
    }
    assertAccountOpen(user);
    const link = setupLink('user', user.id);
    if (!link) throw new HttpError(503, 'This server cannot make the link right now. Ask your administrator.');
    audit({ user, ip: req.ip }, { action: 'auth.sso_app_password', entity: 'user', entityId: user.id, tenantId: row.tenant_id, detail: {} });
    res.json({ data: { link } });
  }),
);

// --------------------------------------------------------------- set-up ---

/** Mailbox providers whose domains belong to no company. */
const PUBLIC_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'ymail.com',
  'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'gmx.net', 'mail.com',
  'yandex.com', 'zoho.com', 'fastmail.com', 'hey.com', 'comcast.net', 'verizon.net', 'att.net',
]);

/** Making a login at somebody's first sign-in, of either kind. Left out, as it was. */
const peopleFields = {
  create_people: z.boolean().optional(),
  create_limit: z.number().int().min(1, 'At least 1 a day').max(500, 'At most 500 a day').optional(),
};

const configSchema = z.object({
  provider: z.enum(['microsoft', 'google', 'oidc']),
  issuer: z.string().max(300).optional(),
  directory: z.string().max(64).optional(),
  client_id: z.string().trim().min(3, 'The client (application) ID').max(300),
  // Typed only to set or replace it; never sent back.
  client_secret: z.string().max(500).optional(),
  domains: z.string().trim().min(3, 'At least one email domain, like example.com').max(500),
  enabled: z.boolean().optional(),
  skip_mfa: z.boolean().optional(),
  ...peopleFields,
});

/** What a SAML set-up takes. Every field but the domains may wait until it is switched on. */
const samlSchema = z.object({
  provider: z.literal('saml'),
  domains: z.string().trim().min(3, 'At least one email domain, like example.com').max(500),
  // The provider's metadata, by its address (fetched now and then daily) or as the file's text.
  idp_metadata_url: z.string().trim().max(500).optional(),
  idp_metadata: z.string().max(SAML_LIMITS.metadata + 1024).optional(),
  refresh_metadata: z.boolean().optional(),
  // Or typed in.
  idp_entity_id: z.string().trim().max(500).optional(),
  idp_sso_url: z.string().trim().max(1000).optional(),
  idp_cert: z.string().max(20_000).optional(),
  remove_certs: z.array(z.string().max(200)).max(8).optional(),
  email_attribute: z.string().trim().max(300).optional(),
  enabled: z.boolean().optional(),
  ...peopleFields,
});

/** What the set-up page needs to show about SAML: the addresses to give the provider, and what it gave back. */
function shownSaml(c) {
  const addresses = c?.public_id && base() ? addressesFor(base(), c.public_id) : null;
  let test = null;
  try {
    test = c?.saml_test ? JSON.parse(c.saml_test) : null;
  } catch {
    test = null;
  }
  let notice = {};
  try {
    notice = c?.saml_notice ? JSON.parse(c.saml_notice) : {};
  } catch {
    notice = {};
  }
  return {
    saml: addresses ? { entity_id: addresses.entityId, acs_url: addresses.acs, metadata_url: addresses.metadata } : null,
    idp_entity_id: c?.idp_entity_id ?? '',
    idp_sso_url: c?.idp_sso_url ?? '',
    idp_metadata_url: c?.idp_metadata_url ?? '',
    idp_metadata_at: c?.idp_metadata_at ?? null,
    email_attribute: c?.email_attribute ?? '',
    certificates: shownCertificates(c),
    last_test: test,
    metadata_note: notice.metadata ?? null,
  };
}

const shown = (c) =>
  c
    ? {
        provider: c.provider,
        issuer: c.issuer,
        directory: c.directory,
        client_id: c.client_id,
        has_secret: Boolean(c.client_secret),
        domains: c.domains,
        enabled: Boolean(c.enabled),
        skip_mfa: Boolean(c.skip_mfa),
        create_people: Boolean(c.create_people),
        create_limit: c.create_limit ?? 25,
        updated_by: c.updated_by,
        updated_at: c.updated_at,
        redirect_uri: redirectUri(),
        ...shownSaml(c),
      }
    : { redirect_uri: redirectUri(), enabled: false, create_people: false, create_limit: 25, ...shownSaml(null) };

/** Whether a configuration leaves the second step to its provider: only ever for the two large ones (see the callback above). */
const leavesSecondStep = (config) => Boolean(config?.skip_mfa) && ['microsoft', 'google'].includes(config.provider);

/** The host of the identity provider a configuration sends people to, or '' where it has none that can be worked out. */
function hostOf(config) {
  if (!config) return '';
  try {
    if (config.provider === 'saml') return config.idp_sso_url ? new URL(config.idp_sso_url).host : '';
    return new URL(issuerFor(config)).host;
  } catch {
    return '';
  }
}

/** What changes where people are sent to sign in, compared before and after. The secret by whether it changed. */
const SAYS = [
  'provider', 'issuer', 'directory', 'client_id', 'client_secret', 'domains', 'enabled', 'skip_mfa',
  'idp_entity_id', 'idp_sso_url', 'idp_certs', 'idp_metadata_url', 'email_attribute',
  'create_people', 'create_limit',
];

/** What decides whose word is taken: changed by somebody from outside the account, logins are no longer made on it. */
const VOUCHER = ['provider', 'issuer', 'directory', 'client_id', 'client_secret', 'idp_entity_id', 'idp_sso_url', 'idp_certs'];

/**
 * Whether logins are made at first sign-in, and how many a day. Only the
 * account's own administrator may switch it on or raise the limit: it lets
 * the identity provider add people to the account, and that is the account's
 * decision, not its reseller's or the platform's. Anybody who may change the
 * set-up may switch it off.
 */
function peopleSetting(req, tenant, body, before) {
  const own = isOwnAdministrator(req.user, tenant.id) && !req.apiKey;
  const wasOn = Boolean(before?.create_people);
  const wasLimit = before?.create_limit ?? 25;
  const on = body.create_people ?? wasOn;
  const limit = body.create_limit ?? wasLimit;
  if (!own && ((on && !wasOn) || limit > wasLimit)) {
    throw new HttpError(403, "Only the account's own administrator can let single sign-on make logins, or raise how many a day.");
  }
  return { own, create_people: on ? 1 : 0, create_limit: limit };
}

/** After a change from outside the account to whose word is taken, nobody new is made until the account's administrator says so again. */
function peopleAfterChange(people, tenantId, before) {
  if (people.own || !people.create_people) return;
  const after = configFor(tenantId);
  if (VOUCHER.some((k) => String(before?.[k] ?? '') !== String(after?.[k] ?? ''))) {
    db.prepare('UPDATE tenant_sso SET create_people = 0 WHERE tenant_id = ?').run(tenantId);
  }
}

/** For SAML, the certificates it trusts, by fingerprint: whoever holds one of their keys signs people in. */
function samlRows(config) {
  if (config?.provider !== 'saml') return [];
  const certs = shownCertificates(config);
  return [
    ['Kind', 'SAML'],
    ...(certs.length ? [['Certificates', certs.map((c) => `${c.subject || 'certificate'} (SHA-256 ${c.fingerprint.slice(0, 23)}…)`).join('; ')]] : []),
  ];
}
/** Whether the provider may add people to the account, in the change notice. */
function peopleRows(before, after) {
  if (after?.create_people) return [['New logins', `Made for anybody the provider vouches for at first sign-in, at most ${after.create_limit ?? 25} a day`]];
  if (before?.create_people) return [['New logins', 'No longer made at first sign-in']];
  return [];
}
const differs = (before, after) => !before || SAYS.some((k) => String(before[k] ?? '') !== String(after[k] ?? ''));

/**
 * Which settings changed, by name, for the change notice: an administrator
 * told only the provider's host cannot see that the Microsoft organization,
 * the domains or a certificate is another one now. Names only, never a value,
 * since one of them is a secret. Being switched on or off, and new logins,
 * are said by the notice already.
 */
const CHANGED = {
  provider: 'kind of sign-in', issuer: 'issuer', directory: 'Microsoft organization (directory)', client_id: 'client ID', client_secret: 'client secret',
  domains: 'email domains', skip_mfa: 'second step', idp_entity_id: "provider's entity ID", idp_sso_url: "provider's sign-in address",
  idp_certs: 'certificates', idp_metadata_url: 'metadata address', email_attribute: 'email attribute',
};
function changedRows(before, after) {
  if (!before || !after) return [];
  const names = Object.keys(CHANGED).filter((k) => String(before[k] ?? '') !== String(after[k] ?? '')).map((k) => CHANGED[k]);
  return names.length ? [['Changed', names.join(', ')]] : [];
}

/**
 * Whoever can change an account's single sign-on can point it at an identity
 * provider of their own and sign in through it as anybody on the account. So
 * every administrator of the account but the one who made the change is told
 * at once, by email, who it was -- whoever that was. Not only when it was
 * somebody from outside the account: a reseller or the platform can first make
 * itself an administrator's login there, and its change would then be one an
 * administrator made. Every change is in the activity log with the provider's
 * host. Answers the words for the activity log.
 */
function tellAccount(req, tenantId, before, after) {
  const wasOn = Boolean(before?.enabled);
  const isOn = Boolean(after?.enabled);
  const host = hostOf(after) || hostOf(before);
  const logged = { issuer_host: host };
  if (after ? !differs(before, after) : !before) return logged;
  // Removed altogether, or no longer offered: people sign in with passwords.
  const change = !after || (wasOn && !isOn) ? 'sso_off' : isOn && !wasOn ? 'sso_on' : 'sso_changed';
  const told = noticeOfSsoChange({
    tenantId, actor: req.user, apiKey: req.apiKey, change, signsInAt: host, offered: isOn,
    secondStep: after ? leavesSecondStep(after) : null,
    more: [...changedRows(before, after), ...samlRows(after ?? before), ...peopleRows(before, after)],
  });
  return {
    ...logged,
    administrators_emailed: told,
    ...(isOwnAdministrator(req.user, tenantId) && !req.apiKey ? {} : { by_outside_the_account: true }),
  };
}

/**
 * The email domains a set-up may sign in for, of either kind, as a list.
 * Refuses an account that has not been checked yet.
 */
function claimDomains(tenant, raw) {
  const domains = [...new Set(String(raw).toLowerCase().split(/[\s,]+/).filter(Boolean))];
  if (domains.some((d) => !/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(d))) {
    throw new HttpError(422, 'Validation failed', { domains: 'Email domains like example.com, separated by commas' });
  }
  // An unchecked self-service sign-up cannot set up where other people's
  // sign-ins go.
  if (tenant.calling_restricted && tenant.restricted_by === 'signup') {
    throw new HttpError(403, 'Single sign-on can be set up once your account has been checked.');
  }
  // A domain is this account's to claim only if it is plainly its own: not
  // a public mailbox provider, used by at least one of this account's
  // logins, and by nobody's anywhere else -- otherwise an account could
  // send another company's people to a sign-in page of its choosing.
  const others = db.prepare('SELECT * FROM tenant_sso WHERE tenant_id != ?').all(tenant.id);
  for (const d of domains) {
    if (PUBLIC_MAIL.has(d)) throw new HttpError(422, 'Validation failed', { domains: `${d} is a public email service, not your company's domain` });
    // LIKE wildcards in the domain are escaped so "%" cannot match everything.
    const at = `%@${d.replace(/[%_\\]/g, '\\$&')}`;
    const ours = db.prepare("SELECT 1 FROM users WHERE tenant_id = ? AND lower(email) LIKE ? ESCAPE '\\'").get(tenant.id, at);
    const theirs =
      db.prepare("SELECT 1 FROM users WHERE tenant_id IS NOT ? AND lower(email) LIKE ? ESCAPE '\\'").get(tenant.id, at) ||
      db.prepare("SELECT 1 FROM staff WHERE lower(email) LIKE ? ESCAPE '\\'").get(at) ||
      others.some((c) => domainsOf(c).includes(d));
    if (!ours || theirs) {
      throw new HttpError(422, 'Validation failed', { domains: `${d} cannot be used: it must be the domain of this account's own logins, and nobody else's` });
    }
  }
  return domains;
}

const plainText = (v) => !/[\u0000-\u001f\u007f<>"]/.test(v);

/**
 * PUT /api/sso/config for SAML. The provider's details come from its metadata
 * (an address, fetched now, or the file) or are typed in; a certificate typed
 * in is added beside the ones there, at most four, so that a provider can
 * change its certificate without a moment where sign-in stops. Saved switched
 * off with only the domains, it makes the addresses to give the provider.
 */
async function putSaml(req, res, tenant) {
  if (!directoryOpenFor(tenant)) {
    throw new HttpError(403, 'SAML sign-on is not offered to this account. Ask your provider, or use Microsoft, Google or OpenID Connect.');
  }
  if (!(await samlAvailable())) {
    throw new HttpError(503, 'SAML sign-on is not available on this server: its package is not installed. Ask the platform operator.');
  }
  // A certificate and a metadata file are many lines by nature.
  const body = parse(samlSchema, req.body ?? {}, { verbatim: ['idp_cert', 'idp_metadata'] });
  const domains = claimDomains(tenant, body.domains);
  const before = configFor(tenant.id);
  const was = before?.provider === 'saml' ? before : null;

  let entityId = body.idp_entity_id ?? was?.idp_entity_id ?? '';
  let ssoUrl = body.idp_sso_url ?? was?.idp_sso_url ?? '';
  let metadataUrl = body.idp_metadata_url ?? was?.idp_metadata_url ?? '';
  let metadataAt = was?.idp_metadata_at ?? null;
  let certs = storedCertificates(was);
  let fetched = null;
  if (body.idp_metadata) {
    fetched = await readMetadata(body.idp_metadata);
    metadataUrl = body.idp_metadata_url ?? '';
  } else if (metadataUrl && (metadataUrl !== (was?.idp_metadata_url ?? '') || body.refresh_metadata || !certs.length)) {
    fetched = await fetchMetadata(metadataUrl);
  }
  if (fetched) {
    // What the provider publishes, all of it: its certificates replace the
    // ones kept, since it is the provider saying which it signs with.
    entityId = fetched.entityId;
    ssoUrl = fetched.ssoUrl;
    certs = fetched.certs.map((c) => ({ pem: c.pem, from: 'metadata', gone_at: null }));
    metadataAt = new Date().toISOString();
  } else {
    const remove = new Set(body.remove_certs ?? []);
    if (remove.size) certs = certs.filter((c) => !remove.has(shownCertificates({ idp_certs: JSON.stringify([c]) })[0]?.fingerprint));
    if (body.idp_cert?.trim()) {
      const cert = readCertificate(body.idp_cert);
      const have = new Set(shownCertificates({ idp_certs: JSON.stringify(certs) }).map((c) => c.fingerprint));
      if (!have.has(cert.fingerprint)) certs.push({ pem: cert.pem, from: 'typed', gone_at: null });
    }
  }
  if (certs.length > SAML_LIMITS.certs) {
    throw new HttpError(422, 'Validation failed', { idp_cert: `At most ${SAML_LIMITS.certs} certificates. Remove one the provider no longer uses first.` });
  }
  if (entityId && !plainText(entityId)) throw new HttpError(422, 'Validation failed', { idp_entity_id: 'The Entity ID (issuer) exactly as the identity provider gives it' });
  if (ssoUrl) ssoUrl = checkSignInAddress(ssoUrl);
  if (body.email_attribute && !plainText(body.email_attribute)) {
    throw new HttpError(422, 'Validation failed', { email_attribute: 'The attribute name exactly as the identity provider sends it, or empty' });
  }
  if (body.enabled) {
    if (!entityId) throw new HttpError(422, 'Validation failed', { idp_entity_id: 'The Entity ID (issuer) the identity provider gives' });
    if (!ssoUrl) throw new HttpError(422, 'Validation failed', { idp_sso_url: 'The identity provider\'s sign-in (SSO) address' });
    if (!certs.length) throw new HttpError(422, 'Validation failed', { idp_cert: 'The certificate the identity provider signs with' });
  }
  const people = peopleSetting(req, tenant, body, before);
  const keptCerts = was && JSON.stringify(certs) === JSON.stringify(storedCertificates(was)) ? was.idp_certs : certs.length ? JSON.stringify(certs) : '';
  const publicId = before?.public_id || crypto.randomBytes(16).toString('hex');
  // An OpenID set-up this replaces is gone with it; issuer stays empty, which
  // an older version reads as not set up (people then use their passwords).
  db.prepare(
    `INSERT INTO tenant_sso (tenant_id, provider, issuer, directory, client_id, client_secret, domains, enabled, skip_mfa, updated_by, updated_at,
                             public_id, idp_entity_id, idp_sso_url, idp_certs, idp_metadata_url, idp_metadata_at, email_attribute,
                             create_people, create_limit)
     VALUES (@tenant_id, 'saml', '', '', '', '', @domains, @enabled, 0, @by, datetime('now'),
             @public_id, @entity, @sso, @certs, @metadata_url, @metadata_at, @email_attribute, @create_people, @create_limit)
     ON CONFLICT(tenant_id) DO UPDATE SET provider = 'saml', issuer = '', directory = '', client_id = '', client_secret = '',
       domains = excluded.domains, enabled = excluded.enabled, skip_mfa = 0, updated_by = excluded.updated_by, updated_at = excluded.updated_at,
       public_id = excluded.public_id, idp_entity_id = excluded.idp_entity_id, idp_sso_url = excluded.idp_sso_url, idp_certs = excluded.idp_certs,
       idp_metadata_url = excluded.idp_metadata_url, idp_metadata_at = excluded.idp_metadata_at, email_attribute = excluded.email_attribute,
       create_people = excluded.create_people, create_limit = excluded.create_limit`,
  ).run({
    tenant_id: tenant.id,
    domains: domains.join(','),
    enabled: body.enabled ? 1 : 0,
    by: req.user.email,
    public_id: publicId,
    entity: entityId,
    sso: ssoUrl,
    certs: keptCerts,
    metadata_url: metadataUrl,
    metadata_at: metadataAt,
    email_attribute: body.email_attribute ?? was?.email_attribute ?? '',
    create_people: people.create_people,
    create_limit: people.create_limit,
  });
  peopleAfterChange(people, tenant.id, before);
  // A fetch is the administrator taking what the metadata says: any note
  // that it differed is answered.
  if (fetched) db.prepare("UPDATE tenant_sso SET saml_notice = '' WHERE tenant_id = ?").run(tenant.id);
  const after = configFor(tenant.id);
  const told = tellAccount(req, tenant.id, before, after);
  const { idp_metadata, idp_cert, ...logged } = body;
  audit(req, {
    action: 'sso.configured',
    entity: 'tenant',
    entityId: tenant.id,
    tenantId: tenant.id,
    detail: {
      ...logged,
      ...(idp_metadata ? { idp_metadata: 'file' } : {}),
      ...(idp_cert ? { idp_cert: 'added' } : {}),
      certificates: shownCertificates(after).map((c) => c.fingerprint),
      ...told,
    },
  });
  res.json({ data: shown(after) });
}

export const configRouter = Router();
configRouter.use(authenticate, requireMfaComplete, attachScope);

configRouter.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    res.json({
      data: {
        ...shown(configFor(tenant.id)),
        base_url_set: Boolean(base()),
        // Whether SAML can be chosen here: the package is installed, and the
        // operator lets this account have it.
        saml_available: (await samlAvailable()) && directoryOpenFor(tenant),
      },
    });
  }),
);

/**
 * Test sign-in for SAML: the real thing, in a new tab, signing nobody in. The
 * result -- which address the provider sent, or what was wrong -- is kept on
 * the set-up and shown on the card. Works while it is switched off.
 */
configRouter.post(
  '/test',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    if (!base()) throw new HttpError(422, 'PUBLIC_BASE_URL is not set on this server. Ask the platform operator.');
    const config = configFor(tenant.id);
    if (config?.provider !== 'saml' || !samlComplete(config)) {
      throw new HttpError(422, 'Save the Entity ID, the sign-in address and a certificate first.');
    }
    const url = await startSaml(res, config, { test: true });
    db.prepare("UPDATE tenant_sso SET saml_test = '' WHERE tenant_id = ?").run(tenant.id);
    audit(req, { action: 'sso.test_started', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: {} });
    res.json({ data: { url } });
  }),
);

configRouter.put(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    if (!base()) {
      throw new HttpError(422, 'PUBLIC_BASE_URL is not set on this server, so the identity provider would have nowhere to send people back to. Ask the platform operator.');
    }
    if (req.body?.provider === 'saml') return putSaml(req, res, tenant);
    const body = parse(configSchema, req.body ?? {});
    const issuer = issuerFor(body);
    const domains = claimDomains(tenant, body.domains);
    const before = configFor(tenant.id);
    const secret = body.client_secret ? encrypt(body.client_secret) : before?.client_secret ?? '';
    if (body.enabled && !secret) throw new HttpError(422, 'Validation failed', { client_secret: 'The client secret the provider gave you' });
    const people = peopleSetting(req, tenant, body, before);
    if (body.enabled) await discover(issuer); // the provider must be reachable before people are sent to it
    db.prepare(
      `INSERT INTO tenant_sso (tenant_id, provider, issuer, directory, client_id, client_secret, domains, enabled, skip_mfa, updated_by, updated_at,
                               create_people, create_limit)
       VALUES (@tenant_id, @provider, @issuer, @directory, @client_id, @client_secret, @domains, @enabled, @skip_mfa, @by, datetime('now'),
               @create_people, @create_limit)
       ON CONFLICT(tenant_id) DO UPDATE SET provider = excluded.provider, issuer = excluded.issuer, directory = excluded.directory,
         client_id = excluded.client_id, client_secret = excluded.client_secret, domains = excluded.domains,
         enabled = excluded.enabled, skip_mfa = excluded.skip_mfa, updated_by = excluded.updated_by, updated_at = excluded.updated_at,
         create_people = excluded.create_people, create_limit = excluded.create_limit`,
    ).run({
      tenant_id: tenant.id,
      provider: body.provider,
      issuer: body.provider === 'oidc' ? issuer : '',
      directory: body.provider === 'microsoft' ? String(body.directory ?? '').toLowerCase() : '',
      client_id: body.client_id,
      client_secret: secret,
      domains: domains.join(','),
      enabled: body.enabled ? 1 : 0,
      skip_mfa: body.skip_mfa ? 1 : 0,
      by: req.user.email,
      create_people: people.create_people,
      create_limit: people.create_limit,
    });
    peopleAfterChange(people, tenant.id, before);
    const after = configFor(tenant.id);
    const told = tellAccount(req, tenant.id, before, after);
    const { client_secret, ...logged } = body;
    audit(req, { action: 'sso.configured', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: { ...logged, ...(client_secret ? { client_secret: 'changed' } : {}), ...told } });
    res.json({ data: shown(after) });
  }),
);

configRouter.delete(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const before = configFor(tenant.id);
    db.prepare('DELETE FROM tenant_sso WHERE tenant_id = ?').run(tenant.id);
    audit(req, { action: 'sso.removed', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: tellAccount(req, tenant.id, before, null) });
    res.json({ data: shown(null) });
  }),
);

// ------------------------------------------------------------ daily check ---

/** Who the activity log says made a change nobody asked for in the portal. */
const SWEEP = { user: { id: null, name: 'Single sign-on check', email: 'single sign-on check', role: 'system', is_staff: false }, ip: '' };
const DAY = 24 * 60 * 60_000;
const readNotice = (c) => {
  try {
    return c?.saml_notice ? JSON.parse(c.saml_notice) : {};
  } catch {
    return {};
  }
};
const fingerprintOf = (pem) => {
  try {
    return new crypto.X509Certificate(pem).fingerprint256;
  } catch {
    return '';
  }
};

/**
 * The provider's metadata, again, once a day for a SAML set-up that has its
 * address. New certificates are added beside the old ones, which is how a
 * provider changes certificate without sign-in stopping; one the metadata no
 * longer lists is dropped a day after it went. A changed Entity ID or sign-in
 * address is not taken: the administrators are asked. If the fetch fails,
 * the certificates kept go on being used, and it is tried again within the hour.
 */
async function refreshMetadata(c, now) {
  if (!c.idp_metadata_url) return;
  if (c.idp_metadata_at && now - Date.parse(c.idp_metadata_at) < DAY - 60 * 60_000) return;
  let fetched;
  try {
    fetched = await fetchMetadata(c.idp_metadata_url);
  } catch (err) {
    console.error(`[sso] the SAML metadata of account ${c.tenant_id} could not be fetched; its certificates are kept: ${err.message}`);
    return;
  }
  const at = new Date(now).toISOString();
  const notice = readNotice(c);
  const key = `${fetched.entityId}\n${fetched.ssoUrl}`;
  if (fetched.entityId !== c.idp_entity_id || fetched.ssoUrl !== c.idp_sso_url) {
    if (notice.metadata?.key !== key) {
      notice.metadata = { key, entity_id: fetched.entityId, sso_url: fetched.ssoUrl, at };
      noticeOfSsoAttention({
        tenantId: c.tenant_id,
        kind: 'metadata_changed',
        rows: [
          ...(fetched.entityId !== c.idp_entity_id ? [['Entity ID now', fetched.entityId]] : []),
          ...(fetched.ssoUrl !== c.idp_sso_url ? [['Sign-in address now', fetched.ssoUrl]] : []),
        ],
      });
      audit(SWEEP, { action: 'sso.metadata_differs', entity: 'tenant', entityId: c.tenant_id, tenantId: c.tenant_id, detail: { entity_id: fetched.entityId, sso_host: hostOf({ provider: 'saml', idp_sso_url: fetched.ssoUrl }) } });
    }
  } else {
    delete notice.metadata;
  }

  const published = new Map(fetched.certs.map((x) => [x.fingerprint, x]));
  const kept = storedCertificates(c).map((x) => ({ ...x, fingerprint: fingerprintOf(x.pem) }));
  const next = [];
  for (const x of kept) {
    if (published.has(x.fingerprint)) next.push({ pem: x.pem, from: x.from ?? 'metadata', gone_at: null });
    else if ((x.from ?? 'typed') !== 'metadata') next.push({ pem: x.pem, from: x.from ?? 'typed', gone_at: x.gone_at ?? null });
    else if (!x.gone_at) next.push({ pem: x.pem, from: 'metadata', gone_at: at });
    else if (now - Date.parse(x.gone_at) < DAY) next.push({ pem: x.pem, from: 'metadata', gone_at: x.gone_at });
  }
  const have = new Set(kept.map((x) => x.fingerprint));
  const added = fetched.certs.filter((x) => !have.has(x.fingerprint));
  for (const x of added) next.push({ pem: x.pem, from: 'metadata', gone_at: null });
  // At most four: the oldest of those already gone go first, then the newest
  // that would not fit wait for the next day.
  while (next.length > SAML_LIMITS.certs && next.some((x) => x.gone_at)) {
    const gone = next.filter((x) => x.gone_at).sort((a, b) => a.gone_at.localeCompare(b.gone_at))[0];
    next.splice(next.indexOf(gone), 1);
  }
  const taken = added.filter((x) => next.slice(0, SAML_LIMITS.certs).some((y) => y.pem === x.pem));
  const certs = next.slice(0, SAML_LIMITS.certs);
  const text = JSON.stringify(certs);
  db.prepare('UPDATE tenant_sso SET idp_certs = ?, idp_metadata_at = ?, saml_notice = ? WHERE tenant_id = ? AND provider = \'saml\'').run(
    text === JSON.stringify(storedCertificates(c)) ? c.idp_certs : text, at, JSON.stringify(notice), c.tenant_id,
  );
  for (const x of taken) {
    audit(SWEEP, { action: 'sso.certificate_added', entity: 'tenant', entityId: c.tenant_id, tenantId: c.tenant_id, detail: { fingerprint: x.fingerprint, from: 'metadata' } });
    noticeOfSsoAttention({
      tenantId: c.tenant_id,
      kind: 'cert_added',
      rows: [['Certificate', x.subject || 'certificate'], ['Fingerprint', x.fingerprint], ['Expires', new Date(x.not_after).toUTCString().slice(0, 16)]],
    });
  }
}

/**
 * The administrators are told 30, 7 and 1 days before the last of the
 * certificates runs out: once for each, and again for a new certificate.
 */
function warnOfExpiry(c, now) {
  if (!c?.enabled || c.provider !== 'saml') return;
  const certs = shownCertificates(c).filter((x) => x.not_after);
  const latest = lastExpiry(c);
  if (!latest) return;
  const days = (latest.getTime() - now) / DAY;
  const notice = readNotice(c);
  const step = days <= 0 ? null : [1, 7, 30].find((d) => days <= d);
  const cert = certs.find((x) => Date.parse(x.not_after) === latest.getTime());
  const key = step ? `${cert?.fingerprint}:${step}` : '';
  if ((notice.warned ?? '') === key) return;
  if (key && days > 0) {
    noticeOfSsoAttention({
      tenantId: c.tenant_id,
      kind: 'cert_expiring',
      rows: [['Expires', latest.toUTCString().slice(0, 16)], ['Certificate', cert?.subject || 'certificate'], ['Fingerprint', cert?.fingerprint ?? '']],
    });
  }
  notice.warned = key;
  db.prepare('UPDATE tenant_sso SET saml_notice = ? WHERE tenant_id = ?').run(JSON.stringify(notice), c.tenant_id);
}

/**
 * The logins made at first sign-in since the administrators were last told,
 * once a day at most for each account: who, and that each is an ordinary
 * person with nothing on the bill. A login deleted since is left out.
 */
function summarisePeople(now) {
  const since = new Date(now - DAY + 60 * 60_000).toISOString();
  const waiting = db
    .prepare(
      `SELECT p.tenant_id, s.people_summary_at FROM sso_people p LEFT JOIN tenant_sso s ON s.tenant_id = p.tenant_id
        WHERE p.reported_at IS NULL GROUP BY p.tenant_id`,
    )
    .all();
  for (const t of waiting) {
    if (t.people_summary_at && t.people_summary_at > since) continue;
    const people = db
      .prepare(
        `SELECT u.email, u.status FROM sso_people p JOIN users u ON u.id = p.user_id AND u.tenant_id = p.tenant_id
          WHERE p.tenant_id = ? AND p.reported_at IS NULL ORDER BY p.created_at, u.id`,
      )
      .all(t.tenant_id);
    const at = new Date(now).toISOString();
    if (people.length) {
      const shown = people.slice(0, 50).map((u) => ['Login', u.status === 'active' ? u.email : `${u.email} (switched off since)`]);
      if (people.length > 50) shown.push(['And', `${people.length - 50} more, on the Users page`]);
      noticeOfSsoAttention({ tenantId: t.tenant_id, kind: 'people_created', rows: [['Made', String(people.length)], ...shown] });
    }
    db.prepare('UPDATE sso_people SET reported_at = ? WHERE tenant_id = ? AND reported_at IS NULL').run(at, t.tenant_id);
    db.prepare('UPDATE tenant_sso SET people_summary_at = ? WHERE tenant_id = ?').run(at, t.tenant_id);
  }
}

/**
 * Hourly, cheap: assertions past their time forgotten, sign-ins never
 * finished cleared, the day's new logins listed for the administrators, and
 * for each SAML set-up its metadata fetched once a day and its certificate's
 * expiry told.
 */
export async function runSsoSweep({ now = Date.now() } = {}) {
  db.prepare('DELETE FROM saml_used WHERE expires_at < ?').run(new Date(now).toISOString());
  db.prepare("DELETE FROM sso_logins WHERE created_at < datetime('now', '-10 minutes')").run();
  try {
    summarisePeople(now);
  } catch (err) {
    console.error(`[sso] the daily list of logins made at first sign-in failed: ${err.message}`);
  }
  // Only where it is switched on: an account that switched it off is not
  // fetched from or emailed about, and neither is a copy for testing, which
  // switches every one off (scripts/lib/staging.mjs).
  for (const row of db.prepare("SELECT * FROM tenant_sso WHERE provider = 'saml' AND enabled = 1").all()) {
    try {
      await refreshMetadata(row, now);
    } catch (err) {
      console.error(`[sso] the SAML check of account ${row.tenant_id} failed: ${err.message}`);
    }
    try {
      warnOfExpiry(configFor(row.tenant_id), now);
    } catch (err) {
      console.error(`[sso] the certificate check of account ${row.tenant_id} failed: ${err.message}`);
    }
  }
}
