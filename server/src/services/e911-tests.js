import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { callbackE164, formatAddress, isDispatchable, locationFor } from './e911.js';
import { whenIn } from './emergency-notice.js';

/**
 * Whether each phone's 933 test was made, and what it read back.
 *
 * The switch records every 933 call (emergency_calls) and whether it
 * connected. It cannot know what the carrier's recording said, and that is
 * the whole of the test: the right callback number, the right address, and
 * emergency routing active. So a person who listened writes the result down
 * here, and the Emergency page shows, phone by phone, the last 933 call, the
 * last result, and two warnings -- never tested, and registered differently
 * since the last pass, which makes that pass a pass of something else.
 *
 * Nothing refuses to provision or register a phone for want of a test. A
 * phone with no test still places its 911 calls; it is listed so somebody
 * makes one.
 */

export const RESULTS = {
  passed: 'Read back the right number and address, routing active',
  wrong_number: 'Read back the wrong number',
  wrong_address: 'Read back the wrong address',
  no_routing: 'No emergency routing',
};

/** What a phone's registration is, as compared between a test and now. */
function registrationOf(loc) {
  return {
    address: formatAddress(loc),
    callback_number: loc ? callbackE164(loc.registered_callback || loc.callback_number) || '' : '',
    endpoint_id: loc?.provider_endpoint_id ?? '',
    registered_at: loc?.provisioned_at ?? null,
  };
}

/**
 * Whether the phone is registered now as it was when a test passed.
 *
 * Each re-registration gives the phone a new provisioned time (and usually a
 * new endpoint), and a saved address clears both, so either differing is a
 * change. The address and the number are compared as well, in words a person
 * can be shown.
 */
function changesSince(test, loc) {
  const now = registrationOf(loc);
  const changes = [];
  if (!now.endpoint_id) changes.push('it is not registered with the carrier now');
  else if (now.endpoint_id !== test.endpoint_id || now.registered_at !== test.registered_at) {
    changes.push('it was registered with the carrier again');
  }
  if (now.address !== test.address) changes.push('its address changed');
  if (now.callback_number !== test.callback_number) changes.push('its callback number changed');
  return changes;
}

const tested = (row) =>
  row
    ? {
        id: row.id,
        result: row.result,
        result_label: RESULTS[row.result] ?? row.result,
        note: row.note,
        address: row.address,
        callback_number: row.callback_number,
        emergency_call_id: row.emergency_call_id,
        recorded_at: row.recorded_at,
        recorded_by: row.recorded_by_name || row.recorded_by_email,
        recorded_by_email: row.recorded_by_email,
      }
    : null;

/** One phone's line on the page: its last 933 call, its last result, and what to flag. */
function phoneState(device, tenant, { lastCall, results }) {
  const loc = locationFor(device.id);
  const last = results[0] ?? null;
  const lastPass = results.find((r) => r.result === 'passed') ?? null;
  let state;
  let reason;
  if (!last) {
    state = 'never';
    reason = 'No 933 test has been recorded for this phone. Dial 933 from it and record what the recording read back.';
  } else if (last.result !== 'passed') {
    state = 'failed';
    reason = `The last test failed: ${(RESULTS[last.result] ?? last.result).toLowerCase()}. Put it right and test again.`;
  } else {
    const changes = changesSince(lastPass, loc);
    state = changes.length ? 'changed' : 'passed';
    reason = changes.length
      ? `Since the last passing test ${changes.join(', ')}. Dial 933 from it again.`
      : 'The last test passed, and the phone is registered as it was then.';
  }
  return {
    device_id: device.id,
    label: device.label,
    kind: device.kind,
    user_name: device.user_name ?? null,
    extension_number: device.extension_number ?? null,
    registered: isDispatchable(loc),
    registration: registrationOf(loc),
    last_call: lastCall
      ? {
          id: lastCall.id,
          at: lastCall.at,
          at_local: whenIn(lastCall.at, tenant.timezone),
          call_outcome: lastCall.call_outcome,
          call_reason: lastCall.call_reason,
          location: lastCall.location,
          callback_number: lastCall.callback_number,
        }
      : null,
    last_result: tested(last),
    last_pass: tested(lastPass),
    state,
    reason,
  };
}

/** A phone's last 933 call and its recorded results, newest first. */
function historyOf(tenantId, deviceId) {
  return {
    lastCall: db
      .prepare(`SELECT * FROM emergency_calls WHERE tenant_id = ? AND device_id = ? AND kind = '933' ORDER BY at DESC, id DESC LIMIT 1`)
      .get(tenantId, deviceId),
    results: db
      .prepare('SELECT * FROM e911_tests WHERE tenant_id = ? AND device_id = ? ORDER BY id DESC LIMIT 50')
      .all(tenantId, deviceId),
  };
}

const PHONES = `SELECT d.id, d.tenant_id, d.label, d.kind, u.name AS user_name, e.number AS extension_number
                  FROM devices d
                  LEFT JOIN users u      ON u.id = d.user_id
                  LEFT JOIN extensions e ON e.id = d.extension_id`;

/** Every phone on the account, with its 933 test state. */
export function testsFor(tenantId) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(tenantId));
  const phones = db
    .prepare(`${PHONES} WHERE d.tenant_id = ? AND d.kind != 'test_phone' ORDER BY u.name, d.label`)
    .all(tenant.id)
    .map((d) => phoneState(d, tenant, historyOf(tenant.id, d.id)));
  return {
    phones,
    never: phones.filter((p) => p.state === 'never').length,
    changed: phones.filter((p) => p.state === 'changed').length,
    failed: phones.filter((p) => p.state === 'failed').length,
    results: RESULTS,
  };
}

/**
 * Writes down what a 933 call from this phone read back.
 *
 * `emergencyCallId`, when given, has to be a 933 call from this phone: a
 * result pinned to somebody else's call would be evidence of nothing.
 */
export function recordTest(device, { result, note = '', emergencyCallId = null, by }) {
  if (!RESULTS[result]) throw new HttpError(422, 'Choose what the 933 recording read back');
  if (emergencyCallId) {
    const call = db
      .prepare(`SELECT id FROM emergency_calls WHERE id = ? AND tenant_id = ? AND device_id = ? AND kind = '933'`)
      .get(Number(emergencyCallId), device.tenant_id, device.id);
    if (!call) throw new HttpError(422, 'That is not a 933 call from this phone. Reload the page and try again.');
  }
  const reg = registrationOf(locationFor(device.id));
  const id = db
    .prepare(
      `INSERT INTO e911_tests
         (tenant_id, device_id, device_label, emergency_call_id, result, note, address, callback_number,
          endpoint_id, registered_at, recorded_by_id, recorded_by_actor, recorded_by_email, recorded_by_name,
          recorded_by_role)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      device.tenant_id,
      device.id,
      device.label ?? '',
      emergencyCallId ? Number(emergencyCallId) : null,
      result,
      String(note ?? '').trim().slice(0, 500),
      reg.address,
      reg.callback_number,
      reg.endpoint_id,
      reg.registered_at,
      by?.id ?? null,
      by?.is_staff ? 'staff' : 'user',
      by?.email ?? '',
      by?.name ?? '',
      by?.role ?? '',
    ).lastInsertRowid;
  return db.prepare('SELECT * FROM e911_tests WHERE id = ?').get(id);
}

/** One phone's state after a result is written, for the answer to the page. */
export function stateOf(deviceId) {
  const device = db.prepare(`${PHONES} WHERE d.id = ?`).get(Number(deviceId));
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(device.tenant_id);
  return phoneState(device, tenant, historyOf(device.tenant_id, device.id));
}
