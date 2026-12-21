import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { demoPortal, SUPER, ADMIN } from './helpers/demo.js';

/**
 * Sites, departments and the company directory.
 *
 * What has to hold: an account's administrators manage its own sites and
 * departments only; everyone on the account can read the directory; the
 * directory carries work details only; removing a site or department leaves
 * its people and phones on none; and nothing here ever touches a phone's 911
 * address.
 */

let portal;
before(async () => {
  portal = await demoPortal({ prefix: 'organisation-' });
});
after(() => portal?.stop());
const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });

describe('sites and departments', () => {
  let site;
  let dept;

  test('an administrator adds them; names are unique per account', async () => {
    const s = await as(ADMIN, '/organisation/sites', { method: 'POST', body: { name: 'Head office', address: '1 Main St, Springfield' } });
    assert.equal(s.status, 201, s.text);
    site = s.body.data;
    assert.equal((await as(ADMIN, '/organisation/sites', { method: 'POST', body: { name: 'head office' } })).status, 409);
    const d = await as(ADMIN, '/organisation/departments', { method: 'POST', body: { name: 'Sales' } });
    assert.equal(d.status, 201, d.text);
    dept = d.body.data;
    // Another account can have its own of the same name, and cannot see these.
    assert.equal((await as('admin@sunrise.demo.com', '/organisation/sites', { method: 'POST', body: { name: 'Head office' } })).status, 201);
    const theirs = await as('admin@sunrise.demo.com', '/organisation/sites');
    assert.ok(!theirs.body.data.some((x) => x.id === site.id));
    assert.equal((await as('admin@sunrise.demo.com', `/organisation/sites/${site.id}`, { method: 'PUT', body: { name: 'Mine now' } })).status, 404);
  });

  test('people and phones are placed on them; never their 911 address', async () => {
    const userId = portal.inDb(`return db.prepare("SELECT id FROM users WHERE tenant_id = 1 AND email = '${ADMIN}'").get().id`);
    const before911 = portal.inDb(`return db.prepare('SELECT * FROM devices WHERE tenant_id = 1 ORDER BY id').all().map(d => JSON.stringify(Object.fromEntries(Object.entries(d).filter(([k]) => /e911|emergency|address|dispatch|location/i.test(k)))))`);
    const put = await as(ADMIN, `/organisation/people/${userId}`, { method: 'PUT', body: { site_id: site.id, department_id: dept.id, job_title: 'Office manager' } });
    assert.equal(put.status, 200, put.text);
    assert.equal(put.body.data.site, 'Head office');
    assert.equal(put.body.data.department, 'Sales');
    const device = portal.inDb(`return db.prepare('SELECT id FROM devices WHERE tenant_id = 1 LIMIT 1').get().id`);
    assert.equal((await as(ADMIN, `/organisation/devices/${device}`, { method: 'PUT', body: { site_id: site.id } })).status, 200);
    const after911 = portal.inDb(`return db.prepare('SELECT * FROM devices WHERE tenant_id = 1 ORDER BY id').all().map(d => JSON.stringify(Object.fromEntries(Object.entries(d).filter(([k]) => /e911|emergency|address|dispatch|location/i.test(k)))))`);
    assert.deepEqual(after911, before911);
    // Another account's site cannot be used.
    const foreign = portal.inDb(`return db.prepare('SELECT id FROM sites WHERE tenant_id = 2').get().id`);
    assert.equal((await as(ADMIN, `/organisation/people/${userId}`, { method: 'PUT', body: { site_id: foreign } })).status, 404);
    const otherDevice = portal.inDb(`return db.prepare('SELECT id FROM devices WHERE tenant_id = 2 LIMIT 1').get()?.id ?? 0`);
    if (otherDevice) assert.equal((await as(ADMIN, `/organisation/devices/${otherDevice}`, { method: 'PUT', body: { site_id: site.id } })).status, 404);
    const listed = await as(ADMIN, '/organisation/sites');
    assert.equal(listed.body.data.find((x) => x.id === site.id).people, 1);
    assert.equal(listed.body.data.find((x) => x.id === site.id).phones, 1);
  });

  test('the directory: everyone on the account, work details only', async () => {
    const dir = await as(ADMIN, '/organisation/directory');
    assert.equal(dir.status, 200);
    const me = dir.body.data.people.find((p) => p.email === ADMIN);
    assert.equal(me.job_title, 'Office manager');
    assert.ok(Array.isArray(me.extensions));
    assert.ok(!/password|pin|secret|sip/i.test(JSON.stringify(dir.body.data.people)));
    assert.ok(!dir.body.data.people.some((p) => p.email.endsWith('@sunrise.demo.com')));
    const csv = await as(ADMIN, '/organisation/directory.csv');
    assert.match(csv.headers.get('content-type'), /text\/csv/);
    assert.match(csv.text, /Office manager/);
    // Staff read it for a given account.
    assert.equal((await as(SUPER, '/organisation/directory?tenantId=1')).status, 200);
  });

  test('a formula in a name reaches the spreadsheet as text', async () => {
    await as(ADMIN, '/organisation/departments', { method: 'POST', body: { name: '=HYPERLINK("x")' } });
    const d = portal.inDb(`return db.prepare("SELECT id FROM departments WHERE name LIKE '=%'").get().id`);
    const userId = portal.inDb(`return db.prepare("SELECT id FROM users WHERE email = '${ADMIN}'").get().id`);
    await as(ADMIN, `/organisation/people/${userId}`, { method: 'PUT', body: { department_id: d } });
    const csv = await as(ADMIN, '/organisation/directory.csv');
    // The platform's one CSV writer: a tab and an apostrophe in front.
    assert.ok(csv.text.includes(`"\t'=HYPERLINK(""x"")"`), csv.text);
    assert.ok(!/(^|,)"?=HYPERLINK/m.test(csv.text), csv.text);
  });

  test('removing a site leaves its people and phones on none', async () => {
    assert.equal((await as(ADMIN, `/organisation/sites/${site.id}`, { method: 'DELETE' })).status, 200);
    assert.equal(portal.inDb(`return db.prepare('SELECT COUNT(*) AS n FROM users WHERE site_id = ${site.id}').get().n`), 0);
    assert.equal(portal.inDb(`return db.prepare('SELECT COUNT(*) AS n FROM devices WHERE site_id = ${site.id}').get().n`), 0);
  });

  // A portal-kind plain user stands in for the people who read it: phone
  // accounts reach the API through the app, with the same role.
  test('a plain user can read the directory but change nothing', async () => {
    portal.inDb(`const b = (await import('bcryptjs')).default;
      db.prepare("INSERT INTO users (email, name, password_hash, role, tenant_id, reseller_id) VALUES ('plain.org@acme.demo.com', 'Plain', ?, 'customer_user', 1, 1)").run(b.hashSync('demo1234', 4)); return 1;`);
    await as(ADMIN, '/organisation/sites', { method: 'POST', body: { name: 'Back office', notes: 'alarm code 1234' } });
    const dir = await as('plain.org@acme.demo.com', '/organisation/directory');
    assert.equal(dir.status, 200);
    assert.ok(!dir.text.includes('alarm code'), 'an administrator\'s notes reached a plain user');
    assert.ok((await as(ADMIN, '/organisation/sites')).text.includes('alarm code'));
    assert.equal((await as('plain.org@acme.demo.com', '/organisation/sites', { method: 'POST', body: { name: 'X' } })).status, 403);
  });
});
