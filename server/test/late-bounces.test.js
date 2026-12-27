import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

/**
 * Mail that comes back after it was accepted.
 *
 * The address these notices arrive at is open to the internet, so most of
 * this is about what it refuses. Amazon's side is signed with a certificate
 * made here and served in place of Amazon's; the messages are the ones in
 * Amazon's and Telnyx's own documentation.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'late-bounces-'));
const telnyxKeys = crypto.generateKeyPairSync('ed25519');
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), AUDIT_LOG_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'),
  TELNYX_PUBLIC_KEY: telnyxKeys.publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64'),
});
const TOPIC = 'arn:aws:sns:us-east-2:123456789012:mail-bounces';
const CERT = 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-f3ecfb7224c7233fe7bb5f59f96de52f.pem';

const certificate = (name, days = '30') => {
  const key = path.join(dir, `${name}.key`);
  const pem = path.join(dir, `${name}.pem`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', pem, '-days', days, '-subj', '/CN=sns.amazonaws.com'], { stdio: 'ignore' });
  return { key: fs.readFileSync(key), pem: fs.readFileSync(pem, 'utf8') };
};
const amazon = certificate('amazon');
const forger = certificate('forger');

const { db, migrate } = await import('../src/db/index.js');
migrate();
const { router } = await import('../src/routes/mail-webhooks.js');
const { signedText, topicRegion, forgetCertificates } = await import('../src/lib/sns-message.js');
const bounces = await import('../src/services/mail-bounces.js');
const { platformSetting, setPlatformSetting } = await import('../src/lib/platform-settings.js');
const { resetThrottles } = await import('../src/middleware/throttle.js');
const { default: express } = await import('express');

let server;
let base;
let fetched = [];
let answers = {};
const realFetch = globalThis.fetch;

before(async () => {
  const app = express();
  app.use('/api/mail-webhooks', router);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.message }));
  server = http.createServer(app);
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/api/mail-webhooks`;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, init);
    fetched.push(String(url));
    const a = answers[url] ?? (String(url).includes('Action=ConfirmSubscription') ? { status: 200, body: '<ConfirmSubscriptionResponse/>' } : { status: 404, body: '' });
    if (a.throws) throw new Error(a.throws);
    return new Response(a.body, { status: a.status ?? 200 });
  };
});
after(() => {
  globalThis.fetch = realFetch;
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  fetched = [];
  answers = { [CERT]: { body: amazon.pem } };
  forgetCertificates();
  resetThrottles();
  for (const t of ['mail_bounces', 'webhook_seen']) db.prepare(`DELETE FROM ${t}`).run();
  setPlatformSetting('amazon_mail_topic', TOPIC);
  setPlatformSetting('amazon_mail_confirmed_at', '');
});

const sign = (message, key = amazon.key) => ({
  ...message,
  Signature: crypto.sign(message.SignatureVersion === '1' ? 'RSA-SHA1' : 'RSA-SHA256', Buffer.from(signedText(message)), key).toString('base64'),
});
const envelope = (inner, more = {}) => ({
  Type: 'Notification', MessageId: crypto.randomUUID(), TopicArn: TOPIC, Message: typeof inner === 'string' ? inner : JSON.stringify(inner),
  Timestamp: new Date().toISOString(), SignatureVersion: '1', SigningCertURL: CERT,
  UnsubscribeURL: 'https://sns.us-east-2.amazonaws.com/?Action=Unsubscribe', ...more,
});
const post = async (to, body, headers = {}) => {
  const res = await realFetch(`${base}/${to}`, { method: 'POST', headers: { 'content-type': 'text/plain; charset=UTF-8', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { status: res.status, text: await res.text() };
};
const toAmazon = async (inner, more, key) => (await post('amazon', sign(envelope(inner, more), key))).status;
const rows = () => db.prepare('SELECT address, tenant_id, kind, source, detail, cleared_at FROM mail_bounces ORDER BY id').all();

const BOUNCE = {
  notificationType: 'Bounce',
  bounce: {
    bounceType: 'Permanent', bounceSubType: 'General', reportingMTA: 'example.com', timestamp: '2012-05-25T14:59:38.605Z',
    feedbackId: '000001378603176d-5a4b5ad9-6f30-4198-a8c3-b1eb0c270a1d-000000',
    bouncedRecipients: [{ status: '5.0.0', action: 'failed', diagnosticCode: 'smtp; 550 user unknown', emailAddress: 'Recipient1@example.com' }],
  },
  mail: { timestamp: '2018-10-08T14:05:45 +0000', source: 'sender@example.com', destination: ['recipient1@example.com'] },
};
const changed = (fn) => { const n = structuredClone(BOUNCE); fn(n); return n; };

describe('from Amazon', () => {
  test('a permanent bounce is written down, once, against the account whose address it is', async () => {
    const reseller = db.prepare("INSERT INTO resellers (name, slug) VALUES ('R','r-late')").run().lastInsertRowid;
    const tenant = Number(db.prepare("INSERT INTO tenants (reseller_id, name, slug, billing_email) VALUES (?,'Acme','a-late','recipient1@Example.com')").run(reseller).lastInsertRowid);
    const message = sign(envelope(BOUNCE));
    assert.equal((await post('amazon', message)).status, 200);
    assert.deepEqual(rows(), [{ address: 'recipient1@example.com', tenant_id: tenant, kind: 'bounce', source: 'amazon', detail: '550 user unknown', cleared_at: null }]);
    assert.match(bounces.billingBounce(db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant)).detail, /550 user unknown/);
    // Amazon sends the same one again, and says the same of the next message.
    assert.equal((await post('amazon', message)).status, 200);
    assert.equal(await toAmazon(BOUNCE), 200);
    assert.equal(rows().length, 1);
    assert.deepEqual(fetched, [CERT], 'one certificate, fetched once');
    assert.ok(platformSetting('amazon_mail_last_at'));
    // It goes with the account.
    db.prepare('DELETE FROM tenants WHERE id = ?').run(tenant);
    assert.equal(rows().length, 0);
  });

  test('either signature version, with a subject and without, and from a configuration set', async () => {
    assert.equal(await toAmazon(BOUNCE, { SignatureVersion: '2', Subject: 'Amazon SES Email Event Notification' }), 200);
    const { notificationType: _n, ...rest } = BOUNCE;
    assert.equal(await toAmazon({ eventType: 'Bounce', ...rest, bounce: { ...rest.bounce, bouncedRecipients: [{ emailAddress: 'two@example.com' }] } }), 200);
    assert.deepEqual(rows().map((r) => r.address), ['recipient1@example.com', 'two@example.com']);
  });

  test('what is not a bad address is not written down', async () => {
    for (const n of [
      changed((x) => { x.bounce.bounceType = 'Transient'; x.bounce.bounceSubType = 'AutoReply'; }),
      changed((x) => { x.bounce.bounceType = 'Undetermined'; }),
      { notificationType: 'Complaint', complaint: { complaintFeedbackType: 'not-spam', complainedRecipients: [{ emailAddress: 'a@example.com' }] } },
      { notificationType: 'Bounce' }, { notificationType: 'Bounce', bounce: { bounceType: 'Permanent', bouncedRecipients: [null, {}, { emailAddress: 7 }] } },
      { notificationType: 'SomethingNew' }, null, 'plain words, as Amazon sends to try a topic',
    ]) assert.equal(await toAmazon(n), 200, JSON.stringify(n));
    assert.deepEqual(rows(), []);
  });

  test('a complaint, and an address on the suppression list', async () => {
    assert.equal(await toAmazon({ notificationType: 'Complaint', complaint: { complaintFeedbackType: 'abuse', complainedRecipients: [{ emailAddress: 'a@example.com' }] } }), 200);
    assert.equal(await toAmazon(changed((x) => { x.bounce.bounceSubType = 'OnAccountSuppressionList'; })), 200);
    assert.deepEqual(rows().map((r) => r.kind), ['complaint', 'bounce']);
    assert.match(rows()[1].detail, /suppression list/);
  });

  test('a later delivery ends a bounce, and not a complaint or a newer bounce', async () => {
    await toAmazon(BOUNCE);
    await toAmazon({ notificationType: 'Complaint', complaint: { complainedRecipients: [{ emailAddress: 'recipient1@example.com' }] } });
    const delivery = (timestamp) => toAmazon({ notificationType: 'Delivery', delivery: { timestamp, recipients: ['recipient1@example.com'] } });
    await delivery(new Date(Date.now() - 60_000).toISOString());
    assert.ok(rows().every((r) => !r.cleared_at), 'an older message, reported late');
    await delivery(new Date(Date.now() + 60_000).toISOString());
    assert.deepEqual(rows().map((r) => Boolean(r.cleared_at)), [true, false]);
  });

  test('refuses everything else, and fetches nothing for it', async () => {
    const good = envelope(BOUNCE);
    const cases = {
      'another topic': sign({ ...good, TopicArn: 'arn:aws:sns:us-east-2:999999999999:mail-bounces' }),
      'an old one': sign({ ...good, Timestamp: new Date(Date.now() - 80 * 60_000).toISOString() }),
      'one from the future': sign({ ...good, Timestamp: new Date(Date.now() + 10 * 60_000).toISOString() }),
      'no time': sign({ ...good, Timestamp: 'yesterday' }),
      'not signed': good,
      'another way of signing': { ...sign(good), SignatureVersion: '3' },
      'a type we do not know': { ...sign(good), Type: 'constructor' },
      'a list for a message': { ...sign(good), Message: ['x'] },
      'raw delivery, without the envelope': BOUNCE,
      'not JSON': 'hello',
      'null': 'null',
    };
    for (const url of [
      'https://evil.example.com/SimpleNotificationService-abc.pem', 'http://sns.us-east-2.amazonaws.com/SimpleNotificationService-abc.pem',
      'https://sns.us-east-2.amazonaws.com.evil.example/SimpleNotificationService-abc.pem', 'https://sns.s3-us-west-2.amazonaws.com/SimpleNotificationService-abc.pem',
      'https://sns.us-east-2.amazonaws.com@evil.example/SimpleNotificationService-abc.pem', 'https://sns.us-east-2.amazonaws.com:8443/SimpleNotificationService-abc.pem',
      'https://sns.us-east-2.amazonaws.com/other/abc.pem', 'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-abc.pem?x=1', 'https://evilsns.us-east-2.amazonaws.com/SimpleNotificationService-abc.pem', '', 7,
    ]) cases[`certificate at ${url}`] = { ...sign(good), SigningCertURL: url };
    for (const [name, body] of Object.entries(cases)) {
      const res = await post('amazon', body);
      assert.equal(res.status, 401, name);
      assert.equal(res.text, '{"error":"Not accepted"}', `${name} is told nothing`);
    }
    assert.deepEqual(fetched, []);
    // These get as far as the certificate.
    assert.equal((await post('amazon', sign(good, forger.key))).status, 401);
    assert.equal((await post('amazon', { ...sign(good), Message: JSON.stringify(changed((x) => { x.bounce.bouncedRecipients[0].emailAddress = 'victim@example.com'; })) })).status, 401, 'changed on the way');
    assert.equal((await post('amazon', { ...sign(good), Subject: 'added' })).status, 401);
    assert.equal(rows().length, 0);
    setPlatformSetting('amazon_mail_topic', '');
    fetched = [];
    assert.equal(await toAmazon(BOUNCE), 401, 'no topic is set, as the portal ships');
    assert.deepEqual([fetched.length, rows().length], [0, 0]);
  });

  test('a certificate that cannot be had is asked for again, and nobody can make us fetch without end', async () => {
    answers[CERT] = { throws: 'no route' };
    assert.equal(await toAmazon(BOUNCE), 503);
    answers[CERT] = { body: 'not a certificate' };
    assert.equal(await toAmazon(BOUNCE), 401);
    answers[CERT] = { body: amazon.pem };
    assert.equal(await toAmazon(BOUNCE), 200);
    fetched = [];
    for (let i = 0; i < 30; i += 1) await toAmazon(BOUNCE, { SigningCertURL: CERT.replace('f3ec', `a${i}`) });
    assert.ok(fetched.length <= 10, `${fetched.length} fetched`);
    assert.equal(await toAmazon(BOUNCE), 200, 'and the real one still works');
  });

  test('confirms the subscription to that topic, and no other', async () => {
    const confirm = (more = {}, key) => post('amazon', sign(envelope('You have chosen to subscribe', {
      Type: 'SubscriptionConfirmation', Token: '2336412f37', SubscribeURL: 'https://evil.example.com/?Action=ConfirmSubscription', ...more,
    }), key));
    assert.equal((await confirm({ TopicArn: 'arn:aws:sns:us-east-2:999999999999:theirs' })).status, 401);
    assert.equal((await confirm({}, forger.key)).status, 401);
    assert.ok(!fetched.some((u) => /Confirm/.test(u)));
    const at = `https://sns.us-east-2.amazonaws.com/?${new URLSearchParams({ Action: 'ConfirmSubscription', TopicArn: TOPIC, Token: '2336412f37' })}`;
    answers[at] = { status: 500, body: '' };
    assert.equal((await confirm()).status, 503);
    assert.equal(platformSetting('amazon_mail_confirmed_at'), '');
    delete answers[at];
    assert.equal((await confirm()).status, 200);
    assert.equal(fetched.at(-1), at, 'the address is made here, not taken from the message');
    assert.ok(platformSetting('amazon_mail_confirmed_at'));
    assert.equal((await confirm({ Type: 'UnsubscribeConfirmation' })).status, 200);
    assert.equal(platformSetting('amazon_mail_confirmed_at'), '');
  });

  test('a large body, and too many of them', async () => {
    assert.equal((await post('amazon', 'x'.repeat(140 * 1024))).status, 413);
    let last;
    for (let i = 0; i < 601; i += 1) last = await post('amazon', '{}');
    assert.equal(last.status, 429);
  });

  test('which names are topics', () => {
    assert.equal(topicRegion(TOPIC), 'us-east-2');
    assert.equal(topicRegion('arn:aws-us-gov:sns:us-gov-west-1:123456789012:x'), 'us-gov-west-1');
    for (const bad of ['', null, 'mail-bounces', `${TOPIC}.fifo`, `${TOPIC}\n`, 'arn:aws:sqs:us-east-2:123456789012:x', 'arn:aws:sns:evil.example:123456789012:x', 'arn:aws:sns:s3-us-west-2:123456789012:x']) assert.equal(topicRegion(bad), null, String(bad));
  });
});

describe('from Telnyx', () => {
  const event = (type, payload = {}, more = {}) => ({
    data: {
      event_type: type, canonical_event_type: type, id: crypto.randomUUID(), occurred_at: new Date().toISOString(), record_type: 'event',
      payload: { id: 'b0c7e8cb', recipient_id: '7c1e9a44', status: 'x', from: { email: 'sender@example.com', name: 'Telnyx' }, to: { email: 'User@example.com', name: null, kind: 'to' }, subject: 'Welcome', ...payload },
      ...more,
    },
    meta: { attempt: 1 },
  });
  const evidence = (code, message = '550 5.1.1 <user@example.com>: Recipient address rejected') => ({ error_evidence: { code, message, enhanced_code: '5.1.1', source: 'smtp', smtp_status: 550, retryable: false } });
  const send = (body, { at = Math.floor(Date.now() / 1000), key = telnyxKeys.privateKey } = {}) => {
    const raw = JSON.stringify(body);
    return post('telnyx', raw, { 'telnyx-timestamp': String(at), 'telnyx-signature-ed25519': crypto.sign(null, Buffer.from(`${at}|${raw}`), key).toString('base64') });
  };

  test('the four things it calls a bounce, told apart', async () => {
    for (const code of ['30002', '30003', '30099', '30006', undefined, 'constructor']) assert.equal((await send(event('email.bounced', evidence(code)))).status, 200);
    assert.deepEqual(rows(), []);
    await send(event('email.bounced', evidence('30001')));
    assert.deepEqual(rows().map((r) => [r.address, r.source, r.detail]), [['user@example.com', 'telnyx', '550 5.1.1 <user@example.com>: Recipient address rejected']]);
    await send(event('email.bounced', evidence('30005', '')));
    assert.equal(rows().length, 1);
    assert.match(rows()[0].detail, /three days/);
  });

  test('a complaint, a delivery, a hidden bcc and an event of another kind', async () => {
    await send(event('email.complained'));
    assert.deepEqual(rows().map((r) => r.kind), ['complaint']);
    await send(event('email.bounced', { ...evidence('30001'), to: undefined, bcc: { email: 'redacted+sha256:0123456789abcdef@bcc.invalid', name: null } }));
    await send(event('email.opened'));
    assert.equal(rows().length, 1);
    await send(event('email.bounced', { ...evidence('30001'), to: undefined, cc: 'cc@example.com' }));
    await send(event('email.delivered', { to: { email: 'cc@example.com' }, occurred_at: new Date(Date.now() + 60_000).toISOString() }));
    assert.deepEqual(rows().map((r) => Boolean(r.cleared_at)), [false, true]);
  });

  test('refuses what is not signed, signed by another, old, or changed', async () => {
    const body = event('email.bounced', evidence('30001'));
    assert.equal((await post('telnyx', body)).status, 401);
    assert.equal((await send(body, { key: crypto.generateKeyPairSync('ed25519').privateKey })).status, 401);
    assert.equal((await send(body, { at: Math.floor(Date.now() / 1000) - 600 })).status, 401);
    const at = Math.floor(Date.now() / 1000);
    const signature = crypto.sign(null, Buffer.from(`${at}|{}`), telnyxKeys.privateKey).toString('base64');
    assert.equal((await post('telnyx', body, { 'telnyx-timestamp': String(at), 'telnyx-signature-ed25519': signature })).status, 401);
    assert.equal(rows().length, 0);
  });
});

describe('what it changes', () => {
  test('nothing is held back, and an accepted message does not hide a bounce that came later', async () => {
    bounces.recordBounce({ address: 'x@example.com', source: 'amazon', detail: 'no such user' });
    bounces.recordBounce({ address: 'x@example.com', source: 'smtp', detail: '550' });
    bounces.recordBounce({ address: 'x@example.com', source: 'amazon', kind: 'complaint' });
    const { mailer } = await import('../src/services/mailer.js');
    await mailer().send({ to: 'x@example.com', subject: '911', text: 'sent all the same' });
    assert.equal(fs.readdirSync(path.join(dir, 'outbox')).length, 1);
    const standing = () => db.prepare('SELECT source, kind FROM mail_bounces WHERE cleared_at IS NULL ORDER BY id').all().map((r) => `${r.source} ${r.kind}`);
    bounces.clearBounces('x@example.com');
    assert.deepEqual(standing(), ['amazon bounce', 'amazon complaint']);
    db.prepare("UPDATE mail_bounces SET created_at = datetime('now','-2 days')").run();
    bounces.clearBounces('x@example.com');
    assert.deepEqual(standing(), ['amazon complaint']);
    db.prepare("UPDATE mail_bounces SET created_at = datetime('now','-31 days')").run();
    bounces.clearBounces('x@example.com');
    assert.deepEqual(standing(), []);
  });

  test('an address Telnyx will not send to is a refusal of that address', async () => {
    const old = { ...process.env };
    const { mailer } = await import('../src/services/mailer.js');
    Object.assign(process.env, { MAIL_DRIVER: 'telnyx', TELNYX_API_KEY: 'KEY-scratch', MAIL_FROM: 'Skyway <no-reply@example.com>' });
    delete process.env.TELNYX_API_URL;
    const at = 'https://api.telnyx.com/v2/email_messages';
    const suppressed = [{ to: 'gone@example.com', reason: 'hard_bounce', scope: 'global', override_allowed: false }];
    try {
      answers[at] = { status: 422, body: JSON.stringify({ errors: [{ code: 'recipient_suppressed', title: 'Recipient Suppressed', detail: 'All recipients are suppressed. The email was not sent.' }], suppressed }) };
      await assert.rejects(mailer().send({ to: 'gone@example.com', subject: 's', text: 't' }), (err) => {
        assert.deepEqual([err.permanent, err.rejected], [true, ['gone@example.com']]);
        assert.match(err.message, /suppression list/);
        return true;
      });
      answers[at] = { status: 202, body: JSON.stringify({ data: { id: 'm1' }, suppressed }) };
      assert.match((await mailer().send({ to: ['gone@example.com', 'here@example.com'], subject: 's', text: 't' })).detail, /accepted as m1, but not sent to gone@example\.com/);
      answers[at] = { status: 422, body: JSON.stringify({ errors: [{ title: 'Invalid', detail: 'domain is not verified' }] }) };
      await assert.rejects(mailer().send({ to: 'gone@example.com', subject: 's', text: 't' }), (err) => err.rejected.length === 0);
    } finally {
      for (const k of ['MAIL_DRIVER', 'TELNYX_API_KEY', 'MAIL_FROM', 'TELNYX_API_URL']) if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k];
    }
  });
});

describe('through the portal', () => {
  test('the platform alone sees the list and sets the topic, and the address is open and refuses', async () => {
    const { demoPortal, SUPER, ADMIN } = await import('./helpers/demo.js');
    const portal = await demoPortal({ prefix: 'late-api-', env: { PUBLIC_BASE_URL: 'https://portal.example.com', TELNYX_PUBLIC_KEY: process.env.TELNYX_PUBLIC_KEY } });
    try {
      for (const who of [ADMIN, 'admin@northwind.demo.com', 'user@acme.demo.com']) {
        const token = await portal.login(who).catch(() => 'none');
        for (const [path, opts] of [['/system/mail/returned', {}], ['/system/mail/amazon-topic', { method: 'PUT', body: { topic: TOPIC } }], ['/system/mail/returned/1/clear', { method: 'POST' }]]) {
          assert.ok([401, 403].includes((await portal.call(path, { ...opts, token })).status), `${who} ${path}`);
        }
      }
      const token = await portal.login(SUPER);
      const first = (await portal.call('/system/mail/returned', { token })).body.data;
      assert.deepEqual([first.amazon.topic, first.amazon.url, first.telnyx.key, first.addresses], ['', 'https://portal.example.com/api/mail-webhooks/amazon', true, []]);
      for (const topic of ['mail-bounces', `${TOPIC}.fifo`]) assert.equal((await portal.call('/system/mail/amazon-topic', { token, method: 'PUT', body: { topic } })).status, 422);
      assert.equal((await portal.call('/system/mail/amazon-topic', { token, method: 'PUT', body: { topic: TOPIC } })).body.data.amazon.topic, TOPIC);
      assert.equal((await portal.call('/mail-webhooks/amazon', { method: 'POST', body: envelope(BOUNCE) })).status, 401);
      assert.equal((await portal.call('/mail-webhooks/amazon')).status, 401, 'there is nothing to read there');

      // Telnyx says the billing address of an account came back.
      const mine = (await portal.call('/tenants', { token })).body.data.find((t) => t.name === 'Acme Manufacturing');
      const address = 'accounts@acme.example.com';
      await portal.call(`/tenants/${mine.id}`, { token, method: 'PATCH', body: { billing_email: address } });
      const rawBody = JSON.stringify({ data: { event_type: 'email.bounced', id: 'e1', occurred_at: new Date().toISOString(), payload: { to: { email: address }, error_evidence: { code: '30001', message: '550 no such user' } } } });
      const at = String(Math.floor(Date.now() / 1000));
      const headers = { 'telnyx-timestamp': at, 'telnyx-signature-ed25519': crypto.sign(null, Buffer.from(`${at}|${rawBody}`), telnyxKeys.privateKey).toString('base64') };
      assert.equal((await portal.call('/mail-webhooks/telnyx', { method: 'POST', rawBody, headers })).status, 200);
      const [row] = (await portal.call('/system/mail/returned', { token })).body.data.addresses;
      assert.deepEqual([row.address, row.used_for], [address, [{ what: 'billing', account: 'Acme Manufacturing' }]]);
      const reseller = await portal.login('admin@northwind.demo.com');
      const shown = (await portal.call('/tenants', { token: reseller })).body.data.filter((t) => t.billing_bounce);
      assert.deepEqual(shown.map((t) => [t.name, t.billing_bounce, t.billing_bounce_kind]), [['Acme Manufacturing', '550 no such user', 'bounce']]);
      assert.equal((await portal.call(`/system/mail/returned/${row.id}/clear`, { token, method: 'POST' })).status, 200);
      assert.equal((await portal.call(`/system/mail/returned/${row.id}/clear`, { token, method: 'POST' })).status, 404);
      const log = (await portal.call('/system/audit?limit=100', { token })).text;
      for (const a of ['mail.amazon_topic', 'mail.bounce_cleared']) assert.ok(log.includes(`"${a}"`), a);
    } finally {
      portal.stop();
    }
  });

  test('the setup script asks Telnyx once, and adds what an older webhook lacks', async () => {
    const hooks = [];
    const seen = [];
    const fake = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        seen.push(`${req.method} ${req.url}`);
        const json = body ? JSON.parse(body) : null;
        const say = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data })); };
        if (req.url === '/v2/email_domains') return say(200, [{ id: 'd1', domain: 'example.com', status: 'verified' }]);
        if (req.url === '/v2/email_domains/d1/webhooks' && req.method === 'POST') { hooks.push({ id: 'w1', ...json }); return say(201, hooks[0]); }
        if (req.url === '/v2/email_domains/d1/webhooks') return say(200, hooks);
        if (req.url === '/v2/email_domains/d1/webhooks/w1' && req.method === 'PATCH') { Object.assign(hooks[0], json); return say(200, hooks[0]); }
        return say(404, null);
      });
    });
    await new Promise((r) => { fake.listen(0, '127.0.0.1', r); });
    const run = (address) => new Promise((resolve) => {
      let out = '';
      const child = spawn(process.execPath, [path.join(import.meta.dirname, '../../scripts/telnyx-email.mjs'), '--domain', 'example.com', '--bounces', address], {
        env: { PATH: process.env.PATH, TELNYX_API_KEY: 'KEY-scratch', TELNYX_API_URL: `http://127.0.0.1:${fake.address().port}`, MAIL_FROM: 'no-reply@example.com', MAIL_DRIVER: 'telnyx' },
      });
      child.stdout.on('data', (d) => { out += d; });
      child.on('close', () => resolve(out));
    });
    try {
      assert.match(await run('portal.example.com'), /FAIL {2}5\./);
      assert.match(await run('https://portal.example.com/'), /ok {4}5\. .*https:\/\/portal\.example\.com\/api\/mail-webhooks\/telnyx/);
      assert.deepEqual(hooks[0].events, ['email.bounced', 'email.complained', 'email.delivered']);
      await run('https://portal.example.com');
      assert.equal(seen.filter((s) => s.startsWith('POST')).length, 1);
      hooks[0].events = ['email.sent'];
      const out = await run('https://portal.example.com');
      assert.deepEqual(hooks[0].events, ['email.sent', 'email.bounced', 'email.complained', 'email.delivered']);
      assert.match(out, /TELNYX_PUBLIC_KEY is not set/);
      assert.ok(!out.includes('KEY-scratch'));
    } finally {
      fake.close();
    }
  });
});
