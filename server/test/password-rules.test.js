import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { demoPortal, SUPER, ADMIN } from './helpers/demo.js';

/**
 * New passwords: not a common one, not a small change to one, and not the
 * person's own name, address or company -- on every path that sets one. A
 * password somebody already has goes on working whatever it is.
 */

const { weakness, newPassword } = await import('../src/lib/password-rules.js');
const ROOT = path.join(import.meta.dirname, '..');
const GOOD = 'kettle-harbour-29-tulip';

describe('what is easy to guess', () => {
  test('common passwords, and small changes to them', () => {
    for (const p of [
      'password1234', 'Password1234', 'PASSWORD-2026', 'P4$$w0rd!2026', 'pa55w0rd12345', 'drowssap1234',
      'qwertyuiop12', '1q2w3e4r5t6y', '123456789012', '987654321098', 'aaaaaaaaaaaa', 'abcabcabcabc',
      'letmeinletmein', 'Sunshine2024!', 'liverpool2020', 'welcome-admin-1', 'iloveyou!!!!', 'Summer-2026-!!',
      'motherfucker', 'residentevil',
    ]) {
      assert.equal(weakness(p), true, `${p} was accepted`);
    }
  });

  test('ordinary good ones pass, and so does what the Generate button makes', () => {
    for (const p of [GOOD, 'correct horse battery staple', 'sunshine-dragon-42', 'x7Kp2mQ9vL4t', 'a3kf-9mzq-t7hw-c4xn', 'dG9vIG1hbnkgc2VjcmV0cw']) {
      assert.equal(weakness(p), false, `${p} was refused`);
    }
  });

  test("the person's own name, address and company", () => {
    const about = ['Jos\u00e9 Garc\u00eda', 'jgarcia@brightdental.example', 'Bright Dental LLC'];
    for (const p of ['JoseGarcia2026!', 'garcia-garcia-1', 'BrightDental#99', 'br1ghtd3nt4l2026', 'jgarcia-jgarcia', 'the-bright-dental-1']) {
      assert.equal(weakness(p, about), true, `${p} was accepted`);
    }
    // Only a part of it is no reason to refuse a good one.
    assert.equal(weakness('dental-harbour-kettle', about), false);
  });

  test('too short is said as too short, and a long one is still only a password', () => {
    assert.match(newPassword().safeParse('short').error.issues.map((i) => i.message).join(), /^Use at least 12 characters$/);
    assert.equal(weakness('sunshine'.repeat(5000)), true);
  });

  test('the list says where it came from and under what licence', async () => {
    const zlib = await import('node:zlib');
    const text = zlib.gunzipSync(fs.readFileSync(path.join(ROOT, 'src/data/common-passwords.txt.gz'))).toString();
    assert.match(text, /SecLists/);
    assert.match(text, /Permission is hereby granted, free of charge/);
  });
});

describe('every path that sets a password', () => {
  let portal;
  before(async () => {
    portal = await demoPortal({ prefix: 'pwrules-', env: { PUBLIC_BASE_URL: 'https://portal.example.com' } });
  });
  after(() => portal?.stop());
  const as = async (email, p, body) => portal.call(p, { method: 'POST', body, token: await portal.login(email) });
  const refused = (res, field = 'password', why = /too easy to guess/) => {
    assert.equal(res.status, 422, res.text);
    assert.match(res.body.details[field], why);
  };

  test('a password that would be refused today still signs in', async () => {
    // The demo logins are demo1234.
    assert.equal((await portal.call('/auth/login', { method: 'POST', body: { email: ADMIN, password: 'demo1234' } })).status, 200);
  });

  test('adding a login, and an administrator setting one', async () => {
    const person = { name: 'Robin Baker', email: 'robin.baker@acme.example', role: 'customer_user' };
    refused(await as(ADMIN, '/users', { ...person, password: 'password1234' }));
    refused(await as(ADMIN, '/users', { ...person, password: 'RobinBaker2026' }), 'password', /your name, email or company/);
    const made = await as(ADMIN, '/users', { ...person, password: GOOD });
    assert.equal(made.status, 201, made.text);
    const id = made.body.data.id;
    refused(await as(ADMIN, `/users/${id}/reset-password`, { password: 'Password2026!' }));
    refused(await as(ADMIN, `/users/${id}/reset-password`, { password: 'baker-robin-77' }), 'password', /your name/);
    assert.equal((await as(ADMIN, `/users/${id}/reset-password`, { password: `${GOOD}-2` })).status, 200);
  });

  test('a new account, a new reseller and a member of staff', async () => {
    refused(await as(SUPER, '/tenants', { name: 'Pw Co', reseller_id: 1, admin_email: 'boss@pwco.example', admin_password: 'welcome12345' }), 'admin_password');
    refused(await as(SUPER, '/tenants', { name: 'Harbourline', reseller_id: 1, admin_email: 'boss@pwco.example', admin_password: 'harbourline-2026' }), 'admin_password', /company/);
    refused(await as(SUPER, '/resellers', { name: 'Pw Resale', admin_email: 'boss@pwresale.example', admin_password: 'qwerty123456' }), 'admin_password');
    refused(await as(SUPER, '/staff', { name: 'Sam Staff', email: 'sam@platform.example', role: 'super_admin', password: 'password1234' }));
    assert.equal(portal.inDb("return db.prepare(\"SELECT count(*) n FROM tenants WHERE name IN ('Pw Co', 'Harbourline')\").get().n"), 0);
  });

  test('a welcome or reset link, and changing your own', async () => {
    const id = portal.inDb("return db.prepare(\"SELECT id FROM users WHERE email = 'robin.baker@acme.example'\").get().id");
    const value = portal.inDb(`process.env.JWT_SECRET = 'demo-portal-test-secret-0123456789abcdefghijkl';
      const t = await import('./src/lib/setup-token.js'); return t.resetToken('user', ${id});`);
    refused(await portal.call('/auth/set-password', { method: 'POST', body: { token: value, password: 'password1234' } }));
    refused(await portal.call('/auth/set-password', { method: 'POST', body: { token: value, password: 'robin.baker.99' } }), 'password', /your name/);
    // Refusing does not use the link up.
    const set = await portal.call('/auth/set-password', { method: 'POST', body: { token: value, password: 'lantern-gravel-oboe' } });
    assert.equal(set.status, 200, set.text);

    refused(await as(ADMIN, '/auth/change-password', { current_password: 'demo1234', new_password: 'changeme-2026' }), 'new_password');
    assert.equal((await as(ADMIN, '/auth/change-password', { current_password: 'demo1234', new_password: 'lantern-gravel-oboe' })).status, 200);
  });

  test('signing up, and the first administrator made on the server', async () => {
    portal.inDb(`const s = await import('./src/lib/platform-settings.js'); s.setPlatformSetting('signup_reseller_id', '1', 't'); s.setPlatformSetting('signup_enabled', '1', 't'); return 1;`);
    const form = { company: 'Brightside Bakery', name: 'Robin Baker', email: 'robin@brightside.example', phone: '+12165550142' };
    refused(await portal.call('/signup', { method: 'POST', body: { ...form, password: 'password1234' } }));
    refused(await portal.call('/signup', { method: 'POST', body: { ...form, password: 'brightside2026' } }), 'password', /company/);
    refused(await portal.call('/signup', { method: 'POST', body: { ...form, password: 'robin2165550142' } }), 'password', /company|name/);

    const env = { ...process.env, DB_PATH: portal.dbPath };
    delete env.NODE_PATH;
    const run = (password) =>
      spawnSync(process.execPath, [path.join(ROOT, '..', 'scripts', 'create-admin.mjs'), 'casey@platform.example', 'Casey Admin'], {
        env: { ...env, ADMIN_PASSWORD: password },
        encoding: 'utf8',
      });
    const weak = run('password1234');
    assert.equal(weak.status, 1);
    assert.match(weak.stderr, /too easy to guess/);
    const good = run(GOOD);
    assert.equal(good.status, 0, good.stderr);
  });
});
