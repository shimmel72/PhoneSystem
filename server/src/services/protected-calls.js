import { db } from '../db/index.js';
import { EMERGENCY_ENDPOINT, isCompanion } from '../lib/emergency-route.js';
import { holderOf } from '../lib/numbering.js';

/**
 * Which live calls nobody may end from the portal: a call to 911, 933, 988 or
 * 711, and the dispatcher ringing back a phone that has just called 911.
 *
 * The switch's channel list does not say so once such a call has been
 * transferred or parked: the phone that dialled is gone, and what is left is
 * the carrier's leg, under the name of the trunk every other call uses. So
 * the driver keeps what the switch said when each leg was dialled or arrived
 * (AmiDriver.legs), and a call is judged as a whole: every channel that began
 * with the same one, or is in the same conversation, is one call, and what is
 * true of any leg of it holds for all of them.
 *
 * Where that is not enough to say, the answer is that it may be one. That is
 * kept narrow on purpose, to calls an emergency call could really look like,
 * because an ordinary call has to stay possible to end.
 */

/**
 * How long after a 911 call a call from outside may be the dispatcher ringing
 * back. Counted from the end of the 911 call where the call record says when
 * that was, and from its start until then.
 */
export const CALL_BACK_MINUTES = 60;

const WHY = {
  emergency:
    'This is a call to 911, 933, 988 or 711, so it cannot be ended from here. It ends when the people on it hang up.',
  callback:
    'This may be the 911 dispatcher calling back, so it cannot be ended from here. It ends when the people on it hang up.',
  unknown:
    'The portal cannot tell whether this is an emergency call, so it cannot be ended from here. It ends when the people on it hang up.',
};

const digits = (value) => String(value ?? '').replace(/\D/g, '');

/** Whether a number given to a carrier is one of the four, in any form it goes out as. */
export function isEmergencyNumber(number) {
  const said = String(number ?? '').trim();
  if (/^(?:\+?1?|9)(?:911|933|988|711)$/.test(said)) return true;
  // What 988 and 711 are sent as where the platform sends a full number.
  return [process.env.DIAL_988_AS, process.env.DIAL_711_AS].some((as) => digits(as).length >= 3 && digits(as) === digits(said));
}

/** Whether a dial string (`911@trunk-4`, `PJSIP/911@trunk-4`) goes to one of them. */
export const dialsEmergency = (target) => {
  const [, number] = /^(?:[A-Za-z0-9]+\/)?([^@/]+)@/.exec(String(target ?? '').trim()) ?? [];
  return isEmergencyNumber(number);
};

/** The endpoint in a channel's name: `PJSIP/trunk-4-0000001a` is trunk-4's. */
export const endpointOf = (channel) => /^PJSIP\/(.+)-[^-]+$/.exec(String(channel ?? ''))?.[1] ?? '';

/** What a Dial() is ringing, one entry for each. */
const ringing = (leg) => (/^Dial$/i.test(leg.application ?? '') ? String(leg.data ?? '').split(',')[0].split('&') : []);

/** The entries every account has for the four, as somebody dials them (renderEmergency, renderAlwaysConnected). */
const ENTRY = /^(?:(?:\+1?)?(911|933|988|711)|9(911))$/;

/** Whether a channel is running one of them. */
function onEmergencyEntry(leg) {
  // The location table, the on-site alert and the carrier's leg.
  if (/^e911-/.test(leg.context ?? '')) return true;
  const tenantId = /^tenant-(\d+)$/.exec(leg.context ?? '')?.[1];
  const [, plain, prefixed] = ENTRY.exec(leg.exten ?? '') ?? [];
  const number = plain ?? prefixed;
  if (!tenantId || !number) return false;
  if (number === '911' || number === '933') return true;
  // An account that has had a line or a group on 988 or 711 since before they
  // were taken still gets its own callers there (renderAlwaysConnected). What
  // the call dials says which it is.
  return !holderOf(tenantId, number) || Number(leg.priority) >= 1000;
}

const isDevice = (endpoint) => Boolean(db.prepare('SELECT 1 FROM devices WHERE sip_username = ?').get(endpoint));

/** A leg to or from outside: on the switch, and not one of the portal's own phones. */
const fromOutside = (leg) => {
  const endpoint = endpointOf(leg.channel);
  return Boolean(endpoint) && !isDevice(endpoint);
};

/**
 * The 911 calls of the last day, with when each was placed and when it was
 * last known to be up, in milliseconds. A 933 test is not one: nobody rings
 * back about it.
 */
function lately911() {
  return db
    .prepare(
      `SELECT c.tenant_id, c.endpoint, c.device_id, c.callback_number, unixepoch(c.at) * 1000 AS placed,
              max(unixepoch(c.at), coalesce((
                SELECT max(unixepoch(r.calldate) + r.duration) FROM cdrs r
                 WHERE c.uniqueid != '' AND r.tenant_id = c.tenant_id AND r.uniqueid = c.uniqueid
                   AND r.calldate >= datetime(c.at, '-1 day')), 0)) * 1000 AS last
         FROM emergency_calls c
        WHERE c.kind != '933' AND c.at >= datetime('now', '-1 day')`,
    )
    .all();
}

/** Whether a call that began then began while a dispatcher might be ringing back about this one. */
const inTime = (emergency, began) => began >= emergency.placed - 10_000 && began <= emergency.last + CALL_BACK_MINUTES * 60_000;

/** Whether anybody on this account has just called 911. */
export const justCalled911 = (tenantId, now = Date.now()) =>
  lately911().some((call) => call.tenant_id === Number(tenantId) && inTime(call, now));

/** The phone that called 911 and the others on its line, which its number rings too. */
function phonesOf(call) {
  const same = db
    .prepare(
      `SELECT d.sip_username FROM devices d, devices c
        WHERE c.id = ? AND d.tenant_id = c.tenant_id
          AND (d.id = c.id OR d.extension_id IN (c.extension_id, c.hotdesk_extension_id)
               OR d.hotdesk_extension_id IN (c.extension_id, c.hotdesk_extension_id))`,
    )
    .all(call.device_id);
  return new Set([call.endpoint, ...same.map((d) => d.sip_username)]);
}

/** Whether this call from outside may be the dispatcher: to that phone, to the number they were given, or nobody can say. */
function mayBeCallBack(call, known, recent, now) {
  // A leg nobody heard begin came in unless the switch says it was dialled.
  const arrived = call.filter((leg) => fromOutside(leg)
    && (known.has(leg.uniqueid) ? known.get(leg.uniqueid).arrived !== undefined : leg.application !== 'AppDial'));
  if (!arrived.length) return false;
  const accounts = new Set(call.map((leg) => leg.tenant_id).filter(Boolean));
  return recent().some((emergency) => {
    if (accounts.size && !accounts.has(emergency.tenant_id)) return false;
    const onPhone = call.some((leg) => emergency.phones.has(endpointOf(leg.channel)));
    const given = digits(emergency.callback_number).slice(-10);
    return arrived.some((leg) => {
      // A call that was already up when 911 was dialled is not about it.
      if (!inTime(emergency, now - (Number(leg.duration) || 0) * 1000)) return false;
      const heard = known.get(leg.uniqueid);
      // That phone may have rung for it and be gone: transferred, parked, or
      // picked up by a colleague.
      if (onPhone || heard?.missed || [...(heard?.phones ?? [])].some((phone) => emergency.phones.has(phone))) return true;
      const rang = digits(heard?.arrived).slice(-10);
      return rang.length < 10 || given.length < 10 || rang === given;
    });
  });
}

/**
 * Whether a leg to a carrier was dialled before the portal was listening, and
 * nothing left in the call says what number it was dialled at. The channel
 * that began a call was not dialled by anybody, and its id is the call's.
 */
const unexplained = (leg, call, known) =>
  fromOutside(leg) && !known.has(leg.uniqueid) && leg.linkedid && leg.linkedid !== leg.uniqueid
  && !call.some((other) => ringing(other).some((target) => target.split('@').at(-1).replace(/^[A-Za-z0-9]+\//, '') === endpointOf(leg.channel)));

/** Every channel in the list, sorted into calls. */
function callsOf(legs) {
  const calls = new Map();
  for (const leg of legs) {
    const keys = [`began ${leg.linkedid || leg.uniqueid}`, ...(leg.bridge ? [`with ${leg.bridge}`] : [])];
    const call = new Set([leg]);
    const joined = new Set(keys.map((k) => calls.get(k)).filter(Boolean));
    for (const other of joined) for (const l of other.legs) call.add(l);
    const all = { legs: call, keys: new Set([...keys, ...[...joined].flatMap((c) => [...c.keys])]) };
    for (const key of all.keys) calls.set(key, all);
  }
  return [...new Set(calls.values())].map((c) => [...c.legs]);
}

/**
 * Why each of these channels may not be ended from the portal, by unique id.
 * One that may be is not in the answer.
 *
 * `legs` is every channel on the switch, whichever account it belongs to: the
 * carrier's leg often belongs to none. `known` is what was heard as each leg
 * began: { emergency } for one that was dialled, { arrived } with the number
 * it rang for one that came in, with the `phones` its call has rung or been
 * on since and `missed` where there may have been others.
 */
export function protectedCalls(legs, known = new Map(), now = Date.now()) {
  let list = null;
  const recent = () => (list ??= lately911().map((call) => ({ ...call, phones: phonesOf(call) })));
  const why = new Map();
  for (const call of callsOf(legs)) {
    const emergency = call.some((leg) =>
      known.get(leg.uniqueid)?.emergency
      || endpointOf(leg.channel) === EMERGENCY_ENDPOINT || isCompanion(endpointOf(leg.channel))
      || ringing(leg).some(dialsEmergency)
      || onEmergencyEntry(leg));
    const reason = emergency
      ? WHY.emergency
      : mayBeCallBack(call, known, recent, now)
        ? WHY.callback
        : call.some((leg) => unexplained(leg, call, known))
          ? WHY.unknown
          : null;
    if (reason) for (const leg of call) why.set(leg.uniqueid, reason);
  }
  return why;
}

/**
 * The accounts' phones on each call that is not only ringing, by the unique id
 * of every channel in it. A phone still being rung is not on the call yet: it
 * may be one of several, and the caller is not its owner's to cut off.
 */
function phonesOnCalls(legs) {
  const on = new Map();
  for (const call of callsOf(legs)) {
    const phones = call.filter((leg) => endpointOf(leg.channel) && isDevice(endpointOf(leg.channel)));
    const said = phones.some((leg) => ['Ringing', 'Down'].includes(leg.state)) ? [] : phones.map((leg) => leg.channel);
    for (const leg of call) on.set(leg.uniqueid, said);
  }
  return on;
}

/**
 * The same rows, each with `end_refused`: why nobody may end it from the
 * portal, or null; and `phones`: the channels of the accounts' phones that are
 * on the same call, for judging whose call it is (none while any is ringing).
 */
export function withEndRefused(rows, legs, known) {
  let why;
  let on;
  try {
    why = protectedCalls(legs, known);
    on = phonesOnCalls(legs);
  } catch (err) {
    // Not knowing is not a reason to hang up on somebody.
    console.error(`[protected-calls] could not tell which calls are emergency calls: ${String(err?.message ?? err)}`);
    why = new Map(rows.map((r) => [r.uniqueid, WHY.unknown]));
    on = new Map();
  }
  return rows.map((r) => ({ ...r, end_refused: why.get(r.uniqueid) ?? null, phones: on.get(r.uniqueid) ?? [] }));
}
