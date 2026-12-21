import { db } from '../db/index.js';

/**
 * Where a call can be sent, said once.
 *
 * An IVR option, a DID, a queue overflow and a ring group fallback are all the
 * same question -- "and then what?" -- and each of them used to answer it with
 * its own short list. An IVR option could reach an extension, a ring group or
 * a queue and nothing else: not a mailbox, not the directory, not another
 * menu, not an outside number. "Press 2 to leave a message" was not something
 * the product could express.
 *
 * Worse, the list each one accepted was never checked. `dest_type` was a bare
 * string, so a typo saved cleanly, generated a dialplan option that pointed at
 * nothing, and the first person to find out was a caller pressing 2 and
 * hearing the not-in-service tone.
 *
 * One vocabulary now, with the rules for each type in one place: what it
 * needs, whether the thing it names exists, and whether it belongs to the
 * account doing the pointing.
 */

/**
 * What each destination needs alongside its type.
 *
 *   table   the row it names must exist on this tenant
 *   value   a number the caller is sent to, rather than a row
 *   (none)  the type is the whole answer
 */
const KINDS = {
  // `status: true` marks the tables that carry one. A disabled row still
  // exists, which is exactly the trap: pointing at it passed the existence
  // check, saved cleanly, and sent callers to something that answers nothing.
  // Ring groups, queues and menus have no disabled state -- they exist or
  // they do not -- so only existence is asked of them.
  extension: { table: 'extensions', label: 'Extension', status: true, holder: true },
  ring_group: { table: 'ring_groups', label: 'Ring group' },
  queue: { table: 'queues', label: 'Queue' },
  ivr: { table: 'ivrs', label: 'Menu' },
  ai_receptionist: { table: 'ai_receptionists', label: 'AI receptionist', status: true },
  voicemail: { table: 'voicemail_boxes', label: 'Voicemail', status: true },
  conference: { table: 'conference_rooms', label: 'Conference room', status: true },
  directory: { label: 'Dial by name' },
  external: { value: true, label: 'Outside number' },
  hangup: { label: 'Hang up' },
};

export const DESTINATION_TYPES = Object.keys(KINDS);

/** For a zod enum, so the schema and the resolver cannot drift apart. */
export const destinationEnum = () => [...DESTINATION_TYPES];

export const destinationLabel = (type) => KINDS[type]?.label ?? type;

/** Whether this type names a row the tenant owns. */
export const needsTarget = (type) => Boolean(KINDS[type]?.table);

/** Whether this type carries a dialled number rather than a row id. */
export const needsValue = (type) => Boolean(KINDS[type]?.value);

/**
 * An outside number, reduced to the digits the dialplan will dial.
 *
 * Deliberately narrow. This is the one destination that sends a call *off* the
 * platform on somebody else's dime, so what it accepts is E.164 or plain
 * digits and nothing that could carry dialplan syntax -- a comma or a `${` in
 * here would be an injection into a generated config file, not a typo.
 *
 * Returns '' for anything else, which every caller treats as invalid.
 */
export function externalDigits(value) {
  const text = String(value ?? '').trim();
  // Punctuation people type in phone numbers, and nothing else.
  const digits = text.replace(/[\s()\-.]/g, '').replace(/^\+/, '');
  if (!/^\d{3,20}$/.test(digits)) return '';
  return digits;
}

/**
 * Checks one destination, and says what is wrong in words somebody can act on.
 *
 * Returns null when it is fine, or a message naming the problem. Never throws
 * -- the callers differ in what they do with a bad destination (a route
 * refuses the save, the dialplan generator emits a warning and carries on) and
 * both need the same answer.
 */
export function checkDestination(tenantId, { type, id, value } = {}) {
  const kind = KINDS[type];
  if (!kind) {
    return `"${type}" is not somewhere a call can be sent. Choose one of: ${DESTINATION_TYPES.join(', ')}.`;
  }

  if (kind.value) {
    return externalDigits(value)
      ? null
      : 'An outside number must be digits, optionally starting with +. Nothing else is dialled.';
  }

  if (!kind.table) return null; // directory, hangup -- the type is the answer

  if (!id) return `Choose which ${kind.label.toLowerCase()} this goes to.`;

  const row = db
    .prepare(
      `SELECT id${kind.status ? ', status' : ''}${kind.holder ? ', user_id' : ''} FROM ${kind.table} WHERE id = ? AND tenant_id = ?`,
    )
    .get(Number(id), Number(tenantId));
  // Same message whether the row is missing or belongs to somebody else: an
  // account must not be able to discover another's ids by watching which
  // error comes back.
  if (!row) return `That ${kind.label.toLowerCase()} is not on this account.`;
  // A disabled row is a different refusal from a missing one, and it is safe
  // to say so: the row is on this account, so there is nothing to leak. What
  // there is to prevent is a save that looks fine and sends callers to
  // something that no longer answers -- a disabled thing has no service, and
  // nothing gets assigned to something without service.
  if (kind.status && row.status !== 'active') {
    return `That ${kind.label.toLowerCase()} is disabled, so a caller sent there reaches nothing. Re-enable it or choose another destination.`;
  }
  // The line can be fine and its person switched off. A disabled login means
  // no service, and the dialplan answers that line with the not-in-service
  // prompt -- so a route pointed there is a route to a recording.
  if (kind.holder && row.user_id) {
    const holder = db.prepare('SELECT name, status FROM users WHERE id = ?').get(row.user_id);
    if (holder && holder.status !== 'active') {
      return `That ${kind.label.toLowerCase()} belongs to ${holder.name}, whose login is disabled -- the line has no service until the login is re-enabled.`;
    }
  }
  return null;
}

/**
 * How a destination reads on screen: "Sales (2001)", "Outside 15551234567".
 *
 * Resolved when it is asked for rather than stored beside the id, so a
 * renamed ring group does not leave every menu option still showing the old
 * name.
 */
export function describeDestination(tenantId, { type, id, value } = {}) {
  const kind = KINDS[type];
  if (!kind) return 'Not routed';
  if (kind.value) return `Outside ${externalDigits(value) || value || '(unset)'}`;
  if (!kind.table) return kind.label;

  const row = db
    .prepare(`SELECT * FROM ${kind.table} WHERE id = ? AND tenant_id = ?`)
    .get(Number(id), Number(tenantId));
  if (!row) return `${kind.label} (deleted)`;

  const name = row.display_name || row.name || '';
  const number = row.number || row.mailbox || '';
  const label = [name, number && `(${number})`].filter(Boolean).join(' ') || kind.label;
  // Said on every screen that shows the destination, because a route that was
  // fine when it was saved can stop being fine when its target is disabled --
  // and nothing else would surface that until a caller found it.
  if (kind.status && row.status !== 'active') return `${label} — disabled`;
  if (kind.holder && row.user_id) {
    const holder = db.prepare('SELECT status FROM users WHERE id = ?').get(row.user_id);
    if (holder && holder.status !== 'active') return `${label} — holder disabled`;
  }
  return label;
}
