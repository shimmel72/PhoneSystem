import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startServer } from './helpers/server.js';
import { NOT_GIVEN, RECEPTIONIST_TEMPLATES as TEMPLATES } from '../src/data/receptionist-templates.js';

/**
 * The starting points for an AI receptionist.
 *
 * These are read by a machine that talks to the public, so what matters is
 * what every one of them says: these tests hold a template added later to the
 * same things as the first sixteen.
 */

const stepsText = (t) => (t.flow?.nodes ?? []).map((n) => n.instructions).join('\n');
const allText = (t) => [t.greeting, t.instructions, stepsText(t)].join('\n');

describe('what every receptionist template says', () => {
  test('there are sixteen, each with an id of its own', () => {
    assert.equal(TEMPLATES.length, 16);
    assert.equal(new Set(TEMPLATES.map((t) => t.id)).size, TEMPLATES.length);
    assert.equal(new Set(TEMPLATES.map((t) => t.name)).size, TEMPLATES.length);
    for (const t of TEMPLATES) assert.match(t.id, /^ours-[a-z-]+$/);
  });

  for (const t of TEMPLATES) {
    test(t.name, () => {
      // The caller is told what they are talking to before they say anything.
      assert.match(t.greeting, /automated assistant/i, 'says what it is');
      assert.ok(t.greeting.length <= 500);

      // An emergency: 911, dialled by the caller, before anything else.
      assert.match(t.instructions, /hang up now and dial 911/);
      assert.match(t.instructions, /You cannot call 911 for them/);
      assert.ok(t.instructions.indexOf('dial 911') < t.instructions.indexOf('Rules that always apply'));

      // A person when one is wanted, a name and a number when not.
      assert.match(t.instructions, /When a caller asks for a person/);
      assert.match(t.instructions, /caller's name, then for the number to ring back/);

      // No promises, and no numbers nobody should say to a machine.
      assert.match(t.instructions, /Never quote or estimate a price/);
      assert.match(t.instructions, /medical, legal or financial opinion/);
      assert.match(t.instructions, /Never ask for a card number, bank details or a social security number/);

      // Only the variables it lists, and every one it lists is used.
      const listed = t.variables.map((v) => v.name);
      const used = [...new Set([...allText(t).matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)].map((x) => x[1]))];
      assert.deepEqual(used.sort(), [...listed].sort());
      for (const v of t.variables) {
        assert.ok(v.default.trim(), `${v.name} would be read as nothing at all`);
        assert.ok(v.description, `${v.name} says what to put there`);
      }
      if (t.variables.some((v) => v.default === NOT_GIVEN)) assert.ok(t.instructions.includes(`reads "${NOT_GIVEN}"`));

      // Nobody else's name, no voice that can disappear, nothing outbound.
      assert.doesNotMatch(JSON.stringify(t), /telnyx\.|acme|kokoro/i);
      assert.equal(t.voice, undefined);
      assert.equal(t.model, undefined);
      assert.doesNotMatch(allText(t), /you are calling (the|a) (customer|lead|patient)/i);

      assert.match(t.reviewed, /^20\d\d-(0[1-9]|1[0-2])$/);
      // What nobody would find out otherwise: a message taken goes nowhere.
      assert.ok(t.setup.some((s) => /nobody is sent it/.test(s)));
    });
  }

  test('a step adds to the main instructions, so the rules hold on every step', () => {
    for (const t of TEMPLATES.filter((x) => x.mode === 'workflow')) {
      for (const n of t.flow.nodes) assert.equal(n.instructions_mode, 'append', `${t.name}: ${n.name}`);
      const reached = new Set([t.flow.start_node_id]);
      for (let i = 0; i < t.flow.nodes.length; i++) {
        for (const e of t.flow.edges) if (reached.has(e.start_node_id)) reached.add(e.target.node_id);
      }
      assert.equal(reached.size, t.flow.nodes.length, `${t.name} has a step nothing leads to`);
    }
  });

  test('the medical desk asks for nothing clinical, and the bilingual one says 911 in Spanish', () => {
    const clinic = TEMPLATES.find((t) => t.id === 'ours-clinic');
    assert.match(clinic.greeting, /dial 911/, 'before the caller has to say anything');
    assert.match(clinic.instructions, /Do not ask about symptoms/);
    assert.match(clinic.instructions, /988/);
    assert.ok(clinic.setup.some((s) => /signed an agreement/.test(s)));
    const two = TEMPLATES.find((t) => t.id === 'ours-bilingual-steps');
    assert.match(two.instructions, /marque el 911/);
    assert.match(two.greeting, /asistente automático/);
    assert.equal(two.flow.nodes.find((n) => n.id === 'spanish').transcription.language, 'es');
  });

  test('the copied library and the script that copied it are gone', () => {
    const root = path.join(import.meta.dirname, '..', '..');
    for (const f of ['server/src/services/telnyx-library.json', 'server/src/services/telnyx-library.js', 'scripts/telnyx-templates.mjs']) {
      assert.equal(fs.existsSync(path.join(root, f)), false, f);
    }
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'package.json'), 'utf8'), /telnyx-templates/);
  });
});

describe('starting a receptionist from one', () => {
  const ROOT = path.join(import.meta.dirname, '..');
  const PATH = '/routing/ai-receptionists';
  const tokens = {};
  let server;

  const api = async (p, { token = tokens.admin, method = 'GET', body } = {}) => {
    const res = await fetch(`${server.base}${p}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };

  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'templates-'));
    const env = {
      ...process.env, DB_PATH: path.join(dir, 'test.db'), JWT_SECRET: 'a'.repeat(48), DEMO_MODE: 'false', SKIP_WEB_BUILD: '1',
      MFA_REQUIRED: 'false', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), AUDIT_LOG_FILE: 'off', AUTO_APPLY: 'off',
    };
    delete env.AI_PROVIDER;
    delete env.TELNYX_API_KEY;
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      const { db, migrate } = await import('./src/db/index.js');
      migrate();
      const hash = (await import('bcryptjs')).default.hashSync('test-password-1234', 4);
      db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R1','r1')").run();
      db.prepare("INSERT INTO plans (id,name,monthly_price_cents,wholesale_price_cents,max_extensions) VALUES (1,'Standard',2500,1571,25)").run();
      db.prepare("INSERT INTO tenants (id,reseller_id,plan_id,name,slug,sip_domain) VALUES (1,1,1,'Bakery','bakery','bakery.x')").run();
      const user = db.prepare('INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,plan_id) VALUES (?,?,?,?,?,1,1,1)');
      user.run(1,'admin@bakery.example','A',hash,'customer_admin');
      user.run(2,'user@bakery.example','U',hash,'customer_user');
      db.prepare("INSERT INTO extensions (id,tenant_id,user_id,number,display_name) VALUES (1,1,2,'101','Uma')").run();`], { cwd: ROOT, env, stdio: ['ignore', 'ignore', 'inherit'] });
    server = await startServer({ cwd: ROOT, env });
    const sign = (p, email) =>
      api(p, { method: 'POST', token: null, body: { email, password: 'test-password-1234', install_id: 'uma' } }).then((r) => r.body.token ?? r.body.data?.token);
    tokens.admin = await sign('/auth/login', 'admin@bakery.example');
    tokens.user = await sign('/auth/mobile/login', 'user@bakery.example');
    assert.ok(tokens.admin && tokens.user);
  });
  after(() => server?.stop());

  test('each loads into the form, saves as it is, and comes back the same', async () => {
    const list = await api(`${PATH}/telnyx/templates`);
    assert.equal(list.status, 200);
    assert.equal(list.body.data.templates.length, TEMPLATES.length);
    let number = 760;
    for (const t of list.body.data.templates) {
      const one = await api(`${PATH}/telnyx/templates/${t.id}`);
      assert.equal(one.status, 200, t.id);
      const { form, skipped, variables, setup, source } = one.body.data;
      assert.deepEqual(skipped, [], `${t.name} lost something on the way`);
      assert.equal(source.name, t.name);
      assert.ok(variables.length && setup.length);
      assert.equal(form.agent_settings.mode, t.mode);

      const made = await api(PATH, { method: 'POST', body: { ...form, name: t.name, number: String(number), options: [] } });
      number += 1;
      assert.equal(made.status, 201, `${t.name}: ${JSON.stringify(made.body)}`);
      const row = made.body.data;
      assert.equal(row.instructions, form.instructions);
      assert.equal(row.greeting, form.greeting);
      assert.deepEqual(row.agent_settings, form.agent_settings);
      assert.equal(row.voice, '', 'the platform decides the voice');
    }
  });

  test('a page left open since before is told to choose another, not sent to Telnyx', async () => {
    for (const id of ['library-front-desk', 'ours-not-one']) {
      const res = await api(`${PATH}/telnyx/templates/${id}`);
      assert.equal(res.status, 404);
      assert.match(res.body.error, /no longer offered\. Choose another/);
    }
  });

  test('somebody who does not run the account may not start one', async () => {
    assert.equal((await api(`${PATH}/telnyx/templates`, { token: tokens.user })).status, 403);
  });
});
