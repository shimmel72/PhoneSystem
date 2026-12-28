import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { asterisk } from '../services/asterisk.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { randomPin, sipSecret } from '../lib/slug.js';
import { encrypt } from '../lib/secrets.js';
import { weakPin, PIN_DIGITS } from '../lib/pins.js';
import { assertNumberFree, releaseNumbers } from '../lib/numbering.js';
import { EXTENSION_MODES, settingsFor, policyFor } from '../services/recording.js';
import { holdsNumber, isE164, normalizeE164, presentedBy } from '../services/caller-id.js';
import { assertEndpointUser } from '../lib/endpoint-users.js';
import { FORWARD_FIELDS, checkForwardTarget, ringsOutside } from '../lib/forwarding.js';
import { accountFeatureCodes } from '../services/forward-dialplan.js';
import { configurationTouched } from '../services/auto-apply.js';
import { syncDeviceLines } from '../lib/device-lines.js';
import { deleteLine } from '../lib/line-teardown.js';
import { assertTenantServed, lineHasService } from '../lib/service.js';
import { applyMailboxPin, boxForExtension, ensureBoxForExtension } from '../services/voicemail.js';
import { reconcileTenantBilling } from '../services/voice-billing.js';
import {
  ASSIGNMENT_TYPES,
  assignmentTargets,
  describeAssignment,
  resolveAssignment,
} from '../lib/assignment.js';
import { newPhoneWarning } from '../services/e911-missing.js';
import { linesChanged, linesSwitchedOff, phonesAnswer } from '../lib/leaver.js';

export const router = Router();

/**
 * Extensions (SIP seats). Customers manage their own; admins reach any
 * tenant they own by passing ?tenantId=.
 */
router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const rows = db
      .prepare(
        `SELECT e.id, e.tenant_id, e.user_id, e.number, e.display_name, e.email,
                e.kind, e.outbound_cid, e.voicemail_enabled, e.vm_to_email,
                e.call_forward, e.dnd, e.call_recording, e.status, e.created_at,
                e.assigned_type, e.assigned_id, e.assigned_value,
                u.name AS user_name, u.email AS user_email, u.role AS user_role,
                -- The holder's login, because it is the holder's *service*.
                -- Disable it and the switch stops rendering their endpoints
                -- and answers their number with the not-in-service prompt,
                -- while the extension row still reads 'active' -- see
                -- lineHasService, which turns the pair into one answer.
                u.status AS user_status,
                -- What actually rings when this number is dialled.
                (SELECT count(*) FROM devices d
                  WHERE d.extension_id = e.id AND d.status = 'active' AND d.kind != 'test_phone') AS device_count,
                -- The outside numbers that reach this line, so assigning one
                -- is visible where the line is. Without it a number can be
                -- pointed at somebody and nothing on the screen they did it
                -- from confirms that it landed.
                (SELECT group_concat(x.e164, ' ') FROM dids x
                  WHERE x.destination_type = 'extension' AND x.destination_id = e.id
                    AND x.status = 'active') AS direct_numbers
           FROM extensions e
           LEFT JOIN users u ON u.id = e.user_id
          WHERE e.tenant_id = ? ORDER BY e.number`,
      )
      .all(tenant.id);
    // A plain user sees the company directory but is flagged their own lines,
    // which are the only ones they can change.
    //
    // effective_recording is resolved here rather than left to the page:
    // 'inherit' on its own does not tell anyone whether this line is being
    // recorded, and that is the thing people need to see at a glance.
    const settings = settingsFor(tenant.id);
    /*
     * Which lines have a handset registered, for the app's key wall.
     *
     * A BLF lamp is fed by dialog-info, which reports calls -- and an unplugged
     * phone has no calls in precisely the way an idle one has no calls.
     * Asterisk renders both as a terminated dialog, so the key showed free and
     * somebody rang a phone in a drawer. Registration is the missing half and
     * the switch is the only thing that knows it.
     *
     * In-memory on the real driver, so this costs a query rather than a round
     * trip. If the switch is unreachable the answer is nobody, which would dark
     * every key -- so a throw is caught and the field left off entirely, and
     * the app treats an absent field as "no opinion" rather than as "offline".
     */
    let registered = null;
    try {
      registered = asterisk().registeredExtensions(tenant.id);
    } catch {
      // Left null: see above. Better no answer than a wrong one.
    }
    res.json({
      data: rows.map((r) => {
        // Likewise: outbound_cid on its own does not say what goes out. A
        // blank one follows the account, and one naming a number the account
        // has since lost presents something else entirely -- so the resolved
        // answer, and any warning with it, is computed once here.
        const presented = presentedBy(r, tenant);
        // And likewise for what the line lands on: `ring_group 4` names
        // nothing a person recognises, and a target that has since been
        // deleted has to read as a broken line rather than a blank one.
        const assigned = describeAssignment(r);
        return {
          ...r,
          is_mine: r.user_id === req.user.id,
          // Omitted rather than false when we could not ask -- absent means
          // "no opinion", and a client older than the field ignores it.
          ...(registered ? { registered: registered.has(String(r.number)) } : {}),
          // Resolved here rather than left to each client to reconstruct from
          // two status columns. The app's directory got it wrong by reading
          // `status` alone and listing people whose service was off, which is
          // a name somebody taps and a call that reaches a recording; and any
          // client written next would have had to know the same rule.
          in_service: lineHasService(r),
          effective_recording: policyFor(r, settings),
          account_recording: settings.mode,
          presents_cid: presented.e164,
          cid_source: presented.source,
          // The site it came from, by name, when it came from one.
          ...(presented.site ? { cid_site: presented.site } : {}),
          cid_warning: presented.warning,
          assigned_label: assigned.label,
          assigned_target: assigned.target,
          assigned_warning: assigned.warning,
        };
      }),
    });
  }),
);

/**
 * The devices that ring on this extension.
 *
 * Credentials are no longer here: they belong to each device, and are fetched
 * one at a time from /devices/:id/credentials so that reading a password
 * stays a deliberate, audited act.
 */
router.get(
  '/:id/devices',
  wrap(async (req, res) => {
    const ext = loadExtension(req);
    const rows = db
      .prepare(
        `SELECT d.id, d.label, d.kind, d.vendor, d.model, d.sip_username, d.status,
                d.user_id, d.last_seen_at, u.name AS user_name
           FROM devices d
           LEFT JOIN users u ON u.id = d.user_id
          WHERE d.extension_id = ?
          ORDER BY d.label`,
      )
      .all(ext.id);
    res.json({ data: rows.map((d) => ({ ...d, is_mine: d.user_id === req.user.id })) });
  }),
);

const extensionSchema = z.object({
  number: z.string().regex(/^\d{2,6}$/, 'Extension must be 2-6 digits'),
  display_name: z.string().min(1, 'Display name is required'),
  email: z.string().email().or(z.literal('')).optional(),
  outbound_cid: z.string().optional(),
  voicemail_enabled: z.coerce.boolean().optional(),
  // 4 to 10, the same range weakPin accepts. They disagreed, so a ten-digit
  // PIN was refused here with a message about eight and accepted everywhere
  // else.
  voicemail_pin: z.string().regex(/^\d{4,10}$/, 'PIN must be 4-10 digits').optional(),
  vm_to_email: z.coerce.boolean().optional(),
  call_forward: z.string().optional(),
  dnd: z.coerce.boolean().optional(),
  // Conditional forwarding, find-me and simultaneous ring. Each is an
  // extension on the account or an outside number, or empty for off; checked
  // below by lib/forwarding.js.
  forward_busy: z.string().max(32).optional(),
  forward_noanswer: z.string().max(32).optional(),
  forward_unavailable: z.string().max(32).optional(),
  followme_to: z.string().max(32).optional(),
  followme_seconds: z.coerce.number().int().min(5).max(120).optional(),
  simring_to: z.string().max(32).optional(),
  // Whether whoever answers either of the two above, outside, presses 1 first.
  forward_confirm: z.coerce.boolean().optional(),
  call_recording: z.enum(EXTENSION_MODES).optional(),
  // How long the handsets ring before the caller reaches voicemail. Bounded
  // here as well as in the generator: five seconds is about one ring, and
  // anything past two minutes is longer than a caller waits.
  ring_timeout: z.coerce.number().min(5).max(120).optional(),
  timezone: z.string().optional(),
  // No e911_location_id. A line had a 911 location of its own once; a 911
  // address belongs to a device and nothing else. A page from before still
  // sends it, and it is dropped here like any key this does not know --
  // ignored, never refused, so that page's other changes still save.
  // -1 follows the account default, 0 is never, above that is days.
  recording_retention_days: z.coerce.number().min(-1).max(3650).optional(),
  recording_notify_email: z.string().email().or(z.literal('')).optional(),
  recording_notify_sms: z.string().optional(),
  status: z.enum(['active', 'disabled']).optional(),
  tenant_id: z.coerce.number().optional(),
  // null detaches the line, making it a shared/unassigned extension
  user_id: optionalId(),
  // What answers when this number is dialled. See lib/assignment.js.
  assigned_type: z.enum(ASSIGNMENT_TYPES.map((a) => a.type)).optional(),
  assigned_id: optionalId(),
  assigned_value: z.string().optional(),
});

/**
 * The codes the account's people can dial from a phone, and whether the
 * forwarding and do-not-disturb ones are switched on. Anyone on the account
 * may read the list; switching the codes on or off is an administrator's.
 */
router.get(
  '/feature-codes',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    res.json({ data: { star_codes_enabled: Boolean(tenant.star_codes_enabled), codes: accountFeatureCodes(tenant) } });
  }),
);

router.put(
  '/feature-codes',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    assertTenantServed(tenant, 'change phone codes');
    requireCustomerAdmin(req);
    const body = parse(
      z.object({
        // Strict: z.coerce.boolean() reads the string "false" as true.
        star_codes_enabled: z.preprocess(
          (v) => (v === 'true' || v === '1' || v === 1 ? true : v === 'false' || v === '0' || v === 0 ? false : v),
          z.boolean({ message: 'Use true or false' }),
        ),
        tenant_id: z.coerce.number().optional(),
      }),
      req.body,
    );
    db.prepare('UPDATE tenants SET star_codes_enabled = ? WHERE id = ?').run(body.star_codes_enabled ? 1 : 0, tenant.id);
    audit(req, {
      action: body.star_codes_enabled ? 'tenant.star_codes_enabled' : 'tenant.star_codes_disabled',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: {},
    });
    configurationTouched();
    const after = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id);
    res.json({ data: { star_codes_enabled: Boolean(after.star_codes_enabled), codes: accountFeatureCodes(after) } });
  }),
);

/**
 * What a call on this account can land on, and what each of those is called.
 *
 * Served rather than assembled in the page so the picker and the validator
 * cannot disagree about what an extension may point at.
 */
router.get(
  '/assignment-targets',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    res.json({
      data: {
        types: ASSIGNMENT_TYPES.map(({ type, label }) => ({ type, label })),
        targets: assignmentTargets(tenant.id),
      },
    });
  }),
);

router.post(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    assertTenantServed(tenant, 'add a line');
    requireCustomerAdmin(req);
    const body = parse(extensionSchema, req.body);

    // Shared numbering space: an extension may not shadow a ring group,
    // queue or IVR that already answers on that number.
    assertNumberFree(tenant.id, body.number);

    // Where the call lands. Resolved before anything is written, so a line is
    // never created pointing at a queue that is not this company's.
    const assigned = resolveAssignment(tenant.id, body);
    // Only a line that rings a person carries an owner. Pointing an extension
    // at a ring group and also naming a holder would be two answers to the
    // same question, and the dialplan can only honour one of them.
    const userId = assigned.assigned_type === 'user' ? (body.user_id ?? null) : null;

    if (userId) {
      // Being on the account is no longer enough: they have to be listed as
      // an endpoint user of it, which is the one way an account -- including
      // an administrator's -- becomes eligible for a line.
      assertEndpointUser(userId, tenant.id);
      // How many lines a person may hold is a property of their own plan,
      // since that plan is what covers them.
      assertLineCapacity(userId);
    }

    // The same refusal the mailbox and profile paths make. A line created with
    // 1234 is a mailbox anybody opens, and creation was the one door with no
    // check on it.
    if (body.voicemail_pin !== undefined) {
      const why = weakPin(body.voicemail_pin, { mailbox: body.number });
      if (why) throw new HttpError(422, why);
    }

    const create = db.transaction(() => {
      const id = db
        .prepare(
          `INSERT INTO extensions (tenant_id, user_id, number, display_name, email, outbound_cid,
                                   voicemail_enabled, voicemail_pin, vm_to_email, call_forward,
                                   dnd, call_recording, status,
                                   assigned_type, assigned_id, assigned_value)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          tenant.id,
          userId,
          body.number,
          body.display_name,
          emailFor(userId, body.email),
          body.outbound_cid ?? '',
          body.voicemail_enabled === false ? 0 : 1,
          // Encrypted on the way in, like every other credential. It used to
          // go in as typed and stay in clear until the next migration swept
          // the table -- a window that lasted until somebody restarted the
          // portal, on a column that opens a mailbox from any phone.
          encrypt(body.voicemail_pin ?? randomPin(PIN_DIGITS)),
          body.vm_to_email === false ? 0 : 1,
          body.call_forward ?? '',
          body.dnd ? 1 : 0,
          body.call_recording ?? 'off',
          body.status ?? 'active',
          assigned.assigned_type,
          assigned.assigned_id,
          assigned.assigned_value,
        ).lastInsertRowid;

      // A line that rings handsets with no device rings nowhere, so a new
      // extension comes with one. More can be added on the Devices tab; this
      // is the desk phone.
      //
      // A line that lands somewhere else does not get one: a number that
      // opens the menu has no handset, and creating a registerable SIP
      // credential for it would be a live account nobody is watching.
      if (assigned.assigned_type === 'user') {
        db.prepare(
          `INSERT INTO devices (tenant_id, user_id, extension_id, label, kind, sip_username,
                                sip_password, status)
           VALUES (?,?,?,?, 'desk_phone', ?, ?, 'active')`,
        ).run(
          tenant.id,
          userId,
          id,
          `${body.display_name} desk phone`,
          `${tenant.slug}-${body.number}`,
          // Encrypted here rather than by the next restart's sweep. See the
          // same change in routes/devices.js: the sweep is a net for rows
          // written before encryption existed, not the thing that protects a
          // credential minted a moment ago.
          encrypt(sipSecret()),
        );
      }
      // Any handset this person already holds now rings this line. The case
      // that needs it is the ordinary one: a phone was added for somebody
      // before they had an extension, so it sat registered and ringing
      // nothing, and the field that used to fix that is no longer on the form.
      if (userId) syncDeviceLines(tenant.id, [userId]);
      // The mailbox the line promises. ensureBoxForExtension existed for
      // exactly this moment and nothing called it -- seed lines had boxes
      // because the seed made them, and every line created through this route
      // had voicemail enabled with nowhere to put a message until the next
      // restart's sweep happened to run.
      ensureBoxForExtension(db.prepare('SELECT * FROM extensions WHERE id = ?').get(id));
      return id;
    });

    const id = create();
    audit(req, {
      action: 'extension.created',
      entity: 'extension',
      entityId: id,
      tenantId: tenant.id,
      detail: { number: body.number, name: body.display_name, ...assigned },
    });
    // A phone they already had, kept for emergency calls since their last line
    // was switched off, is in service again on this one.
    if (userId) linesChanged(req, { tenantId: tenant.id, entity: 'extension', entityId: id });
    // A line for a person comes with their desk phone, which has no 911 address yet.
    const phone = db.prepare('SELECT id FROM devices WHERE extension_id = ? AND tenant_id = ? ORDER BY id DESC').get(id, tenant.id);
    const e911 = phone ? newPhoneWarning(phone.id) : null;
    res.status(201).json({ data: db.prepare('SELECT * FROM extensions WHERE id=?').get(id), ...(e911 ? { e911 } : {}) });
  }),
);

router.patch(
  '/:id',
  wrap(async (req, res) => {
    const ext = loadExtension(req);
    // Tenant alone is not enough -- a plain user may only touch their own line.
    assertOwnsExtension(req, ext);
    const body = parse(extensionSchema.partial(), req.body);

    // What the line lands on. Only recomputed when the request actually
    // mentions it: the edit form echoes the whole row back, and a self-service
    // change to do-not-disturb must not have to restate where calls go.
    const retargeting =
      body.assigned_type !== undefined ||
      body.assigned_id !== undefined ||
      body.assigned_value !== undefined;
    const assigned = retargeting ? resolveAssignment(ext.tenant_id, body, ext) : null;
    if (retargeting) requireCustomerAdmin(req);

    // Where this ends up, once both halves of the request are known. A line
    // pointed at anything other than a person cannot also have a holder.
    const finalType = assigned ? assigned.assigned_type : (ext.assigned_type ?? 'user');
    const wantsUser = body.user_id !== undefined ? (body.user_id ?? null) : (ext.user_id ?? null);
    const nextUser = finalType === 'user' ? wantsUser : null;

    // Reassigning a line is an administrative act, never self-service. Only a
    // real change counts -- resending the current owner unchanged must not be
    // refused.
    const reassigning = nextUser !== (ext.user_id ?? null);
    if (reassigning) {
      requireCustomerAdmin(req);
      if (nextUser !== null) {
        assertEndpointUser(nextUser, ext.tenant_id);
        assertLineCapacity(nextUser);
      }
    }
    // Written back onto the body so the SET clause below carries the resolved
    // value rather than what was asked for -- retargeting a line away from a
    // person clears its holder even when the request said nothing about one.
    if (body.user_id !== undefined || retargeting) body.user_id = nextUser;

    /*
     * A line that stops being somebody's stops wearing their name.
     *
     * -----------------------------------------------------------------------
     * The row this prevents, and why nothing downstream can cope with it
     *
     * Unassign a line here and what was left behind was: status 'active',
     * user_id NULL, assigned_type 'user' -- and display_name still reading
     * "Dana Brooks". That row is byte-for-byte a deliberate shared line: a
     * lobby phone, a conference room and a warehouse handset are all created
     * exactly like it, holderless and assigned_type 'user'. So lineHasService()
     * reads it as in service, correctly, and every handset in the company gets
     * a key labelled with somebody who no longer has a phone.
     *
     * There is no filter that fixes this at the other end. `kind` cannot tell
     * them apart -- a shared desk phone is kind 'user' too, because it is not a
     * Resource -- so any rule that hid this row would dark every conference
     * room with it. The invariant lib/service.js relies on ("a holderless line
     * is only ever the deliberate kind") has to be made true where the line
     * loses its holder, which is here.
     *
     * The other three release paths already do this: profiles.js and users.js
     * delete the line outright, and migrateStaffOut renames it with this exact
     * statement (db/index.js). This route was the one that did not, and it is
     * the one an administrator uses most -- the "Who" dropdown on the Lines
     * screen, set back to nobody.
     * -----------------------------------------------------------------------
     *
     * A rename in the same request is left alone: somebody turning a departing
     * person's line into "Front Desk" has said what it is, and the form echoing
     * the whole row back is not that -- hence the comparison rather than a bare
     * `undefined` check.
     */
    const renamedByHand = body.display_name !== undefined && body.display_name !== ext.display_name;
    if (reassigning && nextUser === null && ext.user_id) {
      if (!renamedByHand) body.display_name = `Extension ${ext.number}`;
      // Cleared here rather than left to emailFor: with no holder it returns
      // whatever it was given, and what it would be given is the departed
      // person's address off the existing row.
      body.email = '';
    }

    if (assigned) Object.assign(body, assigned);

    // Which number this line presents when it calls out. Only ever one the
    // account holds -- presenting somebody else's number is unlawful
    // (47 U.S.C. s.227(e)) and costs the call its STIR/SHAKEN attestation, so
    // it is checked here rather than trusted from a form. Blank means "follow
    // the account default", which is a real choice and not a gap.
    // Each forwarding destination checked and normalised where it is typed:
    // an extension on this account, or a full outside number this account may
    // dial. A mistyped one is refused here with the reason, rather than saved
    // and found out by a caller.
    const FORWARD_LABEL = {
      forward_busy: 'Forward when busy',
      forward_noanswer: 'Forward when there is no answer',
      forward_unavailable: 'Forward when no phone is connected',
      followme_to: 'Find-me number',
      simring_to: 'Ring at the same time',
      call_forward: 'Forward every call',
    };
    for (const field of [...FORWARD_FIELDS, 'call_forward']) {
      // The edit form sends the whole row back: a value already saved is
      // left as it is, even if what it named has changed since.
      if (body[field] === undefined || body[field] === ext[field]) continue;
      const target = checkForwardTarget(ext.tenant_id, body[field], {
        label: FORWARD_LABEL[field],
        // Its phones ring with this line's, so it has to be a person's line.
        internalExtensionsOnly: field === 'simring_to' || field === 'followme_to',
      });
      if (target?.kind === 'internal' && target.value === ext.number) {
        throw new HttpError(422, `${FORWARD_LABEL[field]} cannot be this line itself.`);
      }
      body[field] = target?.value ?? '';
    }
    // The first outside number a line rings asks for a key unless it was said
    // not to: a mobile's own voicemail answering is what people find out about
    // from a caller. A line that already rang one is left as it is.
    if (body.forward_confirm === undefined && !ringsOutside(ext) && ringsOutside({ ...ext, ...body })) body.forward_confirm = true;

    if (body.outbound_cid !== undefined && String(body.outbound_cid).trim()) {
      const wanted = normalizeE164(body.outbound_cid);
      if (!isE164(wanted)) {
        throw new HttpError(422, 'Enter a caller ID in E.164 form, e.g. +12125550100');
      }
      if (!holdsNumber(ext.tenant_id, wanted)) {
        throw new HttpError(
          422,
          `${wanted} is not an active number on this account, so it cannot be presented as its caller ID`,
        );
      }
      body.outbound_cid = wanted;
    }

    // A plain customer_user may only tweak their own call handling -- which
    // includes which of the account's own numbers their line shows, the same
    // way it includes their call forwarding. The constraint that matters is
    // that it has to be a number the account holds, and that is enforced
    // above for everybody.
    // `voicemail_pin` is deliberately not in either list. It is not a column
    // to be set here -- see below.
    const selfService = [
      'call_forward', 'dnd', 'voicemail_enabled', 'vm_to_email', 'outbound_cid',
      ...FORWARD_FIELDS, 'followme_seconds', 'forward_confirm',
    ];
    const allowed =
      req.user.role === 'customer_user'
        ? selfService
        : [
            // `email` is deliberately not here. It is derived from whoever
            // holds the line, below, and listing it as well would put the
            // column in the SET clause twice.
            'display_name', 'outbound_cid', 'voicemail_enabled',
            'vm_to_email', 'call_forward', 'dnd', 'call_recording',
            'ring_timeout', 'timezone', ...FORWARD_FIELDS, 'followme_seconds', 'forward_confirm',
            'recording_retention_days', 'recording_notify_email', 'recording_notify_sms',
            'status', 'user_id', 'assigned_type', 'assigned_id', 'assigned_value',
          ];

    const sets = [];
    const params = [];
    for (const key of allowed) {
      if (body[key] === undefined) continue;
      const value = typeof body[key] === 'boolean' ? (body[key] ? 1 : 0) : body[key];
      sets.push(`${key} = ?`);
      params.push(value);
    }
    // Hand a line to somebody else and its voicemail-to-email goes with it.
    // Otherwise the previous holder keeps receiving the new holder's messages
    // -- which is a disclosure, not a stale field, and nothing on either
    // screen would show it.
    const touchesHolder =
      body.user_id !== undefined || body.assigned_type !== undefined || body.email !== undefined;
    if (touchesHolder && req.user.role !== 'customer_user') {
      /*
       * The holder this line ends up with, which is already worked out above.
       *
       * It used to be re-derived here as `body.user_id ?? ext.user_id`, and
       * `??` reads an explicit null as "not mentioned" -- so unassigning a line
       * resolved the holder to the person being removed and wrote their address
       * back onto a row they no longer hold. Their voicemail went on reaching
       * them after their service ended, which is a disclosure rather than a
       * stale field, and nothing on either screen would have shown it.
       */
      const holder = finalType === 'user' ? nextUser : null;
      sets.push('email = ?');
      params.push(emailFor(holder, body.email ?? ext.email));
    }

    if (!sets.length && body.voicemail_pin === undefined) {
      // A page from before that sent only the line's 911 location, which no
      // longer exists, is answered as a save that changed nothing -- not
      // refused for asking about something it was offered.
      if (req.body && typeof req.body === 'object' && 'e911_location_id' in req.body) {
        return res.json({ data: db.prepare('SELECT * FROM extensions WHERE id=?').get(ext.id), warning: null });
      }
      throw new HttpError(400, 'Nothing to change');
    }

    // In service means subscribed. A person's line is put out of service by
    // removing their subscription and back in by adding one -- see
    // routes/profiles.js -- so switching the line on here, underneath a
    // holder with no plan, would be service the account is not billed for,
    // which is the mismatch the subscription controls exist to prevent.
    if (body.status === 'active' && ext.status !== 'active') {
      const holderId = body.user_id !== undefined ? body.user_id : ext.user_id;
      const holder = holderId ? db.prepare('SELECT name, plan_id FROM users WHERE id = ?').get(holderId) : null;
      if (holder && !holder.plan_id) {
        throw new HttpError(
          422,
          `${holder.name} has no subscription, so this line cannot be put in service. ` +
            'Add a subscription on their profile, which puts the line in service with it.',
        );
      }
    }

    if (sets.length) {
      params.push(ext.id);
      db.prepare(`UPDATE extensions SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    }

    // Both people, not just the new one. Somebody whose only line was taken
    // away still has the handset in their hand, and it has to stop ringing a
    // line that is no longer theirs -- which is the half that gets forgotten,
    // because the screen you are looking at is the new holder's.
    if (reassigning) syncDeviceLines(ext.tenant_id, [ext.user_id, nextUser]);

    // A line's caller ID decides how the number it presents is billed: Telnyx
    // rejects outbound calls from a channel-billed number, so the number this
    // line now presents has to be on pay-per-minute before it is next dialled
    // from. The whole account is re-checked because the number this line
    // *stopped* presenting may now be free to go back onto a channel.
    if (body.outbound_cid !== undefined) await reconcileTenantBilling(ext.tenant_id);

    // Voicemail switched on is a mailbox promised: the dialplan will generate
    // VoiceMail() for this line on the next sync, and a caller will be
    // invited to leave a message, so the box has to exist now rather than
    // after the next restart's sweep.
    if (body.voicemail_enabled) {
      ensureBoxForExtension(db.prepare('SELECT * FROM extensions WHERE id = ?').get(ext.id));
    }

    // The PIN belongs to the mailbox, and only to the mailbox.
    //
    // This route used to write it to `extensions.voicemail_pin` and stop
    // there. Nothing renders that column: voicemail.conf is built from the
    // mailbox row, and app_voicemail reads secret.conf beside the mailbox in
    // preference to either. The column is a *seed*, seen once when a mailbox
    // is created and ignored ever after -- so a PIN set here was stored,
    // reported as saved, shown back as the mailbox's different number, and
    // never reached the phone. From a desk that is a PIN that will not stick.
    let pinWarning = null;
    if (body.voicemail_pin !== undefined) {
      const box = boxForExtension(ext.id);
      if (box) {
        ({ warning: pinWarning } = await applyMailboxPin(box, body.voicemail_pin));
      } else {
        // No mailbox to carry it. Kept as the seed the mailbox will be built
        // from, encrypted like every other credential -- and said out loud,
        // because a PIN on a line that takes no messages does nothing until
        // voicemail is switched on.
        const why = weakPin(body.voicemail_pin, { mailbox: ext.number });
        if (why) throw new HttpError(422, why);
        db.prepare('UPDATE extensions SET voicemail_pin = ? WHERE id = ?')
          .run(encrypt(String(body.voicemail_pin)), ext.id);
        pinWarning =
          `${ext.number} has no mailbox, so this PIN is held for the one that gets created when ` +
          'voicemail is switched on.';
      }
    }

    audit(req, {
      action: 'extension.updated',
      entity: 'extension',
      entityId: ext.id,
      tenantId: ext.tenant_id,
      // The PIN never itself, only that it moved. An audit log people can
      // read is not a place to keep a credential that opens a mailbox from
      // any phone in the world.
      detail: { ...body, ...(body.voicemail_pin === undefined ? {} : { voicemail_pin: '(changed)' }) },
    });
    // The phones on the line, when this edit switched it off, on, or handed it
    // to somebody else. See lib/leaver.js.
    const now = db.prepare('SELECT * FROM extensions WHERE id=?').get(ext.id);
    const about = { tenantId: ext.tenant_id, entity: 'extension', entityId: ext.id };
    // Their phones went to their next line when this one was switched off, and
    // come back to it as they went.
    if (ext.status !== 'active' && now.status === 'active' && now.user_id) syncDeviceLines(ext.tenant_id, [now.user_id]);
    const phones = ext.status === 'active' && now.status !== 'active'
      ? linesSwitchedOff(req, { ...about, lines: [now] })
      : now.status !== ext.status || reassigning
        ? linesChanged(req, about)
        : {};
    res.json({
      // The whole row, its mailbox PIN as stored and all, is for the pages
      // that have always had it. A personal web page asks /api/my again.
      data: req.personal ? { id: now.id, number: now.number } : now,
      warning: pinWarning,
      ...phonesAnswer(phones),
    });
  }),
);

router.delete(
  '/:id',
  wrap(async (req, res) => {
    const ext = loadExtension(req);
    requireCustomerAdmin(req);
    // Everything that hangs off a line -- its numbers, its mailbox's numbers,
    // the devices registered to it and any DID aimed at it. Shared with the
    // path that deletes the person holding it, because two copies of this
    // would drift and the drift would be silent.
    deleteLine(ext);
    audit(req, {
      action: 'extension.deleted',
      entity: 'extension',
      entityId: ext.id,
      tenantId: ext.tenant_id,
      detail: { number: ext.number },
    });
    res.json({ ok: true });
  }),
);

/**
 * Where a line's voicemail-to-email goes.
 *
 * The person's account address, when a person holds the line. It used to be
 * typed again on the extension form, which made it a second place to keep the
 * same fact -- and the two drifted the ordinary way: somebody changes their
 * email on their account, voicemail keeps going to the old one, and nothing
 * on either screen shows a disagreement because each looks right on its own.
 *
 * A line with no person -- a lobby phone, a number that opens a menu, a
 * department mailbox -- has no account to take it from, so an address given
 * for it is kept. That is the only case where one is still accepted.
 */
function emailFor(userId, given) {
  if (!userId) return given ?? '';
  const user = db.prepare('SELECT email FROM users WHERE id = ?').get(userId);
  return user?.email ?? given ?? '';
}

function loadExtension(req) {
  const ext = db.prepare('SELECT * FROM extensions WHERE id = ?').get(Number(req.params.id));
  if (!ext) throw new HttpError(404, 'Extension not found');
  req.scope.assertTenant(ext.tenant_id);
  return ext;
}

/**
 * A plain user may only act on the lines they hold. Same tenant is not
 * enough: without this, anyone with a login could forward a colleague's
 * calls or read their SIP password and register as them.
 *
 * Admins (customer_admin and up) manage every extension in the account.
 */
export function assertOwnsExtension(req, ext) {
  if (req.user.role !== 'customer_user') return ext;
  if (ext.user_id === req.user.id) return ext;
  throw new HttpError(403, 'That extension belongs to someone else');
}

/**
 * A subscription covers a person and the lines they hold -- a desk phone and
 * a softphone, say -- up to the plan's limit. A user with no plan is not
 * capped here; nothing is being paid for, so there is nothing to enforce.
 */
function assertLineCapacity(userId) {
  const plan = db
    .prepare('SELECT p.* FROM plans p JOIN users u ON u.plan_id = p.id WHERE u.id = ?')
    .get(Number(userId));
  if (!plan) return;
  const held = db.prepare('SELECT count(*) AS n FROM extensions WHERE user_id = ?').get(Number(userId)).n;
  if (held >= plan.max_extensions) {
    throw new HttpError(
      409,
      `The ${plan.name} plan covers ${plan.max_extensions} line${plan.max_extensions === 1 ? '' : 's'} per user`,
    );
  }
}

export function requireCustomerAdmin(req) {
  if (req.user.role === 'customer_user') {
    throw new HttpError(403, 'Only account administrators can change this');
  }
}
