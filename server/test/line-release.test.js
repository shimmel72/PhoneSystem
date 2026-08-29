import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * What a line looks like after the person who held it stops holding it.
 *
 * ---------------------------------------------------------------------------
 * The bug this exists for
 *
 * Switching somebody's service off releases their line instead of deleting
 * it, on purpose: the mailbox and the handsets survive as a shared line
 * somebody can hand to the next person, because a desk outlives the person at
 * it.
 *
 * But releasing only cleared `user_id`. display_name still said "Talia
 * Moreau", so the portal filed her under "Without service" on its Users page
 * while every handset in the company went on listing her in Contacts -- the
 * directory is built from extensions, and the extension still had her name on
 * it. Tapping it rang a desk she no longer sat at.
 *
 * It could not be filtered downstream either, and that is the part worth
 * keeping: a released line and a lobby phone are the same row shape. Any rule
 * a client applied to hide one would have hidden the other, and a directory
 * that loses its conference rooms is a worse bug than the one being fixed.
 *
 * So the identity goes when the holder goes, and these assertions are on the
 * row, not on any screen.
 * ---------------------------------------------------------------------------
 */

let db;
let releaseLinesHeldBy;
let tenantId;

const uniq = () => Math.random().toString(36).slice(2, 10);

before(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-release-'));
  process.env.DB_PATH = path.join(home, 'test.db');
  const dbModule = await import('../src/db/index.js');
  db = dbModule.db;
  dbModule.migrate();
  ({ releaseLinesHeldBy } = await import('../src/lib/line-teardown.js'));
});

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
});

/** A person, and a line they hold. */
function personWithLine(number, name, email) {
  const userId = Number(
    db
      .prepare(
        'INSERT INTO users (email, name, password_hash, role, tenant_id) VALUES (?,?,?,?,?)',
      )
      .run(email, name, 'x', 'customer_user', tenantId).lastInsertRowid,
  );
  const extId = Number(
    db
      .prepare(
        `INSERT INTO extensions (tenant_id, user_id, number, display_name, email, assigned_type, status)
         VALUES (?,?,?,?,?,'user','active')`,
      )
      .run(tenantId, userId, number, name, email).lastInsertRowid,
  );
  return { userId, extId };
}

const lineRow = (id) => db.prepare('SELECT * FROM extensions WHERE id = ?').get(id);

describe('releasing a line from the person who held it', () => {
  test('takes their name off it, so nothing goes on advertising them', () => {
    const { userId, extId } = personWithLine('1001', 'Talia Moreau', 'talia@acme.example');
    assert.equal(lineRow(extId).display_name, 'Talia Moreau');

    releaseLinesHeldBy(userId);

    const after = lineRow(extId);
    assert.equal(after.user_id, null, 'the line is let go');
    assert.notEqual(after.display_name, 'Talia Moreau');
    // Named after the number it is, which is what it now is.
    assert.equal(after.display_name, 'Extension 1001');
    assert.equal(after.email, '', 'and does not keep forwarding to her');
  });

  test('leaves the line in service, because a desk outlives the person at it', () => {
    // The release is deliberately not a teardown. If this ever starts
    // disabling the row, a company loses the handset on the desk as well as
    // the person -- which is the opposite of what releasing is for.
    const { userId, extId } = personWithLine('1002', 'Dana Wu', 'dana@acme.example');
    releaseLinesHeldBy(userId);

    const after = lineRow(extId);
    assert.equal(after.status, 'active');
    assert.equal(after.assigned_type, 'user', 'still a line that rings its devices');
  });

  test('releases every line they held, not just the first', () => {
    // One person, two lines -- a desk phone and a softphone. The release used
    // to let go of both while only the first had its number unrouted, so the
    // second was orphaned with a DID still claiming to point at it.
    const { userId, extId } = personWithLine('1003', 'Sam Ito', 'sam@acme.example');
    const second = Number(
      db
        .prepare(
          `INSERT INTO extensions (tenant_id, user_id, number, display_name, email, assigned_type, status)
           VALUES (?,?,?,?,?,'user','active')`,
        )
        .run(tenantId, userId, '1004', 'Sam Ito', 'sam@acme.example').lastInsertRowid,
    );

    const released = releaseLinesHeldBy(userId);

    assert.equal(released, 2);
    for (const id of [extId, second]) {
      assert.equal(lineRow(id).user_id, null);
      assert.notEqual(lineRow(id).display_name, 'Sam Ito');
    }
  });

  test('a line named after what answers it keeps its name', () => {
    // A ring group's line is called "Support", not after whoever happened to
    // hold the row. Stripping that would rename the company's own menu.
    const userId = Number(
      db
        .prepare('INSERT INTO users (email, name, password_hash, role, tenant_id) VALUES (?,?,?,?,?)')
        .run(`rg-${uniq()}@acme.example`, 'Holder', 'x', 'customer_user', tenantId).lastInsertRowid,
    );
    const extId = Number(
      db
        .prepare(
          `INSERT INTO extensions (tenant_id, user_id, number, display_name, assigned_type, assigned_id, status)
           VALUES (?,?,?,?, 'ring_group', 7, 'active')`,
        )
        .run(tenantId, userId, '2000', 'Support').lastInsertRowid,
    );

    releaseLinesHeldBy(userId);

    const after = lineRow(extId);
    assert.equal(after.user_id, null, 'still let go');
    assert.equal(after.display_name, 'Support', 'but not renamed');
  });

  test('scoped to one company when a tenant is named', () => {
    // A reseller's administrator can hold lines in several companies. Taking
    // them off one must not release the others.
    const { userId, extId } = personWithLine('1005', 'Ari Blum', 'ari@acme.example');
    const otherTenant = Number(
      db
        .prepare('INSERT INTO tenants (reseller_id, name, slug, sip_domain) VALUES (?,?,?,?)')
        .run(1, 'Other', `other-${uniq()}`, 'sip.other').lastInsertRowid,
    );
    const elsewhere = Number(
      db
        .prepare(
          `INSERT INTO extensions (tenant_id, user_id, number, display_name, assigned_type, status)
           VALUES (?,?,?,?, 'user','active')`,
        )
        .run(otherTenant, userId, '3001', 'Ari Blum').lastInsertRowid,
    );

    releaseLinesHeldBy(userId, tenantId);

    assert.equal(lineRow(extId).user_id, null);
    assert.equal(lineRow(elsewhere).user_id, userId, 'their other company is untouched');
    assert.equal(lineRow(elsewhere).display_name, 'Ari Blum');
  });
});
