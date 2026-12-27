import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';
import { fakeApk, fakeGitHub, sha256 } from './helpers/fake-github.js';

/**
 * GET /api/mobile/app-update and /api/mobile/app-update/apk, as the app sees
 * them: a real portal, started with its settings pointed at a stand-in for
 * GitHub, answering an app signed in the ordinary way.
 *
 * The shapes are a contract with the app's repository, so they are checked
 * field for field: the four answers the first route gives, the headers the
 * second sends, a Range request resuming with the right bytes, and the 409
 * for a build that has been replaced. And who may ask: nobody signed out,
 * and no portal session the app's other routes would refuse.
 */

const ROOT = path.join(import.meta.dirname, '..');
const PASSWORD = 'test-password-1234';
const APK = fakeApk('route', 300 * 1024);
const CODE = 1000000777;
const REPLACED = 'That build has been replaced; check for updates again.';

let dir;
let gh;
const portals = {};

function seed(dbPath) {
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { db, migrate } = await import('./src/db/index.js');
       const bcrypt = (await import('bcryptjs')).default;
       migrate();
       const h = bcrypt.hashSync('${PASSWORD}', 4);
       db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
       db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone)
                   VALUES (1,1,'Acme','acme','acme.example.com','America/Chicago')\`).run();
       db.prepare(\`INSERT INTO plans (id,reseller_id,name,monthly_price_cents,max_extensions)
                   VALUES (1,1,'Std',2500,25)\`).run();
       // A phone account: what the app signs in as.
       db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind)
                   VALUES (10,'dana@acme.com','Dana Reyes',?,'customer_user',1,1,1,'phone')\`).run(h);
       // An administrator with no line, who the app's routes refuse.
       db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind)
                   VALUES (20,'boss@acme.com','Sam Boss',?,'customer_admin',1,1,1,'portal')\`).run(h);
       // And one who holds a line, whose portal session they answer.
       db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind)
                   VALUES (21,'lee@acme.com','Lee Park',?,'customer_admin',1,1,1,'portal')\`).run(h);
       db.prepare('INSERT INTO endpoint_users (tenant_id,user_id) VALUES (1,10)').run();
       db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name)
                   VALUES (1,1,10,'1001','Dana Reyes'),(2,1,21,'1002','Lee Park')\`).run();`,
    ],
    { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
  );
}

async function portal(name, updateEnv) {
  const dbPath = path.join(dir, `${name}.db`);
  seed(dbPath);
  const p = await startServer({
    cwd: ROOT,
    env: {
      ...process.env,
      DB_PATH: dbPath,
      JWT_SECRET: 'a'.repeat(48),
      DEMO_MODE: 'false',
      SKIP_WEB_BUILD: '1',
      ASTERISK_DRIVER: 'mock',
      MFA_REQUIRED: 'false',
      SIP_REGISTRAR_HOST: 'pbx.example.com',
      PUSH_PROVIDER: 'simulated',
      LOGIN_ACCOUNT_RATE_LIMIT: '500',
      AUTH_RATE_LIMIT: '500',
      APPLY_SPOOL: path.join(dir, `${name}-spool`),
      APP_UPDATE_GITHUB_REPO: '',
      APP_UPDATE_GITHUB_TOKEN: '',
      APP_UPDATE_DIR: path.join(dir, `${name}-updates`),
      ...updateEnv,
    },
  });
  const call = async (p2, { token, headers = {}, method = 'GET', body } = {}) => {
    const res = await fetch(`${p.base}${p2}`, {
      method,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const bytes = Buffer.from(await res.arrayBuffer());
    let json = null;
    try {
      json = JSON.parse(bytes.toString('utf8'));
    } catch {
      // A file, not an answer.
    }
    return { status: res.status, headers: res.headers, bytes, body: json };
  };
  const signIn = async (route, email) => {
    const r = await call(route, { method: 'POST', body: { email, password: PASSWORD, install_id: `${name}-${email}` } });
    assert.ok(r.body?.token, `${email} could not sign in on ${name}: ${JSON.stringify(r.body)}`);
    return r.body.token;
  };
  return {
    proc: p,
    call,
    app: await signIn('/auth/mobile/login', 'dana@acme.com'),
    noLine: await signIn('/auth/login', 'boss@acme.com'),
    withLine: await signIn('/auth/login', 'lee@acme.com'),
  };
}

/** Ask until the answer is what is wanted, or say what it was instead. */
async function until(ask, wanted, ms = 15_000) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    last = await ask();
    if (wanted(last)) return last;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`never got there; last answer ${JSON.stringify(last?.body ?? last)}`);
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-update-routes-'));
  gh = await fakeGitHub();
  gh.publish({ versionCode: CODE, apk: APK, buildId: 'cacd3ad', manifest: { notes: 'Ring the right phone' } });
  // Held, so the first portal's first look at the release waits until a
  // test has seen what it says before then.
  gh.hold();
  const [updates, off, refused] = await Promise.all([
    portal('updates', {
      APP_UPDATE_GITHUB_REPO: 'acme/app',
      APP_UPDATE_GITHUB_TOKEN: 'test-token',
      APP_UPDATE_GITHUB_API_URL: gh.apiOrigin,
    }),
    portal('off', {}),
    portal('refused', {
      APP_UPDATE_GITHUB_REPO: 'acme/app',
      APP_UPDATE_GITHUB_TOKEN: 'a-revoked-token',
      APP_UPDATE_GITHUB_API_URL: gh.apiOrigin,
    }),
  ]);
  Object.assign(portals, { updates, off, refused });
});

after(() => {
  for (const p of Object.values(portals)) p.proc.stop();
  gh?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a portal that follows the release', () => {
  test('says it has not fetched the app yet, before its first look has finished', async () => {
    const { call, app } = portals.updates;
    const r = await call('/mobile/app-update', { token: app });
    assert.equal(r.status, 200);
    assert.equal(r.body.available, false);
    assert.equal(r.body.reason, 'not_fetched_yet');
    assert.equal(typeof r.body.detail, 'string');

    const apk = await call('/mobile/app-update/apk', { token: app });
    assert.equal(apk.status, 404);
    assert.match(apk.body.error, /no app update to download/);
  });

  test('then offers the build it holds, in exactly the contract\u2019s shape', async () => {
    const { call, app } = portals.updates;
    gh.open();
    const r = await until(() => call('/mobile/app-update', { token: app }), (x) => x.body?.available === true);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'private, no-store');
    const { publishedAt, ...rest } = r.body;
    assert.deepEqual(rest, {
      available: true,
      versionCode: CODE,
      versionName: '1.2.0',
      buildId: 'cacd3ad',
      size: APK.length,
      sha256: sha256(APK),
      notes: 'Ring the right phone',
      minSdk: 24,
      download: `/api/mobile/app-update/apk?v=${CODE}`,
    });
    assert.deepEqual(Object.keys(r.body), [
      'available', 'versionCode', 'versionName', 'buildId', 'size', 'sha256', 'notes', 'minSdk', 'publishedAt', 'download',
    ]);
    assert.match(publishedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);

    // The portal's own fetch, following GitHub's redirect, kept the token
    // to the API.
    assert.ok(gh.requests.storage.length >= 2);
    for (const s of gh.requests.storage) assert.equal(s.headers.authorization, undefined);
  });

  test('sends the APK whole, with the headers the app relies on', async () => {
    const { call, app, proc } = portals.updates;
    const r = await call(`/mobile/app-update/apk?v=${CODE}`, { token: app });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'application/vnd.android.package-archive');
    assert.equal(r.headers.get('content-length'), String(APK.length));
    assert.equal(r.headers.get('etag'), `"${sha256(APK)}"`);
    assert.equal(r.headers.get('accept-ranges'), 'bytes');
    assert.equal(r.headers.get('cache-control'), 'private, no-store');
    assert.equal(r.headers.get('content-disposition'), 'attachment; filename="skyway-cacd3ad.apk"');
    assert.equal(r.headers.get('last-modified'), null, 'a second validator beside the hash');
    assert.ok(r.bytes.equals(APK), 'the bytes are not the build');

    // The download path the first route gave, as the app would use it.
    const offered = (await call('/mobile/app-update', { token: app })).body.download;
    const again = await fetch(`${proc.origin}${offered}`, { headers: { authorization: `Bearer ${app}` } });
    assert.equal(again.status, 200);
    assert.equal(sha256(Buffer.from(await again.arrayBuffer())), sha256(APK));
  });

  test('resumes a cut-off download from where it stopped', async () => {
    const { call, app } = portals.updates;
    const etag = `"${sha256(APK)}"`;

    const rest = await call(`/mobile/app-update/apk?v=${CODE}`, { token: app, headers: { range: 'bytes=100000-', 'if-range': etag } });
    assert.equal(rest.status, 206);
    assert.equal(rest.headers.get('content-range'), `bytes 100000-${APK.length - 1}/${APK.length}`);
    assert.equal(rest.headers.get('content-length'), String(APK.length - 100000));
    assert.equal(rest.headers.get('etag'), etag);
    assert.ok(rest.bytes.equals(APK.subarray(100000)));

    const slice = await call(`/mobile/app-update/apk?v=${CODE}`, { token: app, headers: { range: 'bytes=100-199' } });
    assert.equal(slice.status, 206);
    assert.ok(slice.bytes.equals(APK.subarray(100, 200)));

    // Resuming against other bytes is never stitched together: the whole
    // file comes back instead.
    const stale = await call(`/mobile/app-update/apk?v=${CODE}`, { token: app, headers: { range: 'bytes=100-', 'if-range': `"${'0'.repeat(64)}"` } });
    assert.equal(stale.status, 200);
    assert.ok(stale.bytes.equals(APK));

    const beyond = await call(`/mobile/app-update/apk?v=${CODE}`, { token: app, headers: { range: `bytes=${APK.length + 10}-` } });
    assert.equal(beyond.status, 416);
  });

  test('says what it offers on the health check, from the server itself', async () => {
    const health = await (await fetch(`${portals.updates.proc.base}/health`)).json();
    assert.deepEqual(health.app_updates, { available: true, versionCode: CODE, versionName: '1.2.0', buildId: 'cacd3ad' });
    const off = await (await fetch(`${portals.off.proc.base}/health`)).json();
    assert.equal(off.app_updates.reason, 'not_configured');
  });

  test('answers HEAD with the size and no body', async () => {
    const { proc, app } = portals.updates;
    const r = await fetch(`${proc.base}/mobile/app-update/apk?v=${CODE}`, { method: 'HEAD', headers: { authorization: `Bearer ${app}` } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-length'), String(APK.length));
    assert.equal((await r.arrayBuffer()).byteLength, 0);
  });

  test('refuses a build it no longer holds, rather than send another under its name', async () => {
    const { call, app } = portals.updates;
    for (const v of [String(CODE - 1), 'latest', '../../etc/passwd']) {
      const r = await call(`/mobile/app-update/apk?v=${encodeURIComponent(v)}`, { token: app });
      assert.equal(r.status, 409, v);
      assert.deepEqual(r.body, { error: REPLACED });
    }
    // Without v: what it holds now.
    const bare = await call('/mobile/app-update/apk', { token: app });
    assert.equal(bare.status, 200);
    assert.ok(bare.bytes.equals(APK));
    // Nothing else in the request chooses a file.
    const named = await call(`/mobile/app-update/apk?v=${CODE}&file=/etc/passwd&path=../../server/.env`, { token: app });
    assert.ok(named.bytes.equals(APK));
  });
});

describe('who may ask', () => {
  test('nobody signed out', async () => {
    const { call } = portals.updates;
    for (const route of ['/mobile/app-update', `/mobile/app-update/apk?v=${CODE}`]) {
      const r = await call(route);
      assert.equal(r.status, 401, route);
      assert.equal(r.bytes.includes(APK.subarray(0, 64)), false);
    }
  });

  test('not a portal session the app\u2019s other routes refuse, and with the same words', async () => {
    const { call, noLine } = portals.updates;
    const other = await call('/mobile/texting', { token: noLine });
    assert.equal(other.status, 403);
    for (const route of ['/mobile/app-update', `/mobile/app-update/apk?v=${CODE}`]) {
      const r = await call(route, { token: noLine });
      assert.equal(r.status, 403, route);
      assert.equal(r.body.error, other.body.error);
    }
  });

  test('a portal session of somebody who may use the app is answered', async () => {
    const { call, withLine } = portals.updates;
    const r = await call('/mobile/app-update', { token: withLine });
    assert.equal(r.status, 200);
    assert.equal(r.body.versionCode, CODE);
  });
});

describe('a portal with nothing to offer', () => {
  test('says updates are not set up, when they are not', async () => {
    const { call, app } = portals.off;
    const r = await call('/mobile/app-update', { token: app });
    assert.equal(r.status, 200);
    assert.equal(r.body.available, false);
    assert.equal(r.body.reason, 'not_configured');
    const apk = await call('/mobile/app-update/apk', { token: app });
    assert.equal(apk.status, 404);
    assert.equal(typeof apk.body.error, 'string');
  });

  test('says the fetch failed, and why, when GitHub refuses it', async () => {
    const { call, app } = portals.refused;
    const r = await until(() => call('/mobile/app-update', { token: app }), (x) => x.body?.reason !== 'not_fetched_yet');
    assert.equal(r.status, 200);
    assert.equal(r.body.available, false);
    assert.equal(r.body.reason, 'fetch_failed');
    assert.match(r.body.detail, /GitHub refused the token/);
    assert.doesNotMatch(r.body.detail, /acme|revoked-token/);
    const apk = await call(`/mobile/app-update/apk?v=${CODE}`, { token: app });
    assert.equal(apk.status, 404);
    // And said once in the portal's log, with the repository for the operator.
    const said = portals.refused.proc.output.join('').match(/\[app-update\] acme\/app apk-full-main: GitHub refused the token/g);
    assert.equal(said?.length, 1);
  });
});
