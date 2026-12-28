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
    // Keeping no history at Telnyx means no recording there either: Telnyx
    // refuses the one without the other.
    assert.deepEqual(payload.telephony_settings, {
      noise_suppression: 'krisp',
      time_limit_secs: 120,
      recording_settings: { enabled: false },
    });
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

    const account = (out) => out.templates.filter((t) => t.source === 'account');
    const op = await m.listTemplates({ operator: true });
    assert.deepEqual(account(op).map((t) => t.id), ['a-tpl', 'a-op']);
    assert.match(op.note, /tag one "template"/i);
    const customer = await m.listTemplates({ operator: false });
    assert.deepEqual(account(customer).map((t) => t.id), ['a-tpl']);
    assert.equal(customer.note, undefined);
    assert.deepEqual(
      { ...account(customer)[0], tags: undefined },
      {
        id: 'a-tpl', name: 'Appointment booking', description: 'Books appointments', model: 'm', voice: 'v', tags: undefined,
        shared: true, mode: 'single', source: 'account', category: 'account', categories: ['account'], tools: [],
      },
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

  test('templates: with no Telnyx key, Telnyx\'s library is still listed, the account is not asked, and it says why', async () => {
    delete process.env.TELNYX_API_KEY;
    const calls = stubTelnyx(() => [500, {}]);
    const out = await m.listTemplates({ operator: true });
    assert.match(out.problem, /TELNYX_API_KEY/);
    assert.equal(calls.length, 0);
    assert.ok(out.templates.length > 0 && out.templates.every((t) => t.source === 'library'));
  });

  // ---------------------------------------------------------- workflows ---

  const flow = () => ({
    start_node_id: 'greet',
    nodes: [
      { id: 'greet', type: 'prompt', name: 'Greet', instructions: 'Find out what they need.' },
      { id: 'hours', type: 'speak', name: 'Hours', message: 'We are open 8 to 5.' },
      { id: 'book', type: 'prompt', name: 'Book', instructions: 'Book a time.', instructions_mode: 'append' },
    ],
    edges: [
      { id: 'e1', start_node_id: 'greet', condition: { type: 'llm', prompt: 'The caller asks about hours' }, target: { type: 'node', node_id: 'hours' } },
      { id: 'e2', start_node_id: 'hours', condition: { type: 'default' }, target: { type: 'node', node_id: 'greet' } },
      {
        id: 'e3',
        start_node_id: 'greet',
        condition: { type: 'expression', expression: { type: 'comparison', op: '==', left: { type: 'variable', name: 'vip' }, right: { type: 'bool_literal', value: true } } },
        target: { type: 'node', node_id: 'book' },
      },
    ],
  });

  test('a workflow is pushed only in workflow mode, and every step keeps the transfer options', () => {
    const row = { name: 'Front', options: [{ intent: 'sales', dest_type: 'hangup' }], agent_settings: { mode: 'workflow', conversation_flow: flow() } };
    const payload = m.assistantPayload(row, { name: 'Acme', sip_domain: 'a.x' });
    const [greet, hours, book] = payload.conversation_flow.nodes;
    // Replacing the main instructions (Telnyx's default) would lose the
    // options list; it is added to the step instead.
    assert.match(greet.instructions, /^Find out what they need\.\n\n.*- sales: sales/s);
    assert.match(greet.instructions, /Transfer to nothing else/);
    assert.equal(book.instructions, 'Book a time.', 'a step that appends already has the main instructions');
    assert.deepEqual(hours, flow().nodes[1]);
    assert.deepEqual(payload.conversation_flow.edges, flow().edges);
    assert.ok(payload.tools.some((t) => t.type === 'refer'), 'the refer tool stays, at the assistant, for every step');

    const single = m.assistantPayload({ ...row, agent_settings: { mode: 'single', conversation_flow: flow() } }, {});
    assert.equal(single.conversation_flow, undefined, 'a single prompt pushes no workflow, even with one stored');
  });

  test('a workflow is refused when it could reach past the receptionist or would not run', () => {
    const ok = m.CONVERSATION_FLOW.safeParse(flow());
    assert.ok(ok.success, JSON.stringify(ok.error?.issues));
    const broken = (change) => {
      const f = flow();
      change(f);
      return m.CONVERSATION_FLOW.safeParse(f);
    };
    // Things Telnyx can do that a receptionist must not.
    assert.ok(!broken((f) => f.nodes.push({ id: 't', type: 'tool', shared_tool_id: 'x' })).success, 'tool step');
    assert.ok(!broken((f) => (f.nodes[0].shared_tool_ids = ['x'])).success, 'per-step tools');
    assert.ok(!broken((f) => (f.nodes[0].llm_api_key_ref = 'k')).success, 'per-step LLM key');
    assert.ok(!broken((f) => (f.edges[0].target = { type: 'assistant', assistant_id: 'someone-else' })).success, 'hand-off');
    // Workflows Telnyx would not run.
    assert.match(broken((f) => (f.start_node_id = 'nope')).error.issues[0].message, /starts at a step that does not exist/);
    assert.match(broken((f) => (f.edges[0].target.node_id = 'nope')).error.issues[0].message, /goes to a step that does not exist/);
    assert.match(broken((f) => (f.edges[1].condition = { type: 'llm', prompt: 'x' })).error.issues[0].message, /exactly one "otherwise"/);
    assert.match(broken((f) => (f.edges[0].condition = { type: 'default' })).error.issues[0].message, /only follows a scripted step/);
    assert.match(broken((f) => f.nodes.push({ id: 'greet', type: 'prompt', instructions: 'x' })).error.issues[0].message, /both called "greet"/);
    assert.ok(!broken((f) => (f.edges[2].condition.expression = { type: 'bool_op', op: 'and', operands: [{ type: 'bool_literal', value: true }] })).success);
  });

  test('a Telnyx workflow becomes a workflow form, without what a receptionist cannot carry', () => {
    const f = flow();
    f.nodes.push({ id: 'lookup', type: 'tool', shared_tool_id: 'tool-1' });
    f.nodes[0].shared_tool_ids = ['tool-2'];
    f.edges.push({ id: 'e4', start_node_id: 'greet', condition: { type: 'llm', prompt: 'look it up' }, target: { type: 'node', node_id: 'lookup' } });
    f.edges.push({ id: 'e5', start_node_id: 'greet', condition: { type: 'llm', prompt: 'billing' }, target: { type: 'assistant', assistant_id: 'billing-bot' } });
    const out = m.assistantToForm({ id: 'wf', name: 'Clinic', instructions: 'Main.', conversation_flow: f });
    assert.equal(out.form.agent_settings.mode, 'workflow');
    assert.deepEqual(out.form.agent_settings.conversation_flow.nodes.map((n) => n.id), ['greet', 'hours', 'book']);
    assert.deepEqual(out.form.agent_settings.conversation_flow.edges.map((e) => e.id), ['e1', 'e2', 'e3']);
    assert.equal(out.form.agent_settings.conversation_flow.nodes[0].shared_tool_ids, undefined);
    const said = out.skipped.join(' | ');
    assert.match(said, /1 tool step/);
    assert.match(said, /own tool list or LLM key/);
    assert.match(said, /1 hand-off/);
    assert.match(said, /1 transition\(s\) to or from a step/);

    // A workflow that starts on a tool step cannot survive the trim: it
    // comes across as a single prompt, and says so.
    const startsOnTool = { start_node_id: 'lookup', nodes: [{ id: 'lookup', type: 'tool', shared_tool_id: 't' }, { id: 'a', type: 'prompt', instructions: 'x' }], edges: [] };
    const out2 = m.assistantToForm({ id: 'wf2', conversation_flow: startsOnTool });
    assert.equal(out2.form.agent_settings.mode, 'single');
    assert.equal(out2.form.agent_settings.conversation_flow, undefined);
    assert.match(out2.skipped.join(' | '), /the workflow itself/);
  });

  test('templates say which way they are written', async () => {
    stubTelnyx((c) =>
      c.url.endsWith('/ai/assistants')
        ? [200, { data: [{ id: 'w', name: 'Workflow one', tags: ['template'], conversation_flow: flow() }, { id: 's', name: 'Single one', tags: ['template'] }] }]
        : [404, {}],
    );
    const out = await m.listTemplates({ operator: false });
    assert.deepEqual(
      Object.fromEntries(out.templates.filter((t) => t.source === 'account').map((t) => [t.id, t.mode])),
      { w: 'workflow', s: 'single' },
    );
  });

  test('switching back to a single prompt clears the workflow Telnyx still holds', async () => {
    db.prepare(
      `INSERT INTO ai_receptionists (id, tenant_id, name, number, managed_assistant_id, agent_settings)
       VALUES (50, 1, 'Was a workflow', '750', 'asst-wf', ?)`,
    ).run(JSON.stringify({ mode: 'single' }));
    const calls = stubTelnyx((c) => {
      if (c.method === 'POST' && c.url.endsWith('/ai/assistants/asst-wf') && c.body?.conversation_flow === null) return [200, { id: 'asst-wf' }];
      if (c.method === 'POST' && c.url.endsWith('/ai/assistants/asst-wf')) {
        return [200, { id: 'asst-wf', conversation_flow: flow(), telephony_settings: { default_texml_app_id: 'app' } }];
      }
      if (c.url.includes('/texml_applications/')) return [200, { data: { inbound: { sip_subdomain: 'acme-ai-50', sip_subdomain_receive_settings: 'only_my_connections' } } }];
      return [404, {}];
    });
    const result = await m.syncAssistant(50);
    assert.equal(result.status, 'synced', result.error);
    const clears = calls.filter((c) => c.body && c.body.conversation_flow === null);
    assert.equal(clears.length, 1, 'one update clears the old workflow');

    // And when Telnyx will not clear it, the row says so instead of "synced".
    restore();
    stubTelnyx((c) => {
      if (c.method === 'POST' && c.body?.conversation_flow === null) return [422, { errors: [{ detail: 'conversation_flow cannot be null' }] }];
      if (c.method === 'POST') return [200, { id: 'asst-wf', conversation_flow: flow() }];
      return [404, {}];
    });
    const refused = await m.syncAssistant(50);
    assert.equal(refused.status, 'failed');
    assert.match(refused.error, /Telnyx kept the workflow/);

    // A yes that did nothing is no better than a refusal.
    restore();
    stubTelnyx((c) => (c.method === 'POST' ? [200, { id: 'asst-wf', conversation_flow: flow() }] : [404, {}]));
    const ignored = await m.syncAssistant(50);
    assert.equal(ignored.status, 'failed');
    assert.match(ignored.error, /Telnyx kept the workflow.*still has the workflow in it/);
  });

  // ---------------------------------------------------- Telnyx's library ---

  test('Telnyx\'s own templates are listed for both ways of writing an agent, blank first', async () => {
    delete process.env.TELNYX_API_KEY;
    const lib = (await m.listTemplates({ operator: false })).templates;
    const single = lib.filter((t) => t.mode === 'single');
    const workflow = lib.filter((t) => t.mode === 'workflow');
    assert.ok(single.length >= 20, `${single.length} single-prompt templates`);
    assert.ok(workflow.length >= 2, `${workflow.length} workflow templates`);
    for (const t of lib) assert.ok(t.id.startsWith('library-') && t.name && t.source === 'library');
    assert.ok(single.some((t) => t.name === 'Medical Receptionist' && t.category === 'healthcare'));
    assert.ok(workflow.some((t) => t.name === 'Front Desk Receptionist Workflow'));
  });

  test('every one of Telnyx\'s templates applies through the save rules, as the way it is written', async () => {
    const { libraryTemplates } = await import('../src/services/telnyx-library.js');
    for (const t of libraryTemplates()) {
      const out = await m.templateAsForm(t.id, { operator: false });
      const s = out.form.agent_settings;
      assert.ok(m.AGENT_SETTINGS.safeParse(s).success, `${t.name}: ${JSON.stringify(m.AGENT_SETTINGS.safeParse(s).error?.issues?.[0])}`);
      assert.equal(s.mode, t.mode, t.name);
      assert.ok(out.form.instructions.length <= 32000, t.name);
      assert.ok(!(s.tools ?? []).some((x) => ['transfer', 'invite', 'send_message'].includes(x.type)), `${t.name} carried a tool it may not`);
      if (t.mode === 'workflow') assert.ok(s.conversation_flow?.nodes?.length, `${t.name} lost its steps`);
    }
  });

  test('a library template comes across with its voice, variables and steps', async () => {
    const med = await m.templateAsForm('library-medical-receptionist', { operator: false });
    assert.match(med.form.voice, /^Telnyx\.Ultra\.[0-9a-f-]{36}$/);
    assert.ok(med.form.instructions.length > 8000, 'the whole prompt, not the first 8000 characters');
    assert.ok(Object.keys(med.form.agent_settings.dynamic_variables).includes('company_name'));
    assert.ok(med.variables.some((v) => v.name === 'company_name' && v.description), 'what each variable is for');
    assert.match(med.skipped.join(' | '), /text-message tool/);
    assert.match(med.skipped.join(' | '), /transfer tool/);

    const multi = await m.templateAsForm('library-multilingual-router-workflow', { operator: false });
    const spanish = multi.form.agent_settings.conversation_flow.nodes.find((n) => n.id === 'spanish');
    assert.match(spanish.voice_settings.voice, /^Telnyx\.Ultra\./);
    assert.equal(spanish.transcription.language, 'es');

    const desk = await m.templateAsForm('library-front-desk-receptionist-workflow', { operator: false });
    const flow = desk.form.agent_settings.conversation_flow;
    assert.equal(flow.start_node_id, 'greeting');
    assert.ok(flow.nodes.every((n) => n.shared_tool_ids === undefined && n.tools_mode === undefined), 'no step loses the receptionist\'s tools');
    assert.match(desk.skipped.join(' | '), /shared Tools Library/);
  });

  test('a workflow agent is told that moving between steps is allowed', () => {
    const p = m.assistantPayload({ name: 'x', options: [], agent_settings: { mode: 'workflow', conversation_flow: flow() } }, {});
    assert.match(p.instructions, /not a transfer: when a step's condition is met, call its transition tool/);
    assert.match(p.conversation_flow.nodes[0].instructions, /call its transition tool/);
    const single = m.assistantPayload({ name: 'x', options: [] }, {});
    assert.doesNotMatch(single.instructions, /transition tool/);
  });

  test('a template card says which of its tools come across', () => {
    assert.deepEqual(
      m.toolSummary([
        { type: 'hangup', shared: true },
        { type: 'webhook', shared: false },
        { type: 'webhook', shared: false },
        { type: 'webhook', shared: true },
        { type: 'transfer' },
        { type: 'send_message' },
        { type: 'skip_turn' },
      ]),
      [
        { type: 'hangup', carried: true },
        { type: 'webhook', carried: true },
        { type: 'webhook', carried: false },
        { type: 'transfer', carried: false },
        { type: 'send_message', carried: false },
        { type: 'skip_turn', carried: true },
      ],
    );
  });

  test('the library reads Telnyx\'s front-end shape', async () => {
    const { toEntry } = await import('../src/services/telnyx-library.js');
    const e = toEntry({
      template: { name: 'Clinic', description: 'A clinic' },
      category: 'healthcare',
      __voice__: { provider: 'Telnyx', model: 'Ultra', voice: 'abc', voice_speed: 1, expressive_mode: true, language_boost: 'English' },
      dynamic_variables: [{ name: 'company_name', default: 'Acme', description: 'The name' }],
      instructions: 'Be kind.',
      tools: [{ type: 'hangup', shared: true, hangup: {} }],
    });
    assert.equal(e.id, 'library-clinic');
    assert.equal(e.mode, 'single');
    assert.deepEqual(e.assistant.voice_settings, { voice: 'Telnyx.Ultra.abc', voice_speed: 1, expressive_mode: true });
    assert.deepEqual(e.assistant.dynamic_variables, { company_name: 'Acme' });
    assert.deepEqual(e.variables, [{ name: 'company_name', description: 'The name' }]);
    assert.equal(toEntry({ template_type: 'conversation_workflow', name: 'W', conversation_flow: { start_node_id: 'a', nodes: [{ id: 'a' }] } }).mode, 'workflow');
    assert.equal(toEntry({ name: '' }), null);
  });

  // ------------------------------------------------------------ catalog ---

  test('the catalog comes from Telnyx, and one list failing leaves the others', async () => {
    const calls = stubTelnyx((c) => {
      if (c.url.endsWith('/ai/openai/models')) return [200, { object: 'list', data: [{ id: 'b-model' }, { id: 'a-model' }] }];
      return [500, {}];
    });
    const cat = await m.telnyxCatalog();
    assert.equal(cat.available, true);
    assert.ok(cat.models.includes('a-model') && cat.models.includes('b-model'));
    assert.ok(cat.models.includes(cat.default_model), 'the platform default is always offered');
    assert.equal(cat.voices, undefined, 'the voices are a list of their own');
    assert.ok(!calls.some((c) => c.url.includes('/voices')));
    assert.deepEqual(cat.insight_groups, []);
    assert.deepEqual(cat.failed, ['insight groups']);
    assert.ok(cat.transcription_models.includes('deepgram/flux'));
    // Cached: a second open asks nothing.
    const before = calls.length;
    await m.telnyxCatalog();
    assert.equal(calls.length, before);
  });

  // ------------------------------------------------------------- voices ---

  /** Voices as Telnyx's list gives them (shapes from its docs' voice explorer). */
  const LISTED = [
    { id: 'Telnyx.Ultra.143de963-600b-4ad4-9b62-e458929ccb36', name: 'Carlos', language: 'es-MX', provider: 'telnyx', model_id: 'Ultra' },
    { id: 'Telnyx.KokoroTTS.af_heart', name: 'af_heart', language: 'en-US', provider: 'telnyx', model_id: 'KokoroTTS' },
    { id: 'Minimax.speech-2.8-turbo.English_CalmWoman', name: 'Calm Woman', language: 'en-US', provider: 'minimax', model_id: 'speech-2.8-turbo' },
    { id: 'Minimax.speech-2.8-turbo.Arabic_CalmWoman', name: 'Calm Woman', language: 'ar-SA', provider: 'minimax', model_id: 'speech-2.8-turbo' },
    { id: 'Azure.hu-HU-Réka:MAI-Voice-2', name: 'Réka MAI-Voice-2', language: 'hu-HU', provider: 'azure' },
    // Dots, spaces and brackets of the voice's own.
    { id: 'Azure.en-US-Grant:MAI-Voice-2.1-Flash', name: 'Grant MAI-Voice-2.1-Flash', language: 'en-US', provider: 'azure' },
    { id: 'Minimax.speech-2.8-turbo.Chinese (Mandarin)_News_Anchor', name: 'News Anchor', language: 'zh-CN', provider: 'minimax', model_id: 'speech-2.8-turbo' },
    { id: 'Resemble.Turbo.Carl Bishop (Angry)_en-US', name: 'Carl Bishop (Angry)', language: 'en-US', provider: 'resemble', model_id: 'Turbo' },
    { id: 'AWS.Polly.Danielle-Neural', name: 'Danielle (Neural)', language: 'en-US', provider: 'aws' },
    // The SDK's shape: a bare voice_id, composed with the provider and model.
    { voice_id: 'Ruth-Neural', name: 'Ruth', language: 'en-US', provider: 'aws' },
    { voice_id: 'Abigail_en-US', name: 'Abigail', language: 'en-US', provider: 'resemble', model_id: 'Turbo' },
    // Not offered: a customer's own ElevenLabs key; speech-to-speech voices.
    { id: 'elevenlabs.eleven_flash_v2_5.abc', name: 'Rachel', provider: 'elevenlabs' },
    { id: 'OpenAILive.marin', name: 'Marin', provider: 'openailive' },
    // Not usable: a Telnyx voice with no model, a provider nobody can spell
    // for, an id with what no voice has, a duplicate.
    { voice_id: 'af_bella', name: 'Bella', provider: 'telnyx' },
    { voice_id: 'x', name: 'X', provider: 'newco' },
    { id: 'Telnyx.Ultra.a b<script>', name: 'Bad', provider: 'telnyx' },
    { id: 'Telnyx.KokoroTTS.af_heart', name: 'again', provider: 'telnyx', model_id: 'KokoroTTS' },
  ];

  test("every voice Telnyx offers, by provider and model, as the voice to send", () => {
    const groups = m.voiceGroups(LISTED);
    assert.deepEqual(groups.map((p) => p.id), ['telnyx', 'aws', 'azure', 'minimax', 'resemble'], 'Telnyx first, then by name');
    const telnyx = groups[0];
    assert.equal(telnyx.name, 'Telnyx');
    assert.deepEqual(telnyx.models.map((x) => x.id), ['Ultra', 'KokoroTTS'], "Telnyx's default model first");
    assert.deepEqual(telnyx.models[1].voices, [['Telnyx.KokoroTTS.af_heart', 'af_heart', 'en-US']]);
    assert.deepEqual(
      m.voiceGroups([
        { id: 'Minimax.speech-02-turbo.a', name: 'A', provider: 'minimax', model_id: 'speech-02-turbo' },
        { id: 'Minimax.speech-2.8-turbo.a', name: 'A', provider: 'minimax', model_id: 'speech-2.8-turbo' },
        { id: 'Resemble.Pro.a', name: 'A', provider: 'resemble', model_id: 'Pro' },
        { id: 'Resemble.Urdu.a', name: 'A', provider: 'resemble', model_id: 'Urdu' },
        { id: 'Resemble.Turbo.a', name: 'A', provider: 'resemble', model_id: 'Turbo' },
      ]).map((p) => p.models.map((x) => x.id)),
      [['speech-2.8-turbo', 'speech-02-turbo'], ['Turbo', 'Pro', 'Urdu']],
    );
    const minimax = groups.find((p) => p.id === 'minimax');
    assert.deepEqual(minimax.models, [
      {
        id: 'speech-2.8-turbo',
        voices: [
          ['Minimax.speech-2.8-turbo.Arabic_CalmWoman', 'Calm Woman', 'ar-SA'],
          ['Minimax.speech-2.8-turbo.English_CalmWoman', 'Calm Woman', 'en-US'],
          ['Minimax.speech-2.8-turbo.Chinese (Mandarin)_News_Anchor', 'News Anchor', 'zh-CN'],
        ],
      },
    ]);
    // No model at all, though the voice has dots of its own.
    const azure = groups.find((p) => p.id === 'azure');
    assert.deepEqual(azure.models, [
      {
        id: '',
        voices: [
          ['Azure.en-US-Grant:MAI-Voice-2.1-Flash', 'Grant MAI-Voice-2.1-Flash', 'en-US'],
          ['Azure.hu-HU-Réka:MAI-Voice-2', 'Réka MAI-Voice-2', 'hu-HU'],
        ],
      },
    ]);
    const aws = groups.find((p) => p.id === 'aws');
    assert.deepEqual(aws.models.map((x) => x.id), ['Polly']);
    assert.deepEqual(aws.models[0].voices.map((v) => v[0]), ['AWS.Polly.Danielle-Neural', 'AWS.Polly.Ruth-Neural']);
    assert.deepEqual(
      groups.find((p) => p.id === 'resemble').models[0].voices.map((v) => v[0]),
      ['Resemble.Turbo.Abigail_en-US', 'Resemble.Turbo.Carl Bishop (Angry)_en-US'],
    );

    const all = groups.flatMap((p) => p.models.flatMap((x) => x.voices.map((v) => v[0])));
    assert.equal(new Set(all).size, all.length, 'each voice once');
    assert.ok(!all.some((v) => /eleven|OpenAILive|newco|af_bella|script/i.test(v)), all.join(' '));
    assert.deepEqual(m.voiceGroups(null), []);
  });

  test('the voice list is fetched once, from every provider, and a failure is said', async () => {
    let calls = stubTelnyx((c) => (c.url.includes('/text-to-speech/voices') ? [200, { voices: LISTED }] : [500, {}]));
    const out = await m.telnyxVoices();
    assert.equal(out.available, true);
    assert.match(calls[0].url, /\/text-to-speech\/voices$/, 'all providers, not just Telnyx');
    assert.equal(out.providers[0].id, 'telnyx');
    await m.telnyxVoices();
    assert.equal(calls.length, 1, 'cached');

    restore();
    m.forgetCatalog();
    calls = stubTelnyx(() => [503, { errors: [{ detail: 'busy' }] }]);
    const down = await m.telnyxVoices();
    assert.equal(down.available, false);
    assert.match(down.problem, /busy/);
    assert.deepEqual(down.providers, []);
    await m.telnyxVoices();
    assert.equal(calls.length, 2, 'a failure is not cached');

    delete process.env.TELNYX_API_KEY;
    m.forgetCatalog();
    const none = await m.telnyxVoices();
    assert.equal(none.available, false);
    assert.ok(none.problem);
  });

  test("a workflow step's voice may be any of Telnyx's", () => {
    const flow = (voice) => ({
      mode: 'workflow',
      conversation_flow: {
        start_node_id: 'a',
        nodes: [{ id: 'a', type: 'prompt', name: 'A', instructions: 'x', voice_settings: { voice } }],
        edges: [],
      },
    });
    for (const voice of [
      'Inworld.Mini.Étienne',
      'Azure.hu-HU-Réka:MAI-Voice-2',
      'FishAudio.s2.1-pro.933563129e564b19a115bedd57b7406a',
      'Minimax.speech-2.8-turbo.Chinese (Mandarin)_News_Anchor',
    ]) {
      assert.ok(m.AGENT_SETTINGS.safeParse(flow(voice)).success, voice);
    }
    for (const voice of ['Telnyx.Ultra.a<b>', 'x"}', 'Telnyx.Ultra.{{voice}}', 'a\nb', 'a'.repeat(121)]) {
      assert.ok(!m.AGENT_SETTINGS.safeParse(flow(voice)).success, voice);
    }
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
