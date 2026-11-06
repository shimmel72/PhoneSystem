import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * What a ring group does when nobody picks up, and when everybody is busy.
 *
 * Three settings, and each of them exists because the group could only do one
 * thing before:
 *
 *   the timeout      was always applied, so a call could not be made to ring
 *                    until somebody answered it. A small office would rather
 *                    the phone kept ringing than have a caller leave a message
 *                    in a mailbox nobody empties.
 *
 *   callers waiting  a busy group sent the caller to the fallback at once.
 *                    There was no holding, because Dial returns BUSY the
 *                    instant every endpoint is on a call.
 *
 *   wrap-up          a member's phone rang again the moment they hung up,
 *                    while they were still writing down what the last caller
 *                    said.
 *
 * The defaults are what the platform did before any of this, which is the
 * property most worth pinning: nothing starts holding callers or resting
 * members because three columns appeared.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let db;
let render;

/** The lines of one group's extension, from its NoOp to the next extension. */
function block(plan, number) {
  const at = plan.indexOf(`exten => ${number},1,NoOp(Ring group`);
  if (at < 0) return '';
  const end = plan.indexOf('\nexten => ', at + 1);
  return plan.slice(at, end < 0 ? undefined : end);
}

/** One whole context, header to the next header. */
function ctx(plan, name) {
  const at = plan.indexOf(`[${name}]`);
  if (at < 0) return '';
  const end = plan.indexOf('\n[', at + 1);
  return plan.slice(at, end < 0 ? undefined : end);
}

describe('a ring group that holds callers and rests members', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-'));
    process.env.DB_PATH = path.join(dir, 'd.db');
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    render = (await import('../src/services/asterisk.js')).renderDialplan;

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')",
    ).run();
    for (const [id, n] of [[1, '1001'], [2, '1002']]) {
      db.prepare(
        'INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (?,1,?,?)',
      ).run(id, n, `Line ${n}`);
      // A group rings a line's devices, so each line needs one to be rung on.
      db.prepare(
        `INSERT INTO devices (tenant_id,extension_id,label,sip_username,sip_password,status)
         VALUES (1,?,?,?,'x','active')`,
      ).run(id, `Desk ${n}`, `acme-${n}`);
    }
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** One group with the settings under test, rendered. */
  const group = ({ number = '600', timeout = 1, waiting = 0, wrap = 0, members = ['1001', '1002'] } = {}) => {
    db.prepare('DELETE FROM ring_groups').run();
    db.prepare(
      `INSERT INTO ring_groups (id,tenant_id,name,number,strategy,ring_time,
          ring_timeout_enabled,max_waiting,wrap_up_seconds,members,fallback_type)
       VALUES (1,1,'Sales',?,'ringall',20,?,?,?,?,'voicemail')`,
    ).run(number, timeout, waiting, wrap, JSON.stringify(members));
    return block(render(1), number);
  };

  // ------------------------------------------------------------- the timeout

  test('by default a group rings for its ring time and then gives up', () => {
    const b = group();
    // The timeout reaches Dial. Through a variable rather than a literal,
    // because it is what is left of the caller's patience rather than a fresh
    // 20 seconds on every retry -- but it must be there.
    assert.match(b, /Dial\(\$\{GRPTARGETS\},\$\{RGLEFT\},\$\{RGOPTS\}\)/);
    assert.match(b, /Set\(RGEND=\$\[\$\{EPOCH\} \+ 20\]\)/);
    assert.match(b, /n\(giveup\)/);
  });

  test('with the timeout off Dial is given no timeout at all', () => {
    // The whole point: a second argument of any value is a group that stops
    // ringing. Only the absence of one rings until somebody answers.
    const b = group({ timeout: 0 });
    // An empty second argument, kept so the third -- the ringing-tone option
    // -- still lands in the right place. Anything in the timeout slot at all
    // is a group that stops ringing.
    assert.match(b, /^ same => n,Dial\(\$\{GRPTARGETS\},,\$\{RGOPTS\}\)$/m);
    assert.doesNotMatch(b, /Dial\(\$\{GRPTARGETS\},\$/);
    // And nothing computes or consults a deadline, because there is not one.
    assert.doesNotMatch(b, /RGEND/);
    assert.doesNotMatch(b, /giveup/);
  });

  // -------------------------------------------------------- callers waiting

  test('without a cap a busy group still goes straight to the fallback', () => {
    const b = group({ waiting: 0 });
    assert.doesNotMatch(b, /MusicOnHold/);
    assert.doesNotMatch(b, /GROUP_COUNT/);
    assert.match(b, /Goto\(fallback-1,s,1\)/);
  });

  test('a cap holds callers, retries the group, and counts only those waiting', () => {
    const b = group({ waiting: 3 });
    // Busy is the case this exists for; anything else is not fixed by waiting.
    assert.match(b, /GotoIf\(\$\["\$\{DIALSTATUS\}" = "BUSY" \| "\$\{DIALSTATUS\}" = "CHANUNAVAIL"\]\?hold\)/);
    assert.match(b, /n\(hold\),GotoIf\(\$\[\$\{GROUP_COUNT\(rg1@ringgroup\)\} >= 3\]\?full\)/);
    assert.match(b, /MusicOnHold/);
    assert.match(b, /Goto\(try\)/);

    // The part that makes the number mean what the label says. The group is
    // joined for the wait and left the moment it ends -- left set, it would
    // keep counting the caller through the ringing and the whole conversation,
    // and a cap of 3 would turn people away while nobody was waiting at all.
    const held = b.slice(b.indexOf('n(hold)'));
    assert.match(held, /Set\(GROUP\(ringgroup\)=rg1\)[\s\S]*MusicOnHold[\s\S]*Set\(GROUP\(ringgroup\)=\)/);
  });

  test('the caller who does not fit is offered the fallback, not a busy tone', () => {
    const b = group({ waiting: 2 });
    const full = b.slice(b.indexOf('n(full)'));
    // Through the fallback's busy entrance, which plays the greeting recorded
    // for "everybody is busy" rather than the one for "nobody picked up" --
    // and the report is told which it was before the caller leaves.
    const head = full.split('\n').slice(0, 3).join('\n');
    assert.match(head, /Set\(RGOUTCOME_1=full\)/);
    assert.match(head, /Goto\(fallback-1,busy,1\)/);
  });

  test('holding never outlives the timeout it was given', () => {
    // Otherwise a caller waits out a full interval of music after the group
    // has already decided to give up on them.
    const b = group({ waiting: 3, timeout: 1 });
    const held = b.slice(b.indexOf('n(hold)'));
    assert.match(held, /GotoIf\(\$\[\$\{RGLEFT\} < 1\]\?giveup\)/);
    assert.match(held, /Set\(RGWAIT=\$\{IF\(\$\[\$\{RGLEFT\} < 10\]\?\$\{RGLEFT\}:10\)\}\)/);
    assert.match(held, /MusicOnHold\(,\$\{RGWAIT\}\)/);
  });

  test('a group with no members never holds anybody', () => {
    // There is nobody to become free, so the caller would listen to music
    // until the timeout and then land exactly where they would have landed at
    // once -- and with the timeout off, for ever.
    const b = group({ waiting: 5, members: [] });
    assert.doesNotMatch(b, /MusicOnHold/);
    assert.match(b, /n\(nobody\)/);
  });

  // ---------------------------------------------------------------- wrap-up

  test('with wrap-up off a member is rung on nothing but their sign-out', () => {
    const b = group({ wrap: 0 });
    assert.doesNotMatch(b, /wrapup/);
  });

  test('a member in wrap-up is left out of the targets', () => {
    const b = group({ wrap: 15 });
    // Quoted on both sides: an unset key is the empty string, and an
    // unquoted `$[ > 1789]` is a syntax error that happens to evaluate to 0.
    // Bounded above by RGWRAPMAX: a rest is written as EPOCH+wrap, so it is
    // never further ahead than that, and one that is came from a wrong clock.
    assert.match(b, /\$\["\$\{DB\(wrapup\/1\/600\/1001\)\}" > "\$\{EPOCH\}" & "\$\{DB\(wrapup\/1\/600\/1001\)\}" <= "\$\{RGWRAPMAX\}"\]/);
    assert.match(b, /\$\["\$\{DB\(wrapup\/1\/600\/1002\)\}" > "\$\{EPOCH\}" & "\$\{DB\(wrapup\/1\/600\/1002\)\}" <= "\$\{RGWRAPMAX\}"\]/);
  });

  test('a wrap-up further ahead than a rest can be is ignored, so a bad clock heals', () => {
    // The bug this exists for: a switch that came up before NTP set the time
    // stamped a rest a year in the future. It never arrives, the member is
    // skipped on every call, and the group rings nobody -- silence, then the
    // fallback -- with nothing on any screen to say why. The ceiling is the
    // furthest a real rest reaches (now + wrap-up), with a small margin; past
    // it the value is nonsense and the member is rung, and answering rewrites
    // the key with a sane one. Verified against a real Asterisk that
    // `"<far-future>" <= "${RGWRAPMAX}"` is false, so the whole clause is.
    const b = group({ wrap: 30 });
    assert.match(b, /Set\(RGWRAPMAX=\$\[\$\{EPOCH\} \+ 30 \+ 5\]\)/);
    // Set before the targets are built, so the comparison has a value.
    assert.ok(b.indexOf('RGWRAPMAX=') < b.indexOf('DB(wrapup/1/600/1001)'), 'the ceiling must be set first');
  });

  /** The group's hangup handler, which is where anything about an answered call lives. */
  const handler = () => ctx(render(1), 'rg-done-1');

  test('wrap-up starts for whoever answered, when their call ends', () => {
    group({ wrap: 15 });
    const h = handler();
    // In the hangup handler and nowhere else. This was written after Dial,
    // which reads as "when the call is over" and is not: without Dial's g
    // option Asterisk hangs the caller up when the member does, so nothing
    // after Dial runs on an answered call -- the one kind that needs a rest
    // afterwards. The line rested members only on the calls they had not
    // taken. The handler runs on every ending, with Dial's variables set.
    assert.match(h, /ExecIf\(\$\["\$\{RGOUTCOME_1\}" = "answered"[^\n]*Set\(DB\(wrapup\/1\/600\/1001\)=\$\[\$\{EPOCH\} \+ 15\]\)\)/);
    // And gated on the outcome: DIALEDPEERNAME is set on an unanswered Dial
    // too -- to whichever phone was last tried -- and resting that person for
    // a call they never took is the same bug from the other side.
    const b = group({ wrap: 15 });
    assert.doesNotMatch(b, /wrapup\/1\/600\/1001\)=/, 'nothing in the group block itself writes wrap-up');
  });

  test('the answered channel is matched exactly, not by prefix', () => {
    // PJSIP channel names are <endpoint>-<uniqueid>. Without the trailing
    // separator, a group holding both 100 and 1001 would rest the wrong
    // person every time 1001 answered.
    group({ wrap: 30 });
    const m = /\$\{RGAGENT_1:0:(\d+)\}" = "(PJSIP\/[^"]+)"/.exec(handler());
    assert.ok(m, 'the comparison should be a fixed-length substring');
    assert.ok(m[2].endsWith('-'), `compared against "${m[2]}", which would match a longer endpoint`);
    assert.equal(Number(m[1]), m[2].length, 'the length must match the string being compared');
  });

  // ------------------------------------------------------------ all together

  test('every label a jump names actually exists', () => {
    // A Goto naming a label that was not emitted is a call that lands nowhere,
    // and Asterisk only says so at the moment somebody rings the group.
    for (const opts of [
      {}, { timeout: 0 }, { waiting: 3 }, { wrap: 15 },
      { timeout: 0, waiting: 2, wrap: 30 }, { waiting: 5, members: [] },
    ]) {
      const b = group(opts);
      const defined = new Set([...b.matchAll(/ same => n\((\w+)\),/g)].map((m) => m[1]));
      const jumped = [...b.matchAll(/\?(\w+)\)$/gm)].map((m) => m[1])
        .concat([...b.matchAll(/Goto\((\w+)\)$/gm)].map((m) => m[1]))
        // A decline redirects the caller to the label DECLINE_GOTO names.
        .concat([...b.matchAll(/Set\(__DECLINE_GOTO=tenant-\d+,\d+,(\w+)\)$/gm)].map((m) => m[1]));
      for (const label of jumped) {
        assert.ok(defined.has(label), `${JSON.stringify(opts)}: jumps to "${label}", which is not defined`);
      }
      // And nothing is defined that nothing reaches -- a label in the file
      // that never runs is read later as a path a caller took.
      for (const label of defined) {
        assert.ok(jumped.includes(label), `${JSON.stringify(opts)}: "${label}" is defined but unreachable`);
      }
    }
  });
});
