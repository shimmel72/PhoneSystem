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
    const dev = (ext, sip, extra = {}) =>
      db
        .prepare(
          `INSERT INTO devices (tenant_id,extension_id,label,sip_username,sip_password,status,user_id)
           VALUES (1,?,?,?,'x',?,?)`,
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
    assert.match(b, /Page\(PJSIP\/acme-k3j9x2&PJSIP\/acme-p8q1zz&PJSIP\/acme-m2n4bb,/);
    assert.match(b, /NoOp\(member 1003 has no handset to page\)/);
    assert.doesNotMatch(b, /PJSIP\/acme-100\d/);
  });

  test('a paging group whose members have no handsets says so rather than paging a name', () => {
    db.prepare(
      `INSERT INTO paging_groups (id,tenant_id,name,number,members) VALUES (21,1,'Ghosts','601','["1003"]')`,
    ).run();
    const b = block(render(1), '601', 'Paging');
    assert.doesNotMatch(b, /Page\(/);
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
});
