import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * The transport the mobile app can actually speak.
 *
 * mobile-softphone.test.js covers the contract on transport-tls, which is the
 * default and what a desk-phone-shaped client wants. The app is not that: a
 * React Native WebRTC stack has exactly one transport available to it, SIP
 * inside a secure WebSocket, and cannot open a TLS socket to 5061 at all.
 *
 * So MOBILE_TRANSPORT=transport-wss is the setting every deployment issuing the
 * app has to make, and the payload it produces has three fields the TLS one
 * does not:
 *
 *   ws_uri       the URI the client opens instead of sending SIP to a port.
 *                Absent, the app has nothing to connect to and reports only
 *                that it cannot register.
 *   ice_servers  how the media finds its way home. Absent, every call on a
 *                mobile network connects and carries no audio.
 *   srtp         'required' rather than negotiated, because the endpoint is
 *                generated with webrtc=yes and a WebRTC stack will not place a
 *                call without DTLS-SRTP either way.
 *
 * Each of those is read directly by the app's client, and each fails silently
 * if it changes shape -- which is the whole reason for asserting them here
 * rather than trusting that the WebSocket branch resembles the TLS one.
 */

const ROOT = path.join(import.meta.dirname, '..');
const PASSWORD = 'test-password-1234';

const REGISTRAR = 'pbx.example.com';

/** A server with its own database, so two of them cannot see each other. */
async function boot(extraEnv) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-wss-'));
  const dbPath = path.join(dir, 'test.db');

  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { db, migrate } = await import('./src/db/index.js');
       migrate();
       const bcrypt = (await import('bcryptjs')).default;
       const h = bcrypt.hashSync('${PASSWORD}', 4);
       db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
       db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone)
                   VALUES (1,1,'Acme','acme','acme.example.com','America/Chicago')\`).run();
       db.prepare(\`INSERT INTO plans (id,reseller_id,name,monthly_price_cents,max_extensions)
                   VALUES (1,1,'Std',2500,25)\`).run();
       db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,
                                      plan_id,account_kind)
                   VALUES (10,'dana@acme.com','Dana Reyes',?,'customer_user',1,1,1,'phone')\`).run(h);
       db.prepare('INSERT INTO endpoint_users (tenant_id,user_id) VALUES (1,10)').run();
       db.prepare(\`INSERT INTO extensions (id,tenant_id,user_id,number,display_name)
                   VALUES (1,1,10,'1001','Dana Reyes')\`).run();`,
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

  const base = `http://127.0.0.1:${port}/api`;
  const proc = spawn(process.execPath, ['src/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DB_PATH: dbPath,
      PORT: String(port),
      JWT_SECRET: 'a'.repeat(48),
      DEMO_MODE: 'false',
      SKIP_WEB_BUILD: '1',
      SIP_REGISTRAR_HOST: REGISTRAR,
      // The setting under test. Without it an app is issued a TLS line it
      // cannot open, and says only that it failed to register.
      MOBILE_TRANSPORT: 'transport-wss',
      SIP_PORT_WSS: '8089',
      LOGIN_ACCOUNT_RATE_LIMIT: '500',
      AUTH_RATE_LIMIT: '500',
      // Inherited env must not leak a relay into the no-TURN case.
      TURN_URL: '',
      TURN_USERNAME: '',
      TURN_PASSWORD: '',
      STUN_URL: '',
      ...extraEnv,
    },
    stdio: 'ignore',
  });

  for (let i = 0; i < 60; i++) {
    try {
      await fetch(`${base}/health`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  const login = async (extra = {}) => {
    const res = await fetch(`${base}/auth/mobile/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'dana@acme.com',
        password: PASSWORD,
        install_id: 'iphone-1',
        label: "Dana's iPhone",
        platform: 'ios',
        ...extra,
      }),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  return {
    login,
    stop() {
      proc.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('an app issued a WebSocket line', () => {
  let server;
  let sip;
  let warnings;

  before(async () => {
    server = await boot({
      TURN_URL: 'turn:pbx.example.com:3478',
      TURN_USERNAME: 'softphone',
      TURN_PASSWORD: 'relay-secret',
    });
    const res = await server.login();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    sip = res.body.config.sip;
    warnings = res.body.config.warnings;
  });

  after(() => server?.stop());

  test('is provisioned on the WebSocket transport, not TLS', () => {
    assert.equal(sip.transport, 'wss');
    assert.equal(sip.port, 8089);
  });

  /**
   * The field the app opens. A URI rather than a host and port, because the
   * handshake is HTTP and the listener belongs to Asterisk's HTTP server rather
   * than to a pjsip bind.
   */
  test('carries the WebSocket URI', () => {
    assert.equal(sip.ws_uri, `wss://${REGISTRAR}:8089/ws`);
  });

  test('requires SRTP, rather than leaving it negotiable', () => {
    // Not a preference the client may override: the endpoint is generated with
    // webrtc=yes, so the switch will not carry the call without it.
    assert.equal(sip.srtp, 'required');
  });

  test('carries both ICE servers when a relay is configured', () => {
    assert.deepEqual(sip.ice_servers, [
      { urls: `stun:${REGISTRAR}:3478` },
      {
        urls: 'turn:pbx.example.com:3478',
        username: 'softphone',
        credential: 'relay-secret',
      },
    ]);
  });

  test('says nothing about a relay it has', () => {
    assert.equal(
      warnings.some((w) => /TURN/i.test(w)),
      false,
      JSON.stringify(warnings),
    );
  });

  /**
   * Both, and they are not the same. The app sends packets to `server` and puts
   * `domain` in its AOR; handed the domain as a server it resolves a name
   * nothing creates DNS for, and reports only that it cannot build a proxy
   * address.
   */
  test('distinguishes the machine from the SIP identity', () => {
    assert.equal(sip.server, REGISTRAR);
    assert.equal(sip.domain, 'acme.example.com');
  });
});

describe('an app issued a WebSocket line with no relay', () => {
  let server;
  let config;

  before(async () => {
    server = await boot({});
    const res = await server.login();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    config = res.body.config;
  });

  after(() => server?.stop());

  test('still gets STUN, which is not enough on a mobile network', () => {
    assert.deepEqual(config.sip.ice_servers, [{ urls: `stun:${REGISTRAR}:3478` }]);
  });

  /**
   * The loudest silent failure in the whole system: the app registers, calls
   * connect, and a share of them carry no audio one way. It reads as a codec
   * fault and is neither, so it has to be said somewhere a person will see it.
   */
  test('warns that calls will connect and carry no audio', () => {
    const turn = config.warnings.find((w) => /TURN/i.test(w));
    assert.ok(turn, JSON.stringify(config.warnings));
    assert.match(turn, /carrier-grade NAT/);
  });
});
