import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lastMail } from './helpers/mail.js';

/**
 * Telling somebody a voicemail is waiting for them.
 *
 * app_voicemail can send this email itself and deliberately is not asked to.
 * Its notification is fire-and-forget -- handed to a local MTA and forgotten,
 * with no record anywhere of whether it arrived. On a hosted platform "did
 * the customer get told" needs an answer, so the portal sends it through the
 * transport it already has: retries, a shared backoff, and a delivery status
 * somebody can look at and act on.
 *
 * Most of what is checked here is the ways that goes wrong quietly. A rescan
 * that re-sends a message already delivered. A first sweep against a spool
 * with a year of history in it. A mailbox whose recording is deleted the
 * moment it is emailed, on the strength of a mail driver that only wrote to
 * disk.
 */

let db;
let store;
let delivery;
let dir;
let outbox;

const boxOf = (mailbox) =>
  db.prepare('SELECT * FROM voicemail_boxes WHERE mailbox = ?').get(mailbox);

const leave = (box, over = {}) =>
  store.leaveSimulated({
    tenantId: box.tenant_id,
    box,
    callerName: 'Dana Whitfield',
    callerNumber: '2165550123',
    duration: 27,
    ...over,
  });

const sent = () => fs.readdirSync(outbox).filter((f) => f.endsWith('.eml'));

describe('emailing a voicemail on', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmmail-'));
    outbox = path.join(dir, 'outbox');
    process.env.DB_PATH = path.join(dir, 'v.db');
    process.env.VOICEMAIL_DIR = path.join(dir, 'spool');
    process.env.MAIL_DRIVER = 'file';
    process.env.MAIL_OUTBOX = outbox;
    delete process.env.PUBLIC_BASE_URL;

    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    store = await import('../src/services/voicemail-store.js');
    delivery = await import('../src/services/voicemail-delivery.js');

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')",
    ).run();
    db.prepare(
      `INSERT INTO voicemail_boxes (id,tenant_id,mailbox,name,pin,email,attach_audio,timezone)
       VALUES (1,1,'1001','Dana Whitfield','1234','dana@example.com',1,'America/New_York')`,
    ).run();
    // No address: nobody to tell, which is a state and not a failure.
    db.prepare(
      `INSERT INTO voicemail_boxes (id,tenant_id,mailbox,name,pin,email)
       VALUES (2,1,'1002','Nobody','1234','')`,
    ).run();
    // Set never to send the audio out.
    db.prepare(
      `INSERT INTO voicemail_boxes (id,tenant_id,mailbox,name,pin,email,attach_audio)
       VALUES (3,1,'1003','No Audio','1234','quiet@example.com',0)`,
    ).run();
  });

  beforeEach(() => {
    fs.rmSync(outbox, { recursive: true, force: true });
    // The spool too. It is the source of truth, so leaving a previous test's
    // audio in it means the next scan finds messages this test did not leave.
    fs.rmSync(process.env.VOICEMAIL_DIR, { recursive: true, force: true });
    db.prepare('DELETE FROM voicemail_messages').run();
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('a new message is queued for the person it was left for', () => {
    const msg = leave(boxOf('1001'));
    assert.equal(msg.delivered_to, 'dana@example.com');
    assert.equal(msg.delivery_status, 'pending');
  });

  test('a mailbox with no address queues nothing', () => {
    // Not a failure -- there is nobody to tell. It has to be distinguishable
    // from a delivery that has not been tried yet, or the sweep picks it up
    // forever and the screen reports it as waiting.
    const msg = leave(boxOf('1002'));
    assert.equal(msg.delivered_to, '');
    assert.equal(msg.delivery_status, '');
  });

  test('the message goes out with the recording attached', async () => {
    const msg = leave(boxOf('1001'));
    const out = await delivery.sweepDeliveries();
    assert.deepEqual({ due: out.due, sent: out.sent, failed: out.failed }, { due: 1, sent: 1, failed: 0 });

    const after = db.prepare('SELECT * FROM voicemail_messages WHERE id = ?').get(msg.id);
    // `filed`, not `sent`: the file driver wrote to disk and nothing carried
    // it anywhere. Saying otherwise would make a demo indistinguishable from
    // a working mail server.
    assert.equal(after.delivery_status, 'filed');
    assert.ok(after.delivered_at);

    const mail = lastMail(outbox);
    assert.equal(mail.headers.to, 'dana@example.com');
    // Still against the raw bytes, and correctly so: that an attachment is
    // present with the right filename is a fact about the wire format.
    assert.match(mail.raw, /filename=voicemail-2165550123-/);
    // The subject as a person reads it. It goes out MIME-encoded because of
    // the em dash, and this used to assert on that encoding -- which passes
    // for the wrong reason and breaks the day the copy changes length. The
    // sibling suite spent months red on exactly that.
    assert.match(mail.subject, /^Voicemail from Dana Whitfield \(2165550123\)/);
  });

  test('a mailbox set not to send audio says so instead of silently omitting it', () => {
    // "Not attached", with no explanation, reads as a broken system every
    // time. The person is owed the actual reason.
    const composed = delivery.composeVoicemailEmail(
      { delivered_to: 'quiet@example.com', box_name: 'No Audio', caller_id_num: '2165550123',
        duration: 27, received_at: '2026-08-19 13:00:00', attach_audio: 0 },
      { attachable: false, bytes: 0, reason: 'This mailbox is set not to send the recording by email.' },
    );
    assert.equal(composed.attachments.length, 0);
    assert.match(composed.text, /set not to send the recording by email/);
    // Who rang and how long they spoke is what somebody scanning an inbox
    // needs to decide whether to go and play it.
    assert.match(composed.subject, /Voicemail from 2165550123/);
    assert.match(composed.text, /Length: +0:27/);
  });

  test('a message is not emailed twice when the spool is walked again', async () => {
    // The failure this guards is loud and awful: the spool is rescanned every
    // sweep, and carrying the insert values across on conflict would set an
    // already-delivered message back to pending -- the same voicemail emailed
    // once a minute, forever, with the retry policy looking like it worked.
    const msg = leave(boxOf('1001'));
    await delivery.sweepDeliveries();
    assert.equal(sent().length, 1);

    store.scanSpool();
    const after = db.prepare('SELECT * FROM voicemail_messages WHERE id = ?').get(msg.id);
    assert.equal(after.delivery_status, 'filed', 'a rescan re-queued a delivered message');
    assert.deepEqual(await delivery.sweepDeliveries(), { due: 0, sent: 0, failed: 0, retrying: 0, skipped: 0 });
    assert.equal(sent().length, 1);
  });

  test('a spool full of old messages is indexed and nobody is emailed', async () => {
    // Meeting a switch that has been taking messages for a year. Every one of
    // them is new to the database, and treating "new to us" as "new" would
    // email a year of somebody's voicemail to them in a single pass.
    const box = boxOf('1001');
    const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
    leave(box, { receivedAt: old });
    db.prepare('DELETE FROM voicemail_messages').run();

    const found = store.scanSpool();
    assert.equal(found.indexed, 1, 'the message should still be indexed and playable');
    const row = db.prepare('SELECT * FROM voicemail_messages').get();
    assert.equal(row.delivery_status, '', 'a month-old message was queued for email');
    assert.deepEqual((await delivery.sweepDeliveries()).due, 0);
  });

  test('a message already listened to on a handset is not announced', async () => {
    // It is in Old because somebody played it. A notification for that is
    // late by definition.
    const box = boxOf('1001');
    const msg = leave(box);
    const from = path.join(process.env.VOICEMAIL_DIR, 'tenant-1', '1001');
    fs.mkdirSync(path.join(from, 'Old'), { recursive: true });
    for (const ext of ['wav', 'txt']) {
      fs.renameSync(path.join(from, 'INBOX', `${msg.msg_id}.${ext}`),
        path.join(from, 'Old', `${msg.msg_id}.${ext}`));
    }
    db.prepare('DELETE FROM voicemail_messages').run();

    store.scanSpool();
    assert.equal(db.prepare('SELECT * FROM voicemail_messages').get().delivery_status, '');
  });

  test('no mail transport is a state you can recover from, not a failure', async () => {
    const box = boxOf('1001');
    const msg = leave(box);
    process.env.MAIL_DRIVER = 'none';
    try {
      await delivery.sweepDeliveries();
    } finally {
      process.env.MAIL_DRIVER = 'file';
    }
    const after = db.prepare('SELECT * FROM voicemail_messages WHERE id = ?').get(msg.id);
    assert.equal(after.delivery_status, 'skipped');
    assert.match(after.delivery_error, /No mail transport/);

    // ...and redeliver picks it up once mail is set up, which is the whole
    // point of it being a separate state.
    delivery.redeliver(msg.id);
    assert.equal(
      db.prepare('SELECT delivery_status FROM voicemail_messages WHERE id=?').get(msg.id).delivery_status,
      'pending',
    );
    assert.equal((await delivery.sweepDeliveries()).sent, 1);
  });

  test('the simulated switch backdating a message does not email it either', () => {
    // The demo seed spreads messages across the last few weeks. Without the
    // same freshness rule the spool walk uses, seeding a deployment that has
    // real mail configured sends two dozen invented voicemails to whoever the
    // mailboxes point at.
    const old = new Date(Date.now() - 5 * 86_400_000).toISOString();
    assert.equal(leave(boxOf('1001'), { receivedAt: old }).delivery_status, '');
    assert.equal(leave(boxOf('1001')).delivery_status, 'pending');
  });

  test('redeliver refuses a message there is nowhere to send', () => {
    const msg = leave(boxOf('1002'));
    assert.throws(() => delivery.redeliver(msg.id), /no email address/);
  });

  test('the recording is not destroyed on the strength of a file driver', async () => {
    // delete_after_email is a real setting and the portal has to act on it,
    // because app_voicemail's own `delete=yes` fires when *it* sends the
    // notification and it is not sending one. But `filed` means a message was
    // written to a directory and nothing carried it anywhere -- destroying
    // the only copy of somebody's voicemail on that basis is indefensible.
    db.prepare('UPDATE voicemail_boxes SET delete_after_email = 1 WHERE id = 1').run();
    const msg = leave(boxOf('1001'));
    await delivery.sweepDeliveries();
    const after = db.prepare('SELECT * FROM voicemail_messages WHERE id = ?').get(msg.id);
    assert.equal(after.delivery_status, 'filed');
    assert.equal(after.status, 'stored', 'the audio was deleted after a send that never left the machine');
    assert.ok(fs.existsSync(path.join(process.env.VOICEMAIL_DIR, msg.path)));
    db.prepare('UPDATE voicemail_boxes SET delete_after_email = 0 WHERE id = 1').run();
  });

  test('the arrival time is read as the UTC it is stored as', () => {
    // Stored times are SQLite's datetime('now') -- UTC with no marker. Read as
    // local they land hours out, and a person then cannot match the email
    // against the entry in a list sorted by time.
    const shown = delivery.receivedIn('2026-08-19 17:30:00', 'America/New_York');
    assert.match(shown, /1:30/, `expected 1:30 PM EDT, got ${shown}`);
    assert.match(shown, /Aug 19/);
  });

  test('an unknown timezone does not stop the email', () => {
    assert.match(delivery.receivedIn('2026-08-19 17:30:00', 'Mars/Olympus'), /17:30:00 GMT/);
  });

  test('a length is read as a length', () => {
    assert.equal(delivery.duration(27), '0:27');
    assert.equal(delivery.duration(64), '1:04');
    assert.equal(delivery.duration(3849), '1:04:09');
    assert.equal(delivery.duration(0), '0:00');
  });

  test('a caller with no name or number is described, not left blank', () => {
    assert.equal(delivery.callerLabel({ caller_id_name: 'Dana', caller_id_num: '216' }), 'Dana (216)');
    assert.equal(delivery.callerLabel({ caller_id_num: '216' }), '216');
    assert.equal(delivery.callerLabel({}), 'an unknown caller');
  });
});

describe('passing a message on, and filing it', () => {
  let dir2;
  let db2;
  let store2;

  before(async () => {
    dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'vmmove-'));
    process.env.VOICEMAIL_DIR = path.join(dir2, 'spool');
    db2 = db;
    store2 = store;
  });

  after(() => fs.rmSync(dir2, { recursive: true, force: true }));

  const inSpool = (...p) => path.join(process.env.VOICEMAIL_DIR, ...p);

  test('saving a message moves the file, not just the row', () => {
    // The spool is what the handset reads. A save that left the file in INBOX
    // would show as saved in the portal and still new on the phone -- the two
    // disagreeing in the direction nobody checks.
    const msg = leave(boxOf('1001'));
    const after = store2.moveToFolder(msg, 'Old');
    assert.equal(after.folder, 'Old');
    assert.match(after.path, /\/Old\//);
    assert.ok(fs.existsSync(inSpool(after.path)), 'the audio did not move');
    assert.ok(!fs.existsSync(inSpool(msg.path)), 'the audio is still in INBOX');
    // The caller details go with it, or app_voicemail cannot read the message
    // back.
    assert.ok(fs.existsSync(inSpool(after.path).replace(/\.wav$/, '.txt')));
  });

  test('a move renumbers rather than overwriting what is already there', () => {
    // app_voicemail numbers per folder, so INBOX and Old each have their own
    // msg0000. Moving across without renumbering silently replaces whatever
    // sat at that number -- one message destroying another, with the row for
    // the lost one still on screen pointing at the survivor's audio.
    db2.prepare('DELETE FROM voicemail_messages').run();
    fs.rmSync(process.env.VOICEMAIL_DIR, { recursive: true, force: true });

    const first = leave(boxOf('1001'));
    const kept = store2.moveToFolder(first, 'Old');
    const second = leave(boxOf('1001'));
    assert.equal(second.msg_id, first.msg_id, 'the two should collide on number');

    const moved = store2.moveToFolder(second, 'Old');
    assert.notEqual(moved.path, kept.path);
    assert.ok(fs.existsSync(inSpool(kept.path)), 'the earlier saved message was overwritten');
    assert.ok(fs.existsSync(inSpool(moved.path)));
  });

  test('forwarding copies, so the message stays in your own inbox', () => {
    // A move is not what anybody means by forward, and it is only noticed
    // when they go looking for the message again.
    const mine = leave(boxOf('1001'));
    const copy = store2.copyToMailbox(mine, boxOf('1002'), { forwardedBy: 'Dana' });
    assert.equal(copy.box_id, boxOf('1002').id);
    assert.equal(copy.forwarded_by, 'Dana');
    assert.ok(fs.existsSync(inSpool(mine.path)), 'forwarding removed it from the sender');
    assert.ok(fs.existsSync(inSpool(copy.path)));
    // The caller travels, because who originally rang is the useful fact.
    assert.equal(copy.caller_id_num, mine.caller_id_num);
  });

  test('a forwarded copy is dated now, not when the original arrived', () => {
    // It is new to this person. Dated to the original it files below messages
    // they have already dealt with, and falls past the notify window unheard.
    const old = new Date(Date.now() - 6 * 86_400_000).toISOString();
    const mine = leave(boxOf('1001'), { receivedAt: old });
    // Forwarded to a mailbox that *has* an address, so "was the recipient
    // told" is a question with an answer.
    const copy = store2.copyToMailbox(mine, boxOf('1003'));
    assert.ok(new Date(copy.received_at).getTime() > Date.now() - 60_000);
    assert.equal(copy.delivery_status, 'pending', 'the recipient was not told about it');
  });

  test('a folder that is not one of app_voicemail\'s is refused', () => {
    const msg = leave(boxOf('1001'));
    assert.throws(() => store2.moveToFolder(msg, '../../etc'), /Not a voicemail folder/);
  });
});

describe('who forwarded a message survives the spool sweep', () => {
  test('the sweep does not wipe the attribution, and can be beaten to the insert', () => {
    // Forwarding writes the file and then indexes it; the sweep walks the same
    // directory every minute knowing nothing about who forwarded what.
    // Whichever gets there first wins the INSERT, so both orders have to work.
    fs.rmSync(process.env.VOICEMAIL_DIR, { recursive: true, force: true });
    db.prepare('DELETE FROM voicemail_messages').run();

    const mine = leave(boxOf('1001'));
    const copy = store.copyToMailbox(mine, boxOf('1003'), { forwardedBy: 'Dana Whitfield' });
    assert.equal(copy.forwarded_by, 'Dana Whitfield');

    // The sweep runs afterwards and must not clear it.
    store.scanSpool();
    assert.equal(
      db.prepare('SELECT forwarded_by FROM voicemail_messages WHERE id=?').get(copy.id).forwarded_by,
      'Dana Whitfield',
      'the sweep wiped the name off a forwarded message',
    );
  });
});

describe('a spool file the sweep cannot read', () => {
  test('one unreadable timestamp does not stop every other message being indexed', () => {
    // parseMessageInfo ran `new Date(NaN).toISOString()`, which throws, inside
    // the walk over every mailbox on the switch. One .txt with an origtime an
    // older Asterisk wrote differently, or a backup copied half way, and no
    // message on the platform gets indexed -- the inbox simply stops updating.
    fs.rmSync(process.env.VOICEMAIL_DIR, { recursive: true, force: true });
    db.prepare('DELETE FROM voicemail_messages').run();

    const good = leave(boxOf('1001'));
    const dir = path.dirname(path.join(process.env.VOICEMAIL_DIR, good.path));
    fs.writeFileSync(
      path.join(dir, 'msg0009.txt'),
      '[message]\norigmailbox=1001\ncallerid="X" <1>\norigtime=not-a-number\nduration=3\n',
    );
    fs.copyFileSync(path.join(process.env.VOICEMAIL_DIR, good.path), path.join(dir, 'msg0009.wav'));

    assert.doesNotThrow(() => store.scanSpool());
    assert.equal(
      db.prepare('SELECT count(*) AS n FROM voicemail_messages').get().n,
      2,
      'the bad file stopped the good one being indexed',
    );
  });

  test('a message with no readable time is dated now rather than dropped', () => {
    assert.equal(store.parseMessageInfo('origtime=not-a-number').origtime, null);
    assert.equal(store.parseMessageInfo('origtime=').origtime, null);
    assert.match(store.parseMessageInfo('origtime=1755600000').origtime, /^2025-/);
  });
});
