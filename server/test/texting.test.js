import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { demoPortal, ADMIN, SUPER, USER } from './helpers/demo.js';

/**
 * Business texting (services/texting.js, routes/texting.js) and its 10DLC
 * registration (services/tendlc.js).
 *
 * What has to hold: it is off until the platform turns it on for an account;
 * a local number sends only with an approved brand and an approved campaign,
 * a toll-free number only once verified, and each refusal says why; a person
 * who texted STOP is not texted until START; each account has its own daily
 * limit; inbound texts arrive only through a correctly signed, fresh, first
 * delivery; conversations are kept per number, for the account's people and
 * not for staff or other accounts; the simulated carrier says so; pictures
 * are checked and served only to who may see them; retention deletes old
 * conversations and nothing else; and the switch configuration is untouched.
 */

const KEYS = crypto.generateKeyPairSync('ed25519');
const PUBLIC_B64 = KEYS.publicKey.export({ type: 'spki', format: 'der' }).subarray(12).toString('base64');
const sign = (body, ts) => crypto.sign(null, Buffer.from(`${ts}|${body}`), KEYS.privateKey).toString('base64');

// A stand-in for the Telnyx API, recording what it was asked.
const asked = [];
let telnyx;
let telnyxUrl;
const replies = {
  'POST /10dlc/brand': { brandId: 'BRAND-1', status: 'REGISTRATION_PENDING' },
  'GET /10dlc/brand/BRAND-1': { brandId: 'BRAND-1', status: 'OK', identityStatus: 'VERIFIED' },
  'POST /10dlc/campaignBuilder': { campaignId: 'CAMP-1', campaignStatus: 'TCR_PENDING' },
  'GET /10dlc/campaign/CAMP-1': { campaignId: 'CAMP-1', campaignStatus: 'MNO_PROVISIONED' },
  'POST /10dlc/phone_number_campaigns': { assignmentStatus: 'PENDING_ASSIGNMENT' },
  'GET /messaging_tollfree/verification/requests/TFV-9': { verificationStatus: 'Rejected', reason: 'Opt-in is not described' },
  'PUT /10dlc/brand/BRAND-1': { brandId: 'BRAND-1', status: 'REGISTRATION_PENDING' },
};

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

// The demo portal's signing secret (test/helpers/demo.js), so a link signed
// here is one the server under test accepts.
const SECRET = 'demo-portal-test-secret-0123456789abcdefghijkl';
let portal;
const LOCAL = '+12165550101';
const LOCAL2 = '+12165550100';
const TOLL_FREE = '+18885550142';
const CUSTOMER = '+14155550123';
let local;
let local2;
let tollFree;
let otherNumber;

before(async () => {
  telnyx = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const key = `${req.method} ${req.url}`;
      asked.push({ key, body: raw ? JSON.parse(raw) : null, auth: req.headers.authorization });
      const reply = replies[key];
      res.writeHead(reply ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply ? { data: reply } : { errors: [{ detail: 'not found' }] }));
    });
  });
  await new Promise((r) => telnyx.listen(0, '127.0.0.1', r));
  telnyxUrl = `http://127.0.0.1:${telnyx.address().port}`;

  portal = await demoPortal({
    prefix: 'texting-',
    env: {
      // Sends go nowhere; registration goes to the stand-in above.
      SMS_PROVIDER: 'simulated',
      TELNYX_API_KEY: 'test-key-not-real',
      TELNYX_API_URL: telnyxUrl,
      TELNYX_PUBLIC_KEY: PUBLIC_B64,
      PUBLIC_BASE_URL: 'https://portal.example.test',
    },
  });
  const ids = portal.inDb(`
    db.prepare("INSERT INTO dids (reseller_id, tenant_id, e164, status) VALUES (1, 1, '${TOLL_FREE}', 'active')").run();
    const id = (n) => db.prepare('SELECT id FROM dids WHERE e164 = ?').get(n).id;
    const other = db.prepare("SELECT id FROM dids WHERE tenant_id = 2 AND status = 'active' ORDER BY id LIMIT 1").get().id;
    return { local: id('${LOCAL}'), local2: id('${LOCAL2}'), tollFree: id('${TOLL_FREE}'), other };`);
  local = ids.local;
  local2 = ids.local2;
  tollFree = ids.tollFree;
  otherNumber = ids.other;
});
after(() => {
  portal?.stop();
  telnyx?.close();
});

const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });
const send = (email, did, body) => as(email, `/texting/numbers/${did}/messages`, { method: 'POST', body });
const setup = (email, p, method, body) => as(email, `/texting${p}${p.includes('?') ? '&' : '?'}tenantId=1`, { method, body });
const pjsip = (t) => portal.inDb(`const a = await import('./src/services/asterisk.js'); return a.renderPjsipConf(${t}) + a.renderDialplan(${t});`);
const stable = (text) => String(text).split('\n').filter((l) => !/^; (generated )?\d{4}-\d\d-\d\dT/.test(l)).join('\n');

let eventSeq = 0;
async function inbound(text, { from = CUSTOMER, to = LOCAL, id = `evt-${++eventSeq}`, messageId = `msg-${eventSeq}`, media = [], ts, signedBody } = {}) {
  const body = JSON.stringify({
    data: {
      event_type: 'message.received',
      id,
      payload: { id: messageId, direction: 'inbound', type: media.length ? 'MMS' : 'SMS', from: { phone_number: from }, to: [{ phone_number: to }], text, media },
    },
  });
  const at = ts ?? Math.floor(Date.now() / 1000);
  return portal.call('/webhooks/telnyx', {
    method: 'POST',
    rawBody: body,
    headers: { 'telnyx-signature-ed25519': sign(signedBody ?? body, at), 'telnyx-timestamp': String(at) },
  });
}

describe('business texting', () => {
  let switchBefore;
  let switchAfter;

  test('is off until the platform turns it on for the account', async () => {
    switchBefore = stable(pjsip(1)) + stable(pjsip(2));
    const mine = await as(ADMIN, '/texting');
    assert.equal(mine.status, 200);
    assert.equal(mine.body.data.enabled, false);
    assert.deepEqual(mine.body.data.numbers, []);
    assert.equal((await send(ADMIN, local, { to: CUSTOMER, text: 'hi' })).status, 403);
    // An administrator cannot turn on a number, or texting itself.
    const number = await setup(ADMIN, `/numbers/${local}`, 'PUT', { texting: true });
    assert.equal(number.status, 403);
    assert.match(number.body.error, /provider turns it on/);
    assert.equal((await setup(ADMIN, '/platform', 'PUT', { enabled: true })).status, 403);
    // Nor can a reseller: the registration and the bill are the platform's.
    const on = await setup(SUPER, '/platform', 'PUT', { enabled: true, daily_limit: 50 });
    assert.equal(on.status, 200, on.text);
    assert.equal(on.body.data.enabled, true);
    assert.equal(on.body.data.daily_limit, 50);
    assert.ok(portal.inDb(`return db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'texting.enabled'").get().n`) >= 1);
  });

  test('says plainly that the simulated carrier sends nothing real', async () => {
    const mine = await as(ADMIN, '/texting');
    assert.equal(mine.body.data.carrier.simulated, true);
    assert.match(mine.body.data.carrier.describe, /nothing is sent/);
  });

  test('a local number does not send before its brand and campaign are approved, and says which is missing', async () => {
    const on = await setup(ADMIN, `/numbers/${local}`, 'PUT', { texting: true });
    assert.equal(on.status, 200, on.text);
    let r = await send(ADMIN, local, { to: CUSTOMER, text: 'Your order is ready' });
    assert.equal(r.status, 422);
    assert.match(r.body.error, /brand registration has not been submitted/);

    // The administrator fills in the business; the platform records it.
    const brand = await setup(ADMIN, '/brand', 'PUT', {
      entity_type: 'PRIVATE_PROFIT', display_name: 'Acme', company_name: 'Acme Widgets LLC', ein: '12-3456789',
      vertical: 'RETAIL', email: 'ops@acme.example', phone: '(216) 555-0199', street: '1 Main St', city: 'Cleveland',
      state: 'OH', postal_code: '44101',
    });
    assert.equal(brand.status, 200, brand.text);
    assert.deepEqual(brand.body.data.brand_gaps, []);
    assert.equal(brand.body.data.brand.phone, '+12165550199');
    assert.equal((await setup(ADMIN, '/platform/brand/manual', 'POST', { status: 'approved' })).status, 403);
    const pending = await setup(SUPER, '/platform/brand/manual', 'POST', { status: 'pending', provider_id: 'BXYZ' });
    assert.equal(pending.body.data.brand.status, 'pending');
    r = await send(ADMIN, local, { to: CUSTOMER, text: 'Your order is ready' });
    assert.match(r.body.error, /still waiting for approval/);
    // Its details are frozen while the registry has them.
    assert.equal((await setup(ADMIN, '/brand', 'PUT', { city: 'Akron' })).status, 409);
    assert.equal((await setup(SUPER, '/platform/brand/manual', 'POST', { status: 'rejected' })).status, 422, 'a rejection needs its reason');
    const rejected = await setup(SUPER, '/platform/brand/manual', 'POST', { status: 'rejected', reason: 'EIN does not match' });
    assert.equal(rejected.body.data.brand.status, 'rejected');
    r = await send(ADMIN, local, { to: CUSTOMER, text: 'Your order is ready' });
    assert.match(r.body.error, /was rejected: EIN does not match/);
    await setup(SUPER, '/platform/brand/manual', 'POST', { status: 'approved', provider_id: 'BXYZ' });

    r = await send(ADMIN, local, { to: CUSTOMER, text: 'Your order is ready' });
    assert.match(r.body.error, /not assigned to a 10DLC campaign/);
    const made = await setup(ADMIN, '/campaigns', 'POST', {
      name: 'Orders', use_case: 'CUSTOMER_CARE', description: 'Order updates', message_flow: 'Customers opt in at checkout',
      sample1: 'Your order is ready', sample2: 'Your order shipped', help_message: 'Acme: call 216-555-0199. Reply STOP to opt out.',
      opt_out_message: 'Acme: you will get no more texts.',
    });
    assert.equal(made.status, 201, made.text);
    const campaign = made.body.data.campaigns.at(-1);
    assert.deepEqual(campaign.gaps, []);
    await setup(ADMIN, `/numbers/${local}`, 'PUT', { campaign_id: campaign.id });
    r = await send(ADMIN, local, { to: CUSTOMER, text: 'Your order is ready' });
    assert.match(r.body.error, /campaign has not been submitted/);
    await setup(SUPER, `/platform/campaigns/${campaign.id}/manual`, 'POST', { status: 'approved', provider_id: 'CXYZ' });

    r = await send(ADMIN, local, { to: '(415) 555-0123', text: 'Your order is ready' });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.body.data.simulated, true);
    const row = portal.inDb(`return db.prepare('SELECT * FROM sms_messages WHERE id = ${r.body.data.id}').get()`);
    assert.equal(row.purpose, 'texting');
    assert.equal(row.direction, 'out');
    assert.equal(row.from_number, LOCAL);
    assert.equal(row.peer_number, CUSTOMER);
    assert.equal(row.did_id, local);
    assert.ok(row.user_id);
    const audited = portal.inDb(`return db.prepare("SELECT detail FROM audit_log WHERE action = 'texting.sent' ORDER BY id DESC").get()`);
    assert.match(audited.detail, new RegExp(CUSTOMER.replace('+', '\\+')));
  });

  test('a toll-free number sends only once it is verified', async () => {
    await setup(ADMIN, `/numbers/${tollFree}`, 'PUT', { texting: true });
    let r = await send(ADMIN, tollFree, { to: CUSTOMER, text: 'hello' });
    assert.match(r.body.error, /toll-free number has not been verified/);
    assert.equal((await setup(ADMIN, `/numbers/${tollFree}`, 'PUT', { campaign_id: 1 })).status, 422, 'toll-free numbers have no campaign');
    await setup(SUPER, `/platform/numbers/${tollFree}/tollfree`, 'POST', { request_id: 'TFV-1', status: 'pending' });
    r = await send(ADMIN, tollFree, { to: CUSTOMER, text: 'hello' });
    assert.match(r.body.error, /still being verified/);
    await setup(SUPER, `/platform/numbers/${tollFree}/tollfree`, 'POST', { status: 'rejected', reason: 'Volume too high' });
    r = await send(ADMIN, tollFree, { to: CUSTOMER, text: 'hello' });
    assert.match(r.body.error, /rejected: Volume too high/);
    const ok = await setup(SUPER, `/platform/numbers/${tollFree}/tollfree`, 'POST', { status: 'approved' });
    assert.equal(ok.body.data.numbers.find((n) => n.id === tollFree).tollfree.status, 'approved');
    r = await send(ADMIN, tollFree, { to: CUSTOMER, text: 'hello' });
    assert.equal(r.status, 201, r.text);
  });

  test('inbound texts arrive only through a signed, fresh, first delivery', async () => {
    const first = await inbound('Is it ready yet?', { id: 'evt-a', messageId: 'msg-a' });
    assert.equal(first.status, 200, first.text);
    const count = () => portal.inDb(`return db.prepare("SELECT count(*) AS n FROM sms_messages WHERE direction = 'in'").get().n`);
    assert.equal(count(), 1);
    // The same delivery again -- a replay inside the signature window -- is ignored.
    assert.equal((await inbound('Is it ready yet?', { id: 'evt-a', messageId: 'msg-a' })).status, 200);
    // And the same message under a new event id is still one message.
    assert.equal((await inbound('Is it ready yet?', { id: 'evt-b', messageId: 'msg-a' })).status, 200);
    assert.equal(count(), 1);
    // Unsigned, stale, or signed over different bytes: refused.
    const body = JSON.stringify({ data: { event_type: 'message.received', id: 'evt-x', payload: { id: 'msg-x', from: { phone_number: CUSTOMER }, to: [{ phone_number: LOCAL }], text: 'forged' } } });
    assert.equal((await portal.call('/webhooks/telnyx', { method: 'POST', rawBody: body })).status, 401);
    assert.equal((await inbound('old', { ts: Math.floor(Date.now() / 1000) - 3600 })).status, 401);
    assert.equal((await inbound('tampered', { signedBody: '{"other":1}' })).status, 401);
    assert.equal(count(), 1);
    // A text to a number with texting off, or not ours, is not stored.
    await inbound('to the main line', { to: LOCAL2 });
    await inbound('to nobody', { to: '+13105550000' });
    assert.equal(count(), 1);
  });

  test('conversations are per number, newest first, with unread counts that reading clears', async () => {
    const list = await as(ADMIN, `/texting/numbers/${local}/conversations`);
    assert.equal(list.status, 200, list.text);
    const convo = list.body.data.find((c) => c.peer === CUSTOMER);
    assert.equal(convo.unread, 1);
    assert.equal(convo.last.body, 'Is it ready yet?');
    const thread = await as(ADMIN, `/texting/numbers/${local}/conversations/${encodeURIComponent(CUSTOMER)}`);
    assert.equal(thread.status, 200);
    assert.deepEqual(thread.body.data.messages.map((m) => m.direction), ['out', 'in']);
    assert.equal(thread.body.data.can_send, true);
    const again = await as(ADMIN, `/texting/numbers/${local}/conversations`);
    assert.equal(again.body.data.find((c) => c.peer === CUSTOMER).unread, 0);
    // The toll-free number's conversation is its own.
    const tf = await as(ADMIN, `/texting/numbers/${tollFree}/conversations`);
    assert.equal(tf.body.data[0].messages, 1);
  });

  test('STOP stops texts until START, HELP is answered, and a sentence with "stop" in it is just a text', async () => {
    const other = '+14155550124';
    await inbound('Stop by the shop tomorrow?', { from: other });
    assert.equal((await send(ADMIN, local, { to: other, text: 'Sure' })).status, 201);

    await inbound('  stop ', { from: other });
    const refused = await send(ADMIN, local, { to: other, text: 'One more thing' });
    assert.equal(refused.status, 422);
    assert.match(refused.body.error, /replied STOP/);
    // Per account: the other number cannot text them either.
    assert.match((await send(ADMIN, tollFree, { to: other, text: 'x' })).body.error, /replied STOP/);
    const list = await setup(ADMIN, '/opt-outs', 'GET');
    assert.ok(list.body.data.some((o) => o.number === other && o.source === 'text'));
    assert.ok(portal.inDb(`return db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'texting.opted_out'").get().n`) >= 1);

    await inbound('START', { from: other });
    assert.equal((await send(ADMIN, local, { to: other, text: 'Welcome back' })).status, 201);

    await inbound('help', { from: other });
    await new Promise((r) => setTimeout(r, 300));
    const reply = portal.inDb(`return db.prepare("SELECT body FROM sms_messages WHERE direction = 'out' AND peer_number = '${other}' ORDER BY id DESC").get()`);
    assert.match(reply.body, /Acme: call 216-555-0199/);

    // An administrator can add somebody who asked by other means; only the person can undo it.
    assert.equal((await setup(ADMIN, '/opt-outs', 'POST', { number: '415-555-0125' })).status, 201);
    assert.match((await send(ADMIN, local, { to: '+14155550125', text: 'x' })).body.error, /replied STOP/);
  });

  test('each account has a daily limit of its own', async () => {
    const sent = (await as(ADMIN, '/texting')).body.data.sent_today;
    await setup(SUPER, '/platform', 'PUT', { daily_limit: sent });
    const r = await send(ADMIN, local, { to: CUSTOMER, text: 'over the limit' });
    assert.equal(r.status, 429);
    assert.match(r.body.error, /daily limit/);
    await setup(SUPER, '/platform', 'PUT', { daily_limit: 500 });
  });

  test('a picture is checked, kept, shown to who may see it, and given to the carrier by a signed link only', async () => {
    const notImage = await send(ADMIN, local, { to: CUSTOMER, text: 'x', media: { data: Buffer.from('<script>').toString('base64') } });
    assert.equal(notImage.status, 422);
    assert.match(notImage.body.error, /JPEG, PNG and GIF/);
    const big = await send(ADMIN, local, { to: CUSTOMER, media: { data: Buffer.alloc(1024 * 1024 + 10, 0xff).toString('base64') } });
    assert.equal(big.status, 422);
    const r = await send(ADMIN, local, { to: CUSTOMER, text: 'Here it is', media: { data: `data:image/png;base64,${PNG.toString('base64')}` } });
    assert.equal(r.status, 201, r.text);
    const thread = await as(ADMIN, `/texting/numbers/${local}/conversations/${encodeURIComponent(CUSTOMER)}`);
    const media = thread.body.data.messages.at(-1).media[0];
    assert.equal(media.content_type, 'image/png');
    const got = await as(ADMIN, `/texting/media/${media.id}`);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get('content-type'), 'image/png');
    // Another account, and staff, are not shown it.
    assert.equal((await as('admin@sunrise.demo.com', `/texting/media/${media.id}`)).status, 404);
    assert.equal((await as(SUPER, `/texting/media/${media.id}`)).status, 404);
    // The carrier's link: signed for this picture, held by nobody.
    const token = portal.inDb(`process.env.JWT_SECRET = '${SECRET}'; const m = await import('./src/lib/media-token.js'); return m.mediaToken('sms', ${media.id}, 0, 60);`);
    assert.equal((await portal.call(`/texting-media/${media.id}?token=${encodeURIComponent(token)}`)).status, 200);
    assert.equal((await portal.call(`/texting-media/${media.id}?token=nonsense`)).status, 401);
    assert.equal((await portal.call(`/texting-media/${media.id + 1}?token=${encodeURIComponent(token)}`)).status, 401);
    const asPerson = portal.inDb(`process.env.JWT_SECRET = '${SECRET}'; const m = await import('./src/lib/media-token.js'); return m.mediaToken('sms', ${media.id}, 1, 60);`);
    assert.equal((await portal.call(`/texting-media/${media.id}?token=${encodeURIComponent(asPerson)}`)).status, 401);
  });

  test('conversations are the account people’s: not another account’s, not staff’s, and a person sees only numbers they may use', async () => {
    // Texting is off on the other account, so it is refused before anything is looked up...
    assert.equal((await as('admin@sunrise.demo.com', `/texting/numbers/${local}/conversations`)).status, 403);
    assert.equal((await send('admin@sunrise.demo.com', local, { to: CUSTOMER, text: 'x' })).status, 403);
    // ...and with it on, this account's number is simply not one of theirs.
    await as(SUPER, '/texting/platform?tenantId=2', { method: 'PUT', body: { enabled: true } });
    assert.equal((await as('admin@sunrise.demo.com', `/texting/numbers/${local}/conversations`)).status, 404);
    assert.equal((await send('admin@sunrise.demo.com', local, { to: CUSTOMER, text: 'x' })).status, 404);
    assert.equal((await as(SUPER, `/texting/numbers/${local}/conversations?tenantId=1`)).status, 403);
    assert.equal((await setup('admin@sunrise.demo.com', `/numbers/${local}`, 'PUT', { texting: false })).status, 404);

    // Everything texting did up to here, before the app sign-in below adds an
    // app device of its own (which is the app's doing, not texting's).
    switchAfter = stable(pjsip(1)) + stable(pjsip(2));
    // The plain user signs in to the app; they see only what they were given.
    const app = await portal.call('/auth/mobile/login', { method: 'POST', body: { email: USER, password: 'demo1234', install_id: 'texting-test-install' } });
    assert.equal(app.status, 200, app.text);
    const tok = app.body.token;
    const userId = portal.inDb(`return db.prepare("SELECT id FROM users WHERE email = '${USER}'").get().id`);
    const before = await portal.call('/mobile/texting', { token: tok });
    assert.equal(before.status, 200, before.text);
    assert.equal(before.body.data.enabled, true);
    assert.equal(before.body.data.simulated, true);
    assert.ok(!before.body.data.numbers.some((n) => n.id === local));
    assert.equal((await portal.call(`/mobile/texting/${local}/conversations`, { token: tok })).status, 404);
    await setup(ADMIN, `/numbers/${local}`, 'PUT', { people: [userId] });
    const after = await portal.call('/mobile/texting', { token: tok });
    assert.ok(after.body.data.numbers.some((n) => n.id === local && n.can_send));
    const sent = await portal.call(`/mobile/texting/${local}/messages`, { token: tok, method: 'POST', body: { to: CUSTOMER, text: 'From the app' } });
    assert.equal(sent.status, 201, sent.text);
    const thread = await portal.call(`/mobile/texting/${local}/conversations/${encodeURIComponent(CUSTOMER)}`, { token: tok });
    assert.equal(thread.body.data.messages.at(-1).body, 'From the app');
    // Somebody from another account cannot be named into the list.
    const outsider = portal.inDb(`return db.prepare("SELECT id FROM users WHERE tenant_id = 2 LIMIT 1").get().id`);
    assert.equal((await setup(ADMIN, `/numbers/${local}`, 'PUT', { people: [outsider] })).status, 422);
  });

  test('the platform submits a brand, a campaign and a number to Telnyx, and reads the verdicts back', async () => {
    const t2 = (p, method, body) => as(SUPER, `/texting${p}?tenantId=2`, { method, body });
    await t2('/platform', 'PUT', { enabled: true });
    const gaps = await t2('/platform/brand/submit', 'POST');
    assert.equal(gaps.status, 422);
    assert.match(gaps.body.error, /Fill in the brand name/);
    await t2('/brand', 'PUT', {
      entity_type: 'SOLE_PROPRIETOR', display_name: 'Sunrise Bakery', first_name: 'Sam', last_name: 'Sun', mobile_phone: '4155550111',
      vertical: 'RETAIL', email: 'sam@sunrise.example', phone: '4155550112', street: '2 Bay St', city: 'Oakland', state: 'CA', postal_code: '94601',
    });
    const submitted = await t2('/platform/brand/submit', 'POST');
    assert.equal(submitted.status, 200, submitted.text);
    assert.equal(submitted.body.data.brand.status, 'pending');
    assert.equal(submitted.body.data.brand.provider_id, 'BRAND-1');
    const sentBrand = asked.find((a) => a.key === 'POST /10dlc/brand');
    assert.equal(sentBrand.auth, 'Bearer test-key-not-real');
    assert.equal(sentBrand.body.entityType, 'SOLE_PROPRIETOR');
    assert.equal(sentBrand.body.mobilePhone, '+14155550111');
    assert.equal(sentBrand.body.postalCode, '94601');
    assert.equal(sentBrand.body.webhookURL, 'https://portal.example.test/api/webhooks/telnyx');
    assert.equal(sentBrand.body.ein, undefined, 'a sole proprietor has no EIN');

    // Telnyx's notice is a prompt to ask, not a verdict to believe.
    const notice = JSON.stringify({ data: { event_type: '10dlc.brand.update', id: 'evt-brand-1', payload: { brandId: 'BRAND-1', status: 'failed' } } });
    const at = Math.floor(Date.now() / 1000);
    await portal.call('/webhooks/telnyx', { method: 'POST', rawBody: notice, headers: { 'telnyx-signature-ed25519': sign(notice, at), 'telnyx-timestamp': String(at) } });
    await new Promise((r) => setTimeout(r, 400));
    let state = await t2('/setup', 'GET');
    assert.equal(state.body.data.brand.status, 'approved', 'read back from Telnyx as OK / VERIFIED');
    assert.match(state.body.data.brand.provider_status, /OK \/ VERIFIED/);

    const made = await t2('/campaigns', 'POST', {
      use_case: 'MIXED', description: 'Orders and offers', message_flow: 'Opt in at the till', sample1: 'Bread is out', sample2: 'Order ready',
      help_message: 'Sunrise: 415-555-0112', opt_out_message: 'Sunrise: stopped',
    });
    const cid = made.body.data.campaigns[0].id;
    const sub = await t2(`/platform/campaigns/${cid}/submit`, 'POST');
    assert.equal(sub.status, 200, sub.text);
    assert.equal(sub.body.data.campaigns[0].status, 'pending');
    const sentCampaign = asked.find((a) => a.key === 'POST /10dlc/campaignBuilder').body;
    assert.equal(sentCampaign.brandId, 'BRAND-1');
    assert.equal(sentCampaign.usecase, 'MIXED');
    assert.equal(sentCampaign.optoutMessage, 'Sunrise: stopped');
    const checked = await t2(`/platform/campaigns/${cid}/refresh`, 'POST');
    assert.equal(checked.body.data.campaigns[0].status, 'approved');

    await t2(`/numbers/${otherNumber}`, 'PUT', { texting: true, campaign_id: cid });
    const assigned = await t2(`/platform/numbers/${otherNumber}/assign`, 'POST');
    assert.equal(assigned.status, 200, assigned.text);
    assert.equal(assigned.body.data.numbers.find((n) => n.id === otherNumber).assignment, 'pending');
    assert.equal(asked.find((a) => a.key === 'POST /10dlc/phone_number_campaigns').body.campaignId, 'CAMP-1');
  });

  test('a toll-free verification can be read back from Telnyx, with its reason', async () => {
    await setup(SUPER, `/platform/numbers/${tollFree}/tollfree`, 'POST', { request_id: 'TFV-9' });
    const r = await setup(SUPER, `/platform/numbers/${tollFree}/tollfree-refresh`, 'POST');
    assert.equal(r.status, 200, r.text);
    const n = r.body.data.numbers.find((x) => x.id === tollFree);
    assert.equal(n.tollfree.status, 'rejected');
    assert.equal(n.tollfree.reason, 'Opt-in is not described');
    assert.match((await send(ADMIN, tollFree, { to: CUSTOMER, text: 'x' })).body.error, /Opt-in is not described/);
  });

  test('voicemail notices never start leaving from a number that is not cleared to text', () => {
    const sender = (t) => portal.inDb(`const p = await import('./src/services/sms-provider.js'); return p.senderFor(${t});`);
    // Tenant 1: the approved local number, not the unapproved ones.
    assert.equal(sender(1), LOCAL);
    portal.inDb(`db.prepare("UPDATE sms_campaigns SET status = 'pending' WHERE tenant_id = 1").run()`);
    assert.notEqual(sender(1), LOCAL);
    assert.notEqual(sender(1), TOLL_FREE);
    portal.inDb(`db.prepare("UPDATE sms_campaigns SET status = 'approved' WHERE tenant_id = 1").run()`);
  });

  test('retention deletes old conversations, by the account’s setting, and nothing else', async () => {
    assert.equal((await setup(ADMIN, '/setup', 'PUT', { retention_days: 10 })).status, 422);
    assert.equal((await setup(ADMIN, '/setup', 'PUT', { retention_days: 90 })).status, 200);
    const left = portal.inDb(`
      db.prepare("INSERT INTO sms_messages (tenant_id, purpose, to_number, body, direction, did_id, peer_number, created_at) VALUES (1, 'texting', '${CUSTOMER}', 'old', 'out', ${local}, '${CUSTOMER}', datetime('now','-100 days'))").run();
      db.prepare("INSERT INTO sms_messages (tenant_id, purpose, to_number, body, direction, did_id, peer_number, created_at) VALUES (1, 'texting', '${CUSTOMER}', 'recent', 'out', ${local}, '${CUSTOMER}', datetime('now','-80 days'))").run();
      db.prepare("INSERT INTO sms_messages (tenant_id, purpose, to_number, body, created_at) VALUES (1, 'voicemail', '${CUSTOMER}', 'vm', datetime('now','-100 days'))").run();
      const t = await import('./src/services/texting.js');
      const s = await import('./src/services/sms.js');
      const removed = t.pruneTexting();
      // The platform's own log window leaves business conversations alone.
      db.prepare("INSERT INTO sms_messages (tenant_id, purpose, to_number, body, direction, did_id, peer_number, created_at) VALUES (1, 'texting', '${CUSTOMER}', 'kept by account', 'out', ${local}, '${CUSTOMER}', datetime('now','-60 days'))").run();
      s.pruneSmsMessages(30);
      return { removed, bodies: db.prepare("SELECT body FROM sms_messages WHERE body IN ('old','recent','vm','kept by account')").all().map((r) => r.body) };`);
    assert.equal(left.removed, 1);
    assert.deepEqual(left.bodies.sort(), ['kept by account', 'recent']);
  });

  test('none of it touches the switch configuration', () => {
    assert.equal(switchAfter, switchBefore);
  });
});

describe('what review of business texting found', () => {
  const SUNRISE = 'admin@sunrise.demo.com';
  const t2 = (p, method, body) => as(SUPER, `/texting${p}?tenantId=2`, { method, body });
  const sender = (t) => portal.inDb(`const p = await import('./src/services/sms-provider.js'); return p.senderFor(${t});`);
  const optedOut = (t, n) => portal.inDb(`return Boolean(db.prepare('SELECT 1 FROM sms_opt_outs WHERE tenant_id = ${t} AND number = ?').get('${n}'))`);
  let otherE164;

  before(() => {
    otherE164 = portal.inDb(`return db.prepare('SELECT e164 FROM dids WHERE id = ${otherNumber}').get().e164`);
  });

  test('a number on a Telnyx campaign sends only once the carrier has attached it', async () => {
    // Tenant 2's number is on an approved campaign, but still being attached.
    let r = await send(SUNRISE, otherNumber, { to: CUSTOMER, text: 'Bread is out' });
    assert.equal(r.status, 422);
    assert.match(r.body.error, /still attaching this number/);
    assert.notEqual(sender(2), otherE164, 'nor does it send voicemail notices');

    replies[`GET /10dlc/phone_number_campaigns/${encodeURIComponent(otherE164)}`] = { assignmentStatus: 'ASSIGNED' };
    const checked = await t2(`/platform/numbers/${otherNumber}/assignment`, 'POST');
    assert.equal(checked.status, 200, checked.text);
    r = await send(SUNRISE, otherNumber, { to: CUSTOMER, text: 'Bread is out' });
    assert.equal(r.status, 201, r.text);
    const noted = portal.inDb(`return db.prepare("SELECT detail FROM audit_log WHERE action = 'texting.assignment_status' AND tenant_id = 2").get()`);
    assert.match(noted.detail, /"to":"assigned"/);

    // Moving it to another campaign starts the attaching again.
    const second = await t2('/campaigns', 'POST', { name: 'Second' });
    const cid = second.body.data.campaigns.at(-1).id;
    portal.inDb(`db.prepare("UPDATE sms_campaigns SET status = 'approved', mode = 'telnyx', provider_id = 'CAMP-2' WHERE id = ${cid}").run()`);
    await t2(`/numbers/${otherNumber}`, 'PUT', { campaign_id: cid });
    r = await send(SUNRISE, otherNumber, { to: CUSTOMER, text: 'x' });
    assert.match(r.body.error, /not been attached to its 10DLC campaign/);
  });

  test('a corrected brand is updated at the registry, not registered a second time', async () => {
    portal.inDb(`db.prepare("UPDATE sms_brands SET status = 'rejected', reason = 'Address mismatch' WHERE tenant_id = 2").run()`);
    const r = await t2('/platform/brand/submit', 'POST');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.data.brand.provider_id, 'BRAND-1');
    assert.equal(asked.filter((a) => a.key === 'POST /10dlc/brand').length, 1);
    assert.equal(asked.filter((a) => a.key === 'PUT /10dlc/brand/BRAND-1').length, 1);
    assert.equal(asked.find((a) => a.key === 'PUT /10dlc/brand/BRAND-1').body.displayName, 'Sunrise Bakery');
  });

  test('STOP counts even on a number, or an account, with texting off', async () => {
    // A number of an account with texting on, that is not itself texting.
    assert.equal((await inbound('STOP', { from: '+14155550126', to: LOCAL2 })).status, 200);
    assert.equal(optedOut(1, '+14155550126'), true);
    assert.match((await send(ADMIN, local, { to: '+14155550126', text: 'x' })).body.error, /replied STOP/);

    // An account with texting off altogether.
    await t2('/platform', 'PUT', { enabled: false });
    assert.equal((await inbound('Stop', { from: '+14155550127', to: otherE164 })).status, 200);
    assert.equal(optedOut(2, '+14155550127'), true);
    // The message itself is not kept, and START counts the same way.
    assert.equal(portal.inDb(`return db.prepare("SELECT count(*) AS n FROM sms_messages WHERE from_number = '+14155550127'").get().n`), 0);
    await inbound('start', { from: '+14155550127', to: otherE164 });
    assert.equal(optedOut(2, '+14155550127'), false);
  });

  test('an administrator cannot change the notice sender while texting is off', async () => {
    const before = sender(2);
    const r = await as(SUNRISE, `/texting/numbers/${otherNumber}`, { method: 'PUT', body: { texting: false } });
    assert.equal(r.status, 403);
    assert.equal(sender(2), before);
    await t2('/platform', 'PUT', { enabled: true });
  });

  test('HELP is answered once a day per person, whatever they send', async () => {
    const helped = () =>
      portal.inDb(`return db.prepare("SELECT count(*) AS n FROM sms_messages WHERE direction = 'out' AND user_id IS NULL AND peer_number = '+14155550124'").get().n`);
    const was = helped();
    assert.ok(was >= 1);
    await inbound('HELP', { from: '+14155550124' });
    await inbound('info', { from: '+14155550124' });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(helped(), was);
    assert.ok(portal.inDb(`return db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'texting.help_answered'").get().n`) >= 1);
  });

  test('a picture link that points at a private address is not fetched', async () => {
    await inbound('look', { from: '+14155550128', media: [{ url: 'https://127.0.0.1:9/x.png', content_type: 'image/png', size: 10 }, { url: 'http://example.com/y.png', content_type: 'image/png' }] });
    await new Promise((r) => setTimeout(r, 300));
    const rows = portal.inDb(`return db.prepare("SELECT m.status FROM sms_media m JOIN sms_messages s ON s.id = m.message_id WHERE s.from_number = '+14155550128' ORDER BY m.id").all().map((r) => r.status)`);
    assert.deepEqual(rows, ['remote', 'failed']);
  });

  test('after the platform turns texting off, notices keep to a cleared number and pictures are not served', async () => {
    await setup(ADMIN, `/numbers/${local2}`, 'PUT', { texting: true });
    assert.equal(sender(1), LOCAL);
    const pic = portal.inDb(`return db.prepare("SELECT m.id FROM sms_media m WHERE m.tenant_id = 1 AND m.status = 'stored' ORDER BY m.id").get().id`);
    assert.equal((await as(ADMIN, `/texting/media/${pic}`)).status, 200);
    await setup(SUPER, '/platform', 'PUT', { enabled: false });
    assert.equal(sender(1), LOCAL, 'not the uncleared number turned on while texting was on');
    assert.equal((await as(ADMIN, `/texting/media/${pic}`)).status, 404);
    assert.equal((await as(ADMIN, `/mobile/texting/media/${pic}`)).status, 404);
    await setup(SUPER, '/platform', 'PUT', { enabled: true });
    assert.equal((await as(ADMIN, `/texting/media/${pic}`)).status, 200);
  });

  test('a number moved to another account takes none of its texting with it', async () => {
    const pic = portal.inDb(`return db.prepare("SELECT m.id FROM sms_media m WHERE m.tenant_id = 1 AND m.status = 'stored' ORDER BY m.id").get().id`);
    // The toll-free number, verified and texting, holding a conversation.
    await setup(SUPER, `/platform/numbers/${tollFree}/tollfree`, 'POST', { status: 'approved' });
    assert.equal((await send(ADMIN, tollFree, { to: CUSTOMER, text: 'Acme private' })).status, 201);
    await setup(ADMIN, `/numbers/${tollFree}`, 'PUT', { people: [] });

    const moved = await as(SUPER, `/dids/${tollFree}`, { method: 'PATCH', body: { tenant_id: 2 } });
    assert.equal(moved.status, 200, moved.text);
    const row = portal.inDb(`return db.prepare('SELECT sms_enabled, tollfree_status, tollfree_request_id, sms_campaign_id FROM dids WHERE id = ${tollFree}').get()`);
    assert.deepEqual(row, { sms_enabled: 0, tollfree_status: 'not_started', tollfree_request_id: '', sms_campaign_id: null });

    // Even turned on by its new account, the old conversations are not there.
    assert.equal((await t2(`/numbers/${tollFree}`, 'PUT', { texting: true })).status, 200);
    const list = await as(SUNRISE, `/texting/numbers/${tollFree}/conversations`);
    assert.equal(list.status, 200, list.text);
    assert.deepEqual(list.body.data, []);
    const thread = await as(SUNRISE, `/texting/numbers/${tollFree}/conversations/${encodeURIComponent(CUSTOMER)}`);
    assert.deepEqual(thread.body.data.messages, []);
    const mine = (await as(SUNRISE, '/texting')).body.data.numbers.find((n) => n.id === tollFree);
    assert.equal(mine.unread, 0);
    assert.equal(mine.can_send, false, 'it is not verified for its new account');
    assert.equal((await as(SUNRISE, `/texting/media/${pic}`)).status, 404);
    assert.equal((await as(SUNRISE, `/mobile/texting/media/${pic}`)).status, 404);
  });
});
