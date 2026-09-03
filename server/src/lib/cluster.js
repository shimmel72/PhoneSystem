import os from 'node:os';
import crypto from 'node:crypto';
import { db } from '../db/index.js';

/**
 * Running more than one copy of this portal.
 *
 * ---------------------------------------------------------------------------
 * Read this before putting a second node behind a load balancer
 * ---------------------------------------------------------------------------
 *
 * **Two nodes cannot share this database today.** The portal talks to SQLite
 * through better-sqlite3, a synchronous SQLite-specific driver, and a SQLite
 * file is a single-machine thing -- pointing two hosts at one over NFS is
 * documented by SQLite itself as a way to corrupt it. Postgres is the answer
 * and `docs/postgres-migration.md` migrates the *data*, but the application
 * port is not done.
 *
 * So this file does not make the portal highly available. What it does is
 * make a second node **safe to add** the day the database can be shared, and
 * it does that by solving the problem that would otherwise corrupt data
 * silently on the first morning:
 *
 *   Seven periodic sweeps run in this process -- retention, CNAM, fax,
 *   voicemail, number sync, billing, device redirect -- and one AMI event
 *   stream. Every one of them is *singleton work*. Two nodes running the
 *   billing sweep draft two invoices. Two running the retention sweep delete
 *   the same recording twice. Two on AMI count every outbound-ceiling refusal
 *   twice and send two fraud alerts. None of that raises an error; it just
 *   quietly happens.
 *
 * The fix is a lease in the database. One node holds it, only the holder does
 * singleton work, and if that node dies the lease expires and another takes
 * it. That is the whole mechanism, and it is deliberately the simplest thing
 * that is correct -- no consensus protocol, no extra daemon, and it ports to
 * Postgres unchanged because it is one conditional UPDATE.
 *
 * ---------------------------------------------------------------------------
 * What this can never fix
 * ---------------------------------------------------------------------------
 *
 * A call in progress lives in one Asterisk process's memory. When that host
 * dies the call drops. No amount of clustering changes that -- it is not a
 * gap in this design, it is what a media path is. Failover gets the *next*
 * call answered, and that is the honest promise to make to a customer.
 */

/**
 * Who this node is.
 *
 * Collision-proof by default, because a shared id is the one failure that
 * breaks the lease *silently*: two processes claiming the same name both
 * believe they hold it, both run the sweeps, and the mechanism that was
 * supposed to prevent exactly that reports everything is fine.
 *
 * CLUSTER_NODE_ID overrides it for a deployment that wants stable names
 * across restarts. That is a real thing to want -- and it is also how the
 * collision happens, by copying one env file to the second host. See
 * `assertUniqueIdentity`.
 */
export const NODE_ID =
  String(process.env.CLUSTER_NODE_ID || '').trim() ||
  `${os.hostname()}-${process.pid}-${crypto.randomBytes(2).toString('hex')}`;

/** Where it is, for a human reading the node list. */
export const NODE_HOST = os.hostname();

/**
 * How long a lease is good for without being renewed.
 *
 * Comfortably longer than the renew interval, because the cost of the two
 * mistakes is not symmetric. Losing leadership spuriously -- a garbage
 * collection pause, a slow disk -- costs one skipped sweep, and the next tick
 * picks it up. Holding it after death delays failover by exactly this long.
 * Thirty seconds renewed every ten is three chances to miss before anything
 * moves.
 */
const LEASE_SECONDS = Math.max(5, Number(process.env.CLUSTER_LEASE_SECONDS || 30));
const RENEW_MS = Math.max(1000, Math.floor((LEASE_SECONDS * 1000) / 3));

/** The one lease that matters today: whoever holds it does the periodic work. */
export const SINGLETON = 'singleton-work';

/**
 * Multi-node mode, which is off unless asked for.
 *
 * With one node the lease is pure overhead and one more thing to go wrong, so
 * a single-node deployment skips it entirely and `isLeader()` is simply true.
 * Set CLUSTER_ENABLED=true when the second node exists -- and set it on
 * *both*, because a node that is not participating will happily run every
 * sweep alongside the one that is.
 */
export const clusterEnabled = () =>
  String(process.env.CLUSTER_ENABLED || '').toLowerCase() === 'true';

/**
 * Records this node, and refuses to start if its name is already taken.
 *
 * The check is the point. A duplicate CLUSTER_NODE_ID does not fail loudly on
 * its own -- it produces two leaders and doubled work -- so it is caught here,
 * at boot, where the fix is obvious and nothing has been billed twice yet.
 *
 * "Already taken" means a *live* row with the same id and a different host or
 * pid. A restart of this same process reclaims its own row, which is the
 * ordinary case and must not be an error.
 */
export function registerNode() {
  const existing = db.prepare('SELECT * FROM cluster_nodes WHERE id = ?').get(NODE_ID);
  if (existing && (existing.host !== NODE_HOST || existing.pid !== process.pid)) {
    const stale = db
      .prepare(`SELECT (last_seen_at <= datetime('now', ?)) AS gone FROM cluster_nodes WHERE id = ?`)
      .get(`-${LEASE_SECONDS} seconds`, NODE_ID);
    if (!stale?.gone) {
      throw new Error(
        `Another live node is already called "${NODE_ID}" (on ${existing.host}, pid ${existing.pid}). ` +
          'Two nodes sharing an id both believe they hold the singleton lease, so both run every ' +
          'sweep -- double invoices, double alerts, and no error anywhere. Set a distinct ' +
          'CLUSTER_NODE_ID on this host, or unset it to have one generated.',
      );
    }
  }

  db.prepare(
    `INSERT INTO cluster_nodes (id, host, pid, version, started_at, last_seen_at)
     VALUES (?,?,?,?, datetime('now'), datetime('now'))
     ON CONFLICT(id) DO UPDATE SET
       host = excluded.host, pid = excluded.pid, version = excluded.version,
       started_at = excluded.started_at, last_seen_at = excluded.last_seen_at`,
  ).run(NODE_ID, NODE_HOST, process.pid, process.env.npm_package_version || '');
  return { id: NODE_ID, host: NODE_HOST, pid: process.pid };
}

/** This node is alive. Called on the same timer that renews the lease. */
export function heartbeat() {
  db.prepare(`UPDATE cluster_nodes SET last_seen_at = datetime('now') WHERE id = ?`).run(NODE_ID);
}

/**
 * Takes the lease, or renews it if this node already holds it.
 *
 * One conditional UPDATE, which is atomic in SQLite and in Postgres alike:
 * the row moves only if this node already owns it or nobody's claim is still
 * good. `changes` is then the answer -- no read-then-write, so there is no
 * window between checking and taking.
 */
export function acquire(name = SINGLETON) {
  db.prepare(
    `INSERT OR IGNORE INTO cluster_leases (name, owner, acquired_at, renewed_at, expires_at)
     VALUES (?, '', NULL, NULL, datetime('now', '-1 second'))`,
  ).run(name);

  const info = db
    .prepare(
      `UPDATE cluster_leases
          SET owner = ?,
              acquired_at = CASE WHEN owner = ? THEN acquired_at ELSE datetime('now') END,
              renewed_at = datetime('now'),
              expires_at = datetime('now', ?)
        WHERE name = ?
          AND (owner = ? OR expires_at <= datetime('now'))`,
    )
    .run(NODE_ID, NODE_ID, `+${LEASE_SECONDS} seconds`, name, NODE_ID);
  return info.changes > 0;
}

/**
 * Does this node hold the lease *right now*?
 *
 * Read from the database every time, deliberately, rather than cached in a
 * boolean the renew timer sets. A cached flag survives the thing it is
 * supposed to track: if this process is paused past its lease -- a long GC, a
 * stalled disk, a suspended VM -- another node takes over while the flag here
 * still says true, and both do the work. Re-reading costs microseconds
 * against an open SQLite file and removes the whole class of bug.
 */
export function isLeader(name = SINGLETON) {
  if (!clusterEnabled()) return true;
  const row = db
    .prepare(
      `SELECT 1 AS ok FROM cluster_leases
        WHERE name = ? AND owner = ? AND expires_at > datetime('now')`,
    )
    .get(name, NODE_ID);
  return Boolean(row);
}

/** Gives it up on the way out, so failover is immediate rather than in 30s. */
export function release(name = SINGLETON) {
  db.prepare(
    `UPDATE cluster_leases SET owner = '', expires_at = datetime('now', '-1 second')
      WHERE name = ? AND owner = ?`,
  ).run(name, NODE_ID);
  db.prepare(`UPDATE cluster_nodes SET stopped_at = datetime('now') WHERE id = ?`).run(NODE_ID);
}

/**
 * Wraps a periodic job so it only runs on the leader.
 *
 * Leadership is checked when the work is about to run, not when the timer was
 * created. The timer was created at boot and the answer changes underneath
 * it, which is the entire point.
 */
export function leaderOnly(label, fn) {
  return async (...args) => {
    if (!isLeader()) return { skipped: 'not the leader' };
    return fn(...args);
  };
}

/**
 * Starts renewing, and says when leadership changes hands.
 *
 * `onAcquire` is the half that is easy to leave out and expensive to miss.
 * Some singleton work is not a timer -- the AMI connection is opened once at
 * boot -- so a node that starts as a follower and is later promoted would
 * hold the lease while never connecting to Asterisk. Every periodic sweep
 * would run and every call event would be missed, which is a worse state
 * than the node having stayed down: the cluster believes it has a leader.
 *
 * Called on transitions only, not on every renew, so it is safe to put
 * connection setup in it.
 */
export function startLeadership({ onAcquire = () => {}, onLose = () => {} } = {}) {
  if (!clusterEnabled()) return () => {};
  registerNode();

  let held = acquire();
  if (held) onAcquire();

  const timer = setInterval(() => {
    try {
      heartbeat();
      const now = acquire();
      if (now && !held) onAcquire();
      if (!now && held) onLose();
      held = now;
    } catch (err) {
      // A failed renew is not fatal: the lease simply expires and another
      // node takes over, which is the designed behaviour for a node whose
      // database has gone away.
      console.error(`[cluster] renew failed: ${err.message}`);
    }
  }, RENEW_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Who is out there, for the health endpoint and a human. */
export function clusterState() {
  const enabled = clusterEnabled();
  const nodes = enabled
    ? db
        .prepare(
          `SELECT id, host, pid, started_at, last_seen_at, stopped_at,
                  (last_seen_at > datetime('now', ?)) AS alive
             FROM cluster_nodes ORDER BY id`,
        )
        .all(`-${LEASE_SECONDS} seconds`)
        .map((n) => ({ ...n, alive: Boolean(n.alive) }))
    : [];
  const lease = enabled
    ? db.prepare('SELECT * FROM cluster_leases WHERE name = ?').get(SINGLETON)
    : null;
  return {
    enabled,
    node: NODE_ID,
    host: NODE_HOST,
    leader: isLeader(),
    lease_owner: lease?.owner || null,
    lease_expires_at: lease?.expires_at || null,
    lease_seconds: LEASE_SECONDS,
    nodes,
  };
}
