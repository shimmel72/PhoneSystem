import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { demoPortal, ADMIN, SUPER, USER } from './helpers/demo.js';
import { startTelnyx, telnyxError, telnyxId } from './helpers/telnyx-stub.js';

/**
 * Toll-free verification from the portal (services/tollfree-verification.js),
 * against a stand-in that holds every request to Telnyx's published schema.
 *
 * What has to hold: nothing goes to Telnyx that a person has not saved and
 * said they checked; one number gets one request, however often somebody
 * presses the button; a refusal is shown with its reason and is corrected on
 * the same request, without taking other numbers off it; and one account's
 * form is never another account's.
 */
const FREE = '+18885550142';
const SECOND = '+18885550143';
const LOCAL = '+12165550177';
const PROFILE = telnyxId();
const SUNRISE = 'admin@sunrise.demo.com';
const KEYS = crypto.generateKeyPairSync('ed25519');
const LIST = 'GET /messaging_tollfree/verification/requests';
const MAKE = 'POST /messaging_tollfree/verification/requests';
const ONE = 'GET /messaging_tollfree/verification/requests/{id}';
const CORRECT = 'PATCH /messaging_tollfree/verification/requests/{id}';
const REMOVE = 'DELETE /messaging_tollfree/verification/requests/{id}';

let carrier;
let portal;
let ids;
let onProfile = PROFILE;
let refusal = null; // how the next form is answered
let slow = 0;
let unreadable = null; // { [operation]: what is answered in place of the truth }
const held = new Map(); // the requests Telnyx holds

const gone = () => telnyxError(404, { code: '10005', title: 'Resource not found' });
const number = (search) => search.get('filter[phone_number]');

before(async () => {
  const truth = {
    'GET /phone_numbers': ({ search }) => ({ data: [{ id: `n${number(search)}`, phone_number: number(search) }] }),
    'GET /phone_numbers/{id}/messaging': ({ params }) => ({ data: { id: params[0], messaging_profile_id: onProfile } }),
    [LIST]: ({ search }) => {
      const records = [...held.values()].filter((r) => r.phoneNumbers.some((p) => p.phoneNumber.includes(search.get('phone_number').slice(0, 9))));
      return { records, total_records: records.length };
    },
    [MAKE]: async ({ body }) => {
      if (slow) await new Promise((r) => setTimeout(r, slow));
      if (refusal) return refusal;
      const id = telnyxId();
      held.set(id, { ...body, id, verificationStatus: 'Waiting For Vendor' });
      return { ...body, id, verificationRequestId: 'TFV-1', verificationStatus: 'In Progress' };
    },
    [ONE]: ({ params }) => held.get(params[0]) ?? gone(),
    [CORRECT]: ({ params, body }) => {
      const r = held.get(params[0]);
      if (!r) return gone();
      if (refusal) return refusal;
      const before = r.verificationStatus;
      Object.assign(r, body, { verificationStatus: 'In Progress' });
      delete r.reason;
      return { ...r, verificationRequestId: 'TFV-1', verificationStatus: before, reason: undefined };
    },
    [REMOVE]: ({ params }) => {
      const r = held.get(params[0]);
      if (!r) return gone();
      if (r.verificationStatus !== 'Rejected') return telnyxError(400, { code: '10015', detail: 'Request is not rejected' });
      held.delete(params[0]);
      return undefined;
    },
  };
  carrier = await startTelnyx(Object.fromEntries(Object.entries(truth).map(([key, answer]) =>
    [key, (r) => (unreadable && key in unreadable ? { status: 200, body: unreadable[key] } : answer(r))])));
  portal = await demoPortal({
    prefix: 'tollfree-',
    env: {
      SMS_PROVIDER: 'simulated',
      TELNYX_API_KEY: 'test-key-not-real',
      TELNYX_API_URL: carrier.base,
      TELNYX_PUBLIC_KEY: KEYS.publicKey.export({ type: 'spki', format: 'der' }).subarray(12).toString('base64'),
      PUBLIC_BASE_URL: 'https://portal.example.test',
    },
  });
  ids = portal.inDb(`
    const add = (n) => db.prepare("INSERT INTO dids (reseller_id, tenant_id, e164, status) VALUES (1, 1, ?, 'active') RETURNING id").get(n).id;
    db.prepare(\`INSERT INTO sms_brands (tenant_id, entity_type, display_name, company_name, ein, website, email, phone, street, city, state, postal_code)
      VALUES (1, 'PRIVATE_PROFIT', 'Acme', 'Acme Manufacturing LLC', '12-3456789', 'https://acme.example.com', 'office@acme.example.com', '+12165550100', '1 Lake St', 'Cleveland', 'OH', '44114')\`).run();
    db.prepare(\`INSERT INTO sms_campaigns (tenant_id, name, use_case, description, message_flow, sample1, sample2, help_message)
      VALUES (1, 'Orders', 'MIXED', 'Order updates for customers', 'A box on the order form', 'Acme: your order is ready.', 'Acme: thank you.', 'Acme: call us')\`).run();
    return { free: add('${FREE}'), second: add('${SECOND}'), local: add('${LOCAL}') };`);
});
after(async () => {
  await portal?.stop();
  await carrier?.stop();
});

const as = async (email, p, method = 'GET', body) => portal.call(p, { method, body, token: await portal.login(email) });
const at = (p, tenant) => `/texting${p}?tenantId=${tenant}`;
const form = (did, email = SUPER, tenant = 1) => as(email, at(`/numbers/${did}/tollfree-form`, tenant));
const save = (did, values, { email = SUPER, tenant = 1, revision } = {}) => as(email, at(`/numbers/${did}/tollfree-form`, tenant), 'PUT', { values, ...(revision === undefined ? {} : { revision }) });
const act = (did, action, body, email = SUPER) => as(email, at(`/platform/numbers/${did}/${action}`, 1), 'POST', body);
const send = async (did, body = {}) => act(did, 'tollfree-send', { checked: true, revision: (await form(did)).body.data.revision, ...body });
const row = (did) => portal.inDb(`return db.prepare('SELECT * FROM dids WHERE id = ?').get(${did})`);
const made = () => carrier.of(MAKE).length;
const REST = {
  volume: '1,000', opt_in_links: ['https://acme.example.com/order'], sample_messages: 'Acme: your order is ready.\nReply STOP to opt out.',
};

describe('the form', () => {
  test('is filled in from what the account has said, and says where from', async () => {
    const r = await form(ids.free);
    assert.equal(r.status, 200, r.text);
    const { values, filled, saved, gaps } = r.body.data;
    assert.equal(saved, false);
    assert.equal(values.business_name, 'Acme Manufacturing LLC');
    assert.equal(values.state, 'Ohio', 'Telnyx wants the name, the registration has two letters');
    assert.equal(values.registration_type, 'EIN');
    assert.equal(values.use_case, 'Mixed');
    assert.equal(values.opt_in, 'A box on the order form');
    assert.equal(filled.business_name, 'the business registration');
    assert.match(filled.use_case, /campaign “Orders”/);
    assert.equal(filled.contact_first_name, 'the account');
    assert.ok(gaps.includes('how many texts a month') && gaps.includes('a link that shows how people agree'), 'and what nobody has said is left open');
    assert.equal(values.volume, '');
    assert.match(r.body.data.warnings.join(' '), /do not say how to stop/);
  });

  test('is the account administrator\'s and the platform\'s to fill in, and nobody else\'s', async () => {
    const mine = await form(ids.free, ADMIN);
    assert.equal(mine.status, 200);
    assert.equal('provider_name' in mine.body.data.values, false, 'who applies on their behalf is the platform\'s');
    assert.equal((await form(ids.free, USER)).status, 403);
    assert.equal((await save(ids.free, { city: 'X' }, { email: USER })).status, 403);
    // Another account's administrator, naming either account.
    assert.equal((await form(ids.free, SUNRISE, 2)).status, 404);
    assert.ok([403, 404].includes((await form(ids.free, SUNRISE, 1)).status));
    assert.equal((await save(ids.free, { city: 'X' }, { email: SUNRISE, tenant: 2 })).status, 404);
    // An administrator can save, and cannot send.
    const kept = await save(ids.free, { city: 'Lakewood', provider_name: 'Somebody' }, { email: ADMIN });
    assert.equal(kept.status, 200, kept.text);
    assert.equal(kept.body.data.values.city, 'Lakewood');
    assert.equal((await form(ids.free)).body.data.values.provider_name === 'Somebody', false);
    for (const action of ['tollfree-send', 'tollfree-use', 'tollfree-delete']) assert.equal((await act(ids.free, action, {}, ADMIN)).status, 403);
    assert.equal((await as(ADMIN, at(`/platform/numbers/${ids.free}/tollfree-requests`, 1))).status, 403);
    assert.equal(carrier.requests.length, 0);
  });

  test('says which answer is wrong', async () => {
    const wrong = await save(ids.free, {
      website: 'acme.example.com', state: 'ZZ', registration_country: 'USA', opt_in_links: ['http://localhost/a'], contact_email: 'nobody',
    });
    assert.equal(wrong.status, 422);
    const said = wrong.body.details;
    for (const k of ['website', 'state', 'registration_country', 'opt_in_links.0', 'contact_email']) assert.ok(said[`values.${k}`], `${k}: ${wrong.text}`);
    assert.match((await save(ids.free, { registration_type: 'EIN', registration_number: '123' })).body.details.registration_number, /nine digits/);
    assert.match((await save(ids.free, { contact_phone: '12' })).text, /contact_phone/);
    assert.equal((await form(ids.local)).status, 422, 'a local number has no such form');
  });

  test('is not saved over somebody else\'s change', async () => {
    const { revision } = (await form(ids.free)).body.data;
    assert.equal((await save(ids.free, { city: 'Cleveland' }, { revision })).status, 200);
    const late = await save(ids.free, { city: 'Akron' }, { revision });
    assert.equal(late.status, 409);
    assert.match(late.body.error, /Somebody else changed/);
  });
});

describe('sending it', () => {
  test('needs a complete form, a person who checked it, and the form they looked at', async () => {
    assert.match((await send(ids.free)).body.error, /Fill in .*how many texts a month/);
    const all = (await form(ids.free)).body.data.values;
    const kept = await save(ids.free, { ...all, ...REST });
    assert.equal(kept.status, 200, kept.text);
    assert.deepEqual(kept.body.data.gaps, []);
    assert.equal(kept.body.data.values.sample_messages, 'Acme: your order is ready. Reply STOP to opt out.');
    assert.equal((await send(ids.free, { checked: false })).status, 422);
    assert.equal((await send(ids.free, { checked: undefined })).status, 422);
    assert.equal((await send(ids.free, { revision: kept.body.data.revision - 1 })).status, 409);
    assert.equal(made(), 0);
  });

  test('is refused in plain words for a number on no messaging profile', async () => {
    onProfile = null;
    const r = await send(ids.free);
    assert.equal(r.status, 409, r.text);
    assert.match(r.body.error, /no messaging profile/);
    onProfile = PROFILE;
    assert.equal(made(), 0);
  });

  test('shows which answers Telnyx would not take, in each way it says so', async () => {
    refusal = { status: 400, body: { errors: [{ field: 'businessRegistrationNumber', message: 'This field is required as of February 17th 2026' }] } };
    const one = await send(ids.free);
    assert.equal(one.status, 422, one.text);
    assert.equal(one.body.details.registration_number, 'This field is required as of February 17th 2026');
    refusal = { status: 422, body: { errors: [{ code: '10015', title: 'Bad Request', detail: 'not a state', source: { pointer: '/businessState' } }] } };
    assert.equal((await send(ids.free)).body.details.state, 'not a state');
    refusal = { status: 400, body: { detail: 'phone number is not provisioned' } };
    assert.match((await send(ids.free)).body.error, /not provisioned/);
    refusal = { status: 500, body: {} };
    assert.equal((await send(ids.free)).status, 424, 'not a 502, which a web server in front would replace');
    refusal = null;
    assert.equal(row(ids.free).tollfree_status, 'not_started');
    carrier.requests.length = 0;
  });

  test('makes one request, however many times the button is pressed', async () => {
    slow = 300;
    const both = await Promise.all([send(ids.free), send(ids.free)]);
    slow = 0;
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], both.map((r) => r.text).join('\n'));
    assert.equal(made(), 1);
    const { body } = carrier.of(MAKE)[0];
    assert.deepEqual(body.phoneNumbers, [{ phoneNumber: FREE }]);
    assert.equal(body.businessState, 'Ohio');
    assert.equal(body.messageVolume, '1,000');
    assert.deepEqual(body.optInWorkflowImageURLs, [{ url: 'https://acme.example.com/order' }]);
    assert.equal(body.additionalInformation, 'N/A');
    assert.equal(body.webhookUrl, 'https://portal.example.test/api/webhooks/telnyx');
    assert.equal('privacyPolicyURL' in body, false, 'an empty answer is left out');
    const now = row(ids.free);
    assert.equal(now.tollfree_status, 'pending');
    assert.equal(now.tollfree_mode, 'telnyx');
    assert.ok(held.has(now.tollfree_request_id));
    assert.deepEqual(carrier.refused, []);
    assert.deepEqual(carrier.invented, []);

    // With the carriers, it can be neither changed nor sent.
    assert.match((await save(ids.free, { city: 'X' })).body.error, /with the carriers/);
    assert.match((await send(ids.free)).body.error, /with the carriers/);
    assert.equal(made(), 1);
  });
});

describe('what the carriers answer', () => {
  const event = async (id) => {
    const rawBody = JSON.stringify({ data: { event_type: 'toll_free_verification.status_update', id: telnyxId(), payload: { id, status: 'verified' } } });
    const ts = String(Math.floor(Date.now() / 1000));
    return portal.call('/webhooks/telnyx', {
      method: 'POST', rawBody,
      headers: { 'telnyx-timestamp': ts, 'telnyx-signature-ed25519': crypto.sign(null, Buffer.from(`${ts}|${rawBody}`), KEYS.privateKey).toString('base64') },
    });
  };
  const until = async (ok) => {
    for (let i = 0; i < 40; i++) {
      if (ok()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  test('a notice is a reason to ask, not an answer: it said verified and Telnyx says rejected', async () => {
    const id = row(ids.free).tollfree_request_id;
    Object.assign(held.get(id), { verificationStatus: 'Rejected', reason: 'Opt-in is not described' });
    assert.equal((await event(id)).status, 200);
    await until(() => row(ids.free).tollfree_status === 'rejected');
    const seen = (await form(ids.free, ADMIN)).body.data;
    assert.equal(seen.status, 'rejected');
    assert.equal(seen.reason, 'Opt-in is not described', 'and the customer reads why');
    assert.equal(seen.locked, '');
    // A notice about a request nobody here has does nothing.
    assert.equal((await event(telnyxId())).status, 200);
  });

  test('a rejected form is corrected on the same request, and keeps the numbers it covers', async () => {
    const id = row(ids.free).tollfree_request_id;
    held.get(id).phoneNumbers.push({ phoneNumber: '+18885550199' }); // added in the Telnyx portal
    await save(ids.free, { opt_in: 'A box on the order form that says: I agree to receive texts', help_reply: '' });
    assert.deepEqual((await form(ids.free)).body.data.changed.sort(), ['help_reply', 'opt_in']);
    const sent = made();
    const r = await send(ids.free);
    assert.equal(r.status, 200, r.text);
    assert.equal(made(), sent, 'no second request');
    const [{ params, body }] = carrier.of(CORRECT);
    assert.equal(params[0], id);
    assert.deepEqual(body.phoneNumbers.map((p) => p.phoneNumber), [FREE, '+18885550199']);
    assert.match(body.optInWorkflow, /I agree/);
    assert.equal(body.helpMessageResponse, null, 'an answer taken away is taken away there too');
    const now = row(ids.free);
    assert.equal(now.tollfree_status, 'pending');
    assert.equal(now.tollfree_reason, '');
    assert.equal(now.tollfree_provider_status, '', 'the old refusal in Telnyx\'s answer is not repeated as news');
    assert.deepEqual((await form(ids.free)).body.data.changed, []);
    assert.deepEqual(carrier.refused, []);
  });

  test('a correction is sent only when Telnyx says that it has it', async () => {
    const id = row(ids.free).tollfree_request_id;
    Object.assign(held.get(id), { verificationStatus: 'Rejected', reason: 'Still not described' });
    assert.equal((await act(ids.free, 'tollfree-refresh')).status, 200);
    assert.equal((await save(ids.free, { more: 'Described on the order page' })).status, 200);
    const sentAs = () => portal.inDb(`return db.prepare('SELECT sent_at, sent_details FROM sms_tollfree_forms WHERE did_id = ${ids.free}').get()`);
    portal.inDb(`db.prepare("UPDATE sms_tollfree_forms SET sent_at = '2020-01-01 00:00:00' WHERE did_id = ${ids.free}").run()`);
    const was = sentAs();
    for (const answer of [null, {}, [], '<html>maintenance</html>', { ...held.get(id), id: null }, { ...held.get(id), id: telnyxId() }]) {
      unreadable = { [CORRECT]: answer };
      const r = await send(ids.free).finally(() => { unreadable = null; });
      assert.equal(r.status, 424, `${JSON.stringify(answer)}: ${r.text}`);
      assert.match(r.body.error, /did not say that it took the correction/);
      const now = row(ids.free);
      assert.deepEqual([now.tollfree_status, now.tollfree_reason, now.tollfree_request_id], ['rejected', 'Still not described', id]);
      assert.deepEqual(sentAs(), was);
      const seen = (await form(ids.free)).body.data;
      assert.equal(seen.locked, '', 'and it can be sent again');
      assert.ok(seen.changed.includes('more'));
    }
    const good = await send(ids.free);
    assert.equal(good.status, 200, good.text);
    assert.equal(row(ids.free).tollfree_status, 'pending');
  });

  test('a form sent back with a question can be answered', async () => {
    const id = row(ids.free).tollfree_request_id;
    Object.assign(held.get(id), { verificationStatus: 'Waiting For Customer', reason: 'Which website shows the form?' });
    const r = await act(ids.free, 'tollfree-refresh');
    const n = r.body.data.numbers.find((x) => x.id === ids.free);
    assert.equal(n.tollfree.status, 'pending');
    assert.equal(n.tollfree.provider_status, 'Waiting For Customer');
    assert.equal(n.tollfree.reason, 'Which website shows the form?');
    assert.equal((await save(ids.free, { more: 'acme.example.com/order' })).status, 200);
    assert.equal((await send(ids.free)).status, 200);
    assert.equal(carrier.of(CORRECT).at(-1).body.additionalInformation, 'acme.example.com/order');
  });

  test('what Telnyx says now is asked before a correction is sent', async () => {
    const id = row(ids.free).tollfree_request_id;
    // Marked rejected here; approved meanwhile.
    portal.inDb(`db.prepare("UPDATE dids SET tollfree_status = 'rejected' WHERE id = ${ids.free}").run()`);
    held.get(id).verificationStatus = 'Verified';
    const sent = carrier.of(CORRECT).length;
    const r = await send(ids.free);
    assert.equal(r.status, 409);
    assert.match(r.body.error, /is verified/);
    assert.equal(carrier.of(CORRECT).length, sent);
    assert.equal(row(ids.free).tollfree_status, 'approved');
  });
});

describe('an answer nobody can read', () => {
  // The stand-in keeps a list of answers the published schema does not allow,
  // and here that is every one of them.
  const saying = async (what, fn) => {
    unreadable = what;
    try {
      return await fn();
    } finally {
      unreadable = null;
    }
  };

  test('about a verified number leaves it verified', async () => {
    const before = row(ids.free);
    assert.equal(before.tollfree_status, 'approved');
    const real = held.get(before.tollfree_request_id);
    const answers = [
      [null, /did not say where/], [{}, /did not say where/], ['maintenance', /did not say where/], [[], /did not say where/],
      [{ ...real, verificationStatus: undefined }, /did not say where/], [{ ...real, verificationStatus: '' }, /did not say where/],
      [{ ...real, verificationStatus: { is: 'odd' } }, /did not say where/],
      [{ ...real, id: telnyxId(), verificationStatus: 'Rejected', reason: 'Another customer' }, /about another request/],
      [{ ...real, phoneNumbers: [{ phoneNumber: '+18885550188' }], verificationStatus: 'Rejected' }, /about another request/],
      [{ ...real, phoneNumbers: 'none', verificationStatus: 'Rejected' }, /about another request/],
    ];
    for (const [answer, words] of answers) {
      const r = await saying({ [ONE]: answer }, () => act(ids.free, 'tollfree-refresh'));
      assert.equal(r.status, 424, r.text);
      assert.match(r.body.error, words);
      assert.match(r.body.error, /Nothing was changed/);
      const now = row(ids.free);
      for (const k of ['tollfree_status', 'tollfree_reason', 'tollfree_provider_status', 'tollfree_checked_at']) assert.equal(now[k], before[k], `${k} after ${JSON.stringify(answer)}`);
    }
    const good = await act(ids.free, 'tollfree-refresh');
    assert.equal(good.status, 200, good.text);
    assert.equal(row(ids.free).tollfree_status, 'approved');
  });

  test('is not "Telnyx holds none", so no second request is made', async () => {
    await save(ids.second, (await form(ids.second)).body.data.values);
    const sent = made();
    for (const answer of [null, {}, [], 'maintenance', { records: null }, { records: {} }, { records: [null] }, { records: [{ id: telnyxId(), phoneNumbers: '+1' }] }]) {
      await saying({ [LIST]: answer }, async () => {
        const looked = await as(SUPER, at(`/platform/numbers/${ids.second}/tollfree-requests`, 1));
        assert.equal(looked.status, 424, looked.text);
        assert.match(looked.body.error, /did not say whether it holds a request/);
        const tried = await send(ids.second);
        assert.equal(tried.status, 424, tried.text);
      });
    }
    assert.equal(made(), sent);
    assert.equal(row(ids.second).tollfree_request_id, '');
  });

  test('is not copied into a form that then cannot be opened', async () => {
    const id = telnyxId();
    const odd = {
      ...held.values().next().value, id, phoneNumbers: [{ phoneNumber: SECOND }], verificationStatus: 'Rejected', reason: 'Odd',
      businessName: { a: 1 }, doingBusinessAs: ['x'], businessZip: 44114, optInWorkflowImageURLs: 'https://acme.example.com', corporateWebsite: 7, businessContactEmail: null,
    };
    const used = await saying({ [ONE]: odd }, () => act(ids.second, 'tollfree-use', { request_id: id, copy: true }));
    assert.equal(used.status, 200, used.text);
    const now = await form(ids.second);
    assert.equal(now.status, 200, now.text);
    assert.equal(now.body.data.values.postal_code ?? now.body.data.values.zip, '44114');
    assert.ok(Object.values(now.body.data.values).every((v) => ['string', 'boolean'].includes(typeof v) || Array.isArray(v)), now.text);
    // As it was, for what follows.
    portal.inDb(`db.prepare("DELETE FROM sms_tollfree_forms WHERE did_id = ${ids.second}").run();
      db.prepare("UPDATE dids SET tollfree_request_id = '', tollfree_status = 'not_started', tollfree_reason = '', tollfree_mode = 'manual', tollfree_provider_status = '', tollfree_checked_at = NULL WHERE id = ${ids.second}").run()`);
  });
});

describe('a request made elsewhere', () => {
  test('is found instead of a second one being sent, and followed from here', async () => {
    const other = telnyxId();
    const mine = telnyxId();
    const like = held.values().next().value;
    held.set(other, { ...like, id: other, businessName: 'Somebody Else', phoneNumbers: [{ phoneNumber: '+18885550188' }] });
    held.set(mine, { ...like, id: mine, businessName: 'Acme in the portal', phoneNumbers: [{ phoneNumber: SECOND }], verificationStatus: 'Rejected', reason: 'Website is down' });
    const filled = (await form(ids.second)).body.data;
    assert.match(filled.filled.volume, /form for \+18885550142/, 'the first number\'s form is the best start for the second');
    await save(ids.second, filled.values);
    const sent = made();
    const refused = await send(ids.second);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /already holds a verification request.*Acme in the portal, rejected/);
    assert.equal(made(), sent);

    const list = await as(SUPER, at(`/platform/numbers/${ids.second}/tollfree-requests`, 1));
    assert.deepEqual(list.body.data.map((x) => x.id), [mine], 'only requests for exactly this number');
    assert.equal((await act(ids.second, 'tollfree-use', { request_id: other })).status, 422, 'and not another number\'s');
    const used = await act(ids.second, 'tollfree-use', { request_id: mine, copy: true });
    assert.equal(used.status, 200, used.text);
    const now = (await form(ids.second)).body.data;
    assert.equal(now.status, 'rejected');
    assert.equal(now.reason, 'Website is down');
    assert.equal(now.values.business_name, 'Acme in the portal');
  });

  test('is deleted at Telnyx only when it was rejected, and the form is kept', async () => {
    const id = row(ids.second).tollfree_request_id;
    held.get(id).verificationStatus = 'In Progress';
    const no = await act(ids.second, 'tollfree-delete');
    assert.equal(no.status, 409, no.text);
    assert.equal(row(ids.second).tollfree_request_id, id);
    held.get(id).verificationStatus = 'Rejected';
    assert.equal((await act(ids.second, 'tollfree-delete')).status, 200);
    assert.equal(held.has(id), false);
    assert.equal(row(ids.second).tollfree_status, 'not_started');
    assert.equal(row(ids.second).tollfree_request_id, '');
    assert.equal((await form(ids.second)).body.data.values.business_name, 'Acme in the portal');
    // An id typed by hand that Telnyx does not know is said so, not sent on.
    await act(ids.second, 'tollfree', { request_id: 'TFV-ABC', status: 'rejected', reason: 'x' });
    assert.match((await send(ids.second)).body.error, /has no request TFV-ABC/);
  });
});

describe('a number that changes hands', () => {
  test('takes neither the form nor the request with it', async () => {
    const before = row(ids.free).tollfree_request_id;
    assert.ok(before);
    const moved = await as(SUPER, `/dids/${ids.free}`, 'PATCH', { tenant_id: 2 });
    assert.equal(moved.status, 200, moved.text);
    const theirs = await form(ids.free, SUNRISE, 2);
    assert.equal(theirs.status, 200, theirs.text);
    assert.equal(theirs.body.data.saved, false);
    assert.equal(theirs.body.data.status, 'not_started');
    assert.doesNotMatch(theirs.text, /Acme|12-3456789/);
    assert.equal((await form(ids.free, ADMIN)).status, 404);
    assert.equal(portal.inDb(`return db.prepare('SELECT count(*) AS n FROM sms_tollfree_forms WHERE did_id = ${ids.free}').get().n`), 0);
  });

  test('and an answer that was on its way does not land on its new account', () => {
    const after = portal.inDb(`
      const { applyTollFree } = await import('./src/services/tendlc.js');
      const now = db.prepare('SELECT * FROM dids WHERE id = ${ids.free}').get();
      return applyTollFree({ ...now, tenant_id: 1, tollfree_request_id: 'old' }, { verificationStatus: 'Verified' }).tollfree_status;`);
    assert.equal(after, 'not_started');
  });
});

test('the activity log says who did what, and not what the form says', async () => {
  const log = portal.inDb(`return db.prepare("SELECT action, actor_email, detail FROM audit_log WHERE action LIKE 'texting.%tollfree%'").all()`);
  const actions = new Set(log.map((r) => r.action));
  for (const a of ['texting.tollfree_edited', 'texting.number_tollfree_send', 'texting.number_tollfree_use', 'texting.number_tollfree_delete', 'texting.tollfree_status']) {
    assert.ok(actions.has(a), a);
  }
  assert.doesNotMatch(JSON.stringify(log), /12-3456789/);
});

test('asking where a request stands says so when Telnyx cannot be reached', async () => {
  portal.inDb(`db.prepare("UPDATE dids SET tollfree_request_id = '${telnyxId()}' WHERE id = ${ids.second}").run()`);
  const before = row(ids.second);
  // Last in this file: the stand-in does not come back.
  await carrier.stop();
  const r = await act(ids.second, 'tollfree-refresh');
  assert.equal(r.status, 424, r.text);
  assert.match(r.body.error, /Could not reach Telnyx\. Nothing was changed/);
  assert.deepEqual(row(ids.second), before);
});
