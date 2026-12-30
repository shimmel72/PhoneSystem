import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse, optionalId, signInPassword } from '../lib/http.js';
import { portalName } from '../lib/brand.js';
import { newPassword, refusePersonalPassword } from '../lib/password-rules.js';
import { audit } from '../lib/audit.js';
import { sendWelcome } from '../services/user-welcome.js';
import { noticeOfChange } from '../services/account-notices.js';
import { spendResetToken } from '../lib/setup-token.js';
import { aboutReset, resetAuthenticator, resetThrottle } from '../services/authenticator-reset.js';
import { assertNotLastOperator } from '../lib/last-admin.js';
import { endAllSessions } from '../lib/sessions.js';
import { PLATFORM_ROLES, isLimitedRole, staffAsKept, statusToKeep } from '../lib/platform-policy.js';

/**
 * Platform and reseller logins.
 *
 * The people who run the service, as opposed to the people who use it. They
 * used to be rows in `users` with a different role, which meant every screen
 * that listed a company's people had to remember to filter them out, and one
 * that forgot showed a reseller admin among a customer's staff.
 *
 * Nothing here can reach a customer's phone system: staff hold no extension,
 * no device and no mailbox. What they hold is a book of customers, and that
 * is decided by `reseller_id`.
 */
export const router = Router();

const RANK = {
  reseller_tech: 3,
  reseller_admin: 3,
  // Support, Billing and Read-only are the platform's own people, so only the
  // platform hands them out, however little they may do.
  platform_support: 4,
  platform_billing: 4,
  platform_readonly: 4,
  super_admin: 4,
};

/** Staff of the platform itself, who are on no reseller's book. */
const isPlatformRole = (role) => role === 'super_admin' || isLimitedRole(role);

const staffSchema = z.object({
  email: z.string().email(),
  name: z.string().min(1),
  password: newPassword(),
  role: z.enum(['super_admin', ...Object.keys(PLATFORM_ROLES), 'reseller_admin', 'reseller_tech']),
  reseller_id: optionalId(),
  can_price: z.coerce.boolean().optional(),
  status: z.enum(['active', 'disabled']).optional(),
});

/** Staff may only act on staff at or below their own rank. */
function assertRank(req, role) {
  if (!(RANK[role] <= RANK[req.user.role])) {
    throw new HttpError(403, 'You cannot grant more access than your own');
  }
}

function loadStaff(req) {
  const row = staffAsKept(db.prepare('SELECT * FROM staff WHERE id = ?').get(Number(req.params.id)));
  if (!row) throw new HttpError(404, 'Staff account not found');
  // A reseller sees their own people and nobody else's. 404 rather than 403,
  // the same rule as every other tenancy boundary here: whether an account
  // exists on another reseller is not something to confirm.
  if (!req.user.is_staff) throw new HttpError(404, 'Staff account not found');
  if (req.user.role !== 'super_admin' && row.reseller_id !== req.user.reseller_id) {
    throw new HttpError(404, 'Staff account not found');
  }
  return row;
}

/** The company somebody is staff at, for a password that must not be built on it. */
const companyOf = (resellerId) =>
  resellerId ? db.prepare('SELECT name FROM resellers WHERE id = ?').get(resellerId)?.name : portalName();

/**
 * A login as a list or an answer shows it. Never the password's hash, not even
 * to the platform operator, and nothing of the second step either: a
 * technician reads this list, and the hash of a backup code is short enough
 * to be worked out by somebody who has it.
 */
const shown = (row) => {
  const { password_hash, mfa_secret, mfa_backup_codes, ...s } = staffAsKept(row);
  return { ...s, two_step: s.mfa_enabled || s.mfa_sms_enabled ? 1 : 0 };
};

const requireStaff = (req) => {
  // By name: a role this page has never heard of is on no reseller's book, and
  // so is a full administrator, which made each the other's to manage.
  if (!req.user.is_staff || !['super_admin', 'reseller_admin', 'reseller_tech'].includes(req.user.role)) {
    throw new HttpError(403, 'This is a platform and reseller area');
  }
};

router.get(
  '/',
  wrap(async (req, res) => {
    requireStaff(req);
    const rows =
      req.scope.unbounded
        ? db
            .prepare(
              `SELECT s.*, r.name AS reseller_name FROM staff s
                 LEFT JOIN resellers r ON r.id = s.reseller_id ORDER BY s.name`,
            )
            .all()
        : db
            .prepare(
              `SELECT s.*, r.name AS reseller_name FROM staff s
                 LEFT JOIN resellers r ON r.id = s.reseller_id
                WHERE s.reseller_id = ? ORDER BY s.name`,
            )
            .all(req.scope.resellerId);
    res.json({ data: rows.map(shown) });
  }),
);

router.post(
  '/',
  wrap(async (req, res) => {
    requireStaff(req);
    if (req.user.role === 'reseller_tech') {
      throw new HttpError(403, 'A technician cannot create logins');
    }
    const body = parse(staffSchema, req.body, signInPassword);
    assertRank(req, body.role);

    // A reseller's people are theirs; only the platform operator places
    // somebody on another reseller's book.
    const resellerId =
      req.user.role === 'super_admin'
        ? (isPlatformRole(body.role) ? null : body.reseller_id)
        : req.user.reseller_id;
    if (!isPlatformRole(body.role) && !resellerId) {
      throw new HttpError(400, 'A reseller login needs a reseller');
    }
    if (db.prepare('SELECT 1 FROM staff WHERE lower(email) = lower(?)').get(body.email)) {
      throw new HttpError(409, 'That email address already has a staff login');
    }
    refusePersonalPassword(body.password, [body.name, body.email, companyOf(resellerId)]);

    const info = db
      .prepare(
        `INSERT INTO staff (email, name, password_hash, role, reseller_id, can_price, status)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(
        body.email,
        body.name,
        bcrypt.hashSync(body.password, 10),
        body.role,
        resellerId ?? null,
        // Only a technician carries this, and only when granted.
        body.role === 'reseller_tech' && body.can_price ? 1 : 0,
        statusToKeep(body.role, body.status ?? 'active'),
      );

    // Told they have an account, with a link to set their own password.
    // Awaited rather than left running, so the response says what actually
    // happened: an administrator shown "created" has no way of knowing the
    // mail server refused it, and the person it was for is the last to find
    // out. It cannot fail the creation -- sendWelcome records its own errors.
    const welcome = await sendWelcome(info.lastInsertRowid, {
      kind: 'staff',
      invitedBy: req.user.name || req.user.email,
      password: body.password,
    });

    audit(req, {
      action: 'staff.created',
      entity: 'staff',
      entityId: info.lastInsertRowid,
      detail: { email: body.email, role: body.role, welcome: welcome.status },
    });
    const created = shown(db.prepare('SELECT * FROM staff WHERE id=?').get(info.lastInsertRowid));
    res.status(201).json({ data: { ...created, welcome } });
  }),
);

/**
 * Sends the welcome email again.
 *
 * For the batch created while the mail server was down, absent or
 * misconfigured: the logins are all there, all marked never emailed, and
 * after the fix somebody needs a way to actually tell those people. A fresh
 * setup link goes with it -- the one in the original message may well have
 * expired by the time anybody notices.
 */
router.post(
  '/:id/welcome',
  wrap(async (req, res) => {
    requireStaff(req);
    if (req.user.role === 'reseller_tech') {
      throw new HttpError(403, 'A technician cannot send welcome emails');
    }
    const target = loadStaff(req);
    const welcome = await sendWelcome(target.id, {
      kind: 'staff',
      invitedBy: req.user.name || req.user.email,
    });
    audit(req, {
      action: 'staff.welcome_sent',
      entity: 'staff',
      entityId: target.id,
      detail: { to: target.email, result: welcome.status, error: welcome.error },
    });
    res.json({ data: { ...welcome, email: target.email } });
  }),
);

router.patch(
  '/:id',
  wrap(async (req, res) => {
    requireStaff(req);
    if (req.user.role === 'reseller_tech') {
      throw new HttpError(403, 'A technician cannot change logins');
    }
    const target = loadStaff(req);
    const body = parse(staffSchema.partial().omit({ password: true }), req.body);

    // As on the create above, ignoring case, as signing in compares it; only
    // when the address is being changed (see the same check in routes/users.js).
    if (
      body.email !== undefined &&
      body.email !== target.email &&
      db.prepare('SELECT 1 FROM staff WHERE lower(email) = lower(?) AND id != ?').get(body.email, target.id)
    ) {
      throw new HttpError(409, 'That email address already has a staff login');
    }

    const sets = [];
    const params = [];
    for (const key of ['email', 'name']) {
      if (body[key] !== undefined) (sets.push(`${key} = ?`), params.push(body[key]));
    }
    // With the role as well, because how "on" is written down follows it.
    if (body.status !== undefined || body.role !== undefined) {
      (sets.push('status = ?'), params.push(statusToKeep(body.role ?? target.role, body.status ?? target.status)));
    }
    if (body.role !== undefined) {
      assertRank(req, body.role);
      sets.push('role = ?');
      params.push(body.role);
      // Pricing belongs to the technician role. Moving off it clears the
      // grant rather than leaving it to take effect if the role comes back.
      if (body.role !== 'reseller_tech') (sets.push('can_price = ?'), params.push(0));
      // To one of the platform's limited roles, or back from one. A reseller's
      // login needs its reseller and one of these must not have any.
      if (isLimitedRole(body.role)) sets.push('reseller_id = NULL');
      else if (isLimitedRole(target.role) && !isPlatformRole(body.role)) {
        if (!body.reseller_id) throw new HttpError(400, 'A reseller login needs a reseller');
        req.scope.assertReseller(body.reseller_id);
        sets.push('reseller_id = ?');
        params.push(body.reseller_id);
      }
    }
    if (body.can_price !== undefined) {
      const role = body.role ?? target.role;
      if (role === 'reseller_tech') (sets.push('can_price = ?'), params.push(body.can_price ? 1 : 0));
    }
    if (!sets.length) throw new HttpError(400, 'Nothing to change');
    if ((body.status ?? target.status) !== 'active' || (body.role ?? target.role) !== 'super_admin') {
      assertNotLastOperator(target.id, { doing: body.status && body.status !== target.status ? 'switch this login off' : 'change this one' });
    }
    params.push(target.id);
    db.prepare(`UPDATE staff SET ${sets.join(', ')} WHERE id = ?`).run(...params);

    // A page left open would go on offering what the old role could do.
    if (body.role !== undefined && body.role !== target.role && (isLimitedRole(body.role) || isLimitedRole(target.role))) {
      endAllSessions({ actor: 'staff', actorId: target.id });
    }

    audit(req, { action: 'staff.updated', entity: 'staff', entityId: target.id, detail: body });
    // Told to the old address and the new one, as on a customer login, and
    // any reset link already sent to the old address stops working.
    if (body.email !== undefined && String(body.email).toLowerCase() !== String(target.email).toLowerCase()) {
      spendResetToken('staff', target.id);
      noticeOfChange({ kind: 'staff', id: target.id, change: 'email', actor: req.user, recipients: [target.email, body.email] });
    }
    const updated = shown(db.prepare('SELECT * FROM staff WHERE id=?').get(target.id));
    res.json({ data: updated });
  }),
);

router.post(
  '/:id/reset-password',
  wrap(async (req, res) => {
    requireStaff(req);
    if (req.user.role === 'reseller_tech') throw new HttpError(403, 'A technician cannot reset logins');
    const target = loadStaff(req);
    const { password } = parse(z.object({ password: newPassword() }), req.body, signInPassword);
    refusePersonalPassword(password, [target.name, target.email, companyOf(target.reseller_id)]);
    db.prepare(
      // Same reason as on a customer login: a reset ends the sessions that
      // were open under the old password.
      `UPDATE staff SET password_hash = ?, password_changed_at = datetime('now') WHERE id = ?`,
    ).run(
      bcrypt.hashSync(password, 10),
      target.id,
    );
    audit(req, { action: 'staff.password_reset', entity: 'staff', entityId: target.id });
    noticeOfChange({ kind: 'staff', id: target.id, change: 'password', actor: req.user });
    res.json({ ok: true });
  }),
);

/** A lost phone, on a staff login: a platform administrator only. See services/authenticator-reset.js. */
const resettable = (req) => {
  requireStaff(req);
  if (req.user.role !== 'super_admin') throw new HttpError(403, 'Only a platform administrator can reset two-step sign-in on a staff login');
  return loadStaff(req);
};
router.get('/:id/authenticator-reset', wrap(async (req, res) => {
  res.json({ data: aboutReset(req, 'staff', resettable(req)) });
}));
router.post('/:id/authenticator-reset', resetThrottle, wrap(async (req, res) => {
  res.json({ data: resetAuthenticator(req, 'staff', resettable(req)) });
}));

router.delete(
  '/:id',
  wrap(async (req, res) => {
    requireStaff(req);
    if (req.user.role === 'reseller_tech') throw new HttpError(403, 'A technician cannot remove logins');
    const target = loadStaff(req);
    if (target.id === req.user.id) throw new HttpError(400, 'You cannot remove your own login');
    assertNotLastOperator(target.id, { doing: 'remove this login' });
    db.prepare('DELETE FROM staff WHERE id = ?').run(target.id);
    audit(req, { action: 'staff.deleted', entity: 'staff', entityId: target.id, detail: { email: target.email } });
    res.json({ ok: true });
  }),
);
