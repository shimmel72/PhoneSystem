import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/index.js';
import {
  signToken, authenticate, isPhoneAccount, asActor, mfaRequiredFor, requireMfaComplete,
} from '../middleware/auth.js';
import { encrypt, decrypt } from '../lib/secrets.js';
import {
  newSecret, newBackupCodes, hashBackupCode, spendBackupCode, otpauthUri, verifyTotp,
} from '../lib/totp.js';
import { endSession, endAllSessions, markMfaOk, liveSessions } from '../lib/sessions.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { throttle } from '../middleware/throttle.js';
import { verifySetupToken } from '../lib/setup-token.js';
import { assertCanUseApp, deviceForInstall, appConfig } from '../lib/mobile.js';

export const router = Router();

const loginSchema = z.object({
  email: z.string().email('Enter a valid email address'),
  password: z.string().min(1, 'Password is required'),
});

/**
 * A second limiter, keyed by the account being attacked rather than by who is
 * attacking it.
 *
 * /api/auth is already throttled per address, which stops one host hammering
 * the door and does nothing about the attack that matters: a list of stolen
 * passwords tried against one known account from a thousand addresses. Each
 * address makes one request and passes the per-address limit every time.
 *
 * Keyed on the email as typed, lowercased, so it cannot be sidestepped by
 * changing the capitalisation. Ten a minute is far above what a person
 * mistyping their own password reaches and far below what makes a stuffing
 * run worthwhile.
 */
/**
 * Configurable, with the same default it has always had.
 *
 * Ten a minute is far above what a person mistyping their own password
 * reaches and far below what makes a stuffing run worthwhile, so it is right
 * for a real deployment and should be left alone. What it is not right for is
 * a test rig, which signs the same account in dozens of times in seconds --
 * and a limiter that cannot be raised there is one that gets worked around
 * instead, usually by making the tests sign in less and cover less.
 */
const perAccount = throttle({
  name: 'login-account',
  limit: Number(process.env.LOGIN_ACCOUNT_RATE_LIMIT || 10),
  windowMs: 60_000,
  keyBy: (req) => String(req.body?.email ?? '').trim().toLowerCase() || req.ip,
});

router.post(
  '/login',
  perAccount,
  wrap(async (req, res) => {
    const { email, password } = parse(loginSchema, req.body);
    // Staff first, then the customer side. One sign-in box, two populations:
    // the address decides which, and the two namespaces are separate on
    // purpose -- the same address can be a reseller here and a phone user at
    // a customer, and those are different people's accounts.
    const staff = asActor(db.prepare('SELECT * FROM staff WHERE lower(email) = lower(?)').get(email));
    const user = staff ?? db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(email);
    // Constant-ish response: never reveal whether the address exists.
    if (!user || !bcrypt.compareSync(password, user.password_hash)) {
      throw new HttpError(401, 'Email or password is incorrect');
    }
    if (user.status !== 'active') throw new HttpError(403, 'This account is disabled');
    // A phone account is not a portal login. Told plainly rather than as
    // "incorrect password": the credentials are right, the door is wrong, and
    // somebody typing their app password into the portal should be told which
    // is which instead of doubting what they typed.
    if (isPhoneAccount(user)) {
      throw new HttpError(
        403,
        'This is a phone account, for the desktop app. It cannot sign in to the portal — ' +
          'ask your administrator for a portal login.',
      );
    }

    db.prepare(
      user.is_staff
        ? `UPDATE staff SET last_login_at = datetime('now') WHERE id = ?`
        : `UPDATE users SET last_login_at = datetime('now') WHERE id = ?`,
    ).run(user.id);
    req.user = user;
    audit(req, {
      action: 'auth.login',
      entity: user.is_staff ? 'staff' : 'user',
      entityId: user.id,
    });

    // The second factor, when this account has one or has to get one.
    //
    // The token comes back either way, and it is not a session yet: it is
    // marked as having only the password behind it, which reaches the routes
    // below and nothing else on the platform (requireMfaComplete). Issuing a
    // separate kind of challenge credential would be a second thing to get
    // right for no gain.
    const needs = mfaRequiredFor(user);
    if (user.mfa_enabled || needs) {
      return res.json({
        token: signToken(user, 'portal', { req, mfaOk: false }),
        user: publicUser(user),
        mfa: user.mfa_enabled ? 'required' : 'enrol',
        // Said plainly, because "your administrator requires this" is the
        // difference between somebody enrolling and somebody filing a ticket.
        mfa_reason: user.mfa_enabled
          ? ''
          : 'This account can reach health information, so it needs an authenticator app.',
      });
    }

    res.json({ token: signToken(user, 'portal', { req }), user: publicUser(user) });
  }),
);

/**
 * Everything about the second factor.
 *
 * All of these take the half-signed-in token from /login, or a full one when
 * somebody is turning it on for themselves from their profile. They are the
 * only authenticated routes that do not carry requireMfaComplete, which is
 * what makes the half-signed-in state usable for exactly this and nothing
 * else.
 */

/** A new secret to put in an authenticator app. Enrolling is the next call. */
router.post(
  '/mfa/setup',
  authenticate,
  wrap(async (req, res) => {
    if (req.user.mfa_enabled) {
      throw new HttpError(409, 'This account already has an authenticator. Remove it first.');
    }
    // Not stored yet, deliberately: a secret written to the row before anybody
    // has proved they can read a code from it leaves an account half-enrolled
    // with a secret nothing holds.
    const secret = newSecret();
    res.json({
      secret,
      // What a QR code would encode. Shown as text as well, because a phone
      // photographing a screen is not always available and every authenticator
      // accepts a typed secret.
      uri: otpauthUri({ secret, account: req.user.email, issuer: process.env.MFA_ISSUER || 'PhoneSystem' }),
    });
  }),
);

/** Proves the app is set up, stores the secret, and hands back the backup codes. */
router.post(
  '/mfa/enable',
  authenticate,
  throttle({ name: 'mfa-enable', limit: 10, windowMs: 60_000, keyBy: (r) => r.user?.id ?? r.ip }),
  wrap(async (req, res) => {
    const body = parse(
      z.object({ secret: z.string().min(16), code: z.string().min(6).max(8) }),
      req.body,
    );
    if (!verifyTotp(body.secret, body.code)) {
      throw new HttpError(422, 'That code did not match. Check the time on your phone and try again.');
    }

    const codes = newBackupCodes();
    db.prepare(
      req.user.is_staff
        ? `UPDATE staff SET mfa_secret = ?, mfa_enabled = 1, mfa_backup_codes = ?,
                            mfa_enrolled_at = datetime('now') WHERE id = ?`
        : `UPDATE users SET mfa_secret = ?, mfa_enabled = 1, mfa_backup_codes = ?,
                            mfa_enrolled_at = datetime('now') WHERE id = ?`,
    ).run(encrypt(body.secret), JSON.stringify(codes.map(hashBackupCode)), req.user.id);

    // The session that enrolled has now presented the factor.
    markMfaOk(req.sessionId);
    audit(req, {
      action: 'auth.mfa_enabled',
      entity: req.user.is_staff ? 'staff' : 'user',
      entityId: req.user.id,
    });

    // The only time these are ever readable. Stored as hashes, so a lost set
    // is replaced rather than recovered.
    res.json({ ok: true, backup_codes: codes });
  }),
);

/** The second step of signing in. */
router.post(
  '/mfa/verify',
  authenticate,
  throttle({ name: 'mfa-verify', limit: 10, windowMs: 60_000, keyBy: (r) => r.user?.id ?? r.ip }),
  wrap(async (req, res) => {
    const { code } = parse(z.object({ code: z.string().min(6).max(20) }), req.body);
    if (!req.user.mfa_enabled) throw new HttpError(409, 'This account has no authenticator set up.');

    const secret = req.user.mfa_secret ? decrypt(req.user.mfa_secret) : '';
    if (secret && verifyTotp(secret, code)) {
      markMfaOk(req.sessionId);
      return res.json({ ok: true, user: publicUser(req.user) });
    }

    // A backup code, which is spent rather than reused.
    let hashes = [];
    try {
      hashes = JSON.parse(req.user.mfa_backup_codes || '[]');
    } catch {
      hashes = [];
    }
    const spent = spendBackupCode(hashes, code);
    if (spent.found) {
      db.prepare(
        req.user.is_staff
          ? 'UPDATE staff SET mfa_backup_codes = ? WHERE id = ?'
          : 'UPDATE users SET mfa_backup_codes = ? WHERE id = ?',
      ).run(JSON.stringify(spent.remaining), req.user.id);
      markMfaOk(req.sessionId);
      audit(req, {
        action: 'auth.mfa_backup_code_used',
        entity: req.user.is_staff ? 'staff' : 'user',
        entityId: req.user.id,
        detail: { remaining: spent.remaining.length },
      });
      return res.json({ ok: true, user: publicUser(req.user), backup_codes_left: spent.remaining.length });
    }

    audit(req, {
      action: 'auth.mfa_failed',
      entity: req.user.is_staff ? 'staff' : 'user',
      entityId: req.user.id,
    });
    throw new HttpError(401, 'That code is not right.');
  }),
);

/** Turning it off, which needs the password and is refused where it is required. */
router.post(
  '/mfa/disable',
  authenticate,
  requireMfaComplete,
  wrap(async (req, res) => {
    const { password } = parse(z.object({ password: z.string().min(1) }), req.body);
    if (!bcrypt.compareSync(password, req.user.password_hash)) {
      throw new HttpError(401, 'That password is not right.');
    }
    if (mfaRequiredFor(req.user)) {
      throw new HttpError(
        403,
        'This account can reach health information, so its authenticator cannot be removed.',
      );
    }
    db.prepare(
      req.user.is_staff
        ? `UPDATE staff SET mfa_secret = '', mfa_enabled = 0, mfa_backup_codes = '' WHERE id = ?`
        : `UPDATE users SET mfa_secret = '', mfa_enabled = 0, mfa_backup_codes = '' WHERE id = ?`,
    ).run(req.user.id);
    audit(req, {
      action: 'auth.mfa_disabled',
      entity: req.user.is_staff ? 'staff' : 'user',
      entityId: req.user.id,
    });
    res.json({ ok: true });
  }),
);

/** Signing out, which now ends something rather than forgetting a token. */
router.post(
  '/logout',
  authenticate,
  wrap(async (req, res) => {
    endSession(req.sessionId, 'signed_out');
    res.json({ ok: true });
  }),
);

/** Where else this account is signed in, and the means to end all of it. */
router.get(
  '/sessions',
  authenticate,
  requireMfaComplete,
  wrap(async (req, res) => {
    res.json({
      data: liveSessions(req.user.is_staff ? 'staff' : 'user', req.user.id).map((s) => ({
        ...s,
        current: s.id === req.sessionId,
        // Never the id itself: it is the jti, and handing it to the browser
        // puts a session identifier somewhere it has no reason to be.
        id: undefined,
      })),
    });
  }),
);

router.post(
  '/sessions/end-others',
  authenticate,
  requireMfaComplete,
  wrap(async (req, res) => {
    endAllSessions({
      actor: req.user.is_staff ? 'staff' : 'user',
      actorId: req.user.id,
      reason: 'revoked',
      except: req.sessionId,
    });
    audit(req, {
      action: 'auth.sessions_ended',
      entity: req.user.is_staff ? 'staff' : 'user',
      entityId: req.user.id,
    });
    res.json({ ok: true });
  }),
);

/**
 * The desktop app's sign-in. Phone accounts only.
 *
 * Separate from the portal's rather than one endpoint that sorts them out,
 * because "which door" is the distinction being drawn, and an endpoint that
 * accepted both would make it a property of the account rather than of the
 * request. It also means the app can be given its own rate limit, its own
 * token lifetime and its own audit trail without disturbing the portal.
 */
router.post(
  '/app/login',
  perAccount,
  wrap(async (req, res) => {
    const { email, password } = parse(loginSchema, req.body);
    const user = db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(email);
    if (!user || !bcrypt.compareSync(password, user.password_hash)) {
      throw new HttpError(401, 'Email or password is incorrect');
    }
    if (user.status !== 'active') throw new HttpError(403, 'This account is disabled');
    if (!isPhoneAccount(user)) {
      throw new HttpError(403, 'This is a portal login, not a phone account.');
    }

    db.prepare(`UPDATE users SET last_login_at = datetime('now') WHERE id = ?`).run(user.id);
    req.user = user;
    audit(req, { action: 'auth.app_login', entity: 'user', entityId: user.id });

    res.json({ token: signToken(user, 'app', { req }), user: publicUser(user) });
  }),
);

const mobileLoginSchema = loginSchema.extend({
  // An identifier the app generates once and keeps, so signing in again on
  // the same handset returns the credential that handset already has. Optional
  // because an app that has not implemented one should still work -- see
  // deviceForInstall(), which falls back to one install per person.
  install_id: z.string().max(64).optional(),
  // What to call this install on the Devices page: "Dana's iPhone". An
  // administrator deciding which of three installs to revoke needs something
  // to tell them apart by.
  label: z.string().max(60).optional(),
  platform: z.enum(['ios', 'android']).optional(),
});

/**
 * The mobile softphone's sign-in.
 *
 * Its own door, for the same reasons /app/login has one: the app gets its own
 * rate limit, its own token audience and its own line in the audit trail, and
 * none of that has to be reconstructed later from what a session happens to
 * look like.
 *
 * Who may come through it is *not* the portal's rule, and not /app/login's
 * either. The portal refuses phone accounts; /app/login accepts only phone
 * accounts. A softphone wants both -- an administrator with a desk phone has
 * every reason to carry the app, and the people most in need of one are the
 * plain users who have no portal to sign in to. What is actually required is a
 * line to ring, which is what assertCanUseApp() checks.
 *
 * The response is the whole configuration, not just a token. An app that has
 * to make a second call to become usable can be signed in and unregistered,
 * and that state looks exactly like a phone that is broken.
 */
router.post(
  '/mobile/login',
  perAccount,
  wrap(async (req, res) => {
    const body = parse(mobileLoginSchema, req.body);
    // Staff live in their own table and are refused below, but the lookup has
    // to find them: answering "no such address" for a reseller admin typing
    // their own password would send them looking for a broken account.
    const staff = asActor(
      db.prepare('SELECT * FROM staff WHERE lower(email) = lower(?)').get(body.email),
    );
    const user =
      staff ?? db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(body.email);
    if (!user || !bcrypt.compareSync(body.password, user.password_hash)) {
      throw new HttpError(401, 'Email or password is incorrect');
    }
    if (user.status !== 'active') throw new HttpError(403, 'This account is disabled');

    // Everything past here is about whether this login has a phone, and says
    // so plainly. These are not credential failures and must not be reported
    // as one: the password was right, and somebody told "incorrect password"
    // will type it again all afternoon.
    assertCanUseApp(user);

    const { device, created } = deviceForInstall(user, body);
    db.prepare(`UPDATE users SET last_login_at = datetime('now') WHERE id = ?`).run(user.id);

    req.user = user;
    audit(req, {
      action: created ? 'auth.mobile_enrolled' : 'auth.mobile_login',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      // No credential and no install identifier in the trail. What is useful
      // here is which install, and that is the device id.
      detail: { label: device.label, sip_username: device.sip_username },
    });

    res.json({
      token: signToken(user, 'mobile', { req }),
      user: publicUser(user),
      // Everything needed to register, in the same response. See appConfig().
      config: appConfig(user, device),
    });
  }),
);

/**
 * Setting a password from a welcome link.
 *
 * Two routes, both public, because the person using them has no account they
 * can sign in to yet -- that is the whole point. What stands in for a session
 * is the token, which is an HMAC bound to the account and to its current
 * password state, so it can only ever be used once and only to *set* a
 * password. See lib/setup-token.js.
 *
 * Throttled by address on top of the limit the whole /api/auth prefix carries.
 * There is nothing to guess here -- forging a token means forging an HMAC --
 * but this is an unauthenticated route that does a bcrypt hash, which is a way
 * to make the server work for free. Its own budget rather than the prefix's,
 * because AUTH_RATE_LIMIT gets raised for a large office behind one address,
 * and widening the sign-in door for that reason should not also widen this.
 */
const setupThrottle = throttle({ name: 'password-setup', limit: 20, windowMs: 60_000 });

/**
 * Whether a link is still good, and who it is for.
 *
 * Asked before the form is shown, so somebody arriving on a dead link is told
 * why on the page rather than after typing a password twice. The name comes
 * back so the page can address them -- no secret is spent doing that, since
 * whoever holds the token had it emailed to them.
 */
router.get(
  '/set-password/:token',
  setupThrottle,
  wrap(async (req, res) => {
    const check = verifySetupToken(req.params.token);
    if (!check.ok) {
      return res.json({ data: { valid: false, reason: check.reason, expired: !!check.expired, used: !!check.used } });
    }
    res.json({ data: { valid: true, name: check.account.name, email: check.account.email } });
  }),
);

const setPasswordSchema = z.object({
  token: z.string().min(1),
  password: z.string().min(8, 'Use at least 8 characters'),
});

router.post(
  '/set-password',
  setupThrottle,
  wrap(async (req, res) => {
    const body = parse(setPasswordSchema, req.body);
    const check = verifySetupToken(body.token);
    // 410 rather than 401: the link was real, and what is wrong with it is
    // that it is finished. A 401 reads as "you are not allowed", which sends
    // somebody looking for a permission problem that does not exist.
    if (!check.ok) throw new HttpError(410, check.reason);

    const table = check.kind === 'staff' ? 'staff' : 'users';
    // Stamped in the same statement as the hash, exactly as change-password
    // does: every session issued before this instant stops working, and the
    // link itself stops verifying because its fingerprint has moved.
    db.prepare(
      `UPDATE ${table} SET password_hash = ?, password_changed_at = datetime('now') WHERE id = ?`,
    ).run(bcrypt.hashSync(body.password, 10), check.id);

    const fresh = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(check.id);
    const actor = check.kind === 'staff' ? asActor(fresh) : fresh;
    req.user = actor;
    audit(req, {
      action: 'auth.password_set',
      entity: check.kind === 'staff' ? 'staff' : 'user',
      entityId: check.id,
      detail: { email: fresh.email },
    });

    // Signed in on the spot. Having just proved they hold the address the
    // link was sent to and chosen a password, sending them to a login form to
    // type it again is a step that only ever loses people.
    //
    // A phone account gets the app audience, because it cannot use the portal
    // and a portal token would let it hold a session it can do nothing with.
    const audience = !actor.is_staff && isPhoneAccount(actor) ? 'app' : 'portal';
    res.json({
      data: {
        token: signToken(actor, audience, { req }),
        user: publicUser(actor),
        // Which door they are now behind. A phone account setting a password
        // needs to be told to open the app, not sent to the portal that will
        // refuse them.
        portal: audience === 'portal',
      },
    });
  }),
);

router.get(
  '/me',
  authenticate,
  wrap(async (req, res) => res.json({ user: publicUser(req.user) })),
);

/**
 * A zone this machine can actually convert into.
 *
 * Checked against Intl rather than a shipped list, because the list of
 * timezones is the operating system's and changes underneath us -- a name
 * validated against a hardcoded array and then rejected by Intl at render
 * time would be a preference that saves cleanly and breaks every screen.
 *
 * Empty is a legitimate value: it means "follow the account", which is how
 * somebody turns their own setting back off.
 */
const knownZone = (value) => {
  if (!value) return true;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
};

const timezoneSchema = z.object({
  timezone: z
    .string()
    .max(64)
    .refine(knownZone, 'That is not a timezone this server recognises'),
});

/**
 * The zone this person reads times in.
 *
 * Their own setting, not an administrative one: it changes what *they* see
 * and nothing else. Blank means follow the account, which is the default and
 * the way back to it.
 */
router.put(
  '/timezone',
  authenticate,
  wrap(async (req, res) => {
    const { timezone } = parse(timezoneSchema, req.body);
    // The table the account is actually in. Ids repeat across the two, so
    // updating `users` by a staff id would set an unrelated customer's
    // preference and leave the staff member's unchanged -- the same trap
    // change-password documents below.
    db.prepare(
      req.user.is_staff
        ? 'UPDATE staff SET timezone = ? WHERE id = ?'
        : 'UPDATE users SET timezone = ? WHERE id = ?',
    ).run(timezone.trim(), req.user.id);

    // Not audited. What zone somebody reads a screen in is a display
    // preference, not an action on the system, and an audit log that records
    // it is one people stop reading.
    res.json({ user: publicUser({ ...req.user, timezone: timezone.trim() }) });
  }),
);

const passwordSchema = z.object({
  current_password: z.string().min(1),
  new_password: z.string().min(8, 'Use at least 8 characters'),
});

router.post(
  '/change-password',
  authenticate,
  wrap(async (req, res) => {
    const { current_password, new_password } = parse(passwordSchema, req.body);
    if (!bcrypt.compareSync(current_password, req.user.password_hash)) {
      throw new HttpError(400, 'Current password is incorrect');
    }
    // The table the account is actually in. Ids repeat across the two, so
    // updating `users` by a staff id would set an unrelated customer's
    // password and leave the staff member's unchanged -- and both halves of
    // that are silent.
    // Stamped in the same statement as the hash. Every session issued before
    // this instant stops working -- see authenticate() -- which is the point
    // of changing a password after somebody else has had it.
    db.prepare(
      req.user.is_staff
        ? `UPDATE staff SET password_hash = ?, password_changed_at = datetime('now') WHERE id = ?`
        : `UPDATE users SET password_hash = ?, password_changed_at = datetime('now') WHERE id = ?`,
    ).run(bcrypt.hashSync(new_password, 10), req.user.id);
    audit(req, {
      action: 'auth.password_changed',
      entity: req.user.is_staff ? 'staff' : 'user',
      entityId: req.user.id,
    });
    // Including the one being used to make the change, so a fresh one comes
    // back with the response. Without it, changing your own password signs you
    // out on the next click -- which reads as the change having gone wrong and
    // teaches people not to do it.
    const fresh = db
      .prepare(req.user.is_staff ? 'SELECT * FROM staff WHERE id = ?' : 'SELECT * FROM users WHERE id = ?')
      .get(req.user.id);
    // Somebody changing their password because they were phished expects the
    // other session to end. The iat check in authenticate() already refuses
    // the old *token*; this ends the *session*, so it also disappears from the
    // list of where they are signed in rather than lingering as a live row.
    endAllSessions({
      actor: req.user.is_staff ? 'staff' : 'user',
      actorId: req.user.id,
      reason: 'password_changed',
    });
    res.json({
      ok: true,
      token: signToken(req.user.is_staff ? asActor(fresh) : fresh, req.tokenAudience ?? 'portal', { req }),
    });
  }),
);

/**
 * One-click demo logins. Only exposed when DEMO_MODE=true so a production
 * deployment can't be walked into.
 */
router.get(
  '/demo-accounts',
  wrap(async (_req, res) => {
    if (process.env.DEMO_MODE !== 'true') return res.json({ enabled: false, accounts: [] });
    const accounts = db
      .prepare(
        `SELECT u.email, u.name, u.role, r.name AS reseller, t.name AS tenant
           FROM users u
           LEFT JOIN resellers r ON r.id = u.reseller_id
           LEFT JOIN tenants   t ON t.id = u.tenant_id
          -- The seed writes admin@acme.demo.com, so the pattern has to allow
          -- something between the @ and the demo domain. '%@demo.%' matched
          -- none of them and this panel has been empty since the seed changed
          -- shape.
          WHERE u.email LIKE '%demo.com'
            -- A phone account cannot sign in here, so offering it as a
            -- one-click demo login would be offering a button that fails.
            AND u.account_kind != 'phone'
          ORDER BY CASE u.role WHEN 'super_admin' THEN 1 WHEN 'reseller_admin' THEN 2
                               WHEN 'customer_admin' THEN 3 ELSE 4 END, u.email`,
      )
      .all();
    res.json({ enabled: true, password: process.env.DEMO_PASSWORD || 'demo1234', accounts });
  }),
);

export function publicUser(u) {
  const reseller = u.reseller_id
    ? db
        .prepare(
          // A code somebody can read down a phone line. Derived from the row
          // rather than stored, so it cannot drift from the account it names
          // and there is no second thing to keep unique.
          `SELECT id, name, brand_name, brand_color,
                  'RS-' || substr('0000' || id, -4) AS code
             FROM resellers WHERE id=?`,
        )
        .get(u.reseller_id)
    : null;
  const tenant = u.tenant_id
    ? db
        .prepare('SELECT id, name, slug, status, plan_id, timezone FROM tenants WHERE id=?')
        .get(u.tenant_id)
    : null;
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    reseller_id: u.reseller_id,
    can_price: u.can_price ?? 0,
    account_kind: u.account_kind ?? 'portal',
    // Which portal this login belongs in: staff get the reseller/platform
    // console, everyone else the PBX for their account.
    is_staff: !!u.is_staff,
    tenant_id: u.tenant_id,
    reseller,
    tenant,
    // What zone this person reads times in, and whether they picked it.
    //
    // Two fields rather than one because the screen has to be able to say
    // *why* it is showing Eastern -- "your account is in New York" and "you
    // chose New York" are different answers, and only one of them is a thing
    // somebody would think to go and change.
    timezone: viewerTimezone(u, tenant),
    timezone_own: u.timezone || '',
    last_login_at: u.last_login_at,
    // Whether this login has a second factor. The secret and the backup code
    // hashes never leave the server -- this is only what the screen needs to
    // decide between "set one up" and "remove it".
    mfa_enabled: !!u.mfa_enabled,
  };
}

/**
 * The zone one signed-in person reads timestamps in.
 *
 * Everything the API returns is UTC, and the portal used to render all of it
 * in whatever zone the browser was in. That is right often enough to hide how
 * wrong it is the rest of the time: a technician in Denver reading a Boston
 * customer's call history sees times two hours off the ones the customer is
 * describing down the phone, with nothing on screen suggesting the two
 * disagree.
 *
 * The account's zone is the fallback rather than the browser's, because on a
 * phone system that is the zone the calls actually happened in -- and it is
 * the same for everyone looking at the account, which is what makes two
 * people able to talk about one call. Somebody who wants their own says so.
 *
 * Platform and reseller staff have no single account, so they fall through to
 * PLATFORM_TIMEZONE. They are the people most likely to set their own.
 */
export function viewerTimezone(u, tenant = null) {
  const own = String(u?.timezone ?? '').trim();
  if (own) return own;
  const account = tenant ?? (u?.tenant_id
    ? db.prepare('SELECT timezone FROM tenants WHERE id=?').get(u.tenant_id)
    : null);
  return account?.timezone || process.env.PLATFORM_TIMEZONE || 'America/New_York';
}
