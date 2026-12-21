import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startServer } from './helpers/server.js';

/**
 * The wallboard, the agent buttons and supervisor monitoring, over the API,
 * on the demo seed.
 *
 * What matters most is who may do what: monitoring is listening to somebody's
 * phone call, so it is an account's own administrators (and people they make
 * supervisors), on that account's calls, while that account has switched it
 * on -- never another account, never the reseller or the platform.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qlive-'));
const env = {
  ...process.env,
  DB_PATH: path.join(dir, 'd.db'),
  JWT_SECRET: 'queue-live-test-secret-0123456789abcdefghijkl',
  MFA_REQUIRED: 'false',
  ASTERISK_DRIVER: 'mock',
  AUTH_RATE_LIMIT: '500',
  API_RATE_LIMIT: '1000',
  AUDIT_LOG_FILE: path.join(dir, 'audit.log'),
  APPLY_SPOOL: '/dev/null/apply',
  NUMBER_SWEEP_MINUTES: '0',
  DEMO_MODE: 'false',
};
delete env.NODE_PATH;

let server;
const tokens = {};

async function call(pathname, { token, method = 'GET', body } = {}) {
  const res = await fetch(server.base + pathname, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, body: json, text };
}

const login = async (email) => {
  const res = await call('/auth/login', { method: 'POST', body: { email, password: 'demo1234' } });
  assert.equal(res.status, 200, `login failed for ${email}: ${res.text}`);
  return res.body.token;
};

describe('wallboard, agent buttons and supervisor monitoring', () => {
  before(async () => {
    await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [new URL('../src/db/seed.js', import.meta.url).pathname, '--force'], { env, stdio: 'ignore' });
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`seed exited ${code}`))));
    });
    server = await startServer({ cwd: path.join(import.meta.dirname, '..'), env });
    tokens.admin = await login('admin@acme.demo.com');
    // The demo's plain user is a phone account, which signs in at the desktop
    // app's door; its token is still a customer_user's.
    const app = await call('/auth/app/login', { method: 'POST', body: { email: 'user@acme.demo.com', password: 'demo1234' } });
    assert.equal(app.status, 200, app.text);
    tokens.user = app.body.token;
    tokens.otherAdmin = await login('admin@sunrise.demo.com');
    tokens.super = await login('super@platform.demo.com');
    tokens.reseller = await login('admin@northwind.demo.com');
  });
  after(() => server?.stop());

  test('the wallboard answers for the account\'s own queue, and not across accounts', async () => {
    const res = await call('/queues/1/live', { token: tokens.admin });
    assert.equal(res.status, 200, res.text);
    const d = res.body.data;
    assert.equal(d.queue.number, '700');
    assert.ok(Array.isArray(d.waiting));
    assert.ok(Array.isArray(d.agents) && d.agents.length > 0);
    for (const k of ['available', 'on_call', 'paused', 'logged_out']) assert.equal(typeof d.counts[k], 'number');
    for (const k of ['offered', 'answered', 'abandoned']) assert.equal(typeof d.today[k], 'number');
    assert.equal(typeof d.longest_wait_seconds, 'number');
    assert.equal((await call('/queues/1/live', { token: tokens.user })).status, 200);
    // A staff login's id is another table's: it is never "you" on a customer's wallboard.
    const staffView = await call('/queues/1/live?tenant_id=1', { token: tokens.super });
    assert.equal(staffView.status, 200, staffView.text);
    assert.ok(staffView.body.data.agents.every((a) => a.mine === false));
    // Sunrise's administrator asking for Acme's queue: no such queue, as far as they can tell.
    assert.equal((await call('/queues/1/live', { token: tokens.otherAdmin })).status, 404);
  });

  test('pausing an agent reaches the switch, and an agent can pause only themselves', async () => {
    const members = (await call('/queues/1', { token: tokens.admin })).body.data.members;
    const own = members.find((m) => m.user_id === 2);
    const someoneElse = members.find((m) => m.user_id && m.user_id !== 2);
    let res = await call(`/queues/1/members/${own.extension_id}/pause`, { token: tokens.user, method: 'PUT', body: { paused: true, state: 'break' } });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.switch_applied, true);
    assert.equal(res.body.data.members.find((m) => m.extension_id === own.extension_id).paused, 1);
    res = await call(`/queues/1/members/${someoneElse.extension_id}/pause`, { token: tokens.user, method: 'PUT', body: { paused: true } });
    assert.equal(res.status, 403);
    res = await call(`/queues/1/members/${own.extension_id}/pause`, { token: tokens.admin, method: 'PUT', body: { paused: false } });
    assert.equal(res.status, 200);
  });

  test('only the account\'s own administrator can switch monitoring on, and only having confirmed notice', async () => {
    assert.equal((await call('/queues/monitoring', { token: tokens.user, method: 'PUT', body: { enabled: true, acknowledge_consent: true } })).status, 403);
    assert.equal((await call('/queues/monitoring?tenant_id=1', { token: tokens.super, method: 'PUT', body: { enabled: true, acknowledge_consent: true, tenant_id: 1 } })).status, 403);
    assert.equal((await call('/queues/monitoring?tenant_id=1', { token: tokens.reseller, method: 'PUT', body: { enabled: true, acknowledge_consent: true, tenant_id: 1 } })).status, 403);
    assert.equal((await call('/queues/monitoring', { token: tokens.admin, method: 'PUT', body: { enabled: true } })).status, 422);

    // Off: nobody can monitor, administrator included.
    assert.equal((await call('/queues/1/monitor', { token: tokens.admin, method: 'POST', body: { extension_id: 2, mode: 'listen' } })).status, 409);

    // The string "false" means false, not "a non-empty string".
    assert.equal((await call('/queues/monitoring', { token: tokens.admin, method: 'PUT', body: { enabled: 'false', acknowledge_consent: 'false' } })).status, 200);
    assert.equal((await call('/queues/monitoring', { token: tokens.admin })).body.data.enabled, false);

    const on = await call('/queues/monitoring', { token: tokens.admin, method: 'PUT', body: { enabled: true, acknowledge_consent: true } });
    assert.equal(on.status, 200, on.text);
    assert.equal(on.body.data.enabled, true);
    assert.ok(on.body.data.advice.warnings.length >= 1);
    // Sunrise's switch is untouched by Acme's choice.
    assert.equal((await call('/queues/monitoring', { token: tokens.otherAdmin })).body.data.enabled, false);
  });

  test('monitoring: the administrator may, a plain user may not until made a supervisor, and nobody across accounts', async () => {
    const ext = (await call('/extensions', { token: tokens.admin })).body.data.find((e) => e.number === '1002');
    let res = await call('/queues/1/monitor', { token: tokens.admin, method: 'POST', body: { extension_id: ext.id, mode: 'whisper' } });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.ringing, '1001');

    assert.equal((await call('/queues/1/monitor', { token: tokens.user, method: 'POST', body: { extension_id: ext.id, mode: 'listen' } })).status, 403);
    // Staff administer the account but are not part of it.
    assert.equal((await call('/queues/1/monitor', { token: tokens.super, method: 'POST', body: { extension_id: ext.id, mode: 'listen' } })).status, 403);
    // Sunrise's administrator cannot reach Acme's queue at all.
    assert.equal((await call('/queues/1/monitor', { token: tokens.otherAdmin, method: 'POST', body: { extension_id: ext.id, mode: 'barge' } })).status, 404);
    // Nor point their own queue at an Acme line.
    assert.equal((await call('/queues/3/monitor', { token: tokens.otherAdmin, method: 'POST', body: { extension_id: ext.id, mode: 'barge' } })).status, 409);

    // Made a supervisor by the account's own administrator -- not by the platform.
    assert.equal((await call('/users/2', { token: tokens.super, method: 'PATCH', body: { can_monitor: true } })).status, 403);
    assert.equal((await call('/users/2', { token: tokens.user, method: 'PATCH', body: { can_monitor: true } })).status, 403);
    const granted = await call('/users/2', { token: tokens.admin, method: 'PATCH', body: { can_monitor: true } });
    assert.equal(granted.status, 200, granted.text);
    assert.equal(granted.body.data.can_monitor, 1);
    res = await call('/queues/1/monitor', { token: tokens.user, method: 'POST', body: { extension_id: ext.id, mode: 'listen' } });
    assert.equal(res.status, 200, res.text);
    // And revoked with the string "false" too.
    const revoked = await call('/users/2', { token: tokens.admin, method: 'PATCH', body: { can_monitor: 'false' } });
    assert.equal(revoked.status, 200, revoked.text);
    assert.equal(revoked.body.data.can_monitor, 0);
    assert.equal((await call('/queues/1/monitor', { token: tokens.user, method: 'POST', body: { extension_id: ext.id, mode: 'listen' } })).status, 403);
  });

  test('every monitoring request is in the activity log', async () => {
    const res = await call('/system/audit?action=queue.monitoring_started', { token: tokens.admin });
    const rows = (res.body?.data ?? []).filter((r) => r.action === 'queue.monitoring_started');
    assert.ok(rows.length >= 2, res.text.slice(0, 500));
    const log = fs.readFileSync(env.AUDIT_LOG_FILE, 'utf8');
    assert.match(log, /queue\.monitoring_started/);
    assert.match(log, /queue\.monitoring_enabled/);
  });
});
