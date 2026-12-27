import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import { pauseCode, settingsFor } from './recording.js';

/**
 * Pausing a call recording: the key on a phone and the button on Live calls,
 * which are one thing said in two places.
 *
 * What is paused is written in recording_pauses, by both. The key has only one
 * meaning at a time, "the other one", so it has to know what the button did;
 * and it has to go on knowing after the portal has been restarted in the
 * middle of a call, or the next press would be taken the wrong way round and a
 * card number would be recorded by somebody who had heard the tone for paused.
 *
 * The switch plays a tone for what this answers (renderPauseKey in
 * services/asterisk.js) and gives up after two seconds. So nothing is said
 * that has not happened, and nothing is left done that was not said in time.
 */

/** The event the key raises. */
export const PAUSE_EVENT = 'RecordingKey';

/** The last moment at which it is worth answering a phone that waits two seconds. */
const ANSWER_BY_MS = 1500;

const at = (ms) => new Date(ms).toISOString();

/** The pause a recording is in now, or undefined. */
const openPause = (uniqueid) =>
  db.prepare('SELECT * FROM recording_pauses WHERE uniqueid = ? AND resumed_at IS NULL AND ended_at IS NULL ORDER BY id DESC').get(String(uniqueid));

// One change at a time to a recording: two people pressing together, or one
// pressing twice, are two changes and not one done twice.
const turns = new Map();
function inTurn(uniqueid, act) {
  const done = (turns.get(uniqueid) ?? Promise.resolve()).then(act, act);
  const quiet = done.catch(() => {}).then(() => {
    if (turns.get(uniqueid) === quiet) turns.delete(uniqueid);
  });
  turns.set(uniqueid, quiet);
  return done;
}

/**
 * Pauses or resumes the recording this channel's call is being recorded in.
 * `paused` left out means the other one from now. Answers { success, message,
 * paused }, and success only when the switch has said it is so.
 *
 * `inTime()` is asked once it is done; an answer of false takes it back.
 */
export async function setRecordingPaused({ driver, tenantId, channel, uniqueid, paused = null, by = '', inTime = async () => true, now = Date.now }) {
  const on = await driver.recordingOn({ channel, uniqueid });
  if (!on) return { success: false, message: 'This call is not being recorded' };
  return inTurn(on.uniqueid, async () => {
    const open = openPause(on.uniqueid);
    const pause = paused ?? !open;
    const change = (value) => driver.pauseRecordChannel({ uniqueid: on.uniqueid, channel: on.channel, paused: value });
    const res = await change(pause);
    if (!res.success) return { success: false, message: res.message };

    const moment = now();
    const minutes = Number(settingsFor(tenantId).pause_resume_minutes) || 0;
    let undo = () => {};
    if (pause && !open) {
      const { lastInsertRowid } = db
        .prepare('INSERT INTO recording_pauses (tenant_id, uniqueid, path, paused_at, paused_by, resume_due) VALUES (?,?,?,?,?,?)')
        .run(Number(tenantId), on.uniqueid, String(on.path ?? '').startsWith('..') ? '' : (on.path ?? ''), at(moment), by, minutes ? at(moment + minutes * 60_000) : null);
      undo = () => db.prepare('DELETE FROM recording_pauses WHERE id = ?').run(lastInsertRowid);
    } else if (!pause && open) {
      db.prepare('UPDATE recording_pauses SET resumed_at = ?, resumed_by = ? WHERE id = ?').run(at(moment), by, open.id);
      undo = () => db.prepare("UPDATE recording_pauses SET resumed_at = NULL, resumed_by = '' WHERE id = ?").run(open.id);
    }
    if (await inTime(pause)) return { success: true, message: res.message, paused: pause };
    undo();
    if (pause === !open) await change(!pause);
    return { success: false, message: 'The phone had stopped waiting' };
  });
}

/**
 * The key, pressed. The account is the phone's own and never the event's word
 * for it, and the key does nothing on a phone whose account has since turned
 * pausing off: the switch may be a minute behind.
 *
 * Never rejects: this runs beside the switch's events.
 */
export async function recordingKeyPressed(e, driver, { now = Date.now } = {}) {
  const id = String(e?.FId ?? '');
  const pressed = now();
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(id)) return { success: false, message: 'no call id' };
  const tell = (verdict) => driver.setRecordingKeyResult(id, verdict).then((r) => Boolean(r?.success), () => false);
  try {
    const endpoint = String(e.FEndpoint ?? '');
    const channel = String(e.FChannel ?? '');
    const phone = db.prepare('SELECT tenant_id FROM devices WHERE sip_username = ?').get(endpoint);
    if (!phone || !channel.startsWith(`PJSIP/${endpoint}-`) || !pauseCode(settingsFor(phone.tenant_id))) {
      await tell('no');
      return { success: false, message: 'this phone has no pause key' };
    }
    const tenantId = phone.tenant_id;
    // Whoever is signed in to it, at a shared desk.
    const line = db
      .prepare(
        `SELECT e.number, u.id AS holder_id, u.email, u.role
           FROM devices d JOIN extensions e ON e.id = COALESCE(d.hotdesk_extension_id, d.extension_id) AND e.tenant_id = d.tenant_id
           LEFT JOIN users u ON u.id = e.user_id AND u.tenant_id = d.tenant_id
          WHERE d.sip_username = ? AND d.tenant_id = ?`,
      )
      .get(endpoint, tenantId);
    const by = line ? `line ${line.number}` : 'a phone';

    const done = await setRecordingPaused({
      driver, tenantId, channel, now, by: `${by} (phone key)`,
      inTime: async (paused) => now() - pressed <= ANSWER_BY_MS && tell(paused ? 'paused' : 'resumed'),
    });
    if (!done.success) {
      // Late: the error tone has been played, and an answer left behind is only litter.
      await tell(now() - pressed > ANSWER_BY_MS ? '' : 'no');
      return done;
    }
    audit({ user: { id: line?.holder_id ?? null, email: line?.email ?? by, role: line?.role ?? '' } }, {
      action: `recording.${done.paused ? 'paused' : 'resumed'}`,
      entity: 'channel',
      entityId: String(id).replace(/-\d+$/, ''),
      tenantId,
      detail: { extension: line?.number ?? null, via: 'phone key' },
    });
    return done;
  } catch (err) {
    console.warn(`[recording] the pause key did nothing: ${err.message}`);
    await tell('no').catch(() => {});
    return { success: false, message: err.message };
  }
}

// ------------------------------------------- when a recording ends or begins ---

const endPauses = (uniqueid, unheard) =>
  db.prepare('UPDATE recording_pauses SET ended_at = ?, end_unheard = ? WHERE uniqueid = ? AND ended_at IS NULL').run(at(Date.now()), unheard ? 1 : 0, uniqueid);

/** The recording on this channel is over: its call was hung up, or it was stopped. */
export function recordingOver(uniqueid) {
  try {
    // Asked first: almost no call was ever paused, and every one of them ends here.
    if (!uniqueid || !db.prepare('SELECT 1 FROM recording_pauses WHERE uniqueid = ? AND ended_at IS NULL').get(uniqueid)) return;
    endPauses(uniqueid, false);
  } catch (err) {
    console.warn(`[recording] could not note that a recording ended: ${err.message}`);
  }
}

/** Every pause still open whose call went while nobody was listening. `up` is the calls there are. */
export function pausesFound(up) {
  try {
    for (const { uniqueid } of db.prepare('SELECT DISTINCT uniqueid FROM recording_pauses WHERE ended_at IS NULL').all()) {
      if (!up.has(uniqueid)) endPauses(uniqueid, true);
    }
  } catch (err) {
    console.warn(`[recording] could not settle the paused recordings: ${err.message}`);
  }
}

/** Which of these channels are in a call whose recording is paused (true) or was and is not now (false). By call. */
export function pausedCalls(channels) {
  const calls = new Map();
  const rows = db.prepare('SELECT uniqueid, max(resumed_at IS NULL) AS paused FROM recording_pauses WHERE ended_at IS NULL GROUP BY uniqueid').all();
  if (!rows.length) return calls;
  const states = new Map(rows.map((r) => [r.uniqueid, Boolean(r.paused)]));
  for (const c of channels) {
    if (states.has(c.uniqueid)) calls.set(c.linkedid, states.get(c.uniqueid) || calls.get(c.linkedid) === true);
  }
  return calls;
}

/**
 * Recordings whose time to start again has come (Start recording again by
 * itself, in the account's settings). One the switch will not start again is
 * tried until its call ends, and said once.
 */
const complained = new Set();
export async function resumeDuePauses({ driver, now = Date.now }) {
  let resumed = 0;
  const due = db
    .prepare('SELECT * FROM recording_pauses WHERE resume_due IS NOT NULL AND resume_due <= ? AND resumed_at IS NULL AND ended_at IS NULL')
    .all(at(now()));
  for (const row of due) {
    const channel = await driver.channelOf(row.uniqueid);
    if (!channel) continue;
    const done = await setRecordingPaused({ driver, tenantId: row.tenant_id, channel, uniqueid: row.uniqueid, paused: false, by: 'by itself', now });
    if (done.success) {
      resumed++;
      audit({ user: { id: null, email: 'system', role: 'system' } }, {
        action: 'recording.resumed', entity: 'channel', entityId: row.uniqueid, tenantId: row.tenant_id, detail: { via: 'by itself, after the time in the settings', paused_at: row.paused_at },
      });
    } else if (!complained.has(row.id)) {
      complained.add(row.id);
      console.warn(`[recording] a paused recording was due to start again and did not: ${done.message}`);
    }
  }
  return resumed;
}

// ---------------------------------------------------- shown on the recording ---

/** How long the finished file is, noted while it can still be read. `seconds` null: not known. */
export function pausesMeasured({ tenantId, path, seconds }) {
  if (seconds == null) return;
  db.prepare('UPDATE recording_pauses SET file_seconds = ? WHERE tenant_id = ? AND path = ? AND file_seconds IS NULL').run(Math.round(seconds), Number(tenantId), path);
}

/**
 * The silences in one recording, first to last, for the person playing it:
 * { from, to, by, resumed_by }, in seconds into the file. Counted back from the
 * end, which is where the file and the call certainly meet: it began when
 * somebody answered, and the pauses are times of day. `from` is null where the
 * end was not heard; `to` is null where the call ended still paused.
 */
export function pausesOf(rec) {
  return db
    .prepare('SELECT * FROM recording_pauses WHERE tenant_id = ? AND path = ? ORDER BY paused_at, id')
    .all(rec.tenant_id, rec.path)
    .map((p) => {
      const length = p.file_seconds ?? rec.duration;
      const place = (when) =>
        !when || !p.ended_at || p.end_unheard || !length ? null : Math.max(0, Math.min(length, Math.round(length - (Date.parse(p.ended_at) - Date.parse(when)) / 1000)));
      return { from: place(p.paused_at), to: place(p.resumed_at), resumed: Boolean(p.resumed_at), by: p.paused_by, resumed_by: p.resumed_by };
    });
}
