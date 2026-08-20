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
  let tenantId;

  before(async () => {
    process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-')), 'ai.db');
    process.env.ASTERISK_DRIVER = 'mock';
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    ({ renderDialplan } = await import('../src/services/asterisk.js'));
    ({ intentSlug, agentBriefing } = await import('../src/services/ai-receptionist.js'));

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
    assert.match(conf, new RegExp(`exten => 7100,1,NoOp\\(AI receptionist[^\\n]*\\n same => n,Goto\\(ai-${id},s,1\\)`));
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

  test('a keypad shortcut reaches the same place as the words', () => {
    // The thing everybody hates about these is being trapped talking to a
    // robot. A caller who has given up presses a key.
    configured();
    const id = add({
      options: [{ intent: 'billing', digit: '2', dest_type: 'extension', dest_id: 10 }],
    });
    const ctx = contextFor(id);
    assert.match(ctx, /exten => 2,1,Goto\(billing,1\)/);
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

  test('the caller may not transfer, only the agent', () => {
    // tT would let a caller inside a receptionist context move themselves onto
    // the account's trunk, which is toll fraud with extra steps.
    configured();
    const id = add();
    const ctx = contextFor(id);
    assert.match(ctx, /,300,T\)/);
    assert.doesNotMatch(ctx, /,300,tT\)/);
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
});
