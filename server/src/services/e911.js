import { db } from '../db/index.js';
import { noticeState } from '../lib/emergency-notify.js';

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
 * Has somebody typed in a full address? Necessary, and on its own worth
 * nothing to a caller in trouble.
 *
 * Fields only. A carrier rejection used to count as incomplete too, and a
 * rejected row stays rejected when the same address is saved again -- so one
 * failed registration, for whatever reason, left a complete address refused
 * as "incomplete" on every retry, with nothing in it to fix. Rejection is
 * its own state: it keeps a device from being dispatchable (below) and is
 * reported as a rejection, and registering again is how it is cleared.
 */
export function isComplete(loc) {
  if (!loc) return false;
  return REQUIRED.every((f) => String(loc[f] ?? '').trim().length > 0);
}

/**
 * Has the carrier been told? This is the distinction that matters: an address
 * sitting in our database that Telnyx has never seen will not reach a PSAP,
 * however carefully it was typed. The endpoint id and the sip_from_id are the
 * carrier's own receipt that the location is live.
 */
export function isProvisioned(loc) {
  return Boolean(loc?.provider_endpoint_id && loc?.sip_from_id);
}

/**
 * What a 911 call from this device would actually deliver. Both halves are
 * required -- a complete address nobody has registered is not dispatchable,
 * and neither is a registration whose address has since been emptied.
 */
export function isDispatchable(loc) {
  return isComplete(loc) && isProvisioned(loc) && loc.status !== 'rejected';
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

/** What stands in for the address of a phone that has none a dispatcher could be sent. */
export const UNREGISTERED = 'UNREGISTERED';

/**
 * The name and the address a 911 call from this phone goes out with, as they
 * are on file -- or, for a phone with nothing dispatchable, the placeholders
 * that say so.
 *
 * One function because two readers have to agree about it. The location table
 * the switch is given (renderEmergencyLocations in services/asterisk.js)
 * writes these into the dialplan, and the on-site notice
 * (services/emergency-notice.js) prints them for the people who will meet the
 * responders. The notice cannot take them from the switch: what the switch
 * reports has been through a filter that removes hyphens, commas and
 * apostrophes, and "37-11 30th Ave" arrives as "3711 30th Ave". Worked out
 * here, once, the two cannot come to differ in substance.
 *
 * `device` needs its id, the name of whoever holds it (`holder`) and its
 * label; `tenant` needs the account's name. The text is as it was typed --
 * whoever writes it into a dialplan line or an email makes it safe for that.
 */
export function emergencyIdentity(tenant, device) {
  const location = locationFor(device.id);
  if (!isDispatchable(location)) {
    return { location, dispatchable: false, name: `${tenant.name} - LOCATION UNKNOWN`, address: UNREGISTERED };
  }
  return {
    location,
    dispatchable: true,
    name: callerName(location, { company: tenant.name, person: device.holder ?? device.label }),
    address: formatAddress(location),
  };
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
              l.city, l.state, l.postal_code, l.country, l.status AS location_status,
              l.callback_number, l.provider_endpoint_id, l.sip_from_id, l.provider_error,
              -- What a dispatcher could ring back if nothing was typed: the
              -- line's own direct number, else the account's first.
              coalesce(
                (SELECT n.e164 FROM dids n
                  WHERE n.destination_type = 'extension' AND n.destination_id = e.id AND n.status = 'active'
                  ORDER BY n.id LIMIT 1),
                (SELECT n.e164 FROM dids n WHERE n.tenant_id = d.tenant_id AND n.status = 'active' ORDER BY n.id LIMIT 1)
              ) AS direct_number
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
      direct_number: r.direct_number ?? null,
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
            ? `address rejected by the carrier${r.provider_error ? `: ${r.provider_error}` : ''}`
            : loc.status === 'pending'
              ? 'the carrier is still validating the address -- register again to finish'
            : !isComplete(loc)
              ? `incomplete address: missing ${missingFields(loc).join(', ')}`
              : !r.callback_number
                ? 'no callback number -- a PSAP would have nothing to ring back'
                : 'address is not registered with the carrier yet',
      status: loc?.status ?? null,
      complete: isComplete(loc),
      provisioned: isProvisioned(loc),
      callback_number: r.callback_number ?? '',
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
    // Whether the on-site alert has somewhere to go, in a sentence when it
    // does not. A target that is set is not the same as one that works: an
    // extension nobody has, or one with no phone on it, rings nothing.
    notify_problem: devices.length && tenant ? noticeState(tenant).problem : '',
    devices,
    total: devices.length,
    covered: devices.filter((d) => d.dispatchable).length,
    // Typed in but never sent to the carrier. Called out separately because
    // it looks finished on screen and is not.
    awaiting_carrier: devices.filter((d) => d.complete && !d.provisioned).length,
    gaps: devices.filter((d) => !d.dispatchable),
  };
}
