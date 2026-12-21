import { db } from '../db/index.js';

/**
 * Where an inbound number is allowed to land.
 *
 * Deliberately not `lib/destinations.js`. That one is the vocabulary for *menu
 * options*, and the two lists differ in both directions on purpose: a DID can
 * be left unrouted and can land on a fax line, neither of which is somewhere a
 * menu option goes; a menu option can hang up or dial an outside number,
 * neither of which is a thing to own a phone number for.
 *
 * What they must not differ on is the *test*. This used to live inline in the
 * PATCH route, so the only way to ask "is this number pointed at something
 * that still answers" was to try to save it -- and nothing asks that question
 * after the save, which is when destinations get deleted and disabled. The
 * idle-number report asks it of numbers nobody is editing, and it has to be
 * the same test, or the report and the editor disagree about the same number.
 */

export const DEST_TABLES = {
  extension: 'extensions',
  ivr: 'ivrs',
  ring_group: 'ring_groups',
  queue: 'queues',
  // A receptionist answers on a number in the tenant context like a menu, so
  // a DID reaches one by dialling it -- nothing about the number needs to know
  // that what answers is an agent rather than a recording.
  ai_receptionist: 'ai_receptionists',
  // A conference room is a number in the tenant context like the rest.
  conference: 'conference_rooms',
};

// A fax line is a destination too, but it is not in the dialable numbering
// space -- most are reached only from outside -- so it resolves by name
// rather than by number and is checked separately.
export const FAX_DEST = 'fax';

/**
 * The numbers pointing at each row of one kind, keyed by row id.
 *
 * The reverse of everything else in this file, and it exists because the
 * question is asked from the other end. Assigning a number lived only on the
 * Phone numbers page, so setting up a menu meant building it here, going
 * there, finding the number, and remembering which menu you had just made --
 * and nothing on the routing page ever said whether a menu had a number at
 * all. A ring group nobody can reach from outside looks identical to one that
 * answers the main line.
 *
 * One query for the whole list rather than one per row: a page of twenty
 * queues would otherwise be twenty round trips to say a sentence each.
 *
 * @param {number} tenantId
 * @param {string} type  a key of DEST_TABLES -- 'ring_group', 'ivr', ...
 * @returns {Map<number, {id:number, e164:string, label:string}[]>}
 */
export function numbersPointingAt(tenantId, type) {
  const out = new Map();
  if (!DEST_TABLES[type]) return out;
  const rows = db
    .prepare(
      `SELECT id, e164, label, destination_id FROM dids
        WHERE tenant_id = ? AND destination_type = ? AND destination_id IS NOT NULL
        ORDER BY e164`,
    )
    .all(Number(tenantId), type);
  for (const r of rows) {
    const list = out.get(r.destination_id) ?? [];
    list.push({ id: r.id, e164: r.e164, label: r.label || '' });
    out.set(r.destination_id, list);
  }
  return out;
}

/**
 * What is wrong with sending this number there, or null if nothing is.
 *
 * Three separate failures, and they are worth different words because they
 * need different actions: the target is not on this account, the target is
 * disabled, or the line's holder is switched off.
 */
export function checkDidDestination(tenantId, { type, id } = {}) {
  if (!type || type === 'unrouted') return null;

  if (!tenantId) {
    return (
      'This number belongs to no account yet, so it cannot ring anything. Assign it to a customer ' +
      'in the same request, or from the Phone numbers page.'
    );
  }

  if (type === FAX_DEST) {
    const line = db
      .prepare('SELECT id, status FROM fax_lines WHERE id = ? AND tenant_id = ?')
      .get(id, tenantId);
    if (!line) return 'That fax line does not exist for this account';
    if (line.status !== 'active') {
      return 'That fax line is disabled, so a number pointed at it would receive nothing.';
    }
    return null;
  }

  if (type === 'voicemail') {
    // Previously not validated at all: a number could be pointed at a mailbox
    // id that never existed, and the first person to find out was a caller.
    const box = db
      .prepare('SELECT id, status FROM voicemail_boxes WHERE id = ? AND tenant_id = ?')
      .get(id, tenantId);
    if (!box) return 'That mailbox does not exist for this account';
    if (box.status !== 'active') {
      return 'That mailbox is disabled, so a number pointed at it would take no messages.';
    }
    return null;
  }

  const table = DEST_TABLES[type];
  if (!table) return `"${type}" is not somewhere an inbound number can be sent.`;

  const target = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND tenant_id = ?`).get(id, tenantId);
  if (!target) return 'That destination does not exist for this account';

  // Only the tables that carry a status have one to fail: an extension or a
  // receptionist can be disabled, a ring group merely exists. A row without
  // the column reads undefined here and passes, which is right.
  if (target.status && target.status !== 'active') {
    return (
      'That destination is disabled, so a caller dialling this number would reach nothing. ' +
      'Re-enable it or point the number somewhere else.'
    );
  }

  // A line can be fine and its person switched off: a disabled login has no
  // service, and the dialplan answers that line with the not-in-service
  // prompt.
  if (type === 'extension' && target.user_id) {
    const holder = db.prepare('SELECT name, status FROM users WHERE id = ?').get(target.user_id);
    if (holder && holder.status !== 'active') {
      return (
        `That extension belongs to ${holder.name}, whose login is disabled -- the line has no ` +
        'service until the login is re-enabled.'
      );
    }
  }

  return null;
}

/**
 * How this number's destination reads on screen.
 *
 * Resolved when it is asked for rather than stored beside the id, so a renamed
 * ring group does not leave every number still showing the old name -- and so
 * a deleted one reads "Missing destination" instead of a name that has not
 * existed for a month.
 */
export function didDestinationLabel(did) {
  if (!did) return 'Not routed';

  if (did.destination_type === FAX_DEST) {
    const line = db.prepare('SELECT name, mode FROM fax_lines WHERE id = ?').get(did.destination_id);
    return line ? `${line.name} (${line.mode === 'ata' ? 'fax adapter' : 'web fax'})` : 'Missing fax line';
  }

  const table = DEST_TABLES[did.destination_type];
  if (!table || !did.destination_id) {
    return did.destination_type === 'voicemail' ? 'Voicemail' : 'Not routed';
  }

  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(did.destination_id);
  if (!row) return 'Missing destination';
  return did.destination_type === 'extension'
    ? `${row.number} - ${row.display_name}`
    : `${row.number} - ${row.name}`;
}
