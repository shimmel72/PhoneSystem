import { test, describe, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The receptionist editor's Telnyx half: the settings Telnyx's own assistant
 * editor sets, pushed in Telnyx's shape; assistants on the Telnyx account used
 * as templates; the pickers' catalog; and the typed test conversation.
 *
 * Two properties matter more than the rest. A receptionist that sets none of
 * the new settings pushes exactly what it always did. And nothing a template
 * or an editor supplies can take the agent past its own options -- no
 * transfer, no fallback number, nothing borrowed from the platform's account.
 */
describe('the AI receptionist and Telnyx', () => {
  let db;
  let m;

  before(async () => {
    process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-')), 'ai-telnyx.db');
    process.env.ASTERISK_DRIVER = 'mock';
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    m = await import('../src/services/ai-receptionist.js');
    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
  });

  let restore = null;
  /** A Telnyx that answers from a script, and records what was asked of it. */
  const stubTelnyx = (respond) => {
    const calls = [];
    const original = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      const call = { url: String(url), method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null };
      calls.push(call);
      const [status, payload] = respond(call);
      return { ok: status < 400, status, json: async () => payload };
    };
    restore = () => (globalThis.fetch = original);
    return calls;
  };

  beforeEach(() => {
    process.env.AI_PROVIDER = 'telnyx';
    process.env.TELNYX_API_KEY = 'test-key';
    db.prepare('DELETE FROM ai_receptionists').run();
    m.forgetCatalog();
  });
  afterEach(() => {
    restore?.();
    restore = null;
  });

  // ------------------------------------------------------------ payload ---

  test('a receptionist with no settings pushes exactly what it always did', () => {
    const payload = m.assistantPayload(
      { name: 'Front', greeting: 'Hi', voice: 'alloy', options: [], max_seconds: 120 },
      { name: 'Acme', sip_domain: 'a.x' },
    );
    assert.deepEqual(Object.keys(payload).sort(), ['greeting', 'instructions', 'model', 'name', 'telephony_settings', 'tools', 'voice_settings']);
    assert.deepEqual(payload.voice_settings, { voice: 'alloy' });
    assert.deepEqual(payload.telephony_settings, { time_limit_secs: 120 });
    assert.deepEqual(payload.tools.map((t) => t.type), ['hangup']);
  });

  test('settings are pushed in Telnyx\'s shape, and the receptionist\'s own fields win', () => {
    const payload = m.assistantPayload(
      {
        name: 'Front',
        greeting: 'Hi',
        voice: 'Telnyx.KokoroTTS.af_heart',
        language: 'es',
        max_seconds: 120,
        options: [{ intent: 'sales', dest_type: 'hangup' }],
        agent_settings: JSON.stringify({
          model: 'meta-llama/Llama-3.3-70B-Instruct',
          greeting_mode: 'generated',
          dynamic_variables: { hours: '8-5' },
          voice_settings: { voice_speed: 1.2 },
          transcription: { model: 'deepgram/flux' },
          interruption_settings: { disable_greeting_interruption: true },
          telephony_settings: { noise_suppression: 'krisp' },
          insight_settings: { insight_group_id: 'grp-1' },
          privacy_settings: { data_retention: false },
          tools: [{ type: 'send_dtmf', send_dtmf: {} }],
        }),
      },
      { name: 'Acme', sip_domain: 'a.x' },
    );
    assert.equal(payload.model, 'meta-llama/Llama-3.3-70B-Instruct');
    assert.equal(payload.greeting, m.GENERATED_GREETING);
    assert.deepEqual(payload.dynamic_variables, { hours: '8-5' });
    assert.deepEqual(payload.voice_settings, { voice_speed: 1.2, voice: 'Telnyx.KokoroTTS.af_heart' });
    assert.deepEqual(payload.transcription, { model: 'deepgram/flux', language: 'es' });
    assert.deepEqual(payload.interruption_settings, { disable_greeting_interruption: true });
    assert.deepEqual(payload.telephony_settings, { noise_suppression: 'krisp', time_limit_secs: 120 });
    assert.deepEqual(payload.insight_settings, { insight_group_id: 'grp-1' });
    assert.deepEqual(payload.privacy_settings, { data_retention: false });
    assert.deepEqual(payload.tools.map((t) => t.type), ['send_dtmf', 'refer', 'hangup']);
    assert.match(payload.instructions, /Transfer to nothing else/);
    // Waiting for the caller is an empty greeting, in Telnyx's terms.
    assert.equal(m.assistantPayload({ name: 'x', greeting: 'Hi', options: [], agent_settings: { greeting_mode: 'waits' } }, {}).greeting, '');
  });

  test('a stored setting that would not be accepted today is never pushed', () => {
    // Written straight into the column, the way an older or tampered row
    // would be. The good sections survive; the rest are dropped.
    const payload = m.assistantPayload(
      {
        name: 'x',
        options: [],
        agent_settings: JSON.stringify({
          model: 'meta-llama/Llama-3.3-70B-Instruct',
          telephony_settings: { fallback_destination: '+15551234567', noise_suppression: 'krisp' },
          tools: [{ type: 'transfer', transfer: { targets: [{ to: '+15551234567' }] } }],
          llm_api_key_ref: 'someone-elses-key',
        }),
      },
      {},
    );
    assert.equal(payload.model, 'meta-llama/Llama-3.3-70B-Instruct');
    assert.deepEqual(payload.telephony_settings, { time_limit_secs: 300 });
    assert.ok(!payload.tools.some((t) => t.type === 'transfer'));
    assert.equal(payload.llm_api_key_ref, undefined);
  });

  // ---------------------------------------------------------- templates ---

  const assistants = [
    { id: 'a-mine', name: 'Acme front desk', tags: [] },
    { id: 'a-theirs', name: 'Somebody else', tags: ['template'] },
    { id: 'a-op', name: 'Operator\'s own', tags: [] },
    { id: 'a-tpl', name: 'Appointment booking', description: 'Books appointments', model: 'm', voice_settings: { voice: 'v' }, tags: ['Template'] },
  ];

  test('templates: never an assistant that already answers for a receptionist; tagged ones for everybody', async () => {
    db.prepare("INSERT INTO ai_receptionists (tenant_id,name,number,managed_assistant_id) VALUES (1,'A','700','a-mine')").run();
    db.prepare("INSERT INTO ai_receptionists (tenant_id,name,number,assistant_id) VALUES (1,'B','701','a-theirs')").run();
    stubTelnyx((c) => (c.url.endsWith('/ai/assistants') ? [200, { data: assistants }] : [404, {}]));

    const op = await m.listTemplates({ operator: true });
    assert.deepEqual(op.templates.map((t) => t.id), ['a-tpl', 'a-op']);
    assert.match(op.note, /tag one "template"/i);
    const customer = await m.listTemplates({ operator: false });
    assert.deepEqual(customer.templates.map((t) => t.id), ['a-tpl']);
    assert.equal(customer.note, undefined);
    assert.deepEqual(
      { ...customer.templates[0], tags: undefined },
      { id: 'a-tpl', name: 'Appointment booking', description: 'Books appointments', model: 'm', voice: 'v', tags: undefined, shared: true },
    );
  });

  test('templates: the id from the browser is checked against the assistant itself', async () => {
    db.prepare("INSERT INTO ai_receptionists (tenant_id,name,number,managed_assistant_id) VALUES (1,'A','700','a-mine')").run();
    const byId = Object.fromEntries(assistants.map((a) => [a.id, a]));
    stubTelnyx((c) => {
      const id = decodeURIComponent(c.url.split('/ai/assistants/')[1] ?? '');
      return byId[id] ? [200, { ...byId[id], instructions: 'Be kind.' }] : [404, {}];
    });
    await assert.rejects(m.templateAsForm('a-mine', { operator: true }), /not one you can start from/);
    await assert.rejects(m.templateAsForm('a-op', { operator: false }), /not one you can start from/);
    const ok = await m.templateAsForm('a-op', { operator: true });
    assert.equal(ok.form.instructions, 'Be kind.');
  });

  test('templates: Telnyx\'s assistant becomes the form, and says what did not come across', () => {
    const out = m.assistantToForm({
      id: 'a1',
      name: 'Booking',
      instructions: 'Book appointments.',
      greeting: 'Hello {{caller_name}}',
      model: 'meta-llama/Llama-3.3-70B-Instruct',
      dynamic_variables: { clinic: 'North', 'bad key': 'x', count: 3 },
      voice_settings: { voice: 'Telnyx.Ultra.abc', voice_speed: 1.1, api_key_ref: 'secret' },
      transcription: { model: 'deepgram/flux', language: 'en', settings: { eot_threshold: 0.7, prompt: 'x' } },
      telephony_settings: { time_limit_secs: 5000, noise_suppression: 'krisp', fallback_destination: '+1555', default_texml_app_id: '9' },
      tools: [
        { type: 'webhook', webhook: { name: 'book', description: 'Book it', url: 'https://example.com/book', method: 'POST' } },
        { type: 'webhook', webhook: { name: 'plain', description: 'x', url: 'http://plain.example' } },
        { type: 'transfer', transfer: { targets: [] } },
        { type: 'hangup', hangup: {} },
        { type: 'send_dtmf', send_dtmf: {} },
        { type: 'webhook', shared: true, webhook: { name: 'lib', description: 'x', url: 'https://x.example' } },
      ],
      mcp_servers: [{ id: 'm' }],
    });
    assert.equal(out.form.instructions, 'Book appointments.');
    assert.equal(out.form.greeting, 'Hello {{caller_name}}');
    assert.equal(out.form.voice, 'Telnyx.Ultra.abc');
    assert.equal(out.form.max_seconds, 1800, 'clamped to what the dialplan allows');
    const s = out.form.agent_settings;
    assert.equal(s.model, 'meta-llama/Llama-3.3-70B-Instruct');
    assert.equal(s.greeting_mode, 'speaks');
    assert.deepEqual(s.dynamic_variables, { clinic: 'North', count: '3' });
    assert.deepEqual(s.voice_settings, { voice_speed: 1.1 });
    assert.deepEqual(s.transcription, { model: 'deepgram/flux', settings: { eot_threshold: 0.7 } });
    assert.deepEqual(s.telephony_settings, { noise_suppression: 'krisp' });
    assert.deepEqual(s.tools.map((t) => t.type), ['webhook', 'send_dtmf']);
    assert.equal(s.tools[0].webhook.name, 'book');
    // And the result is something a save accepts as it stands.
    assert.ok(m.AGENT_SETTINGS.safeParse(s).success);
    const said = out.skipped.join(' | ');
    assert.match(said, /transfer tool/);
    assert.match(said, /webhook tool/, 'the http:// webhook is named as not carried over');
    assert.match(said, /MCP servers/);
    assert.match(said, /voice API key/);
    assert.doesNotMatch(said, /hangup/);

    // A greeting it writes itself, and one that waits, come back as such.
    assert.equal(m.assistantToForm({ id: 'x', greeting: m.GENERATED_GREETING }).form.agent_settings.greeting_mode, 'generated');
    assert.equal(m.assistantToForm({ id: 'x', greeting: '' }).form.agent_settings.greeting_mode, 'waits');
  });

  test('templates: with no Telnyx, the list says why and nothing is asked', async () => {
    delete process.env.TELNYX_API_KEY;
    const calls = stubTelnyx(() => [500, {}]);
    const out = await m.listTemplates({ operator: true });
    assert.equal(out.available, false);
    assert.match(out.problem, /TELNYX_API_KEY/);
    assert.equal(calls.length, 0);
  });

  // ------------------------------------------------------------ catalog ---

  test('the catalog comes from Telnyx, and one list failing leaves the others', async () => {
    const calls = stubTelnyx((c) => {
      if (c.url.endsWith('/ai/openai/models')) return [200, { object: 'list', data: [{ id: 'b-model' }, { id: 'a-model' }] }];
      if (c.url.includes('/text-to-speech/voices')) return [200, { voices: [{ voice_id: 'Telnyx.KokoroTTS.af_heart', name: 'Heart', language: 'en-US', gender: 'female', provider: 'telnyx' }, { name: 'no id' }] }];
      return [500, {}];
    });
    const cat = await m.telnyxCatalog();
    assert.equal(cat.available, true);
    assert.ok(cat.models.includes('a-model') && cat.models.includes('b-model'));
    assert.ok(cat.models.includes(cat.default_model), 'the platform default is always offered');
    assert.deepEqual(cat.voices, [{ id: 'Telnyx.KokoroTTS.af_heart', name: 'Heart', language: 'en-US', gender: 'female', provider: 'telnyx' }]);
    assert.deepEqual(cat.insight_groups, []);
    assert.deepEqual(cat.failed, ['insight groups']);
    assert.ok(cat.transcription_models.includes('deepgram/flux'));
    // Cached: a second open asks nothing.
    const before = calls.length;
    await m.telnyxCatalog();
    assert.equal(calls.length, before);
  });

  // --------------------------------------------------------------- chat ---

  test('the test conversation goes to the saved agent at Telnyx', async () => {
    const calls = stubTelnyx(() => [200, { content: 'Hello! How can I help?' }]);
    const out = await m.chatWithReceptionist({ managed_assistant_id: 'asst-1', assistant_id: '' }, { content: 'hi', conversationId: 'conv-12345678' });
    assert.equal(out.content, 'Hello! How can I help?');
    assert.equal(calls[0].method, 'POST');
    assert.match(calls[0].url, /\/ai\/assistants\/asst-1\/chat$/);
    assert.deepEqual(calls[0].body, { content: 'hi', conversation_id: 'conv-12345678' });

    // A customer's own assistant by id is tested too; one given only as a SIP
    // address has no id to chat with.
    await m.chatWithReceptionist({ managed_assistant_id: '', assistant_id: 'asst-own' }, { content: 'hi', conversationId: 'conv-12345678' });
    assert.match(calls[1].url, /\/ai\/assistants\/asst-own\/chat$/);
    await assert.rejects(
      m.chatWithReceptionist({ managed_assistant_id: '', assistant_id: 'ai@x.sip.telnyx.com' }, { content: 'hi', conversationId: 'conv-12345678' }),
      /no assistant at Telnyx yet/,
    );
  });
});
