import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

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

  const proc = await startServer({
    cwd: ROOT,
    env: {
      ...process.env,
      DB_PATH: dbPath,
      JWT_SECRET: 'a'.repeat(48),
      DEMO_MODE: 'false',
      SKIP_WEB_BUILD: '1',
      // Not a test about the second factor. Enrolment is required platform-wide
      // by default now, and it would hold every sign-in below at the enrol
      // step -- see mfaRequirement() in middleware/auth.js.
      MFA_REQUIRED: 'false',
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
  });
  const base = proc.base;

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

  const query = (source) =>
    JSON.parse(
      (() => {
        const out = execFileSync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `const { db } = await import('./src/db/index.js');
             process.stdout.write('@@' + JSON.stringify((() => { ${source} })()));`,
          ],
          { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe', encoding: 'utf8' },
        );
        return out.slice(out.indexOf('@@') + 2);
      })(),
    );

  return {
    base,
    login,
    query,
    stop() {
      proc.stop();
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

describe('call handling changed from the handset', () => {
  let server;
  let token;

  const patch = async (body) => {
    const res = await fetch(`${server.base}/mobile/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  const config = async () => {
    const res = await fetch(`${server.base}/mobile/config?install_id=iphone-1`, {
      headers: { authorization: `Bearer ${token}` },
    });
    return (await res.json()).data;
  };

  before(async () => {
    server = await boot({});
    const res = await server.login();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    token = res.body.token;
  });

  after(() => server?.stop());

  /**
   * Sent with the configuration rather than fetched separately, so the app's
   * switches show the truth on the first frame. A toggle that renders off and
   * corrects itself a moment later is one somebody has already pressed.
   */
  test('the current state arrives with the configuration', async () => {
    assert.deepEqual((await config()).settings, { dnd: false, call_forward: '', call_controller: false });
  });

  test('turning Do Not Disturb on sticks', async () => {
    const res = await patch({ dnd: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.dnd, true);
    assert.equal((await config()).settings.dnd, true);
  });

  /**
   * The column the dialplan generator reads. If this is not the same one the
   * portal's Extensions page writes, the two screens disagree about whether
   * somebody is taking calls.
   */
  test('writes the extension column the dialplan is generated from', () => {
    const row = server.query(
      "return db.prepare('SELECT dnd FROM extensions WHERE id = 1').get();",
    );
    assert.equal(row.dnd, 1);
  });

  test('turning it off again sticks', async () => {
    await patch({ dnd: false });
    assert.equal((await config()).settings.dnd, false);
  });

  test('forwarding is set and cleared by its target', async () => {
    await patch({ call_forward: '2000' });
    assert.equal((await config()).settings.call_forward, '2000');
    await patch({ call_forward: '' });
    assert.equal((await config()).settings.call_forward, '');
  });

  /**
   * The install's own switch. A person with the app in their pocket and a
   * phone on their desk gets one or the other, never both ringing at once,
   * and this is where they say which.
   */
  test('the app can make itself the line’s call controller, and stand down again', async () => {
    const on = await patch({ call_controller: true });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.data.call_controller, true);
    assert.equal((await config()).settings.call_controller, true);
    // On the device row, which is what the dialplan generator reads -- and
    // this install's row, not the line's.
    const row = server.query(
      "return db.prepare(\"SELECT call_controller FROM devices WHERE install_id = 'iphone-1'\").get();",
    );
    assert.equal(row.call_controller, 1);
    const off = await patch({ call_controller: false });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(off.body.data.call_controller, false);
    assert.equal((await config()).settings.call_controller, false);
  });

  test('the switch on its own is a complete request', async () => {
    // Nothing on the extension changes, and that must be neither a refusal
    // nor an UPDATE with nothing after SET.
    const res = await patch({ call_controller: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.data, { dnd: false, call_forward: '', call_controller: true });
    await patch({ call_controller: false });
  });

  /**
   * An empty body used to report success and change nothing, which on the
   * handset reads as a switch that will not stay put.
   */
  test('refuses a body that asks for nothing', async () => {
    // 422, not 400: parse() maps a schema failure that way throughout this
    // codebase, and the refusal is what matters rather than the number.
    assert.equal((await patch({})).status, 422);
  });

  /** Every route here resolves the device from the session, never from an id. */
  test('refuses an install that is not this account\'s', async () => {
    assert.equal((await patch({ dnd: true, install_id: 'somebody-else' })).status, 410);
  });
});

/**
 * The recents tab.
 *
 * There is no mobile call-history endpoint and there should not be: /cdrs is
 * already the portal's call log, already scoped by tenancy, and a parallel copy
 * for the app would be a second implementation to drift. What the app needs
 * that the portal's own Calls page does not is a narrowing to one line.
 */
/**
 * The line the switch has never been told about.
 *
 * Nothing in the portal pushes to Asterisk -- see docs/deploy-centos10.md 7.5.
 * For a desk phone that is a setup step; for the app it is a trap, because
 * signing in *creates* the line and hands the credentials straight to a
 * handset that registers with them. Delete the app and sign in again and it is
 * a new line, unknown to the switch again, which makes "reinstall and test" a
 * loop that cannot succeed and says nothing about why.
 */
describe('a line the switch has not been given yet', () => {
  let dir;
  let conf;
  let server;

  /**
   * One server across the whole suite, because the SIP username is minted by
   * the first sign-in -- a fresh database each time would mean writing config
   * for an account the next login never creates.
   */
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pjsipd-'));
    fs.mkdirSync(path.join(dir, 'pjsip.d'));
    conf = path.join(dir, 'pjsip.d', 'tenant-1.conf');
    fs.writeFileSync(conf, '; nothing here yet\n');
    server = await boot({ ASTERISK_ETC: dir });
  });

  after(() => {
    server?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const signIn = async () => {
    const res = await server.login();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.config;
  };

  const unpushed = (warnings) => warnings.find((w) => /not been pushed to the switch/.test(w));

  let username;

  test('is called out, with the command that fixes it', async () => {
    const config = await signIn();
    username = config.sip.username;

    const said = unpushed(config.warnings);
    assert.ok(said, JSON.stringify(config.warnings));
    assert.match(said, /sync-asterisk\.mjs/);
  });

  /**
   * The same text appears in `auth=` and `aors=` lines. Matching those would
   * call a half-written file complete, which is the one moment this check is
   * for.
   */
  test('is not satisfied by a mention that is not the endpoint', async () => {
    fs.writeFileSync(conf, `[somebody-else]\ntype=endpoint\nauth=${username}\naors=${username}\n`);
    assert.ok(unpushed((await signIn()).warnings));
  });

  test('says nothing once the switch has it', async () => {
    fs.writeFileSync(conf, `[${username}]\ntype=endpoint\ncontext=tenant-1\n`);
    const config = await signIn();
    assert.equal(unpushed(config.warnings), undefined, JSON.stringify(config.warnings));
  });
});

/** A portal on a different host cannot read these files and must not guess. */
describe('a switch this portal cannot see', () => {
  let server;

  before(async () => {
    server = await boot({ ASTERISK_ETC: path.join(os.tmpdir(), 'no-such-asterisk-etc') });
  });

  after(() => server?.stop());

  test('produces no warning either way', async () => {
    const { warnings } = (await server.login()).body.config;
    assert.equal(
      warnings.some((w) => /not been pushed to the switch/.test(w)),
      false,
      JSON.stringify(warnings),
    );
  });
});

describe('the call history an app reads', () => {
  let server;
  let token;

  const cdrs = async (query) => {
    const res = await fetch(`${server.base}/cdrs${query}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    return (await res.json()).data;
  };

  before(async () => {
    server = await boot({});
    const res = await server.login();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    token = res.body.token;

    server.query(`
      const add = db.prepare(\`INSERT INTO cdrs (tenant_id,uniqueid,calldate,clid,src,dst,direction,disposition,billsec)
                              VALUES (1,?,?,?,?,?,?,?,?)\`);
      add.run('a', '2026-08-25 09:00:00', '"Jane" <5125550101>', '5125550101', '1001', 'inbound', 'ANSWERED', 30);
      add.run('b', '2026-08-25 10:00:00', '', '1001', '5125559999', 'outbound', 'ANSWERED', 12);
      // Two colleagues, on the same account and nothing to do with this line.
      add.run('c', '2026-08-25 11:00:00', '', '1002', '1003', 'internal', 'ANSWERED', 5);
      return true;
    `);
  });

  after(() => server?.stop());

  test('is narrowed to the line that asked for it', async () => {
    const rows = await cdrs('?extension=1001');
    assert.deepEqual(
      rows.map((r) => r.uniqueid).sort(),
      ['a', 'b'],
      JSON.stringify(rows),
    );
  });

  /**
   * The reason the filter has to exist. Tenancy scope says a customer may see
   * their company's calls, which is right for the portal's Calls page and is
   * somebody else's call log in a handset's recents list.
   */
  test('is the whole account without it, which is why the app sends one', async () => {
    assert.equal((await cdrs('')).length, 3);
  });

  /**
   * Exact match on either end. The `q` search box matches with LIKE, and 1001
   * is inside 11001 -- so a search-shaped filter would quietly mix in the calls
   * of whoever holds the longer number.
   */
  test('does not match a longer number that contains it', async () => {
    server.query(`
      db.prepare(\`INSERT INTO cdrs (tenant_id,uniqueid,calldate,clid,src,dst,direction,disposition,billsec)
                   VALUES (1,'d','2026-08-25 12:00:00','','11001','5125550000','outbound','ANSWERED',3)\`).run();
      return true;
    `);
    const rows = await cdrs('?extension=1001');
    assert.equal(
      rows.some((r) => r.uniqueid === 'd'),
      false,
      JSON.stringify(rows),
    );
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
