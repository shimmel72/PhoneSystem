import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Accounts whose calls may carry protected health information.
 *
 * Three things this platform does are, for such an account, disclosures. They
 * are not bugs and they work exactly as designed, which is what makes them
 * worth pinning: a text message carrying the caller's number and what they
 * said; an email carrying the recording itself to whatever address is on file;
 * and a recording handed to a speech service run by somebody else.
 *
 * Every one of these tests is about a *refusal at the point of sending*. A
 * control that only removes a button from a screen is walked straight past by
 * an API call, an old client, or the same function being called from somewhere
 * else next month -- and the failure is silent, because a message that was
 * sent looks exactly like a message that was allowed.
 *
 * The other half is that the refusal has to be legible. Each one is recorded
 * where the not-sent reason for that channel already appears, so it reads as a
 * decision on the voicemail screen rather than as a text that vanished.
 *
 * None of this makes anybody HIPAA compliant. Compliance is a property of an
 * organisation; see docs/hipaa.md, which is mostly about the parts that are
 * contracts rather than code.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let dbPath;

const run = (source, env = {}) =>
  execFileSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: ROOT,
    env: { ...process.env, DB_PATH: dbPath, ...env },
    stdio: 'pipe',
    encoding: 'utf8',
  });

const answer = (out) => out.slice(out.indexOf('@@') + 2);
const json = (source, env) => JSON.parse(answer(run(source, env)));

/** Tenant 1 carries PHI; tenant 2 does not. Same message, same everything else. */
const messageIn = (tenant) => (tenant === 1 ? 1 : 2);

describe('an account that carries health information', () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phi-'));
    dbPath = path.join(dir, 'test.db');
    run(`const { db, migrate } = await import('./src/db/index.js');
         migrate();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         for (const [id, slug, phi] of [[1,'clinic',1],[2,'garage',0]]) {
           db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,phi_mode)
                       VALUES (?,1,?,?,?,?)\`)
             .run(id, slug, slug, slug + '.example.com', phi);
           db.prepare('INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (?,?,?,?)')
             .run(id, id, '100' + id, 'Front desk');
           db.prepare(\`INSERT INTO voicemail_boxes (id,tenant_id,extension_id,mailbox,name,pin,
                                                     email,sms_notify,transcribe,status)
                       VALUES (?,?,?,?,?, '1234', 'someone@example.com', '+12125550100', 1, 'active')\`)
             .run(id, id, id, '100' + id, 'Front desk');
           // mailbox, box_name and sms_notify come from the box on the join --
           // see messageFor() -- so only what the message itself owns is set.
           db.prepare(\`INSERT INTO voicemail_messages (id,tenant_id,box_id,folder,path,format,
                                                        duration,caller_id_num,caller_id_name,
                                                        received_at,status,transcript,delivered_to)
                       VALUES (?,?,?,'INBOX',?, 'wav',30,'+12125550199','Dana Whitfield',
                               datetime('now'),'stored','I am calling about my test results',
                               'someone@example.com')\`)
             .run(id, id, id, '/nowhere/msg' + id + '.wav');
         }`);
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // ------------------------------------------------------------------ SMS ---

  test('a voicemail is not texted, and the reason is on the record', () => {
    // The worst of the three: a text is carried and stored by networks nobody
    // here has an agreement with, and it arrives on a lock screen that does
    // not ask who is holding the phone.
    const out = json(
      `const { notifyBySms } = await import('./src/services/voicemail-sms.js');
       const after = await notifyBySms(${messageIn(1)});
       process.stdout.write('@@' + JSON.stringify({ status: after.sms_status, error: after.sms_error }));`,
    );
    assert.equal(out.status, 'skipped');
    assert.match(out.error, /protected health information/);
    // Says where to find the message instead, because "not sent" on its own
    // reads as a broken feature.
    assert.match(out.error, /in the portal/);
  });

  test('and the same message on an ordinary account is texted as before', () => {
    // The check is per account, not per platform: a switch has one medical
    // practice and forty businesses that are not, and protecting all of them
    // would be a worse product with no more compliance.
    const out = json(
      `const { notifyBySms } = await import('./src/services/voicemail-sms.js');
       const after = await notifyBySms(${messageIn(2)});
       process.stdout.write('@@' + JSON.stringify({ status: after.sms_status, error: after.sms_error }));`,
    );
    assert.notEqual(out.status, 'skipped');
  });

  // ---------------------------------------------------------------- email ---

  test('the email carries no caller, no transcript and no recording', () => {
    // Not just the attachment. That this particular person telephoned a
    // medical practice is itself the disclosure, so the caller's name and
    // number go too -- what is left is which of your own mailboxes has
    // something waiting, which is nobody's health information.
    const mail = json(
      `const { composeVoicemailEmail } = await import('./src/services/voicemail-delivery.js');
       const msg = { mailbox: '1001', box_name: 'Front desk', delivered_to: 'x@example.com',
                     caller_id_num: '+12125550199', caller_id_name: 'Dana Whitfield',
                     duration: 30, received_at: '2026-08-26T10:00:00Z',
                     transcript: 'I am calling about my test results' };
       process.stdout.write('@@' + JSON.stringify(
         composeVoicemailEmail(msg, { phi: true, attachable: false, attachment: null })));`,
    );
    const whole = `${mail.subject}\n${mail.text}`;
    assert.deepEqual(mail.attachments, []);
    assert.ok(!whole.includes('Dana Whitfield'), 'the caller was named');
    assert.ok(!whole.includes('2125550199'), "the caller's number went out");
    assert.ok(!whole.includes('test results'), 'the transcript went out');
    // And it still tells the recipient something happened, or it is not a
    // notification at all.
    assert.match(mail.text, /new voicemail/i);
    assert.match(mail.text, /Front desk/);
  });

  test('an ordinary account still gets the recording and the transcript', () => {
    const mail = json(
      `const { composeVoicemailEmail } = await import('./src/services/voicemail-delivery.js');
       const msg = { mailbox: '1002', box_name: 'Front desk', delivered_to: 'x@example.com',
                     caller_id_num: '+12125550199', caller_id_name: 'Dana Whitfield',
                     duration: 30, received_at: '2026-08-26T10:00:00Z',
                     transcript: 'I am calling about my test results' };
       process.stdout.write('@@' + JSON.stringify(
         composeVoicemailEmail(msg, { attachable: false, attachment: null, reason: 'x' })));`,
    );
    assert.match(mail.text, /Dana Whitfield/);
    assert.match(mail.text, /test results/);
  });

  test('forwarding one by email is refused too', () => {
    // The same disclosure, chosen by hand and meant well -- somebody sending
    // a patient's message to a colleague's inbox.
    const out = json(
      `const { forwardByEmail } = await import('./src/services/voicemail-delivery.js');
       const r = await forwardByEmail(${messageIn(1)}, null, 'colleague@example.com', { name: 'Sam' });
       process.stdout.write('@@' + JSON.stringify(r));`,
    );
    assert.equal(out.ok, false);
    assert.match(out.error, /protected health information/);
  });

  // --------------------------------------------------------------- speech ---

  test('transcription is refused when nobody has signed anything', () => {
    // The recording leaves this platform and is processed by somebody else.
    // No code can discover whether a Business Associate Agreement was signed,
    // so it is asserted -- and the default is that it was not.
    const out = json(
      `const { transcribeMessage } = await import('./src/services/voicemail-transcribe.js');
       const after = await transcribeMessage(${messageIn(1)});
       process.stdout.write('@@' + JSON.stringify({ status: after.transcript_status, error: after.transcript_error }));`,
      { TRANSCRIPTION_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test', BAA_PROVIDERS: '' },
    );
    assert.equal(out.status, 'skipped');
    assert.match(out.error, /Business Associate Agreement/);
    assert.match(out.error, /BAA_PROVIDERS/);
  });

  test('and allowed once the deployment says a BAA exists with that provider', () => {
    const out = json(
      `const { transcribeMessage } = await import('./src/services/voicemail-transcribe.js');
       const after = await transcribeMessage(${messageIn(1)});
       process.stdout.write('@@' + JSON.stringify({ status: after.transcript_status, error: after.transcript_error }));`,
      { TRANSCRIPTION_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test', BAA_PROVIDERS: 'openai' },
    );
    // It gets past the PHI gate and fails on the recording being fictional,
    // which is the next check along -- the point is that the refusal is no
    // longer this one.
    assert.ok(!/Business Associate/.test(out.error), out.error);
  });

  test('a BAA with one provider does not cover a different one', () => {
    const out = json(
      `const { transcribeMessage } = await import('./src/services/voicemail-transcribe.js');
       const after = await transcribeMessage(${messageIn(1)});
       process.stdout.write('@@' + JSON.stringify({ error: after.transcript_error }));`,
      { TRANSCRIPTION_PROVIDER: 'groq', GROQ_API_KEY: 'gsk-test', BAA_PROVIDERS: 'openai' },
    );
    assert.match(out.error, /Business Associate Agreement/);
  });

  test('an ordinary account transcribes with nobody signing anything', () => {
    const out = json(
      `const { transcribeMessage } = await import('./src/services/voicemail-transcribe.js');
       const after = await transcribeMessage(${messageIn(2)});
       process.stdout.write('@@' + JSON.stringify({ error: after.transcript_error }));`,
      { TRANSCRIPTION_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test', BAA_PROVIDERS: '' },
    );
    assert.ok(!/Business Associate/.test(out.error), out.error);
  });

  // ----------------------------------------------------------- the switch ---

  test('the flag itself is read from the account, not from the environment', () => {
    const out = json(
      `const { carriesPhi } = await import('./src/lib/phi.js');
       process.stdout.write('@@' + JSON.stringify([carriesPhi(1), carriesPhi(2), carriesPhi(null)]));`,
    );
    assert.deepEqual(out, [true, false, false]);
  });
});
