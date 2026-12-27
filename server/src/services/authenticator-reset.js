import { z } from 'zod';
import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import { confirmSelf, confirmsBy } from '../lib/confirm-self.js';
import { HttpError, parse, signInPassword } from '../lib/http.js';
import { forgetNumber } from '../lib/mfa-sms.js';
import { endAllSessions } from '../lib/sessions.js';
import { forgetAllDevices } from '../lib/trusted-devices.js';
import { throttle } from '../middleware/throttle.js';
import { noticeOfChange, noticeToOthers } from './account-notices.js';

/**
 * Taking the authenticator off somebody else's login, because the phone it
 * was on is lost and so are the backup codes.
 *
 * It is the one way past two-step sign-in, so it is made hard to use quietly:
 *
 *   - a full administrator of the same account does it, for somebody else and
 *     never for themselves, and types their own password and code;
 *   - staff from outside the account write down who asked and how they made
 *     sure of it, and for the only administrator of an account say that the
 *     emergency procedure was followed (docs/break-glass.md);
 *   - every session of that login ends, and its remembered browsers;
 *   - the person is emailed, and so is every other administrator.
 *
 * It gives nobody a way in by itself: the password is still needed, and the
 * next sign-in cannot go on without setting up a new authenticator. That is
 * so on a server that does not ask for one of everybody too (mfa_must_enrol).
 *
 * `kind` always travels with the id. The same number is one person in `users`
 * and another in `staff`.
 */
const TABLE = { user: 'users', staff: 'staff' };

const emails = (sql, ...args) => db.prepare(sql).all(...args).map((r) => r.email);

/** The other people who administer what this login belongs to. */
function otherAdministrators(kind, target) {
  if (kind === 'user') {
    if (!target.tenant_id) return [];
    return emails(
      "SELECT email FROM users WHERE tenant_id = ? AND role = 'customer_admin' AND status = 'active' AND id != ? ORDER BY id",
      target.tenant_id, target.id,
    );
  }
  return emails(
    `SELECT email FROM staff WHERE status = 'active' AND id != ?
        AND (role = 'super_admin' OR (role = 'reseller_admin' AND reseller_id = ?)) ORDER BY id`,
    target.id, target.reseller_id ?? 0,
  );
}

/** What the screen says before it is done, from the same questions the reset asks. */
export function aboutReset(req, kind, target) {
  const others = otherAdministrators(kind, target);
  const outside = kind === 'user' && Boolean(req.user.is_staff);
  return {
    name: target.name,
    email: target.email,
    has_authenticator: Boolean(target.mfa_enabled || target.mfa_sms_enabled),
    yourself: isSelf(req, kind, target),
    outside,
    only_administrator: outside && target.role === 'customer_admin' && target.status === 'active' && !others.length,
    others_told: others.length,
    confirm_by: confirmsBy(req.user),
  };
}

const isSelf = (req, kind, target) => (req.user.is_staff ? 'staff' : 'user') === kind && Number(req.user.id) === Number(target.id);

const schema = z.object({
  password: z.string().min(1, 'Type your own password'),
  code: z.string().trim().min(6, 'Type the code from your own authenticator app').max(20),
  asked_by: z.string().trim().max(200).default(''),
  identified_by: z.string().trim().max(500).default(''),
  procedure_followed: z.boolean().default(false),
});

/** Guessing the password or the code of the person who is asking. */
export const resetThrottle = throttle({
  name: 'authenticator-reset',
  limit: 10,
  windowMs: 60_000,
  keyBy: (r) => `${r.user.is_staff ? 'staff' : 'user'}:${r.user.id}`,
});

/** `target` has been looked up by the route, which also decided that it is this person's to change. */
export function resetAuthenticator(req, kind, target) {
  const about = aboutReset(req, kind, target);
  if (about.yourself) {
    throw new HttpError(409, 'You cannot reset your own two-step sign-in. If you still have your authenticator, make new backup codes under Settings; if not, ask another administrator.');
  }
  if (!about.has_authenticator) {
    throw new HttpError(409, 'This login has no two-step sign-in to reset.');
  }
  const body = parse(schema, req.body, signInPassword);
  if (about.outside) {
    const missing = {};
    if (body.asked_by.length < 3) missing.asked_by = 'Write the name of the person who asked';
    if (body.identified_by.length < 10) missing.identified_by = 'Write how you made sure of who they are: which number you called, and what they told you';
    if (about.only_administrator && !body.procedure_followed) {
      missing.procedure_followed = 'This is the only administrator of the account. Follow the emergency procedure first';
    }
    if (Object.keys(missing).length) {
      throw new HttpError(422, about.only_administrator && missing.procedure_followed
        ? 'This is the only administrator of the account, so nobody there can see a mistake. Follow the emergency procedure first, and say that you did.'
        : 'Write down who asked, and how you made sure of it.', missing);
    }
  }
  confirmSelf(req, body);

  const who = { ...target, is_staff: kind === 'staff' };
  const forgotten = db.transaction(() => {
    db.prepare(
      `UPDATE ${TABLE[kind]} SET mfa_secret = '', mfa_enabled = 0, mfa_backup_codes = '', mfa_enrolled_at = NULL,
              mfa_must_enrol = 1 WHERE id = ?`,
    ).run(target.id);
    // The number for codes was most likely on the same phone.
    forgetNumber(who);
    endAllSessions({ actor: kind, actorId: target.id, reason: 'mfa_reset' });
    return forgetAllDevices(who, 'mfa_reset');
  })();

  audit(req, {
    action: `${kind}.authenticator_reset`,
    entity: kind,
    entityId: target.id,
    tenantId: kind === 'user' ? target.tenant_id : null,
    detail: {
      email: target.email,
      devices_forgotten: forgotten,
      ...(about.outside
        ? { asked_by: body.asked_by, identified_by: body.identified_by, only_administrator: about.only_administrator, ...(about.only_administrator ? { emergency_procedure_followed: true } : {}) }
        : {}),
    },
  });

  noticeOfChange({ kind, id: target.id, change: 'mfa_reset', actor: req.user });
  const others = otherAdministrators(kind, target);
  if (about.only_administrator) {
    // Nobody else at the account to see it: the billing contact, and when a
    // reseller did it, the people who run the platform.
    others.push(...emails('SELECT billing_email AS email FROM tenants WHERE id = ?', target.tenant_id));
    if (req.user.role !== 'super_admin') {
      others.push(...emails("SELECT email FROM staff WHERE role = 'super_admin' AND status = 'active' ORDER BY id"));
    }
  }
  noticeToOthers({ kind, id: target.id, change: 'mfa_reset_other', actor: req.user, recipients: others });
  return { ok: true, others_told: about.others_told };
}
