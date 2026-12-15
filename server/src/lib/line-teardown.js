import { db } from '../db/index.js';
import { releaseNumbers } from './numbering.js';
import { syncDeviceLines } from './device-lines.js';
import { queueForget, vendorOfDevice } from '../services/device-redirect.js';
import { queueCarrierRemoval } from '../services/e911-leftovers.js';

/**
 * Notes that a handset about to be deleted should stop being redirected here.
 *
 * Queued rather than done, because everything in this file is synchronous and
 * runs inside transactions -- there is nowhere here to await a supplier's API,
 * and there should not be: a delete that a third party can hold up is a delete
 * that can fail. The sweep drains the queue.
 *
 * Called before the DELETE, on purpose. Afterwards there is nothing left to
 * read the MAC or the make off, which is exactly why these paths used to leave
 * the vendor pointing a handset the customer no longer has at this account.
 */
function forgetOnDelete(deviceId) {
  const row = db.prepare('SELECT * FROM devices WHERE id = ?').get(deviceId);
  if (!row?.mac_address) return;
  queueForget({ tenantId: row.tenant_id, vendor: vendorOfDevice(row), mac: row.mac_address });
}

/**
 * Taking a line out of service, completely.
 *
 * Deleting the row is the easy part and the least of it. An extension is the
 * middle of a web -- a mailbox hangs off it, phone numbers point at it,
 * handsets register as it -- and every one of those outlives the row unless
 * something says otherwise:
 *
 *   a DID pointing at a deleted extension still says "routed" on the Phone
 *   numbers page while its callers hear the not-in-service prompt;
 *
 *   voicemail_boxes.extension_id is ON DELETE CASCADE, so the mailbox goes
 *   silently -- and a number pointed straight at that mailbox is left aimed
 *   at an id that no longer exists;
 *
 *   and a device keeps its registration on a line nothing rings.
 *
 * This lived inline in the extension delete route, which was fine while that
 * was the only way a line could go. Deleting the person who held it is a
 * second way, and a second copy of this would drift from the first -- so it
 * is one function that both call.
 */
export function deleteLine(ext) {
  // The number outlives what answered it: released back to the account's
  // pool, not deleted.
  releaseNumbers('extension', ext.id);

  // The mailbox's own numbers, read before the cascade takes the row and
  // there is nothing left to read.
  for (const box of db.prepare('SELECT id FROM voicemail_boxes WHERE extension_id = ?').all(ext.id)) {
    releaseNumbers('voicemail', box.id);
  }

  // Which handsets rang as this line, noted before the foreign key forgets.
  const rang = db.prepare('SELECT id FROM devices WHERE extension_id = ?').all(ext.id).map((d) => d.id);

  db.prepare('DELETE FROM extensions WHERE id = ?').run(ext.id);

  // The foreign key sets extension_id to NULL on every device that rang this
  // line. If its holder has another line, they should ring that rather than
  // stay registered to nothing.
  syncDeviceLines(ext.tenant_id, [ext.user_id]);

  /**
   * And the ones that had nowhere to go are deleted rather than left.
   *
   * A device stranded here is not merely useless -- it holds the line's SIP
   * credential, and `sip_username` is `<slug>-<number>`, UNIQUE across the
   * platform. Left behind, it makes the number impossible to reissue:
   *
   *   UNIQUE constraint failed: devices.sip_username
   *
   * which is what releasing the extension number alone produced. The line
   * looked free and the next attempt to create it failed anyway, naming a
   * table nobody was thinking about.
   *
   * Only what syncDeviceLines could not re-home, so a person with a second
   * line keeps their handset on it -- checked by reading extension_id back
   * rather than assuming, because that is the whole difference between
   * tidying up and taking somebody's phone away.
   */
  const stranded = rang.filter((id) => {
    const row = db.prepare('SELECT extension_id FROM devices WHERE id = ?').get(id);
    return row && row.extension_id === null;
  });
  for (const id of stranded) {
    forgetOnDelete(id);
    // And its 911 registration at the carrier, which the cascade would take
    // the only record of. Written down here, removed once this has finished
    // (services/e911-leftovers.js).
    queueCarrierRemoval([id], { reason: `its line, extension ${ext.number}, was deleted` });
    db.prepare('DELETE FROM devices WHERE id = ?').run(id);
  }

  // Unrouted rather than dangling: a number that points at a row which is
  // gone reads as healthy on every screen and reaches nobody.
  db.prepare(
    `UPDATE dids SET destination_type='unrouted', destination_id=NULL
      WHERE tenant_id=? AND destination_type='extension' AND destination_id=?`,
  ).run(ext.tenant_id, ext.id);

  return stranded;
}

/**
 * What deleting this person would take with them -- without taking it.
 *
 * The confirmation on screen names the extension and the desk phone, and it
 * has to be the same answer the delete will actually give. Two queries that
 * merely looked alike would drift, and the drift shows up as a dialog that
 * promises one thing and does another -- on the screen whose whole job is to
 * stop somebody deleting a phone line by accident.
 *
 * So this is the reading half, and the delete below is built on it.
 *
 * Devices are the union of two sets, which is not obvious: the handsets that
 * are *theirs*, and any handset ringing as one of their lines. The second set
 * catches a shared phone sitting on a line that is about to go -- it is
 * stranded either way, and it holds that line's SIP credential.
 */
export function heldBy(userId, tenantId = null) {
  const id = Number(userId);
  // Optional, because the two callers ask different questions. Deleting a
  // person takes everything they hold anywhere; taking them off one company's
  // phone system must leave their lines at the others alone -- a reseller's
  // administrator holds lines in several.
  const scope = tenantId == null ? null : Number(tenantId);
  const lines = scope == null
    ? db.prepare('SELECT * FROM extensions WHERE user_id = ? ORDER BY number').all(id)
    : db
        .prepare('SELECT * FROM extensions WHERE user_id = ? AND tenant_id = ? ORDER BY number')
        .all(id, scope);

  const ids = lines.map((l) => l.id);
  const devices = db
    .prepare(
      `SELECT DISTINCT id, label, sip_username, extension_id, user_id
         FROM devices
        WHERE (user_id = ?${scope == null ? '' : ' AND tenant_id = ?'})${
          ids.length ? ` OR extension_id IN (${ids.map(() => '?').join(',')})` : ''
        }
        ORDER BY label`,
    )
    .all(...(scope == null ? [id] : [id, scope]), ...ids);

  return { lines, devices };
}

/**
 * The lines a person held, taken out of service because the person is gone.
 *
 * Deleting somebody used to leave their extensions behind as unassigned
 * lines, on the reasoning that the phone on the desk still exists. What that
 * actually produced was a number nobody could reuse: the row still holds it,
 * `UNIQUE (tenant_id, number)` still applies, and giving 1500 to whoever
 * replaces them was answered "1500 is already in use on this account" with
 * nothing on any screen owning up to holding it. The row also kept the
 * departed person's email address, which is where their voicemail was still
 * being sent.
 *
 * So a deleted person takes their lines with them. Deliberately narrower than
 * that sounds:
 *
 *   only their own lines. A shared line has no user_id and is untouched.
 *
 *   only on delete. Disabling somebody keeps their number reserved, which is
 *   the whole point of disabling rather than deleting -- somebody on leave
 *   comes back to their own extension.
 *
 * Their handsets go first, and have to. `devices.user_id` is ON DELETE SET
 * NULL, so a deleted person's phones became shared handsets still holding
 * their SIP credential -- and `sip_username` is UNIQUE across the platform,
 * so freeing the number without this only got as far as
 *
 *   UNIQUE constraint failed: devices.sip_username
 *
 * on the next attempt to reissue it. That it also destroys a departed
 * person's SIP credential is the point rather than a side effect: it is a
 * password onto the phone system.
 *
 * Returns what went, so the caller can say it out loud rather than leaving an
 * administrator to discover that deleting a person deleted a phone line.
 */
export function deleteLinesHeldBy(userId, tenantId = null) {
  const id = Number(userId);
  const scope = tenantId == null ? null : Number(tenantId);
  const { lines, devices: phones } = heldBy(id, scope);
  if (phones.length) {
    for (const phone of phones) forgetOnDelete(phone.id);
    // The 911 registrations of exactly the devices the statement below
    // deletes -- the ones on their lines that are not theirs go, if they go,
    // with the line, and are written down there.
    queueCarrierRemoval(
      (scope == null
        ? db.prepare('SELECT id FROM devices WHERE user_id = ?').all(id)
        : db.prepare('SELECT id FROM devices WHERE user_id = ? AND tenant_id = ?').all(id, scope)
      ).map((d) => d.id),
      { reason: 'the person it was assigned to lost their phone service, or was deleted' },
    );
    if (scope == null) db.prepare(`DELETE FROM devices WHERE user_id = ?`).run(id);
    else db.prepare(`DELETE FROM devices WHERE user_id = ? AND tenant_id = ?`).run(id, scope);
  }

  for (const ext of lines) deleteLine(ext);

  return {
    lines: lines.map((e) => ({ id: e.id, number: e.number, display_name: e.display_name })),
    devices: phones.map((d) => ({ id: d.id, label: d.label })),
  };
}
