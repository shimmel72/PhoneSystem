import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { demoPortal, SUPER, ADMIN } from './helpers/demo.js';

/**
 * The portal wears the name the emails do.
 *
 * A Co-Op or revenue-share reseller introduces customers to the platform,
 * which is their provider: their emails already said so, while the corner of
 * the page, the page a welcome link opens and an installed copy of the web
 * app each said something else.
 */
const RESELLER = 'admin@northwind.demo.com'; // reseller 1, whose customer is tenant 1
const HOST = 'portal.northwind.example';
let portal;

before(async () => {
  portal = await demoPortal({ prefix: 'portal-brand-' });
  portal.inDb(`db.prepare("UPDATE resellers SET brand_name = 'Northwind Voice', brand_color = '#0f766e', custom_domain = '${HOST}' WHERE id = 1").run()`);
});
after(() => portal?.stop());

const as = async (email, path, opts = {}) => portal.call(path, { ...opts, token: await portal.login(email) });
const terms = (model) =>
  portal.inDb(`db.prepare("UPDATE resellers SET reseller_plan_id = (SELECT id FROM reseller_plans WHERE model = '${model}'), coop_since = ${model === 'coop' ? "'2020-01-01'" : 'NULL'} WHERE id = 1").run()`);
const name = (n) => as(SUPER, '/branding', { method: 'PUT', body: { name: n, color: n ? '#112233' : '' } });
const page = (host) =>
  portal.inDb(`
    const p = await import('./src/lib/brand-page.js');
    const req = { headers: { host: '${host}' } };
    return { manifest: p.manifestFor(req), shell: p.shellFor(req, '<title>Skyway — Cloud PBX Portal</title><b>kept</b>'), icon: p.initialIcon(p.pageBrand(req)) };`);

describe('who the portal says it is', () => {
  test('a wholesale reseller\'s customer sees the reseller; under Co-Op and revenue share, the platform', async () => {
    await name('TalkCo');
    terms('markup');
    assert.deepEqual((await as(ADMIN, '/auth/me')).body.user.brand, { platform: false, name: 'Northwind Voice', color: '#0f766e', logo_url: null });
    assert.equal((await as(ADMIN, '/tenants/1')).body.data.provider_name, 'Northwind Voice');
    for (const model of ['coop', 'revshare']) {
      terms(model);
      const { user } = (await as(ADMIN, '/auth/me')).body;
      assert.deepEqual([user.brand.platform, user.brand.name], [true, 'TalkCo'], model);
      assert.equal(user.reseller.brand_name, 'Northwind Voice', 'what the answer already carried is still there');
      assert.equal((await as(RESELLER, '/auth/me')).body.user.brand.name, 'Northwind Voice', 'its own staff keep their own console');
      assert.equal((await as(ADMIN, '/tenants/1')).body.data.provider_name, 'TalkCo');
    }
    assert.equal((await as(SUPER, '/auth/me')).body.user.brand.name, 'TalkCo');
  });

  test('it is always the name on that person\'s emails', async () => {
    for (const model of ['markup', 'coop', 'revshare']) {
      terms(model);
      const both = portal.inDb(`
        const b = await import('./src/services/branding.js');
        return db.prepare('SELECT id FROM tenants').all().map((t) => [b.brandForTenant(t.id).brand.name, b.portalBrand({ tenant_id: t.id }).name]);`);
      assert.ok(both.length > 2);
      for (const [email, shown] of both) assert.equal(shown, email);
    }
  });

  test('a new sign-in code is filed under the same name', async () => {
    terms('markup');
    const uri = async () => (await as(ADMIN, '/auth/mfa/setup', { method: 'POST', body: {} })).body.uri;
    assert.match(await uri(), /issuer=Northwind(%20|\+)Voice/);
    terms('coop');
    assert.match(await uri(), /issuer=TalkCo/);
  });
});

describe('the page a welcome or reset link opens', () => {
  const link = () =>
    portal.inDb(`
      process.env.JWT_SECRET = 'demo-portal-test-secret-0123456789abcdefghijkl';
      const t = await import('./src/lib/setup-token.js');
      const user = db.prepare("SELECT * FROM users WHERE email = '${ADMIN}'").get();
      const made = t.setupToken('user', user.id);
      return typeof made === 'string' ? made : made.token;`);

  test('is headed by whoever sent the email', async () => {
    const token = link();
    const check = async () => (await portal.call(`/auth/set-password/${encodeURIComponent(token)}`)).body.data;
    terms('markup');
    const first = await check();
    assert.equal(first.valid, true, JSON.stringify(first));
    assert.equal(first.brand.name, 'Northwind Voice');
    terms('coop');
    assert.equal((await check()).brand.name, 'TalkCo');
    assert.equal((await portal.call('/auth/set-password/nonsense')).body.data.brand, undefined, 'a bad link says nothing about any account');
  });
});

describe('an installed copy of the web app', () => {
  test('is called what the platform is called, with its initial for a picture', async () => {
    await name('Talk & "Co"');
    const { manifest, shell, icon } = page('portal.example');
    assert.equal(manifest.short_name, 'Talk & "Co"');
    assert.equal(manifest.theme_color, '#112233');
    assert.ok(!JSON.stringify(manifest).includes('Skyway'));
    assert.deepEqual(manifest.icons, [{ src: '/api/brand/icon.svg', sizes: 'any', type: 'image/svg+xml' }]);
    assert.equal(shell, '<title>Talk &amp; &quot;Co&quot; — Cloud PBX Portal</title><b>kept</b>');
    assert.match(icon, /fill="#112233".*>T<\/text>/);
    const res = await portal.call('/brand/icon.svg');
    assert.equal(res.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
  });

  test('at a wholesale reseller\'s own address, the reseller; at a Co-Op one\'s, the platform', async () => {
    await name('TalkCo');
    terms('markup');
    assert.equal(page(HOST).manifest.short_name, 'Northwind Voice');
    terms('coop');
    assert.equal(page(HOST).manifest.short_name, 'TalkCo');
  });

  test('a picture is offered only when it is big enough for a browser to install', async () => {
    const png = (side) => {
      const b = Buffer.alloc(64, 1);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
      b.writeUInt32BE(side, 16);
      b.writeUInt32BE(side, 20);
      return b.toString('base64');
    };
    await as(SUPER, '/branding/favicon', { method: 'PUT', body: { data: png(32) } });
    assert.equal(page('portal.example').manifest.icons.length, 1);
    await as(SUPER, '/branding/favicon', { method: 'PUT', body: { data: png(512) } });
    assert.deepEqual([page('portal.example').manifest.icons[0].sizes, page('portal.example').manifest.icons[0].type], ['512x512', 'image/png']);
  });

  test('with no name chosen, the page and the file are the built ones, untouched', async () => {
    await name('');
    const got = page('portal.example');
    assert.equal(got.manifest, null);
    assert.equal(got.shell, null);
  });
});
