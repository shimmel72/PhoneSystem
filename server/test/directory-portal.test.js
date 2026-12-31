import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADMIN, SUPER, USER, demoPortal } from './helpers/demo.js';
import { allMail } from './helpers/mail.js';

/**
 * The staff directory's page in the portal, through the real API, as each
 * role: the account's administrator sets it up and changes it; a plain user,
 * another account and an API key reach nothing; the reseller and the
 * platform read it and may only switch it off; the operator decides which
 * accounts may have one. Stand-ins only: the directory is this test.
 */

const BASE = 'https://portal.example.com';
const RESELLER = 'admin@northwind.demo.com';
const OTHER_RESELLER = 'admin@beacon.demo.com';
const SECOND = 'second.admin@acme.demo.com';
let portal;
let spool;
let mailDir;

before(async () => {
  spool = fs.mkdtempSync(path.join(os.tmpdir(), 'dirportal-vm-'));
  mailDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dirportal-mail-'));
  portal = await demoPortal({ prefix: 'dirportal-', env: { VOICEMAIL_DIR: spool, MAIL_DRIVER: 'file', MAIL_OUTBOX: mailDir, PUBLIC_BASE_URL: BASE, SCIM_RATE_LIMIT: '100000' } });
  // A second administrator, so there is somebody to tell.
  portal.inDb(`db.prepare("INSERT INTO users (tenant_id, reseller_id, email, name, password_hash, role) SELECT 1, 1, '${SECOND}', 'Second Admin', password_hash, 'customer_admin' FROM users WHERE id = 1").run()`);
});
after(() => {
  portal?.stop();
  for (const dir of [spool, mailDir]) fs.rmSync(dir, { recursive: true, force: true });
});

const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });
const scim = (token, p, { method = 'GET', body } = {}) =>
  fetch(`${portal.origin}/scim/v2${p}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/scim+json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const told = (subject) => allMail(mailDir).filter((m) => subject.test(m.subject));
/** Notices are sent just after the answer: wait for them. */
async function waitFor(subject, n = 1) {
  for (let i = 0; i < 50 && told(subject).length < n; i++) await new Promise((r) => setTimeout(r, 100));
  return told(subject);
}

describe('who reaches the page', () => {
  test('nothing is set up anywhere until somebody does it', async () => {
    const res = await as(ADMIN, '/staff-directory');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.enabled, false);
    assert.equal(res.body.data.set_up, false);
    assert.equal(res.body.data.available, true);
    assert.equal(res.body.data.scim_url, `${BASE}/scim/v2`);
    assert.equal(res.body.data.can_change, true);
    assert.deepEqual(res.body.data.tokens, []);
    assert.equal(portal.inDb('return db.prepare("SELECT count(*) n FROM scim_settings").get().n'), 0);
  });

  test('a plain user, an API key and another reseller get nothing', async () => {
    for (const [method, p] of [['GET', '/staff-directory'], ['PUT', '/staff-directory'], ['POST', '/staff-directory/tokens'], ['GET', '/staff-directory/waiting'], ['DELETE', '/staff-directory']]) {
      const res = await as(USER, p, { method, body: method === 'GET' || method === 'DELETE' ? undefined : { enabled: true, name: 'x' } });
      assert.equal(res.status, 403, `${method} ${p}`);
    }
    const key = await as(ADMIN, '/integrations/keys', { method: 'POST', body: { name: 'Script', access: 'write' } });
    assert.equal(key.status, 201, key.text);
    for (const [method, p] of [['GET', '/staff-directory'], ['POST', '/staff-directory/tokens'], ['DELETE', '/staff-directory']]) {
      const res = await portal.call(p, { method, body: method === 'POST' ? { name: 'x' } : undefined, headers: { authorization: `Bearer ${key.body.data.key}` } });
      assert.ok([401, 403].includes(res.status), `${method} ${p}: ${res.status}`);
    }
    const other = await as(OTHER_RESELLER, '/staff-directory?tenantId=1');
    assert.ok([403, 404].includes(other.status), other.text);
  });

  test('the reseller and the operator read it, and may not change it', async () => {
    for (const who of [RESELLER, SUPER]) {
      const read = await as(who, '/staff-directory?tenantId=1');
      assert.equal(read.status, 200, read.text);
      assert.equal(read.body.data.can_change, false);
      for (const [method, p, body] of [
        ['PUT', '/staff-directory?tenantId=1', { enabled: true }],
        ['POST', '/staff-directory/tokens?tenantId=1', { name: 'Mine' }],
        ['POST', '/staff-directory/waiting/1?tenantId=1', { answer: 'leave' }],
        ['POST', '/staff-directory/people/1/unmanage?tenantId=1'],
      ]) {
        const res = await as(who, p, { method, body });
        assert.equal(res.status, 403, `${who} ${method} ${p}: ${res.text}`);
      }
    }
  });
});

describe('set up by the account’s administrator', () => {
  let token;

  test('switched on: the other administrator is told who did it', async () => {
    const res = await as(ADMIN, '/staff-directory', { method: 'PUT', body: { enabled: true } });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.enabled, true);
    assert.equal(res.body.data.auto_service, false, 'phone service is not given unless chosen');
    const mail = await waitFor(/staff directory was connected/);
    assert.deepEqual(mail.map((m) => m.headers.to), [SECOND]);
    assert.match(mail[0].text, /Changed by:\s+.*admin@acme\.demo\.com.*an administrator of this account/);
    // The people already there are listed, so Entra matches them.
    assert.ok(portal.inDb("return db.prepare(\"SELECT count(*) n FROM scim_people WHERE tenant_id = 1 AND state = 'listed'\").get().n") >= 7);
  });

  test('a token is shown once, works on its own account, and stops when revoked', async () => {
    const made = await as(ADMIN, '/staff-directory/tokens', { method: 'POST', body: { name: 'Entra ID' } });
    assert.equal(made.status, 201, made.text);
    token = made.body.data.token;
    assert.match(token, /^scim_[a-z0-9]{8}_[A-Za-z0-9_-]{43}$/);
    const page = await as(ADMIN, '/staff-directory');
    assert.ok(!page.text.includes(token));
    assert.equal(page.body.data.tokens[0].prefix, made.body.data.prefix);
    assert.ok(!JSON.stringify(portal.inDb('return db.prepare("SELECT * FROM scim_tokens").all()')).includes(token.slice(14)));
    assert.ok(!JSON.stringify(portal.inDb('return db.prepare("SELECT * FROM audit_log").all()')).includes(token.slice(14)));
    assert.ok((await waitFor(/staff directory for your account was changed/)).some((m) => /Entra ID/.test(m.text) && !m.text.includes(token.slice(14))));
    assert.equal((await scim(token, '/Users?count=1')).status, 200);
    const spare = await as(ADMIN, '/staff-directory/tokens', { method: 'POST', body: { name: 'Spare' } });
    const gone = await as(ADMIN, `/staff-directory/tokens/${spare.body.data.id}`, { method: 'DELETE' });
    assert.equal(gone.status, 200);
    assert.equal((await scim(spare.body.data.token, '/Users?count=1')).status, 401);
    assert.equal((await scim(token, '/Users?count=1')).status, 200);
  });

  test('another account’s token id cannot be revoked from here', async () => {
    const theirs = portal.inDb(`const d = await import('./src/services/directory.js'); return d.createToken({ tenantId: 2, name: 'Theirs', by: 'test' }).id`);
    const res = await as(ADMIN, `/staff-directory/tokens/${theirs}`, { method: 'DELETE' });
    assert.equal(res.status, 404);
    assert.equal(portal.inDb(`return db.prepare('SELECT revoked_at FROM scim_tokens WHERE id = ${theirs}').get().revoked_at`), null);
  });

  test('phone service for the people it adds is asked for with the most it can cost, and agreed to', async () => {
    const want = { enabled: true, auto_service: true, service_plan_id: 2, service_max_seats: 3, ext_from: '3000', ext_to: '3009' };
    const asked = await as(ADMIN, '/staff-directory', { method: 'PUT', body: want });
    assert.equal(asked.status, 422);
    assert.match(asked.body.error, /\$29\.95 a month .* at most \$89\.85 a month more/);
    assert.ok(asked.body.details.accept_charges);
    assert.equal(portal.inDb('return db.prepare("SELECT auto_service FROM scim_settings WHERE tenant_id = 1").get().auto_service'), 0);
    const ok = await as(ADMIN, '/staff-directory', { method: 'PUT', body: { ...want, accept_charges: true } });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.body.data.service_price_cents, 2995);
    assert.equal(ok.body.data.service_allowed_by, ADMIN);
    // Fewer seats is not asked again; more is.
    assert.equal((await as(ADMIN, '/staff-directory', { method: 'PUT', body: { ...want, service_max_seats: 2 } })).status, 200);
    assert.equal((await as(ADMIN, '/staff-directory', { method: 'PUT', body: { ...want, service_max_seats: 4 } })).status, 422);
    // The plans offered are the account's reseller's and the platform's, never another reseller's.
    const plans = (await as(ADMIN, '/staff-directory')).body.data.plans;
    const theirs = portal.inDb('return db.prepare("SELECT id FROM plans WHERE reseller_id IS NOT NULL AND reseller_id != 1").all().map((p) => p.id)');
    assert.ok(plans.length && plans.every((p) => !theirs.includes(p.id)));
  });

  test('nonsense settings are refused field by field, and only an administrator of the account may be kept', async () => {
    const bad = await as(ADMIN, '/staff-directory', { method: 'PUT', body: { enabled: true, auto_service: true, service_plan_id: 2, service_max_seats: 2, ext_from: '3000', ext_to: '30' } });
    assert.equal(bad.status, 422);
    assert.ok(bad.body.details.ext_to);
    const notAdmin = await as(ADMIN, '/staff-directory', { method: 'PUT', body: { enabled: true, protected_user_id: 2 } });
    assert.equal(notAdmin.status, 422);
    const elsewhere = await as(ADMIN, '/staff-directory', { method: 'PUT', body: { enabled: true, protected_user_id: 8 } });
    assert.equal(elsewhere.status, 422);
    const kept = await as(ADMIN, '/staff-directory', { method: 'PUT', body: { enabled: true, protected_user_id: 1 } });
    assert.equal(kept.status, 200, kept.text);
    assert.equal(kept.body.data.protected_user_id, 1);
  });

  test('a group makes supervisors only with the password typed again, and never an administrator', async () => {
    const g = await scim(token, '/Groups', { method: 'POST', body: { displayName: 'Supervisors' } });
    assert.equal(g.status, 201);
    const maya = (await scim(token, `/Users?filter=${encodeURIComponent('userName eq "maya.brennan.1004@acme.example"')}`)).body.Resources[0];
    await scim(token, `/Groups/${g.body.id}`, { method: 'PATCH', body: { Operations: [{ op: 'add', path: 'members', value: [{ value: maya.id }] }] } });
    const groups = await as(ADMIN, '/staff-directory/groups');
    const row = groups.body.data.find((x) => x.display_name === 'Supervisors');
    assert.equal(row.members, 1);
    const without = await as(ADMIN, `/staff-directory/groups/${row.id}`, { method: 'PUT', body: { gives_monitor: true } });
    assert.equal(without.status, 422);
    const wrong = await as(ADMIN, `/staff-directory/groups/${row.id}`, { method: 'PUT', body: { gives_monitor: true, password: 'nope' } });
    assert.equal(wrong.status, 422);
    assert.equal(portal.inDb('return db.prepare("SELECT can_monitor FROM users WHERE id = 3").get().can_monitor'), 0);
    const right = await as(ADMIN, `/staff-directory/groups/${row.id}`, { method: 'PUT', body: { gives_monitor: true, password: 'demo1234' } });
    assert.equal(right.status, 200, right.text);
    assert.equal(portal.inDb('return db.prepare("SELECT can_monitor, role FROM users WHERE id = 3").get()').can_monitor, 1);
    assert.equal(portal.inDb('return db.prepare("SELECT role FROM users WHERE id = 3").get().role'), 'customer_user');
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(told(/staff directory for your account was changed/).some((m) => /Supervisors: now makes its members supervisors/.test(m.text)));
    // Turning it off again needs no password, and takes away what it gave.
    await as(ADMIN, `/staff-directory/groups/${row.id}`, { method: 'PUT', body: { gives_monitor: false } });
    assert.equal(portal.inDb('return db.prepare("SELECT can_monitor FROM users WHERE id = 3").get().can_monitor'), 0);
    assert.equal((await as(ADMIN, '/staff-directory/groups/99999', { method: 'PUT', body: { gives_service: true } })).status, 404);
  });

  test('the waiting list: who waits and why, and the administrator’s answers', async () => {
    // No spare number on the account: a new person waits for one.
    const made = await scim(token, '/Users', { method: 'POST', body: { userName: 'waits@acme.example', active: true, emails: [{ value: 'waits@acme.example', type: 'work' }] } });
    assert.equal(made.status, 201);
    const list = await as(ADMIN, '/staff-directory/waiting');
    assert.equal(list.status, 200);
    const w = list.body.data.find((x) => x.email === 'waits@acme.example');
    assert.equal(w.reason, 'no_number');
    assert.match(w.sentence, /number/i);
    const notThat = await as(ADMIN, `/staff-directory/waiting/${w.id}`, { method: 'POST', body: { answer: 'keep_on' } });
    assert.equal(notThat.status, 422);
    const noNumber = await as(ADMIN, `/staff-directory/waiting/${w.id}`, { method: 'POST', body: { answer: 'give_service' } });
    assert.equal(noNumber.status, 422);
    assert.match(noNumber.body.error, /spare phone number/);
    const leave = await as(ADMIN, `/staff-directory/waiting/${w.id}`, { method: 'POST', body: { answer: 'leave' } });
    assert.equal(leave.status, 200, leave.text);
    assert.ok(!leave.body.data.some((x) => x.email === 'waits@acme.example'));
    // Somebody else's waiting person is not found from here.
    const theirs = portal.inDb("db.prepare(\"INSERT INTO scim_people (tenant_id, public_id, user_name, state, pending) VALUES (2, 'x-1', 'x@sunrise.example', 'managed', 'back')\").run(); return db.prepare(\"SELECT id FROM scim_people WHERE public_id = 'x-1'\").get().id");
    assert.equal((await as(ADMIN, `/staff-directory/waiting/${theirs}`, { method: 'POST', body: { answer: 'leave' } })).status, 404);
  });

  test('the log lists what the directory asked, and the Users page mark lists who it manages', async () => {
    const log = await as(ADMIN, '/staff-directory/log');
    assert.equal(log.status, 200);
    assert.ok(log.body.data.some((l) => l.method === 'POST' && l.target === '/Users' && l.status === 201));
    const people = await as(ADMIN, '/staff-directory/people');
    const waits = portal.inDb("return db.prepare(\"SELECT id FROM users WHERE email = 'waits@acme.example'\").get().id");
    assert.ok(people.body.data.some((p) => p.user_id === waits && p.state === 'managed'));
    const un = await as(ADMIN, `/staff-directory/people/${waits}/unmanage`, { method: 'POST' });
    assert.equal(un.status, 200, un.text);
    assert.ok(!un.body.data.some((p) => p.user_id === waits));
    assert.equal(portal.inDb(`return db.prepare("SELECT status FROM users WHERE id = ${waits}").get().status`), 'active');
    assert.equal((await as(ADMIN, '/staff-directory/people/99999/unmanage', { method: 'POST' })).status, 404);
  });

  test('switched off by the reseller: tokens stop, nobody is switched off, and every administrator is told', async () => {
    const before = allMail(mailDir).length;
    const active = portal.inDb("return db.prepare(\"SELECT count(*) n FROM users WHERE tenant_id = 1 AND status = 'active'\").get().n");
    const res = await as(RESELLER, '/staff-directory?tenantId=1', { method: 'DELETE' });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.enabled, false);
    assert.equal((await scim(token, '/Users?count=1')).status, 401);
    assert.equal(portal.inDb("return db.prepare(\"SELECT count(*) n FROM users WHERE tenant_id = 1 AND status = 'active'\").get().n"), active);
    await waitFor(/directory for your account was switched off/, 2);
    const mail = allMail(mailDir).slice(before).filter((m) => /switched off/.test(m.subject));
    assert.deepEqual(mail.map((m) => m.headers.to).sort(), [ADMIN, SECOND].sort());
    assert.match(mail[0].text, /an administrator at your provider/);
  });

  test('switched on again by the administrator, the same token works', async () => {
    const res = await as(ADMIN, '/staff-directory', { method: 'PUT', body: { enabled: true } });
    assert.equal(res.status, 200, res.text);
    assert.equal((await scim(token, '/Users?count=1')).status, 200);
  });
});

describe('the operator decides which accounts may have one', () => {
  test('only the operator reads and changes it', async () => {
    assert.equal((await as(RESELLER, '/platform/directory')).status, 403);
    assert.equal((await as(ADMIN, '/platform/directory')).status, 403);
    const res = await as(SUPER, '/platform/directory');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.access, 'all');
    assert.equal(res.body.data.in_use, 1);
  });

  test('chosen accounts only: an account not chosen cannot switch it on, and one in use stops without anybody switched off', async () => {
    const changed = await as(SUPER, '/platform/directory', { method: 'PUT', body: { access: 'chosen' } });
    assert.equal(changed.status, 200, changed.text);
    const page = await as(ADMIN, '/staff-directory');
    assert.equal(page.body.data.available, false);
    const token = portal.inDb(`const d = await import('./src/services/directory.js'); return d.createToken({ tenantId: 1, name: 'Check', by: 'test' }).token`);
    assert.equal((await scim(token, '/Users?count=1')).status, 401);
    const admin2 = await portal.login('admin@sunrise.demo.com');
    const refused = await portal.call('/staff-directory', { method: 'PUT', token: admin2, body: { enabled: true } });
    assert.equal(refused.status, 403);
    assert.match(refused.body.error, /not made the staff directory available/);
    const allow = await as(SUPER, '/platform/directory', { method: 'PUT', body: { allowed: [{ tenant_id: 1, allowed: true }, { tenant_id: 2, allowed: true }] } });
    assert.equal(allow.status, 200);
    assert.equal((await scim(token, '/Users?count=1')).status, 200);
    assert.equal((await portal.call('/staff-directory', { method: 'PUT', token: admin2, body: { enabled: true } })).status, 200);
    await as(SUPER, '/platform/directory', { method: 'PUT', body: { access: 'all' } });
  });

  // The same setting covers SAML sign-in (routes/sso.js): an account that
  // signs in with SAML and has no directory is listed and counted too, and
  // whoever loses either is told.
  test('closing it lists, counts and tells the accounts that sign in with SAML as well, and nobody else', async () => {
    portal.inDb("db.prepare(\"INSERT OR REPLACE INTO tenant_sso (tenant_id, provider, enabled, domains) VALUES (3, 'saml', 1, 'vertex.example')\").run()");
    const adminsOf = (t) => portal.inDb(`return db.prepare("SELECT email FROM users WHERE tenant_id = ${t} AND role = 'customer_admin' AND status = 'active'").all().map((r) => r.email)`).sort();
    const shown = await as(SUPER, '/platform/directory');
    const vertex = shown.body.data.accounts.find((a) => a.id === 3);
    assert.ok(vertex, 'an account that signs in with SAML is not listed to be ticked');
    assert.equal(vertex.saml, true);
    assert.equal(vertex.enabled, false);
    assert.equal(shown.body.data.saml_in_use, 1);
    const subject = /stopped the staff directory or SAML sign-in/;
    const before = told(subject).length;
    // 1 and 2 are ticked, so only 3 loses anything.
    const closed = await as(SUPER, '/platform/directory', { method: 'PUT', body: { access: 'chosen' } });
    assert.equal(closed.status, 200, closed.text);
    const first = (await waitFor(subject, before + 1)).slice(before);
    assert.deepEqual(first.map((m) => m.headers.to).sort(), adminsOf(3));
    assert.match(first[0].text, /SAML sign-in:\s+No longer offered/);
    assert.doesNotMatch(first[0].text, /Staff directory:/);
    // The operator closed it: nobody at the account asked for it.
    assert.doesNotMatch(first[0].text, /If you asked for this/);
    assert.doesNotMatch(first[0].html, /If you asked for this/);
    assert.match(first[0].text, /not something an administrator can switch on again/);
    // Unticking an account whose directory is on tells that account.
    const untick = await as(SUPER, '/platform/directory', { method: 'PUT', body: { allowed: [{ tenant_id: 2, allowed: false }] } });
    assert.equal(untick.status, 200, untick.text);
    const second = (await waitFor(subject, before + first.length + 1)).slice(before + first.length);
    assert.deepEqual(second.map((m) => m.headers.to).sort(), adminsOf(2));
    assert.match(second[0].text, /Staff directory:\s+Its tokens no longer work/);
    // Opening it again, or changing nothing, tells nobody.
    await as(SUPER, '/platform/directory', { method: 'PUT', body: { access: 'all', allowed: [{ tenant_id: 2, allowed: true }] } });
    await as(SUPER, '/platform/directory', { method: 'PUT', body: { access: 'all' } });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(told(subject).length, before + first.length + second.length);
    portal.inDb('db.prepare("DELETE FROM tenant_sso WHERE tenant_id = 3").run()');
  });
});
