import crypto from 'node:crypto';
import { db } from '../../db/index.js';
import { leaderOnly } from '../../lib/cluster.js';
import { decrypt, encrypt } from '../../lib/secrets.js';
import { tellCrm } from './crm.js';
import { keepAlive } from './tokens.js';
import { PROVIDERS, askAgain, dropWaiting, giveUpWaiting, goOn, notConnected, offered, settingsOf, stopConnection, whyNothingLeaves, workingAgain } from './index.js';
import { wordsOf } from './notices.js';

/**
 * The queue to connected services.
 *
 * Each connection's own, in order and one at a time, with the pause its
 * service asks for; different connections side by side. While a service does
 * not answer, its whole queue waits, longer each time, and nothing is lost for
 * three days. One that says the place is gone is stopped, and the account's
 * administrators are told.
 *
 * Nothing here is part of a call, a text or a voicemail.
 */

export const MOST_WAITING = 5000;
const AT_ONCE = 4;
const PER_RUN = 20;
const RUN_LIMIT_MS = 60_000;
const WAIT_MINUTES = [1, 5, 30, 120, 360, 720];
const TRIES = 9;
const TOO_OLD_MS = 72 * 3_600_000;
/** Whatever a run that died was sending. Longer than one request can take. */
const HELD_MS = 2 * 60_000;
/** That many of its messages refused one after the other is not about the messages. */
const REFUSED_IN_A_ROW = 20;

const utc = (value) => Date.parse(`${String(value).replace(' ', 'T')}Z`);

/** Puts a notice in the queue, once for each event. */
export function addJob(c, notice, dedupe) {
  const waiting = db.prepare("SELECT COUNT(*) AS n FROM connector_jobs WHERE connection_id = ? AND status = 'pending'").get(c.id).n;
  if (waiting >= MOST_WAITING) {
    db.prepare('UPDATE connections SET dropped = dropped + 1 WHERE id = ?').run(c.id);
    return null;
  }
  const { changes, lastInsertRowid } = db
    .prepare('INSERT OR IGNORE INTO connector_jobs (connection_id, tenant_id, kind, dedupe, data) VALUES (?, ?, ?, ?, ?)')
    .run(c.id, c.tenant_id, notice.kind, dedupe, encrypt(JSON.stringify(notice)));
  return changes ? lastInsertRowid : null;
}

const finish = (id, status, reason = '') =>
  db.prepare("UPDATE connector_jobs SET status = ?, reason = ?, data = CASE WHEN ? = 'failed' THEN data ELSE '' END, finished_at = datetime('now') WHERE id = ?")
    .run(status, reason, status, id);

function claim(where, ...args) {
  return db
    .prepare(
      `UPDATE connector_jobs SET status = 'sending', started_at = ?, attempts = attempts + 1
        WHERE id = (SELECT id FROM connector_jobs WHERE status = 'pending' AND ${where} ORDER BY id LIMIT 1) RETURNING *`,
    )
    .get(Date.now(), ...args);
}

/** Hands one to a CRM, and answers what came of it in the words below. */
async function toCrm(c, job) {
  try {
    return { meaning: 'ok', ...(await tellCrm(c, job, JSON.parse(decrypt(job.data)))) };
  } catch (err) {
    if (!err.meaning) console.error(`[connectors] notice ${job.id} could not be sent: ${err.name}`);
    else if (err.message.startsWith(`${PROVIDERS[c.provider].name} answered`)) console.error(`[connectors] notice ${job.id}: ${err.message}`);
    return { meaning: err.meaning ?? 'later', seconds: err.seconds, reason: err.reason };
  }
}

/** Hands one to a channel. */
async function toChannel(c, job) {
  const provider = PROVIDERS[c.provider];
  let status = 0;
  let headers = {};
  try {
    ({ status, headers } = await provider.send(decrypt(c.credential), wordsOf(c.tenant_id, JSON.parse(decrypt(job.data)))));
  } catch (err) {
    // The address is a secret, so only the kind of failure is logged.
    if (!/^(No answer|The answer|The address|E[A-Z_]+$)/.test(err.message)) console.error(`[connectors] notice ${job.id} could not be sent: ${err.name}`);
  }
  if (status === 429) return { meaning: 'wait', seconds: Number(headers['retry-after']) };
  return { meaning: status ? provider.meaning(status) : 'later' };
}

const REFUSALS = ['refused', 'no_permission'];

/** Sends one, and writes down what came of it. Answers whether the next may follow. */
async function sendOne(c, job) {
  const test = job.kind === 'test';
  const { meaning, seconds: asked, reason, skipped } = await (PROVIDERS[c.provider].crm ? toCrm : toChannel)(c, job);
  // Disconnected meanwhile: its rows went with it.
  if (!db.prepare('SELECT 1 FROM connector_jobs WHERE id = ?').get(job.id)) return false;
  if (meaning === 'ok') {
    finish(job.id, skipped ? 'skipped' : 'done', skipped);
    db.prepare("UPDATE connections SET failures = 0, blocked_until = 0, last_ok_at = datetime('now') WHERE id = ?").run(c.id);
    // A test that arrives is how somebody says that they have mended it.
    if (test && c.status === 'reconnect') goOn(c.id);
    else if (test && c.status !== 'ok') workingAgain(c.id);
    return true;
  }
  if (meaning === 'gone') {
    finish(job.id, 'failed', 'gone');
    stopConnection(c.id, 'gone');
    return false;
  }
  if (meaning === 'signed_out') askAgain(c.id);
  // Whoever sent a test is watching for the answer: it is tried once.
  if (test) {
    finish(job.id, 'failed', reason || (meaning === 'refused' ? 'refused' : meaning === 'wait' ? 'busy' : 'no_answer'));
    return false;
  }
  if (meaning === 'signed_out') {
    // It waits for whoever approves us again.
    db.prepare("UPDATE connector_jobs SET status = 'pending', attempts = 0 WHERE id = ?").run(job.id);
    return false;
  }
  if (meaning === 'refused') {
    finish(job.id, 'failed', reason || 'refused');
    const last = db.prepare("SELECT reason FROM connector_jobs WHERE connection_id = ? AND finished_at IS NOT NULL AND kind != 'test' ORDER BY finished_at DESC, id DESC LIMIT ?").all(c.id, REFUSED_IN_A_ROW);
    if (last.length === REFUSED_IN_A_ROW && last.every((j) => REFUSALS.includes(j.reason))) {
      stopConnection(c.id, reason || 'refused');
      return false;
    }
    return true;
  }
  if (meaning === 'wait') {
    // It is there and says when. That is not a failure, and not an attempt.
    const seconds = Math.min(3600, Math.max(1, asked || 60));
    db.prepare("UPDATE connector_jobs SET status = 'pending', attempts = attempts - 1 WHERE id = ?").run(job.id);
    db.prepare('UPDATE connections SET blocked_until = ? WHERE id = ?').run(Date.now() + seconds * 1000, c.id);
    return false;
  }
  if (job.attempts >= TRIES) finish(job.id, 'failed', 'no_answer');
  else db.prepare("UPDATE connector_jobs SET status = 'pending' WHERE id = ?").run(job.id);
  const wait = WAIT_MINUTES[Math.min(c.failures, WAIT_MINUTES.length - 1)];
  db.prepare('UPDATE connections SET failures = failures + 1, blocked_until = ? WHERE id = ?').run(Date.now() + wait * 60_000, c.id);
  return false;
}

const busy = new Set();
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

async function drain(id) {
  if (busy.has(id)) return 0;
  busy.add(id);
  const began = Date.now();
  let sent = 0;
  try {
    while (sent < PER_RUN && Date.now() - began < RUN_LIMIT_MS) {
      const c = db.prepare('SELECT * FROM connections WHERE id = ?').get(id);
      if (!c || c.status !== 'ok' || c.blocked_until > Date.now() || !offered(c.provider)) break;
      const why = whyNothingLeaves(c.tenant_id);
      if (why) {
        dropWaiting(id, 'skipped', why);
        break;
      }
      const job = claim("connection_id = ? AND kind != 'test'", id);
      if (!job) break;
      if (Date.now() - utc(job.created_at) > TOO_OLD_MS) {
        finish(job.id, 'failed', 'too_old');
        continue;
      }
      // Unticked since.
      if (!settingsOf(c).events.includes(job.kind)) {
        finish(job.id, 'skipped', 'not_wanted');
        continue;
      }
      if (!(await sendOne(c, job))) break;
      sent += 1;
      await pause(PROVIDERS[c.provider].gapMs);
    }
  } finally {
    busy.delete(id);
  }
  return sent;
}

/** One pass over everything that is due. */
export async function sendDue() {
  db.prepare("UPDATE connector_jobs SET status = 'pending' WHERE status = 'sending' AND started_at < ? AND kind != 'test'").run(Date.now() - HELD_MS);
  const due = db
    .prepare(
      `SELECT c.id FROM connections c WHERE c.status = 'ok' AND c.blocked_until <= ?
          AND EXISTS (SELECT 1 FROM connector_jobs j WHERE j.connection_id = c.id AND j.status = 'pending')`,
    )
    .all(Date.now())
    .map((c) => c.id);
  const next = async () => {
    for (let id = due.shift(); id !== undefined; id = due.shift()) {
      await drain(id).catch((err) => console.error(`[connectors] ${err.message}`));
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, next));
}

/** A test message, now. Also to one that was stopped: if it arrives, it goes on. */
export async function sendTest(c) {
  const id = db
    .prepare("INSERT INTO connector_jobs (connection_id, tenant_id, kind, dedupe, data) VALUES (?, ?, 'test', ?, ?)")
    .run(c.id, c.tenant_id, `test:${crypto.randomUUID()}`, encrypt(JSON.stringify({ kind: 'test' }))).lastInsertRowid;
  const job = claim('id = ?', id);
  await sendOne(c, job);
  return jobRow(c.id, id);
}

const COLUMNS = "id, kind, status, attempts, reason, created_at, finished_at, status = 'failed' AND kind != 'test' AND data != '' AS can_retry";
const jobRow = (connectionId, id) => db.prepare(`SELECT ${COLUMNS} FROM connector_jobs WHERE id = ? AND connection_id = ?`).get(Number(id), connectionId);

/** What was sent lately, and what became of it. Not whom it was about. */
export const activityOf = (connectionId) =>
  db.prepare(`SELECT ${COLUMNS} FROM connector_jobs WHERE connection_id = ? ORDER BY id DESC LIMIT 50`).all(connectionId);

/** One that failed, once more. Answers it as it is now, or null where there is none to try. */
export function retryJob(connectionId, id) {
  const { changes } = db
    .prepare(
      `UPDATE connector_jobs SET status = 'pending', attempts = 0, reason = '', created_at = datetime('now'), finished_at = NULL
        WHERE id = ? AND connection_id = ? AND status = 'failed' AND kind != 'test' AND data != ''`,
    )
    .run(Number(id), connectionId);
  return changes ? jobRow(connectionId, id) : null;
}

/** Old results, and attempts to connect that came to nothing. */
export function sweepConnectors() {
  giveUpWaiting();
  db.prepare("DELETE FROM connector_jobs WHERE status IN ('done', 'failed', 'skipped') AND finished_at < datetime('now', '-14 days')").run();
  for (const login of db.prepare("DELETE FROM connector_logins WHERE expires_at < ? RETURNING provider, tenant_id, answer").all(Date.now())) {
    if (login.answer) notConnected(login);
  }
}

/**
 * The connections whose service forgets an approval that is not used, before it
 * does: an account that nobody rings for three months would find it gone.
 */
export async function keepConnected() {
  for (const { id, provider, tenant_id: tenant } of db.prepare("SELECT id, provider, tenant_id FROM connections WHERE status = 'ok' ORDER BY id").all()) {
    const quietMs = PROVIDERS[provider]?.keepAliveMs;
    if (!quietMs || !offered(provider) || whyNothingLeaves(tenant)) continue;
    try {
      await keepAlive(id, quietMs);
    } catch (err) {
      // Tried again in an hour, which is also how a refusal is made sure of.
      if (err.meaning === 'signed_out') askAgain(id);
      else console.error(`[connectors] connection ${id} could not be kept alive: ${err.meaning ? err.message : err.name}`);
    }
  }
}

export function startConnectorWorker() {
  // On the leader only: two nodes would each tell of the same call.
  const run = leaderOnly('connectors', sendDue);
  const timer = setInterval(() => {
    run().catch((err) => console.error(`[connectors] ${err.message}`));
  }, 15_000);
  timer.unref?.();
  const keep = leaderOnly('connector keys', keepConnected);
  setInterval(() => {
    keep().catch((err) => console.error(`[connectors] ${err.message}`));
  }, 3_600_000).unref?.();
  return timer;
}
