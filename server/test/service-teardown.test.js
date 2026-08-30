import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * What is left when somebody stops having service.
 *
 * ---------------------------------------------------------------------------
 * Why this deletes rather than releases
 *
 * Switching service off used to release the line -- user_id to NULL, the row
 * left standing as a shared line somebody could hand to the next person,
 * because a desk outlives the person at it.
 *
 * That reasoning is retired. Shared phones are Resources: created as such,
 * owned by nobody from the start. A line with a holder is only ever that
 * person's, so when they stop having service there is nothing left for it to
 * be.
 *
 * And releasing could not be made safe. The leftover row was indistinguishable
 * from a deliberate shared line, so it kept the departed person's name and
 * turned up in every handset's Contacts; kept their address on the mailbox, so
 * their voicemail still reached them; and held the number and the SIP
 * credential, so neither could be reissued to whoever replaced them.
 *
 * The login itself survives, sitting under "Without service" until somebody
 * deletes it or gives it service again -- which builds a new line rather than
 * restoring the old one.
 * ---------------------------------------------------------------------------
 */

let db;
let deleteLinesHeldBy;
let tenantId;
let resellerId;

const uniq = () => Math.random().toString(36).slice(2, 10);

before(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-teardown-'));
  process.env.DB_PATH = path.join(home, 'test.db');
  const dbModule = await import('../src/db/index.js');
  db = dbModule.db;
  dbModule.migrate();
  ({ deleteLinesHeldBy } = await import('../src/lib/line-teardown.js'));
});

beforeEach(() => {
  resellerId = Number(
    db.prepare('INSERT INTO resellers (name, slug) VALUES (?,?)').run('R', `r-${uniq()}`)
      .lastInsertRowid,
  );
  tenantId = Number(
    db
      .prepare('INSERT INTO tenants (reseller_id, name, slug, sip_domain) VALUES (?,?,?,?)')
      .run(resellerId, 'Acme', `acme-${uniq()}`, 'sip.example').lastInsertRowid,
  );
});

function person(name) {
  return Number(
    db
      .prepare('INSERT INTO users (email, name, password_hash, role, tenant_id) VALUES (?,?,?,?,?)')
      .run(`${uniq()}@acme.example`, name, 'x', 'customer_user', tenantId).lastInsertRowid,
  );
}

function lineFor(userId, number, name, tenant = null) {
  return Number(
    db
      .prepare(
        `INSERT INTO extensions (tenant_id, user_id, number, display_name, email, assigned_type, status)
         VALUES (?,?,?,?,?,'user','active')`,
      )
      .run(tenant ?? tenantId, userId, number, name, 'x@acme.example').lastInsertRowid,
  );
}

function handset(userId, extId, label, tenant = null) {
  return Number(
    db
      .prepare(
        `INSERT INTO devices (tenant_id, user_id, extension_id, label, kind, sip_username, sip_password, status)
         VALUES (?,?,?,?, 'desk', ?, ?, 'active')`,
      )
      .run(tenant ?? tenantId, userId, extId, label, `acme-${uniq()}`, 'secret').lastInsertRowid,
  );
}

const rows = (sql, ...args) => db.prepare(sql).all(...args);

describe('switching somebody’s service off', () => {
  test('takes the line, so nothing is left to list them by', () => {
    const userId = person('Talia Moreau');
    const extId = lineFor(userId, '1001', 'Talia Moreau');

    const gone = deleteLinesHeldBy(userId);

    assert.equal(rows('SELECT id FROM extensions WHERE id = ?', extId).length, 0);
    assert.equal(gone.lines.length, 1);
    assert.equal(gone.lines[0].number, '1001');
  });

  test('takes their handset and its SIP credential with it', () => {
    // Not tidiness. sip_username is UNIQUE across the platform, so a handset
    // left behind makes the number impossible to reissue -- and it is a
    // password onto the phone system, held by somebody who no longer has one.
    const userId = person('Dana Wu');
    const extId = lineFor(userId, '1002', 'Dana Wu');
    handset(userId, extId, 'Dana desk');

    deleteLinesHeldBy(userId);

    assert.equal(rows('SELECT id FROM devices WHERE user_id = ?', userId).length, 0);
  });

  test('takes the mailbox, so their voicemail stops reaching them', () => {
    const userId = person('Sam Ito');
    const extId = lineFor(userId, '1003', 'Sam Ito');
    db.prepare(
      `INSERT INTO voicemail_boxes (tenant_id, extension_id, mailbox, name, email, status)
       VALUES (?,?,?,?,?, 'active')`,
    ).run(tenantId, extId, '1003', 'Sam Ito', 'sam@acme.example');

    deleteLinesHeldBy(userId);

    assert.equal(rows('SELECT id FROM voicemail_boxes WHERE extension_id = ?', extId).length, 0);
  });

  test('leaves the login itself standing, to sit under “Without service”', () => {
    // The whole point of switching service off rather than deleting somebody:
    // the account stays, ready to be deleted or given service again.
    const userId = person('Ari Blum');
    lineFor(userId, '1004', 'Ari Blum');

    deleteLinesHeldBy(userId);

    const login = db.prepare('SELECT id, status FROM users WHERE id = ?').get(userId);
    assert.ok(login, 'the login survives');
    assert.equal(login.status, 'active');
  });

  test('takes every line they held, not just the first', () => {
    const userId = person('Jo Park');
    const first = lineFor(userId, '1005', 'Jo Park');
    const second = lineFor(userId, '1006', 'Jo Park');

    const gone = deleteLinesHeldBy(userId);

    assert.equal(gone.lines.length, 2);
    for (const id of [first, second]) {
      assert.equal(rows('SELECT id FROM extensions WHERE id = ?', id).length, 0);
    }
  });

  test('frees the number, so it can be given to whoever replaces them', () => {
    // The failure this prevents is not obvious: the old row still held the
    // number under UNIQUE (tenant_id, number), so reissuing it was refused
    // with nothing on any screen owning up to holding it.
    const userId = person('Kit Rowe');
    lineFor(userId, '1007', 'Kit Rowe');

    deleteLinesHeldBy(userId);

    const replacement = person('New Starter');
    assert.doesNotThrow(() => lineFor(replacement, '1007', 'New Starter'));
  });

  test('leaves a Resource alone, because nobody holds it', () => {
    // A lobby phone, a conference room. Owned by nobody from the start, which
    // is exactly what distinguishes it from a line whose holder has gone.
    const userId = person('Rae Lin');
    lineFor(userId, '1008', 'Rae Lin');
    const lobby = Number(
      db
        .prepare(
          `INSERT INTO extensions (tenant_id, user_id, number, display_name, assigned_type, kind, status)
           VALUES (?, NULL, ?, ?, 'user', 'virtual', 'active')`,
        )
        .run(tenantId, '1009', 'Lobby Phone').lastInsertRowid,
    );

    deleteLinesHeldBy(userId);

    const still = db.prepare('SELECT display_name FROM extensions WHERE id = ?').get(lobby);
    assert.equal(still?.display_name, 'Lobby Phone');
  });

  test('scoped to one company when a tenant is named', () => {
    // A reseller's administrator holds lines at several companies. Being taken
    // off one must not take their phone away at the others.
    const userId = person('Nia Cole');
    const here = lineFor(userId, '1010', 'Nia Cole');
    const otherTenant = Number(
      db
        .prepare('INSERT INTO tenants (reseller_id, name, slug, sip_domain) VALUES (?,?,?,?)')
        .run(resellerId, 'Other', `other-${uniq()}`, 'sip.other').lastInsertRowid,
    );
    const elsewhere = lineFor(userId, '2010', 'Nia Cole', otherTenant);

    deleteLinesHeldBy(userId, tenantId);

    assert.equal(rows('SELECT id FROM extensions WHERE id = ?', here).length, 0);
    const kept = db.prepare('SELECT user_id FROM extensions WHERE id = ?').get(elsewhere);
    assert.equal(kept?.user_id, userId, 'their line at the other company is untouched');
  });
});
