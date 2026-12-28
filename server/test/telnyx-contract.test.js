import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startTelnyx, telnyxId } from './helpers/telnyx-stub.js';

/**
 * Every request this product sends to Telnyx, checked against the API
 * document Telnyx publishes.
 *
 * The other suites each have a stand-in written from the same reading of the
 * documentation as the code it stands in for, so a wrong field name was wrong
 * on both sides and passed. Here the refusals come from Telnyx's own document:
 * a missing or misspelt field, a wrong type or an unknown value is answered
 * 422, as it would be. test/helpers/trim-telnyx-spec.mjs says how to check
 * against a newer one.
 *
 * What this cannot show is anything the document does not say. It has not
 * been run against a live account.
 */
const ID = telnyxId();
const E164 = '+12165550123';
const OTHER = '+12165550124';
const NUMBER = { id: '1293384261075731499', phone_number: E164, status: 'active', connection_id: '123' };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telnyx-contract-'));
const same = (data) => () => ({ data });
const SRC = '../src/services/';

let telnyx;
let db;

before(async () => {
  telnyx = await startTelnyx({
    'GET /phone_numbers': same([NUMBER]),
    'PATCH /phone_numbers/{id}': same(NUMBER),
    'DELETE /phone_numbers/{id}': same(NUMBER),
    'GET /phone_numbers/{id}/voice': same({ id: NUMBER.id, usage_payment_method: 'channel', cnam_listing: { cnam_listing_enabled: true, cnam_listing_details: 'ACME' } }),
    'PATCH /phone_numbers/{id}/voice': same({ id: NUMBER.id, usage_payment_method: 'channel' }),
    'GET /phone_numbers/{id}/messaging': same({ id: NUMBER.id, phone_number: E164, messaging_profile_id: null }),
    'PATCH /phone_numbers/{id}/messaging': ({ body }) => ({ data: { id: NUMBER.id, phone_number: E164, messaging_profile_id: body.messaging_profile_id } }),
    'GET /messaging_profiles': same([{ id: ID, name: 'Texts', enabled: true }]),
    'GET /messaging_optouts': same([]),
    'GET /inbound_channels': same({ channels: 7, record_type: 'inbound_channels' }),
    'PATCH /inbound_channels': same({ channels: 7 }),
    'GET /available_phone_numbers': same([{ phone_number: E164, region_information: [], cost_information: { monthly_cost: '1.00', upfront_cost: '1.00', currency: 'USD' } }]),
    'POST /number_orders': same({ id: ID, status: 'pending', phone_numbers: [{ id: ID, phone_number: E164, status: 'pending' }] }),
    'GET /number_orders/{number_order_id}': same({ id: ID, status: 'success', phone_numbers: [{ phone_number: E164, status: 'success' }] }),
    'POST /fqdn_connections': same({ id: '55', connection_name: 'Acme office' }),
    'POST /fqdns': same({ id: '5' }),
    'GET /connections/{id}': same({ id: '55', record_type: 'credential_connection', connection_name: 'Acme office' }),
    'DELETE /credential_connections/{id}': same({ id: '55' }),
    'GET /credential_connections': same([{ id: '55', connection_name: 'Acme office', user_name: 'psabc', active: true }]),
    'GET /credential_connections/{id}': same({ id: '55', connection_name: 'Acme office', active: true, outbound: {} }),
    'PATCH /credential_connections/{id}': same({ id: '55', outbound: { outbound_voice_profile_id: '77' } }),
    'POST /credential_connections': same({ id: '55', connection_name: 'Acme office', user_name: 'psabc' }),
    'GET /outbound_voice_profiles': same([{ id: '77', name: 'Outbound', enabled: true, service_plan: 'global', daily_spend_limit: '100.00', daily_spend_limit_enabled: true }]),
    'POST /addresses/actions/validate': same({ result: 'valid', suggested: {}, errors: [] }),
    'POST /dynamic_emergency_addresses': same({ id: ID, status: 'activated', sip_geolocation_id: 'g' }),
    'GET /dynamic_emergency_addresses/{id}': same({ id: ID, status: 'activated', sip_geolocation_id: 'g' }),
    'DELETE /dynamic_emergency_addresses/{id}': same({ id: ID }),
    'POST /dynamic_emergency_endpoints': same({ id: ID, status: 'activated', sip_from_id: 's' }),
    'GET /dynamic_emergency_endpoints/{id}': same({ id: ID, status: 'activated', sip_from_id: 's' }),
    'DELETE /dynamic_emergency_endpoints/{id}': same({ id: ID }),
    'POST /messages': same({ id: ID, to: [{ phone_number: E164, status: 'queued' }] }),
    'GET /faxes': same([]),
    'POST /faxes': same({ id: ID, status: 'queued' }),
    'GET /faxes/{id}': same({ id: ID, status: 'delivered', failure_reason: null }),
    'POST /ai/audio/transcriptions': () => ({ text: 'hello' }),
    'POST /portability_checks': same([{ phone_number: E164, portable: true, not_portable_reason: null }]),
    'POST /porting_orders': ({ body }) => ({ data: [{ id: ID, status: { value: 'draft', details: [] }, customer_reference: body.customer_reference }] }),
    'GET /porting_orders/{id}': same({ id: ID, status: { value: 'draft', details: [] } }),
    'GET /porting_orders/{id}/loa_template': () => Buffer.from('%PDF-1.4'),
    'DELETE /porting_orders/{id}': () => undefined,
    'POST /10dlc/brand': () => ({ brandId: 'b1', status: 'OK', identityStatus: 'VERIFIED' }),
    'PUT /10dlc/brand/{brandId}': () => ({ brandId: 'b1', status: 'OK', identityStatus: 'VERIFIED' }),
    'GET /10dlc/brand/{brandId}': () => ({ brandId: 'b1', status: 'OK', identityStatus: 'VERIFIED' }),
    'POST /10dlc/campaignBuilder': () => ({ campaignId: 'c1', campaignStatus: 'TCR_ACCEPTED' }),
    'GET /10dlc/campaign/{campaignId}': () => ({ campaignId: 'c1', campaignStatus: 'MNO_PROVISIONED', status: 'ACTIVE' }),
    'POST /10dlc/phone_number_campaigns': () => ({ phoneNumber: E164, assignmentStatus: 'PENDING_ASSIGNMENT' }),
    'GET /10dlc/phone_number_campaigns/{phoneNumber}': () => ({ phoneNumber: E164, assignmentStatus: 'ASSIGNED' }),
    'GET /messaging_tollfree/verification/requests/{id}': () => ({ id: ID, verificationStatus: 'Verified' }),
    'POST /email_messages': same({ id: ID }),
  });
  Object.assign(process.env, {
    DB_PATH: path.join(dir, 'db.sqlite'), TELNYX_API_URL: telnyx.base, TELNYX_API_KEY: 'test-key',
    NUMBER_PROVIDER: 'telnyx', CNAM_PROVIDER: 'telnyx', FAX_PROVIDER: 'telnyx', TELNYX_FAX_CONNECTION_ID: '234423',
    TRANSCRIPTION_PROVIDER: 'telnyx', TRANSCRIPTION_URL: `${telnyx.base}/ai/audio/transcriptions`, TRUNK_PROVIDER: 'telnyx',
    E911_PROVIDER: 'telnyx', SMS_PROVIDER: 'telnyx', PUBLIC_BASE_URL: 'https://portal.example.com', E911_ACTIVATION_POLL_MS: '10',
  });
  const mod = await import('../src/db/index.js');
  mod.migrate();
  db = mod.db;
  db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
  db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
});

after(async () => {
  await telnyx?.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Runs a piece of the product and says what the published document would have refused. */
async function accepted(work) {
  const before = { sent: telnyx.requests.length, refused: telnyx.refused.length, invented: telnyx.invented.length };
  let failed;
  const out = await work().catch((err) => (failed = err));
  assert.deepEqual(telnyx.refused.slice(before.refused), []);
  assert.deepEqual(telnyx.invented.slice(before.invented), [], 'the stand-in answered with something Telnyx does not');
  if (failed) throw failed;
  assert.ok(telnyx.requests.length > before.sent, 'nothing was sent');
  return out;
}

describe('requests to Telnyx, against its published API document', () => {
  test('numbers: search, order, attach, bill and release', async () => {
    const np = (await import(`${SRC}number-provider.js`)).numberProvider();
    await accepted(async () => {
      await np.listOwned();
      await np.search({ areaCode: '216', contains: '555', locality: 'Cleveland', state: 'OH' });
      await np.order({ numbers: [E164], connectionId: '55', messagingProfileId: ID });
      await np.orderStatus(ID);
      await np.attach({ e164: E164, connectionId: '55' });
      await np.setVoiceBilling({ e164: E164, method: 'channel' });
      await np.voiceBillingOf({ e164: E164 });
      await np.inboundChannels();
      await np.setInboundChannels(7);
      await np.createConnection({ name: 'Acme office', host: 'a.example.com' });
      await np.numbersOnConnection('55');
      await np.detach({ e164: E164 });
      await np.release({ e164: E164 });
      await np.deleteConnection('55');
    });
  });

  test('caller name', async () => {
    const cnam = (await import(`${SRC}cnam-provider.js`)).cnamProvider();
    await accepted(async () => {
      await cnam.submit({ e164: E164, name: 'ACME' });
      await cnam.check({ e164: E164 });
      await cnam.withdraw({ e164: E164 });
    });
  });

  test('SIP credentials and outbound profiles', async () => {
    const trunks = (await import(`${SRC}trunk-provider.js`)).trunkProvider();
    await accepted(async () => {
      await trunks.findByName('Acme office');
      await trunks.findConnection('55');
      await trunks.create({ name: 'Acme office', outboundProfileId: '77' });
      await trunks.attachOutboundProfile('55', '77');
    });
    const [profile] = await accepted(() => trunks.listOutboundProfiles());
    assert.equal(profile.usage_limit, '100.00');
  });

  test('911 addresses and endpoints', async () => {
    const e911 = (await import(`${SRC}telnyx.js`)).emergencyProvider();
    const address = { name: 'Acme', street: '600 N Congress Ave', unit: '5', city: 'Austin', state: 'TX', postal_code: '78701', country: 'US' };
    await accepted(async () => {
      await e911.validateAddress(address);
      await e911.provision({ address, callbackNumber: E164, callerName: 'Acme' });
      await e911.inspect({ addressId: ID, endpointId: ID });
      await e911.deprovision({ addressId: ID, endpointId: ID });
    });
  });

  test('texts, from a number and from a profile, with a picture', async () => {
    const sms = (await import(`${SRC}sms-provider.js`)).smsProvider();
    await accepted(() => sms.send({ to: E164, from: '+12165550124', text: 'x', mediaUrls: ['https://portal.example.com/a.png'] }));
    sms.profileId = ID;
    await accepted(() => sms.send({ to: E164, text: 'x' }));
  });

  test('a business registering to text: brand, campaign, number', async () => {
    const dlc = await import(`${SRC}tendlc.js`);
    for (const type of ['PUBLIC_PROFIT', 'SOLE_PROPRIETOR']) {
      dlc.ensureBrand(1);
      db.prepare(
        `UPDATE sms_brands SET entity_type = ?, display_name = 'Acme', email = 'a@b.co', phone = ?, mobile_phone = ?, street = 's', city = 'c',
           state = 'OH', postal_code = '44114', vertical = 'TECHNOLOGY', website = 'https://acme.example.com', company_name = 'Acme',
           first_name = 'A', last_name = 'B', ein = '12-3456789', stock_symbol = 'A', stock_exchange = 'NYSE', status = 'not_started', provider_id = ''
         WHERE tenant_id = 1`,
      ).run(type, E164, E164);
      await accepted(() => dlc.submitBrand(1));
      await accepted(() => dlc.refreshBrand(1));
    }
    const { id } = db
      .prepare(
        `INSERT INTO sms_campaigns (tenant_id,name,use_case,description,message_flow,sample1,sample2,help_message,opt_out_message)
         VALUES (1,'c','MIXED','d','f','1','2','h','o') RETURNING id`,
      )
      .get();
    const campaign = () => db.prepare('SELECT * FROM sms_campaigns WHERE id = ?').get(id);
    await accepted(() => dlc.submitCampaign(campaign()));
    await accepted(() => dlc.refreshCampaign(campaign()));
    const did = db.prepare('INSERT INTO dids (reseller_id,tenant_id,e164,sms_campaign_id) VALUES (1,1,?,?) RETURNING *').get(E164, id);
    await accepted(() => dlc.assignNumber(did));
    await accepted(() => dlc.refreshAssignment(did));
    const free = db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,tollfree_request_id) VALUES (1,1,'+18885550123',?) RETURNING *").get(ID);
    await accepted(() => dlc.refreshTollFree(free));
  });

  test('faxes, and the page count nobody but the portal keeps', async () => {
    const mod = await import(`${SRC}fax-provider.js`);
    const fax = mod.faxProvider();
    await accepted(() => fax.submit({ from: E164, to: '+12165550124', mediaUrl: 'https://portal.example.com/f.pdf', header: 'Acme' }));
    const live = await accepted(() => fax.check({ providerId: ID }));
    assert.equal(live.status, 'delivered');
    assert.equal(live.pages, 0, 'which leaves the count made when it was queued');
  });

  test('transcription', async () => {
    fs.writeFileSync(path.join(dir, 'a.wav'), 'RIFF');
    const speech = (await import(`${SRC}transcription.js`)).transcriptionProvider();
    await accepted(() => speech.transcribe({ path: path.join(dir, 'a.wav') }));
  });

  test('email, with a reply address and a fax attached', async () => {
    const { telnyxBody } = await import('../src/lib/telnyx-mail.js');
    const body = telnyxBody(
      {
        to: ['a@b.co', 'c@d.co'], cc: 'e@f.co', replyTo: 'help@acme.example.com', subject: 's', text: 't', html: '<p>t</p>',
        attachments: [{ filename: 'fax.pdf', content: Buffer.from('%PDF-1.4'), contentType: 'application/pdf' }],
      },
      'Acme <no-reply@acme.example.com>',
    );
    await accepted(() =>
      fetch(`${telnyx.base}/email_messages`, {
        method: 'POST', headers: { authorization: 'Bearer test-key', 'content-type': 'application/json' }, body: JSON.stringify(body),
      }),
    );
  });

  test('the smoke test a person runs by hand asks for nothing the document refuses', async () => {
    telnyx.handlers['GET /phone_numbers'] = ({ search }) => ({ data: [{ ...NUMBER, phone_number: search.get('filter[phone_number]') ?? E164 }] });
    telnyx.handlers['GET /fax_applications/{id}'] = () => ({ data: { id: '234423' } });
    telnyx.handlers['POST /addresses/actions/validate'] = ({ body }) => ({ data: { result: body.postal_code === '00000' ? 'invalid' : 'valid', suggested: {}, errors: [] } });
    telnyx.handlers['POST /ai/audio/transcriptions'] = () => ({ text: 'Your call cannot be completed as dialed.' });
    const sounds = path.join(dir, 'sounds');
    fs.mkdirSync(path.join(sounds, 'en'), { recursive: true });
    fs.writeFileSync(path.join(sounds, 'en', 'cannot-complete-as-dialed.ulaw'), Buffer.alloc(800, 0x7f));
    const run = (args) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(import.meta.dirname, '..', '..', 'scripts', 'telnyx-smoke.mjs'), ...args], {
          env: { PATH: process.env.PATH, TELNYX_API_URL: telnyx.base, TELNYX_API_KEY: 'test-key', TELNYX_FAX_CONNECTION_ID: '234423', SMOKE_POLL_MS: '5', ASTERISK_SOUNDS_DIR: sounds },
        });
        let out = '';
        child.stdout.on('data', (c) => (out += c));
        child.stderr.on('data', (c) => (out += c));
        child.on('close', () => resolve(out));
        child.stdin.end('yes\n'.repeat(4));
      });
    const before = telnyx.refused.length;
    const out = await run(['--number', E164, '--porting', '--provision', '--fax-to', OTHER, '--transcribe', '--sms-to', OTHER]);
    assert.deepEqual(telnyx.refused.slice(before), []);
    assert.match(out, / 0 mismatches/, out);
    assert.match(out, /POST \/porting_orders creates a draft/);
    for (const sent of ['POST /faxes', 'POST /messages', 'POST /ai/audio/transcriptions', 'POST /dynamic_emergency_endpoints']) assert.ok(out.includes('ok') && telnyx.of(sent).length, sent);
    assert.ok(telnyx.of('DELETE /porting_orders/{id}').length > 0, 'and it takes its draft away again');
  });
});
