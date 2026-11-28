import { AsyncLocalStorage } from 'node:async_hooks';
import { db } from '../db/index.js';
import { NODE_ID, clusterEnabled } from './cluster.js';

/**
 * One thing at a time per MAC, where "thing" is a conversation with a vendor's
 * cloud about that MAC and the row update that records how it went.
 *
 * ---------------------------------------------------------------------------
 * Why this exists
 * ---------------------------------------------------------------------------
 *
 * Registering a handset and taking its registration away are each two steps:
 * ask the vendor, then write down what the vendor said. Several things do one
 * or the other -- the Register and Deregister buttons, Register all, the sync
 * an edit triggers, the quarter-hourly sweep, the queue of MACs waiting to be
 * forgotten -- and nothing stopped two of them being part-way through for the
 * same MAC at once. The vendor then holds whichever request it applied last,
 * and the row holds whichever answer came back last, and those need not be the
 * same one:
 *
 *   a Register that overlaps an unregister already in flight can end with the
 *   row saying registered about a MAC the vendor has just dropped, so the
 *   phone comes up blank while every screen says it is fine;
 *
 *   a sync that overlaps a Deregister can end with the row saying removed
 *   about a MAC the vendor is pointing here again.
 *
 * Re-reading the row after the vendor answers narrows those and cannot close
 * them, because neither side knows which request the vendor applied last. The
 * only thing that does is not overlapping: the second waits until the first
 * has its answer *and* has written it down, and then decides what to do from
 * a row that is true.
 *
 * ---------------------------------------------------------------------------
 * How
 * ---------------------------------------------------------------------------
 *
 * Within one process, a queue per MAC: each caller runs when the one before
 * it has finished, in the order they asked.
 *
 * Across processes, a lease in the database -- the same idea as the one
 * cluster.js uses for the periodic work, and kept in the same table under a
 * `redirect:` name. Only taken when clustering is on: with one node the queue
 * above is the whole answer and a database write per vendor call buys nothing.
 *
 * The lease expires. A node that dies holding one would otherwise stop that
 * MAC being registered or forgotten for ever, so a lease nobody has released
 * can be taken once its time is up. That makes the time the one judgement in
 * here: long enough for the slowest registration, which is several vendor
 * calls each allowed their own timeout, and short enough that a dead node
 * holds a handset up for a minute or two and not an afternoon.
 *
 * ---------------------------------------------------------------------------
 * What this cannot fix
 * ---------------------------------------------------------------------------
 *
 * A vendor that applies a request *after* the portal gave up waiting for its
 * answer. The portal moves on when a call times out, and if the vendor then
 * carries that call out late, it lands after whatever was sent next. Nothing
 * on this side can order that; the vendor console is what shows it.
 */

/** How long a lease is good for. See the note on expiry above. */
const LEASE_SECONDS = Math.max(1, Number(process.env.REDIRECT_LOCK_SECONDS || 90));

/** How often a caller waiting on another node's lease looks again. */
const POLL_MS = 150;

/** This process's queue per MAC: the promise the next caller waits on. */
const queues = new Map();

/**
 * The MACs the current chain of calls already holds.
 *
 * So that something holding a MAC can call something else that asks for the
 * same one -- the drain calling the forget, a sync registering again -- without
 * waiting for itself. Follows the calls made from inside the holder; anything
 * the holder starts and does not wait for would wrongly believe it still held
 * the MAC after the holder had finished, so nothing in here does that.
 */
const holding = new AsyncLocalStorage();

/** Bare and lower case, so the same handset is one key however it was typed. */
function keyOf(mac) {
  return String(mac ?? '').replace(/[^0-9a-f]/gi, '').toLowerCase();
}

const NOW = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

/**
 * Takes the lease for one MAC, waiting for whoever holds it.
 *
 * One conditional write, so there is no gap between looking and taking: the
 * row is created, or taken over only if the claim on it has run out. `changes`
 * is the answer.
 *
 * Returns false when it gave up waiting, which takes two whole lease times of
 * somebody else always getting there first. The caller goes ahead regardless:
 * a registration that never happens is worse than one that might overlap.
 */
async function takeLease(key, { leaseSeconds, pollMs }) {
  const name = `redirect:${key}`;
  const take = db.prepare(
    `INSERT INTO cluster_leases (name, owner, acquired_at, renewed_at, expires_at)
     VALUES (?, ?, datetime('now'), datetime('now'), strftime('%Y-%m-%d %H:%M:%f', 'now', ?))
     ON CONFLICT(name) DO UPDATE SET
       owner = excluded.owner, acquired_at = excluded.acquired_at,
       renewed_at = excluded.renewed_at, expires_at = excluded.expires_at
     WHERE cluster_leases.expires_at <= ${NOW}`,
  );
  const giveUpAt = Date.now() + leaseSeconds * 2000 + 1000;
  for (;;) {
    if (take.run(name, NODE_ID, `+${leaseSeconds} seconds`).changes > 0) return true;
    if (Date.now() >= giveUpAt) {
      console.error(`[redirect] gave up waiting for another node to finish with ${key}; going ahead`);
      return false;
    }
    await new Promise((resolve) => { setTimeout(resolve, pollMs); });
  }
}

/** Gives a lease back. Only this node's own: one that lapsed and was taken is left alone. */
function dropLease(key) {
  db.prepare('DELETE FROM cluster_leases WHERE name = ? AND owner = ?').run(`redirect:${key}`, NODE_ID);
}

/**
 * Runs `fn` once nothing else is part-way through with this MAC, and lets
 * nothing else start until it has finished.
 *
 * Whatever `fn` returns or throws is what the caller gets. With no MAC there
 * is nothing to take turns over and `fn` simply runs.
 *
 * The caller should read the row again inside `fn`: the point of waiting is
 * that the row may have changed while it waited.
 */
export async function withRedirectLock(mac, fn, { leaseSeconds = LEASE_SECONDS, pollMs = POLL_MS } = {}) {
  const key = keyOf(mac);
  if (!key) return fn();
  const held = holding.getStore();
  if (held?.has(key)) return fn();

  // The next caller waits on `mine`, which settles when this one says it is
  // done -- never on what `fn` returned or threw, so one failure does not
  // jam the queue behind it.
  const before = queues.get(key) ?? Promise.resolve();
  let done;
  const finished = new Promise((resolve) => { done = resolve; });
  const mine = before.then(() => finished);
  queues.set(key, mine);
  await before;

  let leased = false;
  try {
    if (clusterEnabled()) {
      // A database that cannot be written to must not stop a phone being
      // registered. Without the lease this is no worse than it was before
      // there was one.
      leased = await takeLease(key, { leaseSeconds, pollMs }).catch((err) => {
        console.error(`[redirect] could not take the lease for ${key}: ${err.message}`);
        return false;
      });
    }
    return await holding.run(new Set([...(held ?? []), key]), fn);
  } finally {
    if (leased) {
      try {
        dropLease(key);
      } catch (err) {
        // It expires by itself.
        console.error(`[redirect] could not release the lease for ${key}: ${err.message}`);
      }
    }
    done();
    if (queues.get(key) === mine) queues.delete(key);
  }
}
