import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * What the mobile softphone is handed when it signs in.
 *
 * A desk phone is provisioned by MAC address before anyone touches it. An app
 * has only the person's email, so the same step happens over the API — and the
 * thing it hands back is a SIP password, which makes who may ask the whole
 * point of these tests.
 *
 * Two doors have to stay shut. A portal login is not a handset and must not be
 * able to register as one; and an administrator's *token*, which is perfectly
 * valid, must not be replayable against this endpoint — the audience is what
 * separates a legitimate session from one issued for this purpose.
 *
 * The third case is the one that actually bites in service: a phone account
 * whose only line is a desk phone on TLS. The credential would be real and the
 * app still could not use it, because a WebRTC stack has no transport but a
 * WebSocket. Offering it would produce a phone that registers and cannot call.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;

const api = async (p, { method = 'GET', body, token } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const login = async (path, email) =>
  (await api(path, { method: 'POST', body: { email, password: 'test-password-1234' } })).body.token;

describe('the softphone’s SIP credentials', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-sip-'));
    const dbPath = path.join(dir, 'test.db');

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const { encrypt } = await import('./src/lib/secrets.js');
         const pw = bcrypt.hashSync('test-password-1234', 4);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id)
                     VALUES (10,'admin@acme.com','Ada',?,'customer_admin',1,1)\`).run(pw);
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,account_kind)
                     VALUES (11,'mobile@acme.com','Mo',?,'customer_user',1,1,'phone')\`).run(pw);
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,account_kind)
                     VALUES (12,'desk@acme.com','Des',?,'customer_user',1,1,'phone')\`).run(pw);
         db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name)
                     VALUES (100,1,11,'1001','Mo')\`).run();
         db.prepare(\`INSERT INTO devices (tenant_id,user_id,extension_id,label,kind,
                                          sip_username,sip_password,transport,status)
                     VALUES (1,11,100,'Mo mobile','mobile','mo-mobile',?,'transport-wss','active')\`)
           .run(encrypt('mo-secret-1234'));
         db.prepare(\`INSERT INTO devices (tenant_id,user_id,label,kind,
                                          sip_username,sip_password,transport,status)
                     VALUES (1,12,'Des desk','desk_phone','des-desk',?,'transport-tls','active')\`)
           .run(encrypt('des-secret-1234'));`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    const port = await new Promise((resolve) => {
      const s = net.createServer();
      s.listen(0, () => {
        const { port: p } = s.address();
        s.close(() => resolve(p));
      });
    });
    BASE = `http://127.0.0.1:${port}/api`;
    proc = spawn(process.execPath, ['src/index.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        PORT: String(port),
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        // Not a test about the second factor. Enrolment is required platform-wide
        // by default now, and it would hold every sign-in below at the enrol
        // step -- see mfaRequirement() in middleware/auth.js.
        MFA_REQUIRED: 'false',
        SIP_REGISTRAR_HOST: 'sip.example.com',
        TURN_URL: 'turn:sip.example.com:3478?transport=udp',
        TURN_USERNAME: 'turnuser',
        TURN_PASSWORD: 'turnpass',
      },
      stdio: 'ignore',
    });

    for (let i = 0; i < 60; i++) {
      try {
        await fetch(`${BASE}/health`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  });

  after(() => {
    proc?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a phone account gets everything it needs to register', async () => {
    const token = await login('/auth/app/login', 'mobile@acme.com');
    const res = await api('/app/sip-credentials', { token });

    assert.equal(res.status, 200, JSON.stringify(res.body));
    const c = res.body.data;

    assert.equal(c.username, 'mo-mobile');
    // Decrypted on the way out, for the same reason sync-asterisk.mjs decrypts
    // it writing pjsip.d: both ends need the plaintext to complete a digest.
    assert.equal(c.password, 'mo-secret-1234');
    assert.equal(c.domain, 'sip.example.com');
    assert.equal(c.uri, 'sip:mo-mobile@sip.example.com');
    assert.equal(c.extension, '1001');

    // The WebSocket, not the TLS transport. /ws is res_http_websocket's fixed
    // path and 8089 is http.conf's tlsbindaddr — a client sent to 5061 opens a
    // connection that never speaks WebSocket.
    assert.equal(c.ws_uri, 'wss://sip.example.com:8089/ws');

    // The endpoint is generated with webrtc=yes, so this is not negotiable.
    assert.equal(c.srtp, true);

    // STUN alone does not traverse carrier-grade NAT, which is what every
    // mobile is behind. A missing TURN entry is calls that connect silent.
    assert.ok(
      c.ice_servers.some((s) => String(s.urls).startsWith('turn:')),
      'a TURN server must be offered when one is configured',
    );
  });

  test('a portal login cannot register as a handset', async () => {
    const token = await login('/auth/login', 'admin@acme.com');
    const res = await api('/app/sip-credentials', { token });
    assert.equal(res.status, 403, JSON.stringify(res.body));
  });

  test('an unauthenticated caller is refused', async () => {
    const res = await api('/app/sip-credentials');
    assert.equal(res.status, 401);
  });

  test('a phone account with only a desk line is told so, not handed one it cannot use', async () => {
    // The credential exists and is correct. It is on TLS, and a WebRTC stack
    // has no transport that can reach it — so handing it over would produce a
    // phone that appears provisioned and cannot place a call.
    const token = await login('/auth/app/login', 'desk@acme.com');
    const res = await api('/app/sip-credentials', { token });

    assert.equal(res.status, 404, JSON.stringify(res.body));
    assert.match(res.body.error ?? res.body.message ?? '', /mobile line/i);
  });
});
