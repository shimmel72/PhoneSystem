import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * What a menu option can point at, and what the dialplan does with it.
 *
 * An option could reach an extension, a ring group or a queue -- the three
 * things that are a number in the tenant context, where a Goto was the whole
 * implementation. A mailbox, the directory, another menu and an outside number
 * each needed something else, so none of them could be chosen: "press 2 to
 * leave a message" was not a thing the product could express.
 *
 * `dest_type` was also a bare string. A typo saved cleanly, rendered an option
 * that pointed at nothing, and the first person to find out was a caller
 * pressing 2 and hearing the not-in-service tone.
 *
 * So the two halves worth pinning are: every type renders the lines it
 * actually needs, and a destination that does not exist is caught where
 * somebody can still fix it.
 */

let db;
let dir;
let render;
let dest;

const ctx = (conf, name) => {
  const at = conf.indexOf(`[${name}]`);
  if (at < 0) return '';
  const after = conf.indexOf('\n[', at + 1);
  return conf.slice(at, after < 0 ? undefined : after);
};

/** The lines for one digit, so an assertion names the option it is about. */
function option(conf, ivrId, digit) {
  const body = ctx(conf, `ivr-${ivrId}`);
  const at = body.indexOf(`exten => ${digit},1,`);
  if (at < 0) return '';
  const end = body.indexOf('\nexten =>', at + 1);
  return body.slice(at, end < 0 ? undefined : end);
}

let ivrId;
let boxId;
let groupId;
let extId;

describe('where a menu option can send a caller', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ivr-'));
    process.env.DB_PATH = path.join(dir, 'd.db');
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    render = (await import('../src/services/asterisk.js')).renderDialplan;
    dest = await import('../src/lib/destinations.js');

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'NW','nw')").run();
    db.prepare(
      `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,default_outbound_cid)
       VALUES (1,1,'Acme','acme','a.x','+12165550100')`,
    ).run();
    // A second account, to prove an option cannot reach across.
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (2,1,'Globex','globex','g.x')",
    ).run();

    // The account's own number. presentedBy() re-checks the caller ID against
    // the inventory, so without this the account presents nothing -- correctly,
    // and not what this is testing.
    db.prepare(
      `INSERT INTO dids (tenant_id, reseller_id, e164, status) VALUES (1,1,'+12165550100','active')`,
    ).run();

    extId = db
      .prepare("INSERT INTO extensions (tenant_id,number,display_name) VALUES (1,'1001','Reception')")
      .run().lastInsertRowid;
    groupId = db
      .prepare("INSERT INTO ring_groups (tenant_id,name,number,members) VALUES (1,'Sales','600','[]')")
      .run().lastInsertRowid;
    boxId = db
      .prepare("INSERT INTO voicemail_boxes (tenant_id,mailbox,name) VALUES (1,'1001','Reception')")
      .run().lastInsertRowid;
    ivrId = db
      .prepare("INSERT INTO ivrs (tenant_id,name,number,greeting,options) VALUES (1,'Main','500','custom/hi','[]')")
      .run().lastInsertRowid;
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const setOptions = (options, extra = {}) => {
    db.prepare('UPDATE ivrs SET options = ?, timeout_dest = ?, invalid_dest = ? WHERE id = ?').run(
      JSON.stringify(options),
      extra.timeout_dest ? JSON.stringify(extra.timeout_dest) : '',
      extra.invalid_dest ? JSON.stringify(extra.invalid_dest) : '',
      ivrId,
    );
    return render(1);
  };

  test('a mailbox answers the call and takes a message', () => {
    // The whole point of the change: "press 2 to leave a message" needs
    // Answer() and VoiceMail(), not a Goto, so it could not be expressed at
    // all while every option compiled to a jump.
    const conf = setOptions([{ digit: '2', dest_type: 'voicemail', dest_id: boxId, label: 'Message' }]);
    const lines = option(conf, ivrId, '2');
    assert.match(lines, /Answer\(\)/);
    assert.match(lines, /VoiceMail\(1001@tenant-1,u\)/);
    assert.match(lines, /Hangup\(\)/);
  });

  test('the directory goes to the shared context rather than a copy of it', () => {
    // *411 and a menu option are the same feature reached two ways. A second
    // copy of the Directory() line here would drift from the feature code.
    const conf = setOptions([{ digit: '3', dest_type: 'directory' }]);
    assert.match(option(conf, ivrId, '3'), /Goto\(tenant-1,directory,1\)/);
  });

  test('hang up says goodbye first', () => {
    // Dropping the channel with no audio is indistinguishable from a fault at
    // the caller's end.
    const conf = setOptions([{ digit: '9', dest_type: 'hangup' }]);
    const lines = option(conf, ivrId, '9');
    assert.match(lines, /Playback\(vm-goodbye\)/);
    assert.match(lines, /Hangup\(\)/);
  });

  test('an outside number leaves on the account’s own trunk, presenting their number', () => {
    // Two things this must not do: dial the trunk directly, which is a call
    // nothing rates and nothing counts against the channel cap; and keep the
    // caller ID of the person who rang in, which presents a stranger's number
    // on a leg the account is placing.
    const conf = setOptions([{ digit: '4', dest_type: 'external', dest_value: '+1 (216) 555-0134' }]);
    const lines = option(conf, ivrId, '4');
    assert.match(lines, /Set\(CALLERID\(num\)=\+12165550100\)/);
    assert.match(lines, /Goto\(outbound-tenant-1,12165550134,1\)/);
    assert.doesNotMatch(lines, /PJSIP\//, 'it should not dial a trunk itself');
  });

  test('a menu may point at another menu, including itself', () => {
    const conf = setOptions([{ digit: '5', dest_type: 'ivr', dest_id: ivrId, label: 'Repeat' }]);
    assert.match(option(conf, ivrId, '5'), /Goto\(tenant-1,500,1\)/);
  });

  test('an option pointing at another account resolves to nothing, loudly', () => {
    // The dialplan is generated from whatever is in the row, so it has to cope
    // with a destination that has since been deleted -- or, if the route were
    // ever bypassed, one that was never reachable. Answering with the
    // not-in-service prompt is at least an answer; a Goto to nowhere hangs up
    // on somebody mid-menu.
    const theirs = db
      .prepare("INSERT INTO ring_groups (tenant_id,name,number,members) VALUES (2,'Theirs','600','[]')")
      .run().lastInsertRowid;
    const conf = setOptions([{ digit: '7', dest_type: 'ring_group', dest_id: theirs }]);
    const lines = option(conf, ivrId, '7');
    assert.match(lines, /WARNING menu 500 option 7 points at a ring_group that is not on this account/);
    assert.match(lines, /Playback\(ss-noservice\)/);
    assert.doesNotMatch(lines, /Goto\(tenant-/);
  });

  test('an outside number that is not dialable is refused rather than written out', () => {
    // This value reaches a generated config file. Anything that is not digits
    // has to stop here, not become a line in extensions.conf.
    const conf = setOptions([{ digit: '4', dest_type: 'external', dest_value: '555,Hangup()' }]);
    const lines = option(conf, ivrId, '4');
    assert.match(lines, /WARNING .* not dialable/);
    assert.doesNotMatch(lines, /Hangup\(\)\)/);
    assert.doesNotMatch(lines, /Goto\(outbound-tenant/);
  });

  test('a caller who presses nothing is hung up on only when nobody said otherwise', () => {
    const hangs = setOptions([{ digit: '1', dest_type: 'extension', dest_id: extId }]);
    const t = option(hangs, ivrId, 't');
    assert.match(t, /GotoIf\(\$\[\$\{IVR_TRIES\} < 3\]\?s,menu\)/);
    assert.match(t, /Hangup\(\)/);
    assert.doesNotMatch(t, /Goto\(tenant-1,1001,1\)/);

    const routed = setOptions([{ digit: '1', dest_type: 'extension', dest_id: extId }], {
      timeout_dest: { dest_type: 'extension', dest_id: extId },
    });
    const after = option(routed, ivrId, 't');
    // The retries still happen first: this is where they land afterwards, not
    // a shortcut past the menu.
    assert.match(after, /GotoIf\(\$\[\$\{IVR_TRIES\} < 3\]\?s,menu\)/);
    assert.match(after, /Goto\(tenant-1,1001,1\)/);
  });

  test('an invalid entry can land somewhere too, and the two are set apart', () => {
    const conf = setOptions([{ digit: '1', dest_type: 'ring_group', dest_id: groupId }], {
      invalid_dest: { dest_type: 'voicemail', dest_id: boxId },
      timeout_dest: { dest_type: 'extension', dest_id: extId },
    });
    assert.match(option(conf, ivrId, 'i'), /VoiceMail\(1001@tenant-1,u\)/);
    assert.match(option(conf, ivrId, 't'), /Goto\(tenant-1,1001,1\)/);
  });

  test('an outside number is reduced to digits, and nothing else is accepted', () => {
    assert.equal(dest.externalDigits('+1 (216) 555-0134'), '12165550134');
    assert.equal(dest.externalDigits('216.555.0134'), '2165550134');
    // The ones that matter: dialplan syntax must not survive.
    assert.equal(dest.externalDigits('555,Hangup()'), '');
    assert.equal(dest.externalDigits('${EXTEN}'), '');
    assert.equal(dest.externalDigits('12'), '');
    assert.equal(dest.externalDigits(''), '');
  });

  test('a destination is checked against the account doing the pointing', () => {
    assert.equal(dest.checkDestination(1, { type: 'ring_group', id: groupId }), null);
    assert.equal(dest.checkDestination(1, { type: 'directory' }), null);
    assert.equal(dest.checkDestination(1, { type: 'external', value: '+12165550134' }), null);

    assert.match(dest.checkDestination(1, { type: 'nonsense' }), /not somewhere a call can be sent/);
    assert.match(dest.checkDestination(1, { type: 'ring_group', id: 9999 }), /not on this account/);
    assert.match(dest.checkDestination(1, { type: 'ring_group' }), /Choose which ring group/);
    assert.match(dest.checkDestination(1, { type: 'external', value: 'nope' }), /must be digits/);
    // A group that exists, on somebody else's account, is refused with the
    // same words as one that does not exist -- an account must not be able to
    // find another's ids by watching which error comes back.
    const theirs = db.prepare("SELECT id FROM ring_groups WHERE tenant_id = 2").get().id;
    assert.equal(
      dest.checkDestination(1, { type: 'ring_group', id: theirs }),
      dest.checkDestination(1, { type: 'ring_group', id: 9999 }),
    );
  });
});

/**
 * Why a menu that plays its greeting can look completely deaf, and what a
 * menu does about it.
 *
 * "Press 1 for sales" and an extension numbered 1001 both have to work from
 * the same menu; that is basic. One keypress cannot tell the switch which
 * was meant, so Asterisk does what every switch does: after the 1 it waits
 * the inter-digit timeout to see whether more digits follow, then acts on
 * what it has. Its default wait is five seconds, and five seconds of silence
 * after a keypress the greeting just asked for is what callers report as
 * "the menu ignores me" -- they press 1 again, the switch holds "11", that
 * matches nothing, and they get the invalid prompt. That symptom is
 * indistinguishable from a menu receiving no DTMF at all, and it sends
 * everybody looking at the SIP layer.
 *
 * What used to be here dropped the colliding extensions instead, which threw
 * away direct dial on every 1xxx estate with a "press 1". The rule now is
 * the one the switch actually offers: both are in the menu, and the wait is
 * set short -- TIMEOUT(digit), the menu's own setting, two seconds unless
 * changed. The switch only waits when a longer match is possible, so a key
 * no extension starts with answers at once, and the file says which keys
 * are the ones that wait.
 */
describe('a menu option and an extension that starts with it', () => {
  // Its own, because the one above is scoped to that describe. Same write,
  // without the timeout/invalid destinations, which are not what this is about.
  const setOptions = (options) => {
    db.prepare('UPDATE ivrs SET options = ? WHERE id = ?').run(JSON.stringify(options), ivrId);
    return render(1);
  };
  const ivrCtx = (conf) => ctx(conf, `ivr-${ivrId}`);

  before(() => {
    // Direct dial defaults on, so this is every menu on the platform until
    // somebody turns it off -- and 1xxx extensions with a single-digit menu is
    // the commonest layout there is.
    db.prepare('UPDATE ivrs SET direct_dial = 1 WHERE id = ?').run(ivrId);
    for (const [n, name] of [['3001', 'Kim'], ['900', 'Ops']]) {
      db.prepare(
        'INSERT OR IGNORE INTO extensions (tenant_id,number,display_name) VALUES (1,?,?)',
      ).run(n, name);
    }
  });

  test('the option and the extension that starts with it are both in the menu', () => {
    const body = ivrCtx(setOptions([{ digit: '1', dest_type: 'extension', dest_id: extId }]));
    assert.match(body, /^exten => 1,1,/m, 'the option');
    assert.match(
      body,
      /^exten => 1001,1,NoOp\(dialled straight through\)\n(?: same => n,UserEvent\(IvrKey,[^\n]*\n)? same => n,Goto\(tenant-1,1001,1\)$/m,
      'and the extension, which used to be dropped for starting with 1',
    );
    assert.match(body, /^exten => 3001,1,NoOp\(dialled straight through\)/m);
    assert.match(body, /^exten => 900,1,NoOp\(dialled straight through\)/m);
  });

  test('the switch is told how long to wait after a 1, before anything listens for a key', () => {
    const body = ivrCtx(setOptions([{ digit: '1', dest_type: 'extension', dest_id: extId }]));
    // Two seconds, not Asterisk's five. At the top of `s`, ahead of the
    // greeting, so it governs the collection after Background as well as
    // after WaitExten.
    const at = body.indexOf('Set(TIMEOUT(digit)=2)');
    assert.ok(at > 0, 'the digit timeout is set');
    assert.ok(at < body.indexOf('Background('), 'and set before the greeting plays');
    // The file says which keys wait, so an operator hearing "1 is slow" can
    // find out why from the file itself.
    assert.match(body, /^; key 1 answers after the 2s digit timeout: an extension begins with each/m);
  });

  test("the wait is the menu's own setting", () => {
    db.prepare('UPDATE ivrs SET digit_timeout = 3 WHERE id = ?').run(ivrId);
    const body = ivrCtx(setOptions([{ digit: '1', dest_type: 'extension', dest_id: extId }]));
    assert.match(body, /Set\(TIMEOUT\(digit\)=3\)/);
    assert.match(body, /^; key 1 answers after the 3s digit timeout/m);
    db.prepare('UPDATE ivrs SET digit_timeout = 2 WHERE id = ?').run(ivrId);
  });

  test('only the keys an extension starts with are named as waiting', () => {
    const body = ivrCtx(
      setOptions([
        { digit: '9', dest_type: 'extension', dest_id: extId },
        { digit: '3', dest_type: 'hangup' },
        { digit: '2', dest_type: 'hangup' },
      ]),
    );
    // 900 starts with 9 and 3001 with 3. Nothing starts with 2, so 2 answers
    // at once and the note must not blame it -- naming every key on the menu
    // reads as "your whole menu is slow" when it is usually one key.
    assert.match(body, /^; keys 3, 9 answer after the 2s digit timeout/m);
    for (const n of ['900', '3001', '1001']) {
      assert.match(body, new RegExp(`^exten => ${n},1,NoOp\\(dialled straight through\\)`, 'm'), `${n} dials`);
    }
  });

  test('with direct dial off nothing is added and there is nothing to wait for', () => {
    db.prepare('UPDATE ivrs SET direct_dial = 0 WHERE id = ?').run(ivrId);
    const body = ivrCtx(setOptions([{ digit: '1', dest_type: 'extension', dest_id: extId }]));
    assert.doesNotMatch(body, /^exten => 1001,1,/m);
    assert.doesNotMatch(body, /^exten => 3001,1,/m);
    // A single key never has a longer match to wait for, so the wait is not
    // set -- and the note has nothing to say.
    assert.doesNotMatch(body, /TIMEOUT\(digit\)/);
    assert.doesNotMatch(body, /digit timeout/);
    db.prepare('UPDATE ivrs SET direct_dial = 1 WHERE id = ?').run(ivrId);
  });
});
