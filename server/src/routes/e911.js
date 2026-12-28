import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import {
  coverage, locationFor, isDispatchable, isComplete, isProvisioned, formatAddress, callerName, missingFields,
  emergencyCallback, emergencyName, nameNote, callbackState, callbackNumbers, callbackE164, phoneFor,
} from '../services/e911.js';
import { emergencyProvider } from '../services/telnyx.js';
import { recentEmergencyCalls } from '../services/emergency-notice.js';
import { MAX_RECIPIENTS, mobileOf, noticeSender, operatorMobile, recipientsOf, setRecipients } from '../services/notice-text.js';
import { alertRecipients } from '../services/ceiling-alerts.js';
import { mailer } from '../services/mailer.js';
import { requireCustomerAdmin } from './extensions.js';
import { isTestPhone } from '../lib/ring-set.js';
import { RESULTS, recordTest, stateOf, testsFor } from '../services/e911-tests.js';
import { phonesAnswer, phonesOnDarkLines, settleDarkLines } from '../lib/leaver.js';
import { PARTS, keptMark, siteAddress, siteCheck, siteChecks } from '../services/site-address.js';
import { leftoversFor, noteLeftAtCarrier, queueCarrierRemoval, releaseLeftovers } from '../services/e911-leftovers.js';

export const router = Router();

/**
 * Emergency locations, one per device.
 *
 * A device is the thing that is somewhere. Someone with a desk phone at the
 * office and a softphone at home is in two places, and a single address for
 * the person would be wrong for one of them.
 *
 * Authorisation here is deliberately *not* the same as everywhere else. A
 * plain user may change the location of their own devices, which is a right
 * they do not have over their plan or their extension assignment. That is on
 * purpose: a softphone moves with the person, and RAY BAUM'S Act expects the
 * holder of a non-fixed device to be able to keep its registered location
 * current. Making them file a ticket to correct the address the ambulance is
 * sent to would be the less safe design.
 *
 * Registering an address with the carrier is an administrator's, with one
 * exception for the same reason: the person a mobile app or a softphone is
 * assigned to may register that device's address themselves. A desk phone,
 * an ATA or any other device that stays where it is installed is registered
 * by an administrator. See mayRegister.
 *
 * Every write is audited with the previous address, because the question
 * asked after an incident is what the system held at the time of the call.
 *
 * A 911 address belongs to a device and to nothing else: not to a person,
 * not to a line, not to a phone number. Every screen that shows a device
 * sets its address through the routes here.
 */

/** Devices that move with the person they are assigned to. */
const MOVES_WITH_ITS_HOLDER = new Set(['mobile', 'softphone', 'webrtc']);

/**
 * Whether this caller may register this device's address with the carrier.
 *
 * Anybody who is not a plain user may, as before: an account administrator,
 * and the staff who look after the account. A plain user may register a
 * mobile app or softphone assigned to them -- RAY BAUM'S Act expects the
 * holder of a device that moves to be able to keep its location current, and
 * an address they can type and not make live is not current -- and nothing
 * else: not a desk phone, which stays where it was installed, and never
 * somebody else's device.
 */
export function mayRegister(req, device) {
  if (req.user.role !== 'customer_user') return true;
  return device.user_id === req.user.id && MOVES_WITH_ITS_HOLDER.has(device.kind);
}

/**
 * The callback number of a 911 call is chosen in one place, emergencyCallback
 * in services/e911.js, and nothing here chooses one. This file used to: a
 * number routed to the line, else the account's first by id, in three copies
 * (the register default, this page's list and the coverage report) that asked
 * nowhere whether the number rang anything.
 */

/** What a plain user is not shown about a colleague's phone, beside the address. */
const NOT_THEIRS = {
  calls_back: null, calls_back_rings: null, calls_back_answers: null, calls_back_reach: null, calls_back_source: null,
  callback_warning: null, callback_gap: null, reregister: false, may_be_typed: false,
  would_send: null, would_send_rings: null, would_send_source: null, would_send_warning: null,
  rule_number: null, rule_rings: null, rule_warning: null, direct_rings: null, direct_warning: null,
  callback_source: null, registered_callback: null, registered_name: null, sent_name: null, name_note: null,
};

/** Every device on the account and the location a 911 call from it would send. */
router.get(
  '/coverage',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const report = coverage(tenant.id);
    if (req.user.role !== 'customer_user') {
      // And the phones put on a site whose address there nobody has answered
      // for. A list of its own: each of these may well be covered, at an
      // address it is no longer at.
      return res.json({ data: { ...report, site_checks: siteChecks(tenant.id) } });
    }

    // What the report says about a phone's callback number -- which number,
    // what it rings, what is wrong with it -- is for the people who can put
    // it right. A plain user is given it for their own phones and not for a
    // colleague's, as on the list of locations. Everything this report said
    // before is answered as it always was.
    const veiled = (d) =>
      d.user_id === req.user.id
        ? d
        : { ...d, ...Object.fromEntries(Object.entries(NOT_THEIRS).filter(([key]) => key in d)) };
    const mine = new Set(report.devices.filter((d) => d.user_id === req.user.id).map((d) => d.device_id));
    res.json({
      data: {
        ...report,
        devices: report.devices.map(veiled),
        gaps: report.gaps.map(veiled),
        callback_gaps: report.callback_gaps.filter((g) => mine.has(g.device_id)),
      },
    });
  }),
);

/**
 * The most recent 911 calls and 933 tests on the account, and what became of
 * the on-site notice for each.
 *
 * For the account's administrators and for staff: it is the evidence that
 * the notice works, and it names who dialled and from where -- which is not
 * a plain user's to read about a colleague.
 */
router.get(
  '/calls',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    if (req.user.role === 'customer_user') {
      throw new HttpError(403, 'Only account administrators can see the 911 call record');
    }
    res.json({ data: recentEmergencyCalls(tenant.id, { limit: 20 }) });
  }),
);

/** The account's extra 911 notice: the mobiles texted, and whether a text would arrive. */
function textNotice(req, tenant) {
  const sender = noticeSender(tenant.id);
  const out = { recipients: recipientsOf(tenant.id), max: MAX_RECIPIENTS, sender };
  // Whether the platform itself can be told, for the people who can put that
  // right and nobody else: it names the platform's own settings.
  if (req.user.role === 'super_admin') {
    const text = operatorMobile();
    out.operator = {
      email: mailer().configured && alertRecipients(tenant.id).to.length > 0,
      text: text.live,
      text_problem: text.why,
    };
  }
  return out;
}

/**
 * Mobile numbers texted when 911 is dialled, beside the account's alert
 * target. An address of its own rather than a field on the account: the alert
 * target is one value the switch reads, and the switch has no part in this.
 *
 * Administrators and staff: it is a list of people's own numbers.
 */
router.get(
  '/text-recipients',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    res.json({ data: textNotice(req, tenant) });
  }),
);

const textRecipients = z.object({
  recipients: z
    .array(z.object({ number: z.string().trim().min(1).max(30), name: z.string().trim().max(60).default('') }))
    .max(MAX_RECIPIENTS, `Up to ${MAX_RECIPIENTS} numbers can be texted`),
});

router.put(
  '/text-recipients',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const body = parse(textRecipients, req.body);
    const list = new Map();
    for (const r of body.recipients) {
      const parsed = mobileOf(r.number);
      if (!parsed.ok) throw new HttpError(422, `${r.number}: ${parsed.reason}`);
      list.set(parsed.number, { number: parsed.number, name: r.name });
    }
    const before = recipientsOf(tenant.id).map((r) => r.number);
    setRecipients(tenant.id, [...list.values()]);
    audit(req, {
      action: 'e911.text_recipients',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { before, after: [...list.keys()] },
    });
    res.json({ data: textNotice(req, tenant) });
  }),
);

/**
 * Each phone's 933 test: the last 933 call from it, the last result somebody
 * recorded, and whether it was never tested or has been registered
 * differently since it last passed.
 *
 * For administrators and staff, like the call record above it. Mounted above
 * /:deviceId so `tests` is never read as a phone's id.
 */
router.get(
  '/tests',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    if (req.user.role === 'customer_user') {
      throw new HttpError(403, 'Only account administrators can see the 933 test record');
    }
    res.json({ data: testsFor(tenant.id) });
  }),
);

/**
 * 911 registrations of deleted devices that the carrier still holds, because
 * it could not be reached or would not remove them when the device went
 * (services/e911-leftovers.js). For administrators and staff: they are the
 * account's to have removed, and they name ids at the carrier.
 *
 * Mounted above /:deviceId so `leftovers` is never read as a phone's id.
 */
router.get(
  '/leftovers',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    res.json({ data: leftoversFor(tenant.id) });
  }),
);

/**
 * Asks the carrier again to remove one of them. The same people who may
 * register a phone, since it is the same kind of change at the carrier.
 */
router.post(
  '/leftovers/:id/remove',
  wrap(async (req, res) => {
    requireCustomerAdmin(req);
    const row = db.prepare('SELECT * FROM e911_carrier_leftovers WHERE id = ?').get(Number(req.params.id));
    // 404 across a tenant boundary, as everywhere, so no id is confirmed.
    if (!row || row.tenant_id == null) throw new HttpError(404, 'Nothing left at the carrier by that id');
    try {
      req.scope.assertTenant(row.tenant_id);
    } catch {
      throw new HttpError(404, 'Nothing left at the carrier by that id');
    }
    const { removed, left } = await releaseLeftovers([row.id], { req });
    if (left.length) {
      // The row stays, with the carrier's words, for the next press.
      audit(req, {
        action: 'e911.remove_at_carrier_failed',
        entity: 'device',
        entityId: row.device_id ?? '',
        tenantId: row.tenant_id,
        detail: { device: row.device_label, error: left[0].error },
      });
      throw new HttpError(424, `The carrier still holds it: ${left[0].error}`);
    }
    res.json({ data: { removed: removed.length > 0, remaining: leftoversFor(row.tenant_id).length } });
  }),
);

/**
 * Phones still in full service on a line, or with a person, that is switched
 * off: from before switching either off did anything about them. Listed, and
 * changed only when an administrator says so, because somebody may be relying
 * on one and nobody was ever told.
 */
router.get(
  '/dark-phones',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    res.json({ data: phonesOnDarkLines(tenant.id) });
  }),
);

router.post(
  '/dark-phones/settle',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const phones = settleDarkLines(tenant.id);
    audit(req, {
      action: 'phones.out_of_service',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { emergency_calls_only: phones.kept.map((d) => d.label), switched_off: phones.off.map((d) => d.label) },
    });
    res.json({ data: phonesOnDarkLines(tenant.id), ...phonesAnswer(phones) });
  }),
);

/** Registered locations for the account, with the devices that have none. */
router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const rows = db
      .prepare(
        `SELECT d.id AS device_id, d.label, d.kind, d.user_id, d.status AS device_status,
                u.name AS user_name, u.email,
                e.number AS extension_number,
                l.id AS location_id, l.caller_name, l.company_name, l.street, l.unit,
                l.city, l.state, l.postal_code, l.country, l.status, l.notes,
                l.verified_at, l.updated_at,
                -- What the carrier holds, and the number it would ring back.
                -- These were left out, so the page could never show a
                -- registration: every row read "not registered" with the
                -- endpoint sitting in the table beside it.
                l.callback_number, l.provider, l.provider_endpoint_id, l.provider_error, l.sip_from_id,
                -- Who chose the callback number, and what the carrier was
                -- given when the phone was registered.
                l.callback_source, l.registered_callback, l.registered_name,
                d.extension_id, d.site_id, d.site_check, lu.name AS line_holder
           FROM devices d
           LEFT JOIN users u          ON u.id = d.user_id
           LEFT JOIN extensions e     ON e.id = d.extension_id
           LEFT JOIN users lu         ON lu.id = e.user_id
           LEFT JOIN e911_locations l ON l.device_id = d.id
          WHERE d.tenant_id = ? AND d.kind != 'test_phone'
          ORDER BY u.name, d.label`,
      )
      .all(tenant.id)
      // A personal web page sets the address of its own browser phone and
      // nothing else (loadDevice), and is not told what phones colleagues have.
      .filter((r) => !req.personal || (r.user_id === req.user.id && r.kind === 'webrtc'));

    const numbers = callbackNumbers(tenant.id);
    const sites = new Map(db.prepare('SELECT * FROM sites WHERE tenant_id = ?').all(tenant.id).map((s) => [s.id, s]));
    res.json({
      data: rows.map(({ site_id, site_check, ...r }) => {
        // A plain user sees only their own addresses; where a colleague works
        // from is not theirs to read.
        const hidden = req.user.role === 'customer_user' && r.user_id !== req.user.id;
        const loc = r.location_id ? r : null;
        const phone = { id: r.device_id, status: r.device_status, extension_id: r.extension_id, holder: r.user_name, line_holder: r.line_holder, label: r.label };
        // The number a 911 call from this phone calls back to and what it
        // reaches, worked out by the function the coverage report and the
        // switch's location table use.
        const callback = callbackState(tenant, phone, loc, { numbers });
        const site = sites.get(site_id);
        const theirs = siteAddress(site);
        return {
          ...r,
          // The site the phone is on, with the address the form can be filled
          // in from. It says nothing about where a 911 call sends anybody.
          // Not for a personal page: where a phone is put, and whether that
          // is right, is an administrator's to say.
          ...(site && !hidden && !req.personal
            ? {
                site: { id: site.id, name: site.name, ...(theirs ? { address: { ...theirs, formatted: formatAddress(theirs) } } : {}) },
                site_check: siteCheck({ kind: r.kind, status: r.device_status, site_check }, site, loc),
              }
            : {}),
          // What the callback number is when nobody types one. Still under
          // the name it had when that was the line's direct number.
          direct_number: callback.rule_number || null,
          direct_rings: callback.rule_rings,
          direct_warning: callback.rule_warning,
          ...callback,
          sent_name: emergencyName(loc, tenant, phone),
          name_note: nameNote(loc, phone),
          is_mine: r.user_id === req.user.id,
          // Whether this caller may register it with the carrier (mayRegister).
          may_register: mayRegister(req, { user_id: r.user_id, kind: r.kind }),
          ...(hidden
            ? {
                street: null, unit: null, city: null, state: null, postal_code: null, caller_name: null, callback_number: null,
                ...NOT_THEIRS,
              }
            : {}),
          dispatchable: isDispatchable(loc),
          formatted: r.location_id && !hidden ? formatAddress(r) : '',
        };
      }),
    });
  }),
);

router.get(
  '/:deviceId',
  wrap(async (req, res) => {
    const device = loadDevice(req, { write: false });
    const loc = locationFor(device.id);
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(device.tenant_id);
    res.json({
      data: {
        device_id: device.id,
        label: device.label,
        user_name: device.holder ?? null,
        company_name: tenant.name,
        location: loc,
        dispatchable: isDispatchable(loc),
        formatted: formatAddress(loc),
        caller_name: emergencyName(loc, tenant, device),
        // The number a 911 call from this phone calls back to, and what
        // registering it now would send.
        callback: callbackState(tenant, device, loc),
      },
    });
  }),
);

const FIELD_LABELS = { street: 'street address', city: 'city', state: 'state', postal_code: 'ZIP code' };

/** What to type, said wherever a callback number is refused. */
const CALLBACK_WORDS = 'Type the callback number with its country code, like +15125550199';

/**
 * A callback number as a person typed it, with its + and its country code,
 * or '' when it cannot be told what number was meant.
 *
 * The form used to take a number without its + and put back only the + --
 * so ten digits, which is how a number is written in the country this is
 * for, became a number somewhere else: 5125550199 was kept as +5125550199,
 * which is in Peru, and would have been sent to the carrier as the number a
 * dispatcher rings. Ten digits are a US or Canadian number and are given
 * their 1; eleven starting with 1 already have it. Anything else without a +
 * could be either, so it is refused with words that say what to type.
 */
function typedCallback(value) {
  const text = String(value ?? '').trim();
  if (/^\+[1-9]\d{7,14}$/.test(text)) return text;
  if (/^[2-9]\d{9}$/.test(text)) return `+1${text}`;
  if (/^1\d{10}$/.test(text)) return `+${text}`;
  return '';
}

export const locationSchema = z.object({
  street: z.string().min(1, 'Street address is required'),
  unit: z.string().optional(),
  city: z.string().min(1, 'City is required'),
  state: z.string().min(1, 'State is required'),
  postal_code: z.string().min(1, 'ZIP or postal code is required'),
  country: z.string().length(2, 'Use a two-letter country code').optional(),
  caller_name: z.string().optional(),
  // What a PSAP rings back if the call drops. E.164, and it has to reach a
  // human -- an internal extension is no use to a dispatcher. The shape is
  // checked here; which spellings without a + are taken is decided in
  // callbackOnSave, which can see the number already on the row.
  callback_number: z
    .string()
    .regex(/^\+?[1-9]\d{7,14}$/, CALLBACK_WORDS)
    .optional()
    .or(z.literal('')),
  // Sent by the page when a person typed the number, so that one posted back
  // unchanged, or filled in for them, is not taken for a choice. See
  // callbackOnSave.
  callback_typed: z.boolean().optional(),
  notes: z.string().optional(),
  // Only the operator says an address passed carrier validation; a customer
  // marking their own address "verified" would mean nothing.
  status: z.enum(['unverified', 'verified', 'rejected', 'pending']).optional(),
});

/**
 * The callback number a save leaves on the row, and who chose it.
 *
 * A typed number is kept through every later registration and a chosen one
 * is chosen afresh, so the difference has to be recorded -- and a form cannot
 * be trusted to show it. The page used to fill the field with the number the
 * portal would choose and post it back, which made every default look typed;
 * a copy of that page still open in somebody's browser does so today.
 *
 *   nothing sent     the number and its mark stay as they are;
 *   sent empty       nothing is typed: the rule chooses when the phone is
 *                    registered;
 *   marked as typed  the page says a person typed it: typed;
 *   the number the   posted back, not chosen: the mark stays what it was --
 *   row has          a row from before marks were kept stays unmarked;
 *   the number the   filled in by an older page: the rule's, not the
 *   rule gives       person's;
 *   anything else    a person typed it.
 *
 * Stored with its + and its country code (typedCallback): it is compared
 * with the account's numbers, which are, and it is what the carrier is sent.
 * A spelling that cannot be read that way is refused -- unless it is the
 * number already on the row, posted back by the form. That one was taken
 * once, and a save of the address must not start failing over it.
 */
function callbackOnSave(tenant, device, before, body) {
  const kept = { number: before?.callback_number ?? '', source: before?.callback_source ?? '' };
  if (body.callback_number === undefined) return kept;
  if (!String(body.callback_number).trim()) return { number: '', source: '' };
  const postedBack = Boolean(before) && String(before.callback_number ?? '').trim() === String(body.callback_number).trim();
  const number = typedCallback(body.callback_number) || (postedBack ? callbackE164(body.callback_number) : '');
  if (!number) throw new HttpError(422, `${CALLBACK_WORDS}. Ten digits are read as a US or Canadian number.`);
  if (body.callback_typed) return { number, source: 'typed' };
  if (before && callbackE164(before.callback_number) === number) return { number, source: kept.source };
  if (emergencyCallback(tenant, device).e164 === number) return { number, source: 'rule' };
  return { number, source: 'typed' };
}

/** Register or correct the location for one device. */
router.put(
  '/:deviceId',
  wrap(async (req, res) => {
    const device = loadDevice(req, { write: true });
    const body = parse(locationSchema, req.body);
    const after = saveLocation(req, device, body);
    res.json({
      data: { location: after, dispatchable: isDispatchable(after), formatted: formatAddress(after) },
    });
  }),
);

/**
 * Saves one device's address, as a person typed it, and audits it with the
 * address it replaced. Shared by this page's form and the mobile app's own
 * (routes/mobile.js), so the two cannot come to save an address differently.
 * `device` is one phoneFor() returned, already checked as this caller's to
 * write; `body` has been through locationSchema.
 */
export function saveLocation(req, device, body) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(device.tenant_id);
  const before = locationFor(device.id);

  // Changing the address invalidates any previous carrier validation: the
  // new one has not been checked, whatever the old one's state was.
  const addressChanged =
    !before ||
    ['street', 'unit', 'city', 'state', 'postal_code'].some(
      (f) => String(before[f] ?? '') !== String(body[f] ?? ''),
    );
  const status = req.scope.isCustomer
    ? addressChanged
      ? 'unverified'
      : before.status
    : (body.status ?? (addressChanged ? 'unverified' : before.status));
  const callback = callbackOnSave(tenant, device, before, body);

  // One transaction: the carrier ids written down below must not outlive a
  // save that did not happen, nor a save happen without them.
  let leftAtCarrier = null;
  db.transaction(() => {
    // What the carrier holds for the address being replaced is written down
    // before anything here changes, so the leftover row carries the address
    // the carrier was given rather than the new one.
    //
    // The registration under it stops being this phone's once the address
    // changes (below), and nothing else would ever remove it: registering
    // again replaces only an endpoint still on the row, so every move of a
    // softphone or an app left one more endpoint and address at the carrier,
    // billed and listed nowhere. Written down here, it is listed on the
    // Emergency page under "Left at the carrier" and removed there by the
    // background sweep (services/e911-leftovers.js), which asks only about rows
    // more than a minute old. Not at once: until the switch is next given its
    // configuration -- within a minute -- a 911 call from the phone still
    // names the old endpoint, and removing it under that call would change what
    // the call carries. An endpoint or address that any device still uses,
    // including this one once it is registered again, is never removed.
    if (addressChanged && (before?.provider_endpoint_id || before?.provider_address_id)) {
      noteLeftAtCarrier([device.id], { reason: 'its 911 address was changed' });
      leftAtCarrier = {
        endpoint_id: before.provider_endpoint_id || null,
        address_id: before.provider_address_id || null,
      };
    }

    // A phone registered before the portal kept what it gave the carrier has
    // only the number on file to say what that was. It is about to be
    // written over, so it is kept first: the carrier goes on ringing that
    // number back until the phone is registered again, whatever is saved here.
    // The name likewise, as the portal made it in those days -- from the
    // name typed for the phone, else the account and the phone's own user.
    if (before?.provider_endpoint_id && !before.registered_callback && before.callback_number) {
      db.prepare('UPDATE e911_locations SET registered_callback = ? WHERE device_id = ?').run(
        callbackE164(before.callback_number),
        device.id,
      );
    }
    if (before?.provider_endpoint_id && !before.registered_name) {
      db.prepare('UPDATE e911_locations SET registered_name = ? WHERE device_id = ?').run(
        callerName(before, { company: tenant.name, person: device.holder ?? device.label }),
        device.id,
      );
    }

    db.prepare(
      `INSERT INTO e911_locations
         (tenant_id, device_id, caller_name, company_name, street, unit, city, state,
          postal_code, country, status, callback_number, callback_source, notes, verified_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, datetime('now'))
       ON CONFLICT(device_id) DO UPDATE SET
         caller_name = excluded.caller_name,
         company_name = excluded.company_name,
         street = excluded.street,
         unit = excluded.unit,
         city = excluded.city,
         state = excluded.state,
         postal_code = excluded.postal_code,
         country = excluded.country,
         status = excluded.status,
         callback_number = excluded.callback_number,
         callback_source = excluded.callback_source,
         notes = excluded.notes,
         verified_at = excluded.verified_at,
         updated_at = datetime('now')`,
    ).run(
      device.tenant_id,
      device.id,
      body.caller_name ?? '',
      tenant.name,
      body.street,
      body.unit ?? '',
      body.city,
      body.state,
      body.postal_code,
      (body.country ?? 'US').toUpperCase(),
      status,
      callback.number,
      callback.source,
      // Kept when the save does not mention them. Neither the portal's own
      // Emergency page nor the app sends notes, and the app is never shown
      // them, so `?? ''` wiped whatever an administrator had written each
      // time either saved the address. An empty string still clears them.
      body.notes ?? before?.notes ?? '',
      status === 'verified' ? new Date().toISOString() : null,
    );

    // A changed address is no longer the one the carrier holds, so the
    // registration it gave us is stale. Clearing it makes the device show as
    // not dispatchable until it is pushed again -- which is the truth. The
    // carrier's address id goes too: it is the old address's, written down
    // above, and registering again starts from the new one.
    if (addressChanged && before?.provider_endpoint_id) {
      db.prepare(
        `UPDATE e911_locations
            SET provider_endpoint_id='', provider_address_id='', sip_from_id='', sip_geolocation_id='',
                provisioned_at=NULL, registered_callback='', registered_name='',
                provider_error='Address changed since it was registered -- re-register with the carrier'
          WHERE device_id = ?`,
      ).run(device.id);
    } else if (addressChanged && before?.provider_address_id) {
      // An address the carrier was still validating, with no endpoint on it:
      // the old address's too.
      db.prepare(`UPDATE e911_locations SET provider_address_id='' WHERE device_id = ?`).run(device.id);
    }
  })();

  const after = locationFor(device.id);
  audit(req, {
    action: 'e911.registered',
    entity: 'e911_location',
    entityId: after.id,
    tenantId: device.tenant_id,
    // The previous address is kept deliberately: after an incident the
    // question is what the system held when the call was placed.
    detail: {
      device: device.label,
      from: before ? formatAddress(before) : null,
      to: formatAddress(after),
      status: after.status,
      // The old address's registration, now listed to be removed at the carrier.
      ...(leftAtCarrier ? { previous_registration_to_remove: leftAtCarrier } : {}),
      // And the callback number, when the save changed it or who chose it.
      ...((before?.callback_number ?? '') !== after.callback_number || (before?.callback_source ?? '') !== after.callback_source
        ? {
            callback: {
              from: before?.callback_number || null,
              to: after.callback_number || null,
              chosen_by: after.callback_source === 'typed' ? 'a person' : 'the portal, when the phone is registered',
            },
          }
        : {}),
    },
  });

  return after;
}

/**
 * Removing a location leaves the device with no dispatchable address, so it
 * is an administrator's decision and it is logged loudly.
 */
router.delete(
  '/:deviceId',
  wrap(async (req, res) => {
    const device = loadDevice(req, { write: true });
    if (req.user.role === 'customer_user') {
      throw new HttpError(403, 'Only an administrator can remove an emergency location');
    }
    const before = locationFor(device.id);
    if (!before) throw new HttpError(404, 'No location registered for that device');
    // The row is the only record of what the carrier holds for this phone, so
    // its ids are written down with the delete and the carrier is asked to
    // remove them afterwards -- the same as deleting the device, and never in
    // the way of it (services/e911-leftovers.js).
    db.transaction(() => {
      queueCarrierRemoval([device.id], { reason: 'its 911 address was removed on the Emergency page' });
      db.prepare('DELETE FROM e911_locations WHERE device_id = ?').run(device.id);
    })();
    audit(req, {
      action: 'e911.removed',
      entity: 'e911_location',
      entityId: before.id,
      tenantId: device.tenant_id,
      detail: { device: device.label, was: formatAddress(before) },
    });
    res.json({ ok: true });
  }),
);

/**
 * Loads the device whose location is being read or written, and decides
 * whether this caller may do it.
 *
 * A plain user may read and write the locations of the devices they hold,
 * and neither read nor write a colleague's -- where somebody works from is
 * not something the rest of the office needs.
 */
function loadDevice(req, { write }) {
  // With the names of whoever holds the phone and its line, which the name a
  // 911 call carries is made from (emergencyName).
  const device = phoneFor(req.params.deviceId);
  // 404 rather than 403 across a tenant boundary, as everywhere else, so the
  // API never confirms which device ids exist.
  if (!device) throw new HttpError(404, 'Device not found');
  req.scope.assertTenant(device.tenant_id);

  if (req.user.role === 'customer_user' && device.user_id !== req.user.id) {
    throw new HttpError(403, write ? 'You can only change the location of your own devices' : 'That is not your device');
  }
  // On a web page of their own, the browser phone's and no other. A changed
  // address is off the carrier until it is registered again, and for a desk
  // phone that is an administrator's to do: somebody correcting a suite
  // number here would have left their desk phone unregistered for 911 with
  // nobody told. The apps ask about their own phone and are not affected.
  if (req.personal && device.kind !== 'webrtc') {
    throw new HttpError(403, 'Only your browser phone’s address can be set here. Ask your administrator to change the address of another phone.');
  }
  // Looked at, it is a device like any other. Changed, it would put an address
  // on file, or register one at the carrier, for a phone that is nowhere.
  if (write && isTestPhone(device)) {
    throw new HttpError(422, 'This is a test phone. It is nowhere, it is gone in a few hours, and it cannot call 911, so it has no emergency address.');
  }
  return device;
}

const testSchema = z.object({
  result: z.enum(Object.keys(RESULTS), { message: 'Choose what the 933 recording read back' }),
  note: z.string().max(500).optional(),
  // The 933 call this is the result of, when the page knew which.
  emergency_call_id: z.coerce.number().int().positive().optional().nullable(),
});

/**
 * Writes down what a 933 call from this phone read back.
 *
 * An account administrator's or staff's to record, not a plain user's: it is
 * the account's evidence that 911 works from the phone. A phone on another
 * account is a 404 to anybody, as everywhere here. Nothing about a phone's
 * provisioning or registration waits on this.
 */
router.post(
  '/:deviceId/tests',
  wrap(async (req, res) => {
    // Asked before the phone is looked up, so the answer to a plain user is
    // the same whichever phone they name.
    if (req.user.role === 'customer_user') {
      throw new HttpError(403, 'Only an account administrator can record a 933 test');
    }
    const device = loadDevice(req, { write: true });
    const body = parse(testSchema, req.body);
    const row = recordTest(device, {
      result: body.result,
      note: body.note ?? '',
      emergencyCallId: body.emergency_call_id ?? null,
      by: req.user,
    });
    audit(req, {
      action: 'e911.test_recorded',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: {
        device: device.label,
        result: row.result,
        note: row.note || undefined,
        address: row.address,
        callback_number: row.callback_number,
        emergency_call_id: row.emergency_call_id ?? undefined,
      },
    });
    res.status(201).json({ data: stateOf(device.id) });
  }),
);

// ------------------------------------------------------ carrier provisioning --

/**
 * Checks an address with the carrier without committing to it.
 *
 * Separate from provisioning because an address that fails an MSAG lookup
 * needs correcting by a human, and finding that out mid-provision loses the
 * reason it failed.
 */
router.post(
  '/:deviceId/validate',
  wrap(async (req, res) => {
    const device = loadDevice(req, { write: true });
    const body = parse(locationSchema, req.body);
    const result = await emergencyProvider().validateAddress(body);
    res.json({ data: { ...result, provider: emergencyProvider().name } });
  }),
);

/**
 * What the carrier holds for this device, read back by the stored ids.
 *
 * "The portal says registered and the carrier's portal shows nothing" is
 * the question this answers. Dynamic emergency addresses do not appear
 * where Telnyx's portal lists E911 on numbers; reading them back through
 * the API is the only way to see them, and comparing what comes back with
 * what the portal stored is the only way to know the two still agree.
 */
router.get(
  '/:deviceId/carrier',
  wrap(async (req, res) => {
    const device = loadDevice(req, { write: false });
    const loc = locationFor(device.id);
    // The endpoint is the registration. An address id on its own is one the
    // carrier was still validating, which is not a 911 call's location. (One
    // left from a registration that a changed address has since undone used
    // to stay here too; it is now written down to be removed, and cleared.)
    if (!loc?.provider_endpoint_id) {
      throw new HttpError(
        409,
        loc?.status === 'pending'
          ? 'The carrier is still validating this address; nothing is registered yet. Press Save & register again to finish.'
          : 'This device is not registered with the carrier, so there is nothing to read back.',
      );
    }
    const provider = emergencyProvider();
    if (loc.provider && loc.provider !== provider.name) {
      throw new HttpError(409, `This device was registered with ${loc.provider}, and the portal is now set to ${provider.name}.`);
    }
    const held = await provider.inspect({ addressId: loc.provider_address_id, endpointId: loc.provider_endpoint_id });
    const fromMatches = held.endpoint.found && (!held.endpoint.sip_from_id || held.endpoint.sip_from_id === loc.sip_from_id);
    // The number the carrier would ring back and the name it would show are
    // the carrier's own copies, fixed when the phone was registered. They are
    // compared with what would be sent today, because this is the one place
    // the portal hears them from the carrier and not from its own record --
    // for a phone registered before the portal kept that record, the only
    // place. A carrier that does not say (the simulated one) is not compared.
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(device.tenant_id);
    const expected = {
      callback_number: emergencyCallback(tenant, device, { location: loc }).e164,
      caller_name: emergencyName(loc, tenant, device),
    };
    const theirNumber = callbackE164(held.endpoint.callback_number);
    const numberDiffers = Boolean(
      theirNumber && expected.callback_number && theirNumber !== callbackE164(expected.callback_number),
    );
    // Names are compared as words, not as bytes: a carrier that stores a name
    // in capitals, or with its spaces tidied, holds the same name, and a
    // verdict that said "Register again" for that would say it for ever.
    const asWords = (name) => String(name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
    const nameDiffers = Boolean(held.endpoint.caller_name && asWords(held.endpoint.caller_name) !== asWords(expected.caller_name));
    const stale = numberDiffers
      ? `The carrier holds this address and an endpoint for this device, and would call back ${theirNumber}. ` +
        `The callback number for this phone is now ${expected.callback_number}. Register again so the carrier has it.`
      : nameDiffers
        ? `The carrier holds this address and an endpoint for this device, under the name "${held.endpoint.caller_name}". ` +
          `The name for this phone is now "${expected.caller_name}". Register again so the carrier has it.`
        : '';
    // The endpoint has a status of its own, and the carrier says a 911 call
    // placed before it is activated goes to a national call centre without
    // the address. So it is judged as the address is: activated, or not.
    const endpointStatus = String(held.endpoint.status ?? '').toLowerCase();
    const endpointDown = endpointStatus !== 'activated';
    const verdict = !held.endpoint.found
      ? 'The carrier has no endpoint under the id the portal stored. A 911 call from this device would carry no location. Register again.'
      : !held.address.found
        ? 'The carrier has the endpoint but not the address it was registered to. Register again.'
        : String(held.address.status).toLowerCase() !== 'activated'
          ? `The carrier holds the address as "${held.address.status || 'unknown'}", not activated. Register again, or check it in the carrier portal.`
          : endpointStatus === 'rejected'
            ? 'The carrier holds the address, activated, but has rejected the endpoint for this device. A 911 call from it would carry no location. Register again.'
            : endpointDown
              ? `The carrier holds the address, activated, but holds the endpoint for this device as "${held.endpoint.status || 'unknown'}", not activated. Until it is, a 911 call from this device reaches a national call centre without this address. Check again in a minute; if it stays so, register again or ask the carrier why.`
              : !fromMatches
                ? 'The carrier holds an endpoint, but its identity differs from the one the portal stored. Register again so the two agree.'
                : stale ||
                  'The carrier holds this address, activated, and an endpoint for this device. A 911 call from it will carry this location.';
    // The carrier has since activated an endpoint the phone was registered
    // under before it had: the note saying so comes off the row, and the
    // page stops showing the phone as not yet activated.
    if (loc.provider_error === NOT_YET_ACTIVATED && held.endpoint.found && !endpointDown && fromMatches) {
      db.prepare(`UPDATE e911_locations SET provider_error='' WHERE device_id=? AND provider_error=?`)
        .run(device.id, NOT_YET_ACTIVATED);
    }
    res.json({
      data: {
        provider: provider.name,
        ok:
          held.endpoint.found && held.address.found && String(held.address.status).toLowerCase() === 'activated' &&
          !endpointDown && fromMatches && !stale,
        verdict,
        // What the portal would send today, beside what the carrier says it holds.
        expected,
        ...held,
        stored: {
          address_id: loc.provider_address_id,
          endpoint_id: loc.provider_endpoint_id,
          sip_from_id: loc.sip_from_id,
          sip_geolocation_id: loc.sip_geolocation_id,
          provisioned_at: loc.provisioned_at,
        },
      },
    });
  }),
);

/**
 * Kept on the row of a phone registered under an endpoint the carrier had yet
 * to activate, and taken off by the first "Check with carrier" that finds it
 * activated.
 */
const NOT_YET_ACTIVATED =
  'The carrier took this registration but had not activated it yet. Until it does, a 911 call from this phone ' +
  'reaches a national call centre without this address. Press "Check with carrier" in a few minutes; ' +
  'test with 933 once it says activated.';

/**
 * What a refused registration of a phone that keeps its registration adds:
 * see "ONE THING THIS ORDER ASSUMES" below.
 */
const SECOND_ENDPOINT_REFUSED =
  " If the carrier's words say it will not take a second registration on an address it already holds, send " +
  'those words to whoever looks after this system before doing anything else (see "Not yet proven" in the ' +
  'deployment guide). The only way round it today is to change the address, save and register: that registers ' +
  'the address afresh, but the phone has no registration from the save until that succeeds. The old one is ' +
  'listed on the Emergency page under "Left at the carrier" and removed there within a quarter of an hour.';

/**
 * Registers one phone's location with the carrier and stores the ids the
 * dialplan needs. Shared by the button on one phone and the one that
 * registers every flagged phone of an account again.
 *
 * THE NUMBER AND THE NAME are chosen here, at the moment of registering, by
 * the functions everything else reads (emergencyCallback, emergencyName). A
 * number a person typed for the phone is kept. Any other -- chosen by the
 * portal last time, or on a row from before that was recorded -- is chosen
 * afresh, because the carrier keeps what it is given until the next
 * registration, and a default written down once went on being sent long after
 * the number had stopped ringing anything. What the carrier was given is kept
 * on the row beside it (registered_callback, registered_name), so the page can
 * say when the two have come apart.
 *
 * A PHONE THAT IS ALREADY REGISTERED keeps that registration until the new
 * one exists. The carrier has no way to change an endpoint, so a new number
 * or name means a new endpoint; the old one used to be deleted first, and for
 * as long as the rest took -- or for good, if the carrier then refused -- the
 * phone had no location at the carrier while the switch went on sending the
 * id of the one just deleted. Now the new endpoint is created first, on the
 * address the carrier already holds and has activated; its ids are saved; and
 * only then is the old endpoint removed. If the carrier refuses, the row and
 * the old endpoint are exactly as they were, and the refusal says so. What is
 * left is the time until the switch is next given its configuration (a minute
 * at most): until then it sends the old endpoint's id, which by then is gone.
 * That gap cannot be closed from here -- the carrier issues a new id with
 * every endpoint -- and it is why a phone registered again should be tested
 * with 933 a minute later, not at once.
 *
 * AND IT IS NOT MOVED ONTO AN ENDPOINT THE CARRIER HAS YET TO ACTIVATE. The
 * carrier gives a new endpoint a status of its own, and a 911 call under one
 * it has not activated reaches a national call centre without the address --
 * worse than the registration being replaced, wrong number and all. So the
 * driver reads the new endpoint back until the carrier says it is activated,
 * bounded like the wait for an address. One the carrier rejects, or has not
 * activated when the time is up, the driver deletes again and reports as a
 * refusal; here that is a failure like any other, so the row and the old
 * endpoint are exactly as they were and the person is told so.
 *
 * ONE THING THIS ORDER ASSUMES AND NOBODY HAS PROVED: that the carrier takes
 * a second endpoint on an address while the first is still there. If it
 * refuses, the phone keeps what it had, and the refusal says what can be
 * done and what that costs. Deleting the old endpoint first to get round it
 * is the owner's decision, not this code's.
 */
export async function registerWithCarrier(req, device) {
  // A plain user gets this far only for a phone that moves with them -- see
  // mayRegister -- and the audit says it was them rather than an administrator.
  const byHolder = req.user?.role === 'customer_user';
  const loc = locationFor(device.id);
  if (!loc) throw new HttpError(400, 'Register an address for this device first');
  // Named, so there is something to fix. A previous rejection by the
  // carrier is not a reason to refuse here: registering again is how a
  // rejected address is retried.
  if (!isComplete(loc)) {
    const missing = missingFields(loc).map((f) => FIELD_LABELS[f] ?? f);
    throw new HttpError(422, `The address is missing: ${missing.join(', ')}. Fill ${missing.length === 1 ? 'it' : 'them'} in and save before registering.`);
  }

  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(device.tenant_id);
  const callback = emergencyCallback(tenant, device, { location: loc });
  if (!callback.e164) {
    throw new HttpError(422, 'A callback number is required — a PSAP needs a number that rings back, and this account has no number to use');
  }
  const name = emergencyName(loc, tenant, device);
  const provider = emergencyProvider();

  // The registration a 911 call from this phone is using now, if it has one
  // with this carrier. It is what must not be lost to a failed attempt.
  const live = loc.provider === provider.name && isDispatchable(loc);

  let result;
  try {
    result = await provider.provision({
      address: loc,
      callbackNumber: callback.e164,
      callerName: name,
      // An address the carrier already has for this phone: the one a live
      // registration stands on (the address has not changed since, or the
      // save that changed it would have cleared the registration), or one it
      // was still validating last time. Carry on from it rather than
      // creating another.
      existingAddressId:
        (live || loc.status === 'pending') && loc.provider === provider.name ? loc.provider_address_id : '',
      // A phone with no working registration has nothing to lose to an
      // endpoint the carrier is still activating, and keeps it as it always
      // did; one with a working registration is not moved onto it.
      acceptPending: !live,
    });
  } catch (err) {
    // Not a failure: the carrier has the address and has not finished
    // validating it. Kept as pending with the carrier's id, so the next
    // attempt finishes rather than starting over. An endpoint the phone
    // already had is still at the carrier, and still on the row.
    if (err?.details?.pending) {
      // A phone with a registration that stands is not marked as waiting: it
      // is registered, and a 911 call from it carries its location. Only the
      // address the carrier is validating is noted, for the next attempt.
      db.prepare(
        `UPDATE e911_locations
            SET status = CASE WHEN ? THEN status ELSE 'pending' END,
                provider=?, provider_address_id=?, provider_error=''
          WHERE device_id=?`,
      ).run(live ? 1 : 0, provider.name, String(err.details.address_id ?? ''), device.id);
      audit(req, {
        action: 'e911.register_pending',
        entity: 'e911_location',
        entityId: loc.id,
        tenantId: device.tenant_id,
        detail: {
          device: device.label,
          provider: provider.name,
          address_id: err.details.address_id,
          ...(live ? { kept: 'the registration it already had' } : {}),
        },
      });
      if (!live) throw err;
      throw new HttpError(
        err.status,
        'The carrier is still validating this emergency address, so the phone has not been registered again yet. ' +
          'The registration it already had was left as it was: press Register again in a minute to finish.',
        err.details,
      );
    }
    // The carrier's own words are what the person fixing this needs, so
    // they are stored rather than flattened into "provisioning failed" --
    // unless the phone has a registration that still stands. That one is
    // left exactly as it was: marking it rejected would take a working
    // location away from the phone because a replacement could not be made.
    // An endpoint the carrier had not activated in time was not refused, so
    // a phone with no registration is not marked as refused for it either:
    // the words are kept, and pressing again tries afresh.
    const notYet = Boolean(err?.details?.endpoint_not_activated);
    if (!live && notYet) {
      db.prepare(`UPDATE e911_locations SET provider_error=? WHERE device_id=?`).run(err.message, device.id);
    } else if (!live) {
      db.prepare(
        `UPDATE e911_locations SET status='rejected', provider_error=?, provider=? WHERE device_id=?`,
      ).run(err.message, provider.name, device.id);
    }
    audit(req, {
      action: 'e911.register_failed',
      entity: 'e911_location',
      entityId: loc.id,
      tenantId: device.tenant_id,
      detail: { device: device.label, error: err.message, ...(live ? { kept: 'the registration it already had' } : {}) },
    });
    // A refusal, as against a failure, of a phone that keeps its registration
    // could be the one this order cannot get past: the new endpoint was to
    // stand on the address that already carries the old one, and a carrier
    // that will not have two there refuses every press. Nobody has seen it
    // do so; if it does, the person is told the only way round that exists
    // today, what it costs, and to send the carrier's words on.
    // (The driver says a carrier that failed -- a 5xx -- as 424; only the
    // carrier turning the request down, 422, is such a refusal.)
    const refused = Number.isInteger(err.status) && err.status < 500;
    const turnedDown = err.status === 422;
    const kept = !live
      ? ''
      : ' The registration this phone already had was left as it was.' +
        (turnedDown && !notYet ? SECOND_ENDPOINT_REFUSED : '');
    // The carrier's words do not always end a sentence; ours start a new one.
    const withKept = (message) => (kept ? `${message}${/[.!?]$/.test(message) ? '' : '.'}${kept}` : message);
    // Whatever failed, the person registering sees what it was. An error
    // without a status used to reach them as "The server could not
    // complete that" -- and so did one with a 5xx, because a web server in
    // front of the portal replaces a 502 body with its own page. 424: the
    // request depended on the carrier, and the carrier failed.
    if (refused) {
      if (!kept) throw err;
      throw new HttpError(err.status, withKept(err.message), err.details);
    }
    throw new HttpError(424, withKept(`Registering with the carrier failed: ${err.message}`));
  }

  // An endpoint is the same one when the carrier hands back the id the row
  // already has -- the simulated carrier does, for the same address and
  // number. There is then nothing new to take back and nothing old to remove.
  const previous = loc.provider === provider.name ? loc.provider_endpoint_id : '';
  const replaced = Boolean(previous) && previous !== String(result.endpoint_id ?? '');
  const typed = callback.source === 'typed';
  // Said on the row, where the page shows a carrier's words, until the next
  // registration or check replaces it: a phone the carrier has yet to
  // activate is registered, and its 911 call does not carry the address yet.
  const stillPending = String(result.endpoint_status ?? 'activated').toLowerCase() === 'pending';
  const pendingNote = stillPending ? NOT_YET_ACTIVATED : '';

  // The carrier has it; now the portal has to. A save that fails here
  // leaves an endpoint at the carrier nobody knows about, so it is taken
  // back, and the failure is said as what it is rather than as a generic
  // server error -- which is how three endpoints came to exist at Telnyx
  // for one phone while the page said only that the server could not
  // complete it.
  try {
    db.prepare(
      `UPDATE e911_locations
          SET provider=?, provider_address_id=?, provider_endpoint_id=?,
              sip_from_id=?, sip_geolocation_id=?, provider_error=?,
              status='verified', verified_at=datetime('now'), provisioned_at=datetime('now'),
              callback_number=?, callback_source=?, registered_callback=?, registered_name=?
        WHERE device_id=?`,
    ).run(
      provider.name,
      String(result.address_id ?? ''),
      String(result.endpoint_id ?? ''),
      String(result.sip_from_id ?? ''),
      String(result.sip_geolocation_id ?? ''),
      pendingNote,
      callback.e164,
      typed ? 'typed' : 'rule',
      callback.e164,
      name,
      device.id,
    );
  } catch (err) {
    if (!previous || replaced) await provider.deprovision({ endpointId: result.endpoint_id }).catch(() => {});
    throw new HttpError(
      424,
      `The carrier registered the address, but the portal could not save the result (${err.message}). ` +
        'The registration was taken back so it can be tried again.' +
        (live ? ' The registration this phone already had was left as it was.' : ''),
    );
  }

  // An endpoint from an earlier registration is replaced, not joined: the
  // carrier would otherwise hold one per attempt for this device, and only
  // the newest is the one a 911 call names. Removed last, once the new one is
  // on the row. If the carrier will not remove it, the registration stands
  // all the same -- a spare endpoint nothing names is untidy, not unsafe --
  // and it is written down so somebody can clear it.
  let leftover = '';
  if (replaced) {
    try {
      await provider.deprovision({ endpointId: previous });
    } catch (err) {
      leftover = String(err?.message ?? err);
      console.error(`[e911] the endpoint ${previous} that device ${device.id} was registered under before could not be removed at the carrier: ${leftover}`);
    }
  }

  audit(req, {
    action: 'e911.registered_with_carrier',
    entity: 'e911_location',
    entityId: loc.id,
    tenantId: device.tenant_id,
    detail: {
      device: device.label,
      provider: provider.name,
      address: formatAddress(loc),
      endpoint_id: result.endpoint_id,
      // What the carrier now rings back and shows, and who chose the number.
      callback_number: callback.e164,
      callback_chosen_by: typed ? 'a person' : `the portal (${callback.source})`,
      caller_name: name,
      ...(replaced ? { replaced_endpoint: previous } : {}),
      ...(leftover ? { replaced_endpoint_not_removed: leftover } : {}),
      ...(stillPending ? { endpoint_status: 'pending' } : {}),
      // Registered by the person it is assigned to rather than by an
      // administrator: a mobile app or softphone, which moves with them.
      ...(byHolder ? { registered_by: 'the person this device is assigned to' } : {}),
    },
  });

  return locationFor(device.id);
}

router.post(
  '/:deviceId/register',
  wrap(async (req, res) => {
    const device = loadDevice(req, { write: true });
    // Registering commits something to a third party under the account's
    // name, so it is an administrator's action even though editing the
    // address is not -- except for a mobile app or softphone, which the
    // person it is assigned to may register themselves (mayRegister).
    if (!mayRegister(req, device)) {
      // A plain user's own device, by now: loadDevice has refused anybody
      // else's. So it is one that stays where it was installed.
      throw new HttpError(
        403,
        "Only an account administrator can register this device's address with the carrier: it stays where " +
          'it is installed. You can save the address; ask an administrator to register it.',
      );
    }
    const after = await registerWithCarrier(req, device);
    res.json({ data: { location: after, dispatchable: isDispatchable(after), provisioned: isProvisioned(after) } });
  }),
);

const siteAnswer = z.object({
  answer: z.enum(['here', 'keep']),
  // The address the person was looking at when they said yes. It may have
  // been changed by somebody else since the page was opened, and "yes" is
  // about the one they read.
  address: z.string().max(400).optional().default(''),
});

/**
 * Whether this phone is at its site's address, answered by a person.
 *
 * 'here' puts the site's address on the phone and registers it, by the two
 * functions the address form uses: the same record of what it replaced, the
 * same carrier, the same refusals. 'keep' says the address it has is right and
 * writes that down, so the phone is not asked about again until it or the site
 * moves. One phone at a time, and there is no request that answers for several:
 * the address responders are sent to is somebody's word about one phone.
 *
 * Nothing else takes an address from a site. An administrator's, as putting a
 * phone on a site is, and registering a phone that stays where it is.
 */
router.post(
  '/:deviceId/site-address',
  wrap(async (req, res) => {
    const device = loadDevice(req, { write: true });
    requireCustomerAdmin(req);
    const body = parse(siteAnswer, req.body);
    const site = device.site_id
      ? db.prepare('SELECT * FROM sites WHERE id = ? AND tenant_id = ?').get(device.site_id, device.tenant_id)
      : null;
    if (!site) throw new HttpError(409, 'This phone is not on a site.');
    const before = locationFor(device.id);

    if (body.answer === 'keep') {
      if (!isDispatchable(before)) {
        throw new HttpError(409, isComplete(before)
          ? `This phone's 911 address, ${formatAddress(before)}, is saved and not registered, so a 911 call from it carries no address. Register it, or another one.`
          : 'This phone has no complete 911 address to keep. Set one.');
      }
      db.prepare('UPDATE devices SET site_check = ? WHERE id = ?').run(siteAddress(site) ? keptMark(site) : '', device.id);
      audit(req, {
        action: 'e911.site_address_kept',
        entity: 'device',
        entityId: device.id,
        tenantId: device.tenant_id,
        detail: { device: device.label, site: site.name, address: formatAddress(before), site_address: formatAddress(siteAddress(site)) },
      });
      return res.json({ data: { location: before, dispatchable: isDispatchable(before), provisioned: isProvisioned(before) } });
    }

    const address = siteAddress(site);
    if (!address) throw new HttpError(409, `${site.name} has no complete address. Fill it in under Directory, or set this phone's address by hand.`);
    if (formatAddress(address) !== body.address) {
      throw new HttpError(409, `The address of ${site.name} is now ${formatAddress(address)}. Read it, and answer again if the phone is there.`);
    }
    // For a phone that is registered, asked before anything is written. Saving
    // takes that registration off it, so an address the carrier will not have
    // -- a slip in the site's own, about to be put on every phone there --
    // must not get so far. A phone with none has nothing to lose by trying.
    if (isDispatchable(before)) {
      const unchanged = "This phone's 911 address and registration were not changed.";
      let checked;
      try {
        checked = await emergencyProvider().validateAddress(address);
      } catch (err) {
        throw new HttpError(424, `The carrier could not be asked about the address: ${err.message}${/[.!?]$/.test(err.message) ? '' : '.'} ${unchanged}`);
      }
      if (!checked.valid) {
        throw new HttpError(
          422,
          `The carrier would not accept the address of ${site.name}${checked.errors.length ? `: ${checked.errors.join('; ')}` : ''}. ` +
            `${unchanged} Correct the site's address under Directory, or set this phone's by hand.`,
        );
      }
    }
    saveLocation(req, device, {
      ...Object.fromEntries(PARTS.map((p) => [p, address[p]])),
      // The name typed for the phone is the phone's and stays, as its callback
      // number and notes do by not being mentioned.
      caller_name: before?.caller_name ?? '',
    });
    db.prepare("UPDATE devices SET site_check = '' WHERE id = ?").run(device.id);
    audit(req, {
      action: 'e911.site_address_confirmed',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: { device: device.label, site: site.name, from: before ? formatAddress(before) : null, to: formatAddress(address) },
    });
    try {
      await registerWithCarrier(req, phoneFor(device.id));
    } catch (err) {
      // The address is on the phone and is not live, which "nothing happened"
      // would hide. It is on the lists of phones without one from here on.
      const words = String(err?.message ?? err);
      throw new HttpError(
        Number.isInteger(err?.status) ? err.status : 424,
        `${words}${/[.!?]$/.test(words) ? '' : '.'} The address is saved for this phone and is not registered yet: a 911 call from it carries no address until it is. Register it on the Emergency (E911) page.`,
        err?.details,
      );
    }
    const after = locationFor(device.id);
    res.json({ data: { location: after, dispatchable: isDispatchable(after), provisioned: isProvisioned(after) } });
  }),
);

/** How many phones one press of "Register all again" works through. */
const REREGISTER_AT_ONCE = 25;
/**
 * And for how long. Each phone may wait on the carrier to activate an
 * address and an endpoint, and a web server in front of the portal gives up
 * on a request long before twenty-five such waits have passed -- the person
 * would see its error page for work that was in fact being done, and not
 * which phones were done. No phone is started after this; the ones not
 * reached are counted in `remaining`, for the next press, not as failed.
 * Settable for the tests; nothing has to set it.
 */
const REREGISTER_FOR_MS = Number(process.env.E911_REREGISTER_FOR_MS || 40_000);

/**
 * Registers again every phone on the account that the coverage report flags
 * as registered under a number or a name that is no longer the one it would
 * send -- the phones listed under "Gaps to close" with a "Register again"
 * button, in one press.
 *
 * Nothing registers a phone again by itself: not an update, not a start, not
 * a sync. It is a change at the carrier under the account's name, and it is
 * a person's to make. This is that person making it for many phones at once
 * -- an account administrator, or the staff who look after the account, the
 * same people who may press the button on one phone.
 *
 * Each phone is registered by the function the one-phone button uses, so
 * each keeps the registration it has if the carrier refuses the new one, and
 * each is audited on its own. One phone failing does not stop the rest; the
 * answer says which were done and which were not, in the carrier's words.
 * A press works through a bounded number, for a bounded time, so a large
 * account cannot hold one request open for minutes; `remaining` says how many
 * are left for the next.
 *
 * A phone whose number at the carrier may have been typed on purpose is not
 * done here. Its row is from before the portal recorded who chose the
 * number, the number is not one of the account's, and one press for every
 * phone would replace a remote worker's mobile with the main menu. Its own
 * button stays, beside a line that says what to look at first.
 */
router.post(
  '/reregister-flagged',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);

    // Not the phones whose number at the carrier a person may have typed on
    // purpose (may_be_typed): replacing one of those is decided phone by
    // phone, by somebody who has read its line.
    const flagged = coverage(tenant.id).callback_gaps.filter((g) => g.reregister && !g.may_be_typed);
    const registered = [];
    const failed = [];
    const started = Date.now();
    let begun = 0;
    for (const gap of flagged.slice(0, REREGISTER_AT_ONCE)) {
      if (begun && Date.now() - started > REREGISTER_FOR_MS) break;
      begun += 1;
      const device = phoneFor(gap.device_id);
      // Read a moment ago under this account; checked again all the same,
      // since what follows is a change at the carrier.
      if (!device || device.tenant_id !== tenant.id) continue;
      try {
        const after = await registerWithCarrier(req, device);
        registered.push({ device_id: device.id, label: device.label, callback_number: after.registered_callback });
      } catch (err) {
        failed.push({ device_id: device.id, label: device.label, error: String(err?.message ?? err) });
      }
    }

    res.json({
      data: {
        registered,
        failed,
        remaining: Math.max(0, flagged.length - begun),
      },
    });
  }),
);
