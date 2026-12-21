import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { demoPortal, SUPER, ADMIN } from './helpers/demo.js';

/**
 * API keys and webhooks.
 *
 * What has to hold. Keys: shown once and stored only as a hash; act as the
 * administrator who made them and no more; reach only the areas keys may
 * reach, read-only when made so; stop when revoked, expired, or when their
 * person stops; never reach signing in, credentials, buying numbers or the
 * key screens. Webhooks: secret shown once and stored encrypted; each
 * delivery signed; only the account's own events; no private addresses, no
 * redirects; failures retried.
 */

let portal;
let receiver;
let receiverUrl;
const received = [];
let answer = 200;

before(async () => {
  receiver = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      received.push({ headers: req.headers, body, path: req.url });
      if (answer === 302) {
        res.writeHead(302, { location: 'http://127.0.0.1:1/elsewhere' });
        return res.end();
      }
      res.writeHead(answer);
      res.end('ok');
    });
  });
  await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
  receiverUrl = `http://127.0.0.1:${receiver.address().port}/hook`;
  portal = await demoPortal({ prefix: 'integrations-', env: { WEBHOOK_ALLOW_PRIVATE_FOR_TESTS: '1' } });
});
after(() => {
  portal?.stop();
  receiver?.close();
});

const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });
const withKey = (key, p, opts = {}) => portal.call(p, { ...opts, headers: { authorization: `Bearer ${key}`, ...(opts.headers ?? {}) } });
const makeKey = async (body) => {
  const res = await as(ADMIN, '/integrations/keys', { method: 'POST', body: { name: 'Script', access: 'read', ...body } });
  assert.equal(res.status, 201, res.text);
  return res.body.data;
};

describe('API keys', () => {
  test('shown once, kept only as a hash', async () => {
    const made = await makeKey({ name: 'Reporting' });
    assert.match(made.key, /^psk_[a-z0-9]{8}_[A-Za-z0-9_-]{43}$/);
    assert.equal(made.acts_as, ADMIN);
    const list = await as(ADMIN, '/integrations');
    assert.ok(!list.text.includes(made.key));
    assert.ok(list.body.data.keys.some((k) => k.prefix === made.prefix));
    const stored = portal.inDb(`return db.prepare('SELECT * FROM api_keys WHERE id = ${made.id}').get()`);
    assert.ok(!JSON.stringify(stored).includes(made.key.split('_')[2]));
    assert.equal(stored.key_hash, crypto.createHash('sha256').update(made.key).digest('hex'));
  });

  test('a read-only key reads, and changes nothing', async () => {
    const { key } = await makeKey({});
    const read = await withKey(key, '/extensions');
    assert.equal(read.status, 200, read.text);
    assert.ok(Array.isArray(read.body.data));
    assert.equal((await withKey(key, '/contacts', { method: 'POST', body: { name: 'Nope' } })).status, 403);
  });

  test('a write key changes what keys may change, as its person, and the log says which key', async () => {
    const made = await makeKey({ access: 'write' });
    const res = await withKey(made.key, '/contacts', { method: 'POST', body: { name: 'Made by a key' } });
    assert.ok([200, 201].includes(res.status), res.text);
    const row = portal.inDb(`return db.prepare("SELECT actor_email, detail FROM audit_log WHERE detail LIKE '%Made by a key%' ORDER BY id DESC").get()`);
    assert.equal(row.actor_email, ADMIN);
    assert.ok(row.detail.includes(made.prefix), row.detail);
  });

  test('never reaches signing in, people, credentials, buying numbers or the key screens', async () => {
    const { key } = await makeKey({ access: 'write' });
    const device = portal.inDb(`return db.prepare('SELECT id FROM devices WHERE tenant_id = 1 LIMIT 1').get()?.id`);
    const tries = [
      ['GET', '/auth/me'],
      ['POST', '/auth/password'],
      ['POST', '/users'],
      ['GET', `/devices/${device}/credentials`],
      ['GET', `/devices/${device}/CREDENTIALS`],
      ['GET', `/Devices/${device}/credentials`],
      ['POST', '/dids/order'],
      ['POST', '/dids/carrier/claim'],
      ['GET', '/integrations'],
      ['POST', '/integrations/keys'],
      ['GET', '/billing/invoices'],
      ['GET', '/sso/config'],
      ['GET', '/tenants'],
    ];
    for (const [method, p] of tries) {
      const res = await withKey(key, p, { method, ...(method === 'GET' ? {} : { body: {} }) });
      assert.ok([401, 403, 404].includes(res.status), `${method} ${p}: ${res.status} ${res.text}`);
      assert.notEqual(res.status, 200);
    }
    // But reading the people is fine.
    assert.equal((await withKey(key, '/users')).status, 200);
  });

  test('stops when revoked, expired, tampered with, or when its person stops', async () => {
    const a = await makeKey({});
    assert.equal((await as(ADMIN, `/integrations/keys/${a.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await withKey(a.key, '/extensions')).status, 401);

    const b = await makeKey({});
    portal.inDb(`db.prepare("UPDATE api_keys SET expires_at = datetime('now', '-1 minute') WHERE id = ${b.id}").run(); return 1`);
    assert.equal((await withKey(b.key, '/extensions')).status, 401);

    const c = await makeKey({});
    const forged = c.key.slice(0, 14) + 'A'.repeat(43);
    assert.equal((await withKey(forged, '/extensions')).status, 401);
    assert.equal((await withKey('psk_nope', '/extensions')).status, 401);

    portal.inDb(`db.prepare("UPDATE users SET role = 'customer_user' WHERE email = '${ADMIN}'").run(); return 1`);
    assert.equal((await withKey(c.key, '/extensions')).status, 401);
    portal.inDb(`db.prepare("UPDATE users SET role = 'customer_admin' WHERE email = '${ADMIN}'").run(); return 1`);
    assert.equal((await withKey(c.key, '/extensions')).status, 200);
  });

  test("another account's data is out of reach", async () => {
    const { key } = await makeKey({});
    const res = await withKey(key, '/extensions?tenantId=2');
    const tenants = new Set((res.body?.data ?? []).map((e) => e.tenant_id));
    assert.ok(!tenants.has(2));
  });

  test('staff can see and revoke keys but not make them; health-information accounts get none', async () => {
    const made = await makeKey({ name: 'For staff to revoke' });
    assert.equal((await as(SUPER, '/integrations/keys?tenantId=1', { method: 'POST', body: { name: 'x', access: 'read' } })).status, 403);
    const list = await as(SUPER, '/integrations?tenantId=1');
    assert.ok(list.body.data.keys.some((k) => k.id === made.id));
    assert.equal((await as(SUPER, `/integrations/keys/${made.id}?tenantId=1`, { method: 'DELETE' })).status, 200);
    portal.inDb(`db.prepare('UPDATE tenants SET phi_mode = 1 WHERE id = 1').run(); return 1`);
    try {
      const refused = await as(ADMIN, '/integrations/keys', { method: 'POST', body: { name: 'x', access: 'read' } });
      assert.equal(refused.status, 403);
    } finally {
      portal.inDb(`db.prepare('UPDATE tenants SET phi_mode = 0 WHERE id = 1').run(); return 1`);
    }
  });
});

// ------------------------------------------------------------- webhooks ---

const verify = (secret, req) => {
  const [t, v1] = String(req.headers['x-webhook-signature']).split(',').map((p) => p.split('=')[1]);
  const want = crypto.createHmac('sha256', secret).update(`${t}.${req.body}`).digest('hex');
  return want === v1;
};
/**
 * One run of the sender, in its own process like the portal's. Not inDb:
 * that blocks this process, and the receiver lives here.
 */
async function tick() {
  const env = { ...process.env, DB_PATH: portal.dbPath, WEBHOOK_ALLOW_PRIVATE_FOR_TESTS: '1' };
  delete env.NODE_PATH;
  await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '-e', "const w = await import('./src/services/webhooks.js'); w.collect(); await w.deliver();"],
    { cwd: path.join(import.meta.dirname, '..'), env },
  );
}

describe('webhooks', () => {
  let hook;

  test('set up with a secret shown once and stored encrypted; a test is signed', async () => {
    const res = await as(ADMIN, '/integrations/webhooks', { method: 'POST', body: { url: receiverUrl, events: ['call.completed', 'voicemail.received'] } });
    assert.equal(res.status, 201, res.text);
    hook = res.body.data;
    assert.match(hook.secret, /^whsec_/);
    assert.match(portal.inDb(`return db.prepare('SELECT secret FROM webhook_endpoints WHERE id = ${hook.id}').get().secret`), /^enc:v1:/);
    assert.ok(!(await as(ADMIN, '/integrations')).text.includes(hook.secret));
    received.length = 0;
    const t = await as(ADMIN, `/integrations/webhooks/${hook.id}/test`, { method: 'POST' });
    assert.equal(t.body.data.status, 'delivered', t.text);
    assert.equal(received.length, 1);
    assert.ok(verify(hook.secret, received[0]));
    assert.equal(JSON.parse(received[0].body).event, 'test');
  });

  test("a finished call is sent to its own account's webhook only, signed", async () => {
    received.length = 0;
    await tick(); // settles the cursors
    portal.inDb(`const ins = db.prepare("INSERT INTO cdrs (tenant_id, uniqueid, calldate, src, dst, direction, disposition, duration, billsec) VALUES (?, ?, datetime('now'), '+15551230001', '201', 'inbound', 'ANSWERED', 42, 40)");
      ins.run(1, 'hook-call-1'); ins.run(2, 'hook-call-other'); return 1`);
    await tick();
    const calls = received.map((r) => JSON.parse(r.body)).filter((b) => b.event === 'call.completed');
    assert.equal(calls.length, 1, JSON.stringify(calls));
    assert.equal(calls[0].data.call_id, 'hook-call-1');
    assert.equal(calls[0].account_id, 1);
    assert.equal(calls[0].data.talk_seconds, 40);
    assert.ok(verify(hook.secret, received.find((r) => JSON.parse(r.body).event === 'call.completed')));
    // Sent once.
    await tick();
    assert.equal(received.filter((r) => JSON.parse(r.body).event === 'call.completed').length, 1);
  });

  test('a failure is retried later; a redirect is not followed', async () => {
    answer = 500;
    portal.inDb(`db.prepare("INSERT INTO cdrs (tenant_id, uniqueid, calldate, src, dst) VALUES (1, 'hook-call-2', datetime('now'), '201', '+15551230002')").run(); return 1`);
    await tick();
    const row = portal.inDb(`return db.prepare("SELECT * FROM webhook_deliveries WHERE payload LIKE '%hook-call-2%'").get()`);
    assert.equal(row.status, 'pending');
    assert.equal(row.attempts, 1);
    assert.equal(row.response_code, 500);
    answer = 302;
    const t = await as(ADMIN, `/integrations/webhooks/${hook.id}/test`, { method: 'POST' });
    assert.equal(t.body.data.status, 'failed');
    assert.match(t.body.data.error, /Redirects/);
    answer = 200;
  });

  test('addresses that are not public https are refused', async () => {
    const saved = process.env.WEBHOOK_ALLOW_PRIVATE_FOR_TESTS;
    delete process.env.WEBHOOK_ALLOW_PRIVATE_FOR_TESTS;
    try {
      const { urlProblem } = await import('../src/services/webhooks.js');
      const { publicLookup } = await import('../src/lib/public-address.js');
      for (const u of ['http://example.com/x', 'https://127.0.0.1/x', 'https://10.0.0.5/', 'https://[::1]/', 'https://localhost/', 'https://a:b@example.com/', 'ftp://example.com', 'not a url']) {
        assert.ok(urlProblem(u), u);
      }
      assert.equal(urlProblem('https://hooks.example.com/phone'), '');
      const err = await new Promise((r) => publicLookup('localhost', {}, (e) => r(e)));
      assert.equal(err?.code, 'EPRIVATEADDRESS');
    } finally {
      process.env.WEBHOOK_ALLOW_PRIVATE_FOR_TESTS = saved;
    }
  });

  test('another account cannot see or change it; removing it stops it', async () => {
    assert.equal((await as('admin@sunrise.demo.com', `/integrations/webhooks/${hook.id}`, { method: 'PUT', body: { enabled: false } })).status, 404);
    assert.equal((await as('admin@sunrise.demo.com', `/integrations/webhooks/${hook.id}/deliveries`)).status, 404);
    const deliveries = await as(ADMIN, `/integrations/webhooks/${hook.id}/deliveries`);
    assert.ok(deliveries.body.data.length >= 2);
    assert.ok(!deliveries.text.includes('payload'));
    assert.equal((await as(ADMIN, `/integrations/webhooks/${hook.id}`, { method: 'DELETE' })).status, 200);
    received.length = 0;
    portal.inDb(`db.prepare("INSERT INTO cdrs (tenant_id, uniqueid, calldate, src, dst) VALUES (1, 'hook-call-3', datetime('now'), '201', '202')").run(); return 1`);
    await tick();
    assert.equal(received.length, 0);
  });
});
