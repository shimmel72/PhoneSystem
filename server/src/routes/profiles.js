import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { randomPin, sipSecret } from '../lib/slug.js';
import { PIN_DIGITS } from '../lib/pins.js';
import { encrypt } from '../lib/secrets.js';
import { mailer } from '../services/mailer.js';
import { assertTenantServed } from '../lib/service.js';
import { ensureBoxForExtension } from '../services/voicemail.js';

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
    await mailer().send({
      to: user.email,
      subject: `Your phone is ready -- extension ${ext.number}`,
      text: [
        `Hello ${user.name},`,
        '',
        'Your phone service is set up. Here is what you need:',
        '',
        `  Sign in with:   ${user.email}`,
        `  Extension:      ${ext.number}`,
        ...(did ? [`  Direct number:  ${did}`] : []),
        `  Voicemail PIN:  ${pin}`,
        '',
        'Colleagues reach you by dialling your extension. The PIN is what you',
        'enter when checking messages from a handset -- it is not your portal',
        'password, and you can change it from your profile at any time.',
        ...(did ? [] : ['', 'You have no direct number yet, so calls from outside cannot reach', 'you directly. Ask your administrator if you need one.']),
      ].join('\n'),
    });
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
    const location = ext?.e911_location_id
      ? db.prepare('SELECT * FROM e911_locations WHERE id = ?').get(ext.e911_location_id)
      : null;
    const plan = user.plan_id
      ? db.prepare('SELECT id, name, monthly_price_cents, max_extensions FROM plans WHERE id = ?').get(user.plan_id)
      : null;
    const account = db
      .prepare('SELECT id, name, timezone, default_outbound_cid, voicemail_retention_days FROM tenants WHERE id = ?')
      .get(user.tenant_id);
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
        devices,
        numbers,
        location,
        // What the account records by default, so the person's own setting can
        // say "follow the account" and mean something on screen.
        account_recording: recording?.mode ?? 'off',
        // So a person's "follow the account" can say what that resolves to,
        // rather than making somebody go and look.
        account_recording_retention: recording?.retention_days ?? null,
        // How many lines their plan allows, which is what decides whether the
        // Devices tab may offer another.
        device_allowance: plan?.max_extensions ?? null,
      },
    });
  }),
);

const serviceSchema = z.object({
  extension: z.string().regex(/^\d{2,6}$/, 'An extension is 2 to 6 digits').optional(),
  did_id: optionalId(),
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
    assertTenantServed(
      db.prepare('SELECT * FROM tenants WHERE id = ?').get(user.tenant_id),
      'give people service',
    );
    const body = parse(serviceSchema, req.body);

    const existing = line(user.id);
    if (existing && !body.extension) {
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
      const account = db.prepare('SELECT reseller_id FROM tenants WHERE id = ?').get(user.tenant_id);
      const mine = did && (did.tenant_id === user.tenant_id ||
        (did.tenant_id === null && did.reseller_id === account?.reseller_id));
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
    res.status(201).json({ data: { has_service: !!ext, extension_id: ext?.id ?? null } });
  }),
);

router.delete(
  '/:id/service',
  wrap(async (req, res) => {
    const user = loadPerson(req);
    if (req.user.role === 'customer_user') throw new HttpError(403, 'Only an administrator can do this');
    const ext = line(user.id);

    // The line is released, not deleted. Its number, its voicemail and its
    // devices survive as a shared line somebody can hand to the next person
    // -- which is what usually happens, because a desk outlives the person at
    // it. Deleting it would take a working number out of service.
    const released = ext
      ? db.prepare('UPDATE extensions SET user_id = NULL WHERE user_id = ?').run(user.id).changes
      : 0;
    db.prepare('DELETE FROM endpoint_users WHERE tenant_id = ? AND user_id = ?').run(
      user.tenant_id,
      user.id,
    );

    audit(req, {
      action: 'user.service_removed',
      entity: 'user',
      entityId: user.id,
      tenantId: user.tenant_id,
      detail: { lines_released: released },
    });
    res.json({ ok: true, lines_released: released });
  }),
);
