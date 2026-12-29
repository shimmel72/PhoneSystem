import crypto from 'node:crypto';
import { Router } from 'express';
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
import { isOwnAdministrator, noticeOfSsoChange } from '../services/account-notices.js';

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
 */
export const router = Router();

const base = () => String(process.env.PUBLIC_BASE_URL ?? '').replace(/\/$/, '');
const redirectUri = () => `${base()}/api/sso/callback`;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const domainOf = (email) => String(email ?? '').trim().toLowerCase().split('@')[1] ?? '';

function configFor(tenantId) {
  return db.prepare('SELECT * FROM tenant_sso WHERE tenant_id = ?').get(Number(tenantId)) ?? null;
}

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

function back(res, params) {
  if (params.sso_error && !ERRORS.includes(params.sso_error)) params = { sso_error: 'failed' };
  res.redirect(302, `/login#${new URLSearchParams(params).toString()}`);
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
      // On this account only. The same address on another account is a
      // different login, and this provider does not speak for it.
      const user = db.prepare('SELECT * FROM users WHERE lower(email) = ? AND tenant_id = ?').get(email, config.tenant_id);
      if (!user) {
        audit(req, { action: 'auth.sso_no_login', entity: 'tenant', entityId: config.tenant_id, tenantId: config.tenant_id, detail: { email } });
        return back(res, { sso_error: 'no_login' });
      }
      const exchange = randomToken();
      db.prepare("DELETE FROM sso_exchanges WHERE created_at < datetime('now', '-2 minutes')").run();
      db.prepare('INSERT INTO sso_exchanges (code_hash, user_id, tenant_id, binding) VALUES (?, ?, ?, ?)').run(sha(exchange), user.id, config.tenant_id, login.binding);
      return back(res, { sso: exchange });
    } catch (err) {
      console.error(`[sso] sign-in for account ${login.tenant_id} failed: ${err.message}`);
      return back(res, { sso_error: err.status === 401 ? 'refused' : 'failed' });
    }
  }),
);

/** The one-time code from the callback, for a session -- the same answer a password sign-in gets. */
router.post(
  '/exchange',
  limit,
  wrap(async (req, res) => {
    const { code } = parse(z.object({ code: z.string().min(10).max(200) }), req.body ?? {});
    const row = db.prepare('SELECT * FROM sso_exchanges WHERE code_hash = ?').get(sha(code));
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

// --------------------------------------------------------------- set-up ---

/** Mailbox providers whose domains belong to no company. */
const PUBLIC_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'ymail.com',
  'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'gmx.net', 'mail.com',
  'yandex.com', 'zoho.com', 'fastmail.com', 'hey.com', 'comcast.net', 'verizon.net', 'att.net',
]);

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
});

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
        updated_by: c.updated_by,
        updated_at: c.updated_at,
        redirect_uri: redirectUri(),
      }
    : { redirect_uri: redirectUri(), enabled: false };

/** Whether a configuration leaves the second step to its provider: only ever for the two large ones (see the callback above). */
const leavesSecondStep = (config) => Boolean(config?.skip_mfa) && ['microsoft', 'google'].includes(config.provider);

/** The host of the identity provider a configuration sends people to, or '' where it has none that can be worked out. */
function hostOf(config) {
  if (!config) return '';
  try {
    return new URL(issuerFor(config)).host;
  } catch {
    return '';
  }
}

/** What changes where people are sent to sign in, compared before and after. The secret by whether it changed. */
const SAYS = ['provider', 'issuer', 'directory', 'client_id', 'client_secret', 'domains', 'enabled', 'skip_mfa'];
const differs = (before, after) => !before || SAYS.some((k) => String(before[k] ?? '') !== String(after[k] ?? ''));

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
  });
  return {
    ...logged,
    administrators_emailed: told,
    ...(isOwnAdministrator(req.user, tenantId) && !req.apiKey ? {} : { by_outside_the_account: true }),
  };
}

export const configRouter = Router();
configRouter.use(authenticate, requireMfaComplete, attachScope);

configRouter.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    res.json({ data: { ...shown(configFor(tenant.id)), base_url_set: Boolean(base()) } });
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
    const body = parse(configSchema, req.body ?? {});
    const issuer = issuerFor(body);
    const domains = [...new Set(body.domains.toLowerCase().split(/[\s,]+/).filter(Boolean))];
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
    const before = configFor(tenant.id);
    const secret = body.client_secret ? encrypt(body.client_secret) : before?.client_secret ?? '';
    if (body.enabled && !secret) throw new HttpError(422, 'Validation failed', { client_secret: 'The client secret the provider gave you' });
    if (body.enabled) await discover(issuer); // the provider must be reachable before people are sent to it
    db.prepare(
      `INSERT INTO tenant_sso (tenant_id, provider, issuer, directory, client_id, client_secret, domains, enabled, skip_mfa, updated_by, updated_at)
       VALUES (@tenant_id, @provider, @issuer, @directory, @client_id, @client_secret, @domains, @enabled, @skip_mfa, @by, datetime('now'))
       ON CONFLICT(tenant_id) DO UPDATE SET provider = excluded.provider, issuer = excluded.issuer, directory = excluded.directory,
         client_id = excluded.client_id, client_secret = excluded.client_secret, domains = excluded.domains,
         enabled = excluded.enabled, skip_mfa = excluded.skip_mfa, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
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
    });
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
