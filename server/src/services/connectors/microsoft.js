import { db } from '../../db/index.js';
import { isLeader } from '../../lib/cluster.js';
import { callWatch } from '../call-watch.js';
import { justCalled911 } from '../protected-calls.js';
import { chosenOwners, ownerFor } from './crm.js';
import { PROVIDERS, askAgain, offered, settingsOf, whyNothingLeaves } from './index.js';
import { graph, microsoftEvents } from './microsoft-graph.js';

/**
 * "In a call" in Microsoft Teams while somebody is on one of the account's
 * phones (docs/teams.md). Only written, never read: what Teams shows otherwise
 * is Teams' own, and the two cannot chase each other.
 *
 * Shown for somebody when all of these hold, and taken away the moment one
 * does not:
 * - an administrator of the account connected its Microsoft 365, and ticked
 *   "Show In a call in Teams";
 * - the person is matched to somebody there, and has not switched it off for
 *   themselves;
 * - they are on a call that is not with 911, 933, 988 or 711, nor rung by one
 *   of them;
 * - nobody on the account has called 911 in the last hour. A dispatcher who
 *   calls back can reach anybody there from any number, so for that hour
 *   nobody's calls are shown at all.
 *
 * Microsoft is told for ten minutes at a time (setPresence's expirationDuration)
 * and again every five while the call goes on, so that if the portal stops,
 * Teams forgets it by itself. On the last call ending it is cleared. A request
 * that fails is not tried again before the next look: late is no use.
 *
 * Only the leader writes, so that two servers do not say it twice. Every look
 * has a deadline, so a Microsoft that is slow or silent holds up nobody else's.
 */

const LASTS = 'PT10M';
const AGAIN_MS = 5 * 60_000;
const LOOK_MS = 15_000;
const WITHIN_MS = 8_000;
/** After a failure that did not say how long, so that a Microsoft that is down is not asked every fifteen seconds. */
const PAUSE_MS = 60_000;

const shown = new Map(); // person -> { tenantId, connectionId, organization, msId, at }
const chains = new Map(); // person -> what is under way for them
const paused = new Map(); // connection -> until when nothing is asked for it

/** Where to show it for this person, or null where nothing is to be shown. */
async function whereFor(personId, tenantId) {
  if (!tenantId || whyNothingLeaves(tenantId) || !offered('microsoft')) return null;
  const person = db.prepare("SELECT id, email, teams_presence FROM users WHERE id = ? AND tenant_id = ? AND status = 'active'").get(personId, tenantId);
  if (!person?.teams_presence) return null;
  const c = db.prepare("SELECT * FROM connections WHERE tenant_id = ? AND provider = 'microsoft' AND status = 'ok' ORDER BY id LIMIT 1").get(tenantId);
  if (!c || !settingsOf(c).presence) return null;
  if (c.blocked_until > Date.now() || (paused.get(c.id) ?? 0) > Date.now()) return { held: true };
  const provider = PROVIDERS.microsoft;
  let organization;
  try {
    organization = provider.organizationOf(c);
  } catch {
    return null;
  }
  let owners;
  try {
    owners = await provider.owners(c, { by: Date.now() + WITHIN_MS });
  } catch (err) {
    // Which connection it was, so that it is paused even where nothing is shown yet.
    throw Object.assign(err, { connectionId: c.id });
  }
  const msId = ownerFor(owners, person, chosenOwners(c.id));
  return msId ? { tenantId, connectionId: c.id, organization, msId } : null;
}

/**
 * Whether it is still to be shown, asked again around each request: a 911 call
 * can begin, or the connection be taken away, while Microsoft is being asked.
 */
function stillWanted(personId, where, watch) {
  if (!watch.stateOf(personId).onCall || watch.onQuietCall(personId) || justCalled911(where.tenantId) || !offered('microsoft')) return false;
  const c = db.prepare("SELECT * FROM connections WHERE id = ? AND tenant_id = ? AND provider = 'microsoft' AND status = 'ok'").get(where.connectionId, where.tenantId);
  if (!c || !settingsOf(c).presence) return false;
  return Boolean(db.prepare("SELECT 1 FROM users WHERE id = ? AND tenant_id = ? AND status = 'active' AND teams_presence = 1").get(personId, where.tenantId));
}

/** What Microsoft said, for the connection it was about. Nothing of the person is logged. */
function trouble(connectionId, err) {
  if (err.meaning === 'wait') {
    db.prepare('UPDATE connections SET blocked_until = ? WHERE id = ?').run(Date.now() + Math.min(3600, Math.max(5, err.seconds || 30)) * 1000, connectionId);
  } else if (err.meaning === 'signed_out' && connectionId) {
    askAgain(connectionId);
  } else {
    paused.set(connectionId, Date.now() + PAUSE_MS);
  }
  console.error(`[teams] presence for connection ${connectionId} was not written: ${err.meaning ? err.message : err.name}`);
}

async function setFor(where, appId) {
  await graph(where.organization, 'POST', `/users/${encodeURIComponent(where.msId)}/presence/setPresence`, {
    sessionId: appId, availability: 'Busy', activity: 'InACall', expirationDuration: LASTS,
  }, { by: Date.now() + WITHIN_MS });
}

async function clearFor(had, appId) {
  try {
    await graph(had.organization, 'POST', `/users/${encodeURIComponent(had.msId)}/presence/clearPresence`, { sessionId: appId }, { by: Date.now() + WITHIN_MS });
  } catch (err) {
    // Not there any more, which is what was wanted. Anything else runs out by itself within ten minutes.
    if (err.status !== 404) console.error(`[teams] presence for connection ${had.connectionId} was not cleared: ${err.meaning ? err.message : err.name}`);
  }
}

/** Looks at one person and says to Teams what has changed. */
async function decide(personId, watch) {
  const app = PROVIDERS.microsoft.app();
  const had = shown.get(personId);
  const state = watch.stateOf(personId);
  let where = null;
  if (isLeader() && app && state.onCall && !watch.onQuietCall(personId) && !justCalled911(state.tenantId)) {
    try {
      where = await whereFor(personId, state.tenantId);
    } catch (err) {
      // Who is who there could not be read: nothing is said, and it is not
      // asked again before the pause is over, whether or not anything was
      // shown yet -- else a Microsoft that is down is asked every look.
      const connectionId = err.connectionId ?? had?.connectionId;
      if (connectionId) trouble(connectionId, err);
    }
  }
  // Microsoft asked to wait: what is shown stays until it runs out.
  if (where?.held) return;
  // Looked at again meanwhile: a 911 call could have begun while Microsoft was being asked who is who.
  if (where && !stillWanted(personId, where, watch)) where = null;
  if (had && (!where || where.msId !== had.msId || where.organization !== had.organization)) {
    shown.delete(personId);
    if (app) await clearFor(had, app.clientId);
  }
  if (!where) return;
  const now = shown.get(personId);
  if (now && Date.now() - now.at < AGAIN_MS) return;
  try {
    await setFor(where, app.clientId);
  } catch (err) {
    return trouble(where.connectionId, err);
  }
  // A 911 call that began while Microsoft was being told, or the connection taken away: undone at once.
  if (!stillWanted(personId, where, watch)) {
    await clearFor(where, app.clientId);
    return;
  }
  shown.set(personId, { ...where, at: Date.now() });
}

/** One person's looks one after another, so that a clear is never overtaken by the set before it. */
function look(personId, watch) {
  const before = chains.get(personId) ?? Promise.resolve();
  const next = before.then(() => decide(personId, watch)).catch((err) => console.error(`[teams] ${err.name}: ${err.message}`));
  chains.set(personId, next);
  next.finally(() => {
    if (chains.get(personId) === next) chains.delete(personId);
  });
  return next;
}

/** Everybody on a call, and everybody shown: each looked at again. */
export function lookAgain(watch = callWatch) {
  const people = new Set([...shown.keys(), ...watch.peopleBusy()]);
  return Promise.all([...people].map((id) => look(id, watch)));
}

/**
 * One person looked at now rather than at the next look: somebody whose login
 * was just switched off, whose "In a call" goes with their sessions.
 */
export const lookAtPerson = (personId, watch = callWatch) => look(Number(personId), watch);

/** Takes it away for everybody of one organization, which is no longer connected here. */
function goneFor(organization) {
  const app = PROVIDERS.microsoft.app();
  for (const [personId, had] of shown) {
    if (had.organization !== organization) continue;
    shown.delete(personId);
    if (app) clearFor(had, app.clientId);
  }
}

/** Starts listening. Answers how to stop. On every node: only the leader writes, and a node that stops leading clears what it wrote. */
export function startTeamsPresence({ watch = callWatch, every = LOOK_MS } = {}) {
  const stop = watch.onChange((personId) => setImmediate(() => look(personId, watch)));
  const timer = setInterval(() => lookAgain(watch), every);
  timer.unref?.();
  microsoftEvents.on('gone', goneFor);
  return () => {
    stop();
    clearInterval(timer);
    microsoftEvents.off('gone', goneFor);
  };
}

/** Who is shown now, for the tests: [{ personId, msId }]. */
export const shownNow = () => [...shown].map(([personId, had]) => ({ personId, msId: had.msId }));

/** Forgets everything, for the tests. */
export function forgetAll() {
  shown.clear();
  paused.clear();
}
