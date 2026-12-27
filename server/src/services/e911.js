import { db } from '../db/index.js';
import { noticeState } from '../lib/emergency-notify.js';
import { checkDidDestination, didDestinationLabel } from '../lib/did-destination.js';
import { normalizeE164 } from './caller-id.js';
import { EMERGENCY_ONLY, canCall911 } from '../lib/emergency-only.js';
import { sendingOnStopped } from '../lib/dial-permissions.js';

/**
 * Emergency calling.
 *
 * Two US rules drive the shape of this, and neither is about the phone
 * number:
 *
 *   Kari's Law (47 CFR 9.16) -- 911 must be reachable by dialling 911, with
 *   no prefix, from any handset; and the system must notify someone on site
 *   when it happens, so a person can meet the responders at the door.
 *
 *   RAY BAUM'S Act s.506 (47 CFR 9.8) -- what reaches the PSAP must be a
 *   *dispatchable location*: a validated street address plus the detail
 *   needed to find the caller inside it -- floor, suite, room. For a device
 *   that moves, the holder must be able to keep that location current.
 *
 * So a location belongs to a *device*: the thing that is actually somewhere.
 * A person with a desk phone at the office and a softphone at home is in two
 * places at once, and one address covering both is wrong for one of them.
 * This module owns the rules about when a location is usable; the routes own
 * who may change it.
 */

/** The address fields a dispatchable location cannot do without. */
const REQUIRED = ['street', 'city', 'state', 'postal_code'];

export function locationFor(deviceId) {
  return db.prepare('SELECT * FROM e911_locations WHERE device_id = ?').get(Number(deviceId)) ?? null;
}

/**
 * Has somebody typed in a full address? Necessary, and on its own worth
 * nothing to a caller in trouble.
 *
 * Fields only. A carrier rejection used to count as incomplete too, and a
 * rejected row stays rejected when the same address is saved again -- so one
 * failed registration, for whatever reason, left a complete address refused
 * as "incomplete" on every retry, with nothing in it to fix. Rejection is
 * its own state: it keeps a device from being dispatchable (below) and is
 * reported as a rejection, and registering again is how it is cleared.
 */
export function isComplete(loc) {
  if (!loc) return false;
  return REQUIRED.every((f) => String(loc[f] ?? '').trim().length > 0);
}

/**
 * Has the carrier been told? This is the distinction that matters: an address
 * sitting in our database that Telnyx has never seen will not reach a PSAP,
 * however carefully it was typed. The endpoint id and the sip_from_id are the
 * carrier's own receipt that the location is live.
 */
export function isProvisioned(loc) {
  return Boolean(loc?.provider_endpoint_id && loc?.sip_from_id);
}

/**
 * What a 911 call from this device would actually deliver. Both halves are
 * required -- a complete address nobody has registered is not dispatchable,
 * and neither is a registration whose address has since been emptied.
 */
export function isDispatchable(loc) {
  return isComplete(loc) && isProvisioned(loc) && loc.status !== 'rejected';
}

export function missingFields(loc) {
  if (!loc) return [...REQUIRED];
  return REQUIRED.filter((f) => !String(loc[f] ?? '').trim());
}

/** One line, the way it would be read out to a dispatcher. */
export function formatAddress(loc) {
  if (!loc) return '';
  return [loc.street, loc.unit, loc.city, loc.state, loc.postal_code, loc.country !== 'US' ? loc.country : '']
    .map((p) => String(p ?? '').trim())
    .filter(Boolean)
    .join(', ');
}

/**
 * What the PSAP should see. Defaults to the company and the person, because
 * a dispatcher needs both: which organisation, and who to ask for.
 */
export function callerName(loc, { company, person } = {}) {
  if (loc?.caller_name?.trim()) return loc.caller_name.trim();
  const parts = [company ?? loc?.company_name, person].map((p) => String(p ?? '').trim()).filter(Boolean);
  return parts.join(' - ');
}

/**
 * The name a 911 call from this phone carries: the one typed for the phone
 * where there is one, else the account and the person.
 *
 * The person is whoever the phone is assigned to. A phone assigned to nobody
 * that sits on somebody's line -- which is how every phone added along with
 * its extension was left, before phones followed their people -- is that
 * person's phone in every sense a dispatcher cares about, so the line's
 * holder is next, and only a phone on nobody's line is named by its label.
 *
 * One function because three things have to say the same name: the location
 * table the switch is given, the on-site notice, and the carrier, which is
 * told once when the phone is registered and shows the dispatcher what it was
 * told. `device` needs `holder`, `line_holder` and `label`.
 */
export function emergencyName(location, tenant, device) {
  return callerName(location, {
    company: tenant?.name,
    person: device?.holder ?? device?.line_holder ?? device?.label,
  });
}

/**
 * What is worth a second look about the name a phone sends, or ''.
 *
 * Two things, and neither is a fault the portal can be sure of, so they are
 * said beside the name and are not counted as gaps. A name typed for the
 * phone is sent whoever holds the phone now -- it stays when the phone is
 * handed to somebody else -- so one that does not mention the person the
 * phone belongs to is pointed out. And a phone that belongs to nobody, on
 * nobody's line, is named by its label, which tells a dispatcher who to ask
 * for only if the label does.
 */
export function nameNote(location, device) {
  const person = device?.holder ?? device?.line_holder ?? '';
  const typed = String(location?.caller_name ?? '').trim();
  if (typed) {
    return person && !typed.toLowerCase().includes(String(person).trim().toLowerCase())
      ? `This name was typed for the phone and does not mention ${person}, whose phone it is now. Clear it to send the account and ${person}, or type the right one.`
      : '';
  }
  return person
    ? ''
    : "Nobody is assigned to this phone or its line, so the phone's label is sent as the person's name. Assign the phone to its user under Devices.";
}

/**
 * One device's 911 address in brief, for something that cannot show the
 * Emergency page -- the mobile app reads it with its configuration.
 *
 *   address       the address as it would be read to a dispatcher, or ''
 *   dispatchable  whether a 911 call from the device carries it
 *   status        the address's own state (unverified, pending, verified,
 *                 rejected), or null when there is none
 *   needs         what is missing before it is carried: 'address' (none,
 *                 one with a part missing, or one the carrier refused),
 *                 'registration' (complete, not live with the carrier), or
 *                 null
 *
 * An address the carrier refused needs correcting, not sending again: an app
 * that read 'registration' would offer its holder the button that sends the
 * same address to be refused the same way.
 */
export function deviceEmergency(device) {
  const location = locationFor(device.id);
  const dispatchable = isDispatchable(location);
  return {
    device_id: device.id,
    address: formatAddress(location),
    dispatchable,
    status: location?.status ?? null,
    needs: dispatchable
      ? null
      : isComplete(location) && location.status !== 'rejected'
        ? 'registration'
        : 'address',
  };
}

/** One phone with the two names emergencyName() reads, or undefined. */
export function phoneFor(deviceId) {
  return db
    .prepare(
      `SELECT d.*, u.name AS holder, lu.name AS line_holder
         FROM devices d
         LEFT JOIN users u      ON u.id = d.user_id
         LEFT JOIN extensions e ON e.id = d.extension_id
         LEFT JOIN users lu     ON lu.id = e.user_id
        WHERE d.id = ?`,
    )
    .get(Number(deviceId));
}

/** What stands in for the address of a phone that has none a dispatcher could be sent. */
export const UNREGISTERED = 'UNREGISTERED';

/**
 * The name and the address a 911 call from this phone goes out with, as they
 * are on file -- or, for a phone with nothing dispatchable, the placeholders
 * that say so.
 *
 * One function because two readers have to agree about it. The location table
 * the switch is given (renderEmergencyLocations in services/asterisk.js)
 * writes these into the dialplan, and the on-site notice
 * (services/emergency-notice.js) prints them for the people who will meet the
 * responders. The notice cannot take them from the switch: what the switch
 * reports has been through a filter that removes commas, apostrophes and
 * accents, and until the switch has its new dialplan, hyphens. Worked out
 * here, once, the two cannot come to differ in substance.
 *
 * `device` needs its id, the name of whoever holds it (`holder`) and its
 * label; `tenant` needs the account's name. The text is as it was typed --
 * whoever writes it into a dialplan line or an email makes it safe for that.
 */
export function emergencyIdentity(tenant, device) {
  const location = locationFor(device.id);
  if (!isDispatchable(location)) {
    return { location, dispatchable: false, name: `${tenant.name} - LOCATION UNKNOWN`, address: UNREGISTERED };
  }
  return {
    location,
    dispatchable: true,
    name: emergencyName(location, tenant, device),
    address: formatAddress(location),
  };
}

// ---------------------------------------------------- the callback number ---

/**
 * The number a dispatcher rings back when a 911 call drops.
 *
 * It was chosen in two places, by two rules, and neither asked whether the
 * number rings anything. Registering a phone took a number routed to its
 * line, else the account's first number by id; the location table took the
 * caller id of the line's ordinary calls, else the account's lowest number.
 * On the first account to test it, 933 read back a number that was the
 * account's and was routed nowhere: a dispatcher ringing it would have
 * reached nobody, and nothing on any screen said so.
 *
 * So there is one rule, here, and it is about who answers. Only ever a number
 * the account itself holds and that is active, in this order:
 *
 *   1. a number routed straight to the line the phone is on -- it rings that
 *      phone back. Of several, the one that is also the line's caller id,
 *      else the one the account has had longest;
 *   2. the line's own caller id, when something answers it;
 *   3. the account's caller id, when something answers it;
 *   4. another number of the account that somebody answers: one that rings a
 *      ring group, a queue, a menu or a receptionist before one that rings a
 *      colleague's own line (a desk that may be empty), and either before one
 *      that only reaches a voicemail box;
 *   5. only when the account has nothing else, a number that reaches nobody
 *      -- the line's caller id, the account's, then its lowest -- and then it
 *      is said, in `warning`, wherever the number is shown.
 *
 * "Something answers it" is the test the Phone numbers page and the idle
 * number report already share (checkDidDestination): routed, to something
 * that exists and is switched on. That is why 2 and 3 are not simply "the
 * caller id": a caller id is a number chosen to be shown, and one chosen for
 * that can be routed nowhere. A fax line answers nobody and counts as 5.
 *
 * A number a person typed for the phone is respected and comes before all of
 * it -- `e164` is then that number, said to be typed, with a warning when the
 * account does not hold it (the portal cannot tell where it rings) or it
 * reaches nobody. `chosen` is what the rule alone gives, typed or not.
 *
 * `dialplan` is the one for the switch: the caller id of a call on the
 * account's own trunk, which the carrier refuses unless the account holds the
 * number. So a typed number is used there only when it is held and active,
 * and the rule's otherwise.
 *
 * `device` needs `extension_id` and `status`; pass null for a phone the portal
 * does not know, which has no line and starts at 3. `location` is the phone's row in
 * e911_locations, read for the typed number; `numbers` is callbackNumbers()
 * for the account, for a caller working through many phones.
 */
export function emergencyCallback(tenant, device, { location = null, numbers = null } = {}) {
  const line = lineOf(tenant, device);
  const book = bookFor(device, line, numbers ?? callbackNumbers(tenant?.id));
  const chosen = chooseCallback(tenant, line, book);

  const typed = location?.callback_source === 'typed' ? callbackE164(location.callback_number) : '';
  if (!NUMBER.test(typed)) return { ...chosen, chosen, dialplan: chosen.e164 };

  const said = describeNumber(typed, line, book);
  return {
    ...said,
    source: 'typed',
    step: 0,
    warning: said.warning && `${said.warning} It was typed for this phone by a person, so it is kept as it is.`,
    chosen,
    dialplan: said.held ? typed : chosen.e164,
  };
}

/** Nothing but a telephone number is ever chosen, shown as one or written as one. */
const NUMBER = /^\+?\d{7,15}$/;

/**
 * A callback number already written down -- on a row, or in what the carrier
 * reads back -- as it is compared and shown: with its + and its country code.
 *
 * Ten digits with no + are a US or Canadian number and are given their 1, as
 * the form now does when one is typed; anything else is read as it always
 * was. Nothing is refused here: a row from before is read, not judged. What
 * a person may type is decided where it is typed (routes/e911.js).
 */
export function callbackE164(value) {
  const text = String(value ?? '').trim();
  if (/^[2-9]\d{9}$/.test(text)) return `+1${text}`;
  return normalizeE164(text);
}

/** Where a number can be routed that a person picks up at. */
const SHARED = ['ring_group', 'queue', 'ivr', 'ai_receptionist'];
const WHAT = {
  extension: 'extension', ring_group: 'the ring group', queue: 'the queue', ivr: 'the menu',
  ai_receptionist: 'the receptionist',
};

/**
 * Every number the account could be rung back on, with what ringing it
 * reaches: 'answered' (a phone, a group, a queue, a menu, a receptionist),
 * 'message' (a voicemail box and nothing else) or 'nobody' (routed nowhere,
 * to a fax line, or to something deleted or switched off).
 *
 * The account's own and active, and nothing else -- the same two conditions
 * as the numbers it may present (holdsNumber in services/caller-id.js). A
 * number routed to one of this account's lines but held by another account,
 * or by none, is not here, whatever its route says.
 */
export function callbackNumbers(tenantId) {
  const id = Number(tenantId);
  if (!Number.isInteger(id) || id <= 0) return [];
  return db
    .prepare(
      `SELECT id, e164, label, destination_type, destination_id
         FROM dids WHERE tenant_id = ? AND status = 'active' ORDER BY e164, id`,
    )
    .all(id)
    .filter((n) => NUMBER.test(n.e164))
    .map((n) => {
      const type = n.destination_type || 'unrouted';
      let reach = 'nobody';
      let rings = 'rings nothing (it is not routed)';
      try {
        if (type === 'unrouted') {
          // As it stands.
        } else if (checkDidDestination(id, { type, id: n.destination_id })) {
          rings = 'rings nothing (what it is routed to is missing or switched off)';
        } else if (type === 'voicemail') {
          reach = 'message';
          rings = 'goes to a voicemail box';
        } else if (type === 'fax') {
          rings = `goes to a fax line (${didDestinationLabel(n)})`;
        } else if (type === 'conference') {
          // Nobody is there to pick up a dispatcher's call back.
          rings = `goes to a conference room (${didDestinationLabel(n)}), where nobody may be listening`;
        } else if (WHAT[type]) {
          reach = 'answered';
          rings = `rings ${WHAT[type]} ${didDestinationLabel(n)}`;
        }
      } catch {
        // A destination that cannot be read is not one to promise a dispatcher.
        reach = 'nobody';
        rings = 'rings nothing the portal can confirm';
      }
      return { id: n.id, e164: n.e164, type, destination_id: n.destination_id, reach, rings, stopped: type === 'extension' && lineStopped(id, n.destination_id) };
    });
}

/**
 * Whether a line is only an outside number, on an account whose calls outside
 * are stopped. Said beside the number and nothing more: which number a 911 call
 * shows is what the carrier has the phone's address under, and it must not
 * change because the account passed a limit.
 */
function lineStopped(tenantId, extensionId) {
  try {
    const line = db
      .prepare("SELECT assigned_value FROM extensions WHERE id = ? AND tenant_id = ? AND assigned_type = 'external'")
      .get(Number(extensionId), tenantId);
    return Boolean(line) && sendingOnStopped(db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId), normalizeE164(line.assigned_value));
  } catch {
    // A remark, in the list 911 calls take their number from: it may be left out, and never stop that list.
    return false;
  }
}

/** The line a phone is on, when it is this account's. */
function lineOf(tenant, device) {
  if (!device?.extension_id) return null;
  return (
    db
      .prepare('SELECT id, number, outbound_cid FROM extensions WHERE id = ? AND tenant_id = ?')
      .get(Number(device.extension_id), Number(tenant?.id)) ?? null
  );
}

/**
 * The account's numbers as they stand for one phone.
 *
 * The same for every phone but one kept for emergency calls. Its line is
 * switched off, so a number routed there reaches nobody and says so, except
 * after an emergency call from that phone: then the switch rings the phone
 * (renderEmergencyBack in services/asterisk.js). So for that phone, and no
 * other, its own line's number is one that is answered -- which is what gives
 * its 911 call its own number to be rung back on, as before it was switched off.
 */
function bookFor(device, line, book) {
  if (device?.status !== EMERGENCY_ONLY || !line) return book;
  return book.map((n) => (n.type === 'extension' && n.destination_id === line.id && n.reach === 'nobody'
    ? { ...n, reach: 'answered', rings: `rings extension ${line.number}` }
    : n));
}

const sameNumber = (a, b) => Boolean(a) && normalizeE164(a) === normalizeE164(b);

/**
 * One number, as a dispatcher ringing it would find it: whether the account
 * holds it, what it reaches, and in words where it rings and what is wrong
 * with that. `own` is true when it rings the line this phone is on.
 */
function describeNumber(e164, line, book) {
  const number = normalizeE164(e164);
  const found = book.find((n) => sameNumber(n.e164, number));
  if (!found) {
    return {
      e164: number, held: false, reach: 'unknown', answers: false, own: false,
      rings: "is not one of this account's active numbers",
      warning: `${number} is not one of this account's active numbers, so the portal cannot tell where it rings.`,
    };
  }
  const own = found.reach === 'answered' && found.type === 'extension' && Boolean(line) && found.destination_id === line.id;
  const rings = own ? `rings this phone's own line (extension ${line.number})` : found.rings;
  let warning = '';
  if (found.reach === 'nobody') {
    warning = `${found.e164} ${found.rings}: a dispatcher calling back after a dropped 911 call would reach nobody.`;
  } else if (found.reach === 'message') {
    warning = `${found.e164} goes to a voicemail box: a dispatcher calling back could only leave a message.`;
  } else if (found.stopped) {
    warning = `${found.e164} ${found.rings}, which sends calls on to an outside number, and this account's calls to outside numbers are stopped: a dispatcher calling back could leave a message at most.`;
  } else if (!own && line) {
    warning = `${found.e164} is not this phone's own number: it ${found.rings}, and a dispatcher calling back reaches whoever answers there.`;
  }
  return { e164: found.e164, held: true, reach: found.reach, answers: found.reach === 'answered', own, rings, warning };
}

/** Steps 1 to 5 above, for one line (or none) of one account. */
function chooseCallback(tenant, line, book) {
  const lineCid = normalizeE164(line?.outbound_cid);
  const accountCid = normalizeE164(tenant?.default_outbound_cid);
  const pick = (found, source, step) => ({ ...describeNumber(found.e164, line, book), source, step });
  const byId = (a, b) => a.id - b.id;

  const answered = book.filter((n) => n.reach === 'answered');
  const direct = line ? answered.filter((n) => n.type === 'extension' && n.destination_id === line.id) : [];
  if (direct.length) {
    return pick(direct.find((n) => sameNumber(n.e164, lineCid)) ?? [...direct].sort(byId)[0], 'line', 1);
  }
  const lineOwn = answered.find((n) => sameNumber(n.e164, lineCid));
  if (lineOwn) return pick(lineOwn, 'line caller id', 2);
  const accountOwn = answered.find((n) => sameNumber(n.e164, accountCid));
  if (accountOwn) return pick(accountOwn, 'account caller id', 3);

  // The book is in number order, so the first of each kind is its lowest.
  const elsewhere = answered.find((n) => SHARED.includes(n.type)) ?? answered[0];
  if (elsewhere) return pick(elsewhere, 'account number', 4);

  for (const [reach, source, step] of [['message', 'voicemail', 4], ['nobody', 'unanswered', 5]]) {
    const left = book.filter((n) => n.reach === reach);
    const found =
      left.find((n) => sameNumber(n.e164, lineCid)) ?? left.find((n) => sameNumber(n.e164, accountCid)) ?? left[0];
    if (found) return pick(found, source, step);
  }

  return {
    e164: '', held: false, reach: 'none', answers: false, own: false, source: 'none', step: 6,
    rings: 'the account holds no number',
    warning: 'This account holds no active number, so a 911 call from it has nothing to be rung back on. Assign it a number.',
  };
}

/**
 * Where one phone's callback number stands: the number a 911 call from it
 * calls back to today, what that number reaches, the number registering the
 * phone now would give the carrier, and -- for a registered phone -- what is
 * wrong between the two, in words.
 *
 * A registered phone calls back to the number the carrier was given with its
 * endpoint, not to whatever the portal would choose today: the carrier keeps
 * what it was told until the phone is registered again, and reads that back
 * on 933. So that number is judged as it is now -- a number can be re-routed
 * to nothing, suspended, or moved to another account long after it was
 * registered, and it then rings nobody or somebody else's customer -- and
 * compared with what would be sent today. `gap` names the first of:
 *
 *   - the carrier's number is no longer one of the account's active numbers;
 *   - it reaches nobody, or only a voicemail box;
 *   - it is not the number that would be sent now (the rule's, or one typed
 *     since);
 *   - the carrier was given a different name from the one the phone has now.
 *
 * `reregister` says that registering the phone again would change what the
 * carrier holds -- the one press that puts it right. A gap without it is one
 * registering cannot close: the account has no better number to send.
 * `may_be_typed` says the press should not be made without looking: the
 * carrier holds a number that is not the account's, on a row from before the
 * portal recorded who chose it, and a person may have typed it on purpose.
 *
 * A row registered before any of this was recorded has no registered number
 * and no registered name on it. Its number is taken to be the one on file
 * (it was what the carrier was sent, unless somebody saved a different one
 * afterwards without registering). Its name cannot be known; the one the
 * portal sent in those days is worked out as it then was, and flagged only
 * where the name now is a different one.
 *
 * A phone with no registered address calls back to the number its call
 * presents, `dialplan`, and has no gap of this kind: it is listed already,
 * for having no address.
 */
export function callbackState(tenant, device, location, { numbers = null } = {}) {
  const line = lineOf(tenant, device);
  const book = bookFor(device, line, numbers ?? callbackNumbers(tenant?.id));
  const callback = emergencyCallback(tenant, device, { location, numbers: book });
  const would = {
    would_send: callback.e164,
    would_send_rings: callback.e164 ? callback.rings : '',
    would_send_source: callback.source,
    would_send_warning: callback.warning,
    // And what the rule alone gives, for the form to offer when a typed
    // number is in the way of it.
    rule_number: callback.chosen.e164,
    rule_rings: callback.chosen.e164 ? callback.chosen.rings : '',
    rule_warning: callback.chosen.warning,
  };

  if (!isDispatchable(location)) {
    const now = callback.dialplan ? describeNumber(callback.dialplan, line, book) : callback.chosen;
    return {
      calls_back: callback.dialplan,
      calls_back_rings: now.rings,
      calls_back_answers: Boolean(callback.dialplan) && now.answers,
      calls_back_reach: now.reach,
      calls_back_source: callback.dialplan && callback.dialplan === callback.e164 ? callback.source : callback.chosen.source,
      callback_warning: now.warning,
      callback_gap: '',
      reregister: false,
      may_be_typed: false,
      ...would,
    };
  }

  const typed = location.callback_source === 'typed';
  const registered = callbackE164(location.registered_callback || location.callback_number);
  const held = registered ? describeNumber(registered, line, book) : null;
  // A number the account does not hold, on a row with no mark of who chose
  // it. The form of those days only ever filled in numbers the account held,
  // so this one was either typed by a person on purpose -- a remote worker's
  // mobile -- or was the account's and has left it since. Nobody can say
  // which, so neither is asserted: the line says both, and the phone is left
  // out of "Register all again", where one press would replace a number that
  // reaches its user with whatever the rule chooses.
  const mayBeTyped = Boolean(held) && !held.held && !typed && location.callback_source !== 'rule';
  const nameNow = emergencyName(location, tenant, device);
  const nameThen = location.registered_name
    || callerName(location, { company: tenant?.name, person: device?.holder ?? device?.label });
  const renamed = nameThen !== nameNow;
  // Compared as numbers, not as spellings: a number stored without its +
  // (not something the portal writes, but a row can hold one) is sent as it
  // is stored, and must not read as different from itself for ever.
  const moved = Boolean(callback.e164) && callbackE164(callback.e164) !== registered;
  const instead = moved
    ? ` Registering it again sends ${callback.e164}, which ${callback.rings}.`
    : !callback.e164
      ? ' The account holds no active number to send instead: assign it one, then register the phone again.'
      : typed
        ? ' The number was typed for this phone: clear it to let the portal choose, or route it under Phone numbers.'
        : " Route a number to this phone's line under Phone numbers, then register the phone again.";

  let gap = '';
  if (!held) {
    gap = `The portal has no record of the callback number the carrier holds for this phone.${instead}`;
  } else if (mayBeTyped) {
    gap =
      `The carrier calls back ${registered}, which is not one of this account's active numbers. This phone was ` +
      'registered before the portal recorded who chose its number, so it cannot tell whether somebody typed that ' +
      'number on purpose (a mobile, say) or it was the account\'s and has since left it. If it was typed on ' +
      'purpose, open the phone, type it in as the callback number and save: it is then kept. If not, ' +
      (callback.e164
        ? `register the phone again, which sends ${callback.e164}, which ${callback.rings}.`
        : 'assign the account a number, then register the phone again.');
  } else if (!held.held && !(typed && !moved)) {
    // Only a number the portal chose is known to have been the account's.
    gap = `The carrier calls back ${registered}, which is ${
      location.callback_source === 'rule' ? 'no longer' : 'not'
    } one of this account's active numbers.${instead}`;
  } else if (held.held && !held.answers) {
    gap = `The carrier calls back ${registered}, which ${held.rings}: a dispatcher ringing it would ${
      held.reach === 'message' ? 'only reach a voicemail box' : 'reach nobody'
    }.${instead}`;
  } else if (moved) {
    gap = `The carrier was given ${registered} (${held.rings}) when this phone was registered.${instead}`;
  }
  if (renamed) {
    gap = `${gap}${gap ? ' ' : ''}The carrier was given the name "${nameThen}"; this phone's is now "${nameNow}". Registering it again sends the new one.`;
  }
  const reregister = Boolean(gap) && Boolean(callback.e164) && (moved || renamed);

  return {
    calls_back: registered,
    calls_back_rings: held ? held.rings : 'not recorded',
    calls_back_answers: Boolean(held?.answers),
    // 'answered', 'message' (a voicemail box), 'nobody', or 'unknown' for a
    // number that is not the account's and so cannot be judged.
    calls_back_reach: held ? held.reach : 'unknown',
    // Who chose the number the carrier holds, where that is known.
    calls_back_source: typed && !moved ? 'typed' : location.callback_source === 'rule' ? 'rule' : 'not recorded',
    callback_warning: held ? held.warning : '',
    callback_gap: gap,
    reregister,
    may_be_typed: mayBeTyped,
    ...would,
  };
}

/**
 * Every device on the account with the location that would be sent if
 * somebody dialled 911 from it right now -- including the devices that would
 * send nothing. That second group is the compliance problem, so it is part
 * of the same answer rather than something a caller has to derive.
 */
export function coverage(tenantId) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(tenantId));
  // Columns are listed one by one rather than with l.*: e911_locations also
  // has id/tenant_id, and a duplicate name in a SELECT silently overwrites
  // the earlier one, which would null out the device on every row with no
  // location yet.
  const rows = db
    .prepare(
      `SELECT d.id AS device_id, d.label, d.kind, d.status AS device_status,
              u.id AS user_id, u.name AS user_name,
              e.number, e.display_name,
              l.id AS location_id, l.caller_name, l.company_name, l.street, l.unit,
              l.city, l.state, l.postal_code, l.country, l.status AS location_status,
              l.callback_number, l.provider_endpoint_id, l.sip_from_id, l.provider_error,
              l.callback_source, l.registered_callback, l.registered_name,
              d.extension_id, lu.name AS line_holder
         FROM devices d
         LEFT JOIN users u          ON u.id = d.user_id
         LEFT JOIN extensions e     ON e.id = d.extension_id
         LEFT JOIN users lu         ON lu.id = e.user_id
         LEFT JOIN e911_locations l ON l.device_id = d.id
        WHERE d.tenant_id = ? AND d.kind != 'test_phone'
        ORDER BY e.number, d.label`,
    )
    .all(Number(tenantId));

  // Read once for the account: every phone is judged against the same numbers.
  const numbers = callbackNumbers(tenantId);

  const devices = rows.map((r) => {
    const loc = r.location_id ? { ...r, status: r.location_status } : null;
    const dispatchable = isDispatchable(loc);
    const phone = { id: r.device_id, status: r.device_status, extension_id: r.extension_id, holder: r.user_name, line_holder: r.line_holder, label: r.label };
    const callback = callbackState(tenant, phone, loc, { numbers });
    return {
      device_id: r.device_id,
      label: r.label,
      kind: r.kind,
      device_status: r.device_status,
      number: r.number,
      display_name: r.display_name,
      user_id: r.user_id,
      user_name: r.user_name,
      // What the callback number is when nobody has typed one: the rule's
      // choice (emergencyCallback). The name is from when that was the line's
      // direct number or the account's first, and the page still reads it.
      direct_number: callback.rule_number || null,
      reason: !loc
        ? // A shared handset has no holder, so nobody owns keeping its address
          // current -- worth naming separately from a person who simply has
          // not filled the form in.
          r.user_id
          ? 'no location registered'
          : 'shared device -- no holder to keep its location current'
        : dispatchable
          ? null
          : loc.status === 'rejected'
            ? `address rejected by the carrier${r.provider_error ? `: ${r.provider_error}` : ''}`
            : loc.status === 'pending'
              ? 'the carrier is still validating the address -- register again to finish'
            : !isComplete(loc)
              ? `incomplete address: missing ${missingFields(loc).join(', ')}`
              : !callback.would_send
                ? 'no callback number -- a PSAP would have nothing to ring back'
                : 'address is not registered with the carrier yet',
      status: loc?.status ?? null,
      complete: isComplete(loc),
      provisioned: isProvisioned(loc),
      callback_number: r.callback_number ?? '',
      address: dispatchable ? formatAddress(loc) : '',
      caller_name: dispatchable ? emergencyName(loc, tenant, phone) : '',
      name_note: dispatchable ? nameNote(loc, phone) : '',
      dispatchable,
      // The number a 911 call from this phone calls back to, what it reaches,
      // and what registering the phone now would send instead. See
      // callbackState for each.
      ...callback,
    };
  });

  // A cancelled account has no service, and its phones place no calls -- but
  // cancelling does not touch the carrier, so whatever 911 registrations it
  // had are still held there. Said on the page so they are removed on
  // purpose rather than forgotten.
  const cancelled = tenant?.status === 'cancelled';
  return {
    tenant_id: Number(tenantId),
    account_cancelled: cancelled,
    // With those left at the carrier by phones already deleted, listed on the
    // same page under "Left at the carrier".
    cancelled_registrations: cancelled
      ? ['e911_locations', 'e911_carrier_leftovers'].reduce(
          (n, table) =>
            n +
            db
              .prepare(
                `SELECT count(*) AS n FROM ${table}
                  WHERE tenant_id = ? AND (provider_address_id != '' OR provider_endpoint_id != '')`,
              )
              .get(Number(tenantId)).n,
          0,
        )
      : 0,
    emergency_notify: tenant?.emergency_notify ?? '',
    // Whether the on-site alert has somewhere to go, in a sentence when it
    // does not. A target that is set is not the same as one that works: an
    // extension nobody has, or one with no phone on it, rings nothing.
    notify_problem: devices.length && tenant ? noticeState(tenant).problem : '',
    devices,
    total: devices.length,
    covered: devices.filter((d) => d.dispatchable).length,
    // Typed in but never sent to the carrier. Called out separately because
    // it looks finished on screen and is not.
    awaiting_carrier: devices.filter((d) => d.complete && !d.provisioned).length,
    gaps: devices.filter((d) => !d.dispatchable),
    // A list of its own, beside `gaps` and not in it: these phones do carry
    // an address, and "every phone is either covered or a gap" stays true of
    // the two counts above. What is wrong with them is the number a
    // dispatcher would ring back, or the name the carrier was given.
    callback_gaps: devices
      .filter((d) => d.callback_gap)
      .map((d) => ({
        device_id: d.device_id,
        label: d.label,
        number: d.number,
        reason: d.callback_gap,
        calls_back: d.calls_back,
        would_send: d.would_send,
        reregister: d.reregister,
        // Not one for "Register all again": see callbackState.
        may_be_typed: d.may_be_typed,
      })),
  };
}

/**
 * Every phone in service, on every account, whose 911 call would be rung back
 * on a number that reaches nobody, or whose registration at the carrier is
 * not what would be sent today -- for the doctor, which is where the people
 * who run the platform look.
 *
 * It reads coverage() and decides nothing of its own, so the doctor and the
 * account's Emergency page cannot disagree about a phone. A registered phone
 * is here for its callback gap; a phone with no registered address for a
 * number that nobody answers, or for having none. Cancelled accounts have no
 * dialplan and are left out, and so is a phone that is switched off.
 *
 * Returns `level` ('ok' or 'warn'), the words, the phones found and the
 * accounts that could not be read (`unread`).
 *
 * AN ACCOUNT THAT CANNOT BE READ IS SAID, NEVER PASSED OVER. It used to be
 * left out, and with every account left out the answer was "every phone in
 * service would give a 911 dispatcher a callback number that somebody
 * answers" -- which is what this printed, in green, on a database the portal
 * had not yet brought up to date: the report reads columns the portal adds
 * when it starts, and the doctor does not add them. An all-clear that means
 * "nothing was looked at" is worse than no check. So one account failing
 * does not stop the others being read, but the result is then a warning that
 * names how many could not be checked and why, whatever the others showed.
 */
export function callbackReport({ named = 4 } = {}) {
  const accounts = db.prepare(`SELECT id, name FROM tenants WHERE status != 'cancelled' ORDER BY id`).all();
  const found = [];
  const unread = [];
  for (const account of accounts) {
    try {
      const phones = coverage(account.id)
        .devices.filter((d) => canCall911(d.device_status))
        .map((d) => ({
          device_id: d.device_id,
          phone: `${d.label}${d.number ? ` (extension ${d.number})` : ''}`,
          reregister: d.reregister,
          why: d.dispatchable
            ? d.callback_gap
            : d.calls_back_answers
              ? ''
              : `Not registered, and its 911 call would be rung back on ${
                  d.calls_back ? `${d.calls_back}, which ${d.calls_back_rings}` : 'nothing: the account holds no number'
                }.`,
        }))
        .filter((p) => p.why);
      if (phones.length) found.push({ id: account.id, name: account.name, phones });
    } catch (err) {
      unread.push({ id: account.id, name: account.name, error: String(err?.message ?? err) });
    }
  }

  const count = found.reduce((sum, a) => sum + a.phones.length, 0);
  const listed = count
    ? `${count} phone(s) on ${found.length} account(s) would give a 911 dispatcher a callback number that ` +
      'reaches nobody, or are registered with the carrier under a number or a name that is no longer theirs: ' +
      found
        .map(
          (a) =>
            `${a.name} -- ` +
            a.phones.slice(0, named).map((p) => `${p.phone}: ${p.why}`).join(' ') +
            (a.phones.length > named ? ` And ${a.phones.length - named} more phone(s).` : ''),
        )
        .join(' | ')
    : '';
  const fix = count
    ? 'The carrier keeps the callback number and the name it was given until a phone is registered again. ' +
      'For each account named: open Emergency (E911). "Gaps to close" lists each phone with the number it ' +
      'would send instead -- press "Register again" beside it, or "Register all again". A phone whose line ' +
      'says its number may have been typed on purpose is left out of "Register all again": read the line, ' +
      'and either type the number in again to keep it or register that phone by its own button. Where it ' +
      "says a number rings nothing and offers no other, route a number to that phone's line under Phone numbers " +
      'first. Then wait a minute for the switch to take the change and dial 933 from the phone: the number ' +
      'read back must be the phone\'s own, and ring it. See "Emergency calls: the callback number" in ' +
      'docs/deploy-centos10.md.'
    : '';

  if (unread.length) {
    const shown = Math.max(named, 10);
    const names = unread.slice(0, shown).map((a) => a.name).join(', ');
    const more = unread.length > shown ? ` and ${unread.length - shown} more` : '';
    return {
      level: 'warn',
      headline:
        `could not be checked for ${unread.length} of ${accounts.length} account(s) (${names}${more}): ` +
        `${unread[0].error.slice(0, 200)}. Nothing is known about which number a 911 call from their phones ` +
        'would be rung back on' +
        (listed ? `. Of the accounts that could be read, ${listed}` : ''),
      fix:
        'Restart the portal so the database is updated, then run this again. If it says the same, open ' +
        'Emergency (E911) for each account named: "Gaps to close" lists the same phones, and an account whose ' +
        'page fails too is the one to report, with the words above.' +
        (fix ? ` For the phones listed: ${fix}` : ''),
      accounts: found,
      unread,
    };
  }
  if (!count) {
    return {
      level: 'ok',
      headline:
        'every phone in service would give a 911 dispatcher a callback number that somebody answers, and ' +
        'every registered phone is registered under the number and the name it would be sent with today',
      fix: '',
      accounts: found,
      unread,
    };
  }
  return { level: 'warn', headline: listed, fix, accounts: found, unread };
}
