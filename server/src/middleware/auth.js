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

const RANK = { customer_user: 1, customer_admin: 2, reseller_admin: 3, super_admin: 4 };

/** requireRole('reseller_admin') also admits super_admin. */
export function requireRole(...roles) {
  const floor = Math.min(...roles.map((r) => RANK[r] ?? 99));
  return (req, _res, next) => {
    if ((RANK[req.user.role] ?? 0) < floor) {
      return next(new HttpError(403, 'Insufficient permissions for this action'));
    }
    next();
  };
}
