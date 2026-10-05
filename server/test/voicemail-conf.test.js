import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The mailboxes, as the switch sees them.
 *
 * Nothing generated voicemail.conf. The dialplan emitted
 * `VoiceMail(1001@tenant-3,u)` for every line with voicemail switched on,
 * extconfig.conf pointed app_voicemail at a `voicemail` realtime view, and
 * schema.sql had dropped that view -- so the switch had no mailbox called 1001
 * in any context. A caller was invited to leave a message and the channel hung
 * up on them mid-sentence, and the portal's inbox stayed empty because nothing
 * was ever written to the spool it reads.
 *
 * So most of what is checked here is the shape of one line. A mailbox line is
 * comma-separated with pipe-separated options inside its fifth field, and
 * every field that can carry a customer's typing is a field that can shift
 * every other field along -- quietly, into a file app_voicemail loads without
 * complaint.
 */

let db;
let asterisk;
let voicemail;
let dir;

const mailboxLines = (conf) => conf.split('\n').filter((l) => / => /.test(l));
const lineFor = (conf, mailbox) => mailboxLines(conf).find((l) => l.startsWith(`${mailbox} => `));

describe('voicemail.conf', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmconf-'));
    process.env.DB_PATH = path.join(dir, 'v.db');
    process.env.VOICEMAIL_DIR = path.join(dir, 'spool');
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    asterisk = await import('../src/services/asterisk.js');
    voicemail = await import('../src/services/voicemail.js');

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')",
    ).run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (2,1,'Other','other','o.x')",
    ).run();
    // Cancelled: its mailboxes must not be on the switch at all.
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,status) VALUES (3,1,'Gone','gone','g.x','cancelled')",
    ).run();

    db.prepare(
      `INSERT INTO extensions (id,tenant_id,number,display_name,voicemail_enabled)
       VALUES (1,1,'1001','Dana Whitfield',1)`,
    ).run();
    db.prepare(
      `INSERT INTO extensions (id,tenant_id,number,display_name,voicemail_enabled)
       VALUES (2,1,'1002','No Mailbox',0)`,
    ).run();

    db.prepare(
      `INSERT INTO voicemail_boxes (tenant_id,extension_id,mailbox,name,pin,email,timezone,
                                    say_caller_id,delete_after_email,max_messages,max_seconds)
       VALUES (1,1,'1001','Dana Whitfield','1234','dana@example.com','America/Chicago',1,0,50,240)`,
    ).run();
    // A general mailbox with a comma in its name and no extension behind it.
    db.prepare(
      `INSERT INTO voicemail_boxes (tenant_id,mailbox,name,pin)
       VALUES (1,'2000','Sales, general','9911')`,
    ).run();
    // Same mailbox number on another account -- the case the context exists for.
    db.prepare(
      `INSERT INTO voicemail_boxes (tenant_id,mailbox,name,pin) VALUES (2,'1001','Theirs','4321')`,
    ).run();
    db.prepare(
      `INSERT INTO voicemail_boxes (tenant_id,mailbox,name,pin) VALUES (3,'5000','Cancelled','1111')`,
    ).run();
    // Retired, so it should not be on the switch either.
    db.prepare(
      `INSERT INTO voicemail_boxes (tenant_id,mailbox,name,pin,status)
       VALUES (1,'2999','Retired','2222','disabled')`,
    ).run();

    db.prepare(
      `INSERT INTO devices (tenant_id,extension_id,label,kind,sip_username,sip_password,
                            transport,codecs,max_contacts,status)
       VALUES (1,1,'Desk','desk','acme1001','s3cret','transport-udp','ulaw',1,'active')`,
    ).run();
    db.prepare(
      `INSERT INTO devices (tenant_id,extension_id,label,kind,sip_username,sip_password,
                            transport,codecs,max_contacts,status)
       VALUES (1,2,'Desk2','desk','acme1002','s3cret2','transport-udp','ulaw',1,'active')`,
    ).run();
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('every active mailbox is in its own account context', () => {
    const conf = asterisk.renderVoicemailConf();
    const acme = conf.slice(conf.indexOf('[tenant-1]'), conf.indexOf('[tenant-2]'));
    const other = conf.slice(conf.indexOf('[tenant-2]'));

    assert.match(acme, /^1001 => /m);
    assert.match(acme, /^2000 => /m);
    assert.match(other, /^1001 => /m);
    // Two accounts, both with a mailbox 1001. The context is the only thing
    // keeping them apart, which is why VoiceMail() always names one.
    assert.equal(mailboxLines(conf).filter((l) => l.startsWith('1001 => ')).length, 2);
  });

  test('a cancelled account has no mailboxes on the switch', () => {
    // The point of cancelling. A stale context would go on taking messages
    // for a customer who has stopped paying.
    const conf = asterisk.renderVoicemailConf();
    assert.ok(!conf.includes('[tenant-3]'));
    assert.ok(!lineFor(conf, '5000'));
  });

  test('a disabled mailbox is not generated', () => {
    assert.ok(!lineFor(asterisk.renderVoicemailConf(), '2999'));
  });

  test('a comma in the name does not shift every field along', () => {
    // "Sales, general" is a reasonable thing to type. Left alone it makes the
    // email field "general", the pager field the options, and a mailbox with
    // no options at all -- and app_voicemail loads it without a word.
    const line = lineFor(asterisk.renderVoicemailConf(), '2000');
    const fields = line.split(' => ')[1].split(',');
    assert.equal(fields.length, 5, `expected 5 fields, got: ${line}`);
    assert.equal(fields[0], '9911');
    assert.equal(fields[1], 'Sales general');
    assert.match(fields[4], /^tz=/);
  });

  test('the email field is empty, because the portal sends the mail', () => {
    // Both would send. A customer with an address in voicemail.conf and the
    // same address on the box gets two emails per message, and only one of
    // them has a delivery status anywhere in this system.
    const line = lineFor(asterisk.renderVoicemailConf(), '1001');
    const fields = line.split(' => ')[1].split(',');
    assert.equal(fields[2], '', 'app_voicemail must not be given an address to mail');
    assert.ok(!asterisk.renderVoicemailConf().includes('dana@example.com'));
    // And the general default agrees, for a mailbox made outside the portal.
    assert.match(asterisk.renderVoicemailConf(), /^attach=no$/m);
  });

  test('a person can forward a message to a colleague from the menu', () => {
    // This assertion used to read `sendvoicemail=no`, in the test above,
    // offered as evidence that the portal rather than Asterisk sends the
    // email. That was wrong twice over: `attach` is the setting about email,
    // and `sendvoicemail` is about a person passing a recording to somebody
    // else on the same switch. The mistake was in a comment, in the config,
    // and pinned here -- which is how it survived.
    assert.match(asterisk.renderVoicemailConf(), /^sendvoicemail=yes$/m);
  });

  test('a caller can hear their message back before leaving it', () => {
    // Its absence is noticed by the caller and not by the customer: you
    // cannot fix the message you fumbled, and nobody rings back to say so.
    assert.match(asterisk.renderVoicemailConf(), /^review=yes$/m);
  });

  test("the mailbox's own settings reach the line", () => {
    const options = lineFor(asterisk.renderVoicemailConf(), '1001').split(',')[4].split('|');
    assert.ok(options.includes('maxmsg=50'));
    assert.ok(options.includes('maxsecs=240'));
    assert.ok(options.includes('saycid=yes'));
    assert.ok(options.includes('delete=no'));
  });

  test('a timezone becomes a zonemessages entry, once per zone', () => {
    // tz= names an entry in [zonemessages], not a timezone. A line pointing
    // at a zone that was never defined falls back to the server clock, so a
    // message left at 9am is read back in whatever the switch runs in.
    const conf = asterisk.renderVoicemailConf();
    const zones = conf.slice(conf.indexOf('[zonemessages]'), conf.indexOf('[tenant-1]'));
    assert.match(zones, /^america_chicago=America\/Chicago\|/m);
    assert.match(zones, /^america_new_york=America\/New_York\|/m);
    // Three mailboxes default to New York; one stanza, not three.
    assert.equal(zones.split('\n').filter((l) => l.startsWith('america_new_york=')).length, 1);

    for (const line of mailboxLines(conf)) {
      const tz = /tz=([a-z0-9_]+)/.exec(line)[1];
      assert.match(zones, new RegExp(`^${tz}=`, 'm'), `${tz} is used but never defined`);
    }
  });

  test('a PIN that is not digits becomes a mailbox nobody can enter', () => {
    // Not a weaker PIN -- an unenterable one. The alternative is an empty
    // first field, which is a mailbox that opens for anybody who presses #.
    db.prepare("UPDATE voicemail_boxes SET pin = '' WHERE tenant_id = 2").run();
    const conf = asterisk.renderVoicemailConf();
    assert.match(lineFor(conf.slice(conf.indexOf('[tenant-2]')), '1001'), /=> -,/);
    db.prepare("UPDATE voicemail_boxes SET pin = '4321' WHERE tenant_id = 2").run();
  });

  test('a handset PIN change is not reverted by the next sync', () => {
    // passwordlocation=spooldir keeps the new PIN out of the generated file,
    // so regeneration cannot revert it. This is the other half: without the
    // read-back the portal goes on showing a PIN that no longer opens the
    // mailbox, and an administrator reads it out to somebody.
    assert.match(asterisk.renderVoicemailConf(), /^passwordlocation=spooldir$/m);

    const box = path.join(process.env.VOICEMAIL_DIR, 'tenant-1', '1001');
    fs.mkdirSync(box, { recursive: true });
    fs.writeFileSync(path.join(box, 'secret.conf'), '[general]\npassword=778899\n');

    // Every active mailbox is looked at now, not only the ones the switch has
    // already written a file for -- the rest get theirs seeded, so the two
    // sides agree from the start rather than while a fallback happens to hold.
    const first = voicemail.reconcilePins();
    assert.equal(first.adopted, 1, 'the handset change should be learned');
    assert.match(lineFor(asterisk.renderVoicemailConf(), '1001'), /=> 778899,/);

    // Idempotent: a second pass has nothing to learn, nothing to write, and
    // nothing to complain about.
    assert.deepEqual(voicemail.reconcilePins(), {
      checked: first.checked,
      adopted: 0,
      pushed: 0,
      failure: null,
    });
  });

  test('a secret.conf that is not a PIN leaves the working one alone', () => {
    const box = path.join(process.env.VOICEMAIL_DIR, 'tenant-1', '1001');
    fs.writeFileSync(path.join(box, 'secret.conf'), '[general]\npassword=\n');
    voicemail.reconcilePins();
    assert.match(lineFor(asterisk.renderVoicemailConf(), '1001'), /=> 778899,/);
  });

  test('the PIN is stored encrypted and decrypted on the way out', () => {
    // The file needs the digits -- app_voicemail cannot decrypt. The database
    // must not have them.
    const stored = db.prepare('SELECT pin FROM voicemail_boxes WHERE tenant_id=1 AND mailbox=?').get('1001').pin;
    assert.match(stored, /^enc:v1:/, 'the PIN was written to the database in clear');
    assert.match(lineFor(asterisk.renderVoicemailConf(), '1001'), /=> 778899,/);
  });
});

describe('pressing 0, calling back, and the directory', () => {
  test('every mailbox names one operator context, whatever it was reached from', () => {
    // VoiceMail() is generated in seven places. Left to the default,
    // app_voicemail looks for `o` in whichever context the caller came from,
    // so "press 0" would work from a line's own mailbox and do nothing from a
    // ring group's fallback, an IVR, or a DID dropping into a general box.
    const conf = asterisk.renderVoicemailConf();
    for (const line of mailboxLines(conf)) {
      assert.match(line, /exitcontext=vm-operator-\d+/, `no operator context on: ${line}`);
    }
    assert.match(conf, /^operator=yes$/m);
  });

  test('the operator context exists even when no operator is configured', () => {
    // Without an `o` extension anywhere, Asterisk plays "sorry" and drops the
    // caller back at the beep having explained nothing. The context is always
    // generated so there is always an answer.
    const dialplan = asterisk.renderDialplan(1);
    assert.match(dialplan, /^\[vm-operator-1\]$/m);
    const ctx = dialplan.slice(dialplan.indexOf('[vm-operator-1]'));
    assert.match(ctx, /^exten => o,1,/m);
    assert.match(ctx, /no operator configured/);
  });

  test('pressing * at any greeting asks which mailbox, then the PIN, from any phone', () => {
    // app_voicemail listens for `*` only when the exit context has an `a`
    // extension, and then jumps to it -- nothing built in logs anybody in.
    // No `a` was generated, on the belief that `*` reached the login by
    // itself, so `*` was ignored at every greeting on the platform: no way
    // to re-record a group's or a menu's greeting by ringing it from outside,
    // and no way to check your own messages by ringing your own line.
    const dialplan = asterisk.renderDialplan(1);
    const ctx = dialplan.slice(dialplan.indexOf('[vm-operator-1]'), dialplan.indexOf('\n[', dialplan.indexOf('[vm-operator-1]') + 1));
    // No mailbox on the call: the box is asked for, so ringing the main
    // number is enough to reach any box on the account -- *98 from anywhere.
    // No `s`: the PIN is the whole of the access control from any phone in
    // the world, and skipping it would make every greeting a door into
    // somebody's messages.
    assert.match(ctx, /^exten => a,1,NoOp\([^\n]*\*[^\n]*\)\n same => n,Playback\(please-enter-your&vm-extension&vm-then-pound\)\n same => n,VMAuthenticate\(@tenant-1,s\)\n same => n,VoiceMailMain\(\$\{AUTH_MAILBOX\}@\$\{AUTH_CONTEXT\},s\)\n same => n,Hangup\(\)$/m);
    // Not app_voicemail's own "Comedian Mail" prompt: ours, then its login
    // with the prompt silenced, then the mailbox it verified. The PIN is
    // skipped only there, never on a mailbox pre-filled by the dialplan.
    assert.doesNotMatch(ctx, /VoiceMailMain\(@tenant-1[,)]/);
    // And it is in the one context every mailbox names as its exit -- so it
    // is reached from a line's greeting, a group's fallback and a menu's
    // leave-a-message alike.
    for (const line of mailboxLines(asterisk.renderVoicemailConf())) {
      assert.match(line, /exitcontext=vm-operator-\d+/);
    }
  });

  test('the mailbox asked for is looked up in the account the caller rang, and no other', () => {
    // Acme and Other both have a mailbox 1001. `@tenant-<id>` is the voicemail
    // context app_voicemail searches, and nothing else: a caller who reached
    // Acme's greeting and keys 1001 gets Acme's 1001, and a box that exists
    // only on Other's account is "no such mailbox" to them, PIN or no PIN.
    // Every login door on the platform names the account it was rendered
    // for, and no door is rendered without one.
    for (const tenantId of [1, 2]) {
      const lines = asterisk.renderDialplan(tenantId).split('\n');
      const doors = lines
        .map((l, i) => [l, i])
        .filter(([l]) => /VoiceMailMain\(|VMAuthenticate\(/.test(l));
      assert.ok(doors.length >= 4, `account ${tenantId} should have *97, *98<ext>, *98 and the * door`);
      for (const [line, i] of doors) {
        // A mailbox asked for is verified by VMAuthenticate in this account's
        // context, and the VoiceMailMain after it opens only what was
        // verified: the context it carries is the one VMAuthenticate set.
        if (/VoiceMailMain\(\$\{AUTH_MAILBOX\}@\$\{AUTH_CONTEXT\},s\)$/.test(line)) {
          assert.ok(
            lines[i - 1].endsWith(`VMAuthenticate(@tenant-${tenantId},s)`),
            `an unverified door: ${lines[i - 1]} / ${line}`,
          );
          continue;
        }
        // endsWith rather than a regex: *97's argument carries CALLERID(num),
        // whose own parenthesis is what a "no ) inside" pattern trips on.
        const named = line.endsWith(`@tenant-${tenantId})`) || line.endsWith(`@tenant-${tenantId},s)`);
        assert.ok(named, `a door into the wrong account, or none: ${line}`);
        assert.equal((line.match(/@tenant-/g) || []).length, 1, `two accounts on one door: ${line}`);
      }
    }
    // The file agrees: one 1001 in each account's own section.
    const conf = asterisk.renderVoicemailConf();
    const section = (id) => conf.slice(conf.indexOf(`[tenant-${id}]`), conf.indexOf('\n[', conf.indexOf(`[tenant-${id}]`) + 1));
    assert.match(section(1), /^1001 => /m);
    assert.match(section(2), /^1001 => /m);
  });

  test('with one configured, 0 reaches it', () => {
    db.prepare("UPDATE tenants SET operator_type='extension', operator_id=2 WHERE id=1").run();
    const ctx = asterisk.renderDialplan(1).slice(asterisk.renderDialplan(1).indexOf('[vm-operator-1]'));
    assert.match(ctx, /Goto\(tenant-1,1002,1\)/);
    db.prepare("UPDATE tenants SET operator_type='', operator_id=NULL WHERE id=1").run();
  });

  test('calling back from the menu cannot reach an outside number', () => {
    // The expensive one. The obvious context to name is `tenant-<id>`, which
    // carries the outbound patterns -- so a callback to whoever last rang
    // would place a real PSTN call, billed to the customer, authorised by a
    // four-digit PIN on a mailbox reachable from any phone in the world.
    const conf = asterisk.renderVoicemailConf();
    for (const line of mailboxLines(conf)) {
      assert.match(line, /callback=vm-callback-\d+/);
      assert.ok(!/callback=tenant-/.test(line), 'callback points at the context that can dial out');
    }

    const dialplan = asterisk.renderDialplan(1);
    const from = dialplan.indexOf('[vm-callback-1]');
    const ctx = dialplan.slice(from, dialplan.indexOf('\n[', from + 1));
    // Extensions listed one by one. A pattern loose enough to cover them
    // would also cover a PSTN number of the same length.
    assert.match(ctx, /^exten => 1001,1,Goto\(tenant-1,1001,1\)$/m);
    assert.match(ctx, /^exten => 1002,1,Goto\(tenant-1,1002,1\)$/m);
    // ...and everything else is refused out loud, not by falling through.
    assert.match(ctx, /callback refused/);
    assert.ok(!/Goto\(outbound/.test(ctx), 'the callback context can reach the outbound dialplan');
  });

  test('the directory is reachable, and reads the extension out', () => {
    const dialplan = asterisk.renderDialplan(1);
    assert.match(dialplan, /exten => \*411,1,NoOp\(Company directory\)/);
    // `f` matches on a first name too -- a caller told "Dana in accounts" has
    // no surname to spell. `e` reads the extension out, so the directory is
    // something people learn a number from rather than a one-time transfer.
    assert.match(dialplan, /Directory\(tenant-1,tenant-1,fe\)/);
    // Named as well as numbered, so an IVR can point at it.
    assert.match(dialplan, /^exten => directory,1,Goto\(\*411,1\)$/m);
    // And it says goodbye rather than falling off the end in silence.
    const at = dialplan.indexOf('exten => *411');
    assert.match(dialplan.slice(at, at + 300), /Playback\(vm-goodbye\)/);
  });
});

describe('the message-waiting lamp', () => {
  test('a line with a mailbox gets one, and a line without does not', () => {
    // The shipped Yealink provisioning template sets account.1.subscribe_mwi=1,
    // so the handset asks. Without mailboxes= Asterisk answers that it knows
    // of no such mailbox and the lamp stays dark however many messages wait --
    // which reads to the customer as voicemail not working at all.
    const conf = asterisk.renderPjsipConf(1);
    const withBox = conf.slice(conf.indexOf('[acme1001]'), conf.indexOf('; Desk2'));
    const without = conf.slice(conf.indexOf('; Desk2'));

    assert.match(withBox, /^mailboxes=1001@tenant-1$/m);
    // Set on the endpoint (solicited, for a phone that subscribes) and on the
    // AOR (unsolicited, for one that does not).
    assert.equal(withBox.split('\n').filter((l) => l === 'mailboxes=1001@tenant-1').length, 2);
    assert.match(withBox, /^mwi_subscribe_replaces_unsolicited=yes$/m);
    assert.ok(!/^mailboxes=/m.test(without), 'a line with no mailbox must not claim one');
  });

  test('the realtime views agree with the generated file', () => {
    // Both are ways to configure the same switch. One carrying MWI and the
    // other not is how a deployment ends up depending on which was used.
    const rows = db.prepare('SELECT id, mailboxes FROM ps_endpoints ORDER BY id').all();
    assert.deepEqual(rows, [
      { id: 'acme1001', mailboxes: '1001@tenant-1' },
      { id: 'acme1002', mailboxes: '' },
    ]);
    assert.deepEqual(db.prepare('SELECT id, mailboxes FROM ps_aors ORDER BY id').all(), rows);
  });

  test('the dropped realtime view is not mapped in extconfig.conf', () => {
    // It was: `voicemail => odbc,portal`, pointing at a view schema.sql
    // explicitly drops. Every VoiceMail() reached a mailbox that did not
    // exist, and nothing anywhere said so.
    const conf = fs.readFileSync(
      path.join(import.meta.dirname, '..', '..', 'deploy', 'asterisk', 'extconfig.conf'),
      'utf8',
    );
    const active = conf
      .split('\n')
      .filter((l) => l.trim() && !l.trim().startsWith(';'))
      .join('\n');
    assert.ok(!/^voicemail\s*=>/m.test(active), 'app_voicemail is pointed at a view that does not exist');
    assert.ok(!/^ps_auths\s*=>/m.test(active), 'ps_auths is pointed at a view that does not exist');
  });
});
