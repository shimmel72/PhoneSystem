import { db } from '../db/index.js';
import { HttpError } from './http.js';
import { SERVICE_NUMBERS, serviceNumber, serviceNumberRefusal } from './service-numbers.js';

/**
 * Extensions, ring groups, queues, IVRs and AI receptionists all live in one
 * dialable numbering space per tenant -- Asterisk resolves a dialled number
 * against a single context, so 600 cannot be both a seat and a ring group.
 * Every creation path must go through here or the dialplan silently shadows
 * one.
 */
/**
 * A row in `table` on this number, or null -- and null as well where the
 * table does not exist yet: the switch's configuration can be written from a
 * database the portal has not migrated since an upgrade added a table (a
 * conference room, say), and nothing can be numbered in a table that is not
 * there.
 */
function rowOn(table, tenantId, number) {
  try {
    return db.prepare(`SELECT id FROM ${table} WHERE tenant_id = ? AND number = ?`).get(tenantId, String(number));
  } catch (err) {
    if (/no such table/.test(err.message)) return null;
    throw err;
  }
}

const SPACES = [
  ['extensions', 'an extension'],
  ['ring_groups', 'a ring group'],
  ['queues', 'a queue'],
  ['ivrs', 'an IVR menu'],
  ['ai_receptionists', 'an AI receptionist'],
  ['paging_groups', 'a paging group'],
  ['conference_rooms', 'a conference room'],
];

export function assertNumberFree(tenantId, number, { ignore } = {}) {
  // Not every routing resource has a number -- a pickup group is not
  // somewhere you dial -- and asking whether `undefined` is free would refuse
  // every save of one.
  if (number === undefined || number === null || number === '') return;

  // Before whether it is taken, because the answer is the same on every
  // account and "988 is already used" would send somebody looking for what
  // uses it.
  assertNotServiceNumber(number);
  assertNotInUse(tenantId, number, ignore);
}

/**
 * Refuses a number the public dials for a service: 911, 988, 711 and the
 * rest of lib/service-numbers.js.
 *
 * Called from assertNumberFree, so every route that allocates a number gets
 * it, and directly from the two doors that do not go through there -- a
 * general mailbox and the service a person is given from their profile.
 *
 * Only ever asked about a number something is *taking*. A row that already
 * has one of these keeps it and stays editable: the callers check a number
 * when it is new or changing, never when a row is saved with the number it
 * had. What becomes of such a row is the dialplan's business and the
 * doctor's -- see serviceNumberHolders below.
 */
export function assertNotServiceNumber(number) {
  const why = serviceNumberRefusal(number);
  // 422 rather than the 409 a collision gets: nothing on the account is in
  // the way, the number itself is not available on any account.
  if (why) throw new HttpError(422, why);
}

function assertNotInUse(tenantId, number, ignore) {
  for (const [table, description] of SPACES) {
    const row = rowOn(table, tenantId, number);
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

  // What this lot already holds, when it is an edit. A lot that has sat on
  // 701-720 since before 711 was reserved has to stay editable -- renaming it,
  // or changing how long it holds a call, restates the range it already has
  // -- so only a number the lot is newly taking is asked about.
  const held = new Set(ignore?.table === 'park_groups' ? numbersOfLot(ignore.id) : []);

  for (const number of [String(park_ext), ...Array.from({ length: count }, (_, i) => String(first + i))]) {
    const service = held.has(number) ? null : serviceNumber(number);
    if (service) {
      // Named with the range, because the person typed a start and a count
      // and never typed this number at all.
      throw new HttpError(
        422,
        `This lot's numbers (${park_ext}, and ${first}-${last}) include ${number}, which is ${service.name}. ` +
          'A number people dial for a public service cannot also park calls. Pick a range clear of it.',
      );
    }
    // `ignore` handed on under its own name. It used to be passed as the
    // whole options argument, so it arrived as nothing, the lot's own park
    // extension counted as taken, and every edit of an existing lot was
    // refused with "70 is where calls are parked" -- by the lot being edited.
    assertNotInUse(tenantId, number, ignore);
    assertNoPatternShadow(number);
  }
}

/** The park extension and every slot of one lot, as the strings somebody dials. */
function numbersOfLot(id) {
  const lot = db.prepare('SELECT park_ext, start_slot, slots FROM park_groups WHERE id = ?').get(Number(id));
  if (!lot) return [];
  return [String(lot.park_ext), ...Array.from({ length: lot.slots }, (_, i) => String(lot.start_slot + i))];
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

/**
 * Everything already sitting on a service number, on every account in service.
 *
 * Nothing new can take one -- assertNotServiceNumber above -- but an account
 * may have numbered a desk 711 years before this table existed, and those
 * rows are deliberately left alone: deleting or renumbering somebody's line
 * at start-up is not a thing an update gets to do. So they are reported
 * instead, by scripts/asterisk-doctor.mjs, with what each one costs:
 *
 *   shadowed     the service is answered first (911, 933, 988, 711), so the
 *                row can no longer be reached by dialling its number from a
 *                handset. On 988 and 711 a call already in progress that
 *                is *routed* or *transferred* to it -- an outside number
 *                pointed at it, a queue overflowing into it, a customer the
 *                account rang and passed on -- still arrives; on 911 and
 *                933 nothing does.
 *   unreachable  a parking lot holds the number. res_parking registers a
 *                lot's numbers itself and refuses the lot -- and with it
 *                every other account's -- if the dialplan already answers
 *                one, so the generator does not write the service's entry
 *                for that account. The service does not connect there until
 *                the lot is moved.
 *   displaced    the row keeps the number (211, 311, 411, 511, 611, 811) and
 *                the public service behind it cannot be dialled from that
 *                account.
 *
 * `cost` is from the point of view of what somebody has to fix, which is why
 * a lot over 911 is `unreachable` too: 911 is written regardless, and the lot
 * is what the switch then refuses.
 */
export function serviceNumberHolders() {
  const numbers = SERVICE_NUMBERS.map((s) => s.number);
  const marks = numbers.map(() => '?').join(', ');
  const found = [];

  for (const [table, description] of SPACES) {
    const rows = db
      .prepare(
        `SELECT r.id, r.number, r.tenant_id, t.name AS tenant_name
           FROM ${table} r JOIN tenants t ON t.id = r.tenant_id
          WHERE t.status != 'cancelled' AND r.number IN (${marks})
          ORDER BY r.tenant_id, r.number`,
      )
      .all(...numbers);
    for (const row of rows) {
      const service = serviceNumber(row.number);
      found.push({
        tenant_id: row.tenant_id,
        tenant_name: row.tenant_name,
        number: String(row.number),
        service,
        table,
        id: row.id,
        what: description,
        cost: service.handling === 'first' ? 'shadowed' : 'displaced',
      });
    }
  }

  const lots = db
    .prepare(
      `SELECT p.*, t.name AS tenant_name FROM park_groups p
         JOIN tenants t ON t.id = p.tenant_id
        WHERE t.status != 'cancelled' ORDER BY p.tenant_id, p.id`,
    )
    .all();
  for (const lot of lots) {
    const last = lot.start_slot + lot.slots - 1;
    for (const number of numbersOfLot(lot.id)) {
      const service = serviceNumber(number);
      if (!service) continue;
      found.push({
        tenant_id: lot.tenant_id,
        tenant_name: lot.tenant_name,
        number,
        service,
        table: 'park_groups',
        id: lot.id,
        what: `the park lot "${lot.name}" (${lot.park_ext}, slots ${lot.start_slot}-${last})`,
        cost: service.handling === 'first' ? 'unreachable' : 'displaced',
      });
    }
  }

  return found;
}

/**
 * What on an account already answers on a number, or null.
 *
 * For the dialplan generator, which has to know before it writes 988 or 711
 * whether the account numbered something the same in the years before that
 * was refused -- see renderAlwaysConnected in services/asterisk.js.
 */
export function holderOf(tenantId, number) {
  for (const [table, description] of SPACES) {
    const row = rowOn(table, Number(tenantId), number);
    if (row) return { table, id: row.id, description };
  }
  return null;
}

/**
 * The numbers one account's parking lots hold, for the dialplan generator.
 *
 * It must not write an extension res_parking is going to register -- see
 * renderParking in services/asterisk.js -- and that includes the service
 * numbers it would otherwise write on every account.
 */
export function parkedNumbers(tenantId) {
  const held = new Map();
  for (const lot of db.prepare('SELECT * FROM park_groups WHERE tenant_id = ? ORDER BY id').all(Number(tenantId))) {
    for (const number of numbersOfLot(lot.id)) if (!held.has(number)) held.set(number, lot);
  }
  return held;
}
