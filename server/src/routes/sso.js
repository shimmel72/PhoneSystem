import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { encrypt, decrypt } from '../lib/secrets.js';
import { authenticate, requireMfaComplete } from '../middleware/auth.js';
import { attachScope } from '../middleware/scope.js';
import { throttle } from '../middleware/throttle.js';
import { authorizeUrl, discover, issuerFor, randomToken, redeem, vouchedEmail } from '../lib/oidc.js';
import { assertAccountOpen, finishSignIn } from './auth.js';
import { requireCustomerAdmin } from './extensions.js';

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

/** The enabled configuration that signs in for this email's domain, if any. */
function configForDomain(domain) {
  if (!domain) return null;
  return (
    db
      .prepare("SELECT * FROM tenant_sso WHERE enabled = 1 AND (',' || domains || ',') LIKE ?")
      .get(`%,${domain},%`) ?? null
  );
}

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
    db.prepare("DELETE FROM sso_logins WHERE created_at < datetime('now', '-10 minutes')").run();
    db.prepare('INSERT INTO sso_logins (state, tenant_id, nonce, verifier) VALUES (?, ?, ?, ?)').run(sha(state), config.tenant_id, nonce, verifier);
    res.json({
      data: {
        sso: true,
        url: authorizeUrl(doc, { clientId: config.client_id, redirectUri: redirectUri(), state, nonce, verifier, loginHint: email }),
      },
    });
  }),
);

function back(res, params) {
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
    if (req.query.error) return back(res, { sso_error: `The identity provider said: ${String(req.query.error_description || req.query.error).slice(0, 200)}` });
    if (!login || Date.parse(`${login.created_at}Z`) < Date.now() - 10 * 60_000) {
      return back(res, { sso_error: 'That sign-in had expired or was already used. Try again.' });
    }
    const config = configFor(login.tenant_id);
    if (!config?.enabled) return back(res, { sso_error: 'Single sign-on is no longer set up for this account.' });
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
      const domains = config.domains.split(',').map((d) => d.trim()).filter(Boolean);
      if (!email || !domains.includes(domainOf(email))) {
        return back(res, { sso_error: 'Your company account did not give an email address this account signs in for.' });
      }
      // On this account only. The same address on another account is a
      // different login, and this provider does not speak for it.
      const user = db.prepare('SELECT * FROM users WHERE lower(email) = ? AND tenant_id = ?').get(email, config.tenant_id);
      if (!user) {
        audit(req, { action: 'auth.sso_no_login', entity: 'tenant', entityId: config.tenant_id, tenantId: config.tenant_id, detail: { email } });
        return back(res, { sso_error: `There is no portal login for ${email} on this account. Ask your administrator to add you.` });
      }
      const exchange = randomToken();
      db.prepare("DELETE FROM sso_exchanges WHERE created_at < datetime('now', '-2 minutes')").run();
      db.prepare('INSERT INTO sso_exchanges (code_hash, user_id, tenant_id) VALUES (?, ?, ?)').run(sha(exchange), user.id, config.tenant_id);
      return back(res, { sso: exchange });
    } catch (err) {
      return back(res, { sso_error: String(err.message ?? err).slice(0, 200) });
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
    const user = db.prepare('SELECT * FROM users WHERE id = ? AND tenant_id = ?').get(row.user_id, row.tenant_id);
    if (!user) throw new HttpError(401, 'That sign-in had expired. Try again.');
    if (user.status !== 'active') throw new HttpError(403, 'This account is disabled');
    assertAccountOpen(user);
    if ((user.account_kind ?? 'portal') === 'phone') {
      throw new HttpError(403, 'This is a phone account, for the desktop app. It cannot sign in to the portal.');
    }
    const config = configFor(row.tenant_id);
    req.user = user;
    finishSignIn(req, res, user, { skipSecondFactor: Boolean(config?.skip_mfa), how: 'sso' });
  }),
);

// --------------------------------------------------------------- set-up ---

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
    // A domain signs in for one account only: otherwise whoever set it up
    // second would decide where the first account's people are sent.
    for (const d of domains) {
      const other = db.prepare("SELECT tenant_id FROM tenant_sso WHERE tenant_id != ? AND (',' || domains || ',') LIKE ?").get(tenant.id, `%,${d},%`);
      if (other) throw new HttpError(409, `${d} already signs in through another account's single sign-on.`);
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
    const { client_secret, ...logged } = body;
    audit(req, { action: 'sso.configured', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: { ...logged, ...(client_secret ? { client_secret: 'changed' } : {}) } });
    res.json({ data: shown(configFor(tenant.id)) });
  }),
);

configRouter.delete(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    db.prepare('DELETE FROM tenant_sso WHERE tenant_id = ?').run(tenant.id);
    audit(req, { action: 'sso.removed', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id });
    res.json({ data: shown(null) });
  }),
);
