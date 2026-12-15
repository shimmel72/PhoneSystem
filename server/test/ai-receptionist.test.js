import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The receptionist a caller talks to instead of pressing their way through a
 * menu.
 *
 * Most of what is pinned here is about the dialplan rather than the row,
 * because the row is the easy half. The interesting property is that the agent
 * -- a language model, which will say whatever it is talked into saying -- can
 * only ever move a caller to somewhere the account chose in advance. That is
 * not enforced by asking the model nicely; it is enforced by the caller being
 * in a context where nothing else exists. If that ever stops being true, a
 * receptionist becomes a way to dial anything on the account by talking to a
 * robot, and no test anywhere else would notice.
 */
describe('the AI receptionist', () => {
  let db;
  let renderDialplan;
  let intentSlug;
  let agentBriefing;
  let assistantPayload;
  let syncAssistant;
  let retireAssistant;
  let tenantId;

  before(async () => {
    process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-')), 'ai.db');
    process.env.ASTERISK_DRIVER = 'mock';
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    ({ renderDialplan } = await import('../src/services/asterisk.js'));
    ({ intentSlug, agentBriefing, assistantPayload, syncAssistant, retireAssistant } = await import(
      '../src/services/ai-receptionist.js'
    ));

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')",
    ).run();
    tenantId = 1;
    db.prepare(
      `INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (10,1,'1001','Dana')`,
    ).run();
  });

  beforeEach(() => {
    db.prepare('DELETE FROM ai_receptionists').run();
    delete process.env.AI_PROVIDER;
    delete process.env.AI_SIP_HOST;
    delete process.env.AI_ASSISTANT_ID;
  });

  const add = (over = {}) => {
    const row = {
      name: 'Front desk',
      number: '7100',
      greeting: 'Thanks for calling Acme.',
      instructions: 'Be brief.',
      assistant_id: '',
      max_seconds: 300,
      options: [],
      fallback_dest: '',
      unresolved_dest: '',
      ...over,
    };
    return Number(
      db
        .prepare(
          `INSERT INTO ai_receptionists
             (tenant_id,name,number,greeting,instructions,assistant_id,max_seconds,options,fallback_dest,unresolved_dest)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          tenantId,
          row.name,
          row.number,
          row.greeting,
          row.instructions,
          row.assistant_id,
          row.max_seconds,
          typeof row.options === 'string' ? row.options : JSON.stringify(row.options),
          typeof row.fallback_dest === 'string' ? row.fallback_dest : JSON.stringify(row.fallback_dest),
          typeof row.unresolved_dest === 'string'
            ? row.unresolved_dest
            : JSON.stringify(row.unresolved_dest),
        ).lastInsertRowid,
    );
  };

  /** Just this receptionist's context, which is where the properties live. */
  const contextFor = (id) => {
    const conf = renderDialplan(tenantId);
    const at = conf.indexOf(`[ai-${id}]`);
    assert.ok(at > -1, `no context was generated for receptionist ${id}`);
    const end = conf.indexOf('\n\n[', at + 5);
    return conf.slice(at, end === -1 ? undefined : end);
  };

  const configured = () => {
    process.env.AI_PROVIDER = 'sip';
    process.env.AI_SIP_HOST = 'agent.example.com';
    process.env.AI_ASSISTANT_ID = 'platform-agent';
  };

  // ------------------------------------------------------- what it routes ---

  test('the caller is put in the receptionist context before the agent is dialled', () => {
    // The whole security model in one line. The agent transfers by name, and
    // the name is resolved in whatever context the channel is already in --
    // so putting the caller here *first* is what confines it.
    configured();
    const id = add();
    const conf = renderDialplan(tenantId);

    // The entry extension, up to the next one.
    const entry = conf.split('exten => 7100,1,')[1]?.split('\nexten =>')[0] ?? '';
    assert.ok(entry, 'the receptionist has no entry extension');

    // What matters is the order: the caller is in the confined context before
    // anything dials the agent. Deliberately not asserted as two adjacent
    // lines -- that broke the moment a hop counter was added between them,
    // and adjacency was never the property worth protecting.
    const goto = entry.indexOf(`Goto(ai-${id},s,1)`);
    assert.ok(goto >= 0, 'the entry does not put the caller in the receptionist context');
    const dial = entry.search(/Dial\(/);
    assert.ok(dial === -1 || dial > goto, 'the agent was dialled before the caller was confined');
  });

  test('an option becomes a transfer target and nothing else', () => {
    configured();
    const id = add({
      options: [{ intent: 'billing', label: 'Billing', dest_type: 'extension', dest_id: 10 }],
    });
    const ctx = contextFor(id);
    assert.match(ctx, /exten => billing,1,NoOp\(Billing\)/);
    assert.match(ctx, /same => n,Goto\(tenant-1,1001,1\)/);
  });

  test('a target the account never chose reaches nothing', () => {
    // The attack this design exists to survive: a caller talks the model into
    // transferring them somewhere interesting. There is no such extension in
    // this context, so it cannot be reached however convincingly it is asked
    // for -- and the attempt leaves a line in the log.
    configured();
    const id = add({
      options: [{ intent: 'billing', dest_type: 'extension', dest_id: 10 }],
    });
    const ctx = contextFor(id);
    assert.doesNotMatch(ctx, /exten => 1001,/, 'an extension number must not be dialable from here');
    assert.doesNotMatch(ctx, /Dial\(PJSIP\/\$\{EXTEN\}/, 'nothing here may dial what the agent asked for');
    assert.match(ctx, /exten => _\[a-z\]!,1,NoOp\(WARNING the agent transferred to/);
    assert.match(ctx, /Goto\(unresolved,1\)/);
  });

  test('an option name that could carry dialplan syntax is made safe', () => {
    // The intent ends up as `exten => <name>` in a generated file *and* as the
    // target of a transfer the agent chooses. A comma or a newline in there
    // would be an injection into a config file rather than a typo.
    assert.equal(intentSlug('New Enquiries'), 'new-enquiries');
    assert.equal(intentSlug('billing, 1,Goto(outbound'), 'billing-1-goto-outbound');
    assert.equal(intentSlug('  Spaces  '), 'spaces');
    // Nothing usable comes back as nothing, which every caller treats as invalid.
    for (const junk of ['', '   ', '123', '!!!', '-', null, undefined]) {
      assert.equal(intentSlug(junk), '', `${JSON.stringify(junk)} should not become a target`);
    }
  });

  test('an unusable option is left out of the dialplan and said so', () => {
    configured();
    const id = add({ options: [{ intent: '!!!', dest_type: 'hangup' }] });
    const ctx = contextFor(id);
    assert.match(ctx, /is not a usable transfer target and was skipped/);
  });

  test('a keypad shortcut reaches the same place as the words, during the conversation', async () => {
    // The thing everybody hates about these is being trapped talking to a
    // robot. A caller who has given up presses a key -- while the agent is
    // talking, which is while the caller is in Dial's bridge. An extension
    // (`exten => 2,1,Goto(billing,1)`, which this used to be) is never dialled
    // from there; only a call feature hears the key.
    configured();
    const { renderFeatures } = await import('../src/services/asterisk.js');
    const id = add({
      options: [
        { intent: 'billing', label: 'Billing', digit: '2', dest_type: 'extension', dest_id: 10 },
        { intent: 'operator', label: 'a person', digit: '0', dest_type: 'extension', dest_id: 10 },
        { intent: 'front desk', digit: '*', dest_type: 'extension', dest_id: 10 },
        // A key already taken goes to the first option holding it, as on a menu.
        { intent: 'sales', digit: '2', dest_type: 'extension', dest_id: 10 },
        { intent: 'no key', dest_type: 'extension', dest_id: 10 },
      ],
    });

    const features = renderFeatures();
    assert.match(features, /^\[applicationmap\]$/m);
    assert.match(features, new RegExp(`^ai${id}key2 => 2,self,ChannelRedirect\\(\\$\\{CHANNEL\\},ai-${id},billing,1\\)$`, 'm'));
    assert.match(features, new RegExp(`^ai${id}key0 => 0,self,ChannelRedirect\\(\\$\\{CHANNEL\\},ai-${id},operator,1\\)$`, 'm'));
    assert.match(features, new RegExp(`^ai${id}keystar => \\*,self,ChannelRedirect\\(\\$\\{CHANNEL\\},ai-${id},front-desk,1\\)$`, 'm'));
    assert.doesNotMatch(features, /,sales,1\)/, 'the second option with a key does not get it');

    const ctx = contextFor(id);
    // On the caller, single underscore (never the agent's leg), before the dial.
    const set = ctx.indexOf(`Set(DYNAMIC_FEATURES=ai${id}key2#ai${id}key0#ai${id}keystar)`);
    assert.ok(set > -1, ctx);
    assert.ok(set < ctx.indexOf('Dial('));
    assert.doesNotMatch(ctx, /__DYNAMIC_FEATURES/);
    // The targets the features redirect to are there.
    assert.match(ctx, /exten => billing,1,NoOp/);
    assert.match(ctx, /exten => front-desk,1,NoOp/);
    assert.doesNotMatch(ctx, /exten => 2,1,Goto/, 'a key is not an extension here');

    // And the agent is told the keys exist, so it can offer them.
    const briefing = agentBriefing(db.prepare('SELECT * FROM ai_receptionists WHERE id=?').get(id));
    assert.match(briefing, /press a key instead of asking: 2 for Billing, 0 for a person, \* for front desk\./);
  });

  test('a receptionist without keys sets no call features', async () => {
    configured();
    const { renderFeatures } = await import('../src/services/asterisk.js');
    const id = add({ options: [{ intent: 'billing', dest_type: 'extension', dest_id: 10 }] });
    assert.doesNotMatch(contextFor(id), /DYNAMIC_FEATURES/);
    assert.doesNotMatch(renderFeatures(), /applicationmap/);
    assert.doesNotMatch(agentBriefing(db.prepare('SELECT * FROM ai_receptionists WHERE id=?').get(id)), /press a key/);
  });

  // ---------------------------------------------------- when it goes wrong ---

  test('an agent that answered and ended goes to unresolved, not fallback', () => {
    // Genuinely different situations. ANSWER means somebody had a
    // conversation that did not land anywhere; anything else means they heard
    // nothing at all, which is an outage.
    configured();
    const id = add({
      unresolved_dest: { dest_type: 'extension', dest_id: 10 },
      fallback_dest: { dest_type: 'hangup' },
    });
    const ctx = contextFor(id);
    assert.match(ctx, /GotoIf\(\$\["\$\{DIALSTATUS\}"="ANSWER"\]\?unresolved,1\)/);
    assert.doesNotMatch(ctx, /"BUSY"\]\?unresolved/, 'BUSY means the caller never spoke to anything');
    assert.match(ctx, /Goto\(fallback,1\)/);
  });

  test('with no provider configured every call goes to the fallback', () => {
    // The row is fine and the platform is not, which is a deployment state
    // rather than a broken receptionist -- so callers are routed, and the
    // reason is in the file for whoever reads it at 2am.
    const id = add({ fallback_dest: { dest_type: 'extension', dest_id: 10 } });
    const ctx = contextFor(id);
    assert.match(ctx, /WARNING no speech agent configured/);
    assert.match(ctx, /Goto\(tenant-1,1001,1\)/);
    assert.doesNotMatch(ctx, /Dial\(PJSIP\/[^\n]*@ai-agent/, 'there is nothing to dial');
  });

  test('with no provider and no fallback the caller is told, not dropped', () => {
    const id = add();
    const ctx = contextFor(id);
    assert.match(ctx, /Playback\(ss-noservice\)/, 'silence and a dropped call is the one thing worse');
  });

  test('neither party gets a DTMF transfer; the agent transfers by REFER', () => {
    // t or T would let one side move the call by keypress -- T the caller,
    // which is somebody inside a receptionist context putting themselves onto
    // the account's trunk: toll fraud with extra steps. The agent's way out is
    // a SIP REFER, which is allow_transfer on its endpoint and no Dial option.
    configured();
    const id = add();
    const ctx = contextFor(id);
    assert.match(ctx, /Dial\(PJSIP\/platform-agent@ai-agent,300,b\(ai-headers-1\^s\^1\)\)/);
    assert.doesNotMatch(ctx, /,300,t?T[,)]/, 'no DTMF transfer for anybody');
  });

  test('the transfer context is set on the caller before the agent is dialled', () => {
    // A REFER arrives on the agent's leg and Asterisk resolves its target in
    // that channel's TRANSFER_CONTEXT, falling back to the agent endpoint's
    // own context -- the do-nothing one. So the confinement only holds if the
    // caller carries the receptionist context into the leg it dials, which is
    // what the double underscore does. Without this line every transfer the
    // agent made landed nowhere.
    configured();
    const id = add();
    const ctx = contextFor(id);
    const set = ctx.indexOf(`Set(__TRANSFER_CONTEXT=ai-${id})`);
    const dial = ctx.indexOf('Dial(');
    assert.ok(set > -1, 'TRANSFER_CONTEXT is never set');
    assert.ok(set < dial, 'it must be set before the leg that inherits it is dialled');
  });

  test('the agent leg carries who is calling, as headers it can read', () => {
    configured();
    add();
    const conf = renderDialplan(tenantId);
    const at = conf.indexOf('[ai-headers-1]');
    assert.ok(at > -1, 'no header context');
    const ctx = conf.slice(at, conf.indexOf('\n\n', at));
    assert.match(ctx, /PJSIP_HEADER\(add,X-Caller-Number\)=\$\{CALLERID\(num\)\}/);
    assert.match(ctx, /PJSIP_HEADER\(add,X-Caller-Name\)=\$\{FILTER\(/, 'a name is filtered before it becomes a header');
    assert.match(ctx, /PJSIP_HEADER\(add,X-Account-Name\)=Acme/);
    assert.match(ctx, /Return\(\)/);
  });

  test('a disabled receptionist is not generated at all', () => {
    configured();
    const id = add();
    db.prepare("UPDATE ai_receptionists SET status='disabled' WHERE id=?").run(id);
    assert.doesNotMatch(renderDialplan(tenantId), new RegExp(`\\[ai-${id}\\]`));
  });

  test("the account's own agent overrides the platform's", () => {
    configured();
    const id = add({ assistant_id: 'acme-front-desk' });
    assert.match(contextFor(id), /Dial\(PJSIP\/acme-front-desk@ai-agent,/);
  });

  // -------------------------------------------------------- what it is told ---

  test('the briefing lists exactly the options that exist', () => {
    // Assembled from the row rather than typed into the provider's console,
    // so what the agent offers cannot drift from what the dialplan can route.
    // That drift is the failure: an agent cheerfully offering to put somebody
    // through to accounts, transferring to a target no context defines.
    const briefing = agentBriefing({
      instructions: 'You are the receptionist for Acme.',
      options: [
        { intent: 'New enquiries', label: 'Sales', dest_type: 'extension', dest_id: 10 },
        { intent: 'billing', label: 'Billing', dest_type: 'hangup' },
      ],
      unresolved_dest: null,
    });
    assert.match(briefing, /You are the receptionist for Acme\./);
    assert.match(briefing, /new-enquiries: Sales/);
    assert.match(briefing, /billing: Billing/);
    assert.match(briefing, /Transfer to nothing else/);
  });

  test('a briefing with no options says so rather than listing nothing', () => {
    const briefing = agentBriefing({ instructions: 'Be brief.', options: [], unresolved_dest: null });
    assert.match(briefing, /no options are configured/);
  });

  // -------------------------------------------- what is pushed to Telnyx ---

  test('the agent at the provider can only transfer to the slugged options', () => {
    // The other half of the no-drift guarantee. The dialplan half confines
    // where a transfer lands; this half makes the transfer *tool* itself
    // carry exactly the slugs and nothing a customer typed -- so a name with
    // dialplan syntax in it never reaches the provider as a target either.
    const payload = assistantPayload(
      {
        name: 'Front desk',
        greeting: 'Hello.',
        voice: 'alloy',
        options: [
          { intent: 'New Enquiries', label: 'Sales', dest_type: 'extension', dest_id: 10 },
          { intent: 'billing, 1,Goto(outbound', dest_type: 'hangup' },
          { intent: '!!!', dest_type: 'hangup' },
        ],
      },
      { name: 'Acme', sip_domain: 'acme.sip.example' },
    );

    // refer, not transfer. A transfer has Telnyx place a fresh call to the
    // target and drop the leg the switch holds; a refer is a SIP REFER on
    // that leg, whose user part Asterisk resolves in the receptionist's own
    // context. Only the second one is confined.
    assert.ok(!payload.tools.some((t) => t.type === 'transfer'), 'a transfer leaves the switch');
    const refer = payload.tools.find((t) => t.type === 'refer');
    assert.deepEqual(
      refer.refer.targets.map((t) => t.sip_address),
      ['sip:new-enquiries@acme.sip.example', 'sip:billing-1-goto-outbound@acme.sip.example'],
      'targets are the slugs, the unusable name is absent, and nothing raw leaked into a URI',
    );
    assert.deepEqual(refer.refer.targets.map((t) => t.name), ['Sales', 'billing-1-goto-outbound']);
    assert.ok(payload.tools.some((t) => t.type === 'hangup'), 'ending the call is a tool too');
    assert.match(payload.instructions, /Transfer to nothing else/);
    assert.equal(payload.greeting, 'Hello.');
    assert.equal(payload.voice_settings.voice, 'alloy');
    assert.match(payload.name, /Acme — Front desk/);
    // The dialplan's ceiling on the leg, told to the agent as well.
    assert.equal(payload.telephony_settings.time_limit_secs, 300);
    assert.equal(
      assistantPayload({ name: 'x', options: [], max_seconds: 90 }, {}).telephony_settings.time_limit_secs,
      90,
    );
  });

  test('a receptionist with no options gets no refer tool at all', () => {
    const payload = assistantPayload({ name: 'Bare', options: [] }, { name: 'Acme', sip_domain: 'a.x' });
    assert.ok(!payload.tools.some((t) => t.type === 'refer' || t.type === 'transfer'), 'a tool with no targets invites invention');
    assert.ok(payload.tools.some((t) => t.type === 'hangup'));
  });

  // ------------------------------------------------------------- syncing ---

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
    return { calls, restore: () => (globalThis.fetch = original) };
  };

  const telnyxEnv = () => {
    process.env.AI_PROVIDER = 'telnyx';
    process.env.TELNYX_API_KEY = 'test-key';
  };

  /**
   * A Telnyx with one assistant and its telephony application, answering the
   * way the real one does: the AI endpoints bare, OpenAI-shaped; everything
   * else wrapped in { data }. `subdomain` is what the application already
   * has, '' for a fresh one.
   */
  const telnyxWith = ({ assistantId = 'assistant-abc123', subdomain = '', taken = [] } = {}) => {
    const app = { id: 'app-1', inbound: subdomain ? { sip_subdomain: subdomain, sip_subdomain_receive_settings: 'only_my_connections' } : {} };
    return stubTelnyx((call) => {
      if (/\/ai\/assistants(\/[^/]+)?$/.test(call.url)) {
        return [200, { id: assistantId, telephony_settings: { default_texml_app_id: 'app-1' } }];
      }
      if (/\/texml_applications\/app-1$/.test(call.url) && call.method === 'GET') return [200, { data: app }];
      if (/\/texml_applications\/app-1$/.test(call.url) && call.method === 'PATCH') {
        const want = call.body?.inbound?.sip_subdomain;
        if (taken.includes(want)) return [422, { errors: [{ detail: 'sip_subdomain is already in use' }] }];
        app.inbound = { ...call.body.inbound };
        return [200, { data: app }];
      }
      return [404, { errors: [{ detail: `nothing at ${call.method} ${call.url}` }] }];
    });
  };

  test('saving creates the agent at Telnyx, gives it an address, and dials that', async () => {
    telnyxEnv();
    const id = add({ options: [{ intent: 'billing', dest_type: 'hangup' }] });
    const telnyx = telnyxWith();
    try {
      const result = await syncAssistant(id);
      assert.equal(result.status, 'synced', result.error);
      const [create, readApp, setSub] = telnyx.calls;
      assert.match(create.url, /\/ai\/assistants$/);
      assert.equal(create.method, 'POST');
      // The address the switch will dial: the assistant's telephony
      // application, given a subdomain of this account's, open to the
      // account's own connections only -- a subdomain open to the internet is
      // a free number the platform pays the minutes on.
      assert.equal(readApp.method, 'GET');
      assert.match(readApp.url, /\/texml_applications\/app-1$/);
      assert.equal(setSub.method, 'PATCH');
      assert.deepEqual(setSub.body, {
        inbound: { sip_subdomain: `acme-ai-${id}`, sip_subdomain_receive_settings: 'only_my_connections' },
      });
      assert.equal(telnyx.calls.length, 3);

      const row = db.prepare('SELECT * FROM ai_receptionists WHERE id=?').get(id);
      assert.equal(row.managed_assistant_id, 'assistant-abc123');
      assert.equal(row.agent_sip_uri, `ai@acme-ai-${id}.sip.telnyx.com`);
      assert.equal(row.agent_sync, 'synced');
      // And the dialplan dials the address, whole, through the endpoint.
      assert.match(
        contextFor(id),
        new RegExp(`Dial\\(PJSIP/ai-agent/sip:ai@acme-ai-${id}\\.sip\\.telnyx\\.com,300,b\\(ai-headers-1\\^s\\^1\\)\\)`),
      );
    } finally {
      telnyx.restore();
      delete process.env.TELNYX_API_KEY;
    }
  });

  test('a subdomain already taken gets a suffix rather than a failure', async () => {
    telnyxEnv();
    const id = add({});
    const telnyx = telnyxWith({ taken: [`acme-ai-${id}`] });
    try {
      const result = await syncAssistant(id);
      assert.equal(result.status, 'synced', result.error);
      const row = db.prepare('SELECT agent_sip_uri FROM ai_receptionists WHERE id=?').get(id);
      assert.match(row.agent_sip_uri, new RegExp(`^ai@acme-ai-${id}-[a-z0-9]{4}\\.sip\\.telnyx\\.com$`));
    } finally {
      telnyx.restore();
      delete process.env.TELNYX_API_KEY;
    }
  });

  test('saving again updates the same agent and leaves an address it has alone', async () => {
    telnyxEnv();
    const id = add({});
    db.prepare("UPDATE ai_receptionists SET managed_assistant_id='assistant-abc123' WHERE id=?").run(id);
    const telnyx = telnyxWith({ subdomain: 'already-there' });
    try {
      await syncAssistant(id);
      assert.match(telnyx.calls[0].url, /\/ai\/assistants\/assistant-abc123$/);
      assert.equal(telnyx.calls[0].method, 'POST');
      assert.ok(!telnyx.calls.some((c) => c.method === 'PATCH'), 'an application with a subdomain is not rewritten');
      assert.ok(!telnyx.calls.some((c) => /\/ai\/assistants$/.test(c.url) && c.method === 'POST'), 'no second agent');
      const row = db.prepare('SELECT agent_sip_uri FROM ai_receptionists WHERE id=?').get(id);
      assert.equal(row.agent_sip_uri, 'ai@already-there.sip.telnyx.com');
    } finally {
      telnyx.restore();
      delete process.env.TELNYX_API_KEY;
    }
  });

  test('an agent deleted in the Telnyx console is recreated, not retried', async () => {
    telnyxEnv();
    const id = add({});
    db.prepare("UPDATE ai_receptionists SET managed_assistant_id='assistant-gone' WHERE id=?").run(id);
    const inner = telnyxWith({ assistantId: 'assistant-new' });
    const original = globalThis.fetch;
    globalThis.fetch = async (url, opts) =>
      String(url).endsWith('/assistant-gone')
        ? { ok: false, status: 404, json: async () => ({ errors: [{ detail: 'assistant not found' }] }) }
        : original(url, opts);
    try {
      const result = await syncAssistant(id);
      assert.equal(result.status, 'synced', result.error);
      const row = db.prepare('SELECT managed_assistant_id FROM ai_receptionists WHERE id=?').get(id);
      assert.equal(row.managed_assistant_id, 'assistant-new');
    } finally {
      globalThis.fetch = original;
      inner.restore();
      delete process.env.TELNYX_API_KEY;
    }
  });

  test("a customer's own agent is read for its address and never written to", async () => {
    // assistant_id may be shared -- it may *be* the platform default -- and
    // rewriting it from one account's row would rewrite the agent that
    // answers for everybody else. The switch still needs somewhere to dial,
    // so the address is looked up, and an agent with none is a failure in
    // words rather than "yours" next to a receptionist nobody can reach.
    telnyxEnv();
    const id = add({ assistant_id: 'their-own-agent' });
    const telnyx = telnyxWith({ assistantId: 'their-own-agent', subdomain: 'theirs' });
    try {
      const result = await syncAssistant(id);
      assert.equal(result.status, 'external', result.error);
      assert.ok(telnyx.calls.every((c) => c.method === 'GET'), 'reads only');
      const row = db.prepare('SELECT agent_sip_uri FROM ai_receptionists WHERE id=?').get(id);
      assert.equal(row.agent_sip_uri, 'ai@theirs.sip.telnyx.com');
    } finally {
      telnyx.restore();
      delete process.env.TELNYX_API_KEY;
    }
  });

  test("a customer's own agent with no address is a failure that says what to do", async () => {
    telnyxEnv();
    const id = add({ assistant_id: 'their-own-agent' });
    const telnyx = telnyxWith({ assistantId: 'their-own-agent', subdomain: '' });
    try {
      const result = await syncAssistant(id);
      assert.equal(result.status, 'failed');
      assert.match(result.error, /SIP subdomain/);
      assert.ok(!telnyx.calls.some((c) => c.method === 'PATCH'), 'never written to');
      // And the dialplan sends callers to the fallback, saying why.
      assert.match(contextFor(id), /WARNING receptionist unreachable: this receptionist has no SIP address/);
    } finally {
      telnyx.restore();
      delete process.env.TELNYX_API_KEY;
    }
  });

  test("an address typed straight into the agent field is used without asking Telnyx", async () => {
    telnyxEnv();
    const id = add({ assistant_id: 'ai@front-desk.sip.telnyx.com' });
    const telnyx = stubTelnyx(() => {
      throw new Error('nothing to look up');
    });
    try {
      const result = await syncAssistant(id);
      assert.equal(result.status, 'external');
      assert.equal(telnyx.calls.length, 0);
      assert.match(contextFor(id), /Dial\(PJSIP\/ai-agent\/sip:ai@front-desk\.sip\.telnyx\.com,/);
    } finally {
      telnyx.restore();
      delete process.env.TELNYX_API_KEY;
    }
  });

  test('on another provider the customer agent is untouched and unlooked-up', async () => {
    configured();
    process.env.TELNYX_API_KEY = 'test-key';
    const id = add({ assistant_id: 'their-own-agent' });
    const telnyx = stubTelnyx(() => {
      throw new Error('Telnyx must not be called for an agent the customer manages elsewhere');
    });
    try {
      const result = await syncAssistant(id);
      assert.equal(result.status, 'external');
      assert.equal(telnyx.calls.length, 0);
    } finally {
      telnyx.restore();
      delete process.env.TELNYX_API_KEY;
    }
  });

  // ------------------------------------------------- the endpoint it dials ---

  test('on Telnyx the agent endpoint borrows the trunk’s identity and claims no inbound calls', async () => {
    telnyxEnv();
    const { renderTrunks } = await import('../src/services/asterisk.js');
    const { encrypt } = await import('../src/lib/secrets.js');
    db.prepare(
      `INSERT INTO trunks (id,owner_type,name,provider,host,port,username,password,transport,max_channels,registration,status)
       VALUES (90,'platform','Carrier','telnyx','sip.telnyx.com',5060,'skyway1234',?,'transport-udp',100,1,'registered')`,
    ).run(encrypt('trunk-secret'));
    try {
      const conf = renderTrunks();
      const at = conf.indexOf('[ai-agent]');
      assert.ok(at > -1, 'no agent endpoint');
      const block = conf.slice(at);
      // The subdomain answers connections on the same Telnyx account only, and
      // the connection Telnyx recognises is the trunk's: its credentials, and
      // its username where Telnyx looks for it.
      assert.match(block, /^outbound_auth=ai-agent$/m);
      assert.match(block, /^from_user=skyway1234$/m);
      assert.match(block, /^contact_user=skyway1234$/m);
      assert.match(block, /^username=skyway1234$/m);
      assert.match(block, /^password=trunk-secret$/m);
      assert.match(block, /^outbound_proxy=sip:sip\.telnyx\.com\\;lr$/m, 'routed through the proxy, whatever the subdomain resolves to');
      assert.match(block, /^transport=transport-udp$/m);
      assert.match(block, /^allow_transfer=yes$/m);
      // The trunk already claims INVITEs from sip.telnyx.com. A second claim
      // would land every inbound call from the carrier in the agent's
      // do-nothing context.
      assert.doesNotMatch(block, /\[ai-agent-identify\]/);
      assert.doesNotMatch(block, /match=sip\.telnyx\.com/);
      // And no claim by name either: Asterisk's default identify_by would take
      // any INVITE "from" sip:ai-agent@anything for this endpoint.
      assert.match(block.split('\n\n')[0], /^identify_by=ip$/m);
      // A trunk on TLS lends its credentials but not its transport: Telnyx
      // does not take subdomain calls over TLS.
      db.prepare("UPDATE trunks SET transport='transport-tls' WHERE id=90").run();
      assert.match(renderTrunks().slice(renderTrunks().indexOf('[ai-agent]')), /^transport=transport-udp$/m);
    } finally {
      db.prepare('DELETE FROM trunks WHERE id=90').run();
      delete process.env.TELNYX_API_KEY;
    }
  });

  test('on another provider the endpoint claims the agent host, as before', async () => {
    configured();
    const { renderTrunks } = await import('../src/services/asterisk.js');
    const conf = renderTrunks();
    const block = conf.slice(conf.indexOf('[ai-agent]'));
    assert.match(block, /\[ai-agent-identify\]/);
    assert.match(block, /^match=agent\.example\.com$/m);
    assert.doesNotMatch(block, /outbound_proxy/);
    // By that host only, not by a From of sip:ai-agent@anything, which the
    // default identify_by (username,ip) would accept from anybody.
    assert.match(block.slice(0, block.indexOf('\n\n')), /^identify_by=ip$/m);
  });

  test('a refused push is recorded on the row, in their words', async () => {
    telnyxEnv();
    const id = add({});
    const telnyx = stubTelnyx(() => [422, { errors: [{ detail: 'model not available on this plan' }] }]);
    try {
      const result = await syncAssistant(id);
      assert.equal(result.status, 'failed');
      assert.match(result.error, /model not available/);
      assert.equal(db.prepare('SELECT agent_sync FROM ai_receptionists WHERE id=?').get(id).agent_sync, 'failed');
    } finally {
      telnyx.restore();
      delete process.env.TELNYX_API_KEY;
    }
  });

  test('with no key the sync is skipped and says so, not failed', async () => {
    process.env.AI_PROVIDER = 'telnyx';
    const id = add({});
    const result = await syncAssistant(id);
    assert.equal(result.status, 'skipped');
    assert.match(result.error, /TELNYX_API_KEY/);
  });

  test('deleting the row retires only the agent the portal made', async () => {
    telnyxEnv();
    const telnyx = stubTelnyx(() => [200, {}]);
    try {
      await retireAssistant({ managed_assistant_id: 'assistant-abc123', assistant_id: 'their-own-agent' });
      assert.equal(telnyx.calls.length, 1);
      assert.equal(telnyx.calls[0].method, 'DELETE');
      assert.match(telnyx.calls[0].url, /assistant-abc123$/);
      // And a row with only a customer agent triggers nothing at all.
      await retireAssistant({ managed_assistant_id: '', assistant_id: 'their-own-agent' });
      assert.equal(telnyx.calls.length, 1);
    } finally {
      telnyx.restore();
      delete process.env.TELNYX_API_KEY;
    }
  });
});
