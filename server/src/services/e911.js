import { db } from '../db/index.js';

/**
 * Emergency calling.
 *
 * Two US rules drive the shape of this, and neither is about the phone
 * number:
 *
 *   Kari's Law (47 CFR 9.16) -- 911 must be reachable by dialling 911, with
 *   no prefix, from any handset; and the system must notify someone on site
 *   when it happens, so a person can meet the responders at the door.
 *
 *   RAY BAUM'S Act s.506 (47 CFR 9.8) -- what reaches the PSAP must be a
 *   *dispatchable location*: a validated street address plus the detail
 *   needed to find the caller inside it -- floor, suite, room. For a device
 *   that moves, the holder must be able to keep that location current.
 *
 * So a location belongs to a *device*: the thing that is actually somewhere.
 * A person with a desk phone at the office and a softphone at home is in two
 * places at once, and one address covering both is wrong for one of them.
 * This module owns the rules about when a location is usable; the routes own
 * who may change it.
 */

/** The address fields a dispatchable location cannot do without. */
const REQUIRED = ['street', 'city', 'state', 'postal_code'];

export function locationFor(deviceId) {
  return db.prepare('SELECT * FROM e911_locations WHERE device_id = ?').get(Number(deviceId)) ?? null;
}

/**
 * A location is only usable on a live call when it is complete and the
 * carrier has not rejected it. "Unverified but complete" still counts --
 * refusing to pass an address we hold, because validation is pending, would
 * send the call with *less* information than we have.
 */
export function isDispatchable(loc) {
  if (!loc) return false;
  if (loc.status === 'rejected') return false;
  return REQUIRED.every((f) => String(loc[f] ?? '').trim().length > 0);
}

export function missingFields(loc) {
  if (!loc) return [...REQUIRED];
  return REQUIRED.filter((f) => !String(loc[f] ?? '').trim());
}

/** One line, the way it would be read out to a dispatcher. */
export function formatAddress(loc) {
  if (!loc) return '';
  return [loc.street, loc.unit, loc.city, loc.state, loc.postal_code, loc.country !== 'US' ? loc.country : '']
    .map((p) => String(p ?? '').trim())
    .filter(Boolean)
    .join(', ');
}

/**
 * What the PSAP should see. Defaults to the company and the person, because
 * a dispatcher needs both: which organisation, and who to ask for.
 */
export function callerName(loc, { company, person } = {}) {
  if (loc?.caller_name?.trim()) return loc.caller_name.trim();
  const parts = [company ?? loc?.company_name, person].map((p) => String(p ?? '').trim()).filter(Boolean);
  return parts.join(' - ');
}

/**
 * Every device on the account with the location that would be sent if
 * somebody dialled 911 from it right now -- including the devices that would
 * send nothing. That second group is the compliance problem, so it is part
 * of the same answer rather than something a caller has to derive.
 */
export function coverage(tenantId) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(tenantId));
  // Columns are listed one by one rather than with l.*: e911_locations also
  // has id/tenant_id, and a duplicate name in a SELECT silently overwrites
  // the earlier one, which would null out the device on every row with no
  // location yet.
  const rows = db
    .prepare(
      `SELECT d.id AS device_id, d.label, d.kind, d.status AS device_status,
              u.id AS user_id, u.name AS user_name,
              e.number, e.display_name,
              l.id AS location_id, l.caller_name, l.company_name, l.street, l.unit,
              l.city, l.state, l.postal_code, l.country, l.status AS location_status
         FROM devices d
         LEFT JOIN users u          ON u.id = d.user_id
         LEFT JOIN extensions e     ON e.id = d.extension_id
         LEFT JOIN e911_locations l ON l.device_id = d.id
        WHERE d.tenant_id = ?
        ORDER BY e.number, d.label`,
    )
    .all(Number(tenantId));

  const devices = rows.map((r) => {
    const loc = r.location_id ? { ...r, status: r.location_status } : null;
    const dispatchable = isDispatchable(loc);
    return {
      device_id: r.device_id,
      label: r.label,
      kind: r.kind,
      number: r.number,
      display_name: r.display_name,
      user_id: r.user_id,
      user_name: r.user_name,
      reason: !loc
        ? // A shared handset has no holder, so nobody owns keeping its address
          // current -- worth naming separately from a person who simply has
          // not filled the form in.
          r.user_id
          ? 'no location registered'
          : 'shared device -- no holder to keep its location current'
        : dispatchable
          ? null
          : loc.status === 'rejected'
            ? 'address was rejected by the carrier'
            : `incomplete address: missing ${missingFields(loc).join(', ')}`,
      status: loc?.status ?? null,
      address: dispatchable ? formatAddress(loc) : '',
      caller_name: dispatchable
        ? callerName(loc, { company: tenant?.name, person: r.user_name ?? r.label })
        : '',
      dispatchable,
    };
  });

  return {
    tenant_id: Number(tenantId),
    emergency_notify: tenant?.emergency_notify ?? '',
    devices,
    total: devices.length,
    covered: devices.filter((d) => d.dispatchable).length,
    gaps: devices.filter((d) => !d.dispatchable),
  };
}
