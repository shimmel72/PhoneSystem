import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { demoPortal, ADMIN, SUPER } from './helpers/demo.js';
import { startTelnyx, telnyxError, telnyxId } from './helpers/telnyx-stub.js';

/**
 * Texting, against a carrier that refuses things the ways Telnyx documents.
 *
 * Telnyx answers 40300 for a person who texted STOP, for a number that is on
 * no messaging profile, and for a destination it cannot reach. All three used
 * to be written down as the person opting out. What has to hold now: only the
 * first is; a block written down by mistake can be undone by the platform;
 * and nothing here can undo a real STOP.
 */
const LOCAL = '+18885550142'; // toll-free, so it needs no campaign to send
const PROFILE = telnyxId();
const OFF = telnyxId();
const KEYS = crypto.generateKeyPairSync('ed25519');

let carrier;
let portal;
let did;
let mood = 'ok'; // how the carrier answers a send
let on = null; // the messaging profile the number is on
let blocks = [];
let down = false;
let identity = 'UNVERIFIED';
let mobile = ''; // the number the registry would text
let nth = 200;
const person = () => `+1415555${String((nth += 1)).padStart(4, '0')}`;

const REFUSALS = {
  stop: { code: '40300', title: 'Blocked due to STOP message', detail: `Messages cannot be sent from '${LOCAL}' to 'them' due to an existing block rule.` },
  profile: { code: '40300', title: 'Forbidden', detail: `The from number ${LOCAL} is not assigned to a messaging profile.` },
  unreachable: { code: '40300', title: 'Destination number unreachable', detail: 'The destination number is not reachable on the carrier network.' },
};

before(async () => {
  carrier = await startTelnyx({
    'POST /messages': ({ body }) =>
      REFUSALS[mood] ? telnyxError(403, REFUSALS[mood]) : { data: { id: telnyxId(), to: [{ phone_number: body.to, status: 'queued' }] } },
    'GET /phone_numbers': ({ search }) => ({
      data: search.get('filter[phone_number]') === LOCAL ? [{ id: '1293384261075731499', phone_number: LOCAL }] : [],
    }),
    'GET /phone_numbers/{id}/messaging': () => ({ data: { id: '1293384261075731499', phone_number: LOCAL, messaging_profile_id: on } }),
    'PATCH /phone_numbers/{id}/messaging': ({ body }) => {
      on = body.messaging_profile_id;
      return { data: { id: '1293384261075731499', phone_number: LOCAL, messaging_profile_id: on } };
    },
    'GET /messaging_profiles': () => ({ data: [{ id: PROFILE, name: 'Business texts', enabled: true }, { id: OFF, name: 'Old', enabled: false }] }),
    'GET /messaging_optouts': ({ search }) =>
      down
        ? telnyxError(500, { title: 'Internal error' })
        : {
            data: blocks.filter((b) =>
              search.get('filter[from]') ? b.from === search.get('filter[from]') : b.messaging_profile_id === search.get('filter[messaging_profile_id]')),
            meta: { total_pages: 1, total_results: 0, page_number: 1, page_size: 250 },
          },
    'POST /10dlc/brand': ({ body }) => {
      mobile = body.mobilePhone;
      return { brandId: 'b-sole', status: 'OK', identityStatus: identity, entityType: 'SOLE_PROPRIETOR' };
    },
    'PUT /10dlc/brand/{brandId}': () => ({ brandId: 'b-sole', status: 'OK', identityStatus: identity, entityType: 'SOLE_PROPRIETOR' }),
    'GET /10dlc/brand/{brandId}': () => ({ brandId: 'b-sole', mobilePhone: mobile, status: 'OK', identityStatus: identity, entityType: 'SOLE_PROPRIETOR' }),
    'POST /10dlc/brand/{brandId}/smsOtp': ({ body }) =>
      body.pinSms.includes('@OTP_PIN@') ? { brandId: 'b-sole', referenceId: 'OTP1' } : telnyxError(400, { detail: 'pinSms needs @OTP_PIN@' }),
    'PUT /10dlc/brand/{brandId}/smsOtp': ({ body }) => {
      if (body.otpPin !== '123456') return telnyxError(400, { code: '10015', detail: 'Invalid OTP pin' });
      identity = 'VERIFIED';
      return undefined;
    },
  });
  portal = await demoPortal({
    prefix: 'texting-carrier-',
    env: {
      SMS_PROVIDER: 'telnyx',
      TELNYX_API_KEY: 'test-key-not-real',
      TELNYX_API_URL: carrier.base,
      TELNYX_PUBLIC_KEY: KEYS.publicKey.export({ type: 'spki', format: 'der' }).subarray(12).toString('base64'),
      TELNYX_MESSAGING_PROFILE_ID: '',
    },
  });
  did = portal.inDb(`
    db.prepare('UPDATE tenants SET texting_enabled = 1 WHERE id = 1').run();
    return db.prepare("INSERT INTO dids (reseller_id, tenant_id, e164, status, sms_enabled, tollfree_status) VALUES (1, 1, '${LOCAL}', 'active', 1, 'approved') RETURNING id").get().id;`);
});
after(async () => {
  await portal?.stop();
  await carrier?.stop();
});

const as = async (email, p, method = 'GET', body) => portal.call(p, { method, body, token: await portal.login(email) });
const send = (to) => as(ADMIN, `/texting/numbers/${did}/messages`, 'POST', { to, text: 'Your order is ready' });
const platform = (p, method, body) => as(SUPER, `/texting/platform${p}?tenantId=1`, method, body);
const undo = (number) => platform('/opt-outs/undo', 'POST', { number });
const kept = async (n) => (await as(ADMIN, '/texting/opt-outs')).body.data.find((o) => o.number === n) ?? null;
const inbound = (text, from) => {
  const id = telnyxId();
  const rawBody = JSON.stringify({ data: { event_type: 'message.received', id, payload: { id, type: 'SMS', from: { phone_number: from }, to: [{ phone_number: LOCAL }], text } } });
  const at = String(Math.floor(Date.now() / 1000));
  return portal.call('/webhooks/telnyx', {
    method: 'POST', rawBody,
    headers: { 'telnyx-timestamp': at, 'telnyx-signature-ed25519': crypto.sign(null, Buffer.from(`${at}|${rawBody}`), KEYS.privateKey).toString('base64') },
  });
};

describe('what a refused text means', () => {
  test('a number on no messaging profile is a set-up fault: nobody is opted out, and it says what to do', async () => {
    const them = person();
    mood = 'profile';
    const r = await send(them);
    assert.equal(r.status, 409, r.text);
    assert.match(r.body.error, /on no messaging profile.*Ask your provider/s);
    assert.equal(await kept(them), null, 'and they are not on the opt-out list');
    const seen = (await as(ADMIN, '/texting/setup')).body.data.numbers.find((n) => n.id === did);
    assert.equal(seen.messaging_profile.id, '');
    assert.ok(seen.messaging_profile.checked_at, 'the set-up page shows the fault');
  });

  test('a destination that cannot be reached opts nobody out either', async () => {
    const them = person();
    mood = 'unreachable';
    const r = await send(them);
    assert.ok(r.status >= 400);
    assert.match(r.body.error, /not reachable/);
    assert.equal(await kept(them), null);
  });

  test('a STOP the carrier holds is still written down', async () => {
    const them = person();
    mood = 'stop';
    const r = await send(them);
    assert.equal(r.status, 422);
    assert.match(r.body.error, /replied STOP/);
    assert.equal((await kept(them)).source, 'carrier');
  });
});

describe('undoing an opt-out nobody asked for', () => {
  const wrongly = (n) =>
    portal.inDb(`db.prepare("INSERT INTO sms_opt_outs (tenant_id, number, keyword, source, did_id) VALUES (1, '${n}', 'STOP', 'carrier', ${did})").run();
      const { systemAudit } = await import('./src/lib/audit.js');
      const row = db.prepare('SELECT * FROM dids WHERE id = ${did}').get();
      db.prepare("INSERT INTO audit_log (actor_email, tenant_id, action, detail) VALUES ('system', 1, 'texting.opted_out', ?)").run(JSON.stringify({ number: '${n}', by: 'carrier' }));`);

  test('the platform can, once Telnyx says it holds no block, and it is in the activity log', async () => {
    const them = person();
    wrongly(them);
    mood = 'ok';
    assert.equal((await send(them)).status, 422, 'blocked here until it is undone');
    assert.equal((await as(ADMIN, '/texting/platform/opt-outs/undo', 'POST', { number: them })).status, 403, 'not by the account');
    const r = await undo(them);
    assert.equal(r.status, 200, r.text);
    assert.equal(await kept(them), null);
    assert.equal((await send(them)).status, 201);
    const log = portal.inDb(`return db.prepare("SELECT detail FROM audit_log WHERE action = 'texting.opt_out_undone' ORDER BY id DESC").get().detail`);
    assert.match(log, new RegExp(them.slice(1)));
  });

  test('not when Telnyx holds a block, on the number or anywhere on its profile, blanked out or not', async () => {
    const them = person();
    wrongly(them);
    on = PROFILE;
    for (const block of [
      { from: LOCAL, to: them, messaging_profile_id: null },
      { from: '+12165550000', to: them, messaging_profile_id: PROFILE },
      { from: them, to: LOCAL, messaging_profile_id: PROFILE },
      { from: LOCAL, to: `${them.slice(0, 8)}****`, messaging_profile_id: PROFILE },
    ]) {
      blocks = [block];
      const r = await undo(them);
      assert.equal(r.status, 409, JSON.stringify(block));
      assert.match(r.body.error, /Telnyx holds a STOP.*START/s);
      assert.ok(await kept(them));
    }
    blocks = [{ from: LOCAL, to: '+13125550000', messaging_profile_id: PROFILE }];
    assert.equal((await undo(them)).status, 200, 'somebody else\'s STOP is no obstacle');
    blocks = [];
  });

  test('not when Telnyx cannot be asked', async () => {
    const them = person();
    wrongly(them);
    down = true;
    const r = await undo(them);
    down = false;
    assert.equal(r.status, 424);
    assert.ok(await kept(them));
  });

  test('never when they texted STOP, even after the record or the conversation is gone', async () => {
    const them = person();
    await inbound('STOP', them);
    assert.equal((await kept(them)).source, 'text');
    let r = await undo(them);
    assert.equal(r.status, 409);
    assert.match(r.body.error, /texted STOP/);

    // As the old code could leave it: their STOP replaced by a carrier refusal.
    portal.inDb(`db.prepare("UPDATE sms_opt_outs SET source = 'carrier' WHERE number = '${them}'").run(); db.prepare("DELETE FROM sms_messages WHERE peer_number = '${them}'").run();`);
    r = await undo(them);
    assert.equal(r.status, 409);
    assert.match(r.body.error, /asked this account not to text/);
    assert.ok(await kept(them));

    await inbound('START', them);
    assert.equal(await kept(them), null, 'only they can, by texting START');
  });

  test('never when an administrator wrote down that they asked, also over a carrier record', async () => {
    const them = person();
    wrongly(them);
    await as(ADMIN, '/texting/opt-outs', 'POST', { number: them });
    assert.equal((await kept(them)).source, 'admin');
    assert.equal((await undo(them)).status, 409);
    portal.inDb(`const t = await import('./src/services/texting.js'); t.recordOptOut(1, '${them}', { source: 'carrier' });`);
    assert.equal((await kept(them)).source, 'admin', 'a carrier refusal does not replace it');
  });
});

describe('the messaging profile', () => {
  test('the platform sees and sets it; one that is off, unknown, or somebody else\'s to set is refused', async () => {
    on = null;
    const list = await platform('/messaging-profiles', 'GET');
    assert.deepEqual(list.body.data.map((p) => [p.name, p.enabled]), [['Business texts', true], ['Old', false]]);
    const profile = (id) => platform(`/numbers/${did}/profile`, 'POST', { profile_id: id });
    assert.equal((await profile(OFF)).status, 422);
    assert.equal((await profile(telnyxId())).status, 422);
    assert.equal((await as(ADMIN, `/texting/platform/numbers/${did}/profile`, 'POST', { profile_id: PROFILE })).status, 403);
    assert.equal(on, null, 'nothing was sent for any of those');
    const r = await profile(PROFILE);
    assert.equal(r.status, 200, r.text);
    assert.equal(on, PROFILE);
    assert.equal(r.body.data.numbers.find((n) => n.id === did).messaging_profile.id, PROFILE);
    on = null;
    const again = await platform(`/numbers/${did}/profile-refresh`, 'POST');
    assert.equal(again.body.data.numbers.find((n) => n.id === did).messaging_profile.id, '', 'a change made at Telnyx is seen');
  });

  test('a number Telnyx does not have is said to be that', async () => {
    const other = portal.inDb(`return db.prepare("SELECT id FROM dids WHERE tenant_id = 1 AND e164 != '${LOCAL}' LIMIT 1").get().id`);
    const r = await platform(`/numbers/${other}/profile-refresh`, 'POST');
    assert.equal(r.status, 409);
    assert.match(r.body.error, /not on this platform's Telnyx account/);
  });
});

describe('a sole proprietor\'s code', () => {
  const setup = async () => (await as(ADMIN, '/texting/setup')).body.data;

  test('the brand waits for the code instead of being called rejected, and the code approves it', async () => {
    portal.inDb(`db.prepare('DELETE FROM sms_brands WHERE tenant_id = 1').run()`);
    let r = await as(ADMIN, '/texting/brand/code', 'POST');
    assert.equal(r.status, 409, 'nothing to send before it is submitted');
    r = await as(ADMIN, '/texting/brand', 'PUT', {
      entity_type: 'SOLE_PROPRIETOR', display_name: 'Dana Repairs', first_name: 'Dana', last_name: 'Whitfield', mobile_phone: '216-555-0188',
      email: 'dana@example.com', phone: '216-555-0189', street: '1 Main St', city: 'Cleveland', state: 'OH', postal_code: '44115', vertical: 'PROFESSIONAL',
    });
    assert.equal(r.status, 200, r.text);
    r = await platform('/brand/submit', 'POST');
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([r.body.data.brand.status, r.body.data.brand_awaiting_code, r.body.data.brand_locked], ['pending', true, false]);

    // The wrong mobile is why a code never comes, so it can still be put
    // right -- which the registry takes only as a new registration. Anything
    // else is corrected where it is.
    assert.equal((await as(ADMIN, '/texting/brand', 'PUT', { mobile_phone: '216-555-0190' })).status, 200);
    assert.equal((await platform('/brand/submit', 'POST')).status, 200);
    assert.equal(mobile, '+12165550190');
    assert.equal(carrier.of('POST /10dlc/brand').length, 2);
    assert.equal((await as(ADMIN, '/texting/brand', 'PUT', { city: 'Lakewood' })).status, 200);
    assert.equal((await platform('/brand/submit', 'POST')).status, 200);
    assert.equal(carrier.of('POST /10dlc/brand').length, 2);
    assert.equal(carrier.of('PUT /10dlc/brand/{brandId}').length, 1);

    r = await as(ADMIN, '/texting/brand/code', 'POST');
    assert.equal(r.status, 200, r.text);
    assert.ok(r.body.data.brand.code_sent_at);
    r = await as(ADMIN, '/texting/brand/code/confirm', 'POST', { code: '000000' });
    assert.equal(r.status, 422);
    assert.match(r.body.error, /did not accept that code.*Invalid OTP pin/);
    assert.equal((await setup()).brand.status, 'pending');
    r = await as(ADMIN, '/texting/brand/code/confirm', 'POST', { code: '123456' });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([r.body.data.brand.status, r.body.data.brand_awaiting_code, r.body.data.brand_locked], ['approved', false, true]);
  });

  test('one that was called rejected for want of the code can still be finished', async () => {
    identity = 'UNVERIFIED';
    portal.inDb(`db.prepare("UPDATE sms_brands SET status = 'rejected', provider_status = 'OK / UNVERIFIED' WHERE tenant_id = 1").run()`);
    assert.equal((await setup()).brand_awaiting_code, true);
    assert.equal((await as(ADMIN, '/texting/brand/code', 'POST')).status, 200);
    assert.equal((await as(ADMIN, '/texting/brand/code/confirm', 'POST', { code: '123456' })).body.data.brand.status, 'approved');
  });

  test('any other business is still told it was rejected, and has no code to send', async () => {
    const { brandVerdict } = await import('../src/services/tendlc.js');
    assert.equal(brandVerdict({ status: 'OK', identityStatus: 'UNVERIFIED', entityType: 'PRIVATE_PROFIT' }).status, 'rejected');
    assert.equal(brandVerdict({ status: 'OK', identityStatus: 'SELF_DECLARED' }, { entityType: 'SOLE_PROPRIETOR', was: 'approved' }).status, 'approved');
    portal.inDb(`db.prepare("UPDATE sms_brands SET entity_type = 'PRIVATE_PROFIT', status = 'pending' WHERE tenant_id = 1").run()`);
    assert.equal((await as(ADMIN, '/texting/brand/code', 'POST')).status, 409);
  });
});

test('nothing was sent that Telnyx\'s published document would refuse', () => {
  assert.deepEqual(carrier.refused, []);
  assert.deepEqual(carrier.invented, []);
});
