import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * What a ring group owns: the mailbox numbered like it, and the record of
 * every call that reached it.
 *
 * The rule under test is that every greeting a group plays is a recording in
 * the mailbox that holds the group's number -- so it can be re-recorded from
 * any handset through the ordinary voicemail menu -- and that the mailbox is
 * therefore created with the group, follows its number, and is where the
 * group's calls land when nobody answers. The second half is the report:
 * one row per visit, written from the UserEvent the hangup handler raises,
 * and the figures made from those rows.
 */

let dir;
let spool;
let db;
let migrate;
let rg;
let vm;
let decrypt;
let render;

const ctx = (plan, name) => {
  const at = plan.indexOf(`[${name}]`);
  if (at < 0) return '';
  const end = plan.indexOf('\n[', at + 1);
  return plan.slice(at, end < 0 ? undefined : end);
};
const block = (plan, number) => {
  const at = plan.indexOf(`exten => ${number},1,NoOp(Ring group`);
  if (at < 0) return '';
  const end = plan.indexOf('\nexten => ', at + 1);
  return plan.slice(at, end < 0 ? undefined : end);
};

describe('the mailbox a ring group owns', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgbox-'));
    spool = path.join(dir, 'spool');
    process.env.DB_PATH = path.join(dir, 'd.db');
    process.env.VOICEMAIL_DIR = spool;
    const mod = await import('../src/db/index.js');
    migrate = mod.migrate;
    migrate();
    db = mod.db;
    rg = await import('../src/services/ring-groups.js');
    vm = await import('../src/services/voicemail.js');
    ({ decrypt } = await import('../src/lib/secrets.js'));
    ({ renderDialplan: render } = await import('../src/services/asterisk.js'));

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')",
    ).run();
    for (const [id, n] of [[1, '1001'], [2, '1002']]) {
      db.prepare(
        'INSERT INTO extensions (id,tenant_id,number,display_name,voicemail_enabled) VALUES (?,1,?,?,1)',
      ).run(id, n, `Line ${n}`);
      // A group dials the line's devices by their own names; this fixture
      // happens to name the device after the number. The report resolves an
      // answering channel back through this row.
      db.prepare(
        `INSERT INTO devices (tenant_id,extension_id,label,sip_username,sip_password,status)
         VALUES (1,?,?,?,'x','active')`,
      ).run(id, `Desk ${n}`, `acme-${n}`);
    }
    // 1001's personal mailbox -- where an unanswered group call used to land.
    db.prepare(
      "INSERT INTO voicemail_boxes (tenant_id,extension_id,mailbox,name,pin) VALUES (1,1,'1001','Line 1001','x')",
    ).run();
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const group = (id, number, extra = {}) => {
    db.prepare(
      `INSERT OR REPLACE INTO ring_groups
         (id,tenant_id,name,number,strategy,ring_time,members,fallback_type,options,wrap_up_seconds,max_waiting)
       VALUES (?,1,?,?,'ringall',20,'["1001","1002"]','voicemail',?,?,?)`,
    ).run(id, extra.name ?? `Group ${number}`, number, JSON.stringify(extra.options ?? []),
      extra.wrap ?? 0, extra.waiting ?? 0);
    return db.prepare('SELECT * FROM ring_groups WHERE id = ?').get(id);
  };

  // --------------------------------------------------------- creation ---

  test('a group gets a general mailbox numbered like itself, with a real PIN', () => {
    const g = group(1, '600', { name: 'Sales' });
    assert.equal(rg.groupMailbox(g), null, 'nothing yet: the row was inserted behind the API');
    const box = rg.ensureBoxForGroup(g);
    assert.equal(box.mailbox, '600');
    assert.equal(box.extension_id, null, 'a department box, not a line');
    assert.equal(box.name, 'Sales');
    // Minted like an extension's, never the 1234 a hand-made box starts on:
    // a department mailbox on a default PIN is a mailbox anybody opens.
    assert.match(decrypt(box.pin), /^\d{6}$/);
    assert.notEqual(decrypt(box.pin), '1234');
    // And once is enough.
    assert.equal(rg.ensureBoxForGroup(g).id, box.id);
    assert.equal(rg.groupMailbox(g).id, box.id);
  });

  test('a general mailbox already on that number is adopted, messages and all', () => {
    const made = db
      .prepare("INSERT INTO voicemail_boxes (tenant_id,extension_id,mailbox,name,pin) VALUES (1,NULL,'601','Support box','x')")
      .run().lastInsertRowid;
    const g = group(2, '601');
    assert.equal(rg.ensureBoxForGroup(g).id, made);
  });

  test("an extension's mailbox on that number is refused, not taken over", () => {
    // The numbering check makes this combination impossible through the API.
    // Behind it -- a script, a hand-run INSERT -- the group must not adopt a
    // person's mailbox and start playing its greetings to the department.
    db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (7,1,'700','Line 700')").run();
    db.prepare("INSERT INTO voicemail_boxes (tenant_id,extension_id,mailbox,name,pin) VALUES (1,7,'700','Line 700','x')").run();
    const g = group(3, '700');
    assert.equal(rg.groupMailbox(g), null);
    assert.throws(() => rg.ensureBoxForGroup(g), (err) => err.status === 409 && /belongs to an extension/.test(err.message));
  });

  test('the ones that predate the rule get a mailbox at the next start', () => {
    group(4, '602');
    group(5, '603');
    assert.equal(rg.groupMailbox(db.prepare('SELECT * FROM ring_groups WHERE id = 4').get()), null);
    migrate();
    const four = rg.groupMailbox(db.prepare('SELECT * FROM ring_groups WHERE id = 4').get());
    const five = rg.groupMailbox(db.prepare('SELECT * FROM ring_groups WHERE id = 5').get());
    assert.ok(four && five, 'both backfilled');
    assert.match(decrypt(four.pin), /^\d{6}$/);
    // Idempotent: a second start creates nothing more.
    const before = db.prepare('SELECT count(*) AS n FROM voicemail_boxes').get().n;
    migrate();
    assert.equal(db.prepare('SELECT count(*) AS n FROM voicemail_boxes').get().n, before);
    // And the group with an extension's box on its number was left alone
    // rather than given a duplicate the UNIQUE would have refused anyway.
    assert.equal(db.prepare("SELECT count(*) AS n FROM voicemail_boxes WHERE mailbox = '700'").get().n, 1);
  });

  // ------------------------------------------------------- renumbering ---

  test('renumbering the group moves its mailbox, recordings and all', () => {
    const g = group(6, '610');
    const box = rg.ensureBoxForGroup(g);
    const from = path.join(spool, 'tenant-1', '610');
    fs.mkdirSync(from, { recursive: true });
    fs.writeFileSync(path.join(from, 'greet.wav'), 'RIFF');
    const moved = rg.renumberGroupBox(g, '611');
    assert.equal(moved.id, box.id);
    assert.equal(moved.mailbox, '611');
    // The folder is the part that matters: app_voicemail keys everything on
    // the number, so a row renumbered alone leaves every recording behind
    // where nothing will read it.
    assert.ok(fs.existsSync(path.join(spool, 'tenant-1', '611', 'greet.wav')));
    assert.ok(!fs.existsSync(from));
  });

  test('renumbering onto a number whose mailbox exists is refused before anything moves', () => {
    const g = group(7, '612');
    rg.ensureBoxForGroup(g);
    assert.throws(() => rg.renumberGroupBox(g, '1001'), (err) => err.status === 409);
    assert.equal(rg.groupMailbox(g).mailbox, '612', 'nothing changed');
  });

  // --------------------------------------------------------- greetings ---

  test("a group's mailbox is asked about four greetings, the announcement first", () => {
    const g = group(8, '620');
    const box = rg.ensureBoxForGroup(g);
    assert.deepEqual(vm.greetingKindsFor(box), ['name', 'unavail', 'busy', 'temp']);
    assert.deepEqual(vm.greetingsFor(box, vm.greetingKindsFor(box)).map((x) => x.kind), ['name', 'unavail', 'busy', 'temp']);
    // A person's mailbox is not offered a busy greeting, because nothing on
    // a person's line ever plays one.
    const personal = db.prepare("SELECT * FROM voicemail_boxes WHERE mailbox = '1001'").get();
    assert.deepEqual(vm.greetingKindsFor(personal), ['unavail', 'temp', 'name']);
    // Any handset-recorded greeting is what greetingsFor reports, because it
    // reads the folder rather than the row -- the rule's whole mechanism.
    fs.mkdirSync(path.join(spool, 'tenant-1', '620'), { recursive: true });
    fs.writeFileSync(path.join(spool, 'tenant-1', '620', 'busy.wav'), 'RIFF');
    assert.equal(vm.greetingsFor(box, vm.greetingKindsFor(box)).find((x) => x.kind === 'busy').present, true);
  });

  // -------------------------------------------------------- the report ---

  test('every visit is recorded from the hangup event, with the member resolved', () => {
    const g = group(9, '630');
    const start = Math.floor(Date.now() / 1000) - 60;
    const ev = (extra) => ({
      UserEvent: 'RingGroup', RGTenant: '1', RGGroup: String(g.id), RGId: 'u1', RGStart: String(start),
      RGCaller: '12125550100', RGCallerName: 'Pat', RGWait: '7', RGTalk: '0', RGAgent: '', ...extra,
    });
    assert.ok(rg.recordGroupCall(ev({ RGOutcome: 'answered', RGAgent: 'PJSIP/acme-1001-0000002a', RGTalk: '42' })));
    assert.ok(rg.recordGroupCall(ev({ RGOutcome: 'abandoned', RGWait: '11' })));
    assert.ok(rg.recordGroupCall(ev({ RGOutcome: 'full', RGWait: '3' })));
    assert.ok(rg.recordGroupCall(ev({ RGOutcome: 'menu', RGWait: '2' })));
    // A group that does not exist, or one on another account, files nothing.
    assert.equal(rg.recordGroupCall(ev({ RGGroup: '999', RGOutcome: 'answered' })), null);
    assert.equal(rg.recordGroupCall(ev({ RGTenant: '2', RGOutcome: 'answered' })), null);
    // Nonsense in the outcome field is not a fifth kind of outcome.
    assert.ok(rg.recordGroupCall(ev({ RGOutcome: 'DROP TABLE' })));

    const rows = db.prepare('SELECT * FROM ring_group_calls WHERE ring_group_id = ? ORDER BY id').all(g.id);
    assert.equal(rows.length, 5);
    assert.equal(rows[0].outcome, 'answered');
    assert.equal(rows[0].agent_number, '1001', 'the channel resolved back to the line that took it');
    assert.equal(rows[0].extension_id, 1);
    assert.equal(rows[0].talk_seconds, 42);
    assert.equal(rows[4].outcome, 'abandoned');

    const s = rg.stats(g.id, { days: 7 });
    assert.equal(s.offered, 5);
    assert.equal(s.answered, 1);
    assert.equal(s.abandoned, 2);
    assert.equal(s.full, 1);
    assert.equal(s.overflowed, 1, 'full counts as sent on; menu and abandoned do not');
    assert.equal(s.menu, 1);
    assert.equal(s.avg_wait, 7, 'time to answer, over the answered calls only');
    assert.equal(s.longest_wait, 11);
    assert.equal(s.answer_rate_pct, 20);

    const agents = rg.agentStats(g.id, { days: 7 });
    assert.equal(agents.length, 1);
    assert.equal(agents[0].agent_number, '1001');
    assert.equal(agents[0].answered, 1);
    assert.equal(agents[0].talk_seconds, 42);

    assert.ok(rg.hourlyVolume(g.id, { days: 7 }).some((h) => h.offered === 5));
    assert.equal(rg.stats(999, { days: 7 }), null);
  });

  // ---------------------------------------------------------- dialplan ---

  test('with a mailbox, the group announces from its name recording and rings with a tone', () => {
    const g = group(10, '640');
    rg.ensureBoxForGroup(g);
    const b = block(render(1), '640');
    // Found at call time, at the switch's own spool path -- somebody records
    // it from a handset this afternoon and the next caller hears it.
    assert.match(b, /Set\(RGANNOUNCE_10=\$\{ASTSPOOLDIR\}\/voicemail\/tenant-1\/640\/greet\)/);
    assert.match(b, /GotoIf\(\$\[\$\{STAT\(e,\$\{RGANNOUNCE_10\}\.wav\)\} = 0\]\?ring\)/);
    // Answered to play it, and the phones ring with a tone: an answered
    // channel otherwise hears silence while they ring. The tone is set once,
    // before anything, because every route rings with one now.
    assert.match(b, /Set\(RGOPTS=rb\(declpre-1\^s\^1\)\)[\s\S]*Answer\(\)[\s\S]*Playback\(\$\{RGANNOUNCE_10\}\)[\s\S]*n\(ring\)/);
    assert.match(b, /Dial\(\$\{GRPTARGETS\},\$\{RGLEFT\},\$\{RGOPTS\}\)/);
  });

  test('without a mailbox there is nothing to announce and no label left dangling', () => {
    const g = group(11, '641');
    assert.equal(rg.groupMailbox(g), null);
    const b = block(render(1), '641');
    assert.doesNotMatch(b, /RGANNOUNCE/);
    assert.doesNotMatch(b, /n\(ring\)/);
    // The report still happens: the handler does not depend on the mailbox.
    assert.match(ctx(render(1), 'rg-done-11'), /UserEvent\(RingGroup,RGTenant: 1,RGGroup: 11,/);
  });

  test('menu keys make a context of their own and come back to ring the group', () => {
    const g = group(12, '642', {
      options: [
        { digit: '1', dest_type: 'extension', dest_id: 2, label: 'Support' },
        { digit: '0', dest_type: 'voicemail', dest_id: 1, label: 'Message' },
      ],
    });
    rg.ensureBoxForGroup(g);
    const plan = render(1);
    const b = block(plan, '642');
    // A menu answers and goes to its context rather than playing the file
    // inline: the keys are matched there and nowhere else.
    assert.match(b, /Set\(RGOPTS=rb\(declpre-1\^s\^1\)\)[\s\S]*Answer\(\)[\s\S]*Goto\(rg-menu-12,s,1\)/);
    assert.doesNotMatch(b, /Playback\(/);
    // But not before the announcement exists. A menu nobody has recorded yet
    // is keys nobody has been told, and answering into it was five seconds
    // of silence before the phones rang -- to a caller who has just pressed
    // a key on the IVR, that is no ringback. With no recording the group
    // rings at once; the recording makes the menu live, with no sync.
    assert.match(
      b,
      /GotoIf\(\$\[\$\{STAT\(e,\$\{RGANNOUNCE_12\}\.wav\)\} = 0\]\?ring\)\n same => n,Answer\(\)\n same => n,Goto\(rg-menu-12,s,1\)/,
      'the skip must sit right before the answer into the menu',
    );
    const m = ctx(plan, 'rg-menu-12');
    assert.match(m, /Background\(\$\{RGANNOUNCE_12\}\)/);
    assert.match(m, /^exten => 1,1,NoOp\(Support\)\n same => n,Set\(RGOUTCOME_12=menu\)\n same => n,Goto\(tenant-1,1002,1\)/m);
    assert.match(m, /^exten => 0,1,NoOp\(Message\)[\s\S]*VoiceMail\(1001@tenant-1,u\)/m);
    // Not a gate: a wrong key and no key both ring the phones.
    assert.match(m, /^exten => i,1,Goto\(tenant-1,642,ring\)$/m);
    assert.match(m, /^exten => t,1,Goto\(tenant-1,642,ring\)$/m);
    // And no extension is dialable from inside the menu.
    assert.doesNotMatch(m, /^exten => 100\d,/m);
    // `*` during the announcement is the mailbox login -- "mailbox?", then
    // the PIN -- so a member can re-record the announcement and the rest of
    // the group's greetings by ringing it from any phone. The box is asked
    // for, in this account's context and no other.
    assert.match(
      m,
      /^exten => \*,1,NoOp\([^\n]*login[^\n]*\)\n same => n,Set\(RGOUTCOME_12=menu\)\n same => n,Playback\(please-enter-your&vm-extension&vm-then-pound\)\n same => n,VMAuthenticate\(@tenant-1,s\)\n same => n,VoiceMailMain\(\$\{AUTH_MAILBOX\}@\$\{AUTH_CONTEXT\},s\)\n same => n,Hangup\(\)$/m,
    );
    // The PIN is skipped only on the mailbox VMAuthenticate just verified,
    // never on one pre-filled by the dialplan.
    assert.doesNotMatch(m, /VoiceMailMain\(@tenant-1,s\)/);
  });

  test('an option on * keeps it; the login is offered at the voicemail greeting instead', () => {
    const g = group(16, '646', {
      options: [{ digit: '*', dest_type: 'extension', dest_id: 2, label: 'Star' }],
    });
    rg.ensureBoxForGroup(g);
    const plan = render(1);
    const m = ctx(plan, 'rg-menu-16');
    assert.equal((m.match(/^exten => \*,1,/gm) || []).length, 1);
    assert.match(m, /^exten => \*,1,NoOp\(Star\)/m);
    assert.doesNotMatch(m, /VoiceMailMain/);
    // Every VoiceMail() greeting on the platform takes `*` through the
    // account's `a` extension -- the fallback's included, so the group's
    // mailbox is still reachable from outside on the PIN.
    assert.match(ctx(plan, 'fallback-16'), /VoiceMail\(646@tenant-1,u\)/);
    assert.match(ctx(plan, 'vm-operator-1'), /^exten => a,1,[\s\S]*VMAuthenticate\(@tenant-1,s\)/m);
  });

  test('the hangup handler settles the outcome and is where wrap-up is written', () => {
    const g = group(13, '643', { wrap: 25 });
    rg.ensureBoxForGroup(g);
    const plan = render(1);
    const h = ctx(plan, 'rg-done-13');
    // Answered is decided here, from what Dial left behind: the dialplan
    // never runs past a Dial that connected, so no line after it could say
    // so. Gated on "still abandoned", or a call the group sent to an
    // extension that then answered would be counted as the group's.
    assert.match(h, /ExecIf\(\$\["\$\{RGOUTCOME_13\}" = "abandoned" & "\$\{DIALSTATUS\}" = "ANSWER"\]\?Set\(RGOUTCOME_13=answered\)\)/);
    assert.match(h, /ExecIf\(\$\["\$\{RGOUTCOME_13\}" = "answered"\]\?Set\(RGAGENT_13=\$\{DIALEDPEERNAME\}\)\)/);
    assert.match(h, /"answered" & "\$\{RGAGENT_13:0:16\}" = "PJSIP\/acme-1001-"\]\?Set\(DB\(wrapup\/1\/643\/1001\)=\$\[\$\{EPOCH\} \+ 25\]\)/);
    assert.match(h, /UserEvent\(RingGroup,RGTenant: 1,RGGroup: 13,RGId: \$\{UNIQUEID\},RGOutcome: \$\{RGOUTCOME_13\}/);
    // Talk time is guarded: an empty ANSWEREDTIME in $[] is a syntax error.
    assert.match(h, /RGTALK_13=\$\{IF\(\$\["\$\{RGOUTCOME_13\}" = "answered" & "\$\{ANSWEREDTIME\}" != ""\]\?\$\{ANSWEREDTIME\}:0\)\}/);
    // Every path out of the group block names its outcome before it goes.
    const b = block(plan, '643');
    for (const outcome of ['unanswered', 'busy', 'nobody']) {
      assert.match(b, new RegExp(`Set\\(RGOUTCOME_13=${outcome}\\)`), `${outcome} is written`);
    }
    // The block *reads* wrap-up to skip a resting member; it must not write
    // it, because nothing after Dial runs on the calls that need one.
    assert.match(b, /DB\(wrapup\/1\/643\/1001\)/, 'the block still consults wrap-up when choosing who to ring');
    assert.doesNotMatch(b, /Set\(DB\(wrapup\//, 'nothing in the group block writes wrap-up');
  });

  test("unanswered calls land in the group's own mailbox, busy ones on its busy greeting", () => {
    const g = group(14, '644', { waiting: 2 });
    rg.ensureBoxForGroup(g);
    const plan = render(1);
    const f = ctx(plan, 'fallback-14');
    // Its own, not the first member's personal box, which is where this used
    // to land -- and which still exists here to prove the default moved.
    assert.match(f, /VoiceMail\(644@tenant-1,u\)/);
    assert.doesNotMatch(f, /VoiceMail\(1001@/);
    // The second entrance, and the one place on the platform that plays `b`.
    assert.match(f, /^exten => busy,1,NoOp\([^\n]*busy[^\n]*\)\n same => n,Answer\(\)\n same => n,VoiceMail\(644@tenant-1,b\)/m);
    // Reached from a full group, and from a busy one that does not hold.
    assert.match(block(plan, '644'), /n\(full\),[\s\S]*Goto\(fallback-14,busy,1\)/);
    const plain = group(15, '645');
    rg.ensureBoxForGroup(plain);
    assert.match(block(render(1), '645'), /n\(allbusy\),Set\(RGOUTCOME_15=busy\)\n same => n,Goto\(fallback-15,busy,1\)/);
  });

  test('a chosen mailbox that has since gone lands in the group\'s own box, and says so', () => {
    // The portal refuses the save if the box is not there, but a box deleted
    // afterwards left the group hanging up on callers without a word in the
    // log. Its own mailbox always exists now, so the caller can still leave a
    // message -- and the log names the move, because whoever chose the other
    // box will not know it moved.
    const g = group(17, '647');
    rg.ensureBoxForGroup(g);
    db.prepare("UPDATE ring_groups SET fallback_type = 'voicemail', fallback_id = 999999 WHERE id = 17").run();
    const f = ctx(render(1), 'fallback-17');
    assert.match(f, /^exten => s,1,NoOp\([^\n]*WARNING the chosen mailbox no longer exists; using 647\)/m);
    assert.match(f, /VoiceMail\(647@tenant-1,u\)/);
    // The move is only reported when a box was chosen: the default -- the
    // group's own -- is not a move.
    db.prepare("UPDATE ring_groups SET fallback_id = NULL WHERE id = 17").run();
    assert.doesNotMatch(ctx(render(1), 'fallback-17'), /WARNING/);
  });

  test('"hang up" is logged as the choice it was, not as a missing fallback', () => {
    const g = group(18, '648');
    rg.ensureBoxForGroup(g);
    db.prepare("UPDATE ring_groups SET fallback_type = 'hangup', fallback_id = NULL WHERE id = 18").run();
    const f = ctx(render(1), 'fallback-18');
    assert.match(f, /^exten => s,1,NoOp\([^\n]*hangs up, as set in the portal\)\n same => n,Hangup\(\)$/m);
    assert.doesNotMatch(f, /WARNING|VoiceMail\(/);
    // And busy is the same door.
    assert.match(f, /^exten => busy,1,Goto\(s,1\)$/m);
  });

  test('a fallback that is not a mailbox has no separate busy door', () => {
    db.prepare("UPDATE ring_groups SET fallback_type = 'extension', fallback_id = 2 WHERE id = 15").run();
    const f = ctx(render(1), 'fallback-15');
    assert.match(f, /^exten => s,1,Goto\(tenant-1,1002,1\)$/m);
    assert.match(f, /^exten => busy,1,Goto\(s,1\)$/m);
  });
});
