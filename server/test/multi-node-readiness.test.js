import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The two things a second node breaks that are not the lease.
 *
 * **The rate limiter.** It counted per process, and its own header said so:
 * "two instances behind a load balancer allow twice what one does". Fair while
 * there was one process, and it stops being fair the moment somebody adds a
 * node -- the limit silently doubles, and where that shows up is a log nobody
 * reads during an incident.
 *
 * **The media.** Recordings, voicemail and fax are files, and the failure when
 * they are not shared is per-file and invisible: node A writes a recording,
 * the balancer sends the play request to node B, node B looks on its own disk
 * and reports it missing. Half the library works depending on who answered.
 *
 * The media half is a check rather than a driver, and the test says why: most
 * of those files are written by Asterisk itself, not by this portal, so a
 * storage backend here would cover the portal's own writes and leave
 * everything MixMonitor produced exactly as unshared -- while looking solved.
 */

let dir;
let db;
let throttle;
let storage;

describe('what a second node breaks', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'multinode-'));
    process.env.DB_PATH = path.join(dir, 'm.db');
    process.env.CLUSTER_NODE_ID = 'readiness-test';
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    throttle = await import('../src/middleware/throttle.js');
    storage = await import('../src/lib/shared-storage.js');
  });

  beforeEach(() => {
    // In beforeEach, not after: cleanup that runs past a failed assertion
    // never runs, and one real failure then leaves every later test counting
    // somebody else's requests.
    delete process.env.CLUSTER_ENABLED;
    throttle.resetThrottles();
  });

  after(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.CLUSTER_ENABLED;
    delete process.env.CLUSTER_NODE_ID;
    delete process.env.MEDIA_SHARED;
  });

  /** One request against a throttled route, without an HTTP server. */
  const hit = (name = 'test', limit = 3) => {
    const mw = throttle.throttle({ name, limit, windowMs: 60_000, keyBy: () => 'one-client' });
    let err = null;
    const res = { setHeader() {} };
    mw({ ip: '1.2.3.4' }, res, (e) => { err = e ?? null; });
    return err;
  };

  // ------------------------------------------------------- the rate limiter ---

  test('the limit is counted in the database when the cluster is on', () => {
    process.env.CLUSTER_ENABLED = 'true';
    assert.equal(hit(), null);
    const row = db.prepare('SELECT * FROM rate_limits').get();
    assert.ok(row, 'nothing was written, so a second node would not see this request');
    assert.equal(row.count, 1);
  });

  test('a limit shared across nodes is not doubled by there being two', () => {
    process.env.CLUSTER_ENABLED = 'true';
    // Three allowed, and the fourth refused -- however many processes did the
    // counting. Rows written by this test are indistinguishable from rows
    // written by another node, which is the property being relied on.
    assert.equal(hit('shared', 3), null);
    assert.equal(hit('shared', 3), null);
    assert.equal(hit('shared', 3), null);
    const refused = hit('shared', 3);
    assert.ok(refused, 'the fourth request was allowed -- the limit is not being shared');
    assert.equal(refused.status, 429);
  });

  test('a request another node already counted is counted here too', () => {
    process.env.CLUSTER_ENABLED = 'true';
    // Exactly what the other node's rows look like.
    db.prepare(
      `INSERT INTO rate_limits (key, count, reset_at)
       VALUES ('other:one-client', 3, datetime('now','+60 seconds'))`,
    ).run();
    const mw = throttle.throttle({ name: 'other', limit: 3, windowMs: 60_000, keyBy: () => 'one-client' });
    let err = null;
    mw({ ip: '1.2.3.4' }, { setHeader() {} }, (e) => { err = e ?? null; });
    assert.ok(err, 'a budget spent on another node was ignored here');
  });

  test('a closed window starts again rather than staying spent', () => {
    process.env.CLUSTER_ENABLED = 'true';
    db.prepare(
      `INSERT INTO rate_limits (key, count, reset_at)
       VALUES ('rolled:one-client', 99, datetime('now','-1 second'))`,
    ).run();
    const mw = throttle.throttle({ name: 'rolled', limit: 3, windowMs: 60_000, keyBy: () => 'one-client' });
    let err = null;
    mw({ ip: '1.2.3.4' }, { setHeader() {} }, (e) => { err = e ?? null; });
    assert.equal(err, null, 'an expired window kept refusing');
    assert.equal(db.prepare("SELECT count FROM rate_limits WHERE key='rolled:one-client'").get().count, 1);
  });

  test('one node keeps counting in memory and writes nothing', () => {
    // A database write on every throttled request buys nothing when there is
    // only one counter to begin with.
    assert.equal(hit('local', 3), null);
    assert.equal(db.prepare('SELECT count(*) AS n FROM rate_limits').get().n, 0);
  });

  test('rows for closed windows are pruned', () => {
    db.prepare(
      `INSERT INTO rate_limits (key, count, reset_at) VALUES ('old', 1, datetime('now','-2 hours'))`,
    ).run();
    db.prepare(
      `INSERT INTO rate_limits (key, count, reset_at) VALUES ('live', 1, datetime('now','+1 hour'))`,
    ).run();
    assert.equal(throttle.pruneRateLimits(), 1);
    assert.ok(db.prepare("SELECT 1 FROM rate_limits WHERE key='live'").get(), 'a live window was pruned');
  });

  // -------------------------------------------------------------- the media ---

  test('a clustered node that has not confirmed shared media says so', () => {
    process.env.CLUSTER_ENABLED = 'true';
    const { problems } = storage.sharedStorageProblems({});
    const said = problems.find((p) => p.includes('MEDIA_SHARED'));
    assert.ok(said, 'nothing warned that media may be local to one node');
    // The reason matters more than the warning: somebody who does not know
    // Asterisk writes the files will reach for an S3 driver and solve nothing.
    assert.match(said, /Asterisk writes most of them/);
  });

  test('confirming it silences the warning but not the honesty about it', () => {
    process.env.CLUSTER_ENABLED = 'true';
    const out = storage.sharedStorageProblems({ MEDIA_SHARED: 'true' });
    assert.equal(out.acknowledged, true);
    assert.ok(!out.problems.some((p) => p.includes('MEDIA_SHARED')));
  });

  test('one node is not nagged about sharing anything', () => {
    const out = storage.sharedStorageProblems({});
    assert.ok(!out.problems.some((p) => p.includes('MEDIA_SHARED')));
  });

  test('a media root that is not there is a fault either way', () => {
    const { problems } = storage.sharedStorageProblems({ RECORDINGS_DIR: '/no/such/place' });
    assert.ok(problems.some((p) => p.includes('/no/such/place')));
  });

  test('the optional archive not existing is not a fault', () => {
    // A deployment that does not archive should not be told it is broken.
    const { problems } = storage.sharedStorageProblems({
      RECORDING_ARCHIVE_DIR: '/no/such/archive',
    });
    assert.ok(!problems.some((p) => p.includes('/no/such/archive')));
  });

  test('every root names who writes it, because that decides the fix', () => {
    const roots = storage.mediaRoots({});
    const recordings = roots.find((r) => r.name === 'recordings');
    assert.match(recordings.writtenBy, /Asterisk/);
  });
});
