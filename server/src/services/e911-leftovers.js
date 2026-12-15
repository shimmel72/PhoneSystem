import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import { formatAddress } from './e911.js';
import { emergencyProvider } from './telnyx.js';

/**
 * The 911 registration a deleted device leaves at the carrier.
 *
 * A device's 911 address is registered with the carrier as two things, an
 * address and an endpoint, and the carrier keeps both -- and bills for them --
 * until somebody removes them. Deleting a device takes its e911_locations row
 * with it (ON DELETE CASCADE), and that row was the only record of their ids:
 * every way a device can go (the Devices page, a line torn down, a person
 * deleted, an app install retired, a fax line removed) used to leave both at
 * the carrier with nothing anywhere to say they were there.
 *
 * So, before a device is deleted, its carrier ids are written to
 * e911_carrier_leftovers. Then the carrier is asked to remove them, and the
 * row is deleted once it has. A carrier that cannot be reached, or refuses,
 * leaves the row on the account's Emergency page with a button to try again.
 * The device is deleted either way: nothing about the carrier may hold up a
 * phone being removed.
 *
 * Written down first and asked second, rather than the other way round,
 * because the paths that delete a person's handsets with their line are
 * synchronous and run inside transactions: there is nowhere in them to wait
 * for a carrier, and a delete that a third party can hold up is one that can
 * fail. They note the ids, and the asking happens once their transaction has
 * finished. The route that deletes one device asks straight away and says
 * what happened.
 *
 * NEVER REMOVES WHAT IS STILL IN USE. An endpoint or an address that any
 * device's location still names is left at the carrier, whatever the row
 * here says: the simulated carrier hands two phones at one address the same
 * ids, a transaction that noted a device and then rolled back leaves the
 * device holding them, and a phone that is somehow still using an endpoint
 * must not lose it because a different row asked.
 */

/** Device ids in, leftover ids out: the devices' carrier ids, written down. */
export function noteLeftAtCarrier(deviceIds, { reason = 'device deleted' } = {}) {
  const ids = [...new Set((deviceIds ?? []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  if (!ids.length) return [];
  const rows = db
    .prepare(
      `SELECT l.*, d.label AS device_label
         FROM e911_locations l
         JOIN devices d ON d.id = l.device_id
        WHERE l.device_id IN (${ids.map(() => '?').join(',')})
          AND (l.provider_endpoint_id != '' OR l.provider_address_id != '')`,
    )
    .all(...ids);
  const insert = db.prepare(
    `INSERT INTO e911_carrier_leftovers
       (tenant_id, device_id, device_label, address, provider, provider_endpoint_id, provider_address_id, reason)
     VALUES (?,?,?,?,?,?,?,?)`,
  );
  return rows.map(
    (l) =>
      insert.run(
        l.tenant_id,
        l.device_id,
        l.device_label ?? '',
        formatAddress(l),
        l.provider ?? '',
        l.provider_endpoint_id ?? '',
        l.provider_address_id ?? '',
        String(reason).slice(0, 200),
      ).lastInsertRowid,
  );
}

/**
 * For the synchronous paths: write the ids down now, and ask the carrier once
 * the code that is deleting the device -- and any transaction it is in -- has
 * finished. A transaction that then rolls back takes the rows here back with
 * it, so nothing is asked for a device that was not deleted after all.
 */
export function queueCarrierRemoval(deviceIds, { reason } = {}) {
  const noted = noteLeftAtCarrier(deviceIds, { reason });
  if (noted.length) {
    setImmediate(() => {
      releaseLeftovers(noted).catch((err) =>
        console.error(`[e911] could not ask the carrier to remove the 911 registrations of deleted devices: ${err.message}`),
      );
    });
  }
  return noted;
}

/** Who did it, for the audit log, when nobody pressed anything. */
const SYSTEM = { user: { id: null, email: 'system', role: '' } };

/** The carrier said there is no such thing, which is what removing it wanted. */
const alreadyGone = (err) => err?.telnyxStatus === 404 || err?.providerStatus === 404;

/**
 * Asks the carrier to remove each leftover's endpoint, then its address.
 *
 * Returns `removed` (the rows done, and deleted) and `left` (the rows still
 * here, each with the carrier's words). Never throws for a carrier: what it
 * said is on the row. `req` is whoever pressed the button, for the audit log.
 */
export async function releaseLeftovers(ids, { req = null } = {}) {
  const removed = [];
  const left = [];
  const provider = emergencyProvider();
  for (const id of ids ?? []) {
    const row = db.prepare('SELECT * FROM e911_carrier_leftovers WHERE id = ?').get(Number(id));
    // Taken back with a transaction that rolled back, or done by somebody else.
    if (!row) continue;

    const outcome = await releaseOne(row, provider);
    if (outcome.done) {
      db.prepare('DELETE FROM e911_carrier_leftovers WHERE id = ?').run(row.id);
      removed.push({ id: row.id, device_label: row.device_label });
      audit(req ?? SYSTEM, {
        action: 'e911.removed_at_carrier',
        entity: 'device',
        entityId: row.device_id ?? '',
        tenantId: row.tenant_id,
        detail: {
          device: row.device_label,
          address: row.address,
          provider: row.provider || provider.name,
          endpoint_id: row.provider_endpoint_id || null,
          address_id: row.provider_address_id || null,
          why: row.reason,
          ...(outcome.kept.length ? { kept_at_carrier: outcome.kept } : {}),
        },
      });
      console.log(`[e911] removed the carrier's 911 registration of deleted device ${row.device_id} (${row.device_label})`);
    } else {
      db.prepare(
        `UPDATE e911_carrier_leftovers
            SET status = 'failed', error = ?, attempts = attempts + 1, tried_at = datetime('now')
          WHERE id = ?`,
      ).run(outcome.error.slice(0, 500), row.id);
      left.push({ id: row.id, device_label: row.device_label, error: outcome.error });
      console.error(
        `[e911] the carrier's 911 registration of deleted device ${row.device_id} (${row.device_label}) is still ` +
          `there: ${outcome.error.replace(/\.+$/, '')}. It is listed on the account's Emergency page to remove.`,
      );
    }
  }
  return { removed, left };
}

/**
 * One leftover: the endpoint first, because an address an endpoint still
 * stands on cannot be removed, then the address. Each half that is done is
 * taken off the row at once, so a second attempt asks only for what is left.
 */
async function releaseOne(row, provider) {
  // Registered under the stand-in carrier while the portal now talks to a
  // real one: the stand-in never held anything, so there is nothing anywhere
  // to remove.
  if (row.provider === 'simulated' && provider.name !== 'simulated') return { done: true, kept: [] };
  if (row.provider && row.provider !== provider.name) {
    return {
      done: false,
      error:
        `This was registered with ${row.provider}, and the portal is now set to ${provider.name}, so it cannot ` +
        `be removed from here. Remove endpoint ${row.provider_endpoint_id || '(none)'} and address ` +
        `${row.provider_address_id || '(none)'} in ${row.provider}'s portal, then remove this row.`,
    };
  }

  const inUse = (column, value) =>
    Boolean(value) && Boolean(db.prepare(`SELECT 1 FROM e911_locations WHERE ${column} = ? LIMIT 1`).get(value));
  const kept = [];

  if (row.provider_endpoint_id) {
    if (inUse('provider_endpoint_id', row.provider_endpoint_id)) {
      kept.push(`endpoint ${row.provider_endpoint_id}: another device still uses it`);
    } else {
      try {
        await provider.deprovision({ endpointId: row.provider_endpoint_id });
      } catch (err) {
        if (!alreadyGone(err)) return { done: false, error: words(err) };
      }
    }
    db.prepare(`UPDATE e911_carrier_leftovers SET provider_endpoint_id = '' WHERE id = ?`).run(row.id);
  }

  if (row.provider_address_id) {
    // Another leftover that still has its endpoint at the carrier stands on
    // this address too; that one removes the address once its endpoint goes.
    const sharedWithLeftover = db
      .prepare(
        `SELECT 1 FROM e911_carrier_leftovers
          WHERE id != ? AND provider_address_id = ? AND provider_endpoint_id != '' LIMIT 1`,
      )
      .get(row.id, row.provider_address_id);
    if (inUse('provider_address_id', row.provider_address_id)) {
      kept.push(`address ${row.provider_address_id}: another device's location still uses it`);
    } else if (sharedWithLeftover) {
      kept.push(`address ${row.provider_address_id}: removed with the other deleted device that used it`);
    } else {
      try {
        await provider.deprovision({ addressId: row.provider_address_id });
      } catch (err) {
        if (!alreadyGone(err)) return { done: false, error: words(err) };
      }
    }
    db.prepare(`UPDATE e911_carrier_leftovers SET provider_address_id = '' WHERE id = ?`).run(row.id);
  }

  return { done: true, kept };
}

const words = (err) => String(err?.message ?? err ?? 'no reason given') || 'no reason given';

/** What is still at the carrier for one account, newest first. */
export function leftoversFor(tenantId) {
  return db
    .prepare(
      `SELECT id, device_id, device_label, address, provider, provider_endpoint_id, provider_address_id,
              reason, status, error, attempts, tried_at, created_at
         FROM e911_carrier_leftovers
        WHERE tenant_id = ?
        ORDER BY id DESC`,
    )
    .all(Number(tenantId));
}

/**
 * Asks again about the rows that were written down and never asked about --
 * a process that stopped between the delete and the asking. Rows the carrier
 * has already refused are left for a person to press again: a refusal does
 * not change by itself, and asking every quarter of an hour would only fill
 * the log.
 */
export async function sweepLeftovers({ limit = 25 } = {}) {
  const ids = db
    .prepare(
      `SELECT id FROM e911_carrier_leftovers
        WHERE status = 'pending' AND created_at <= datetime('now', '-1 minute')
        ORDER BY id LIMIT ?`,
    )
    .all(limit)
    .map((r) => r.id);
  if (!ids.length) return { removed: 0, left: 0 };
  const { removed, left } = await releaseLeftovers(ids);
  return { removed: removed.length, left: left.length };
}
