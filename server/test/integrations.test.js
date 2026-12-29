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
    assert.ok(!JSON.stringify(stored).includes(made.key.slice('psk_xxxxxxxx_'.length)));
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
      ['POST', `/devices/${device}/regenerate-secret`],
      ['POST', `/devices/${device}/REGENERATE-SECRET/`],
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

  test('stops when the account starts holding health information', async () => {
    const { key } = await makeKey({});
    assert.equal((await withKey(key, '/cdrs')).status, 200);
    portal.inDb(`db.prepare('UPDATE tenants SET phi_mode = 1 WHERE id = 1').run(); return 1`);
    try {
      assert.equal((await withKey(key, '/cdrs')).status, 401);
    } finally {
      portal.inDb(`db.prepare('UPDATE tenants SET phi_mode = 0 WHERE id = 1').run(); return 1`);
    }
  });

  test('expired keys do not count against the limit, and say they are expired', async () => {
    portal.inDb(`db.prepare("UPDATE api_keys SET expires_at = datetime('now', '-1 day') WHERE tenant_id = 1 AND revoked_at IS NULL").run();
      const ins = db.prepare("INSERT INTO api_keys (tenant_id, user_id, name, prefix, key_hash, expires_at) VALUES (1, (SELECT id FROM users WHERE email = '${ADMIN}'), 'old', ?, 'x', datetime('now', '-1 day'))");
      for (let i = 0; i < 25; i++) ins.run('old' + String(i).padStart(5, '0'));
      return 1`);
    const list = await as(ADMIN, '/integrations');
    assert.ok(list.body.data.keys.filter((k) => !k.revoked_at).every((k) => k.expired));
    await makeKey({ name: 'Still possible' });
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

  test('offered with the first two events; more are ticked, and the words of texts, later', async () => {
    const page = (await as(ADMIN, '/integrations')).body.data;
    assert.deepEqual(page.events.filter((e) => e.usual).map((e) => e.key), ['call.completed', 'voicemail.received']);
    assert.ok(page.events.every((e) => e.label && e.hint));
    assert.equal(page.webhooks.find((w) => w.id === hook.id).include_words, false);
    const put = (body, who = ADMIN) => as(who, `/integrations/webhooks/${hook.id}`, { method: 'PUT', body });
    assert.equal((await put({ events: ['text.everything'] })).status, 422);
    assert.equal((await put({ include_words: true }, 'admin@sunrise.demo.com')).status, 404);
    const more = await put({ events: ['call.completed', 'voicemail.received', 'text.received'], include_words: true });
    assert.deepEqual([more.body.data.events.length, more.body.data.include_words], [3, true], more.text);
    // What is not said stays as it is.
    assert.equal((await put({ enabled: true })).body.data.include_words, true);
    const back = await put({ events: ['call.completed', 'voicemail.received'], include_words: false });
    assert.deepEqual([back.body.data.events, back.body.data.include_words], [['call.completed', 'voicemail.received'], false]);
  });

  test('staff can neither have the words of texts sent, nor move a webhook that carries them', async () => {
    const operator = await portal.login(SUPER);
    const people = [SUPER];
    for (const role of ['reseller_admin', 'reseller_tech']) {
      const email = `${role}@words.demo.com`;
      const res = await portal.call('/staff', { token: operator, method: 'POST', body: { email, name: role, password: 'violet harbour kettle 9', role, reseller_id: 1 } });
      assert.equal(res.status, 201, res.text);
      people.push(email);
    }
    const tokens = await Promise.all(people.map(async (email) => (email === SUPER ? operator : (await portal.call('/auth/login', { method: 'POST', body: { email, password: 'violet harbour kettle 9' } })).body.token)));
    const mine = await as(ADMIN, '/integrations/webhooks', { method: 'POST', body: { url: `${receiverUrl}/ours`, events: ['text.received'], include_words: true } });
    assert.equal(mine.status, 201, mine.text);
    assert.equal((await as(ADMIN, '/integrations')).body.data.can_include_words, true);
    const [{ id }, kept] = [mine.body.data, () => portal.inDb(`return db.prepare('SELECT url, events, secret, include_words FROM webhook_endpoints WHERE id = ${mine.body.data.id}').get()`)];
    const before = kept();
    for (const token of tokens) {
      const ask = (method, p, body) => portal.call(`/integrations${p}?tenantId=1`, { token, method, body });
      assert.equal((await ask('GET', '')).body.data.can_include_words, false);
      const made = await ask('POST', '/webhooks', { url: `${receiverUrl}/staff`, events: ['text.received'], include_words: true });
      assert.equal(made.status, 403, made.text);
      // One without them is still theirs to make, and not to tick later.
      const plain = await ask('POST', '/webhooks', { url: `${receiverUrl}/staff`, events: ['text.received'] });
      assert.equal(plain.status, 201, plain.text);
      assert.equal((await ask('PUT', `/webhooks/${plain.body.data.id}`, { include_words: true })).status, 403);
      assert.equal((await ask('PUT', `/webhooks/${plain.body.data.id}`, { url: `${receiverUrl}/moved` })).status, 200);
      assert.equal((await ask('DELETE', `/webhooks/${plain.body.data.id}`)).status, 200);

      for (const body of [{ url: `${receiverUrl}/staff` }, { events: ['text.received', 'text.sent'] }, { url: `${receiverUrl}/staff`, include_words: true }]) {
        const r = await ask('PUT', `/webhooks/${id}`, body);
        assert.equal(r.status, 403, JSON.stringify(body));
        assert.match(r.body.error, /own administrators/);
      }
      assert.equal((await ask('POST', `/webhooks/${id}/secret`)).status, 403);
      assert.deepEqual(kept(), before);
      for (const enabled of [false, true]) assert.equal((await ask('PUT', `/webhooks/${id}`, { enabled })).status, 200);
    }
    // Taking the words out is theirs, and what waited with words in it goes nowhere.
    portal.inDb(`db.prepare("INSERT INTO webhook_deliveries (endpoint_id, tenant_id, event, event_id, payload, sealed) VALUES (${id}, 1, 'text.received', 'evt_text_9', 'enc:v1:x', 1)").run(); return 1`);
    const out = await portal.call(`/integrations/webhooks/${id}?tenantId=1`, { token: tokens[1], method: 'PUT', body: { include_words: false, url: `${receiverUrl}/staff` } });
    assert.deepEqual([out.status, out.body.data?.include_words], [200, false], out.text);
    assert.deepEqual(portal.inDb(`return db.prepare("SELECT status, payload FROM webhook_deliveries WHERE event_id = 'evt_text_9'").get()`), { status: 'failed', payload: '' });
    assert.equal((await as(ADMIN, `/integrations/webhooks/${id}`, { method: 'DELETE' })).status, 200);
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

  test("a switched-off webhook's backlog holds up nobody else, and a test sends only itself", async () => {
    // Account 2 builds a backlog, then switches its webhook off.
    const theirs = await as('admin@sunrise.demo.com', '/integrations/webhooks', { method: 'POST', body: { url: receiverUrl, events: ['call.completed'] } });
    assert.equal(theirs.status, 201, theirs.text);
    answer = 500;
    portal.inDb(`const ins = db.prepare("INSERT INTO cdrs (tenant_id, uniqueid, calldate, src, dst) VALUES (2, ?, datetime('now'), '1', '2')");
      for (let i = 0; i < 260; i++) ins.run('backlog-' + i); return 1`);
    await tick();
    assert.equal((await as('admin@sunrise.demo.com', `/integrations/webhooks/${theirs.body.data.id}`, { method: 'PUT', body: { enabled: false } })).status, 200);
    assert.equal(portal.inDb(`return db.prepare("SELECT COUNT(*) AS n FROM webhook_deliveries WHERE endpoint_id = ${theirs.body.data.id} AND status = 'pending'").get().n`), 0);
    answer = 200;
    received.length = 0;
    portal.inDb(`db.prepare("UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = datetime('now') WHERE status = 'pending'").run();
      db.prepare("INSERT INTO cdrs (tenant_id, uniqueid, calldate, src, dst) VALUES (1, 'after-backlog', datetime('now'), '1', '2')").run(); return 1`);
    await tick();
    assert.ok(received.some((r) => r.body.includes('after-backlog')), 'account 1 was held up');
    // The test button sends its own row and nothing that is waiting.
    portal.inDb(`db.prepare("UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = datetime('now', '+1 hour') WHERE payload LIKE '%hook-call-2%'").run(); return 1`);
    received.length = 0;
    await as(ADMIN, `/integrations/webhooks/${hook.id}/test`, { method: 'POST' });
    assert.deepEqual(received.map((r) => JSON.parse(r.body).event), ['test']);
  });

  test('a receiver that trickles its answer is cut off at the deadline', async () => {
    const slow = http.createServer((req, res) => {
      req.resume();
      res.socket.write('HTTP/1.1 200 OK\r\n');
      const t = setInterval(() => res.socket.writable && res.socket.write('X-Slow: 1\r\n'), 500);
      res.socket.on('close', () => clearInterval(t));
    });
    await new Promise((r) => slow.listen(0, '127.0.0.1', r));
    try {
      const made = await as(ADMIN, '/integrations/webhooks', { method: 'POST', body: { url: `http://127.0.0.1:${slow.address().port}/`, events: ['call.completed'] } });
      const started = Date.now();
      const t = await as(ADMIN, `/integrations/webhooks/${made.body.data.id}/test`, { method: 'POST' });
      assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started}ms`);
      assert.equal(t.body.data.status, 'failed');
      assert.match(t.body.data.error, /10 seconds/);
      await as(ADMIN, `/integrations/webhooks/${made.body.data.id}`, { method: 'DELETE' });
    } finally {
      slow.close();
    }
  });

  test('only a new voicemail in the inbox is sent', async () => {
    received.length = 0;
    portal.inDb(`const box = db.prepare('SELECT id FROM voicemail_boxes WHERE tenant_id = 1 LIMIT 1').get().id;
      const ins = db.prepare("INSERT INTO voicemail_messages (tenant_id, box_id, folder, caller_id_num, path, received_at, created_at) VALUES (1, ?, ?, ?, ?, ?, datetime('now', '-1 minute'))");
      ins.run(box, 'INBOX', '+15550001111', 'hook/new.wav', new Date().toISOString().slice(0, 19).replace('T', ' '));
      ins.run(box, 'Old', '+15550002222', 'hook/heard.wav', new Date().toISOString().slice(0, 19).replace('T', ' '));
      ins.run(box, 'INBOX', '+15550003333', 'hook/ancient.wav', '2020-01-01 00:00:00');
      return 1`);
    await tick();
    const vms = received.map((r) => JSON.parse(r.body)).filter((b) => b.event === 'voicemail.received');
    assert.deepEqual(vms.map((v) => v.data.from), ['+15550001111']);
  });

  test('addresses that are not public https are refused', async () => {
    const saved = process.env.WEBHOOK_ALLOW_PRIVATE_FOR_TESTS;
    delete process.env.WEBHOOK_ALLOW_PRIVATE_FOR_TESTS;
    try {
      const { urlProblem } = await import('../src/services/webhooks.js');
      const { publicLookup } = await import('../src/lib/public-address.js');
      for (const u of ['https://[::ffff:7f00:1]/', 'https://[::ffff:a9fe:a9fe]/', 'https://[64:ff9b::7f00:1]/', 'https://[2002:7f00:1::]/', 'https://2130706433/', 'https://0x7f.1/', 'http://example.com/x', 'https://127.0.0.1/x', 'https://10.0.0.5/', 'https://[::1]/', 'https://localhost/', 'https://localhost./', 'https://db.internal./', 'https://127.0.0.1./', 'https://a:b@example.com/', 'ftp://example.com', 'not a url']) {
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
