import jwt from 'jsonwebtoken';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';

export const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-secret-change-me';
export const TOKEN_TTL = process.env.TOKEN_TTL || '12h';

export function signToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      role: user.role,
      reseller_id: user.reseller_id ?? null,
      tenant_id: user.tenant_id ?? null,
    },
    JWT_SECRET,
    { expiresIn: TOKEN_TTL },
  );
}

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

  // Re-read the user so role/status changes take effect without waiting for
  // the token to expire.
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(claims.sub);
  if (!user) return next(new HttpError(401, 'Account no longer exists'));
  if (user.status !== 'active') return next(new HttpError(403, 'Account is disabled'));

  req.user = user;
  next();
}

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
