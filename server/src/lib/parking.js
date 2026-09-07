import { db } from '../db/index.js';
import { assertParkRangeFree } from './numbering.js';

/**
 * The park orbit: somewhere to put a call down, and a light that says so.
 *
 * Parking is two features wearing one name, and a deployment that has the
 * first without the second is the one people complain about. Putting a call
 * down is the easy half -- transfer it to 70, Asterisk answers with a slot
 * number. The half that makes it usable is everybody else's phone showing
 * that 71 is holding somebody, because otherwise parking a call means
 * shouting a number across an office and hoping.
 *
 * The lamp is a BLF key subscribed to the slot. Asterisk publishes the state
 * as a hint -- `park:71@tenant-3` -- which res_parking registers per slot,
 * and this module is where the two ends meet: the orbit an account has, and
 * the lines of vendor configuration that put it on a desk phone.
 */

/**
 * What an account gets if nobody says otherwise.
 *
 * 70 to park and 71-78 to collect is the range every PBX in this business has
 * used for thirty years, which matters more than it sounds: an installer who
 * has done this before will transfer a call to 70 without reading anything,
 * and a phone system where that does not work looks broken rather than
 * different.
 *
 * Eight slots because each one becomes a key on a desk phone, and a desk
 * phone has between eight and sixteen. A forty-slot orbit is forty keys that
 * do not exist on the hardware, and the calls parked past the eighth are
 * invisible to everybody.
 *
 * Three minutes before it comes back, rather than the two Asterisk defaults
 * to: two minutes is not long enough to walk to another floor and find the
 * person the call is for.
 */
export const DEFAULT_ORBIT = Object.freeze({
  name: 'Parking',
  park_ext: '70',
  start_slot: 71,
  slots: 8,
  timeout: 180,
  return_type: 'origin',
  return_id: null,
  music_class: 'default',
});

/** The slot numbers of an orbit, in order. */
export const orbitSlots = (lot) =>
  Array.from({ length: lot.slots }, (_, i) => String(lot.start_slot + i));

/** Every orbit an account has, oldest first. */
export const orbitsFor = (tenantId) =>
  db.prepare('SELECT * FROM park_groups WHERE tenant_id = ? ORDER BY id').all(Number(tenantId));

/**
 * The orbit a handset is given keys for.
 *
 * The first, when an account has several. Most have one; an account that has
 * built a second knows more about its own floor plan than this does, and
 * whichever it wanted on the phones it can say by editing its own copy of the
 * template. Guessing between them would put half a building's keys on the
 * wrong lot, silently.
 */
export const orbitForPhones = (tenantId) => orbitsFor(tenantId)[0] ?? null;

/**
 * Creates the default orbit for an account that has none.
 *
 * Refused rather than forced when the numbers are taken. An account already
 * using 71 as somebody's extension would otherwise end up with a slot
 * shadowing a desk: the call parks in 71, and the person who dials 71 to
 * collect it rings that desk instead. `assertParkRangeFree` is the same check
 * the Park group form runs, so the answer here and the answer somebody gets
 * on screen cannot differ.
 *
 * Returns what happened, because both outcomes are worth saying out loud:
 * a created orbit changes what an account can dial, and a skipped one is an
 * account where parking is not going to work until somebody picks a free
 * range.
 */
export function createDefaultOrbit(tenantId) {
  const id = Number(tenantId);
  // The offer is spent here rather than only in the sweep below, so an
  // account created today and stripped of its orbit this afternoon does not
  // find it back tomorrow morning.
  db.prepare('INSERT OR IGNORE INTO park_orbit_starters (tenant_id) VALUES (?)').run(id);
  if (orbitsFor(id).length) return { created: false, reason: 'already has one' };

  try {
    assertParkRangeFree(id, DEFAULT_ORBIT);
  } catch (err) {
    return { created: false, reason: err.message };
  }

  const info = db
    .prepare(
      `INSERT INTO park_groups (tenant_id, name, park_ext, start_slot, slots, timeout,
                                return_type, return_id, music_class)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      DEFAULT_ORBIT.name,
      DEFAULT_ORBIT.park_ext,
      DEFAULT_ORBIT.start_slot,
      DEFAULT_ORBIT.slots,
      DEFAULT_ORBIT.timeout,
      DEFAULT_ORBIT.return_type,
      DEFAULT_ORBIT.return_id,
      DEFAULT_ORBIT.music_class,
    );

  return { created: true, lot: db.prepare('SELECT * FROM park_groups WHERE id = ?').get(info.lastInsertRowid) };
}

/**
 * Gives every existing account an orbit, once.
 *
 * Once is the whole design, and it is the lesson the starter phone templates
 * taught: an account that deletes the orbit has decided something, and a
 * platform that puts it back on the next restart is arguing with its
 * operator. So the offer is recorded whether or not it resulted in a row, and
 * an account is never offered twice.
 *
 * An account whose numbering leaves no room is reported rather than retried.
 * There is nothing this can do about 71 being somebody's desk, and saying so
 * once is more use than trying again every morning.
 */
export function offerDefaultOrbits() {
  const offered = new Set(
    db.prepare('SELECT tenant_id FROM park_orbit_starters').all().map((r) => r.tenant_id),
  );
  const tenants = db.prepare(`SELECT id, name FROM tenants WHERE status != 'cancelled' ORDER BY id`).all();

  const made = [];
  const skipped = [];

  db.transaction(() => {
    for (const t of tenants) {
      if (offered.has(t.id)) continue;
      const result = createDefaultOrbit(t.id);
      if (result.created) made.push(t.name);
      else if (result.reason !== 'already has one') skipped.push(`${t.name} (${result.reason})`);
    }
  })();

  if (made.length) {
    console.log(
      `[db] created a park orbit (${DEFAULT_ORBIT.park_ext}, slots ${DEFAULT_ORBIT.start_slot}-` +
        `${DEFAULT_ORBIT.start_slot + DEFAULT_ORBIT.slots - 1}) for ${made.length} account(s): ${made.join(', ')}`,
    );
  }
  for (const s of skipped) {
    console.log(`[db] no park orbit for ${s} -- add one on a free range under Routing > Park groups`);
  }
  return { made, skipped };
}

/**
 * Every slot of every orbit an account has, and what is in it.
 *
 * The whole grid, not just the occupied slots. A list of parked calls answers
 * "is anybody waiting"; it does not answer "where can I put this one", and it
 * cannot show that an orbit exists at all when it happens to be empty. The
 * slots come from the database and the occupancy from the switch, so a switch
 * that answers nothing shows an orbit standing empty rather than no orbit.
 */
export function orbitView(tenantIds, parked = []) {
  const byTenant = new Map();
  for (const p of parked) {
    if (!byTenant.has(p.lot)) byTenant.set(p.lot, new Map());
    byTenant.get(p.lot).set(String(p.slot), p);
  }

  const ids = tenantIds?.length ? tenantIds.map(Number) : null;
  const lots = ids
    ? db
        .prepare(
          `SELECT p.*, t.name AS tenant_name FROM park_groups p
             JOIN tenants t ON t.id = p.tenant_id
            WHERE p.tenant_id IN (${ids.map(() => '?').join(',')})
            ORDER BY p.tenant_id, p.id`,
        )
        .all(...ids)
    : db
        .prepare(
          `SELECT p.*, t.name AS tenant_name FROM park_groups p
             JOIN tenants t ON t.id = p.tenant_id
            WHERE t.status != 'cancelled' ORDER BY p.tenant_id, p.id`,
        )
        .all();

  /**
   * The account's own extensions, for naming a colleague sitting in a slot.
   *
   * Asterisk reports the parkee as ParkeeCallerIDNum and ParkeeCallerIDName,
   * and the name half is empty far more often than not -- a carrier sends a
   * number and leaves CNAM to whoever pays for it, and an internal caller
   * arrives with whatever the handset put in its From header, which for a desk
   * phone is frequently just the extension again. So a wall of park slots
   * reads as bare digits, and the one thing parking exists for -- somebody
   * else seeing who is waiting and picking them up -- does not work.
   *
   * This names the ones it can: a number that is an extension on this account
   * is a colleague, and the account already knows what that person is called.
   * It is the same directory the app's own key wall is built from, so a
   * parked colleague is labelled the same way in both places.
   *
   * Deliberately only where the switch said nothing. Its answer is the
   * authoritative one and may carry a real CNAM; overriding that with a local
   * guess would replace a fact with an inference.
   */
  const named = new Map();
  /**
   * Every identity that belongs to the account, extensions and DIDs alike.
   *
   * Needed as well as the names because of the outbound case below: the number
   * on a parked outbound leg is the DID we presented, and a DID is not an
   * extension -- so a set built from `extensions` alone does not recognise our
   * own number and the rule that depends on recognising it does nothing.
   */
  const ours = new Map();
  for (const lot of lots) {
    if (named.has(lot.tenant_id)) continue;
    const rows = db
      .prepare('SELECT number, display_name FROM extensions WHERE tenant_id = ?')
      .all(lot.tenant_id);
    named.set(lot.tenant_id, new Map(rows.map((r) => [String(r.number), r.display_name || ''])));

    const dids = db
      .prepare(`SELECT e164 FROM dids WHERE tenant_id = ? AND status = 'active'`)
      .all(lot.tenant_id);
    ours.set(
      lot.tenant_id,
      new Set([
        ...rows.map((r) => String(r.number)),
        ...dids.flatMap((d) => {
          const e164 = String(d.e164);
          // Both forms: a switch reports a caller id however the channel
          // driver spelled it, and +1 555... and 555... are the same number.
          return [e164, e164.replace(/^\+?1?/, '')];
        }),
      ]),
    );
  }

  const label = (tenantId, call) => {
    if (!call) return call;
    const directory = named.get(tenantId);

    let number = String(call.caller || '').trim();
    let name = String(call.caller_name || '').trim();

    /*
     * The other identity on the channel, when the caller id is not the person
     * in the slot.
     *
     * A channel's caller id is who is on it; its connected line is who it is
     * talking to. Which of those is the parked party depends on how the call
     * arrived, and getting it wrong is not subtle:
     *
     *   Inbound. The trunk channel is parked, its caller id is the customer.
     *   Right, and the usual case.
     *
     *   Outbound. The channel we dialled out on is parked. Its caller id is
     *   the number *we* presented, so the slot ends up labelled with the
     *   account's own DID -- the same four digits on every slot, which is
     *   indistinguishable from the feature not working. The person on hold is
     *   the connected line.
     *
     * Told apart by asking whether each side is an identity of this account --
     * an extension or a DID it holds. Our number on the caller id and a
     * stranger on the connected line is the outbound leg, and the stranger is
     * the person waiting. Both sides ours is a colleague genuinely parked, and
     * the caller id is exactly who to name. Neither ours cannot arise, and a
     * stranger on the caller id is the ordinary inbound call, left alone --
     * which is what stops the slot being labelled with whoever parked it.
     */
    const mine = ours.get(tenantId);
    const connected = String(call.connected || '').trim();
    if (connected && connected !== number && !mine?.has(connected)) {
      if (!number || mine?.has(number)) {
        number = connected;
        name = String(call.connected_name || '').trim();
      }
    }

    // Only where the switch said nothing. Its answer may carry a real CNAM,
    // and replacing that with a local lookup swaps a fact for an inference.
    if (!name) name = directory?.get(number) || '';

    return number === call.caller && name === call.caller_name
      ? call
      : { ...call, caller: number, caller_name: name };
  };

  return lots.map((lot) => {
    const name = `t${lot.tenant_id}-park-${lot.id}`;
    const held = byTenant.get(name) ?? new Map();
    return {
      id: lot.id,
      tenant_id: lot.tenant_id,
      tenant_name: lot.tenant_name,
      name: lot.name,
      park_ext: String(lot.park_ext),
      timeout: lot.timeout,
      lot: name,
      slots: orbitSlots(lot).map((slot) => ({
        slot,
        call: label(lot.tenant_id, held.get(slot) ?? null),
      })),
    };
  });
}

// ------------------------------------------------------------ the phones ---

/**
 * Which line key the park keys start on.
 *
 * Never 1. On every phone this platform provisions, line key 1 is the
 * registered account -- the key you press to get a dial tone -- and a park
 * key written over it takes the phone's own line away. The default leaves it
 * alone and starts at 2.
 *
 * Settable because a fleet with a second account, a shared line or a page key
 * already on 2 needs the block to start further along, and moving it is one
 * value rather than a hand-edited template per model.
 */
export const parkKeyStart = () => {
  const n = Number(process.env.PARK_KEY_START || 2);
  return Number.isInteger(n) && n >= 1 ? n : 2;
};

/**
 * Yealink line keys watching an orbit.
 *
 * Type 16 is BLF, and BLF is the right type rather than 10 (Call Park): 10
 * parks a call and does nothing else, while BLF subscribes to the slot -- so
 * the key lights when somebody is parked there and pressing it collects them.
 * A wall of unlit keys that cannot be watched is not monitoring.
 *
 * `line` is the account index on the phone, not the slot: the subscription
 * goes out over account 1's registration, which is the only one this platform
 * provisions.
 */
export function parkKeysYealink(lot, { start = parkKeyStart() } = {}) {
  if (!lot) return '';
  return orbitSlots(lot)
    .map((slot, i) => {
      const key = start + i;
      return [
        `linekey.${key}.type = 16`,
        `linekey.${key}.line = 1`,
        `linekey.${key}.value = ${slot}`,
        `linekey.${key}.label = Park ${slot}`,
      ].join('\n');
    })
    .join('\n');
}

/**
 * Polycom's attendant list, watching an orbit.
 *
 * `type="automata"` is the one that matters and the one nobody sets. A normal
 * BLF key on a VVX watches an extension and dials it; automata tells the
 * phone the thing it is watching is a park orbit, so pressing it during a
 * call parks that call rather than putting it on hold and dialling 71 -- and
 * pressing it when it is lit collects. Without it the key still lights, and
 * the one-touch park somebody expects does not happen.
 */
export function parkKeysPolycom(lot, { server = '' } = {}) {
  if (!lot) return '';
  return orbitSlots(lot)
    .map((slot, i) => {
      const n = i + 1;
      const address = server ? `sip:${slot}@${server}` : slot;
      return [
        `    attendant.resourceList.${n}.address="${address}"`,
        `    attendant.resourceList.${n}.label="Park ${slot}"`,
        `    attendant.resourceList.${n}.type="automata"`,
      ].join('\n');
    })
    .join('\n');
}
