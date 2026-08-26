import { db } from '../db/index.js';
import { orbitForPhones, orbitSlots, parkKeyStart } from './parking.js';

/**
 * The programmable keys beside a handset's screen.
 *
 * On every phone system anybody has used, this is how a receptionist works: a
 * lamp per colleague, lit when that person is on a call, flashing when their
 * phone is ringing, and pressed to call them -- or, while it flashes, to
 * answer the call ringing at their desk without leaving their own.
 *
 * Three things have to line up or the key is decoration, and all three fail
 * silently:
 *
 *   the switch has to publish the state. A hint, `exten => 1001,hint,PJSIP/…`
 *   in the account's own context -- see renderHints. Without it a handset
 *   subscribing to 1001 is answered "no such extension" and nothing anywhere
 *   reports the refusal.
 *
 *   the phone has to be told to watch it, in that vendor's own syntax, which
 *   is what this module writes.
 *
 *   and the number has to still be somebody's. A key pointing at an extension
 *   that has been deleted subscribes to nothing and stays dark, which looks
 *   exactly like the first case.
 */

/** What a key can be, and what each one means to somebody choosing. */
export const KEY_KINDS = [
  [
    'blf',
    'Watch a colleague',
    'Lit when they are on a call, flashing when their phone is ringing. Press to call them, or ' +
      'press while it flashes to answer the call ringing at their desk.',
  ],
  [
    'speed_dial',
    'Speed dial',
    'Dials a number. No lamp — nothing is being watched, so the key never lights.',
  ],
  [
    'park',
    'One parking slot',
    'Lit when a call is waiting in that slot. Press to collect it.',
  ],
];

const KINDS = new Set(KEY_KINDS.map(([kind]) => kind));
export const isKeyKind = (kind) => KINDS.has(String(kind));

/**
 * The keys somebody has set on a device, with what each one points at.
 *
 * The label falls back to the name of the thing being watched rather than the
 * number, because a wall of keys reading 1001, 1002, 1003 is a wall nobody
 * uses. `missing` is set when a key points at something no longer on the
 * account: the phone would subscribe to nothing and the key would sit dark,
 * and this is the only place that can notice.
 */
export function keysFor(deviceId) {
  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(deviceId));
  if (!device) return [];

  const rows = db
    .prepare('SELECT * FROM phone_keys WHERE device_id = ? ORDER BY position')
    .all(Number(deviceId));

  const lines = new Map(
    db
      .prepare(
        `SELECT number, display_name,
                (SELECT count(*) FROM devices d WHERE d.extension_id = e.id AND d.status = 'active') AS handsets
           FROM extensions e WHERE e.tenant_id = ? AND e.status = 'active'`,
      )
      .all(device.tenant_id)
      .map((e) => [String(e.number), e]),
  );

  const slots = new Set(
    (orbitForPhones(device.tenant_id) ? orbitSlots(orbitForPhones(device.tenant_id)) : []).map(String),
  );

  return rows.map((key) => {
    const value = String(key.value ?? '');
    const line = lines.get(value);
    let missing = null;
    if (key.kind === 'blf') {
      if (!line) missing = `${value} is not a line on this account`;
      // A line with no handset publishes no state. The hint is deliberately
      // not written for one -- a hint naming nothing reports the line
      // permanently idle, which is worse than a dark key.
      else if (!line.handsets) missing = `${value} has no handset, so it has no state to show`;
    } else if (key.kind === 'park' && slots.size && !slots.has(value)) {
      missing = `${value} is not a parking slot on this account`;
    }

    return {
      ...key,
      label: key.label || line?.display_name || value,
      missing,
    };
  });
}

/**
 * Every key the phone should end up with: the ones somebody set, plus the
 * park orbit.
 *
 * Park keys fill the free positions from PARK_KEY_START upward rather than
 * taking fixed ones, so adding a colleague's key on 2 pushes the orbit along
 * instead of overwriting a slot. Deliberately after the explicit keys: what
 * somebody chose for a particular phone outranks what the account gets by
 * default.
 */
export function fullKeyPlan(deviceId, { parkStart = parkKeyStart() } = {}) {
  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(deviceId));
  if (!device) return [];

  const chosen = keysFor(deviceId).filter((k) => !k.missing);
  const taken = new Set(chosen.map((k) => k.position));
  const plan = chosen.map((k) => ({
    position: k.position,
    kind: k.kind,
    value: String(k.value),
    label: k.label,
  }));

  const orbit = orbitForPhones(device.tenant_id);
  if (orbit) {
    // Not for a phone that already carries a key for that slot -- somebody
    // has placed it deliberately and a second copy is a wasted button.
    const already = new Set(plan.filter((k) => k.kind === 'park').map((k) => k.value));
    let next = parkStart;
    for (const slot of orbitSlots(orbit)) {
      if (already.has(slot)) continue;
      while (taken.has(next)) next++;
      taken.add(next);
      plan.push({ position: next, kind: 'park', value: slot, label: `Park ${slot}` });
      next++;
    }
  }

  return plan.sort((a, b) => a.position - b.position);
}

// ------------------------------------------------------------- the vendors ---

/**
 * A label, made safe for the file it is going into.
 *
 * These blocks are substituted into a template *raw* -- they are several
 * lines of configuration, and escaping them for the format would turn a
 * Polycom attendant list into &quot; and flatten a Yealink block onto one
 * line. That exemption was safe while the only thing in them was a slot
 * number. It stops being safe the moment a key carries a label somebody
 * typed, so the escaping happens here instead of not at all.
 *
 * Newlines go unconditionally and first: they are the only character that can
 * turn a value into an extra setting, and no format escapes them into
 * harmlessness. A display name with a line break in it would otherwise add a
 * line of its own to a phone's configuration file.
 */
const flatten = (text) => String(text ?? '').replace(/[\r\n]+/g, ' ').trim();

/** For a key=value file. Yealink reads to end of line, so that is the risk. */
const forText = (text) => flatten(text);

/** For an XML attribute, where a quote or an ampersand breaks the document. */
const forXml = (text) =>
  flatten(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

/** A dialable value. Never anything but digits and the characters a phone dials. */
const forDialing = (value) => String(value ?? '').replace(/[^0-9*#+]/g, '');


/**
 * Yealink line keys.
 *
 * Type 16 is BLF and 13 is speed dial, and the difference is the whole point:
 * a speed dial key dials and never lights, while BLF subscribes to what it
 * points at. A park slot is a BLF key too -- 10 (Call Park) parks a call and
 * shows nothing, so a wall of type 10 keys cannot tell you a call is waiting.
 *
 * `.line` is the account index on the phone, not the thing being watched: the
 * subscription goes out over account 1's registration, which is the only one
 * this platform provisions.
 *
 * `.extension` on a BLF key is Yealink's field for the *pickup code* -- the
 * digits the phone dials when the key is pressed while it is flashing. `**`
 * is what the dialplan renders directed pickup on, so pressing a colleague's
 * flashing key answers their call. Left blank, the key dials them instead and
 * the person who was calling them hears two phones ringing.
 */
export function keysYealink(plan, { pickupPrefix = '**' } = {}) {
  return plan
    .map((key) => {
      const at = key.position;
      const type = key.kind === 'speed_dial' ? 13 : 16;
      const lines = [
        `linekey.${at}.type = ${type}`,
        `linekey.${at}.line = 1`,
        `linekey.${at}.value = ${forDialing(key.value)}`,
        `linekey.${at}.label = ${forText(key.label)}`,
      ];
      // Only where there is something to pick up. A parking slot is collected
      // by dialling the slot itself, which is what the key already does.
      if (key.kind === 'blf') {
        lines.push(`linekey.${at}.extension = ${pickupPrefix}${forDialing(key.value)}`);
      }
      return lines.join('\n');
    })
    .join('\n');
}

/**
 * Polycom's attendant list.
 *
 * A VVX has no per-key type the way a Yealink does; the buddy list is what
 * lights the keys, in the order it is written. So position is the order here
 * and speed dials are left out of it -- a resource the phone would watch and
 * that publishes nothing sits dark and looks broken.
 *
 * `type="automata"` marks a park orbit. It is the setting nobody sets and the
 * one that matters: it tells the phone the thing it is watching is a slot, so
 * pressing the key during a call parks that call rather than putting it on
 * hold and dialling the number.
 */
export function keysPolycom(plan, { server = '' } = {}) {
  const watched = plan.filter((key) => key.kind !== 'speed_dial');
  return watched
    .map((key, i) => {
      const n = i + 1;
      const dialed = forDialing(key.value);
      const address = server ? `sip:${dialed}@${forXml(server)}` : dialed;
      return [
        `    attendant.resourceList.${n}.address="${address}"`,
        `    attendant.resourceList.${n}.label="${forXml(key.label)}"`,
        `    attendant.resourceList.${n}.type="${key.kind === 'park' ? 'automata' : 'normal'}"`,
      ].join('\n');
    })
    .join('\n');
}
