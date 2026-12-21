import { db } from '../db/index.js';

/**
 * Which line a device rings as, derived rather than asked for.
 *
 * It used to be a field on the Devices form, sitting next to the person the
 * handset belongs to. Two fields, one fact, and nothing checking they agreed:
 * a phone could be Dana's on that screen and ring somebody else's extension in
 * the building, or ring nothing at all, and no screen anywhere showed the
 * disagreement as a fault. The commonest way to reach that state was the
 * ordinary one -- adding the handset before the person had a line, leaving the
 * field on "No extension", and never coming back to it.
 *
 * So the device follows the person. Which means the derivation has to run from
 * both ends: when a device is assigned to somebody, and when somebody's lines
 * change underneath the devices they already hold. Only the first half is
 * obvious, and shipping only the first half would strand every handset added
 * before its owner had an extension -- with the field that used to fix it now
 * gone from the form.
 */

/**
 * The line a person rings as, or null.
 *
 * Somebody holding more than one is the case with no single right answer.
 * Their lowest-numbered active line is used, deliberately rather than
 * arbitrarily: that is the extension they were given first, and a second line
 * is nearly always the added one. CAST because extension numbers are text --
 * '1002' before '900' in string order, which would pick the wrong one.
 */
export function impliedExtensionFor(userId, tenantId) {
  if (!userId) return null;
  const ext = db
    .prepare(
      `SELECT id FROM extensions
        WHERE user_id = ? AND tenant_id = ? AND status = 'active'
        ORDER BY CAST(number AS INTEGER), id LIMIT 1`,
    )
    .get(Number(userId), Number(tenantId));
  return ext ? ext.id : null;
}

/**
 * Re-points the devices held by these people at the lines they now hold.
 *
 * Called after anything that changes who holds a line: creating one, handing
 * it over, deleting it. Passing the *previous* holder as well as the new one
 * matters and is easy to miss -- somebody whose only line was taken away still
 * has the handset, and it has to stop ringing a line that is no longer theirs.
 *
 * Returns how many devices actually moved, so the caller can put a real number
 * in the audit trail rather than "some devices may have been updated".
 */
export function syncDeviceLines(tenantId, userIds) {
  const people = [...new Set((userIds ?? []).filter(Boolean).map(Number))];
  if (!people.length) return 0;

  let moved = 0;
  for (const userId of people) {
    const wanted = impliedExtensionFor(userId, tenantId);
    moved += db
      .prepare(
        // IS NOT rather than <>, which is null-safe in SQLite: the row that
        // most needs moving is the one currently pointing at nothing, and <>
        // never matches a NULL so it would skip exactly that row.
        `UPDATE devices SET extension_id = ?
          WHERE tenant_id = ? AND user_id = ? AND extension_id IS NOT ?`,
      )
      .run(wanted, Number(tenantId), userId, wanted).changes;
    // A browser phone with no line under it is a registration that can ring
    // for nothing and call as nobody, so it is switched off until the person
    // holds a line again -- setting it up then switches it back on
    // (lib/softphone.js, ensureBrowserPhone).
    if (!wanted) {
      db.prepare(
        `UPDATE devices SET status = 'disabled', disabled_by = 'softphone_off'
          WHERE tenant_id = ? AND user_id = ? AND kind = 'webrtc' AND status = 'active'`,
      ).run(Number(tenantId), userId);
    }
  }
  return moved;
}
