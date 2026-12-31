import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse, optionalId, signInPassword } from '../lib/http.js';
import { newPassword, refusePersonalPassword } from '../lib/password-rules.js';
import { audit } from '../lib/audit.js';
import { sendWelcome } from '../services/user-welcome.js';
import { encrypt } from '../lib/secrets.js';
import { can } from '../middleware/auth.js';
import { ensureEndpointUser } from '../lib/endpoint-users.js';
import { assertTenantServed } from '../lib/service.js';
import { deleteLinesHeldBy, heldBy } from '../lib/line-teardown.js';
import { noticeOfChange, noticeOfNewAdministrator } from '../services/account-notices.js';
import { spendResetToken } from '../lib/setup-token.js';
import { switchOffBrowserPhones } from '../lib/softphone.js';
import { aboutReset, resetAuthenticator, resetThrottle } from '../services/authenticator-reset.js';
import { assertNotLastAdmin } from '../lib/last-admin.js';
import { endPersonalSessions, personalPortalOn, personalPortalSql } from '../lib/personal-portal.js';
import { requireCustomerAdmin } from './extensions.js';
import { phonesAnswer, restorePerson, suspendPerson } from '../lib/leaver.js';
import { forgetCalendarsOf } from '../services/calendars.js';

export const router = Router();

// Mirrors the ladder in middleware/auth.js. reseller_tech sits level with
// reseller_admin, so neither can mint the other -- which is what this table is
// for here.
const RANK = {
  customer_user: 1,
  customer_admin: 2,
  reseller_tech: 3,
  reseller_admin: 3,
  super_admin: 4,
};

/** Portal logins, filtered to what the caller administers. */
router.get(
  '/',
  wrap(async (req, res) => {
    const s = req.scope;
    let sql = `SELECT u.id, u.email, u.name, u.role, u.status, u.reseller_id, u.tenant_id, u.can_price,
             u.account_kind, u.can_monitor,
                      u.last_login_at, u.created_at, t.name AS tenant_name, r.name AS reseller_name,
                      u.welcome_status, u.welcome_error, u.welcome_at,
                      (u.mfa_enabled = 1 OR u.mfa_sms_enabled = 1) AS two_step,
                      u.plan_id, p.name AS plan_name, p.monthly_price_cents, p.max_extensions
                 FROM users u
                 LEFT JOIN tenants t   ON t.id = u.tenant_id
                 LEFT JOIN resellers r ON r.id = u.reseller_id
                 LEFT JOIN plans p     ON p.id = u.plan_id`;
    let params = [];

    if (s.isReseller) {
      sql += ` WHERE u.reseller_id = ?`;
      params = [s.resellerId];
    } else if (s.isCustomer) {
      if (req.user.role !== 'customer_admin') {
        // A plain user only ever sees themselves.
        sql += ` WHERE u.id = ?`;
        params = [req.user.id];
      } else {
        sql += ` WHERE u.tenant_id = ?`;
        params = [s.tenantId];
      }
    } else if (!s.isSuper) {
      // A role this server does not know, as it will be after going back to an
      // older version. Everywhere else that is nobody; here it was everybody.
      sql += ' WHERE 0 = 1';
    }
    if (req.query.tenantId) {
      s.assertTenant(req.query.tenantId);
      sql += `${params.length ? ' AND' : ' WHERE'} u.tenant_id = ?`;
      params.push(Number(req.query.tenantId));
    }
    const users = db.prepare(sql + ' ORDER BY u.role DESC, u.name').all(...params);

    // The Users page is a directory of people and the lines they hold, so
    // extensions come back with the user rather than as a second request.
    // Restricted to the users actually being returned -- never a blanket read
    // of every extension on the platform.
    const ids = users.map((u) => u.id);
    const lines = ids.length
      ? db
          .prepare(
            `SELECT id, user_id, number, display_name, status, dnd, call_forward
               FROM extensions
              WHERE user_id IN (${ids.map(() => '?').join(',')})
              ORDER BY number`,
          )
          .all(...ids)
      : [];
    const byUser = new Map();
    for (const line of lines) {
      if (!byUser.has(line.user_id)) byUser.set(line.user_id, []);
      byUser.get(line.user_id).push(line);
    }
    res.json({ data: users.map((u) => ({ ...u, extensions: byUser.get(u.id) ?? [] })) });
  }),
);

/**
 * A web page of their own for the people who only have a phone: for everybody
 * on the account, or person by person. See lib/personal-portal.js for what it
 * lets them reach. Ahead of the routes that take an id.
 */
function personalSettings(tenantId) {
  const people = db
    .prepare(
      `SELECT u.id, u.name, u.email, u.personal_portal, u.portal_password_at, ${personalPortalSql('u', 't')} AS is_on,
              (SELECT e.number FROM extensions e
                WHERE e.user_id = u.id AND e.tenant_id = u.tenant_id AND e.status = 'active'
                ORDER BY CAST(e.number AS INTEGER), e.id LIMIT 1) AS extension
         FROM users u JOIN tenants t ON t.id = u.tenant_id
        WHERE u.tenant_id = ? AND u.status = 'active' AND (u.role = 'customer_user' OR u.account_kind = 'phone')
        ORDER BY u.name COLLATE NOCASE, u.id`,
    )
    .all(tenantId);
  return {
    enabled: Boolean(db.prepare('SELECT personal_portal FROM tenants WHERE id = ?').get(tenantId).personal_portal),
    people: people.map((p) => ({
      id: p.id,
      name: p.name,
      email: p.email,
      extension: p.extension ?? null,
      setting: p.personal_portal === null ? 'account' : p.personal_portal ? 'on' : 'off',
      on: Boolean(p.is_on),
      // Whether they have been in and chosen their own password yet.
      used: Boolean(p.portal_password_at),
    })),
  };
}

/** What goes with the page when it is switched off: sessions on the web, and the phone that ran in it. */
function shutPersonal(tenantId, userId = null) {
  const { people, ended } = endPersonalSessions(tenantId, userId);
  let phones = 0;
  for (const id of people) {
    // Their own switch as well, so that switching the page on again does not
    // quietly bring back a browser phone nobody decided to give them.
    db.prepare('UPDATE users SET softphone_enabled = 0 WHERE id = ?').run(id);
    phones += switchOffBrowserPhones(tenantId, id);
  }
  return { sessions_ended: ended, browser_phones_off: phones };
}

router.get(
  '/personal-portal',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    res.json({ data: personalSettings(tenant.id) });
  }),
);

router.put(
  '/personal-portal',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const { enabled } = parse(z.object({ enabled: z.boolean() }), req.body ?? {});
    const was = Boolean(db.prepare('SELECT personal_portal FROM tenants WHERE id = ?').get(tenant.id).personal_portal);
    db.prepare('UPDATE tenants SET personal_portal = ? WHERE id = ?').run(enabled ? 1 : 0, tenant.id);
    const went = enabled ? {} : shutPersonal(tenant.id);
    if (was !== enabled) {
      audit(req, {
        action: enabled ? 'personal_portal.enabled' : 'personal_portal.disabled',
        entity: 'tenant',
        entityId: tenant.id,
        tenantId: tenant.id,
        detail: went,
      });
    }
    res.json({ data: personalSettings(tenant.id) });
  }),
);

router.put(
  '/personal-portal/:userId',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const { setting } = parse(z.object({ setting: z.enum(['account', 'on', 'off']) }), req.body ?? {});
    const person = db.prepare('SELECT * FROM users WHERE id = ? AND tenant_id = ?').get(Number(req.params.userId), tenant.id);
    if (!person) throw new HttpError(404, 'That person is not on this account');
    if (person.role !== 'customer_user' && person.account_kind !== 'phone') {
      throw new HttpError(422, `${person.name} signs in to the portal already.`);
    }
    const value = setting === 'account' ? null : setting === 'on' ? 1 : 0;
    db.prepare('UPDATE users SET personal_portal = ? WHERE id = ?').run(value, person.id);
    const went = personalPortalOn(person) ? {} : shutPersonal(tenant.id, person.id);
    if (value !== person.personal_portal) {
      audit(req, {
        action: 'personal_portal.person_set',
        entity: 'user',
        entityId: person.id,
        tenantId: tenant.id,
        detail: { name: person.name, setting, ...went },
      });
    }
    res.json({ data: personalSettings(tenant.id) });
  }),
);

const userSchema = z.object({
  email: z.string().email('Enter a valid email address'),
  name: z.string().min(2, 'Name is required'),
  password: newPassword(),
  /**
   * Customer roles only. This table is the people at a customer.
   *
   * Platform and reseller staff live in `staff`, and the split is not
   * bookkeeping: a person in this table can be given an endpoint, and a
   * reseller admin cannot have one. Written here, they appeared among a
   * customer's people with a Service toggle beside their name -- and turning
   * it on assigned a line to somebody who administers accounts rather than
   * answering a phone.
   *
   * The migration in db/index.js moved the rows that existed; this closes the
   * door they came back through. `staff` has its own create, its own list,
   * and its own page.
   */
  role: z.enum(['customer_admin', 'customer_user'], {
    message:
      'A platform or reseller login is not a customer account and cannot hold an extension. ' +
      'Create it under Staff instead.',
  }),
  // Accepted and ignored. Pricing is a technician's grant, and a technician
  // is staff -- so no row in this table can carry it. Kept in the schema so
  // an older client sending the field gets its user created rather than a
  // validation error about a field that no longer applies to anybody here.
  can_price: z.coerce.boolean().optional(),
  // The supervisor permission: may listen in on, whisper to and barge into
  // this account's calls (see routes/queues.js). Granted by the account's own
  // administrators, on the PATCH below; ignored on create.
  // Strict: z.coerce.boolean() reads the string "false" as true.
  can_monitor: z
    .preprocess((v) => (v === 'true' || v === '1' || v === 1 ? true : v === 'false' || v === '0' || v === 0 ? false : v), z.boolean())
    .optional(),
  reseller_id: optionalId(),
  tenant_id: optionalId(),
  /**
   * Accepted and ignored. A subscription is part of service, and service is
   * switched on in one place -- the Service toggle on the Users page, which
   * asks for the line, the number and the plan together.
   *
   * Set here, it put a seat on people who had no line and no number, billed
   * for service they did not have; and left unset here, it gave a line to
   * somebody subscribed to nothing. Two screens deciding one fact, with
   * neither showing the other's answer.
   *
   * Kept in the schema rather than rejected so an older client sending the
   * field still creates its user, instead of failing validation on a field
   * that no longer means anything here.
   *
   * Nothing to do with a reseller plan, which is how a reseller earns and is
   * set on the reseller.
   */
  plan_id: optionalId(),
  status: z.enum(['active', 'disabled']).optional(),
});

router.post(
  '/',
  wrap(async (req, res) => {
    const s = req.scope;
    // Before parsing: whether somebody may create a login at all is not a
    // question about the shape of their request, and answering 422 first
    // tells a technician their body was malformed when the real answer is
    // that this is not theirs to do.
    if (!can(req.user, 'manage_staff') && !s.isCustomer) {
      throw new HttpError(403, 'Only an administrator can create logins');
    }
    // Support adds people and never knows anybody's password: one is made here,
    // goes to the person in their welcome email, and is shown to nobody.
    const made = req.user.platform_role ? { password: randomBytes(12).toString('base64url') } : {};
    const body = parse(userSchema, { ...req.body, ...made }, signInPassword);

    // Nobody may mint a login more powerful than their own.
    if (RANK[body.role] > RANK[req.user.role]) {
      throw new HttpError(403, 'You cannot create a user with more access than your own');
    }
    if (db.prepare('SELECT 1 FROM users WHERE lower(email)=lower(?)').get(body.email)) {
      throw new HttpError(409, 'That email address already has an account');
    }

    // Every row here belongs to a customer account -- the role enum has no
    // other kind left in it -- so there is one branch rather than three.
    let { tenant_id = null } = body;
    tenant_id = s.isCustomer ? s.tenantId : tenant_id;
    if (!tenant_id) throw new HttpError(400, 'Choose the customer account this user belongs to');
    const tenant = s.assertTenant(tenant_id);
    // A self-service sign-up not yet checked by staff makes no logins: each
    // one sends a welcome email, and an unchecked account must not be a way
    // to email strangers. Opened by verifying the account (Traceback & trust).
    if (tenant.calling_restricted && tenant.restricted_by === 'signup') {
      throw new HttpError(403, 'You can add people once your account has been checked. We will be in touch.');
    }
    // A login is assigned to the account it lives on, and an account with no
    // service gets nothing new assigned to it.
    assertTenantServed(tenant, 'add a login');
    refusePersonalPassword(body.password, [body.name, body.email, tenant.name]);
    const reseller_id = tenant.reseller_id;
    // No plan. A login is not a subscription: they get one when service is
    // switched on for them, with the line and the number it is sold with.
    const plan_id = null;

    const info = db
      .prepare(
        `INSERT INTO users (email, name, password_hash, role, reseller_id, tenant_id, plan_id, status,
                            can_price, account_kind)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        body.email,
        body.name,
        bcrypt.hashSync(body.password, 10),
        body.role,
        reseller_id,
        tenant_id,
        plan_id,
        body.status ?? 'active',
        // Never: see can_price in the schema above.
        0,
        // The plain customer role is the person holding a handset, which is a
        // phone account. Every other role administers something.
        body.role === 'customer_user' ? 'phone' : 'portal',
      );

    // A phone account is somebody who will hold a handset, so it is listed on
    // its company's phone system from the moment it exists. Anybody else is
    // added deliberately, on the Endpoint users screen -- an administrator
    // gets a line because somebody decided they should have one, not because
    // creating their login implied it.
    if (tenant_id && body.role === 'customer_user') {
      ensureEndpointUser(info.lastInsertRowid, tenant_id);
    }

    // Told they have one. Awaited rather than left running, so the response
    // carries what actually happened: an administrator who creates a login and
    // is shown "created" has no way of knowing the mail server refused it, and
    // the person it was for is the last to find out.
    //
    // It cannot fail the creation -- the account is the point and the email is
    // a courtesy -- so sendWelcome swallows its own errors and records them.
    // Kept sealed until they first sign in or choose their own, so the
    // phone-ready email -- sent later, when service is switched on -- can
    // carry the password the mobile and desktop apps are signed in to with.
    db.prepare('UPDATE users SET temp_password = ? WHERE id = ?').run(encrypt(body.password), info.lastInsertRowid);

    // A new administrator is told to the account's other administrators,
    // whoever made it: a reseller or the platform can make one here with a
    // password of its own choosing, and its welcome email goes to whatever
    // address was typed.
    //
    // Told before the welcome email is awaited, not after. From the insert on,
    // the new login counts as one of the account's active administrators, so
    // while the mail server is being talked to, the real ones can be switched
    // off without the last-administrator check stopping it -- and a notice
    // that read the list afterwards found nobody left to tell.
    const told = body.role === 'customer_admin' && (body.status ?? 'active') === 'active'
      ? { administrators_emailed: noticeOfNewAdministrator({ tenantId: tenant_id, actor: req.user, apiKey: req.apiKey, login: { id: info.lastInsertRowid, name: body.name, email: body.email }, how: 'created' }) }
      : {};

    const welcome = await sendWelcome(info.lastInsertRowid, {
      tenant: tenant_id ? db.prepare('SELECT id, name FROM tenants WHERE id = ?').get(tenant_id) : null,
      invitedBy: req.user.name || req.user.email,
      // The temporary password they were given, so the email is enough to sign in with.
      password: body.password,
    });

    audit(req, {
      action: 'user.created',
      entity: 'user',
      entityId: info.lastInsertRowid,
      tenantId: tenant_id,
      detail: { email: body.email, role: body.role, welcome: welcome.status, ...told },
    });
    res.status(201).json({
      data: {
        ...db
          .prepare(
            'SELECT id,email,name,role,status,reseller_id,tenant_id,plan_id,can_price,account_kind FROM users WHERE id=?',
          )
          .get(info.lastInsertRowid),
        welcome,
      },
    });
  }),
);

/**
 * Sends the welcome email again.
 *
 * The case this exists for is a mail server that was down, absent or
 * misconfigured when a batch of logins was created: the accounts are all
 * there, all marked as never emailed, and after the fix somebody needs a way
 * to actually tell those people without deleting and recreating them.
 *
 * Reports what happened rather than that the request succeeded. A resend
 * against a server still refusing returns 200 with a failure recorded on the
 * row, and calling that success is the lie this is here to prevent.
 */
router.post(
  '/:id/welcome',
  wrap(async (req, res) => {
    // customer_admin rather than isCustomer, which a plain user also satisfies.
    // assertManageable lets anybody through for their own row -- correct for
    // editing your own name, wrong here, where it would let any account make
    // the server send mail on request.
    if (!can(req.user, 'manage_staff') && req.user.role !== 'customer_admin') {
      throw new HttpError(403, 'Only an administrator can send a welcome email');
    }
    // The same check the edit route makes, so a reseller cannot email
    // somebody on an account that is not theirs.
    const target = assertManageable(req, req.params.id);
    const welcome = await sendWelcome(target.id, {
      tenant: target.tenant_id
        ? db.prepare('SELECT id, name FROM tenants WHERE id = ?').get(target.tenant_id)
        : null,
      invitedBy: req.user.name || req.user.email,
    });
    audit(req, {
      action: 'user.welcome_sent',
      entity: 'user',
      entityId: target.id,
      tenantId: target.tenant_id,
      detail: { to: target.email, result: welcome.status, error: welcome.error },
    });
    res.json({ data: { ...welcome, email: target.email } });
  }),
);

router.patch(
  '/:id',
  wrap(async (req, res) => {
    if (!can(req.user, 'manage_staff') && !req.scope.isCustomer) {
      throw new HttpError(403, 'Only an administrator can change logins');
    }
    const target = assertManageable(req, req.params.id);
    const body = parse(userSchema.partial().omit({ password: true }), req.body);

    // An address another login already answers to is refused here as it is on
    // the create above: compared ignoring case, as signing in compares it. The
    // table's own uniqueness is of the exact text, so ADMIN@ and admin@ were
    // both let in -- and a notice that leaves somebody out by their address
    // then left out the real administrator with it. Only when the address is
    // being changed: the form sends the whole record back, and a row that
    // already shares an address with another must still be editable.
    if (
      body.email !== undefined &&
      body.email !== target.email &&
      db.prepare('SELECT 1 FROM users WHERE lower(email) = lower(?) AND id != ?').get(body.email, target.id)
    ) {
      throw new HttpError(409, 'That email address already has an account');
    }

    const sets = [];
    const params = [];
    for (const key of ['email', 'name', 'status']) {
      if (body[key] !== undefined) (sets.push(`${key} = ?`), params.push(body[key]));
    }
    if (body.role !== undefined) {
      if (RANK[body.role] > RANK[req.user.role]) {
        throw new HttpError(403, 'You cannot grant more access than your own');
      }
      sets.push('role = ?');
      params.push(body.role);
      // The role decides the door, so moving between them moves it too --
      // otherwise promoting somebody to an administrator would leave them
      // unable to sign in anywhere.
      sets.push('account_kind = ?');
      params.push(body.role === 'customer_user' ? 'phone' : 'portal');
      // No role in this table is technical staff, so the grant is always
      // cleared -- see can_price in the schema. Written explicitly rather
      // than left alone, so a row that carried it from before the split does
      // not keep it through a role change.
      sets.push('can_price = ?');
      params.push(0);
    }

    // Granting pricing is a technician's grant and a technician is staff, so
    // there is nobody in this table it can apply to. Accepted and ignored --
    // see can_price in the schema.
    if (body.can_price !== undefined) {
      const role = body.role ?? target.role;
      if (role === 'reseller_tech') (sets.push('can_price = ?'), params.push(body.can_price ? 1 : 0));
    }

    /**
     * The subscription is not editable here, and saying so beats ignoring it.
     *
     * It belongs to service -- the line, the number and the plan are one act,
     * switched on in one place. Editable here as well, it produced people
     * paying for a seat with no line, and people holding a line subscribed to
     * nothing, with neither screen showing the other's answer.
     *
     * Echoing the current value back is not a change: the edit form submits
     * the whole record, so only a *different* plan is somebody trying to set
     * one, and only that is refused. An unchanged field saves as before.
     */
    const requested = body.plan_id === undefined ? undefined : (body.plan_id ?? null);
    if (requested !== undefined && requested !== (target.plan_id ?? null)) {
      throw new HttpError(
        422,
        'A subscription is part of service and is set with it. Use the Service toggle on the ' +
          'Users page, which asks for the line, the number and the plan together.',
      );
    }

    // Only the account's own administrators decide who may listen in on its
    // calls -- not the reseller or the platform, who administer the account
    // but are not part of it.
    if (body.can_monitor !== undefined && Boolean(body.can_monitor) !== Boolean(target.can_monitor)) {
      if (req.user.role !== 'customer_admin' || !target.tenant_id || Number(req.user.tenant_id) !== Number(target.tenant_id)) {
        throw new HttpError(403, "Only this account's own administrators can make somebody a supervisor.");
      }
      sets.push('can_monitor = ?');
      params.push(body.can_monitor ? 1 : 0);
    }

    if (!sets.length) throw new HttpError(400, 'Nothing to change');
    // Including by themselves, which is how it usually happens.
    if ((body.status ?? target.status) !== 'active' || (body.role ?? target.role) !== 'customer_admin') {
      assertNotLastAdmin(target.id, {
        actor: req.user,
        doing: (body.status ?? target.status) === target.status ? 'change this one' : 'switch this login off',
      });
    }
    params.push(target.id);
    db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...params);

    // Becoming a phone account lists them on their company's phone system.
    // The reverse is deliberately not true: promoting somebody to an
    // administrator must not take their desk phone away, and their membership
    // is exactly what lets them keep it. Removing it is its own act, on its
    // own screen.
    if (body.role === 'customer_user' && target.tenant_id) {
      ensureEndpointUser(target.id, target.tenant_id);
    }

    // A phone account has no portal, so it has no browser phone -- and a
    // login switched off keeps none either. Switched off rather than left
    // registered in a browser nobody can manage any more, and the person's
    // own switch cleared so turning the role back does not quietly restore it.
    //
    // Somebody with a web page of their own has a place to run one. The form
    // sends the role back on every save, so without this a corrected spelling
    // would have taken their browser phone away.
    const stays = target.role === 'customer_user' && personalPortalOn(target);
    if (target.tenant_id && ((body.role === 'customer_user' && !stays) || body.status === 'disabled')) {
      if (body.role === 'customer_user' && !stays) {
        db.prepare('UPDATE users SET softphone_enabled = 0 WHERE id = ?').run(target.id);
      }
      if (switchOffBrowserPhones(target.tenant_id, target.id)) {
        audit(req, {
          action: 'softphone.device_switched_off',
          entity: 'user',
          entityId: target.id,
          tenantId: target.tenant_id,
          detail: { because: body.role === 'customer_user' && !stays ? 'became a phone account' : 'login disabled' },
        });
      }
    }

    // Their lines follow their address.
    //
    // Voicemail-to-email is delivered to extensions.email, which is taken
    // from the account when a line is assigned. Change the address here and
    // leave those behind, and voicemail keeps arriving at the old one
    // indefinitely -- with both screens looking correct, because each is
    // right about its own copy.
    if (body.email !== undefined && body.email !== target.email) {
      const moved = db
        .prepare('UPDATE extensions SET email = ? WHERE user_id = ?')
        .run(body.email, target.id).changes;
      if (moved) {
        audit(req, {
          action: 'extension.email_followed',
          entity: 'user',
          entityId: target.id,
          tenantId: target.tenant_id,
          detail: { lines: moved, to: body.email },
        });
      }
    }

    audit(req, { action: 'user.updated', entity: 'user', entityId: target.id, detail: body });
    // Made an administrator, or one switched back on: told to the others, as a
    // new one is (see the create above). Before anything below is awaited, for
    // the reason given there: the others could be switched off in the wait.
    const wasAdmin = target.role === 'customer_admin' && target.status === 'active';
    if (target.tenant_id && !wasAdmin && (body.role ?? target.role) === 'customer_admin' && (body.status ?? target.status) === 'active') {
      noticeOfNewAdministrator({
        tenantId: target.tenant_id,
        actor: req.user,
        apiKey: req.apiKey,
        login: { id: target.id, name: body.name ?? target.name, email: body.email ?? target.email },
        how: target.role === 'customer_admin' ? 'restored' : 'promoted',
      });
    }
    // Switched off, or on again: what they could still use goes with it, and
    // the phone on their desk is kept for emergency calls (lib/leaver.js).
    // Only when this edit is what did it. The form sends the whole record back.
    const nowOn = (body.status ?? target.status) === 'active';
    // Switched on or off here, the login is no longer one the staff directory
    // switched off, so the directory may not switch it on again by itself.
    // Nor may the waiting list: a question whether to switch an administrator
    // back on has been answered here, and left there it would undo this edit.
    if (nowOn !== (target.status === 'active')) {
      db.prepare("UPDATE scim_people SET off_by = '' WHERE user_id = ?").run(target.id);
      db.prepare("UPDATE scim_people SET pending = '', pending_at = NULL WHERE user_id = ? AND tenant_id = ? AND pending = 'admin_back'").run(target.id, target.tenant_id);
    }
    const phones = nowOn === (target.status === 'active')
      ? {}
      : await (nowOn ? restorePerson : suspendPerson)(req, { ...target, name: body.name ?? target.name });
    // The address a login answers to is where every reset link and every
    // notice goes, so moving it is told to both: the old address, in case the
    // move was not theirs, and the new one. Compared ignoring case, because
    // retyping the same address in capitals moves nothing.
    //
    // A "forgot password" link already sent to the old address is cancelled
    // too. Moving somebody's address is often the answer to a lost or
    // taken-over mailbox, and a link left working there would let whoever
    // holds it set the password -- and read the new address off the page.
    if (body.email !== undefined && String(body.email).toLowerCase() !== String(target.email).toLowerCase()) {
      spendResetToken('user', target.id);
      noticeOfChange({ kind: 'user', id: target.id, change: 'email', actor: req.user, recipients: [target.email, body.email] });
    }
    res.json({
      data: db.prepare('SELECT id,email,name,role,status,plan_id,can_price,can_monitor FROM users WHERE id=?').get(target.id),
      ...phonesAnswer(phones),
    });
  }),
);

router.post(
  '/:id/reset-password',
  wrap(async (req, res) => {
    const target = assertManageable(req, req.params.id);
    const { password } = parse(z.object({ password: newPassword() }), req.body, signInPassword);
    refusePersonalPassword(password, [
      target.name,
      target.email,
      db.prepare('SELECT name FROM tenants WHERE id = ?').get(target.tenant_id)?.name,
    ]);
    db.prepare(
      // Stamped so every session the person already had stops working --
      // an administrator resetting somebody's password is usually doing it
      // because that password is no longer theirs alone.
      // A reset is a new temporary password, kept the same way the first was.
      // And not one for a web page of their own: that asks them for one only
      // they know. See owesPassword in lib/personal-portal.js.
      `UPDATE users SET password_hash = ?, password_changed_at = datetime('now'), temp_password = ?, portal_password_at = NULL WHERE id = ?`,
    ).run(
      bcrypt.hashSync(password, 10),
      encrypt(password),
      target.id,
    );
    audit(req, { action: 'user.password_reset', entity: 'user', entityId: target.id });
    noticeOfChange({ kind: 'user', id: target.id, change: 'password', actor: req.user });
    res.json({ ok: true });
  }),
);

/**
 * A lost phone: the authenticator taken off somebody else's login. The rules
 * are in services/authenticator-reset.js; who may ask is here. Their own
 * administrators, and an administrator of the reseller or the platform;
 * never a technician, who cannot change logins either.
 */
const resettable = (req) => {
  const target = assertManageable(req, req.params.id);
  if (req.user.is_staff && !can(req.user, 'manage_staff')) throw new HttpError(403, 'Only an administrator can reset two-step sign-in');
  return target;
};
router.get('/:id/authenticator-reset', wrap(async (req, res) => {
  res.json({ data: aboutReset(req, 'user', resettable(req)) });
}));
router.post('/:id/authenticator-reset', resetThrottle, wrap(async (req, res) => {
  res.json({ data: resetAuthenticator(req, 'user', resettable(req)) });
}));

/**
 * What deleting this person would take with them.
 *
 * Read by the confirmation dialog, so it can name the extension and the desk
 * phone rather than asking "Remove dana@acme.com?" and quietly taking a phone
 * line with her. Deleting somebody is the one action here that destroys
 * service for people who are not the person being deleted -- whoever was
 * ringing that number -- and it is irreversible.
 *
 * Computed by the same function the delete uses. A second query that merely
 * looked similar would drift, and the drift would show up as a dialog that
 * promises one thing and does another.
 */
router.get(
  '/:id/deletion',
  wrap(async (req, res) => {
    const target = assertManageable(req, req.params.id);
    const { lines, devices } = heldBy(target.id);
    res.json({
      data: {
        email: target.email,
        name: target.name,
        // Never the SIP password, and not the username either: this is a
        // confirmation dialog, not a credentials screen.
        lines: lines.map((l) => ({ id: l.id, number: l.number, display_name: l.display_name })),
        devices: devices.map((d) => ({ id: d.id, label: d.label })),
      },
    });
  }),
);

router.delete(
  '/:id',
  wrap(async (req, res) => {
    const target = assertManageable(req, req.params.id);
    // Staff are numbered in a table of their own, and one can share a number
    // with a person here without being them.
    if (!req.user.is_staff && target.id === req.user.id) throw new HttpError(400, 'You cannot delete your own account');
    assertNotLastAdmin(target.id, { actor: req.user, doing: 'delete this login' });

    /**
     * A deleted person takes their lines with them, so both the extension
     * number and the email address can be issued again.
     *
     * These used to survive as unassigned lines, on the reasoning that the
     * phone on the desk still exists. What it produced was a number nobody
     * could reuse: the row still held it, `UNIQUE (tenant_id, number)` still
     * applied, and giving 1500 to the replacement was refused with "1500 is
     * already in use on this account" -- while no screen showed anybody
     * holding it. The row also kept the departed person's email, which is
     * where their voicemail went on being sent.
     *
     * Only their own lines: a shared line has no user_id and is left alone.
     * And only on delete -- disabling somebody keeps their number reserved,
     * which is the point of disabling rather than deleting.
     */
    const removed = deleteLinesHeldBy(target.id);
    // Their calendar would go with the row; the service is told as well, so that it forgets the key.
    await forgetCalendarsOf(target.id);

    db.prepare('DELETE FROM users WHERE id = ?').run(target.id);
    audit(req, {
      action: 'user.deleted',
      entity: 'user',
      entityId: target.id,
      tenantId: target.tenant_id,
      // Named, not counted. This is the entry somebody reads when asking why
      // extension 1500 stopped existing, or where a desk phone went.
      detail: {
        email: target.email,
        extensions_deleted: removed.lines.map((e) => e.number),
        devices_deleted: removed.devices.map((d) => d.label),
      },
    });
    res.json({ ok: true, extensions_deleted: removed.lines, devices_deleted: removed.devices });
  }),
);

/** Loads a user and confirms the caller may administer them. */
function assertManageable(req, id) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id));
  const denied = new HttpError(404, 'User not found');
  if (!user) throw denied;
  const s = req.scope;

  if (s.isSuper) return user;
  if (RANK[user.role] > RANK[req.user.role]) throw denied;
  if (s.isReseller && user.reseller_id === s.resellerId) return user;
  if (s.isCustomer && req.user.role === 'customer_admin' && user.tenant_id === s.tenantId) return user;
  // Themselves. Not staff: they are numbered in a table of their own, and one
  // with the same number as a customer's user is not that user.
  if (!req.user.is_staff && user.id === req.user.id) return user;
  throw denied;
}
