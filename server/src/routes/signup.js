import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse, signInPassword } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { throttle } from '../middleware/throttle.js';
import { platformSetting } from '../lib/platform-settings.js';
import { uniqueSlug } from '../lib/slug.js';
import { createDefaultOrbit } from '../lib/parking.js';

/**
 * A business signing itself up, when the operator allows it.
 *
 * Off until the operator turns it on under Settings → System, and then it
 * makes a trial account under the reseller the operator chose, with one
 * administrator login, and nothing that can place an outside call: the
 * account starts with calling restricted (the same restriction collections
 * uses, which never touches 911, 933, 988 or 711) until platform staff have
 * checked who the business is and marked its know-your-customer record
 * verified, which lifts it. What they told us becomes that record, ready for
 * the identifier to be added and checked.
 *
 * Answered without a session, so it is limited per address and says only
 * what the form needs.
 */
export const router = Router();

export const SIGNUP_REASON = 'Self-service sign-up awaiting approval by platform staff';

export const signupState = () => {
  const on = platformSetting('signup_enabled') === '1';
  const resellerId = Number(platformSetting('signup_reseller_id')) || null;
  const reseller = resellerId ? db.prepare('SELECT id FROM resellers WHERE id = ?').get(resellerId) : null;
  return { enabled: Boolean(on && reseller), reseller_id: reseller ? reseller.id : null };
};

router.get(
  '/',
  wrap(async (_req, res) => {
    res.json({ data: { enabled: signupState().enabled } });
  }),
);

const signupSchema = z.object({
  company: z.string().trim().min(2, 'Enter the business name').max(120),
  name: z.string().trim().min(2, 'Enter your name').max(120),
  email: z.string().trim().email('Enter a valid email address').max(200),
  phone: z.string().trim().min(7, 'Enter a phone number we can reach you on').max(40),
  password: z.string().min(10, 'Use at least 10 characters').max(200),
});

router.post(
  '/',
  throttle({ name: 'signup', limit: Number(process.env.SIGNUP_RATE_LIMIT || 5), windowMs: 60 * 60_000 }),
  wrap(async (req, res) => {
    const state = signupState();
    if (!state.enabled) throw new HttpError(404, 'Sign-up is not open. Contact us to open an account.');
    const body = parse(signupSchema, req.body ?? {}, signInPassword);
    const email = body.email.toLowerCase();
    const taken =
      db.prepare('SELECT 1 FROM users WHERE lower(email) = ?').get(email) ||
      db.prepare('SELECT 1 FROM staff WHERE lower(email) = ?').get(email);
    if (taken) {
      throw new HttpError(409, 'That email address already has a login. Sign in, or use "Forgot password?" on the sign-in page.');
    }

    const slug = uniqueSlug(body.company, (s) => db.prepare('SELECT 1 FROM tenants WHERE slug = ?').get(s));
    const tenantId = db.transaction(() => {
      const id = db
        .prepare(
          `INSERT INTO tenants (reseller_id, name, slug, sip_domain, billing_email, phone, status,
                                calling_restricted, restricted_at, restricted_by, restricted_reason)
           VALUES (?, ?, ?, ?, ?, ?, 'trial', 1, datetime('now'), 'signup', ?)`,
        )
        .run(
          state.reseller_id,
          body.company,
          slug,
          `${slug}.${process.env.SIP_ROOT_DOMAIN || 'sip.example.com'}`,
          email,
          body.phone,
          SIGNUP_REASON,
        ).lastInsertRowid;
      db.prepare(
        `INSERT INTO users (email, name, password_hash, role, reseller_id, tenant_id)
         VALUES (?, ?, ?, 'customer_admin', ?, ?)`,
      ).run(email, body.name, bcrypt.hashSync(body.password, 10), state.reseller_id, id);
      db.prepare(
        `INSERT INTO tenant_kyc (tenant_id, business_name, contact_name, contact_email, contact_phone, notes, updated_by)
         VALUES (?, ?, ?, ?, ?, 'Given at self-service sign-up; not yet checked.', 'signup')`,
      ).run(id, body.company, body.name, email, body.phone);
      createDefaultOrbit(id);
      return id;
    })();

    audit(req, {
      action: 'signup.created',
      entity: 'tenant',
      entityId: tenantId,
      tenantId,
      detail: { company: body.company, email },
    });
    res.status(201).json({
      data: {
        created: true,
        message:
          'Your account is made: sign in to set it up. Calls to outside numbers open once we have checked your ' +
          'business details, and we will be in touch about that. Give each phone its 911 address as you add it.',
      },
    });
  }),
);
