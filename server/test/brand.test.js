import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { demoPortal, SUPER, ADMIN } from './helpers/demo.js';

/**
 * One name for the platform, and a reseller's own sign-in address.
 *
 * What has to hold: until the operator chooses a name, every surface says
 * what it said before (portal "Skyway", emails PLATFORM_NAME, authenticator
 * "Skyway"); once one is chosen, all of them use it; only the operator can
 * change it; uploaded pictures are raster only and size-limited; a reseller
 * changes only its own logo; and the sign-in page on a reseller's address
 * shows that reseller, where the reseller is its customers' provider.
 */

const RESELLER = 'admin@northwind.demo.com'; // reseller 1
const OTHER_RESELLER = 'admin@beacon.demo.com'; // reseller 2

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]).toString('base64');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');

let portal;
before(async () => {
  portal = await demoPortal({ prefix: 'brand-', env: { PLATFORM_NAME: 'Acme Voice Co' } });
});
after(() => portal?.stop());
// fetch() will not send a Host of our choosing; a browser on a reseller's
// address does, so this does too.
const brandAt = (host) =>
  new Promise((resolve, reject) => {
    const url = new URL(`${portal.base}/brand`);
    http
      .get({ hostname: url.hostname, port: url.port, path: url.pathname, headers: { host } }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve(JSON.parse(body).data));
      })
      .on('error', reject);
  });
const as = async (email, path, opts = {}) => portal.call(path, { ...opts, token: await portal.login(email) });

describe('before a name is chosen', () => {
  test('every surface keeps the name it had', async () => {
    const brand = await portal.call('/brand');
    assert.equal(brand.status, 200);
    assert.deepEqual(brand.body.data, { name: 'Skyway', custom: false, color: null, favicon_url: null, reseller: null });
    const mfa = await as(SUPER, '/auth/mfa/setup', { method: 'POST', body: {} });
    assert.equal(mfa.status, 200, mfa.text);
    assert.match(mfa.body.uri, /issuer=Skyway/);
    const emails = await as(SUPER, '/platform/email-templates');
    assert.match(JSON.stringify(emails.body), /Acme Voice Co/);
  });
});

describe('who may change it', () => {
  test('only the platform operator sets the platform brand and a reseller address', async () => {
    for (const who of [ADMIN, RESELLER]) {
      assert.equal((await as(who, '/branding', { method: 'PUT', body: { name: 'X' } })).status, 403, who);
      assert.equal((await as(who, '/branding/favicon', { method: 'PUT', body: { data: PNG } })).status, 403, who);
      assert.equal((await as(who, '/branding/resellers/1/domain', { method: 'PUT', body: { domain: 'a.example.com' } })).status, 403, who);
    }
  });

  test('a reseller changes its own logo only, and a customer none', async () => {
    assert.equal((await as(RESELLER, '/branding/resellers/1/logo', { method: 'PUT', body: { data: PNG } })).status, 200);
    assert.equal((await as(OTHER_RESELLER, '/branding/resellers/1/logo', { method: 'PUT', body: { data: PNG } })).status, 404);
    assert.equal((await as(ADMIN, '/branding/resellers/1/logo', { method: 'PUT', body: { data: PNG } })).status, 403);
    const logo = await fetch(`${portal.base}/brand/reseller-logo/1`);
    assert.equal(logo.status, 200);
    assert.equal(logo.headers.get('content-type'), 'image/png');
    assert.match(logo.headers.get('content-security-policy'), /default-src 'none'/);
    assert.equal((await fetch(`${portal.base}/brand/reseller-logo/2`)).status, 404);
  });
});

describe('pictures', () => {
  test('SVG and oversized files are refused; PNG is served as itself', async () => {
    const svg = await as(SUPER, '/branding/favicon', { method: 'PUT', body: { data: SVG } });
    assert.equal(svg.status, 422);
    const big = Buffer.concat([Buffer.from(PNG, 'base64'), Buffer.alloc(300 * 1024)]).toString('base64');
    const tooBig = await as(SUPER, '/branding/favicon', { method: 'PUT', body: { data: big } });
    assert.ok([413, 422].includes(tooBig.status), String(tooBig.status));
    assert.equal((await fetch(`${portal.base}/brand/favicon`)).status, 404);

    const ok = await as(SUPER, '/branding/favicon', { method: 'PUT', body: { data: PNG } });
    assert.equal(ok.status, 200, ok.text);
    const icon = await fetch(`${portal.base}/brand/favicon`);
    assert.equal(icon.headers.get('content-type'), 'image/png');
    assert.match((await portal.call('/brand')).body.data.favicon_url, /^\/api\/brand\/favicon\?v=/);
    assert.equal((await as(SUPER, '/branding/favicon', { method: 'DELETE' })).status, 200);
    assert.equal((await portal.call('/brand')).body.data.favicon_url, null);
  });
});

describe('once a name is chosen', () => {
  test('the portal, the authenticator and the emails all use it', async () => {
    const bad = await as(SUPER, '/branding', { method: 'PUT', body: { color: 'red' } });
    assert.equal(bad.status, 422);
    const put = await as(SUPER, '/branding', { method: 'PUT', body: { name: 'Lakeside Voice', color: '#1D4ED8' } });
    assert.equal(put.status, 200, put.text);
    const brand = (await portal.call('/brand')).body.data;
    assert.equal(brand.name, 'Lakeside Voice');
    assert.equal(brand.custom, true);
    assert.equal(brand.color, '#1d4ed8');
    const mfa = await as(SUPER, '/auth/mfa/setup', { method: 'POST', body: {} });
    assert.equal(mfa.status, 200, mfa.text);
    assert.match(mfa.body.uri, /issuer=Lakeside(%20|\+)Voice/);
    const emails = JSON.stringify((await as(SUPER, '/platform/email-templates')).body);
    assert.match(emails, /Lakeside Voice/);
    assert.ok(!emails.includes('Acme Voice Co'), 'PLATFORM_NAME still won over the chosen name');
    // Cleared again, each goes back to what it was.
    await as(SUPER, '/branding', { method: 'PUT', body: { name: '' } });
    assert.equal((await portal.call('/brand')).body.data.name, 'Skyway');
  });
});

describe("a reseller's own sign-in address", () => {
  test('shows that reseller on the sign-in page, and only there', async () => {
    assert.equal((await as(SUPER, '/branding/resellers/1/domain', { method: 'PUT', body: { domain: 'https://bad/path' } })).status, 422);
    const set = await as(SUPER, '/branding/resellers/1/domain', { method: 'PUT', body: { domain: 'Portal.Northwind.example.' } });
    assert.equal(set.status, 200, set.text);
    assert.equal(set.body.data.custom_domain, 'portal.northwind.example');
    assert.equal((await as(SUPER, '/branding/resellers/2/domain', { method: 'PUT', body: { domain: 'portal.northwind.example' } })).status, 409);

    // On revenue share the platform is the customers' provider, and their
    // emails, their bills and this page all say so.
    const terms = (model) =>
      portal.inDb(`db.prepare("UPDATE resellers SET reseller_plan_id = (SELECT id FROM reseller_plans WHERE model = '${model}') WHERE id = 1").run()`);
    assert.equal((await brandAt('portal.northwind.example:443')).reseller, null);
    terms('markup');
    const there = await brandAt('portal.northwind.example:443');
    terms('revshare');
    assert.equal(there.reseller.id, 1);
    assert.match(there.reseller.logo_url, /^\/api\/brand\/reseller-logo\/1\?v=/);
    const elsewhere = await brandAt('portal.other.example');
    assert.equal(elsewhere.reseller, null);

    const actions = portal.inDb(`return db.prepare("SELECT action FROM audit_log WHERE action LIKE 'brand.%' OR action LIKE 'reseller.logo%' OR action = 'reseller.domain_set'").all().map(r => r.action)`);
    for (const a of ['brand.updated', 'brand.favicon_uploaded', 'reseller.logo_uploaded', 'reseller.domain_set']) assert.ok(actions.includes(a), a);
  });
});

describe('what the first review found', () => {
  test('a data: prefix and wrapped lines are read, and the limit is on the picture', async () => {
    const wrapped = `data:image/png;base64,${PNG.replace(/(.{76})/g, '$1\n')}`;
    assert.equal((await as(SUPER, '/branding/favicon', { method: 'PUT', body: { data: wrapped } })).status, 200);
  });

  test('the platform cannot take a name a reseller trades under', async () => {
    portal.inDb(`db.prepare("UPDATE resellers SET brand_name = 'Northwind Voice' WHERE id = 1").run(); return 1`);
    const res = await as(SUPER, '/branding', { method: 'PUT', body: { name: 'northwind voice' } });
    assert.equal(res.status, 409);
  });

  test('with a name chosen, a bare MAIL_FROM gets it as the display name, and only then', async () => {
    const { execFileSync } = await import('node:child_process');
    const from = (mailFrom, name) =>
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const layout = await import('./src/lib/email-layout.js');
           layout.useChosenPlatformName(() => ${JSON.stringify(name)});
           const m = await import('./src/services/mailer.js');
           process.stdout.write(m.envelopeFrom());`,
        ],
        {
          cwd: new URL('..', import.meta.url).pathname,
          env: { ...process.env, NODE_PATH: '', MAIL_FROM: mailFrom, DB_PATH: portal.dbPath },
          encoding: 'utf8',
        },
      );
    assert.equal(from('no-reply@voice.example', ''), 'no-reply@voice.example');
    assert.equal(from('no-reply@voice.example', 'Lakeside "Voice"'), '"Lakeside Voice" <no-reply@voice.example>');
    assert.equal(from('Ops <no-reply@voice.example>', 'Lakeside Voice'), 'Ops <no-reply@voice.example>');
  });
});

