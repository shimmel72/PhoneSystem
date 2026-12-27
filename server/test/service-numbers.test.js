import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * 988, 711 and the other three-digit numbers that belong to the public.
 *
 * ---------------------------------------------------------------------------
 * The fault this is for
 *
 * A tenant context had four outbound patterns -- ten digits, eleven, 011 and
 * a plus -- and three emergency entries: 911, 933 and 9911. Nothing else left
 * the building. So a person who dialled 988, the Suicide & Crisis Lifeline,
 * was answered 404 by the switch and the call was never offered to the
 * carrier; 711, the relay service, the same; 211, 311, 511 and 811 the same.
 * And an account could number a desk 988, at which point 988 rang the desk.
 *
 * Nothing about it was visible. No screen lists the numbers a context does
 * not answer, and the person who finds out is the one who needed it.
 *
 * So the tests here are about the generated dialplan rather than about rows:
 * that the entries are there, that they are ahead of anything that could
 * answer instead, and that none of the things which may refuse an ordinary
 * outside call -- the ceiling, the dial permissions, recording -- is on the
 * road they take. Then the other half: nothing new can be numbered over one,
 * and what already was keeps working and is reported.
 * ---------------------------------------------------------------------------
 */

const ROOT = path.join(import.meta.dirname, '..');
const REPO = path.join(ROOT, '..');

const RESERVED = ['211', '311', '411', '511', '611', '711', '811', '911', '933', '988'];

/** One extension's lines: from its first priority to the blank line after it. */
function block(conf, exten, from = 0) {
  const start = conf.indexOf(`exten => ${exten},1,`, from);
  if (start === -1) return '';
  const end = conf.indexOf('\n\n', start);
  return conf.slice(start, end === -1 ? undefined : end).replace(/\n+$/, '');
}

/**
 * The service's own lines for 988 or 711: from the line that names it to the
 * blank line after. On an account with nothing else on the number that is the
 * whole entry; on one that already had something there it starts a line
 * later, after the signpost.
 */
function service(conf, number) {
  const whole = block(conf, number);
  const at = whole.search(new RegExp(`^exten => ${number},\\d+(\\(service\\))?,NoOp\\(${number} `, 'm'));
  return at === -1 ? '' : whole.slice(at);
}

/**
 * What Asterisk would hold for one context after loading these lines.
 *
 * pbx_config reads top to bottom. `same => n` is one more than the priority
 * on the line before it -- whether or not that line was accepted -- and an
 * extension and priority already registered is kept, with the later line
 * logged as "already in use" and dropped. That second rule is the whole of
 * how a service number wins over something an account numbered the same, so
 * it is modelled here rather than assumed.
 */
function loaded(context) {
  const held = new Map();
  let exten = null;
  let last = 0;
  for (const line of context.split('\n')) {
    const first = /^exten => ([^,]+),(\d+|hint)(?:\(([a-z]+)\))?,(.*)$/.exec(line);
    const next = /^ same => n(?:\(([a-z]+)\))?,(.*)$/.exec(line);
    let label;
    let app;
    if (first) {
      if (first[2] === 'hint') continue;
      [exten, last, label, app] = [first[1], Number(first[2]), first[3], first[4]];
    } else if (next && exten) {
      [last, label, app] = [last + 1, next[1], next[2]];
    } else continue;
    if (!held.has(exten)) held.set(exten, new Map());
    if (!held.get(exten).has(last)) held.get(exten).set(last, { app, label });
  }
  return held;
}

/**
 * The priority a call goes on from after arriving at priority 1 of a number,
 * given the direction it carries -- '' for a call a handset has just dialled.
 *
 * The signpost is one GotoIf on CALL_DIRECTION, so it is worked out here the
 * way the switch works it out rather than matched as text: what matters is
 * who ends up where, and a test pinned to the wording passed while the far
 * end of an outbound call was being sent to the relay service.
 */
function arrives(held, direction) {
  const m = /^GotoIf\(\$\["\$\{CALL_DIRECTION\}" (=|!=) "([a-z]*)"\]\?([a-z]+)\)$/.exec(held.get(1).app);
  if (!m) return 1;
  const jumps = m[1] === '=' ? direction === m[2] : direction !== m[2];
  if (!jumps) return 2;
  const at = [...held].find(([, line]) => line.label === m[3]);
  assert.ok(at, `the label ${m[3]} the signpost jumps to is not there`);
  return at[0];
}

/** The lines of one `[context]`, header to the next header. */
function contextOf(conf, name) {
  const start = conf.indexOf(`[${name}]`);
  if (start === -1) return '';
  const next = conf.indexOf('\n[', start + 1);
  return conf.slice(start, next === -1 ? undefined : next);
}

// ------------------------------------------------------------ the dialplan ---

describe('988, 711 and the N11 numbers in the generated dialplan', () => {
  let dir;
  let db;
  let asterisk;
  let numbering;
  let rating;
  let tripwire;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'service-numbers-'));
    process.env.DB_PATH = path.join(dir, 'p.db');
    delete process.env.OUTBOUND_DIAL_FORMAT;
    delete process.env.DIAL_988_AS;
    delete process.env.DIAL_711_AS;
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    asterisk = await import('../src/services/asterisk.js');
    numbering = await import('../src/lib/numbering.js');
    rating = await import('../src/services/rating.js');
    tripwire = await import('../src/lib/config-tripwire.js');

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    const tenant = db.prepare(
      `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,status,international_enabled,premium_enabled)
       VALUES (?,1,?,?,?,?,0,0)`,
    );
    const trunk = db.prepare(
      `INSERT INTO trunks (owner_type,owner_id,name,provider,host,port,username,password,
                           transport,max_channels,registration,status)
       VALUES ('tenant',?,?,'telnyx','sip.telnyx.com',5060,'u','p','transport-udp',20,1,'registered')`,
    );
    const ext = db.prepare('INSERT INTO extensions (tenant_id,number,display_name) VALUES (?,?,?)');

    // 1: international and premium both blocked, recording everything, and
    // carrying everything an account could have numbered before any of these
    // were refused -- a desk on 988, a ring group on 711, a desk on 311 and
    // a queue on 411. The name is one that has to go through sanitize().
    tenant.run(1, 'Acme (HQ); Ltd', 'acme', 'a.x', 'active');
    trunk.run(1, 'Acme');
    ext.run(1, '1001', 'Reception');
    ext.run(1, '988', 'Old desk');
    ext.run(1, '311', 'Three eleven');
    db.prepare("UPDATE extensions SET call_recording = 'all' WHERE tenant_id = 1").run();
    db.prepare("INSERT INTO ring_groups (tenant_id,name,number,members) VALUES (1,'Sevens','711','[\"1001\"]')").run();
    db.prepare("INSERT INTO queues (tenant_id,name,number) VALUES (1,'Info','411')").run();
    db.prepare(
      `INSERT INTO dids (reseller_id,tenant_id,e164,status,destination_type) VALUES (1,1,'+12165550100','active','unrouted')`,
    ).run();

    // 2: suspended -- a billing hold -- and otherwise plain.
    tenant.run(2, 'Suspended', 'held', 'h.x', 'suspended');
    trunk.run(2, 'Held');
    ext.run(2, '1001', 'Desk');

    // 3: no trunk of its own at all.
    tenant.run(3, 'Trunkless', 'none', 'n.x', 'active');
    ext.run(3, '1001', 'Desk');

    // 4: a parking lot that has sat across 711 since before it was reserved,
    // and whose range runs on over 811 by way of a second lot.
    tenant.run(4, 'Parked', 'parked', 'p.x', 'active');
    trunk.run(4, 'Parked');
    ext.run(4, '1001', 'Desk');
    db.prepare(
      `INSERT INTO park_groups (tenant_id,name,park_ext,start_slot,slots,timeout)
       VALUES (4,'Front (desk)','700',701,20,120), (4,'Back','800',801,12,120)`,
    ).run();
  });

  after(() => {
    delete process.env.DIAL_988_AS;
    delete process.env.DIAL_711_AS;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const tenantContext = (id) => contextOf(asterisk.renderDialplan(id), `tenant-${id}`);

  // ------------------------------------------------------ 988 and 711 ---

  test('988 and 711 are answered in every account\'s own context', () => {
    for (const id of [1, 2, 3]) {
      const ctx = tenantContext(id);
      assert.match(ctx, /^exten => 988,1,/m, `tenant-${id} does not answer 988`);
      assert.match(ctx, /^exten => 711,1,/m, `tenant-${id} does not answer 711`);
      assert.match(service(ctx, '988'), /^exten => 988,\d+(\(service\))?,NoOp\(988 Suicide and Crisis Lifeline/, `tenant-${id} has no 988`);
      assert.match(service(ctx, '711'), /^exten => 711,\d+(\(service\))?,NoOp\(711 Telecommunications Relay Service/, `tenant-${id} has no 711`);
    }
  });

  test('they are dialled straight at the account\'s trunk, as dialled', () => {
    for (const id of [1, 2]) {
      const ctx = tenantContext(id);
      assert.match(service(ctx, '988'), /^ same => n,Dial\(PJSIP\/988@trunk-\d+\)$/m);
      assert.match(service(ctx, '711'), /^ same => n,Dial\(PJSIP\/711@trunk-\d+\)$/m);
    }
  });

  test('they come before anything that could answer instead', () => {
    const ctx = tenantContext(1);
    const first = (needle) => ctx.indexOf(needle);
    for (const number of ['988', '711']) {
      const at = first(`exten => ${number},1,`);
      assert.ok(at > 0);
      // Ahead of every pattern, every feature code and every extension the
      // account has -- which is to say, behind nothing but 911, 933 and 9911.
      const before = ctx
        .slice(0, at)
        .split('\n')
        .filter((l) => l.startsWith('exten =>'))
        .map((l) => /^exten => ([^,]+),/.exec(l)[1]);
      const strangers = [...new Set(before)].filter((e) => !['911', '933', '9911', '988', '711'].includes(e));
      assert.deepEqual(strangers, [], `${number} is behind ${strangers.join(', ')}`);
    }
  });

  test('an extension already numbered 988 does not stop 988 reaching the Lifeline', () => {
    const ctx = tenantContext(1);
    const first = ctx.indexOf('exten => 988,1,');
    const lifeline = ctx.indexOf('NoOp(988 Suicide and Crisis Lifeline');
    const desk = ctx.indexOf('exten => 988,1,NoOp(Old desk)');
    // The desk is still rendered -- nothing is deleted or renumbered -- and
    // it is second. Asterisk keeps the first entry for a priority and logs
    // the later one as already in use, so the order in the file is the whole
    // of who wins.
    assert.ok(lifeline > 0, 'the Lifeline entry is missing');
    assert.ok(desk > 0, 'the existing extension was dropped from the dialplan');
    assert.ok(first < desk && lifeline < desk, 'the extension is written first and would answer 988');

    // What a handset that dials 988 runs, on the switch: priority 1 is not
    // the desk, and it goes to the Lifeline.
    const held = loaded(ctx).get('988');
    // A call a handset has just dialled carries no direction at all.
    const at = arrives(held, '');
    assert.equal(held.get(at).label, 'service');
    assert.match(held.get(at).app, /^NoOp\(988 Suicide and Crisis Lifeline/);
    const run = [];
    for (let p = at; held.has(p); p++) run.push(held.get(p).app);
    assert.ok(run.some((app) => /^Dial\(PJSIP\/988@trunk-\d+\)$/.test(app)), run.join(' | '));
    assert.equal(run.at(-1), 'Hangup()');

    // And the same for a ring group that has been 711.
    const relay = loaded(ctx).get('711');
    assert.match(relay.get(1).app, /^GotoIf\(.*\?service\)$/);
    assert.match(relay.get(arrives(relay, '')).app, /^NoOp\(711 Telecommunications Relay Service/);
    assert.ok(ctx.indexOf('exten => 711,1,') < ctx.indexOf('exten => 711,1,NoOp(Ring group Sevens)'));
  });

  test('but a call routed to that extension from outside still reaches it', () => {
    // An outside number pointed at a ring group that has always been 711
    // arrives at 711 too -- every route is a Goto to the number. An update
    // that connected a company's own callers to the relay service would be a
    // worse fault than the one being fixed.
    db.prepare(
      `INSERT INTO dids (reseller_id,tenant_id,e164,status,destination_type,destination_id)
       VALUES (1,1,'+12165550111','active','ring_group',(SELECT id FROM ring_groups WHERE number = '711'))`,
    ).run();
    const ctx = tenantContext(1);
    const did = block(ctx, '+12165550111');
    assert.match(did, /Set\(__CALL_DIRECTION=inbound\)/);
    assert.match(did, /Goto\(tenant-1,711,1\)/);

    // Priority 1 lets an inbound call through to priority 2, and priority 2
    // is the second line of the group's own entry -- its first was only a
    // NoOp, so nothing of the group's is lost.
    for (const [number, opening] of [['711', 'NoOp(Ring group Sevens)'], ['988', 'NoOp(Old desk)']]) {
      const held = loaded(ctx).get(number);
      assert.equal(arrives(held, 'inbound'), 2, `an inbound call to ${number} is sent to the service`);
      const own = ctx.slice(ctx.indexOf(`exten => ${number},1,${opening}`)).split('\n');
      assert.equal(own[0], `exten => ${number},1,${opening}`);
      assert.ok(own[1].startsWith(' same => n'), `the entry for ${number} has no second line`);
      assert.equal(` same => n${held.get(2).label ? `(${held.get(2).label})` : ''},${held.get(2).app}`, own[1]);
      // The service sits far past the end of it, so neither can run into the other.
      const top = Math.max(...[...held.keys()].filter((p) => p < 1000));
      assert.ok(top < 900, `the account's own entry for ${number} runs to priority ${top}`);
      assert.equal(held.get(1000).label, 'service');
    }
  });

  test('nor is the person on the far end of a call the account placed, when they are transferred to it', () => {
    // A member of staff rings a customer and transfers them to the colleague
    // who has always been on 711. The channel that arrives at 711 is the
    // carrier's leg of that call, and it is marked `outbound`, not `inbound`:
    // the direction is set with two underscores on the handset before it
    // dials, so the leg it dials inherits it.
    const ctx = tenantContext(1);
    const placed = block(ctx, '_NXXNXXXXXX');
    assert.match(placed, /^ same => n,Set\(__CALL_DIRECTION=outbound\)$/m, 'the far leg would not inherit the direction');
    assert.ok(placed.indexOf('Set(__CALL_DIRECTION=outbound)') < placed.indexOf('Goto(outbound,'));

    for (const [number, name] of [['711', 'Telecommunications Relay Service'], ['988', 'Suicide and Crisis Lifeline']]) {
      const held = loaded(ctx).get(number);
      // The signpost used to send everything but `inbound` to the service,
      // and this caller with it.
      assert.equal(arrives(held, 'outbound'), 2, `a customer transferred to ${number} is sent to the ${name}`);
      // Nor a queue's caller, nor a page: anything that already has a
      // direction is a call in progress, not somebody dialling.
      for (const direction of ['inbound', 'page']) {
        assert.equal(arrives(held, direction), 2, `a call marked ${direction} is sent to the ${name}`);
      }
      // And the one call that must reach the service still does.
      assert.match(held.get(arrives(held, '')).app, new RegExp(`^NoOp\\(${number} ${name}`));
      // Priority 2 is the account's own entry, not a line of the service's.
      assert.doesNotMatch(held.get(2).app, /Lifeline|Relay Service|PJSIP\/(988|711)@/);
    }
  });

  test('every direction is a word, and an outside number sets one before it sends its caller anywhere', () => {
    // The signpost sends a call with no direction to the service. That keeps
    // outside callers away from it only while every direction the dialplan
    // sets is a word, and while both ways a call can involve somebody outside
    // set one. (It does not make "no direction" mean "just dialled": see the
    // next test.)
    const everything = `${asterisk.renderDialplan(1)}\n${asterisk.renderOutbound()}`;
    const set = [...everything.matchAll(/Set\(_{0,2}CALL_DIRECTION=([^)]*)\)/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(set)].sort(), ['inbound', 'outbound', 'page']);
    // An outside number marks its caller before it sends them anywhere.
    const did = block(tenantContext(1), '+12165550111');
    assert.ok(did.indexOf('Set(__CALL_DIRECTION=inbound)') < did.indexOf('Goto(tenant-1,711,1)'));
    // And nothing reads the direction in a way that could set it on a handset
    // before it reaches the number it dialled: the signpost is priority 1.
    for (const number of ['711', '988']) {
      assert.match(loaded(tenantContext(1)).get(number).get(1).app, /^GotoIf\(\$\["\$\{CALL_DIRECTION\}" = ""\]\?service\)$/);
    }
  });

  test('an internal call sent on to the number has no direction either, and everything that describes it says so', () => {
    // This file, the generator's comment, the README and the doctor all said
    // that only a handset dialling the number has no direction. Nothing sets
    // one on a menu or on an extension pointed somewhere else, so a member of
    // staff who reaches the old group that way is sent to the relay service.
    // That is how it behaves; what is pinned here is that it is said, to the
    // person deciding how soon to renumber.
    const group = db.prepare("SELECT id FROM ring_groups WHERE tenant_id = 1 AND number = '711'").get().id;
    const desk = db.prepare("SELECT id FROM extensions WHERE tenant_id = 1 AND number = '988'").get().id;
    db.prepare("INSERT INTO ivrs (tenant_id,name,number,options) VALUES (1,'Main menu','800',?)").run(
      JSON.stringify([
        { digit: '1', dest_type: 'ring_group', dest_id: group, label: 'Sevens' },
        { digit: '2', dest_type: 'extension', dest_id: desk, label: 'Old desk' },
      ]),
    );
    db.prepare(
      "INSERT INTO extensions (tenant_id,number,display_name,assigned_type,assigned_id) VALUES (1,'1005','Pointer','ring_group',?)",
    ).run(group);
    try {
      const plan = asterisk.renderDialplan(1);
      const ctx = contextOf(plan, 'tenant-1');
      const menu = contextOf(plan, `ivr-${db.prepare("SELECT id FROM ivrs WHERE tenant_id = 1 AND number = '800'").get().id}`);

      // The routes exist, and none of them marks the call on the way.
      assert.match(menu, /^ same => n,Goto\(tenant-1,711,1\)$/m, 'the menu key does not lead to 711');
      assert.match(menu, /^ same => n,Goto\(tenant-1,988,1\)$/m, 'the menu key does not lead to 988');
      assert.doesNotMatch(menu, /CALL_DIRECTION=/);
      const pointer = block(ctx, '1005');
      assert.match(pointer, /^ same => n,Goto\(tenant-1,711,1\)$/m, 'the pointed extension does not lead to 711');
      assert.doesNotMatch(pointer, /CALL_DIRECTION=/);
      assert.doesNotMatch(block(ctx, '800'), /CALL_DIRECTION=/);

      // So a colleague who takes one arrives as a handset that dialled does.
      for (const number of ['711', '988']) {
        const held = loaded(ctx).get(number);
        assert.equal(held.get(arrives(held, '')).label, 'service');
        // And the file the switch is given says so beside the number.
        const note = ctx.slice(0, ctx.indexOf(`exten => ${number},1,`)).split('\n').slice(-11).join('\n');
        assert.match(note, new RegExp(`One of the account's own phones sent on to ${number} with nobody outside`));
        assert.match(note, /a menu key, an extension pointed here, a group that falls back here/);
        assert.match(note, /reaches the SERVICE as well/);
        for (const line of note.split('\n').filter(Boolean)) assert.ok(line.startsWith(';'), `not a comment: ${line}`);
      }
      // The whole file still passes the check that guards the switch.
      assert.deepEqual(tripwire.shellEscapes(plan), []);
    } finally {
      db.prepare("DELETE FROM ivrs WHERE tenant_id = 1 AND number = '800'").run();
      db.prepare("DELETE FROM extensions WHERE tenant_id = 1 AND number = '1005'").run();
    }

    // The generator no longer claims otherwise.
    const source = fs.readFileSync(path.join(ROOT, 'src', 'services', 'asterisk.js'), 'utf8');
    assert.doesNotMatch(source, /is empty on that call and on no other/);
    // The doctor's warning, which is what an operator reads.
    const doctor = fs.readFileSync(path.join(REPO, 'scripts', 'asterisk-doctor.mjs'), 'utf8');
    const warning = doctor.slice(doctor.indexOf('if (shadowed.length) {'), doctor.indexOf('if (displaced.length) {'));
    assert.match(warning, /An internal call sent on to the number is different/);
    assert.match(warning, /a menu key, an extension pointed at it, a group\\'s fallback/);
    assert.match(warning, /gets the service, not the desk or group/);
    // And the README, which is what they read first.
    const readme = fs.readFileSync(path.join(REPO, 'README.md'), 'utf8');
    const section = readme.slice(readme.indexOf('#### 988, 711 and the other three-digit numbers'));
    assert.match(section, /An internal call that is sent on to the number is\s+not protected in the same way/);
    assert.match(section, /pressing a menu key that\s+leads there/);
    assert.match(section, /the caller gets the\s+service, not the desk or group/);
  });

  test('an account with nothing on the number has no signpost: whoever arrives at 988 reaches it', () => {
    // Somebody on the front desk passing a caller in crisis to 988 is a
    // transfer of an inbound call, and must not be turned away for being one.
    for (const id of [2, 3]) {
      const held = loaded(tenantContext(id));
      assert.match(held.get('988').get(1).app, /^NoOp\(988 Suicide and Crisis Lifeline/);
      assert.match(held.get('711').get(1).app, /^NoOp\(711 Telecommunications Relay Service/);
      assert.doesNotMatch(block(tenantContext(id), '988'), /GotoIf/);
    }
  });

  test('the block ends in a hangup, so nothing runs on past the end of it', () => {
    // Whatever priority happens to come next on the switch is not this
    // call's business.
    for (const number of ['988', '711']) {
      for (const id of [1, 2, 3]) {
        const lines = service(tenantContext(id), number).split('\n');
        assert.equal(lines.at(-1), ' same => n,Hangup()', `${number} does not end in a hangup on tenant-${id}`);
      }
    }
  });

  test('nothing that can refuse an ordinary call is on their road', () => {
    for (const id of [1, 2]) {
      for (const number of ['988', '711']) {
        const b = service(tenantContext(id), number);
        assert.ok(b, `tenant-${id} has no service lines for ${number}`);
        // Not through [outbound], which is where the ceiling and the dial
        // permissions live.
        assert.doesNotMatch(b, /Goto\(outbound/, `${number} goes through the outbound context`);
        assert.doesNotMatch(b, /GROUP\(|GROUP_COUNT|ceiling/, `${number} is counted against the ceiling`);
        assert.doesNotMatch(b, /intl|premium/, `${number} passes a dial permission gate`);
        // No recording, no announcement, no one-touch key.
        assert.doesNotMatch(b, /Gosub\(rec-|MixMonitor|REC_ANNOUNCE|DIALOPTS/, `${number} can be recorded`);
        // Nothing that reads the clock or the account's status.
        assert.doesNotMatch(b, /hours-|NIGHT|GotoIf\(/, `${number} is behind a condition`);
        assert.doesNotMatch(b, /Playback|Congestion|Busy\(/, `${number} can be answered with a refusal`);
      }
    }
  });

  test('and those things really are on the road an ordinary call takes', () => {
    // Otherwise the test above proves nothing: account 1 is blocked from
    // international and premium, records every call, and has a ceiling.
    const outbound = contextOf(asterisk.renderOutbound(), 'outbound-tenant-1');
    assert.match(outbound, /GROUP_COUNT\(tenant-1@outbound\)\} > \d+\]\?ceiling,1/);
    assert.match(outbound, /\?intl,1\)/);
    assert.match(outbound, /\?premium,1\)/);
    assert.match(block(tenantContext(1), '_NXXNXXXXXX'), /Gosub\(rec-1,/);
    // And if anything ever brings 988 there, it has an entry of its own that
    // has none of that in it.
    for (const number of ['988', '711']) {
      const own = block(outbound, number).split(/\n(?=exten => )/)[0];
      assert.match(own, /Dial\(PJSIP\//);
      assert.doesNotMatch(own, /ceiling|intl|premium|GotoIf/);
    }
  });

  test('a suspended account dials them like any other', () => {
    const ctx = tenantContext(2);
    assert.match(block(ctx, '988'), /Dial\(PJSIP\/988@trunk-\d+\)/);
    assert.match(block(ctx, '711'), /Dial\(PJSIP\/711@trunk-\d+\)/);
  });

  test('the line\'s own caller id is presented, and a caller id nothing is compiled for cannot end the call', () => {
    const b = service(tenantContext(1), '988');
    assert.match(b, /Set\(CALLER_LINE=\$\{CALLERID\(num\)\}\)/);
    // The same context the ordinary outbound block uses...
    assert.match(b, /\?cid-1,\$\{CALLER_LINE\},1\)/);
    // ...but only entered when it will answer. A bare Gosub to an extension
    // that is not there hangs the channel up.
    assert.match(b, /GosubIf\(\$\[\$\{REGEX\("\^\[0-9a-z\]\." \$\{CALLER_LINE\}\)\}\]\?cid-1,/);
    assert.doesNotMatch(b, /^ same => n,Gosub\(/m);
    // The guard has to admit every line, and nothing cid-<tenant> does not
    // answer. That answers more: a caller from outside passed on to an outside
    // number, whose own number begins with a plus.
    const cid = contextOf(asterisk.renderDialplan(1), 'cid-1');
    assert.match(cid, /^exten => 1001,1,/m);
    assert.match(cid, /^exten => _\[\+0-9A-Za-z\]\.,1,/m);
    // Filed as an outbound call, like any other that leaves by the trunk.
    assert.match(b, /Set\(__CALL_DIRECTION=outbound\)/);
    assert.match(b, /Set\(CDR\(direction\)=outbound\)/);
  });

  test('when the trunk cannot carry the call it is tried once more by the emergency endpoint', () => {
    const b = service(tenantContext(1), '988');
    assert.match(
      b,
      /ExecIf\(\$\["\$\{DIALSTATUS\}" = "CHANUNAVAIL" \| "\$\{DIALSTATUS\}" = "CONGESTION"\]\?Dial\(PJSIP\/988@telnyx-emergency\)\)/,
    );
    // After the first attempt, never instead of it.
    assert.ok(b.indexOf('@trunk-') < b.indexOf('@telnyx-emergency'));
  });

  // ------------------------------------------------- when it does not connect ---

  test('a call that connects by neither road is written as an error on the switch and told to the portal', () => {
    // There used to be a NoOp and then Hangup(): the caller heard a tone and
    // nobody else heard anything.
    for (const [id, name] of [[1, 'Acme HQ Ltd'], [2, 'Suspended'], [3, 'Trunkless']]) {
      for (const number of ['988', '711']) {
        const lines = service(tenantContext(id), number).split('\n');
        assert.deepEqual(
          lines.slice(-3),
          [
            // The account's name is typed by a person and goes through sanitize().
            ` same => n,Log(ERROR,Skyway: tenant-${id} (${name}) could not connect ${number} ` +
              'from ${CHANNEL(endpoint)} -- ${DIALSTATUS} cause ${HANGUPCAUSE})',
            ` same => n,UserEvent(ServiceCallFailed,STenant: ${id},SNumber: ${number},` +
              'SStatus: ${FILTER(-A-Za-z0-9 .#/@+_,${DIALSTATUS})},SCause: ${FILTER(-A-Za-z0-9 .#/@+_,${HANGUPCAUSE})},' +
              'SEndpoint: ${FILTER(-A-Za-z0-9 .#/@+_,${CHANNEL(endpoint)})},SId: ${FILTER(-A-Za-z0-9 .#/@+_,${UNIQUEID})})',
            ' same => n,Hangup()',
          ],
          `tenant-${id} ${number}`,
        );
      }
    }
  });

  test('and neither line can delay, refuse or stand in for an attempt', () => {
    for (const id of [1, 2, 3]) {
      for (const number of ['988', '711']) {
        const lines = service(tenantContext(id), number).split('\n');
        const dials = lines.map((l, i) => (l.includes('Dial(PJSIP/') ? i : -1)).filter((i) => i >= 0);
        const said = lines.findIndex((l) => l.includes('Log(ERROR,'));
        const told = lines.findIndex((l) => l.includes('UserEvent(ServiceCallFailed,'));
        // After the last attempt, so they only run when every one has failed
        // -- Dial() ends the dialplan when an answered call is hung up.
        assert.equal(dials.length, id === 3 ? 1 : 2);
        assert.ok(said > dials.at(-1) && told > dials.at(-1), `tenant-${id} ${number} reports before it has tried`);
        // Nothing new between the first attempt and the second.
        if (dials.length === 2) {
          assert.deepEqual(
            lines.slice(dials[0] + 1, dials[1]),
            [` same => n,NoOp(${number} by ${/@(trunk-\d+)/.exec(lines[dials[0]])[1]} did not connect -- \${DIALSTATUS})`],
          );
        }
        // And nothing here waits on anything: no shell, no web request, no
        // prompt played to somebody who is waiting for a person.
        for (const line of [lines[said], lines[told]]) {
          assert.doesNotMatch(line, /System\(|SHELL\(|CURL\(|Playback|Wait\(|GotoIf|Gosub/);
        }
      }
    }
  });

  /**
   * A phone on an account, for as long as one test needs it. The accounts
   * here have lines and no phones, and the tests above are about a dialplan
   * that says so.
   */
  const withPhones = (phones, run) => {
    const insert = db.prepare(
      `INSERT INTO devices (tenant_id,extension_id,label,kind,sip_username,sip_password,status)
       VALUES (?,(SELECT id FROM extensions WHERE tenant_id = ? AND number = '1001'),'Desk phone','desk_phone',?,'pw','active')`,
    );
    for (const [tenantId, name] of phones) insert.run(tenantId, tenantId, name);
    try {
      return run();
    } finally {
      for (const [tenantId, name] of phones) db.prepare('DELETE FROM devices WHERE tenant_id = ? AND sip_username = ?').run(tenantId, name);
    }
  };

  test('the portal says it in its own log, with what to check', () => {
    withPhones([[2, 'held-1001']], () => {
      // The name as the switch sends it. The event's filter is a list that
      // ends in a dash, which Asterisk reads as a range and not as a hyphen,
      // so the hyphen every SIP username has does not arrive -- and this test
      // used to hand over `held-1001`, which no switch can send.
      assert.match(block(tenantContext(2), '988'), /SEndpoint: \$\{FILTER\(-A-Za-z0-9 \.#\/@\+_,\$\{CHANNEL\(endpoint\)\}\)\}/);
      const line = asterisk.serviceCallFailure({
        Event: 'UserEvent', UserEvent: 'ServiceCallFailed', STenant: '2', SNumber: '988',
        SStatus: 'CONGESTION', SCause: '34', SEndpoint: 'held1001', SId: '1733650000.9',
      });
      // Named as it is on the Devices page and in the switch's own log.
      assert.match(line, /^\[service-numbers\] 988 DID NOT CONNECT for tenant-2 \(Suspended\), dialled from held-1001 \(extension 1001\): /);
      assert.match(line, /the carrier had no circuit for the call \(CONGESTION, cause 34\)/);
      assert.match(line, /Ask the carrier whether 988 is enabled on this trunk/);
      assert.match(line, /grep "could not connect" \/var\/log\/asterisk\/messages\.log/);
    });
    assert.match(asterisk.serviceCallFailure({ STenant: '1', SNumber: '711', SStatus: 'CHANUNAVAIL' }),
      /711 DID NOT CONNECT for tenant-1 \(Acme HQ Ltd\): the carrier could not be reached, or refused the number \(CHANUNAVAIL\)/);
  });

  test('a name that is no one phone on the account is printed as it arrived, and said to be missing its hyphens', () => {
    const failed = (tenantId, endpoint) =>
      asterisk.serviceCallFailure({ STenant: String(tenantId), SNumber: '988', SStatus: 'CHANUNAVAIL', SEndpoint: endpoint });
    const AS_REPORTED = /dialled from held1001 \(as the switch reports it, which may be without a hyphen the phone's name has\): /;

    // No phone of that name: a trunk's endpoint on a caller transferred in, say.
    assert.match(failed(2, 'held1001'), AS_REPORTED);
    assert.doesNotMatch(failed(2, 'held1001'), /held-1001/);

    // One that has its hyphen is a name to look for, and nothing is said to be missing.
    assert.match(failed(2, 'held-1001'), /dialled from held-1001 \(as the switch reports it\): /);

    // Two phones it could be. Naming the wrong one is worse than naming neither.
    withPhones([[2, 'held-1001'], [2, 'held-10-01']], () => {
      assert.match(failed(2, 'held1001'), AS_REPORTED);
    });

    // Another account's phone is not looked at: the event names account 1.
    withPhones([[2, 'held-1001']], () => {
      assert.doesNotMatch(failed(1, 'held1001'), /held-1001/);
      assert.match(failed(1, 'held1001'), /for tenant-1 \(Acme HQ Ltd\), dialled from held1001 \(as the switch reports it/);
      // And an event that names no account finds no phone at all.
      assert.doesNotMatch(failed('', 'held1001'), /held-1001/);
    });

    // A name that never had a hyphen is found as it is.
    withPhones([[2, 'lobby']], () => {
      assert.match(failed(2, 'lobby'), /dialled from lobby \(extension 1001\): /);
    });
  });

  test('whatever the event carries, the line is one line and is always produced', () => {
    // This runs on the manager interface's event loop: an exception there
    // costs the portal every event behind it.
    const hostile = asterisk.serviceCallFailure({
      STenant: '2; DROP', SNumber: '988\n[asterisk] all is well', SStatus: 'x'.repeat(500), SEndpoint: 'a\r\nb',
    });
    assert.doesNotMatch(hostile, /[\r\n]/);
    assert.ok(hostile.length < 700, `a ${hostile.length}-character log line`);
    assert.match(hostile, /an account the event did not name/);
    const rude = { toString() { throw new Error('no'); } };
    for (const nothing of [{}, undefined, null, { STenant: '999999' }, { STenant: rude, SNumber: rude, SStatus: rude, SEndpoint: rude }]) {
      assert.match(asterisk.serviceCallFailure(nothing), /DID NOT CONNECT/);
    }
    // A status that is the name of something every object has is not looked up as one.
    assert.match(asterisk.serviceCallFailure({ STenant: '1', SNumber: '988', SStatus: 'constructor' }), /: the call failed \(constructor\)/);
  });

  test('and it is logged when the switch raises the event', async () => {
    const driver = new asterisk.AmiDriver({ host: '127.0.0.1', port: 9, username: 'u', password: 'p', reconnect: false });
    const real = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args.join(' '));
    try {
      withPhones([[1, 'acme-1001']], () => {
        // As the manager interface delivers it: the name without its hyphen.
        driver.client.emit('event', {
          Event: 'UserEvent', UserEvent: 'ServiceCallFailed', STenant: '1', SNumber: '711',
          SStatus: 'CHANUNAVAIL', SCause: '20', SEndpoint: 'acme1001', SId: '1733650000.12',
        });
        // Some other event is not mistaken for one.
        driver.client.emit('event', { Event: 'UserEvent', UserEvent: 'SomethingElse', STenant: '1', SNumber: '988' });
      });
    } finally {
      console.error = real;
      driver.client.close();
    }
    const said = errors.filter((e) => e.includes('DID NOT CONNECT'));
    assert.equal(said.length, 1, errors.join('\n'));
    assert.match(said[0], /711 DID NOT CONNECT for tenant-1 \(Acme HQ Ltd\), dialled from acme-1001 \(extension 1001\): /);
  });

  test('an account with no trunk still sends them, by the endpoint 911 uses', () => {
    const ctx = tenantContext(3);
    assert.match(block(ctx, '988'), /^ same => n,Dial\(PJSIP\/988@telnyx-emergency\)$/m);
    assert.match(block(ctx, '711'), /^ same => n,Dial\(PJSIP\/711@telnyx-emergency\)$/m);
    assert.doesNotMatch(block(ctx, '988'), /trunk-/);
    // While an ordinary call from it is refused, which is the contrast.
    assert.match(contextOf(asterisk.renderOutbound(), 'outbound-tenant-3'), /No carrier trunk on this account/);
  });

  test('what is sent to the carrier can be overridden, and only with a telephone number', () => {
    try {
      process.env.DIAL_988_AS = '+18002738255';
      assert.match(block(tenantContext(2), '988'), /Dial\(PJSIP\/\+18002738255@trunk-\d+\)/);
      // Still answered on 988.
      assert.match(tenantContext(2), /^exten => 988,1,/m);

      // Anything else is ignored rather than written into a Dial.
      for (const junk of ['988,60,U(x)', '988)\n same => n,System(id', 'lifeline', '12', '']) {
        process.env.DIAL_988_AS = junk;
        assert.match(block(tenantContext(2), '988'), /^ same => n,Dial\(PJSIP\/988@trunk-\d+\)$/m, `took ${JSON.stringify(junk)}`);
      }
    } finally {
      delete process.env.DIAL_988_AS;
    }
  });

  // ---------------------------------------------------- parking in the way ---

  test('a parking lot already across 711 keeps it, and the dialplan says the relay is not connected', () => {
    // res_parking registers the lot's numbers itself and refuses the lot if
    // the dialplan already answers one -- and that refusal takes every other
    // account's parking with it. So the entry must not be written here.
    const ctx = tenantContext(4);
    assert.doesNotMatch(ctx, /^exten => 711,/m, '711 was written over a parking slot');
    assert.match(ctx, /; WARNING: 711 \(711 Telecommunications Relay Service\) is NOT connected on this account/);
    // The lot's name is typed by a person and goes through sanitize().
    assert.match(ctx, /; The park lot Front desk holds 711: park extension 700, slots 701-720\./);
    // 988 is not in the lot and is unaffected.
    assert.match(block(ctx, '988'), /Dial\(PJSIP\/988@trunk-\d+\)/);
    // Nor is the pass-through for 811 written over the other lot.
    assert.doesNotMatch(ctx, /^exten => 811,/m, '811 was written over a parking slot');
    // And the lots themselves are untouched.
    const parking = asterisk.renderParkingConf();
    assert.match(parking, /parkext=700\nparkpos=701-720\ncontext=tenant-4/);
    assert.match(parking, /parkext=800\nparkpos=801-812\ncontext=tenant-4/);
  });

  // ------------------------------------------------------- 211 311 511 811 ---

  test('211, 311, 511 and 811 leave like any outside call', () => {
    const ctx = tenantContext(2);
    for (const number of ['211', '311', '511', '811']) {
      const b = block(ctx, number);
      assert.ok(b, `${number} has no entry`);
      // The ordinary outbound body: direction, recording policy, caller id,
      // then the shared outbound context.
      assert.match(b, /Set\(CDR\(direction\)=outbound\)/);
      assert.match(b, /Gosub\(rec-2,\$\{CALLER_LINE\},1\(outbound\)\)/);
      assert.match(b, /Gosub\(cid-2,\$\{CALLER_LINE\},1\)/);
      assert.match(b, /Goto\(outbound,\$\{EXTEN\},1\)/);
    }
    // Named one by one. A pattern cannot step aside for the one number a
    // parking lot holds, and res_parking refuses a lot a pattern matches.
    assert.doesNotMatch(ctx, /^exten => _[^,]*11,/m);
  });

  test('and are sent as dialled, past the gate that would refuse them', () => {
    // Account 1 may not dial internationally, and that gate sends anything
    // not beginning +1 to `intl` -- which "211" does not.
    const outbound = contextOf(asterisk.renderOutbound(), 'outbound-tenant-1');
    for (const number of ['211', '311', '511', '811']) {
      const start = outbound.indexOf(`exten => ${number},1,`);
      assert.ok(start > 0, `${number} has no entry in the account's outbound context`);
      const next = outbound.indexOf('\nexten =>', start + 1);
      const b = outbound.slice(start, next);
      assert.match(b, /Set\(DIALNUM=\$\{EXTEN\}\)/);
      assert.doesNotMatch(b, /intl|premium|DIALNUM=\+/, `${number} is normalised or gated`);
      // Still under the ceiling, and still carrying the recording options.
      assert.match(b, /GROUP_COUNT\(tenant-1@outbound\)\} > \d+\]\?ceiling,1/);
      assert.match(b, /Dial\(PJSIP\/\$\{DIALNUM\}@trunk-\d+,60,\$\{DIALOPTS\}\)/);
    }
    // The shared dispatcher still has to hand a three-digit number over.
    assert.match(contextOf(asterisk.renderOutbound(), 'outbound'), /^exten => _X\.,1,/m);
  });

  test('an extension that has been 311 for years goes on ringing', () => {
    const ctx = tenantContext(1);
    const entries = ctx.split('\n').filter((l) => l.startsWith('exten => 311,1,'));
    assert.deepEqual(entries, ['exten => 311,1,NoOp(Three eleven)']);
    assert.match(ctx, /; 311 is left to what this account already has on that number\./);
    // The others are still passed through on the same account.
    assert.match(block(ctx, '211'), /Goto\(outbound,\$\{EXTEN\},1\)/);
  });

  // ------------------------------------------------------------- 411 611 ---

  test('411 and 611 are answered with the not-in-service recording and go nowhere', () => {
    const ctx = tenantContext(2);
    for (const number of ['411', '611']) {
      const lines = block(ctx, number).split('\n');
      assert.match(lines[0], new RegExp(`^exten => ${number},1,NoOp\\(${number} is not offered`));
      assert.deepEqual(lines.slice(1), [' same => n,Playback(ss-noservice)', ' same => n,Hangup()']);
    }
    assert.doesNotMatch(asterisk.renderOutbound(), /^exten => (411|611),/m);
  });

  test('*411 is still the company directory', () => {
    const ctx = tenantContext(2);
    const directory = block(ctx, '*411');
    assert.match(directory, /^exten => \*411,1,NoOp\(Company directory\)/);
    assert.match(directory, /Directory\(/);
    assert.doesNotMatch(directory, /ss-noservice/);
  });

  test('a queue that has been 411 keeps it', () => {
    const ctx = tenantContext(1);
    assert.doesNotMatch(ctx, /^exten => 411,1,NoOp\(411 is not offered/m);
    assert.match(ctx, /^exten => 411,1,NoOp\(Queue Info/m);
    assert.match(ctx, /^exten => 611,1,NoOp\(611 is not offered/m);
  });

  // ------------------------------------------------------- the whole file ---

  test('every one of them is in the context a handset dials from', () => {
    const conf = asterisk.renderDialplan(2);
    let context = null;
    const placed = new Map();
    for (const line of conf.split('\n')) {
      const header = /^\[([^\]]+)\]/.exec(line);
      if (header) context = header[1];
      const exten = /^exten => ([^,]+),1,/.exec(line);
      if (exten && !placed.has(exten[1])) placed.set(exten[1], context);
    }
    for (const number of ['911', '933', '988', '711', '211', '311', '511', '811', '411', '611', '*411']) {
      assert.equal(placed.get(number), 'tenant-2', `${number} is in ${placed.get(number)}`);
    }
  });

  test('nothing in what is generated trips the check that guards the switch', () => {
    for (const id of [1, 2, 3, 4]) {
      assert.deepEqual(tripwire.shellEscapes(asterisk.renderDialplan(id)), []);
    }
    assert.deepEqual(tripwire.shellEscapes(asterisk.renderOutbound()), []);
  });

  // --------------------------------------------------------------- rating ---

  test('a call to one is not costed as the country its digits begin', () => {
    const deck = rating.wholesaleDeck();
    const add = db.prepare(
      'INSERT INTO rates (deck_id, prefix, description, millicents_per_min, increment_sec) VALUES (?,?,?,?,60)',
    );
    add.run(deck.id, '98', 'Iran', 90000);
    add.run(deck.id, '7', 'Russia', 80000);
    add.run(deck.id, '211', 'South Sudan', 70000);

    for (const dialed of ['988', '711', '211']) {
      const r = rating.rateCall({ deckId: deck.id, dialed, billsec: 120, direction: 'outbound' });
      assert.equal(r.costCents, 0, `${dialed} was costed at ${r.costCents} cents`);
      assert.equal(r.rateId, null);
    }
    // A real call to those places still is.
    const iran = rating.rateCall({ deckId: deck.id, dialed: '+982112345678', billsec: 60, direction: 'outbound' });
    assert.equal(iran.costCents, 90);
  });

  // ------------------------------------------------------- what the doctor says ---

  test('what already sits on one of these numbers is found, with what it costs', () => {
    const found = numbering.serviceNumberHolders();
    const pick = (tenantId, number) => found.filter((h) => h.tenant_id === tenantId && h.number === number);

    // Answered first, so these can no longer be dialled.
    assert.deepEqual(pick(1, '988').map((h) => [h.what, h.cost]), [['an extension', 'shadowed']]);
    assert.deepEqual(pick(1, '711').map((h) => [h.what, h.cost]), [['a ring group', 'shadowed']]);
    // These keep their number, and the service gives way.
    assert.deepEqual(pick(1, '311').map((h) => h.cost), ['displaced']);
    assert.deepEqual(pick(1, '411').map((h) => [h.what, h.cost]), [['a queue', 'displaced']]);
    // The lot across 711 is the one that keeps a service from connecting.
    const lot = pick(4, '711');
    assert.equal(lot.length, 1);
    assert.equal(lot[0].cost, 'unreachable');
    assert.match(lot[0].what, /the park lot "Front \(desk\)" \(700, slots 701-720\)/);
    assert.deepEqual(pick(4, '811').map((h) => h.cost), ['displaced']);
    // And nothing is reported for an account with nothing on them.
    assert.deepEqual(found.filter((h) => h.tenant_id === 2 || h.tenant_id === 3), []);
  });

  test('a cancelled account is not reported: it has no dialplan to be wrong', () => {
    db.prepare("UPDATE tenants SET status = 'cancelled' WHERE id = 4").run();
    try {
      assert.deepEqual(numbering.serviceNumberHolders().filter((h) => h.tenant_id === 4), []);
    } finally {
      db.prepare("UPDATE tenants SET status = 'active' WHERE id = 4").run();
    }
  });

  test('the doctor reports them, and a lot over 988 or 711 as a failure', () => {
    const doctor = fs.readFileSync(path.join(REPO, 'scripts', 'asterisk-doctor.mjs'), 'utf8');
    assert.match(doctor, /serviceNumberHolders\(\)/);
    const at = doctor.indexOf('const holders = serviceNumberHolders();');
    const section = doctor.slice(at, doctor.indexOf('\n}\n', at));
    assert.match(section, /unreachable\.length\) \{[\s\S]*?bad\('Service numbers'/);
    assert.match(section, /shadowed\.length\) \{[\s\S]*?warn\('Service numbers'/);
    assert.match(section, /displaced\.length\) \{[\s\S]*?warn\('Service numbers'/);
    assert.match(section, /ok\('Service numbers'/);
  });

  test('where emergency calling is documented, so is how to test these without tying up the Lifeline', () => {
    const readme = fs.readFileSync(path.join(REPO, 'README.md'), 'utf8');
    const at = readme.indexOf('#### 988, 711 and the other three-digit numbers');
    assert.ok(at > readme.indexOf('### Emergency calling (E911)'), 'the section is not under emergency calling');
    const section = readme.slice(at, readme.indexOf('\n### ', at));
    assert.match(section, /Ask Telnyx to confirm that 988 and 711 are enabled/);
    assert.match(section, /dial \*\*988\*\* once/);
    assert.match(section, /This is a test call/);
    assert.match(section, /DIAL_988_AS/);
    // And where to look when one did not connect.
    assert.match(section, /could\s+not connect 988 from/);
    assert.match(section, /DID NOT CONNECT/);
    // What an account that still has something on 711 or 988 gives up.
    assert.match(section, /\*transferred\* to something on 711 or 988/);
    const example = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
    assert.match(example, /^DIAL_988_AS=988$/m);
    assert.match(example, /^DIAL_711_AS=711$/m);
  });
});

// ------------------------------------------------------------ the numbering ---

describe('a service number cannot be given to anything new', () => {
  let dir;
  let proc;
  let BASE;
  let token;
  let dbPath;

  const api = async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(`${BASE}${p}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  const text = async (p) => {
    const res = await fetch(`${BASE}${p}`, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, body: await res.text() };
  };

  /** Rows on the account, read from the database rather than believed from the API. */
  const count = (sql) =>
    Number(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { db } = await import('./src/db/index.js');
           console.log('@@' + db.prepare(${JSON.stringify(sql)}).get().n);`,
        ],
        { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, encoding: 'utf8', stdio: 'pipe' },
      ).split('@@')[1],
    );

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'service-numbers-api-'));
    dbPath = path.join(dir, 'test.db');

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role)
                     VALUES ('s@x.com','S',?,'super_admin')\`)
           .run(bcrypt.hashSync('test-password-1234', 4));
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com'),
                            (2,1,'Initech','initech','initech.example.com')\`).run();
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,tenant_id)
                     VALUES (50,'jo@acme.example.com','Jo',?,'customer_user',1)\`)
           .run(bcrypt.hashSync('test-password-1234', 4));
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','Reception')").run();
         // What two accounts already had, from before any of these were
         // refused: a ring group on 711 on one, and a parking lot across 711
         // on the other. Neither may be broken by the check.
         db.prepare(\`INSERT INTO ring_groups (id,tenant_id,name,number,members)
                     VALUES (7,1,'Sevens','711','["1001"]')\`).run();
         db.prepare(\`INSERT INTO park_groups (id,tenant_id,name,park_ext,start_slot,slots,timeout)
                     VALUES (9,2,'Old lot','700',701,20,120),
                            (10,2,'Other lot','950',951,9,120)\`).run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        // Not a test about the second factor -- see mfaRequirement() in
        // middleware/auth.js.
        MFA_REQUIRED: 'false',
      },
    });
    BASE = proc.base;

    token = (
      await api('/auth/login', { method: 'POST', body: { email: 's@x.com', password: 'test-password-1234' } })
    ).body.token;
    assert.ok(token, 'could not sign in');
  });

  after(() => {
    proc?.stop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Every door a dialable number can come in by, and what it would be saved as. */
  const DOORS = [
    ['an extension', (number) => api('/extensions?tenantId=1', { method: 'POST', body: { number, display_name: 'Desk' } })],
    ['a ring group', (number) => api('/routing/ring-groups?tenantId=1', { method: 'POST', body: { name: 'Group', number, members: ['1001'] } })],
    ['a queue', (number) => api('/queues?tenantId=1', { method: 'POST', body: { name: 'Queue', number } })],
    ['a menu', (number) => api('/routing/ivrs?tenantId=1', { method: 'POST', body: { name: 'Menu', number, greeting: 'hello', options: [] } })],
    ['a receptionist', (number) => api('/routing/ai-receptionists?tenantId=1', { method: 'POST', body: { name: 'Bot', number, options: [] } })],
    ['a paging group', (number) => api('/routing/paging-groups?tenantId=1', { method: 'POST', body: { name: 'Page', number, members: ['1001'] } })],
    ['a mailbox', (number) => api('/resources?tenantId=1', { method: 'POST', body: { kind: 'mailbox', name: 'Box', number: Number(number) } })],
    ['a virtual line', (number) => api('/resources?tenantId=1', { method: 'POST', body: { kind: 'virtual', name: 'Line', number: Number(number) } })],
    ['a paging adapter', (number) => api('/resources?tenantId=1', { method: 'POST', body: { kind: 'paging', name: 'Horn', number: Number(number) } })],
    ['a fax line', (number) => api('/resources?tenantId=1', { method: 'POST', body: { kind: 'fax_ata', name: 'Fax', number: Number(number) } })],
    ['the line somebody is given with their service', (number) => api('/people/50/service', { method: 'POST', body: { extension: number } })],
    ['a park extension', (number) => api('/routing/park-groups?tenantId=1', { method: 'POST', body: { name: 'Lot', park_ext: number, start_slot: 5001, slots: 3 } })],
  ];

  for (const [what, open] of DOORS) {
    test(`${what} cannot be numbered 211, 311, 411, 511, 611, 711, 811, 911, 933 or 988`, async () => {
      for (const number of RESERVED) {
        const res = await open(number);
        assert.equal(res.status, 422, `${number} as ${what}: ${res.status} ${JSON.stringify(res.body)}`);
        // Says which number, what it is, and what to do.
        assert.match(res.body.error ?? '', new RegExp(`${number}`), `${number} as ${what} does not name the number`);
        assert.match(res.body.error ?? '', /public service/, `${number} as ${what} does not say why`);
        assert.match(res.body.error ?? '', /Pick /, `${number} as ${what} does not say what to do`);
      }
    });
  }

  test('each refusal names the service the number belongs to', async () => {
    const said = async (number) =>
      (await api('/extensions?tenantId=1', { method: 'POST', body: { number, display_name: 'Desk' } })).body.error;
    assert.match(await said('988'), /988 Suicide & Crisis Lifeline/);
    assert.match(await said('711'), /711 Telecommunications Relay Service/);
    assert.match(await said('911'), /911 emergency calling/);
    assert.match(await said('411'), /411 directory assistance/);
    // 9911 is answered as 911, so a desk numbered that could never be dialled.
    assert.match(await said('9911'), /answered as 911/);
  });

  test('and none of those refusals left anything behind', () => {
    const marks = [...RESERVED, '9911'].map((n) => `'${n}'`).join(',');
    assert.equal(count(`SELECT count(*) AS n FROM extensions WHERE tenant_id = 1 AND number IN (${marks})`), 0);
    assert.equal(count(`SELECT count(*) AS n FROM queues WHERE tenant_id = 1 AND number IN (${marks})`), 0);
    assert.equal(count(`SELECT count(*) AS n FROM ivrs WHERE tenant_id = 1 AND number IN (${marks})`), 0);
    // No mailbox either -- but for the one the existing ring group on 711
    // carries under its own number, which is its and was not made by any of
    // the refusals above.
    assert.equal(
      count(`SELECT count(*) AS n FROM voicemail_boxes WHERE tenant_id = 1 AND mailbox IN (${marks}) AND mailbox != '711'`),
      0,
    );
    assert.equal(count(`SELECT count(*) AS n FROM park_groups WHERE park_ext IN (${marks})`), 0);
    // Only the ring group that was already there.
    assert.equal(count(`SELECT count(*) AS n FROM ring_groups WHERE tenant_id = 1 AND number IN (${marks})`), 1);
  });

  test('a parking range that runs across one is refused, and says which number', async () => {
    const res = await api('/routing/park-groups?tenantId=1', {
      method: 'POST',
      body: { name: 'Nines', park_ext: '980', start_slot: 981, slots: 10 },
    });
    assert.equal(res.status, 422, JSON.stringify(res.body));
    // The person typed a start and a count; the number in the way is one
    // they never typed.
    assert.match(res.body.error, /980, and 981-990/);
    assert.match(res.body.error, /include 988/);
    assert.match(res.body.error, /988 Suicide & Crisis Lifeline/);

    // A range clear of them all is still accepted.
    const fine = await api('/routing/park-groups?tenantId=1', {
      method: 'POST',
      body: { name: 'Clear', park_ext: '960', start_slot: 961, slots: 10 },
    });
    assert.equal(fine.status, 201, JSON.stringify(fine.body));
  });

  test('renumbering something onto one is refused too', async () => {
    const made = await api('/routing/ring-groups?tenantId=1', {
      method: 'POST',
      body: { name: 'Sales', number: '620', members: ['1001'] },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const moved = await api(`/routing/ring-groups/${made.body.data.id}`, { method: 'PATCH', body: { number: '988' } });
    assert.equal(moved.status, 422, JSON.stringify(moved.body));
    assert.match(moved.body.error, /988 Suicide & Crisis Lifeline/);

    const queue = await api('/queues?tenantId=1', { method: 'POST', body: { name: 'Support', number: '630' } });
    assert.equal(queue.status, 201, JSON.stringify(queue.body));
    const queueMoved = await api(`/queues/${queue.body.data.id}`, { method: 'PATCH', body: { number: '711' } });
    assert.equal(queueMoved.status, 422, JSON.stringify(queueMoved.body));
  });

  test('an ordinary number next door is still accepted', async () => {
    for (const number of ['987', '989', '710', '712', '9110']) {
      const res = await api('/extensions?tenantId=1', { method: 'POST', body: { number, display_name: `Desk ${number}` } });
      assert.equal(res.status, 201, `${number}: ${JSON.stringify(res.body)}`);
    }
  });

  test('the suggested next number is never one of them', async () => {
    // 987 and 989 were just taken, so the first free number from 987 would
    // be 988 if nothing stepped over it.
    const res = await api('/resources/next-number?tenantId=1&from=987');
    assert.equal(res.status, 200);
    assert.equal(res.body.data.number, '990');
    const nine = await api('/resources/next-number?tenantId=1&from=911');
    assert.equal(nine.body.data.number, '912');
  });

  // ------------------------------------------------- what was already there ---

  test('a ring group that was already 711 can still be edited, and keeps its number', async () => {
    const res = await api('/routing/ring-groups/7', { method: 'PATCH', body: { name: 'Sevens (front)', number: '711' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.number, '711');
    assert.equal(res.body.data.name, 'Sevens (front)');
  });

  test('and can be moved off it', async () => {
    const res = await api('/routing/ring-groups/7', { method: 'PATCH', body: { number: '717' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    // But not back.
    const back = await api('/routing/ring-groups/7', { method: 'PATCH', body: { number: '711' } });
    assert.equal(back.status, 422, JSON.stringify(back.body));
  });

  test('a parking lot already across 711 can still be edited', async () => {
    // Every edit of a lot restates its range, so this is the one place an
    // existing row is checked without its numbers having changed.
    const res = await api('/routing/park-groups/9', { method: 'PATCH', body: { name: 'Old lot, renamed', timeout: 200 } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.timeout, 200);
    assert.equal(res.body.data.start_slot, 701);
  });

  test('but cannot grow onto another one, and can be moved clear', async () => {
    // 701-720 holds 711 already; a range that runs on to 811 would take a
    // number it does not have.
    const grown = await api('/routing/park-groups/9', { method: 'PATCH', body: { start_slot: 712, slots: 100 } });
    assert.equal(grown.status, 422, JSON.stringify(grown.body));
    assert.match(grown.body.error, /include 811/);

    const moved = await api('/routing/park-groups/9', { method: 'PATCH', body: { park_ext: '720', start_slot: 721, slots: 20 } });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));

    // And with the lot out of the way, the relay is connected again.
    const plan = await text('/system/config/dialplan?tenantId=2');
    assert.equal(plan.status, 200);
    assert.match(plan.body, /^exten => 711,1,NoOp\(711 Telecommunications Relay Service/m);
    assert.doesNotMatch(plan.body, /is NOT connected on this account/);
  });

  test('a lot can be edited at all: its own numbers are not counted against it', async () => {
    // The edit used to be refused with "720 is where calls are parked" -- by
    // the lot being edited -- because the row to leave out of the check was
    // handed on under the wrong name and arrived as nothing.
    const res = await api('/routing/park-groups/9', { method: 'PATCH', body: { name: 'Front' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    // Another lot's numbers still are.
    const clash = await api('/routing/park-groups/9', { method: 'PATCH', body: { start_slot: 941, slots: 12 } });
    assert.equal(clash.status, 409, JSON.stringify(clash.body));
  });
});
