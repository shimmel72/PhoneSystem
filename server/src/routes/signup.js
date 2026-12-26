import { Router } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse, signInPassword } from '../lib/http.js';
import { newPassword, refusePersonalPassword } from '../lib/password-rules.js';
import { audit } from '../lib/audit.js';
import { throttle } from '../middleware/throttle.js';
import { platformSetting } from '../lib/platform-settings.js';
import { uniqueSlug } from '../lib/slug.js';
import { createDefaultOrbit } from '../lib/parking.js';
import { escapeHtml, p as para, renderEmail } from '../lib/email-layout.js';
import { brandForTenant } from '../services/branding.js';
import { giveAccountTrunk } from '../services/account-trunk.js';
import { sendQuietly } from '../services/account-notices.js';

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

const baseUrl = () => String(process.env.PUBLIC_BASE_URL ?? '').replace(/\/$/, '');
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');

/** Seats a sign-up may fill before staff have checked it. */
export const SIGNUP_SEATS = 3;

/**
 * Sign-ups never confirmed within a day go, with the account they made, so
 * an address typed by somebody who does not own it is free again tomorrow.
 */
export function purgeStaleSignups() {
  try {
    const stale = db
      .prepare("SELECT tenant_id FROM signup_confirmations WHERE created_at < datetime('now', '-1 day')")
      .all();
    for (const { tenant_id } of stale) {
      db.transaction(() => {
        db.prepare("DELETE FROM tenants WHERE id = ? AND restricted_by = 'signup' AND status = 'trial'").run(tenant_id);
        db.prepare('DELETE FROM users WHERE tenant_id = ?').run(tenant_id);
        db.prepare('DELETE FROM signup_confirmations WHERE tenant_id = ?').run(tenant_id);
      })();
    }
  } catch {}
}

export const signupState = () => {
  const on = platformSetting('signup_enabled') === '1' && Boolean(baseUrl());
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
  password: newPassword().max(200),
});

router.post(
  '/',
  throttle({ name: 'signup', limit: Number(process.env.SIGNUP_RATE_LIMIT || 5), windowMs: 60 * 60_000 }),
  wrap(async (req, res) => {
    const state = signupState();
    if (!state.enabled) throw new HttpError(404, 'Sign-up is not open. Contact us to open an account.');
    const body = parse(signupSchema, req.body ?? {}, signInPassword);
    refusePersonalPassword(body.password, [body.name, body.email, body.company, body.phone.replace(/\D/g, '')]);
    purgeStaleSignups();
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
                                calling_restricted, restricted_at, restricted_by, restricted_reason, max_subscriptions)
           VALUES (?, ?, ?, ?, ?, ?, 'trial', 1, datetime('now'), 'signup', ?, ${SIGNUP_SEATS})`,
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
        `INSERT INTO users (email, name, password_hash, role, reseller_id, tenant_id, status)
         VALUES (?, ?, ?, 'customer_admin', ?, ?, 'disabled')`,
      ).run(email, body.name, bcrypt.hashSync(body.password, 10), state.reseller_id, id);
      db.prepare(
        `INSERT INTO tenant_kyc (tenant_id, business_name, contact_name, contact_email, contact_phone, notes, updated_by)
         VALUES (?, ?, ?, ?, ?, 'Given at self-service sign-up; not yet checked.', 'signup')`,
      ).run(id, body.company, body.name, email, body.phone);
      createDefaultOrbit(id);
      return id;
    })();
    const token = crypto.randomBytes(24).toString('base64url');
    const userId = db.prepare('SELECT id FROM users WHERE tenant_id = ?').get(tenantId).id;
    db.prepare('INSERT INTO signup_confirmations (token_hash, user_id, tenant_id) VALUES (?, ?, ?)').run(sha(token), userId, tenantId);
    const link = `${baseUrl()}/signup?confirm=${token}`;
    const { brand } = brandForTenant(tenantId);
    sendQuietly(
      {
        to: email,
        subject: 'Confirm your email to open your account',
        text: `Hello ${body.name},\n\nTo finish opening the account for ${body.company}, confirm this is your email address:\n\n${link}\n\nThe link works for a day. If you did not ask for this, ignore this email and nothing more happens.\n`,
        html: renderEmail({
          brand,
          subject: 'Confirm your email to open your account',
          title: 'Confirm your email',
          body: [
            para(`To finish opening the account for ${escapeHtml(body.company)}, confirm this is your email address.`),
            para(`<a href="${escapeHtml(link)}">Confirm my email</a>`),
            para('The link works for a day. If you did not ask for this, ignore this email and nothing more happens.', { size: 13 }),
          ].join(''),
        }),
      },
      `signup confirmation ${tenantId}`,
    );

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
          'Nearly done: we have emailed you a link. Follow it within a day to confirm your address, then sign in to ' +
          'set up your account. Calls to outside numbers open once we have checked your business details.',
      },
    });
  }),
);

/** The link from the confirmation email: switches the login on. */
router.post(
  '/confirm',
  throttle({ name: 'signup-confirm', limit: 30, windowMs: 60 * 60_000 }),
  wrap(async (req, res) => {
    const { token } = parse(z.object({ token: z.string().min(10).max(200) }), req.body ?? {});
    purgeStaleSignups();
    const row = db.prepare('SELECT * FROM signup_confirmations WHERE token_hash = ?').get(sha(token));
    if (!row) throw new HttpError(404, 'That link has expired or was already used. Sign up again if you need to.');
    db.transaction(() => {
      db.prepare("UPDATE users SET status = 'active' WHERE id = ? AND tenant_id = ?").run(row.user_id, row.tenant_id);
      db.prepare('DELETE FROM signup_confirmations WHERE token_hash = ?').run(sha(token));
    })();
    audit(req, { action: 'signup.confirmed', entity: 'tenant', entityId: row.tenant_id, tenantId: row.tenant_id });
    // The account's carrier trunk, as every other account gets. Now rather
    // than when the form was filled in, so a form filled in by nobody real
    // leaves nothing behind at the carrier. Calling stays restricted until
    // staff have checked the business: until then the trunk carries 911,
    // 933, 988 and 711 and nothing else. Not waited for -- the person at the
    // other end confirmed an email address, and a slow carrier is not theirs
    // to sit through.
    giveAccountTrunk(req, row.tenant_id).then(({ warning }) => {
      if (warning) console.error(`[signup] account ${row.tenant_id}: ${warning}`);
    });
    res.json({ data: { confirmed: true, message: 'Your email is confirmed. Sign in to set up your account.' } });
  }),
);
