import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Texting somebody that a voicemail is waiting.
 *
 * `sms_notify` has been a column on voicemail_boxes since the schema was
 * written, collected on the Profile page, saved, and read by nothing. A
 * customer typed their mobile in and was never texted -- the same dead column
 * `transcribe` was.
 *
 * The part worth testing is not the sending. It is *which number it leaves
 * from*, and when not to send at all. A US long code that has not been
 * registered for messaging accepts the send and delivers nothing: the API
 * reports success, the portal reports success, and the customer never gets a
 * text. And a notification about a message from this morning, arriving now,
 * is worse than none -- the moment has passed and they were billed for the
 * reminder.
 */

let db;
let store;
let sms;
let provider;
let dir;

const boxOf = (mailbox) => db.prepare('SELECT * FROM voicemail_boxes WHERE mailbox = ?').get(mailbox);
const rowFor = (id) => db.prepare('SELECT * FROM voicemail_messages WHERE id = ?').get(id);
const leave = (box, over = {}) =>
  store.leaveSimulated({
    tenantId: box.tenant_id, box, callerName: 'Dana Whitfield', callerNumber: '2165550123',
    duration: 27, ...over,
  });

describe('voicemail by text', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmsms-'));
    process.env.DB_PATH = path.join(dir, 'v.db');
    process.env.VOICEMAIL_DIR = path.join(dir, 'spool');
    process.env.SMS_PROVIDER = 'simulated';
    delete process.env.SMS_FROM_NUMBER;

    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    store = await import('../src/services/voicemail-store.js');
    sms = await import('../src/services/voicemail-sms.js');
    provider = await import('../src/services/sms-provider.js');

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')",
    ).run();
    db.prepare(
      `INSERT INTO voicemail_boxes (id,tenant_id,mailbox,name,pin,sms_notify,timezone)
       VALUES (1,1,'1001','Dana','1234','+12165550199','America/New_York')`,
    ).run();
    db.prepare(
      `INSERT INTO voicemail_boxes (id,tenant_id,mailbox,name,pin,sms_notify)
       VALUES (2,1,'1002','No Text','1234','')`,
    ).run();
  });

  beforeEach(() => {
    fs.rmSync(process.env.VOICEMAIL_DIR, { recursive: true, force: true });
    db.prepare('DELETE FROM voicemail_messages').run();
    db.prepare('DELETE FROM dids').run();
    process.env.SMS_PROVIDER = 'simulated';
    delete process.env.SMS_FROM_NUMBER;
    delete process.env.VOICEMAIL_SMS_STALE_MINUTES;
    provider.resetSmsProvider();
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('a mailbox with a number queues a text; one without does not', () => {
    assert.equal(leave(boxOf('1001')).sms_status, 'pending');
    assert.equal(leave(boxOf('1002')).sms_status, '');
  });

  test('an old message found on the first sweep is not texted about', () => {
    // Texting the back catalogue when this is switched on is a carrier bill
    // and a phone full of buzzes about calls from last year.
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
    assert.equal(leave(boxOf('1001'), { receivedAt: old }).sms_status, '');
  });

  test('it sends, and records what number it went to', async () => {
    const msg = leave(boxOf('1001'));
    const out = await sms.sweepSms();
    assert.deepEqual({ due: out.due, sent: out.sent }, { due: 1, sent: 1 });
    const after = rowFor(msg.id);
    assert.equal(after.sms_status, 'sent');
    assert.equal(after.sms_to, '+12165550199');
  });

  test('a message too old to be worth a text is skipped, and says so', async () => {
    // Unlike an email, a text that arrives an hour late is worse than one that
    // never arrives: the person has already dealt with it or already missed
    // the moment, and the message is now noise they paid for.
    process.env.VOICEMAIL_SMS_STALE_MINUTES = '30';
    const msg = leave(boxOf('1001'));
    db.prepare('UPDATE voicemail_messages SET received_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 120 * 60_000).toISOString(), msg.id);

    await sms.sweepSms();
    const after = rowFor(msg.id);
    assert.equal(after.sms_status, 'skipped');
    assert.match(after.sms_error, /minutes old/);
  });

  test('with no provider it is skipped, not failed', async () => {
    process.env.SMS_PROVIDER = 'off';
    provider.resetSmsProvider();
    const msg = leave(boxOf('1001'));
    await sms.sweepSms();
    assert.equal(rowFor(msg.id).sms_status, 'skipped');
    assert.match(rowFor(msg.id).sms_error, /No SMS provider/);
  });

  test('the text goes out from a number registered for messaging, or none', () => {
    // The expensive one, and it is silent: a US long code that has not been
    // registered for messaging accepts the send and delivers nothing. Owning
    // the number is not the same as being able to text from it.
    db.prepare(
      "INSERT INTO dids (id,reseller_id,tenant_id,e164,status,sms_enabled) VALUES (1,1,1,'+12165550100','active',0)",
    ).run();
    assert.equal(provider.senderFor(1), null, 'an unregistered number was used to send from');

    db.prepare('UPDATE dids SET sms_enabled = 1 WHERE id = 1').run();
    assert.equal(provider.senderFor(1), '+12165550100');
  });

  test("a platform number is the fallback when the account has none", () => {
    process.env.SMS_FROM_NUMBER = '+15551234567';
    assert.equal(provider.senderFor(1), '+15551234567');
    // ...and the account's own still wins, because a customer should see a
    // number they recognise, and carriers filter on the sender.
    db.prepare(
      "INSERT INTO dids (id,reseller_id,tenant_id,e164,status,sms_enabled) VALUES (2,1,1,'+12165550100','active',1)",
    ).run();
    assert.equal(provider.senderFor(1), '+12165550100');
  });

  test('the text says who rang and how long, in one segment', () => {
    // A long code splits at 160 characters and is billed per segment, so a
    // transcript pasted in whole turns one notification into six -- a bill,
    // and six separate buzzes.
    const text = sms.composeSms({
      caller_id_name: 'Dana Whitfield',
      caller_id_num: '2165550123',
      duration: 27,
      received_at: '2026-08-19 17:30:00',
      box_timezone: 'America/New_York',
      transcript: 'Hi it is Dana, calling about the order that went out last week, the second box never arrived, could you ring me back before Friday, thanks very much indeed',
    });
    assert.ok(text.length <= 160, `${text.length} characters: ${text}`);
    assert.match(text, /Dana Whitfield/);
    assert.match(text, /0:27/);
    // The transcript is trimmed rather than dropped -- its first line is the
    // whole reason somebody in a meeting reads the text.
    assert.match(text, /"Hi it is Dana/);
    assert.match(text, /\.\.\."$/);
  });

  test('with no transcript it is still a useful message', () => {
    const text = sms.composeSms({
      caller_id_num: '2165550123', duration: 27,
      received_at: '2026-08-19 17:30:00', box_timezone: 'America/New_York',
    });
    assert.match(text, /Voicemail from 2165550123/);
    assert.ok(!text.includes('"'));
  });
});
