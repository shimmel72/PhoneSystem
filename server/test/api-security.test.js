import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import jwt from 'jsonwebtoken';

/**
 * The API's outside edge, and the audit log that records what happens inside.
 *
 * Against a real server on the demo seed: which routes answer without a
 * session (a reviewed list, so a new one cannot appear unnoticed), what a
 * forged or wrong-algorithm token gets, what the health check tells the
 * internet, the per-address ceiling, and that every change lands in the
 * audit log -- in the table and in the file -- where only administrators can
 * read it.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apisec-'));
const PORT = 4600 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}/api`;
const SECRET = 'api-security-test-secret-0123456789abcdef';
const env = {
  ...process.env,
  DB_PATH: path.join(dir, 'd.db'),
  PORT: String(PORT),
  JWT_SECRET: SECRET,
  MFA_REQUIRED: 'false',
  ASTERISK_DRIVER: 'mock',
  AUTH_RATE_LIMIT: '500',
  API_RATE_LIMIT: '60',
  AUDIT_LOG_FILE: path.join(dir, 'audit.log'),
  APPLY_SPOOL: '/dev/null/apply',
  // Not the switch's real list for its SIP jail: nowhere at all.
  KNOWN_ADDRESSES_FILE: '/dev/null/known-addresses',
  NUMBER_SWEEP_MINUTES: '0',
};
delete env.NODE_PATH;
process.env.DB_PATH = env.DB_PATH;
process.env.JWT_SECRET = SECRET;
process.env.AUDIT_LOG_FILE = env.AUDIT_LOG_FILE;

let server;
const tokens = {};

async function call(pathname, { token, method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, body: json, text, headers: res.headers };
}

const login = async (email) => {
  const res = await call('/auth/login', { method: 'POST', body: { email, password: 'demo1234' } });
  assert.equal(res.status, 200, `login failed for ${email}: ${res.text}`);
  return res.body.token;
};

before(async () => {
  await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [new URL('../src/db/seed.js', import.meta.url).pathname, '--force'], { env, stdio: 'ignore' });
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`seed exited ${code}`))));
  });
  const output = [];
  server = spawn(process.execPath, [new URL('../src/index.js', import.meta.url).pathname], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [server.stdout, server.stderr]) s.on('data', (c) => output.length < 200 && output.push(String(c)));
  const started = Date.now();
  for (;;) {
    try {
      if ((await fetch(`${BASE}/health`)).ok) break;
    } catch {}
    if (Date.now() - started > 30_000) throw new Error(`server did not start:\n${output.join('').slice(-3000)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  tokens.super = await login('super@platform.demo.com');
  tokens.admin = await login('admin@acme.demo.com');
  // The demo's plain user is a phone account, which signs in at the desktop
  // app's door; its token is still a customer_user's.
  const app = await call('/auth/app/login', { method: 'POST', body: { email: 'user@acme.demo.com', password: 'demo1234' } });
  assert.equal(app.status, 200, app.text);
  tokens.user = app.body.token;
});

after(() => {
  server?.kill();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('what answers without a session', () => {
  /**
   * Every route a stranger can reach, and what stands in for a session on
   * it. Anything not here falls through to the signed-in gate. A route added
   * to one of the public routers fails this until somebody has looked at it
   * and added it here, with its reason.
   */
  const REVIEWED = {
    'POST /api/auth/login': 'sign-in, throttled per address and per account',
    'POST /api/auth/app/login': 'desktop app sign-in, same limits',
    'POST /api/auth/mobile/login': 'mobile app sign-in, same limits',
    'GET /api/auth/set-password/:token': 'welcome link: the random token is the credential',
    'POST /api/auth/set-password': 'welcome link: the random token is the credential',
    'GET /api/auth/demo-accounts': 'demo mode only; empty otherwise',
    'POST /api/auth/forgot-password': 'emails a reset link to the address typed; the same answer whoever it is, limited per address and per sender',
    'GET /api/recordings/:id/audio': 'short-lived single-recording token in the query',
    'GET /api/voicemail/:id/audio': 'short-lived single-message token in the query',
    'GET /api/voicemail/boxes/:id/greetings/:kind/audio': 'short-lived token in the query',
    'GET /api/resources/fax-messages/:id/document': 'short-lived token in the query',
    'GET /api/quotes/public/:token': "a prospect's quote link: the random token is the credential",
    'POST /api/quotes/public/:token/answer': "a prospect's quote link: the random token is the credential",
    'POST /api/mobile/wake-receipt': "a handset's wake receipt, authenticated by the wake's own id",
    'POST /api/webhooks/telnyx': "the carrier's signature on the exact bytes",
    'POST /api/webhooks/payments': "the card processor's signature on the exact bytes; 404 when no processor is connected, which is how the portal ships",
    'POST /api/mail-webhooks/amazon': "the signature of Amazon's notification service, from the one topic the operator typed in; refused while there is none",
    'POST /api/mail-webhooks/telnyx': "the carrier's signature on the exact bytes",
    'GET /prov/_check': "echoes the caller's own request headers, for setting up a proxy",
    'GET /prov/:token/:file': 'phone provisioning: token, an owned MAC and a time window',
    'GET /prov/:token/:mac/:key/phonebook.xml': "the company directory for one desk phone: the account's token, a MAC it owns and that phone's own key; names and extension numbers, and 404 until the account turns it on",
    'POST /prov/:token/:mac/:key/phonebook.xml': 'the same, asked for the way a Snom asks; changes nothing',
    'GET /prov/app/:code': 'a softphone being set up: 192 random bits good for one use within ten minutes, over https, to the one program it is for',
    'GET /api/brand/': "the sign-in page's name, colour and picture addresses; nothing about any account",
    'GET /api/brand/favicon': 'the tab icon the operator uploaded; a picture only',
    'GET /api/brand/icon.svg': "the first letter of the name above, drawn as a picture",
    'GET /api/brand/reseller-logo/:id': "a reseller's uploaded logo, shown on their sign-in page; a picture only",
    'GET /api/signup/': 'whether self-service sign-up is open; nothing else',
    'GET /api/status/': 'the public status page: 404 until the operator turns it on; three components and uptime, nothing about how the server is built',
    'GET /api/sso/start': "whether an email domain signs in through its account's own identity provider, and where to; nothing about any person",
    'GET /api/sso/callback': "the identity provider's answer: a one-use state made by /start, then a signed token checked against the provider's keys",
    'POST /api/sso/exchange': 'the one-time code the callback gave the browser, good for a minute',
    'POST /api/sso/app-password': 'the one-time code a first sign-in gave the browser that started it, good for a minute; a set-password link only for a login made at that sign-in with no password yet',
    'POST /api/sso/saml/:publicId/acs': "the identity provider's SAML answer: a one-use RelayState made by /start, then an assertion signed by a certificate the account gave, checked by saml.test.js",
    'GET /api/sso/saml/:publicId/metadata': "this portal's own SAML addresses for one account's set-up, which the account gives its identity provider anyway; 404 for any other id",
    'POST /api/signup/confirm': 'the link from the sign-up email: the random token is the credential',
    'POST /api/signup/': 'self-service sign-up: 404 unless the operator opened it, limited per address, and the account it makes cannot call out until staff verify it',
  };

  test('every open route is on the reviewed list, and nothing else is open', async () => {
    const { authenticate } = await import('../src/middleware/auth.js');
    const routers = {
      '/api/auth': (await import('../src/routes/auth.js')).router,
      '/api/recordings': (await import('../src/routes/recordings.js')).audioRouter,
      '/api/voicemail': (await import('../src/routes/voicemail.js')).audioRouter,
      '/api/resources': (await import('../src/routes/resources.js')).documentRouter,
      '/api/quotes': (await import('../src/routes/quotes.js')).publicRouter,
      '/api/mobile': (await import('../src/routes/wake-receipt.js')).router,
      '/api/webhooks': (await import('../src/routes/webhooks.js')).router,
      '/api/mail-webhooks': (await import('../src/routes/mail-webhooks.js')).router,
      '/prov': (await import('../src/routes/provisioning-public.js')).router,
      '/api/brand': (await import('../src/routes/brand.js')).publicRouter,
      '/api/signup': (await import('../src/routes/signup.js')).router,
      '/api/status': (await import('../src/routes/support.js')).publicRouter,
      '/api/sso': (await import('../src/routes/sso.js')).router,
    };
    const open = [];
    for (const [prefix, router] of Object.entries(routers)) {
      let gated = false;
      for (const layer of router.stack) {
        if (!layer.route) {
          if (layer.handle === authenticate) gated = true;
          continue;
        }
        if (gated || layer.route.stack.some((l) => l.handle === authenticate)) continue;
        for (const m of Object.keys(layer.route.methods)) open.push(`${m.toUpperCase()} ${prefix}${layer.route.path}`);
      }
    }
    const unreviewed = open.filter((r) => !REVIEWED[r]);
    assert.deepEqual(unreviewed, [], `open without a session and not reviewed: ${unreviewed.join(', ')}`);
    const gone = Object.keys(REVIEWED).filter((r) => !open.includes(r));
    assert.deepEqual(gone, [], `reviewed but no longer open (take them off the list): ${gone.join(', ')}`);
  });

  test('every other path asks for a session', async () => {
    for (const [method, p] of [
      ['GET', '/users'], ['GET', '/tenants'], ['GET', '/devices'], ['GET', '/cdrs'], ['GET', '/system/audit'],
      ['POST', '/routing/ai-receptionists'], ['DELETE', '/users/1'], ['PATCH', '/devices/1'], ['GET', '/no-such-thing'],
      ['GET', '/recordings'], ['GET', '/voicemail'], ['POST', '/porting'],
    ]) {
      const res = await call(p, { method, body: method === 'GET' ? undefined : {} });
      assert.equal(res.status, 401, `${method} ${p} answered ${res.status} without a session`);
    }
  });

  test('the token-carrying open routes refuse a missing or made-up token', async () => {
    for (const p of [
      '/recordings/1/audio', '/recordings/1/audio?token=nonsense', '/voicemail/1/audio?token=nonsense',
      '/voicemail/boxes/1/greetings/unavailable/audio?token=x', '/resources/fax-messages/1/document?token=x',
      '/quotes/public/not-a-real-token',
    ]) {
      const res = await call(p);
      assert.ok(res.status >= 400 && res.status < 500, `${p} answered ${res.status}`);
    }
    // The welcome page asks whether its link is good, and is told no -- with
    // no name or address -- so it can say why rather than show an error.
    const link = await call('/auth/set-password/not-a-real-token');
    assert.equal(link.body.data.valid, false);
    assert.equal(link.body.data.email, undefined);
    const hook = await call('/webhooks/telnyx', { method: 'POST', body: { data: { event_type: 'x' } } });
    assert.ok(hook.status >= 400 && hook.status < 500, `an unsigned webhook answered ${hook.status}`);
    // The processor's door: closed with no processor connected, and with
    // one it takes a signature this request does not have.
    const pay = await call('/webhooks/payments', { method: 'POST', body: { type: 'payment_succeeded' } });
    assert.equal(pay.status, 404, `an unsigned payment notice answered ${pay.status}`);
  });
});

describe('tokens', () => {
  test('a token signed with another secret, with no algorithm, or with another algorithm is refused', async () => {
    const claims = { sub: 1, role: 'super_admin', actor: 'staff', jti: 'x', email: 'super@platform.demo.com' };
    const forged = [
      jwt.sign(claims, 'not-the-secret-not-the-secret-0000', { algorithm: 'HS256' }),
      // alg none: header and payload, no signature.
      `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.`,
      // The right secret and another HMAC: still refused, the algorithm is pinned.
      jwt.sign(claims, SECRET, { algorithm: 'HS512' }),
    ];
    for (const token of forged) {
      const res = await call('/auth/me', { token });
      assert.equal(res.status, 401, `forged token answered ${res.status}`);
    }
  });

  test('API answers are not cached', async () => {
    const res = await call('/auth/me', { token: tokens.admin });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });
});

describe('the edge', () => {
  test('health tells the server itself everything, and the internet only that it is up', async () => {
    const inside = await call('/health');
    assert.ok(inside.body.providers, 'from the server itself: the full picture');
    // Through a trusted proxy (this connection is loopback) on behalf of a
    // visitor on the internet.
    const outside = await call('/health', { headers: { 'x-forwarded-for': '203.0.113.9' } });
    assert.equal(outside.status, 200);
    assert.equal(outside.body.ok, true);
    for (const k of ['providers', 'config', 'database', 'demo_mode', 'web', 'cluster']) {
      assert.equal(outside.body[k], undefined, `${k} told to the internet`);
    }
  });

  test('one address has a ceiling on requests a minute', async () => {
    let last;
    for (let i = 0; i < 61; i++) last = await call('/auth/demo-accounts', { headers: { 'x-forwarded-for': '203.0.113.20' } });
    assert.equal(last.status, 429);
    assert.ok(last.headers.get('retry-after'));
    // Another address is unaffected, and so is the server itself.
    assert.equal((await call('/auth/demo-accounts', { headers: { 'x-forwarded-for': '203.0.113.21' } })).status, 200);
    assert.equal((await call('/auth/demo-accounts')).status, 200);
  });
});

describe('the audit log', () => {
  test('a change no route recorded itself is recorded anyway, in the table and the file', async () => {
    const res = await call('/auth/timezone', { token: tokens.admin, method: 'PUT', body: { timezone: 'America/Chicago' } });
    assert.ok(res.status < 300, res.text);
    const log = await call('/system/audit?q=timezone', { token: tokens.admin });
    const entry = log.body.data.find((e) => e.action === 'auth.timezone.updated');
    assert.ok(entry, `not in the log: ${JSON.stringify(log.body.data.map((e) => e.action))}`);
    assert.equal(entry.actor_email, 'admin@acme.demo.com');
    assert.match(entry.detail, /"request":"PUT \/api\/auth\/timezone"/);
    assert.match(entry.detail, /America\/Chicago/);
    const lines = fs.readFileSync(env.AUDIT_LOG_FILE, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(lines.some((l) => l.action === 'auth.timezone.updated' && l.actor_email === 'admin@acme.demo.com'));
    assert.equal((fs.statSync(env.AUDIT_LOG_FILE).mode & 0o777).toString(8), '600', 'the file is readable by its owner only');
  });

  test('a refused request and a read change nothing, and are not recorded', async () => {
    const before = (await call('/system/audit', { token: tokens.super })).body.total;
    await call('/users', { token: tokens.admin });
    await call('/auth/timezone', { token: tokens.admin, method: 'PUT', body: { timezone: 'Not/AZone' } });
    const afterTotal = (await call('/system/audit', { token: tokens.super })).body.total;
    assert.equal(afterTotal, before);
  });

  test('administrators read it; a plain user does not', async () => {
    assert.equal((await call('/system/audit', { token: tokens.user })).status, 403);
    assert.equal((await call('/system/audit', { token: tokens.admin })).status, 200);
    assert.equal((await call('/system/audit/state', { token: tokens.admin })).status, 403);
    const state = await call('/system/audit/state', { token: tokens.super });
    assert.equal(state.status, 200);
    assert.ok(state.body.data.limit_bytes >= 1024 * 1024);
  });

  test('it filters, and exports what the filters match as CSV', async () => {
    const filtered = await call('/system/audit?action=auth.timezone', { token: tokens.admin });
    assert.ok(filtered.body.data.length >= 1);
    assert.ok(filtered.body.data.every((e) => e.action.startsWith('auth.timezone')));
    const csv = await call('/system/audit?format=csv&action=auth.timezone', { token: tokens.admin });
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type'), /text\/csv/);
    assert.match(csv.headers.get('content-disposition'), /attachment; filename="activity-log-/);
    assert.match(csv.text, /^when \(UTC\),who,role,action,object,object id,account,ip,detail\r\n/);
    assert.match(csv.text, /auth\.timezone\.updated/);
  });

  test('an account whose name is a formula is exported as text', async () => {
    // The name is a reseller's to choose; the export is opened by the
    // platform's operator, in a spreadsheet. See lib/csv.js for why it is a
    // tab and an apostrophe and not the apostrophe alone.
    const accounts = await call('/tenants', { token: tokens.super });
    const acme = accounts.body.data.find((t) => /acme/i.test(t.name));
    assert.ok(acme, 'the demo account should be listed');
    const formula = '=HYPERLINK("http://evil.example","x")';
    const renamed = await call(`/tenants/${acme.id}`, { token: tokens.super, method: 'PATCH', body: { name: formula } });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    try {
      await call('/auth/timezone', { token: tokens.admin, method: 'PUT', body: { timezone: 'America/Denver' } });
      const csv = await call('/system/audit?format=csv&action=auth.timezone', { token: tokens.super });
      assert.equal(csv.status, 200);
      assert.ok(csv.text.includes(`,"\t'=HYPERLINK(""http://evil.example"",""x"")",`), 'the name was not written as text');
      assert.doesNotMatch(csv.text, /(^|,)=HYPERLINK/m);
    } finally {
      await call(`/tenants/${acme.id}`, { token: tokens.super, method: 'PATCH', body: { name: acme.name } });
    }
  });
});

describe('the audit log, in the library', () => {
  test('secrets are masked and long values cut short in what the catch-all keeps', async () => {
    const { summariseBody } = await import('../src/lib/audit.js');
    const kept = summariseBody({
      name: 'Front desk',
      password: 'hunter2',
      sip_secret: 's3cret',
      voicemail_pin: '1234',
      api_key: 'abc',
      account_number: '99887766',
      nested: { token: 't', ok: 'fine' },
      instructions: 'x'.repeat(1000),
      password_shown: true,
    });
    assert.equal(kept.name, 'Front desk');
    for (const k of ['password', 'sip_secret', 'voicemail_pin', 'api_key', 'account_number']) assert.equal(kept[k], '[redacted]', k);
    assert.equal(kept.nested.token, '[redacted]');
    assert.equal(kept.nested.ok, 'fine');
    assert.match(kept.instructions, /\(1000 chars\)$/);
    assert.equal(kept.password_shown, true, 'a flag about a secret is not the secret');
  });

  test('an entry cannot be changed once written', async () => {
    const { db } = await import('../src/db/index.js');
    const id = db.prepare('SELECT max(id) AS id FROM audit_log').get().id;
    assert.throws(() => db.prepare("UPDATE audit_log SET actor_email = 'someone-else' WHERE id = ?").run(id), /append-only/);
  });

  test('past its limit the log is trimmed from the oldest end, and says so', async () => {
    const { db } = await import('../src/db/index.js');
    const { trimAuditLog, auditLogBytes, audit } = await import('../src/lib/audit.js');
    const fake = { user: { id: 1, email: 'filler@x', role: 'super_admin' }, ip: '127.0.0.1' };
    for (let i = 0; i < 300; i++) audit(fake, { action: 'filler.created', detail: { pad: 'y'.repeat(2000), i } });
    const limit = 256 * 1024;
    const firstBefore = db.prepare('SELECT min(id) AS id FROM audit_log').get().id;
    const result = trimAuditLog({ limit });
    assert.ok(result.tableRows > 0, 'something was removed');
    assert.ok(auditLogBytes().bytes <= limit, `still ${auditLogBytes().bytes} bytes`);
    assert.ok(db.prepare('SELECT min(id) AS id FROM audit_log').get().id > firstBefore, 'from the oldest end');
    const note = db.prepare("SELECT detail FROM audit_log WHERE action = 'audit.trimmed' ORDER BY id DESC LIMIT 1").get();
    assert.ok(note, 'the trim is itself recorded');
    assert.match(note.detail, /"removed_entries":\d+/);
    assert.ok(fs.statSync(env.AUDIT_LOG_FILE).size <= limit, 'the file is trimmed too');
    // What is left of the file is still whole lines of JSON.
    for (const line of fs.readFileSync(env.AUDIT_LOG_FILE, 'utf8').trim().split('\n')) JSON.parse(line);
  });

  test('a request is described as action, object and id', async () => {
    const { describeChange } = await import('../src/middleware/audit-all.js');
    assert.deepEqual(describeChange('PATCH', '/api/routing/ai-receptionists/5'), { action: 'routing.ai-receptionists.updated', entity: 'ai-receptionists', entityId: '5' });
    assert.deepEqual(describeChange('POST', '/api/devices'), { action: 'devices.created', entity: 'devices', entityId: '' });
    assert.deepEqual(describeChange('POST', '/api/devices/7/push'), { action: 'devices.push', entity: 'devices', entityId: '7' });
    assert.deepEqual(describeChange('DELETE', '/api/users/12?x=1'), { action: 'users.deleted', entity: 'users', entityId: '12' });
  });
});

describe('which proxies are believed', () => {
  test('local proxies by default; TRUST_PROXY overrides', async () => {
    const { trustProxySetting, DEFAULT_TRUST, fromTrustedProxy, applyTrustProxy } = await import('../src/lib/trust-proxy.js');
    assert.equal(trustProxySetting(''), DEFAULT_TRUST);
    assert.equal(trustProxySetting('true'), true);
    assert.equal(trustProxySetting('none'), false);
    assert.equal(trustProxySetting('2'), 2);
    assert.equal(trustProxySetting('10.0.0.5, 192.168.1.0/24'), '10.0.0.5, 192.168.1.0/24');
    const { default: express } = await import('express');
    const app = express();
    applyTrustProxy(app, '');
    const req = (addr) => ({ app, socket: { remoteAddress: addr } });
    assert.equal(fromTrustedProxy(req('127.0.0.1')), true, 'nginx or cloudflared on the box');
    assert.equal(fromTrustedProxy(req('10.1.2.3')), true, 'a balancer on a private network');
    assert.equal(fromTrustedProxy(req('203.0.113.7')), false, 'a visitor straight from the internet');
    // A value Express cannot read falls back rather than stopping the portal.
    const other = express();
    applyTrustProxy(other, 'not an address at all');
    assert.equal(other.get('trust proxy'), DEFAULT_TRUST);
  });
});
