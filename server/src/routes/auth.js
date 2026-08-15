import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/index.js';
import { signToken, authenticate } from '../middleware/auth.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';

export const router = Router();

const loginSchema = z.object({
  email: z.string().email('Enter a valid email address'),
  password: z.string().min(1, 'Password is required'),
});

router.post(
  '/login',
  wrap(async (req, res) => {
    const { email, password } = parse(loginSchema, req.body);
    const user = db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(email);
    // Constant-ish response: never reveal whether the address exists.
    if (!user || !bcrypt.compareSync(password, user.password_hash)) {
      throw new HttpError(401, 'Email or password is incorrect');
    }
    if (user.status !== 'active') throw new HttpError(403, 'This account is disabled');

    db.prepare(`UPDATE users SET last_login_at = datetime('now') WHERE id = ?`).run(user.id);
    req.user = user;
    audit(req, { action: 'auth.login', entity: 'user', entityId: user.id });

    res.json({ token: signToken(user), user: publicUser(user) });
  }),
);

router.get(
  '/me',
  authenticate,
  wrap(async (req, res) => res.json({ user: publicUser(req.user) })),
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
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(
      bcrypt.hashSync(new_password, 10),
      req.user.id,
    );
    audit(req, { action: 'auth.password_changed', entity: 'user', entityId: req.user.id });
    res.json({ ok: true });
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
          WHERE u.email LIKE '%@demo.%'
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
    ? db.prepare('SELECT id, name, slug, status, plan_id FROM tenants WHERE id=?').get(u.tenant_id)
    : null;
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    reseller_id: u.reseller_id,
    can_price: u.can_price ?? 0,
    tenant_id: u.tenant_id,
    reseller,
    tenant,
    last_login_at: u.last_login_at,
  };
}
