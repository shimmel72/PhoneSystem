import { db } from '../db/index.js';
import { HttpError } from './http.js';

/**
 * Extensions, ring groups, queues, IVRs and AI receptionists all live in one
 * dialable numbering space per tenant -- Asterisk resolves a dialled number
 * against a single context, so 600 cannot be both a seat and a ring group.
 * Every creation path must go through here or the dialplan silently shadows
 * one.
 */
const SPACES = [
  ['extensions', 'an extension'],
  ['ring_groups', 'a ring group'],
  ['queues', 'a queue'],
  ['ivrs', 'an IVR menu'],
  ['ai_receptionists', 'an AI receptionist'],
  ['paging_groups', 'a paging group'],
];

export function assertNumberFree(tenantId, number, { ignore } = {}) {
  // Not every routing resource has a number -- a pickup group is not
  // somewhere you dial -- and asking whether `undefined` is free would refuse
  // every save of one.
  if (number === undefined || number === null || number === '') return;

  for (const [table, description] of SPACES) {
    const row = db
      .prepare(`SELECT id FROM ${table} WHERE tenant_id = ? AND number = ?`)
      .get(tenantId, String(number));
    if (!row) continue;
    // Allow a row to keep its own number when being edited.
    if (ignore && ignore.table === table && ignore.id === row.id) continue;
    throw new HttpError(409, `${number} is already used by ${description}`);
  }

  assertNotParked(tenantId, number, ignore);
}

/**
 * A parking lot takes a whole block of the numbering space, not one number.
 *
 * `park_ext` is what you transfer a call to, and the slots it lands in are a
 * contiguous range beside it -- so a lot parking at 70 with ten slots quietly
 * owns 70 and 71-80. An extension created at 73 does not collide with any row
 * in SPACES, saves cleanly, and then shadows the slot: a call parked in 73 is
 * collected by whoever dials 73, which is now somebody's desk phone.
 *
 * Checked here rather than in the park group's own save so it applies to
 * everything -- the collision is just as bad discovered from the extension
 * side, and that is the side somebody is usually on.
 */
function assertNotParked(tenantId, number, ignore) {
  const n = Number(number);
  if (!Number.isInteger(n)) return;

  for (const lot of db.prepare('SELECT * FROM park_groups WHERE tenant_id = ?').all(tenantId)) {
    if (ignore && ignore.table === 'park_groups' && ignore.id === lot.id) continue;
    if (String(lot.park_ext) === String(number)) {
      throw new HttpError(409, `${number} is where calls are parked in "${lot.name}"`);
    }
    const last = lot.start_slot + lot.slots - 1;
    if (n >= lot.start_slot && n <= last) {
      throw new HttpError(
        409,
        `${number} is a parking slot in "${lot.name}" (${lot.start_slot}-${last}), so a call parked there would be collected by dialling it`,
      );
    }
  }
}

/**
 * The other direction: a new lot's whole block, checked before it is saved.
 *
 * Without this a lot can be created straight on top of existing extensions --
 * every collision the function above prevents, arrived at from the side it
 * does not cover.
 */
export function assertParkRangeFree(tenantId, { park_ext, start_slot, slots }, { ignore } = {}) {
  const first = Number(start_slot);
  const count = Number(slots ?? 10);
  if (!Number.isInteger(first) || !Number.isInteger(count)) return;

  const last = first + count - 1;

  // The park extension must sit outside the lot's own slots. Inside, the slot
  // and the park extension are the same number, Asterisk answers one of them,
  // and the lot is silently one slot short.
  if (Number(park_ext) >= first && Number(park_ext) <= last) {
    throw new HttpError(
      409,
      `The park extension ${park_ext} is inside this lot's own slot range (${first}-${last}). Move it outside, or start the slots after it.`,
    );
  }

  for (const number of [String(park_ext), ...Array.from({ length: count }, (_, i) => String(first + i))]) {
    assertNumberFree(tenantId, number, ignore);
    assertNoPatternShadow(number);
  }
}

/**
 * A park number no dialplan pattern may match.
 *
 * Everything else in the numbering space only has to be unique, because an
 * explicit extension always beats a pattern -- 0115 as a seat is dialled and
 * reached, whatever `_011.` would have done with it.
 *
 * Parking is the exception, and the reason is res_parking rather than the
 * dialplan. Before it registers a lot it asks the running dialplan whether
 * anything already answers the park extension or a slot, and that question is
 * asked the way a call is routed -- so a *pattern* that would match counts as
 * something already answering. The lot is refused, and because the lots are
 * built in one pass, the refusal takes the extensions of every lot already
 * built on the switch with it.
 *
 * The only tenant-context pattern a two-to-six digit number can reach is
 * `_011.`, the international prefix. So a lot parking at 0115 is refused
 * here, with a sentence, rather than on the switch at three in the morning
 * with none.
 */
function assertNoPatternShadow(number) {
  if (/^011\d/.test(String(number))) {
    throw new HttpError(
      409,
      `${number} starts with 011, which is the international dialling pattern in every account's ` +
        'dialplan. Asterisk refuses to build a parking lot whose numbers a pattern already ' +
        'matches, and that refusal disables parking for every account on the switch. Pick a ' +
        'range that does not begin 011.',
    );
  }
}

/**
 * Hands a number back when the thing it rang is deleted.
 *
 * A DID's destination is polymorphic -- a type and an id, with no foreign key
 * that could cascade -- so deleting a ring group left its number pointing at a
 * row that no longer existed. The caller heard the not-in-service prompt, and
 * the number showed as routed on the Phone numbers page, so the one screen
 * that could have explained it said everything was fine. The number was, in
 * effect, lost: still owned, still billed, and unreachable without knowing to
 * re-point it at something.
 *
 * Released rather than deleted, always. The number is an asset the account
 * pays for and may have advertised for years; the thing that used to answer it
 * is what went. It reappears under Phone numbers as unassigned, which is where
 * somebody would go to look for it.
 *
 * Call this before the DELETE, from every path that removes something a number
 * can ring.
 */
export function releaseNumbers(type, id) {
  const { changes } = db
    .prepare(
      `UPDATE dids SET destination_type = 'unrouted', destination_id = NULL
        WHERE destination_type = ? AND destination_id = ?`,
    )
    .run(type, Number(id));
  return changes;
}
