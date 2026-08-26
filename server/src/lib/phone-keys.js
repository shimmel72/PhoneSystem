import { db } from '../db/index.js';
import { orbitForPhones, orbitSlots, parkKeyStart } from './parking.js';
import { KEY_KINDS, isKeyKind, kindSpec, keyKindCatalogue, resolveKey, targetsFor, TARGETS,
  nightProfile } from './key-kinds.js';

export { KEY_KINDS, isKeyKind, kindSpec, keyKindCatalogue, targetsFor, TARGETS, nightProfile };

/**
 * The programmable keys beside a handset's screen.
 *
 * On every phone system anybody has used, this is where the work happens: a
 * lamp per colleague, lit when they are on a call and flashing when their
 * phone rings; a key that puts a call in a slot so it can be shouted about; a
 * button the warehouse presses to page the yard. What each key *means* lives
 * in key-kinds.js. This file is the other three questions:
 *
 *   which twenty buttons a phone has, and what is on each of them;
 *   whether a key will actually work, or is decoration;
 *   and how to say all of it in each vendor's own syntax.
 *
 * Three things have to line up or a key does nothing, and every one of them
 * fails silently:
 *
 *   the switch has to publish the state -- a hint, in the account's own
 *   context. Without it a phone subscribing is answered "no such extension"
 *   and nothing anywhere reports the refusal.
 *
 *   the phone has to be told to watch it, in that vendor's syntax, with the
 *   right key type: BLF and not speed dial, or the key dials and never lights.
 *
 *   and the thing has to still exist. A key pointing at a deleted ring group
 *   subscribes to nothing and sits dark, which from the desk is
 *   indistinguishable from the first case.
 */

/** How many programmable keys the editor offers. A phone has more; nobody uses more. */
export const BUTTON_COUNT = Number(process.env.PHONE_BUTTON_COUNT || 20);

/**
 * Button 1 is the phone's own registered line.
 *
 * Not a convention -- a fact about the handsets. Writing a park slot or a BLF
 * over key 1 takes the line away, and the phone then cannot place a call at
 * all. PARK_KEY_START exists for fleets that have something else on key 2.
 */
export const RESERVED_POSITIONS = 1;

/** The account this device belongs to, and the line it rings as. */
function deviceContext(deviceId) {
  const device = db
    .prepare(
      `SELECT d.*, e.number AS own_extension
         FROM devices d LEFT JOIN extensions e ON e.id = d.extension_id
        WHERE d.id = ?`,
    )
    .get(Number(deviceId));
  return device ?? null;
}

/**
 * The keys somebody has set on a device, each resolved into what it does.
 *
 * `missing` is the half that matters. A key pointing at something no longer on
 * the account still saves and still renders, and on the desk it is a button
 * that does nothing -- which reads as a broken phone, and sends somebody to
 * look in the wrong place entirely.
 */
export function keysFor(deviceId) {
  const device = deviceContext(deviceId);
  if (!device) return [];

  return db
    .prepare('SELECT * FROM phone_keys WHERE device_id = ? ORDER BY position')
    .all(Number(deviceId))
    .map((key) =>
      resolveKey(key, { tenantId: device.tenant_id, ownExtension: device.own_extension }),
    );
}

/**
 * All twenty buttons, whether or not anything is on them.
 *
 * The editor wants the empty ones as much as the full ones -- a list of three
 * assigned keys tells nobody which button on the desk is which.
 */
export function buttonsFor(deviceId, { count = BUTTON_COUNT } = {}) {
  const device = deviceContext(deviceId);
  if (!device) return [];

  const assigned = new Map(keysFor(deviceId).map((k) => [k.position, k]));
  const orbit = plannedParkKeys(device);

  return Array.from({ length: count }, (_, i) => {
    const position = i + 1;
    const key = assigned.get(position);
    if (key) return { ...key, position, source: 'set' };
    if (position <= RESERVED_POSITIONS) {
      return {
        position,
        kind: '',
        label: 'This phone’s own line',
        source: 'line',
        note: 'Reserved. A key written over it takes the phone’s line away.',
      };
    }
    const park = orbit.get(position);
    if (park) return { ...park, source: 'orbit', note: 'From the account’s park orbit.' };
    return { position, kind: '', label: '', source: 'free' };
  });
}

/**
 * Where the account's park orbit lands, given what is already set.
 *
 * The orbit fills free positions from PARK_KEY_START upward rather than taking
 * fixed ones, so putting a colleague on key 2 pushes the slots along instead of
 * overwriting one -- and a call parked in an overwritten slot is invisible.
 */
function plannedParkKeys(device, { parkStart = parkKeyStart() } = {}) {
  const out = new Map();
  const orbit = orbitForPhones(device.tenant_id);
  if (!orbit) return out;

  const set = db
    .prepare('SELECT position, kind, value FROM phone_keys WHERE device_id = ?')
    .all(device.id);
  const taken = new Set(set.map((k) => k.position));
  // Not for a phone that already carries that slot: somebody placed it
  // deliberately and a second copy is a wasted button.
  const already = new Set(set.filter((k) => k.kind === 'park_slot').map((k) => String(k.value)));

  let next = Math.max(parkStart, RESERVED_POSITIONS + 1);
  for (const slot of orbitSlots(orbit)) {
    if (already.has(String(slot))) continue;
    while (taken.has(next)) next++;
    taken.add(next);
    out.set(next, {
      position: next,
      kind: 'park_slot',
      label: `Park ${slot}`,
      dial: String(slot),
      watch: String(slot),
      device: `park:${slot}@${orbit.name ?? ''}`,
      park: true,
      missing: null,
    });
    next++;
  }
  return out;
}

/**
 * Every key the phone should end up with: what somebody set, plus the orbit.
 *
 * Keys that cannot work are left out rather than written. A key that
 * subscribes to nothing sits dark and looks exactly like a switch publishing
 * nothing, so shipping it would hide the fault it is reporting.
 */
export function fullKeyPlan(deviceId, options = {}) {
  return buttonsFor(deviceId, options)
    .filter((b) => (b.source === 'set' || b.source === 'orbit') && b.kind && !b.missing)
    .sort((a, b) => a.position - b.position);
}

// ------------------------------------------------------------- the vendors ---

/**
 * A label, made safe for the file it is going into.
 *
 * These blocks are substituted into a template *raw* -- they are several lines
 * of configuration, and escaping them as a value would flatten a Yealink block
 * onto one line and turn a Polycom attendant list into &quot;. That was safe
 * while the only thing in them was a slot number. It stopped being safe the
 * moment a key carried a label somebody typed.
 *
 * Newlines go unconditionally and first: they are the only character that can
 * turn a value into an extra setting, and no format escapes them into
 * harmlessness.
 */
const flatten = (text) => String(text ?? '').replace(/[\r\n]+/g, ' ').trim();
const forText = (text) => flatten(text);
const forXml = (text) =>
  flatten(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

/** A dialable value. Never anything but the characters a phone can send. */
const forDialing = (value) => String(value ?? '').replace(/[^0-9*#+]/g, '');

/**
 * Yealink line keys.
 *
 * Only three type numbers are used, and that is deliberate rather than lazy.
 * 13 (speed dial), 16 (BLF) and 12 (voice mail) are the ones this project has
 * verified against real handsets; the rest of Yealink's table is thirty-odd
 * numbers whose meanings differ between the T4 and T5 families, and a key
 * written with the wrong one does not fail -- it does something else, quietly,
 * on somebody's desk.
 *
 * So every kind maps onto one of those three:
 *
 *   anything with a lamp is 16, with `.value` as the thing watched. That
 *   includes park slots (10, Call Park, parks a call and shows nothing, so a
 *   wall of type 10 keys cannot tell you a call is waiting) and the sign-in
 *   keys, whose lamp is a Custom device state the dialplan sets.
 *
 *   anything without one is 13, which dials `.value` and never lights.
 *
 *   a mailbox watch is 12, which is the only type that subscribes for
 *   message-waiting on a mailbox the phone does not own.
 *
 * `.extension` is Yealink's field for the digits sent when the key is pressed
 * *while it is flashing* -- the pickup code. Left blank on a busy key, pressing
 * a ringing colleague's key calls them back and the caller hears two phones.
 */
export function keysYealink(plan) {
  return plan
    .map((key) => {
      const at = key.position;
      const type = key.mailbox ? 12 : key.watch ? 16 : 13;
      // A watched key subscribes to what it watches; an unwatched one dials.
      // They are usually the same string and are not always: a sign-in key
      // watches a device state and dials a feature code.
      const value = forDialing(key.mailbox || key.watch || key.dial);
      const lines = [
        `linekey.${at}.type = ${type}`,
        `linekey.${at}.line = 1`,
        `linekey.${at}.value = ${value}`,
        `linekey.${at}.label = ${forText(key.label)}`,
      ];
      if (key.pickup) lines.push(`linekey.${at}.extension = ${forDialing(key.pickup)}`);
      return lines.join('\n');
    })
    .join('\n');
}

/**
 * Polycom's attendant list.
 *
 * A VVX has no per-key type the way a Yealink does; the buddy list is what
 * lights the keys, in the order it is written. So position is the order here,
 * and anything with no lamp is left out -- a resource the phone watches and
 * that publishes nothing sits dark and reads as broken.
 *
 * `type="automata"` marks a park orbit. It is the setting nobody sets and the
 * one that matters: it tells the phone the thing it watches is a slot, so
 * pressing the key during a call parks that call rather than putting it on
 * hold and dialling the slot number.
 *
 * A mailbox watch is dropped entirely rather than approximated. A VVX does not
 * subscribe for message-waiting on somebody else's mailbox, and a key that
 * silently watched the wrong thing would be worse than a key that is not there
 * -- the editor says so beside the kind.
 */
export function keysPolycom(plan, { server = '' } = {}) {
  return plan
    .filter((key) => key.watch && !key.mailbox)
    .map((key, i) => {
      const n = i + 1;
      const dialed = forDialing(key.watch);
      const address = server ? `sip:${dialed}@${forXml(server)}` : dialed;
      return [
        `    attendant.resourceList.${n}.address="${address}"`,
        `    attendant.resourceList.${n}.label="${forXml(key.label)}"`,
        `    attendant.resourceList.${n}.type="${key.park ? 'automata' : 'normal'}"`,
      ].join('\n');
    })
    .join('\n');
}
