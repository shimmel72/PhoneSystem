import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { randomPin, sipSecret } from '../lib/slug.js';
import { PIN_DIGITS } from '../lib/pins.js';
import { encrypt, decrypt } from '../lib/secrets.js';
import { mailer } from '../services/mailer.js';
import { noteServiceStarted } from '../services/billing.js';
import { phoneReadyEmail } from '../services/email-templates.js';
import { brandForTenant } from '../services/branding.js';
import { assertSubscriptionAvailable, assertTenantServed, subscriptionsHeld } from '../lib/service.js';
import { assertPlanUsable } from '../lib/plans.js';
import { deleteLinesHeldBy } from '../lib/line-teardown.js';
import { assertNotServiceNumber, assertNumberFree } from '../lib/numbering.js';
import { ensureBoxForExtension } from '../services/voicemail.js';
import { newPhoneWarning } from '../services/e911-missing.js';
import { linesChanged, linesSwitchedOff, phonesAnswer } from '../lib/leaver.js';

/**
 * Tells somebody how to use the phone they have just been given.
 *
 * Sent once, at the moment service actually exists -- the line is made, the
 * handset is made, and any number is pointed at it. Sending it when the
 * account was created would have been a message about a phone that could not
 * yet ring, and sending it on every later edit would train people to ignore
 * it.
 *
 * Carries the two things they cannot look up for themselves: what they sign
 * in as, and the PIN, which is generated and never shown anywhere else unless
 * an administrator goes and reads it.
 *
 * Deliberately not fatal. The line, the handset and the number exist by the
 * time this runs, and a mail server that is down should not undo a phone
 * somebody is standing next to -- it logs, and the PIN stays readable from
 * the profile. Setting up a phone and setting up email are different problems.
 */
async function sendServiceWelcome(user, ext, pin, did) {
  try {
    // The password the apps are signed in to with: the temporary one they
    // were given, while it is still the one they have. Once they have signed
    // in or chosen their own, nothing here knows it and the email says so.
    const password = user.temp_password ? decrypt(user.temp_password) : '';
    await mailer().send(phoneReadyEmail(user, ext, pin, did, { ...brandForTenant(user.tenant_id), password }));
  } catch (err) {
    console.error(`[voicemail] could not email service details to ${user.email}: ${err.message}`);
  }
}

/**
 * One person, and everything the phone system knows about them.
 *
 * The Users page used to be a directory and the settings lived in six other
 * places: the extension form had call handling, voicemail was its own page,
 * recording policy was on the account, devices were a separate tab. Somebody
 * setting up a new starter visited all of them and had no way to see, from
 * any one, whether the others were done.
 *
 * So: a profile, assembled here rather than by the page making six requests
 * and stitching them together. A page that assembles its own view of a person
 * is a page that can disagree with the next one about what a person is.
 *
 * The distinction the whole screen turns on is *service*: whether this person
 * has a line. Without one they are a name, an address and a place -- there is
 * nothing else true about them yet. With one they have voicemail, recording
 * policy, devices and a number, and all of it hangs off the line rather than
 * off them, because that is where the switch keeps it.
 */
export const router = Router();

/** The person, scoped. 404 across a tenancy boundary, like everything else. */
function loadPerson(req) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
  if (!user || !user.tenant_id) throw new HttpError(404, 'Person not found');
  req.scope.assertTenant(user.tenant_id);
  // A plain user sees only themselves. An administrator of the account sees
  // everybody on it.
  if (req.user.role === 'customer_user' && req.user.id !== user.id) {
    throw new HttpError(404, 'Person not found');
  }
  return user;
}

const line = (userId) =>
  db.prepare('SELECT * FROM extensions WHERE user_id = ? ORDER BY number LIMIT 1').get(userId);

router.get(
  '/:id',
  wrap(async (req, res) => {
    const user = loadPerson(req);
    const ext = line(user.id);

    // Service is "holds a line". Being listed as eligible is a different and
    // weaker thing -- somebody can be allowed a phone and not have one yet --
    // and the two are reported separately because the screen offers different
    // things for each.
    const eligible = !!db
      .prepare('SELECT 1 FROM endpoint_users WHERE tenant_id = ? AND user_id = ?')
      .get(user.tenant_id, user.id);

    const mailbox = ext
      ? db.prepare('SELECT * FROM voicemail_boxes WHERE extension_id = ?').get(ext.id)
      : null;
    const devices = ext
      ? db
          .prepare(
            `SELECT id, label, kind, vendor, model, mac_address, sip_username, transport,
                    status, last_seen_at
               FROM devices WHERE extension_id = ? ORDER BY id`,
          )
          .all(ext.id)
      : [];
    const numbers = ext
      ? db
          .prepare(
            `SELECT id, e164, label, cnam FROM dids
              WHERE destination_type = 'extension' AND destination_id = ? AND status = 'active'`,
          )
          .all(ext.id)
      : [];
    const plan = user.plan_id
      ? db.prepare('SELECT id, name, monthly_price_cents, max_extensions FROM plans WHERE id = ?').get(user.plan_id)
      : null;
    const account = db
      .prepare(
        `SELECT id, name, timezone, default_outbound_cid, voicemail_retention_days, max_subscriptions
           FROM tenants WHERE id = ?`,
      )
      .get(user.tenant_id);
    // So the profile can say whether a subscription can be added before
    // somebody presses the button and is refused.
    if (account) account.subscriptions_held = subscriptionsHeld(db, account.id);
    const recording = db
      .prepare('SELECT mode, retention_days FROM recording_settings WHERE tenant_id = ?')
      .get(user.tenant_id);

    res.json({
      data: {
        id: user.id,
        name: user.name,
        email: user.email,
        status: user.status,
        role: user.role,
        tenant_id: user.tenant_id,
        has_service: !!ext,
        eligible,
        plan,
        account,
        line: ext ?? null,
        mailbox: mailbox ?? null,
        // The mobile app's installs are devices on the line too, but they are
        // included with service: they never count against the plan's limit,
        // and the page must not read "2 of 2" because somebody signed in on
        // their phone.
        // A browser phone is the same: part of the portal, not a handset. And a
        // test phone is nobody's: it is there for an hour to try a template.
        devices: devices.map((d) => ({ ...d, counts_against_plan: !['mobile', 'webrtc', 'test_phone'].includes(d.kind) })),
        devices_counted: devices.filter((d) => !['mobile', 'webrtc', 'test_phone'].includes(d.kind)).length,
        numbers,
        // No `location`. A person has no 911 address: each of their devices
        // has its own, under Emergency (E911) and on their Devices tab. This
        // used to read whatever location id their line held -- on any
        // account -- and hand back that row whole.
        // What the account records by default, so the person's own setting can
        // say "follow the account" and mean something on screen.
        account_recording: recording?.mode ?? 'off',
        // So a person's "follow the account" can say what that resolves to,
        // rather than making somebody go and look.
        account_recording_retention: recording?.retention_days ?? null,
        // How many lines their plan allows, which is what decides whether the
        // Devices tab may offer another. Measured against devices_counted,
        // never against the mobile app's installs.
        device_allowance: plan?.max_extensions ?? null,
      },
    });
  }),
);

const serviceSchema = z.object({
  extension: z.string().regex(/^\d{2,6}$/, 'An extension is 2 to 6 digits').optional(),
  did_id: optionalId(),
  /**
   * The subscription. The third thing service is, and the only place one is
   * assigned.
   *
   * It used to be set when the login was created and editable afterwards,
   * which put a seat on people who had no line and no number -- billed for
   * service they did not have -- and left the three halves of service being
   * decided on three screens. Here they are one act: a line, a number people
   * can reach it on, and the plan it is sold under.
   *
   * Nothing to do with a *reseller* plan, which is how a reseller earns and
   * is set on the reseller.
   */
  plan_id: optionalId(),
});

/**
 * Give somebody service, or take it away.
 *
 * Turning it on is three things that were three screens: list them as
 * somebody who may hold a line, create the line, and point a number at it.
 *
 * All three are compulsory. An extension with no number is reachable from
 * the desk next to it and from nowhere else -- their customers cannot call
 * them, and the person who switched service on has no way of knowing that
 * from any screen, because everything says the line is up. "Has service"
 * should mean the phone works, and a phone the outside world cannot reach
 * does not.
 */
router.post(
  '/:id/service',
  wrap(async (req, res) => {
    const user = loadPerson(req);
    if (req.user.role === 'customer_user') throw new HttpError(403, 'Only an administrator can do this');
    // A disabled login means no service, so there is nothing to grant: the
    // line would be minted dark and the handset could not register. Enable
    // the login first, then give them service.
    if (user.status !== 'active') {
      throw new HttpError(
        422,
        `${user.name}'s login is disabled, so service cannot be switched on for them. Re-enable the login first.`,
      );
    }
    // Service exists under an account, and an account with none has none to
    // grant: switching a person on under a cancelled company would mint a
    // line, a credential and a number that can never carry a call.
    const tenant = assertTenantServed(
      db.prepare('SELECT * FROM tenants WHERE id = ?').get(user.tenant_id),
      'give people service',
    );
    const body = parse(serviceSchema, req.body);
    // A new seat, checked against the account's limit before anything is
    // written. Somebody who already holds a plan is changing it, not adding
    // one, and the limit has nothing to say about that.
    if (!user.plan_id) assertSubscriptionAvailable(db, tenant);

    const existing = line(user.id);
    if (existing && !body.extension) {
      /**
       * They already have service, so this is not a grant. It is either a
       * no-op -- the toggle asked again -- or the one edit this endpoint owns:
       * moving them onto a different plan.
       *
       * Returning early without looking at the plan is what the first version
       * of this did, and it made a plan change silently do nothing: the
       * request was accepted, the answer said "has service", and the
       * subscription did not move. Since this is now the only door a plan can
       * be changed through, that would have left no way to change one at all.
       */
      if (body.plan_id !== undefined && body.plan_id !== null
          && Number(body.plan_id) !== (user.plan_id ?? null)) {
        const account = db
          .prepare('SELECT reseller_id FROM tenants WHERE id = ?')
          .get(user.tenant_id);
        assertPlanUsable(body.plan_id, account?.reseller_id);
        db.prepare('UPDATE users SET plan_id = ? WHERE id = ?').run(Number(body.plan_id), user.id);
        noteServiceStarted(user.tenant_id);
        audit(req, {
          action: 'user.plan_changed',
          entity: 'user',
          entityId: user.id,
          tenantId: user.tenant_id,
          detail: { from: user.plan_id ?? null, to: Number(body.plan_id) },
        });
        return res.json({
          data: { has_service: true, extension_id: existing.id, plan_id: Number(body.plan_id) },
          state: 'plan_changed',
        });
      }
      return res.json({ data: { has_service: true, extension_id: existing.id }, state: 'existing' });
    }

    // What they typed, checked before what they chose. Both refusals happen
    // before anything is written, but "that extension is taken" is about the
    // field they just filled in and should not be hidden behind a complaint
    // about a different one.
    if (!existing && body.extension) {
      const taken = db
        .prepare('SELECT 1 FROM extensions WHERE tenant_id = ? AND number = ?')
        .get(user.tenant_id, body.extension);
      if (taken) throw new HttpError(409, `${body.extension} is already in use on this account`);
      // And not one of the public's own numbers -- 911, 988, 711 and the
      // rest. This door writes the extension itself rather than going
      // through the Lines form, so it asks the same question that form does.
      assertNotServiceNumber(body.extension);
      // Nor a ring group's, queue's, menu's, room's or parking slot's number:
      // the same numbering every other door checks.
      assertNumberFree(user.tenant_id, body.extension);
    }

    /**
     * The number, resolved and checked before anything is written.
     *
     * Ordered this way deliberately: refusing after the extension exists
     * would leave a line half made, with a handset credential issued and no
     * way to reach it, and the next attempt would collide with the number it
     * had already taken.
     *
     * Somebody who already has a number keeps it -- re-running this to change
     * an extension must not demand a second one.
     */
    const reachable = existing
      ? db
          .prepare(
            `SELECT 1 FROM dids WHERE destination_type = 'extension'
                AND destination_id = ? AND status = 'active'`,
          )
          .get(existing.id)
      : null;

    // The reseller behind this account, wanted twice below -- for the stock a
    // number may be claimed from, and for the plans this account may be sold.
    const account = db.prepare('SELECT reseller_id FROM tenants WHERE id = ?').get(user.tenant_id);

    let did = null;
    if (body.did_id) {
      did = db.prepare('SELECT * FROM dids WHERE id = ?').get(body.did_id);
      // Theirs, or unclaimed stock held by the reseller they belong to.
      //
      // Refusing stock made "no spare numbers" the answer on an account that
      // plainly had one sitting in the list: a number bought for a customer
      // and not yet filed to them is exactly what somebody reaches for here.
      // Giving it to a person on this account claims it for the account, in
      // the same act, because that is how it is meant -- nobody hands out a
      // number and separately decides whose company it is.
      // A sign-up not yet checked by staff takes nothing from its reseller's
      // stock; it uses numbers already on the account.
      const unchecked = tenant.calling_restricted && tenant.restricted_by === 'signup';
      const mine = did && (did.tenant_id === user.tenant_id ||
        (!unchecked && did.tenant_id === null && did.reseller_id === account?.reseller_id));
      if (!mine) throw new HttpError(404, 'Number not found');
      if (did.destination_id && did.destination_type !== 'unrouted') {
        throw new HttpError(409, `${did.e164} already rings somewhere. Release it first.`);
      }
    }

    if (!did && !reachable) {
      throw new HttpError(
        422,
        'Give them a number as well. An extension on its own is reachable from the desk beside them ' +
          'and from nowhere outside, which is not service. If this account has none spare, add one ' +
          'under Phone numbers first.',
      );
    }

    /**
     * And the plan it is sold under -- the third thing, checked like the
     * other two before anything is written.
     *
     * A line and a number with no subscription is service nobody is charged
     * for, and it happened by simply not mentioning one: the field was on the
     * login screens instead, where it could be set for somebody with no line
     * and left unset for somebody with one. Neither screen showed the
     * mismatch, and the only place it surfaced was an invoice.
     *
     * Somebody who already holds a plan keeps it unless a different one is
     * named, so switching a second line on does not ask again.
     */
    let plan_id = user.plan_id ?? null;
    if (body.plan_id !== undefined && body.plan_id !== null) {
      assertPlanUsable(body.plan_id, account?.reseller_id);
      plan_id = Number(body.plan_id);
    }
    if (!plan_id) {
      throw new HttpError(
        422,
        'Choose a subscription plan as well. Service is a line, a number and the plan it is sold ' +
          'under -- without one they are set up and billed for nothing. Plans are managed under ' +
          'Billing.',
      );
    }

    db.prepare(
      `INSERT INTO endpoint_users (tenant_id, user_id)
       SELECT ?, ? WHERE NOT EXISTS
         (SELECT 1 FROM endpoint_users WHERE tenant_id = ? AND user_id = ?)`,
    ).run(user.tenant_id, user.id, user.tenant_id, user.id);

    // Their voicemail PIN. Generated rather than defaulted -- every mailbox
    // used to start on 1234, which is a credential that opens a mailbox from
    // any phone in the world and was the same on every account on the
    // platform. Crypto-random, stored encrypted, and sent to the address the
    // account was created with, because a PIN nobody is told is a PIN
    // somebody has to reset.
    //
    // PIN_DIGITS rather than a number written here: this said six in prose
    // and generated four, so a mailbox made through this door was a hundred
    // times easier to guess than one made anywhere else, and nothing said so.
    const pin = randomPin(PIN_DIGITS);

    let ext = existing;
    if (!ext && body.extension) {
      const tenant = db.prepare('SELECT slug FROM tenants WHERE id = ?').get(user.tenant_id);
      const made = db.transaction(() => {
        const id = db
          .prepare(
            `INSERT INTO extensions (tenant_id, user_id, number, display_name, email,
                                     voicemail_pin, assigned_type)
             VALUES (?,?,?,?,?,?,'user')`,
          )
          .run(user.tenant_id, user.id, body.extension, user.name, user.email, encrypt(pin))
          .lastInsertRowid;
        // The handset registers as <account>-<extension>. The extension is
        // the identity the switch knows this person by, so the credential is
        // derived from it rather than invented alongside it -- one fact, and
        // an operator reading `pjsip show endpoints` sees who it is.
        db.prepare(
          `INSERT INTO devices (tenant_id, user_id, extension_id, label, kind, sip_username,
                                sip_password, status)
           VALUES (?,?,?,?, 'desk_phone', ?, ?, 'active')`,
        ).run(
          user.tenant_id,
          user.id,
          id,
          `${user.name} desk phone`,
          `${tenant.slug}-${body.extension}`,
          encrypt(sipSecret()),
        );
        return id;
      })();
      ext = db.prepare('SELECT * FROM extensions WHERE id = ?').get(made);
      // The mailbox the welcome email is about to describe. Without this the
      // line promised voicemail it could not take until the next restart's
      // sweep quietly created the box.
      ensureBoxForExtension(ext);
    }

    if (did && ext) {
      db.prepare(
        `UPDATE dids SET destination_type = 'extension', destination_id = ?, tenant_id = ?
          WHERE id = ?`,
      ).run(ext.id, user.tenant_id, did.id);
    }

    // The subscription, written with the line and the number rather than on a
    // different screen at a different time. Switching service off puts it
    // back -- see the delete below.
    if (plan_id !== (user.plan_id ?? null)) {
      db.prepare('UPDATE users SET plan_id = ? WHERE id = ?').run(plan_id, user.id);
      // The first person put on a plan is the day the account's service
      // began, and so the day of the month it is billed on from now on.
      if (plan_id) noteServiceStarted(user.tenant_id);
    }

    // The number as it now stands, not as it was requested: a did_id that
    // did not resolve must not appear in the email as though it had.
    const direct = ext
      ? db
          .prepare(
            `SELECT e164 FROM dids WHERE destination_type = 'extension'
                AND destination_id = ? AND status = 'active' LIMIT 1`,
          )
          .get(ext.id)?.e164
      : null;
    if (ext && user.email) await sendServiceWelcome(user, ext, pin, direct);

    audit(req, {
      action: 'user.service_enabled',
      entity: 'user',
      entityId: user.id,
      tenantId: user.tenant_id,
      detail: { extension: ext?.number ?? null, did_id: body.did_id ?? null },
    });
    const phone = ext ? db.prepare('SELECT id FROM devices WHERE extension_id = ? AND tenant_id = ? ORDER BY id DESC').get(ext.id, user.tenant_id) : null;
    const e911 = phone ? newPhoneWarning(phone.id) : null;
    res.status(201).json({ data: { has_service: !!ext, extension_id: ext?.id ?? null, ...(e911 ? { e911 } : {}) } });
  }),
);

/**
 * The subscription on its own: added, or removed, on a line that stays.
 *
 * Service is a line, a number and a plan, and switching it off deletes the
 * line -- the right answer for somebody who has left. It is the wrong one for
 * somebody who is staying and stops being paid for: a seasonal worker, a
 * contractor between projects, an account trimming seats to what it bought.
 * Their extension, their number, their handset and their voicemail are all
 * things somebody will want back in March.
 *
 * So the subscription is its own control. Removing it puts the line out of
 * service -- the switch answers it with not-in-service and the handsets
 * cannot register, exactly as a disabled line is -- and stops the billing;
 * everything else stays where it is. Adding one puts the line back in
 * service, against the account's limit. The line's status is the mechanism
 * and the subscription is the reason, which is why the status control on
 * the profile refuses to switch a line on whose holder has no plan.
 */
const subscriptionSchema = z.object({ plan_id: optionalId() });

router.post(
  '/:id/subscription',
  wrap(async (req, res) => {
    const user = loadPerson(req);
    if (req.user.role === 'customer_user') throw new HttpError(403, 'Only an administrator can do this');
    if (user.status !== 'active') {
      throw new HttpError(
        422,
        `${user.name}'s login is disabled, so a subscription cannot be added for them. Re-enable the login first.`,
      );
    }
    const tenant = assertTenantServed(
      db.prepare('SELECT * FROM tenants WHERE id = ?').get(user.tenant_id),
      'add a subscription',
    );
    const ext = line(user.id);
    if (!ext) {
      throw new HttpError(
        422,
        `${user.name} has no line, so there is nothing to subscribe. Give them service first, which asks for the plan with it.`,
      );
    }
    const body = parse(subscriptionSchema, req.body);
    if (!body.plan_id) throw new HttpError(422, 'Choose the plan this line is sold under');
    assertPlanUsable(body.plan_id, tenant.reseller_id);
    // Adding, not changing: the limit applies only when a seat is taken.
    if (!user.plan_id) assertSubscriptionAvailable(db, tenant);

    db.transaction(() => {
      db.prepare('UPDATE users SET plan_id = ? WHERE id = ?').run(Number(body.plan_id), user.id);
      // In service again. Every line this person holds, because a second line
      // on the same seat went dark with the first.
      db.prepare("UPDATE extensions SET status = 'active' WHERE user_id = ? AND status <> 'active'").run(user.id);
    })();
    noteServiceStarted(user.tenant_id);

    audit(req, {
      action: user.plan_id ? 'user.plan_changed' : 'user.subscription_added',
      entity: 'user',
      entityId: user.id,
      tenantId: user.tenant_id,
      detail: { from: user.plan_id ?? null, to: Number(body.plan_id), extension: ext.number },
    });
    const phones = linesChanged(req, { tenantId: user.tenant_id, entity: 'user', entityId: user.id });
    res.json({
      data: { has_service: true, in_service: true, plan_id: Number(body.plan_id), extension_id: ext.id },
      state: user.plan_id ? 'plan_changed' : 'subscribed',
      ...phonesAnswer(phones),
    });
  }),
);

router.delete(
  '/:id/subscription',
  wrap(async (req, res) => {
    const user = loadPerson(req);
    if (req.user.role === 'customer_user') throw new HttpError(403, 'Only an administrator can do this');
    if (!user.plan_id) throw new HttpError(409, `${user.name} has no subscription to remove`);

    const lines = db.prepare('SELECT id, number FROM extensions WHERE user_id = ?').all(user.id);
    db.transaction(() => {
      db.prepare('UPDATE users SET plan_id = NULL WHERE id = ?').run(user.id);
      // Out of service, kept. The line answers not-in-service, the phone on
      // the desk makes emergency calls only (lib/leaver.js) and an app on the
      // line is switched off; the number stays pointed at it and the mailbox
      // keeps its messages, so adding a subscription back restores exactly
      // what they had.
      db.prepare("UPDATE extensions SET status = 'disabled' WHERE user_id = ?").run(user.id);
    })();

    audit(req, {
      action: 'user.subscription_removed',
      entity: 'user',
      entityId: user.id,
      tenantId: user.tenant_id,
      detail: { plan_released: user.plan_id, lines_out_of_service: lines.map((l) => l.number) },
    });
    const phones = lines.length ? linesSwitchedOff(req, { tenantId: user.tenant_id, lines, entity: 'user', entityId: user.id }) : {};
    res.json({
      ok: true,
      plan_released: user.plan_id,
      lines_out_of_service: lines.map((l) => l.number),
      ...phonesAnswer(phones),
    });
  }),
);

router.delete(
  '/:id/service',
  wrap(async (req, res) => {
    const user = loadPerson(req);
    if (req.user.role === 'customer_user') throw new HttpError(403, 'Only an administrator can do this');

    /**
     * Everything service was, taken away with it.
     *
     * ---------------------------------------------------------------------
     * Why this deletes rather than releases
     *
     * It used to release the line: user_id to NULL, and the row left behind
     * as a shared line somebody could hand to the next person, on the
     * reasoning that a desk outlives the person at it.
     *
     * That reasoning has been retired. Shared phones -- a lobby, a conference
     * room, a warehouse handset -- are Resources now, created as such and
     * owned by nobody from the start. A person's line is only ever a person's,
     * so when they stop having service there is nothing left for it to be.
     *
     * Releasing also could not be made safe. The leftover row was
     * indistinguishable from a deliberate shared line, so it kept its
     * holder's name and turned up in every handset's Contacts under somebody
     * who no longer had a phone; it kept their address on the mailbox, so
     * their voicemail went on reaching them; and it held the number and the
     * SIP credential, so neither could be reissued.
     *
     * So this is now the same act as deleting the person, minus the person:
     * deleteLinesHeldBy takes the lines, their mailboxes, their handsets and
     * their credentials, unroutes the numbers back to the account's spare
     * pool, and leaves the login sitting under "Without service" until
     * somebody deletes it or gives it service again -- which builds a new
     * line, not the old one back.
     *
     * It destroys voicemail. That is the instruction and it is worth naming:
     * the confirmation on the Users page says so before it is done.
     * ---------------------------------------------------------------------
     */
    const gone = deleteLinesHeldBy(user.id);

    // The subscription stops being billed. Left on the login, an account went
    // on paying a seat for somebody with no phone, and nothing said so.
    const plan = user.plan_id ?? null;
    if (plan) db.prepare('UPDATE users SET plan_id = NULL WHERE id = ?').run(user.id);

    // No longer eligible to hold a line here. The login itself is untouched.
    db.prepare('DELETE FROM endpoint_users WHERE tenant_id = ? AND user_id = ?').run(
      user.tenant_id,
      user.id,
    );

    audit(req, {
      action: 'user.service_removed',
      entity: 'user',
      entityId: user.id,
      tenantId: user.tenant_id,
      // Named individually, because each is a thing somebody may come looking
      // for later: a number that went quiet, a handset that stopped
      // registering, a seat that stopped billing.
      detail: {
        lines_deleted: gone.lines,
        devices_deleted: gone.devices,
        plan_released: plan,
      },
    });
    res.json({
      ok: true,
      // What actually went, so the screen can say it rather than claiming a
      // tidy release that no longer happens.
      lines_deleted: gone.lines,
      devices_deleted: gone.devices,
      plan_released: plan,
    });
  }),
);
