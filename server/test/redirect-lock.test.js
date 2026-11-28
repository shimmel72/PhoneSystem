import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * One thing at a time per MAC.
 *
 * Registering a handset and taking its registration away are each "ask the
 * vendor, then write down the answer", and several things do one or the
 * other. Two of them part-way through for the same MAC is how the row and the
 * vendor end up disagreeing, so they take turns -- within a process by a
 * queue, across processes by a lease in the database.
 *
 * What is asserted here is the turn-taking itself. What the callers do with
 * their turn is in device-redirect.test.js.
 */

let db;
let lock;
let NODE_ID;

const tick = (ms = 0) => new Promise((resolve) => { setTimeout(resolve, ms); });
const leases = () => db.prepare("SELECT name, owner FROM cluster_leases WHERE name LIKE 'redirect:%'").all();

/** Something that takes its turn, says when it started, and finishes when told to. */
function job(log, name) {
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const run = async () => {
    log.push(`${name} started`);
    await done;
    log.push(`${name} finished`);
    return name;
  };
  return { run, finish };
}

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redirect-lock-'));
  process.env.DB_PATH = path.join(dir, 'test.db');
  process.env.SECRET_KEY = 'k'.repeat(48);
  const dbmod = await import('../src/db/index.js');
  db = dbmod.db;
  dbmod.migrate();
  lock = await import('../src/lib/redirect-lock.js');
  ({ NODE_ID } = await import('../src/lib/cluster.js'));
});

beforeEach(() => {
  delete process.env.CLUSTER_ENABLED;
  db.prepare("DELETE FROM cluster_leases WHERE name LIKE 'redirect:%'").run();
});

after(() => {
  delete process.env.CLUSTER_ENABLED;
});

describe('within one process', () => {
  test('the second waits until the first has finished, in the order they asked', async () => {
    const log = [];
    const a = job(log, 'a');
    const b = job(log, 'b');
    const first = lock.withRedirectLock('001565000001', a.run);
    const second = lock.withRedirectLock('001565000001', b.run);
    await tick();
    assert.deepEqual(log, ['a started'], 'the second started while the first was part-way through');

    a.finish();
    await first;
    await tick();
    assert.deepEqual(log, ['a started', 'a finished', 'b started']);
    b.finish();
    assert.equal(await second, 'b');
  });

  test('the same handset is one key however its MAC was typed', async () => {
    const log = [];
    const a = job(log, 'a');
    const b = job(log, 'b');
    const first = lock.withRedirectLock('00:15:65:AA:BB:01', a.run);
    const second = lock.withRedirectLock('001565aabb01', b.run);
    await tick();
    assert.deepEqual(log, ['a started']);
    a.finish();
    b.finish();
    await Promise.all([first, second]);
  });

  test('a different MAC does not wait', async () => {
    const log = [];
    const a = job(log, 'a');
    const b = job(log, 'b');
    const first = lock.withRedirectLock('001565000002', a.run);
    const second = lock.withRedirectLock('001565000003', b.run);
    await tick();
    assert.deepEqual(log, ['a started', 'b started']);
    a.finish();
    b.finish();
    await Promise.all([first, second]);
  });

  test('one that throws does not hold up the ones behind it', async () => {
    // The queue is what everything for this MAC goes through from now on. A
    // vendor refusing one registration must not be the end of that handset.
    const failing = lock.withRedirectLock('001565000004', async () => { throw new Error('refused'); });
    const next = lock.withRedirectLock('001565000004', async () => 'ran');
    await assert.rejects(failing, /refused/);
    assert.equal(await next, 'ran');
  });

  test('something holding a MAC can call something else that asks for the same one', async () => {
    // The drain calls the forget; a sync registers again. Neither may wait for
    // itself.
    const res = await lock.withRedirectLock('001565000005', () =>
      lock.withRedirectLock('001565000005', async () => 'inner ran'));
    assert.equal(res, 'inner ran');
  });

  test('with no MAC there is nothing to take turns over', async () => {
    assert.equal(await lock.withRedirectLock('', async () => 'ran'), 'ran');
    assert.equal(await lock.withRedirectLock(null, async () => 'ran'), 'ran');
  });

  test('one node writes nothing to the database for it', async () => {
    await lock.withRedirectLock('001565000006', async () => {
      assert.deepEqual(leases(), []);
    });
  });
});

describe('across processes', () => {
  /** A lease as another node would hold it, good for this many seconds. */
  const heldElsewhere = (mac, seconds) =>
    db.prepare(
      `INSERT INTO cluster_leases (name, owner, acquired_at, renewed_at, expires_at)
       VALUES (?, 'another-node', datetime('now'), datetime('now'),
               strftime('%Y-%m-%d %H:%M:%f', 'now', ?))`,
    ).run(`redirect:${mac}`, `+${seconds} seconds`);

  test('the lease is held for the length of the turn and given back after', async () => {
    process.env.CLUSTER_ENABLED = 'true';
    await lock.withRedirectLock('001565000010', async () => {
      assert.deepEqual(leases(), [{ name: 'redirect:001565000010', owner: NODE_ID }]);
    });
    assert.deepEqual(leases(), [], 'a finished turn left its lease behind');
  });

  test('a turn another node is part-way through is waited for', async () => {
    process.env.CLUSTER_ENABLED = 'true';
    heldElsewhere('001565000011', 60);
    let ran = false;
    const waiting = lock.withRedirectLock('001565000011', async () => { ran = true; }, { pollMs: 10 });
    await tick(80);
    assert.equal(ran, false, 'it went ahead while another node held the MAC');

    // The other node finishes.
    db.prepare("DELETE FROM cluster_leases WHERE name = 'redirect:001565000011'").run();
    await waiting;
    assert.equal(ran, true);
  });

  test('a node that died holding one does not hold the handset up for ever', async () => {
    process.env.CLUSTER_ENABLED = 'true';
    heldElsewhere('001565000012', 0.2);
    let ran = false;
    await lock.withRedirectLock('001565000012', async () => { ran = true; }, { pollMs: 10 });
    assert.equal(ran, true);
    assert.deepEqual(leases(), []);
  });

  test('a lease that lapsed and was taken by another node is not given back on its behalf', async () => {
    // This node overran its time; another took the MAC. Releasing "the" lease
    // then would let a third in while the second was still working.
    process.env.CLUSTER_ENABLED = 'true';
    await lock.withRedirectLock('001565000013', async () => {
      db.prepare("UPDATE cluster_leases SET owner = 'another-node' WHERE name = 'redirect:001565000013'").run();
    });
    assert.deepEqual(leases(), [{ name: 'redirect:001565000013', owner: 'another-node' }]);
  });

  test('it gives up waiting in the end, and goes ahead', async () => {
    // A registration that never happens is worse than one that might overlap.
    process.env.CLUSTER_ENABLED = 'true';
    heldElsewhere('001565000014', 600);
    let ran = false;
    await lock.withRedirectLock('001565000014', async () => { ran = true; }, { leaseSeconds: 0.1, pollMs: 10 });
    assert.equal(ran, true);
    // And leaves the other node's lease exactly as it found it.
    assert.deepEqual(leases(), [{ name: 'redirect:001565000014', owner: 'another-node' }]);
  });

  test('the periodic-work lease is a different one and is not touched', async () => {
    process.env.CLUSTER_ENABLED = 'true';
    db.prepare(
      `INSERT OR REPLACE INTO cluster_leases (name, owner, acquired_at, renewed_at, expires_at)
       VALUES ('singleton-work', 'another-node', datetime('now'), datetime('now'), datetime('now', '+30 seconds'))`,
    ).run();
    await lock.withRedirectLock('001565000015', async () => {});
    assert.equal(
      db.prepare("SELECT owner FROM cluster_leases WHERE name = 'singleton-work'").get().owner,
      'another-node',
    );
  });
});
