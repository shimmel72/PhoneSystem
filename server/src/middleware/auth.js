import jwt from 'jsonwebtoken';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';

export const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-secret-change-me';
export const TOKEN_TTL = process.env.TOKEN_TTL || '12h';

/**
 * `audience` records which door the token came in by: the portal, or the
 * desktop app. It is on the token rather than inferred from the role because
 * the two populations are told apart at the door, and a token should say what
 * it was issued for rather than leave that to be reconstructed.
 */
export function signToken(user, audience = 'portal') {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      role: user.role,
      reseller_id: user.reseller_id ?? null,
      tenant_id: user.tenant_id ?? null,
      aud_kind: audience,
      // Which table `sub` is an id in. Both tables autoincrement from 1, so
      // id 3 exists in each and means different people -- without this a
      // token would be resolved against whichever table was looked in first.
      actor: user.is_staff ? 'staff' : 'user',
    },
    JWT_SECRET,
    { expiresIn: TOKEN_TTL },
  );
}

/**
 * A staff row, shaped like the user object the rest of the code expects.
 *
 * `tenant_id` is always null: staff belong to the platform or to a reseller,
 * never to a customer. `is_staff` is what everything else keys off, and it is
 * set here rather than inferred from the role so there is one place that
 * decides.
 */
export const asActor = (row) => (row ? { ...row, tenant_id: null, is_staff: true } : row);

/** Populates req.user from the bearer token. 401s when absent or stale. */
export function authenticate(req, _res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return next(new HttpError(401, 'Authentication required'));

  let claims;
  try {
    claims = jwt.verify(token, JWT_SECRET);
  } catch {
    return next(new HttpError(401, 'Session expired or invalid'));
  }

  // A token issued before staff and users were separate tables cannot be
  // resolved safely: it carries an id with no table, both tables number from
  // 1, so id 3 could be the reseller admin it was issued to or an unrelated
  // customer user. Signing those sessions out is a re-login after an upgrade;
  // guessing would authenticate somebody as a person they are not.
  if (claims.actor !== 'staff' && claims.actor !== 'user') {
    return next(new HttpError(401, 'Session predates a security change -- please sign in again'));
  }

  // Re-read the account so role/status changes take effect without waiting
  // for the token to expire -- from the table the token says it is in, never
  // by searching both. Ids repeat across the two tables, so a token resolved
  // against the wrong one is somebody else's session.
  const user =
    claims.actor === 'staff'
      ? asActor(db.prepare('SELECT * FROM staff WHERE id = ?').get(claims.sub))
      : db.prepare('SELECT * FROM users WHERE id = ?').get(claims.sub);
  if (!user) return next(new HttpError(401, 'Account no longer exists'));
  if (user.status !== 'active') return next(new HttpError(403, 'Account is disabled'));

  // A session older than the account's last password change is over.
  //
  // The account is re-read above so a disabled account or a changed role takes
  // effect at once, and a changed password should be no different -- it was
  // the one thing that did not. Somebody who changes their password because
  // they were phished expects that to end the other session, and it did not:
  // the stolen token stayed good for the rest of its twelve hours.
  //
  // Compared in whole seconds, because `iat` only has whole seconds. A token
  // issued *in* the second the password changed is kept and one issued before
  // it is not -- which is the grain the evidence actually has, and it is the
  // right way round: the change-password route mints a replacement immediately
  // after the update, and a stricter comparison would sometimes kill the token
  // it had just handed back.
  //
  // The stamp is SQLite's `datetime('now')` -- UTC, with a space rather than a
  // T -- so the Z is what makes Date.parse read it as UTC instead of as local
  // time. Without it a server west of Greenwich would treat every change as
  // hours in the future and sign nobody out; east of it, everybody.
  const changedAt = user.password_changed_at ? Date.parse(user.password_changed_at + 'Z') : NaN;
  if (
    Number.isFinite(changedAt) &&
    Number.isFinite(claims.iat) &&
    claims.iat < Math.floor(changedAt / 1000)
  ) {
    return next(new HttpError(401, 'Your password was changed -- please sign in again'));
  }

  req.user = user;
  req.tokenAudience = claims.aud_kind ?? 'portal';
  next();
}

/**
 * Which kind of account this is.
 *
 * A phone account is somebody who has an extension and signs in to the
 * desktop app. A portal account administers the system. They share a table --
 * a phone account is the seat, holds the plan, and is what billing counts --
 * and they do not share a login screen.
 */
export const isPhoneAccount = (user) => (user.account_kind ?? 'portal') === 'phone';

/**
 * Roles, ranked, so requireRole('reseller_admin') also admits super_admin.
 *
 * `reseller_tech` sits level with reseller_admin on purpose: it is the same
 * job on the same book of customers -- provisioning, numbers, devices, calls.
 * What it is not is the commercial side, and that is a different question
 * from rank, so it is answered by a capability below rather than by putting
 * the role a rung lower. A rung lower would take away the technical work too.
 */
const RANK = {
  customer_user: 1,
  customer_admin: 2,
  reseller_tech: 3,
  reseller_admin: 3,
  super_admin: 4,
};

/** requireRole('reseller_admin') also admits super_admin. */
/**
 * What a login may do that its rank does not settle.
 *
 * `pricing` is what a reseller's technical staff do not get by default:
 * quotes, margin, and the wholesale price behind a plan. They can read the
 * plans they provision customers onto -- a technician assigning somebody a
 * seat has to know which seat -- and they cannot see what it costs, price a
 * new one, or send a quote.
 *
 * A reseller administrator can grant it per person, because in a small shop
 * the same person does both jobs, and refusing to allow that would only mean
 * everyone gets an administrator account instead.
 */
export const CAPABILITIES = {
  pricing: (user) =>
    user.role === 'super_admin' ||
    user.role === 'reseller_admin' ||
    (user.role === 'reseller_tech' && !!user.can_price),
  // Making and changing logins, including granting the capability above. Kept
  // away from technical staff for the obvious reason: a login that can grant
  // itself a capability does not really lack it.
  manage_staff: (user) => user.role === 'super_admin' || user.role === 'reseller_admin',
};

export function can(user, capability) {
  const check = CAPABILITIES[capability];
  if (!check) throw new Error(`Unknown capability: ${capability}`);
  return check(user);
}

export function requireCapability(capability) {
  return (req, _res, next) => {
    if (can(req.user, capability)) return next();
    next(
      new HttpError(
        403,
        capability === 'pricing'
          ? 'Your account does not have pricing access. A reseller administrator can turn it on.'
          : 'Insufficient permissions for this action',
      ),
    );
  };
}

export function requireRole(...roles) {
  const floor = Math.min(...roles.map((r) => RANK[r] ?? 99));
  return (req, _res, next) => {
    if ((RANK[req.user.role] ?? 0) < floor) {
      return next(new HttpError(403, 'Insufficient permissions for this action'));
    }
    next();
  };
}
