import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * The 933 test, phone by phone.
 *
 * The switch records that a 933 call was made; only the person who listened
 * can say what the carrier's recording read back. These pin who may write
 * that down (an account administrator or staff, never a plain user, and
 * nobody for a phone on another account), what is kept with it (who, when,
 * and the registration it was a test of), and the flags the Emergency page
 * shows: never tested, failed, and registered differently since it passed.
 * And that nothing about registering a phone waits on a test.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let dbPath;
let proc;
let BASE;
const tokens = {};

const api = async (p, { token, method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = {};
  }
  return { status: res.status, body: json, text };
};

const query = (source) =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db } = await import('./src/db/index.js');
         const out = await (async () => { ${source} })();
         console.log(JSON.stringify(out ?? null));`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
      .trim()
      .split('\n')
      .pop(),
  );

const login = async (email) => {
  const res = await api('/auth/login', { method: 'POST', body: { email, password: 'demo1234' } });
  assert.equal(res.status, 200, `${email}: ${res.text}`);
  return res.body.token;
};

let acme;
let phone;
let plainsPhone;
let otherPhone;
let callId;
let otherCallId;

const tests = async (who = 'admin', tenantId = undefined) =>
  api(`/e911/tests${tenantId ? `?tenantId=${tenantId}` : ''}`, { token: tokens[who] });
const stateOf = async (deviceId) => (await tests()).body.data.phones.find((p) => p.device_id === deviceId);

describe('933 tests, phone by phone', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e911-tests-'));
    dbPath = path.join(dir, 'test.db');
    execFileSync(process.execPath, ['src/db/seed.js', '--force'], {
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath },
      stdio: 'pipe',
    });
    // An administrator of another customer, and two 933 calls the switch
    // reported: one from the phone under test, one from a different phone.
    const ids = JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { db } = await import('./src/db/index.js');
           const admin = db.prepare("SELECT * FROM users WHERE email='admin@acme.demo.com'").get();
           const other = db.prepare("SELECT id, reseller_id FROM tenants WHERE id != ? ORDER BY id LIMIT 1").get(admin.tenant_id);
           db.prepare("INSERT INTO users (email, name, password_hash, role, reseller_id, tenant_id) VALUES (?,?,?,?,?,?)")
             .run('admin@other.demo.com', 'Olive Other', admin.password_hash, 'customer_admin', other.reseller_id, other.id);
           const registered = db.prepare(\`SELECT d.id FROM devices d JOIN e911_locations l ON l.device_id = d.id
               WHERE d.tenant_id = ? AND d.user_id IS NULL AND l.provider_endpoint_id != '' ORDER BY d.id\`).all(admin.tenant_id);
           const plain = db.prepare("SELECT d.id FROM devices d JOIN users u ON u.id = d.user_id WHERE u.email='user@acme.demo.com' ORDER BY d.id LIMIT 1").get();
           const otherPhone = db.prepare('SELECT id FROM devices WHERE tenant_id = ? ORDER BY id LIMIT 1').get(other.id);
           const call = db.prepare("INSERT INTO emergency_calls (tenant_id, kind, device_id, device_label, location) VALUES (?,?,?,?,?)");
           const callId = call.run(admin.tenant_id, '933', registered[0].id, 'Phone', '1400 Carnegie Ave').lastInsertRowid;
           const otherCallId = call.run(admin.tenant_id, '933', registered[1].id, 'Other', '1400 Carnegie Ave').lastInsertRowid;
           console.log(JSON.stringify({ acme: admin.tenant_id, phone: registered[0].id, plain: plain.id,
             otherPhone: otherPhone.id, otherTenant: other.id, callId: Number(callId), otherCallId: Number(otherCallId) }));`,
        ],
        { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      )
        .trim()
        .split('\n')
        .pop(),
    );
    ({ acme, phone, callId, otherCallId, otherPhone } = ids);
    plainsPhone = ids.plain;

    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 't'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        MFA_REQUIRED: 'false',
        ASTERISK_DRIVER: 'mock',
        APPLY_SPOOL: '/dev/null/apply',
        NUMBER_SWEEP_MINUTES: '0',
        AUTH_RATE_LIMIT: '500',
      },
    });
    BASE = proc.base;
    tokens.admin = await login('admin@acme.demo.com');
    tokens.other = await login('admin@other.demo.com');
    tokens.super = await login('super@platform.demo.com');
    tokens.reseller = await login('admin@northwind.demo.com');
    tokens.beacon = await login('admin@beacon.demo.com');
    const app = await api('/auth/app/login', { method: 'POST', body: { email: 'user@acme.demo.com', password: 'demo1234' } });
    assert.equal(app.status, 200, app.text);
    tokens.plain = app.body.token;
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('every phone is listed with its last 933 call, and a phone never tested is flagged', async () => {
    const res = await tests();
    assert.equal(res.status, 200, res.text);
    const { phones, never, results } = res.body.data;
    assert.ok(phones.length > 5);
    assert.equal(never, phones.length, 'nothing has been recorded yet');
    assert.deepEqual(Object.keys(results), ['passed', 'wrong_number', 'wrong_address', 'no_routing']);
    const mine = phones.find((p) => p.device_id === phone);
    assert.equal(mine.state, 'never');
    assert.match(mine.reason, /No 933 test has been recorded/);
    assert.equal(mine.last_call.id, callId);
    assert.ok(mine.registered);
    assert.ok(mine.registration.address && mine.registration.callback_number && mine.registration.endpoint_id);
  });

  test('the route does not take the place of a phone’s own', async () => {
    // /e911/tests sits above /e911/:deviceId; a phone is still read by its id.
    const one = await api(`/e911/${phone}`, { token: tokens.admin });
    assert.equal(one.status, 200, one.text);
    assert.equal(one.body.data.device_id, phone);
  });

  test('a plain user can neither read nor record the test record', async () => {
    assert.equal((await tests('plain')).status, 403);
    for (const deviceId of [plainsPhone, phone, otherPhone]) {
      const res = await api(`/e911/${deviceId}/tests`, { token: tokens.plain, method: 'POST', body: { result: 'passed' } });
      assert.equal(res.status, 403, `device ${deviceId}`);
      assert.match(res.body.error, /account administrator/);
    }
    assert.equal(query('return db.prepare("SELECT count(*) AS n FROM e911_tests").get().n;'), 0);
  });

  test('nobody records a result for a phone on an account that is not theirs', async () => {
    for (const who of ['other', 'beacon']) {
      const res = await api(`/e911/${phone}/tests`, { token: tokens[who], method: 'POST', body: { result: 'passed' } });
      assert.equal(res.status, 404, who);
    }
    assert.equal((await api(`/e911/${otherPhone}/tests`, { token: tokens.admin, method: 'POST', body: { result: 'passed' } })).status, 404);
    // A customer asking for another account's list is given their own.
    const theirs = await tests('other', acme);
    assert.equal(theirs.status, 200);
    assert.ok(!theirs.body.data.phones.some((p) => p.device_id === phone));
    assert.equal((await tests('beacon', acme)).status, 404);
  });

  test('a result names what was heard, and a call from another phone is refused', async () => {
    const none = await api(`/e911/${phone}/tests`, { token: tokens.admin, method: 'POST', body: {} });
    assert.equal(none.status, 422);
    assert.match(none.text, /Choose what the 933 recording read back/);
    const wrongCall = await api(`/e911/${phone}/tests`, {
      token: tokens.admin,
      method: 'POST',
      body: { result: 'passed', emergency_call_id: otherCallId },
    });
    assert.equal(wrongCall.status, 422);
    assert.match(wrongCall.body.error, /not a 933 call from this phone/);
  });

  test('an administrator records a pass, with who, when and the registration it tested', async () => {
    const res = await api(`/e911/${phone}/tests`, {
      token: tokens.admin,
      method: 'POST',
      body: { result: 'passed', note: 'Read back the main number and Reception', emergency_call_id: callId },
    });
    assert.equal(res.status, 201, res.text);
    assert.equal(res.body.data.state, 'passed');
    assert.equal(res.body.data.last_result.recorded_by, 'Talia Moreau');
    assert.equal(res.body.data.last_result.note, 'Read back the main number and Reception');

    const row = query(`return db.prepare("SELECT * FROM e911_tests").get();`);
    assert.equal(row.result, 'passed');
    assert.equal(row.emergency_call_id, callId);
    assert.equal(row.recorded_by_email, 'admin@acme.demo.com');
    assert.equal(row.recorded_by_actor, 'user');
    assert.equal(row.recorded_by_role, 'customer_admin');
    assert.ok(row.recorded_at);
    assert.equal(row.address, res.body.data.registration.address);
    assert.equal(row.endpoint_id, res.body.data.registration.endpoint_id);

    const audit = query(`return db.prepare("SELECT detail FROM audit_log WHERE action='e911.test_recorded'").get();`);
    assert.match(audit.detail, /passed/);
  });

  test('a phone registered differently after it passed is flagged', async () => {
    const loc = (await api(`/e911/${phone}`, { token: tokens.admin })).body.data.location;
    // A new address clears the registration...
    const moved = await api(`/e911/${phone}`, {
      token: tokens.admin,
      method: 'PUT',
      body: { street: '1500 Euclid Ave', unit: loc.unit, city: loc.city, state: loc.state, postal_code: loc.postal_code },
    });
    assert.equal(moved.status, 200, moved.text);
    let now = await stateOf(phone);
    assert.equal(now.state, 'changed');
    assert.match(now.reason, /not registered with the carrier now/);
    assert.match(now.reason, /address changed/);

    // ...and registering it again, without a test first, is never refused.
    const reg = await api(`/e911/${phone}/register`, { token: tokens.admin, method: 'POST', body: {} });
    assert.equal(reg.status, 200, reg.text);
    now = await stateOf(phone);
    assert.equal(now.state, 'changed', 'a registration nobody has tested is not the one that passed');
    assert.match(now.reason, /registered with the carrier again/);
    assert.equal(now.last_pass.address.startsWith('1400'), true, 'the pass keeps the address it was a pass of');

    const again = await api(`/e911/${phone}/tests`, { token: tokens.admin, method: 'POST', body: { result: 'passed' } });
    assert.equal(again.status, 201);
    assert.equal(again.body.data.state, 'passed');
  });

  test('a failed test is flagged until a pass, whatever passed before', async () => {
    const res = await api(`/e911/${phone}/tests`, {
      token: tokens.admin,
      method: 'POST',
      body: { result: 'wrong_number', note: 'Read back the fax line' },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.data.state, 'failed');
    assert.match(res.body.data.reason, /read back the wrong number/);
    const listed = (await tests()).body.data;
    assert.equal(listed.failed, 1);
    assert.equal(listed.never, listed.phones.length - 1);
  });

  test('staff record for the accounts they look after', async () => {
    const reseller = await api(`/e911/${phone}/tests`, { token: tokens.reseller, method: 'POST', body: { result: 'no_routing' } });
    assert.equal(reseller.status, 201, reseller.text);
    const sup = await api(`/e911/${phone}/tests`, { token: tokens.super, method: 'POST', body: { result: 'passed' } });
    assert.equal(sup.status, 201, sup.text);
    const rows = query(`return db.prepare("SELECT recorded_by_actor, recorded_by_role FROM e911_tests ORDER BY id DESC LIMIT 2").all();`);
    assert.deepEqual(rows, [
      { recorded_by_actor: 'staff', recorded_by_role: 'super_admin' },
      { recorded_by_actor: 'staff', recorded_by_role: 'reseller_admin' },
    ]);
    assert.equal((await tests('reseller', acme)).status, 200);
  });
});
