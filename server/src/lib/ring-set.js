import { db, hasColumn } from '../db/index.js';

/**
 * Which of a line's devices ring when the line is called.
 *
 * All of them -- the desk phone, a softphone, the mobile app -- with one
 * exception: an app whose own Do Not Disturb is on. A person with a desk
 * phone and the app on one line gets both at once, which is what they asked
 * for; and when they do not want the phone in their pocket ringing, the
 * app's Do Not Disturb (the moon on every screen of it) silences that phone
 * and nothing else. The desk phone goes on ringing.
 *
 * Do Not Disturb on the line itself -- extensions.dnd, set on the portal's
 * Extensions page -- is a different thing and is untouched: it sends every
 * call to the mailbox before anything rings. The app used to write that one,
 * which silenced the desk phone too; it now writes its own device row.
 *
 * This replaces a "Call controller" switch that rang the app *instead of*
 * the desk phone, or the desk phone instead of the app. It left the app
 * silent whenever the switch was off beside a desk phone -- which, after a
 * reinstall or a new sign-in, it always was -- and a phone that does not
 * ring for a reason nobody can see is the failure this platform keeps having
 * to explain. The column is kept so an older app setting it does no harm,
 * and nothing reads it.
 *
 * Applied to what *rings* and nowhere else. A page is an announcement into
 * a room and goes to every handset; the wrap-up match, the hint and the
 * outbound leg of a click-to-call want the whole list too. Every path that
 * rings a line -- its own block, a ring group, a queue (the ast_queue_members
 * view says the same thing in SQL) and the wake that runs ahead of all three
 * -- reads ringable(), so that "what rings" has one answer. The app's own
 * configuration and the push doctor read ringPlan().
 *
 * In its own module, away from the dialplan generator, because the two
 * readers that are not the generator -- lib/mobile.js and the doctor -- must
 * not have to import seven thousand lines of Asterisk to ask one question.
 */

/**
 * `d.dnd`, or a zero standing in for it on a database that does not have the
 * column yet.
 *
 * The sync runs from the checkout, so a git pull hands it this generator the
 * next minute; the portal's own process, which is what migrates the database,
 * keeps running the old code until somebody restarts it. Between the two the
 * column does not exist, and a query that names it would fail every minute --
 * silently, as far as anybody watching phones is concerned: the dialplan
 * simply stops being updated. Until the restart every app rings, which is
 * what every app does until somebody turns Do Not Disturb on.
 *
 * Asked once per process. The sync is a oneshot, and the portal migrates
 * before it renders anything.
 */
let dndColumn;
export function deviceDnd() {
  if (dndColumn === undefined) dndColumn = hasColumn('devices', 'dnd') ? 'd.dnd' : '0 AS dnd';
  return dndColumn;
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
  return `d.label, d.sip_username, d.kind, d.last_seen_at, ${deviceDnd()}, ${PUSH_STANDING}`;
}

/**
 * The devices.kind of a test phone: the made-up phone the Test phones page
 * plugs in (services/test-phones.js).
 *
 * It has a line, an account on the switch and a file like any other, and it is
 * nobody's phone. So it rings when its own line is called, and is left out of
 * everything that counts phones, sells them, sends them to a maker's cloud,
 * asks where they stand for 911, or rings them as one of a group: a caller to
 * the sales queue must not wait on a phone that is not there.
 */
export const TEST_PHONE = 'test_phone';
export const isTestPhone = (d) => d.kind === TEST_PHONE;

/** A line's devices without the test phones. */
export const realDevices = (rows) => rows.filter((d) => !isTestPhone(d));

/** An app whose own Do Not Disturb is on: it does not ring, and is not woken. */
export function silenced(d) {
  return d.kind === 'mobile' && Number(d.dnd) === 1;
}

/**
 * The devices that ring, out of a line's in-service devices: every one but
 * an app on Do Not Disturb.
 *
 * `rows` carry kind and dnd (see ringColumns), already narrowed to the
 * devices that are in service at all. The rows returned are the same
 * objects, so a caller can ask which of its rows made the cut.
 */
export function ringable(rows) {
  return rows.filter((d) => !silenced(d));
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
         JOIN extensions e ON (d.extension_id = e.id OR d.hotdesk_extension_id = e.id)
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
  webrtc: 'browser phone',
  ata: 'adapter',
  fax_ata: 'fax adapter',
  paging: 'paging unit',
  conference: 'conference phone',
  test_phone: 'test phone',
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
