import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/index.js';
import { signToken, authenticate, isPhoneAccount, asActor } from '../middleware/auth.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { throttle } from '../middleware/throttle.js';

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
const perAccount = throttle({
  name: 'login-account',
  limit: 10,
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

    res.json({ token: signToken(user, 'portal'), user: publicUser(user) });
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

    res.json({ token: signToken(user, 'app'), user: publicUser(user) });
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
    res.json({
      ok: true,
      token: signToken(req.user.is_staff ? asActor(fresh) : fresh, req.tokenAudience ?? 'portal'),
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
