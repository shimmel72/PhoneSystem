import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { encrypt, decrypt } from '../lib/secrets.js';

/**
 * A call trace, asked for in the portal.
 *
 * The portal cannot reach Asterisk's console, and must not be able to. So it
 * asks the way "Apply changes" does: a file in a folder that a systemd path
 * unit watches. The unit runs scripts/call-trace.mjs as root, which turns the
 * logging on, waits, turns it off, and leaves the finished report here. It is
 * a unit of its own and not the sync's: a trace takes minutes, and every
 * change anybody saved would wait behind it.
 *
 *   <token>.req    ours: how long, packets or not, what to look for
 *   <token>.run    theirs: it has started, and when it will stop
 *   <token>.stop   ours: stop now
 *   <token>.res    theirs: the report, or why there is none
 *
 * The report has no passwords in it -- the script takes them out before it
 * gets here -- but it is a list of who called whom, on every account. So it is
 * for the platform's super administrators only, encrypted in the database,
 * gone after KEEP_DAYS, and reading it is in the activity log.
 */

const SPOOL = () => process.env.TRACE_SPOOL || '/run/phonesystem/trace';
/** How long to wait for the unit to take a request before saying it is not there. */
const HELPER_WAIT = () => Number(process.env.TRACE_HELPER_MS) || 20_000;
/** Over and above the trace itself: turning off, reading the log, answering. */
const GRACE = 90_000;
export const MAX_SECONDS = 180;
export const KEEP_DAYS = 7;
const OPEN = "('waiting', 'recording')";

const file = (token, kind) => path.join(SPOOL(), `${token}.${kind}`);
const read = (token, kind) => {
  try {
    return JSON.parse(fs.readFileSync(file(token, kind), 'utf8'));
  } catch {
    return null;
  }
};
const remove = (token, ...kinds) => {
  for (const kind of kinds) fs.rmSync(file(token, kind), { force: true });
};
const ms = (utc) => Date.parse(`${utc.replace(' ', 'T')}Z`);
const stamp = (date) => date.toISOString().slice(0, 19).replace('T', ' ');

const finish = (row, status, more = {}) => {
  db.prepare(
    `UPDATE call_traces SET status = ?, finished_at = datetime('now'), calls = ?, report = ?, error = ?
      WHERE id = ? AND status IN ${OPEN}`,
  ).run(status, more.calls ?? null, encrypt(more.report ?? ''), more.error ?? '', row.id);
};

/**
 * Brings every open trace up to date with what is in the folder. Called when
 * somebody looks and on a short timer while one is open, so a report is
 * collected even if the page was closed.
 */
export function collect(now = Date.now()) {
  for (const row of db.prepare(`SELECT * FROM call_traces WHERE status IN ${OPEN}`).all()) {
    const result = read(row.token, 'res');
    if (result) {
      if (result.ok) finish(row, 'done', { calls: Number(result.calls) || 0, report: String(result.report ?? '') });
      else finish(row, 'failed', { error: String(result.error ?? '').slice(0, 500) || 'The trace failed.' });
      remove(row.token, 'res', 'run', 'stop', 'req');
      continue;
    }
    const age = now - ms(row.created_at);
    if (row.status === 'waiting') {
      const run = read(row.token, 'run');
      if (run?.until && !Number.isNaN(Date.parse(run.until))) {
        db.prepare("UPDATE call_traces SET status = 'recording', ends_at = ? WHERE id = ?").run(stamp(new Date(run.until)), row.id);
      } else if (age > HELPER_WAIT() && fs.existsSync(file(row.token, 'req'))) {
        // Taken back, so that a unit installed next week does not start it.
        remove(row.token, 'req');
        finish(row, 'no_helper');
      } else if (age > HELPER_WAIT() + 30_000) {
        finish(row, 'failed', { error: 'The trace did not start. The reason is on the server, in: journalctl -u phonesystem-trace' });
      }
    } else if (now > ms(row.ends_at) + GRACE) {
      finish(row, 'failed', { error: 'The trace ended without a report. If the portal was restarted while it ran, start it again.' });
      remove(row.token, 'run', 'stop');
    }
  }
}

let timer = null;
/** Every two seconds, for as long as one is open. */
export function watch() {
  if (timer) return;
  timer = setInterval(() => {
    try {
      collect();
      if (!db.prepare(`SELECT 1 FROM call_traces WHERE status IN ${OPEN} LIMIT 1`).get()) {
        clearInterval(timer);
        timer = null;
      }
    } catch (err) {
      console.error(`[trace] ${err.message}`);
    }
  }, 2000);
  timer.unref?.();
}

const SHOWN = 'id, status, seconds, packets, wanted, asked_by, created_at, ends_at, finished_at, calls, error';

export function traces() {
  collect();
  return db.prepare(`SELECT ${SHOWN} FROM call_traces ORDER BY id DESC LIMIT 50`).all();
}

export function startTrace({ seconds, packets, match, by }) {
  collect();
  if (db.prepare(`SELECT 1 FROM call_traces WHERE status IN ${OPEN} LIMIT 1`).get()) {
    throw new HttpError(409, 'A trace is already running. Wait for it to finish, or stop it.');
  }
  const token = crypto.randomBytes(9).toString('hex');
  const { lastInsertRowid: id } = db
    .prepare('INSERT INTO call_traces (token, seconds, packets, wanted, asked_by) VALUES (?,?,?,?,?)')
    .run(token, seconds, packets ? 1 : 0, match, by);
  try {
    // 0700, stated: a file here makes a root process turn on logging.
    fs.mkdirSync(SPOOL(), { recursive: true, mode: 0o700 });
    fs.chmodSync(SPOOL(), 0o700);
    fs.writeFileSync(`${file(token, 'req')}.tmp`, JSON.stringify({ seconds, packets, match }), { mode: 0o600 });
    fs.renameSync(`${file(token, 'req')}.tmp`, file(token, 'req'));
    watch();
  } catch {
    finish({ id }, 'no_helper');
  }
  return db.prepare(`SELECT ${SHOWN} FROM call_traces WHERE id = ?`).get(id);
}

const load = (id) => {
  const row = db.prepare('SELECT * FROM call_traces WHERE id = ?').get(Number(id));
  if (!row) throw new HttpError(404, 'That trace no longer exists. Traces are deleted after 7 days.');
  return row;
};

export function stopTrace(id) {
  collect();
  const row = load(id);
  if (row.status === 'waiting' && fs.existsSync(file(row.token, 'req'))) {
    remove(row.token, 'req');
    finish(row, 'failed', { error: 'Stopped before it started.' });
  } else if (row.status === 'waiting' || row.status === 'recording') {
    try {
      fs.writeFileSync(file(row.token, 'stop'), '', { mode: 0o600 });
    } catch {
      throw new HttpError(503, 'The trace could not be told to stop. It stops by itself within 3 minutes.');
    }
  }
  return row;
}

export function readTrace(id) {
  const row = load(id);
  if (row.status !== 'done') throw new HttpError(409, 'That trace has no report.');
  return { ...Object.fromEntries(SHOWN.split(', ').map((k) => [k, row[k]])), report: decrypt(row.report) };
}

export function deleteTrace(id) {
  const row = load(id);
  if (row.status === 'waiting' || row.status === 'recording') throw new HttpError(409, 'Stop it first.');
  db.prepare('DELETE FROM call_traces WHERE id = ?').run(row.id);
  return row;
}

/** Deletes what has been kept long enough. Hourly, from index.js. */
export function expireTraces() {
  return db.prepare("DELETE FROM call_traces WHERE created_at < datetime('now', ?)").run(`-${KEEP_DAYS} days`).changes;
}
