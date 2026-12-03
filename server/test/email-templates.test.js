import { test, describe, before, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * The HTML emails.
 *
 * Every message the portal sends now has a laid-out body beside the plain
 * one. What is worth pinning is not the look -- that is for a person to
 * judge on the Email templates page -- but the things that would be
 * quietly wrong: a body that says less than the text, a name that reaches
 * the page unescaped, the platform's name on a white-labelled reseller's
 * customer email, and the protected-health variant leaking what the plain
 * one carefully leaves out.
 */
describe('the HTML email templates', () => {
  let templates;
  let samples;
  let layout;

  before(async () => {
    process.env.PUBLIC_BASE_URL = 'https://portal.example.com';
    templates = await import('../src/services/email-templates.js');
    samples = await import('../src/services/email-samples.js');
    layout = await import('../src/lib/email-layout.js');
  });

  test('every sample renders both bodies, with the same subject on each', () => {
    const all = samples.renderSamples();
    assert.ok(all.length >= 12);
    for (const s of all) {
      assert.ok(s.text.length > 40, `${s.slug} has no text body`);
      assert.match(s.html, /^<!doctype html>/i, `${s.slug} has no HTML body`);
      assert.ok(s.html.includes(layout.escapeHtml(s.subject)) || s.html.includes(s.subject), `${s.slug}: subject missing from the HTML`);
      assert.doesNotMatch(s.html, /undefined|\[object Object\]|NaN/, `${s.slug} rendered a hole`);
    }
  });

  test('the layout is the portal: its colours, its type, and the rule under the title', () => {
    const { html } = samples.renderSample('welcome');
    // The blue of the logo, the orange of the S, and the cyan between them,
    // as the three cells that stand in for the gradient rule.
    for (const c of ['#3b82f6', '#22d3ee', '#f5871f']) assert.ok(html.includes(`background:${c}`), `missing ${c}`);
    assert.match(html, /'Inter'/);
    // The wordmark, split the way the sidebar splits it.
    assert.match(html, />CLOUD<\/span><span[^>]*> PATHWAY</);
    // Inline styles on tables, not a stylesheet: mail clients strip <style>.
    assert.doesNotMatch(html, /<style/i);
    assert.match(html, /role="presentation"/);
  });

  test("a reseller's customer sees the reseller, never the platform", () => {
    const reseller = {
      name: 'Northwind Communications',
      brand_name: 'Northwind Voice',
      brand_color: '#0f766e',
      support_email: 'help@northwind.example',
      support_phone: '+1 800 555 0142',
    };
    for (const slug of ['welcome', 'phone-ready', 'voicemail', 'fax', 'quote', 'quote-reminder']) {
      const { html } = samples.renderSample(slug, { reseller });
      assert.doesNotMatch(html, /Skyway|Cloud Pathway|CLOUD<\/span>/, `${slug} named the platform`);
      assert.ok(html.includes('Northwind Voice'), `${slug} did not name the reseller`);
      assert.ok(html.includes('#0f766e'), `${slug} did not use the reseller's colour`);
      assert.ok(html.includes('help@northwind.example'), `${slug} has no way to reach support`);
    }
  });

  test('an unbranded reseller is still not the platform to its customers', () => {
    const brand = layout.brandFrom({ name: 'Beacon Telecom', brand_name: '', brand_color: '' }, { fallback: 'Beacon Telecom' });
    assert.equal(brand.name, 'Beacon Telecom');
    assert.equal(brand.platform, false);
    // But to their own staff, an unbranded reseller's portal is the platform's.
    assert.equal(layout.brandFrom({ name: 'Beacon Telecom', brand_name: '' }), layout.PLATFORM_BRAND);
    // And a reseller that is literally called by the platform's name, or by
    // the portal's, gets the wordmark.
    assert.equal(layout.brandFrom({ name: 'Skyway Direct', brand_name: 'Skyway' }, { fallback: 'x' }), layout.PLATFORM_BRAND);
    assert.equal(layout.brandFrom({ name: 'House', brand_name: 'cloud pathway' }, { fallback: 'x' }), layout.PLATFORM_BRAND);
  });

  test('the platform is called what its operator trades as, and that is a setting', () => {
    // The name on an invoice is the company that sent it, not the name of
    // the software it was sent from.
    const before = process.env.PLATFORM_NAME;
    try {
      delete process.env.PLATFORM_NAME;
      assert.equal(layout.platformName(), 'Cloud Pathway');
      assert.equal(layout.PLATFORM_BRAND.name, 'Cloud Pathway');
      assert.equal(layout.PLATFORM_BRAND.platform, true);
      // Split between its words, in the logo's two colours.
      assert.match(samples.renderSample('invoice').html, /color:#[0-9a-f]{6}">CLOUD<\/span><span style="color:#[0-9a-f]{6}"> PATHWAY<\/span>/i);

      // Read when asked for, so a deployment's own name takes effect without
      // this module having to load after the environment.
      process.env.PLATFORM_NAME = 'Acme & Sons Telecom';
      assert.equal(layout.PLATFORM_BRAND.name, 'Acme & Sons Telecom');
      const html = samples.renderSample('invoice').html;
      assert.match(html, />ACME<\/span><span[^>]*> &amp; SONS TELECOM<\/span>/);
      assert.doesNotMatch(html, /CLOUD<\/span>|Cloud Pathway/);

      // One word is split down the middle, which is what SKY and WAY are.
      process.env.PLATFORM_NAME = 'Skyway';
      assert.match(samples.renderSample('invoice').html, />SKY<\/span><span[^>]*>WAY<\/span>/);

      // Blank is not a name.
      process.env.PLATFORM_NAME = '   ';
      assert.equal(layout.platformName(), 'Cloud Pathway');
    } finally {
      if (before === undefined) delete process.env.PLATFORM_NAME;
      else process.env.PLATFORM_NAME = before;
    }
  });

  test('an invoice says who it is from, in words', () => {
    // The header says it as a logo. A copy that is printed, forwarded to
    // accounts or filed has to say it as text.
    for (const slug of ['invoice', 'invoice-paid']) {
      const mail = samples.renderSample(slug);
      assert.match(mail.text, /^Billed by: Cloud Pathway$/m, slug);
      assert.match(mail.html, /Billed by<\/td>\s*<td[^>]*>Cloud Pathway<\/td>/, slug);
    }
    // A wholesale reseller's invoice is the reseller's.
    const theirs = samples.renderSample('invoice', { reseller: { name: 'Northwind Communications', brand_name: 'Northwind Voice' } });
    assert.match(theirs.text, /^Billed by: Northwind Voice$/m);
    assert.doesNotMatch(theirs.html, /Cloud Pathway/);
  });

  test('a colour that is not a colour never reaches a style attribute', () => {
    const brand = layout.brandFrom({ brand_name: 'Evil', brand_color: 'red;background:url(x)' });
    assert.equal(brand.color, '#2563eb');
    assert.equal(layout.safeColor('#ABC'), '#ABC');
    assert.equal(layout.safeColor('#12345'), '');
  });

  test('what people type is escaped on its way into the page', () => {
    const msg = {
      mailbox: '1001',
      box_name: '<img src=x onerror=alert(1)>',
      delivered_to: 'x@example.com',
      transcript: 'He said "sell" & <b>buy</b>',
    };
    const { html } = templates.voicemailEmail(msg, {
      who: 'A <Caller>',
      length: '0:10',
      received: 'now',
      attachable: false,
      attachment: null,
      reason: 'off',
      phi: false,
    });
    assert.doesNotMatch(html, /<img src=x/);
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(html.includes('A &lt;Caller&gt;'));
    assert.ok(html.includes('&quot;sell&quot; &amp; &lt;b&gt;buy&lt;/b&gt;'));
  });

  test('the protected-health variant keeps the HTML as empty as the text', () => {
    const msg = {
      mailbox: '1002',
      box_name: 'Front desk',
      delivered_to: 'x@example.com',
      caller_id_num: '+12125550199',
      caller_id_name: 'Dana Whitfield',
      transcript: 'calling about my test results',
    };
    const { html, text } = templates.voicemailEmail(msg, {
      who: 'Dana Whitfield (+12125550199)',
      length: '0:30',
      received: 'now',
      attachable: false,
      attachment: null,
      reason: '',
      phi: true,
    });
    for (const body of [html, text]) {
      assert.doesNotMatch(body, /Dana Whitfield|2125550199|test results/);
      assert.match(body, /Front desk/);
    }
  });

  test("a quote from a revenue-share reseller goes out as the platform, signed by the reseller", () => {
    const s = samples.renderSample('quote');
    assert.match(s.html, />CLOUD<\/span>/);
    // The reseller is still who the prospect replies to and hears from.
    assert.ok(s.html.includes('Northwind Voice'));
    assert.equal(s.replyTo, 'support@northwindvoice.com');
  });

  test('the quote carries the same figures in both bodies and the accept link once as a button', () => {
    const s = samples.renderSample('quote');
    for (const figure of ['$434.30', '$2,671.00', '$469.29', '$31.49', '$3.50']) {
      assert.ok(s.text.includes(figure), `text lacks ${figure}`);
      assert.ok(s.html.includes(figure), `html lacks ${figure}`);
    }
    assert.match(s.html, /href="https:\/\/portal\.example\.com\/q\/7f3c1a9e2b"[^>]*>Review and accept</);
    assert.equal(s.replyTo, 'support@northwindvoice.com');
    // Nothing the seller would not want the prospect to see.
    assert.doesNotMatch(s.html, /wholesale/i);
  });

  test('the ceiling alert speaks as the platform and reads as critical', () => {
    const s = samples.renderSample('ceiling-alert');
    assert.match(s.html, />CLOUD<\/span>/);
    assert.ok(s.html.includes('#b91c1c'), 'no critical tone');
    assert.ok(s.html.includes('+2347012345678'));
    assert.match(s.html, /Fraud/);
    assert.match(s.html, /ceiling set too low/i);
    assert.match(s.html, /customers\/12/);
  });

  test('the welcome email without a link says where the password comes from instead', () => {
    const { html } = samples.renderSample('welcome-no-link');
    assert.doesNotMatch(html, /Set your password/);
    assert.match(html, /not a safe place to put one/);
    assert.match(html, /Ask Sam Vance/);
  });
});

describe('the samples route', () => {
  const ROOT = path.join(import.meta.dirname, '..');
  let dir;
  let proc;
  let BASE;
  const tokens = {};

  const api = async (p, { token } = {}) => {
    const res = await fetch(`${BASE}${p}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    const text = await res.text();
    let body = {};
    try {
      body = JSON.parse(text);
    } catch {
      body = {};
    }
    return { status: res.status, body, text };
  };

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'email-templates-'));
    const dbPath = path.join(dir, 'test.db');
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const pw = bcrypt.hashSync('test-password-1234', 4);
         // Northwind is wholesale: its customers' provider, so its brand goes
         // out. Beacon is on revenue share, so its customers hear from the platform.
         const plan = (model) => db.prepare('SELECT id FROM reseller_plans WHERE model = ?').get(model).id;
         db.prepare("INSERT INTO resellers (id,name,slug,brand_name,brand_color,support_email,reseller_plan_id) VALUES (1,'Northwind Communications','nw','Northwind Voice','#0f766e','help@nw.example',?)").run(plan('markup'));
         db.prepare("INSERT INTO resellers (id,name,slug,brand_name,brand_color,support_email,reseller_plan_id) VALUES (2,'Beacon Telecom','bc','Beacon Cloud PBX','#b45309','help@bc.example',?)").run(plan('revshare'));
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
         const mk = db.prepare('INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id) VALUES (?,?,?,?,?,?)');
         mk.run('s@x.com','S',pw,'super_admin',null,null);
         mk.run('r@x.com','R',pw,'reseller_admin',1,null);
         mk.run('c@x.com','C',pw,'customer_admin',1,1);`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );
    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        MFA_REQUIRED: 'false',
        PUBLIC_BASE_URL: 'https://portal.example.com',
      },
    });
    BASE = proc.base;
    for (const [who, email] of [['super', 's@x.com'], ['reseller', 'r@x.com'], ['customer', 'c@x.com']]) {
      const res = await fetch(`${BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: 'test-password-1234' }),
      });
      tokens[who] = (await res.json()).token;
    }
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("the operator can see every template, in a reseller's brand on request", async () => {
    const r = await api('/platform/email-templates', { token: tokens.super });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.body.data.templates.length >= 12);
    assert.equal(r.body.data.reseller, null);
    const plain = r.body.data.templates.find((t) => t.slug === 'welcome');
    assert.match(plain.html, />CLOUD<\/span>/);

    const branded = await api('/platform/email-templates?reseller=1', { token: tokens.super });
    assert.equal(branded.status, 200, branded.text);
    assert.equal(branded.body.data.reseller.name, 'Northwind Voice');
    const welcome = branded.body.data.templates.find((t) => t.slug === 'welcome');
    assert.ok(welcome.html.includes('Northwind Voice'));
    assert.doesNotMatch(welcome.html, />CLOUD<\/span>/);
    assert.ok(welcome.html.includes('help@nw.example'));

    // A revenue-share reseller's brand never goes out, whatever they typed:
    // the platform is their customers' provider.
    const shared = await api('/platform/email-templates?reseller=2', { token: tokens.super });
    assert.equal(shared.status, 200, shared.text);
    assert.equal(shared.body.data.reseller.wholesale, false);
    const theirs = shared.body.data.templates.find((t) => t.slug === 'welcome');
    assert.match(theirs.html, />CLOUD<\/span>/);
    assert.doesNotMatch(theirs.html, /Beacon Cloud PBX/);
  });

  test('a reseller or a customer is refused', async () => {
    for (const who of ['reseller', 'customer']) {
      assert.equal((await api('/platform/email-templates', { token: tokens[who] })).status, 403, who);
    }
    assert.equal((await api('/platform/email-templates')).status, 401);
  });
});
