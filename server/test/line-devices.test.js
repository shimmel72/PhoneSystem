import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Everything that reaches a line rings the line's *devices*.
 *
 * Endpoints are named after devices -- `[acme-k3j9x2]`, one per handset --
 * and an extension is the line they share. The extension's own dialplan has
 * always rung its devices. Everything else that reached a line dialled
 * `PJSIP/<slug>-<number>`, an endpoint named after the extension, which
 * exists only where a device happened to be given that exact username: the
 * demo seed, and every fixture in this suite. On a real account a ring group
 * of five phones rang none of them, and the switch logged CHANUNAVAIL for a
 * name it had never heard of.
 *
 * So this fixture names its devices the way a real account does, and pins
 * every route: ring groups, their wrap-up match, paging, queue sign-in and
 * click-to-call.
 */

let dir;
let db;
let render;
let asterisk;

const block = (plan, number, what = 'Ring group') => {
  const at = plan.indexOf(`exten => ${number},1,NoOp(${what}`);
  if (at < 0) return '';
  const end = plan.indexOf('\nexten => ', at + 1);
  return plan.slice(at, end < 0 ? undefined : end);
};
const ctx = (plan, name) => {
  const at = plan.indexOf(`[${name}]`);
  if (at < 0) return '';
  const end = plan.indexOf('\n[', at + 1);
  return plan.slice(at, end < 0 ? undefined : end);
};

describe('what rings for a line', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linedev-'));
    process.env.DB_PATH = path.join(dir, 'd.db');
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    asterisk = await import('../src/services/asterisk.js');
    render = asterisk.renderDialplan;

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
    db.prepare("INSERT INTO users (id,email,name,password_hash,role,tenant_id,status) VALUES (5,'gone@x','Gone','x','customer_user',1,'disabled')").run();
    for (const [id, n] of [[1, '1001'], [2, '1002'], [3, '1003'], [4, '1004']]) {
      db.prepare('INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (?,1,?,?)').run(id, n, `Line ${n}`);
    }
    // Registered, every one: a handset that has never registered does not
    // keep an app quiet (see ringable), and these stand for real phones.
    const dev = (ext, sip, extra = {}) =>
      db
        .prepare(
          `INSERT INTO devices (tenant_id,extension_id,label,sip_username,sip_password,status,user_id,last_seen_at)
           VALUES (1,?,?,?,'x',?,?,datetime('now'))`,
        )
        .run(ext, sip, sip, extra.status ?? 'active', extra.user ?? null);
    // 1001: a desk phone and a softphone, named the way a real account names
    // them. 1002: one phone. 1003: nothing. 1004: a phone whose holder is a
    // disabled login, and a disabled phone -- neither rings.
    dev(1, 'acme-k3j9x2');
    dev(1, 'acme-p8q1zz');
    dev(2, 'acme-m2n4bb');
    dev(4, 'acme-heldby', { user: 5 });
    dev(4, 'acme-offxx1', { status: 'disabled' });
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('the helper answers the devices, and only the ones that can ring', () => {
    assert.deepEqual(asterisk.lineDevices(1, '1001'), ['acme-k3j9x2', 'acme-p8q1zz']);
    assert.deepEqual(asterisk.lineDevices(1, '1002'), ['acme-m2n4bb']);
    assert.deepEqual(asterisk.lineDevices(1, '1003'), []);
    assert.deepEqual(asterisk.lineDevices(1, '1004'), [], 'a disabled holder and a disabled phone');
    assert.deepEqual(asterisk.lineDevices(1, '9999'), []);
    assert.equal(asterisk.lineTargets(1, '1001'), 'PJSIP/acme-k3j9x2&PJSIP/acme-p8q1zz');
    assert.equal(asterisk.lineTargets(1, '1003'), '');
  });

  test('a ring group rings every device of every member, by the device’s name', () => {
    db.prepare(
      `INSERT INTO ring_groups (id,tenant_id,name,number,strategy,ring_time,members,fallback_type)
       VALUES (10,1,'Sales','640','ringall',20,'["1001","1002","1003"]','voicemail')`,
    ).run();
    const b = block(render(1), '640');
    assert.match(b, /GRPTARGETS\}&PJSIP\/acme-k3j9x2&PJSIP\/acme-p8q1zz\)\}\)/, '1001: both handsets');
    assert.match(b, /GRPTARGETS\}&PJSIP\/acme-m2n4bb\)\}\)/, '1002: its one handset');
    // The bug: an endpoint named after the extension, which nothing registers as.
    assert.doesNotMatch(b, /PJSIP\/acme-100\d/);
    // A member with nothing to ring is said, not dialled.
    assert.match(b, /NoOp\(member 1003 has no handset to ring\)/);
    // Sign-out still keyed by the person, not the handset: the code they press
    // names their extension.
    assert.match(b, /DB\(hunt\/1\/640\/1001\)/);
    assert.match(b, /Dial\(\$\{GRPTARGETS\},\$\{RGLEFT\},\$\{RGOPTS\}\)/);
  });

  test('and the phones ring with a tone whether or not the caller was answered first', () => {
    const b = block(render(1), '640');
    assert.match(b, /^ same => n,Set\(RGOPTS=r\)$/m);
    assert.doesNotMatch(b, /Set\(RGOPTS=\)/, 'the silent default is gone');
  });

  test('wrap-up rests the person whichever of their handsets answered', () => {
    db.prepare('UPDATE ring_groups SET wrap_up_seconds = 30 WHERE id = 10').run();
    const done = ctx(render(1), 'rg-done-10');
    for (const sip of ['acme-k3j9x2', 'acme-p8q1zz']) {
      assert.match(
        done,
        new RegExp(`"\\$\\{RGAGENT_10:0:${`PJSIP/${sip}-`.length}\\}" = "PJSIP/${sip}-"\\]\\?Set\\(DB\\(wrapup/1/640/1001\\)`),
        `${sip} answering must rest 1001`,
      );
    }
    assert.match(done, /"PJSIP\/acme-m2n4bb-"\]\?Set\(DB\(wrapup\/1\/640\/1002\)/);
    assert.doesNotMatch(done, /PJSIP\/acme-100\d-/);
  });

  test('a paging group pages every handset of every member', () => {
    db.prepare(
      `INSERT INTO paging_groups (id,tenant_id,name,number,members) VALUES (20,1,'All','600','["1001","1002","1003"]')`,
    ).run();
    const b = block(render(1), '600', 'Paging');
    // One call per handset, every handset of every member.
    const paged = [...b.matchAll(/page-call-1,s,1\(PJSIP\/([^,]+),/g)].map((m) => m[1]);
    assert.deepEqual(paged, ['acme-k3j9x2', 'acme-p8q1zz', 'acme-m2n4bb']);
    assert.match(b, /NoOp\(member 1003 has no handset to page\)/);
    assert.doesNotMatch(b, /PJSIP\/acme-100\d/);
  });

  test('a paging group whose members have no handsets says so rather than paging a name', () => {
    db.prepare(
      `INSERT INTO paging_groups (id,tenant_id,name,number,members) VALUES (21,1,'Ghosts','601','["1003"]')`,
    ).run();
    const b = block(render(1), '601', 'Paging');
    assert.doesNotMatch(b, /page-call-|Originate\(/);
    assert.match(b, /has no members with a handset/);
  });

  test('signing out of a queue pauses every handset the queue actually has for the person', () => {
    db.prepare(
      `INSERT INTO queues (id,tenant_id,name,number,strategy) VALUES (30,1,'Support','700','ringall')`,
    ).run();
    db.prepare('INSERT INTO queue_members (queue_id,extension_id,position,penalty) VALUES (30,1,1,0),(30,3,2,0)').run();
    const plan = render(1);
    // The queue's members are devices -- the realtime view says so -- so the
    // key has to pause the devices, not an endpoint the queue never had.
    assert.match(plan, /PauseQueueMember\(700,PJSIP\/acme-k3j9x2\)/);
    assert.match(plan, /PauseQueueMember\(700,PJSIP\/acme-p8q1zz\)/);
    assert.match(plan, /QUEUE_MEMBER\(700,paused,PJSIP\/acme-k3j9x2\)/);
    assert.match(plan, /n\(in\),UnpauseQueueMember\(700,PJSIP\/acme-k3j9x2\)[\s\S]*n,UnpauseQueueMember\(700,PJSIP\/acme-p8q1zz\)/);
    assert.doesNotMatch(plan, /QueueMember\(700,PJSIP\/acme-100\d\)/);
    // A member with no handset gets a key that says so instead of a pause of nothing.
    assert.match(plan, /1003 has no handset to sign in or out of Support/);
    assert.doesNotMatch(plan, /QueueMember\(700,\)/);
  });

  test('click-to-call originates on the person’s handset', async () => {
    const driver = asterisk.asterisk();
    const res = await driver.originate({ tenantId: 1, from: '1001', to: '1002' });
    assert.equal(res.success, true);
    const live = [...driver.channels.values()].find((c) => c.uniqueid === res.uniqueid);
    assert.match(live.channel, /^PJSIP\/acme-k3j9x2-/);
  });

  test('the extension itself rings the same devices, with a tone', () => {
    const lines = render(1).split('\n');
    const at = lines.findIndex((l) => /Dial\(PJSIP\/acme-k3j9x2&PJSIP\/acme-p8q1zz,/.test(l));
    assert.ok(at > 0, 'the line dials its devices');
    // The options are inline, or set just above in DIALOPTS when recording is
    // in play; either way `r` leads, then the transfer key that depends on
    // who is calling.
    const opts = lines[at].includes('${DIALOPTS}')
      ? lines.slice(Math.max(0, at - 6), at).find((l) => l.includes('Set(DIALOPTS='))
      : lines[at];
    assert.ok(opts, 'no dial options found for the line');
    assert.match(opts, /(DIALOPTS=|,\d+,)r\$\{IF\(\$\["\$\{CALL_DIRECTION\}"="inbound"\]\?t:tT\)\}/);
  });

  // A call moves from one place to another in more ways than a line or a
  // group ringing: it is forwarded out over the trunk, it comes back from
  // parking to whoever parked it. Every one of those is a caller who was
  // answered earlier, and an answered caller hears nothing during a Dial
  // unless told to -- ringing that stops, then silence, reads as a dead line.

  test('a line forwarded off-switch rings the far end with a tone', () => {
    db.prepare(
      `INSERT INTO trunks (id,owner_type,owner_id,name,provider,host,port,username,password,
                           transport,max_channels,registration,status)
       VALUES (40,'tenant',1,'Carrier','telnyx','sip.telnyx.com',5060,'u','p','transport-udp',20,1,'registered')`,
    ).run();
    db.prepare("UPDATE extensions SET call_forward = '+15551230000' WHERE id = 2").run();
    try {
      const plan = render(1);
      const line = plan.split('\n').find((l) => l.includes('Dial(PJSIP/+15551230000@'));
      assert.ok(line, 'the forward is dialled over the trunk');
      assert.match(line, /,30,r\)$/, 'the caller hears ringing while the forward rings');
    } finally {
      db.prepare("UPDATE extensions SET call_forward = '' WHERE id = 2").run();
      db.prepare('DELETE FROM trunks WHERE id = 40').run();
    }
  });

  test('a parked call rung back to its parker rings with a tone', () => {
    db.prepare(
      `INSERT INTO park_groups (id,tenant_id,name,park_ext,start_slot,slots,timeout,return_type)
       VALUES (50,1,'Lot','70',71,5,45,'origin')`,
    ).run();
    try {
      const plan = render(1);
      const line = plan.split('\n').find((l) => l.includes('Dial(${PARKER},'));
      assert.ok(line, 'the parker is rung back');
      assert.match(line, /Dial\(\$\{PARKER\},45,r\)/);
    } finally {
      db.prepare('DELETE FROM park_groups WHERE id = 50').run();
    }
  });

  // A person with the app in their pocket and a phone on their desk used to
  // get both at once on every call. The app carries a switch, "Call
  // controller", and the line reads it: the controller takes the calls, or
  // with none the handsets do and the apps stay quiet. See ringable().

  test('ringable: the controller, else the handsets, else everything', () => {
    const seen = '2026-10-01 09:00:00';
    const desk = { sip_username: 'd', kind: 'desk_phone', call_controller: 0, last_seen_at: seen };
    const soft = { sip_username: 's', kind: 'softphone', call_controller: 0, last_seen_at: seen };
    const app = { sip_username: 'a', kind: 'mobile', call_controller: 0, push_status: 'active' };
    const boss = { sip_username: 'b', kind: 'mobile', call_controller: 1, push_status: 'active' };
    assert.deepEqual(asterisk.ringable([desk, soft, app]), [desk, soft], 'no controller: the handsets, not the app');
    assert.deepEqual(asterisk.ringable([desk, soft, boss]), [boss], 'a controller: it alone');
    assert.deepEqual(asterisk.ringable([desk, app, boss]), [boss], 'the other app is quiet too');
    assert.deepEqual(asterisk.ringable([app]), [app], 'an app alone rings, controller or not');
    assert.deepEqual(asterisk.ringable([app, app]), [app, app], 'two apps alone both ring');
    assert.deepEqual(asterisk.ringable([app, boss]), [boss], 'two apps and one controller: the controller');
    assert.deepEqual(asterisk.ringable([desk]), [desk]);
    assert.deepEqual(asterisk.ringable([]), []);
    // The column is the app's: set on anything else it means nothing.
    const odd = { ...desk, call_controller: 1 };
    assert.deepEqual(asterisk.ringable([odd, app]), [odd]);
    // A controller whose token the platform has retired is gone, or cannot
    // be woken until it registers again: it does not hold the line.
    const gone = { ...boss, push_status: 'rejected' };
    const live = { ...boss, push_status: 'active' };
    assert.deepEqual(asterisk.ringable([desk, gone]), [desk], 'a retired controller: the desk phone again');
    assert.deepEqual(asterisk.ringable([desk, gone, live]), [live], 'the controller that is still there');
    assert.deepEqual(asterisk.ringable([gone]), [gone], 'alone on the line, it is still what there is');
    // No token at all cannot be woken either: its login was deleted, or the
    // app never handed one over. It does not silence the desk phone.
    const untokened = { ...boss, push_status: null };
    assert.deepEqual(asterisk.ringable([desk, untokened]), [desk], 'no token: the desk phone keeps the line');
    // A desk phone row nobody ever plugged in -- every line is created with
    // one -- does not keep the app quiet: the line rings what it has.
    const placeholder = { ...desk, last_seen_at: null };
    assert.deepEqual(asterisk.ringable([placeholder, app]), [placeholder, app], 'an unregistered desk row: both');
    assert.deepEqual(asterisk.ringable([placeholder, desk, app]), [desk], 'a registered handset still takes it');
  });

  test('a controller whose token the platform retired leaves the line to the desk phone until it registers again', () => {
    // 1002 has one phone, acme-m2n4bb. An app made the controller takes the
    // line from it -- and an uninstalled app that was never signed out kept
    // taking it, with nothing left to ring: the desk phone silenced for a
    // phone that no longer existed. The token's standing is the one fact
    // that says the app is gone, and the line reads it.
    db.prepare(
      `INSERT INTO devices (id,tenant_id,user_id,extension_id,label,kind,sip_username,sip_password,install_id,call_controller)
       VALUES (92,1,NULL,2,'old app','mobile','acme-app-gone','x','i-gone',1)`,
    ).run();
    db.prepare("INSERT INTO users (id,email,name,password_hash,role,tenant_id) VALUES (6,'two@x','Two','x','customer_user',1)").run();
    db.prepare(
      `INSERT INTO push_tokens (tenant_id,user_id,device_id,platform,token,token_hash,status)
       VALUES (1,6,92,'android','t92','h92','active')`,
    ).run();
    db.prepare('INSERT INTO queue_members (queue_id,extension_id,position,penalty) VALUES (30,2,3,0)').run();
    const queueHas = () =>
      db
        .prepare(
          `SELECT interface FROM ast_queue_members
            WHERE queue_name = 'acme-700' AND membername = 'Line 1002' ORDER BY interface`,
        )
        .all()
        .map((r) => r.interface);
    try {
      assert.equal(asterisk.lineTargets(1, '1002'), 'PJSIP/acme-app-gone', 'a live controller takes the line');
      assert.deepEqual(queueHas(), ['PJSIP/acme-app-gone']);

      db.prepare("UPDATE push_tokens SET status = 'rejected' WHERE device_id = 92").run();
      assert.equal(asterisk.lineTargets(1, '1002'), 'PJSIP/acme-m2n4bb', 'retired: the desk phone has the line');
      assert.deepEqual(asterisk.ringingDevices(1, '1002'), ['acme-m2n4bb']);
      assert.deepEqual(queueHas(), ['PJSIP/acme-m2n4bb'], 'the queue agrees');
      // Whether an app the line does not ring is woken is the wake suite's
      // question (mobile-softphone.test.js); this fixture renders no wake.
      assert.match(block(render(1), '640'), /GRPTARGETS\}&PJSIP\/acme-m2n4bb\)\}\)/);

      // The app opened again and registered a token: the person's answer
      // stands, and the line is the app's once more.
      db.prepare("UPDATE push_tokens SET status = 'active' WHERE device_id = 92").run();
      assert.equal(asterisk.lineTargets(1, '1002'), 'PJSIP/acme-app-gone');
      assert.deepEqual(queueHas(), ['PJSIP/acme-app-gone']);
    } finally {
      db.prepare('DELETE FROM push_tokens WHERE device_id = 92').run();
      db.prepare('DELETE FROM devices WHERE id = 92').run();
      db.prepare('DELETE FROM users WHERE id = 6').run();
      db.prepare('DELETE FROM queue_members WHERE queue_id = 30 AND extension_id = 2').run();
    }
  });

  test('an app beside a desk phone leaves the ringing to the desk phone until it is made the call controller', () => {
    // 1002 has one phone, acme-m2n4bb. Give it the app as well, with the
    // push token a controller needs, and a seat in the queue so the members
    // view is exercised too.
    db.prepare(
      `INSERT INTO devices (id,tenant_id,extension_id,label,kind,sip_username,sip_password,install_id)
       VALUES (90,1,2,'app','mobile','acme-app-two','x','i-two')`,
    ).run();
    db.prepare("INSERT INTO users (id,email,name,password_hash,role,tenant_id) VALUES (7,'app@x','App','x','customer_user',1)").run();
    db.prepare(
      `INSERT INTO push_tokens (tenant_id,user_id,device_id,platform,token,token_hash,status)
       VALUES (1,7,90,'android','t90','h90','active')`,
    ).run();
    db.prepare('INSERT INTO queue_members (queue_id,extension_id,position,penalty) VALUES (30,2,3,0)').run();
    const queueHas = () =>
      db
        .prepare(
          `SELECT interface FROM ast_queue_members
            WHERE queue_name = 'acme-700' AND membername = 'Line 1002' ORDER BY interface`,
        )
        .all()
        .map((r) => r.interface);
    const dials = (plan, sip) => plan.split('\n').some((l) => new RegExp(`Dial\\(PJSIP/${sip},`).test(l));
    try {
      // Off: the desk phone, everywhere the line rings.
      assert.deepEqual(asterisk.lineDevices(1, '1002'), ['acme-m2n4bb', 'acme-app-two'], 'both are on the line');
      assert.deepEqual(asterisk.ringingDevices(1, '1002'), ['acme-m2n4bb']);
      assert.equal(asterisk.lineTargets(1, '1002'), 'PJSIP/acme-m2n4bb');
      let plan = render(1);
      assert.match(block(plan, '640'), /GRPTARGETS\}&PJSIP\/acme-m2n4bb\)\}\)/);
      assert.doesNotMatch(block(plan, '640'), /acme-app-two/);
      assert.ok(dials(plan, 'acme-m2n4bb'), 'the line dials its desk phone alone');
      assert.ok(!dials(plan, 'acme-app-two'), 'the app is quiet');
      assert.deepEqual(queueHas(), ['PJSIP/acme-m2n4bb']);
      assert.match(plan, /PauseQueueMember\(700,PJSIP\/acme-m2n4bb\)/);
      assert.doesNotMatch(plan, /PauseQueueMember\(700,PJSIP\/acme-app-two\)/);
      // A page is not a call: every handset, still.
      assert.deepEqual(
        [...block(plan, '600', 'Paging').matchAll(/page-call-1,s,1\(PJSIP\/([^,]+),/g)].map((m) => m[1]),
        ['acme-k3j9x2', 'acme-p8q1zz', 'acme-m2n4bb', 'acme-app-two'],
      );

      // On: the app, and only the app, everywhere the line rings.
      db.prepare('UPDATE devices SET call_controller = 1 WHERE id = 90').run();
      assert.deepEqual(asterisk.ringingDevices(1, '1002'), ['acme-app-two']);
      assert.equal(asterisk.lineTargets(1, '1002'), 'PJSIP/acme-app-two');
      plan = render(1);
      assert.match(block(plan, '640'), /GRPTARGETS\}&PJSIP\/acme-app-two\)\}\)/);
      assert.doesNotMatch(block(plan, '640'), /acme-m2n4bb/);
      assert.ok(dials(plan, 'acme-app-two'), 'the line dials the app alone');
      assert.ok(!dials(plan, 'acme-m2n4bb'), 'the desk phone is quiet');
      assert.deepEqual(queueHas(), ['PJSIP/acme-app-two']);
      assert.match(plan, /PauseQueueMember\(700,PJSIP\/acme-app-two\)/);
      assert.doesNotMatch(plan, /PauseQueueMember\(700,PJSIP\/acme-m2n4bb\)/);
      assert.match(block(plan, '600', 'Paging'), /page-call-1,s,1\(PJSIP\/acme-m2n4bb,/, 'a page still reaches the desk');
      // Wrap-up rests the person whichever of the two answered.
      const done = ctx(plan, 'rg-done-10');
      assert.match(done, /"PJSIP\/acme-app-two-"\]\?Set\(DB\(wrapup\/1\/640\/1002\)/);
      assert.match(done, /"PJSIP\/acme-m2n4bb-"\]\?Set\(DB\(wrapup\/1\/640\/1002\)/);
    } finally {
      db.prepare('DELETE FROM push_tokens WHERE device_id = 90').run();
      db.prepare('DELETE FROM devices WHERE id = 90').run();
      db.prepare('DELETE FROM users WHERE id = 7').run();
      db.prepare('DELETE FROM queue_members WHERE queue_id = 30 AND extension_id = 2').run();
    }
  });

  test('a line that is nothing but the app rings it, controller or not', () => {
    db.prepare(
      `INSERT INTO devices (id,tenant_id,extension_id,label,kind,sip_username,sip_password,install_id)
       VALUES (91,1,3,'app','mobile','acme-app-three','x','i-three')`,
    ).run();
    try {
      assert.equal(asterisk.lineTargets(1, '1003'), 'PJSIP/acme-app-three');
      assert.match(block(render(1), '640'), /GRPTARGETS\}&PJSIP\/acme-app-three\)\}\)/);
    } finally {
      db.prepare('DELETE FROM devices WHERE id = 91').run();
    }
  });

  test('a handset held by a disabled login is not a queue member either', () => {
    // 1004's phone belongs to a disabled login. Every other path that rings
    // a line already left it out; the members view used to hand it to the
    // queue regardless.
    db.prepare('INSERT INTO queue_members (queue_id,extension_id,position,penalty) VALUES (30,4,4,0)').run();
    try {
      const rows = db
        .prepare("SELECT interface FROM ast_queue_members WHERE queue_name = 'acme-700' AND membername = 'Line 1004'")
        .all();
      assert.deepEqual(rows, []);
    } finally {
      db.prepare('DELETE FROM queue_members WHERE queue_id = 30 AND extension_id = 4').run();
    }
  });
});
