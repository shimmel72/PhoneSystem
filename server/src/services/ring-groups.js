import { db } from '../db/index.js';
import { numberedMailbox, ensureNumberedBox, renumberNumberedBox } from './numbered-mailbox.js';
import { storedJson } from '../lib/config-safe.js';

/**
 * What a ring group owns beyond its list of members.
 *
 * ---------------------------------------------------------------------------
 * The mailbox rule
 * ---------------------------------------------------------------------------
 *
 * A ring group's greetings live in the mailbox that holds the group's number.
 * Not "a mailbox somebody picked" and not "the first member's": the one
 * numbered 600 for group 600. That is what lets a greeting be changed from any
 * phone without a laptop -- *98 from a handset on the account, or ring the
 * group from anywhere and press `*` at its announcement or its voicemail
 * greeting; give mailbox 600 and its PIN, press 0, record -- because
 * app_voicemail's own menu writes into that mailbox's folder and the dialplan
 * reads the same folder at call time.
 *
 * Every greeting the group plays is one of that mailbox's slots:
 *
 *   greet.wav     the *name* recording. Played to callers the moment they
 *                 reach the group, before anything rings. "Thank you for
 *                 calling sales, one moment." Also what the menu plays behind
 *                 its options. From a handset: 0, then 3.
 *   unavail.wav   nobody picked up, leave a message. 0, then 1.
 *   busy.wav      everybody was busy, or the group was full. 0, then 2. A
 *                 different sentence from the one above, so it gets its own
 *                 slot -- and this is the one place in the platform that
 *                 plays it.
 *   temp.wav      overrides unavail while it is set. 0, then 4.
 *
 * The mailbox is created with the group and follows its number. A group that
 * predates the rule gets one at the next start (see migrate()).
 *
 * ---------------------------------------------------------------------------
 * What else is here
 * ---------------------------------------------------------------------------
 *
 * The agents as they are right now, read from the switch rather than from the
 * membership list; every call that reached the group, recorded from the
 * UserEvent the dialplan raises at hangup; and the figures a report is made
 * of, shaped like a queue's so the two read the same way.
 */

// ---------------------------------------------------------------- mailbox ---
//
// The rule and its machinery live in numbered-mailbox.js now, because an IVR
// menu follows the same one. These keep the group's names and the group's
// wording in its refusals.

export const groupMailbox = (group) => numberedMailbox(group);
export const ensureBoxForGroup = (group) => ensureNumberedBox(group, { what: 'ring group' });
export const renumberGroupBox = (group, newNumber) =>
  renumberNumberedBox(group, newNumber, { what: 'ring group' });

// ----------------------------------------------------------------- agents ---

/**
 * Reads one key from Asterisk's own database, over AMI.
 *
 * Sign-outs and wrap-ups live there rather than in this database, on purpose:
 * a sign-out that a config sync undid would be worse than no sign-out. So the
 * only way to say "Dana is signed out" is to ask the switch.
 *
 * A missing key is an Error response, not a rejection -- see AmiClient --
 * and it means "not set", which for both families is the ordinary state.
 * Anything else that goes wrong reads as unknown rather than as "signed in":
 * the screen says it could not ask, which is a different sentence.
 */
async function dbGet(driver, family, key) {
  if (!driver?.client?.connected) return { ok: false, value: null };
  try {
    const res = await driver.client.action({ Action: 'DBGet', Family: family, Key: key }, { timeout: 2000 });
    if (!/success/i.test(String(res.Response ?? ''))) return { ok: true, value: null };
    const row = (res.rows ?? []).find((r) => r.Event === 'DBGetResponse');
    return { ok: true, value: row?.Val ?? null };
  } catch {
    return { ok: false, value: null };
  }
}

/**
 * The people in the group, as they are right now.
 *
 * Membership is what somebody configured. Whether each of them can actually
 * take a call is four separate questions, answered from four places, and a
 * screen that shows the list alone shows the one thing that is never the
 * problem:
 *
 *   active        the person's login is active and the line is. A member
 *                 whose account was disabled is still in the JSON and will
 *                 never ring -- the dialplan skips them -- so the list has to
 *                 say so or the group looks bigger than it is.
 *   registered    a handset on the line is registered with the switch, and
 *                 whether it is currently answering qualify.
 *   on_call       a channel is up on one of their handsets.
 *   signed_out    they pressed the code and took themselves out.
 *   resting_until they answered a moment ago and wrap-up has them for a few
 *                 more seconds.
 *
 * `live` says whether the switch could be asked at all. Without it the last
 * three are null, and null is shown as "unknown" rather than as a green tick.
 */
export async function agentsOf(group, { driver = null } = {}) {
  const numbers = safeJson(group.members).map(String);
  if (!numbers.length) return { live: Boolean(driver?.client?.connected), agents: [] };

  const rows = db
    .prepare(
      `SELECT e.id, e.number, e.display_name, e.status AS extension_status, e.user_id,
              u.name AS user_name, u.status AS user_status
         FROM extensions e
         LEFT JOIN users u ON u.id = e.user_id
        WHERE e.tenant_id = ? AND e.number IN (${numbers.map(() => '?').join(',')})`,
    )
    .all(group.tenant_id, ...numbers);
  const byNumber = new Map(rows.map((r) => [String(r.number), r]));
  const devicesFor = db.prepare(
    `SELECT sip_username FROM devices WHERE extension_id = ? AND status = 'active' AND kind != 'test_phone'`,
  );

  const contacts = driver?.contacts instanceof Map ? driver.contacts : null;
  const channels = driver?.live instanceof Map ? [...driver.live.values()] : null;
  const live = Boolean(driver?.client?.connected);
  const now = Math.floor(Date.now() / 1000);

  const agents = [];
  for (const number of numbers) {
    const e = byNumber.get(number);
    if (!e) {
      // In the list and not on the account: deleted since, or a typo. The
      // dialplan dials an endpoint that does not exist, which fails silently.
      agents.push({ number, display_name: null, missing: true, active: false });
      continue;
    }
    const sips = devicesFor.all(e.id).map((d) => d.sip_username);
    const seen = contacts ? sips.map((s) => contacts.get(s)).filter(Boolean) : [];
    const onCall = channels
      ? channels.some((ch) => sips.some((s) => String(ch.channel ?? '').startsWith(`PJSIP/${s}-`)))
      : null;

    const [out, rest] = live
      ? await Promise.all([
          dbGet(driver, `hunt/${group.tenant_id}/${group.number}`, number),
          dbGet(driver, `wrapup/${group.tenant_id}/${group.number}`, number),
        ])
      : [{ ok: false, value: null }, { ok: false, value: null }];
    const restingUntil = Number(rest.value);

    agents.push({
      number,
      extension_id: e.id,
      display_name: e.display_name,
      user_name: e.user_name,
      user_id: e.user_id,
      // A line nobody holds -- a lobby phone -- is active on its own account.
      active: e.extension_status === 'active' && (e.user_id === null || e.user_status === 'active'),
      devices: sips.length,
      registered: contacts ? seen.length > 0 : null,
      reachable: contacts ? seen.some((c) => c.reachable) : null,
      on_call: onCall,
      signed_out: out.ok ? out.value === 'out' : null,
      resting_until: rest.ok && Number.isFinite(restingUntil) && restingUntil > now
        ? new Date(restingUntil * 1000).toISOString()
        : null,
    });
  }
  return { live, agents };
}

// ------------------------------------------------------------ call records ---

// `declined`: a member refused the call, which sends it to the fallback at
// once (renderDeclined in services/asterisk.js).
const OUTCOMES = new Set(['answered', 'abandoned', 'unanswered', 'busy', 'full', 'nobody', 'menu', 'declined']);

/**
 * One call that reached a group, from the UserEvent raised at its hangup.
 *
 * The fields are what the hangup handler in the dialplan carries -- see
 * renderRingGroupDone. The agent arrives as the channel that answered
 * (`PJSIP/acme-1001-0000002a`) and is resolved back to a line here, because
 * the switch does not know what an extension is and the report does.
 */
export function recordGroupCall(e) {
  const tenantId = Number(e.RGTenant) || null;
  const groupId = Number(e.RGGroup) || null;
  if (!tenantId || !groupId) return null;
  const group = db
    .prepare('SELECT id, tenant_id FROM ring_groups WHERE id = ? AND tenant_id = ?')
    .get(groupId, tenantId);
  // A group deleted between the call and its hangup, or a stale dialplan:
  // nothing to file it against, and a foreign key would refuse anyway.
  if (!group) return null;

  const outcome = OUTCOMES.has(String(e.RGOutcome)) ? String(e.RGOutcome) : 'abandoned';
  const start = Number(e.RGStart);
  const enteredAt = Number.isFinite(start) && start > 0
    ? new Date(start * 1000).toISOString().replace('T', ' ').slice(0, 19)
    : new Date().toISOString().replace('T', ' ').slice(0, 19);

  // "PJSIP/acme-1001-0000002a" -> the device named acme-1001 -> its line.
  let extensionId = null;
  let agentNumber = '';
  const peer = /^PJSIP\/(.+)-[0-9a-f]{8}$/i.exec(String(e.RGAgent ?? ''))?.[1];
  if (peer) {
    const line = db
      .prepare(
        // A hot desk rings for two lines, its own and whoever is signed in;
        // the one in this group is the one that answered, the signed-in
        // person's when both are.
        `SELECT e.id, e.number FROM devices d
           JOIN extensions e ON (e.id = d.extension_id OR e.id = d.hotdesk_extension_id)
          WHERE d.sip_username = ? AND d.tenant_id = ?
          ORDER BY EXISTS (SELECT 1 FROM ring_groups g, json_each(g.members) j WHERE g.id = ? AND CAST(j.value AS TEXT) = e.number) DESC,
                   (e.id = d.hotdesk_extension_id) DESC
          LIMIT 1`,
      )
      .get(peer, tenantId, groupId);
    if (line) {
      extensionId = line.id;
      agentNumber = String(line.number);
    }
  }

  const info = db
    .prepare(
      `INSERT INTO ring_group_calls
         (tenant_id, ring_group_id, uniqueid, caller_num, caller_name, entered_at, outcome,
          wait_seconds, talk_seconds, extension_id, agent_number)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      tenantId,
      groupId,
      String(e.RGId ?? ''),
      String(e.RGCaller ?? ''),
      String(e.RGCallerName ?? ''),
      enteredAt,
      outcome,
      Math.max(0, Number(e.RGWait) || 0),
      Math.max(0, Number(e.RGTalk) || 0),
      extensionId,
      agentNumber,
    );
  return Number(info.lastInsertRowid);
}

// ------------------------------------------------------------------- stats ---

/**
 * How the group has been doing. The same figures as a queue's, so somebody
 * who reads both is not learning two vocabularies.
 *
 * "Gave up" is a caller who hung up before anybody answered -- during the
 * announcement, the ringing or the hold. "Overflowed" is everything the
 * group sent on to its fallback: nobody answered in time, everybody was
 * busy, it was full, or everybody was signed out. A caller who pressed a
 * menu key is neither, and is counted on its own.
 */
export function stats(groupId, { days = 7 } = {}) {
  const group = db.prepare('SELECT * FROM ring_groups WHERE id = ?').get(Number(groupId));
  if (!group) return null;

  const row = db
    .prepare(
      `SELECT count(*) AS offered,
              coalesce(sum(CASE WHEN outcome='answered'  THEN 1 ELSE 0 END),0) AS answered,
              coalesce(sum(CASE WHEN outcome='abandoned' THEN 1 ELSE 0 END),0) AS abandoned,
              coalesce(sum(CASE WHEN outcome='menu'      THEN 1 ELSE 0 END),0) AS menu,
              coalesce(sum(CASE WHEN outcome IN ('unanswered','busy','full','nobody','declined') THEN 1 ELSE 0 END),0) AS overflowed,
              coalesce(sum(CASE WHEN outcome='full' THEN 1 ELSE 0 END),0) AS full,
              coalesce(round(avg(CASE WHEN outcome='answered' THEN wait_seconds END),0),0) AS avg_wait,
              coalesce(max(wait_seconds),0) AS longest_wait,
              coalesce(round(avg(CASE WHEN outcome='answered' THEN talk_seconds END),0),0) AS avg_talk,
              coalesce(sum(talk_seconds),0) AS talk_seconds
         FROM ring_group_calls
        WHERE ring_group_id = ? AND entered_at >= datetime('now', ?)`,
    )
    .get(Number(groupId), `-${Number(days)} days`);

  return {
    ...row,
    days: Number(days),
    answer_rate_pct: row.offered ? Math.round((row.answered / row.offered) * 100) : null,
    abandon_rate_pct: row.offered ? Math.round((row.abandoned / row.offered) * 100) : null,
  };
}

/** Who is carrying the group. */
export function agentStats(groupId, { days = 7 } = {}) {
  return db
    .prepare(
      `SELECT c.extension_id, c.agent_number, e.display_name,
              count(*) AS answered,
              coalesce(round(avg(c.talk_seconds),0),0) AS avg_talk,
              coalesce(sum(c.talk_seconds),0) AS talk_seconds,
              coalesce(round(avg(c.wait_seconds),0),0) AS avg_wait
         FROM ring_group_calls c
         LEFT JOIN extensions e ON e.id = c.extension_id
        WHERE c.ring_group_id = ? AND c.outcome = 'answered'
          AND c.entered_at >= datetime('now', ?)
        GROUP BY c.extension_id, c.agent_number, e.display_name
        ORDER BY answered DESC`,
    )
    .all(Number(groupId), `-${Number(days)} days`);
}

/** Volume by hour of day, which is what a staffing decision is made on. */
export function hourlyVolume(groupId, { days = 7 } = {}) {
  return db
    .prepare(
      `SELECT cast(strftime('%H', entered_at) AS INTEGER) AS hour,
              count(*) AS offered,
              coalesce(sum(CASE WHEN outcome='abandoned' THEN 1 ELSE 0 END),0) AS abandoned,
              coalesce(round(avg(wait_seconds),0),0) AS avg_wait
         FROM ring_group_calls
        WHERE ring_group_id = ? AND entered_at >= datetime('now', ?)
        GROUP BY hour ORDER BY hour`,
    )
    .all(Number(groupId), `-${Number(days)} days`);
}

function safeJson(text) {
  try {
    const v = storedJson(text || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
