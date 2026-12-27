import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startServer } from './helpers/server.js';

/**
 * Forwarding settings and phone codes over the API, on the demo seed: a
 * person sets their own line's forwarding and nobody else's, every
 * destination is checked when it is saved, and only an administrator turns
 * the star codes on.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fwdapi-'));
const env = {
  ...process.env,
  DB_PATH: path.join(dir, 'd.db'),
  JWT_SECRET: 'forwarding-api-test-secret-0123456789abcdefghij',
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

describe('forwarding and phone codes over the API', () => {
  let lines;
  before(async () => {
    await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [new URL('../src/db/seed.js', import.meta.url).pathname, '--force'], { env, stdio: 'ignore' });
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`seed exited ${code}`))));
    });
    server = await startServer({ cwd: path.join(import.meta.dirname, '..'), env });
    tokens.admin = (await call('/auth/login', { method: 'POST', body: { email: 'admin@acme.demo.com', password: 'demo1234' } })).body.token;
    tokens.other = (await call('/auth/login', { method: 'POST', body: { email: 'admin@sunrise.demo.com', password: 'demo1234' } })).body.token;
    tokens.user = (await call('/auth/app/login', { method: 'POST', body: { email: 'user@acme.demo.com', password: 'demo1234' } })).body.token;
    lines = (await call('/extensions', { token: tokens.admin })).body.data;
  });
  after(() => server?.stop());

  test('a person sets their own forwarding; it is checked and normalised', async () => {
    const own = lines.find((e) => e.user_id === 2);
    let res = await call(`/extensions/${own.id}`, { token: tokens.user, method: 'PATCH', body: { forward_busy: '(212) 555-0123', followme_to: '1001', followme_seconds: 15 } });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.forward_busy, '+12125550123');
    assert.equal(res.body.data.followme_to, '1001');
    res = await call(`/extensions/${own.id}`, { token: tokens.user, method: 'PATCH', body: { forward_noanswer: '911' } });
    assert.equal(res.status, 422);
    assert.match(res.body.error ?? res.text, /911/);
    res = await call(`/extensions/${own.id}`, { token: tokens.user, method: 'PATCH', body: { simring_to: '+442071234567' } });
    assert.equal(res.status, 422);
    // Clearing is always allowed.
    res = await call(`/extensions/${own.id}`, { token: tokens.user, method: 'PATCH', body: { forward_busy: '', followme_to: '' } });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.forward_busy, '');
  });

  test('an outside number a line starts to ring asks for a key; one it already rang does not begin to', async () => {
    const own = lines.find((e) => e.user_id === 2);
    const patch = async (body, token = tokens.user) => {
      const res = await call(`/extensions/${own.id}`, { token, method: 'PATCH', body });
      assert.equal(res.status, 200, res.text);
      return res.body.data;
    };
    assert.equal((await patch({ followme_to: '1001', forward_noanswer: '+12125550123' })).forward_confirm, 0, 'a colleague, and a number calls are sent on to');
    assert.equal((await patch({ simring_to: '(212) 555-0177' })).forward_confirm, 1);
    // Switched off, it stays off when the number changes or is saved again.
    assert.equal((await patch({ forward_confirm: false })).forward_confirm, 0);
    assert.equal((await patch({ simring_to: '+12125550178', followme_to: '+12125550179' })).forward_confirm, 0);
    assert.equal((await patch({ simring_to: '+12125550178', forward_confirm: true }, tokens.admin)).forward_confirm, 1);
    await patch({ simring_to: '', followme_to: '', forward_noanswer: '' });
    // And said no to from the start is no.
    assert.equal((await patch({ followme_to: '+12125550177', forward_confirm: false })).forward_confirm, 0);
    await patch({ followme_to: '' });
    assert.equal((await call(`/extensions/${own.id}`, { token: tokens.other, method: 'PATCH', body: { forward_confirm: true } })).status, 404);
  });

  test('nobody else\'s line, and never another account\'s', async () => {
    const someoneElse = lines.find((e) => e.user_id && e.user_id !== 2);
    assert.equal((await call(`/extensions/${someoneElse.id}`, { token: tokens.user, method: 'PATCH', body: { forward_busy: '+12125550123' } })).status, 403);
    assert.equal((await call(`/extensions/${someoneElse.id}`, { token: tokens.other, method: 'PATCH', body: { forward_busy: '+12125550123' } })).status, 404);
  });

  test('the phone codes are listed for everybody and switched on only by an administrator', async () => {
    let res = await call('/extensions/feature-codes', { token: tokens.user });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.star_codes_enabled, false);
    assert.ok(res.body.data.codes.some((c) => c.code.startsWith('*72')));
    assert.equal((await call('/extensions/feature-codes', { token: tokens.user, method: 'PUT', body: { star_codes_enabled: true } })).status, 403);
    res = await call('/extensions/feature-codes', { token: tokens.admin, method: 'PUT', body: { star_codes_enabled: 'false' } });
    assert.equal(res.body.data.star_codes_enabled, false);
    res = await call('/extensions/feature-codes', { token: tokens.admin, method: 'PUT', body: { star_codes_enabled: true } });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.star_codes_enabled, true);
    assert.equal((await call('/extensions/feature-codes', { token: tokens.other })).body.data.star_codes_enabled, false);
  });
});
