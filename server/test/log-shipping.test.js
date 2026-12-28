import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { demoPortal, SUPER, ADMIN } from './helpers/demo.js';

/**
 * The activity log sent to a log system: real TLS on both ways, a receiver
 * that is down, breaks off and answers slowly, and a portal that carries on
 * meanwhile.
 */

let portal;
let dir;
let cert;
let web;
let syslog;
/** What the HTTPS receiver does next, and what it has been given. */
const web_ = { answer: 200, delay: 0, posts: [] };
const syslog_ = { broken: false, messages: [], connections: 0 };

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-ship-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2',
    '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'), '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
  cert = fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8');
  const tlsOptions = { key: fs.readFileSync(path.join(dir, 'key.pem')), cert };
  web = https.createServer(tlsOptions, (req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', async () => {
      const answer = web_.answer;
      await sleep(web_.delay);
      if (answer === 'cut') return req.socket.destroy();
      if (answer === 200) web_.posts.push({ headers: req.headers, body, entries: req.headers['content-type'] === 'application/json' ? JSON.parse(body) : body.trim().split('\n').map((l) => JSON.parse(l)) });
      else if (typeof answer === 'function') return answer(body, res);
      res.writeHead(answer === 200 ? 200 : answer, answer === 302 ? { location: 'https://localhost:1/' } : {}).end('SOMETHING PRIVATE');
    });
  }).listen(0);
  syslog = tls.createServer({ ...tlsOptions, allowHalfOpen: true }, (socket) => {
    syslog_.connections += 1;
    if (syslog_.broken) return socket.destroy();
    const parts = [];
    socket.on('error', () => {});
    socket.on('data', (d) => parts.push(d)).on('end', () => {
      let all = Buffer.concat(parts);
      while (all.length) {
        const space = all.indexOf(0x20);
        const size = Number(all.subarray(0, space));
        syslog_.messages.push(all.subarray(space + 1, space + 1 + size).toString());
        all = all.subarray(space + 1 + size);
      }
      socket.end();
    });
  }).listen(0);
  portal = await demoPortal({ prefix: 'phonesys-ship-db-', env: { LOG_SHIPPING_MS: '200', LOG_SHIPPING_TIMEOUT_MS: '1500', PUBLIC_BASE_URL: 'https://portal.example.com' } });
});
after(() => {
  portal?.stop();
  web?.close();
  syslog?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const call = async (method, at = '', body, who = SUPER) => portal.call(`/platform/log-shipping${at}`, { token: await portal.login(who), method, body });
const settings = (more = {}) => ({ on: true, kind: 'https', url: `https://localhost:${web.address().port}/ingest`, secret: 'Bearer zebra-9', certificate: cert, ...more });
/** A change somebody makes: a maintenance notice, which is recorded with these words in it. */
const change = async (words) => {
  const r = await portal.call('/maintenance', {
    token: await portal.login(SUPER), method: 'POST',
    body: { message: words, starts_at: new Date(Date.now() + 1e6).toISOString(), ends_at: new Date(Date.now() + 9e6).toISOString() },
  });
  assert.equal(r.status, 201, r.text);
};
const received = () => web_.posts.flatMap((p) => p.entries);
const until = async (ok, what, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await ok()) return;
  throw new Error(`never: ${what}`);
};
const has = (words) => received().some((e) => e.detail?.message === words);

test('off until somebody sets it up, and only a platform super administrator can', async () => {
  const now = await call('GET');
  assert.equal(now.body.data.on, false);
  for (const who of [ADMIN, 'admin@beacon.demo.com']) {
    assert.equal((await call('GET', '', undefined, who)).status, 403);
    assert.equal((await call('PUT', '', settings(), who)).status, 403);
    assert.equal((await call('POST', '/test', settings(), who)).status, 403);
  }
  await change('Before it was on');
  await sleep(700);
  assert.equal(web_.posts.length + syslog_.connections, 0);
});

test('what cannot be used is refused, in words, before it is saved', async () => {
  for (const [body, field] of [
    [{ url: 'http://localhost/x' }, 'url'], [{ url: '' }, 'url'], [{ url: 'https://me:pw@localhost/' }, 'url'], [{ certificate: 'hello' }, 'certificate'],
    [{ header: 'Host' }, 'header'], [{ kind: 'syslog', host: 'https://x' }, 'host'], [{ kind: 'syslog', host: 'ok.example', port: 70000 }, 'port'],
    [{ secret: 'a\nb' }, 'secret'],
  ]) {
    const r = await call('PUT', '', settings(body));
    assert.equal(r.status, 422, JSON.stringify(body));
    assert.ok(r.body.details?.[field] ?? r.body.fields?.[field] ?? JSON.stringify(r.body).includes(`"${field}"`), `${field}: ${r.text}`);
  }
  assert.equal((await call('GET')).body.data.on, false);
});

test('a certificate nobody vouches for is refused, and the test says what to do', async () => {
  const r = await call('POST', '/test', settings({ certificate: '' }));
  assert.equal(r.status, 422);
  assert.match(r.body.error, /self-signed\. Paste that certificate/);
  assert.equal((await call('POST', '/test', settings())).status, 200);
  assert.deepEqual(received().map((e) => e.action), ['log_shipping.test']);
  assert.equal((await call('GET')).body.data.on, false, 'a test saves nothing');
});

test('on: from now on, each entry once, with the key in its header and not on the page or in the log', async () => {
  web_.posts = [];
  const saved = await call('PUT', '', settings({ from: 'now' }));
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.body.data.has_secret, true);
  assert.doesNotMatch(saved.text, /zebra/);
  await change('First');
  await until(() => has('First'), 'the first entry');
  assert.ok(!has('Before it was on'));
  assert.equal(web_.posts[0].headers.authorization, 'Bearer zebra-9');
  const e = received().find((x) => x.detail?.message === 'First');
  assert.equal(e.action, 'maintenance.notice_added');
  assert.equal(e.actor_email, SUPER);
  assert.equal(e.server, 'portal.example.com');
  assert.match(e.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  const [row] = portal.inDb("return db.prepare(\"SELECT value FROM platform_settings WHERE key = 'log_shipping_secret'\").all()");
  assert.match(row.value, /^enc:v1:/);
  assert.doesNotMatch(JSON.stringify(portal.inDb("return db.prepare(\"SELECT detail FROM audit_log WHERE action LIKE 'log_shipping%'\").all()")), /zebra/);
});

test('down, cut off or slow: no change waits for it, and nothing is lost or left out of order', async () => {
  web_.answer = 'cut';
  await change('While it breaks off');
  await until(async () => (await call('GET')).body.data.last_error, 'an error');
  web_.answer = 503;
  await change('While it is down');
  web_.answer = 200;
  web_.delay = 1000;
  const started = Date.now();
  await change('While it is slow');
  assert.ok(Date.now() - started < 700, 'the change did not wait');
  assert.ok((await call('GET')).body.data.waiting >= 1);
  await until(() => has('While it is slow'), 'everything');
  web_.delay = 0;
  const words = received().map((e) => e.detail?.message).filter((m) => /^While/.test(m ?? ''));
  assert.deepEqual([...new Set(words)], ['While it breaks off', 'While it is down', 'While it is slow']);
  await until(async () => !(await call('GET')).body.data.last_error, 'the error gone');
});

test('a receiver that takes less at once, and one entry that is too much by itself', async () => {
  portal.inDb(`const add = db.prepare("INSERT INTO audit_log (action, detail) VALUES ('bulk.one', ?)");
    for (let i = 0; i < 40; i++) add.run(JSON.stringify({ n: i }));
    add.run(JSON.stringify({ n: 'huge', text: 'x'.repeat(20000) }));
    add.run(JSON.stringify({ n: 'after' }));`);
  web_.answer = (body, res) => {
    if (body.length > 6000) return res.writeHead(413).end();
    web_.posts.push({ headers: {}, entries: body.trim().split('\n').map((l) => JSON.parse(l)) });
    res.writeHead(204).end();
  };
  await until(() => received().some((e) => e.detail?.n === 'after'), 'the one after the huge one');
  web_.answer = 200;
  const bulk = received().filter((e) => e.action === 'bulk.one');
  assert.deepEqual(bulk.filter((e) => Number.isInteger(e.detail?.n)).map((e) => e.detail.n), [...Array(40).keys()]);
  assert.ok(bulk.some((e) => /cut short/.test(e.detail)));
});

test('a redirect is not followed, and a key is not sent to another address because its box was empty', async () => {
  web_.answer = 302;
  const r = await call('POST', '/test', settings());
  assert.match(r.body.error, /it answered 302/);
  assert.doesNotMatch(r.text, /PRIVATE/);
  web_.answer = 200;
  web_.posts = [];
  assert.equal((await call('POST', '/test', settings({ secret: '' }))).status, 200);
  assert.equal(web_.posts.at(-1).headers.authorization, 'Bearer zebra-9', 'the same machine: the saved one');
  // Another name for the same receiver, which its certificate does not cover: refused before a key could go anywhere.
  const other = await call('PUT', '', settings({ url: `https://127.0.0.1:${web.address().port}/`, secret: '' }));
  assert.equal(other.body.data.has_secret, false);
  await until(async () => /another name/.test((await call('GET')).body.data.last_error), 'the wrong name');
});

test('syslog over TLS: one message for each entry, framed by its length; a broken connection is not taken for a delivery', async () => {
  syslog_.broken = true;
  const saved = await call('PUT', '', { on: true, kind: 'syslog', host: 'localhost', port: syslog.address().port, certificate: cert, from: 'now' });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.body.data.has_secret, false, 'the old key is not kept for it');
  await change('By syslog');
  await until(() => syslog_.connections > 1, 'a try');
  assert.ok((await call('GET')).body.data.waiting >= 1);
  syslog_.broken = false;
  await until(() => syslog_.messages.some((m) => m.includes('By syslog')), 'the message', 25_000);
  const m = syslog_.messages.find((x) => x.includes('By syslog'));
  assert.match(m, /^<110>1 \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ portal\.example\.com phonesystem - audit - \{/);
  assert.equal(JSON.parse(m.slice(m.indexOf('{'))).action, 'maintenance.notice_added');
});

test('switched off it sends nothing, and switched on again it goes on where it stopped', async () => {
  assert.equal((await call('PUT', '', { ...(await call('GET')).body.data, on: false })).body.data.on, false);
  syslog_.messages = [];
  await change('While off');
  await sleep(600);
  assert.equal(syslog_.messages.length, 0);
  await call('PUT', '', { ...(await call('GET')).body.data, on: true, from: 'resume' });
  await until(() => syslog_.messages.some((m) => m.includes('While off')), 'the one from while it was off');
});

test('the operator is told by email once, after an hour', () => {
  const sent = portal.inDb(`
    process.env.ALERT_EMAIL = 'ops@example.com';
    const { setPlatformSetting } = await import('./src/lib/platform-settings.js');
    process.env.MAIL_DRIVER = 'file';
    process.env.MAIL_FROM = 'portal@example.com';
    process.env.MAIL_OUTBOX = ${JSON.stringify(path.join(dir, 'outbox'))};
    const { shipAuditLog } = await import('./src/services/log-shipping.js');
    const real = db.prepare("SELECT key, value FROM platform_settings WHERE key LIKE 'log_shipping%'").all();
    setPlatformSetting('log_shipping', JSON.stringify({ on: true, kind: 'https', url: 'https://localhost:1/', header: '', format: 'json' }));
    setPlatformSetting('log_shipping_position', '0');
    setPlatformSetting('log_shipping_status', JSON.stringify({ failing_since: new Date(Date.now() - 2 * 3600e3).toISOString(), told: false }));
    await shipAuditLog(); await shipAuditLog(); await shipAuditLog();
    for (const r of real) setPlatformSetting(r.key, r.value);
    return (await import('node:fs')).readdirSync(process.env.MAIL_OUTBOX);`);
  assert.equal(sent.length, 1);
  const mail = fs.readFileSync(path.join(dir, 'outbox', sent[0]), 'utf8').replace(/=\r?\n/g, '');
  assert.match(mail, /^To: ops@example\.com/m);
  assert.match(mail, /nothing is listening[\s\S]*Nothing is lost/);
});
