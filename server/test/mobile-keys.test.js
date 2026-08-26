import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The app draws the desk phone's wall of keys.
 *
 * A softphone has no buttons beside the screen, so it has no keys of its own
 * and nothing to program. What it has is the same line as the handset on the
 * desk, and those keys are already a list somebody arranged and learned. So
 * the question this answers is not "what keys should the app have" but "which
 * handset is the one being stood in for" -- and every wrong answer to that is
 * silent, because a wall of keys always looks like a wall of keys.
 *
 * The ways it goes wrong:
 *
 *   the app picks itself, or another of the person's installs, and the wall is
 *   permanently empty on an account that has keys on the desk.
 *
 *   the fax adapter wins on age and hands back nothing, on a line whose desk
 *   phone has ten keys.
 *
 *   the keys follow the person rather than the line, so somebody handed a new
 *   extension gets the keys of a phone that no longer rings for them.
 *
 *   the answer moves. Two identical desk phones and an unstable tie-break
 *   means the wall reorders itself when an unrelated handset is added.
 */
describe('the keys the app stands in for', () => {
  let db;
  let primaryDeviceFor;
  let fullKeyPlan;
  let FEATURE_CODES;
  let tenantId;
  let userId;
  let extensionId;

  before(async () => {
    process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-')), 'test.db');
    const dbModule = await import('../src/db/index.js');
    db = dbModule.db;
    dbModule.migrate();
    ({ primaryDeviceFor } = await import('../src/lib/mobile.js'));
    ({ fullKeyPlan } = await import('../src/lib/phone-keys.js'));
    ({ FEATURE_CODES } = await import('../src/lib/feature-codes.js'));
  });

  const uniq = () => Math.random().toString(36).slice(2, 10);

  beforeEach(() => {
    const resellerId = Number(
      db.prepare('INSERT INTO resellers (name, slug) VALUES (?,?)').run('R', `r-${uniq()}`)
        .lastInsertRowid,
    );
    tenantId = Number(
      db
        .prepare('INSERT INTO tenants (reseller_id, name, slug, sip_domain) VALUES (?,?,?,?)')
        .run(resellerId, 'Acme', `acme-${uniq()}`, 'sip.example').lastInsertRowid,
    );
    userId = Number(
      db
        .prepare(
          'INSERT INTO users (email, name, password_hash, role, tenant_id) VALUES (?,?,?,?,?)',
        )
        .run(`dana-${uniq()}@example.com`, 'Dana', 'x', 'customer_user', tenantId).lastInsertRowid,
    );
    extensionId = Number(
      db
        .prepare(
          'INSERT INTO extensions (tenant_id, user_id, number, display_name) VALUES (?,?,?,?)',
        )
        .run(tenantId, userId, '1001', 'Dana').lastInsertRowid,
    );
  });

  const addDevice = ({ kind = 'desk_phone', label = kind, extension = extensionId, status = 'active' } = {}) =>
    Number(
      db
        .prepare(
          `INSERT INTO devices (tenant_id, user_id, extension_id, label, kind, sip_username,
                                sip_password, status)
           VALUES (?,?,?,?,?,?,?,?)`,
        )
        .run(tenantId, userId, extension, label, kind, `u-${uniq()}`, 'x', status).lastInsertRowid,
    );

  const addKey = (deviceId, position, kind, value, label = '') =>
    db
      .prepare(
        'INSERT INTO phone_keys (tenant_id, device_id, position, kind, value, label) VALUES (?,?,?,?,?,?)',
      )
      .run(tenantId, deviceId, position, kind, value, label);

  /** Somebody else on the account, with a handset -- so their line has state. */
  const addColleague = (number) => {
    const id = Number(
      db
        .prepare('INSERT INTO extensions (tenant_id, number, display_name) VALUES (?,?,?)')
        .run(tenantId, number, `Ext ${number}`).lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO devices (tenant_id, extension_id, label, kind, sip_username, sip_password)
       VALUES (?,?,?,?,?,?)`,
    ).run(tenantId, id, `${number} desk`, 'desk_phone', `u-${uniq()}`, 'x');
    return id;
  };

  /** The app's own install, which is what every lookup has to exclude. */
  const addApp = () => ({ id: addDevice({ kind: 'mobile', label: 'app' }), extension_id: extensionId });

  test('is the desk phone on the same line', () => {
    const desk = addDevice({ kind: 'desk_phone', label: 'Dana desk' });
    const primary = primaryDeviceFor({ id: userId, tenant_id: tenantId }, addApp());
    assert.equal(primary?.id, desk);
  });

  /**
   * The failure that makes the feature useless rather than wrong: the query
   * answers with the app, the app has no keys, and the wall is empty on an
   * account whose desk phone has ten of them.
   */
  test('is never the app itself, or another install', () => {
    const app = addApp();
    addDevice({ kind: 'mobile', label: 'their tablet' });
    assert.equal(primaryDeviceFor({ id: userId, tenant_id: tenantId }, app), null);
  });

  /**
   * `d.id != NULL` is NULL in SQL rather than true, so a null install id would
   * filter out every row and answer none. Called without one on a line that
   * plainly has a desk phone.
   */
  test('answers even when the caller names no install', () => {
    const desk = addDevice({ kind: 'desk_phone' });
    assert.equal(primaryDeviceFor({ id: userId, tenant_id: tenantId })?.id, desk);
  });

  test('prefers a desk phone to a softphone', () => {
    addDevice({ kind: 'softphone', label: 'laptop' });
    const desk = addDevice({ kind: 'desk_phone', label: 'desk' });
    assert.equal(primaryDeviceFor({ id: userId, tenant_id: tenantId }, addApp())?.id, desk);
  });

  /** A fax adapter has no keys and no screen, and would otherwise win on age. */
  test('skips the things that have no keys at all', () => {
    addDevice({ kind: 'ata', label: 'fax' });
    addDevice({ kind: 'fax_ata', label: 'fax 2' });
    addDevice({ kind: 'paging', label: 'ceiling speaker' });
    const desk = addDevice({ kind: 'desk_phone' });
    assert.equal(primaryDeviceFor({ id: userId, tenant_id: tenantId }, addApp())?.id, desk);
  });

  test('ignores a handset nobody is using', () => {
    addDevice({ kind: 'desk_phone', label: 'the one in the drawer', status: 'disabled' });
    const live = addDevice({ kind: 'desk_phone', label: 'the one on the desk' });
    assert.equal(primaryDeviceFor({ id: userId, tenant_id: tenantId }, addApp())?.id, live);
  });

  /**
   * Keys belong to a line, not to a person. Somebody handed a different
   * extension should get the keys of the phone that rings on the new one.
   */
  test('follows the line, not the person', () => {
    const other = Number(
      db
        .prepare('INSERT INTO extensions (tenant_id, user_id, number, display_name) VALUES (?,?,?,?)')
        .run(tenantId, userId, '1002', 'Dana 2').lastInsertRowid,
    );
    addDevice({ kind: 'desk_phone', label: 'old line', extension: extensionId });
    const moved = addDevice({ kind: 'desk_phone', label: 'new line', extension: other });

    const app = { id: addDevice({ kind: 'mobile' , extension: other }), extension_id: other };
    assert.equal(primaryDeviceFor({ id: userId, tenant_id: tenantId }, app)?.id, moved);
  });

  test('between two desk phones, takes the one somebody programmed', () => {
    addDevice({ kind: 'desk_phone', label: 'never touched' });
    const arranged = addDevice({ kind: 'desk_phone', label: 'the receptionist one' });
    addKey(arranged, 2, 'blf', '1002');
    assert.equal(primaryDeviceFor({ id: userId, tenant_id: tenantId }, addApp())?.id, arranged);
  });

  /** A stable tie-break, so the wall does not reorder when a handset is added. */
  test('does not move when an equal handset appears', () => {
    const first = addDevice({ kind: 'desk_phone', label: 'a' });
    const before = primaryDeviceFor({ id: userId, tenant_id: tenantId }, addApp())?.id;
    addDevice({ kind: 'desk_phone', label: 'b' });
    const after = primaryDeviceFor({ id: userId, tenant_id: tenantId }, addApp())?.id;
    assert.equal(before, first);
    assert.equal(after, first);
  });

  /**
   * An ordinary state, not a fault: somebody issued the app and no handset.
   * The app says so in those words, and can only do that if this answers null
   * rather than picking something unusable.
   */
  test('says nothing when the person has no handset but the app', () => {
    assert.equal(primaryDeviceFor({ id: userId, tenant_id: tenantId }, addApp()), null);
  });

  test('says nothing when the person has no line at all', () => {
    const stranger = Number(
      db
        .prepare('INSERT INTO users (email, name, password_hash, role, tenant_id) VALUES (?,?,?,?,?)')
        .run(`nobody-${uniq()}@example.com`, 'Nobody', 'x', 'customer_user', tenantId).lastInsertRowid,
    );
    assert.equal(primaryDeviceFor({ id: stranger, tenant_id: tenantId }), null);
  });

  /**
   * The whole point of sending fullKeyPlan rather than the rows: the app gets
   * what the phone gets, in the same positions, so a slot that is third on the
   * desk is third in the app.
   */
  test('hands over the same plan the handset is provisioned with', () => {
    addColleague('1002');
    const desk = addDevice({ kind: 'desk_phone' });
    addKey(desk, 2, 'blf', '1002', 'Marcus');
    addKey(desk, 3, 'speed_dial', '5551234', 'Front door');

    const primary = primaryDeviceFor({ id: userId, tenant_id: tenantId }, addApp());
    const plan = fullKeyPlan(primary.id);

    assert.deepEqual(
      plan.map((k) => [k.position, k.kind, k.label]),
      [
        [2, 'blf', 'Marcus'],
        [3, 'speed_dial', 'Front door'],
      ],
    );
  });

  /**
   * The three facts the app acts on, and the whole reason it needs to know
   * nothing about the sixteen kinds. A busy key dials the colleague, watches
   * their line, and sends the pickup code instead while the lamp flashes; a
   * speed dial does the first of those and neither of the others.
   */
  test('resolves each key to dial, watch and pickup', () => {
    addColleague('1002');
    const desk = addDevice({ kind: 'desk_phone' });
    addKey(desk, 2, 'blf', '1002', 'Marcus');
    addKey(desk, 3, 'speed_dial', '5551234', 'Front door');

    const [busy, speed] = fullKeyPlan(desk);

    assert.equal(busy.dial, '1002');
    assert.equal(busy.watch, '1002');
    assert.equal(busy.pickup, `${FEATURE_CODES.pickup_direct}1002`);

    assert.equal(speed.dial, '5551234');
    // No lamp and nothing to intercept: a speed dial only ever dials.
    assert.ok(!speed.watch);
    assert.ok(!speed.pickup);
  });

  /**
   * A key pointing at somebody who has left subscribes to nothing and sits
   * dark for ever. On a desk phone that is a labelled button that stopped
   * working; in the app it would be a blank tile with no explanation beside
   * it, so it is better not drawn at all.
   */
  test('leaves out a key pointing at a line that is gone', () => {
    const desk = addDevice({ kind: 'desk_phone' });
    addKey(desk, 2, 'blf', '1009', 'Whoever that was');
    addColleague('1003');
    addKey(desk, 4, 'blf', '1003', 'Still here');

    const plan = fullKeyPlan(desk);
    assert.deepEqual(plan.map((k) => k.value), ['1003']);
  });

  /**
   * A line with no handset publishes no state, so renderHints deliberately
   * writes no hint for it -- a hint naming nothing reports the line
   * permanently idle, which reads as "free" on every key watching it.
   */
  test('leaves out a line that has no handset to publish state', () => {
    const desk = addDevice({ kind: 'desk_phone' });
    // A line, but nothing registers as it.
    db.prepare(
      'INSERT INTO extensions (tenant_id, number, display_name) VALUES (?,?,?)',
    ).run(tenantId, '1004', 'Spare');
    addKey(desk, 2, 'blf', '1004', 'Spare');

    assert.deepEqual(fullKeyPlan(desk), []);
  });

  /**
   * A key pointing at a kind the app has never heard of still arrives with the
   * three facts filled in, which is what lets a new kind of key work in the
   * app on the day it is added to the portal rather than on the day the app
   * next ships.
   */
  test('a kind the app knows nothing about still resolves', () => {
    const desk = addDevice({ kind: 'desk_phone' });
    addKey(desk, 2, 'pickup_company', '', 'Grab it');

    const [key] = fullKeyPlan(desk);
    assert.equal(key.kind, 'pickup_company');
    assert.equal(key.dial, FEATURE_CODES.pickup_company);
    assert.ok(!key.watch);
  });
});
