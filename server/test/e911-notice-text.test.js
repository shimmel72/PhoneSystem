import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { demoPortal, SUPER, ADMIN, USER } from './helpers/demo.js';
import { sameNumbers, slugOf } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';
import { sdp, sipHandset } from './helpers/sip-handset.js';
import { startTelnyx, telnyxError, telnyxId } from './helpers/telnyx-stub.js';

/**
 * The 911 notice by text, beside the email.
 *
 * The notice and the message to the operator both went by email, so a mail
 * server that was down took both. The mail server here can hang, which is
 * the worst of the ways one is down: the text must not wait for it. The
 * carrier is held to its published API, and every 911 goes to a pretend
 * emergency carrier on this machine.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e911-text-'));
const T = 11;
const OTHER = 1;
const APPROVED = '+18885550111';
const BOSS = '+12165550123';
const MANAGER = '+12165550124';
const OPERATOR = '+12165550199';
const PLATFORM = '+18885550100';

let carrier;
let refuse = null;
let texts = [];
const mail = { hang: true, sockets: new Set(), tried: 0 };
let mailServer;
let db;
let render;
let notice;
let lib;
let sms;

before(async () => {
  carrier = await startTelnyx({
    'POST /messages': ({ body }) => {
      if (refuse) return refuse;
      texts.push({ ...body, at: Date.now() });
      return { data: { id: telnyxId(), to: [{ phone_number: body.to, status: 'queued' }] } };
    },
  });
  // Takes the connection and never says a word, or hangs up at once.
  mailServer = net.createServer((s) => {
    mail.tried += 1;
    mail.sockets.add(s);
    s.on('error', () => {});
    s.on('close', () => mail.sockets.delete(s));
    if (!mail.hang) s.end('421 closed\r\n');
  });
  await new Promise((r) => mailServer.listen(0, '127.0.0.1', r));
  Object.assign(process.env, {
    DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'rec'), VOICEMAIL_DIR: path.join(dir, 'vm'), FAX_DIR: path.join(dir, 'fax'),
    MAIL_DRIVER: 'smtp', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(mailServer.address().port), MAIL_FROM: 'alerts@skyway.example', ALERT_EMAIL: 'ops@skyway.example',
    SMS_PROVIDER: 'telnyx', TELNYX_API_KEY: 'test-key-not-real', TELNYX_API_URL: carrier.base, CDR_BACKFILL_FILE: path.join(dir, 'none.csv'),
  });
  for (const n of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT', 'ASTERISK_ETC', 'E911_ALERT_COOLDOWN_MIN', 'SMS_ALLOW_INTERNATIONAL', 'SMTP_USER', 'SMTP_SECURE']) delete process.env[n];
  let migrate;
  ({ db, migrate } = await import('../src/db/index.js'));
  migrate();
  render = await import('../src/services/asterisk.js');
  notice = await import('../src/services/emergency-notice.js');
  lib = await import('../src/services/notice-text.js');
  sms = await import('../src/services/sms.js');
  sameNumbers(db, { accounts: [OTHER, T], trunkHost: () => '127.0.0.63', trunkPort: () => 5060 });
  db.prepare("UPDATE tenants SET emergency_notify = 'frontdesk@acme.example'").run();
});
after(async () => {
  for (const s of mail.sockets) s.destroy();
  mailServer?.close();
  await carrier?.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  for (const t of ['emergency_calls', 'emergency_text_recipients', 'sms_opt_outs', 'sms_messages']) db.prepare(`DELETE FROM ${t}`).run();
  db.prepare('DELETE FROM dids WHERE e164 = ?').run(APPROVED);
  texts = [];
  refuse = null;
  mail.hang = false;
  mail.tried = 0;
  for (const n of ['ALERT_SMS', 'SMS_FROM_NUMBER', 'TELNYX_MESSAGING_PROFILE_ID', 'SMS_DAILY_CAP']) delete process.env[n];
  db.prepare("UPDATE tenants SET emergency_notify = 'frontdesk@acme.example'").run();
});

const approve = (tenantId, status = 'approved') =>
  db.prepare("INSERT INTO dids (reseller_id, tenant_id, e164, status, sms_enabled, tollfree_status) SELECT reseller_id, id, ?, 'active', 1, ? FROM tenants WHERE id = ?")
    .run(APPROVED, status, tenantId);
const name = (tenantId, ...numbers) => lib.setRecipients(tenantId, numbers.map((number) => ({ number, name: 'Boss' })));
let serial = 0;
const event = (over = {}) => ({
  tenantId: T, kind: '911', endpoint: `${slugOf(T)}-desk`, extension: String(db.prepare('SELECT number FROM extensions WHERE tenant_id = ? LIMIT 1').get(T).number),
  name: 'Front Desk', location: `${T} Main St Floor 2 New York NY 10001`, uniqueid: `1733650000.${++serial}`, ...over,
});
const latest = (t = T) => notice.recentEmergencyCalls(t)[0];

describe('the texts beside the notice', () => {
  test('an account that names no mobile is texted nothing, and its record says so by an empty list', async () => {
    approve(T);
    await notice.recordEmergencyCall(event());
    assert.equal(texts.length, 0);
    assert.deepEqual(latest().texts, []);
    assert.equal(db.prepare('SELECT count(*) n FROM sms_messages').get().n, 0);
  });

  test('with a mail server that hangs, the text has gone and the record says each result', async () => {
    approve(T);
    name(T, BOSS, MANAGER);
    mail.hang = true;
    const started = Date.now();
    const running = notice.recordEmergencyCall(event());
    await until('both texts', () => texts.length === 2);
    assert.ok(Date.now() - started < 3000, 'the text waited for the mail server');
    assert.deepEqual(texts.map((t) => t.to).sort(), [BOSS, MANAGER]);
    for (const t of texts) {
      assert.equal(t.from, APPROVED);
      assert.match(t.text, /^911 WAS DIALLED at .* from ext \d+ \(.+\), /);
      assert.match(t.text, /11 Main St, Floor 2, New York, NY, 10001/);
      assert.doesNotMatch(t.text, /Front Desk <|TEST/);
    }
    await until('the results', () => latest().texts.every((t) => t.status === 'sent'));
    assert.equal(latest().notify_status, '', 'the email is still being tried');
    for (const s of mail.sockets) s.destroy();
    const done = await running;
    assert.equal(done.status, 'failed');
    assert.equal(latest().notify_status, 'failed');
    assert.equal(latest().texts.length, 2);
  });

  test('the carrier saying later that it was not delivered is what the record then says', async () => {
    approve(T);
    name(T, BOSS);
    await notice.recordEmergencyCall(event());
    const row = db.prepare("SELECT * FROM sms_messages WHERE purpose = '911-notice'").get();
    sms.recordReceipt({ providerId: row.provider_id, status: 'failed', error: 'Unreachable handset' });
    assert.deepEqual(latest().texts, [{ number: BOSS, name: 'Boss', status: 'failed', error: 'Unreachable handset' }]);
  });

  test('a number that is not approved is not used: nothing is sent, and the reason is written down', async () => {
    approve(T, 'pending');
    name(T, BOSS);
    assert.equal(lib.noticeSender(T).ok, false);
    await notice.recordEmergencyCall(event());
    assert.equal(texts.length, 0);
    assert.equal(latest().texts[0].status, 'skipped');
    assert.match(latest().texts[0].error, /no number approved for texting.*still being verified/);
    // The platform's own number is the next choice.
    process.env.SMS_FROM_NUMBER = PLATFORM;
    await notice.recordEmergencyCall(event());
    assert.equal(texts[0].from, PLATFORM);
  });

  test('a refused text is recorded and costs the notice nothing; somebody who said STOP is not texted', async () => {
    approve(T);
    name(T, BOSS);
    refuse = telnyxError(403, { code: '40300', title: 'Blocked due to STOP message', detail: 'Messages cannot be sent due to an existing block rule' });
    const out = await notice.recordEmergencyCall(event());
    assert.equal(out.recorded, true);
    assert.equal(latest().texts[0].status, 'failed');
    refuse = null;
    await notice.recordEmergencyCall(event());
    assert.equal(texts.length, 0);
    assert.match(latest().texts[0].error, /replied STOP/);
  });

  test('a 933 test is marked as one, and cannot use up the platform; a 911 call is texted whatever has been sent', async () => {
    approve(T);
    name(T, BOSS);
    process.env.SMS_DAILY_CAP = '1';
    await notice.recordEmergencyCall(event({ kind: '933' }));
    assert.match(texts[0].text, /^TEST ONLY, not an emergency\. 933 was dialled/);
    await notice.recordEmergencyCall(event({ kind: '933' }));
    assert.equal(latest().texts[0].status, 'failed');
    assert.equal(texts.length, 1);
    await notice.recordEmergencyCall(event());
    assert.equal(texts.length, 2);
    assert.match(texts[1].text, /^911 WAS DIALLED/);
    process.env.SMS_DAILY_CAP = '0';
    for (let i = 0; i < 32; i++) await notice.recordEmergencyCall(event({ kind: '933' }));
    assert.match(latest().texts[0].error, /in the last hour/);
    assert.ok(texts.length <= 32, `${texts.length} texts`);
  });

  test('the event a second time texts nobody twice, and another account\'s call texts its own people only', async () => {
    approve(T);
    name(T, BOSS);
    name(OTHER, MANAGER);
    process.env.SMS_FROM_NUMBER = PLATFORM;
    const e = event();
    await notice.recordEmergencyCall(e);
    await notice.recordEmergencyCall(e);
    assert.deepEqual(texts.map((t) => t.to), [BOSS]);
    await notice.recordEmergencyCall(event({ tenantId: OTHER, endpoint: `${slugOf(OTHER)}-desk` }));
    assert.deepEqual(texts.map((t) => [t.to, t.from]), [[BOSS, APPROVED], [MANAGER, PLATFORM]]);
    assert.equal(latest(OTHER).texts[0].number, MANAGER);
  });
});

describe('the message to the people who run the platform', () => {
  test('email broken: they are texted, for a real call and for a test, and a second one inside the hour is quiet', async () => {
    process.env.ALERT_SMS = OPERATOR;
    process.env.SMS_FROM_NUMBER = PLATFORM;
    const out = await notice.recordEmergencyCall(event());
    assert.equal(out.operator.alerted, false);
    assert.equal(out.operator.texted, true);
    assert.equal(texts.length, 1);
    assert.equal(texts[0].to, OPERATOR);
    assert.match(texts[0].text, /has no working on-site 911 notice\. 911 was dialled from ext/);
    assert.ok(latest().operator_texted_at);
    assert.ok(latest().operator_alert_error);
    await notice.recordEmergencyCall(event());
    assert.equal(texts.length, 1, 'inside the cooldown');
    await notice.recordEmergencyCall(event({ kind: '933' }));
    assert.equal(texts.length, 2, 'a test is counted apart from a real call');
    assert.match(texts[1].text, /^TEST ONLY/);
  });

  test('a 911 call that did not connect is texted at once, while the mail server hangs', async () => {
    process.env.ALERT_SMS = OPERATOR;
    process.env.SMS_FROM_NUMBER = PLATFORM;
    mail.hang = true;
    const running = notice.recordEmergencyCallFailure({ tenantId: T, kind: '911', endpoint: `${slugOf(T)}-desk`, uniqueid: '99.1', status: 'CHANUNAVAIL', cause: '3' });
    await until('the text', () => texts.length === 1);
    assert.match(texts[0].text, /had a 911 call that did not connect/);
    for (const s of mail.sockets) s.destroy();
    await running;
    assert.ok(latest().call_texted_at);
    assert.ok(latest().call_alert_error);
  });

  test('when neither works, the record says why for each', async () => {
    await notice.recordEmergencyCall(event());
    assert.equal(latest().operator_texted_at, null);
    assert.ok(latest().operator_alert_error);
    assert.match(latest().operator_text_error, /ALERT_SMS/);
    process.env.ALERT_SMS = OPERATOR;
    assert.match(lib.operatorMobile().why, /SMS_FROM_NUMBER/);
  });
});

describe('the page behind it, as each role', () => {
  let portal;
  before(async () => {
    portal = await demoPortal({ prefix: 'e911-text-api-', env: { SMS_PROVIDER: 'simulated', MAIL_DRIVER: 'none', SMS_FROM_NUMBER: '', TELNYX_API_KEY: '', ALERT_SMS: '' } });
  });
  after(() => portal?.stop());
  const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });
  const URL = '/e911/text-recipients';

  test('an administrator sets the list, it is audited, and what the switch is told does not change', async () => {
    const etc = () => portal.inDb(`const a = await import('./src/services/asterisk.js'); return [a.renderDialplan(1), a.renderOutbound()].join('').replace(/^;.*$/gm, '')`);
    const before = etc();
    const r = await as(ADMIN, URL, { method: 'PUT', body: { recipients: [{ number: '(216) 555-0123', name: 'Sam' }, { number: '+1 216 555 0123', name: 'Sam again' }, { number: '216.555.0124' }] } });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body.data.recipients.map((x) => [x.number, x.name]), [[BOSS, 'Sam again'], [MANAGER, '']]);
    assert.equal(r.body.data.operator, undefined, 'the platform\'s settings are not a customer\'s to read');
    assert.equal(etc(), before);
    assert.equal(portal.inDb(`return db.prepare("SELECT count(*) n FROM audit_log WHERE action = 'e911.text_recipients' AND tenant_id = 1").get().n`), 1);
  });

  test('a plain user neither reads nor writes it, and another account has its own', async () => {
    const token = (await portal.call('/auth/app/login', { method: 'POST', body: { email: USER, password: 'demo1234' } })).body.token;
    assert.ok(token);
    // The app's sign-in reaches fewer addresses than the portal's; refused by either rule is refused.
    for (const opts of [{}, { method: 'PUT', body: { recipients: [] } }]) {
      const r = await portal.call(URL, { token, ...opts });
      assert.equal(r.status, 403, r.text);
    }
    assert.deepEqual((await as('admin@sunrise.demo.com', URL)).body.data.recipients, []);
    assert.deepEqual((await as('admin@sunrise.demo.com', `${URL}?tenantId=1`)).body.data?.recipients ?? [], []);
  });

  test('a wrong number, a service number and too many are refused in words', async () => {
    for (const [recipients, words] of [
      [[{ number: '911' }], /not a number this can send to/],
      [[{ number: '+44 20 7946 0958' }], /US and Canadian/],
      [Array.from({ length: 6 }, (_, i) => ({ number: `216555013${i}` })), /Up to 5/],
    ]) {
      const r = await as(ADMIN, URL, { method: 'PUT', body: { recipients } });
      assert.ok(r.status === 422 || r.status === 400, r.text);
      assert.match(r.text, words);
    }
    assert.equal((await as(ADMIN, URL)).body.data.recipients.length, 2);
  });

  test('the platform operator is told that neither of their own ways works', async () => {
    const { operator } = (await as(SUPER, `${URL}?tenantId=1`)).body.data;
    assert.deepEqual([operator.email, operator.text], [false, false]);
    assert.match(operator.text_problem, /ALERT_SMS/);
  });
});

describe('a real 911 call on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let desk;
  let emergency;
  let portal;
  before(async () => {
    emergency = await sipHandset({ port: 0, address: '127.0.0.64', reply: () => ({ status: 200, body: sdp('127.0.0.64') }) });
    pbx = await startSwitch({
      dir: path.join(dir, 'pbx'),
      write: (put, { transport }) => {
        put('pjsip.conf', [
          transport, render.renderPjsipConf(T), render.renderTrunks(),
          `[telnyx-emergency]\ntype=aor\ncontact=sip:127.0.0.64:${emergency.port}\n[telnyx-emergency]\ntype=endpoint\naors=telnyx-emergency\ndisallow=all\nallow=ulaw\ncontext=nowhere\n`,
        ].join('\n').replaceAll('transport-wss', 'transport-udp'));
        put('extensions.conf', [render.renderDialplan(T), render.renderOutbound(), render.renderFromPstn()].join('\n'));
        put('voicemail.conf', render.renderVoicemailConf());
      },
    });
    desk = await pbx.phone({ user: `${slugOf(T)}-desk`, password: 'scratch-Secret-1', domain: `${slugOf(T)}.example.com` });
    portal = new render.AmiDriver({ host: '127.0.0.1', port: pbx.amiPort, username: 'portal', password: AMI_SECRET });
    await portal.ready;
  });
  after(async () => {
    portal?.client.close();
    await pbx?.stop();
    emergency?.close();
  });

  test('the call connects and the text leaves, with the mail server hanging', async () => {
    approve(T);
    name(T, BOSS);
    mail.hang = true;
    const { status, call } = await desk.dial('911');
    assert.equal(status, 200);
    await until('the text', () => texts.length === 1);
    assert.match(texts[0].text, /^911 WAS DIALLED at .*Address sent: 11 Main St, Floor 2/);
    await call.bye();
    await until('the record', () => latest()?.texts[0]?.status === 'sent');
    assert.equal(latest().notify_status, '');
    for (const s of mail.sockets) s.destroy();
    await until('the email to give up', () => latest().notify_status === 'failed');
  });
});
