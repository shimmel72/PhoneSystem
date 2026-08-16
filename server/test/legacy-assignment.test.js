import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Retiring extensions that only pointed at something else.
 *
 * Every row this touches is somebody's working phone number, so the tests are
 * mostly about the cases it must NOT delete.
 */

let dir;
let db;
let migrate;

describe('legacy assignment migration', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-'));
    process.env.DB_PATH = path.join(dir, 'test.db');
    const mod = await import('../src/db/index.js');
    db = mod.db;
    migrate = mod.migrate;
    migrate();

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'N','n')").run();
    db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
    db.prepare("INSERT INTO ring_groups (id,tenant_id,name,number) VALUES (1,1,'Sales','2000')").run();
    // A group with no number of its own: it was only ever reached through the
    // extension that is about to be deleted.
    db.prepare("INSERT INTO ring_groups (id,tenant_id,name,number) VALUES (2,1,'Support','')").run();
    db.prepare("INSERT INTO queues (id,tenant_id,name,number) VALUES (1,1,'Billing','3000')").run();

    db.prepare(
      `INSERT INTO extensions (id,tenant_id,number,display_name,assigned_type,assigned_id)
       VALUES (1,1,'2000','Sales','ring_group',1),
              (2,1,'2100','Support','ring_group',2),
              (3,1,'3000','Billing','queue',1),
              (4,1,'2900','Gone','ring_group',99),
              (5,1,'2800','Mailbox','voicemail',1)`,
    ).run();
    db.prepare(
      `INSERT INTO extensions (id,tenant_id,number,display_name,assigned_type)
       VALUES (6,1,'1001','Dana','user')`,
    ).run();
    // A DID reaching the group through the extension row.
    db.prepare(
      `INSERT INTO dids (id,reseller_id,tenant_id,e164,status,destination_type,destination_id)
       VALUES (1,1,1,'+12125550100','active','extension',1)`,
    ).run();

    migrate();
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('a redundant line is retired', async () => {
    assert.equal(db.prepare('SELECT 1 FROM extensions WHERE id=1').get(), undefined);
    assert.equal(db.prepare('SELECT 1 FROM extensions WHERE id=3').get(), undefined);
  });

  test('its number now points at what it actually rings', async () => {
    // The step that matters most: an inbound number left pointing at a
    // deleted row stops landing, and nothing on any screen would say why.
    const did = db.prepare('SELECT destination_type, destination_id FROM dids WHERE id=1').get();
    assert.equal(did.destination_type, 'ring_group');
    assert.equal(did.destination_id, 1);
  });

  test('a target with no number of its own inherits it', async () => {
    // Otherwise internal dialling of 2100 would simply stop working.
    assert.equal(db.prepare('SELECT number FROM ring_groups WHERE id=2').get().number, '2100');
    assert.equal(db.prepare('SELECT 1 FROM extensions WHERE id=2').get(), undefined);
  });

  test('a line pointing at something deleted is left alone', async () => {
    // This one cannot be reasoned about, so it is not touched. Deleting it
    // would take 2900 out of service on the strength of a guess.
    assert.ok(db.prepare('SELECT 1 FROM extensions WHERE id=4').get());
  });

  test('voicemail and person lines are untouched', async () => {
    // Neither is redundant: no other row carries those numbers.
    assert.ok(db.prepare('SELECT 1 FROM extensions WHERE id=5').get());
    assert.ok(db.prepare('SELECT 1 FROM extensions WHERE id=6').get());
  });

  test('running it again changes nothing', async () => {
    const before = db.prepare('SELECT count(*) AS n FROM extensions').get().n;
    migrate();
    assert.equal(db.prepare('SELECT count(*) AS n FROM extensions').get().n, before);
  });
});

/**
 * A number outlives whatever answered it.
 *
 * Deleting a ring group used to be refused while a number pointed at it, which
 * left "go and re-point every number first" as the only way forward -- work
 * the system can do itself, from an error that did not say which numbers.
 */
describe('deleting something a number rings', () => {
  let db2;
  let dir2;
  let migrate2;

  before(async () => {
    dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'release-'));
    process.env.DB_PATH = path.join(dir2, 'r.db');
    const mod = await import(`../src/db/index.js?release=${Date.now()}`);
    db2 = mod.db;
    migrate2 = mod.migrate;
    migrate2();
    db2.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'N','n')").run();
    db2.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'A','a','a.x')").run();
  });

  after(() => fs.rmSync(dir2, { recursive: true, force: true }));

  test('a number left pointing at a deleted thing comes back as unassigned', async () => {
    db2.prepare("INSERT INTO ring_groups (id,tenant_id,name,number) VALUES (7,1,'Gone','2500')").run();
    db2.prepare(
      `INSERT INTO dids (id,reseller_id,tenant_id,e164,status,destination_type,destination_id)
       VALUES (9,1,1,'+12125550199','active','ring_group',7)`,
    ).run();
    // Deleted behind the application's back, which is what a stale database
    // from before releaseNumbers() looks like.
    db2.prepare('DELETE FROM ring_groups WHERE id = 7').run();

    migrate2();
    const did = db2.prepare('SELECT destination_type, destination_id, status FROM dids WHERE id=9').get();
    assert.equal(did.destination_type, 'unrouted');
    assert.equal(did.destination_id, null);
    // Released, never deleted: it is still the account's number.
    assert.equal(did.status, 'active');
  });
});
