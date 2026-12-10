import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import {
  coverage, locationFor, isDispatchable, isComplete, isProvisioned, formatAddress, callerName, missingFields,
} from '../services/e911.js';
import { emergencyProvider } from '../services/telnyx.js';
import { recentEmergencyCalls } from '../services/emergency-notice.js';
import { requireCustomerAdmin } from './extensions.js';

export const router = Router();

/**
 * Emergency locations, one per device.
 *
 * A device is the thing that is somewhere. Someone with a desk phone at the
 * office and a softphone at home is in two places, and a single address for
 * the person would be wrong for one of them.
 *
 * Authorisation here is deliberately *not* the same as everywhere else. A
 * plain user may change the location of their own devices, which is a right
 * they do not have over their plan or their extension assignment. That is on
 * purpose: a softphone moves with the person, and RAY BAUM'S Act expects the
 * holder of a non-fixed device to be able to keep its registered location
 * current. Making them file a ticket to correct the address the ambulance is
 * sent to would be the less safe design.
 *
 * Every write is audited with the previous address, because the question
 * asked after an incident is what the system held at the time of the call.
 */

/** The number a dispatcher could ring back: the line's own direct number, else the account's first. */
function directNumberFor(device) {
  const own = device.extension_id
    ? db
        .prepare(
          `SELECT e164 FROM dids WHERE destination_type = 'extension' AND destination_id = ? AND status = 'active' ORDER BY id LIMIT 1`,
        )
        .get(device.extension_id)?.e164
    : null;
  return (
    own ??
    db.prepare(`SELECT e164 FROM dids WHERE tenant_id = ? AND status = 'active' ORDER BY id LIMIT 1`).get(device.tenant_id)?.e164 ??
    null
  );
}

/** Every device on the account and the location a 911 call from it would send. */
router.get(
  '/coverage',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const data = coverage(tenant.id);
    if (req.user.role !== 'customer_user') return res.json({ data });

    // A plain user sees only their own addresses, as on GET /e911: where a
    // colleague works from, and the number that rings them back, is not
    // theirs to read. The counts are the account's and stay whole -- every
    // device is still covered or a gap -- only the details are veiled.
    const veil = (d) =>
      d.user_id === req.user.id ? d : { ...d, address: '', caller_name: '', callback_number: '' };
    res.json({ data: { ...data, devices: data.devices.map(veil), gaps: data.gaps.map(veil) } });
  }),
);

/**
 * The most recent 911 calls and 933 tests on the account, and what became of
 * the on-site notice for each.
 *
 * For the account's administrators and for staff: it is the evidence that
 * the notice works, and it names who dialled and from where -- which is not
 * a plain user's to read about a colleague.
 */
router.get(
  '/calls',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    if (req.user.role === 'customer_user') {
      throw new HttpError(403, 'Only account administrators can see the 911 call record');
    }
    res.json({ data: recentEmergencyCalls(tenant.id, { limit: 20 }) });
  }),
);

/** Registered locations for the account, with the devices that have none. */
router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const rows = db
      .prepare(
        `SELECT d.id AS device_id, d.label, d.kind, d.user_id, d.status AS device_status,
                u.name AS user_name, u.email,
                e.number AS extension_number,
                l.id AS location_id, l.caller_name, l.company_name, l.street, l.unit,
                l.city, l.state, l.postal_code, l.country, l.status, l.notes,
                l.verified_at, l.updated_at,
                -- What the carrier holds, and the number it would ring back.
                -- These were left out, so the page could never show a
                -- registration: every row read "not registered" with the
                -- endpoint sitting in the table beside it.
                l.callback_number, l.provider, l.provider_endpoint_id, l.provider_error, l.sip_from_id,
                -- What the callback defaults to: the line's own direct number,
                -- else the account's first.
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
          ORDER BY u.name, d.label`,
      )
      .all(tenant.id);

    res.json({
      data: rows.map((r) => {
        // A plain user sees only their own addresses; where a colleague works
        // from is not theirs to read.
        const hidden = req.user.role === 'customer_user' && r.user_id !== req.user.id;
        return {
          ...r,
          is_mine: r.user_id === req.user.id,
          ...(hidden
            ? { street: null, unit: null, city: null, state: null, postal_code: null, caller_name: null, callback_number: null }
            : {}),
          dispatchable: isDispatchable(r.location_id ? r : null),
          formatted: r.location_id && !hidden ? formatAddress(r) : '',
        };
      }),
    });
  }),
);

router.get(
  '/:deviceId',
  wrap(async (req, res) => {
    const device = loadDevice(req, { write: false });
    const loc = locationFor(device.id);
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(device.tenant_id);
    const holder = device.user_id
      ? db.prepare('SELECT name FROM users WHERE id = ?').get(device.user_id)
      : null;
    res.json({
      data: {
        device_id: device.id,
        label: device.label,
        user_name: holder?.name ?? null,
        company_name: tenant.name,
        location: loc,
        dispatchable: isDispatchable(loc),
        formatted: formatAddress(loc),
        caller_name: callerName(loc, { company: tenant.name, person: holder?.name ?? device.label }),
      },
    });
  }),
);

const FIELD_LABELS = { street: 'street address', city: 'city', state: 'state', postal_code: 'ZIP code' };

const locationSchema = z.object({
  street: z.string().min(1, 'Street address is required'),
  unit: z.string().optional(),
  city: z.string().min(1, 'City is required'),
  state: z.string().min(1, 'State is required'),
  postal_code: z.string().min(1, 'ZIP or postal code is required'),
  country: z.string().length(2, 'Use a two-letter country code').optional(),
  caller_name: z.string().optional(),
  // What a PSAP rings back if the call drops. E.164, and it has to reach a
  // human -- an internal extension is no use to a dispatcher.
  callback_number: z.string().regex(/^\+?[1-9]\d{7,14}$/, 'Enter a callback number in E.164 form').optional().or(z.literal('')),
  notes: z.string().optional(),
  // Only the operator says an address passed carrier validation; a customer
  // marking their own address "verified" would mean nothing.
  status: z.enum(['unverified', 'verified', 'rejected', 'pending']).optional(),
});

/** Register or correct the location for one device. */
router.put(
  '/:deviceId',
  wrap(async (req, res) => {
    const device = loadDevice(req, { write: true });
    const body = parse(locationSchema, req.body);
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(device.tenant_id);
    const before = locationFor(device.id);

    // Changing the address invalidates any previous carrier validation: the
    // new one has not been checked, whatever the old one's state was.
    const addressChanged =
      !before ||
      ['street', 'unit', 'city', 'state', 'postal_code'].some(
        (f) => String(before[f] ?? '') !== String(body[f] ?? ''),
      );
    const status = req.scope.isCustomer
      ? addressChanged
        ? 'unverified'
        : before.status
      : (body.status ?? (addressChanged ? 'unverified' : before.status));

    db.prepare(
      `INSERT INTO e911_locations
         (tenant_id, device_id, caller_name, company_name, street, unit, city, state,
          postal_code, country, status, callback_number, notes, verified_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, datetime('now'))
       ON CONFLICT(device_id) DO UPDATE SET
         caller_name = excluded.caller_name,
         company_name = excluded.company_name,
         street = excluded.street,
         unit = excluded.unit,
         city = excluded.city,
         state = excluded.state,
         postal_code = excluded.postal_code,
         country = excluded.country,
         status = excluded.status,
         callback_number = excluded.callback_number,
         notes = excluded.notes,
         verified_at = excluded.verified_at,
         updated_at = datetime('now')`,
    ).run(
      device.tenant_id,
      device.id,
      body.caller_name ?? '',
      tenant.name,
      body.street,
      body.unit ?? '',
      body.city,
      body.state,
      body.postal_code,
      (body.country ?? 'US').toUpperCase(),
      status,
      body.callback_number ?? before?.callback_number ?? '',
      body.notes ?? '',
      status === 'verified' ? new Date().toISOString() : null,
    );

    // A changed address is no longer the one the carrier holds, so the
    // registration it gave us is stale. Clearing it makes the device show as
    // not dispatchable until it is pushed again -- which is the truth.
    if (addressChanged && before?.provider_endpoint_id) {
      db.prepare(
        `UPDATE e911_locations
            SET provider_endpoint_id='', sip_from_id='', sip_geolocation_id='',
                provisioned_at=NULL,
                provider_error='Address changed since it was registered -- re-register with the carrier'
          WHERE device_id = ?`,
      ).run(device.id);
    }

    const after = locationFor(device.id);
    audit(req, {
      action: 'e911.registered',
      entity: 'e911_location',
      entityId: after.id,
      tenantId: device.tenant_id,
      // The previous address is kept deliberately: after an incident the
      // question is what the system held when the call was placed.
      detail: {
        device: device.label,
        from: before ? formatAddress(before) : null,
        to: formatAddress(after),
        status: after.status,
      },
    });

    res.json({
      data: { location: after, dispatchable: isDispatchable(after), formatted: formatAddress(after) },
    });
  }),
);

/**
 * Removing a location leaves the device with no dispatchable address, so it
 * is an administrator's decision and it is logged loudly.
 */
router.delete(
  '/:deviceId',
  wrap(async (req, res) => {
    const device = loadDevice(req, { write: true });
    if (req.user.role === 'customer_user') {
      throw new HttpError(403, 'Only an administrator can remove an emergency location');
    }
    const before = locationFor(device.id);
    if (!before) throw new HttpError(404, 'No location registered for that device');
    db.prepare('DELETE FROM e911_locations WHERE device_id = ?').run(device.id);
    audit(req, {
      action: 'e911.removed',
      entity: 'e911_location',
      entityId: before.id,
      tenantId: device.tenant_id,
      detail: { device: device.label, was: formatAddress(before) },
    });
    res.json({ ok: true });
  }),
);

/**
 * Loads the device whose location is being read or written, and decides
 * whether this caller may do it.
 *
 * A plain user may read and write the locations of the devices they hold,
 * and neither read nor write a colleague's -- where somebody works from is
 * not something the rest of the office needs.
 */
function loadDevice(req, { write }) {
  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(req.params.deviceId));
  // 404 rather than 403 across a tenant boundary, as everywhere else, so the
  // API never confirms which device ids exist.
  if (!device) throw new HttpError(404, 'Device not found');
  req.scope.assertTenant(device.tenant_id);

  if (req.user.role === 'customer_user' && device.user_id !== req.user.id) {
    throw new HttpError(403, write ? 'You can only change the location of your own devices' : 'That is not your device');
  }
  return device;
}

// ------------------------------------------------------ carrier provisioning --

/**
 * Checks an address with the carrier without committing to it.
 *
 * Separate from provisioning because an address that fails an MSAG lookup
 * needs correcting by a human, and finding that out mid-provision loses the
 * reason it failed.
 */
router.post(
  '/:deviceId/validate',
  wrap(async (req, res) => {
    const device = loadDevice(req, { write: true });
    const body = parse(locationSchema, req.body);
    const result = await emergencyProvider().validateAddress(body);
    res.json({ data: { ...result, provider: emergencyProvider().name } });
  }),
);

/**
 * What the carrier holds for this device, read back by the stored ids.
 *
 * "The portal says registered and the carrier's portal shows nothing" is
 * the question this answers. Dynamic emergency addresses do not appear
 * where Telnyx's portal lists E911 on numbers; reading them back through
 * the API is the only way to see them, and comparing what comes back with
 * what the portal stored is the only way to know the two still agree.
 */
router.get(
  '/:deviceId/carrier',
  wrap(async (req, res) => {
    const device = loadDevice(req, { write: false });
    const loc = locationFor(device.id);
    // The endpoint is the registration. An address id on its own is one the
    // carrier was still validating, or one left from a registration that a
    // changed address has since undone -- neither is a 911 call's location.
    if (!loc?.provider_endpoint_id) {
      throw new HttpError(
        409,
        loc?.status === 'pending'
          ? 'The carrier is still validating this address; nothing is registered yet. Press Save & register again to finish.'
          : 'This device is not registered with the carrier, so there is nothing to read back.',
      );
    }
    const provider = emergencyProvider();
    if (loc.provider && loc.provider !== provider.name) {
      throw new HttpError(409, `This device was registered with ${loc.provider}, and the portal is now set to ${provider.name}.`);
    }
    const held = await provider.inspect({ addressId: loc.provider_address_id, endpointId: loc.provider_endpoint_id });
    const fromMatches = held.endpoint.found && (!held.endpoint.sip_from_id || held.endpoint.sip_from_id === loc.sip_from_id);
    const verdict = !held.endpoint.found
      ? 'The carrier has no endpoint under the id the portal stored. A 911 call from this device would carry no location. Register again.'
      : !held.address.found
        ? 'The carrier has the endpoint but not the address it was registered to. Register again.'
        : String(held.address.status).toLowerCase() !== 'activated'
          ? `The carrier holds the address as "${held.address.status || 'unknown'}", not activated. Register again, or check it in the carrier portal.`
          : !fromMatches
            ? 'The carrier holds an endpoint, but its identity differs from the one the portal stored. Register again so the two agree.'
            : 'The carrier holds this address, activated, and an endpoint for this device. A 911 call from it will carry this location.';
    res.json({
      data: {
        provider: provider.name,
        ok: held.endpoint.found && held.address.found && String(held.address.status).toLowerCase() === 'activated' && fromMatches,
        verdict,
        ...held,
        stored: {
          address_id: loc.provider_address_id,
          endpoint_id: loc.provider_endpoint_id,
          sip_from_id: loc.sip_from_id,
          sip_geolocation_id: loc.sip_geolocation_id,
          provisioned_at: loc.provisioned_at,
        },
      },
    });
  }),
);

/**
 * Registers this device's location with the carrier and stores the ids the
 * dialplan needs.
 *
 * This is the step that makes an address real. Until it succeeds the address
 * is a row in our database and nothing more -- a 911 call would reach the
 * carrier with no location attached to it.
 */
router.post(
  '/:deviceId/register',
  wrap(async (req, res) => {
    const device = loadDevice(req, { write: true });
    // Registering commits something to a third party under the account's
    // name, so it is an administrator's action even though editing the
    // address is not.
    requireCustomerAdmin(req);

    const loc = locationFor(device.id);
    if (!loc) throw new HttpError(400, 'Register an address for this device first');
    // Named, so there is something to fix. A previous rejection by the
    // carrier is not a reason to refuse here: registering again is how a
    // rejected address is retried.
    if (!isComplete(loc)) {
      const missing = missingFields(loc).map((f) => FIELD_LABELS[f] ?? f);
      throw new HttpError(422, `The address is missing: ${missing.join(', ')}. Fill ${missing.length === 1 ? 'it' : 'them'} in and save before registering.`);
    }
    // A blank callback is the line's own direct number, or the account's
    // first: a dispatcher needs a number that rings back, and the one the
    // phone already has is the right default. Kept on the row, so what was
    // registered is what the form shows afterwards.
    if (!loc.callback_number) {
      const fallback = directNumberFor(device);
      if (!fallback) {
        throw new HttpError(422, 'A callback number is required — a PSAP needs a number that rings back, and this account has no number to use');
      }
      db.prepare('UPDATE e911_locations SET callback_number = ? WHERE device_id = ?').run(fallback, device.id);
      loc.callback_number = fallback;
    }

    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(device.tenant_id);
    const holder = device.user_id
      ? db.prepare('SELECT name FROM users WHERE id = ?').get(device.user_id)
      : null;
    const provider = emergencyProvider();

    // An endpoint from an earlier registration is replaced, not joined: the
    // carrier would otherwise hold one per attempt for this device, and only
    // the newest is the one a 911 call names.
    if (loc.provider === provider.name && loc.provider_endpoint_id) {
      await provider.deprovision({ endpointId: loc.provider_endpoint_id }).catch(() => {});
    }

    let result;
    try {
      result = await provider.provision({
        address: loc,
        callbackNumber: loc.callback_number,
        callerName: callerName(loc, { company: tenant.name, person: holder?.name ?? device.label }),
        // An address the carrier was still validating last time: carry on
        // from it rather than creating another.
        existingAddressId:
          loc.status === 'pending' && loc.provider === provider.name ? loc.provider_address_id : '',
      });
    } catch (err) {
      // Not a failure: the carrier has the address and has not finished
      // validating it. Kept as pending with the carrier's id, so the next
      // attempt finishes rather than starting over.
      if (err?.details?.pending) {
        db.prepare(
          `UPDATE e911_locations SET status='pending', provider=?, provider_address_id=?, provider_error='' WHERE device_id=?`,
        ).run(provider.name, String(err.details.address_id ?? ''), device.id);
        audit(req, {
          action: 'e911.register_pending',
          entity: 'e911_location',
          entityId: loc.id,
          tenantId: device.tenant_id,
          detail: { device: device.label, provider: provider.name, address_id: err.details.address_id },
        });
        throw err;
      }
      // The carrier's own words are what the person fixing this needs, so
      // they are stored rather than flattened into "provisioning failed".
      db.prepare(
        `UPDATE e911_locations SET status='rejected', provider_error=?, provider=? WHERE device_id=?`,
      ).run(err.message, provider.name, device.id);
      audit(req, {
        action: 'e911.register_failed',
        entity: 'e911_location',
        entityId: loc.id,
        tenantId: device.tenant_id,
        detail: { device: device.label, error: err.message },
      });
      // Whatever failed, the person registering sees what it was. An error
      // without a status used to reach them as "The server could not
      // complete that" -- and so did one with a 5xx, because a web server in
      // front of the portal replaces a 502 body with its own page. 424: the
      // request depended on the carrier, and the carrier failed.
      if (Number.isInteger(err.status) && err.status < 500) throw err;
      throw new HttpError(424, `Registering with the carrier failed: ${err.message}`);
    }

    // The carrier has it; now the portal has to. A save that fails here
    // leaves an endpoint at the carrier nobody knows about, so it is taken
    // back, and the failure is said as what it is rather than as a generic
    // server error -- which is how three endpoints came to exist at Telnyx
    // for one phone while the page said only that the server could not
    // complete it.
    try {
      db.prepare(
        `UPDATE e911_locations
            SET provider=?, provider_address_id=?, provider_endpoint_id=?,
                sip_from_id=?, sip_geolocation_id=?, provider_error='',
                status='verified', verified_at=datetime('now'), provisioned_at=datetime('now')
          WHERE device_id=?`,
      ).run(
        provider.name,
        String(result.address_id ?? ''),
        String(result.endpoint_id ?? ''),
        String(result.sip_from_id ?? ''),
        String(result.sip_geolocation_id ?? ''),
        device.id,
      );
    } catch (err) {
      await provider.deprovision({ endpointId: result.endpoint_id }).catch(() => {});
      throw new HttpError(
        424,
        `The carrier registered the address, but the portal could not save the result (${err.message}). ` +
          'The registration was taken back so it can be tried again.',
      );
    }

    audit(req, {
      action: 'e911.registered_with_carrier',
      entity: 'e911_location',
      entityId: loc.id,
      tenantId: device.tenant_id,
      detail: {
        device: device.label,
        provider: provider.name,
        address: formatAddress(loc),
        endpoint_id: result.endpoint_id,
      },
    });

    const after = locationFor(device.id);
    res.json({ data: { location: after, dispatchable: isDispatchable(after), provisioned: isProvisioned(after) } });
  }),
);
