import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Retention that actually deletes.
 *
 * The settings existed and were editable for a commit before anything acted on
 * them, which is the worst state for a policy to be in: somebody sets "delete
 * after 30 days", believes it, and a year of recorded voices stays on the
 * disk. These are the tests that make the promise real.
 */

let dir;
let db;
let sweepVoicemail;
let sweepRecordings;

const daysAgo = (n) => new Date(Date.now() - n * 86400_000).toISOString();

describe('retention sweeps', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-'));
    process.env.DB_PATH = path.join(dir, 'test.db');
    process.env.VOICEMAIL_DIR = path.join(dir, 'vm');
    process.env.RECORDING_DIR = path.join(dir, 'rec');

    const mod = await import('../src/db/index.js');
    db = mod.db;
    mod.migrate();
    ({ sweepExpired: sweepVoicemail } = await import('../src/services/voicemail.js'));
    ({ sweepExpired: sweepRecordings } = await import('../src/services/recording.js'));

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'N','n')").run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')",
    ).run();
    db.prepare(
      `INSERT INTO extensions (id,tenant_id,number,display_name,recording_retention_days)
       VALUES (1,1,'1001','Dana',30), (2,1,'1002','Kai',0)`,
    ).run();
    db.prepare(
      `INSERT INTO voicemail_boxes (id,tenant_id,extension_id,mailbox,retention_days)
       VALUES (1,1,1,'1001',30), (2,1,2,'1002',0)`,
    ).run();
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('a message past its mailbox retention is deleted, heard or not', async () => {
    // Deliberately unheard. The existing sweep only ever touched messages
    // somebody had played, so an unheard message was kept forever -- which is
    // the opposite of what "delete after 30 days" says.
    db.prepare(
      `INSERT INTO voicemail_messages (id,tenant_id,box_id,path,received_at,status)
       VALUES (1,1,1,'a.wav',?,'stored'), (2,1,1,'b.wav',?,'stored')`,
    ).run(daysAgo(40), daysAgo(5));

    const res = sweepVoicemail();
    assert.ok(res.removed >= 1);

    const rows = db.prepare('SELECT id,status,deleted_by FROM voicemail_messages ORDER BY id').all();
    assert.equal(rows[0].status, 'deleted', 'a 40-day-old message survived a 30-day policy');
    assert.equal(rows[0].deleted_by, 'retention');
    assert.equal(rows[1].status, 'stored', 'a 5-day-old message was deleted early');
  });

  test('a mailbox set to keep forever keeps forever', async () => {
    db.prepare(
      `INSERT INTO voicemail_messages (id,tenant_id,box_id,path,received_at,status)
       VALUES (3,1,2,'c.wav',?,'stored')`,
    ).run(daysAgo(400));

    sweepVoicemail();
    assert.equal(db.prepare('SELECT status FROM voicemail_messages WHERE id=3').get().status, 'stored');
  });

  test("a recording past its line's retention is deleted", async () => {
    db.prepare(
      `INSERT INTO recordings (id,tenant_id,extension_id,extension_number,path,started_at,status)
       VALUES (1,1,1,'1001','r1.wav',?,'stored'), (2,1,1,'1001','r2.wav',?,'stored')`,
    ).run(daysAgo(45), daysAgo(2));

    sweepRecordings();
    const rows = db.prepare('SELECT id,status FROM recordings WHERE id IN (1,2) ORDER BY id').all();
    assert.equal(rows[0].status, 'deleted');
    assert.equal(rows[1].status, 'stored');
  });

  test('a legal hold outlives the retention policy', async () => {
    // A hold exists precisely to survive a schedule. Deleting held audio on a
    // timer would be worse than having no schedule at all.
    db.prepare(
      `INSERT INTO recordings (id,tenant_id,extension_id,extension_number,path,started_at,status,legal_hold)
       VALUES (3,1,1,'1001','r3.wav',?,'stored',1)`,
    ).run(daysAgo(500));

    sweepRecordings();
    assert.equal(db.prepare('SELECT status FROM recordings WHERE id=3').get().status, 'stored');
  });

  test('a recording whose line was deleted still ages out', async () => {
    // extension_id is ON DELETE SET NULL, so decommissioning a desk used to
    // make its recordings immortal: no line to read a policy from, and the
    // account sweep only touches rows whose expires_at was stamped. An
    // orphan falls back to the account's retention instead.
    db.prepare(`INSERT INTO recording_settings (tenant_id, retention_days) VALUES (1, 60)
         ON CONFLICT(tenant_id) DO UPDATE SET retention_days = 60`).run();
    db.prepare(
      `INSERT INTO recordings (id,tenant_id,extension_id,extension_number,path,started_at,status)
       VALUES (5,1,NULL,'','orphan.wav',?,'stored'), (6,1,NULL,'','fresh.wav',?,'stored')`,
    ).run(daysAgo(90), daysAgo(10));

    sweepRecordings();
    assert.equal(
      db.prepare('SELECT status FROM recordings WHERE id=5').get().status,
      'deleted',
      'a 90-day-old orphan survived a 60-day account policy',
    );
    assert.equal(db.prepare('SELECT status FROM recordings WHERE id=6').get().status, 'stored');
  });

  test('an orphan still carrying its number uses that line’s policy', async () => {
    // The line was deleted and remade, so the id is gone but the number still
    // names a real desk with a real policy. Its own 30 days, not the
    // account's 60.
    db.prepare(
      `INSERT INTO recordings (id,tenant_id,extension_id,extension_number,path,started_at,status)
       VALUES (7,1,NULL,'1001','renamed.wav',?,'stored')`,
    ).run(daysAgo(40));

    sweepRecordings();
    assert.equal(db.prepare('SELECT status FROM recordings WHERE id=7').get().status, 'deleted');
  });

  test('a held orphan is still held', async () => {
    db.prepare(
      `INSERT INTO recordings (id,tenant_id,extension_id,extension_number,path,started_at,status,legal_hold)
       VALUES (8,1,NULL,'','held-orphan.wav',?,'stored',1)`,
    ).run(daysAgo(900));

    sweepRecordings();
    assert.equal(db.prepare('SELECT status FROM recordings WHERE id=8').get().status, 'stored');
  });

  test('a mailbox following the account uses the account default', async () => {
    db.prepare('UPDATE tenants SET voicemail_retention_days = 45 WHERE id = 1').run();
    db.prepare(
      `INSERT INTO voicemail_boxes (id,tenant_id,mailbox,retention_days) VALUES (3,1,'1003',-1)`,
    ).run();
    db.prepare(
      `INSERT INTO voicemail_messages (id,tenant_id,box_id,path,received_at,status)
       VALUES (10,1,3,'d.wav',?,'stored'), (11,1,3,'e.wav',?,'stored')`,
    ).run(daysAgo(60), daysAgo(10));

    sweepVoicemail();
    assert.equal(db.prepare('SELECT status FROM voicemail_messages WHERE id=10').get().status, 'deleted');
    assert.equal(db.prepare('SELECT status FROM voicemail_messages WHERE id=11').get().status, 'stored');
  });

  test('"never" is not the same answer as "follow the account"', async () => {
    // The whole reason -1 exists. 0 is a deliberate "keep these", and reading
    // it as "follow the account" would delete somebody's messages once,
    // quietly, on the upgrade that introduced the account default.
    db.prepare('UPDATE tenants SET voicemail_retention_days = 45 WHERE id = 1').run();
    db.prepare(
      `INSERT INTO voicemail_messages (id,tenant_id,box_id,path,received_at,status)
       VALUES (12,1,2,'never.wav',?,'stored')`,
    ).run(daysAgo(500));

    sweepVoicemail();
    assert.equal(
      db.prepare('SELECT status FROM voicemail_messages WHERE id=12').get().status,
      'stored',
      'a mailbox set to never was swept by the account default',
    );
  });

  test('a line following the account uses the account recording default', async () => {
    // Its own line, not one another test depends on -- these share a database.
    db.prepare(`INSERT INTO extensions (id,tenant_id,number,display_name,recording_retention_days)
       VALUES (3,1,'1003','Rae',-1)`).run();
    db.prepare(
      `INSERT INTO recordings (id,tenant_id,extension_id,extension_number,path,started_at,status)
       VALUES (9,1,3,'1003','follow.wav',?,'stored')`,
    ).run(daysAgo(70));

    // The account is on 60 from the orphan test above.
    sweepRecordings();
    assert.equal(db.prepare('SELECT status FROM recordings WHERE id=9').get().status, 'deleted');
  });

  test('a line set to keep forever keeps forever', async () => {
    db.prepare(
      `INSERT INTO recordings (id,tenant_id,extension_id,extension_number,path,started_at,status)
       VALUES (4,1,2,'1002','r4.wav',?,'stored')`,
    ).run(daysAgo(900));

    sweepRecordings();
    assert.equal(db.prepare('SELECT status FROM recordings WHERE id=4').get().status, 'stored');
  });
});
