import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/**
 * The number webhook: the fast path that puts a carrier change on the Phone
 * numbers page in seconds instead of within a sweep.
 *
 * The endpoint is reachable by anyone on the internet, so most of what is
 * below is about refusing. A signature check that accepts Telnyx's deliveries
 * *and everyone else's* passes any test that only sends valid ones -- it looks
 * completely healthy right up to the moment a stranger imports numbers into
 * somebody's inventory. So the rejections are asserted one failure mode at a
 * time: a body edited after signing, a signature from another key, a genuine
 * delivery replayed later, and an install with no key configured at all.
 *
 * The accepting cases run against a stub carrier rather than a stubbed
 * provider, which is the only way to show the thing that actually matters:
 * that a delivery causes us to go and *ask the carrier* what it owns, and that
 * what lands in the database is the carrier's answer rather than anything the
 * request body said.
 */

const ROOT = path.join(import.meta.dirname, '..');

const KEYS = crypto.generateKeyPairSync('ed25519');
/** Telnyx publishes the raw key base64, without the SPKI DER prefix. */
const PUBLIC_B64 = KEYS.publicKey.export({ type: 'spki', format: 'der' }).subarray(12).toString('base64');
const OTHER_KEYS = crypto.generateKeyPairSync('ed25519');

let dir;
let dbPath;
let server;
let unconfigured;
let BASE;
let UNCONFIGURED_BASE;

/**
 * A stand-in for Telnyx's number listing.
 *
 * `owned` is what the carrier will claim to own on the next reconcile, and
 * `calls` counts how many times it was asked -- which is how the tests tell a
 * delivery that triggered a reconcile from one that was refused before it
 * could.
 */
const carrier = { owned: [], calls: 0, delayMs: 0, server: null };

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

function startCarrier(port) {
  carrier.server = http.createServer((req, res) => {
    if (!req.url.startsWith('/v2/phone_numbers')) {
      res.writeHead(404).end('{}');
      return;
    }
    carrier.calls++;
    const reply = () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      // The shape Telnyx really returns: the numbers under a `data` key, which
      // the shared request helper unwraps before the driver sees them.
      //
      // An entry is a bare number, or one with the connection it is attached
      // to -- which is what decides who ends up holding it.
      res.end(
        JSON.stringify({
          data: carrier.owned.map((n, i) => {
            const num = typeof n === 'string' ? { e164: n } : n;
            return {
              phone_number: num.e164,
              id: `stub-${i}`,
              status: 'active',
              connection_id: num.connection_id ?? '',
            };
          }),
        }),
      );
    };
    if (carrier.delayMs) setTimeout(reply, carrier.delayMs);
    else reply();
  });
  return new Promise((resolve) => carrier.server.listen(port, '127.0.0.1', resolve));
}

const sign = (body, timestamp, key = KEYS.privateKey) =>
  crypto.sign(null, Buffer.from(`${timestamp}|${body}`, 'utf8'), key).toString('base64');

/**
 * Posts a delivery. Every knob a rejection test needs to turn is here, so the
 * tests differ only in the one thing each is about.
 */
async function deliver(payload, { base, key, timestamp, signature, mutate, omitSignature } = {}) {
  const signedBody = JSON.stringify(payload);
  const ts = timestamp ?? Math.floor(Date.now() / 1000);
  // Signed first, then edited, so this reproduces a body altered in flight
  // rather than one that was never signed.
  const sentBody = mutate ? mutate(signedBody) : signedBody;

  const res = await fetch(`${base ?? BASE}/webhooks/telnyx`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(omitSignature
        ? {}
        : {
            'telnyx-signature-ed25519': signature ?? sign(signedBody, ts, key),
            'telnyx-timestamp': String(ts),
          }),
    },
    body: sentBody,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

const numberEvent = (payload = {}) => ({
  data: { event_type: 'phone_number.assignment_update', payload },
});

const api = async (p, { token } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const settle = (ms = 250) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until the carrier has stopped being called, and answer with the count.
 *
 * Every test here works by taking a baseline and asserting what happened to
 * it, and `carrier.calls` is one counter shared by every reconcile the whole
 * file has ever started. A reconcile is deliberately fire-and-forget -- the
 * route answers the delivery and walks the carrier afterwards, and a burst
 * runs the walk a second time when the first finishes -- so work started by
 * one test can still be in flight when the next one reads the counter.
 *
 * A baseline taken then is a baseline that moves underneath the assertion:
 * "a refused delivery must not reach the carrier" fails because a *different*
 * test's delivery reached it, which is a true statement about the wrong
 * delivery. Seen roughly one full run in ten, always on whichever test
 * happened to follow a slow one.
 *
 * So the baseline is taken from a settled state. The wait is for the counter
 * to hold still, not for a fixed time, so it costs nothing on a run where
 * nothing is pending.
 */
const quiet = async (still = 200, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  let last = carrier.calls;
  let unchangedSince = Date.now();
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    if (carrier.calls !== last) {
      last = carrier.calls;
      unchangedSince = Date.now();
      continue;
    }
    if (Date.now() - unchangedSince >= still) return carrier.calls;
  }
  // Never throws. Something that will not go quiet is a fault for the
  // assertions below to describe, not for the helper to pre-empt with a
  // message about itself.
  return carrier.calls;
};

/**
 * The reconcile is deliberately not awaited before the 200, so every
 * assertion about its effect has to wait for it rather than read straight
 * after the response.
 */
async function waitFor(predicate, { timeoutMs = 5000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await settle(100);
  }
}

const waitForNumber = (token, e164) =>
  waitFor(async () => (await api('/dids', { token })).body.data?.some((d) => d.e164 === e164));

describe('carrier number webhooks', () => {
  let tokenOne;
  let tokenTwo;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webhooks-test-'));
    dbPath = path.join(dir, 'test.db');

    // Two resellers, each already holding a number. One reseller would let a
    // handler that ignores which account an event concerns pass anyway.
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const hash = bcrypt.hashSync('test-password-1234', 4);
         for (const [id, name, slug] of [[1,'Reseller One','one'],[2,'Reseller Two','two']]) {
           db.prepare("INSERT INTO resellers (id,name,slug) VALUES (?,?,?)").run(id, name, slug);
           db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id)
                       VALUES (?,?,?,'reseller_admin',?)\`).run(slug + '@x.com', name, hash, id);
         }
         // One customer account per reseller, each with its own carrier
         // connection -- which is what says who a number at the carrier
         // belongs to.
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,telnyx_connection_id)
                     VALUES (1,1,'Customer One','cust-one','99001')\`).run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,telnyx_connection_id)
                     VALUES (2,2,'Customer Two','cust-two','99002')\`).run();
         db.prepare("INSERT INTO dids (reseller_id,e164) VALUES (1,'+13035550100')").run();
         db.prepare("INSERT INTO dids (reseller_id,e164) VALUES (2,'+14045550200')").run();
         // A port in flight for reseller two, one number away from landing.
         db.prepare(\`INSERT INTO port_orders (id,reseller_id,reference,provider_order_id,status)
                     VALUES (1,2,'PORT-0001','tn-port-1','foc')\`).run();
         db.prepare("INSERT INTO port_numbers (order_id,e164) VALUES (1,'+15125550300')").run();
         // A second port for reseller one, submitted long enough ago that the
         // simulated carrier reports it landed the moment the portal asks.
         db.prepare(\`INSERT INTO port_orders (id,reseller_id,reference,provider_order_id,status)
                     VALUES (2,1,'PORT-0002','SIM-PORT-0002','foc')\`).run();
         db.prepare("INSERT INTO port_numbers (order_id,e164) VALUES (2,'+15125550500')").run();
         db.prepare(\`INSERT INTO port_events (order_id,status,source,created_at)
                     VALUES (2,'submitted','portal',datetime('now','-30 days'))\`).run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    const carrierPort = await freePort();
    await startCarrier(carrierPort);

    const env = {
      ...process.env,
      DB_PATH: dbPath,
      JWT_SECRET: 'a'.repeat(48),
      DEMO_MODE: 'false',
      SKIP_WEB_BUILD: '1',
      // Not a test about the second factor. Enrolment is required platform-wide
      // by default now, and it would hold every sign-in below at the enrol
      // step -- see mfaRequirement() in middleware/auth.js.
      MFA_REQUIRED: 'false',
      // A real carrier, pointed at the stub. Reconciling is gated on this, so
      // with the simulated driver none of the accepting cases would do
      // anything at all.
      NUMBER_PROVIDER: 'telnyx',
      TELNYX_API_KEY: 'test-key',
      TELNYX_API_URL: `http://127.0.0.1:${carrierPort}/v2`,
      // Pushed far out: a sweep landing mid-test would import the stub's
      // numbers on its own and every assertion about what the webhook caused
      // would pass without the webhook.
      NUMBER_SWEEP_MINUTES: '600',
    };

    const port = await freePort();
    BASE = `http://127.0.0.1:${port}/api`;
    server = spawn(process.execPath, ['src/index.js'], {
      cwd: ROOT,
      env: { ...env, PORT: String(port), TELNYX_PUBLIC_KEY: PUBLIC_B64 },
      stdio: 'ignore',
    });

    // A second server with no key, for the case that matters most on a fresh
    // install: it must refuse rather than wave deliveries through.
    const unconfiguredPort = await freePort();
    UNCONFIGURED_BASE = `http://127.0.0.1:${unconfiguredPort}/api`;
    unconfigured = spawn(process.execPath, ['src/index.js'], {
      cwd: ROOT,
      env: { ...env, PORT: String(unconfiguredPort), TELNYX_PUBLIC_KEY: '' },
      stdio: 'ignore',
    });

    for (const base of [BASE, UNCONFIGURED_BASE]) {
      for (let i = 0; i < 60; i++) {
        try {
          await fetch(`${base}/health`);
          break;
        } catch {
          await settle(200);
        }
      }
    }

    const login = async (email) => {
      const res = await fetch(`${BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: 'test-password-1234' }),
      });
      const body = await res.json();
      assert.ok(body.token, `login failed for ${email}: ${JSON.stringify(body)}`);
      return body.token;
    };
    tokenOne = await login('one@x.com');
    tokenTwo = await login('two@x.com');
  });

  after(() => {
    server?.kill();
    unconfigured?.kill();
    carrier.server?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a signed number event reconciles against the carrier', async () => {
    carrier.owned = ['+13035550100', { e164: '+13125550001', connection_id: '99001' }];
    const before = await quiet();

    // No numbers in the payload, which is the case a purchase made in the
    // carrier's own console produces. Who ends up holding it comes from the
    // connection it is attached to, not from the event.
    const res = await deliver(numberEvent({ id: 'whatever' }));
    assert.equal(res.status, 200);

    assert.ok(
      await waitForNumber(tokenOne, '+13125550001'),
      'the number the carrier owns should have been imported',
    );
    assert.ok(carrier.calls > before, 'the delivery should have asked the carrier what it owns');

    // Assigned to the account whose connection it is on, and still ringing
    // nothing: an inbound call gets "not in service" until somebody points it
    // at an extension. A reconcile picking a destination is how a stranger's
    // number starts ringing a desk.
    const did = (await api('/dids', { token: tokenOne })).body.data.find(
      (d) => d.e164 === '+13125550001',
    );
    assert.equal(did.tenant_id, 1, 'it should be assigned to the connection owner');
    assert.equal(did.destination_type, 'unrouted', 'an imported number must not ring anything');
    assert.equal(did.destination_id, null);
  });

  test('a number is filed under the reseller whose connection it is on, whoever asked', async () => {
    // The event resolves to reseller one, because it names a number reseller
    // one holds. The number the carrier has is on reseller two's customer's
    // connection. Ownership follows the connection: filing it under the
    // reseller that happened to be asking is how one reseller ends up holding
    // -- and paying for -- another's numbers.
    carrier.owned = [
      '+13035550100',
      { e164: '+13125550010', connection_id: '99002' },
    ];

    const res = await deliver(numberEvent({ phone_number: '+13035550100' }));
    assert.equal(res.status, 200);

    assert.ok(
      await waitForNumber(tokenTwo, '+13125550010'),
      'the number should be filed under the reseller whose connection it is attached to',
    );
    const one = (await api('/dids', { token: tokenOne })).body.data;
    assert.ok(
      !one.some((d) => d.e164 === '+13125550010'),
      'the asking reseller must not end up holding it',
    );

    const did = (await api('/dids', { token: tokenTwo })).body.data.find(
      (d) => d.e164 === '+13125550010',
    );
    assert.equal(did.tenant_id, 2, 'and it belongs to that connection\'s customer');
    assert.equal(did.destination_type, 'unrouted');
  });

  test('a number on no known connection is not handed out by sort order', async () => {
    // Attached to nothing, so nothing says whose it is. With more than one
    // reseller on the install that is genuinely ambiguous, and the old
    // behaviour -- give it to whichever reseller the sweep reached first --
    // silently put another account's number, and its monthly charge, on the
    // lowest id. It is left for a person to claim instead.
    carrier.owned = ['+13035550100', '+16175550400'];
    const before = await quiet();

    const res = await deliver(numberEvent({ id: 'whatever' }));
    assert.equal(res.status, 200);

    await settle(800);
    assert.ok(carrier.calls > before, 'it should still have asked the carrier');

    const all = [
      ...(await api('/dids', { token: tokenOne })).body.data,
      ...(await api('/dids', { token: tokenTwo })).body.data,
    ];
    assert.ok(
      !all.some((d) => d.e164 === '+16175550400'),
      'an unattributable number must not be guessed onto a reseller',
    );
  });

  test('the payload says something changed, not what is true', async () => {
    // The carrier does not own this number, so a handler that imported what
    // the body named would create it. Nothing may reach the database that
    // `listOwned` did not report.
    carrier.owned = ['+13035550100'];
    const res = await deliver(numberEvent({ phone_number: '+19995559999' }));
    assert.equal(res.status, 200);
    await settle(600);

    const all = [
      ...(await api('/dids', { token: tokenOne })).body.data,
      ...(await api('/dids', { token: tokenTwo })).body.data,
    ];
    assert.ok(
      !all.some((d) => d.e164 === '+19995559999'),
      'a number named only by the webhook body must never be imported',
    );
  });

  test('which reseller is looked up in our own numbers, not taken from the body', async () => {
    // The event names a number reseller two holds, and claims to belong to
    // reseller one. The claim is the part that must be ignored.
    carrier.owned = ['+14045550200', '+13125550002'];
    const res = await deliver(
      numberEvent({ phone_number: '+14045550200', reseller_id: 1, organization_id: 1 }),
    );
    assert.equal(res.status, 200);

    assert.ok(
      await waitForNumber(tokenTwo, '+13125550002'),
      'the new number should have landed under the reseller that holds the number in the event',
    );
    const two = (await api('/dids', { token: tokenTwo })).body.data;
    assert.ok(
      !(await api('/dids', { token: tokenOne })).body.data.some((d) => d.e164 === '+13125550002'),
      'it must not land under the reseller the body claimed',
    );

    // On no connection, so it reaches the reseller's inventory as spare. Which
    // of their accounts it is for is not something the reseller asking can
    // answer, and guessing would put a stranger's number in a customer's list.
    const did = two.find((d) => d.e164 === '+13125550002');
    assert.equal(did.tenant_id, null, 'a number on no connection stays unassigned');
    assert.equal(did.destination_type, 'unrouted');
  });

  test('a completed port catches a number the order never listed', async () => {
    // The carrier moved both, but the order only ever named the first. The
    // second is the case this reconcile exists for: live on the trunk, and
    // without a DID row invisible in the portal, so inbound calls on it land
    // somewhere nobody can explain.
    carrier.owned = ['+14045550200', '+15125550300', '+15125550301'];
    const before = await quiet();

    const res = await deliver({
      data: {
        event_type: 'porting_order.status_changed',
        payload: { id: 'tn-port-1', status: { value: 'ported' } },
      },
    });
    assert.equal(res.status, 200);

    // The listed number arrives the way it always did, through the port order
    // itself rather than through the reconcile.
    assert.ok(
      await waitForNumber(tokenTwo, '+15125550300'),
      'completing the port should have created the DID it listed',
    );
    assert.ok(
      await waitForNumber(tokenTwo, '+15125550301'),
      'the number the carrier ported but the order never listed should have been picked up',
    );
    assert.ok(carrier.calls > before, 'a completed port should have asked the carrier what it owns');
  });

  test('a completion the portal polls for reconciles the same way', async () => {
    // No webhook involved. The portal asks the provider how its in-flight
    // orders are doing and learns this one landed -- which has to close the
    // same gap, or a completion happens to reconcile or not depending on which
    // path noticed it first.
    carrier.owned = ['+15125550500', '+15125550501'];
    const before = await quiet();

    const res = await fetch(`${BASE}/porting/refresh`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenOne}` },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(
      body.data?.changed?.some((c) => c.to === 'completed'),
      `the poll should have seen the order complete: ${JSON.stringify(body)}`,
    );

    assert.ok(
      await waitForNumber(tokenOne, '+15125550501'),
      'the number the carrier moved but the order never listed should have been picked up',
    );
    assert.ok(carrier.calls > before, 'the poll should have asked the carrier what it owns');
  });

  test('a port moving to something short of completed does not walk the carrier', async () => {
    // Only landing changes what the account owns. Reconciling on every step of
    // every port would spend a carrier walk per status change for nothing.
    const before = await quiet();
    const res = await deliver({
      data: {
        event_type: 'porting_order.status_changed',
        payload: { id: 'tn-port-1', status: { value: 'in-process' } },
      },
    });
    assert.equal(res.status, 200);

    await settle();
    assert.equal(carrier.calls, before);
  });

  test('a body edited after signing is refused', async () => {
    // The signature covers the exact bytes. This is the case that catches the
    // body being re-parsed and re-serialised anywhere in the middleware chain:
    // a genuine signature stops matching the moment the bytes change.
    carrier.owned = ['+13035550100', '+13125550003'];
    const before = await quiet();

    const res = await deliver(numberEvent({ id: 'a' }), {
      mutate: (body) => body.replace('"a"', '"b"'),
    });
    assert.equal(res.status, 401);

    await settle();
    assert.equal(carrier.calls, before, 'a refused delivery must not reach the carrier');
  });

  test('a signature from another key is refused', async () => {
    carrier.owned = ['+13035550100', '+13125550004'];
    const before = await quiet();

    // Correctly formed and correctly computed -- over the right bytes, with
    // the right timestamp. Only the key is wrong, which is exactly what an
    // endpoint that verifies the shape of a signature but not its origin
    // accepts.
    const res = await deliver(numberEvent({ id: 'a' }), { key: OTHER_KEYS.privateKey });
    assert.equal(res.status, 401);

    await settle();
    assert.equal(carrier.calls, before, 'a signature from a stranger must not reach the carrier');
  });

  test('a delivery with no signature at all is refused', async () => {
    const before = await quiet();
    const res = await deliver(numberEvent({ id: 'a' }), { omitSignature: true });
    assert.equal(res.status, 401);
    await settle();
    assert.equal(carrier.calls, before);
  });

  test('a genuine delivery replayed later is refused', async () => {
    carrier.owned = ['+13035550100', '+13125550005'];
    const before = await quiet();

    // Signed with the real key, so the signature verifies. It is the age that
    // has to refuse it -- otherwise anyone who captured one delivery can
    // repeat it forever.
    const res = await deliver(numberEvent({ id: 'a' }), {
      timestamp: Math.floor(Date.now() / 1000) - 3600,
    });
    assert.equal(res.status, 401);

    await settle();
    assert.equal(carrier.calls, before, 'a replayed delivery must not reach the carrier');
  });

  test('a timestamp far in the future is refused', async () => {
    // The tolerance is a window, not a floor. A clock skewed forwards would
    // otherwise hand out signatures that stay valid for as long as the skew.
    const res = await deliver(numberEvent({ id: 'a' }), {
      timestamp: Math.floor(Date.now() / 1000) + 3600,
    });
    assert.equal(res.status, 401);
  });

  test('with no public key configured every delivery is refused', async () => {
    const before = await quiet();

    // A perfectly valid delivery. The install simply cannot check it, and an
    // endpoint that cannot check a signature must refuse rather than accept --
    // unverified, it is worse than having no webhook at all.
    const res = await deliver(numberEvent({ id: 'a' }), { base: UNCONFIGURED_BASE });
    assert.equal(res.status, 401);

    await settle();
    assert.equal(carrier.calls, before, 'an unconfigured install must not reconcile');
  });

  test('an event about something else does not go asking the carrier', async () => {
    const before = await quiet();
    const res = await deliver({ data: { event_type: 'call.answered', payload: {} } });
    assert.equal(res.status, 200);

    await settle();
    assert.equal(carrier.calls, before, 'only number events should cost a carrier call');
  });

  test('a burst of deliveries does not stampede the carrier', async () => {
    // Buying numbers in bulk delivers one webhook per number, near enough at
    // once, and each reconcile walks the carrier's whole inventory. Without
    // coalescing this is one full walk per delivery -- which the carrier
    // answers with rate limits, and which races the other walks into the same
    // inserts.
    carrier.owned = ['+13035550100'];
    carrier.delayMs = 400;
    const before = await quiet();

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => deliver(numberEvent({ id: `burst-${i}` }))),
    );
    assert.ok(results.every((r) => r.status === 200));

    // Long enough for the first reconcile and the single re-run that a burst
    // arriving mid-flight schedules.
    await settle(2500);
    carrier.delayMs = 0;

    const walks = carrier.calls - before;
    assert.ok(walks >= 1, 'the burst should still have reconciled at least once');
    assert.ok(
      walks <= 4,
      `six deliveries should coalesce into at most two passes over two resellers, saw ${walks} calls`,
    );
  });
});
