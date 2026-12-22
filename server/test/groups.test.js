import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * Pickup, park and paging groups.
 *
 * Three things an office asks for by name, and each fails differently when it
 * is wrong:
 *
 *   pickup  -- *8 does nothing, and there is no way to tell from the handset
 *              whether the group is missing, the member list is wrong, or the
 *              endpoint is only half in the group.
 *   park    -- a call is transferred into a slot and nobody can get it back,
 *              or worse, an extension shadows the slot and somebody's desk
 *              phone answers instead.
 *   paging  -- the phones ring instead of answering, which looks like a
 *              handset problem and is usually the header.
 *
 * So the assertions here are about the generated configuration rather than the
 * rows: what Asterisk is actually told is the only thing that decides any of
 * the above.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
let token;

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

describe('pickup, park and paging groups', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'groups-'));
    const dbPath = path.join(dir, 'test.db');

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

         for (const [id, number, name] of [[11,'1001','Reception'],[12,'1002','Sales'],[13,'1003','Warehouse']]) {
           db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (?,1,?,?)")
             .run(id, number, name);
           db.prepare(\`INSERT INTO devices (tenant_id,extension_id,sip_username,sip_password,label,kind,
                                            codecs,transport,max_contacts,status)
                       VALUES (1,?,?,'x','desk','sip','ulaw','transport-udp',1,'active')\`)
             .run(id, 'acme-' + number);
         }`,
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
        // Not a test about the second factor. Enrolment is required platform-wide
        // by default now, and it would hold every sign-in below at the enrol
        // step -- see mfaRequirement() in middleware/auth.js.
        MFA_REQUIRED: 'false',
      },
    });
    BASE = proc.base;

    token = (
      await api('/auth/login', { method: 'POST', body: { email: 's@x.com', password: 'test-password-1234' } })
    ).body.token;
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // ------------------------------------------------------------- pickup ---

  test('a pickup group puts its members in both halves of the group', async () => {
    const made = await api('/routing/pickup-groups?tenantId=1', {
      method: 'POST',
      body: { name: 'Front office', members: ['1001', '1002'] },
    });
    assert.equal(made.status, 201);

    const conf = await text('/system/config/pjsip?tenantId=1');
    assert.equal(conf.status, 200);

    // Both halves, on both members. Call group is who may answer this phone,
    // pickup group is what it may answer -- setting one without the other
    // gives a group that reads as configured and does nothing.
    const group = `t1-pickup-${made.body.data.id}`;
    for (const number of ['1001', '1002']) {
      const block = conf.body.split(`[acme-${number}]`)[1] ?? '';
      assert.match(block, new RegExp(`named_call_group=${group}`), `${number} is missing its call group`);
      assert.match(block, new RegExp(`named_pickup_group=${group}`), `${number} is missing its pickup group`);
    }

    // And not on the one that is not a member.
    const outsider = conf.body.split('[acme-1003]')[1] ?? '';
    assert.doesNotMatch(outsider, /named_pickup_group/, 'a non-member was put in the pickup group');
  });

  test('the group name carries the tenant', async () => {
    // Named groups are a switch-wide namespace in PJSIP. Two accounts that
    // both called a group "sales" would be answering each other's ringing
    // phones -- a stranger hears a live call and nothing records that it
    // happened.
    const conf = await text('/system/config/pjsip?tenantId=1');
    assert.match(conf.body, /named_pickup_group=t1-pickup-\d+/);
  });

  test('*8 and directed pickup are both in the dialplan', async () => {
    const plan = await text('/system/config/dialplan?tenantId=1');
    assert.match(plan.body, /exten => \*8,1/, 'group pickup was not rendered');
    assert.match(plan.body, /same => n,Pickup\(\)/);

    // Directed pickup keys on the endpoint, not the extension: Pickup()
    // matches the *dialled* number, so a call arriving on a DID that lands on
    // a line is invisible to it -- and that is how most calls arrive.
    assert.match(plan.body, /exten => \*\*1001,1/, 'directed pickup was not rendered');
    assert.match(plan.body, /PickupChan\(PJSIP\/acme-1001,p\)/, 'directed pickup must match on channel prefix');
  });

  // --------------------------------------------------------------- park ---

  test('an account is given a park orbit without being asked', () => {
    // Parking that has to be created before it exists is parking most
    // accounts never get. Every account starts with one, on the range this
    // industry has used for thirty years -- so an installer who transfers a
    // call to 70 out of habit finds that it works.
    const lots = JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { db } = await import('./src/db/index.js');
           console.log(JSON.stringify(db.prepare('SELECT * FROM park_groups WHERE tenant_id=1').all()));`,
        ],
        { cwd: ROOT, env: { ...process.env, DB_PATH: path.join(dir, 'test.db') }, encoding: 'utf8' },
      ),
    );
    assert.equal(lots.length, 1, 'the account should have been given exactly one orbit');
    assert.equal(lots[0].park_ext, '70');
    assert.equal(lots[0].start_slot, 71);
    assert.equal(lots[0].slots, 8);
  });

  test('a park group takes its whole block out of the numbering space', async () => {
    const made = await api('/routing/park-groups?tenantId=1', {
      method: 'POST',
      body: { name: 'Second lot', park_ext: '90', start_slot: 91, slots: 5, timeout: 90 },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));

    // A slot is not a number anybody else may have. An extension created on
    // one saves cleanly against every other check and then shadows the slot: a
    // call parked in 93 is collected by whoever dials 93, which is now
    // somebody's desk phone.
    const clash = await api('/extensions?tenantId=1', {
      method: 'POST',
      body: { number: '93', display_name: 'Someone' },
    });
    assert.equal(clash.status, 409);
    assert.match(clash.body.error ?? '', /parking slot/i);

    // And the park extension itself.
    const onPark = await api('/extensions?tenantId=1', {
      method: 'POST',
      body: { number: '90', display_name: 'Someone else' },
    });
    assert.equal(onPark.status, 409);
  });

  test('a lot cannot park inside its own slots', async () => {
    // The park extension and a slot being the same number leaves the lot one
    // slot short, silently, and which of the two answers is undefined.
    const bad = await api('/routing/park-groups?tenantId=1', {
      method: 'POST',
      body: { name: 'Overlapping', park_ext: '82', start_slot: 80, slots: 5 },
    });
    assert.equal(bad.status, 409);
    assert.match(bad.body.error ?? '', /inside this lot/i);
  });

  test('a lot no dialplan pattern could match', async () => {
    // 011 is the international prefix, and every tenant context carries
    // `_011.`. res_parking asks the running dialplan whether anything already
    // answers a slot before it registers one, and a pattern counts -- so the
    // lot is refused, and because the lots are built in one pass that refusal
    // takes every other account's parking with it. Caught on the way in,
    // where there is somebody to tell.
    const bad = await api('/routing/park-groups?tenantId=1', {
      method: 'POST',
      body: { name: 'International', park_ext: '0110', start_slot: 1111, slots: 2 },
    });
    assert.equal(bad.status, 409);
    assert.match(bad.body.error ?? '', /011/);
  });

  test('the lot is written to res_parking with the tenant in its name', async () => {
    const conf = await text('/system/config/parking');
    assert.equal(conf.status, 200);
    assert.match(conf.body, /\[t1-park-\d+\]/);
    // Not `type=parking_lot`. This line asserted it for months, which is how
    // the fault lasted: res_parking has no `type` option, and one it does not
    // have makes it refuse the whole file and fail to load -- taking parking
    // off every account on the switch. See park-orbit.test.js, which now
    // checks every option against what res_parking actually accepts.
    assert.doesNotMatch(conf.body, /^type\s*=/m);
    assert.match(conf.body, /parkext=90/);
    assert.match(conf.body, /parkpos=91-95/);
    assert.match(conf.body, /parkingtime=90/);
    // Back to whoever parked it -- but through a context of ours, not
    // Asterisk's. comebacktoorigin=yes hands the return to res_parking, whose
    // `park-dial` extension is one priority: the parker is dialled, and if
    // they do not answer the caller is hung up on in silence. Off, the same
    // ring-back happens in a context that also has somewhere to send a caller
    // nobody claimed. See park-orbit.test.js.
    assert.doesNotMatch(conf.body, /comebacktoorigin=yes/);
    assert.match(conf.body, /comebackcontext=t1-park-\d+-timeout/);
  });

  test('every slot is watchable, or no phone can show what is parked', async () => {
    // res_parking defaults parkinghints to no, and with it off there is no
    // hint for a slot at all: a phone subscribing to 71 is told there is no
    // such extension, the key stays dark whatever is parked in it, and
    // nothing on either side reports a fault. Parking still works, which is
    // what makes it hard to find.
    const conf = await text('/system/config/parking');
    assert.match(conf.body, /parkinghints=yes/);
    // And the lot owns its own park extension, so a call parked from one
    // account cannot land in another account's slots.
    assert.match(conf.body, /parkext_exclusive=yes/);
    assert.doesNotMatch(conf.body, /parkext_exclusive=no/);
  });

  test('the dialplan leaves the park extension alone', async () => {
    // This is the correction, and it reads backwards until you know why.
    // res_parking registers the park extension and every slot into the
    // account's own context itself. It refuses to build a lot whose
    // extensions somebody else already owns -- and an entry in extensions.conf
    // is owned by pbx_config -- and one refusal aborts the whole pass and
    // removes the extensions of every lot already built on the switch.
    //
    // So writing them here does not duplicate parking. It disables it, for
    // every account, quietly.
    const plan = await text('/system/config/dialplan?tenantId=1');
    assert.doesNotMatch(plan.body, /exten => 70,1/);
    assert.doesNotMatch(plan.body, /Park\(\)/);
    assert.doesNotMatch(plan.body, /ParkedCall\(/);
    // What the dialplan does carry: a note saying where the numbers went, so
    // somebody reading it to find out what 71 does is not left guessing.
    assert.match(plan.body, /dial 70 to park, 71-78 to collect/);
  });

  test('a lot\'s hold music is a class name, and never one that stops res_parking.conf being written', async () => {
    // One file for every lot on the switch. The tripwire refuses all of it for
    // a line that reads like a program, and MONITOR_EXEC needs no parenthesis
    // to read like one -- see config-injection.test.js.
    for (const music_class of ['System (hold)', 'Monitor_Exec']) {
      const refused = await api('/routing/park-groups?tenantId=1', {
        method: 'POST',
        body: { name: 'Music lot', park_ext: '45', start_slot: 4501, slots: 2, music_class },
      });
      assert.equal(refused.status, 422, `${music_class}: ${JSON.stringify(refused.body)}`);
      assert.match(refused.body.error ?? '', /not a hold-music name/);
    }
    const made = await api('/routing/park-groups?tenantId=1', {
      method: 'POST',
      body: { name: 'Music lot', park_ext: '45', start_slot: 4501, slots: 2, music_class: 'jazz' },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const changed = await api(`/routing/park-groups/${made.body.data.id}?tenantId=1`, {
      method: 'PATCH',
      body: { music_class: 'monitor_exec' },
    });
    assert.equal(changed.status, 422, JSON.stringify(changed.body));

    const conf = await text('/system/config/parking');
    const lot = conf.body.split(`[t1-park-${made.body.data.id}]`)[1] ?? '';
    assert.match(lot, /^parkedmusicclass=jazz$/m);
  });

  // ------------------------------------------------------------- paging ---

  test('a page is one call per phone, and no conference', async () => {
    // A page is one-way: the phones only listen. So each phone gets its own
    // call, started from the pager's leg, and listens to the pager's channel
    // directly. Page() bridged every answered phone into one ConfBridge with
    // the pager -- machinery that mixed nothing, since only one side speaks.
    const made = await api('/routing/paging-groups?tenantId=1', {
      method: 'POST',
      body: { name: 'All phones', number: '600', members: ['1001', '1002'] },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));

    const plan = await text('/system/config/dialplan?tenantId=1');
    const at = plan.body.indexOf('exten => 600,1,NoOp(Paging All phones)');
    assert.ok(at >= 0);
    const page = plan.body.slice(at, plan.body.indexOf('\n\n', at));
    assert.doesNotMatch(plan.body, /\bPage\(/, 'no Page(), which is a conference');
    assert.doesNotMatch(plan.body, /ConfBridge\(/);

    // One call per phone, skipping the pager's own: skip-busy is on by
    // default, and the group id travels so each call's record finds its group.
    const gid = made.body.data.id;
    for (const d of ['acme-1001', 'acme-1002']) {
      assert.match(
        page,
        new RegExp(`GosubIf\\(\\$\\["\\$\\{CHANNEL\\(endpoint\\)\\}" != "${d}"\\]\\?page-call-1,s,1\\(PJSIP/${d},${gid},1\\)\\)`),
        `no call started for ${d}`,
      );
    }
    // Then the pager holds the line while it speaks, with the tone by default.
    assert.match(page, /Gosub\(page-wait-1,s,1\(1\)\)/);

    const ctx = (name) => plan.body.slice(plan.body.indexOf(`[${name}]`), plan.body.indexOf('\n[', plan.body.indexOf(`[${name}]`) + 1));
    // Each phone's call: asynchronous, so all ring at once; the auto-answer
    // headers on the phone's own leg; the page it belongs to handed over.
    const call = ctx('page-call-1');
    assert.match(call, /Originate\(\$\{ARG1\},exten,page-listen-1,s,1,20,ab\(page-headers-1\^s\^1\)v\(PAGER=\$\{PAGER\}\^PAGEID=\$\{PAGEID\}\^PAGEGROUP=\$\{ARG2\}\)\)/);
    // A phone that is not registered is not dialled; a busy one is skipped
    // when the group says so -- anchored, because the idle state NOT_INUSE
    // contains INUSE.
    assert.match(call, /"UNAVAILABLE"\]\?Return\(\)/);
    assert.match(call, /REGEX\("\^\(INUSE\|BUSY\|RINGING\|RINGINUSE\|ONHOLD\)\$"/);

    // Answered, the phone listens to the pager's channel and to nothing
    // else, one-way: u the pager by unique id, E end with it, o only what the
    // pager says, q silently -- and no w, so nothing the phone sends goes
    // anywhere.
    const listen = ctx('page-listen-1');
    assert.match(listen, /^ same => n,ChanSpy\(\$\{PAGEID\},quEo\)$/m);
    assert.doesNotMatch(listen, /ChanSpy\([^)]*w/);
  });

  test('the auto-answer headers go on the paged handset, in a form the switch still has', async () => {
    // Three faults in two lines, and all three were invisible from the portal.
    //
    // SIPAddHeader belongs to chan_sip, gone since Asterisk 21: on 21 and 22
    // the page answered the caller and then died on "No application".
    // PJSIP_HEADER, its replacement, applies to the channel it is set on --
    // the caller's, where no handset reads it -- unless it runs on each
    // outgoing leg via the pre-dial handler. And the semicolon before
    // answer-after was unescaped, so the config parser read it as a comment
    // and dropped the only part of Call-Info that means anything.
    const plan = await text('/system/config/dialplan?tenantId=1');
    assert.doesNotMatch(plan.body, /SIPAddHeader/, 'chan_sip is gone from Asterisk 21 on');

    const headers = plan.body.slice(plan.body.indexOf('[page-headers-1]'));
    assert.ok(headers.startsWith('[page-headers-1]'), 'the handler context should exist');
    assert.match(headers, /^exten => s,1,Set\(PJSIP_HEADER\(add,Alert-Info\)=Ring Answer\)$/m);
    assert.match(headers, /^ same => n,Set\(PJSIP_HEADER\(add,Call-Info\)=<sip:broadworks\.net>\\;answer-after=0\)$/m);
    assert.match(headers, /^ same => n,Return\(\)$/m);
  });

  test('every paged leg leaves an audio record, marked as a page', async () => {
    // A silent page used to be diagnosable only at the switch console during
    // the page. Now each paged leg pushes the same quality handler every
    // called phone gets, with its direction set to "page" -- on this channel
    // alone, so the pager's own inherited direction is left as it was -- and
    // the group it belonged to travels with it, so the record can be read
    // back from the group's dialog.
    const plan = await text('/system/config/dialplan?tenantId=1');
    const ctx = (name) => plan.body.slice(plan.body.indexOf(`[${name}]`), plan.body.indexOf('\n[', plan.body.indexOf(`[${name}]`) + 1));
    const headers = ctx('page-headers-1');
    assert.match(headers, /^ same => n,Set\(CALL_DIRECTION=page\)$/m, 'the leg is marked as a page');
    assert.doesNotMatch(headers, /Set\(__CALL_DIRECTION=page\)/, 'inherited, it would rewrite the pager');
    assert.match(headers, /^ same => n,Set\(CHANNEL\(hangup_handler_push\)=qos-1,s,1\)$/m, 'the quality handler is pushed');
    // Every leg is recorded, answered or not: the headers context runs
    // before each phone's call goes out.
    // The record carries where the audio went and where the SIP came from.
    const qos = ctx('qos-1');
    assert.match(qos, /QGroup: \$\{PAGEGROUP\}/);
    // Each phone is its own call now, so the page ties them together.
    assert.match(qos, /QLinked: \$\{IF\(\$\["\$\{PAGEID\}" = ""\]\?\$\{LINKEDID\}:\$\{PAGEID\}\)\}/);
    assert.match(qos, /QDest: \$\{CHANNEL\(rtp,dest,audio\)\}/);
    assert.match(qos, /QRemote: \$\{CHANNEL\(pjsip,remote_addr\)\}/);
    assert.match(qos, /QSecure: \$\{CHANNEL\(rtp,secure,audio\)\}/);
  });

  test('either end hanging up ends the page', async () => {
    // The pager hanging up: every phone's call is listening with E, so each
    // ends when the pager's channel does. A phone answering after the pager
    // has gone hangs up at once rather than listening for a channel that
    // will never come back.
    //
    // The phones hanging up: each answered phone joins a group for the page
    // and pushes a hangup handler, and the last one out soft-hangs the pager.
    // Joined on answer, not on dialling, so a phone that rings and never
    // answers cannot hold the page open after everybody who did has gone.
    const plan = await text('/system/config/dialplan?tenantId=1');
    const at = plan.body.indexOf('exten => 600,1,NoOp(Paging');
    const page = plan.body.slice(at, plan.body.indexOf('\n\n', at));
    assert.match(page, /^ same => n,Set\(PAGER=\$\{CHANNEL\}\)\n same => n,Set\(PAGEID=\$\{UNIQUEID\}\)$/m);

    const ctx = (name) => plan.body.slice(plan.body.indexOf(`[${name}]`), plan.body.indexOf('\n[', plan.body.indexOf(`[${name}]`) + 1));
    const listen = ctx('page-listen-1');
    assert.match(listen, /^exten => s,1,ExecIf\(\$\[!\$\{CHANNEL_EXISTS\(\$\{PAGEID\}\)\}\]\?Hangup\(\)\)$/m);
    assert.match(listen, /Set\(GROUP\(page\)=\$\{PAGEID\}\)\n same => n,Set\(CHANNEL\(hangup_handler_push\)=page-over-1,s,1\)\n same => n,ChanSpy\(/);
    // Not in the headers context any more, which every dialled leg runs.
    assert.doesNotMatch(ctx('page-headers-1'), /GROUP\(page\)|page-over-1/);

    // The handler: the count still includes the leg it runs on, so one means
    // nobody else is left; and the pager may already be gone, which is the
    // other direction arriving here, so it is checked for rather than hung
    // up blind.
    const over = ctx('page-over-1');
    assert.match(over, /^exten => s,1,NoOp\([^\n]*GROUP_COUNT\(\$\{PAGEID\}@page\)[^\n]*\)$/m);
    assert.match(over, /^ same => n,ExecIf\(\$\[\$\{GROUP_COUNT\(\$\{PAGEID\}@page\)\} <= 1 & \$\{CHANNEL_EXISTS\(\$\{PAGER\}\)\}\]\?SoftHangup\(\$\{PAGER\}\)\)$/m);

    // The pager's side: waits for the first phone to answer, tone, then
    // holds the line; nobody within fifteen seconds is the error tone, not
    // the pager talking to an empty building.
    const wait = ctx('page-wait-1');
    assert.match(wait, /GotoIf\(\$\[\$\{GROUP_COUNT\(\$\{PAGEID\}@page\)\} > 0\]\?open\)/);
    assert.match(wait, /\(open\),ExecIf\(\$\[\$\{ARG1\}\]\?Playback\(beep\)\)/);
    assert.match(wait, /\(nobody\)[\s\S]*Playback\(beeperr\)/);

    // Rendered whether or not the account has a paging group: an overhead
    // adapter is an extension, not a group, and Gosub into a context that
    // does not exist fails at the moment somebody presses the page key.
    const other = await text('/system/config/dialplan?tenantId=2');
    assert.match(other.body, /\[page-headers-2\]/);
  });

  test('a paging group takes a number nothing else can have', async () => {
    const clash = await api('/extensions?tenantId=1', {
      method: 'POST',
      body: { number: '600', display_name: 'Clash' },
    });
    assert.equal(clash.status, 409);
    assert.match(clash.body.error ?? '', /paging group/i);
  });

  test('an empty paging group says so rather than answering silently', async () => {
    const made = await api('/routing/paging-groups?tenantId=1', {
      method: 'POST',
      body: { name: 'Nobody', number: '601', members: [] },
    });
    assert.equal(made.status, 201);

    const plan = await text('/system/config/dialplan?tenantId=1');
    const block = plan.body.split('exten => 601,1')[1]?.split('exten =>')[0] ?? '';
    assert.match(block, /has no members/);
    assert.doesNotMatch(block, /page-call-|Originate\(/, 'an empty group must not start any calls');
  });

  // --------------------------------------------------------- validation ---

  test('a member who is not an extension is refused', async () => {
    const bad = await api('/routing/pickup-groups?tenantId=1', {
      method: 'POST',
      body: { name: 'Typo', members: ['1001', '9999'] },
    });
    assert.equal(bad.status, 422);
    assert.match(bad.body.error ?? '', /9999 is not an extension/);
  });

  test('deleting a numberless group does not try to release numbers', async () => {
    // releaseNumbers is keyed by destination type, and a pickup group is not
    // one -- asking would bind an undefined into the statement and fail the
    // delete with a database error.
    const made = await api('/routing/pickup-groups?tenantId=1', {
      method: 'POST',
      body: { name: 'Temporary', members: ['1003'] },
    });
    const gone = await api(`/routing/pickup-groups/${made.body.data.id}`, { method: 'DELETE' });
    assert.equal(gone.status, 200);
    assert.equal(gone.body.numbers_released, 0);
  });

  /**
   * A number on the thing that answers it.
   *
   * Pointing a DID at a menu lived only on the Phone numbers page, so nothing
   * on the routing side ever said whether a menu could be reached from outside
   * at all -- and a ring group answering the main line looked exactly like one
   * only staff can dial. The list now carries the numbers pointing at each row
   * and the type a DID would use to name it.
   */
  describe('the numbers that ring a routing target', () => {
    let groupId;
    let otherGroupId;
    let menuId;
    let didId;
    let secondDidId;

    before(async () => {
      const group = async (name, number) => {
        const made = await api('/routing/ring-groups?tenantId=1', {
          method: 'POST',
          body: { name, number, members: ['1001'] },
        });
        assert.equal(made.status, 201, JSON.stringify(made.body));
        return made.body.data.id;
      };
      // Two, so "the numbers landed on the right row" is a claim that can fail.
      otherGroupId = await group('Warehouse', '615');
      groupId = await group('Reception', '610');

      const menu = await api('/routing/ivrs?tenantId=1', {
        method: 'POST',
        body: { name: 'Main menu', number: '620', greeting: 'hello', options: [] },
      });
      assert.equal(menu.status, 201, JSON.stringify(menu.body));
      menuId = menu.body.data.id;

      /*
       * Push the number ids clear of the routing ids before the real fixtures.
       *
       * Both are autoincrement and both started at 1, so DID 2 and ring group
       * 2 were the same integer -- and a lookup keyed on the wrong one of them
       * landed on the right row anyway. Two mutations that should have failed
       * this file passed because of it. Ids that cannot coincide is the only
       * way the assertions below mean what they say.
       */
      const buy = async (e164) => {
        const did = await api('/dids', {
          method: 'POST',
          body: { e164, reseller_id: 1, tenant_id: 1 },
        });
        assert.equal(did.status, 201, JSON.stringify(did.body));
        return did.body.data.id;
      };
      const point = async (id, type, dest) => {
        const res = await api(`/dids/${id}`, {
          method: 'PATCH',
          body: { destination_type: type, destination_id: dest },
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
      };

      for (let i = 0; i < 6; i += 1) await buy(`+1303555${8000 + i}`);

      didId = await buy('+13035559001');
      await point(didId, 'ring_group', groupId);

      // A second number on the *same* group. Two numbers landing on one target
      // is ordinary -- a main line and the one on last year's van -- and it is
      // the only case that exercises accumulating them, which a lookup keyed
      // on the wrong column gets wrong while looking right for one.
      secondDidId = await buy('+13035559003');
      await point(secondDidId, 'ring_group', groupId);

      // A second number on a *different kind*, so a lookup that ignored the
      // destination type would hand this one to the ring group as well.
      const menuDid = await buy('+13035559002');
      await point(menuDid, 'ivr', menuId);

      // The fixture only tests what it claims if these differ: with the row id
      // and the number's id equal, a lookup keyed on the wrong one of them
      // still lands on the right row and every assertion below passes.
      const numberIds = [didId, secondDidId];
      const rowIds = [groupId, otherGroupId, menuId];
      for (const n of numberIds) {
        assert.ok(
          !rowIds.includes(n),
          `number id ${n} is also a routing row id -- the assertions below cannot fail`,
        );
      }
    });

    test('the list says what an inbound number would call this kind', async () => {
      // Read by the screen rather than kept as a second copy there. Two lists
      // of which tabs can own a number is two places to forget one.
      const res = await api('/routing/ring-groups?tenantId=1');
      assert.equal(res.body.did_type, 'ring_group');
    });

    test('and carries the numbers pointing at each row', async () => {
      const res = await api('/routing/ring-groups?tenantId=1');
      const mine = res.body.data.find((r) => r.id === groupId);
      assert.deepEqual(
        mine.numbers.map((n) => n.e164).sort(),
        ['+13035559001', '+13035559003'],
      );

      // Not smeared across the rest of the list, which is what a lookup keyed
      // on the wrong column would do and would look correct on a page of one.
      for (const other of res.body.data.filter((r) => r.id !== groupId)) {
        assert.deepEqual(other.numbers, [], `${other.name} was given somebody else's number`);
      }
    });

    test('a number on another kind of target is not counted here', async () => {
      // The menu's number is a DID on this account pointed at something with
      // its own id. A lookup that filtered on the tenant and forgot the type
      // would hand it to whichever ring group shared that id.
      const groups = await api('/routing/ring-groups?tenantId=1');
      const everywhere = groups.body.data.flatMap((r) => r.numbers.map((n) => n.e164));
      assert.ok(
        !everywhere.includes('+13035559002'),
        'the menu\'s number was reported against a ring group',
      );

      const menus = await api('/routing/ivrs?tenantId=1');
      const menu = menus.body.data.find((r) => r.id === menuId);
      assert.deepEqual(menu.numbers.map((n) => n.e164), ['+13035559002']);
    });

    test('another account\'s number never appears on this one\'s routing', async () => {
      // The id spaces are separate, so tenant 2 holding a number pointed at
      // *its own* ring group 1 is not exotic -- it is what happens on the
      // second account anybody sets up. A lookup that filtered on the type and
      // forgot the tenant would put that number on this account's screen.
      const other = await api('/routing/ring-groups?tenantId=2', {
        method: 'POST',
        body: { name: 'Theirs', number: '610', members: [] },
      });
      assert.equal(other.status, 201, JSON.stringify(other.body));
      const theirDid = await api('/dids', {
        method: 'POST',
        body: { e164: '+13035559100', reseller_id: 1, tenant_id: 2 },
      });
      assert.equal(theirDid.status, 201, JSON.stringify(theirDid.body));
      await api(`/dids/${theirDid.body.data.id}`, {
        method: 'PATCH',
        body: { destination_type: 'ring_group', destination_id: other.body.data.id },
      });

      const mine = await api('/routing/ring-groups?tenantId=1');
      const seen = mine.body.data.flatMap((r) => r.numbers.map((n) => n.e164));
      assert.ok(!seen.includes('+13035559100'), "another account's number is on this account's screen");
    });

    test('a number given to another account stops ringing this one', async () => {
      /*
       * The rule used to live in a form. The Phone numbers screen cleared the
       * destination as a side effect of its own picker, so taking that picker
       * off the screen -- which is where it belongs, on the thing that answers
       * -- took the rule with it.
       *
       * It matters because ids are global: a number handed to Initech while
       * still pointing at Acme's ring group renders a Goto into a context the
       * new owner does not have. The number is theirs, it is in their list,
       * and it rings nothing.
       */
      const bought = await api('/dids', {
        method: 'POST',
        body: { e164: '+13035559200', reseller_id: 1, tenant_id: 1 },
      });
      assert.equal(bought.status, 201, JSON.stringify(bought.body));
      const didOnGroup = bought.body.data.id;
      await api(`/dids/${didOnGroup}`, {
        method: 'PATCH',
        body: { destination_type: 'ring_group', destination_id: groupId },
      });

      const moved = await api(`/dids/${didOnGroup}`, { method: 'PATCH', body: { tenant_id: 2 } });
      assert.equal(moved.status, 200, JSON.stringify(moved.body));
      assert.equal(moved.body.data.destination_type, 'unrouted');
      assert.equal(moved.body.data.destination_id, null);

      // And it is off the old account's routing screen.
      const mine = await api('/routing/ring-groups?tenantId=1');
      const seen = mine.body.data.flatMap((r) => r.numbers.map((n) => n.e164));
      assert.ok(!seen.includes('+13035559200'), 'a number that left still shows on the old account');
    });

    test('a destination sent with the move is honoured rather than cleared', async () => {
      // The clear is a default, not a veto: an API caller that moves a number
      // and says where it should ring on the new account in the same request
      // means it, and has been checked against the new owner.
      const other = await api('/routing/ring-groups?tenantId=2', {
        method: 'POST',
        body: { name: 'Theirs too', number: '612', members: [] },
      });
      assert.equal(other.status, 201, JSON.stringify(other.body));
      const bought = await api('/dids', {
        method: 'POST',
        body: { e164: '+13035559201', reseller_id: 1, tenant_id: 1 },
      });
      const res = await api(`/dids/${bought.body.data.id}`, {
        method: 'PATCH',
        body: { tenant_id: 2, destination_type: 'ring_group', destination_id: other.body.data.id },
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.data.destination_type, 'ring_group');
      assert.equal(res.body.data.destination_id, other.body.data.id);
    });

    test('a kind no number can reach says so rather than pretending', async () => {
      // A pickup group has no number of its own; offering to assign one would
      // be offering something the dialplan cannot render.
      const res = await api('/routing/pickup-groups?tenantId=1');
      assert.equal(res.body.did_type, null);
    });

    test('taking the number off leaves the group reachable only from inside', async () => {
      const before = await api('/routing/ring-groups?tenantId=1');
      const [num] = before.body.data.find((r) => r.id === groupId).numbers;
      assert.equal(num.id, didId);

      const freed = await api(`/dids/${num.id}`, {
        method: 'PATCH',
        body: { destination_type: 'unrouted', destination_id: null },
      });
      assert.equal(freed.status, 200);

      // Only the one taken off. Detaching a number must not quietly release
      // the others pointing at the same group.
      const after = await api('/routing/ring-groups?tenantId=1');
      assert.deepEqual(
        after.body.data.find((r) => r.id === groupId).numbers.map((n) => n.e164),
        ['+13035559003'],
      );

      // And it is back in the bank rather than gone -- the account still pays
      // for it either way, and it is usually about to go on something else.
      const spare = await api('/dids?tenantId=1&unrouted=true');
      assert.ok(spare.body.data.some((d) => d.e164 === '+13035559001'));
    });

    test('queues answer the same shape, from their own router', async () => {
      // Queues moved off /routing and this page followed them there. The shape
      // has to match or the screen needs a special case for one tab.
      const res = await api('/queues?tenantId=1');
      assert.equal(res.status, 200);
      assert.equal(res.body.did_type, 'queue');
      for (const q of res.body.data) assert.ok(Array.isArray(q.numbers));
    });

    test('/routing/queues is not a thing, which is why the page asks /queues', async () => {
      // Pinned because the page quietly asked this for months and rendered the
      // 404 as "Nothing configured yet" -- indistinguishable from an account
      // with no queues.
      const res = await api('/routing/queues?tenantId=1');
      assert.equal(res.status, 404);
    });
  });
});