import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * The number a dispatcher rings back, and the name beside it.
 *
 * Reported from the first account to pass a 933 test: "933 connected but
 * using the wrong number. it is using a number that isnt connected to
 * anything, just sitting in the number bank." The callback number was chosen
 * in two places by two rules -- the account's first number by id when a phone
 * was registered, the caller id of ordinary calls in the dialplan -- and
 * neither asked whether the number rang anything. The choice made at
 * registration was then written down and sent to the carrier at every later
 * registration, and nothing looked at it again.
 *
 * What is pinned here, in the order it matters:
 *
 *   - one rule, about who answers, and never a number of another account;
 *   - the location table the switch is given changes only where that rule
 *     gives a different number, and its entries are otherwise what they were;
 *   - registering sends the rule's number and the assigned user's name, keeps
 *     a number a person typed, and does not mistake a number a form posted
 *     back for one;
 *   - a phone that is already registered keeps that registration until the
 *     new one exists, and keeps it when the carrier refuses;
 *   - a registration that has gone wrong since is listed, with the number it
 *     would send instead, on the page and in the doctor;
 *   - and nothing registers a phone again but a person who may.
 */

const ROOT = path.join(import.meta.dirname, '..');
const REPO = path.join(ROOT, '..');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e911-callback-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

// ===================================================================== rule ==

describe('the callback number of a 911 call', () => {
  let db;
  let e911;
  let pbx;
  let callerId;
  let notice;
  let trunk;

  // Account 1, Acme: a carrier trunk of its own, so a registered phone has a
  // last resort and its entry carries E911_CALLBACK. Line 10 is Dana's, with
  // her desk phone; line 11 is Eli's; line 12 belongs to nobody.
  // Account 2, Birch: another customer of the same reseller.
  before(async () => {
    process.env.DB_PATH = path.join(scratch, 'rule.db');
    process.env.ASTERISK_DRIVER = 'mock';
    delete process.env.E911_TRUNK_HOST;
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    e911 = await import('../src/services/e911.js');
    pbx = await import('../src/services/asterisk.js');
    callerId = await import('../src/services/caller-id.js');
    notice = await import('../src/services/emergency-notice.js');

    db.prepare(`INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')`).run();
    const tenant = db.prepare(`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (?,1,?,?,?)`);
    tenant.run(1, 'Acme', 'acme', 'a.x');
    tenant.run(2, 'Birch', 'birch', 'b.x');
    const user = db.prepare(`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id) VALUES (?,?,?,'x','customer_user',1,?)`);
    user.run(1, 'dana@acme.example', 'Dana Brooks', 1);
    user.run(2, 'eli@acme.example', 'Eli Stone', 1);
    user.run(3, 'sam@birch.example', 'Sam Birch', 2);
    const ext = db.prepare('INSERT INTO extensions (id,tenant_id,user_id,number,display_name) VALUES (?,?,?,?,?)');
    ext.run(10, 1, 1, '100', 'Dana Brooks');
    ext.run(11, 1, 2, '101', 'Eli Stone');
    ext.run(12, 1, null, '102', 'Lobby');
    ext.run(20, 2, 3, '100', 'Sam Birch');
    const dev = db.prepare(
      `INSERT INTO devices (id,tenant_id,user_id,extension_id,label,kind,sip_username,sip_password,status) VALUES (?,?,?,?,?,'desk_phone',?,'pw','active')`,
    );
    dev.run(100, 1, 1, 10, 'Dana desk', 'acme-100');
    dev.run(101, 1, 2, 11, 'Eli desk', 'acme-101');
    dev.run(102, 1, null, 12, 'Lobby phone', 'acme-102');
    dev.run(103, 1, null, null, 'Spare handset', 'acme-spare');
    dev.run(200, 2, 3, 20, 'Sam desk', 'birch-100');

    db.prepare(`INSERT INTO ivrs (id,tenant_id,name,number) VALUES (50,1,'Main menu','500')`).run();
    db.prepare(`INSERT INTO ring_groups (id,tenant_id,name,number) VALUES (60,1,'Sales','600')`).run();
    db.prepare(`INSERT INTO queues (id,tenant_id,name,number) VALUES (70,1,'Support','700')`).run();
    db.prepare(`INSERT INTO voicemail_boxes (id,tenant_id,mailbox) VALUES (80,1,'800')`).run();
    db.prepare(`INSERT INTO fax_lines (id,tenant_id,name) VALUES (90,1,'Office fax')`).run();
    db.prepare(`INSERT INTO ivrs (id,tenant_id,name,number) VALUES (51,2,'Birch menu','500')`).run();

    const own = db
      .prepare(`INSERT INTO trunks (name, host, username, owner_type, owner_id, provider) VALUES ('Acme own', 'sip.telnyx.com', 'acmeuser', 'tenant', 1, 'telnyx')`)
      .run();
    trunk = `trunk-${own.lastInsertRowid}`;
  });

  beforeEach(() => {
    db.prepare('DELETE FROM dids').run();
    db.prepare('DELETE FROM e911_locations').run();
    db.prepare('DELETE FROM emergency_calls').run();
    db.prepare(`UPDATE extensions SET outbound_cid = '', status = 'active'`).run();
    db.prepare(`UPDATE tenants SET default_outbound_cid = ''`).run();
    db.prepare(`UPDATE users SET status = 'active'`).run();
    db.prepare(`UPDATE ivrs SET name = 'Main menu' WHERE id = 50`).run();
  });

  const acme = () => db.prepare('SELECT * FROM tenants WHERE id = 1').get();
  const birch = () => db.prepare('SELECT * FROM tenants WHERE id = 2').get();
  const phone = (id) => e911.phoneFor(id);
  let serial = 0;
  /** One number: who holds it (null for the reseller's unassigned stock), and where it rings. */
  const did = (e164, tenantId, type = 'unrouted', destination = null, status = 'active') =>
    db
      .prepare(`INSERT INTO dids (id, reseller_id, tenant_id, e164, destination_type, destination_id, status) VALUES (?,1,?,?,?,?,?)`)
      .run(++serial + 1000, tenantId, e164, type, destination, status).lastInsertRowid;
  const chosen = (deviceId = 100) => e911.emergencyCallback(acme(), deviceId ? phone(deviceId) : null);

  const MENU = '+16145550500';
  const SPARE = '+16145550001';
  const DANA = '+16145550100';
  const DANA2 = '+16145550150';
  const ELI = '+16145550101';

  const block = (plan, exten) => {
    const at = `\n${plan}`.indexOf(`\nexten => ${exten},1,`);
    assert.ok(at >= 0, `no ${exten} in the dialplan`);
    return plan.slice(at, plan.indexOf('\n\n', at)).split('\n');
  };
  const context = (plan, name) => {
    const from = plan.indexOf(`[${name}]`);
    assert.ok(from >= 0, `no [${name}] in the dialplan`);
    const next = plan.indexOf('\n[', from + 1);
    return plan.slice(from, next < 0 ? undefined : next);
  };
  const table = (tenantId = 1) => context(pbx.renderDialplan(tenantId), `e911-loc-${tenantId}`);
  const valueOf = (lines, name) => {
    const line = lines.find((l) => l.startsWith(` same => n,Set(${name}=`));
    return line === undefined ? undefined : line.slice(` same => n,Set(${name}=`.length, -1);
  };
  /** Registers a phone the way a row from the carrier looks, with the number and the marks given. */
  const registered = (deviceId, { callback = '', source = '', given = '', name = '', typedName = '', tenantId = 1 } = {}) =>
    db
      .prepare(
        `INSERT INTO e911_locations (tenant_id, device_id, caller_name, street, unit, city, state, postal_code, status,
                                     callback_number, callback_source, registered_callback, registered_name,
                                     provider, provider_address_id, provider_endpoint_id, sip_from_id, sip_geolocation_id)
         VALUES (?,?,?, '1 Main St', 'Suite 2', 'Columbus', 'OH', '43215', 'verified', ?,?,?,?, 'telnyx', ?,?,?,?)`,
      )
      .run(tenantId, deviceId, typedName, callback, source, given, name, `addr-${deviceId}`, `ep-${deviceId}`, `from-${deviceId}`, `geo-${deviceId}`);

  // ------------------------------------------------------------ the steps ---

  describe('the rule, step by step', () => {
    test('the report: an unassigned number of the account is not chosen while one that is answered exists', () => {
      // The account's lowest number, and its first by id, routed nowhere: what
      // both of the old rules picked.
      did(SPARE, 1);
      did(MENU, 1, 'ivr', 50);
      const got = chosen();
      assert.equal(got.e164, MENU);
      assert.equal(got.answers, true);
      assert.equal(got.step, 4);
      assert.equal(got.dialplan, MENU);
      // What ordinary calls present is the other question, and is not changed.
      assert.equal(callerId.presentedBy(db.prepare('SELECT * FROM extensions WHERE id = 10').get(), acme()).e164, SPARE);
    });

    test('1: a number routed straight to the line the phone is on comes first, whatever else is set', () => {
      did(MENU, 1, 'ivr', 50);
      did(DANA, 1, 'extension', 10);
      db.prepare(`UPDATE tenants SET default_outbound_cid = ? WHERE id = 1`).run(MENU);
      db.prepare(`UPDATE extensions SET outbound_cid = ? WHERE id = 10`).run(MENU);
      const got = chosen();
      assert.equal(got.e164, DANA);
      assert.deepEqual([got.step, got.source, got.own, got.answers, got.warning], [1, 'line', true, true, '']);
      assert.match(got.rings, /rings this phone's own line \(extension 100\)/);
    });

    test('1: of several, the one that is also the line\'s caller id, else the one the account has had longest', () => {
      const first = did(DANA2, 1, 'extension', 10);
      const second = did(DANA, 1, 'extension', 10);
      assert.ok(first < second);
      // Longest held, not lowest number.
      assert.equal(chosen().e164, DANA2);
      db.prepare(`UPDATE extensions SET outbound_cid = ? WHERE id = 10`).run(DANA);
      assert.equal(chosen().e164, DANA);
      // Written without its + on the line, as an older form allowed.
      db.prepare(`UPDATE extensions SET outbound_cid = ? WHERE id = 10`).run(DANA.slice(1));
      assert.equal(chosen().e164, DANA);
    });

    test('2 and 3: the line\'s caller id, then the account\'s -- each only when something answers it', () => {
      did(MENU, 1, 'ivr', 50);
      did('+16145550600', 1, 'ring_group', 60);
      did('+16145550700', 1, 'queue', 70);
      db.prepare(`UPDATE tenants SET default_outbound_cid = '+16145550700' WHERE id = 1`).run();
      let got = chosen();
      assert.deepEqual([got.e164, got.step, got.source], ['+16145550700', 3, 'account caller id']);
      db.prepare(`UPDATE extensions SET outbound_cid = '+16145550600' WHERE id = 10`).run();
      got = chosen();
      assert.deepEqual([got.e164, got.step, got.source], ['+16145550600', 2, 'line caller id']);
      // Not the phone's own, and said so -- it is answered, so it is no gap.
      assert.equal(got.answers, true);
      assert.match(got.warning, /is not this phone's own number: it rings the ring group 600 - Sales/);
      // Eli's line has no caller id of its own: the account's.
      assert.equal(chosen(101).e164, '+16145550700');
    });

    test('a caller id that is itself routed nowhere does not come ahead of a number somebody answers', () => {
      // Chosen to be shown, and never routed: exactly the number in the report.
      did(SPARE, 1);
      did(MENU, 1, 'ivr', 50);
      db.prepare(`UPDATE tenants SET default_outbound_cid = ? WHERE id = 1`).run(SPARE);
      db.prepare(`UPDATE extensions SET outbound_cid = ? WHERE id = 10`).run(SPARE);
      assert.equal(chosen().e164, MENU);
      assert.equal(chosen(null).e164, MENU);
    });

    test('4: a number a group, a queue or a menu answers before a colleague\'s own line, and a mailbox after both', () => {
      did(ELI, 1, 'extension', 11);
      did('+16145550800', 1, 'voicemail', 80);
      assert.equal(chosen().e164, ELI, 'a colleague answers; a mailbox does not');
      assert.equal(chosen().step, 4);
      did('+16145550700', 1, 'queue', 70);
      // A higher number than Eli's, and still first: somebody is on a queue.
      assert.equal(chosen().e164, '+16145550700');
      did(MENU, 1, 'ivr', 50);
      assert.equal(chosen().e164, MENU, 'the lowest of the shared ones');
    });

    test('4: a voicemail box is better than nothing, and is said to be only that', () => {
      did(SPARE, 1);
      did('+16145550800', 1, 'voicemail', 80);
      const got = chosen();
      assert.equal(got.e164, '+16145550800');
      assert.equal(got.answers, false);
      assert.equal(got.source, 'voicemail');
      assert.match(got.warning, /goes to a voicemail box: a dispatcher calling back could only leave a message/);
    });

    test('5: only when the account has nothing else, a number that rings nothing -- and it says so', () => {
      did('+16145550900', 1, 'fax', 90);
      did(SPARE, 1);
      did('+16145550002', 1);
      let got = chosen();
      // The lowest, as the dialplan has always chosen when nothing is set.
      assert.equal(got.e164, SPARE);
      assert.deepEqual([got.step, got.source, got.answers], [5, 'unanswered', false]);
      assert.match(got.warning, /rings nothing \(it is not routed\): a dispatcher calling back after a dropped 911 call would reach nobody/);
      // The caller ids are still preferred among them, the line's first.
      db.prepare(`UPDATE tenants SET default_outbound_cid = '+16145550002' WHERE id = 1`).run();
      assert.equal(chosen().e164, '+16145550002');
      db.prepare(`UPDATE extensions SET outbound_cid = '+16145550900' WHERE id = 10`).run();
      got = chosen();
      assert.equal(got.e164, '+16145550900');
      // A fax machine answers nobody.
      assert.equal(got.answers, false);
      assert.match(got.rings, /goes to a fax line/);
    });

    test('6: an account with no number has none to send, and says what to do', () => {
      const got = chosen();
      assert.equal(got.e164, '');
      assert.equal(got.dialplan, '');
      assert.equal(got.source, 'none');
      assert.match(got.warning, /holds no active number/);
    });

    test('routed is not enough: what it is routed to has to exist and be switched on', () => {
      did(DANA, 1, 'extension', 10);
      did(MENU, 1, 'ivr', 50);
      assert.equal(chosen().e164, DANA);
      // Dana's login is disabled: her line has no service, and a number
      // routed to it plays the not-in-service prompt.
      db.prepare(`UPDATE users SET status = 'disabled' WHERE id = 1`).run();
      assert.equal(chosen().e164, MENU);
      db.prepare(`UPDATE users SET status = 'active' WHERE id = 1`).run();
      // The line itself disabled.
      db.prepare(`UPDATE extensions SET status = 'disabled' WHERE id = 10`).run();
      assert.equal(chosen().e164, MENU);
      db.prepare(`UPDATE extensions SET status = 'active' WHERE id = 10`).run();
      // Routed to a menu that has since been deleted.
      db.prepare('DELETE FROM dids').run();
      did(MENU, 1, 'ivr', 999);
      did(SPARE, 1);
      const got = chosen();
      assert.equal(got.answers, false);
      assert.equal(got.step, 5);
      const dead = e911.callbackNumbers(1).find((n) => n.e164 === MENU);
      assert.equal(dead.reach, 'nobody');
      assert.match(dead.rings, /missing or switched off/);
    });

    test('a phone with no line starts at the account\'s caller id, and so does a phone the portal does not know', () => {
      did(DANA, 1, 'extension', 10);
      did(MENU, 1, 'ivr', 50);
      did('+16145550700', 1, 'queue', 70);
      db.prepare(`UPDATE tenants SET default_outbound_cid = '+16145550700' WHERE id = 1`).run();
      for (const who of [103, null]) {
        const got = chosen(who);
        assert.deepEqual([got.e164, got.step, got.own], ['+16145550700', 3, false]);
        // No line of its own to compare with, so nothing is said about that.
        assert.equal(got.warning, '');
      }
    });

    test('a user with two lines: the phone is on one, and a number routed to the other is not the phone\'s own', () => {
      // Dana also holds line 12 here; her phone stays on line 10.
      db.prepare('UPDATE extensions SET user_id = 1 WHERE id = 12').run();
      did('+16145550102', 1, 'extension', 12);
      const got = chosen();
      db.prepare('UPDATE extensions SET user_id = NULL WHERE id = 12').run();
      assert.deepEqual([got.e164, got.step, got.own], ['+16145550102', 4, false]);
    });
  });

  // ---------------------------------------------------- never another's ---

  describe('only ever a number the account itself holds, and that is active', () => {
    test('a hostile arrangement: every way a number that is not the account\'s could be reached for', () => {
      // Another account's number whose route names Dana's line by id.
      did('+12125550001', 2, 'extension', 10);
      // The reseller's unassigned stock, routed the same way.
      did('+12125550002', null, 'extension', 10);
      // The account's own, suspended and released.
      did('+16145550003', 1, 'extension', 10, 'suspended');
      did('+16145550004', 1, 'extension', 10, 'released');
      // Another account's number, set as both of Acme's caller ids.
      did('+12125550005', 2, 'ivr', 51);
      db.prepare(`UPDATE tenants SET default_outbound_cid = '+12125550005' WHERE id = 1`).run();
      db.prepare(`UPDATE extensions SET outbound_cid = '+12125550001' WHERE id = 10`).run();

      for (const who of [100, 101, 102, 103, null]) {
        const got = chosen(who);
        assert.equal(got.e164, '', `chose ${got.e164} for ${who}`);
        assert.equal(got.dialplan, '');
      }
      assert.deepEqual(e911.callbackNumbers(1), []);

      // The switch is given no number, in any entry of the account's table.
      const loc = table(1);
      assert.doesNotMatch(loc, /\+1212555|\+1614555000[34]/);
      for (const line of loc.split('\n').filter((l) => l.includes('E911_FROM_ID='))) {
        assert.equal(line, ' same => n,Set(E911_FROM_ID=)');
      }
      // Nor does the report offer one, as the number in use or as one to send.
      const cov = e911.coverage(1);
      for (const d of cov.devices) {
        assert.equal(d.direct_number, null);
        assert.equal(d.calls_back, '');
        assert.equal(d.would_send, '');
      }

      // With one number of its own, that one -- and still none of the others.
      did(MENU, 1, 'ivr', 50);
      for (const who of [100, 103, null]) assert.equal(chosen(who).e164, MENU);
      assert.doesNotMatch(table(1), /\+1212555|\+1614555000[34]/);
      // And the other account is given its own, not Acme's.
      assert.equal(e911.emergencyCallback(birch(), phone(200)).e164, '+12125550005');
      assert.doesNotMatch(table(2), /\+1614555/);
    });

    test('a phone whose line belongs to another account gets nothing from that line', () => {
      did('+12125550100', 2, 'extension', 20);
      did(MENU, 1, 'ivr', 50);
      // A row that should not exist: Acme's phone pointed at Birch's line.
      const got = e911.emergencyCallback(acme(), { id: 100, extension_id: 20 });
      assert.equal(got.e164, MENU);
      assert.equal(got.own, false);
    });

    test('a number that is not a telephone number is never chosen and never written', () => {
      did('+1614)\nexten => 911,1,Hangup(', 1, 'ivr', 50);
      assert.equal(chosen().e164, '');
      const plan = pbx.renderDialplan(1);
      assert.equal(plan.split('\n').filter((l) => /^exten => 911,/.test(l)).length, 1);
      assert.ok(block(context(plan, 'e911-loc-1'), 'acme-100').includes(' same => n,Set(E911_FROM_ID=)'));
    });
  });

  // ----------------------------------------------------- a typed number ---

  describe('a number a person typed for the phone', () => {
    test('is respected ahead of the rule, shown as typed, and warned about when it rings nothing', () => {
      did(DANA, 1, 'extension', 10);
      did(SPARE, 1);
      did(MENU, 1, 'ivr', 50);
      registered(100, { callback: MENU, source: 'typed', given: MENU });
      const loc = () => e911.locationFor(100);
      let got = e911.emergencyCallback(acme(), phone(100), { location: loc() });
      assert.deepEqual([got.e164, got.source, got.step, got.dialplan], [MENU, 'typed', 0, MENU]);
      assert.equal(got.chosen.e164, DANA, 'what the rule alone gives is still told');
      assert.match(got.warning, /is not this phone's own number.*It was typed for this phone by a person, so it is kept as it is\./);

      db.prepare(`UPDATE e911_locations SET callback_number = ? WHERE device_id = 100`).run(SPARE);
      got = e911.emergencyCallback(acme(), phone(100), { location: loc() });
      assert.equal(got.e164, SPARE);
      assert.equal(got.answers, false);
      assert.match(got.warning, /rings nothing.*would reach nobody\. It was typed for this phone by a person/);
    });

    test('one the account does not hold is kept for the carrier and never written as a caller id', () => {
      did(DANA, 1, 'extension', 10);
      // A mobile, say -- or another account's number: the portal cannot tell.
      did('+12125550001', 2, 'ivr', 51);
      for (const outside of ['+13125551234', '+12125550001']) {
        db.prepare('DELETE FROM e911_locations').run();
        registered(100, { callback: outside, source: 'typed', given: outside });
        const got = e911.emergencyCallback(acme(), phone(100), { location: e911.locationFor(100) });
        assert.equal(got.e164, outside);
        assert.equal(got.held, false);
        assert.match(got.warning, /is not one of this account's active numbers, so the portal cannot tell where it rings/);
        // The caller id of a call on the account's trunk is the account's own.
        assert.equal(got.dialplan, DANA);
        assert.equal(valueOf(block(table(1), 'acme-100'), 'E911_CALLBACK'), DANA);
      }
    });

    test('a number on a row that is not marked as typed is not treated as one', () => {
      did(DANA, 1, 'extension', 10);
      did(SPARE, 1);
      for (const source of ['', 'rule']) {
        db.prepare('DELETE FROM e911_locations').run();
        registered(100, { callback: SPARE, source });
        assert.equal(e911.emergencyCallback(acme(), phone(100), { location: e911.locationFor(100) }).e164, DANA);
      }
    });
  });

  // ------------------------------------------------- the location table ---

  describe('the location table the switch is given', () => {
    const fromId = (lines) => valueOf(lines, 'E911_FROM_ID');

    test('is what it was, value for value, where the rule and the old choice agree', () => {
      // Nothing routed anywhere, nothing chosen; then a caller id on a line,
      // then one on the account. The old table took presentedBy() for each.
      const arrangements = [
        () => {},
        () => db.prepare(`UPDATE extensions SET outbound_cid = '+16145550002' WHERE id = 11`).run(),
        () => db.prepare(`UPDATE tenants SET default_outbound_cid = '+16145550003' WHERE id = 1`).run(),
      ];
      did(SPARE, 1);
      did('+16145550002', 1);
      did('+16145550003', 1);
      registered(100, { callback: SPARE, given: SPARE });
      for (const arrange of arrangements) {
        arrange();
        const loc = table(1);
        const lines = (endpoint) => block(loc, endpoint);
        const old = (extensionId) =>
          callerId.presentedBy(extensionId ? db.prepare('SELECT * FROM extensions WHERE id = ?').get(extensionId) : null, acme()).e164;
        assert.equal(valueOf(lines('acme-100'), 'E911_CALLBACK'), old(10));
        assert.equal(fromId(lines('acme-100')), 'from-100', 'a registered phone still presents the id the carrier issued');
        assert.equal(fromId(lines('acme-101')), old(11));
        assert.equal(fromId(lines('acme-102')), old(12));
        assert.equal(fromId(lines('acme-spare')), old(null));
        assert.equal(fromId(lines('_[0-9a-z].')), old(null));
      }
    });

    test('an account whose caller id already rings something has the same table as before, line for line', () => {
      // The usual arrangement: the main number rings the menu and is the
      // account's caller id. Pinned in full, as the generator wrote it before.
      did(MENU, 1, 'ivr', 50);
      db.prepare(`UPDATE tenants SET default_outbound_cid = ? WHERE id = 1`).run(MENU);
      assert.deepEqual(block(table(1), 'acme-101'), [
        'exten => acme-101,1,NoOp(Eli desk)',
        ' same => n,Set(E911_EXTEN=101)',
        ' same => n,Set(E911_DEVICE=101)',
        ' same => n,Set(E911_NAME=Acme - LOCATION UNKNOWN)',
        ' same => n,Set(E911_ADDRESS=UNREGISTERED)',
        ` same => n,Set(E911_FROM_ID=${MENU})`,
        ' same => n,Set(E911_GEO_ID=)',
        ' same => n,NoOp(WARNING no registered location for acme-101)',
        ' same => n,Return()',
      ]);
      assert.deepEqual(block(table(1), '_[0-9a-z].'), [
        'exten => _[0-9a-z].,1,NoOp(WARNING emergency call from unknown endpoint ${EXTEN})',
        ' same => n,Set(E911_EXTEN=${CALLERID(num)})',
        ' same => n,Set(E911_DEVICE=)',
        ' same => n,Set(E911_NAME=Acme - LOCATION UNKNOWN)',
        ' same => n,Set(E911_ADDRESS=UNREGISTERED)',
        ` same => n,Set(E911_FROM_ID=${MENU})`,
        ' same => n,Set(E911_GEO_ID=)',
        ' same => n,Return()',
      ]);
    });

    test('changes only the number, and only for the phone the rule gives a different one', () => {
      did(SPARE, 1);
      did(MENU, 1, 'ivr', 50);
      db.prepare(`UPDATE tenants SET default_outbound_cid = ? WHERE id = 1`).run(MENU);
      registered(100, { callback: MENU, given: MENU });
      const before = pbx.renderDialplan(1);
      // Dana's line is given a number of its own.
      did(DANA, 1, 'extension', 10);
      const after = pbx.renderDialplan(1);

      // Context by context: the only ones that differ are the location table
      // and the one that routes the new number inwards.
      const contexts = (plan) => {
        const out = new Map();
        let name = '';
        for (const line of plan.split('\n')) {
          const head = /^\[([^\]]+)\]/.exec(line);
          if (head) name = head[1];
          if (/^; generated /.test(line)) continue;
          out.set(name, [...(out.get(name) ?? []), line]);
        }
        return out;
      };
      const a = contexts(before);
      const b = contexts(after);
      assert.deepEqual([...b.keys()], [...a.keys()]);
      const differing = [...a.keys()].filter((name) => a.get(name).join('\n') !== b.get(name).join('\n'));
      assert.ok(differing.includes('e911-loc-1'));
      for (const name of differing.filter((n) => n !== 'e911-loc-1')) {
        const moved = [...a.get(name), ...b.get(name)].filter((l) => !a.get(name).includes(l) || !b.get(name).includes(l));
        assert.ok(moved.every((l) => !/E911_|911|933/.test(l) || l.includes(DANA.slice(1))), `${name}: ${moved.join(' | ')}`);
      }
      // In the table, one value: the last-resort number of the one phone on
      // that line.
      const was = a.get('e911-loc-1');
      const is = b.get('e911-loc-1');
      assert.equal(was.length, is.length, 'a line was added or removed');
      assert.deepEqual(
        was.map((line, i) => [line, is[i]]).filter(([x, y]) => x !== y),
        [[` same => n,Set(E911_CALLBACK=${MENU})`, ` same => n,Set(E911_CALLBACK=${DANA})`]],
      );
      // The 911, 933 and 9911 entries are the same text.
      for (const number of ['911', '933', '9911']) assert.deepEqual(block(after, number), block(before, number));
      // And an unregistered phone on that line presents it too.
      db.prepare('DELETE FROM e911_locations').run();
      assert.equal(fromId(block(table(1), 'acme-100')), DANA);
      assert.equal(fromId(block(table(1), 'acme-101')), MENU);
    });

    test('ordinary calls present what they always did', () => {
      did(SPARE, 1);
      did(DANA, 1, 'extension', 10);
      did(MENU, 1, 'ivr', 50);
      const plan = pbx.renderDialplan(1);
      // Nobody chose a caller id: the account's lowest number, as before --
      // while a 911 call from the same phone is rung back on its own.
      assert.ok(block(context(plan, 'cid-1'), '100').includes(` same => n,Set(CALLERID(num)=${SPARE})`));
      assert.equal(fromId(block(context(plan, 'e911-loc-1'), 'acme-100')), DANA);
    });

    test('every line of the table is still a NoOp, a Set or the Return, and only an account with a last resort has E911_CALLBACK', () => {
      did(DANA, 1, 'extension', 10);
      registered(100, { callback: DANA, given: DANA });
      for (const l of table(1).split('\n').filter((x) => x.startsWith(' same'))) {
        assert.match(l.replace(/^ same => n,/, ''), /^(?:NoOp|Set)\(|^Return\(\)$/, l);
      }
      assert.equal(valueOf(block(table(1), 'acme-100'), 'E911_CALLBACK'), DANA);
      did('+12125550100', 2, 'extension', 20);
      registered(200, { callback: '+12125550100', given: '+12125550100', tenantId: 2 });
      assert.doesNotMatch(table(2), /E911_CALLBACK/);
      assert.match(pbx.renderDialplan(1), new RegExp(`Dial\\(PJSIP/911@${trunk},,b\\(e911-out-1\\^s\\^1\\)\\)`));
    });
  });

  // ------------------------------------------------------------ the name ---

  describe('the name a 911 call carries', () => {
    test('is the user the phone is assigned to; else the user whose line it is on; else the phone\'s label', () => {
      for (const id of [100, 102, 103]) registered(id);
      // A phone made with its extension, assigned to nobody, on Eli's line.
      db.prepare('UPDATE devices SET user_id = NULL WHERE id = 101').run();
      registered(101);
      const loc = table(1);
      db.prepare('UPDATE devices SET user_id = 2 WHERE id = 101').run();
      assert.equal(valueOf(block(loc, 'acme-100'), 'E911_NAME'), 'Acme - Dana Brooks');
      assert.equal(valueOf(block(loc, 'acme-101'), 'E911_NAME'), 'Acme - Eli Stone');
      assert.equal(valueOf(block(loc, 'acme-102'), 'E911_NAME'), 'Acme - Lobby phone');
      assert.equal(valueOf(block(loc, 'acme-spare'), 'E911_NAME'), 'Acme - Spare handset');
      // The on-site notice and the carrier are given the same name: one function.
      assert.equal(e911.emergencyIdentity(acme(), notice.deviceFor(1, { deviceId: 100 })).name, 'Acme - Dana Brooks');
      assert.equal(e911.emergencyName(e911.locationFor(102), acme(), phone(102)), 'Acme - Lobby phone');
    });

    test('a typed name is sent as typed, and pointed out when it no longer names whoever has the phone', () => {
      registered(100, { typedName: 'Acme - Priya Brennan' });
      assert.equal(valueOf(block(table(1), 'acme-100'), 'E911_NAME'), 'Acme - Priya Brennan');
      assert.match(e911.nameNote(e911.locationFor(100), phone(100)), /was typed for the phone and does not mention Dana Brooks/);
      db.prepare(`UPDATE e911_locations SET caller_name = 'Acme front desk - dana brooks' WHERE device_id = 100`).run();
      assert.equal(e911.nameNote(e911.locationFor(100), phone(100)), '');
      // A phone that is nobody's is named by its label, and that is said.
      registered(103);
      assert.match(e911.nameNote(e911.locationFor(103), phone(103)), /Nobody is assigned to this phone or its line/);
      registered(101);
      assert.equal(e911.nameNote(e911.locationFor(101), phone(101)), '');
    });
  });

  // -------------------------------------------- what has gone wrong since ---

  describe('a registration that is no longer right', () => {
    const gapOf = (deviceId) => e911.coverage(1).callback_gaps.find((g) => g.device_id === deviceId);
    const stateOf = (deviceId) => e911.coverage(1).devices.find((d) => d.device_id === deviceId);

    test('a phone registered under the right number and name is no gap', () => {
      did(DANA, 1, 'extension', 10);
      registered(100, { callback: DANA, source: 'rule', given: DANA, name: 'Acme - Dana Brooks' });
      const cov = e911.coverage(1);
      assert.deepEqual(cov.callback_gaps, []);
      const d = cov.devices.find((x) => x.device_id === 100);
      assert.deepEqual(
        [d.calls_back, d.calls_back_answers, d.calls_back_reach, d.calls_back_source, d.callback_gap, d.reregister],
        [DANA, true, 'answered', 'rule', '', false],
      );
      assert.match(d.calls_back_rings, /rings this phone's own line/);
      // Every phone is still either covered or a gap: the new list is beside
      // that count, not in it.
      assert.equal(cov.covered + cov.gaps.length, cov.total);
      assert.equal(cov.covered, 1);
    });

    test('(b) the report itself: registered under a number that rings nothing, with a better one to send', () => {
      did(SPARE, 1);
      did(DANA, 1, 'extension', 10);
      // As the old default left it: the account's first number, unmarked.
      registered(100, { callback: SPARE });
      const gap = gapOf(100);
      assert.ok(gap, 'not listed');
      assert.match(gap.reason, /The carrier calls back \+16145550001, which rings nothing \(it is not routed\): a dispatcher ringing it would reach nobody\./);
      assert.match(gap.reason, /Registering it again sends \+16145550100, which rings this phone's own line \(extension 100\)\./);
      assert.deepEqual([gap.calls_back, gap.would_send, gap.reregister], [SPARE, DANA, true]);
      const d = stateOf(100);
      assert.equal(d.dispatchable, true, 'it still carries its address');
      assert.equal(d.calls_back_reach, 'nobody');
      assert.equal(d.calls_back_source, 'not recorded');
    });

    test('(a) the number has left the account: moved to another customer, back to stock, suspended or released', () => {
      did(MENU, 1, 'ivr', 50);
      const id = did(DANA, 1, 'extension', 10);
      registered(100, { callback: DANA, source: 'rule', given: DANA, name: 'Acme - Dana Brooks' });
      assert.equal(gapOf(100), undefined);
      const leave = [
        `UPDATE dids SET tenant_id = 2, destination_type = 'unrouted', destination_id = NULL WHERE id = ${id}`,
        `UPDATE dids SET tenant_id = NULL WHERE id = ${id}`,
        `UPDATE dids SET tenant_id = 1, status = 'suspended' WHERE id = ${id}`,
        `DELETE FROM dids WHERE id = ${id}`,
      ];
      for (const sql of leave) {
        db.prepare(sql).run();
        const gap = gapOf(100);
        assert.ok(gap, sql);
        assert.match(gap.reason, /The carrier calls back \+16145550100, which is no longer one of this account's active numbers\./);
        assert.deepEqual([gap.would_send, gap.reregister], [MENU, true]);
      }
    });

    test('(b) what the number rings has been switched off, or it reaches only a mailbox', () => {
      did(DANA, 1, 'extension', 10);
      registered(100, { callback: DANA, source: 'rule', given: DANA, name: 'Acme - Dana Brooks' });
      db.prepare(`UPDATE extensions SET status = 'disabled' WHERE id = 10`).run();
      let gap = gapOf(100);
      assert.match(gap.reason, /which rings nothing \(what it is routed to is missing or switched off\)/);
      // Nothing better to send: registering again would change nothing, and
      // the line says what would.
      assert.equal(gap.reregister, false);
      assert.match(gap.reason, /Route a number to this phone's line under Phone numbers, then register the phone again\./);
      db.prepare(`UPDATE extensions SET status = 'active' WHERE id = 10`).run();
      db.prepare(`UPDATE dids SET destination_type = 'voicemail', destination_id = 80`).run();
      gap = gapOf(100);
      assert.match(gap.reason, /goes to a voicemail box: a dispatcher ringing it would only reach a voicemail box/);
    });

    test('(c) chosen by the rule, or unmarked, and not what the rule chooses now', () => {
      did(MENU, 1, 'ivr', 50);
      for (const source of ['rule', '']) {
        db.prepare('DELETE FROM e911_locations').run();
        db.prepare('DELETE FROM dids WHERE e164 = ?').run(DANA);
        registered(100, { callback: MENU, source, given: source ? MENU : '', name: source ? 'Acme - Dana Brooks' : '' });
        assert.equal(gapOf(100), undefined, 'the menu is the best the account has');
        // The line is given a number of its own afterwards.
        did(DANA, 1, 'extension', 10);
        const gap = gapOf(100);
        assert.match(gap.reason, /The carrier was given \+16145550500 \(rings the menu 500 - Main menu\) when this phone was registered\./);
        assert.deepEqual([gap.would_send, gap.reregister], [DANA, true]);
      }
    });

    test('a typed number is kept: not a gap for being someone\'s choice, and one for ringing nothing', () => {
      did(DANA, 1, 'extension', 10);
      did(MENU, 1, 'ivr', 50);
      did(SPARE, 1);
      // Typed, answered, not the phone's own: respected.
      registered(100, { callback: MENU, source: 'typed', given: MENU, name: 'Acme - Dana Brooks' });
      assert.equal(gapOf(100), undefined);
      assert.equal(stateOf(100).calls_back_source, 'typed');
      assert.match(stateOf(100).callback_warning, /is not this phone's own number/);
      // Typed, and not the account's at all (a mobile): shown, not listed.
      db.prepare(`UPDATE e911_locations SET callback_number = '+13125551234', registered_callback = '+13125551234'`).run();
      assert.equal(gapOf(100), undefined);
      assert.equal(stateOf(100).calls_back_reach, 'unknown');
      assert.match(stateOf(100).callback_warning, /the portal cannot tell where it rings/);
      // Typed, the account's, and routed nowhere: listed, and registering
      // again would send the same number, so that is not what is offered.
      db.prepare(`UPDATE e911_locations SET callback_number = ?, registered_callback = ?`).run(SPARE, SPARE);
      const gap = gapOf(100);
      assert.match(gap.reason, /rings nothing.*The number was typed for this phone: clear it to let the portal choose, or route it under Phone numbers\./);
      assert.equal(gap.reregister, false);
    });

    test('saved since without registering: the carrier still holds the earlier number', () => {
      did(DANA, 1, 'extension', 10);
      did(MENU, 1, 'ivr', 50);
      registered(100, { callback: MENU, source: 'typed', given: DANA, name: 'Acme - Dana Brooks' });
      const gap = gapOf(100);
      assert.match(gap.reason, /The carrier was given \+16145550100 .* when this phone was registered\. Registering it again sends \+16145550500/);
      assert.equal(gap.reregister, true);
      assert.equal(stateOf(100).calls_back, DANA, 'what a dispatcher would ring today is the carrier\'s copy');
    });

    test('the name: the carrier was given one, and the phone has since been given to somebody else or renamed', () => {
      did(DANA, 1, 'extension', 10);
      registered(100, { callback: DANA, source: 'rule', given: DANA, name: 'Acme - Dana Brooks' });
      db.prepare(`UPDATE users SET name = 'Dana Whitfield' WHERE id = 1`).run();
      const gap = gapOf(100);
      db.prepare(`UPDATE users SET name = 'Dana Brooks' WHERE id = 1`).run();
      assert.match(gap.reason, /^The carrier was given the name "Acme - Dana Brooks"; this phone's is now "Acme - Dana Whitfield"\. Registering it again sends the new one\.$/);
      assert.equal(gap.reregister, true);
    });

    test('a phone registered before names were recorded is flagged only where the name is now made differently', () => {
      did(ELI, 1, 'extension', 11);
      did('+16145550102', 1, 'extension', 12);
      // Unmarked rows, as every row is on the day of the update.
      registered(100, { callback: ELI });
      registered(102, { callback: '+16145550102' });
      // A phone assigned to nobody on Eli's line used to send its own label.
      db.prepare('UPDATE devices SET user_id = NULL WHERE id = 101').run();
      registered(101, { callback: ELI });
      const cov = e911.coverage(1);
      db.prepare('UPDATE devices SET user_id = 2 WHERE id = 101').run();
      const eli = cov.callback_gaps.find((g) => g.device_id === 101);
      assert.match(eli.reason, /^The carrier was given the name "Acme - Eli desk"; this phone's is now "Acme - Eli Stone"/);
      assert.equal(cov.callback_gaps.find((g) => g.device_id === 102), undefined);
      // Dana's is listed for its number (Eli's line), not for its name.
      assert.doesNotMatch(cov.callback_gaps.find((g) => g.device_id === 100)?.reason ?? '', /the name/);
    });

    test('a phone with no registered address is listed once, for that, with the number its call would present', () => {
      did(SPARE, 1);
      const cov = e911.coverage(1);
      assert.deepEqual(cov.callback_gaps, []);
      assert.equal(cov.gaps.length, cov.total);
      const d = cov.devices.find((x) => x.device_id === 100);
      assert.deepEqual([d.calls_back, d.calls_back_answers, d.calls_back_reach], [SPARE, false, 'nobody']);
      assert.match(d.callback_warning, /would reach nobody/);
      // The reason an address is not yet with the carrier no longer depends
      // on a number having been typed: the rule has one.
      db.prepare(
        `INSERT INTO e911_locations (tenant_id, device_id, street, city, state, postal_code) VALUES (1, 100, '1 Main St', 'Columbus', 'OH', '43215')`,
      ).run();
      assert.equal(e911.coverage(1).devices.find((x) => x.device_id === 100).reason, 'address is not registered with the carrier yet');
      db.prepare('DELETE FROM dids').run();
      assert.match(e911.coverage(1).devices.find((x) => x.device_id === 100).reason, /no callback number/);
    });
  });

  // ------------------------------------------------------------ the doctor ---

  describe('what the people who run the platform are told', () => {
    test('nothing, when every phone in service is rung back on a number somebody answers', () => {
      did(DANA, 1, 'extension', 10);
      did(MENU, 1, 'ivr', 50);
      did('+12125550100', 2, 'extension', 20);
      registered(100, { callback: DANA, source: 'rule', given: DANA, name: 'Acme - Dana Brooks' });
      const report = e911.callbackReport();
      assert.equal(report.level, 'ok');
      assert.match(report.headline, /every phone in service would give a 911 dispatcher a callback number that somebody answers/);
      assert.deepEqual(report.accounts, []);
    });

    test('each account and phone, with why and the fix in plain words', () => {
      did(SPARE, 1);
      did(DANA, 1, 'extension', 10);
      registered(100, { callback: SPARE });
      // Birch has one number, routed nowhere, and no registered phone.
      did('+12125550001', 2);
      const report = e911.callbackReport();
      assert.equal(report.level, 'warn');
      assert.match(report.headline, /^\d+ phone\(s\) on 2 account\(s\) would give a 911 dispatcher a callback number that reaches nobody, or are registered with the carrier under a number or a name that is no longer theirs: /);
      assert.match(report.headline, /Acme -- Dana desk \(extension 100\): The carrier calls back \+16145550001, which rings nothing/);
      assert.match(report.headline, /Birch -- Sam desk \(extension 100\): Not registered, and its 911 call would be rung back on \+12125550001, which rings nothing \(it is not routed\)\./);
      // Acme's other phones would be rung back on Dana's number: answered.
      assert.doesNotMatch(report.headline, /Eli desk|Lobby phone/);
      assert.match(report.fix, /The carrier keeps the callback number and the name it was given until a phone is registered again/);
      assert.match(report.fix, /press "Register again" beside it, or "Register all again"/);
      assert.match(report.fix, /dial 933 from the phone: the number\s+read back must be the phone's own, and ring it/);
      assert.match(report.fix, /"Emergency calls: the callback number" in docs\/deploy-centos10\.md/);
    });

    test('an account with no number, a phone that is switched off and a cancelled account', () => {
      did(DANA, 1, 'extension', 10);
      let report = e911.callbackReport();
      assert.match(report.headline, /Birch -- Sam desk \(extension 100\): Not registered, and its 911 call would be rung back on nothing: the account holds no number\./);
      db.prepare(`UPDATE devices SET status = 'disabled' WHERE id = 200`).run();
      report = e911.callbackReport();
      db.prepare(`UPDATE devices SET status = 'active' WHERE id = 200`).run();
      assert.equal(report.level, 'ok');
      db.prepare(`UPDATE tenants SET status = 'cancelled' WHERE id = 2`).run();
      report = e911.callbackReport();
      db.prepare(`UPDATE tenants SET status = 'active' WHERE id = 2`).run();
      assert.equal(report.level, 'ok');
    });

    test('a long list is cut per account and says how many more', () => {
      did(SPARE, 1);
      const report = e911.callbackReport({ named: 2 });
      assert.match(report.headline, /Acme -- [^|]*And 2 more phone\(s\)\./);
    });

    test('an account that cannot be read is said, never passed over -- the database the portal has not yet updated', () => {
      // The doctor reads the database and does not add the columns the portal
      // adds when it starts. On such a database every account failed, and the
      // report used to print its all-clear.
      const dbPath = path.join(scratch, 'unmigrated.db');
      const run = (script) =>
        execFileSync(process.execPath, ['--input-type=module', '-e', script], {
          cwd: ROOT,
          env: { ...process.env, DB_PATH: dbPath },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      run(`
        const { db, migrate } = await import('./src/db/index.js');
        migrate();
        db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
        db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
        db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (2,1,'Birch','birch','b.x')").run();
        db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (10,1,'100','Dana')").run();
        db.prepare("INSERT INTO devices (id,tenant_id,extension_id,label,sip_username,sip_password) VALUES (100,1,10,'Dana desk','acme-100','pw')").run();
        db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,status) VALUES (1,1,'+16145550001','active')").run();
        db.prepare(\`INSERT INTO e911_locations (tenant_id, device_id, street, city, state, postal_code, status, callback_number,
                                               provider, provider_endpoint_id, sip_from_id, sip_geolocation_id)
                    VALUES (1, 100, '1 Main St', 'Columbus', 'OH', '43215', 'verified', '+16145550001', 'telnyx', 'ep1', 'from1', 'geo1')\`).run();
        for (const c of ['callback_source', 'registered_callback', 'registered_name']) db.exec('ALTER TABLE e911_locations DROP COLUMN ' + c);
      `);
      // Read without migrating, as the doctor reads it.
      const report = (migrateFirst) =>
        JSON.parse(
          /^OUT (.*)$/m.exec(
            run(`
              const mod = await import('./src/db/index.js');
              if (${migrateFirst}) mod.migrate();
              const { callbackReport } = await import('./src/services/e911.js');
              console.log('OUT ' + JSON.stringify(callbackReport()));
            `),
          )[1],
        );
      const before = report(false);
      assert.equal(before.level, 'warn');
      assert.match(before.headline, /^could not be checked for 2 of 2 account\(s\) \(Acme, Birch\): no such column: l\.callback_source\. Nothing is known about which number a 911 call from their phones would be rung back on$/);
      assert.match(before.fix, /^Restart the portal so the database is updated, then run this again\./);
      assert.deepEqual(before.unread.map((a) => a.name), ['Acme', 'Birch']);
      assert.doesNotMatch(before.headline, /every phone in service/);
      // Once the portal has brought it up to date, the phone is found.
      const after = report(true);
      assert.equal(after.level, 'warn');
      assert.deepEqual(after.unread, []);
      assert.match(after.headline, /Acme -- Dana desk \(extension 100\): The carrier calls back \+16145550001, which rings nothing/);
    });

    test('the doctor prints it beside "Emergency calling", as a warning, and cannot be stopped by it', () => {
      const doctor = fs.readFileSync(path.join(REPO, 'scripts', 'asterisk-doctor.mjs'), 'utf8');
      assert.match(doctor, /const \{ callbackReport \} = await import\('\.\.\/server\/src\/services\/e911\.js'\);/);
      const at = doctor.indexOf('const report = callbackReport();');
      assert.ok(at > doctor.indexOf("else warn('Emergency calling', said, verdict.fix);"), 'not after the road check');
      assert.ok(at < doctor.indexOf('const untold = accountsWithoutNotice();'), 'not beside the road check');
      const check = doctor.slice(at, at + 900);
      assert.match(check, /if \(report\.level === 'warn'\) warn\('Emergency callback numbers', report\.headline, report\.fix\);/);
      assert.match(check, /else ok\('Emergency callback numbers', report\.headline\);/);
      assert.match(check, /\} catch \(err\) \{\s+warn\('Emergency callback numbers',/);
      assert.match(check, /Restart the portal so the database is updated, then run this again\./);
      // Never a failure: the call connects either way.
      assert.doesNotMatch(check, /bad\('Emergency callback numbers'/);
    });
  });

  // ------------------------------------------------- the record of a call ---

  describe('the record of a 911 call or a 933 test', () => {
    const rows = () => db.prepare('SELECT * FROM emergency_calls WHERE tenant_id = 1 ORDER BY id').all();
    let n = 0;
    const event = (over = {}) => ({
      tenantId: 1, kind: '933', endpoint: 'acme100', deviceId: '100', extension: '100',
      name: 'Acme - Dana Brooks', location: '1 Main St Suite 2 Columbus OH 43215', uniqueid: `1733650000.${++n}`, ...over,
    });

    test('a registered phone: the number the carrier was given, which is what its recording reads back', async () => {
      did(SPARE, 1);
      did(DANA, 1, 'extension', 10);
      registered(100, { callback: SPARE });
      await notice.recordEmergencyCall(event());
      assert.equal(rows()[0].callback_number, SPARE, 'the number the carrier holds, however wrong');
      // And the page is given it.
      assert.equal(notice.recentEmergencyCalls(1)[0].callback_number, SPARE);
      // The column that was called caller_id is the name the call carried, as before.
      assert.equal(rows()[0].caller_id, 'Acme - Dana Brooks');
    });

    test('a phone with no registered address, and a phone the portal does not know: the number the call presents', async () => {
      did(DANA, 1, 'extension', 10);
      did(MENU, 1, 'ivr', 50);
      await notice.recordEmergencyCall(event({ name: 'Acme - LOCATION UNKNOWN', location: 'UNREGISTERED' }));
      await notice.recordEmergencyCall(event({ endpoint: 'stranger', deviceId: '', name: 'Acme - LOCATION UNKNOWN', location: 'UNREGISTERED' }));
      assert.deepEqual(rows().map((r) => r.callback_number), [DANA, MENU]);
    });

    test('offered again as an unregistered caller: the plain number replaces the carrier\'s', async () => {
      did(SPARE, 1);
      did(DANA, 1, 'extension', 10);
      registered(100, { callback: SPARE });
      const placed = event({ kind: '911' });
      await notice.recordEmergencyCall(placed);
      assert.equal(rows()[0].callback_number, SPARE);
      await notice.recordEmergencyCallRetry({
        tenantId: 1, kind: '911', uniqueid: placed.uniqueid, endpoint: 'acme100', deviceId: '100', status: 'CHANUNAVAIL', cause: '21', by: trunk,
      });
      const [row] = rows();
      assert.equal(row.call_outcome, 'retried');
      assert.equal(row.callback_number, DANA);
    });

    test('sent as registered by a switch whose record the portal no longer has: not known, not guessed', async () => {
      did(DANA, 1, 'extension', 10);
      // The address was changed a moment ago; the switch has not been told.
      await notice.recordEmergencyCall(event());
      assert.equal(rows()[0].callback_number, '');
    });
  });

  // ----------------------------------------------------- an older database ---

  describe('a database from before any of this was recorded', () => {
    test('gains the columns once, and its rows read as unmarked and go on working', () => {
      const dbPath = path.join(scratch, 'old.db');
      const child = (script) =>
        execFileSync(process.execPath, ['--input-type=module', '-e', script], {
          cwd: ROOT,
          env: { ...process.env, DB_PATH: dbPath },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      child(`
        const { db, migrate } = await import('./src/db/index.js');
        migrate();
        for (const c of ['callback_source', 'registered_callback', 'registered_name']) db.exec('ALTER TABLE e911_locations DROP COLUMN ' + c);
        db.exec('ALTER TABLE emergency_calls DROP COLUMN callback_number');
        db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
        db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
        db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (10,1,'100','Dana')").run();
        db.prepare("INSERT INTO devices (id,tenant_id,extension_id,label,sip_username,sip_password) VALUES (100,1,10,'Dana desk','acme-100','pw')").run();
        db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,status) VALUES (1,1,'+16145550001','active')").run();
        db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,destination_type,destination_id,status) VALUES (1,1,'+16145550100','extension',10,'active')").run();
        db.prepare(\`INSERT INTO e911_locations (tenant_id, device_id, street, city, state, postal_code, status, callback_number,
                                               provider, provider_endpoint_id, sip_from_id, sip_geolocation_id)
                    VALUES (1, 100, '1 Main St', 'Columbus', 'OH', '43215', 'verified', '+16145550001', 'telnyx', 'ep1', 'from1', 'geo1')\`).run();
        db.prepare("INSERT INTO emergency_calls (tenant_id, kind, uniqueid, notify_status) VALUES (1, '933', 'old.1', 'sent')").run();
      `);
      const read = `
        const { db, migrate } = await import('./src/db/index.js');
        migrate();
        migrate();
        const e911 = await import('./src/services/e911.js');
        const pbx = await import('./src/services/asterisk.js');
        const notice = await import('./src/services/emergency-notice.js');
        const plan = pbx.renderDialplan(1);
        console.log('OUT ' + JSON.stringify({
          row: db.prepare('SELECT * FROM e911_locations WHERE device_id = 100').get(),
          call: notice.recentEmergencyCalls(1)[0],
          gaps: e911.coverage(1).callback_gaps,
          from: /Set\\(E911_FROM_ID=([^)]*)\\)/.exec(plan.slice(plan.indexOf('exten => acme-100,1')))[1],
        }));
      `;
      const first = child(read);
      const second = child(read);
      for (const c of ['e911_locations.callback_source', 'e911_locations.registered_callback', 'e911_locations.registered_name', 'emergency_calls.callback_number']) {
        assert.match(first, new RegExp(`added ${c.replace('.', '\\.')}\\b`), `${c} was not added`);
      }
      assert.doesNotMatch(second, /\[db\] added /, 'added again on the second start');
      const out = JSON.parse(/^OUT (.*)$/m.exec(second)[1]);
      // Nothing on the row was rewritten by the update: the number it had,
      // unmarked, and the registration it had.
      assert.deepEqual(
        [out.row.callback_number, out.row.callback_source, out.row.registered_callback, out.row.registered_name, out.row.sip_from_id, out.row.status],
        ['+16145550001', '', '', '', 'from1', 'verified'],
      );
      assert.equal(out.from, 'from1');
      assert.equal(out.call.callback_number, '');
      // And it is found: the old default, ringing nothing, with the line's own to send instead.
      assert.equal(out.gaps.length, 1);
      assert.deepEqual([out.gaps[0].calls_back, out.gaps[0].would_send, out.gaps[0].reregister], ['+16145550001', '+16145550100', true]);
    });
  });
});

// ================================================================= routes ==

describe('registering a phone with the carrier', () => {
  const MENU = '+16145550500';
  const SPARE = '+16145550001';
  const DANA = '+16145550100';
  const ELI = '+16145550101';
  const MOBILE = '+13125551234';
  const ADDRESS = { street: '1 Main St', unit: 'Suite 2', city: 'Columbus', state: 'OH', postal_code: '43215' };

  let dir;
  let db;
  let proc;
  let base;
  const tokens = {};

  // A carrier that answers the way Telnyx's dynamic E911 API does, and writes
  // down every request in the order it arrived -- the order is the point.
  const carrier = {
    calls: [],
    sent: [],
    addresses: new Map(),
    endpoints: new Map(),
    n: 0,
    refuseEndpoint: null,
    failDelete: false,
    newAddressStatus: 'activated',
    // What a new endpoint says of itself when it is made, and then each time
    // it is read back, the last word repeating: Telnyx's pending, activated
    // and rejected.
    endpointSays: ['activated'],
    // How long the carrier takes to answer for a new endpoint.
    endpointDelayMs: 0,
    reads: new Map(),
    server: null,
    base: '',
    clear() {
      this.calls = [];
      this.sent = [];
      this.addresses.clear();
      this.endpoints.clear();
      this.reads.clear();
      this.refuseEndpoint = null;
      this.failDelete = false;
      this.newAddressStatus = 'activated';
      this.endpointSays = ['activated'];
      this.endpointDelayMs = 0;
    },
  };

  const api = async (p, { token, method = 'GET', body } = {}) => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed = {};
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = {};
    }
    return { status: res.status, body: parsed };
  };

  before(async () => {
    carrier.server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : null;
        carrier.calls.push(`${req.method} ${req.url}`);
        const send = (status, payload) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        const refuse = (status, detail) => send(status, { errors: [{ detail }] });
        const [, kind, id] = /^\/(dynamic_emergency_addresses|dynamic_emergency_endpoints)(?:\/([^/?]+))?$/.exec(req.url) ?? [];
        if (!kind) return refuse(404, 'Resource not found');
        const addresses = kind === 'dynamic_emergency_addresses';
        const store = addresses ? carrier.addresses : carrier.endpoints;
        if (req.method === 'POST' && addresses) {
          const n = ++carrier.n;
          const made = { ...body, id: `addr-${n}`, status: carrier.newAddressStatus, sip_geolocation_id: `geo-${n}` };
          store.set(made.id, made);
          return send(201, { data: made });
        }
        if (req.method === 'POST') {
          const why = carrier.refuseEndpoint?.(body);
          if (why) return refuse(why.status ?? 422, why.detail);
          const on = carrier.addresses.get(body.dynamic_emergency_address_id);
          if (on?.status !== 'activated') return refuse(422, 'Dynamic Emergency Address must be activated to use');
          const n = ++carrier.n;
          const made = { ...body, id: `ep-${n}`, sip_from_id: `from-${n}`, status: carrier.endpointSays[0] };
          store.set(made.id, made);
          carrier.reads.set(made.id, { says: [...carrier.endpointSays], read: 0 });
          carrier.sent.push(body);
          return setTimeout(() => send(201, { data: made }), carrier.endpointDelayMs);
        }
        if (req.method === 'GET') {
          const held = store.get(id);
          const said = !addresses && carrier.reads.get(id);
          if (held && said) {
            said.read += 1;
            held.status = said.says[Math.min(said.read, said.says.length - 1)];
          }
          return held ? send(200, { data: held }) : refuse(404, 'Resource not found');
        }
        if (req.method === 'DELETE') {
          if (carrier.failDelete) return refuse(500, 'Try again later');
          store.delete(id);
          return send(200, { data: { id } });
        }
        return refuse(405, 'Method not allowed');
      });
    });
    await new Promise((resolve) => carrier.server.listen(0, '127.0.0.1', resolve));
    carrier.base = `http://127.0.0.1:${carrier.server.address().port}`;

    dir = fs.mkdtempSync(path.join(scratch, 'routes-'));
    const dbPath = path.join(dir, 'app.db');
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const pw = bcrypt.hashSync('test-password-1234', 4);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'Northwind','northwind')").run();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (2,'Southbank','southbank')").run();
         const tenant = db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (?,?,?,?,?)");
         tenant.run(1, 1, 'Acme', 'acme', 'a.x');
         tenant.run(2, 1, 'Birch', 'birch', 'b.x');
         const mk = db.prepare("INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id) VALUES (?,?,?,?,?,?,?)");
         mk.run(1, 'super@x.com', 'Sam Ops', pw, 'super_admin', null, null);
         mk.run(2, 'rs@x.com', 'Rhea Solberg', pw, 'reseller_admin', 1, null);
         mk.run(3, 'other@x.com', 'Otto Stranger', pw, 'reseller_admin', 2, null);
         mk.run(4, 'admin@acme.com', 'Talia Moreau', pw, 'customer_admin', 1, 1);
         mk.run(5, 'dana@acme.com', 'Dana Brooks', pw, 'customer_user', 1, 1);
         mk.run(6, 'eli@acme.com', 'Eli Stone', pw, 'customer_user', 1, 1);
         mk.run(7, 'admin@birch.com', 'Bea Birch', pw, 'customer_admin', 1, 2);
         const ext = db.prepare('INSERT INTO extensions (id,tenant_id,user_id,number,display_name) VALUES (?,?,?,?,?)');
         ext.run(10, 1, 5, '100', 'Dana Brooks');
         ext.run(11, 1, 6, '101', 'Eli Stone');
         ext.run(12, 1, null, '102', 'Lobby');
         ext.run(20, 2, 7, '100', 'Bea Birch');
         const dev = db.prepare("INSERT INTO devices (id,tenant_id,user_id,extension_id,label,sip_username,sip_password,status) VALUES (?,?,?,?,?,?,'pw','active')");
         dev.run(100, 1, 5, 10, 'Dana desk', 'acme-100');
         dev.run(101, 1, 6, 11, 'Eli desk', 'acme-101');
         dev.run(102, 1, null, 12, 'Lobby phone', 'acme-102');
         dev.run(200, 2, 7, 20, 'Bea desk', 'birch-100');
         db.prepare("INSERT INTO ivrs (id,tenant_id,name,number) VALUES (50,1,'Main menu','500')").run();
         // As the server finds it on the day of the update: a phone registered
         // under the account's first number, which rings nothing, with a
         // better one in the account.
         const did = db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,destination_type,destination_id,status) VALUES (1,1,?,?,?,'active')");
         did.run('${SPARE}', 'unrouted', null);
         did.run('${MENU}', 'ivr', 50);
         db.prepare(\`INSERT INTO e911_locations (tenant_id, device_id, street, city, state, postal_code, status, callback_number,
                                                provider, provider_address_id, provider_endpoint_id, sip_from_id, sip_geolocation_id)
                     VALUES (1, 102, '1 Main St', 'Columbus', 'OH', '43215', 'verified', '${SPARE}', 'telnyx', 'addr-old', 'ep-old', 'from-old', 'geo-old')\`).run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'a'.repeat(48),
        SKIP_WEB_BUILD: '1',
        // Not a test about the second factor.
        MFA_REQUIRED: 'false',
        LOGIN_ACCOUNT_RATE_LIMIT: '200',
        AUTH_RATE_LIMIT: '200',
        ASTERISK_DRIVER: 'mock',
        E911_PROVIDER: 'telnyx',
        TELNYX_API_KEY: 'KEY-not-a-real-one',
        TELNYX_API_URL: carrier.base,
        E911_ACTIVATION_WAIT_MS: '250',
        E911_ACTIVATION_POLL_MS: '20',
        // "Register all again" stops starting phones after this long.
        E911_REREGISTER_FOR_MS: '1000',
      },
    });
    base = proc.base;

    const login = async (email, door) => {
      const res = await api(`/auth/${door}`, { method: 'POST', body: { email, password: 'test-password-1234' } });
      assert.equal(res.status, 200, `${email}: ${res.body.error}`);
      return res.body.token;
    };
    tokens.staff = await login('super@x.com', 'login');
    tokens.reseller = await login('rs@x.com', 'login');
    tokens.stranger = await login('other@x.com', 'login');
    tokens.admin = await login('admin@acme.com', 'login');
    tokens.birch = await login('admin@birch.com', 'login');
    tokens.dana = await login('dana@acme.com', 'app/login');
    tokens.eli = await login('eli@acme.com', 'app/login');

    const Database = (await import('better-sqlite3')).default;
    db = new Database(dbPath);
    db.pragma('busy_timeout = 4000');
  });

  after(() => {
    proc?.stop();
    db?.close();
    carrier.server?.close();
  });

  const row = (deviceId = 100) => db.prepare('SELECT * FROM e911_locations WHERE device_id = ?').get(deviceId);
  const audits = (action) =>
    db.prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY id').all(action).map((a) => ({ ...a, detail: JSON.parse(a.detail || '{}') }));
  const did = (e164, type = 'unrouted', destination = null, tenantId = 1) =>
    db
      .prepare(`INSERT INTO dids (reseller_id, tenant_id, e164, destination_type, destination_id, status) VALUES (1,?,?,?,?,'active')`)
      .run(tenantId, e164, type, destination).lastInsertRowid;
  /** A clean account: the spare number first, as the report had it, then what the test names. */
  const reset = ({ dana = true, menu = true, eli = false } = {}) => {
    db.prepare('DELETE FROM e911_locations').run();
    db.prepare('DELETE FROM dids').run();
    db.prepare('DELETE FROM audit_log').run();
    db.prepare(`UPDATE users SET name = 'Dana Brooks' WHERE id = 5`).run();
    carrier.clear();
    did(SPARE);
    if (menu) did(MENU, 'ivr', 50);
    if (dana) did(DANA, 'extension', 10);
    if (eli) did(ELI, 'extension', 11);
  };
  const save = (deviceId, extra = {}, token = tokens.admin) =>
    api(`/e911/${deviceId}`, { method: 'PUT', token, body: { ...ADDRESS, ...extra } });
  const register = (deviceId, token = tokens.admin) => api(`/e911/${deviceId}/register`, { method: 'POST', token });
  /** Saved and registered, by an administrator, with nothing typed. */
  const registered = async (deviceId = 100) => {
    assert.equal((await save(deviceId)).status, 200);
    const res = await register(deviceId);
    assert.equal(res.status, 200, res.body.error);
    carrier.calls = [];
    return row(deviceId);
  };
  const coverageOf = async (token = tokens.admin, query = '') => (await api(`/e911/coverage${query}`, { token })).body.data;

  test('nothing is registered again by the server starting, or by anybody looking', async () => {
    // The seed holds a phone the page is about to flag. The server has started
    // and been logged in to seven times.
    const cov = await coverageOf(tokens.staff, '?tenantId=1');
    const list = (await api('/e911?tenantId=1', { token: tokens.staff })).body.data;
    assert.deepEqual(cov.callback_gaps.map((g) => [g.device_id, g.calls_back, g.would_send, g.reregister]), [[102, SPARE, MENU, true]]);
    const lobby = list.find((r) => r.device_id === 102);
    assert.deepEqual([lobby.calls_back, lobby.calls_back_answers, lobby.calls_back_reach, lobby.would_send], [SPARE, false, 'nobody', MENU]);
    assert.match(lobby.callback_gap, /rings nothing/);
    assert.deepEqual(carrier.calls, [], 'the carrier was called without anybody pressing anything');
    assert.deepEqual(
      [row(102).provider_endpoint_id, row(102).callback_number, row(102).callback_source, row(102).registered_callback],
      ['ep-old', SPARE, '', ''],
    );
    // One function registers, and two routes call it: the button on a phone,
    // and the button for every flagged phone. Nothing else in the server or
    // its scripts does.
    const callers = [];
    const walk = (folder) => {
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        // The table of who may use which route names every one and calls none.
        if (entry.name === 'node_modules' || entry.name === 'platform-policy.js') continue;
        const full = path.join(folder, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(?:m?js|sh)$/.test(entry.name)) {
          const text = fs.readFileSync(full, 'utf8');
          if (/registerWithCarrier\(|reregister-flagged|callbackNumber:/.test(text)) callers.push(path.relative(REPO, full));
        }
      }
    };
    walk(path.join(ROOT, 'src'));
    walk(path.join(REPO, 'scripts'));
    assert.deepEqual(callers.sort(), ['server/src/routes/e911.js']);
    const routes = fs.readFileSync(path.join(ROOT, 'src', 'routes', 'e911.js'), 'utf8');
    assert.equal(routes.match(/await registerWithCarrier\(req, device\)/g).length, 2);
    assert.equal(routes.match(/\.provision\(/g).length, 1);
  });

  test('the carrier is given the number that rings the phone and the name of the person it is assigned to', async () => {
    reset();
    assert.equal((await save(100)).status, 200);
    // Saving an address chooses nothing: the number is chosen when the phone is registered.
    assert.deepEqual([row().callback_number, row().callback_source], ['', '']);
    const res = await register(100);
    assert.equal(res.status, 200, res.body.error);
    assert.deepEqual(carrier.calls, ['POST /dynamic_emergency_addresses', 'POST /dynamic_emergency_endpoints']);
    assert.deepEqual(carrier.sent, [{ dynamic_emergency_address_id: row().provider_address_id, callback_number: DANA, caller_name: 'Acme - Dana Brooks' }]);
    // Not the account's first number, which is what used to be sent.
    assert.notEqual(carrier.sent[0].callback_number, SPARE);
    const after = row();
    assert.deepEqual(
      [after.callback_number, after.callback_source, after.registered_callback, after.registered_name, after.status],
      [DANA, 'rule', DANA, 'Acme - Dana Brooks', 'verified'],
    );
    assert.equal(after.sip_from_id, carrier.endpoints.get(after.provider_endpoint_id).sip_from_id);
    assert.equal(res.body.data.dispatchable, true);
    assert.equal(res.body.data.location.registered_callback, DANA);
    // And it is written down who chose it.
    const [log] = audits('e911.registered_with_carrier');
    assert.deepEqual(
      [log.detail.callback_number, log.detail.callback_chosen_by, log.detail.caller_name, log.tenant_id],
      [DANA, 'the portal (line)', 'Acme - Dana Brooks', 1],
    );
    // No gap, and the page is told what it rings.
    const cov = await coverageOf();
    assert.deepEqual(cov.callback_gaps, []);
    const one = (await api('/e911/100', { token: tokens.admin })).body.data;
    assert.equal(one.caller_name, 'Acme - Dana Brooks');
    assert.deepEqual([one.callback.calls_back, one.callback.calls_back_answers, one.callback.callback_gap], [DANA, true, '']);
  });

  test('a number the portal chose is chosen afresh the next time, on the address the carrier already has', async () => {
    reset();
    const first = await registered();
    // The line's number leaves the account.
    db.prepare('DELETE FROM dids WHERE e164 = ?').run(DANA);
    const gap = (await coverageOf()).callback_gaps.find((g) => g.device_id === 100);
    assert.match(gap.reason, /is no longer one of this account's active numbers/);
    assert.deepEqual([gap.would_send, gap.reregister], [MENU, true]);

    const res = await register(100);
    assert.equal(res.status, 200, res.body.error);
    const after = row();
    // The new endpoint first, on the same address; the old one removed last.
    assert.deepEqual(carrier.calls, [
      `GET /dynamic_emergency_addresses/${first.provider_address_id}`,
      'POST /dynamic_emergency_endpoints',
      `DELETE /dynamic_emergency_endpoints/${first.provider_endpoint_id}`,
    ]);
    assert.deepEqual(carrier.sent.at(-1), { dynamic_emergency_address_id: first.provider_address_id, callback_number: MENU, caller_name: 'Acme - Dana Brooks' });
    assert.notEqual(after.provider_endpoint_id, first.provider_endpoint_id);
    assert.equal(after.provider_address_id, first.provider_address_id);
    assert.deepEqual([after.callback_number, after.callback_source, after.registered_callback], [MENU, 'rule', MENU]);
    // One address and one endpoint at the carrier, not one per attempt.
    assert.deepEqual([[...carrier.addresses.keys()], [...carrier.endpoints.keys()]], [[first.provider_address_id], [after.provider_endpoint_id]]);
    assert.equal(audits('e911.registered_with_carrier').at(-1).detail.replaced_endpoint, first.provider_endpoint_id);
    assert.deepEqual((await coverageOf()).callback_gaps, []);
  });

  test('a number a person typed is kept through every registration, until it is cleared', async () => {
    reset();
    await registered();
    let res = await save(100, { callback_number: MOBILE, callback_typed: true });
    assert.equal(res.status, 200, res.body.error);
    assert.deepEqual([row().callback_number, row().callback_source], [MOBILE, 'typed']);
    // The address did not change, so the registration stands -- with the
    // number the carrier was given, and the page says the two differ.
    assert.deepEqual([row().registered_callback, row().status], [DANA, 'verified']);
    const gap = (await coverageOf()).callback_gaps.find((g) => g.device_id === 100);
    assert.deepEqual([gap.calls_back, gap.would_send, gap.reregister], [DANA, MOBILE, true]);
    const saved = audits('e911.registered').at(-1).detail.callback;
    assert.deepEqual(saved, { from: DANA, to: MOBILE, chosen_by: 'a person' });

    res = await register(100);
    assert.equal(res.status, 200, res.body.error);
    assert.equal(carrier.sent.at(-1).callback_number, MOBILE);
    assert.deepEqual([row().callback_number, row().callback_source, row().registered_callback], [MOBILE, 'typed', MOBILE]);
    assert.equal(audits('e911.registered_with_carrier').at(-1).detail.callback_chosen_by, 'a person');
    // Not a gap: it is somebody's choice, and the row says the portal cannot tell where it rings.
    assert.deepEqual((await coverageOf()).callback_gaps, []);
    // Whatever the account's numbers do afterwards.
    db.prepare('DELETE FROM dids WHERE e164 = ?').run(DANA);
    res = await register(100);
    assert.equal(carrier.sent.at(-1).callback_number, MOBILE);
    assert.equal(row().callback_source, 'typed');

    // Cleared: the portal chooses again.
    res = await save(100, { callback_number: '' });
    assert.deepEqual([row().callback_number, row().callback_source], ['', '']);
    res = await register(100);
    assert.equal(carrier.sent.at(-1).callback_number, MENU);
    assert.deepEqual([row().callback_number, row().callback_source], [MENU, 'rule']);
  });

  test('a number a form posts back is not taken for one a person typed', async () => {
    reset();
    await registered();
    assert.equal(row().callback_source, 'rule');
    // A copy of the page from before the update: it sends the number the row
    // has, and no word about who typed it.
    await save(100, { callback_number: DANA });
    assert.deepEqual([row().callback_number, row().callback_source], [DANA, 'rule']);
    // Written the way that page allowed, without its +.
    await save(100, { callback_number: DANA.slice(1) });
    assert.deepEqual([row().callback_number, row().callback_source], [DANA, 'rule']);
    // A caller that says nothing about the number leaves it alone.
    const { unit: _unit, ...bare } = ADDRESS;
    assert.equal((await api('/e911/100', { method: 'PUT', token: tokens.admin, body: { ...bare, unit: ADDRESS.unit, notes: 'by the window' } })).status, 200);
    assert.deepEqual([row().callback_number, row().callback_source, row().notes], [DANA, 'rule', 'by the window']);
    // That page also filled an empty field with the portal's suggestion.
    db.prepare(`UPDATE e911_locations SET callback_number = '', callback_source = '' WHERE device_id = 100`).run();
    await save(100, { callback_number: DANA });
    assert.deepEqual([row().callback_number, row().callback_source], [DANA, 'rule']);
    // None of that was a change at the carrier, or needs one.
    assert.deepEqual(carrier.calls, []);
    assert.deepEqual((await coverageOf()).callback_gaps, []);
    // And so the number still follows the rule: the line gets another number.
    db.prepare('UPDATE dids SET destination_type = ?, destination_id = NULL WHERE e164 = ?').run('unrouted', DANA);
    await register(100);
    assert.equal(carrier.sent.at(-1).callback_number, MENU);

    // A different number, from the same old page, is a person's.
    await save(100, { callback_number: MOBILE });
    assert.deepEqual([row().callback_number, row().callback_source], [MOBILE, 'typed']);
    // And the new page says so outright, even for the number the rule gives.
    await save(100, { callback_number: MENU, callback_typed: true });
    assert.deepEqual([row().callback_number, row().callback_source], [MENU, 'typed']);
    // Not a telephone number: refused, in words.
    const bad = await save(100, { callback_number: '+1614)x', callback_typed: true });
    assert.equal(bad.status, 422);
    assert.match(JSON.stringify(bad.body), /Type the callback number with its country code, like \+15125550199/);
    assert.equal(row().callback_number, MENU);
  });

  test('a phone registered before any of this was recorded: found, left alone, and put right by registering', async () => {
    reset();
    await registered();
    // As the old default left it: the account's first number, nothing marked.
    carrier.endpoints.get(row().provider_endpoint_id).callback_number = SPARE;
    db.prepare(
      `UPDATE e911_locations SET callback_number = ?, callback_source = '', registered_callback = '', registered_name = '' WHERE device_id = 100`,
    ).run(SPARE);
    const before = row();

    const listed = (await api('/e911', { token: tokens.admin })).body.data.find((r) => r.device_id === 100);
    assert.deepEqual(
      [listed.calls_back, listed.calls_back_answers, listed.calls_back_source, listed.would_send, listed.direct_number, listed.reregister],
      [SPARE, false, 'not recorded', DANA, DANA, true],
    );
    assert.match(listed.callback_gap, /The carrier calls back \+16145550001, which rings nothing/);
    assert.equal(listed.callback_source, '');

    // The form posting its number back does not make it somebody's choice --
    // and what the carrier holds is written down before the row is touched.
    await save(100, { callback_number: SPARE });
    assert.deepEqual(
      [row().callback_number, row().callback_source, row().registered_callback, row().registered_name],
      [SPARE, '', SPARE, 'Acme - Dana Brooks'],
    );
    assert.equal(row().provider_endpoint_id, before.provider_endpoint_id);
    assert.deepEqual(carrier.calls, []);

    const res = await register(100);
    assert.equal(res.status, 200, res.body.error);
    assert.equal(carrier.sent.at(-1).callback_number, DANA);
    assert.deepEqual([row().callback_number, row().callback_source, row().registered_callback], [DANA, 'rule', DANA]);
    assert.deepEqual((await coverageOf()).callback_gaps, []);
  });

  test('a person may keep such a number on purpose, by typing it', async () => {
    reset();
    await registered();
    db.prepare(
      `UPDATE e911_locations SET callback_number = ?, callback_source = '', registered_callback = '', registered_name = '' WHERE device_id = 100`,
    ).run(MENU);
    await save(100, { callback_number: MENU, callback_typed: true });
    assert.deepEqual([row().callback_number, row().callback_source], [MENU, 'typed']);
    await register(100);
    assert.equal(carrier.sent.at(-1).callback_number, MENU);
    assert.deepEqual((await coverageOf()).callback_gaps, []);
  });

  test('when the carrier refuses the new registration, the one the phone had is exactly as it was', async () => {
    reset();
    const before = await registered();
    db.prepare('DELETE FROM dids WHERE e164 = ?').run(DANA);

    carrier.refuseEndpoint = () => ({ detail: 'The callback number is not valid for emergency use.' });
    let res = await register(100);
    assert.equal(res.status, 422);
    assert.ok(
      res.body.error.startsWith(
        'Telnyx: The callback number is not valid for emergency use. The registration this phone already had was left as it was. ',
      ),
      res.body.error,
    );
    // A refusal could be the carrier not taking a second endpoint on the
    // address: what to do then is said, with what it costs.
    assert.match(res.body.error, /If the carrier's words say it will not take a second registration on an address it already holds, send those words to whoever looks after this system/);
    assert.match(res.body.error, /the phone has no registration from the save until that succeeds/);
    assert.deepEqual(row(), before);
    // Nothing was removed at the carrier, and nothing new was left there.
    assert.equal(carrier.calls.filter((c) => c.startsWith('DELETE')).length, 0);
    assert.deepEqual([...carrier.endpoints.keys()], [before.provider_endpoint_id]);
    assert.deepEqual(audits('e911.register_failed').at(-1).detail.kept, 'the registration it already had');
    // The phone still has its location, and is still listed for its number.
    const cov = await coverageOf();
    assert.equal(cov.devices.find((d) => d.device_id === 100).dispatchable, true);
    assert.equal(cov.callback_gaps.find((g) => g.device_id === 100).reregister, true);

    // The carrier failing, as against refusing.
    carrier.refuseEndpoint = () => ({ status: 503, detail: 'Service unavailable' });
    res = await register(100);
    assert.equal(res.status, 424);
    assert.equal(res.body.error, 'Telnyx: Service unavailable. The registration this phone already had was left as it was.');
    assert.deepEqual(row(), before);
    assert.equal(carrier.calls.filter((c) => c.startsWith('DELETE')).length, 0);

    // And once it accepts, the phone moves over.
    carrier.refuseEndpoint = null;
    res = await register(100);
    assert.equal(res.status, 200, res.body.error);
    assert.equal(row().registered_callback, MENU);
    assert.deepEqual([...carrier.endpoints.keys()], [row().provider_endpoint_id]);
  });

  test('when the carrier has to validate the address afresh, the phone stays registered meanwhile', async () => {
    reset();
    const before = await registered();
    // The carrier no longer has the address the portal remembers, and takes
    // its time over the new one.
    carrier.addresses.delete(before.provider_address_id);
    carrier.newAddressStatus = 'pending';
    let res = await register(100);
    assert.equal(res.status, 409);
    assert.match(res.body.error, /still validating this emergency address.*The registration it already had was left as it was: press Register again in a minute/);
    const waiting = row();
    const { provider_address_id: fresh, ...rest } = waiting;
    const { provider_address_id: _old, ...same } = before;
    assert.deepEqual(rest, same, 'more than the address being validated was changed');
    assert.notEqual(fresh, before.provider_address_id);
    assert.equal(waiting.status, 'verified');
    assert.equal(carrier.calls.filter((c) => c.startsWith('DELETE')).length, 0);
    assert.equal((await coverageOf()).devices.find((d) => d.device_id === 100).dispatchable, true);

    // It finishes from that address, not from a third.
    carrier.addresses.get(fresh).status = 'activated';
    carrier.calls = [];
    res = await register(100);
    assert.equal(res.status, 200, res.body.error);
    assert.deepEqual(carrier.calls, [
      `GET /dynamic_emergency_addresses/${fresh}`,
      'POST /dynamic_emergency_endpoints',
      `DELETE /dynamic_emergency_endpoints/${before.provider_endpoint_id}`,
    ]);
    assert.equal(row().provider_address_id, fresh);
  });

  test('a phone with no registration yet is marked as refused, in the carrier\'s words, as before', async () => {
    reset({ eli: true });
    await save(101);
    carrier.refuseEndpoint = () => ({ detail: 'The callback number is not valid for emergency use.' });
    let res = await register(101);
    assert.equal(res.status, 422);
    assert.equal(res.body.error, 'Telnyx: The callback number is not valid for emergency use.');
    assert.deepEqual(
      [row(101).status, row(101).provider_error, row(101).provider_endpoint_id],
      ['rejected', 'Telnyx: The callback number is not valid for emergency use.', ''],
    );
    // And still waits, as before, when the carrier has not finished validating.
    reset({ eli: true });
    await save(101);
    carrier.newAddressStatus = 'pending';
    res = await register(101);
    assert.equal(res.status, 409);
    assert.match(res.body.error, /^Telnyx is still validating this emergency address\. It is kept, and nothing is registered yet/);
    assert.equal(row(101).status, 'pending');
    assert.ok(row(101).provider_address_id);
  });

  test('an old endpoint the carrier will not remove does not undo the new registration, and is written down', async () => {
    reset();
    const before = await registered();
    db.prepare('DELETE FROM dids WHERE e164 = ?').run(DANA);
    carrier.failDelete = true;
    const res = await register(100);
    assert.equal(res.status, 200, res.body.error);
    assert.notEqual(row().provider_endpoint_id, before.provider_endpoint_id);
    assert.equal(row().registered_callback, MENU);
    const detail = audits('e911.registered_with_carrier').at(-1).detail;
    assert.equal(detail.replaced_endpoint, before.provider_endpoint_id);
    assert.match(detail.replaced_endpoint_not_removed, /Try again later/);
  });

  test('an account with no number at all cannot register, and is told why', async () => {
    reset({ dana: false, menu: false });
    db.prepare('DELETE FROM dids').run();
    await save(100);
    const res = await register(100);
    assert.equal(res.status, 422);
    assert.match(res.body.error, /A callback number is required/);
    assert.deepEqual(carrier.calls, []);
  });

  test('"Check with carrier" compares the number and the name the carrier holds with what would be sent now', async () => {
    reset();
    const mine = await registered();
    let res = await api('/e911/100/carrier', { token: tokens.admin });
    assert.equal(res.status, 200, res.body.error);
    assert.equal(res.body.data.ok, true);
    assert.deepEqual(res.body.data.expected, { callback_number: DANA, caller_name: 'Acme - Dana Brooks' });
    assert.equal(res.body.data.endpoint.callback_number, DANA);
    assert.match(res.body.data.verdict, /A 911 call from it will carry this location\./);

    // What only the carrier knows about a phone registered before the update.
    carrier.endpoints.get(mine.provider_endpoint_id).callback_number = SPARE;
    res = await api('/e911/100/carrier', { token: tokens.admin });
    assert.equal(res.body.data.ok, false);
    assert.equal(
      res.body.data.verdict,
      `The carrier holds this address and an endpoint for this device, and would call back ${SPARE}. The callback number for this phone is now ${DANA}. Register again so the carrier has it.`,
    );
    carrier.endpoints.get(mine.provider_endpoint_id).callback_number = DANA.slice(1);
    carrier.endpoints.get(mine.provider_endpoint_id).caller_name = 'Acme - Dana desk';
    res = await api('/e911/100/carrier', { token: tokens.admin });
    assert.equal(res.body.data.ok, false);
    assert.match(res.body.data.verdict, /under the name "Acme - Dana desk"\. The name for this phone is now "Acme - Dana Brooks"\. Register again/);
    // Reading is all it does.
    assert.ok(carrier.calls.every((c) => c.startsWith('GET ')));
  });

  // ------------------------------------------ the new endpoint's own status ---

  test('a registered phone is moved over only once the carrier says the new endpoint is activated', async () => {
    reset();
    const before = await registered();
    db.prepare('DELETE FROM dids WHERE e164 = ?').run(DANA);
    carrier.endpointSays = ['pending', 'pending', 'activated'];
    const res = await register(100);
    assert.equal(res.status, 200, res.body.error);
    const made = row().provider_endpoint_id;
    // Read back until activated, and only then is the old one removed.
    assert.deepEqual(carrier.calls, [
      `GET /dynamic_emergency_addresses/${before.provider_address_id}`,
      'POST /dynamic_emergency_endpoints',
      `GET /dynamic_emergency_endpoints/${made}`,
      `GET /dynamic_emergency_endpoints/${made}`,
      `DELETE /dynamic_emergency_endpoints/${before.provider_endpoint_id}`,
    ]);
    assert.deepEqual([row().registered_callback, row().status], [MENU, 'verified']);
    assert.deepEqual([...carrier.endpoints.keys()], [made]);
  });

  test('one the carrier rejects, or has not activated in time, is deleted, and the phone keeps exactly what it had', async () => {
    for (const says of [['pending', 'rejected'], ['pending']]) {
      reset();
      const before = await registered();
      db.prepare('DELETE FROM dids WHERE e164 = ?').run(DANA);
      carrier.endpointSays = says;
      const res = await register(100);
      const rejected = says.includes('rejected');
      assert.equal(res.status, rejected ? 422 : 409, res.body.error);
      assert.match(
        res.body.error,
        rejected
          ? /^Telnyx rejected the emergency endpoint for this phone, so it was not registered\./
          : /^Telnyx took the emergency endpoint for this phone but had not activated it after \d+ second\(s\) \(it said "pending"\)\. .*so it was deleted again and nothing was registered\./,
      );
      assert.match(res.body.error, /The registration this phone already had was left as it was\./);
      // Not activated in time is not a refusal: the second-endpoint advice is
      // for the carrier turning the endpoint down.
      if (!rejected) assert.doesNotMatch(res.body.error, /second registration/);
      // The row, and so the phone's entry in the dialplan, is as it was; the
      // old endpoint is still at the carrier and the new one is not.
      assert.deepEqual(row(), before);
      assert.deepEqual([...carrier.endpoints.keys()], [before.provider_endpoint_id]);
      assert.equal(carrier.calls.filter((c) => c === `DELETE /dynamic_emergency_endpoints/${before.provider_endpoint_id}`).length, 0);
      assert.equal(audits('e911.register_failed').at(-1).detail.kept, 'the registration it already had');
      const cov = await coverageOf();
      assert.equal(cov.devices.find((d) => d.device_id === 100).dispatchable, true);
      assert.equal(cov.callback_gaps.find((g) => g.device_id === 100).reregister, true, 'still listed, to be pressed again');
    }
  });

  test('a phone with no registration keeps an endpoint the carrier is still activating, said as not yet activated', async () => {
    // It has nothing to lose: its 911 call carries no address either way until
    // the carrier activates the endpoint, and deleting it would mean a carrier
    // that takes longer than the wait could never register the phone at all.
    reset({ eli: true });
    await save(101);
    carrier.endpointSays = ['pending'];
    let res = await register(101);
    assert.equal(res.status, 200, res.body.error);
    const made = row(101).provider_endpoint_id;
    assert.ok(made, 'kept on the row');
    assert.deepEqual([...carrier.endpoints.keys()], [made], 'kept at the carrier, not deleted');
    assert.equal(carrier.calls.filter((c) => c.startsWith('DELETE ')).length, 0);
    assert.deepEqual([row(101).status, row(101).registered_callback], ['verified', ELI]);
    assert.match(row(101).provider_error, /^The carrier took this registration but had not activated it yet\./);
    assert.equal(audits('e911.registered_with_carrier').at(-1).detail.endpoint_status, 'pending');
    // The page says so rather than showing it as done.
    assert.match(fs.readFileSync(new URL('../../web/src/pages/Emergency.tsx', import.meta.url), 'utf8'), /registered, not yet activated/);

    // Checked while still pending: the note stays.
    res = await api('/e911/101/carrier', { token: tokens.admin });
    assert.equal(res.body.data.ok, false);
    assert.match(row(101).provider_error, /had not activated it yet/);
    // Checked once the carrier has activated it: the note comes off.
    carrier.endpoints.get(made).status = 'activated';
    carrier.reads.delete(made);
    res = await api('/e911/101/carrier', { token: tokens.admin });
    assert.equal(res.body.data.ok, true, res.body.data.verdict);
    assert.equal(row(101).provider_error, '');
  });

  test('a phone with no registration is marked refused when the carrier rejects the endpoint', async () => {
    reset({ eli: true });
    await save(101);
    carrier.endpointSays = ['pending', 'rejected'];
    let res = await register(101);
    assert.equal(res.status, 422);
    assert.equal(row(101).status, 'rejected');
    assert.equal(carrier.endpoints.size, 0, 'nothing left at the carrier');
    assert.doesNotMatch(res.body.error, /second registration/, 'there was no registration for a second to join');
    assert.equal((await coverageOf()).devices.find((d) => d.device_id === 101).dispatchable, false);
    // And once the carrier activates them, it registers, with no note.
    carrier.endpointSays = ['activated'];
    res = await register(101);
    assert.equal(res.status, 200, res.body.error);
    assert.deepEqual([row(101).status, row(101).registered_callback, row(101).provider_error], ['verified', ELI, '']);
  });

  test('"Check with carrier" judges the endpoint\'s own status, and a name only by its words', async () => {
    reset();
    const mine = await registered();
    const held = carrier.endpoints.get(mine.provider_endpoint_id);
    for (const status of ['pending', 'rejected', '']) {
      held.status = status;
      carrier.reads.delete(mine.provider_endpoint_id);
      const res = await api('/e911/100/carrier', { token: tokens.admin });
      assert.equal(res.body.data.ok, false, status);
      assert.match(res.body.data.verdict, status === 'rejected' ? /has rejected the endpoint/ : /holds the endpoint for this device as "(pending|unknown)", not activated/);
    }
    held.status = 'activated';
    // The same name in capitals, with its spaces tidied differently, is the same name.
    held.caller_name = 'ACME -  DANA BROOKS';
    const res = await api('/e911/100/carrier', { token: tokens.admin });
    assert.equal(res.body.data.ok, true, res.body.data.verdict);
  });

  test('a carrier that will not take a second endpoint on the address: the phone keeps its registration, and is told what to do', async () => {
    reset();
    const before = await registered();
    db.prepare('DELETE FROM dids WHERE e164 = ?').run(DANA);
    carrier.refuseEndpoint = (body) =>
      [...carrier.endpoints.values()].some((e) => e.dynamic_emergency_address_id === body.dynamic_emergency_address_id)
        ? { detail: 'An endpoint already exists for this address.' }
        : null;
    for (let press = 0; press < 2; press += 1) {
      const res = await register(100);
      assert.equal(res.status, 422);
      assert.match(res.body.error, /^Telnyx: An endpoint already exists for this address\. The registration this phone already had was left as it was\. /);
      assert.match(res.body.error, /send those words to whoever looks after this system before doing anything else \(see "Not yet proven" in the deployment guide\)/);
      assert.match(res.body.error, /change the address, save and register/);
      assert.deepEqual(row(), before);
    }
    // Nothing was deleted first to get round it.
    assert.equal(carrier.calls.filter((c) => c.startsWith('DELETE')).length, 0);
  });

  // ---------------------------------------------------- typing a number ---

  test('ten digits typed are a US number; eleven starting with 1 likewise; anything else needs its country code', async () => {
    reset();
    await registered();
    let res = await save(100, { callback_number: '5125550199', callback_typed: true });
    assert.equal(res.status, 200, res.body.error);
    assert.deepEqual([row().callback_number, row().callback_source], ['+15125550199', 'typed']);
    // Not +5125550199, which is in Peru, and is what it used to become.
    res = await save(100, { callback_number: '13125551234', callback_typed: true });
    assert.deepEqual([row().callback_number, row().callback_source], ['+13125551234', 'typed']);
    res = await save(100, { callback_number: '445125550199', callback_typed: true });
    assert.equal(res.body.error, 'Type the callback number with its country code, like +15125550199. Ten digits are read as a US or Canadian number.');
    for (const typed of ['445125550199', '51255501', '0512555019', '1512555019']) {
      res = await save(100, { callback_number: typed, callback_typed: true });
      assert.equal(res.status, 422, typed);
      // In the error itself, or -- for something that is not a number at
      // all -- beside the field it is about.
      assert.match(JSON.stringify(res.body), /Type the callback number with its country code, like \+15125550199/, typed);
      assert.equal(row().callback_number, '+13125551234', `${typed} changed the row`);
    }
    // With its country code, anything the carrier could ring.
    res = await save(100, { callback_number: '+445125550199', callback_typed: true });
    assert.deepEqual([res.status, row().callback_number], [200, '+445125550199']);
    // A number already on a row, from before, posted back unchanged by the
    // form: kept, and the save goes through.
    db.prepare(`UPDATE e911_locations SET callback_number = '445125550199', callback_source = '' WHERE device_id = 100`).run();
    res = await save(100, { callback_number: '445125550199' });
    assert.equal(res.status, 200, res.body.error);
    assert.deepEqual([row().callback_number, row().callback_source], ['+445125550199', '']);
    // And a registration sends what was stored.
    await save(100, { callback_number: '6145550177', callback_typed: true });
    assert.equal((await register(100)).status, 200);
    assert.equal(carrier.sent.at(-1).callback_number, '+16145550177');
  });

  // ------------------------------- a number somebody may have typed on purpose ---

  test('a registration from before the update, under a number not the account\'s: both said, kept out of "Register all"', async () => {
    reset({ eli: true });
    // Dana's phone, as an older page left it: a mobile, unmarked.
    const dana = await registered(100);
    carrier.endpoints.get(dana.provider_endpoint_id).callback_number = MOBILE;
    db.prepare(
      `UPDATE e911_locations SET callback_number = ?, callback_source = '', registered_callback = '', registered_name = '' WHERE device_id = 100`,
    ).run(MOBILE);
    // Eli's: registered under the menu, and since given a number of his own.
    db.prepare('DELETE FROM dids WHERE e164 = ?').run(ELI);
    const eli = await registered(101);
    did(ELI, 'extension', 11);
    const before = row(100);

    const gaps = (await coverageOf()).callback_gaps;
    const mine = gaps.find((g) => g.device_id === 100);
    assert.deepEqual([mine.calls_back, mine.would_send, mine.reregister, mine.may_be_typed], [MOBILE, DANA, true, true]);
    assert.equal(
      mine.reason,
      `The carrier calls back ${MOBILE}, which is not one of this account's active numbers. This phone was registered before ` +
        'the portal recorded who chose its number, so it cannot tell whether somebody typed that number on purpose (a mobile, ' +
        "say) or it was the account's and has since left it. If it was typed on purpose, open the phone, type it in as the " +
        `callback number and save: it is then kept. If not, register the phone again, which sends ${DANA}, which rings this ` +
        "phone's own line (extension 100).",
    );
    assert.doesNotMatch(mine.reason, /no longer/);
    assert.equal(gaps.find((g) => g.device_id === 101).may_be_typed, false);
    // The page's own list says the same.
    const listed = (await api('/e911', { token: tokens.admin })).body.data.find((r) => r.device_id === 100);
    assert.equal(listed.may_be_typed, true);

    carrier.calls = [];
    const res = await api('/e911/reregister-flagged', { method: 'POST', token: tokens.admin });
    assert.equal(res.status, 200, res.body.error);
    assert.deepEqual(res.body.data, { registered: [{ device_id: 101, label: 'Eli desk', callback_number: ELI }], failed: [], remaining: 0 });
    assert.deepEqual(row(100), before, 'replaced by the press for everybody');
    assert.ok(carrier.endpoints.has(dana.provider_endpoint_id));
    assert.notEqual(row(101).provider_endpoint_id, eli.provider_endpoint_id);

    // Kept on purpose: typed in again and saved. No change at the carrier.
    carrier.calls = [];
    assert.equal((await save(100, { callback_number: MOBILE, callback_typed: true })).status, 200);
    assert.deepEqual([row(100).callback_number, row(100).callback_source, row(100).registered_callback], [MOBILE, 'typed', MOBILE]);
    assert.deepEqual((await coverageOf()).callback_gaps, []);
    assert.deepEqual(carrier.calls, []);

    // Or, on another such phone, replaced by its own button.
    db.prepare(`UPDATE e911_locations SET callback_source = '', registered_callback = '' WHERE device_id = 100`).run();
    assert.equal((await register(100)).status, 200);
    assert.deepEqual([row(100).registered_callback, row(100).callback_source], [DANA, 'rule']);
  });

  // -------------------------------------------- every flagged phone at once ---

  describe('"Register all again"', () => {
    /** Dana's and Eli's phones registered, then each line given a number of its own: both flagged. */
    const twoFlagged = async () => {
      reset({ dana: false });
      const dana = await registered(100);
      const eli = await registered(101);
      assert.deepEqual([dana.registered_callback, eli.registered_callback], [MENU, MENU]);
      did(DANA, 'extension', 10);
      did(ELI, 'extension', 11);
      carrier.calls = [];
      carrier.sent = [];
      return { dana, eli };
    };
    const all = (token, query = '') => api(`/e911/reregister-flagged${query}`, { method: 'POST', token });

    test('registers each flagged phone the way its own button does, and says which', async () => {
      const { dana, eli } = await twoFlagged();
      assert.deepEqual((await coverageOf()).callback_gaps.map((g) => [g.device_id, g.would_send, g.reregister]), [[100, DANA, true], [101, ELI, true]]);
      const res = await all(tokens.admin);
      assert.equal(res.status, 200, res.body.error);
      assert.deepEqual(res.body.data, {
        registered: [
          { device_id: 100, label: 'Dana desk', callback_number: DANA },
          { device_id: 101, label: 'Eli desk', callback_number: ELI },
        ],
        failed: [],
        remaining: 0,
      });
      assert.deepEqual(carrier.sent.map((s) => [s.callback_number, s.caller_name]), [[DANA, 'Acme - Dana Brooks'], [ELI, 'Acme - Eli Stone']]);
      // New before old, for each.
      assert.deepEqual(carrier.calls, [
        `GET /dynamic_emergency_addresses/${dana.provider_address_id}`,
        'POST /dynamic_emergency_endpoints',
        `DELETE /dynamic_emergency_endpoints/${dana.provider_endpoint_id}`,
        `GET /dynamic_emergency_addresses/${eli.provider_address_id}`,
        'POST /dynamic_emergency_endpoints',
        `DELETE /dynamic_emergency_endpoints/${eli.provider_endpoint_id}`,
      ]);
      // Each audited as its own change, by the person who pressed.
      const logged = audits('e911.registered_with_carrier').slice(-2);
      assert.deepEqual(logged.map((a) => [a.actor_email, a.tenant_id, a.detail.device, a.detail.callback_number]), [
        ['admin@acme.com', 1, 'Dana desk', DANA],
        ['admin@acme.com', 1, 'Eli desk', ELI],
      ]);
      assert.deepEqual((await coverageOf()).callback_gaps, []);
      // Pressed again: nothing is flagged, so nothing is done.
      carrier.calls = [];
      assert.deepEqual((await all(tokens.admin)).body.data, { registered: [], failed: [], remaining: 0 });
      assert.deepEqual(carrier.calls, []);
    });

    test('one phone the carrier refuses does not stop the rest, and keeps what it had', async () => {
      const { dana } = await twoFlagged();
      carrier.refuseEndpoint = (body) => (body.callback_number === DANA ? { detail: 'The callback number is not valid for emergency use.' } : null);
      const res = await all(tokens.admin);
      assert.equal(res.status, 200, res.body.error);
      assert.deepEqual(res.body.data.registered, [{ device_id: 101, label: 'Eli desk', callback_number: ELI }]);
      assert.deepEqual(res.body.data.failed.map((f) => [f.device_id, f.label]), [[100, 'Dana desk']]);
      assert.match(
        res.body.data.failed[0].error,
        /^Telnyx: The callback number is not valid for emergency use\. The registration this phone already had was left as it was\. /,
      );
      assert.deepEqual(row(100), dana);
      assert.ok(carrier.endpoints.has(dana.provider_endpoint_id));
    });

    test('leaves alone the phones that are not flagged, and the ones registering again would not help', async () => {
      reset();
      const dana = await registered(100);
      // Eli's: typed by a person, and since routed nowhere. Listed, with
      // something else to do about it -- not a button.
      await save(101, { callback_number: SPARE, callback_typed: true });
      assert.equal((await register(101)).status, 200);
      const eli = row(101);
      carrier.calls = [];
      const gaps = (await coverageOf()).callback_gaps;
      assert.deepEqual(gaps.map((g) => [g.device_id, g.reregister]), [[101, false]]);
      const res = await all(tokens.admin);
      assert.deepEqual(res.body.data, { registered: [], failed: [], remaining: 0 });
      assert.deepEqual(carrier.calls, []);
      assert.deepEqual([row(100), row(101)], [dana, eli]);
    });

    test('stops starting phones after its time, and counts the ones it did not reach as remaining, not failed', async () => {
      reset({ dana: false });
      await registered(100);
      await registered(101);
      await registered(102);
      did(DANA, 'extension', 10);
      did(ELI, 'extension', 11);
      did('+16145550102', 'extension', 12);
      assert.equal((await coverageOf()).callback_gaps.filter((g) => g.reregister).length, 3);
      // A carrier slow enough that the first phone takes longer than a press may.
      carrier.endpointDelayMs = 1200;
      let res = await all(tokens.admin);
      assert.equal(res.status, 200, res.body.error);
      assert.deepEqual(
        [res.body.data.registered.map((r) => r.device_id), res.body.data.failed, res.body.data.remaining],
        [[100], [], 2],
      );
      assert.equal(carrier.calls.filter((c) => c === 'POST /dynamic_emergency_endpoints').length, 1, 'a phone was started after the time');
      // The next press does the rest.
      carrier.endpointDelayMs = 0;
      res = await all(tokens.admin);
      assert.deepEqual([res.body.data.registered.map((r) => r.device_id), res.body.data.remaining], [[101, 102], 0]);
    });

    test('is for the people who may register one phone: an account administrator and the staff who look after the account', async () => {
      // Nobody without a login.
      await twoFlagged();
      assert.equal((await all(undefined)).status, 401);
      // A plain user may not, for their own phone or anybody's.
      for (const token of [tokens.dana, tokens.eli]) {
        const res = await all(token);
        assert.equal(res.status, 403);
        assert.equal((await register(100, token)).status, 403);
      }
      // Another reseller cannot reach the account at all.
      assert.equal((await all(tokens.stranger, '?tenantId=1')).status, 404);
      // Another customer's administrator gets their own account, whatever they ask for.
      const theirs = await all(tokens.birch, '?tenantId=1');
      assert.equal(theirs.status, 200);
      assert.deepEqual(theirs.body.data, { registered: [], failed: [], remaining: 0 });
      assert.equal((await register(100, tokens.birch)).status, 404);
      // Staff have to say which account.
      assert.equal((await all(tokens.staff)).status, 400);
      assert.deepEqual(carrier.calls, [], 'somebody who may not reached the carrier');
      assert.deepEqual([row(100).registered_callback, row(101).registered_callback], [MENU, MENU]);

      // The account's reseller, for the account.
      const res = await all(tokens.reseller, '?tenantId=1');
      assert.equal(res.status, 200, res.body.error);
      assert.deepEqual(res.body.data.registered.map((r) => r.callback_number), [DANA, ELI]);
      assert.equal(audits('e911.registered_with_carrier').at(-1).actor_email, 'rs@x.com');
      // And platform staff likewise.
      await twoFlagged();
      const again = await all(tokens.staff, '?tenantId=1');
      assert.deepEqual(again.body.data.registered.map((r) => r.device_id), [100, 101]);
    });
  });

  // ------------------------------------------------------------ who sees ---

  describe('who is shown the callback number', () => {
    test('a plain user sees their own phone\'s, and nothing about a colleague\'s', async () => {
      const { dana } = await (async () => {
        reset({ dana: false });
        const d = await registered(100);
        await registered(101);
        did(DANA, 'extension', 10);
        did(ELI, 'extension', 11);
        return { dana: d };
      })();
      assert.ok(dana);
      const list = (await api('/e911', { token: tokens.dana })).body.data;
      const own = list.find((r) => r.device_id === 100);
      const colleague = list.find((r) => r.device_id === 101);
      assert.deepEqual([own.calls_back, own.would_send, own.sent_name, own.direct_number], [MENU, DANA, 'Acme - Dana Brooks', DANA]);
      assert.match(own.callback_gap, /Registering it again sends \+16145550100/);
      for (const key of ['calls_back', 'calls_back_rings', 'callback_warning', 'callback_gap', 'would_send', 'would_send_rings', 'rule_number',
        'registered_callback', 'registered_name', 'sent_name', 'name_note', 'callback_number', 'street', 'caller_name']) {
        assert.equal(colleague[key], null, `${key} of a colleague's phone`);
      }
      assert.equal(colleague.reregister, false);
      // The report: the same, and only their own phone in the list of gaps.
      const cov = await coverageOf(tokens.dana);
      assert.deepEqual(cov.callback_gaps.map((g) => g.device_id), [100]);
      const theirs = cov.devices.find((d) => d.device_id === 101);
      for (const key of ['calls_back', 'calls_back_rings', 'callback_gap', 'would_send', 'rule_number', 'name_note']) {
        assert.equal(theirs[key], null, `${key} of a colleague's phone, in the report`);
      }
      assert.equal(cov.devices.find((d) => d.device_id === 100).would_send, DANA);
      // The counts it has always answered are untouched.
      assert.equal(cov.covered + cov.gaps.length, cov.total);
      // An administrator sees every phone's.
      const full = await coverageOf(tokens.admin);
      assert.deepEqual(full.callback_gaps.map((g) => g.device_id), [100, 101]);
      assert.equal(full.devices.find((d) => d.device_id === 101).would_send, ELI);
      // A plain user may still save their own phone's address, and no more than that.
      assert.equal((await api('/e911/101', { token: tokens.dana })).status, 403);
      assert.equal((await api('/e911/101/carrier', { token: tokens.dana })).status, 403);
    });

    test('another account sees nothing of this one: not its phones, its numbers or its gaps', async () => {
      reset({ dana: false });
      await registered(100);
      did(DANA, 'extension', 10);
      for (const [token, query] of [[tokens.birch, ''], [tokens.birch, '?tenantId=1']]) {
        const cov = await api(`/e911/coverage${query}`, { token });
        const list = await api(`/e911${query}`, { token });
        assert.equal(cov.status, 200);
        const text = JSON.stringify([cov.body, list.body]);
        assert.doesNotMatch(text, /Dana|Acme|\+1614555/);
        assert.deepEqual(cov.body.data.devices.map((d) => d.device_id), [200]);
        assert.deepEqual(cov.body.data.callback_gaps, []);
      }
      assert.equal((await api('/e911/coverage?tenantId=1', { token: tokens.stranger })).status, 404);
      assert.equal((await api('/e911?tenantId=1', { token: tokens.stranger })).status, 404);
      assert.equal((await api('/e911/100', { token: tokens.birch })).status, 404);
      assert.equal((await api('/e911/100/carrier', { token: tokens.birch })).status, 404);
      // Birch's own phone is rung back on nothing of Acme's: it has no number.
      const theirs = (await coverageOf(tokens.birch)).devices[0];
      assert.deepEqual([theirs.calls_back, theirs.would_send, theirs.direct_number], ['', '', null]);
    });
  });
});

// =========================================================== page and docs ==

describe('what a person reads', () => {
  // The address form is shared with the Devices and Profile pages, so it
  // lives in components/e911.tsx; the page is the two together.
  const page = [
    fs.readFileSync(path.join(REPO, 'web', 'src', 'pages', 'Emergency.tsx'), 'utf8'),
    fs.readFileSync(path.join(REPO, 'web', 'src', 'components', 'e911.tsx'), 'utf8'),
  ].join('\n');
  const guide = fs.readFileSync(path.join(REPO, 'docs', 'deploy-centos10.md'), 'utf8');
  const readme = fs.readFileSync(path.join(REPO, 'README.md'), 'utf8');
  const flat = (text) => text.replace(/\s+/g, ' ');

  test('the page shows every phone\'s callback number and what it rings', () => {
    assert.match(page, /header: '911 calls back to'/);
    assert.match(page, /RINGS NOTHING — a dispatcher calling back reaches nobody/);
    assert.match(page, /VOICEMAIL ONLY — a dispatcher calling back could only leave a message/);
    assert.match(page, /typed by a person/);
    // What it reaches comes from the server's answer, not from anything worked out in the browser.
    for (const field of ['calls_back', 'calls_back_rings', 'calls_back_reach', 'callback_gap', 'would_send', 'sent_name', 'name_note']) {
      assert.match(page, new RegExp(`\\b${field}\\b`), field);
    }
    // And the record of a call says which number went with it.
    assert.match(page, /calls back \{c\.callback_number\}/);
  });

  test('"Gaps to close" lists the phones registered under a wrong number, each with a button, for those who may press it', () => {
    assert.match(page, /const callbackGaps = coverage\?\.callback_gaps \?\? \[\];/);
    assert.match(page, /\(missing > 0 \|\| !coverage\.emergency_notify \|\| callbackGaps\.length > 0\)/);
    assert.match(page, /`Register again with \$\{g\.would_send\}`/);
    assert.match(page, /post\(`\/e911\/reregister-flagged\$\{qs\(params\)\}`\)/);
    assert.match(page, /`Register all \$\{canReregister\.length\} again`/);
    assert.match(page, /const canReregister = callbackGaps\.filter\(\(g\) => g\.reregister && !g\.may_be_typed\);/);
    assert.match(page, /const \{ user, canEdit: canRegister \} = useAuth\(\);/);
  });

  test('the 933 explanation tells the reader to check the number is their own and rings their phone', () => {
    const text = flat(page.replace(/<[^>]+>/g, ''));
    assert.match(text, /Listen to the number it reads back\. It must be your own/);
    assert.match(text, /ringing it must ring that phone/);
  });

  test('the form says when a number was typed, and never sends the portal\'s suggestion back as one', () => {
    assert.match(page, /callback_typed: Boolean\(form\.callback_number\.trim\(\)\)/);
    // The field starts empty unless a person typed the number on file.
    assert.match(page, /callback_source === 'typed'/);
    assert.match(page, /Leave blank and the portal sends \$\{target\.direct_number\}, which \$\{target\.direct_rings\}/);
  });

  test('the deployment guide explains the rule, that the carrier keeps what it was given, and what to do after updating', () => {
    const at = guide.indexOf('### Emergency calls: the callback number');
    assert.ok(at > 0 && at < guide.indexOf('## 9. Before you take real calls'), 'not in the emergency chapter');
    const section = flat(guide.slice(at, guide.indexOf('## 9. Before you take real calls')));
    assert.match(section, /a number routed \*\*straight to the line the phone is on\*\*/);
    assert.match(section, /only ever from the active numbers the account itself holds/);
    assert.match(section, /\*\*The carrier keeps what it was given\.\*\*/);
    assert.match(section, /\*\*Nothing registers a phone again by itself\*\*/);
    assert.match(section, /\*\*After updating to this release, check every phone registered before it\.\*\*/);
    assert.match(section, /\*\*Register again with …\*\*/);
    assert.match(section, /\*\*Emergency callback numbers\*\*/);
    assert.match(section, /933/);
    // The checklist sends the reader there before real calls.
    assert.match(guide.slice(guide.indexOf('## 9. Before you take real calls')), /\(#emergency-calls-the-callback-number\)/);
  });

  test('a phone whose number may have been typed on purpose is opened, not swept up, and the guide says the same sentence', () => {
    assert.match(page, /const lookFirst = callbackGaps\.filter\(\(g\) => g\.reregister && g\.may_be_typed\);/);
    assert.match(page, /Open this phone/);
    assert.match(page, /Keep \{carrierHolds\}/);
    const section = flat(guide.slice(guide.indexOf('**After updating to this release, check every phone registered before it.**')));
    // The words the page's line ends with, as the guide's step.
    assert.match(section, /\*\*if it was typed on purpose, open the phone, type it in as the callback number and save: it is then kept\. If not, register the phone again\*\*/);
    assert.match(section, /\*\*Register all\*\* never touches these/);
  });

  test('"Not yet proven" names the second endpoint on one address, and the endpoint\'s own activation', () => {
    const at = guide.indexOf('**Not yet proven.**');
    const proven = flat(guide.slice(at, guide.indexOf('A 933 call that passes settles', at)));
    assert.match(proven, /Nothing Telnyx publishes says it accepts a second endpoint on one address/);
    assert.match(proven, /\*\*Send those exact words from the first real press to whoever looks after this system\*\*/);
    assert.match(proven, /whether the portal should then remove the old registration first is the owner's decision/);
    assert.match(proven, /until Telnyx says \*activated\*/);
    assert.match(proven, /\*\*Check with carrier\*\* fails a registration whose endpoint Telnyx does not hold as \*activated\*/);
    // And how a typed number is read.
    assert.match(flat(guide), /Exactly ten digits with no `\+` are read as a US or Canadian number and stored with `\+1`/);
  });

  test('nothing still says the last resort presents the line\'s own number: it presents the phone\'s callback number', () => {
    const notice = fs.readFileSync(path.join(ROOT, 'src', 'services', 'emergency-notice.js'), 'utf8');
    const email = fs.readFileSync(path.join(ROOT, 'src', 'services', 'email-templates.js'), 'utf8');
    for (const [name, text] of [['notice', notice], ['email', email], ['guide', guide], ['README', readme]]) {
      assert.doesNotMatch(text, /line's (own|ordinary) number and no/, name);
    }
    assert.match(notice, /const AS_UNREGISTERED = "presenting the phone's callback number and no registered address";/);
    assert.match(email, /as an unregistered caller, with the phone's callback number and no address\./);
  });

  test('the README says the same in short, and points at the guide', () => {
    const at = readme.indexOf('#### The callback number, and the name');
    assert.ok(at > 0);
    const section = flat(readme.slice(at, readme.indexOf('#### The road to the carrier, and what happens when there is none')));
    assert.match(section, /Emergency callback numbers/);
    assert.match(section, /docs\/deploy-centos10\.md#emergency-calls-the-callback-number/);
  });
});
