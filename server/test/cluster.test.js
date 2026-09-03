import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The lease that decides which node does the work that must happen once.
 *
 * What is being defended is not availability -- it is **exactly-once**. Seven
 * periodic sweeps and the AMI stream are singleton work, and the failure of
 * running them twice is silent: two invoices drafted, one recording deleted
 * twice, one outbound-ceiling refusal recorded twice and alerted twice. No
 * error is raised by any of it.
 *
 * So most of these tests are about mutual exclusion under the conditions
 * where a naive implementation loses it: a lease that has expired, a node
 * that was paused past its own lease and thinks it is still leader, and two
 * nodes accidentally given the same name.
 *
 * The other node is simulated by writing its rows directly. The lease is one
 * conditional UPDATE against shared state, so a row written by this test is
 * indistinguishable from a row written by a process on another host -- which
 * is the property that makes the mechanism testable at all.
 */

let db;
let cluster;
let dir;

const OTHER = 'the-other-node';

/** The lease, as another node would leave it. */
const otherHolds = (seconds = 30) =>
  db
    .prepare(
      `INSERT INTO cluster_leases (name, owner, acquired_at, renewed_at, expires_at)
       VALUES ('singleton-work', ?, datetime('now'), datetime('now'), datetime('now', ?))
       ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at`,
    )
    // Signed, because a negative offset is how "already expired" is written
    // and `+-1 seconds` is not a modifier SQLite understands -- it returns
    // NULL, which the NOT NULL column then rejects.
    .run(OTHER, `${seconds >= 0 ? '+' : ''}${seconds} seconds`);

const lease = () => db.prepare("SELECT * FROM cluster_leases WHERE name='singleton-work'").get();

describe('the cluster lease', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cluster-'));
    process.env.DB_PATH = path.join(dir, 'c.db');
    process.env.CLUSTER_ENABLED = 'true';
    process.env.CLUSTER_NODE_ID = 'node-under-test';
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    cluster = await import('../src/lib/cluster.js');
  });

  beforeEach(() => {
    // In beforeEach rather than at the end of each test: cleanup that runs
    // after the last assertion never runs when an assertion fails, and one
    // real failure then leaves every later test reading somebody else's lease.
    db.prepare('DELETE FROM cluster_leases').run();
    db.prepare('DELETE FROM cluster_nodes').run();
    process.env.CLUSTER_ENABLED = 'true';
  });

  after(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.CLUSTER_ENABLED;
    delete process.env.CLUSTER_NODE_ID;
  });

  // ------------------------------------------------------ mutual exclusion ---

  test('an unheld lease can be taken', () => {
    assert.equal(cluster.acquire(), true);
    assert.equal(cluster.isLeader(), true);
    assert.equal(lease().owner, 'node-under-test');
  });

  test('a lease another node holds cannot be taken', () => {
    otherHolds(30);
    assert.equal(cluster.acquire(), false, 'the lease was stolen from a live holder');
    assert.equal(cluster.isLeader(), false);
    assert.equal(lease().owner, OTHER, 'the owner was overwritten');
  });

  test('a lease another node let expire can be taken', () => {
    otherHolds(-1);
    assert.equal(cluster.acquire(), true);
    assert.equal(cluster.isLeader(), true);
    assert.equal(lease().owner, 'node-under-test');
  });

  test('renewing keeps the lease and does not reset when it was acquired', () => {
    cluster.acquire();
    const first = lease().acquired_at;
    assert.equal(cluster.acquire(), true);
    assert.equal(lease().acquired_at, first, 'a renew was treated as a fresh acquisition');
  });

  // ---------------------------------------------------- the cached-flag bug ---

  test('leadership is read from the database, not remembered', () => {
    // The bug this prevents: a process paused past its own lease -- a long
    // GC, a stalled disk, a suspended VM -- comes back with a cached "I am
    // the leader" flag while another node has already taken over. Both then
    // run every sweep. isLeader() re-reads, so the answer changes underneath
    // a process that was not running.
    cluster.acquire();
    assert.equal(cluster.isLeader(), true);

    db.prepare("UPDATE cluster_leases SET expires_at = datetime('now','-1 second')").run();
    assert.equal(cluster.isLeader(), false, 'an expired lease still reported as held');

    // And it must not be reclaimed just by asking whether we are the leader.
    assert.equal(lease().owner, 'node-under-test');
  });

  test('another node taking over is visible immediately', () => {
    cluster.acquire();
    otherHolds(30);
    assert.equal(cluster.isLeader(), false, 'leadership survived being taken away');
  });

  // ------------------------------------------------------------ handing over ---

  test('release hands the lease straight back', () => {
    cluster.acquire();
    cluster.release();
    assert.equal(cluster.isLeader(), false);
    // The point of releasing rather than timing out: the next node does not
    // wait a full lease period after a planned restart.
    assert.equal(lease().owner, '');
    assert.equal(cluster.acquire(), true, 'a released lease could not be retaken');
  });

  test('releasing a lease this node does not hold takes nothing from its owner', () => {
    otherHolds(30);
    cluster.release();
    assert.equal(lease().owner, OTHER, "released another node's lease");
  });

  // -------------------------------------------------------- the shared name ---

  test('a duplicate node id is refused at boot, not discovered from a bill', () => {
    // Two processes answering to one name both believe they hold the lease,
    // because the lease is keyed by name. Both sweep. Nothing errors. It is
    // the one failure the mechanism cannot catch itself, so it is caught
    // here, where the fix is obvious.
    db.prepare(
      `INSERT INTO cluster_nodes (id, host, pid, last_seen_at)
       VALUES ('node-under-test', 'some-other-host', 9999, datetime('now'))`,
    ).run();
    assert.throws(() => cluster.registerNode(), /already called "node-under-test"/);
  });

  test('a node reclaims its own row across a restart', () => {
    // The ordinary case, and it must not look like a collision.
    const me = cluster.registerNode();
    assert.equal(me.id, 'node-under-test');
    assert.doesNotThrow(() => cluster.registerNode());
  });

  test('a dead node with the same name is not a collision', () => {
    db.prepare(
      `INSERT INTO cluster_nodes (id, host, pid, last_seen_at)
       VALUES ('node-under-test', 'a-host-that-died', 9999, datetime('now','-1 hour'))`,
    ).run();
    assert.doesNotThrow(() => cluster.registerNode());
  });

  // --------------------------------------------------------------- the gate ---

  test('leaderOnly runs the work on the leader', async () => {
    cluster.acquire();
    let ran = 0;
    await cluster.leaderOnly('x', () => { ran++; })();
    assert.equal(ran, 1);
  });

  test('leaderOnly skips the work on a follower, and says why', async () => {
    otherHolds(30);
    let ran = 0;
    const out = await cluster.leaderOnly('x', () => { ran++; })();
    assert.equal(ran, 0, 'a follower ran singleton work');
    assert.match(out.skipped, /leader/);
  });

  test('leadership is checked when the work runs, not when the timer was made', async () => {
    // The timer is created once at boot and the answer changes under it,
    // which is the entire point of the mechanism.
    cluster.acquire();
    const job = cluster.leaderOnly('x', () => 'did it');
    assert.equal(await job(), 'did it');

    otherHolds(30);
    const after = await job();
    assert.match(after.skipped, /leader/, 'the gate answered from when it was built');
  });

  // ------------------------------------------------------------ single node ---

  test('with the cluster off there is no election and the work just runs', async () => {
    process.env.CLUSTER_ENABLED = 'false';
    assert.equal(cluster.isLeader(), true, 'a single node refused to do its own work');
    let ran = 0;
    await cluster.leaderOnly('x', () => { ran++; })();
    assert.equal(ran, 1);
    // And nothing was written: the lease is overhead a single node should not
    // pay, and one more thing to go wrong.
    assert.equal(lease(), undefined);
  });

  test('the state report says which node answered and who leads', () => {
    cluster.acquire();
    const state = cluster.clusterState();
    assert.equal(state.enabled, true);
    assert.equal(state.node, 'node-under-test');
    assert.equal(state.leader, true);
    assert.equal(state.lease_owner, 'node-under-test');
  });

  test('a follower reports the leader it can see', () => {
    otherHolds(30);
    const state = cluster.clusterState();
    assert.equal(state.leader, false);
    assert.equal(state.lease_owner, OTHER, 'a follower could not name the leader');
  });
});
