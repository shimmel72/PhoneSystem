import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Hot desking (services/hotdesk.js).
 *
 * What has to hold:
 *
 *   - an account with hot desking off, or with no hot desk phones, gets the
 *     configuration it always had, byte for byte;
 *   - a phone with no registered 911 address of its own cannot be signed in
 *     to, by the code or otherwise;
 *   - signed in, the phone rings for the person and calls as them -- caller
 *     id, mailbox, the person's line ringing it -- and its own line goes on
 *     ringing it too, because that is where a dispatcher's callback lands;
 *   - its 911 identity is the phone's, signed in or out: the location entry
 *     the switch is given, the callback number (emergencyCallback) and the
 *     callback report (callbackState) are the same before, during and after;
 *   - signing out puts the configuration back exactly as it was;
 *   - wrong PINs across calls lock the extension; a locked call that then
 *     gets the PIN right still signs nobody in;
 *   - automatic sign-out at the account's time, and when things go away;
 *   - one desk per person; and nothing reaches into another account.
 */

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hotdesk-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

let db;
let hd;
let pbx;
let e911;
let prov;

const DESK = 'acme-desk';
const DESK2 = 'acme-desk2';
const DANA_NUMBER = '+16145550100';
const DESK_NUMBER = '+16145550900';

before(async () => {
  process.env.DB_PATH = path.join(scratch, 'hd.db');
  process.env.ASTERISK_DRIVER = 'mock';
  process.env.AUTO_APPLY = 'off';
  const mod = await import('../src/db/index.js');
  mod.migrate();
  db = mod.db;
  hd = await import('../src/services/hotdesk.js');
  pbx = await import('../src/services/asterisk.js');
  e911 = await import('../src/services/e911.js');
  prov = await import('../src/services/provisioning.js');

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
  ext.run(12, 1, null, '190', 'Hot desk 1');
  ext.run(13, 1, null, '191', 'Hot desk 2');
  ext.run(20, 2, 3, '100', 'Sam Birch');
  const box = db.prepare(`INSERT INTO voicemail_boxes (tenant_id, extension_id, mailbox) VALUES (?,?,?)`);
  box.run(1, 10, '100');
  box.run(1, 11, '101');
  box.run(1, 12, '190');
  const dev = db.prepare(
    `INSERT INTO devices (id,tenant_id,user_id,extension_id,label,kind,sip_username,sip_password,status) VALUES (?,?,?,?,?,?,?,'pw','active')`,
  );
  dev.run(100, 1, 1, 10, 'Dana desk', 'desk_phone', 'acme-100');
  dev.run(101, 1, 2, 11, 'Eli desk', 'desk_phone', 'acme-101');
  dev.run(102, 1, null, 12, 'Hot desk by the window', 'desk_phone', DESK);
  dev.run(103, 1, null, 13, 'Hot desk by the door', 'desk_phone', DESK2);
  dev.run(104, 1, 2, 11, 'Eli app', 'mobile', 'acme-101-app');
  dev.run(200, 2, 3, 20, 'Sam desk', 'desk_phone', 'birch-100');
  const did = db.prepare(`INSERT INTO dids (reseller_id, tenant_id, e164, destination_type, destination_id, status) VALUES (1,1,?,?,?,'active')`);
  did.run(DANA_NUMBER, 'extension', 10);
  did.run(DESK_NUMBER, 'extension', 12);
  // The desk by the window has a registered 911 address, given the carrier
  // with the number routed to its own line; the one by the door has none.
  db.prepare(
    `INSERT INTO e911_locations (tenant_id, device_id, street, unit, city, state, postal_code, status,
                                 callback_number, callback_source, registered_callback, registered_name,
                                 provider, provider_address_id, provider_endpoint_id, sip_from_id, sip_geolocation_id)
     VALUES (1, 102, '1 Main St', 'Floor 3, window', 'Columbus', 'OH', '43215', 'verified', ?, 'rule', ?, 'Acme - Hot desk by the window',
             'telnyx', 'addr-102', 'ep-102', 'from-102', 'geo-102')`,
  ).run(DESK_NUMBER, DESK_NUMBER);
});

const acme = () => db.prepare('SELECT * FROM tenants WHERE id = 1').get();
const device = (id) => db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
const config = (t = 1) => pbx.renderPjsipConf(t) + pbx.renderDialplan(t);
const stable = (text) => String(text).split('\n').filter((l) => !/^; (generated )?\d{4}-\d\d-\d\dT/.test(l)).join('\n');
const event = (step, ext = '', endpoint = DESK, tenant = 1) => hd.hotDeskEvent({ HTenant: String(tenant), HStep: step, HExt: ext, HEndpoint: endpoint });

/** One endpoint's stanza in pjsip.conf. */
function endpoint(conf, name) {
  const at = conf.indexOf(`[${name}]\ntype=endpoint`);
  assert.ok(at >= 0, `no endpoint ${name}`);
  return conf.slice(at, conf.indexOf('\n\n', at));
}
/** One extension's block in the dialplan. */
function block(plan, exten) {
  const at = `\n${plan}`.indexOf(`\nexten => ${exten},1,`);
  assert.ok(at >= 0, `no ${exten} in the dialplan`);
  return plan.slice(at, plan.indexOf('\n\n', at));
}
/** Everything a 911 call from the desk reads: its location entry and both callback answers. */
function emergencyView() {
  const plan = pbx.renderDialplan(1);
  const from = plan.indexOf('[e911-loc-1]');
  const loc = plan.slice(from, plan.indexOf('\n[', from + 1));
  const phone = e911.phoneFor(102);
  const location = e911.locationFor(102);
  return {
    loc,
    callback: e911.emergencyCallback(acme(), phone, { location }),
    state: e911.callbackState(acme(), phone, location),
  };
}

describe('hot desking', () => {
  let original;

  test('off, it changes nothing: the codes are not there, and the configuration is what it was', async () => {
    original = stable(config(1)) + stable(config(2));
    assert.doesNotMatch(pbx.renderDialplan(1), /\*60|hotdesk/);
    db.prepare('UPDATE devices SET hotdesk = 1 WHERE id = 102').run();
    assert.equal(stable(config(1)) + stable(config(2)), original, 'a hot desk on an account with it off renders nothing');
    db.prepare('UPDATE devices SET hotdesk = 0 WHERE id = 102').run();
    db.prepare('UPDATE tenants SET hotdesk_enabled = 1 WHERE id = 1').run();
    assert.equal(stable(config(1)) + stable(config(2)), original, 'on, with no hot desk phone, renders nothing');
    assert.equal((await event('in', '100')).ok, false);
  });

  test('a hot desk with no registered 911 address of its own cannot be signed in to', async () => {
    db.prepare('UPDATE devices SET hotdesk = 1 WHERE id IN (102, 103)').run();
    const plan = pbx.renderDialplan(1);
    assert.match(block(plan, '*60'), /DIALPLAN_EXISTS\(hotdesk-1,/);
    assert.match(block(plan, '*60'), /VMAuthenticate\(\$\{HD_EXT\}@tenant-1\)/);
    const list = plan.slice(plan.indexOf('[hotdesk-1]'));
    assert.match(list, new RegExp(`exten => ${DESK},1,`));
    assert.doesNotMatch(list, new RegExp(`exten => ${DESK2},1,`), 'the door desk has no 911 address');
    assert.equal(hd.readiness(acme(), device(103)).ok, false);
    assert.match(hd.readiness(acme(), device(103)).reason, /registered 911 address/);
    const refused = await event('in', '100', DESK2);
    assert.equal(refused.ok, false);
    assert.equal(device(103).hotdesk_extension_id, null);
    // A phone that is not a hot desk is not in the list either.
    assert.doesNotMatch(list, /acme-100/);
  });

  let before911;
  let beforeSignIn;

  test('signed in, the phone rings and calls as the person; its 911 identity stays the phone’s', async () => {
    beforeSignIn = stable(config(1));
    before911 = emergencyView();
    assert.equal(before911.callback.dialplan, DESK_NUMBER, 'the desk’s own number rings it back');

    assert.equal((await event('try', '100')).ok, true);
    const r = await event('in', '100');
    assert.equal(r.ok, true, r.reason);
    assert.equal(device(102).hotdesk_extension_id, 10);
    assert.equal(device(102).extension_id, 12, 'the phone keeps its own line');

    const conf = pbx.renderPjsipConf(1);
    const ep = endpoint(conf, DESK);
    assert.match(ep, /callerid=Dana Brooks <100>/);
    assert.match(ep, /mailboxes=100@tenant-1/);
    const plan = pbx.renderDialplan(1);
    // Dana's line rings her own desk and the hot desk; the desk’s own line still rings it.
    assert.deepEqual(pbx.lineDevices(1, '100').sort(), ['acme-100', DESK].sort());
    assert.deepEqual(pbx.lineDevices(1, '190'), [DESK]);
    assert.match(block(plan, '100'), new RegExp(`PJSIP/${DESK}`));
    assert.match(block(plan, '190'), new RegExp(`PJSIP/${DESK}`));

    // 911: the same location entry, the same callback number, no gap.
    const during = emergencyView();
    assert.equal(during.loc, before911.loc);
    assert.deepEqual(during.callback, before911.callback);
    assert.deepEqual(during.state, before911.state);
    assert.equal(during.state.callback_gap, '');
    assert.equal(during.state.reregister, false);

    // The handset's screen shows who is signed in.
    const vars = prov.deviceVariables(102).vars;
    assert.equal(vars.extension, '100');
    assert.equal(vars.display_name, 'Dana Brooks');

    const logged = db.prepare("SELECT * FROM audit_log WHERE action = 'hotdesk.signed_in' ORDER BY id DESC").get();
    assert.equal(logged.actor_email, 'dana@acme.example');
    assert.match(logged.detail, /"extension":"100"/);
  });

  test('a forwarding code dialled at the hot desk changes the signed-in person’s line', async () => {
    const fc = await import('../src/services/feature-code-events.js');
    db.prepare('UPDATE tenants SET star_codes_enabled = 1 WHERE id = 1').run();
    const r = fc.featureCodeUsed({ FTenant: '1', FCode: 'dnd_on', FEndpoint: DESK });
    assert.equal(r?.ok ?? true, true);
    assert.equal(db.prepare('SELECT dnd FROM extensions WHERE id = 10').get().dnd, 1);
    assert.equal(db.prepare('SELECT dnd FROM extensions WHERE id = 12').get().dnd, 0);
    db.prepare('UPDATE extensions SET dnd = 0').run();
    db.prepare('UPDATE tenants SET star_codes_enabled = 0 WHERE id = 1').run();
  });

  test('one desk per person: signing in at another signs them out of the first', async () => {
    // Give the door desk an address so it can be signed in to.
    db.prepare(
      `INSERT INTO e911_locations (tenant_id, device_id, street, city, state, postal_code, status, provider_endpoint_id, sip_from_id)
       VALUES (1, 103, '1 Main St', 'Columbus', 'OH', '43215', 'verified', 'ep-103', 'from-103')`,
    ).run();
    assert.equal((await event('in', '100', DESK2)).ok, true);
    assert.equal(device(103).hotdesk_extension_id, 10);
    assert.equal(device(102).hotdesk_extension_id, null);
    await event('out', '', DESK2);
    assert.equal(device(103).hotdesk_extension_id, null);
    db.prepare('DELETE FROM e911_locations WHERE device_id = 103').run();
  });

  test('signing out puts everything back exactly as it was', async () => {
    await event('in', '101');
    assert.equal(device(102).hotdesk_extension_id, 11);
    const r = await event('out');
    assert.equal(r.ok, true);
    assert.equal(device(102).hotdesk_extension_id, null);
    assert.equal(stable(config(1)), beforeSignIn);
    assert.deepEqual(emergencyView(), before911);
    assert.ok(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'hotdesk.signed_out'").get().n >= 1);
  });

  test('a phone’s own line, a line of another account, or a switched-off person cannot be signed in to', async () => {
    assert.match((await event('in', '190')).reason, /own line/);
    assert.match((await event('in', '555')).reason, /no extension 555/);
    db.prepare("UPDATE users SET status = 'disabled' WHERE id = 2").run();
    assert.match((await event('in', '101')).reason, /switched off/);
    db.prepare("UPDATE users SET status = 'active' WHERE id = 2").run();
    // An event naming another account's phone, or this phone under another account, does nothing.
    assert.equal((await event('in', '100', 'birch-100', 1)).ok, false);
    assert.equal((await event('in', '100', DESK, 2)).ok, false);
    assert.equal(device(102).hotdesk_extension_id, null);
    assert.equal(device(200).hotdesk_extension_id, null);
  });

  test('repeated wrong PINs lock the extension, and a locked call signs nobody in', async () => {
    const locks = [];
    const driver = { setHotDeskLock: async (t, n, until) => locks.push({ t, n, until }), notifyEndpoint: async () => ({}) };
    for (let i = 1; i < hd.LOCK_AFTER; i++) {
      const r = await hd.hotDeskEvent({ HTenant: '1', HStep: 'try', HExt: '101', HEndpoint: DESK }, driver);
      assert.equal(r.locked, false);
    }
    assert.deepEqual(locks, []);
    // The fifth call in a row without the right PIN locks it, for later calls.
    await hd.hotDeskEvent({ HTenant: '1', HStep: 'try', HExt: '101', HEndpoint: DESK }, driver);
    assert.equal(locks.length, 1);
    assert.equal(locks[0].n, '101');
    assert.ok(locks[0].until > Date.now() / 1000 + 25 * 60);
    assert.ok(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'hotdesk.locked'").get().n >= 1);

    // A call that reaches the PIN prompt while locked (the switch had lost
    // its copy of the lock) is refused even with the right PIN.
    const again = await hd.hotDeskEvent({ HTenant: '1', HStep: 'try', HExt: '101', HEndpoint: DESK }, driver);
    assert.equal(again.locked, true);
    const r = await hd.hotDeskEvent({ HTenant: '1', HStep: 'in', HExt: '101', HEndpoint: DESK }, driver);
    assert.equal(r.ok, false);
    assert.equal(device(102).hotdesk_extension_id, null);

    // An administrator lifts it; the next right PIN signs in and clears the count.
    await hd.unlock({ tenant: acme(), number: '101', by: { user: { id: 1, email: 'admin@acme.example', role: 'customer_admin' } }, driver });
    assert.equal(locks.at(-1).until, 0);
    await hd.hotDeskEvent({ HTenant: '1', HStep: 'try', HExt: '101', HEndpoint: DESK }, driver);
    assert.equal((await hd.hotDeskEvent({ HTenant: '1', HStep: 'in', HExt: '101', HEndpoint: DESK }, driver)).ok, true);
    assert.equal(db.prepare("SELECT count(*) AS n FROM hotdesk_attempts WHERE number = '101'").get().n, 0);
    await event('out');
  });

  test('the dialplan turns a locked extension away before asking for a PIN', () => {
    const code = block(pbx.renderDialplan(1), '*60');
    const lines = code.split('\n');
    const lockCheck = lines.findIndex((l) => /DB_EXISTS\(hotdesk\/1\/lock-/.test(l));
    const pin = lines.findIndex((l) => /VMAuthenticate/.test(l));
    assert.ok(lockCheck > 0 && pin > lockCheck);
    assert.match(code, /UserEvent\(HotDesk,HTenant: 1,HStep: try,/);
    assert.match(code, /UserEvent\(HotDesk,HTenant: 1,HStep: in,/);
    assert.match(block(pbx.renderDialplan(1), '*61'), /HStep: out/);
  });

  test('everybody is signed out at the account’s sign-out time, and when the line or the setting goes', async () => {
    await event('in', '100');
    db.prepare("UPDATE tenants SET hotdesk_signout_time = '18:00', timezone = 'America/New_York' WHERE id = 1").run();
    // Signed in at 9am New York, checked at 5pm: stays. Checked at 6:01pm: out.
    db.prepare("UPDATE devices SET hotdesk_signed_in_at = '2026-12-21 14:00:00' WHERE id = 102").run();
    assert.equal(hd.sweepHotDesks({ now: new Date('2026-12-21T22:00:00Z') }), 0);
    assert.equal(device(102).hotdesk_extension_id, 10);
    assert.equal(hd.sweepHotDesks({ now: new Date('2026-12-21T23:01:00Z') }), 1);
    assert.equal(device(102).hotdesk_extension_id, null);
    const why = db.prepare("SELECT detail FROM audit_log WHERE action = 'hotdesk.signed_out' ORDER BY id DESC").get().detail;
    assert.match(why, /sign-out time \(18:00\)/);
    db.prepare("UPDATE tenants SET hotdesk_signout_time = '' WHERE id = 1").run();

    await event('in', '101');
    db.prepare("UPDATE extensions SET status = 'disabled' WHERE id = 11").run();
    assert.equal(hd.sweepHotDesks(), 1);
    db.prepare("UPDATE extensions SET status = 'active' WHERE id = 11").run();

    await event('in', '101');
    db.prepare('UPDATE tenants SET hotdesk_enabled = 0 WHERE id = 1').run();
    assert.equal(hd.sweepHotDesks(), 1);
    assert.equal(device(102).hotdesk_extension_id, null);
    db.prepare('UPDATE tenants SET hotdesk_enabled = 1 WHERE id = 1').run();
  });

  test('a deleted line leaves no phone signed in to nothing', async () => {
    db.prepare('INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (14,1,?,?)').run('150', 'Temp');
    db.prepare("INSERT INTO voicemail_boxes (tenant_id, extension_id, mailbox) VALUES (1, 14, '150')").run();
    assert.equal((await event('in', '150')).ok, true);
    db.prepare('DELETE FROM extensions WHERE id = 14').run();
    assert.equal(device(102).hotdesk_extension_id, null);
  });

  test('a mailbox that shares an extension’s number but is not its own cannot sign anybody in as that person', async () => {
    // The Sales box, number 300, PIN known to half the office; then the CEO is given extension 300.
    db.prepare("INSERT INTO voicemail_boxes (tenant_id, extension_id, mailbox, name) VALUES (1, NULL, '300', 'Sales box')").run();
    db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (30,1,'300','CEO')").run();
    const r = await event('in', '300');
    assert.equal(r.ok, false);
    assert.match(r.reason, /voicemail box of its own/);
    assert.equal(device(102).hotdesk_extension_id, null);
    db.prepare('DELETE FROM extensions WHERE id = 30').run();
    db.prepare("DELETE FROM voicemail_boxes WHERE mailbox = '300'").run();
  });

  test('the call is told what was decided, and the dialplan waits for it before the PIN and before "logged on"', async () => {
    const told = [];
    const driver = {
      setHotDeskResult: async (t, ep, v) => told.push(`${t}/${ep}/${v}`),
      setHotDeskLock: async () => ({}),
      notifyEndpoint: async () => ({}),
    };
    const send = (step, ext) => hd.hotDeskEvent({ HTenant: '1', HStep: step, HExt: ext, HEndpoint: DESK }, driver);
    await send('try', '100');
    await send('in', '100');
    await send('in', '190'); // the phone's own line: refused
    await hd.hotDeskEvent({ HTenant: '1', HStep: 'out', HEndpoint: DESK }, driver);
    // Signing out of a phone nobody is at is not a failure: it is signed out.
    await hd.hotDeskEvent({ HTenant: '1', HStep: 'out', HEndpoint: DESK }, driver);
    assert.deepEqual(told, [`1/${DESK}/go`, `1/${DESK}/ok`, `1/${DESK}/no`, `1/${DESK}/ok`, `1/${DESK}/ok`]);

    const code = block(pbx.renderDialplan(1), '*60').split('\n');
    const at = (re) => code.findIndex((l) => re.test(l));
    const tryEv = at(/HStep: try/);
    const goCheck = at(/HD_VERDICT\}" != "go"/);
    const pin = at(/VMAuthenticate/);
    const okCheck = at(/HD_VERDICT\}" != "ok"/);
    const loggedOn = at(/agent-loginok/);
    assert.ok(tryEv < goCheck && goCheck < pin && pin < okCheck && okCheck < loggedOn, code.join('\n'));
    // And signing out says so only once the portal has.
    const out = block(pbx.renderDialplan(1), '*61');
    assert.match(out, /HStep: out[^\n]*\n same => n,Gosub\(\*60,verdict\)\n same => n,GotoIf\(\$\["\$\{HD_VERDICT\}" != "ok"\]\?notdone\)\n same => n,Playback\(agent-loggedoff\)/);
    // No answer is a no: the wait gives up and returns an empty verdict.
    assert.match(code.join('\n'), /GotoIf\(\$\[\$\{HD_I\} < 8\]\?wait\)\n same => n,Return\(\)/);
  });

  test('a locked extension is told no before it can test a PIN, even if the switch lost its copy of the lock', async () => {
    const told = [];
    const driver = { setHotDeskResult: async (t, ep, v) => told.push(v), setHotDeskLock: async () => ({}), notifyEndpoint: async () => ({}) };
    for (let i = 0; i < hd.LOCK_AFTER; i++) await hd.hotDeskEvent({ HTenant: '1', HStep: 'try', HExt: '101', HEndpoint: DESK }, driver);
    assert.deepEqual(told, Array(hd.LOCK_AFTER).fill('go'));
    await hd.hotDeskEvent({ HTenant: '1', HStep: 'try', HExt: '101', HEndpoint: DESK }, driver);
    assert.equal(told.at(-1), 'no');
    await hd.unlock({ tenant: acme(), number: '101', by: { user: { id: 1, email: 'a@acme.example', role: 'customer_admin' } } });
  });

  test('a phone that stops being allowed to be signed in to is signed out: its 911 address, its own line, switched off', async () => {
    await event('in', '100');
    const saved = db.prepare('SELECT * FROM e911_locations WHERE device_id = 102').get();
    db.prepare('DELETE FROM e911_locations WHERE device_id = 102').run();
    assert.equal(hd.sweepHotDesks(), 1);
    assert.equal(device(102).hotdesk_extension_id, null);
    assert.match(db.prepare("SELECT detail FROM audit_log WHERE action = 'hotdesk.signed_out' ORDER BY id DESC").get().detail, /911 address/);
    const cols = Object.keys(saved);
    db.prepare(`INSERT INTO e911_locations (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => saved[c]));

    await event('in', '100');
    db.prepare("UPDATE devices SET status = 'disabled' WHERE id = 102").run();
    assert.equal(hd.sweepHotDesks(), 1);
    db.prepare("UPDATE devices SET status = 'active' WHERE id = 102").run();
  });

  test('the sign-out time is right across clock changes east and west of UTC', () => {
    const at = (zone, time, now) => hd.lastSignOutTime({ hotdesk_signout_time: time, timezone: zone }, new Date(now)).toISOString();
    // Sydney leaves summer time on Sunday 5 April 2026; Saturday 6pm is still +11.
    assert.equal(at('Australia/Sydney', '18:00', '2026-04-04T07:30:00Z'), '2026-04-04T07:00:00.000Z');
    // Sydney starts summer time on Sunday 4 October 2026; Saturday 3rd 6pm is +10.
    assert.equal(at('Australia/Sydney', '18:00', '2026-10-03T08:30:00Z'), '2026-10-03T08:00:00.000Z');
    assert.equal(at('Australia/Sydney', '18:00', '2026-10-04T07:30:00Z'), '2026-10-04T07:00:00.000Z');
    assert.equal(at('America/New_York', '18:00', '2026-03-08T22:30:00Z'), '2026-03-08T22:00:00.000Z');
    assert.equal(at('America/New_York', '18:00', '2026-11-01T23:30:00Z'), '2026-11-01T23:00:00.000Z');
  });

  test('turned off again, the account’s configuration is what it was before any of this', () => {
    db.prepare('UPDATE devices SET hotdesk = 0').run();
    db.prepare('UPDATE tenants SET hotdesk_enabled = 0 WHERE id = 1').run();
    assert.equal(stable(config(1)) + stable(config(2)), original);
  });
});

describe('the hot desks page', () => {
  let portal;
  let as;
  before(async () => {
    const { demoPortal, ADMIN, USER, SUPER } = await import('./helpers/demo.js');
    portal = await demoPortal({ prefix: 'hotdesk-' });
    as = async (who, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login({ ADMIN, USER, SUPER }[who] ?? who) });
  });
  after(() => portal?.stop());

  test('is the account administrators’: a person, or another account, can change nothing', async () => {
    const mine = await as('ADMIN', '/hotdesk');
    assert.equal(mine.status, 200, mine.text);
    assert.equal(mine.body.data.enabled, false);
    assert.deepEqual(mine.body.data.codes, { sign_in: '*60', sign_out: '*61' });
    const phone = mine.body.data.phones[0];
    assert.equal(phone.hotdesk, false);

    // Another account's administrator reaches only their own phones.
    const theirs = await as('admin@sunrise.demo.com', `/hotdesk/phones/${phone.id}`, { method: 'PUT', body: { hotdesk: true } });
    assert.equal(theirs.status, 404);
  });

  test('turning it on, choosing a phone and a sign-out time are each recorded', async () => {
    const on = await as('ADMIN', '/hotdesk/settings', { method: 'PUT', body: { enabled: true, signout_time: '18:30' } });
    assert.equal(on.status, 200, on.text);
    assert.equal(on.body.data.enabled, true);
    assert.equal(on.body.data.signout_time, '18:30');
    assert.equal((await as('ADMIN', '/hotdesk/settings', { method: 'PUT', body: { signout_time: '25:00' } })).status, 422);
    const phone = on.body.data.phones[0];
    const made = await as('ADMIN', `/hotdesk/phones/${phone.id}`, { method: 'PUT', body: { hotdesk: true } });
    assert.equal(made.status, 200, made.text);
    const now = made.body.data.phones.find((p) => p.id === phone.id);
    assert.equal(now.hotdesk, true);
    // Ready exactly when it has a registered 911 address, which the page shows with its callback number.
    if (now.ready) {
      assert.ok(now.address, 'a ready hot desk shows its 911 address');
      assert.match(now.callback, /^\+\d+$/);
    } else {
      assert.match(now.reason, /911 address/);
    }
    const bare = made.body.data.phones.find((p) => !p.address);
    if (bare) {
      const r = await as('ADMIN', `/hotdesk/phones/${bare.id}`, { method: 'PUT', body: { hotdesk: true } });
      const shown = r.body.data.phones.find((p) => p.id === bare.id);
      assert.equal(shown.ready, false);
      assert.match(shown.reason, /registered 911 address/);
      await as('ADMIN', `/hotdesk/phones/${bare.id}`, { method: 'PUT', body: { hotdesk: false } });
    }
    const actions = portal.inDb(`return db.prepare("SELECT action FROM audit_log WHERE action LIKE 'hotdesk.%' ORDER BY id").all().map((r) => r.action)`);
    assert.deepEqual(actions.slice(0, 2), ['hotdesk.settings_changed', 'hotdesk.phone_added']);
    // Staff inside the account see the same page.
    assert.equal((await as('SUPER', '/hotdesk?tenantId=1')).body.data.phones.find((p) => p.id === phone.id).hotdesk, true);
    // Signing out a phone nobody is at says so.
    assert.equal((await as('ADMIN', `/hotdesk/phones/${phone.id}/sign-out`, { method: 'POST' })).status, 409);
  });
});
