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
];

export function assertNumberFree(tenantId, number, { ignore } = {}) {
  for (const [table, description] of SPACES) {
    const row = db
      .prepare(`SELECT id FROM ${table} WHERE tenant_id = ? AND number = ?`)
      .get(tenantId, String(number));
    if (!row) continue;
    // Allow a row to keep its own number when being edited.
    if (ignore && ignore.table === table && ignore.id === row.id) continue;
    throw new HttpError(409, `${number} is already used by ${description}`);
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
