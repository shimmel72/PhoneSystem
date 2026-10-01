import { db, hasColumn } from '../db/index.js';

/**
 * Which of a line's devices ring when the line is called.
 *
 * All of them, with one exception, and the exception is the whole reason
 * this exists. A person with a desk phone and the app on the same line got
 * both at once on every call: the desk rings, the pocket rings, and
 * whichever they answered, the other carried on until the switch noticed.
 * So the app carries a switch of its own, "Call controller", and a line
 * reads it like this:
 *
 *   - an app marked as the call controller takes the line's calls, and
 *     nothing else on the line rings;
 *   - with no controller, the handsets ring and the apps stay quiet;
 *   - a line that is nothing but apps rings them all, controller or not,
 *     because the alternative is a line nothing answers.
 *
 * One more thing a controller has to be: there. An app uninstalled without
 * signing out keeps its device row, and the row kept the line -- the desk
 * phone stayed quiet for a controller that no longer existed, and nothing on
 * the line rang at all. The one fact that says an install is gone comes from
 * Google or Apple: a push to a token they have retired is refused, and the
 * portal marks the token rejected (see markToken in services/push-provider.js).
 * A controller in that state holds nothing. The line reads as though the
 * switch were off until the app registers a token again, which it does at
 * every launch -- so a token that merely rotated costs the app the line for
 * as long as it takes to open it once, and an app that is really gone stops
 * silencing the desk phone beside it.
 *
 * Applied to what *rings* and nowhere else. A page is an announcement into
 * a room and goes to every handset; the wrap-up match, the hint and the
 * outbound leg of a click-to-call want the whole list too. Every path that
 * rings a line -- its own block, a ring group, a queue (the ast_queue_members
 * view says the same thing in SQL) and the wake that runs ahead of all three
 * -- reads ringable(), because the failure this replaces was four places
 * answering "what rings" four ways. The app's own configuration and the push
 * doctor read ringPlan(), so that a phone its line does not ring is told so
 * rather than left to find out from a caller.
 *
 * In its own module, away from the dialplan generator, because the two
 * readers that are not the generator -- lib/mobile.js and the doctor -- must
 * not have to import seven thousand lines of Asterisk to ask one question.
 */

/**
 * `d.call_controller`, or a zero standing in for it on a database that does
 * not have the column yet.
 *
 * The sync runs from the checkout, so a git pull hands it this generator the
 * next minute; the portal's own process, which is what migrates the database,
 * keeps running the old code until somebody restarts it. Between the two the
 * column does not exist, and a query that names it fails every minute -- and
 * silently, as far as anybody watching phones is concerned: the dialplan
 * simply stops being updated. Until the restart the switch behaves as though
 * no app had been made a controller, which is what every app is until
 * somebody switches it on.
 *
 * Asked once per process. The sync is a oneshot, and the portal migrates
 * before it renders anything.
 */
let controllerColumn;
export function callController() {
  if (controllerColumn === undefined) {
    controllerColumn = hasColumn('devices', 'call_controller')
      ? 'd.call_controller'
      : '0 AS call_controller';
  }
  return controllerColumn;
}

/**
 * The standing of a device's push token, as a column: 'active', 'rejected',
 * or NULL for a device that never registered one. A scalar rather than a
 * join because there is one token row per device -- savePushToken keeps it
 * so -- and a join would be one more thing for four queries to get right.
 */
const PUSH_STANDING = `(SELECT p.status FROM push_tokens p WHERE p.device_id = d.id) AS push_status`;

/**
 * The columns ringable() reads, for a query whose devices table is aliased
 * `d`. One list, so a query that feeds ringable cannot leave one out.
 */
export function ringColumns() {
  return `d.label, d.sip_username, d.kind, ${callController()}, ${PUSH_STANDING}`;
}

/** Whether this device holds the line: an app made the controller, and not one the platform has written off. */
export function controls(d) {
  return d.kind === 'mobile' && Number(d.call_controller) === 1 && d.push_status !== 'rejected';
}

/**
 * The devices that ring, out of a line's in-service devices.
 *
 * `rows` carry kind, call_controller and push_status (see ringColumns),
 * already narrowed to the devices that are in service at all. The rows
 * returned are the same objects, so a caller can ask which of its rows made
 * the cut.
 */
export function ringable(rows) {
  const controllers = rows.filter(controls);
  if (controllers.length) return controllers;
  const handsets = rows.filter((d) => d.kind !== 'mobile');
  return handsets.length ? handsets : rows;
}

/**
 * The in-service devices on a line, with what ringable() needs to know
 * about each: active devices, and not one held by a disabled login -- that
 * person has no service, wherever the handset sits.
 */
export function devicesOnLine(tenantId, number) {
  return db
    .prepare(
      `SELECT d.id, ${ringColumns()} FROM devices d
         JOIN extensions e ON e.id = d.extension_id
         LEFT JOIN users u ON u.id = d.user_id
        WHERE e.tenant_id = ? AND e.number = ? AND e.status = 'active'
          AND d.status = 'active' AND (d.user_id IS NULL OR u.status = 'active')
        ORDER BY d.id`,
    )
    .all(tenantId, String(number));
}

/**
 * What a line rings and what on it stays quiet.
 *
 * `all` is every in-service device, `rings` the ones a call reaches and
 * `quiet` the rest -- the same objects, so `rings.includes(row)` answers
 * for one device. For the app's configuration, which tells a handset its
 * line does not ring it, and for the doctor, which says the same to whoever
 * is holding the handset that stopped ringing.
 */
export function ringPlan(tenantId, number) {
  const all = devicesOnLine(tenantId, number);
  const rings = ringable(all);
  return { all, rings, quiet: all.filter((d) => !rings.includes(d)) };
}

const KIND_WORDS = {
  desk_phone: 'desk phone',
  softphone: 'softphone',
  ata: 'adapter',
  fax_ata: 'fax adapter',
  paging: 'paging unit',
  conference: 'conference phone',
};

/** `the desk phone "Front desk"`, `the app "Dana's iPhone"`. */
export function describeDevice(d) {
  const label = d.label ? `"${d.label}"` : d.sip_username;
  return d.kind === 'mobile' ? `the app ${label}` : `the ${KIND_WORDS[d.kind] ?? 'phone'} ${label}`;
}

/** The devices as a list in a sentence: `a, b and c`; `nothing` for none. */
export function describeDevices(rows) {
  const names = rows.map(describeDevice);
  if (names.length === 0) return 'nothing';
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
