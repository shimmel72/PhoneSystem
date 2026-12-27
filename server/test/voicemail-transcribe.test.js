import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { lastMail } from './helpers/mail.js';

let openWords;

/**
 * Reading a voicemail out into text.
 *
 * Two things here are worth more than the transcription itself.
 *
 * The *status*. An empty transcript has four separate causes -- this mailbox
 * does not ask for one, the platform has no provider, the recording was
 * silence, the service refused it -- and each needs a different person to do
 * a different thing. Collapsing them into a blank field is how
 * "transcription does not work" becomes a support ticket nobody can act on.
 *
 * The *ordering*. The transcript is most of what makes the notification email
 * worth reading, so the email waits for it -- but only so long. A
 * transcription service that is down must not sit on somebody's voicemail for
 * an afternoon, and the bound on that is checked here because nothing about
 * it is visible until it goes wrong.
 */

let db;
let store;
let delivery;
let transcribe;
let provider;
let dir;
let outbox;
let fake;
let fakeUrl;
let served;

const boxOf = (mailbox) => db.prepare('SELECT * FROM voicemail_boxes WHERE mailbox = ?').get(mailbox);
const leave = (box, over = {}) =>
  store.leaveSimulated({
    tenantId: box.tenant_id, box, callerName: 'Dana Whitfield', callerNumber: '2165550123',
    duration: 27, ...over,
  });
const words = (id) => openWords(rowFor(id).transcript);
const rowFor = (id) => db.prepare('SELECT * FROM voicemail_messages WHERE id = ?').get(id);

/** Set to make the stand-in provider answer with something other than text. */
let reply;

// At the top level rather than inside a describe. A describe's `after` runs
// when that describe finishes, which is before the next one starts -- so a
// server opened in the first suite's `before` is already closed by the time
// the second suite asks for it, and every request fails with "fetch failed".
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmtext-'));
  outbox = path.join(dir, 'outbox');
  process.env.DB_PATH = path.join(dir, 'v.db');
  process.env.VOICEMAIL_DIR = path.join(dir, 'spool');
  process.env.MAIL_DRIVER = 'file';
  process.env.MAIL_OUTBOX = outbox;
  process.env.TRANSCRIPTION_PROVIDER = 'simulated';
  delete process.env.PUBLIC_BASE_URL;

  // A stand-in for whatever the deployment points at. Every provider worth
  // using speaks this shape, which is the reason there is one driver rather
  // than one per vendor -- so the driver is tested against the shape.
  fake = http.createServer((req, res) => {
    served.push({ url: req.url, auth: req.headers.authorization });
    const answer = reply ?? { status: 200, body: JSON.stringify({ text: 'hello, it is Dana' }) };
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(answer.body);
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  fakeUrl = `http://127.0.0.1:${fake.address().port}/v1/audio/transcriptions`;
});

after(async () => {
  await new Promise((r) => fake.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('transcribing a voicemail', () => {
  before(async () => {
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    store = await import('../src/services/voicemail-store.js');
    delivery = await import('../src/services/voicemail-delivery.js');
    transcribe = await import('../src/services/voicemail-transcribe.js');
    ({ openWords } = await import('../src/services/private-words.js'));
    provider = await import('../src/services/transcription.js');

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')",
    ).run();
    db.prepare(
      `INSERT INTO voicemail_boxes (id,tenant_id,mailbox,name,pin,email,transcribe)
       VALUES (1,1,'1001','Dana','1234','dana@example.com',1)`,
    ).run();
    // Same account, no transcription asked for.
    db.prepare(
      `INSERT INTO voicemail_boxes (id,tenant_id,mailbox,name,pin,email,transcribe)
       VALUES (2,1,'1002','Quiet','1234','quiet@example.com',0)`,
    ).run();
  });

  beforeEach(() => {
    served = [];
    reply = undefined;
    fs.rmSync(outbox, { recursive: true, force: true });
    fs.rmSync(process.env.VOICEMAIL_DIR, { recursive: true, force: true });
    db.prepare('DELETE FROM voicemail_messages').run();
    process.env.TRANSCRIPTION_PROVIDER = 'simulated';
    delete process.env.TRANSCRIPTION_URL;
    delete process.env.VOICEMAIL_TRANSCRIPT_HOLD_MINUTES;
    provider.resetTranscriptionProvider();
  });

  test('a mailbox that asks for it queues; one that does not, does not', () => {
    assert.equal(leave(boxOf('1001')).transcript_status, 'pending');
    assert.equal(leave(boxOf('1002')).transcript_status, '');
  });

  test('an old message found on the first sweep is not transcribed', () => {
    // Transcribing the back catalogue when this is switched on is a provider
    // bill for text nobody asked for and nobody will read.
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
    assert.equal(leave(boxOf('1001'), { receivedAt: old }).transcript_status, '');
  });

  test('the text is stored, with which provider produced it', async () => {
    const msg = leave(boxOf('1001'));
    const out = await transcribe.sweepTranscripts();
    assert.deepEqual({ due: out.due, done: out.done, failed: out.failed }, { due: 1, done: 1, failed: 0 });

    const after = rowFor(msg.id);
    assert.equal(after.transcript_status, 'done');
    assert.ok(after.transcript.length > 10, 'no text was stored');
    assert.equal(after.transcript_provider, 'simulated');
    assert.equal(after.transcript_error, '');
  });

  test('with no provider it is skipped, and recoverable', async () => {
    // Not a failure of this message -- there is nothing to fail with. Its own
    // state so it can be picked up if a provider is configured later.
    process.env.TRANSCRIPTION_PROVIDER = 'off';
    provider.resetTranscriptionProvider();
    const msg = leave(boxOf('1001'));
    await transcribe.sweepTranscripts();
    assert.equal(rowFor(msg.id).transcript_status, 'skipped');
    assert.match(rowFor(msg.id).transcript_error, /No transcription provider/);

    process.env.TRANSCRIPTION_PROVIDER = 'simulated';
    provider.resetTranscriptionProvider();
    transcribe.retranscribe(msg.id);
    assert.equal((await transcribe.sweepTranscripts()).done, 1);
    assert.ok(rowFor(msg.id).transcript);
  });

  test('a very long message is skipped rather than billed for', async () => {
    // The twenty-minute message from somebody who did not hang up: the most
    // expensive to transcribe and the least likely to be read.
    process.env.VOICEMAIL_TRANSCRIBE_MAX_SECONDS = '60';
    const msg = leave(boxOf('1001'), { duration: 900 });
    await transcribe.sweepTranscripts();
    delete process.env.VOICEMAIL_TRANSCRIBE_MAX_SECONDS;
    assert.equal(rowFor(msg.id).transcript_status, 'skipped');
    assert.match(rowFor(msg.id).transcript_error, /past the .* limit/);
  });

  test('a missing recording fails once and says why', async () => {
    const msg = leave(boxOf('1001'));
    fs.unlinkSync(path.join(process.env.VOICEMAIL_DIR, msg.path));
    await transcribe.sweepTranscripts();
    assert.equal(rowFor(msg.id).transcript_status, 'failed');
    assert.match(rowFor(msg.id).transcript_error, /could not be read from the switch/);
  });

  test('the transcript reaches the notification email', async () => {
    // The reason the email waits for it at all.
    //
    // Asserted against the *decoded* body, not the file. This test spent a
    // long time red for no reason: the transcript was in the email, correct
    // and complete, and quoted-printable had wrapped the line after "as best "
    // so the phrase was unmatchable as raw bytes. Reading the wire format and
    // calling it the message is the bug, and it is in the test rather than in
    // anything a customer would see. See test/helpers/mail.js.
    const msg = leave(boxOf('1001'));
    await transcribe.sweepTranscripts();
    await delivery.sweepDeliveries();

    const mail = lastMail(outbox);
    assert.match(mail.text, /as best a machine could make out/);
    // The whole transcript, not the first clause. Checking a fragment was the
    // other half of the same weakness -- a short one happens to survive the
    // encoding, so it passed while the assertion beside it failed.
    assert.ok(
      mail.text.includes(words(msg.id)),
      'the transcript is not in the email in full',
    );
  });

  test('and the subject reads as words, not as an encoded header', async () => {
    // The other encoding between the message and the person. A subject with
    // an em-dash in it goes out as =?UTF-8?Q?...?= across folded lines, so
    // "does the subject say who rang" cannot be answered by matching the file
    // either -- and a test that did would break the first time somebody put a
    // curly quote in the copy.
    leave(boxOf('1001'));
    await transcribe.sweepTranscripts();
    await delivery.sweepDeliveries();

    const mail = lastMail(outbox);
    assert.match(mail.subject, /Voicemail from Dana Whitfield \(2165550123\)/);
    assert.match(mail.subject, /0:27/);
    assert.ok(!mail.subject.includes('=?UTF-8?'), 'the subject came back still encoded');
    assert.ok(!mail.subject.includes('_'), 'RFC 2047 underscores were left as underscores');
  });

  test('a pending transcript holds the email, and only for so long', async () => {
    const msg = leave(boxOf('1001'));
    // Still being worked on: the email waits, because a notification now and
    // the text five minutes later is two notifications and one is worse than
    // nothing.
    assert.equal((await delivery.sweepDeliveries()).due, 0);
    assert.equal(fs.existsSync(outbox) ? fs.readdirSync(outbox).length : 0, 0);

    // ...but a service that is down must not sit on somebody's voicemail. The
    // message is aged past the window rather than the window set to zero,
    // because zero is a boundary of no width and this is about what happens
    // when a transcription genuinely never arrives.
    db.prepare('UPDATE voicemail_messages SET received_at = ? WHERE id = ?').run(
      new Date(Date.now() - 30 * 60_000).toISOString(),
      msg.id,
    );
    assert.equal((await delivery.sweepDeliveries()).sent, 1);
    assert.equal(rowFor(msg.id).delivery_status, 'filed');
    assert.equal(rowFor(msg.id).transcript_status, 'pending', 'the hold changed the transcript state');
  });

  test('a message nobody asked to transcribe is not held', async () => {
    // transcript_status '' is not 'pending'. Reading it as "not done yet"
    // would hold every message on every mailbox that does not transcribe.
    leave(boxOf('1002'));
    assert.equal((await delivery.sweepDeliveries()).sent, 1);
  });
});

describe('the transcription provider', () => {
  beforeEach(async () => {
    served = [];
    reply = undefined;
    for (const k of ['TRANSCRIPTION_PROVIDER', 'TRANSCRIPTION_URL', 'TRANSCRIPTION_MODEL', 'TRANSCRIPTION_API_KEY']) {
      delete process.env[k];
    }
    provider ??= await import('../src/services/transcription.js');
    provider.resetTranscriptionProvider();
  });

  test('any OpenAI-shaped endpoint works, which is all of them', async () => {
    process.env.TRANSCRIPTION_PROVIDER = 'custom';
    process.env.TRANSCRIPTION_URL = fakeUrl;
    process.env.TRANSCRIPTION_MODEL = 'whisper-large-v3';
    process.env.TRANSCRIPTION_API_KEY = 'k-123';
    provider.resetTranscriptionProvider();

    const wav = path.join(dir, 'one.wav');
    const { writeWav } = await import('../src/services/recording-store.js');
    writeWav(wav, { seconds: 1 });

    const out = await provider.transcriptionProvider().transcribe({ path: wav });
    assert.equal(out.text, 'hello, it is Dana');
    assert.equal(served.length, 1);
    assert.equal(served[0].auth, 'Bearer k-123');
  });

  test('a refusal that will not change is not retried', async () => {
    // A bad key or an unknown model is an answer about this request, and
    // repeating it five times repeats the answer -- while the message sits
    // pending and the customer waits.
    process.env.TRANSCRIPTION_PROVIDER = 'custom';
    process.env.TRANSCRIPTION_URL = fakeUrl;
    provider.resetTranscriptionProvider();
    reply = { status: 401, body: JSON.stringify({ error: { message: 'invalid api key' } }) };

    const wav = path.join(dir, 'two.wav');
    const { writeWav } = await import('../src/services/recording-store.js');
    writeWav(wav, { seconds: 1 });
    try {
      await provider.transcriptionProvider().transcribe({ path: wav });
      assert.fail('a 401 was accepted');
    } catch (err) {
      assert.equal(err.permanent, true);
      assert.match(err.message, /invalid api key/);
    }
    reply = undefined;
  });

  test('a rate limit and a server error are worth trying again', async () => {
    process.env.TRANSCRIPTION_PROVIDER = 'custom';
    process.env.TRANSCRIPTION_URL = fakeUrl;
    provider.resetTranscriptionProvider();
    const wav = path.join(dir, 'three.wav');
    const { writeWav } = await import('../src/services/recording-store.js');
    writeWav(wav, { seconds: 1 });

    for (const status of [429, 500, 503]) {
      reply = { status, body: '{}' };
      await assert.rejects(
        () => provider.transcriptionProvider().transcribe({ path: wav }),
        (err) => err.permanent !== true,
        `${status} was treated as final`,
      );
    }
    reply = undefined;
  });

  test('an empty transcript is silence, not a failure to retry', async () => {
    process.env.TRANSCRIPTION_PROVIDER = 'custom';
    process.env.TRANSCRIPTION_URL = fakeUrl;
    provider.resetTranscriptionProvider();
    reply = { status: 200, body: JSON.stringify({ text: '   ' }) };
    const wav = path.join(dir, 'four.wav');
    const { writeWav } = await import('../src/services/recording-store.js');
    writeWav(wav, { seconds: 1 });
    await assert.rejects(
      () => provider.transcriptionProvider().transcribe({ path: wav }),
      (err) => err.permanent === true && /Nothing could be made out/.test(err.message),
    );
    reply = undefined;
  });

  test('a named provider with no URL is not configured, rather than half configured', () => {
    // Somebody part-way through. Without this the failure arrives as every
    // message failing with no clue which setting is missing.
    process.env.TRANSCRIPTION_PROVIDER = 'custom';
    provider.resetTranscriptionProvider();
    assert.equal(provider.transcriptionAvailable(), false);
  });

  test('the well-known providers need only their name and a key', () => {
    process.env.TRANSCRIPTION_PROVIDER = 'telnyx';
    process.env.TELNYX_API_KEY = 'KEY';
    provider.resetTranscriptionProvider();
    const d = provider.transcriptionProvider();
    assert.equal(d.name, 'telnyx');
    assert.ok(d.configured);
    assert.match(d.describe, /api\.telnyx\.com/);
    delete process.env.TELNYX_API_KEY;
  });
});
