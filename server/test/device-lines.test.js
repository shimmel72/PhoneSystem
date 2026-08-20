import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * A device rings the line of whoever holds it.
 *
 * There used to be a picker for this on the Devices form, sitting next to the
 * person the handset belongs to: two fields, one fact, and nothing making them
 * agree. A phone could be Dana's on that screen and ring somebody else's line
 * in the building, or ring nothing at all, and no screen anywhere called the
 * disagreement a fault.
 *
 * Removing the picker is only half of it, and the missing half is what these
 * tests are mostly about: the derivation has to run when somebody's *lines*
 * change too, not only when a device is assigned. Ship only the first half and
 * every handset added before its owner had an extension is stranded, with the
 * field that used to fix it now gone from the form.
 */
describe('the line a device rings as', () => {
  let db;
  let impliedExtensionFor;
  let syncDeviceLines;
  let tenantId;

  before(async () => {
    // Not ':memory:' -- db/index.js resolves DB_PATH against the server
    // directory, so that becomes a literal file called ":memory:" sitting in
    // the checkout and surviving between runs. A real temporary file is both
    // honest about what it is and actually fresh each time.
    process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-')), 'test.db');
    ({ db } = await import('../src/db/index.js'));
    const { migrate } = await import('../src/db/index.js');
    migrate();
    ({ impliedExtensionFor, syncDeviceLines } = await import('../src/lib/device-lines.js'));
  });

  /** A tenant, and nothing else -- each test builds what it needs. */
  beforeEach(() => {
    const resellerId = Number(
      db
        .prepare(`INSERT INTO resellers (name, slug) VALUES (?,?)`)
        .run('Beacon', `beacon-${Math.random().toString(36).slice(2, 8)}`).lastInsertRowid,
    );
    tenantId = Number(
      db
        .prepare(`INSERT INTO tenants (reseller_id, name, slug, sip_domain) VALUES (?,?,?,?)`)
        .run(resellerId, 'Acme', `acme-${Math.random().toString(36).slice(2, 8)}`, 'sip.example')
        .lastInsertRowid,
    );
  });

  const addUser = (name) =>
    Number(
      db
        .prepare(`INSERT INTO users (email, name, password_hash, role, tenant_id) VALUES (?,?,?,?,?)`)
        .run(`${name}-${Math.random().toString(36).slice(2, 8)}@example.com`, name, 'x', 'customer_user', tenantId)
        .lastInsertRowid,
    );

  const addLine = (userId, number, status = 'active') =>
    Number(
      db
        .prepare(
          `INSERT INTO extensions (tenant_id, user_id, number, display_name, status) VALUES (?,?,?,?,?)`,
        )
        .run(tenantId, userId, String(number), `Line ${number}`, status).lastInsertRowid,
    );

  const addDevice = (userId, extensionId = null) =>
    Number(
      db
        .prepare(
          `INSERT INTO devices (tenant_id, user_id, extension_id, label, sip_username, sip_password)
           VALUES (?,?,?,?,?,?)`,
        )
        .run(tenantId, userId, extensionId, 'Desk phone', `u-${Math.random().toString(36).slice(2, 10)}`, 'x')
        .lastInsertRowid,
    );

  const lineOf = (deviceId) =>
    db.prepare('SELECT extension_id FROM devices WHERE id = ?').get(deviceId).extension_id;

  test('a handset assigned to somebody rings the line they hold', () => {
    const dana = addUser('Dana');
    const line = addLine(dana, 1001);
    assert.equal(impliedExtensionFor(dana, tenantId), line);
  });

  test('a shared handset nobody holds rings nothing', () => {
    // A real configuration -- a lobby phone with no identity -- rather than a
    // gap, which is why it resolves rather than throwing.
    assert.equal(impliedExtensionFor(null, tenantId), null);
  });

  test('somebody with no line yet resolves to nothing rather than guessing', () => {
    assert.equal(impliedExtensionFor(addUser('New starter'), tenantId), null);
  });

  test('a person with two lines rings the one they were given first', () => {
    // Numeric order, not string order: '1002' sorts before '900' as text, and
    // picking by text would ring the wrong line for anybody whose extensions
    // differ in length.
    const dana = addUser('Dana');
    addLine(dana, 1002);
    const first = addLine(dana, 900);
    assert.equal(impliedExtensionFor(dana, tenantId), first);
  });

  test('a disabled line is not rung', () => {
    const dana = addUser('Dana');
    addLine(dana, 1001, 'disabled');
    const live = addLine(dana, 1002);
    assert.equal(impliedExtensionFor(dana, tenantId), live);
  });

  test("a line on another account is not this account's to ring", () => {
    const dana = addUser('Dana');
    addLine(dana, 1001);
    assert.equal(impliedExtensionFor(dana, tenantId + 999), null);
  });

  // ------------------------------------------------------------ syncing ---

  test('a handset added before its owner had a line picks one up later', () => {
    // The case that made the old picker necessary, and the one that would
    // strand a device now that the picker is gone: the phone was added first,
    // sat registered, and rang nothing.
    const dana = addUser('Dana');
    const phone = addDevice(dana, null);
    assert.equal(lineOf(phone), null);

    const line = addLine(dana, 1001);
    assert.equal(syncDeviceLines(tenantId, [dana]), 1);
    assert.equal(lineOf(phone), line);
  });

  test('handing a line to somebody else moves both people, not just the new one', () => {
    // The half that gets forgotten, because the screen you are looking at is
    // the new holder's -- and the old holder still has the handset in their
    // hand, ringing a line that is no longer theirs.
    const dana = addUser('Dana');
    const sam = addUser('Sam');
    const line = addLine(dana, 1001);
    const danaPhone = addDevice(dana, line);
    const samPhone = addDevice(sam, null);

    db.prepare('UPDATE extensions SET user_id = ? WHERE id = ?').run(sam, line);
    syncDeviceLines(tenantId, [dana, sam]);

    assert.equal(lineOf(danaPhone), null, "Dana's phone should stop ringing a line that is not hers");
    assert.equal(lineOf(samPhone), line, "Sam's phone should ring the line he now holds");
  });

  test('losing your only line stops your handset ringing it', () => {
    const dana = addUser('Dana');
    const line = addLine(dana, 1001);
    const phone = addDevice(dana, line);

    db.prepare('DELETE FROM extensions WHERE id = ?').run(line);
    syncDeviceLines(tenantId, [dana]);
    assert.equal(lineOf(phone), null);
  });

  test('losing one of two lines falls back to the other', () => {
    const dana = addUser('Dana');
    const first = addLine(dana, 900);
    const second = addLine(dana, 1002);
    const phone = addDevice(dana, first);

    db.prepare('DELETE FROM extensions WHERE id = ?').run(first);
    syncDeviceLines(tenantId, [dana]);
    assert.equal(lineOf(phone), second);
  });

  test('a sync that changes nothing reports nothing changed', () => {
    // So a caller can put a real number in the audit trail rather than
    // "some devices may have been updated".
    const dana = addUser('Dana');
    const line = addLine(dana, 1001);
    addDevice(dana, line);
    assert.equal(syncDeviceLines(tenantId, [dana]), 0);
  });

  test('a shared handset is left alone by a sync', () => {
    const dana = addUser('Dana');
    addLine(dana, 1001);
    const lobby = addDevice(null, null);
    syncDeviceLines(tenantId, [dana]);
    assert.equal(lineOf(lobby), null, 'a lobby phone belongs to nobody and rings nothing');
  });

  test('being handed nobody is not an error', () => {
    // Called after a change that turns out to have had no holder on either
    // side, which is ordinary rather than exceptional.
    assert.equal(syncDeviceLines(tenantId, [null, undefined]), 0);
    assert.equal(syncDeviceLines(tenantId, []), 0);
  });
});
