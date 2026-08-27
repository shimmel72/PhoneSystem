import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Whose call was it?
 *
 * ---------------------------------------------------------------------------
 * The report
 *
 * "Recent calls should show external calls as well. Incoming and outgoing."
 *
 * The Recents tab asked the portal for one line's history and got only
 * internal calls. The filter was `src = ? OR dst = ?` with the person's
 * extension, and for a call that leaves the building neither column holds it:
 *
 *   inbound   src is the outside caller, dst is the DID they dialled. The
 *             extension that answered is named in no column at all -- it is on
 *             DestinationChannel, which the CDR path read and discarded while
 *             the recordings path fifty lines away used it to file the
 *             recording against the right person.
 *
 *   outbound  the dialplan Sets CALLERID(num) to the account's presented
 *             number before the call leaves, so src is a DID as well. The
 *             extension is captured into CALLER_LINE, which never reaches
 *             cdr_manager.
 *
 *   internal  the extension is at both ends, and matched. Which is why the tab
 *             looked like it worked rather than like it was broken.
 *
 * So the fix is a column that names the line, and these tests are written
 * against the query the app actually issues rather than against the column, so
 * they would fail the same way the tab did.
 * ---------------------------------------------------------------------------
 */

let db;
let tenantId;

const uniq = () => Math.random().toString(36).slice(2, 10);

before(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-cdr-'));
  process.env.DB_PATH = path.join(home, 'test.db');
  const dbModule = await import('../src/db/index.js');
  db = dbModule.db;
  dbModule.migrate();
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

const addCdr = ({ src, dst, direction, line = '' }) =>
  db
    .prepare(
      `INSERT INTO cdrs (tenant_id, uniqueid, calldate, clid, src, dst, direction, channel,
                         disposition, duration, billsec, line_extension)
       VALUES (?,?,?,?,?,?,?,?,'ANSWERED',10,8,?)`,
    )
    .run(tenantId, uniq(), '2026-08-27 10:00:00', `"${src}" <${src}>`, src, dst, direction, '', line);

/** Exactly the predicate routes/cdrs.js builds for ?extension=. */
const mine = (extension) =>
  db
    .prepare(
      `SELECT direction FROM cdrs
        WHERE tenant_id = ?
          AND (line_extension = ?
               OR (line_extension = '' AND (src = ? OR dst = ?)))
        ORDER BY id`,
    )
    .all(tenantId, extension, extension, extension)
    .map((r) => r.direction);

describe('one line’s call history', () => {
  /** The reported symptom, as one assertion. */
  test('includes external calls in both directions', () => {
    addCdr({ src: '12125551234', dst: '18005550100', direction: 'inbound', line: '1001' });
    addCdr({ src: '18005550100', dst: '13125559999', direction: 'outbound', line: '1001' });
    addCdr({ src: '1001', dst: '1002', direction: 'internal', line: '1001' });

    assert.deepEqual(mine('1001').sort(), ['inbound', 'internal', 'outbound']);
  });

  /**
   * The old filter, stated as what it could and could not see. If this ever
   * passes for the external rows again, the column has stopped being written.
   */
  test('finds an inbound call whose dst is a DID, which src/dst never could', () => {
    addCdr({ src: '12125551234', dst: '18005550100', direction: 'inbound', line: '1001' });

    assert.deepEqual(mine('1001'), ['inbound']);
    const oldWay = db
      .prepare('SELECT count(*) AS n FROM cdrs WHERE tenant_id = ? AND (src = ? OR dst = ?)')
      .get(tenantId, '1001', '1001').n;
    assert.equal(oldWay, 0, 'the extension really is in neither column');
  });

  test('finds an outbound call whose src is the presented number', () => {
    addCdr({ src: '18005550100', dst: '13125559999', direction: 'outbound', line: '1001' });
    assert.deepEqual(mine('1001'), ['outbound']);
  });

  /** A colleague's external call is not this person's history. */
  test('does not hand somebody a call that was not theirs', () => {
    addCdr({ src: '12125551234', dst: '18005550100', direction: 'inbound', line: '1002' });
    assert.deepEqual(mine('1001'), []);
  });

  /**
   * Rows written before the column existed have it empty. Those keep matching
   * on src/dst, so an upgraded install does not lose the history it had --
   * internal calls, which is all the old filter could find anyway.
   */
  test('still finds pre-upgrade rows, which have no line recorded', () => {
    addCdr({ src: '1001', dst: '1002', direction: 'internal' });
    assert.deepEqual(mine('1001'), ['internal']);
  });

  /**
   * And the trap in that compatibility clause: an old inbound row whose DID
   * happens to equal somebody's extension must not become theirs. The clause
   * is only reached when line_extension is empty, so this asserts the
   * fallback stays as narrow as the filter it replaced -- no wider.
   */
  test('an attributed row is never also matched by the fallback', () => {
    // Attributed to 1002, but 1001 appears in src. Only 1002 may see it.
    addCdr({ src: '1001', dst: '18005550100', direction: 'outbound', line: '1002' });
    assert.deepEqual(mine('1001'), [], 'the recorded line wins over a coincidence in src');
    assert.deepEqual(mine('1002'), ['outbound']);
  });

  /**
   * An unattributable call -- reaching a queue nobody answered, say -- gets an
   * empty line and belongs to nobody. Better than being guessed onto somebody,
   * which is the discipline resolveExtension already keeps for recordings.
   */
  test('an unattributable external call appears in nobody’s history', () => {
    addCdr({ src: '12125551234', dst: '18005550100', direction: 'inbound' });
    assert.deepEqual(mine('1001'), []);
    assert.deepEqual(mine('1002'), []);
  });
});
