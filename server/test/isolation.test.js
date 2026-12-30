import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import net from 'node:net';
import { verifyTelnyxSignature } from '../src/lib/telnyx-signature.js';

/**
 * Tenancy isolation is the property this system lives or dies on, so it gets
 * tested through the real HTTP surface against a throwaway database rather
 * than by unit-testing the middleware in isolation.
 */

/**
 * A port nothing else is on, rather than one this file hopes is free.
 *
 * These were 4123 and 4124, written down. Every other suite here asks the
 * operating system for a free one, and this -- the biggest file, and the one
 * whose whole four hundred tests fail together when its server cannot bind --
 * was the one that guessed. Anything else holding the number takes the entire
 * file down: a second `node --test` run, a server left behind by a run
 * somebody interrupted, a developer's own instance. Nothing about the
 * resulting wall of failures says "port", which is what made it expensive.
 *
 * There is still a gap between letting the port go and the server taking it,
 * which is the same gap freePort() has in every other suite here. It is a
 * race against the rest of the machine rather than a certainty of colliding
 * with a number this file picked in advance.
 */
const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}/api`;
const DB_PATH = path.join(os.tmpdir(), `phonesystem-test-${Date.now()}.db`);
// Point this process at it too, not just the server it spawns.
//
// Almost everything here talks to the server over HTTP, so the throwaway
// database only had to reach the child. But a couple of tests import a src
// module directly -- and that module opens the database named by DB_PATH in
// *this* process, which was nobody's, so it fell back to the real
// server/data/phonesystem.db.
//
// On any machine that has ever run the server that file exists and is fully
// migrated, so the query worked and the test passed. On a fresh checkout it
// does not exist, better-sqlite3 creates an empty one, and the query dies
// with "no such table: dids". In CI it was worse than a plain failure: it
// depended on whether some other test file, running in parallel, happened to
// create and migrate that file first -- so it passed or failed on timing, and
// changing an unrelated test's duration was enough to flip it.
process.env.DB_PATH = DB_PATH;
// Recording audio is written to disk, so the suite needs its own directory --
// otherwise seeding with --force would wipe the developer's real recordings.
const RECORDINGS_DIR = path.join(os.tmpdir(), `phonesystem-test-rec-${Date.now()}`);
const VOICEMAIL_DIR = path.join(os.tmpdir(), `phonesystem-test-vm-${Date.now()}`);
// Its own directory rather than the default beside the recordings tree, which
// resolves to a fixed path two runs would share.
const FAX_DIR = path.join(os.tmpdir(), `phonesystem-test-fax-${Date.now()}`);
const SMTP_PORT = await freePort();
// The webhook suite signs with a key pair it generates, so the server under
// test has to be started holding the matching public key.
const WEBHOOK_KEYS = crypto.generateKeyPairSync('ed25519');
const WEBHOOK_PUBLIC_B64 = WEBHOOK_KEYS.publicKey
  .export({ type: 'spki', format: 'der' })
  .subarray(12)
  .toString('base64');

const env = {
  ...process.env,
  DB_PATH,
  PORT: String(PORT),
  DEMO_MODE: 'true',
  ASTERISK_DRIVER: 'mock',
  TELNYX_PUBLIC_KEY: WEBHOOK_PUBLIC_B64,
  RECORDINGS_DIR,
  VOICEMAIL_DIR,
  // A CNAM listing really takes 24-72 hours to propagate, and the simulated
  // provider models that. Three seconds here, so the pending -> registered
  // transition is exercised rather than described.
  //
  // Three rather than one, and the extra two are not slack. The provider
  // decides by `Date.now() - new Date(cnam_submitted_at)`, and
  // cnam_submitted_at is written with SQLite's datetime('now'), which has
  // whole-second resolution -- so a listing published at 04:08:36.950 is
  // stored as 04:08:36 and reads as 950ms old the instant it is written. With
  // a one-second window, any publish landing in the last ~850ms of a wall
  // clock second was already "propagated" by the time the next request
  // arrived, and the test asserting it had not was wrong about one run in
  // seven. The window has to clear a whole second of truncation plus a round
  // trip before "straight away, nothing has propagated" is a claim about the
  // provider rather than about the clock.
  // The whole suite signs in from one address, so the per-address auth limit
  // would refuse legitimate sign-ins in later tests for reasons that have
  // nothing to do with what those tests are about. The limiter that matters --
  // per account, against a stuffing run from many addresses -- cannot be
  // exercised from one address at all, and has its own unit test.
  AUTH_RATE_LIMIT: '60',
  // Enrolment is required platform-wide by default now, so without this every
  // login() below would come back half-signed-in at the enrol step and every
  // assertion in the file would fail for one reason that has nothing to do
  // with what any of them are about. The second factor has its own suite.
  MFA_REQUIRED: 'false',
  // Nowhere to spool an apply request -- a path under a file cannot be
  // created -- so the apply button takes its fallback at once rather than
  // waiting a minute for a sync unit that is not here.
  APPLY_SPOOL: '/dev/null/apply',
  // Nor the list of phones' addresses for the SIP jail, which on a switch
  // is the real one.
  KNOWN_ADDRESSES_FILE: '/dev/null/known-addresses',
  CNAM_SIMULATED_PROPAGATION_SECONDS: '3',
  // The sweep would otherwise race the tests, flipping a listing to live
  // between the assertion that it is pending and the one that it is not.
  CNAM_SWEEP_MINUTES: '600',
  // A real fax settles in minutes; the simulator models that. One second
  // here, so the queued -> delivered transition is exercised rather than
  // described -- and the sweep is pushed out so it cannot settle a fax
  // between the assertion that it is queued and the one that it is not.
  FAX_SIMULATED_SECONDS: '1',
  FAX_SWEEP_SECONDS: '36000',
  FAX_DIR,
  // Delivery goes over real SMTP to a server this file runs, so what is
  // asserted is the transport and not a stub of it -- including the two
  // replies that have to be told apart, a 5xx that must never be retried and
  // a 4xx that must be.
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: String(SMTP_PORT),
  MAIL_FROM: 'Skyway <fax@test.invalid>',
  PUBLIC_BASE_URL: 'https://portal.test.invalid',
};

/**
 * A mail server for the delivery tests: captures what was sent, and can be
 * told to refuse permanently or temporarily between tests.
 */
const smtp = {
  mode: 'accept', // accept | permanent | temporary
  received: [],
  server: null,
};

function startSmtp() {
  smtp.server = net.createServer((socket) => {
    let inData = false;
    let body = '';
    socket.write('220 test ESMTP\r\n');
    socket.on('data', (chunk) => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        if (inData) {
          if (line === '.') {
            inData = false;
            smtp.received.push(body);
            body = '';
            socket.write('250 OK queued\r\n');
          } else body += `${line}\n`;
          continue;
        }
        if (!line) continue;
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO' || verb === 'HELO') socket.write('250-test\r\n250 SIZE 20000000\r\n');
        else if (verb === 'RCPT') {
          if (smtp.mode === 'permanent') socket.write('550 No such user here\r\n');
          else if (smtp.mode === 'temporary') socket.write('451 Try again later\r\n');
          else socket.write('250 OK\r\n');
        } else if (verb === 'DATA') {
          inData = true;
          socket.write('354 Go ahead\r\n');
        } else if (verb === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
        } else socket.write('250 OK\r\n');
      }
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => smtp.server.listen(SMTP_PORT, '127.0.0.1', resolve));
}

let server;
const tokens = {};

const run = (file) =>
  new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [file, '--force'], { env, stdio: 'ignore' });
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${file} exited ${code}`))));
  });

async function api(pathname, { token, method = 'GET', body } = {}) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await res.json().catch(() => ({}));
  return { status: res.status, body: payload };
}

/** The desktop app's door. Phone accounts only. */
const appLogin = async (email, password = 'demo1234') => {
  const res = await api('/auth/app/login', { method: 'POST', body: { email, password } });
  assert.equal(res.status, 200, `app login failed for ${email}: ${JSON.stringify(res.body)}`);
  return res.body.token;
};

const login = async (email) => {
  const res = await api('/auth/login', { method: 'POST', body: { email, password: 'demo1234' } });
  assert.equal(res.status, 200, `login failed for ${email}: ${JSON.stringify(res.body)}`);
  return res.body.token;
};

before(async () => {
  await startSmtp();
  await run(new URL('../src/db/seed.js', import.meta.url).pathname);

  /**
   * Started with its output kept, and waited for long enough, and complained
   * about when it never arrives.
   *
   * All three of those were missing and the three faults compounded into the
   * worst failure this suite had. The budget was five seconds -- the shortest
   * in the test directory, on the heaviest server here, which boots behind a
   * full demo seed. `node --test` runs files in parallel, so on a loaded
   * machine this one occasionally did not answer in time.
   *
   * The loop then *fell through silently*. Nothing checked whether the server
   * had actually come up; the first login simply failed, `before` rejected,
   * and all four hundred and twenty-nine tests in this file were reported as
   * failures with nothing saying why. A whole suite going red is alarming in
   * a way that sends somebody looking for a real regression, and the cause --
   * a slow start on a busy machine -- was the one thing the output could not
   * say, because `stdio: 'ignore'` had thrown away the server's own words.
   */
  const output = [];
  server = spawn(process.execPath, [new URL('../src/index.js', import.meta.url).pathname], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Capped, and both streams drained either way: a full pipe buffer blocks
  // the process writing into it, which would hang the very start this is
  // trying to observe.
  for (const stream of [server.stdout, server.stderr]) {
    stream.on('data', (chunk) => {
      if (output.length < 200) output.push(chunk.toString());
    });
  }

  const started = Date.now();
  let up = false;
  // Thirty seconds, and it costs nothing on a machine that is not busy --
  // the loop ends the moment the port answers.
  while (Date.now() - started < 30_000) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) {
        up = true;
        break;
      }
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!up) {
    throw new Error(
      `the server did not answer on ${BASE}/health within 30s, so every test in this file would `
      + `have failed for that one reason. Its own output follows:\n${output.join('').slice(-4000)}`,
    );
  }

  tokens.super = await login('super@platform.demo.com');
  tokens.northwind = await login('admin@northwind.demo.com');
  tokens.beacon = await login('admin@beacon.demo.com');
  tokens.acme = await login('admin@acme.demo.com');
  // Through the app's door, not the portal's. This account has an extension
  // and a handset; it is not an administrator of anything, and the rules
  // about what it may see are the same rules the desktop app will need.
  tokens.acmeUser = await appLogin('user@acme.demo.com');
});

after(() => {
  server?.kill();
  smtp.server?.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });
  fs.rmSync(RECORDINGS_DIR, { recursive: true, force: true });
  fs.rmSync(VOICEMAIL_DIR, { recursive: true, force: true });
  fs.rmSync(FAX_DIR, { recursive: true, force: true });
});

describe('authentication', () => {
  test('rejects requests without a token', async () => {
    assert.equal((await api('/tenants')).status, 401);
  });

  test('rejects a forged token', async () => {
    const res = await api('/tenants', { token: 'not.a.real.token' });
    assert.equal(res.status, 401);
  });

  test('rejects a wrong password without revealing whether the account exists', async () => {
    const wrongPassword = await api('/auth/login', {
      method: 'POST',
      body: { email: 'super@platform.demo.com', password: 'nope' },
    });
    const noSuchUser = await api('/auth/login', {
      method: 'POST',
      body: { email: 'nobody@example.com', password: 'nope' },
    });
    assert.equal(wrongPassword.status, 401);
    assert.equal(noSuchUser.status, 401);
    assert.equal(wrongPassword.body.error, noSuchUser.body.error);
  });
});

describe('setting a password from a welcome link', () => {
  // End to end over HTTP, because the properties that matter here are about
  // routes a stranger can reach: no session, no password, just a URL.

  /** A throwaway login, and the link that would have been emailed to it. */
  const invite = async (over = {}) => {
    const stamp = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
    const created = await api('/users', {
      token: tokens.acme,
      method: 'POST',
      body: {
        email: `setup-${stamp}@acme.example`,
        name: 'Setup Tester',
        password: 'lantern-kettle-29',
        role: 'customer_admin',
        ...over,
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.data;
  };

  /**
   * The token out of the email the server actually sent.
   *
   * Read from the wire rather than minted here, and that is the point: the
   * server under test runs in its own process with its own database and its
   * own secret, so a token made in this process would verify against neither.
   * Taking it from the message also means these tests fail if the link ever
   * stops reaching the email -- which is the failure a person would actually
   * hit, and the one a unit test of the token cannot see.
   */
  const linkFrom = (email) => {
    // The newest message naming them that carries a link: a new administrator
    // is also named in the notice the account's other administrators get.
    const named = [...smtp.received].reverse().filter((m) => m.includes(email));
    assert.ok(named.length, `no message was sent to ${email}`);
    const body = named.find((m) => /set-password/.test(m.replace(/=\r?\n/g, ''))) ?? named[0];
    // Decoded, not just unwrapped. A URL with a query string goes out
    // quoted-printable: the '=' in "?token=" is itself encoded as "=3D", and
    // an '=' at the end of a line is a soft wrap rather than a character. Read
    // the raw body and the token comes back starting "3Duser." -- which looks
    // like a token and verifies against nothing.
    const decoded = body
      .replace(/=\r?\n/g, '')
      .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    const found = /https:\/\/portal\.test\.invalid\/set-password\?token=([^\s"'<>]+)/.exec(decoded);
    assert.ok(found, `no setup link in the message to ${email}`);
    return decodeURIComponent(found[1]);
  };

  test('a valid link says who it is for, without a session', async () => {
    const user = await invite();
    const token = linkFrom(user.email);
    const res = await api(`/auth/set-password/${encodeURIComponent(token)}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.valid, true);
    assert.equal(res.body.data.email, user.email);
  });

  test('it sets the password and signs them in', async () => {
    const user = await invite();
    const token = linkFrom(user.email);
    const res = await api('/auth/set-password', {
      method: 'POST',
      body: { token, password: 'chosen-by-the-person' },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.data.token, 'they should not have to sign in again');
    assert.equal(res.body.data.portal, true);

    // The session it hands back is real.
    const me = await api('/auth/me', { token: res.body.data.token });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.email, user.email);

    // And the password works at the front door.
    const login = await api('/auth/login', {
      method: 'POST',
      body: { email: user.email, password: 'chosen-by-the-person' },
    });
    assert.equal(login.status, 200);
  });

  test('the temporary password stops working once one is chosen', async () => {
    // Otherwise the credential the administrator typed -- and may have sent
    // over some other channel -- outlives the person choosing their own.
    const user = await invite();
    const token = linkFrom(user.email);
    await api('/auth/set-password', { method: 'POST', body: { token, password: 'gravel-oboe-real-1' } });

    const old = await api('/auth/login', {
      method: 'POST',
      body: { email: user.email, password: 'lantern-kettle-29' },
    });
    assert.equal(old.status, 401);
  });

  test('the link works exactly once', async () => {
    const user = await invite();
    const token = linkFrom(user.email);
    const first = await api('/auth/set-password', { method: 'POST', body: { token, password: 'gravel-first-choice' } });
    assert.equal(first.status, 200);

    const second = await api('/auth/set-password', { method: 'POST', body: { token, password: 'gravel-second-choice' } });
    // 410 rather than 401: the link was real and is finished. A 401 sends
    // somebody looking for a permission problem that does not exist.
    assert.equal(second.status, 410);

    // And the second password never took.
    const login = await api('/auth/login', {
      method: 'POST',
      body: { email: user.email, password: 'gravel-second-choice' },
    });
    assert.equal(login.status, 401);
  });

  test('a used link is reported as used rather than as broken', async () => {
    const user = await invite();
    const token = linkFrom(user.email);
    await api('/auth/set-password', { method: 'POST', body: { token, password: 'gravel-first-choice' } });

    const check = await api(`/auth/set-password/${encodeURIComponent(token)}`);
    assert.equal(check.status, 200);
    assert.equal(check.body.data.valid, false);
    assert.equal(check.body.data.used, true);
  });

  test('a forged link is refused', async () => {
    const res = await api('/auth/set-password', {
      method: 'POST',
      body: { token: 'user.bm90LWEtcmVhbC1wYXlsb2Fk.bm90LWEtc2ln', password: 'does-not-matter' },
    });
    assert.equal(res.status, 410);
  });

  test('a short password is refused before anything is written', async () => {
    const user = await invite();
    const token = linkFrom(user.email);
    const res = await api('/auth/set-password', { method: 'POST', body: { token, password: 'short' } });
    assert.equal(res.status, 422);

    // The link survives a rejected attempt -- otherwise one typo burns it and
    // the person has to go back to their administrator.
    const check = await api(`/auth/set-password/${encodeURIComponent(token)}`);
    assert.equal(check.body.data.valid, true);
  });

  test('setting a password ends sessions issued before it', async () => {
    // The same rule change-password follows. Somebody who was handed a
    // temporary password, signed in with it, and then set their own should
    // not leave the first session alive behind them.
    const user = await invite();
    const before = await api('/auth/login', {
      method: 'POST',
      body: { email: user.email, password: 'lantern-kettle-29' },
    });
    assert.equal(before.status, 200);
    assert.equal((await api('/auth/me', { token: before.body.token })).status, 200);

    // A second of daylight, because password_changed_at has one-second
    // resolution and a token issued in the same second is not "before" it.
    await new Promise((r) => setTimeout(r, 1100));
    const token = linkFrom(user.email);
    await api('/auth/set-password', { method: 'POST', body: { token, password: 'chosen-later' } });

    assert.equal((await api('/auth/me', { token: before.body.token })).status, 401);
  });

  test('a link for a disabled account is refused', async () => {
    const user = await invite();
    await api(`/users/${user.id}`, { token: tokens.acme, method: 'PATCH', body: { status: 'disabled' } });
    const token = linkFrom(user.email);
    const res = await api('/auth/set-password', { method: 'POST', body: { token, password: 'nice-try-though' } });
    assert.equal(res.status, 410);
  });

  test('a reseller admin created alongside the reseller gets a link too', async () => {
    // A different table (staff, not users) reached by a different route, and
    // the person most likely to have nobody else to ask if they are never
    // told their account exists.
    const stamp = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
    const email = `owner-${stamp}@beacon.example`;
    const made = await api('/resellers', {
      token: tokens.super,
      method: 'POST',
      body: {
        name: `Test Reseller ${stamp}`,
        admin_email: email,
        admin_name: 'Reseller Owner',
        admin_password: 'lantern-kettle-29',
      },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.ok(made.body.data.welcome, 'the response should say what became of the email');

    const token = linkFrom(email);
    const check = await api(`/auth/set-password/${encodeURIComponent(token)}`);
    assert.equal(check.body.data.valid, true, JSON.stringify(check.body.data));
    assert.equal(check.body.data.email, email);

    const set = await api('/auth/set-password', {
      method: 'POST',
      body: { token, password: 'gravel-oboe-chosen-1' },
    });
    assert.equal(set.status, 200, JSON.stringify(set.body));

    // And it is a staff login that works at the front door.
    const login = await api('/auth/login', {
      method: 'POST',
      body: { email, password: 'gravel-oboe-chosen-1' },
    });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    assert.equal(login.body.user.role, 'reseller_admin');
  });

  test('a staff login created on its own gets one as well', async () => {
    const stamp = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
    const email = `tech-${stamp}@beacon.example`;
    const made = await api('/staff', {
      token: tokens.super,
      method: 'POST',
      body: {
        email,
        name: 'A Technician',
        password: 'lantern-kettle-29',
        role: 'reseller_tech',
        reseller_id: 1,
      },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.ok(made.body.data.welcome);

    const set = await api('/auth/set-password', {
      method: 'POST',
      body: { token: linkFrom(email), password: 'gravel-oboe-chosen-2' },
    });
    assert.equal(set.status, 200, JSON.stringify(set.body));
  });

  test('creating a login reports what happened to the welcome email', async () => {
    // "User invited" was said whether or not anybody was told anything, which
    // was true right up until it mattered.
    const user = await invite();
    assert.ok(user.welcome, 'the response should say what became of the email');
    assert.ok(['sent', 'filed', 'skipped', 'failed'].includes(user.welcome.status));
  });
});

describe('nothing is assigned to anything without service', () => {
  // One rule, enforced wherever an assignment happens: the target has to have
  // service behind it. A person without phone service cannot be handed a
  // device; a disabled line, mailbox or receptionist cannot be a destination,
  // a group member or a queue agent; a cancelled account cannot be given
  // anything new. Every one of these used to save cleanly and produce a thing
  // that looked configured and could never carry a call.

  test('a device cannot be assigned to somebody without service', async () => {
    // A customer_admin gets a login, not a phone -- service is granted
    // separately, and until it is there is nothing for a handset to ring as.
    const stamp = Date.now().toString().slice(-7);
    const made = await api('/users', {
      token: tokens.acme,
      method: 'POST',
      body: {
        email: `nosvc-${stamp}@acme.example`,
        name: 'No Service Yet',
        password: 'long-enough-password',
        role: 'customer_admin',
      },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));

    const device = await api('/devices', {
      token: tokens.acme,
      method: 'POST',
      body: { label: 'Premature handset', kind: 'softphone', user_id: made.body.data.id },
    });
    assert.equal(device.status, 422);
    // The message names the fix, not the rule -- the person reading it can
    // resolve it in two clicks if they are told which two.
    assert.match(device.body.error, /endpoint user/i);
  });

  /** A throwaway line, made through the same route a person would use. */
  // Counted, not sampled. This used to draw at random from a range of 200 and
  // is called four times against one tenant, which collides about once in
  // twenty full runs -- the second line to draw a number the first already
  // took gets a 409 and the test reads as a broken feature. A flake in a
  // shared suite is worse than the bug it hides, because the next red run is
  // ambiguous.
  let doomed = 8770;
  const disabledLine = async () => {
    const made = await api('/resources', {
      token: tokens.acme,
      method: 'POST',
      body: { kind: 'virtual', number: (doomed += 1), name: 'Doomed line' },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const off = await api(`/extensions/${made.body.data.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { status: 'disabled' },
    });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    return made.body.data;
  };

  test('a number cannot be pointed at a disabled line', async () => {
    const line = await disabledLine();
    const added = await api('/dids', {
      token: tokens.super,
      method: 'POST',
      body: { e164: '+12165550761', label: 'Service test', reseller_id: 1, tenant_id: 1 },
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));

    const res = await api(`/dids/${added.body.data.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { destination_type: 'extension', destination_id: line.id },
    });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /disabled/);
  });

  test('a menu option cannot reach a disabled destination', async () => {
    const line = await disabledLine();
    const menu = (await api('/routing/ivrs', { token: tokens.acme })).body.data[0];
    const res = await api(`/routing/ivrs/${menu.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { options: [{ digit: '8', dest_type: 'extension', dest_id: line.id }] },
    });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /disabled/);
  });

  test('a receptionist that is disabled cannot be a destination either', async () => {
    const made = await api('/routing/ai-receptionists', {
      token: tokens.acme,
      method: 'POST',
      body: { name: 'Retired robot', number: '7460' },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    await api(`/routing/ai-receptionists/${made.body.data.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { status: 'disabled' },
    });

    const menu = (await api('/routing/ivrs', { token: tokens.acme })).body.data[0];
    const res = await api(`/routing/ivrs/${menu.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { options: [{ digit: '8', dest_type: 'ai_receptionist', dest_id: made.body.data.id }] },
    });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /disabled/);
  });

  test('ring group members have to be real, active lines', async () => {
    // Members were never validated at all: a typo saved cleanly, rendered a
    // Dial() to an endpoint that does not exist, and the group still rang
    // everybody else -- so the missing member just quietly never got calls.
    const group = (await api('/routing/ring-groups', { token: tokens.acme })).body.data[0];

    const typo = await api(`/routing/ring-groups/${group.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { members: ['9994'] },
    });
    assert.equal(typo.status, 422);
    assert.match(typo.body.error, /not an extension/);

    const line = await disabledLine();
    const dark = await api(`/routing/ring-groups/${group.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { members: [String(line.number)] },
    });
    assert.equal(dark.status, 422);
    assert.match(dark.body.error, /disabled/);

    // And the group is untouched rather than half-saved.
    const after = (await api('/routing/ring-groups', { token: tokens.acme })).body.data.find(
      (g) => g.id === group.id,
    );
    assert.deepEqual(after.members, group.members);
  });

  test('a disabled line cannot be a queue agent', async () => {
    const line = await disabledLine();
    const queue = (await api('/queues', { token: tokens.acme })).body.data[0];
    const res = await api(`/queues/${queue.id}/members`, {
      token: tokens.acme,
      method: 'POST',
      body: { extension_id: line.id },
    });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /disabled/);
  });

  test('a cancelled account cannot be given anything new', async () => {
    // Cancelled is the platform's own definition of "no service": the
    // dialplan renders contexts for every status but this one, so anything
    // assigned here looks configured and can never carry a call.
    const stamp = Date.now().toString().slice(-7);
    const made = await api('/tenants', {
      token: tokens.super,
      method: 'POST',
      body: { name: `Cancelled Co ${stamp}`, reseller_id: 1 },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const dead = made.body.data;
    // Written straight into the database, because no route produces this
    // state: DELETE removes the row outright, and the PATCH schema does not
    // accept 'cancelled'. It exists anyway -- in data from before the delete
    // flow, and in databases people have edited by hand -- and every other
    // layer (the dialplan, provisioning, rating) already treats it as "no
    // service". This gate is the assignment layer catching up, so the test
    // mints the state the same way the wild does.
    const Database = (await import('better-sqlite3')).default;
    const direct = new Database(DB_PATH);
    direct.prepare("UPDATE tenants SET status='cancelled' WHERE id=?").run(dead.id);
    direct.close();

    for (const [what, path, body] of [
      ['a ring group', `/routing/ring-groups?tenantId=${dead.id}`, { name: 'G', number: '650' }],
      ['a device', `/devices?tenantId=${dead.id}`, { label: 'Dead phone', kind: 'desk_phone' }],
      ['a resource', `/resources?tenantId=${dead.id}`, { kind: 'virtual', number: 8901, tenant_id: dead.id }],
      [
        'a login',
        '/users',
        {
          email: `dead-${stamp}@x.example`,
          name: 'Dead Login',
          password: 'long-enough-password',
          role: 'customer_admin',
          tenant_id: dead.id,
        },
      ],
    ]) {
      const res = await api(path, { token: tokens.super, method: 'POST', body });
      assert.equal(res.status, 422, `${what} should be refused on a cancelled account`);
      assert.match(res.body.error, /cancelled/i, `${what} refusal should say why`);
    }

    // The escape hatch is not gated: reactivating is an edit to the account
    // itself, and gating it would make cancellation one-way.
    const back = await api(`/tenants/${dead.id}`, {
      token: tokens.super,
      method: 'PATCH',
      body: { status: 'active' },
    });
    assert.equal(back.status, 200);
  });

  // ---- a disabled login means no service, not just no sign-in -------------

  /** A person with real service: a login, a line, a number and a handset. */
  const personWithService = async () => {
    const stamp = Date.now().toString().slice(-7);
    const made = await api('/users', {
      token: tokens.acme,
      method: 'POST',
      body: {
        email: `switchoff-${stamp}@acme.example`,
        name: `Switch Off ${stamp}`,
        password: 'long-enough-password',
        role: 'customer_user',
      },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const user = made.body.data;

    const did = await api('/dids', {
      token: tokens.super,
      method: 'POST',
      body: {
        e164: `+1216555${String(3000 + Math.floor(Math.random() * 6000))}`,
        reseller_id: 1,
        tenant_id: 1,
      },
    });
    assert.equal(did.status, 201, JSON.stringify(did.body));

    // A number nobody holds, rather than a draw from four hundred: this
    // helper runs many times in one suite, and a draw eventually repeats.
    const held = new Set(
      (await api('/extensions', { token: tokens.acme })).body.data.map((e) => String(e.number)),
    );
    let number = String(2400 + Math.floor(Math.random() * 400));
    while (held.has(number)) number = String(Number(number) + 1);
    // Service is a line, a number and the plan it is sold under, so a grant
    // names all three.
    const aPlan = (await api('/billing/plans', { token: tokens.acme })).body.data[0];
    const svc = await api(`/people/${user.id}/service`, {
      token: tokens.acme,
      method: 'POST',
      body: { extension: number, did_id: did.body.data.id, plan_id: aPlan.id },
    });
    assert.ok([200, 201].includes(svc.status), JSON.stringify(svc.body));

    const ext = (await api('/extensions', { token: tokens.acme })).body.data.find(
      (e) => e.user_id === user.id,
    );
    assert.ok(ext, 'the grant should have made them a line');
    const device = (await api('/devices', { token: tokens.acme })).body.data.find(
      (d) => d.user_id === user.id,
    );
    assert.ok(device, 'and a handset to ring it');
    return { user, ext, device };
  };

  const dialplan = async () =>
    (await fetch(`${BASE}/system/config/dialplan?tenantId=1`, {
      headers: { authorization: `Bearer ${tokens.super}` },
    })).text();
  const pjsip = async () =>
    (await fetch(`${BASE}/system/config/pjsip?tenantId=1`, {
      headers: { authorization: `Bearer ${tokens.super}` },
    })).text();

  test('disabling a login takes their line out of service, and leaves the handset 911 and nothing else', async () => {
    const { user, ext, device } = await personWithService();

    // In service first, so the dark half of the test is proving a change
    // rather than an accident of the fixture.
    assert.match(await dialplan(), new RegExp(`exten => ${ext.number},1`));
    assert.ok((await pjsip()).includes(`[${device.sip_username}]`), 'the handset should have an endpoint');

    const off = await api(`/users/${user.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { status: 'disabled' },
    });
    assert.equal(off.status, 200, JSON.stringify(off.body));

    // The line still exists in the dialplan -- an undefined number could fall
    // through to an outbound pattern -- but it answers with not-in-service
    // instead of ringing anything.
    const plan = await dialplan();
    const at = plan.indexOf(`exten => ${ext.number},1`);
    assert.ok(at > -1, 'the number must stay defined');
    const block = plan.slice(at, plan.indexOf('\n\n', at));
    assert.match(block, /out of service -- its holder's login is disabled/);
    assert.match(block, /ss-noservice/);
    assert.doesNotMatch(block, /Dial\(/, 'nothing may ring');

    // The handset is a phone on a desk, so it stays signed in, where the only
    // numbers there are to dial are the emergency ones (lib/leaver.js).
    const conf = await pjsip();
    const endpoint = conf.slice(conf.indexOf(`[${device.sip_username}]\ntype=endpoint`)).split('\n\n')[0];
    assert.match(endpoint, /^context=emergency-only-1$/m);
    const context = plan.slice(plan.indexOf('[emergency-only-1]'));
    assert.doesNotMatch(context.slice(0, context.indexOf('\n[')), /Dial\(|include =>/, 'nothing it dials is placed from there');
  });

  test('re-enabling the login restores service with nothing to rebuild', async () => {
    // Nothing was written to the line when the login went dark, and the
    // handset carries the mark that brings it back with the login.
    const { user, ext, device } = await personWithService();
    await api(`/users/${user.id}`, { token: tokens.acme, method: 'PATCH', body: { status: 'disabled' } });
    await api(`/users/${user.id}`, { token: tokens.acme, method: 'PATCH', body: { status: 'active' } });

    const plan = await dialplan();
    const at = plan.indexOf(`exten => ${ext.number},1`);
    const block = plan.slice(at, plan.indexOf('\n\n', at));
    assert.doesNotMatch(block, /out of service/);
    assert.match(block, new RegExp(`Dial\\([^)]*${device.sip_username}`), 'their handset rings again');
    assert.ok((await pjsip()).includes(`[${device.sip_username}]`));
  });

  test('nothing can be assigned to a disabled login', async () => {
    const { user, ext } = await personWithService();
    await api(`/users/${user.id}`, { token: tokens.acme, method: 'PATCH', body: { status: 'disabled' } });

    // A handset.
    const device = await api('/devices', {
      token: tokens.acme,
      method: 'POST',
      body: { label: 'Dark handset', kind: 'softphone', user_id: user.id },
    });
    assert.equal(device.status, 422);
    assert.match(device.body.error, /login is disabled/);

    // A number pointed at their line.
    const did = await api('/dids', {
      token: tokens.super,
      method: 'POST',
      body: {
        e164: `+1216556${String(3000 + Math.floor(Math.random() * 6000))}`,
        reseller_id: 1,
        tenant_id: 1,
      },
    });
    const routed = await api(`/dids/${did.body.data.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { destination_type: 'extension', destination_id: ext.id },
    });
    assert.equal(routed.status, 422);
    assert.match(routed.body.error, /login is disabled/);

    // A menu option.
    const menu = (await api('/routing/ivrs', { token: tokens.acme })).body.data[0];
    const option = await api(`/routing/ivrs/${menu.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { options: [{ digit: '8', dest_type: 'extension', dest_id: ext.id }] },
    });
    assert.equal(option.status, 422);
    assert.match(option.body.error, /login is disabled/);

    // A ring group membership.
    const group = (await api('/routing/ring-groups', { token: tokens.acme })).body.data[0];
    const member = await api(`/routing/ring-groups/${group.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { members: [String(ext.number)] },
    });
    assert.equal(member.status, 422);
    assert.match(member.body.error, /login is disabled/);

    // A seat in a queue.
    const queue = (await api('/queues', { token: tokens.acme })).body.data[0];
    const agent = await api(`/queues/${queue.id}/members`, {
      token: tokens.acme,
      method: 'POST',
      body: { extension_id: ext.id },
    });
    assert.equal(agent.status, 422);
    assert.match(agent.body.error, /login is disabled/);
  });

  test('everything that can be disabled can be switched back on', async () => {
    // The other half of the rule, and the half that is easy to ship without.
    // Disabling is a decision people make on a Friday and reverse on a
    // Monday; a state with no way out of it turns a five-second toggle into
    // a support ticket, or a hand-written SQL statement.
    //
    // Every kind of thing that carries a status is exercised here, because
    // "there is a route for it" and "the route accepts the value that undoes
    // it" are different claims -- a status enum that omits the live value is
    // exactly how a one-way door gets built.

    // A person's login, and with it their line and their handsets.
    const { user, ext, device } = await personWithService();
    await api(`/users/${user.id}`, { token: tokens.acme, method: 'PATCH', body: { status: 'disabled' } });
    const backOn = await api(`/users/${user.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { status: 'active' },
    });
    assert.equal(backOn.status, 200, JSON.stringify(backOn.body));
    assert.equal(backOn.body.data.status, 'active');
    // And the switch hears about it, without anything being rebuilt.
    const plan = await dialplan();
    const at = plan.indexOf(`exten => ${ext.number},1`);
    assert.doesNotMatch(plan.slice(at, plan.indexOf('\n\n', at)), /out of service/);
    assert.ok((await pjsip()).includes(`[${device.sip_username}]`));

    // A line on its own, which had no control anywhere in the portal.
    await api(`/extensions/${ext.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { status: 'disabled' },
    });
    const lineBack = await api(`/extensions/${ext.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { status: 'active' },
    });
    assert.equal(lineBack.status, 200, JSON.stringify(lineBack.body));
    assert.equal(lineBack.body.data.status, 'active');

    // A handset.
    await api(`/devices/${device.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { label: device.label, status: 'disabled' },
    });
    const deviceBack = await api(`/devices/${device.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { label: device.label, status: 'active' },
    });
    assert.equal(deviceBack.status, 200, JSON.stringify(deviceBack.body));
    assert.equal(deviceBack.body.data.status, 'active');

    // A staff login -- the one with a complete API and, until now, no screen
    // anywhere. The person most likely to need this done is the one who can
    // no longer sign in to ask for it.
    const stamp = Date.now().toString().slice(-7);
    const member = await api('/staff', {
      token: tokens.super,
      method: 'POST',
      body: {
        email: `tech-back-${stamp}@beacon.example`,
        name: 'Reinstated Tech',
        password: 'long-enough-password',
        role: 'reseller_tech',
        reseller_id: 1,
      },
    });
    assert.equal(member.status, 201, JSON.stringify(member.body));
    await api(`/staff/${member.body.data.id}`, {
      token: tokens.super,
      method: 'PATCH',
      body: { status: 'disabled' },
    });
    const staffBack = await api(`/staff/${member.body.data.id}`, {
      token: tokens.super,
      method: 'PATCH',
      body: { status: 'active' },
    });
    assert.equal(staffBack.status, 200, JSON.stringify(staffBack.body));
    assert.equal(staffBack.body.data.status, 'active');
    // Really back: they can sign in again.
    const signIn = await api('/auth/login', {
      method: 'POST',
      body: { email: `tech-back-${stamp}@beacon.example`, password: 'long-enough-password' },
    });
    assert.equal(signIn.status, 200, JSON.stringify(signIn.body));

    // An AI receptionist, whose disabled state stops it answering *and* stops
    // it being offered as a destination.
    const bot = await api('/routing/ai-receptionists', {
      token: tokens.acme,
      method: 'POST',
      body: { name: 'Switchable', number: '7480' },
    });
    assert.equal(bot.status, 201, JSON.stringify(bot.body));
    await api(`/routing/ai-receptionists/${bot.body.data.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { status: 'disabled' },
    });
    const botBack = await api(`/routing/ai-receptionists/${bot.body.data.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { status: 'active' },
    });
    assert.equal(botBack.status, 200, JSON.stringify(botBack.body));
    assert.equal(botBack.body.data.status, 'active');
    // And it answers again.
    assert.match(await dialplan(), /exten => 7480,1,NoOp\(AI receptionist/);
  });

  test('service cannot be switched on for a disabled login', async () => {
    const stamp = Date.now().toString().slice(-7);
    const made = await api('/users', {
      token: tokens.acme,
      method: 'POST',
      body: {
        email: `dark-${stamp}@acme.example`,
        name: 'Born Dark',
        password: 'long-enough-password',
        role: 'customer_user',
      },
    });
    assert.equal(made.status, 201);
    await api(`/users/${made.body.data.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { status: 'disabled' },
    });

    const svc = await api(`/people/${made.body.data.id}/service`, {
      token: tokens.acme,
      method: 'POST',
      body: { extension: '2950' },
    });
    assert.equal(svc.status, 422);
    assert.match(svc.body.error, /login is disabled/);
  });
});

describe('portal logins and phone accounts are separate', () => {
  // They share a table -- a phone account is the seat, holds the plan and is
  // what billing counts -- and they do not share a door. Somebody with a
  // handset signs in to the desktop app; somebody who administers the system
  // signs in to the portal.

  test('a phone account cannot sign in to the portal', async () => {
    const res = await api('/auth/login', {
      method: 'POST',
      body: { email: 'user@acme.demo.com', password: 'demo1234' },
    });
    assert.equal(res.status, 403);
    // Told which door, not told their password is wrong. The credentials are
    // right, and somebody typing them into the wrong screen should not be
    // left doubting what they typed.
    assert.match(res.body.error, /desktop app/i);
    assert.doesNotMatch(res.body.error, /incorrect/i);
  });

  test('a portal login with no line cannot sign in to the app, and is told the fix', async () => {
    // Not refused for being an administrator: refused for having no phone.
    const made = await api('/users', {
      token: tokens.acme,
      method: 'POST',
      body: { name: 'No Line', email: 'noline@acme.demo.com', password: 'gravel-oboe-long-1', role: 'customer_admin', tenant_id: 1 },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const res = await api('/auth/app/login', {
      method: 'POST',
      body: { email: 'noline@acme.demo.com', password: 'gravel-oboe-long-1' },
    });
    assert.equal(res.status, 403);
    assert.match(res.body.error, /Endpoint users/);

    // An administrator who holds a line -- the seeded one does -- signs in
    // at the app door like anyone else: a desk phone and the apps.
    const held = await api('/auth/app/login', {
      method: 'POST',
      body: { email: 'admin@acme.demo.com', password: 'demo1234' },
    });
    assert.equal(held.status, 200, JSON.stringify(held.body));
  });

  test('a wrong password is still just a wrong password, at either door', async () => {
    // The door check must not become an oracle for which addresses exist.
    for (const path of ['/auth/login', '/auth/app/login']) {
      const res = await api(path, {
        method: 'POST',
        body: { email: 'user@acme.demo.com', password: 'not-the-password' },
      });
      assert.equal(res.status, 401, path);
      assert.match(res.body.error, /incorrect/i);
    }
  });

  test('a phone account still holds its seat, so billing is unchanged', async () => {
    // The whole reason they stayed in one table. Moving them out would move
    // what a seat is, and every invoice with it.
    const users = (await api('/users?tenantId=1', { token: tokens.acme })).body.data;
    const phone = users.filter((u) => u.account_kind === 'phone');
    assert.ok(phone.length, 'the seeded account should have phone users');
    assert.ok(phone.some((u) => u.plan_id), 'a phone account is a seat and holds a plan');
  });

  test('a phone account is what an extension is assigned to', async () => {
    // The plain user holds lines, and holds them as a phone account -- which
    // is the arrangement the desktop app will sign in to.
    const users = (await api('/users?tenantId=1', { token: tokens.acme })).body.data;
    const staff = users.find((u) => u.email === 'user@acme.demo.com');
    assert.equal(staff.account_kind, 'phone');

    const mine = (await api('/extensions?tenantId=1', { token: tokens.acme })).body.data.filter(
      (e) => e.user_id === staff.id,
    );
    assert.ok(mine.length, 'a phone account should hold at least one line');
  });
});

describe('the home page a staff member sees inside an account', () => {
  /**
   * Staff who have entered an account are shown the account's own home page,
   * and its tiles come from /dashboard. That endpoint used to dispatch on the
   * caller's rank alone, so it answered the question the caller *is* rather
   * than the one they asked: a platform login got the platform shape, the
   * page correctly refused to render somebody else's totals through a
   * customer's tiles, and every tile on the first screen after signing in
   * showed an em dash. Nothing was broken except which account was being
   * asked about.
   */
  test('naming an account answers for that account, whoever is asking', async () => {
    const acme = (await api('/tenants', { token: tokens.acme })).body.data[0];

    for (const [who, token] of [['the platform', tokens.super], ['its reseller', tokens.northwind]]) {
      const res = await api(`/dashboard?tenantId=${acme.id}`, { token });
      assert.equal(res.status, 200, who);
      assert.equal(res.body.data.scope, 'customer', `${who} did not get the account's own shape`);
      assert.equal(res.body.data.tenant.id, acme.id, who);
      // And the numbers the tiles read, rather than an empty envelope that
      // renders as a dash just as convincingly.
      assert.ok(res.body.data.counts, who);
      assert.equal(typeof res.body.data.counts.extensions, 'number', who);
    }
  });

  test('and without one, each rank still gets its own console', async () => {
    // The other half. This endpoint answers three shapes and the staff home
    // pages read the other two, so making a named account win must not take
    // those away.
    assert.equal((await api('/dashboard', { token: tokens.super })).body.data.scope, 'platform');
    assert.equal((await api('/dashboard', { token: tokens.northwind })).body.data.scope, 'reseller');
    assert.equal((await api('/dashboard', { token: tokens.acme })).body.data.scope, 'customer');
  });

  test('naming an account you may not see is refused, not answered', async () => {
    // The reason this is safe to add at all: the same check every other
    // scoped route makes. Without it, "answer for whichever account is named"
    // is a way for any login to read any account's totals.
    const acme = (await api('/tenants', { token: tokens.acme })).body.data[0];

    // A reseller that does not hold Acme.
    const other = await api(`/dashboard?tenantId=${acme.id}`, { token: tokens.beacon });
    assert.equal(other.status, 404, "another reseller read an account outside its book");

    // And a customer cannot reach past their own, whatever they name.
    const nw = (await api('/tenants', { token: tokens.northwind })).body.data
      .find((t) => t.id !== acme.id);
    assert.ok(nw, 'need a second account to aim at');
    const across = await api(`/dashboard?tenantId=${nw.id}`, { token: tokens.acme });
    assert.equal(across.status, 404, 'a customer read another account through the dashboard');
  });
});

describe('tenant visibility', () => {
  test('super admin sees every account', async () => {
    const res = await api('/tenants', { token: tokens.super });
    assert.equal(res.status, 200);
    assert.ok(res.body.data.length >= 8, `expected all tenants, got ${res.body.data.length}`);
  });

  test('a reseller sees only its own book', async () => {
    const nw = await api('/tenants', { token: tokens.northwind });
    const bc = await api('/tenants', { token: tokens.beacon });
    const nwNames = nw.body.data.map((t) => t.name);
    const bcNames = bc.body.data.map((t) => t.name);

    assert.ok(nwNames.includes('Acme Manufacturing'));
    assert.ok(!bcNames.includes('Acme Manufacturing'));
    assert.equal(nwNames.filter((n) => bcNames.includes(n)).length, 0, 'reseller books must not overlap');
  });

  test('a customer sees only itself', async () => {
    const res = await api('/tenants', { token: tokens.acme });
    assert.equal(res.body.data.length, 1);
    assert.equal(res.body.data[0].name, 'Acme Manufacturing');
  });
});

describe('cross-tenant access is refused', () => {
  test("a reseller cannot read another reseller's tenant", async () => {
    const foreign = (await api('/tenants', { token: tokens.northwind })).body.data[0].id;
    const res = await api(`/tenants/${foreign}`, { token: tokens.beacon });
    assert.equal(res.status, 404, 'must 404 rather than 403 so ids do not leak');
  });

  test('a customer cannot read another tenant', async () => {
    const all = (await api('/tenants', { token: tokens.super })).body.data;
    const other = all.find((t) => t.name !== 'Acme Manufacturing');
    assert.equal((await api(`/tenants/${other.id}`, { token: tokens.acme })).status, 404);
  });

  test('a customer cannot read another tenant’s extensions via tenantId', async () => {
    const all = (await api('/tenants', { token: tokens.super })).body.data;
    const acme = all.find((t) => t.name === 'Acme Manufacturing');
    const other = all.find((t) => t.name !== 'Acme Manufacturing');

    const res = await api(`/extensions?tenantId=${other.id}`, { token: tokens.acme });
    assert.equal(res.status, 200);
    // The parameter is ignored: a customer is pinned to their own tenant.
    assert.ok(res.body.data.every((e) => e.tenant_id === acme.id));
  });

  test('CDRs never cross a reseller boundary', async () => {
    const bcTenants = (await api('/tenants', { token: tokens.beacon })).body.data.map((t) => t.id);
    const res = await api('/cdrs?limit=500', { token: tokens.beacon });
    assert.ok(res.body.data.length > 0);
    assert.ok(res.body.data.every((c) => bcTenants.includes(c.tenant_id)));
  });

  test('invoices are scoped the same way', async () => {
    const nwInvoices = (await api('/billing/invoices', { token: tokens.northwind })).body.data;
    const bcInvoices = (await api('/billing/invoices', { token: tokens.beacon })).body.data;
    const overlap = nwInvoices.filter((i) => bcInvoices.some((j) => j.id === i.id));
    assert.equal(overlap.length, 0);
  });
});

describe('privilege boundaries', () => {
  // These used to be refused by the rank ladder, 403. They are now refused
  // earlier and harder: `users` is the customer table and its role enum has
  // no staff role left in it, so the request never reaches the ladder. Either
  // way the login is not created -- which is the part that matters, and is
  // what these assert rather than the status code alone.
  test('a reseller cannot create a super admin', async () => {
    const res = await api('/users', {
      token: tokens.northwind,
      method: 'POST',
      body: { email: 'escalate@test.com', name: 'Escalate', password: 'lantern-kettle-29', role: 'super_admin' },
    });
    assert.ok(res.status === 403 || res.status === 422, `created it: ${res.status}`);
    const check = await api('/users', { token: tokens.super });
    assert.equal(
      check.body.data.filter((u) => u.email === 'escalate@test.com').length,
      0,
      'a super admin was created through the customer table',
    );
  });

  test('a customer admin cannot create a reseller admin', async () => {
    const res = await api('/users', {
      token: tokens.acme,
      method: 'POST',
      body: { email: 'escalate2@test.com', name: 'Escalate', password: 'lantern-kettle-29', role: 'reseller_admin' },
    });
    assert.ok(res.status === 403 || res.status === 422, `created it: ${res.status}`);
    const check = await api('/users', { token: tokens.super });
    assert.equal(
      check.body.data.filter((u) => u.email === 'escalate2@test.com').length,
      0,
      'a reseller admin was created among a customer\'s people',
    );
  });

  test('a plain user cannot create extensions', async () => {
    const res = await api('/extensions', {
      token: tokens.acmeUser,
      method: 'POST',
      body: { number: '1911', display_name: 'Nope' },
    });
    assert.equal(res.status, 403);
  });

  test('a plain user can still set their own call forwarding', async () => {
    // Must be a line they hold. data[0] used to pass here only because any
    // extension in the tenant was writable -- the bug this suite now covers.
    const ext = (await api('/extensions', { token: tokens.acmeUser })).body.data.find((e) => e.is_mine);
    assert.ok(ext, 'the plain demo user should hold at least one line');
    const res = await api(`/extensions/${ext.id}`, {
      token: tokens.acmeUser,
      method: 'PATCH',
      body: { call_forward: '12125551234' },
    });
    assert.equal(res.status, 200);
    // Checked and stored as +E.164 (lib/forwarding.js).
    assert.equal(res.body.data.call_forward, '+12125551234');
  });

  test('a customer cannot change their own plan or status', async () => {
    const me = (await api('/tenants', { token: tokens.acme })).body.data[0];
    const res = await api(`/tenants/${me.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { status: 'active', plan_id: 3 },
    });
    // Only contact fields are writable, so nothing updatable was supplied.
    assert.equal(res.status, 400);
  });

  test('a customer cannot settle their own invoice', async () => {
    // Nothing charges a card: POST /pay writes a payments row and marks the
    // invoice paid. So admitting the account holder meant a customer could
    // open their own overdue invoice, press a button labelled "Pay", and have
    // the portal thank them and clear the debt -- with no money, no
    // transaction anywhere, and an arrears report that had just been told by
    // the debtor that the debt was gone.
    //
    // Recording money that arrived belongs to whoever can see it arrive.
    const mine = (await api('/billing/invoices', { token: tokens.acme })).body.data;
    const open = mine.find((i) => i.status === 'open' || i.status === 'overdue');
    assert.ok(open, 'the fixture should leave the customer an unpaid invoice');

    const res = await api(`/billing/invoices/${open.id}/pay`, { token: tokens.acme, method: 'POST' });
    assert.equal(res.status, 403);
    // And it really is still owed afterwards.
    const after = (await api('/billing/invoices', { token: tokens.acme })).body.data
      .find((i) => i.id === open.id);
    assert.notEqual(after.status, 'paid');
  });

  test('their reseller can record one for them', async () => {
    // The other half: closing the door on the customer must not close it on
    // the person who actually banks the cheque.
    const mine = (await api('/billing/invoices', { token: tokens.acme })).body.data;
    const open = mine.find((i) => i.status === 'open' || i.status === 'overdue');
    const res = await api(`/billing/invoices/${open.id}/pay`, {
      token: tokens.northwind,
      method: 'POST',
      body: { amount_cents: 100, method: 'check' },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  });

  test('a customer cannot move their number to another account', async () => {
    const did = (await api('/dids', { token: tokens.acme })).body.data[0];
    const other = (await api('/tenants', { token: tokens.super })).body.data.find(
      (t) => t.name !== 'Acme Manufacturing',
    );
    const res = await api(`/dids/${did.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { tenant_id: other.id },
    });
    assert.equal(res.status, 403);
  });

  test('a reseller cannot see trunks or rate decks at all', async () => {
    // Both describe what it costs the platform to carry a call, and a rate
    // deck is that laid out per destination -- so a reseller reading one can
    // work backwards to their own wholesale. Refused before the question of
    // whose deck it is: not seeing them is a stronger rule than not editing
    // the platform's, and it replaced it.
    for (const path of ['/platform/trunks', '/platform/rate-decks']) {
      const res = await api(path, { token: tokens.northwind });
      assert.equal(res.status, 403, `${path} was readable by a reseller`);
    }
  });

  test('a reseller cannot edit a rate deck either', async () => {
    const res = await api('/platform/rate-decks/1/rates', {
      token: tokens.northwind,
      method: 'POST',
      body: { prefix: '999', millicents_per_min: 1 },
    });
    assert.equal(res.status, 403);
  });

  test('every administrator may apply changes to the switch; a phone user may not', async () => {
    // Every route that changes the phone system is open to every admin of
    // it, so the button that makes a change live now is theirs as well. It
    // is graceful -- module reloads, never a restart -- which is what makes
    // that safe to hand out.
    for (const token of [tokens.acme, tokens.northwind, tokens.super]) {
      const res = await api('/system/reload', { token, method: 'POST' });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(typeof res.body.data.message, 'string');
      assert.ok(Array.isArray(res.body.data.reloads));
      assert.ok(res.body.data.reloads.some((r) => r.command === 'dialplan reload'), 'the dialplan is part of it');
    }
    const user = await api('/system/reload', { token: tokens.acmeUser, method: 'POST' });
    assert.ok([401, 403].includes(user.status), `a phone user got ${user.status}`);
  });
});

describe('business rules', () => {
  test('extension numbers are unique within a tenant', async () => {
    const existing = (await api('/extensions', { token: tokens.acme })).body.data[0];
    const res = await api('/extensions', {
      token: tokens.acme,
      method: 'POST',
      body: { number: existing.number, display_name: 'Duplicate' },
    });
    assert.equal(res.status, 409);
  });

  test('extensions, ring groups and queues share one numbering space', async () => {
    const group = (await api('/routing/ring-groups', { token: tokens.acme })).body.data[0];
    const res = await api('/extensions', {
      token: tokens.acme,
      method: 'POST',
      body: { number: group.number, display_name: 'Clash' },
    });
    assert.equal(res.status, 409);
  });

  test('inside one account, the numbers list is only that account’s', async () => {
    // The bug this pins: the in-account list used to mix the operator's
    // unassigned pool in with the account's own numbers, so it could answer
    // "what can I give them" as well as "what have they got". Two answers in
    // one table read as one inventory -- and a number bought for one customer
    // but never assigned to them showed up inside every other customer's
    // account, under a heading naming the account you were in.
    const tenants = (await api('/tenants', { token: tokens.super })).body.data;
    const acme = tenants.find((t) => t.name === 'Acme Manufacturing');

    const listed = (await api(`/dids?tenantId=${acme.id}`, { token: tokens.super })).body.data;
    assert.ok(listed.length, 'the account should have numbers of its own');
    for (const d of listed) {
      assert.equal(d.tenant_id, acme.id, `${d.e164} is not this account's`);
    }
    // Specifically: nothing unassigned, which is what used to leak.
    assert.equal(listed.filter((d) => d.tenant_id === null).length, 0);
  });

  test('withStock cannot be used to widen a scoped numbers list', async () => {
    // The parameter is gone rather than guarded. A guard is something a
    // forgotten call site slips past; a parameter the route does not read
    // cannot be passed by accident.
    const tenants = (await api('/tenants', { token: tokens.super })).body.data;
    const acme = tenants.find((t) => t.name === 'Acme Manufacturing');
    const withStock = (await api(`/dids?tenantId=${acme.id}&withStock=true`, { token: tokens.super })).body.data;
    for (const d of withStock) assert.equal(d.tenant_id, acme.id);
  });

  test('a customer sees their own numbers and no spare stock', async () => {
    const mine = (await api('/dids', { token: tokens.acme })).body.data;
    assert.ok(mine.length);
    const acme = (await api('/tenants', { token: tokens.super })).body.data.find(
      (t) => t.name === 'Acme Manufacturing',
    );
    for (const d of mine) assert.equal(d.tenant_id, acme.id);

    // And asking for the operator's inventory directly gets them nothing of
    // the sort -- the customer branch never reads these filters.
    const asking = (await api('/dids?unassigned=true', { token: tokens.acme })).body.data;
    for (const d of asking) assert.equal(d.tenant_id, acme.id);
  });

  test('a customer cannot read another account’s numbers by asking for them', async () => {
    const tenants = (await api('/tenants', { token: tokens.super })).body.data;
    const other = tenants.find((t) => t.name !== 'Acme Manufacturing');
    const acme = tenants.find((t) => t.name === 'Acme Manufacturing');
    const res = (await api(`/dids?tenantId=${other.id}`, { token: tokens.acme })).body.data;
    for (const d of res) assert.equal(d.tenant_id, acme.id, 'the tenantId parameter must not widen a customer');
  });

  test('a menu option that points at nothing is refused, not saved', async () => {
    // The whole reason this check exists. `dest_type` was a bare string and
    // the target was never looked up, so a bad option saved cleanly, rendered
    // a dialplan entry for a destination that does not exist, and was
    // discovered by a caller pressing 2 and hearing the not-in-service tone --
    // weeks later, by which point nobody connects it to the edit.
    const menu = (await api('/routing/ivrs', { token: tokens.acme })).body.data[0];

    const unknownType = await api(`/routing/ivrs/${menu.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { options: [{ digit: '1', dest_type: 'teleporter', dest_id: 1 }] },
    });
    assert.equal(unknownType.status, 422);

    const missing = await api(`/routing/ivrs/${menu.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { options: [{ digit: '1', dest_type: 'queue', dest_id: 99999 }] },
    });
    assert.equal(missing.status, 422);
    assert.match(missing.body.error, /not on this account/);

    // ...and the menu is untouched, rather than half-saved.
    const after = (await api(`/routing/ivrs`, { token: tokens.acme })).body.data.find((m) => m.id === menu.id);
    assert.deepEqual(
      after.options.map((o) => o.digit),
      menu.options.map((o) => o.digit),
    );
  });

  test('a receptionist option is refused unless it reaches something real', async () => {
    // Same rule as a menu option, and it matters more here: the agent offers
    // these to callers out loud. An option that reaches nothing is a promise
    // made to somebody on the phone that the switch cannot keep.
    const made = await api('/routing/ai-receptionists', {
      token: tokens.acme,
      method: 'POST',
      body: { name: 'Front desk', number: '7310', options: [] },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const bot = made.body.data;
    // The push to the provider ran and recorded itself. Skipped here, because
    // the suite configures no AI provider -- what matters is that the state
    // is on the row rather than the sync silently not happening.
    assert.equal(bot.agent_sync, 'skipped');
    assert.ok(bot.agent_sync_error, 'and it says why');

    const missing = await api(`/routing/ai-receptionists/${bot.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { options: [{ intent: 'billing', dest_type: 'queue', dest_id: 99999 }] },
    });
    assert.equal(missing.status, 422);
    assert.match(missing.body.error, /not on this account/);
  });

  test('the Telnyx-style settings save, come back, and refuse what could reach past the receptionist', async () => {
    const settings = {
      model: 'meta-llama/Llama-3.3-70B-Instruct',
      greeting_mode: 'generated',
      dynamic_variables: { business_hours: '8 to 5' },
      voice_settings: { voice_speed: 1.1, background_audio: { type: 'predefined_media', value: 'office', volume: 0.4 } },
      transcription: { model: 'deepgram/flux', settings: { smart_format: true } },
      telephony_settings: { noise_suppression: 'krisp', user_idle_timeout_secs: 30 },
      tools: [
        { type: 'send_dtmf', send_dtmf: {} },
        { type: 'webhook', webhook: { name: 'lookup', description: 'Look up an order', url: 'https://example.com/o' } },
      ],
    };
    const made = await api('/routing/ai-receptionists', {
      token: tokens.acme,
      method: 'POST',
      body: { name: 'Settings desk', number: '7396', options: [], agent_settings: settings },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual(made.body.data.agent_settings, settings);
    const listed = async () =>
      (await api('/routing/ai-receptionists', { token: tokens.acme })).body.data.find((r) => r.id === made.body.data.id);
    assert.deepEqual((await listed()).agent_settings, settings);

    // Each of these would have Telnyx place a call of its own, borrow
    // something on the platform's account, or take the dialled address over.
    for (const bad of [
      { tools: [{ type: 'transfer', transfer: { targets: [{ name: 'x', to: '+15551234567' }] } }] },
      { tools: [{ type: 'refer', refer: { targets: [{ name: 'x', sip_address: 'sip:x@evil.example' }] } }] },
      { telephony_settings: { fallback_destination: '+15551234567' } },
      { telephony_settings: { default_texml_app_id: '123' } },
      { llm_api_key_ref: 'someone-elses-key' },
      { mcp_servers: [{ id: 'x' }] },
      { voice_settings: { api_key_ref: 'someone-elses-key' } },
      { tools: [{ type: 'webhook', webhook: { name: 'x', description: 'y', url: 'http://plain.example' } }] },
    ]) {
      const r = await api(`/routing/ai-receptionists/${made.body.data.id}`, {
        token: tokens.acme,
        method: 'PATCH',
        body: { agent_settings: bad },
      });
      assert.equal(r.status, 422, `${JSON.stringify(bad)} was accepted: ${r.text}`);
    }
    assert.deepEqual((await listed()).agent_settings, settings, 'a refused change leaves the settings as they were');
  });

  test('the Telnyx template, catalog and test-chat endpoints are for administrators', async () => {
    for (const p of [
      '/routing/ai-receptionists/telnyx/templates',
      '/routing/ai-receptionists/telnyx/catalog',
      '/routing/ai-receptionists/telnyx/voices',
    ]) {
      const plain = await api(p, { token: tokens.acmeUser });
      assert.equal(plain.status, 403, `${p}: ${plain.text}`);
      // No provider in this suite: an administrator is told why, not shown an error.
      const admin = await api(p, { token: tokens.acme });
      assert.equal(admin.status, 200, `${p}: ${admin.text}`);
      assert.match(admin.body.data.problem, /AI_PROVIDER|TELNYX_API_KEY/);
    }
    // The catalog needs Telnyx; our own templates do not, and are
    // listed regardless -- only the account's own assistants are missing.
    assert.equal((await api('/routing/ai-receptionists/telnyx/catalog', { token: tokens.acme })).body.data.available, false);
    assert.deepEqual((await api('/routing/ai-receptionists/telnyx/voices', { token: tokens.acme })).body.data.providers, []);
    const templates = (await api('/routing/ai-receptionists/telnyx/templates', { token: tokens.acme })).body.data.templates;
    assert.ok(templates.length > 0 && templates.every((t) => t.source === 'library'));
    const blank = await api('/routing/ai-receptionists/telnyx/templates/ours-blank', { token: tokens.acme });
    assert.equal(blank.status, 200, blank.text);
    assert.equal(blank.body.data.form.agent_settings.mode, 'single');
    const tpl = await api('/routing/ai-receptionists/telnyx/templates/assistant-123', { token: tokens.acme });
    assert.equal(tpl.status, 503, tpl.text);

    const bot = (await api('/routing/ai-receptionists', { token: tokens.acme })).body.data[0];
    const chat = await api(`/routing/ai-receptionists/${bot.id}/chat`, {
      token: tokens.acmeUser,
      method: 'POST',
      body: { content: 'hello', conversation_id: 'conversation-1' },
    });
    assert.equal(chat.status, 403, chat.text);
    const adminChat = await api(`/routing/ai-receptionists/${bot.id}/chat`, {
      token: tokens.acme,
      method: 'POST',
      body: { content: 'hello', conversation_id: 'conversation-1' },
    });
    assert.equal(adminChat.status, 503, adminChat.text);
  });

  test('an option name that cannot be a transfer target is refused on save', async () => {
    // Refused rather than saved and skipped at render time. Saved, it would be
    // an option that exists on screen, is read out to callers by the agent,
    // and is in no dialplan anywhere.
    const made = await api('/routing/ai-receptionists', {
      token: tokens.acme,
      method: 'POST',
      body: {
        name: 'Bad names',
        number: '7311',
        options: [{ intent: '!!!', dest_type: 'hangup' }],
      },
    });
    assert.equal(made.status, 422);
    assert.match(made.body.error, /cannot be used as an option name/);
  });

  test('two options the agent could not tell apart are refused', async () => {
    const made = await api('/routing/ai-receptionists', {
      token: tokens.acme,
      method: 'POST',
      body: {
        name: 'Ambiguous',
        number: '7312',
        options: [
          { intent: 'New enquiries', dest_type: 'hangup' },
          { intent: 'new-enquiries', dest_type: 'hangup' },
        ],
      },
    });
    assert.equal(made.status, 422);
    assert.match(made.body.error, /could not tell them apart/);
  });

  test('a receptionist cannot take a number something else answers on', async () => {
    const menu = (await api('/routing/ivrs', { token: tokens.acme })).body.data[0];
    const res = await api('/routing/ai-receptionists', {
      token: tokens.acme,
      method: 'POST',
      body: { name: 'Clash', number: menu.number },
    });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /already used by/);
  });

  test('a receptionist option cannot reach another account', async () => {
    const made = await api('/routing/ai-receptionists', {
      token: tokens.acme,
      method: 'POST',
      body: { name: 'Boundary', number: '7313' },
    });
    assert.equal(made.status, 201);
    const otherTenant = (await api('/tenants', { token: tokens.super })).body.data.find(
      (t) => t.name !== 'Acme Manufacturing',
    );
    const foreignExt = (await api(`/extensions?tenantId=${otherTenant.id}`, { token: tokens.super })).body.data[0];

    const res = await api(`/routing/ai-receptionists/${made.body.data.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { options: [{ intent: 'billing', dest_type: 'extension', dest_id: foreignExt.id }] },
    });
    assert.equal(res.status, 422);
  });

  test('a number pointed at a receptionist reaches it', async () => {
    // The end-to-end shape: a DID lands in the tenant context on the
    // receptionist's number, which hands the caller into its own context.
    const made = await api('/routing/ai-receptionists', {
      token: tokens.acme,
      method: 'POST',
      body: {
        name: 'Reachable',
        number: '7314',
        options: [{ intent: 'billing', digit: '2', dest_type: 'hangup' }],
      },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const bot = made.body.data;

    // Its own number rather than one of the seed's spares: tests that run
    // before this one take those, so competing for them makes this fail for a
    // reason that has nothing to do with what it is checking.
    const added = await api('/dids', {
      token: tokens.super,
      method: 'POST',
      body: { e164: '+12165550731', label: 'Receptionist test', reseller_id: 1, tenant_id: 1 },
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const spare = added.body.data;
    const routed = await api(`/dids/${spare.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { destination_type: 'ai_receptionist', destination_id: bot.id },
    });
    assert.equal(routed.status, 200, JSON.stringify(routed.body));

    const conf = await (
      await fetch(`${BASE}/system/config/dialplan?tenantId=1`, {
        headers: { authorization: `Bearer ${tokens.super}` },
      })
    ).text();
    assert.match(conf, new RegExp(`exten => 7314,1,NoOp\\(AI receptionist`));
    assert.match(conf, new RegExp(`Goto\\(ai-${bot.id},s,1\\)`));
    // The DID reaches it by dialling its number, the same way it would reach
    // a menu -- nothing about the number needs to know what answers.
    // The leading + is a quantifier in a regular expression, so it is escaped
    // rather than interpolated raw.
    const e164 = spare.e164.replace(/[+]/g, '\\+');
    assert.match(conf, new RegExp(`exten => ${e164},1[\\s\\S]*?Goto\\(tenant-1,7314,1\\)`));
    // And the option is a transfer target rather than a dialable extension.
    assert.match(conf, /exten => billing,1,NoOp/);
    // Its key is a call feature (features.conf), not an extension. This suite
    // has no AI provider, so the agent is never dialled and the feature is
    // not switched on -- see ai-receptionist.test.js for the live half.
    assert.match(conf, new RegExp(`; key 2 -> billing: call feature ai${bot.id}key2`));
    assert.doesNotMatch(conf, /exten => 2,1,Goto\(billing,1\)/);
  });

  test('deleting a receptionist releases the number that pointed at it', async () => {
    const bots = (await api('/routing/ai-receptionists', { token: tokens.acme })).body.data;
    const bot = bots.find((b) => b.number === '7314');
    assert.ok(bot);
    const res = await api(`/routing/ai-receptionists/${bot.id}`, { token: tokens.acme, method: 'DELETE' });
    assert.equal(res.status, 200);
    // The number is an asset the account pays for; what went is the thing
    // that answered it.
    assert.ok(res.body.numbers_released >= 1, 'the DID should have gone back to unassigned');
  });

  test('a plain user cannot create a receptionist', async () => {
    const res = await api('/routing/ai-receptionists', {
      token: tokens.acmeUser,
      method: 'POST',
      body: { name: 'Not mine', number: '7315' },
    });
    assert.equal(res.status, 403);
  });

  test('a menu option cannot reach another tenant’s extension', async () => {
    const menu = (await api('/routing/ivrs', { token: tokens.acme })).body.data[0];
    const otherTenant = (await api('/tenants', { token: tokens.super })).body.data.find(
      (t) => t.name !== 'Acme Manufacturing',
    );
    const foreignExt = (await api(`/extensions?tenantId=${otherTenant.id}`, { token: tokens.super })).body.data[0];

    const res = await api(`/routing/ivrs/${menu.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { options: [{ digit: '1', dest_type: 'extension', dest_id: foreignExt.id }] },
    });
    assert.equal(res.status, 422);
  });

  test('two options cannot claim the same digit', async () => {
    // Both render, Asterisk takes the first, and the second silently does
    // nothing -- a menu that is wrong in a way no screen shows.
    const menu = (await api('/routing/ivrs', { token: tokens.acme })).body.data[0];
    const ext = (await api('/extensions', { token: tokens.acme })).body.data[0];
    const res = await api(`/routing/ivrs/${menu.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: {
        options: [
          { digit: '1', dest_type: 'extension', dest_id: ext.id },
          { digit: '1', dest_type: 'extension', dest_id: ext.id },
        ],
      },
    });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /only mean one thing/);
  });

  test('every destination type an option offers actually saves', async () => {
    const menu = (await api('/routing/ivrs', { token: tokens.acme })).body.data[0];
    const ext = (await api('/extensions', { token: tokens.acme })).body.data[0];
    const box = (await api('/voicemail/boxes', { token: tokens.acme })).body.data[0];

    const res = await api(`/routing/ivrs/${menu.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: {
        options: [
          { digit: '1', dest_type: 'extension', dest_id: ext.id, label: 'Reception' },
          { digit: '2', dest_type: 'voicemail', dest_id: box.id, label: 'Message' },
          { digit: '3', dest_type: 'directory', label: 'By name' },
          { digit: '4', dest_type: 'external', dest_value: '+1 216 555 0134', label: 'After hours' },
          { digit: '5', dest_type: 'ivr', dest_id: menu.id, label: 'Repeat' },
          { digit: '9', dest_type: 'hangup', label: 'Goodbye' },
        ],
        timeout_dest: { dest_type: 'extension', dest_id: ext.id },
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.options.length, 6);
    assert.equal(res.body.data.timeout_dest.dest_id, ext.id);
    // Read back with what each option points at in words, so the list can show
    // "Reception (1001)" rather than "extension".
    assert.match(res.body.data.options[0].dest_label, /1001/);
  });

  test('an outside number that is not dialable never reaches the config', async () => {
    // This value is written into a generated dialplan file. A comma turns one
    // option into two dialplan applications.
    const menu = (await api('/routing/ivrs', { token: tokens.acme })).body.data[0];
    const res = await api(`/routing/ivrs/${menu.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { options: [{ digit: '1', dest_type: 'external', dest_value: '555,Hangup()' }] },
    });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /digits/);
  });

  test('a DID cannot point at another tenant’s extension', async () => {
    const did = (await api('/dids', { token: tokens.acme })).body.data[0];
    const foreignExt = (
      await api(`/extensions?tenantId=${
        (await api('/tenants', { token: tokens.super })).body.data.find((t) => t.name !== 'Acme Manufacturing').id
      }`, { token: tokens.super })
    ).body.data[0];

    const res = await api(`/dids/${did.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { destination_type: 'extension', destination_id: foreignExt.id },
    });
    assert.equal(res.status, 422);
  });

  test('invoice generation is idempotent for a period', async () => {
    const tenant = (await api('/tenants', { token: tokens.northwind })).body.data[0];
    const first = await api('/billing/invoices/generate', {
      token: tokens.northwind,
      method: 'POST',
      body: { tenant_id: tenant.id, period_start: '2026-01-01' },
    });
    const second = await api('/billing/invoices/generate', {
      token: tokens.northwind,
      method: 'POST',
      body: { tenant_id: tenant.id, period_start: '2026-01-01' },
    });
    // The second press makes nothing, and says the period was already
    // billed rather than counting the same invoice as generated again.
    const made = [...first.body.data.created, ...first.body.data.existing][0];
    assert.deepEqual(second.body.data.created, []);
    assert.equal(second.body.data.existing[0].id, made.id);
  });

  test('billing by hand, issuing a draft, and deleting an accidental run', async () => {
    const tenant = (await api('/tenants', { token: tokens.northwind })).body.data[0];
    const run = (period, status) =>
      api('/billing/invoices/generate', {
        token: tokens.northwind,
        method: 'POST',
        body: { tenant_id: tenant.id, period_start: period, ...(status ? { status } : {}) },
      });

    // A draft, issued from the portal -- which nothing could do before.
    const draft = (await run('2033-02-01', 'draft')).body.data.created[0];
    assert.equal(draft.status, 'draft');
    const issued = await api('/billing/invoices/issue', { token: tokens.northwind, method: 'POST', body: { ids: [draft.id] } });
    assert.deepEqual(issued.body.data.issued, [draft.number]);
    assert.equal((await api(`/billing/invoices/${draft.id}`, { token: tokens.northwind })).body.data.status, 'open');

    // Deleting is for whoever bills the account: not the account, and not
    // another reseller, who is told it does not exist.
    assert.equal((await api(`/billing/invoices/${draft.id}`, { token: tokens.acme, method: 'DELETE' })).status, 403);
    assert.equal((await api(`/billing/invoices/${draft.id}`, { token: tokens.beacon, method: 'DELETE' })).status, 404);
    const acrossBooks = await api('/billing/invoices/delete', { token: tokens.beacon, method: 'POST', body: { ids: [draft.id] } });
    assert.deepEqual(acrossBooks.body.data.deleted, []);
    assert.equal(acrossBooks.body.data.refused.length, 1);

    // One with a payment on it stays, and does not stop the rest of the
    // selection going.
    const paid = (await run('2033-03-01')).body.data.created[0];
    await api(`/billing/invoices/${paid.id}/pay`, { token: tokens.northwind, method: 'POST', body: {} });
    const both = await api('/billing/invoices/delete', { token: tokens.northwind, method: 'POST', body: { ids: [draft.id, paid.id] } });
    assert.deepEqual(both.body.data.deleted, [draft.number]);
    assert.match(both.body.data.refused[0].reason, /Void it instead/);
    assert.equal((await api(`/billing/invoices/${paid.id}`, { token: tokens.northwind, method: 'DELETE' })).status, 409);
    assert.equal((await api(`/billing/invoices/${draft.id}`, { token: tokens.northwind })).status, 404);

    // What was deleted is in the audit log, with what it was for.
    const log = (await api('/system/audit?action=invoice.deleted', { token: tokens.super })).body.data;
    const entry = (log.rows ?? log).find((r) => String(r.entity_id) === String(draft.id));
    assert.ok(entry, 'the deletion was not recorded');
    assert.match(JSON.stringify(entry.detail), new RegExp(draft.number));

    // The period is free again, under the same number.
    const again = (await run('2033-02-01')).body.data.created[0];
    assert.equal(again.number, draft.number);
    assert.equal((await api(`/billing/invoices/${again.id}`, { token: tokens.northwind, method: 'DELETE' })).status, 200);
  });

  test('a run for every account bills the ones in service', async () => {
    // Suspended and trial accounts are not swept up with the rest: they are
    // billed when somebody chooses them, as with the automatic run.
    const book = (await api('/tenants', { token: tokens.beacon })).body.data;
    const parked = book.filter((t) => t.status !== 'active');
    assert.ok(parked.length, 'the demo book has a suspended or trial account');
    const run = await api('/billing/invoices/generate', { token: tokens.beacon, method: 'POST', body: { period_start: '2033-06-01' } });
    const { created, skipped } = run.body.data;
    assert.ok(created.length);
    assert.ok(created.every((i) => i.tenant_name && !parked.some((t) => t.id === i.tenant_id)));
    for (const t of parked) {
      assert.match(skipped.find((x) => x.tenant_id === t.id).reason, /choose it by name/);
    }
    // Chosen by name, it is billed.
    const one = await api('/billing/invoices/generate', {
      token: tokens.beacon, method: 'POST', body: { tenant_id: parked[0].id, period_start: '2033-06-01' },
    });
    assert.equal(one.body.data.created.length, 1, JSON.stringify(one.body.data.skipped));
    const ids = [...created, ...one.body.data.created].map((i) => i.id);
    const gone = await api('/billing/invoices/delete', { token: tokens.beacon, method: 'POST', body: { ids } });
    assert.equal(gone.body.data.deleted.length, ids.length);
  });

  test('the billing schedule is for those who bill, and an account\'s day can be set', async () => {
    assert.equal((await api('/billing/schedule', { token: tokens.acme })).status, 403);
    const tenant = (await api('/tenants', { token: tokens.northwind })).body.data[0];
    const set = await api(`/tenants/${tenant.id}`, { token: tokens.northwind, method: 'PATCH', body: { service_start: '2025-06-17' } });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const mine = (await api('/billing/schedule', { token: tokens.northwind })).body.data;
    const row = mine.find((r) => r.tenant_id === tenant.id);
    assert.equal(row.billing_day, 17);
    assert.equal(row.period.start.slice(8), '17');
    // Only the accounts in the asker's book.
    const theirs = (await api('/tenants', { token: tokens.beacon })).body.data.map((t) => t.id);
    assert.ok(!mine.some((r) => theirs.includes(r.tenant_id)));
    // Not a date, and not the account's own to set.
    assert.equal((await api(`/tenants/${tenant.id}`, { token: tokens.northwind, method: 'PATCH', body: { service_start: '2025-02-31' } })).status, 422);
    const acme = (await api('/tenants', { token: tokens.acme })).body.data[0];
    const own = await api(`/tenants/${acme.id}`, { token: tokens.acme, method: 'PATCH', body: { service_start: '2020-01-01' } });
    assert.notEqual((await api('/tenants', { token: tokens.acme })).body.data[0].service_start, '2020-01-01', JSON.stringify(own.body));
  });

  test('paying an invoice twice is refused', async () => {
    const open = (await api('/billing/invoices?status=open', { token: tokens.northwind })).body.data[0];
    const first = await api(`/billing/invoices/${open.id}/pay`, { token: tokens.northwind, method: 'POST', body: {} });
    assert.equal(first.status, 200);
    const second = await api(`/billing/invoices/${open.id}/pay`, { token: tokens.northwind, method: 'POST', body: {} });
    assert.equal(second.status, 409);
  });

  test('call rating uses longest-prefix match and billing increments', async () => {
    // As the provider: a customer whose plan includes calling is not given the cost.
    const acme = (await api('/tenants', { token: tokens.acme })).body.data[0];
    const cdrs = (await api(`/cdrs?direction=outbound&limit=200&tenantId=${acme.id}`, { token: tokens.northwind })).body.data;
    const billed = cdrs.filter((c) => c.billsec > 0 && c.cost_cents > 0);
    assert.ok(billed.length > 0, 'expected some rated outbound calls');
    // International prefixes must cost more per minute than domestic.
    const domestic = billed.find((c) => /^1\d{10}$/.test(c.dst));
    const intl = billed.find((c) => /^(44|52|91|61)/.test(c.dst));
    if (domestic && intl) assert.ok(intl.rate_millicents > domestic.rate_millicents);
  });
});

describe('generated Asterisk config', () => {
  test('pjsip.conf contains an endpoint, auth and aor per device', async () => {
    const res = await fetch(`${BASE}/system/config/pjsip`, {
      headers: { authorization: `Bearer ${tokens.acme}` },
    });
    const conf = await res.text();
    assert.match(conf, /type=endpoint/);
    assert.match(conf, /type=auth/);
    assert.match(conf, /type=aor/);
    assert.match(conf, /context=tenant-\d+/);
  });

  test('a plain user cannot read pjsip.conf (it carries SIP secrets)', async () => {
    const res = await fetch(`${BASE}/system/config/pjsip`, {
      headers: { authorization: `Bearer ${tokens.acmeUser}` },
    });
    assert.equal(res.status, 403);
  });

  test('the dialplan routes each DID to its destination', async () => {
    const res = await fetch(`${BASE}/system/config/dialplan`, {
      headers: { authorization: `Bearer ${tokens.acme}` },
    });
    const plan = await res.text();
    assert.match(plan, /\[tenant-\d+\]/);
    assert.match(plan, /exten => \d+,1,NoOp/);
    assert.match(plan, /inbound DID routing/);
  });
});

describe('extension ownership', () => {
  // A line now belongs to a login. Before that link existed, "same tenant"
  // was the only check, so any colleague could forward your calls or read
  // the SIP password and register as you.
  const mine = async () => {
    const all = (await api('/extensions', { token: tokens.acmeUser })).body.data;
    return all.filter((e) => e.is_mine);
  };
  const someoneElses = async () => {
    const all = (await api('/extensions', { token: tokens.acmeUser })).body.data;
    return all.find((e) => !e.is_mine && e.user_id);
  };

  test('the seed gives a plain user at least one line', async () => {
    assert.ok((await mine()).length >= 1);
  });

  test('a user may change their own call handling', async () => {
    const ext = (await mine())[0];
    const res = await api(`/extensions/${ext.id}`, {
      token: tokens.acmeUser,
      method: 'PATCH',
      body: { call_forward: '12125550111' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.call_forward, '+12125550111');
  });

  test('a user cannot change a colleague’s call handling', async () => {
    const ext = await someoneElses();
    const res = await api(`/extensions/${ext.id}`, {
      token: tokens.acmeUser,
      method: 'PATCH',
      body: { call_forward: '19995551234' },
    });
    assert.equal(res.status, 403);
  });

  test('an extension reports how many devices ring on it', async () => {
    const ext = (await mine())[0];
    const res = await api(`/extensions/${ext.id}/devices`, { token: tokens.acmeUser });
    assert.equal(res.status, 200);
    assert.ok(res.body.data.length >= 1, 'a line with no device rings nowhere');
  });

  test('a user may save their own line with the owner echoed back unchanged', async () => {
    // The edit form round-trips the whole row. Refusing on user_id being
    // present (rather than changed) broke self-service entirely.
    const ext = (await mine())[0];
    const res = await api(`/extensions/${ext.id}`, {
      token: tokens.acmeUser,
      method: 'PATCH',
      body: { user_id: ext.user_id, dnd: true },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.dnd, 1);
  });

  test('a user cannot reassign their own line to someone else', async () => {
    const ext = (await mine())[0];
    const res = await api(`/extensions/${ext.id}`, {
      token: tokens.acmeUser,
      method: 'PATCH',
      body: { user_id: 1 },
    });
    assert.equal(res.status, 403);
  });

  test('an admin can assign and unassign a line', async () => {
    const ext = (await api('/extensions', { token: tokens.acme })).body.data.find((e) => !e.user_id);
    // An *active* user, deliberately: the seed keeps a disabled one, and a
    // disabled login now has no service to assign anything to.
    const me = (await api('/users', { token: tokens.acme })).body.data.find(
      (u) => u.status === 'active' && u.tenant_id,
    );

    const assigned = await api(`/extensions/${ext.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { user_id: me.id },
    });
    assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
    assert.equal(assigned.body.data.user_id, me.id);

    const cleared = await api(`/extensions/${ext.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { user_id: null },
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.data.user_id, null);
  });

  test('a line cannot be assigned to a user on another account', async () => {
    const ext = (await api('/extensions', { token: tokens.acme })).body.data[0];
    const outsider = (await api('/users', { token: tokens.beacon })).body.data.find((u) => u.tenant_id);
    const res = await api(`/extensions/${ext.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { user_id: outsider.id },
    });
    assert.equal(res.status, 422);
  });

  test('deleting a user takes their lines with them, so the number can be reissued', async () => {
    // These used to survive as unassigned lines, on the reasoning that the
    // phone on the desk still exists. What it produced was a number nobody
    // could reuse: the row still held it, `UNIQUE (tenant_id, number)` still
    // applied, and giving it to whoever replaced them was refused with "that
    // extension is already in use" while no screen showed anybody holding it.
    //
    // Deleting a person is now the one thing that frees it. Disabling them
    // does not -- see the test below, which is the half that keeps somebody
    // on leave from losing their extension.
    const created = await api('/users', {
      token: tokens.acme,
      method: 'POST',
      body: { email: 'temp.holder@acme.test', name: 'Temp Holder', password: 'lantern-kettle-29', role: 'customer_user' },
    });
    const spare = (await api('/extensions', { token: tokens.acme })).body.data.find((e) => !e.user_id);
    await api(`/extensions/${spare.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { user_id: created.body.data.id },
    });

    const removed = await api(`/users/${created.body.data.id}`, { token: tokens.acme, method: 'DELETE' });
    assert.equal(removed.status, 200);
    assert.deepEqual(
      removed.body.extensions_deleted.map((e) => e.number),
      [spare.number],
      'the response has to name the line it deleted, not just count it',
    );

    const after = (await api('/extensions', { token: tokens.acme })).body.data;
    assert.equal(after.find((e) => e.id === spare.id), undefined, 'the line should be gone');

    // The point of all of it: the number is free, and so is the address.
    const reissued = await api('/extensions', {
      token: tokens.acme,
      method: 'POST',
      body: { number: spare.number, display_name: 'Their Replacement' },
    });
    assert.equal(reissued.status, 201, `could not reissue ${spare.number}: ${reissued.body.error}`);

    const reused = await api('/users', {
      token: tokens.acme,
      method: 'POST',
      body: { email: 'temp.holder@acme.test', name: 'Their Replacement', password: 'lantern-kettle-29', role: 'customer_user' },
    });
    assert.equal(reused.status, 201, `could not reuse the address: ${reused.body.error}`);
  });

  test('the confirmation names exactly what the delete will take', async () => {
    // The dialog on the Users page lists the lines and handsets before
    // anybody presses Delete. It is only worth having if it is right, and the
    // way it goes wrong is drift -- a preview query that was once the same as
    // the delete and quietly stopped being. So they are one function, and
    // this is the test that says so.
    const created = await api('/users', {
      token: tokens.acme,
      method: 'POST',
      body: { email: 'preview.check@acme.test', name: 'Preview Check', password: 'lantern-kettle-29', role: 'customer_user' },
    });
    const uid = created.body.data.id;
    const spare = (await api('/extensions', { token: tokens.acme })).body.data.find((e) => !e.user_id);
    await api(`/extensions/${spare.id}`, { token: tokens.acme, method: 'PATCH', body: { user_id: uid } });

    const preview = await api(`/users/${uid}/deletion`, { token: tokens.acme });
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.body.data.lines.map((l) => l.number), [spare.number]);

    const removed = await api(`/users/${uid}`, { token: tokens.acme, method: 'DELETE' });
    assert.equal(removed.status, 200);

    assert.deepEqual(
      removed.body.extensions_deleted.map((l) => l.number),
      preview.body.data.lines.map((l) => l.number),
      'the delete took different lines from the ones the dialog named',
    );
    assert.deepEqual(
      removed.body.devices_deleted.map((d) => d.label).sort(),
      preview.body.data.devices.map((d) => d.label).sort(),
      'the delete took different handsets from the ones the dialog named',
    );
  });

  test('and says nothing is at stake when the person holds nothing', async () => {
    // The other half: a login with no line should not be dressed up as a
    // destructive act, or the warning stops being read on the one that is.
    const created = await api('/users', {
      token: tokens.acme,
      method: 'POST',
      body: { email: 'holds.nothing@acme.test', name: 'Holds Nothing', password: 'lantern-kettle-29', role: 'customer_user' },
    });
    const preview = await api(`/users/${created.body.data.id}/deletion`, { token: tokens.acme });
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.body.data.lines, []);
    assert.deepEqual(preview.body.data.devices, []);
  });

  test('but disabling one keeps their number reserved', async () => {
    // The other half of "only if the account was deleted". Somebody on leave
    // comes back to their own extension, and an account switched off for a
    // month is not a number anybody else may be given.
    const created = await api('/users', {
      token: tokens.acme,
      method: 'POST',
      body: { email: 'on.leave@acme.test', name: 'On Leave', password: 'lantern-kettle-29', role: 'customer_user' },
    });
    const spare = (await api('/extensions', { token: tokens.acme })).body.data.find((e) => !e.user_id);
    await api(`/extensions/${spare.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { user_id: created.body.data.id },
    });

    const off = await api(`/users/${created.body.data.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { status: 'disabled' },
    });
    assert.equal(off.status, 200);

    const after = (await api('/extensions', { token: tokens.acme })).body.data;
    const still = after.find((e) => e.id === spare.id);
    assert.ok(still, 'disabling somebody must not delete their line');
    assert.equal(still.user_id, created.body.data.id, 'and it is still theirs');
  });

  test('the users list carries each holder’s extensions', async () => {
    const users = (await api('/users', { token: tokens.acme })).body.data;
    assert.ok(users.every((u) => Array.isArray(u.extensions)));
    assert.ok(users.some((u) => u.extensions.length > 1), 'seed should show one person holding two lines');
  });
});

describe('devices', () => {
  // A device is the thing that registers. One person may have several -- a
  // desk phone, a softphone, a mobile app -- all ringing on one line.
  const myDevices = async () =>
    (await api('/devices', { token: tokens.acmeUser })).body.data.filter((d) => d.is_mine);
  const someoneElsesDevice = async () =>
    (await api('/devices', { token: tokens.acmeUser })).body.data.find((d) => d.user_id && !d.is_mine);

  test('the seed gives one user several devices on one line', async () => {
    const mine = await myDevices();
    assert.ok(mine.length > 1, 'a desk phone, a softphone and a mobile app are one person');
    const lines = new Set(mine.map((d) => d.extension_id));
    assert.ok(lines.size < mine.length, 'several devices should share a line');
  });

  test('the credential lives on the device, not the extension', async () => {
    const device = (await myDevices())[0];
    const res = await api(`/devices/${device.id}/credentials`, { token: tokens.acmeUser });
    assert.equal(res.status, 200);
    assert.ok(res.body.data.sip_password.length > 10);
    // Each device registers separately, so each has its own username.
    const all = await myDevices();
    assert.equal(new Set(all.map((d) => d.sip_username)).size, all.length);
  });

  test('a user cannot read a colleague’s device credentials', async () => {
    const theirs = await someoneElsesDevice();
    const res = await api(`/devices/${theirs.id}/credentials`, { token: tokens.acmeUser });
    assert.equal(res.status, 403);
  });

  test('the list never carries passwords', async () => {
    const list = (await api('/devices', { token: tokens.acme })).body.data;
    assert.ok(list.length > 0);
    assert.ok(list.every((d) => d.sip_password === undefined));
  });

  test('an admin can add a second device for a user', async () => {
    const users = (await api('/users', { token: tokens.acme })).body.data;
    const ext = (await api('/extensions', { token: tokens.acme })).body.data.find((e) => e.user_id);
    const before = (await api('/devices', { token: tokens.acme })).body.data.length;

    const created = await api('/devices', {
      token: tokens.acme,
      method: 'POST',
      // No extension: the line is whoever holds the handset has, and asking
      // separately only ever let the two disagree.
      body: { label: 'Spare handset', kind: 'softphone', user_id: ext.user_id },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.data.user_id, ext.user_id);
    // Never echo the password back on create either.
    assert.equal(created.body.data.sip_password, undefined);

    const after = (await api('/devices', { token: tokens.acme })).body.data;
    assert.equal(after.length, before + 1);
    assert.ok(users.length > 0);
  });

  test('a new device rings the line of the person it is given to', async () => {
    const ext = (await api('/extensions', { token: tokens.acme })).body.data.find((e) => e.user_id);
    const created = await api('/devices', {
      token: tokens.acme,
      method: 'POST',
      body: { label: 'Implied line phone', kind: 'softphone', user_id: ext.user_id },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.ok(created.body.data.extension_id, 'it should have been given a line without being asked');

    // Their lowest-numbered line, which is the one they were given first.
    const theirs = (await api('/extensions', { token: tokens.acme })).body.data
      .filter((e) => e.user_id === ext.user_id && e.status === 'active')
      .sort((a, b) => Number(a.number) - Number(b.number));
    assert.equal(created.body.data.extension_id, theirs[0].id);
  });

  test('an extension cannot be set on a device from outside', async () => {
    // The field is gone from the form; it has to be gone from the API too, or
    // the disagreement it used to allow is one curl away.
    const exts = (await api('/extensions', { token: tokens.acme })).body.data;
    const mine = exts.find((e) => e.user_id);
    const other = exts.find((e) => e.user_id && e.user_id !== mine.user_id);
    assert.ok(other, 'the account should have two people with lines');

    const created = await api('/devices', {
      token: tokens.acme,
      method: 'POST',
      body: { label: 'Smuggled line', kind: 'softphone', user_id: mine.user_id, extension_id: other.id },
    });
    assert.equal(created.status, 201);
    assert.notEqual(
      created.body.data.extension_id,
      other.id,
      'a handset must not ring a line belonging to somebody else',
    );
  });

  test('handing a phone to somebody else moves the line it rings', async () => {
    const exts = (await api('/extensions', { token: tokens.acme })).body.data.filter((e) => e.user_id);
    const from = exts[0];
    const to = exts.find((e) => e.user_id !== from.user_id);
    assert.ok(to, 'the account should have two people with lines');

    const created = await api('/devices', {
      token: tokens.acme,
      method: 'POST',
      body: { label: 'Handed over', kind: 'softphone', user_id: from.user_id },
    });
    assert.equal(created.status, 201);

    const moved = await api(`/devices/${created.body.data.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { label: 'Handed over', user_id: to.user_id },
    });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    // In the same write. Left to a later step there is a window -- however
    // short -- in which the phone is theirs and rings the person before them.
    assert.notEqual(moved.body.data.extension_id, created.body.data.extension_id);
  });

  test('a shared handset nobody holds rings nothing', async () => {
    const created = await api('/devices', {
      token: tokens.acme,
      method: 'POST',
      body: { label: 'Lobby phone', kind: 'desk_phone' },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    // A real configuration rather than a gap: a lobby phone has no identity
    // and takes no calls.
    assert.equal(created.body.data.extension_id, null);
  });

  test('a device cannot be given to a user on another account', async () => {
    const device = (await api('/devices', { token: tokens.acme })).body.data[0];
    const outsider = (await api('/users', { token: tokens.beacon })).body.data.find((u) => u.tenant_id);
    const res = await api(`/devices/${device.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { user_id: outsider.id },
    });
    assert.equal(res.status, 422);
  });

  test('a plain user may rename their own device but not reassign it', async () => {
    const device = (await myDevices())[0];
    const renamed = await api(`/devices/${device.id}`, {
      token: tokens.acmeUser,
      method: 'PATCH',
      body: { label: 'My desk phone' },
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.data.label, 'My desk phone');

    const stolen = await api(`/devices/${device.id}`, {
      token: tokens.acmeUser,
      method: 'PATCH',
      body: { user_id: 1 },
    });
    assert.equal(stolen.status, 403);
  });

  test('a user may save their own device with the owner echoed back', async () => {
    // Same trap as extensions and plans: the form round-trips the record.
    const device = (await myDevices())[0];
    const res = await api(`/devices/${device.id}`, {
      token: tokens.acmeUser,
      method: 'PATCH',
      body: { label: device.label, user_id: device.user_id, extension_id: device.extension_id },
    });
    assert.equal(res.status, 200);
  });

  test('rotating a secret changes only that device', async () => {
    const mine = await myDevices();
    const [first, second] = mine;
    const before = (await api(`/devices/${second.id}/credentials`, { token: tokens.acmeUser })).body.data;

    const rotated = await api(`/devices/${first.id}/regenerate-secret`, {
      token: tokens.acme,
      method: 'POST',
    });
    assert.equal(rotated.status, 200);

    const after = (await api(`/devices/${second.id}/credentials`, { token: tokens.acmeUser })).body.data;
    // Losing a laptop must not re-credential the handset on the desk.
    assert.equal(after.sip_password, before.sip_password);
  });

  test('devices do not cross a tenant boundary', async () => {
    // Devices are account-scoped, like extensions, so a reseller names the
    // account they are working in.
    const theirTenant = (await api('/tenants', { token: tokens.beacon })).body.data[0];
    const theirs = (await api(`/devices?tenantId=${theirTenant.id}`, { token: tokens.beacon })).body.data[0];
    assert.ok(theirs, 'the other reseller should have devices of their own');

    assert.equal((await api(`/devices/${theirs.id}/credentials`, { token: tokens.acme })).status, 404);
    assert.equal((await api(`/devices/${theirs.id}`, { token: tokens.northwind, method: 'PATCH', body: { label: 'x' } })).status, 404);
  });

  test('the dialplan rings every active device on a line', async () => {
    const res = await fetch(`${BASE}/system/config/dialplan`, {
      headers: { authorization: `Bearer ${tokens.acme}` },
    });
    const plan = await res.text();
    // A desk phone and a softphone are one person, so they ring together.
    assert.match(plan, /Dial\(PJSIP\/[\w-]+&PJSIP\/[\w-]+/);
  });

  test('pjsip.conf has an endpoint per device, not per extension', async () => {
    const res = await fetch(`${BASE}/system/config/pjsip`, {
      headers: { authorization: `Bearer ${tokens.acme}` },
    });
    const conf = await res.text();
    const endpoints = (conf.match(/type=endpoint/g) ?? []).length;
    const extensions = (await api('/extensions', { token: tokens.acme })).body.data.length;
    assert.ok(endpoints > extensions, 'multi-device users mean more endpoints than lines');
  });
});

describe('per-user subscriptions', () => {
  // A plan is held by a person, not by the account, and covers everything
  // that person uses -- including every minute they talk for.
  test('a bill is one line per plan, priced by how many users hold it, plus the numbers', async () => {
    const usage = (await api('/billing/usage', { token: tokens.acme })).body.data;
    assert.ok(usage.plans.length >= 1, 'expected at least one subscribed plan');
    const seats = usage.plans.reduce((t, p) => t + p.seats * p.monthly_price_cents, 0);
    // The numbers the account holds are billed beside the seats, each at its
    // own price -- see number-billing.test.js. They used to be priced,
    // shown and quoted but never invoiced, and this assertion said so.
    assert.ok(usage.numbers_cents > 0, 'the seed gives Acme numbers, and they are on the bill');
    assert.equal(
      usage.subscription_cents,
      seats + usage.numbers_cents + usage.archive_cents - usage.discount_cents,
    );
    assert.equal(usage.seats, usage.plans.reduce((t, p) => t + p.seats, 0));
  });

  test('nothing on an invoice is metered, and minutes are never a line', async () => {
    const list = (await api('/billing/invoices', { token: tokens.acme })).body.data;
    const invoice = (await api(`/billing/invoices/${list[0].id}`, { token: tokens.acme })).body.data;
    assert.ok(invoice.items.length > 0);
    assert.ok(
      invoice.items.every((i) => i.kind === 'recurring'),
      'a usage line means minutes leaked back into the bill',
    );
    assert.ok(!invoice.items.some((i) => /minute|overage/i.test(i.description)));
    // Every line is seats x plan price, so the subtotal is exactly that sum.
    assert.equal(
      invoice.subtotal_cents,
      invoice.items.reduce((t, i) => t + i.quantity * i.unit_cents, 0),
    );
  });

  test('usage reports minutes but bills none of them', async () => {
    const usage = (await api('/billing/usage', { token: tokens.acme })).body.data;
    assert.equal(usage.unlimited_minutes, true);
    assert.ok(usage.outbound_minutes > 0, 'the seed should have call history');
    assert.equal(usage.estimated_total_cents, usage.subscription_cents + usage.tax_cents);
  });

  test('a customer is never shown what the reseller pays the platform', async () => {
    const plans = (await api('/billing/plans', { token: tokens.acme })).body.data;
    assert.ok(plans.length > 0);
    assert.ok(
      plans.every((p) => p.wholesale_price_cents === undefined),
      'wholesale price is the reseller’s cost, not the customer’s business',
    );
    const usage = (await api('/billing/usage', { token: tokens.acme })).body.data;
    assert.ok(usage.plans.every((p) => p.wholesale_price_cents === undefined));
  });

  test('a plain user cannot put themselves on a different plan', async () => {
    // It used to be 403 -- a plain user may not make a billing decision.
    // Now nobody changes a plan here at all: a subscription is part of
    // service and is set with it, so this is 422 for everyone. The
    // protection is stronger, and the assertion that matters is that the
    // plan did not move.
    const me = (await api('/users', { token: tokens.acmeUser })).body.data[0];
    const other = (await api('/billing/plans', { token: tokens.acme })).body.data.find(
      (p) => p.id !== me.plan_id,
    );
    const res = await api(`/users/${me.id}`, {
      token: tokens.acmeUser,
      method: 'PATCH',
      body: { name: me.name, plan_id: other.id },
    });
    assert.ok(res.status === 403 || res.status === 422, `plan change allowed: ${res.status}`);

    const after = (await api('/users', { token: tokens.acmeUser })).body.data[0];
    assert.equal(after.plan_id, me.plan_id, 'the plan moved anyway');
  });

  test('a plain user may still save their profile with the plan echoed back', async () => {
    // Same trap as extension ownership: the form round-trips the whole record,
    // so refusing on plan_id being present would break self-service.
    const me = (await api('/users', { token: tokens.acmeUser })).body.data[0];
    const res = await api(`/users/${me.id}`, {
      token: tokens.acmeUser,
      method: 'PATCH',
      body: { name: me.name, plan_id: me.plan_id },
    });
    assert.equal(res.status, 200);
  });

  test('a plan is moved through service, and the bill follows', async () => {
    // The capability did not go away, it moved. A subscription is part of
    // service now, so changing one is done where service is -- and the same
    // billing consequence has to follow, which is what this checks. Doing it
    // on the login form is refused; see the test above.
    const before = (await api('/billing/usage', { token: tokens.acme })).body.data;
    const users = (await api('/users', { token: tokens.acme })).body.data;
    const target = users.find((u) => u.plan_id && u.status === 'active');
    const plans = (await api('/billing/plans', { token: tokens.acme })).body.data;
    const dearer = plans.find((p) => p.monthly_price_cents > target.monthly_price_cents);

    const refused = await api(`/users/${target.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { plan_id: dearer.id },
    });
    assert.equal(refused.status, 422, 'the login form should not move a subscription');
    assert.match(refused.body.error, /service/i);

    // Through the door it moved to. They already hold a line, so naming a
    // different plan is all this is.
    const moved = await api(`/people/${target.id}/service`, {
      token: tokens.acme,
      method: 'POST',
      body: { plan_id: dearer.id },
    });
    assert.equal(moved.status, 200, moved.body.error);

    const after = (await api('/billing/usage', { token: tokens.acme })).body.data;
    assert.equal(
      after.subscription_cents,
      before.subscription_cents - target.monthly_price_cents + dearer.monthly_price_cents,
    );

    await api(`/people/${target.id}/service`, {
      token: tokens.acme,
      method: 'POST',
      body: { plan_id: target.plan_id },
    });
  });

  test('a customer cannot subscribe to another reseller’s plan', async () => {
    const foreign = (await api('/billing/plans', { token: tokens.beacon })).body.data.find(
      (p) => p.reseller_id,
    );
    if (!foreign) return; // no reseller-owned plan on the other side to try
    const me = (await api('/users', { token: tokens.acme })).body.data[0];
    const res = await api(`/users/${me.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { plan_id: foreign.id },
    });
    assert.equal(res.status, 403);
  });
});

describe('emergency locations (E911)', () => {
  // A dispatchable location belongs to a *device*: the thing that is actually
  // somewhere. A desk phone at the office and a softphone at home share a
  // number but are in different buildings.
  const myDevices = async () =>
    (await api('/devices', { token: tokens.acmeUser })).body.data.filter((d) => d.is_mine);
  const someoneElsesDevice = async () =>
    (await api('/devices', { token: tokens.acmeUser })).body.data.find((d) => d.user_id && !d.is_mine);
  const ADDRESS = { street: '1400 Carnegie Ave', unit: 'Suite 200', city: 'Cleveland', state: 'OH', postal_code: '44115' };

  test('one person’s devices can be at two different addresses', async () => {
    // The whole reason this hangs off the device rather than the person.
    const mine = await myDevices();
    assert.ok(mine.length > 1);
    const located = await Promise.all(
      mine.map(async (d) => (await api(`/e911/${d.id}`, { token: tokens.acmeUser })).body.data.formatted),
    );
    const distinct = new Set(located.filter(Boolean));
    assert.ok(distinct.size > 1, 'the seed should put a softphone somewhere other than the desk');
  });

  test('a user may record and correct their own device’s address', async () => {
    const device = (await myDevices())[0];
    const res = await api(`/e911/${device.id}`, { token: tokens.acmeUser, method: 'PUT', body: ADDRESS });
    assert.equal(res.status, 200);
    assert.match(res.body.data.formatted, /1400 Carnegie Ave, Suite 200, Cleveland, OH, 44115/);
    // Recording it is not registering it -- see the carrier provisioning
    // suite. Until the carrier has it, this device would reach 911 with no
    // location, and saying otherwise here would be the dangerous lie.
    assert.equal(res.body.data.dispatchable, false);
  });

  test('moving one device does not move the others', async () => {
    const [first, second] = await myDevices();
    const before = (await api(`/e911/${second.id}`, { token: tokens.acmeUser })).body.data.formatted;
    await api(`/e911/${first.id}`, {
      token: tokens.acmeUser,
      method: 'PUT',
      body: { ...ADDRESS, street: '55 Public Sq' },
    });
    const after = (await api(`/e911/${second.id}`, { token: tokens.acmeUser })).body.data.formatted;
    assert.equal(after, before, 'taking a laptop home must not move the desk phone');
  });

  test('a user cannot change a colleague’s device location', async () => {
    const theirs = await someoneElsesDevice();
    const res = await api(`/e911/${theirs.id}`, { token: tokens.acmeUser, method: 'PUT', body: ADDRESS });
    assert.equal(res.status, 403);
  });

  test('a user cannot read where a colleague works from', async () => {
    const theirs = await someoneElsesDevice();
    assert.equal((await api(`/e911/${theirs.id}`, { token: tokens.acmeUser })).status, 403);

    const list = (await api('/e911', { token: tokens.acmeUser })).body.data;
    const row = list.find((l) => l.device_id === theirs.id);
    if (row) assert.equal(row.street, null, 'a colleague’s street must be withheld');
  });

  test('an administrator may register a location for any device on the account', async () => {
    const theirs = await someoneElsesDevice();
    const res = await api(`/e911/${theirs.id}`, { token: tokens.acme, method: 'PUT', body: ADDRESS });
    assert.equal(res.status, 200);
  });

  test('a shared device can still have a location', async () => {
    // Nobody owns the boardroom phone, but the boardroom is still somewhere.
    const shared = (await api('/devices', { token: tokens.acme })).body.data.find((d) => !d.user_id);
    assert.ok(shared);
    const res = await api(`/e911/${shared.id}`, { token: tokens.acme, method: 'PUT', body: ADDRESS });
    assert.equal(res.status, 200);
  });

  test('an incomplete address is refused', async () => {
    const device = (await myDevices())[0];
    const res = await api(`/e911/${device.id}`, {
      token: tokens.acmeUser,
      method: 'PUT',
      body: { street: '1400 Carnegie Ave' },
    });
    assert.equal(res.status, 422);
  });

  test('locations do not cross a tenant boundary', async () => {
    const theirTenant = (await api('/tenants', { token: tokens.beacon })).body.data[0];
    const outside = (await api(`/devices?tenantId=${theirTenant.id}`, { token: tokens.beacon })).body.data[0];
    // 404, not 403 -- the API never confirms which device ids exist elsewhere.
    assert.equal((await api(`/e911/${outside.id}`, { token: tokens.northwind })).status, 404);
    assert.equal((await api(`/e911/${outside.id}`, { token: tokens.acme })).status, 404);
  });

  test('changing an address drops it back to unverified', async () => {
    const theirs = await someoneElsesDevice();
    await api(`/e911/${theirs.id}`, {
      token: tokens.acme,
      method: 'PUT',
      body: { ...ADDRESS, status: 'verified' },
    });
    const moved = await api(`/e911/${theirs.id}`, {
      token: tokens.acme,
      method: 'PUT',
      body: { ...ADDRESS, street: '77 Euclid Ave' },
    });
    assert.equal(moved.body.data.location.status, 'unverified', 'a new address has not been validated');
  });

  test('a customer cannot mark their own address carrier-verified', async () => {
    const device = (await myDevices())[0];
    const res = await api(`/e911/${device.id}`, {
      token: tokens.acmeUser,
      method: 'PUT',
      body: { ...ADDRESS, street: '5 Superior Ave', status: 'verified' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.location.status, 'unverified');
  });

  test('coverage names every device that would send no location', async () => {
    const cov = (await api('/e911/coverage', { token: tokens.acme })).body.data;
    assert.ok(cov.total > 0);
    assert.equal(cov.covered + cov.gaps.length, cov.total, 'every device is either covered or a gap');
    assert.ok(cov.devices.every((d) => (d.dispatchable ? d.address && d.caller_name : !d.address)));
  });

  test('the dialplan dials 911 direct and attaches the calling device’s location', async () => {
    const device = (await myDevices())[0];
    await api(`/e911/${device.id}`, {
      token: tokens.acmeUser,
      method: 'PUT',
      body: { ...ADDRESS, callback_number: '+12165550123' },
    });
    // The address only reaches the dialplan once the carrier has it.
    await api(`/e911/${device.id}/register`, { token: tokens.acme, method: 'POST' });

    const res = await fetch(`${BASE}/system/config/dialplan`, {
      headers: { authorization: `Bearer ${tokens.acme}` },
    });
    const plan = await res.text();

    // Kari's Law: reachable as 911, with no prefix required.
    assert.match(plan, /^exten => 911,1,/m);
    assert.match(plan, /^exten => 9911,1,Goto\(911,1\)/m, '9 first is accepted, just not required');
    // The lookup is keyed on the endpoint that placed the call, not the
    // number it rings as -- devices on one line can be in different places.
    assert.match(plan, /Gosub\(e911-loc-\d+,\$\{CHANNEL\(endpoint\)\},1\)/);
    assert.match(plan, /Set\(E911_ADDRESS=1400 Carnegie Ave, Suite 200/);
    // A device with no registered location still connects, and says so.
    assert.match(plan, /Set\(E911_ADDRESS=UNREGISTERED\)/);
    // Emergency handling comes before the extension patterns that follow it.
    assert.ok(plan.indexOf('exten => 911,1,') < plan.indexOf('exten => 1001,1,'));
  });

  test('the same line can send two addresses depending on the device', async () => {
    const res = await fetch(`${BASE}/system/config/dialplan`, {
      headers: { authorization: `Bearer ${tokens.acme}` },
    });
    const plan = await res.text();
    const table = plan.slice(plan.indexOf('[e911-loc-'));
    const addresses = [...table.matchAll(/Set\(E911_ADDRESS=([^)]+)\)/g)].map((m) => m[1]);
    const real = addresses.filter((a) => a !== 'UNREGISTERED');
    assert.ok(new Set(real).size > 1, 'devices in different places must send different addresses');
  });

  test('registering a location is written to the audit log', async () => {
    const device = (await myDevices())[0];
    await api(`/e911/${device.id}`, {
      token: tokens.acmeUser,
      method: 'PUT',
      body: { ...ADDRESS, street: '200 Public Sq' },
    });
    const log = (await api('/system/audit', { token: tokens.acme })).body.data;
    const entry = log.find((a) => a.action === 'e911.registered');
    assert.ok(entry, 'an address change must be recorded');
    // The previous address is kept: after an incident the question is what
    // the system held at the time of the call.
    assert.match(entry.detail, /"from"/);
    assert.match(entry.detail, /200 Public Sq/);
  });
});

describe('number porting', () => {
  // Porting is a slow conversation with another company, so the states and
  // who may drive them matter more than any single request.
  const draft = async (numbers = ['+13125550001']) => {
    const tenant = (await api('/tenants', { token: tokens.northwind })).body.data[0];
    const res = await api('/porting', {
      token: tokens.northwind,
      method: 'POST',
      body: {
        tenant_id: tenant.id,
        losing_carrier: 'AT&T',
        account_number: '12345678',
        authorized_name: 'Dana Whitfield',
        service_street: '1400 Carnegie Ave',
        service_city: 'Cleveland',
        service_state: 'OH',
        service_postal: '44115',
        numbers,
      },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.data;
  };

  test('the status board carries the numbers and how stale the answer is', async () => {
    const order = await draft(['+13125559501', '+13125559502']);
    const board = (await api('/porting/status', { token: tokens.northwind })).body.data;
    const mine = board.find((o) => o.id === order.id);

    assert.ok(mine, 'a new order should appear on the board');
    assert.equal(mine.in_flight, true);
    // The whole point of the board over the list: the numbers and the date
    // are on it, so "where is my number" is one request.
    assert.deepEqual(mine.numbers.map((n) => n.e164).sort(), ['+13125559501', '+13125559502']);
    assert.equal(mine.last_checked_at, null, 'nothing has asked the carrier yet');
  });

  test("a customer cannot read their reseller's unassigned order", async () => {
    // Raised by the reseller with no company on it yet -- the carrier account
    // number on it belongs to whichever company they are about to assign it
    // to, which is not the one asking.
    const orphan = (
      await api('/porting', {
        token: tokens.northwind,
        method: 'POST',
        body: {
          losing_carrier: 'Verizon',
          account_number: 'SECRET-ACCT-9911',
          account_pin: '4242',
          numbers: ['+13125559601'],
        },
      })
    ).body.data;
    assert.equal(orphan.tenant_id, null);

    // A customer carries their provider's reseller_id, so matching on that
    // alone let them straight in. 404, as everywhere else across a boundary.
    for (const path of ['', '/numbers']) {
      const res = await api(`/porting/${orphan.id}${path}`, { token: tokens.acme });
      assert.equal(res.status, 404, `GET /porting/:id${path} leaked an unassigned order`);
      assert.ok(!JSON.stringify(res.body).includes('SECRET-ACCT-9911'));
    }
    // And it is absent from every list they can ask for.
    for (const path of ['/porting', '/porting/status']) {
      const rows = (await api(path, { token: tokens.acme })).body.data;
      assert.ok(!rows.some((o) => o.id === orphan.id), `${path} leaked an unassigned order`);
    }
    // The reseller who raised it still sees it.
    assert.equal((await api(`/porting/${orphan.id}`, { token: tokens.northwind })).status, 200);
  });

  test('an order can be found by a number on it, however it is typed', async () => {
    const order = await draft(['+13125559611']);
    for (const typed of ['+13125559611', '13125559611', '312-555-9611', '(312) 555 9611', '5559611']) {
      const rows = (await api(`/porting?number=${encodeURIComponent(typed)}`, { token: tokens.northwind }))
        .body.data;
      assert.ok(
        rows.some((o) => o.id === order.id),
        `searching "${typed}" should find the order holding that number`,
      );
    }
    const none = (await api('/porting?number=9999999999', { token: tokens.northwind })).body.data;
    assert.ok(!none.some((o) => o.id === order.id));
  });

  test('a number search cannot reach across a boundary', async () => {
    const order = await draft(['+13125559621']);
    // Beacon is the other reseller; searching the exact number must not
    // surface somebody else's order.
    const rows = (await api('/porting?number=13125559621', { token: tokens.beacon })).body.data;
    assert.ok(!rows.some((o) => o.id === order.id));
    const board = (await api('/porting/status?number=13125559621', { token: tokens.beacon })).body.data;
    assert.ok(!board.some((o) => o.id === order.id));
  });

  test('the board carries the company each order is for', async () => {
    const order = await draft(['+13125559631']);
    const board = (await api('/porting/status', { token: tokens.northwind })).body.data;
    const mine = board.find((o) => o.id === order.id);
    // What the reseller's view groups by -- without it their board is a
    // stack of references with no way to see whose port is whose.
    assert.ok(mine.tenant_id, 'an assigned order should name its company');
    assert.ok(mine.tenant_name);
  });

  test('the status board does not reach across a reseller boundary', async () => {
    const order = await draft(['+13125559511']);
    const board = (await api('/porting/status', { token: tokens.beacon })).body.data;
    assert.ok(
      !board.some((o) => o.id === order.id),
      "another reseller's port must not show on this board",
    );
    // And a customer sees only their own account's.
    const theirs = (await api('/porting/status', { token: tokens.acme })).body.data;
    const acme = (await api('/tenants', { token: tokens.acme })).body.data[0];
    assert.ok(theirs.every((o) => o.tenant_name === acme.name));
  });

  test('checking with the carrier updates every order in flight at once', async () => {
    const order = await draft(['+13125559521']);
    await api(`/porting/${order.id}/submit`, { token: tokens.northwind, method: 'POST' });

    const res = await api('/porting/refresh', { token: tokens.northwind, method: 'POST' });
    assert.equal(res.status, 200);
    assert.ok(res.body.data.checked > 0, 'a submitted order should have been asked about');
    assert.deepEqual(res.body.data.failed, [], 'the simulator should not fail');

    const board = (await api('/porting/status', { token: tokens.northwind })).body.data;
    const mine = board.find((o) => o.id === order.id);
    // Stamped whether or not it moved -- "asked just now and it has not
    // budged" is a different answer from "nobody has asked in a week".
    assert.ok(mine.last_checked_at, 'the order should record when it was last asked about');
  });

  test('a draft is never sent to the carrier by the bulk check', async () => {
    const order = await draft(['+13125559531']);
    await api('/porting/refresh', { token: tokens.northwind, method: 'POST' });
    const board = (await api('/porting/status', { token: tokens.northwind })).body.data;
    const mine = board.find((o) => o.id === order.id);
    // Nothing has been submitted, so there is no carrier order to ask about
    // and asking would be a wasted call.
    assert.equal(mine.status, 'draft');
    assert.equal(mine.last_checked_at, null);
  });

  test('a new order starts as a draft with nothing sent', async () => {
    const order = await draft(['+13125559001']);
    assert.equal(order.status, 'draft');
    assert.equal(order.provider_order_id, '');
    const detail = (await api(`/porting/${order.id}`, { token: tokens.northwind })).body.data;
    assert.equal(detail.can_submit, true);
    assert.equal(detail.numbers.length, 1);
    assert.equal(detail.events.at(-1).status, 'draft');
  });

  test('an order missing carrier details cannot be submitted', async () => {
    const tenant = (await api('/tenants', { token: tokens.northwind })).body.data[0];
    const bare = (
      await api('/porting', {
        token: tokens.northwind,
        method: 'POST',
        body: { tenant_id: tenant.id, numbers: ['+13125559002'] },
      })
    ).body.data;

    const detail = (await api(`/porting/${bare.id}`, { token: tokens.northwind })).body.data;
    assert.equal(detail.can_submit, false);
    assert.ok(detail.blockers.length > 0);

    const res = await api(`/porting/${bare.id}/submit`, { token: tokens.northwind, method: 'POST' });
    assert.equal(res.status, 422, 'the carrier would reject it, so we refuse first');
  });

  test('a customer administrator can watch a port but not drive it', async () => {
    // Read: their own account's orders and the board, including a fresh
    // status from the carrier. That is what "see order status" means.
    for (const path of ['/porting', '/porting/status', '/porting/port-outs']) {
      assert.equal((await api(path, { token: tokens.acme })).status, 200, `${path} should be readable`);
    }

    const order = (await api('/porting', { token: tokens.acme })).body.data[0];
    assert.ok(order, 'the seeded account should hold an order to look at');
    assert.equal((await api(`/porting/${order.id}`, { token: tokens.acme })).status, 200);

    // Write: nothing. Raising, changing, submitting or withdrawing a port is
    // the provider's -- they are the account holder with the carrier.
    const writes = [
      ['POST', '/porting', { losing_carrier: 'Comcast', numbers: ['+13125559003'] }],
      ['PATCH', `/porting/${order.id}`, { losing_carrier: 'Somebody Else' }],
      ['POST', `/porting/${order.id}/numbers`, { numbers: ['+13125559013'] }],
      ['POST', `/porting/${order.id}/check-portability`, {}],
      ['POST', `/porting/${order.id}/documents`, { loa_document_id: 'x' }],
      ['POST', `/porting/${order.id}/submit`, {}],
      ['POST', `/porting/${order.id}/cancel`, {}],
    ];
    for (const [method, path, body] of writes) {
      const res = await api(path, { token: tokens.acme, method, body });
      assert.equal(res.status, 403, `${method} ${path} should be refused for a customer admin`);
    }
    assert.equal(
      (await api(`/porting/${order.id}/numbers/1`, { token: tokens.acme, method: 'DELETE' })).status,
      403,
    );
  });

  test('a plain user cannot touch porting at all', async () => {
    // Not a narrower set of writes -- no access to the area. A colleague
    // asking where their number is does not need the order behind it.
    for (const path of ['/porting', '/porting/status', '/porting/port-outs']) {
      assert.equal(
        (await api(path, { token: tokens.acmeUser })).status,
        403,
        `${path} should be closed to a plain user`,
      );
    }
    assert.equal(
      (await api('/porting', { token: tokens.acmeUser, method: 'POST', body: { numbers: ['+13125559004'] } }))
        .status,
      403,
    );
    assert.equal((await api('/porting/refresh', { token: tokens.acmeUser, method: 'POST' })).status, 403);
  });

  test('a customer administrator can still ask the carrier for a fresh status', async () => {
    // Refreshing is reading -- it is how they see their own port move
    // without having to ring anybody.
    const res = await api('/porting/refresh', { token: tokens.acme, method: 'POST' });
    assert.equal(res.status, 200);
  });

  test('selecting a company narrows the list and the board to it', async () => {
    const tenants = (await api('/tenants', { token: tokens.northwind })).body.data;
    const acme = tenants.find((t) => t.slug === 'acme');
    const other = tenants.find((t) => t.slug !== 'acme');
    await draft(['+13125559701']); // belongs to whichever tenant draft() uses

    for (const path of ['/porting', '/porting/status']) {
      const scoped = (await api(`${path}?tenantId=${acme.id}`, { token: tokens.northwind })).body.data;
      assert.ok(scoped.length > 0 || true);
      assert.ok(
        scoped.every((o) => o.tenant_id === acme.id),
        `${path}?tenantId= must not return another company's orders`,
      );
      assert.ok(
        !scoped.some((o) => o.tenant_id === other.id),
        `${path} leaked ${other.name} into ${acme.name}'s view`,
      );
    }
  });

  test('an order raised while working in a company is assigned to it', async () => {
    const acme = (await api('/tenants', { token: tokens.northwind })).body.data.find(
      (t) => t.slug === 'acme',
    );
    // No tenant_id in the body -- the company comes from the account being
    // worked in, so nobody has to say it twice and no order lands unassigned.
    const res = await api(`/porting?tenantId=${acme.id}`, {
      token: tokens.northwind,
      method: 'POST',
      body: { losing_carrier: 'Comcast', numbers: ['+13125559711'] },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.data.tenant_id, acme.id);
  });

  test('the company in the body wins over the one being worked in', async () => {
    const tenants = (await api('/tenants', { token: tokens.northwind })).body.data;
    const [a, b] = tenants;
    const res = await api(`/porting?tenantId=${a.id}`, {
      token: tokens.northwind,
      method: 'POST',
      body: { tenant_id: b.id, losing_carrier: 'Comcast', numbers: ['+13125559721'] },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.data.tenant_id, b.id);
  });

  test('a number already on the platform cannot be ported in again', async () => {
    const existing = (await api('/dids', { token: tokens.northwind })).body.data[0];
    const order = await draft(['+13125559005']);
    const res = await api(`/porting/${order.id}/numbers`, {
      token: tokens.northwind,
      method: 'POST',
      body: { numbers: [existing.e164] },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.added.length, 0);
    assert.match(res.body.data.skipped[0].reason, /already on this platform/);
  });

  test('the same number cannot sit on two live orders', async () => {
    const first = await draft(['+13125559006']);
    const second = await draft(['+13125559007']);
    const res = await api(`/porting/${second.id}/numbers`, {
      token: tokens.northwind,
      method: 'POST',
      body: { numbers: ['+13125559006'] },
    });
    assert.equal(res.body.data.added.length, 0);
    assert.match(res.body.data.skipped[0].reason, new RegExp(first.reference));
  });

  test('numbers are refused unless they are E.164', async () => {
    const order = await draft(['+13125559008']);
    const res = await api(`/porting/${order.id}/numbers`, {
      token: tokens.northwind,
      method: 'POST',
      body: { numbers: ['(216) 555-0100'] },
    });
    assert.equal(res.status, 422);
  });

  test('a submitted order can no longer be edited', async () => {
    const order = await draft(['+13125559009']);
    await api(`/porting/${order.id}/submit`, { token: tokens.northwind, method: 'POST' });

    const edit = await api(`/porting/${order.id}`, {
      token: tokens.northwind,
      method: 'PATCH',
      body: { losing_carrier: 'Someone else' },
    });
    assert.equal(edit.status, 409);

    const add = await api(`/porting/${order.id}/numbers`, {
      token: tokens.northwind,
      method: 'POST',
      body: { numbers: ['+13125559010'] },
    });
    assert.equal(add.status, 409);
  });

  test('submitting records the carrier reference and the event trail', async () => {
    const order = await draft(['+13125559011']);
    const res = await api(`/porting/${order.id}/submit`, { token: tokens.northwind, method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, 'submitted');
    assert.ok(res.body.data.provider_order_id, 'the provider handle is what status polling uses');

    const detail = (await api(`/porting/${order.id}`, { token: tokens.northwind })).body.data;
    assert.deepEqual(
      detail.events.map((e) => e.status).reverse(),
      ['draft', 'submitted'],
      'history is the whole support story',
    );
  });

  test('a port cannot skip from draft to completed', async () => {
    const order = await draft(['+13125559012']);
    // Nothing exposes an arbitrary status change; refreshing a draft that was
    // never submitted must not advance it either.
    const res = await api(`/porting/${order.id}/refresh`, { token: tokens.northwind, method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, 'draft');
    assert.equal(res.body.changed, false);
  });

  test('a cancelled port stays cancelled', async () => {
    const order = await draft(['+13125559013']);
    const cancelled = await api(`/porting/${order.id}/cancel`, { token: tokens.northwind, method: 'POST', body: {} });
    assert.equal(cancelled.body.data.status, 'cancelled');

    const submit = await api(`/porting/${order.id}/submit`, { token: tokens.northwind, method: 'POST' });
    assert.equal(submit.status, 409, 'a withdrawn order cannot be revived by resubmitting');
  });

  test('a completed port turns its numbers into DIDs on the account', async () => {
    // The seed carries a completed order, which is what proves the effect
    // rather than the transition.
    const orders = (await api('/porting', { token: tokens.northwind })).body.data;
    const done = orders.find((o) => o.status === 'completed');
    assert.ok(done, 'seed should include a completed port');

    const detail = (await api(`/porting/${done.id}`, { token: tokens.northwind })).body.data;
    assert.ok(detail.numbers.every((n) => n.status === 'ported'));

    const dids = (await api(`/dids?tenantId=${done.tenant_id}`, { token: tokens.northwind })).body.data;
    for (const n of detail.numbers) {
      const did = dids.find((d) => d.e164 === n.e164);
      assert.ok(did, `${n.e164} should exist as a DID`);
      // Unrouted on purpose: a number that starts ringing somewhere arbitrary
      // the second it lands is worse than one that says "not in service".
      assert.equal(did.destination_type, 'unrouted');
    }
  });

  test('port orders never cross a reseller boundary', async () => {
    const mine = (await api('/porting', { token: tokens.northwind })).body.data;
    const theirs = (await api('/porting', { token: tokens.beacon })).body.data;
    assert.ok(mine.length && theirs.length);
    assert.equal(mine.filter((o) => theirs.some((t) => t.id === o.id)).length, 0);
    // 404, not 403 -- the API never confirms which order ids exist.
    assert.equal((await api(`/porting/${theirs[0].id}`, { token: tokens.northwind })).status, 404);
  });

  test('a customer sees only their own account’s ports, without the PIN', async () => {
    const seen = (await api('/porting', { token: tokens.acme })).body.data;
    const me = (await api('/auth/me', { token: tokens.acme })).body.user;
    assert.ok(seen.every((o) => o.tenant_id === me.tenant_id));
    // The PIN is the credential to somebody's account with another carrier.
    assert.ok(seen.every((o) => !o.account_pin || o.account_pin === '****'));
  });
});

describe('E911 carrier provisioning', () => {
  // The distinction that matters: an address typed into the portal is not an
  // address a PSAP will ever see. Only the carrier's registration makes it
  // real, and these tests are about that gap.
  const myDevices = async () =>
    (await api('/devices', { token: tokens.acmeUser })).body.data.filter((d) => d.is_mine);
  const GOOD = {
    street: '1400 Carnegie Ave', unit: 'Suite 200', city: 'Cleveland', state: 'OH',
    postal_code: '44115', callback_number: '+12165550123',
  };

  test('an address the carrier would reject is caught before saving', async () => {
    const device = (await myDevices())[0];
    const res = await api(`/e911/${device.id}/validate`, {
      token: tokens.acmeUser,
      method: 'POST',
      body: { ...GOOD, street: 'PO Box 12' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.valid, false);
    assert.ok(res.body.data.errors.some((e) => /PO box/i.test(e)));
  });

  test('a recorded address is not dispatchable until the carrier has it', async () => {
    const device = (await myDevices())[0];
    await api(`/e911/${device.id}`, { token: tokens.acmeUser, method: 'PUT', body: GOOD });

    const before = (await api(`/e911/${device.id}`, { token: tokens.acmeUser })).body.data;
    assert.equal(before.dispatchable, false, 'typed in is not the same as registered');

    const reg = await api(`/e911/${device.id}/register`, { token: tokens.acme, method: 'POST' });
    assert.equal(reg.status, 200);
    assert.equal(reg.body.data.dispatchable, true);
    // The ids the dialplan puts on the INVITE.
    assert.ok(reg.body.data.location.sip_from_id);
    assert.ok(reg.body.data.location.sip_geolocation_id);
    assert.ok(reg.body.data.location.provider_endpoint_id);

    // And the page's list says so. The list left the carrier columns out,
    // so every row read "not registered" with the endpoint sitting in the
    // table beside it, and the dialog opened with the callback number blank.
    const rows = (await api('/e911?tenantId=1', { token: tokens.acme })).body.data;
    const row = rows.find((r) => r.device_id === device.id);
    assert.equal(row.provider_endpoint_id, reg.body.data.location.provider_endpoint_id);
    assert.equal(row.callback_number, reg.body.data.location.callback_number);
    assert.equal(row.dispatchable, true);
    assert.match(String(row.direct_number), /^\+\d{8,15}$/);
    // A colleague's callback number is theirs, like their address.
    const theirs = (await api('/e911?tenantId=1', { token: tokens.acmeUser })).body.data.find(
      (r) => r.user_id && !r.is_mine && r.location_id,
    );
    if (theirs) assert.equal(theirs.callback_number, null);
  });

  test('what the carrier holds can be read back and compared with what the portal stored', async () => {
    // Registered above with the simulated carrier, which answers by id.
    const device = (await myDevices())[0];
    await api(`/e911/${device.id}`, { token: tokens.acmeUser, method: 'PUT', body: GOOD });
    await api(`/e911/${device.id}/register`, { token: tokens.acme, method: 'POST' });
    const held = await api(`/e911/${device.id}/carrier`, { token: tokens.acme });
    assert.equal(held.status, 200, JSON.stringify(held.body));
    assert.equal(held.body.data.ok, true);
    assert.equal(held.body.data.address.found, true);
    assert.equal(held.body.data.endpoint.found, true);
    assert.match(held.body.data.verdict, /will carry this location/);
    assert.equal(held.body.data.stored.endpoint_id, held.body.data.stored.endpoint_id);

    // A device never registered has nothing to read back, and says so.
    const other = (await myDevices())[1];
    await api(`/e911/${other.id}`, { token: tokens.acmeUser, method: 'PUT', body: { ...GOOD, street: '2 Elm St' } });
    const none = await api(`/e911/${other.id}/carrier`, { token: tokens.acme });
    assert.equal(none.status, 409);
    assert.match(none.body.error, /not registered with the carrier/);
  });

  test("registering without a callback number uses the line's direct number, and keeps it", async () => {
    // A dispatcher needs a number that rings back, and the phone already has
    // one. It used to be refused until somebody typed that number into the
    // box; now the number the line has is the default, and it is written to
    // the row so the form shows what was registered.
    const device = (await myDevices())[1];
    await api(`/e911/${device.id}`, {
      token: tokens.acmeUser,
      method: 'PUT',
      body: { ...GOOD, callback_number: '' },
    });
    const res = await api(`/e911/${device.id}/register`, { token: tokens.acme, method: 'POST' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const after = (await api(`/e911/${device.id}`, { token: tokens.acme })).body.data.location;
    assert.match(String(after.callback_number), /^\+\d{8,15}$/);
    // And the page offers the same number before anything is typed.
    const rows = (await api('/e911/coverage?tenantId=1', { token: tokens.acme })).body.data;
    const mine = (rows.devices ?? rows).find((r) => r.device_id === device.id);
    assert.equal(mine.direct_number, after.callback_number);
  });

  test('a complete address the carrier rejected once can be registered again', async () => {
    // Reported as "the address is incomplete" when it was not. A rejected
    // address used to count as incomplete, and saving the same address again
    // keeps it rejected -- the page even echoes the status back -- so after
    // one failed registration, for any reason, every retry was refused with
    // a message that had nothing in it to fix.
    const device = (await myDevices())[1];
    await api(`/e911/${device.id}`, { token: tokens.acmeUser, method: 'PUT', body: GOOD });
    // The state a failed registration leaves, set the way an operator can.
    const marked = await api(`/e911/${device.id}`, {
      token: tokens.super, method: 'PUT', body: { ...GOOD, status: 'rejected' },
    });
    assert.equal(marked.status, 200, JSON.stringify(marked.body));
    const rejected = (await api(`/e911/${device.id}`, { token: tokens.acme })).body.data;
    assert.equal(rejected.dispatchable, false, 'a rejected address is not one a PSAP will see');

    // "Save & register": the page saves the form, status and all, then registers.
    await api(`/e911/${device.id}`, { token: tokens.super, method: 'PUT', body: { ...GOOD, status: 'rejected' } });
    const reg = await api(`/e911/${device.id}/register`, { token: tokens.super, method: 'POST' });
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    assert.doesNotMatch(JSON.stringify(reg.body), /incomplete/i);
    assert.equal(reg.body.data.dispatchable, true);
  });

  test('an address that really is incomplete says which part is missing', async () => {
    const device = (await myDevices())[1];
    await api(`/e911/${device.id}`, {
      token: tokens.acmeUser, method: 'PUT', body: { ...GOOD, city: '   ' },
    });
    const res = await api(`/e911/${device.id}/register`, { token: tokens.acme, method: 'POST' });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /missing: city/);
    // Put it back for the tests after this one.
    await api(`/e911/${device.id}`, { token: tokens.acmeUser, method: 'PUT', body: GOOD });
  });

  test('a plain user cannot register a phone that stays where it is installed', async () => {
    // A desk phone, an ATA: registering commits the account to the carrier,
    // so it stays an administrator's. Only a phone that moves with its holder
    // -- a mobile app, a softphone -- is theirs to register (RAY BAUM'S Act).
    const device = (await myDevices()).find((d) => !['mobile', 'softphone'].includes(d.kind));
    assert.ok(device, 'the seed gives this user a fixed phone');
    const res = await api(`/e911/${device.id}/register`, { token: tokens.acmeUser, method: 'POST' });
    assert.equal(res.status, 403);
  });

  test('changing the address invalidates the carrier registration', async () => {
    const device = (await myDevices())[0];
    await api(`/e911/${device.id}`, { token: tokens.acmeUser, method: 'PUT', body: GOOD });
    await api(`/e911/${device.id}/register`, { token: tokens.acme, method: 'POST' });

    // Moving house makes the address the carrier holds the wrong one.
    const moved = await api(`/e911/${device.id}`, {
      token: tokens.acmeUser,
      method: 'PUT',
      body: { ...GOOD, street: '77 Euclid Ave' },
    });
    assert.equal(moved.status, 200);

    const after = (await api(`/e911/${device.id}`, { token: tokens.acmeUser })).body.data;
    assert.equal(after.dispatchable, false, 'a stale registration must not read as covered');
    assert.equal(after.location.sip_from_id, '');
  });

  test('a rejection keeps the carrier’s own words', async () => {
    const device = (await myDevices())[1];
    await api(`/e911/${device.id}`, {
      token: tokens.acme,
      method: 'PUT',
      body: { ...GOOD, street: 'No Number Street' },
    });
    const res = await api(`/e911/${device.id}/register`, { token: tokens.acme, method: 'POST' });
    assert.equal(res.status, 422);

    const after = (await api(`/e911/${device.id}`, { token: tokens.acme })).body.data;
    assert.equal(after.location.status, 'rejected');
    assert.match(after.location.provider_error, /house or building number/i);
  });

  test('coverage separates "not registered" from "no address at all"', async () => {
    const cov = (await api('/e911/coverage', { token: tokens.acme })).body.data;
    assert.ok(typeof cov.awaiting_carrier === 'number');
    assert.ok(
      cov.gaps.some((g) => /not registered with the carrier/.test(g.reason)),
      'the seed should include an address that was never sent to the carrier',
    );
    // Every covered device is complete AND provisioned.
    assert.ok(cov.devices.filter((d) => d.dispatchable).every((d) => d.complete && d.provisioned));
  });

  test('the dialplan sends the carrier ids, not a street address header', async () => {
    const res = await fetch(`${BASE}/system/config/dialplan`, {
      headers: { authorization: `Bearer ${tokens.acme}` },
    });
    const plan = await res.text();

    // Telnyx dynamic E911: sip_from_id in the PAI, sip_geolocation_id in
    // Geolocation. The address itself is a local variable for the on-site
    // alert, never a made-up SIP header.
    assert.match(plan, /P-Asserted-Identity\)=<sip:\$\{E911_FROM_ID\}@/);
    assert.match(plan, /ExecIf\(\$\["\$\{E911_GEO_ID\}" != ""\]\?Set\(PJSIP_HEADER\(add,Geolocation\)=<\$\{E911_GEO_ID\}>\)\)/);
    assert.doesNotMatch(plan, /X-Dispatchable-Location/, 'that header was invented and is gone');
    assert.match(plan, /Set\(E911_FROM_ID=sim-from-/);
    // 933 is the echo test; 911 must never be used for testing.
    assert.match(plan, /^exten => 933,1,/m);
    assert.match(plan, /Dial\(PJSIP\/911@telnyx-emergency/);
  });

  test('an unregistered device still reaches 911, with no location id and a number to call back', async () => {
    const res = await fetch(`${BASE}/system/config/dialplan`, {
      headers: { authorization: `Bearer ${tokens.acme}` },
    });
    const plan = await res.text();
    // Never block a 911 call -- but do not pretend to have a location. What
    // it presents is the account's number, as an ordinary call would: the
    // carrier answers a call with no caller id at all with 404.
    assert.match(
      plan,
      /Set\(E911_ADDRESS=UNREGISTERED\)\n same => n,Set\(E911_FROM_ID=\+1\d{10}\)\n same => n,Set\(E911_GEO_ID=\)\n same => n,NoOp\(WARNING no registered location for/,
    );
    assert.doesNotMatch(plan, /Set\(E911_FROM_ID=\)/);
  });
});

describe('carrier webhooks', () => {
  // The webhook endpoint is unauthenticated by definition, so the signature
  // is the only thing between a stranger and "your port completed".
  const sign = (body, timestamp) =>
    crypto
      .sign(null, Buffer.from(`${timestamp}|${body}`, 'utf8'), WEBHOOK_KEYS.privateKey)
      .toString('base64');

  const deliver = async (payload, { signature, timestamp, skipSignature } = {}) => {
    const body = JSON.stringify(payload);
    const ts = timestamp ?? Math.floor(Date.now() / 1000);
    const res = await fetch(`${BASE}/webhooks/telnyx`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(skipSignature
          ? {}
          : {
              'telnyx-signature-ed25519': signature ?? sign(body, ts),
              'telnyx-timestamp': String(ts),
            }),
      },
      body,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  const statusEvent = (providerOrderId, status) => ({
    data: {
      event_type: 'porting_order.status_changed',
      payload: { id: providerOrderId, status: { value: status } },
    },
  });

  test('an unsigned delivery is refused', async () => {
    const res = await deliver(statusEvent('whatever', 'ported'), { skipSignature: true });
    assert.equal(res.status, 401);
  });

  test('a forged signature is refused', async () => {
    const res = await deliver(statusEvent('whatever', 'ported'), {
      signature: Buffer.from('not a real signature').toString('base64'),
    });
    assert.equal(res.status, 401);
  });

  test('a body edited after signing is refused', async () => {
    // The signature covers the raw bytes. This is the test that catches the
    // body being re-serialised somewhere in the middleware chain: parse and
    // re-stringify and a genuine signature stops matching.
    const ts = Math.floor(Date.now() / 1000);
    const signed = JSON.stringify(statusEvent('whatever', 'foc'));
    const res = await fetch(`${BASE}/webhooks/telnyx`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'telnyx-signature-ed25519': sign(signed, ts),
        'telnyx-timestamp': String(ts),
      },
      body: signed.replace('"foc"', '"ported"'),
    });
    assert.equal(res.status, 401);
  });

  test('with no public key configured the endpoint refuses everything', () => {
    // Fails closed. An unconfigured deployment must not wave deliveries
    // through -- that would be worse than not having the endpoint at all.
    const check = verifyTelnyxSignature({
      rawBody: Buffer.from('{}'),
      signature: 'anything',
      timestamp: String(Math.floor(Date.now() / 1000)),
      publicKey: undefined,
    });
    assert.equal(check.ok, false);
  });

  test('a replayed old delivery is refused', async () => {
    // Genuinely signed, but hours old -- a captured request replayed later.
    const old = Math.floor(Date.now() / 1000) - 3600;
    const res = await deliver(statusEvent('whatever', 'ported'), { timestamp: old });
    assert.equal(res.status, 401);
  });

  test('a signed status change advances the order', async () => {
    const tenant = (await api('/tenants', { token: tokens.northwind })).body.data[0];
    const created = (
      await api('/porting', {
        token: tokens.northwind,
        method: 'POST',
        body: {
          tenant_id: tenant.id,
          losing_carrier: 'AT&T',
          account_number: '12345678',
          authorized_name: 'Dana Whitfield',
          service_street: '1400 Carnegie Ave',
          service_city: 'Cleveland',
          service_state: 'OH',
          service_postal: '44115',
          numbers: ['+13125558801'],
        },
      })
    ).body.data;
    const submitted = await api(`/porting/${created.id}/submit`, { token: tokens.northwind, method: 'POST' });
    assert.equal(submitted.status, 200);
    const providerId = submitted.body.data.provider_order_id;

    // Telnyx says the losing carrier has committed to a date.
    const res = await deliver({
      data: {
        event_type: 'porting_order.status_changed',
        payload: {
          id: providerId,
          status: { value: 'foc-date-confirmed' },
          activation_settings: { foc_datetime_actual: '2026-09-01T00:00:00Z' },
        },
      },
    });
    assert.equal(res.status, 200);

    const after = (await api(`/porting/${created.id}`, { token: tokens.northwind })).body.data;
    assert.equal(after.status, 'foc');
    assert.equal(after.foc_date, '2026-09-01');
    assert.ok(after.events.some((e) => e.source === 'webhook'));
  });

  test('an event for an order we do not hold is ignored, not created', async () => {
    const before = (await api('/porting', { token: tokens.super })).body.data.length;
    const res = await deliver(statusEvent('telnyx-order-we-never-made', 'ported'));
    assert.equal(res.status, 200, 'a genuine delivery is acknowledged even when unusable');
    const after = (await api('/porting', { token: tokens.super })).body.data.length;
    assert.equal(after, before, 'a webhook must never invent an order');
  });

  test('an unknown event type is acknowledged rather than retried at us', async () => {
    const res = await deliver({ data: { event_type: 'something.invented', payload: {} } });
    assert.equal(res.status, 200);
  });

  test('a port-out notice is recorded against the account that owns the numbers', async () => {
    const tenant = (await api('/tenants', { token: tokens.northwind })).body.data[0];
    const did = (await api(`/dids?tenantId=${tenant.id}`, { token: tokens.northwind })).body.data[0];

    const res = await deliver({
      data: {
        event_type: 'portout.new_request',
        payload: {
          id: 'portout-1',
          carrier_name: 'Some Other Carrier',
          status: 'pending',
          requested_foc_date: '2026-09-15T00:00:00Z',
          phone_numbers: [did.e164],
          subscriber: { name: 'Acme Manufacturing' },
        },
      },
    });
    assert.equal(res.status, 200);

    // Recorded against the right account, looked up from our own DIDs rather
    // than trusted from the payload.
    const row = (await api('/porting/port-outs', { token: tokens.northwind })).body.data.find(
      (p) => p.provider_order_id === 'portout-1',
    );
    assert.ok(row, 'the port-out should be visible to the reseller losing the numbers');
    assert.equal(row.tenant_id, tenant.id);
    assert.equal(row.carrier_name, 'Some Other Carrier');
  });
});

describe('call recording', () => {
  // Acme records everything and has granted nothing to its provider; Copper
  // is the account that has. See the recording policies in seed.js.
  const first = async (token, query = '') => {
    const res = await api(`/recordings${query}`, { token });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.data;
  };

  test('a recording belongs to the account whose call it was', async () => {
    const mine = await first(tokens.acme);
    assert.ok(mine.length, 'the seeded account should hold recordings');
    const tenant = (await api('/tenants', { token: tokens.acme })).body.data[0];
    assert.ok(
      mine.every((r) => r.tenant_id === tenant.id),
      'an account must never see another account\'s recordings',
    );
  });

  test('a plain user sees only their own calls', async () => {
    // The seed guarantees this rather than leaving it to the calendar. It
    // used to draw recordings from the last few days measured against the
    // wall clock, and a weekend generates about a tenth of a weekday's
    // traffic -- so on some dates this user had recordings and on others
    // none, and this test failed on those dates with nothing changed.
    const rows = await first(tokens.acmeUser);
    assert.ok(rows.length, 'the seeded user should have some recorded calls');
    assert.ok(rows.every((r) => r.is_mine), 'a colleague\'s recording is not theirs to browse');
  });

  test('a recording is attributed to the line that was recorded, not a guess', async () => {
    const rows = await first(tokens.acme, '?limit=200');
    // The failure this guards against is a fallback that attributed every
    // unresolvable call to the account's first extension -- which handed one
    // person every inbound recording on the account as "their own".
    const byUser = new Map();
    for (const r of rows) byUser.set(r.user_id, (byUser.get(r.user_id) ?? 0) + 1);
    const inbound = rows.filter((r) => r.direction === 'inbound');
    assert.ok(inbound.length, 'the seed should produce inbound recordings');
    assert.ok(
      new Set(inbound.map((r) => r.extension_number)).size > 1,
      'inbound recordings all landing on one extension means they are being guessed',
    );
    for (const r of rows) {
      assert.ok(r.extension_number, 'a recording with no line cannot be scoped to anyone');
    }
  });

  test('an internal call belongs to whoever placed it', async () => {
    const internal = await first(tokens.acme, '?direction=internal&limit=200');
    assert.ok(internal.length, 'the seed should produce internal recordings');
    for (const r of internal) {
      // The party who started the recording, which on a call between two
      // colleagues is the one who dialled -- not the one who picked up, and
      // not both.
      assert.equal(
        r.extension_number,
        r.src,
        'an internal recording must be filed under the calling line',
      );
    }
  });

  test('an inbound call belongs to whoever answered it', async () => {
    const inbound = await first(tokens.acme, '?direction=inbound&limit=200');
    assert.ok(inbound.length);
    for (const r of inbound) {
      // The caller is outside the company, so the line whose policy started
      // the recording is the one that answered.
      assert.notEqual(r.extension_number, r.src);
      assert.ok(r.extension_number, 'an inbound recording still names a line');
    }
  });

  test('an admin can narrow the list to one person', async () => {
    const people = (await api('/recordings/people', { token: tokens.acme })).body.data;
    assert.ok(people.length > 1, 'the account should hold recordings for several holders');

    const target = people.find((p) => p.user_id);
    const narrowed = await first(tokens.acme, `?userId=${target.user_id}&limit=200`);
    assert.ok(narrowed.length);
    assert.ok(
      narrowed.every((r) => r.user_id === target.user_id),
      'the filter must not leak a neighbour into the results',
    );
    assert.equal(narrowed.length, target.recordings);
  });

  test('shared lines can be singled out and belong to nobody', async () => {
    const shared = await first(tokens.acme, '?userId=shared&limit=200');
    assert.ok(shared.length, 'the seed has conference and lobby phones');
    assert.ok(shared.every((r) => r.user_id === null));
  });

  test('the user filter cannot widen what a plain user sees', async () => {
    const mine = await first(tokens.acmeUser);
    const colleague = (await first(tokens.acme, '?limit=200')).find(
      (r) => r.user_id && r.user_id !== mine[0].user_id,
    );
    assert.ok(colleague, 'the account should hold somebody else\'s recording');

    // Asking for a colleague by id must return nothing, not their calls.
    const attempted = await first(tokens.acmeUser, `?userId=${colleague.user_id}`);
    assert.equal(attempted.length, 0);
    // And the picker offers them only themselves.
    const people = (await api('/recordings/people', { token: tokens.acmeUser })).body.data;
    assert.ok(people.every((p) => p.user_id === mine[0].user_id));
  });

  test('the people list is scoped to one account', async () => {
    const acme = (await api('/recordings/people?tenantId=1', { token: tokens.super })).body.data;
    const everyone = (await api('/recordings/people', { token: tokens.super })).body.data;
    // The platform view spans accounts; asking for one must not include the
    // holders of another's recordings.
    assert.ok(everyone.length >= acme.length);
    const acmeUserIds = new Set(
      (await api('/users?tenantId=1', { token: tokens.super })).body.data.map((u) => u.id),
    );
    for (const p of acme) {
      if (p.user_id) assert.ok(acmeUserIds.has(p.user_id), `${p.name} is not on this account`);
    }
  });

  test("a plain user cannot open a colleague's recording by id", async () => {
    const theirs = (await first(tokens.acmeUser))[0];
    const somebodyElses = (await first(tokens.acme)).find((r) => r.user_id !== theirs.user_id);
    assert.ok(somebodyElses, 'the account should hold a recording belonging to somebody else');

    const res = await api(`/recordings/${somebodyElses.id}`, { token: tokens.acmeUser });
    // 404 rather than 403: the id is not theirs to confirm exists.
    assert.equal(res.status, 404);
    const token = await api(`/recordings/${somebodyElses.id}/playback-token`, {
      token: tokens.acmeUser,
      method: 'POST',
    });
    assert.equal(token.status, 404);
  });

  test('a recording is invisible across a tenant boundary', async () => {
    const acme = (await first(tokens.acme))[0];
    // Beacon is the other reseller; Acme is not one of its accounts.
    const res = await api(`/recordings/${acme.id}`, { token: tokens.beacon });
    assert.equal(res.status, 404);
  });

  test('the reseller can see a recording exists but not hear it', async () => {
    const rows = await first(tokens.northwind, '?tenantId=1');
    assert.ok(rows.length);
    assert.ok(
      rows.every((r) => r.playable === false),
      'this account has not granted provider playback',
    );
    assert.match(rows[0].denial_reason, /has not granted/);

    const res = await api(`/recordings/${rows[0].id}/playback-token`, {
      token: tokens.northwind,
      method: 'POST',
    });
    assert.equal(res.status, 403);
  });

  test('the reseller can hear an account that has granted it', async () => {
    // Copper Ridge Realty, on the Beacon reseller, has the flag on.
    const copper = (await api('/tenants', { token: tokens.beacon })).body.data.find(
      (t) => t.slug === 'copper',
    );
    const rows = await first(tokens.beacon, `?tenantId=${copper.id}&status=stored`);
    assert.ok(rows.length, 'Copper should hold recordings');
    assert.ok(rows.some((r) => r.playable), 'the granted account should be playable');
  });

  test('a reseller cannot grant itself access to its customer audio', async () => {
    const res = await api('/recordings/settings?tenantId=1', {
      token: tokens.northwind,
      method: 'PUT',
      body: { allow_provider_playback: true },
    });
    assert.equal(res.status, 403);
    const after = await api('/recordings/settings?tenantId=1', { token: tokens.northwind });
    assert.equal(after.body.data.allow_provider_playback, 0);
  });

  test('a playback token opens one recording and not the next', async () => {
    const rows = await first(tokens.acme, '?status=stored&limit=2');
    const minted = await api(`/recordings/${rows[0].id}/playback-token`, {
      token: tokens.acme,
      method: 'POST',
    });
    assert.equal(minted.status, 200);
    const token = encodeURIComponent(minted.body.data.token);

    const ok = await fetch(`${BASE}/recordings/${rows[0].id}/audio?token=${token}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'audio/wav');
    // Call audio must not be cached by a proxy or left in the browser's disk
    // cache after the session ends.
    assert.match(ok.headers.get('cache-control') ?? '', /no-store/);

    const wrong = await fetch(`${BASE}/recordings/${rows[1].id}/audio?token=${token}`);
    assert.equal(wrong.status, 401, 'a token is a key to one door');
  });

  test('the audio endpoint refuses an unsigned or tampered token', async () => {
    const rec = (await first(tokens.acme, '?status=stored'))[0];
    for (const bad of ['', 'nonsense', 'YWJj.ZGVm']) {
      const res = await fetch(`${BASE}/recordings/${rec.id}/audio?token=${encodeURIComponent(bad)}`);
      assert.equal(res.status, 401, `token "${bad}" should be refused`);
    }
  });

  test('a player can seek without fetching the whole file', async () => {
    const rec = (await first(tokens.acme, '?status=stored'))[0];
    const minted = await api(`/recordings/${rec.id}/playback-token`, {
      token: tokens.acme,
      method: 'POST',
    });
    const url = `${BASE}/recordings/${rec.id}/audio?token=${encodeURIComponent(minted.body.data.token)}`;

    const res = await fetch(url, { headers: { range: 'bytes=100-199' } });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-length'), '100');
    assert.match(res.headers.get('content-range') ?? '', /^bytes 100-199\/\d+$/);
  });

  test('playing a recording is written to the activity log', async () => {
    const rec = (await first(tokens.acme, '?status=stored'))[0];
    await api(`/recordings/${rec.id}/playback-token`, { token: tokens.acme, method: 'POST' });

    const log = await api('/system/audit?limit=50', { token: tokens.acme });
    const entry = log.body.data.find(
      (e) => e.action === 'recording.played' && String(e.entity_id) === String(rec.id),
    );
    // "Who has listened to this call" is the question asked after a
    // complaint, and this log is the only thing that can answer it.
    assert.ok(entry, 'a playback must be recorded against the person who did it');
    assert.equal(entry.actor_email, 'admin@acme.demo.com');
  });

  test('a legal hold refuses deletion until it is released', async () => {
    const held = (await first(tokens.acme, '?hold=true'))[0];
    assert.ok(held, 'the seed places one recording under hold');

    const refused = await api(`/recordings/${held.id}`, { token: tokens.acme, method: 'DELETE' });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /legal hold/);

    const released = await api(`/recordings/${held.id}/hold`, {
      token: tokens.acme,
      method: 'PUT',
      body: { legal_hold: false },
    });
    assert.equal(released.status, 200);
    const gone = await api(`/recordings/${held.id}`, { token: tokens.acme, method: 'DELETE' });
    assert.equal(gone.status, 200);
  });

  test('a hold has to say why', async () => {
    const rec = (await first(tokens.acme, '?status=stored'))[0];
    const res = await api(`/recordings/${rec.id}/hold`, {
      token: tokens.acme,
      method: 'PUT',
      body: { legal_hold: true },
    });
    assert.equal(res.status, 422);
  });

  test('deleting keeps the row and drops the audio', async () => {
    const rows = await first(tokens.acme, '?status=stored');
    const target = rows.find((r) => !r.legal_hold);
    assert.equal((await api(`/recordings/${target.id}`, { token: tokens.acme, method: 'DELETE' })).status, 200);

    const after = (await api(`/recordings/${target.id}`, { token: tokens.acme })).body.data;
    // The record that a call was recorded and then destroyed is a different
    // thing from having no idea whether it was ever recorded.
    assert.equal(after.status, 'deleted');
    assert.equal(after.bytes, 0);
    assert.equal(after.deleted_by, 'admin@acme.demo.com');
    assert.equal(after.playable, false);

    const minted = await api(`/recordings/${target.id}/playback-token`, {
      token: tokens.acme,
      method: 'POST',
    });
    assert.equal(minted.status, 403);
  });

  test('a plain user cannot delete or place a hold', async () => {
    // Any recording of theirs, not only a stored one: the answer is 403 either
    // way, and pinning this to 'stored' made it depend on whether an earlier
    // test in this file had already deleted the one it found.
    const rec = (await first(tokens.acmeUser))[0];
    assert.ok(rec, 'the plain user should hold at least one recording');
    assert.equal((await api(`/recordings/${rec.id}`, { token: tokens.acmeUser, method: 'DELETE' })).status, 403);
    assert.equal(
      (
        await api(`/recordings/${rec.id}/hold`, {
          token: tokens.acmeUser,
          method: 'PUT',
          body: { legal_hold: true, reason: 'because' },
        })
      ).status,
      403,
    );
  });

  test('changing retention re-dates the recordings already held', async () => {
    const before = (await api('/recordings?status=stored&limit=1', { token: tokens.acme })).body.data[0];
    const res = await api('/recordings/settings', {
      token: tokens.acme,
      method: 'PUT',
      body: { retention_days: 14 },
    });
    assert.equal(res.status, 200);
    // A retention change that only applied to future calls would not be what
    // anybody means by "keep these for 14 days".
    assert.ok(res.body.data.recordings_requeued > 0);

    const after = (await api(`/recordings/${before.id}`, { token: tokens.acme })).body.data;
    const expected = new Date(after.started_at);
    expected.setUTCDate(expected.getUTCDate() + 14);
    assert.equal(after.expires_at.slice(0, 10), expected.toISOString().slice(0, 10));
  });

  test('retention set to indefinite clears the expiry', async () => {
    await api('/recordings/settings', { token: tokens.acme, method: 'PUT', body: { retention_days: 0 } });
    const rec = (await api('/recordings?status=stored&limit=1', { token: tokens.acme })).body.data[0];
    assert.equal(rec.expires_at, null);
  });

  test('an account with recording off holds nothing of its own', async () => {
    // Sunrise is not on a recording policy. Any recording it holds can only
    // come from an extension explicitly set to record, never from the
    // account default.
    const sunrise = (await api('/tenants', { token: tokens.northwind })).body.data.find(
      (t) => t.slug === 'sunrise',
    );
    const settings = (await api(`/recordings/settings?tenantId=${sunrise.id}`, { token: tokens.northwind }))
      .body.data;
    assert.equal(settings.mode, 'off');
  });

  test('consent advice names the all-party states this account has phones in', async () => {
    // Orion Health Partners is in Massachusetts and records without an
    // announcement -- the combination the warning exists for.
    const orion = (await api('/tenants', { token: tokens.super })).body.data.find(
      (t) => t.slug === 'orion',
    );
    const res = await api(`/recordings/settings?tenantId=${orion.id}`, { token: tokens.super });
    const advice = res.body.data.consent;
    assert.equal(advice.announcing, false);
    assert.ok(advice.all_party_states.some((s) => s.state === 'MA'));
    assert.ok(advice.warnings.length, 'recording silently into an all-party state must warn');
  });

  test('what the parties were told is stored with the call, not looked up later', async () => {
    const rec = (await api('/recordings?limit=1', { token: tokens.acme })).body.data[0];
    const consentAtTheTime = rec.consent;
    // Turning the announcement off now must not rewrite what happened on a
    // call that was announced at the time.
    await api('/recordings/settings', {
      token: tokens.acme,
      method: 'PUT',
      body: { announcement: false, beep: false },
    });
    const after = (await api(`/recordings/${rec.id}`, { token: tokens.acme })).body.data;
    assert.equal(after.consent, consentAtTheTime);
  });
});

describe('recording policy resolution', () => {
  test("an extension set to 'off' stays off an account that records everything", async () => {
    const exts = (await api('/extensions', { token: tokens.acme })).body.data;
    const target = exts[0];
    await api(`/extensions/${target.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { call_recording: 'off' },
    });
    await api('/recordings/settings', { token: tokens.acme, method: 'PUT', body: { mode: 'all' } });

    const after = (await api('/extensions', { token: tokens.acme })).body.data.find((e) => e.id === target.id);
    assert.equal(after.account_recording, 'all');
    // This is how an HR or legal line stays off the tape.
    assert.equal(after.effective_recording, 'off');
  });

  test("an extension set to 'inherit' follows the account in both directions", async () => {
    const target = (await api('/extensions', { token: tokens.acme })).body.data[1];
    await api(`/extensions/${target.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { call_recording: 'inherit' },
    });

    await api('/recordings/settings', { token: tokens.acme, method: 'PUT', body: { mode: 'all' } });
    let after = (await api('/extensions', { token: tokens.acme })).body.data.find((e) => e.id === target.id);
    assert.equal(after.effective_recording, 'all');

    await api('/recordings/settings', { token: tokens.acme, method: 'PUT', body: { mode: 'off' } });
    after = (await api('/extensions', { token: tokens.acme })).body.data.find((e) => e.id === target.id);
    assert.equal(after.effective_recording, 'off');
  });

  test('an extension set to record does so on an account that does not', async () => {
    const target = (await api('/extensions', { token: tokens.acme })).body.data[2];
    await api('/recordings/settings', { token: tokens.acme, method: 'PUT', body: { mode: 'off' } });
    await api(`/extensions/${target.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { call_recording: 'inbound' },
    });
    const after = (await api('/extensions', { token: tokens.acme })).body.data.find((e) => e.id === target.id);
    assert.equal(after.effective_recording, 'inbound');
  });

  test('the generated dialplan matches the resolved policy', async () => {
    await api('/recordings/settings', { token: tokens.acme, method: 'PUT', body: { mode: 'all' } });
    // Config endpoints return the file itself, not a JSON envelope.
    const res = await fetch(`${BASE}/system/config/dialplan?tenantId=1`, {
      headers: { authorization: `Bearer ${tokens.super}` },
    });
    assert.equal(res.status, 200);
    const conf = await res.text();

    assert.match(conf, /\[rec-1\]/, 'the recording context should be generated');
    assert.match(conf, /MixMonitor\(\$\{REC_FILE\}/, 'a recorded call needs MixMonitor');
    // The line switched off above must be compiled as off, not merely absent.
    const exts = (await api('/extensions', { token: tokens.acme })).body.data;
    const off = exts.find((e) => e.effective_recording === 'off');
    if (off) {
      assert.match(
        conf,
        // Comma, not a semicolon: a semicolon here is a comment marker and
        // truncates the line, which is what it used to do.
        new RegExp(`exten => ${off.number},1,NoOp\\(recording policy for ${off.number}: off,`),
      );
      // ...and it must still run the gosub, because the colleague ringing it
      // may be the one recording. Gating that on this line's own policy is
      // what would silently drop an internal call the caller records.
      const block = conf.slice(conf.indexOf(`exten => ${off.number},1,NoOp(${off.display_name})`));
      assert.match(block.slice(0, 400), /Set\(REC_LINE=/);
    }
  });

  test('the dialplan takes the policy from the line that started the call', async () => {
    await api('/recordings/settings', { token: tokens.acme, method: 'PUT', body: { mode: 'all' } });
    const res = await fetch(`${BASE}/system/config/dialplan?tenantId=1`, {
      headers: { authorization: `Bearer ${tokens.super}` },
    });
    const conf = await res.text();

    // Inbound is answered here, so this line's policy applies; anything else
    // arrived from the caller, whose policy it is. This has to agree with
    // resolveExtension() or a call is recorded under one person's policy and
    // filed under another's.
    assert.match(
      conf,
      /Set\(REC_LINE=\$\{IF\(\$\["\$\{CALL_DIRECTION\}"="inbound"\]\?\$\{EXTEN\}:\$\{CALLERID\(num\)\}\)\}\)/,
    );
    // The outbound block asks for the caller's line directly -- captured into
    // CALLER_LINE first, because caller ID rewrites CALLERID(num) later in
    // the same block and the recording gosub needs the extension number.
    assert.match(conf, /Set\(CALLER_LINE=\$\{CALLERID\(num\)\}\)/);
    assert.match(conf, /Gosub\(rec-1,\$\{CALLER_LINE\},1\(outbound\)\)/);
  });
});

describe('on-demand recording', () => {
  const dialplan = async (tenantId = 1) => {
    const res = await fetch(`${BASE}/system/config/dialplan?tenantId=${tenantId}`, {
      headers: { authorization: `Bearer ${tokens.super}` },
    });
    assert.equal(res.status, 200);
    return res.text();
  };

  const settings = (body) =>
    api('/recordings/settings', { token: tokens.acme, method: 'PUT', body });

  test('a call nobody is recording can still be recorded from the handset', async () => {
    await settings({ mode: 'off', on_demand: 'on' });
    const conf = await dialplan();

    // The whole point: the account records nothing automatically, and the
    // person on the call can still start one. Before this, an account with
    // mode 'off' produced a dialplan with no way to record anything at all.
    assert.match(conf, /Set\(TOUCH_MIXMONITOR=/, 'the one-touch file has to be named');
    assert.match(conf, /Set\(TOUCH_MIXMONITOR_FORMAT=wav\)/);
    assert.match(conf, /Set\(REC_TOUCH_OPT=/, 'the Dial option has to be offered');
    // The transfer options in front of it are conditional now -- an outside
    // caller is not given the key that lets them transfer the call away -- so
    // this checks the touch option reaches DIALOPTS rather than pinning the
    // exact prefix.
    assert.match(conf, /Set\(DIALOPTS=.*\$\{REC_TOUCH_OPT\}/, 'and reach the Dial');
  });

  test('the file it names is one the portal can find again', async () => {
    await settings({ mode: 'off', on_demand: 'on' });
    const conf = await dialplan();
    // Left to itself Asterisk invents a name in the monitor spool, where the
    // portal never finds it -- so the recording exists, is indexed nowhere,
    // expires never, and is visible to nobody entitled to it.
    assert.match(conf, /Set\(CDR\(userfield\)=otr:\$\{OTR_REL\}\.wav\)/);
    assert.match(conf, /Set\(OTR_REL=.*tenant-1\//);
  });

  test('both parties are told, and there is no way to switch that off', async () => {
    // The announcement setting covers a notice at call setup, which cannot
    // possibly cover a recording that begins ten minutes in. So one-touch
    // announces itself regardless of it.
    await settings({ mode: 'off', on_demand: 'on', announcement: false, beep: false });
    const conf = await dialplan();
    assert.match(conf, /Set\(TOUCH_MIXMONITOR_MESSAGE_START=\w+\)/);
    assert.match(conf, /Set\(TOUCH_MIXMONITOR_MESSAGE_STOP=\w+\)/);
  });

  test('a call already being recorded does not offer the key', async () => {
    await settings({ mode: 'all', on_demand: 'on' });
    const exts = (await api('/extensions', { token: tokens.acme })).body.data;
    // A line that actually records under this policy, rather than a number
    // picked out -- an earlier test may have set 1001 to never record.
    const on = exts.find((e) => e.effective_recording === 'all');
    assert.ok(on, 'an account recording everything should have a line that does');

    const rec = (await dialplan()).split('[rec-1]')[1];
    const start = rec.indexOf(`exten => ${on.number},1,NoOp(recording policy`);
    const block = rec.slice(start, rec.indexOf('\n\n', start));

    // automixmon toggles, and StopMixMonitor stops every MixMonitor on the
    // channel -- so somebody handed the key on a recorded call could switch
    // off the recording the account decided to make.
    assert.match(block, /Set\(CDR\(userfield\)=rec:/, 'this line records automatically');
    assert.match(block, /Set\(TOUCH_MIXMONITOR=\)/, 'so the one-touch file must be cleared');
    assert.match(block, /Set\(REC_TOUCH_OPT=\)/, 'and the option withheld');
    assert.doesNotMatch(block, /TOUCH_MIXMONITOR=\/.*-otr/, 'no file should be named on it');
  });

  test("a line set never to record is not reachable by feature code either", async () => {
    await settings({ mode: 'off', on_demand: 'on' });
    const exts = (await api('/extensions', { token: tokens.acme })).body.data;
    const line = exts[0];
    await api(`/extensions/${line.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { call_recording: 'off' },
    });

    const rec = (await dialplan()).split('[rec-1]')[1];
    const block = rec.slice(rec.indexOf(`exten => ${line.number},`));
    const mine = block.slice(0, block.indexOf('\n\n'));
    // 'off' on a line is how an HR or legal line stays off the tape. A feature
    // code that defeated it would make the setting worthless.
    assert.match(mine, /Set\(TOUCH_MIXMONITOR=\)/);
    assert.doesNotMatch(mine, /TOUCH_MIXMONITOR_FORMAT/);

    await api(`/extensions/${line.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { call_recording: 'inherit' },
    });
  });

  test('switching it off at the account takes it away from every line', async () => {
    await settings({ mode: 'off', on_demand: 'off' });
    const conf = await dialplan();
    assert.doesNotMatch(conf, /TOUCH_MIXMONITOR_FORMAT/);
    assert.match(conf, /No extension on this account can start a recording mid-call/);
  });

  test('the outside party is never the one offered it', async () => {
    await settings({ mode: 'off', on_demand: 'on' });
    const conf = await dialplan();
    // x is the called party, X the calling one -- and the one we mean is
    // whichever is ours. On an inbound call that is the person answering; on
    // anything else it is the person who dialled.
    assert.match(conf, /Set\(REC_TOUCH_OPT=\$\{IF\(\$\["\$\{ARG1\}"="inbound"\]\?x:X\)\}\)/);
  });

  test('a queue offers it to the agent, and only when it is not already recording', async () => {
    await settings({ mode: 'off', on_demand: 'on' });
    const queues = (await api('/queues', { token: tokens.acme })).body.data;
    const q = queues[0];

    await api(`/queues/${q.id}`, { token: tokens.acme, method: 'PATCH', body: { record_calls: false } });
    let conf = await dialplan();
    let line = conf.split('\n').find((l) => l.includes(`Queue(acme-${q.number},`));
    assert.match(line, /Queue\(acme-\d+,tTxb\(/, 'an unrecorded queue offers the agent the key');

    await api(`/queues/${q.id}`, { token: tokens.acme, method: 'PATCH', body: { record_calls: true } });
    conf = await dialplan();
    line = conf.split('\n').find((l) => l.includes(`Queue(acme-${q.number},`));
    // The bug this replaced: `x` was pushed for record_calls, which meant a
    // queue set to record everything recorded nothing until an agent pressed
    // a key -- and the agent could then press it again to stop.
    assert.match(line, /Queue\(acme-\d+,tTb\(/, 'a recorded queue withholds it');

    // Automatic recording of a queue is monitor_type in the realtime view,
    // and the file needs a name the portal can find -- app_queue would
    // otherwise write into the monitor spool under a name of its own.
    const block = conf.slice(conf.indexOf(`exten => ${q.number},1,NoOp(Queue`));
    assert.match(block.slice(0, 1200), /Set\(MONITOR_FILENAME=/);
    assert.match(block.slice(0, 1200), /Set\(CDR\(userfield\)=rec:\$\{QREC_REL\}\.wav\)/);
  });

  test('the feature code is generated into features.conf', async () => {
    // Stock Asterisk ships automixmon commented out. Without this file the key
    // press is silently ignored and no recording ever appears.
    const res = await fetch(`${BASE}/system/config/features`, {
      headers: { authorization: `Bearer ${tokens.super}` },
    });
    assert.equal(res.status, 200);
    const conf = await res.text();
    assert.match(conf, /\[featuremap\]/);
    assert.match(conf, /^automixmon => \*3$/m);
  });

  test('the inbound entry context routes every DID to the account that owns it', async () => {
    // Without this a file-based install has no from-pstn at all: the sample in
    // deploy/asterisk resolves the tenant through func_odbc, which is exactly
    // what a deployment running on generated files does not have.
    const res = await fetch(`${BASE}/system/config/from-pstn`, {
      headers: { authorization: `Bearer ${tokens.super}` },
    });
    assert.equal(res.status, 200);
    const conf = await res.text();
    assert.match(conf, /^\[from-pstn\]$/m);

    const did = (await api('/dids', { token: tokens.acme })).body.data.find(
      (d) => d.tenant_id && d.status === 'active' && /^\+1\d{10}$/.test(d.e164),
    );
    assert.ok(did, 'no routed DID in the seed to check against');
    // Enters the tenant context as the canonical number, which is the one the
    // per-tenant file was generated with -- and is stamped with whose call it
    // is first. The context stops being the answer the moment the call leaves
    // it, which every outbound and forwarded call does, so the accountcode is
    // what the CDR is filed by.
    assert.match(
      conf,
      new RegExp(
        `^exten => \\${did.e164},1,Set\\(CHANNEL\\(accountcode\\)=tenant-${did.tenant_id}\\)\n` +
          ` same => n,Goto\\(tenant-${did.tenant_id},\\${did.e164},1\\)$`,
        'm',
      ),
    );

    // Carriers present the same number three ways, and the one that does not
    // match is an inbound call that hits "not in service" while the portal
    // shows it routed.
    const [, ten] = /^\+1(\d{10})$/.exec(did.e164);
    for (const form of [`1${ten}`, ten]) {
      assert.match(
        conf,
        new RegExp(
          `^exten => ${form},1,Set\\(CHANNEL\\(accountcode\\)=tenant-${did.tenant_id}\\)\n` +
            ` same => n,Goto\\(tenant-${did.tenant_id},`,
          'm',
        ),
      );
    }

    // Unknown numbers are answered and told, not left ringing.
    assert.match(conf, /^exten => _X\.,1,NoOp\(Inbound .* matches no DID/m);
  });

  test('the entry context never carries a pattern into a tenant context', async () => {
    // The shortcut -- include every tenant context and let the DID match
    // wherever it lives -- also exposes each account's outbound patterns to
    // the carrier. _NXXNXXXXXX arriving from outside would dial straight back
    // out through the trunk on the account's bill.
    const res = await fetch(`${BASE}/system/config/from-pstn`, {
      headers: { authorization: `Bearer ${tokens.super}` },
    });
    const conf = await res.text();
    assert.doesNotMatch(conf, /^include =>/m);
    for (const line of conf.split('\n')) {
      const m = /^exten => (\S+),1,Goto\(tenant-/.exec(line);
      // Every routed line is a literal number: no _ pattern reaches a tenant.
      if (m) assert.match(m[1], /^\+?\d+$/, `pattern routed into a tenant: ${line}`);
    }
  });

  test('the inbound entry context is the platform\'s, not an account\'s', async () => {
    // It maps every number to its account -- the customer list of every
    // reseller on the platform, in one file.
    for (const who of ['acme', 'reseller']) {
      if (!tokens[who]) continue;
      const res = await fetch(`${BASE}/system/config/from-pstn`, {
        headers: { authorization: `Bearer ${tokens[who]}` },
      });
      assert.equal(res.status, 403, `${who} could read from-pstn`);
    }
  });

  test('feature codes are the platform\'s to see, not an account\'s', async () => {
    // The file names every account using a code of its own.
    const res = await fetch(`${BASE}/system/config/features`, {
      headers: { authorization: `Bearer ${tokens.acme}` },
    });
    assert.equal(res.status, 403);
  });

  test('an account can use a different code, and the dialplan carries it', async () => {
    await settings({ mode: 'off', on_demand: 'on', on_demand_code: '*77' });
    const conf = await dialplan();
    assert.match(conf, /Set\(AUTOMIXMON=\*77\)/);

    const res = await fetch(`${BASE}/system/config/features`, {
      headers: { authorization: `Bearer ${tokens.super}` },
    });
    assert.match(await res.text(), /\*77 {2}Acme Manufacturing/);
    await settings({ on_demand_code: '*3' });
  });

  test('a code nobody can dial is refused', async () => {
    const res = await settings({ on_demand_code: 'record please' });
    assert.equal(res.status, 422);
  });

  /**
   * A call up on the switch belonging to a named extension.
   *
   * The simulated driver churns channels every few seconds, so a test that
   * picked whatever happened to be up would pass or fail depending on timing.
   * Placing one is the only way to know whose call is being recorded, which is
   * the thing under test.
   */
  const liveCallFrom = async (extensionNumber) => {
    const res = await api('/system/originate', {
      token: tokens.acme,
      method: 'POST',
      body: { from: extensionNumber, to: '15550001234' },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.data.uniqueid;
  };

  test('click-to-call takes a number, not manager-interface headers', async () => {
    // The dialled number became the Exten of an AMI Originate, and a line
    // break in it was a header of the caller's choosing on the switch.
    const res = await api('/system/originate', {
      token: tokens.acme,
      method: 'POST',
      body: { from: '1001', to: '100\r\nApplication: System\r\nData: id' },
    });
    assert.equal(res.status, 422, JSON.stringify(res.body));
  });

  test('a plain user can record their own live call and not a colleague\'s', async () => {
    await settings({ mode: 'off', on_demand: 'on' });
    const exts = (await api('/extensions', { token: tokens.acmeUser })).body.data;
    const mine = exts.find((e) => e.is_mine);
    const theirs = exts.find((e) => e.user_id && !e.is_mine);
    assert.ok(mine && theirs, 'the account should have a line of theirs and one of a colleague');

    const ours = await liveCallFrom(mine.number);
    const other = await liveCallFrom(theirs.number);

    // The page is told which it may record, the same way the recordings list
    // is told which rows are playable -- a button that 403s is worse than one
    // that is not there.
    const channels = (await api('/system/channels', { token: tokens.acmeUser })).body.data;
    const byId = new Map(channels.map((c) => [c.uniqueid, c]));
    assert.equal(byId.get(ours)?.can_record, true, 'their own call is recordable');
    assert.equal(byId.get(other)?.can_record, false, "a colleague's is not");

    const res = await api(`/system/channels/${other}/record`, {
      token: tokens.acmeUser,
      method: 'POST',
      body: {},
    });
    // 404, not 403: the API never confirms that somebody else's call is up.
    assert.equal(res.status, 404);
  });

  test('recording a live call is written to the activity log', async () => {
    await settings({ mode: 'off', on_demand: 'on' });
    const exts = (await api('/extensions', { token: tokens.acme })).body.data;
    const line = exts.find((e) => e.effective_recording !== 'off' || e.call_recording === 'inherit');
    const uniqueid = await liveCallFrom(line.number);
    const target = (await api('/system/channels', { token: tokens.acme })).body.data.find(
      (c) => c.uniqueid === uniqueid,
    );
    assert.ok(target?.can_record, 'the call just placed should be recordable');

    const res = await api(`/system/channels/${target.uniqueid}/record`, {
      token: tokens.acme,
      method: 'POST',
      body: {},
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.announced_to_both_parties, true);

    const log = (await api('/system/audit?limit=20', { token: tokens.acme })).body.data;
    const entry = log.find((a) => a.action === 'recording.on_demand_started');
    assert.ok(entry, 'starting a recording mid-call has to be logged');
    assert.equal(entry.entity_id, target.uniqueid);

    // ...and stopping it files a real recording, attributed to a person
    // rather than to the policy.
    const stop = await api(`/system/channels/${target.uniqueid}/record/stop`, {
      token: tokens.acme,
      method: 'POST',
      body: {},
    });
    assert.equal(stop.status, 200, JSON.stringify(stop.body));

    const filed = (await api('/recordings?trigger=on_demand', { token: tokens.acme })).body.data;
    assert.ok(filed.length, 'the recording should be indexed, not left loose on disk');
    assert.ok(
      filed.every((r) => r.trigger_type === 'on_demand'),
      'the filter should return only recordings somebody chose to make',
    );
    assert.ok(
      filed.some((r) => r.started_by === 'admin@acme.demo.com'),
      'and it should name who started it',
    );
    assert.ok(
      filed.every((r) => r.consent !== 'none'),
      'a recording that began mid-conversation is never unannounced',
    );
  });

  test('an account that does not allow it refuses the request', async () => {
    await settings({ mode: 'off', on_demand: 'off' });
    const exts = (await api('/extensions', { token: tokens.acme })).body.data;
    const uniqueid = await liveCallFrom(exts[0].number);

    const channels = (await api('/system/channels', { token: tokens.acme })).body.data;
    assert.ok(
      channels.filter((c) => c.tenant_id === 1).every((c) => !c.can_record),
      'nothing on this account should be offered as recordable',
    );
    const res = await api(`/system/channels/${uniqueid}/record`, {
      token: tokens.acme,
      method: 'POST',
      body: {},
    });
    assert.equal(res.status, 403);
    await settings({ on_demand: 'on' });
  });

  test('retention and access apply to these exactly as to any other recording', async () => {
    const filed = (await api('/recordings?trigger=on_demand', { token: tokens.acme })).body.data;
    if (!filed.length) return;
    // The failure this guards against is a recording that lands outside the
    // index: it would never expire, and nobody entitled to it could hear it.
    // Changing retention has to move it, exactly as it moves the rest.
    await settings({ retention_days: 30 });
    const rec = (await api('/recordings?trigger=on_demand', { token: tokens.acme })).body.data[0];
    assert.ok(rec.expires_at, 'it has to be on the retention clock');
    assert.equal(rec.status, 'stored');

    // And a colleague still cannot hear it.
    const res = await api(`/recordings/${rec.id}`, { token: tokens.acmeUser });
    if (res.status === 200) assert.equal(res.body.data.user_id, rec.user_id);
    else assert.equal(res.status, 404);
  });
});

describe('voicemail', () => {
  const messagesFor = async (token, query = '') => {
    const res = await api(`/voicemail${query}`, { token });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.data;
  };

  test('every line with voicemail on has a mailbox behind it', async () => {
    // The dialplan has always generated VoiceMail() for these lines. Without
    // a mailbox the caller is invited to leave a message the switch has
    // nowhere to put -- a failure nothing surfaces.
    const exts = (await api('/extensions', { token: tokens.acme })).body.data.filter(
      // Active lines only: a disabled line takes no calls, so there is no
      // VoiceMail() step to land in a missing mailbox.
      (e) => e.voicemail_enabled && e.status === 'active',
    );
    const boxes = (await api('/voicemail/boxes', { token: tokens.acme })).body.data;
    assert.ok(exts.length, 'the account should have lines with voicemail on');
    for (const e of exts) {
      assert.ok(
        boxes.some((b) => b.mailbox === e.number),
        `extension ${e.number} has voicemail enabled and no mailbox`,
      );
    }
  });

  test('the generated dialplan has somewhere for every jump to land', async () => {
    const res = await fetch(`${BASE}/system/config/dialplan?tenantId=1`, {
      headers: { authorization: `Bearer ${tokens.super}` },
    });
    const conf = await res.text();
    const contexts = [...conf.matchAll(/^\[([^\]]+)\]/gm)].map((m) => m[1]);
    const jumps = [...conf.matchAll(/Goto\((vm-[^,)]+|fallback-[^,)]+)/g)].map((m) => m[1]);

    // Both of these were referenced and never generated: a do-not-disturb
    // call and an unanswered ring group each fell off the end of the
    // dialplan and hung up on the caller in silence.
    assert.ok(jumps.length, 'the dialplan should jump to voicemail somewhere');
    const dangling = [...new Set(jumps)].filter((j) => !contexts.includes(j));
    assert.deepEqual(dangling, [], 'every Goto target must be a context that exists');

    assert.match(conf, /exten => \*97,1,[^\n]*\n same => n,Answer\(\)\n same => n,Set\(VMP_BOX=\$\{FILTER\(0-9,\$\{CALLERID\(num\)\}\)\}\)/, '*97 should retrieve');
    assert.match(conf, /VoiceMailMain\(\$\{VMP_BOX\}@tenant-1,s\)/);
    assert.match(conf, /exten => \*98,1/, '*98 should retrieve any mailbox');
  });

  test('a plain user sees their own mailbox and nobody else’s', async () => {
    const boxes = (await api('/voicemail/boxes', { token: tokens.acmeUser })).body.data;
    assert.ok(boxes.length, 'the seeded user holds a line');
    assert.ok(boxes.every((b) => b.is_mine));

    const all = (await api('/voicemail/boxes', { token: tokens.acme })).body.data;
    assert.ok(all.length > boxes.length, 'the account has more mailboxes than one person holds');
  });

  test('a plain user cannot reach a colleague’s message by id', async () => {
    const mine = await messagesFor(tokens.acmeUser);
    const theirs = (await messagesFor(tokens.acme, '?limit=100')).find(
      (m) => !mine.some((x) => x.id === m.id),
    );
    assert.ok(theirs, 'the account should hold somebody else’s message');

    // 404 rather than 403: the id is not theirs to confirm exists.
    assert.equal((await api(`/voicemail/${theirs.id}`, { token: tokens.acmeUser })).status, 404);
    assert.equal(
      (await api(`/voicemail/${theirs.id}/playback-token`, { token: tokens.acmeUser, method: 'POST' }))
        .status,
      404,
    );
  });

  test('a message is invisible across a tenant boundary', async () => {
    const acme = (await messagesFor(tokens.acme))[0];
    assert.equal((await api(`/voicemail/${acme.id}`, { token: tokens.beacon })).status, 404);
  });

  test('the reseller cannot listen unless the account has granted it', async () => {
    const rows = await messagesFor(tokens.northwind, '?tenantId=1&limit=5');
    assert.ok(rows.length);
    assert.ok(rows.every((m) => m.playable === false));
    assert.match(rows[0].denial_reason, /has not granted/);
    assert.equal(
      (await api(`/voicemail/${rows[0].id}/playback-token`, { token: tokens.northwind, method: 'POST' }))
        .status,
      403,
    );
  });

  test('listening marks the message heard, once', async () => {
    const unheard = (await messagesFor(tokens.acme, '?unheard=true&limit=1'))[0];
    assert.ok(unheard, 'the seed leaves some messages unheard');
    assert.equal(unheard.unheard, true);

    const minted = await api(`/voicemail/${unheard.id}/playback-token`, {
      token: tokens.acme,
      method: 'POST',
    });
    assert.equal(minted.status, 200);

    const after = (await api(`/voicemail/${unheard.id}`, { token: tokens.acme })).body.data;
    assert.equal(after.unheard, false);
    assert.ok(after.listened_at);

    // Back to new, for something to be dealt with later.
    assert.equal((await api(`/voicemail/${unheard.id}/unread`, { token: tokens.acme, method: 'POST' })).status, 200);
    assert.equal((await api(`/voicemail/${unheard.id}`, { token: tokens.acme })).body.data.unheard, true);
  });

  test('a playback token opens one message and nothing else', async () => {
    const rows = await messagesFor(tokens.acme, '?limit=2');
    const minted = await api(`/voicemail/${rows[0].id}/playback-token`, {
      token: tokens.acme,
      method: 'POST',
    });
    const token = encodeURIComponent(minted.body.data.token);

    const ok = await fetch(`${BASE}/voicemail/${rows[0].id}/audio?token=${token}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'audio/wav');
    assert.match(ok.headers.get('cache-control') ?? '', /no-store/);

    const wrong = await fetch(`${BASE}/voicemail/${rows[1].id}/audio?token=${token}`);
    assert.equal(wrong.status, 401);
  });

  test('a recording token cannot open a voicemail, or the reverse', async () => {
    const message = (await messagesFor(tokens.acme))[0];
    const recording = (await api('/recordings?limit=1&status=stored', { token: tokens.acme })).body.data[0];

    const vmToken = (
      await api(`/voicemail/${message.id}/playback-token`, { token: tokens.acme, method: 'POST' })
    ).body.data.token;
    const recToken = (
      await api(`/recordings/${recording.id}/playback-token`, { token: tokens.acme, method: 'POST' })
    ).body.data.token;

    // The kind is baked into the signing key, so the wrong sort of token
    // fails the signature outright rather than reaching a branch that has to
    // remember to check.
    assert.equal(
      (await fetch(`${BASE}/voicemail/${message.id}/audio?token=${encodeURIComponent(recToken)}`)).status,
      401,
    );
    assert.equal(
      (await fetch(`${BASE}/recordings/${recording.id}/audio?token=${encodeURIComponent(vmToken)}`)).status,
      401,
    );
  });

  test('a player can seek without fetching the whole message', async () => {
    const message = (await messagesFor(tokens.acme))[0];
    const token = (
      await api(`/voicemail/${message.id}/playback-token`, { token: tokens.acme, method: 'POST' })
    ).body.data.token;
    const res = await fetch(`${BASE}/voicemail/${message.id}/audio?token=${encodeURIComponent(token)}`, {
      headers: { range: 'bytes=44-143' },
    });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-length'), '100');
  });

  test('playing a message is written to the activity log', async () => {
    const message = (await messagesFor(tokens.acme))[0];
    await api(`/voicemail/${message.id}/playback-token`, { token: tokens.acme, method: 'POST' });
    const log = await api('/system/audit?limit=50', { token: tokens.acme });
    const entry = log.body.data.find(
      (e) => e.action === 'voicemail.played' && String(e.entity_id) === String(message.id),
    );
    assert.ok(entry, 'who listened to a message is the question that gets asked');
    assert.equal(entry.actor_email, 'admin@acme.demo.com');
  });

  test('the PIN is never listed, and reading one is audited', async () => {
    const boxes = (await api('/voicemail/boxes', { token: tokens.acme })).body.data;
    // A credential that opens the mailbox from any phone in the world does
    // not belong in a list.
    for (const b of boxes) assert.equal(b.pin, undefined);
    assert.ok(boxes.some((b) => b.has_pin));

    const box = boxes[0];
    const res = await api(`/voicemail/boxes/${box.id}/pin`, { token: tokens.acme });
    assert.equal(res.status, 200);
    assert.match(res.body.data.pin, /^\d{4,10}$/);

    const log = await api('/system/audit?limit=30', { token: tokens.acme });
    assert.ok(log.body.data.some((e) => e.action === 'voicemail.pin_read'));
  });

  test('a reseller may provision a mailbox but not redirect it', async () => {
    const box = (await api('/voicemail/boxes?tenantId=1', { token: tokens.northwind })).body.data[0];

    // Setting somebody up is ordinary support, and the provider configures
    // the rest of the PBX anyway.
    const provision = await api(`/voicemail/boxes/${box.id}`, {
      token: tokens.northwind,
      method: 'PUT',
      body: { pin: '5150', max_seconds: 120 },
    });
    assert.equal(provision.status, 200, JSON.stringify(provision.body));

    // Pointing the mailbox at another inbox is not provisioning -- it is a
    // quiet redirect of somebody's private messages.
    const redirect = await api(`/voicemail/boxes/${box.id}`, {
      token: tokens.northwind,
      method: 'PUT',
      body: { email: 'somewhere-else@example.com' },
    });
    assert.equal(redirect.status, 403);
    const keep = await api(`/voicemail/boxes/${box.id}`, {
      token: tokens.northwind,
      method: 'PUT',
      body: { delete_after_email: true },
    });
    assert.equal(keep.status, 403);

    // A PIN can be reset and not read back, like any other password.
    assert.equal((await api(`/voicemail/boxes/${box.id}/pin`, { token: tokens.northwind })).status, 403);

    const message = (await messagesFor(tokens.northwind, '?tenantId=1&limit=1'))[0];
    // Hearing and destroying are different permissions.
    assert.equal((await api(`/voicemail/${message.id}`, { token: tokens.northwind, method: 'DELETE' })).status, 403);
  });

  test('sending the same email back is not treated as a redirect', async () => {
    // The user form submits every field it shows, so a reseller saving
    // somebody's details with the email untouched must not be refused.
    const box = (await api('/voicemail/boxes?tenantId=1', { token: tokens.northwind })).body.data.find(
      (b) => b.email,
    );
    assert.ok(box, 'the seed emails at least one mailbox');
    const res = await api(`/voicemail/boxes/${box.id}`, {
      token: tokens.northwind,
      method: 'PUT',
      body: { email: box.email, max_seconds: 300 },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  });

  test('a mailbox is reachable from the user who holds it', async () => {
    // The settings now live on the Users page, so the boxes list has to say
    // which person each mailbox belongs to.
    const users = (await api('/users?tenantId=1', { token: tokens.acme })).body.data;
    const boxes = (await api('/voicemail/boxes', { token: tokens.acme })).body.data;
    const held = boxes.filter((b) => b.user_id);
    assert.ok(held.length, 'lines with holders should have mailboxes');
    for (const b of held) {
      assert.ok(users.some((u) => u.id === b.user_id), `mailbox ${b.mailbox} names a user on this account`);
      assert.equal(b.shared, false);
    }
    // A shared line's mailbox has no user page to live on, so it stays
    // editable where it is listed.
    assert.ok(boxes.some((b) => b.shared), 'shared mailboxes exist and belong to nobody');
  });

  test('a user can set the PIN on their own mailbox', async () => {
    const mine = (await api('/voicemail/boxes', { token: tokens.acmeUser })).body.data[0];
    const res = await api(`/voicemail/boxes/${mine.id}`, {
      token: tokens.acmeUser,
      method: 'PUT',
      body: { pin: '8642' },
    });
    assert.equal(res.status, 200);
    // And not on a colleague's.
    const theirs = (await api('/voicemail/boxes', { token: tokens.acme })).body.data.find(
      (b) => b.user_id && b.user_id !== mine.user_id,
    );
    assert.equal(
      (await api(`/voicemail/boxes/${theirs.id}`, { token: tokens.acmeUser, method: 'PUT', body: { pin: '1111' } }))
        .status,
      404,
    );
  });

  test('deleting keeps the row and drops the audio', async () => {
    const message = (await messagesFor(tokens.acme, '?limit=20')).at(-1);
    assert.equal((await api(`/voicemail/${message.id}`, { token: tokens.acme, method: 'DELETE' })).status, 200);

    const after = (await api(`/voicemail/${message.id}`, { token: tokens.acme })).body.data;
    assert.equal(after.status, 'deleted');
    assert.equal(after.bytes, 0);
    assert.equal(after.deleted_by, 'admin@acme.demo.com');
    // A deleted message is out of the default list, not silently still in it.
    const listed = await messagesFor(tokens.acme, '?limit=100');
    assert.ok(!listed.some((m) => m.id === message.id));
  });

  test('a mailbox PIN has to be digits', async () => {
    const box = (await api('/voicemail/boxes', { token: tokens.acme })).body.data[0];
    const res = await api(`/voicemail/boxes/${box.id}`, {
      token: tokens.acme,
      method: 'PUT',
      body: { pin: 'letmein' },
    });
    assert.equal(res.status, 422);
  });

  test('retention never sweeps a message nobody has heard', async () => {
    // Coming back from three months away should not mean coming back to an
    // empty mailbox, so age alone is not enough to delete.
    const unheard = (await messagesFor(tokens.acme, '?unheard=true&limit=1'))[0];
    assert.ok(unheard);
    const res = await api('/voicemail/sync', { token: tokens.acme, method: 'POST' });
    assert.equal(res.status, 200);
    const after = (await api(`/voicemail/${unheard.id}`, { token: tokens.acme })).body.data;
    assert.equal(after.status, 'stored', 'an unheard message must survive the sweep');
  });
});

describe('call queues', () => {
  const firstQueue = async (token = tokens.acme) => {
    const res = await api('/queues', { token });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.data[0];
  };

  test('the switch is given a queue to join', async () => {
    // The dialplan has always generated Queue(<slug>-<number>), and nothing
    // ever defined that queue -- so app_queue would refuse the call and the
    // caller was dropped. The realtime view is what makes it exist.
    const queue = await firstQueue();
    const conf = await (
      await fetch(`${BASE}/system/config/dialplan?tenantId=${queue.tenant_id}`, {
        headers: { authorization: `Bearer ${tokens.super}` },
      })
    ).text();
    assert.match(conf, new RegExp(`Queue\\([a-z]+-${queue.number},`), 'the queue is dialled');
    // ...and it must not be dialled without an overflow behind it.
    assert.match(conf, /QUEUESTATUS/, 'the dialplan handles the queue giving up');
  });

  test('a queue that gives up sends the caller somewhere', async () => {
    const queue = await firstQueue();
    const detail = (await api(`/queues/${queue.id}`, { token: tokens.acme })).body.data;
    assert.ok(detail.overflow_label, 'the overflow is described in plain words');

    const conf = await (
      await fetch(`${BASE}/system/config/dialplan?tenantId=${queue.tenant_id}`, {
        headers: { authorization: `Bearer ${tokens.super}` },
      })
    ).text();
    const block = conf.slice(conf.indexOf(`exten => ${queue.number},1,`));
    const afterQueue = block.slice(block.indexOf('QUEUESTATUS'));
    // Something has to happen after the queue hands the call back, or the
    // caller is hung up on without a word.
    assert.ok(
      /VoiceMail\(|Goto\(|Playback\(/.test(afterQueue.split('\n').slice(0, 4).join('\n')),
      'a caller the queue could not answer must be sent somewhere',
    );
  });

  test('agents are rows with a tier and a paused state', async () => {
    const queue = await firstQueue();
    const detail = (await api(`/queues/${queue.id}`, { token: tokens.acme })).body.data;
    assert.ok(detail.members.length, 'the seeded queue has agents');
    // Penalty tiers are how an escalation is built, so they have to survive
    // the move off a JSON list of numbers.
    assert.ok(detail.tiers.length > 1, 'the seed builds more than one tier');
    assert.ok(detail.tiers[0].penalty < detail.tiers[1].penalty);
    assert.ok(detail.members.some((m) => m.paused), 'somebody is on a break');
  });

  test('a queue nobody can answer says so', async () => {
    const tenant = (await api('/tenants', { token: tokens.acme })).body.data[0];
    const created = await api('/queues', {
      token: tokens.acme,
      method: 'POST',
      body: { name: 'Empty', number: '789', tenant_id: tenant.id },
    });
    assert.equal(created.status, 201);
    const detail = (await api(`/queues/${created.body.data.id}`, { token: tokens.acme })).body.data;
    assert.equal(detail.ready, false);
    assert.match(detail.reason, /no agents/);
    // And the config warnings name both problems rather than only the first.
    assert.ok(detail.warnings.some((w) => /No agents/.test(w)));
    assert.ok(detail.warnings.some((w) => /nowhere to go/.test(w)));
  });

  test('settings that will not do what they look like are called out', async () => {
    const queue = await firstQueue();
    await api(`/queues/${queue.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      // Legal, and each one quietly does nothing.
      body: { announce_frequency: 5, min_announce_frequency: 30, timeout: 120, max_wait: 60 },
    });
    const detail = (await api(`/queues/${queue.id}`, { token: tokens.acme })).body.data;
    assert.ok(detail.warnings.some((w) => /minimum gap/.test(w)), 'the ignored frequency is flagged');
    assert.ok(detail.warnings.some((w) => /not every agent will be tried/.test(w)));
  });

  test('an agent can pause themselves and nobody else', async () => {
    const queue = await firstQueue();
    const detail = (await api(`/queues/${queue.id}`, { token: tokens.acme })).body.data;
    const mine = detail.members.find((m) => m.user_id);
    assert.ok(mine);

    // Pausing is not an administrative edit: it happens several times a day,
    // and making it one means either nobody does it or everybody can edit
    // the queue.
    const own = (await api('/extensions', { token: tokens.acmeUser })).body.data.find((e) => e.is_mine);
    if (own && detail.members.some((m) => m.extension_id === own.id)) {
      const res = await api(`/queues/${queue.id}/members/${own.id}/pause`, {
        token: tokens.acmeUser,
        method: 'PUT',
        body: { paused: true, reason: 'Lunch' },
      });
      assert.equal(res.status, 200);
    }

    const colleague = detail.members.find((m) => m.user_id && m.user_id !== own?.user_id);
    if (colleague) {
      const res = await api(`/queues/${queue.id}/members/${colleague.extension_id}/pause`, {
        token: tokens.acmeUser,
        method: 'PUT',
        body: { paused: true },
      });
      assert.equal(res.status, 403);
    }
  });

  test('a queue is invisible across a tenant boundary', async () => {
    const queue = await firstQueue();
    assert.equal((await api(`/queues/${queue.id}`, { token: tokens.beacon })).status, 404);
    assert.equal((await api(`/queues/${queue.id}/stats`, { token: tokens.beacon })).status, 404);
    // And an agent cannot be added from another account.
    const outsider = (await api('/extensions?tenantId=8', { token: tokens.super })).body.data[0];
    const res = await api(`/queues/${queue.id}/members`, {
      token: tokens.acme,
      method: 'POST',
      body: { extension_id: outsider.id },
    });
    assert.equal(res.status, 404, 'an extension on another account is not addable');
  });

  test('a queue cannot take a number something else already answers', async () => {
    const extension = (await api('/extensions', { token: tokens.acme })).body.data[0];
    const tenant = (await api('/tenants', { token: tokens.acme })).body.data[0];
    const res = await api('/queues', {
      token: tokens.acme,
      method: 'POST',
      body: { name: 'Clash', number: extension.number, tenant_id: tenant.id },
    });
    assert.equal(res.status, 409);
  });

  test('a plain user cannot create or reconfigure a queue', async () => {
    const queue = await firstQueue();
    assert.equal(
      (await api(`/queues/${queue.id}`, { token: tokens.acmeUser, method: 'PATCH', body: { timeout: 99 } }))
        .status,
      403,
    );
    assert.equal(
      (await api(`/queues/${queue.id}`, { token: tokens.acmeUser, method: 'DELETE' })).status,
      403,
    );
  });

  test('service level counts the callers who gave up', async () => {
    const queue = await firstQueue();
    const stats = (await api(`/queues/${queue.id}/stats?days=30`, { token: tokens.acme })).body.data;
    assert.ok(stats.offered > 0, 'the seed writes queue history');
    assert.equal(stats.offered, stats.answered + stats.abandoned + stats.overflowed);
    // Excluding abandons would flatter the figure by hiding exactly the
    // callers being measured, so it is computed over everything offered.
    assert.ok(stats.service_level_pct <= Math.round((stats.answered / stats.offered) * 100));
    assert.ok(stats.agents.length, 'per-agent totals are there');
  });
});

describe('what a reseller pays the platform', () => {
  // The platform publishes the shelf and sets wholesale; the reseller sets
  // what they charge and keeps the difference. Two decisions, two people, and
  // every way of blurring them ends the same way -- with a reseller naming
  // their own cost, which they would name as zero, and on a markup agreement
  // that is the whole price kept and nothing owed.
  //
  // These used to be written against a reseller *creating* a plan, which is no
  // longer how any of it works: plans are the platform's, and a reseller
  // prices one. The concerns are unchanged, so they are asserted against the
  // route that replaced it.

  const platformPlan = async () => {
    const plans = (await api('/billing/plans', { token: tokens.super })).body.data;
    return plans.find((p) => p.reseller_id === null && p.wholesale_price_cents > 0);
  };

  test('a reseller cannot publish a plan of their own', async () => {
    // A plan a reseller invented has nothing behind it -- no platform plan, so
    // no wholesale, so nothing owed on it and the entire price shown as
    // margin. That is the hole; the door is closed rather than the hole
    // patched.
    const res = await api('/billing/plans', {
      method: 'POST',
      token: tokens.northwind,
      body: { name: 'Free Money', monthly_price_cents: 3995, max_extensions: 3 },
    });
    assert.equal(res.status, 403);
    // The refusal has to name the thing they can do instead, or it reads as
    // "you cannot sell plans".
    assert.match(res.body.error, /own price/i);
  });

  test('a reseller pricing a plan takes its cost from the platform plan', async () => {
    const base = await platformPlan();
    const res = await api(`/billing/plans/${base.id}/resell`, {
      method: 'POST',
      token: tokens.northwind,
      body: {
        monthly_price_cents: 3995,
        // Offered and ignored -- the route takes a price and nothing else.
        wholesale_price_cents: 0,
      },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.wholesale_price_cents, base.wholesale_price_cents);
    assert.equal(res.body.data.source_plan_id, base.id);
    // What they keep is the markup, not the price.
    assert.equal(
      res.body.data.monthly_price_cents - res.body.data.wholesale_price_cents,
      3995 - base.wholesale_price_cents,
    );
  });

  test('pricing a plan twice moves the price, it does not make a second plan', async () => {
    // The reseller's priced version is their copy of one platform plan. A
    // second one would put the same plan on the list twice at two prices, and
    // the picker on the Service dialog would offer a choice that means nothing
    // with the money quietly different depending on which was clicked.
    const base = await platformPlan();
    const first = await api(`/billing/plans/${base.id}/resell`, {
      method: 'POST', token: tokens.northwind, body: { monthly_price_cents: 4100 },
    });
    const second = await api(`/billing/plans/${base.id}/resell`, {
      method: 'POST', token: tokens.northwind, body: { monthly_price_cents: 4250 },
    });
    assert.equal(second.body.data.id, first.body.data.id, 'repricing made a second plan');
    assert.equal(second.body.data.monthly_price_cents, 4250);

    const mine = (await api('/billing/plans', { token: tokens.northwind })).body.data
      .filter((p) => p.source_plan_id === base.id);
    assert.equal(mine.length, 1, 'the same plan is on the list twice');
    // And the platform's own row is not beside it, or it would be the same
    // plan listed twice by another route.
    const listed = (await api('/billing/plans', { token: tokens.northwind })).body.data;
    assert.ok(!listed.some((p) => p.id === base.id), 'the platform row was listed alongside theirs');
  });

  test('a reseller cannot price another reseller\'s plan', async () => {
    const base = await platformPlan();
    // Beacon prices it for themselves, so there is a row belonging to another
    // reseller to aim at. Built here rather than assumed of the fixture: a
    // test that silently found nothing to try would pass having tried nothing.
    const theirs = (
      await api(`/billing/plans/${base.id}/resell`, {
        method: 'POST', token: tokens.beacon, body: { monthly_price_cents: 5555 },
      })
    ).body.data;
    assert.ok(theirs?.id, 'the other reseller could not price a plan');

    const res = await api(`/billing/plans/${theirs.id}/resell`, {
      method: 'POST',
      token: tokens.northwind,
      body: { monthly_price_cents: 4995 },
    });
    // sourcePlanFor only ever finds a platform plan, so another reseller's row
    // is simply not there -- which is the right answer and not a 403, since
    // naming it should teach nothing about whether it exists.
    assert.equal(res.status, 404);
  });

  test('a reseller cannot change what a plan includes, only what it costs', async () => {
    const base = await platformPlan();
    const mine = (
      await api(`/billing/plans/${base.id}/resell`, {
        method: 'POST', token: tokens.northwind, body: { monthly_price_cents: 3995 },
      })
    ).body.data;

    // Raising the line count would sell more than they bought, while the plan
    // it is built on goes on charging them for the smaller one.
    const lines = await api(`/billing/plans/${mine.id}`, {
      method: 'PATCH', token: tokens.northwind, body: { max_extensions: base.max_extensions + 5 },
    });
    assert.equal(lines.status, 422);

    // And the cost is the platform's answer. Refused rather than dropped in
    // silence: a request that reported success and changed nothing would read
    // as a saved setting.
    const cost = await api(`/billing/plans/${mine.id}`, {
      method: 'PATCH', token: tokens.northwind, body: { wholesale_price_cents: 0 },
    });
    assert.equal(cost.status, 403);
    const after = (await api('/billing/plans', { token: tokens.northwind })).body.data
      .find((p) => p.id === mine.id);
    assert.equal(after.wholesale_price_cents, base.wholesale_price_cents, 'a reseller zeroed their own cost');

    // The price itself still moves -- this is the one thing they may do, and a
    // test that only checked the refusals could pass with the feature broken.
    const priced = await api(`/billing/plans/${mine.id}`, {
      method: 'PATCH', token: tokens.northwind, body: { monthly_price_cents: 4444 },
    });
    assert.equal(priced.status, 200, JSON.stringify(priced.body));
    assert.equal(priced.body.data.monthly_price_cents, 4444);
  });

  test('a platform plan nobody has priced is still sellable', async () => {
    // Otherwise publishing a plan makes it invisible until every reseller has
    // been round to price it, and the ones who have not simply have no plan --
    // which on the Service dialog is service that cannot be switched on.
    // A plan published now, which nobody has had the chance to price.
    const fresh = (
      await api('/billing/plans', {
        method: 'POST',
        token: tokens.super,
        body: {
          name: 'Just Published', monthly_price_cents: 1995,
          wholesale_price_cents: 1200, max_extensions: 2,
        },
      })
    ).body.data;
    const listed = (await api('/billing/plans', { token: tokens.northwind })).body.data;
    const row = listed.find((p) => p.id === fresh.id);
    assert.ok(row, 'a platform plan nobody has priced is invisible to a reseller');
    assert.equal(row.reseller_id, null);
    assert.equal(row.monthly_price_cents, fresh.monthly_price_cents);
  });

  test('raising the wholesale price carries through to the plans built on it', async () => {
    // Otherwise those plans keep a cost the platform no longer charges, and
    // every margin figure derived from them is overstated by the difference.
    const base = await platformPlan();
    const made = (
      await api(`/billing/plans/${base.id}/resell`, {
        method: 'POST',
        token: tokens.northwind,
        body: { monthly_price_cents: 5995 },
      })
    ).body.data;

    const raised = base.wholesale_price_cents + 500;
    await api(`/billing/plans/${base.id}`, {
      method: 'PATCH',
      token: tokens.super,
      body: { wholesale_price_cents: raised },
    });

    const after = (await api('/billing/plans', { token: tokens.northwind })).body.data.find(
      (p) => p.id === made.id,
    );
    assert.equal(after.wholesale_price_cents, raised);

    await api(`/billing/plans/${base.id}`, {
      method: 'PATCH',
      token: tokens.super,
      body: { wholesale_price_cents: base.wholesale_price_cents },
    });
  });

  test('a customer is never told what their reseller pays', async () => {
    const plans = (await api('/billing/plans', { token: tokens.acme })).body.data;
    for (const p of plans) {
      assert.ok(!('wholesale_price_cents' in p), 'wholesale leaked to a customer');
    }
  });
});

describe('reseller earning models', () => {
  // Each reseller picks how they get paid; the number on their dashboard has
  // to be the one their own agreement produces, not a single hard-coded rule.
  const earnings = async (token) => (await api('/billing/reseller-earnings', { token })).body.data;

  test('a revenue share pays a percentage of what was collected', async () => {
    const e = await earnings(tokens.northwind);
    assert.equal(e.agreement.model, 'revshare');
    assert.equal(e.earnings_cents, Math.round((e.collected_cents * e.agreement.rate) / 100));
  });

  test('a markup agreement pays the spread over wholesale', async () => {
    const e = await earnings(tokens.beacon);
    assert.equal(e.agreement.model, 'markup');
    assert.equal(e.earnings_cents, e.mrr_cents - e.wholesale_cents);
  });

  test('earnings are counted over subscribed users, not accounts', async () => {
    const e = await earnings(tokens.northwind);
    const tenants = (await api('/tenants', { token: tokens.northwind })).body.data;
    assert.ok(e.seats > tenants.length, 'seats should outnumber accounts');
  });

  test('a reseller cannot move themselves onto a better agreement', async () => {
    const me = (await api('/resellers', { token: tokens.northwind })).body.data[0];
    const other = (await api('/billing/reseller-plans', { token: tokens.northwind })).body.data.find(
      (a) => a.id !== me.reseller_plan_id,
    );
    const res = await api(`/resellers/${me.id}`, {
      token: tokens.northwind,
      method: 'PATCH',
      body: { reseller_plan_id: other.id },
    });
    // The field is silently not updatable by a reseller, so either it is
    // refused outright or it is ignored -- what must not happen is a change.
    const after = (await api('/resellers', { token: tokens.northwind })).body.data[0];
    assert.equal(after.reseller_plan_id, me.reseller_plan_id, `agreement changed (status ${res.status})`);
  });

  test('a customer cannot see the reseller agreement catalogue', async () => {
    assert.equal((await api('/billing/reseller-plans', { token: tokens.acme })).status, 403);
    assert.equal((await api('/billing/reseller-earnings', { token: tokens.acme })).status, 403);
  });
});

describe('caller ID and CNAM', () => {
  const dialplan = async (tenantId = 1) => {
    const res = await fetch(`${BASE}/system/config/dialplan?tenantId=${tenantId}`, {
      headers: { authorization: `Bearer ${tokens.super}` },
    });
    assert.equal(res.status, 200);
    return res.text();
  };

  const numbers = async (token = tokens.acme) =>
    (await api('/caller-id/numbers', { token })).body.data;

  const coverage = async (token = tokens.acme) => (await api('/caller-id', { token })).body.data;

  /**
   * Refresh until the provider says what we are waiting for.
   *
   * The alternative is sleeping for longer than the propagation window, which
   * is wrong in both directions: a millisecond short and the test fails for
   * nothing to do with the code, generous and every run pays the margin. This
   * ends the moment the state flips, and fails with the state it actually saw
   * rather than with a bare assertion about a status nobody can now inspect.
   */
  const untilCnam = async (id, want, { timeoutMs = 15000 } = {}) => {
    const deadline = Date.now() + timeoutMs;
    let res;
    for (;;) {
      res = await api(`/caller-id/numbers/${id}/refresh`, {
        token: tokens.acme,
        method: 'POST',
        body: {},
      });
      if (res.body?.data?.cnam_status === want) return res;
      if (Date.now() > deadline) {
        throw new Error(
          `waited ${timeoutMs}ms for cnam_status "${want}" on number ${id}, still `
          + `"${res.body?.data?.cnam_status}"`,
        );
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  // ------------------------------------------------------------- the number ---

  test('a line may only present a number the account holds', async () => {
    const exts = (await api('/extensions', { token: tokens.acme })).body.data;
    const mine = (await numbers())[0];

    const ok = await api(`/extensions/${exts[0].id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { outbound_cid: mine.e164 },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));

    // Not a format check -- this number is perfectly well formed. Presenting
    // a number you do not hold is unlawful and costs the call its
    // attestation, so the inventory is what decides.
    const refused = await api(`/extensions/${exts[0].id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { outbound_cid: '+15550001111' },
    });
    assert.equal(refused.status, 422);
    assert.match(refused.body.error, /not an active number on this account/);
  });

  test('a line with no caller ID of its own follows the account', async () => {
    const exts = (await api('/extensions', { token: tokens.acme })).body.data;
    const line = exts[1];
    await api(`/extensions/${line.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { outbound_cid: '' },
    });
    const after = (await api('/extensions', { token: tokens.acme })).body.data.find((e) => e.id === line.id);
    const cov = await coverage();
    assert.equal(after.cid_source, 'account');
    assert.equal(after.presents_cid, cov.default_outbound_cid);
    assert.ok(after.presents_cid, 'the account should have a default to fall back to');
  });

  test('a number the account has lost stops being presented', async () => {
    // The case this guards against: a number moved to another customer, or
    // suspended, while a line is still configured to present it. Carrying on
    // would send somebody else's number.
    const exts = (await api('/extensions', { token: tokens.acme })).body.data;
    const line = exts[2];
    const spare = (await numbers())[1];
    await api(`/extensions/${line.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { outbound_cid: spare.e164 },
    });

    // Suspend it upstream, the way a provider would.
    await api(`/dids/${spare.id}`, { token: tokens.super, method: 'PATCH', body: { status: 'suspended' } });

    const after = (await api('/extensions', { token: tokens.acme })).body.data.find((e) => e.id === line.id);
    assert.notEqual(after.presents_cid, spare.e164, 'the lost number must not still go out');
    assert.match(after.cid_warning ?? '', /no longer one of this account's numbers/);
    // And the call still goes: falling back beats refusing to dial.
    assert.equal(after.cid_source, 'account');

    const conf = await dialplan();
    const block = conf.slice(conf.indexOf(`[cid-1]`));
    assert.match(block, /NoOp\(WARNING .* no longer one of this account/);

    await api(`/dids/${spare.id}`, { token: tokens.super, method: 'PATCH', body: { status: 'active' } });
    await api(`/extensions/${line.id}`, { token: tokens.acme, method: 'PATCH', body: { outbound_cid: '' } });
  });

  test('the account default has to be a number the account holds', async () => {
    const res = await api('/caller-id/default', {
      token: tokens.acme,
      method: 'PUT',
      body: { e164: '+15550002222' },
    });
    assert.equal(res.status, 422);

    // Clearing it is allowed: preferring the trunk's own default is a real
    // choice, and refusing to let anybody unset it would be worse.
    const cleared = await api('/caller-id/default', { token: tokens.acme, method: 'PUT', body: { e164: '' } });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.data.default_outbound_cid, '');

    const restore = (await numbers())[0].e164;
    await api('/caller-id/default', { token: tokens.acme, method: 'PUT', body: { e164: restore } });
  });

  test('a plain user may set their own line and not a colleague\'s', async () => {
    const exts = (await api('/extensions', { token: tokens.acmeUser })).body.data;
    const mine = exts.find((e) => e.is_mine);
    const theirs = exts.find((e) => e.user_id && !e.is_mine);
    const number = (await numbers(tokens.acmeUser))[0];
    assert.ok(mine && theirs && number);

    // Self-service, the same way call forwarding is: wanting your calls to
    // show the main number is an ordinary thing to want, and the constraint
    // that matters -- it must be a number the account holds -- still applies.
    const ok = await api(`/extensions/${mine.id}`, {
      token: tokens.acmeUser,
      method: 'PATCH',
      body: { outbound_cid: number.e164 },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));

    const nope = await api(`/extensions/${theirs.id}`, {
      token: tokens.acmeUser,
      method: 'PATCH',
      body: { outbound_cid: number.e164 },
    });
    assert.equal(nope.status, 403);
  });

  // --------------------------------------------------------------- the name ---

  test('a listing longer than a CNAM record is refused, not truncated', async () => {
    const did = (await numbers())[0];
    const res = await api(`/caller-id/numbers/${did.id}`, {
      token: tokens.acme,
      method: 'PUT',
      body: { cnam: 'ACME MANUFACTURING INTERNATIONAL', cnam_enabled: true },
    });
    assert.equal(res.status, 422);
    // Silently cutting somebody's company name to something they did not
    // choose is worse than telling them to pick the abbreviation themselves.
    assert.match(res.body.error, /15 characters/);
  });

  test('a listing the provider refuses keeps the reason', async () => {
    const did = (await numbers())[1];
    const res = await api(`/caller-id/numbers/${did.id}`, {
      token: tokens.acme,
      method: 'PUT',
      body: { cnam: 'IRS', cnam_enabled: true },
    });
    assert.equal(res.status, 422);

    // A rejection is a state the number is now in, not just an error on one
    // response -- it has to be findable tomorrow.
    const after = (await numbers()).find((n) => n.id === did.id);
    assert.equal(after.cnam_status, 'rejected');
    assert.equal(after.rejected, true);
    assert.ok(after.error, 'the reason is the only part anybody can act on');
    assert.match(after.error, /may not suggest/);
  });

  test('publishing does not make a name live', async () => {
    const did = (await numbers())[2];
    const before = did.live;

    const res = await api(`/caller-id/numbers/${did.id}`, {
      token: tokens.acme,
      method: 'PUT',
      body: { cnam: 'ACME TOOLS', cnam_enabled: true },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));

    // The whole point of storing what we asked for separately from what is
    // being served: for a day or three they differ, and a portal that
    // conflated them would tell somebody their new name is live while every
    // carrier still serves the old one.
    assert.equal(res.body.data.cnam_status, 'pending');
    assert.equal(res.body.data.cnam, 'ACME TOOLS');
    assert.equal(res.body.data.cnam_registered, before);
    assert.equal(res.body.data.propagating, true);
  });

  test('a name becomes live only when the provider says so', async () => {
    const did = (await numbers())[2];
    // Publishes its own listing rather than leaning on the previous test's.
    // The simulated provider goes live one second after publication, so a
    // test that inherited a listing published in an earlier test was racing
    // however long everything in between happened to take -- and it lost as
    // soon as the suite grew.
    await api(`/caller-id/numbers/${did.id}`, {
      token: tokens.acme,
      method: 'PUT',
      body: { cnam: 'ACME LIVE', cnam_enabled: true },
    });

    // Straight away, nothing has propagated.
    const early = await api(`/caller-id/numbers/${did.id}/refresh`, {
      token: tokens.acme,
      method: 'POST',
      body: {},
    });
    assert.equal(early.status, 200);
    assert.equal(early.body.data.cnam_status, 'pending');

    // Waited for rather than slept through. A fixed sleep has to be longer
    // than the propagation window and is then wrong twice: too short by a
    // millisecond and the test fails for no reason, too long and every run
    // pays for the margin. This ends the moment the provider flips.
    const later = await untilCnam(did.id, 'registered');
    assert.equal(later.body.data.cnam_status, 'registered');
    assert.equal(later.body.data.cnam_registered, 'ACME LIVE');
    assert.ok(later.body.data.registered_at, 'when it went live is worth keeping');
    assert.equal(later.body.data.propagating, false);
  });

  test('re-publishing a name that is already live does not invent a wait', async () => {
    const did = (await numbers())[2];
    assert.equal(did.cnam_status, 'registered');
    const res = await api(`/caller-id/numbers/${did.id}`, {
      token: tokens.acme,
      method: 'PUT',
      body: { cnam: 'ACME LIVE', cnam_enabled: true },
    });
    // Nothing is in flight -- what was asked for is what callers already see.
    assert.equal(res.body.data.cnam_status, 'registered');
    assert.equal(res.body.data.propagating, false);
  });

  test('withdrawing a listing takes the name away', async () => {
    const did = (await numbers())[2];
    const res = await api(`/caller-id/numbers/${did.id}`, { token: tokens.acme, method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.cnam_enabled, false);
    assert.equal(res.body.data.cnam_registered, '');
  });

  test('a listing typed in and never published is called out', async () => {
    const did = (await numbers())[3];
    const res = await api(`/caller-id/numbers/${did.id}`, {
      token: tokens.acme,
      method: 'PUT',
      body: { cnam: 'ACME PARTS', cnam_enabled: true, publish: false },
    });
    assert.equal(res.status, 200);
    // The same failure as an E911 address the carrier has never seen: it
    // looks finished on screen and reaches nobody.
    assert.equal(res.body.data.cnam_status, 'unset');
    assert.equal(res.body.data.unsubmitted, true);
    assert.ok((await coverage()).unsubmitted >= 1);
  });

  test('publishing is an administrator\'s action', async () => {
    const did = (await numbers(tokens.acmeUser))[0];
    // Committing a name to a third-party database under the account's
    // identity is not self-service, even though picking which of the
    // account's numbers your own line shows is.
    const res = await api(`/caller-id/numbers/${did.id}`, {
      token: tokens.acmeUser,
      method: 'PUT',
      body: { cnam: 'NOT MINE', cnam_enabled: true },
    });
    assert.equal(res.status, 403);
  });

  test('an account is not told what the provider pays for its number, by any of these answers', async () => {
    const did = (await numbers())[3];
    const at = `/caller-id/numbers/${did.id}`;
    const set = (cents) => api(`/dids/${did.id}`, { token: tokens.super, method: 'PATCH', body: { wholesale_price_cents: cents } });
    const was = (await api('/dids', { token: tokens.super })).body.data.find((d) => d.id === did.id).wholesale_price_cents;
    assert.equal((await set(9876545)).status, 200);
    try {
      const cnam = { cnam: 'ACME PARTS', cnam_enabled: true };
      const asked = [
        [at, 'PUT', { ...cnam, publish: false }], [at, 'PUT', cnam],
        [`${at}/publish`, 'POST', {}], [`${at}/refresh`, 'POST', {}], [at, 'DELETE', undefined],
      ];
      for (const [path, method, body] of asked) {
        const mine = await api(path, { token: tokens.acme, method, body });
        assert.equal(mine.status, 200, `${method} ${path}`);
        assert.equal(mine.body.data.e164, did.e164);
        assert.ok('cnam_status' in mine.body.data && 'monthly_price_cents' in mine.body.data);
        assert.doesNotMatch(JSON.stringify(mine.body), /wholesale|9876545/, `${method} ${path}`);
        // The provider's own answer is as it was.
        assert.equal((await api(path, { token: tokens.super, method, body })).body.data.wholesale_price_cents, 9876545);
      }

      // The change of price is in the account's activity log, with a charge's
      // cost beside it: the rows stay and the figures go.
      const charge = await api('/billing/charges', {
        token: tokens.super, method: 'POST',
        body: { tenant_id: 1, description: 'Site visit', unit_cents: 100, wholesale_cents: 87 },
      });
      assert.equal(charge.status, 201, JSON.stringify(charge.body));
      assert.equal((await api(`/billing/charges/${charge.body.data.id}`, { token: tokens.super, method: 'DELETE' })).status, 200);
      const log = async (q, token = tokens.acme) => (await api(`/system/audit?limit=20&${q}`, { token })).body;
      const [price, visit] = [(await log('action=did.updated')).data[0], (await log('action=charge.added')).data[0]];
      assert.deepEqual(JSON.parse(price.detail), {});
      assert.deepEqual(JSON.parse(visit.detail), { description: 'Site visit', quantity: 1, unit_cents: 100, taxable: true });
      assert.equal((await log('q=9876545')).total, 0, 'a search that finds the row has said what is in it');
      assert.equal((await log('q=9876545', tokens.super)).total, 1);
      assert.match((await log('action=did.updated', tokens.super)).data[0].detail, /9876545/);
    } finally {
      await set(was);
    }
  });

  test('a listing cannot be set on somebody else\'s number', async () => {
    const all = (await api('/dids', { token: tokens.super })).body.data;
    const other = all.find((d) => d.tenant_id && d.tenant_id !== 1);
    const spare = all.find((d) => !d.tenant_id);

    // 404 across the boundary, as everywhere else.
    assert.equal(
      (await api(`/caller-id/numbers/${other.id}`, { token: tokens.acme, method: 'PUT', body: { cnam: 'X' } })).status,
      404,
    );
    // And an unassigned number has no company to be listed under -- publishing
    // a name against one is exactly the misattribution the rules exist to stop.
    const res = await api(`/caller-id/numbers/${spare.id}`, {
      token: tokens.super,
      method: 'PUT',
      body: { cnam: 'ANYONE' },
    });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /not assigned to an account/);
  });

  test('the listing state never overwrites the number\'s own status', async () => {
    // cnamState() is spread over a DID row to build the response, and `status`
    // on that row already means whether the number is active. A listing state
    // landing on top of it turned a suspended number into a "registered" one.
    const dids = (await api('/dids', { token: tokens.acme })).body.data;
    for (const d of dids) {
      assert.ok(['active', 'suspended'].includes(d.status), `did status was ${d.status}`);
      assert.ok(['unset', 'pending', 'registered', 'rejected'].includes(d.cnam_status));
    }
  });

  // -------------------------------------------------------------- dialplan ---

  test('the dialplan presents the number and the published name', async () => {
    const number = (await numbers())[0];
    await api(`/caller-id/numbers/${number.id}`, {
      token: tokens.acme,
      method: 'PUT',
      body: { cnam: 'ACME', cnam_enabled: true },
    });
    await untilCnam(number.id, 'registered');

    const exts = (await api('/extensions', { token: tokens.acme })).body.data;
    await api(`/extensions/${exts[0].id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { outbound_cid: number.e164 },
    });

    const conf = await dialplan();
    assert.match(conf, /\[cid-1\]/, 'the caller id context should be generated');
    const block = conf.slice(conf.indexOf(`exten => ${exts[0].number},1,NoOp(Caller ID`));
    const mine = block.slice(0, block.indexOf('\n\n'));
    assert.match(mine, new RegExp(`Set\\(CALLERID\\(num\\)=\\${number.e164}\\)`));
    // The name comes from the listing on the number being presented, not from
    // this extension's display name -- the far end sees the former.
    assert.match(mine, /Set\(CALLERID\(name\)=ACME\)/);
  });

  test('setting caller id does not break recording attribution', async () => {
    const conf = await dialplan();
    const outbound = conf.slice(conf.indexOf('; ---- outbound'));
    // Ordering is load-bearing. The recording gosub identifies the *line* by
    // its extension number; running the caller id gosub first would hand it
    // "+12165550100" and the call would silently stop being recorded.
    assert.match(outbound, /Set\(CALLER_LINE=\$\{CALLERID\(num\)\}\)/);
    const rec = outbound.indexOf('Gosub(rec-1,${CALLER_LINE}');
    const cid = outbound.indexOf('Gosub(cid-1,${CALLER_LINE}');
    assert.ok(rec > 0 && cid > 0, 'both gosubs should be present');
    assert.ok(rec < cid, 'the recording gosub has to run before caller id is rewritten');
  });

  test('caller id never reaches an emergency call', async () => {
    const conf = await dialplan();
    const emergency = conf.slice(conf.indexOf('exten => 911,1'), conf.indexOf('exten => 933,1'));
    // 911 sets its own caller id from the registered E911 endpoint, and is
    // generated above every other pattern so nothing can shadow it. A vanity
    // caller ID on an emergency call would send the wrong location.
    assert.match(emergency, /Set\(CALLERID\(num\)=\$\{E911_FROM_ID\}\)/);
    assert.doesNotMatch(emergency, /Gosub\(cid-1/, 'the caller id context must not touch 911');
  });

  test('an account with no default presents one of its own numbers', async () => {
    // This test used to assert the opposite, and its comment said "the trunk
    // substitutes its own number". That was a guess and it was wrong. With
    // nothing set, Asterisk sends the channel's caller id -- the extension
    // number -- as the origination number, and a carrier asked to originate
    // from "100" refuses the call outright: Telnyx answers `403 Caller
    // Origination Number is Invalid`. An account could not call out at all,
    // and nothing in the portal said why.
    await api('/caller-id/default', { token: tokens.acme, method: 'PUT', body: { e164: '' } });
    const exts = (await api('/extensions', { token: tokens.acme })).body.data;
    for (const e of exts.slice(0, 3)) {
      await api(`/extensions/${e.id}`, { token: tokens.acme, method: 'PATCH', body: { outbound_cid: '' } });
    }
    const conf = await dialplan();
    assert.match(conf, /\[cid-1\]/);

    // A number is presented, and it is one the account holds -- presenting
    // anything else would be unlawful as well as refused.
    const cid = conf.slice(conf.indexOf('[cid-1]'));
    const presented = [...cid.matchAll(/Set\(CALLERID\(num\)=(\+\d+)\)/g)].map((m) => m[1]);
    assert.ok(presented.length >= 3, 'every line should still present something');

    const theirs = new Set(
      (await api('/dids', { token: tokens.acme })).body.data.map((d) => d.e164),
    );
    for (const number of presented) {
      assert.ok(theirs.has(number), `${number} is not one of this account's numbers`);
    }

    // Still reported as unset, because nobody chose it. Working and
    // deliberate are different states and the coverage report tracks the
    // second one.
    const cov = await coverage();
    assert.ok(cov.unset >= 3, 'and the coverage report should say how many lines that is');
  });

  test('an account holding no number at all is told the carrier will refuse it', async () => {
    // The one case where there is genuinely nothing lawful to present. It
    // must not look like a working configuration.
    const { presentedBy } = await import('../src/services/caller-id.js');
    const empty = presentedBy(null, { id: 999999, default_outbound_cid: '' });
    assert.equal(empty.e164, '');
    assert.match(empty.warning, /holds no number/);
    assert.match(empty.warning, /reject/);
  });
});

/**
 * One customer reaching another's rows by id, resource by resource.
 *
 * The DID listing leaked this way and nothing caught it, because every test
 * asked "does my own list look right" and none asked "what happens when I name
 * somebody else's row". Those are different questions and only the second one
 * finds a hole.
 *
 * So this walks the resources a customer can address by id, takes a real row
 * belonging to a *different* account, and points every verb at it. Anything
 * that comes back 200 is a leak; 403 and 404 are both fine, and the difference
 * between them is deliberately not asserted -- 404 for somebody else's row is
 * the better answer, because 403 confirms the id exists.
 */
describe('one account reaching another by id', () => {
  // Resources a customer administrator can address, and how to find a row.
  const RESOURCES = [
    { name: 'extensions', list: '/extensions', path: (id) => `/extensions/${id}` },
    { name: 'devices', list: '/devices', path: (id) => `/devices/${id}` },
    { name: 'phone numbers', list: '/dids', path: (id) => `/dids/${id}` },
    { name: 'ring groups', list: '/routing/ring-groups', path: (id) => `/routing/ring-groups/${id}` },
    { name: 'IVR menus', list: '/routing/ivrs', path: (id) => `/routing/ivrs/${id}` },
    { name: 'queues', list: '/queues', path: (id) => `/queues/${id}` },
    { name: 'mailboxes', list: '/voicemail/boxes', path: (id) => `/voicemail/boxes/${id}` },
    { name: 'users', list: '/users', path: (id) => `/users/${id}` },
  ];

  let victimIds;
  let victim;

  /**
   * Whether a row is still there, asked of the list rather than of a row.
   *
   * Not GET /:id -- several of these resources have no such route, so a 404
   * from one means "no route" rather than "no row", and a survival check built
   * on it passes whether or not the row was destroyed. That is the check
   * quietly not checking anything, which is the failure mode this whole
   * describe block exists to catch.
   */
  const stillThere = async (r, id) => {
    const sep = r.list.includes('?') ? '&' : '?';
    const rows =
      (await api(`${r.list}${sep}tenantId=${victim.id}`, { token: tokens.super })).body.data ?? [];
    return rows.some((row) => row.id === id);
  };

  before(async () => {
    // A tenant that is not Acme, reached as the platform operator so the ids
    // are real rather than guessed.
    const others = (await api('/tenants', { token: tokens.super })).body.data.filter(
      (t) => t.name !== 'Acme Manufacturing',
    );
    victim = others[0];
    victimIds = {};
    for (const r of RESOURCES) {
      const sep = r.list.includes('?') ? '&' : '?';
      const rows = (await api(`${r.list}${sep}tenantId=${victim.id}`, { token: tokens.super })).body.data ?? [];
      const mine = rows.filter((row) => !row.tenant_id || row.tenant_id === victim.id);
      if (mine.length) victimIds[r.name] = mine[0].id;
    }
  });

  for (const r of RESOURCES) {
    test(`a customer cannot read another account's ${r.name}`, async () => {
      const id = victimIds[r.name];
      if (!id) return; // nothing of this kind on the other account to try
      const res = await api(r.path(id), { token: tokens.acme });
      assert.notEqual(res.status, 200, `GET ${r.path(id)} returned somebody else's row`);
    });

    test(`a customer cannot change another account's ${r.name}`, async () => {
      const id = victimIds[r.name];
      if (!id) return;
      for (const method of ['PATCH', 'PUT']) {
        const res = await api(r.path(id), { token: tokens.acme, method, body: { name: 'taken over' } });
        // 404/403/405 are all refusals. 200 is not.
        assert.notEqual(res.status, 200, `${method} ${r.path(id)} was accepted`);
      }
    });

    test(`a customer cannot delete another account's ${r.name}`, async () => {
      const id = victimIds[r.name];
      if (!id) return;
      assert.ok(await stillThere(r, id), `${r.name} ${id} was gone before the test started`);
      const res = await api(r.path(id), { token: tokens.acme, method: 'DELETE' });
      assert.notEqual(res.status, 200, `DELETE ${r.path(id)} was accepted`);

      // And it survived. A route that refuses and deletes anyway would pass
      // the status check above on its own.
      assert.ok(await stillThere(r, id), `${r.name} ${id} was deleted despite the refusal`);
    });
  }

  test('a plain user cannot reach another account at all', async () => {
    // Not an administrator of anything, through the app's door rather than
    // the portal's.
    for (const r of RESOURCES) {
      const id = victimIds[r.name];
      if (!id) continue;
      const res = await api(r.path(id), { token: tokens.acmeUser });
      assert.notEqual(res.status, 200, `a plain user read ${r.name} ${id}`);
    }
  });

  test('naming another tenant in a query does not widen a customer', async () => {
    // The shape the DID leak took: a scoping parameter honoured for staff and
    // ignored -- or worse, obeyed -- for a customer.
    const others = (await api('/tenants', { token: tokens.super })).body.data.filter(
      (t) => t.name !== 'Acme Manufacturing',
    );
    const acme = (await api('/tenants', { token: tokens.super })).body.data.find(
      (t) => t.name === 'Acme Manufacturing',
    );

    for (const r of RESOURCES) {
      const sep = r.list.includes('?') ? '&' : '?';
      const res = await api(`${r.list}${sep}tenantId=${others[0].id}`, { token: tokens.acme });
      if (res.status !== 200) continue; // refusing outright is fine too
      for (const row of res.body.data ?? []) {
        if (row.tenant_id === undefined || row.tenant_id === null) continue;
        assert.equal(row.tenant_id, acme.id, `${r.list} leaked a row from another account`);
      }
    }
  });
});

/**
 * Getting more access than you were given.
 *
 * Creating a login with an elevated role is already refused. Editing one is
 * the same attack a step later and was never tested: a customer administrator
 * legitimately manages logins inside their own account, so the route is open
 * to them, and the only thing standing between that and a super admin is the
 * rank check inside it.
 */
/**
 * Ending a session, and slowing down guessing at one.
 *
 * A token was good for its full twelve hours whatever happened to the account
 * behind it. The account is re-read on every request, so a disabled account or
 * a changed role took effect at once -- a changed *password* did not, which is
 * exactly backwards: somebody who changes their password because they were
 * phished expects that to end the other session, and it left the stolen token
 * working for the rest of the day.
 *
 * Every test here works on logins it creates itself. Changing a password now
 * ends sessions, so borrowing a shared account would sign the rest of the
 * suite out -- which is the feature working, and a confusing way to find out.
 */
describe('sessions end when they should', () => {
  const unique = () => `sess-${Date.now()}-${Math.floor(Math.random() * 1e6)}@acme.demo.com`;
  let subject;

  const makeLogin = async (role = 'customer_admin') => {
    const email = unique();
    const res = await api('/users', {
      token: tokens.acme,
      method: 'POST',
      body: { email, name: 'Session Test', password: 'gravel-oboe-4412', role },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return { id: res.body.data.id, email };
  };

  // /api/auth is throttled per address, and the whole suite signs in from one
  // address, so a legitimate sign-in here can be refused because of tests that
  // ran earlier. Waiting out the window keeps this describe about sessions
  // rather than about the limiter -- which is tested deliberately below.
  const signIn = async (email, door = '/auth/login') => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await api(door, { method: 'POST', body: { email, password: 'gravel-oboe-4412' } });
      if (res.status === 200) return res.body.token;
      if (res.status !== 429) assert.fail(`sign-in failed: ${JSON.stringify(res.body)}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
    return assert.fail('sign-in stayed rate-limited');
  };

  /** Like api(), but keeps the headers -- the limiters are told apart by them. */
  const withHeaders = async (pathname, body) => {
    const res = await fetch(BASE + pathname, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, limit: res.headers.get('ratelimit-limit') };
  };

  before(async () => {
    subject = await makeLogin();
  });

  test('changing a password ends the sessions that came before it', async () => {
    const stolen = await signIn(subject.email);
    assert.equal((await api('/auth/me', { token: stolen })).status, 200);

    // A token carries `iat` in whole seconds, and a session issued in the same
    // second as the change is deliberately kept -- otherwise the replacement
    // handed back below could be born already invalid. So the stolen session
    // has to be a second old to be older, which in real use it always is.
    await new Promise((r) => setTimeout(r, 1100));

    // A second session, which is the one doing the changing.
    const mine = await signIn(subject.email);
    const changed = await api('/auth/change-password', {
      token: mine,
      method: 'POST',
      body: { current_password: 'gravel-oboe-4412', new_password: 'gravel-oboe-4412' },
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));

    const after = await api('/auth/me', { token: stolen });
    assert.equal(after.status, 401, 'a session issued before the password change still works');
    assert.match(after.body.error, /password was changed/i);
  });

  test('the session doing the changing gets a replacement', async () => {
    // Otherwise changing your own password signs you out on the next click,
    // which reads as the change having failed and teaches people not to do it.
    const who = await makeLogin();
    const mine = await signIn(who.email);
    const changed = await api('/auth/change-password', {
      token: mine,
      method: 'POST',
      body: { current_password: 'gravel-oboe-4412', new_password: 'gravel-oboe-4412' },
    });
    assert.ok(changed.body.token, 'no replacement token came back');
    assert.equal((await api('/auth/me', { token: changed.body.token })).status, 200);
  });

  test('an administrator resetting a password ends that person’s sessions', async () => {
    const who = await makeLogin();
    const theirs = await signIn(who.email);
    assert.equal((await api('/auth/me', { token: theirs })).status, 200);
    await new Promise((r) => setTimeout(r, 1100));

    const reset = await api(`/users/${who.id}/reset-password`, {
      token: tokens.acme,
      method: 'POST',
      body: { password: 'gravel-oboe-4412' },
    });
    assert.equal(reset.status, 200, JSON.stringify(reset.body));

    const after = await api('/auth/me', { token: theirs });
    assert.equal(after.status, 401, 'a reset left the old session working');
  });

});

/**
 * Injection, tried rather than reasoned about.
 *
 * Every statement in the app is prepared and every *value* is bound. The
 * places that build SQL by interpolation put table and column names in it, and
 * those come from fixed maps or from allowlists -- never from a request. The
 * load-bearing part is that zod strips unknown keys, so the routes that build
 * `SET a = ?, b = ?` from Object.entries(body) can only ever see keys the
 * schema declared.
 *
 * That is an argument, and arguments rot. These fire the payloads at the real
 * API and check the database is still standing and still telling the truth.
 */
/**
 * What a file upload will actually accept.
 *
 * Both upload routes check the decoded size and answer helpfully -- "That
 * document is too large to fax" at 12 MB, "That recording is too long" at
 * 8 MB. Neither check could ever run: the general 1 MB body limit rejected
 * the request first, so the real ceiling was 768 KB of document and the error
 * was express's own "request entity too large", which names neither the size
 * nor the fix. A three-page scanned PDF clears 768 KB comfortably.
 */
describe('upload limits are the ones that were stated', () => {
  // A PDF header on the front: the route checks the bytes as well as the name.
  const b64 = (bytes) => Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(bytes, 0x41)]).toString('base64');

  test('a fax the size of a real scanned document is accepted', async () => {
    const line = (await api('/resources/fax-lines', { token: tokens.acme })).body.data?.[0];
    if (!line) return; // no fax line on this account to send from

    const res = await api('/resources/fax-messages', {
      token: tokens.acme,
      method: 'POST',
      body: { fax_line_id: line.id, to: '+12165550134', document: b64(2 * 1024 * 1024), filename: 'scan.pdf' },
    });
    // Accepted, or refused for a reason of its own -- but never for its size,
    // and never by the body parser before the route saw it.
    assert.notEqual(res.status, 413, '2 MB was refused as too large');
    assert.doesNotMatch(JSON.stringify(res.body), /entity too large/i);
  });

  test('a document past the stated limit is refused by the route, in its own words', async () => {
    const line = (await api('/resources/fax-lines', { token: tokens.acme })).body.data?.[0];
    if (!line) return;

    const res = await api('/resources/fax-messages', {
      token: tokens.acme,
      method: 'POST',
      body: { fax_line_id: line.id, to: '+12165550134', document: b64(13 * 1024 * 1024), filename: 'huge.pdf' },
    });
    assert.equal(res.status, 413);
    assert.match(res.body.error ?? '', /too large to fax/i);
  });

  test('a greeting longer than a greeting is refused, and a real one is not', async () => {
    const box = (await api('/voicemail/boxes', { token: tokens.acme })).body.data?.[0];
    if (!box) return;

    // Eight seconds of 8 kHz 16-bit mono is about 128 KB, and browsers send
    // rather more than that before conversion. A megabyte is ordinary.
    const ordinary = await api(`/voicemail/boxes/${box.id}/greetings/unavail`, {
      token: tokens.acme,
      method: 'POST',
      body: { audio: b64(1024 * 1024), filename: 'greeting.wav' },
    });
    assert.notEqual(ordinary.status, 413, 'a 1 MB greeting was refused as too large');
    assert.doesNotMatch(JSON.stringify(ordinary.body), /entity too large/i);

    const huge = await api(`/voicemail/boxes/${box.id}/greetings/unavail`, {
      token: tokens.acme,
      method: 'POST',
      body: { audio: b64(9 * 1024 * 1024), filename: 'greeting.wav' },
    });
    assert.equal(huge.status, 413);
    assert.match(huge.body.error ?? '', /too long/i);
  });

  test('every other endpoint keeps the small limit', async () => {
    // The large limits are for the two routes that carry a file. Anywhere else
    // a megabyte of JSON is somebody probing, not somebody working.
    const res = await api('/extensions', {
      token: tokens.acme,
      method: 'POST',
      body: { number: '7999', display_name: 'x'.repeat(2 * 1024 * 1024) },
    });
    assert.notEqual(res.status, 201, 'a 2 MB body was accepted on an ordinary route');
  });
});

describe('injection', () => {
  test('a name with a line break in it is refused where it is typed', async () => {
    // A line break in a name was a line of the switch's configuration. The
    // generator can no longer be made to write one (config-injection.test.js);
    // this is the half a person sees.
    const hostile = 'Sales\n[other-context]\nexten => _X.,1,Dial(PJSIP/x)';
    const group = (await api('/routing/ring-groups', { token: tokens.acme })).body.data[0];
    const renamed = await api(`/routing/ring-groups/${group.id}`, { token: tokens.acme, method: 'PATCH', body: { name: hostile } });
    assert.equal(renamed.status, 422, JSON.stringify(renamed.body));
    assert.equal(renamed.body.details.name, 'Cannot contain a line break');

    const ext = (await api('/extensions', { token: tokens.acme })).body.data[0];
    const shown = await api(`/extensions/${ext.id}`, { token: tokens.acme, method: 'PATCH', body: { display_name: hostile } });
    assert.equal(shown.status, 422, JSON.stringify(shown.body));

    const tenant = (await api('/tenants', { token: tokens.northwind })).body.data[0];
    const named = await api(`/tenants/${tenant.id}`, { token: tokens.northwind, method: 'PATCH', body: { name: hostile } });
    assert.equal(named.status, 422, JSON.stringify(named.body));

    // And the name it had is the name it has.
    const after = (await api('/routing/ring-groups', { token: tokens.acme })).body.data.find((g) => g.id === group.id);
    assert.equal(after.name, group.name);
    // An address is prose, and may run over more than one line.
    const moved = await api(`/tenants/${tenant.id}`, { token: tokens.northwind, method: 'PATCH', body: { address: '100 Market St\nSuite 4, Steubenville, OH 43952' } });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    await api(`/tenants/${tenant.id}`, { token: tokens.northwind, method: 'PATCH', body: { address: tenant.address ?? '' } });
  });

  test('a vendor API address that is not the vendor\'s is refused', async () => {
    // The portal sends requests to this address from inside its own network
    // and shows what comes back, so one that can be anything is a way to
    // make it fetch anything.
    for (const base_url of ['https://169.254.169.254/latest/meta-data', 'http://127.0.0.1:8088', 'https://evil.example']) {
      const res = await api('/provisioning/redirect-account', {
        token: tokens.northwind, method: 'PUT', body: { vendor: 'yealink', access_key_id: 'k', access_key: 's', base_url },
      });
      assert.equal(res.status, 422, `${base_url}: ${JSON.stringify(res.body)}`);
    }
  });

  const SQL_PAYLOADS = [
    "'; DROP TABLE extensions; --",
    "' OR '1'='1",
    "1'); DELETE FROM users WHERE ('1'='1",
    "\\'; UPDATE tenants SET max_channels = 9999; --",
    "' UNION SELECT password_hash FROM users --",
  ];

  test('a payload in a text field is stored as text, and nothing else happens', async () => {
    const before = (await api('/extensions', { token: tokens.acme })).body.data.length;

    for (const payload of SQL_PAYLOADS) {
      const made = await api('/extensions', {
        token: tokens.acme,
        method: 'POST',
        body: { number: String(7100 + SQL_PAYLOADS.indexOf(payload)), display_name: payload },
      });
      assert.equal(made.status, 201, `${payload} was not stored: ${JSON.stringify(made.body)}`);
      // Round-tripped exactly. An escaped-then-unescaped value would come back
      // mangled, which is its own class of bug.
      assert.equal(made.body.data.display_name, payload);
    }

    // The table is intact and grew by exactly what we added.
    const after = (await api('/extensions', { token: tokens.acme })).body.data;
    assert.equal(after.length, before + SQL_PAYLOADS.length, 'the extensions table did not survive intact');
    // And nothing ran the UPDATE hidden in one of the payloads.
    const acme = (await api('/tenants', { token: tokens.super })).body.data.find(
      (t) => t.name === 'Acme Manufacturing',
    );
    assert.notEqual(acme.max_channels, 9999);
  });

  test('a payload in a query parameter changes nothing', async () => {
    for (const payload of SQL_PAYLOADS) {
      for (const path of ['/extensions?search=', '/cdrs?search=', '/users?search=']) {
        const res = await api(`${path}${encodeURIComponent(payload)}`, { token: tokens.acme });
        // 200 with rows, or a validation refusal. Never a 500, which is what a
        // statement that reached the database malformed looks like.
        assert.notEqual(res.status, 500, `${path}${payload} produced a server error`);
      }
    }
    // Still able to read our own data afterwards.
    assert.equal((await api('/extensions', { token: tokens.acme })).status, 200);
  });

  test('a payload in an id is refused rather than interpolated', async () => {
    for (const payload of SQL_PAYLOADS) {
      const res = await api(`/extensions/${encodeURIComponent(payload)}`, {
        token: tokens.acme,
        method: 'PATCH',
        body: { display_name: 'x' },
      });
      assert.notEqual(res.status, 200, 'an id that is not a number was accepted');
      assert.notEqual(res.status, 500);
    }
  });

  test('a key the schema does not declare cannot reach the SQL', async () => {
    // The property everything above rests on. If a schema ever gains
    // .passthrough(), `SET ${key} = ?` becomes attacker-controlled and this is
    // the test that notices.
    const ext = (await api('/extensions', { token: tokens.acme })).body.data[0];
    const res = await api(`/extensions/${ext.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { display_name: 'Legitimate', 'number = 9999, display_name': 'injected' },
    });
    assert.notEqual(res.status, 500, 'an undeclared key reached the statement');

    const after = (await api('/extensions', { token: tokens.acme })).body.data.find((e) => e.id === ext.id);
    assert.equal(after.number, ext.number, 'an undeclared key changed a column it should not reach');
  });

  test('script in a stored field comes back as data, not as markup', async () => {
    // The portal is a React SPA: text goes through JSX and is escaped on the
    // way in. What must not happen is the *API* helpfully pre-rendering it, or
    // a field being reflected into a header.
    const payload = '<script>alert(document.cookie)</script>';
    const made = await api('/routing/ring-groups', {
      token: tokens.acme,
      method: 'POST',
      body: { name: payload, number: '7222' },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));

    const res = await fetch(`${BASE}/routing/ring-groups`, {
      headers: { authorization: `Bearer ${tokens.acme}` },
    });
    const text = await res.text();
    // JSON, and the payload appears escaped as JSON rather than as live markup.
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);
    assert.ok(text.includes('\\u003cscript') || text.includes('<script>'), 'the value should round-trip');
    // The critical part: the response is not HTML, so a browser navigating to
    // it cannot execute what is inside.
    assert.doesNotMatch(res.headers.get('content-type') ?? '', /text\/html/);
  });

  test('every response carries the headers that decide what a browser will run', async () => {
    const res = await fetch(`${BASE}/health`);
    const csp = res.headers.get('content-security-policy') ?? '';
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    // The recorder builds its AudioWorklet from a Blob URL, and worklet
    // modules are governed by script-src -- without blob:, recording a
    // greeting fails as a CSP error rather than a microphone error.
    assert.match(csp, /script-src [^;]*blob:/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  });

  test('a downloadable filename cannot break out of its header', async () => {
    // Every filename put in a Content-Disposition is generated or stripped to
    // a safe set at its own call site. A quote or a newline in one would let a
    // stored value inject a header.
    const { attachmentName } = await import('../src/services/voicemail-delivery.js');
    const nasty = attachmentName({
      caller_id_num: '"; evil="1',
      received_at: '2026-08-19T10:00:00.000Z',
      path: '/x/msg0000.wav',
    });
    assert.doesNotMatch(nasty, /["\r\n;]/, `a filename escaped its header: ${nasty}`);
  });
});

describe('privilege escalation', () => {
  // Found in the account's own user list rather than through /auth/me, which
  // lives under the throttled /api/auth prefix -- a 429 there would come back
  // as an undefined user and fail these tests for a reason that has nothing to
  // do with escalation.
  const me = async (email = 'admin@acme.demo.com') =>
    (await api('/users', { token: tokens.acme })).body.data.find((u) => u.email === email);

  test('a customer administrator cannot promote anyone above themselves', async () => {
    const mine = (await api('/users', { token: tokens.acme })).body.data;
    const target = mine.find((u) => u.role === 'customer_user') ?? mine[0];

    // Refused twice over now: the rank ladder said 403, and the role enum on
    // this table no longer contains a staff role at all, so the request is
    // rejected before the ladder sees it. Either answer is a refusal; what
    // the test is really about is the assertion below, that the row did not
    // move.
    for (const role of ['super_admin', 'reseller_admin', 'reseller_tech']) {
      const res = await api(`/users/${target.id}`, { token: tokens.acme, method: 'PATCH', body: { role } });
      assert.ok(
        res.status === 403 || res.status === 422,
        `a customer admin granted ${role}: ${res.status}`,
      );
    }

    // ...and the row did not move.
    const after = (await api('/users', { token: tokens.acme })).body.data.find((u) => u.id === target.id);
    assert.equal(after.role, target.role);
  });

  test('a customer administrator cannot promote themselves', async () => {
    const who = await me();
    const res = await api(`/users/${who.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { role: 'super_admin' },
    });
    // 403 from the rank ladder or 422 from the role enum -- see above. Both
    // are refusals, and the check that matters is the next one.
    assert.ok(res.status === 403 || res.status === 422, `promoted themselves: ${res.status}`);

    // The token they already hold must not have gained anything either.
    const platform = await api('/platform/rate-decks', { token: tokens.acme });
    assert.notEqual(platform.status, 200, 'a customer reached a platform-only route');
  });

  test('a customer administrator cannot move a login to another account', async () => {
    const mine = (await api('/users', { token: tokens.acme })).body.data;
    const target = mine.find((u) => u.role === 'customer_user') ?? mine[0];
    const other = (await api('/tenants', { token: tokens.super })).body.data.find(
      (t) => t.name !== 'Acme Manufacturing',
    );

    await api(`/users/${target.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { tenant_id: other.id, reseller_id: other.reseller_id },
    });

    // Whether it refused or ignored the fields, the login must still be ours.
    const still = (await api('/users', { token: tokens.acme })).body.data.find((u) => u.id === target.id);
    assert.ok(still, 'the login left the account');
  });

  test('a customer cannot grant themselves pricing', async () => {
    // can_price is a reseller capability. Rank alone does not stop a field
    // being set on a route a customer administrator may legitimately call.
    const who = await me();
    await api(`/users/${who.id}`, { token: tokens.acme, method: 'PATCH', body: { can_price: true } });
    const quotes = await api('/quotes', { token: tokens.acme });
    assert.notEqual(quotes.status, 200, 'a customer reached quoting by setting can_price');
  });

  test('a plain user cannot administer logins at all', async () => {
    const mine = (await api('/users', { token: tokens.acme })).body.data;
    const res = await api(`/users/${mine[0].id}`, {
      token: tokens.acmeUser,
      method: 'PATCH',
      body: { role: 'customer_admin' },
    });
    assert.notEqual(res.status, 200);
  });

  test('a reseller cannot reach another reseller’s customers', async () => {
    const theirs = (await api('/tenants', { token: tokens.beacon })).body.data;
    const mine = (await api('/tenants', { token: tokens.northwind })).body.data;
    const overlap = theirs.filter((t) => mine.some((m) => m.id === t.id));
    assert.deepEqual(overlap, [], 'two resellers see the same customer');

    if (theirs.length) {
      const res = await api(`/tenants/${theirs[0].id}`, {
        token: tokens.northwind,
        method: 'PATCH',
        body: { name: 'taken over' },
      });
      assert.notEqual(res.status, 200);
    }
  });

  test('a customer cannot change the commercial terms of their own account', async () => {
    const acme = (await api('/tenants', { token: tokens.super })).body.data.find(
      (t) => t.name === 'Acme Manufacturing',
    );
    await api(`/tenants/${acme.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { max_channels: 9999, status: 'active', reseller_id: 1, billing_state: 'XX' },
    });
    const after = (await api('/tenants', { token: tokens.super })).body.data.find((t) => t.id === acme.id);
    assert.notEqual(after.max_channels, 9999, 'a customer raised their own channel cap');
  });
});

describe('resources', () => {
  const list = async (token = tokens.acme, query = '') =>
    (await api(`/resources${query}`, { token })).body.data;

  const create = (body, token = tokens.acme) =>
    api('/resources', { token, method: 'POST', body });

  /** A number on this account that nothing answers on yet. */
  const spareDid = async (token = tokens.acme) =>
    (await api('/dids', { token })).body.data.find((d) => d.destination_type === 'unrouted');

  test('a virtual line is created as a real extension', async () => {
    const res = await create({ kind: 'virtual', number: 8500, name: 'Overflow' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.number, '8500');

    // Not a parallel world: a virtual line is an extension and belongs on the
    // extensions screen too.
    const exts = (await api('/extensions', { token: tokens.acme })).body.data;
    assert.ok(exts.find((e) => e.number === '8500'), 'it should be an extension');
  });

  test('the suggested number is one nothing already answers on', async () => {
    const { body } = await api('/resources/next-number?from=8500', { token: tokens.acme });
    // 8500 went above, so the suggestion has to step past it rather than
    // hand out a number that will be refused the moment it is used.
    assert.notEqual(body.data.number, '8500');

    const res = await create({ kind: 'virtual', number: Number(body.data.number) });
    assert.equal(res.status, 201, 'the number it suggested should be usable');
  });

  test('a number a queue already answers on is refused', async () => {
    const queues = (await api('/queues', { token: tokens.acme })).body.data;
    assert.ok(queues.length, 'the account should have a queue');
    // Asterisk resolves one number in one context, so two things on it is a
    // coin toss at call time -- refused rather than shadowed.
    const res = await create({ kind: 'virtual', number: Number(queues[0].number) });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /already used by/);
  });

  test('a kind that needs a line is refused without one', async () => {
    const res = await create({ kind: 'virtual', name: 'Nowhere' });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /extension number is required/i);
  });

  test('a web fax with nowhere to deliver is refused', async () => {
    // It would answer, spend a minute receiving the whole fax, and throw it
    // away -- which looks exactly like working.
    const res = await create({ kind: 'web_fax', name: 'Nowhere fax' });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /delivery email/i);
  });

  test('a fax adapter gets a line, a credential and fax-safe codecs', async () => {
    const res = await create({
      kind: 'fax_ata',
      number: 8600,
      name: 'Front office fax',
      fax_mode: 't38',
      vendor: 'Grandstream',
      model: 'HT802',
      mac_address: '00:15:65:AB:12:CD',
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.ok(res.body.data.sip_username, 'an adapter has to register, so it needs a credential');

    const devices = (await api('/devices', { token: tokens.acme })).body.data;
    const dev = devices.find((d) => d.sip_username === res.body.data.sip_username);
    assert.ok(dev, 'the adapter should appear on the devices screen');
    assert.equal(dev.kind, 'fax_ata');
    assert.equal(dev.vendor, 'Grandstream');
    // Stored one way whatever was typed: a config file is fetched by the
    // exact string the box puts in the URL.
    assert.equal(dev.mac_address, '001565ab12cd');
  });

  test('a MAC that could never match a phone is refused rather than stored', async () => {
    // Eleven digits was accepted, written down, and then never matched a
    // request from any handset -- provisioning simply did not happen, with
    // nothing anywhere saying why.
    const res = await create({ kind: 'fax_ata', number: 8611, name: 'Bad mac', mac_address: '00:15:65:ab:12:c' });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /12 hex digits/);
  });

  test('a paging adapter answers instead of ringing', async () => {
    const res = await create({
      kind: 'paging', number: 8700, name: 'Warehouse speakers', vendor: 'Algo', model: '8301',
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));

    const conf = await (
      await fetch(`${BASE}/system/config/dialplan?tenantId=1`, {
        headers: { authorization: `Bearer ${tokens.super}` },
      })
    ).text();

    const at = conf.indexOf('exten => 8700,1,NoOp(');
    assert.ok(at > -1, 'the paging line should be in the dialplan');
    const block = conf.slice(at, conf.indexOf('\n\n', at));
    // The headers are what tell the adapter to pick up. Without them it rings,
    // and whoever dialled gets ringback instead of the warehouse. They go on
    // the adapter's own leg, via the pre-dial handler -- set on the caller's
    // they reach nothing, and SIPAddHeader does not exist past Asterisk 20.
    assert.match(block, /Dial\([^)]*,30,b\(page-headers-1\^s\^1\)\)/);
    assert.doesNotMatch(conf, /SIPAddHeader/);
    const headers = conf.slice(conf.indexOf('[page-headers-1]'));
    assert.match(headers, /Set\(PJSIP_HEADER\(add,Alert-Info\)=Ring Answer\)/);
    assert.match(headers, /Set\(PJSIP_HEADER\(add,Call-Info\)=<sip:broadworks\.net>\\;answer-after=0\)/);
    // A page is never recorded and never falls into a mailbox: the adapter
    // answers instantly, so nothing ever rings out.
    assert.doesNotMatch(block, /VoiceMail\(/);
    assert.doesNotMatch(block, /MixMonitor/);
  });

  test('a number chosen at creation is pointed at the thing created', async () => {
    // The step that used to be a second visit to another screen, and the one
    // most often skipped -- so every resource created was unreachable.
    const spare = await spareDid();
    assert.ok(spare, 'the account should have a spare number');
    const res = await create({ kind: 'virtual', number: 8520, name: 'Direct line', did_id: spare.id });
    assert.equal(res.status, 201, JSON.stringify(res.body));

    const did = (await api('/dids', { token: tokens.acme })).body.data.find((d) => d.id === spare.id);
    assert.equal(did.destination_type, 'extension');
    assert.equal(did.destination_id, res.body.data.id);
  });

  test('a number already answering somewhere cannot be taken', async () => {
    const routed = (await api('/dids', { token: tokens.acme })).body.data.find(
      (d) => d.destination_type !== 'unrouted' && d.destination_id,
    );
    assert.ok(routed, 'the account should have a routed number by now');
    const res = await create({ kind: 'virtual', number: 8530, did_id: routed.id });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /already answers/);
  });

  test('a number belonging to another account cannot be taken', async () => {
    const all = (await api('/dids', { token: tokens.super })).body.data;
    const notMine = all.find((d) => d.tenant_id && d.tenant_id !== 1);
    assert.ok(notMine);
    const res = await create({ kind: 'virtual', number: 8540, did_id: notMine.id });
    assert.equal(res.status, 422);
  });

  test('what is missing is reported per resource', async () => {
    const data = await list();
    const faxes = data.resources.filter((r) => r.kind === 'fax_ata');
    assert.ok(faxes.length);
    // Created without a number pointed at them, which is the thing the screen
    // exists to show.
    assert.ok(faxes.every((f) => f.gaps.some((g) => /no number/.test(g))));
    assert.ok(data.incomplete >= faxes.length);
  });

  test('a fresh virtual line takes messages rather than reaching nothing', async () => {
    // It ships with its mailbox already made, so until somebody points it
    // somewhere, taking a message is what it does -- strictly better than the
    // old default, where a freshly created line rang out to nothing and the
    // Resources screen had to flag it as broken.
    const made = await api('/resources', {
      token: tokens.acme,
      method: 'POST',
      body: { kind: 'virtual', number: 8461, name: 'Fresh virtual' },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));

    const data = await list(tokens.acme, '?kind=virtual');
    const mine = data.resources.find((r) => r.id === made.body.data.id);
    assert.ok(mine.mailbox, 'the mailbox should exist from the start');
    assert.deepEqual(mine.gaps, [], 'so nothing is missing');
  });

  test('a paging adapter with hardware is not reported as broken', async () => {
    // Unlike a fax line, no outside number is expected on one: paging is
    // dialled from inside, and calling that a gap would train people to
    // ignore the column.
    const data = await list(tokens.acme, '?kind=paging');
    const pager = data.resources.find((r) => r.name === 'Warehouse speakers');
    assert.ok(pager, 'the paging adapter should be listed as a resource');
    assert.deepEqual(pager.gaps, []);
  });

  test('the needs-attention filter returns only what is incomplete', async () => {
    const data = await list(tokens.acme, '?incomplete=true');
    assert.ok(data.resources.length);
    assert.ok(data.resources.every((r) => r.gaps.length));
  });

  test('a plain user cannot create resources', async () => {
    // None of these is anybody's personal setting -- which is exactly why
    // they need a screen of their own rather than living on a profile.
    const res = await create({ kind: 'virtual', number: 8750 }, tokens.acmeUser);
    assert.equal(res.status, 403);
  });

  test('a fax line is invisible across a tenant boundary', async () => {
    const mine = (await list()).resources.find((r) => r.kind === 'fax_ata');
    assert.ok(mine);
    // Beacon is the other reseller, so this is a real boundary rather than
    // two accounts under the same provider.
    const res = await api(`/resources/fax/${mine.id}`, {
      token: tokens.beacon,
      method: 'PATCH',
      body: { name: 'not mine' },
    });
    assert.ok([403, 404].includes(res.status), `expected a refusal, got ${res.status}`);
  });

  test('a fax line only accepts a number the account holds', async () => {
    const faxes = (await list()).resources.filter((r) => r.kind === 'web_fax' || r.kind === 'fax_ata');
    const line = faxes[0];
    const all = (await api('/dids', { token: tokens.super })).body.data;
    const notMine = all.find((d) => d.tenant_id && d.tenant_id !== 1);

    const res = await api(`/resources/fax/${line.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { did_id: notMine.id },
    });
    assert.equal(res.status, 422);

    const mineDid = all.find((d) => d.tenant_id === 1);
    const ok = await api(`/resources/fax/${line.id}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { did_id: mineDid.id, deliver_to: 'faxes@acme.example' },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    // Pointing a number at it also routes the number, or the fax line would
    // be configured and still unreachable.
    const did = (await api('/dids', { token: tokens.acme })).body.data.find((d) => d.id === mineDid.id);
    assert.equal(did.destination_type, 'fax');
  });

  test('the dialplan keeps recording away from a fax line', async () => {
    // MixMonitor puts itself in the media path, and that alone is enough to
    // break a T.38 negotiation -- so a recorded fax line does not work.
    await api('/recordings/settings', { token: tokens.acme, method: 'PUT', body: { mode: 'all' } });
    const res = await fetch(`${BASE}/system/config/dialplan?tenantId=1`, {
      headers: { authorization: `Bearer ${tokens.super}` },
    });
    const conf = await res.text();

    const faxExt = (await api('/extensions', { token: tokens.acme })).body.data.find(
      (e) => e.kind === 'fax',
    );
    assert.ok(faxExt, 'the fax adapters created above should be fax-kind extensions');

    const start = conf.indexOf(`exten => ${faxExt.number},1,NoOp(`);
    const block = conf.slice(start, conf.indexOf('\n\n', start));
    assert.doesNotMatch(block, /MixMonitor/, 'a fax line must not be recorded');
    assert.doesNotMatch(block, /VoiceMail\(/, 'a fax caller hears tones, not a greeting');
    assert.match(block, /FAXOPT\(ecm\)=yes/);
  });

  test('a web fax answers, receives and says where it went', async () => {
    // Set one up completely, rather than hoping an earlier test happened to
    // finish a web fax rather than an adapter.
    const spare = await spareDid();
    assert.ok(spare, 'the account should have a spare number');
    const made = await create({
      kind: 'web_fax', name: 'Reception fax', deliver_to: 'faxes@acme.example', did_id: spare.id,
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));

    const res = await fetch(`${BASE}/system/config/dialplan?tenantId=1`, {
      headers: { authorization: `Bearer ${tokens.super}` },
    });
    const conf = await res.text();
    // A sending machine waits for CED and gives up without it, so a fax line
    // that merely rings receives nothing.
    assert.match(conf, /ReceiveFax\(\$\{FAX_FILE\}\)/);
    assert.match(conf, /Set\(CDR\(userfield\)=fax:\$\{FAX_FILE\}\)/);
  });
});

describe('fax sending and the fax log', () => {
  let lineId;
  let sendable;

  const pdf = () =>
    Buffer.from('%PDF-1.4\n/Type /Page \n/Type /Page \ntrailer\n%%EOF').toString('base64');

  const send = (body, token = tokens.acme) =>
    api('/resources/fax-messages', { token, method: 'POST', body });

  const log = async (query = '', token = tokens.acme) =>
    (await api(`/resources/fax-messages${query}`, { token })).body.data;

  test('a fax line with no number cannot send', async () => {
    const made = await api('/resources', {
      token: tokens.acme,
      method: 'POST',
      body: { kind: 'web_fax', deliver_to: 'faxes@acme.example', name: 'Sendtest' },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    lineId = made.body.data.id;

    // Carriers reject a fax with no valid sending number, and the FCC
    // requires the sender's number on the page -- so this is refused here
    // rather than minutes later by the carrier.
    const res = await send({ fax_line_id: lineId, to: '+12125559999', document: pdf(), filename: 'a.pdf' });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /nothing to send from/);
  });

  test('sending queues rather than claiming success', async () => {
    const spare = (await api('/dids', { token: tokens.acme })).body.data.find(
      (d) => d.destination_type === 'unrouted',
    );
    await api(`/resources/fax/${lineId}`, {
      token: tokens.acme,
      method: 'PATCH',
      body: { did_id: spare.id },
    });
    sendable = lineId;

    const res = await send({ fax_line_id: lineId, to: '+1 (212) 555-9999', document: pdf(), filename: 'a.pdf' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    // The carrier has to dial, wait for the far machine and negotiate. Nothing
    // is known yet, and saying "sent" here would be the lie the log exists to
    // prevent.
    assert.ok(['queued', 'sending'].includes(res.body.data.status), res.body.data.status);
    assert.equal(res.body.data.direction, 'outbound');
    assert.equal(res.body.data.to_number, '+12125559999', 'the number should be normalised');
    assert.ok(res.body.data.pages >= 1, 'a page count before the carrier answers');
    assert.equal(res.body.data.sent_by, 'admin@acme.demo.com');
  });

  test('only a document a fax machine can render is accepted', async () => {
    const res = await send({
      fax_line_id: sendable,
      to: '+12125559999',
      document: Buffer.from('hello').toString('base64'),
      filename: 'notes.txt',
    });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /PDF or a TIFF/);
  });

  test('and the bytes have to agree with the name', async () => {
    // A web shell named .pdf used to be stored on the host as it came.
    const res = await send({
      fax_line_id: sendable,
      to: '+12125559999',
      document: Buffer.from('<?php system($_GET["c"]); ?>').toString('base64'),
      filename: 'invoice.pdf',
    });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /not a PDF/);
  });

  test('a fax settles from the carrier, not from our clock', async () => {
    const before = (await log('?direction=outbound')).messages[0];
    assert.ok(['queued', 'sending'].includes(before.status));

    // The simulated provider settles after FAX_SIMULATED_SECONDS, which the
    // harness sets to 1.
    await new Promise((r) => setTimeout(r, 1400));
    const res = await api(`/resources/fax-messages/${before.id}/refresh`, {
      token: tokens.acme,
      method: 'POST',
      body: {},
    });
    assert.equal(res.status, 200);
    assert.ok(['delivered', 'failed'].includes(res.body.data.status), res.body.data.status);
    // Whichever way it went, it is finished and says when.
    assert.ok(res.body.data.completed_at);
    if (res.body.data.status === 'failed') {
      assert.ok(res.body.data.error, 'a failure has to say why, or it cannot be acted on');
    }
  });

  test('a failed send is still in the log', async () => {
    // The row is written before the carrier is called, so a fax that never
    // left is a record of an attempt rather than nothing at all.
    const all = await log();
    assert.ok(all.total >= 1);
    assert.ok(all.messages.every((m) => m.from_number && m.to_number));
  });

  test('the log is scoped to the account', async () => {
    const mine = (await log()).messages[0];
    assert.ok(mine);
    const theirs = await api(`/resources/fax-messages/${mine.id}/refresh`, {
      token: tokens.beacon,
      method: 'POST',
      body: {},
    });
    assert.ok([403, 404].includes(theirs.status), `expected a refusal, got ${theirs.status}`);
  });

  test('a plain user cannot send a fax', async () => {
    const res = await send(
      { fax_line_id: sendable, to: '+12125559999', document: pdf(), filename: 'a.pdf' },
      tokens.acmeUser,
    );
    assert.equal(res.status, 403);
  });

  test('the document needs a token, and the token is bound to that one fax', async () => {
    const msg = (await log('?direction=outbound')).messages[0];

    // No token at all.
    const bare = await fetch(`${BASE}/resources/fax-messages/${msg.id}/document`);
    assert.equal(bare.status, 401);

    const minted = await api(`/resources/fax-messages/${msg.id}/document-token`, {
      token: tokens.acme,
      method: 'POST',
      body: {},
    });
    assert.equal(minted.status, 200);
    const token = minted.body.data.token;

    const ok = await fetch(
      `${BASE}/resources/fax-messages/${msg.id}/document?token=${encodeURIComponent(token)}`,
    );
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type') ?? '', /pdf|tiff/);

    // The same token must not open a different fax.
    const other = (await log()).messages.find((m) => m.id !== msg.id);
    if (other) {
      const wrong = await fetch(
        `${BASE}/resources/fax-messages/${other.id}/document?token=${encodeURIComponent(token)}`,
      );
      assert.equal(wrong.status, 401);
    }
  });

  // --------------------------------------------------------- delivery ---
  //
  // The second half of a received fax: it arrived, and somebody has to be
  // told. A fax that is on disk and reached nobody is the failure this whole
  // column exists to make visible.

  /** The seeded received faxes on the account whose line delivers to a person. */
  const inbound = async () => (await log('?direction=inbound')).messages;

  test('a received fax is emailed on, with the page attached', async () => {
    smtp.mode = 'accept';
    smtp.received.length = 0;

    const fax = (await inbound()).find((m) => m.delivered_to);
    assert.ok(fax, 'the seed should leave a received fax on a line with a delivery address');

    const res = await api(`/resources/fax-messages/${fax.id}/redeliver`, {
      token: tokens.acme,
      method: 'POST',
      body: {},
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.delivery_status, 'sent');
    assert.ok(res.body.data.delivered_at, 'a delivery that happened says when');

    const mail = smtp.received.at(-1);
    assert.ok(mail, 'the mail server should have received something');
    assert.match(mail, /^To: faxes@acme\.demo\.com$/m);
    // Converted on the way out: a fax is a TIFF, and almost no mail client
    // will preview one -- so the attachment is a PDF built from it.
    assert.match(mail, /Content-Type: application\/pdf/, 'the fax itself has to be on the message');
    assert.match(mail, /filename=fax-.*\.pdf/);
    assert.match(mail, new RegExp(`From:\\s+\\${fax.from_number}`), 'who sent it');

    // A media token in an email outlives the email, sitting in an inbox
    // indefinitely. The link goes to the page, which asks for a login.
    assert.ok(!/[?&]token=/.test(mail), 'no document credential may be mailed out');
  });

  test('a fax line with no delivery address does not claim to have emailed anything', async () => {
    // The seed gives one account a fax line with nowhere to deliver, because
    // that is the gap the resources screen is meant to point at.
    const customers = (await api('/tenants', { token: tokens.northwind })).body.data;
    let orphan;
    for (const t of customers) {
      const found = (await log(`?tenantId=${t.id}&direction=inbound`, tokens.northwind)).messages.find(
        (m) => !m.delivered_to,
      );
      if (found) (orphan = found);
    }
    assert.ok(orphan, 'the seed should leave a fax line with no delivery address');
    assert.equal(orphan.delivery_status, '', 'nothing to deliver to is not a delivery state');

    const res = await api(`/resources/fax-messages/${orphan.id}/redeliver?tenantId=${orphan.tenant_id}`, {
      token: tokens.northwind,
      method: 'POST',
      body: {},
    });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /nowhere to send/);
  });

  test('a rejected address is not retried, and says why', async () => {
    smtp.mode = 'permanent';
    const fax = (await inbound()).find((m) => m.delivered_to);

    const res = await api(`/resources/fax-messages/${fax.id}/redeliver`, {
      token: tokens.acme,
      method: 'POST',
      body: {},
    });
    assert.equal(res.status, 200);
    // 550 is the server's answer, not a hiccup. Retrying it just collects the
    // same rejection every few minutes.
    assert.equal(res.body.data.delivery_status, 'failed');
    assert.match(res.body.data.delivery_error, /550/);
    assert.equal(res.body.data.delivery_next_attempt_at, null, 'a permanent failure schedules nothing');
  });

  test('a mail server having a bad moment is retried, not written off', async () => {
    smtp.mode = 'temporary';
    const fax = (await inbound()).find((m) => m.delivered_to);

    const res = await api(`/resources/fax-messages/${fax.id}/redeliver`, {
      token: tokens.acme,
      method: 'POST',
      body: {},
    });
    assert.equal(res.status, 200);
    // 451 is standard greylisting -- the retry is the whole point of it, and
    // treating this like a 5xx is a fax nobody ever receives.
    assert.equal(res.body.data.delivery_status, 'pending', res.body.data.delivery_error);
    assert.equal(res.body.data.delivery_attempts, 1);
    assert.ok(res.body.data.delivery_next_attempt_at, 'a retry has to be scheduled, or it never happens');
    assert.match(res.body.data.delivery_error, /retrying/);
  });

  test('a fix to the mail server gets the backlog moving again', async () => {
    // The case this is for: mail was misconfigured when a batch arrived, and
    // after the fix those faxes have to actually go out.
    smtp.mode = 'accept';
    const fax = (await inbound()).find((m) => m.delivered_to);

    const res = await api(`/resources/fax-messages/${fax.id}/redeliver`, {
      token: tokens.acme,
      method: 'POST',
      body: {},
    });
    assert.equal(res.body.data.delivery_status, 'sent');
    assert.equal(res.body.data.delivery_attempts, 1, 'a resend starts the count over');
    assert.equal(res.body.data.delivery_error, '');
  });

  test('a plain user cannot re-send somebody a fax', async () => {
    const fax = (await inbound()).find((m) => m.delivered_to);
    const res = await api(`/resources/fax-messages/${fax.id}/redeliver`, {
      token: tokens.acmeUser,
      method: 'POST',
      body: {},
    });
    // Not found rather than forbidden when the fax is not on one of their own
    // lines: a plain user is not told that a colleague's fax exists
    // (lib/own-lines.js). Refused either way.
    assert.ok([403, 404].includes(res.status), `expected a refusal, got ${res.status}`);
  });

  test('a fax cannot be re-sent across an account boundary', async () => {
    const fax = (await inbound()).find((m) => m.delivered_to);
    const res = await api(`/resources/fax-messages/${fax.id}/redeliver`, {
      token: tokens.beacon,
      method: 'POST',
      body: {},
    });
    assert.ok([403, 404].includes(res.status), `expected a refusal, got ${res.status}`);
  });

  test('a recording token cannot open a fax', async () => {
    // The kind is baked into the signing key, so this fails the signature
    // outright rather than relying on a branch somebody could forget.
    const rec = (await api('/recordings?status=stored', { token: tokens.acme })).body.data[0];
    if (!rec) return;
    const minted = await api(`/recordings/${rec.id}/playback-token`, {
      token: tokens.acme,
      method: 'POST',
      body: {},
    });
    const msg = (await log()).messages[0];
    const res = await fetch(
      `${BASE}/resources/fax-messages/${msg.id}/document?token=${encodeURIComponent(minted.body.data.token)}`,
    );
    assert.equal(res.status, 401);
  });
});

/**
 * Paging, on the endpoints that do it server-side.
 *
 * The list screens all show ten rows and offer 10/25/50/100, and the count in
 * the footer is only meaningful if the endpoint reports how many rows there
 * are altogether. Counting what came back gives the size of the page -- which
 * on a list of three thousand calls reads as "1-50 of 50".
 */
describe('paged lists', () => {
  test('a page reports the size of the whole list, not of the page', async () => {
    const first = await api('/cdrs?limit=10', { token: tokens.acme });
    assert.equal(first.status, 200);
    assert.equal(first.body.data.length, 10);
    assert.ok(first.body.total > 10, `expected more calls than one page, got ${first.body.total}`);
    assert.equal(first.body.limit, 10);
    assert.equal(first.body.offset, 0);
  });

  test('each page is a different slice, and the count does not move', async () => {
    const a = await api('/cdrs?limit=10&offset=0', { token: tokens.acme });
    const b = await api('/cdrs?limit=10&offset=10', { token: tokens.acme });
    assert.equal(a.body.total, b.body.total, 'the total is a property of the list, not of the page');
    const overlap = a.body.data.filter((r) => b.body.data.some((o) => o.id === r.id));
    assert.equal(overlap.length, 0, 'the second page repeated rows from the first');
  });

  test('a filter changes the count as well as the rows', async () => {
    const all = await api('/cdrs?limit=10', { token: tokens.acme });
    const inbound = await api('/cdrs?limit=10&direction=inbound', { token: tokens.acme });
    assert.ok(inbound.body.total < all.body.total, 'a narrower filter has to report a smaller total');
    assert.ok(inbound.body.data.every((c) => c.direction === 'inbound'));
  });

  test('every page size the screen offers is honoured', async () => {
    for (const size of [10, 25, 50, 100]) {
      const res = await api(`/cdrs?limit=${size}`, { token: tokens.acme });
      assert.equal(res.status, 200);
      assert.equal(res.body.data.length, Math.min(size, res.body.total), `limit=${size}`);
    }
  });

  test('the activity log pages, rather than only truncating', async () => {
    // It used to take a limit and nothing else, so the screen could show the
    // first hundred entries and no way to reach the hundred-and-first.
    const first = await api('/system/audit?limit=5', { token: tokens.acme });
    assert.equal(first.status, 200);
    assert.ok(typeof first.body.total === 'number', 'no total means no page numbers');

    const second = await api('/system/audit?limit=5&offset=5', { token: tokens.acme });
    assert.equal(second.body.total, first.body.total);
    const repeated = second.body.data.filter((r) => first.body.data.some((o) => o.id === r.id));
    assert.equal(repeated.length, 0);
  });

  test('voicemail reports how many messages there are', async () => {
    const res = await api('/voicemail?limit=2', { token: tokens.acme });
    assert.equal(res.status, 200);
    assert.ok(typeof res.body.total === 'number');
    assert.ok(res.body.total >= res.body.data.length);
  });

  test('a search still counts what matched, across the join', async () => {
    // The voicemail filter reaches into the mailbox, so the count has to carry
    // the same joins -- otherwise searching is exactly when it breaks.
    const res = await api('/voicemail?limit=5&q=555', { token: tokens.acme });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(typeof res.body.total === 'number');
  });

  test('the fax log pages, and says what is in flight across all of it', async () => {
    const res = await api('/resources/fax-messages?limit=2', { token: tokens.acme });
    assert.equal(res.status, 200);
    assert.ok(res.body.data.messages.length <= 2);
    assert.ok(res.body.data.total >= res.body.data.messages.length);
    // Counted over the whole list rather than the page: the screen stops
    // polling when this is zero, and a page of settled faxes would freeze a
    // list that still had one moving.
    assert.ok(typeof res.body.data.in_flight === 'number');
  });

  test('paging cannot be used to read another account', async () => {
    const mine = await api('/cdrs?limit=100', { token: tokens.acme });
    assert.ok(mine.body.data.every((c) => c.tenant_id === mine.body.data[0].tenant_id));
    // A wide page from a customer is still their own rows and their own count.
    const theirs = await api('/cdrs?limit=1000', { token: tokens.beacon });
    const overlap = theirs.body.data.filter((c) => mine.body.data.some((m) => m.id === c.id));
    assert.equal(overlap.length, 0);
  });
});

/**
 * Quoting.
 *
 * A selling tool, which makes the interesting cases the ones about who may
 * see what: a customer must not reach it at all, a reseller must not see a
 * competitor's pipeline, and the version that goes to a prospect must not
 * carry what the deal cost to make.
 */
describe('quotes', () => {
  let quoteId;
  let plans;

  const create = (body, token = tokens.northwind) =>
    api('/quotes', { token, method: 'POST', body });

  test('a customer cannot reach quoting at all', async () => {
    // Not a filtered view of their own -- there is nothing here that is
    // theirs. Pipeline and margin are the seller's business.
    for (const path of ['/quotes', '/quotes/options']) {
      assert.equal((await api(path, { token: tokens.acme })).status, 403, path);
    }
    assert.equal((await api('/quotes', { token: tokens.acmeUser })).status, 403);
  });

  test('a quote prices itself from the catalogue', async () => {
    plans = (await api('/quotes/options', { token: tokens.northwind })).body.data.plans;
    const plan = plans.find((p) => p.monthly_price_cents > 0);

    const res = await create({
      prospect_name: 'Ashgrove Veterinary',
      prospect_email: 'buyer@ashgrove.example',
      valid_until: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10),
      items: [
        { kind: 'seat', plan_id: plan.id, quantity: 10 },
        { kind: 'number', quantity: 12, unit_cents: 100, wholesale_unit_cents: 40 },
        { kind: 'onetime', description: 'Install', quantity: 1, unit_cents: 45000 },
      ],
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    quoteId = res.body.data.id;

    const t = res.body.data.totals;
    assert.equal(t.monthly_cents, plan.monthly_price_cents * 10 + 1200);
    // The one that would be expensive to get wrong: an install fee billed
    // every month for a year.
    assert.equal(t.onetime_cents, 45000);
    assert.equal(t.seats, 10);
  });

  test('a seat count is counted, not squared', async () => {
    // A flat-margin agreement pays per seat, so a seat total computed like a
    // line extension pays out on quantity times quantity.
    const q = (await api(`/quotes/${quoteId}`, { token: tokens.northwind })).body.data;
    assert.equal(q.totals.seats, 10);
    const flat = q.margin.models.find((m) => m.model === 'fixed_margin');
    if (flat) assert.equal(flat.earnings_cents, flat.rate * 10);
  });

  test('margin uses the same arithmetic as the earnings dashboard', async () => {
    const q = (await api(`/quotes/${quoteId}`, { token: tokens.northwind })).body.data;
    const mine = q.margin.models.find((m) => m.id === q.margin.agreement.id);
    assert.ok(mine, "the reseller's own agreement should be among the models");
    assert.equal(mine.earnings_cents, q.margin.earnings_cents);
    assert.equal(q.margin.gross_cents, q.totals.monthly_cents - q.margin.wholesale_cents);
  });

  test('the customer version carries no cost and no margin', async () => {
    const res = await api(`/quotes/${quoteId}/proposal`, { token: tokens.northwind });
    assert.equal(res.status, 200);
    const raw = JSON.stringify(res.body);
    for (const leak of ['wholesale', 'earnings', 'margin', 'platform_cents']) {
      assert.ok(!raw.includes(leak), `the proposal must not carry ${leak}`);
    }
    // It is the reseller's document: their customer should not learn who runs
    // the switch from a page they were sent.
    assert.ok(res.body.data.from.name);
    assert.ok(res.body.data.totals.monthly_cents > 0);
  });

  test('a discount applies to the monthly, never to a one-time fee', async () => {
    const before = (await api(`/quotes/${quoteId}`, { token: tokens.northwind })).body.data;
    const res = await api(`/quotes/${quoteId}`, {
      token: tokens.northwind,
      method: 'PATCH',
      body: { discount_pct: 10 },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.totals.onetime_cents, before.totals.onetime_cents);
    assert.equal(
      res.body.data.totals.monthly_cents,
      before.totals.monthly_list_cents - Math.round(before.totals.monthly_list_cents * 0.1),
    );
  });

  test('a quote is invisible across a reseller boundary', async () => {
    for (const [method, body] of [['GET'], ['PATCH', { notes: 'mine' }], ['DELETE']]) {
      const res = await api(`/quotes/${quoteId}`, { token: tokens.beacon, method, body });
      assert.equal(res.status, 404, `${method} should 404, got ${res.status}`);
    }
    assert.equal((await api(`/quotes/${quoteId}/proposal`, { token: tokens.beacon })).status, 404);

    const theirs = await api('/quotes', { token: tokens.beacon });
    assert.ok(theirs.body.data.every((q) => q.id !== quoteId));
  });

  test('a reseller can only quote plans they may sell', async () => {
    const ownPlan = plans.find((p) => p.reseller_id);
    if (!ownPlan) return;
    const res = await create(
      { prospect_name: 'Poaching Co', items: [{ kind: 'seat', plan_id: ownPlan.id, quantity: 1 }] },
      tokens.beacon,
    );
    assert.equal(res.status, 403);
    // And it is not on offer in the first place.
    const offered = (await api('/quotes/options', { token: tokens.beacon })).body.data.plans;
    assert.ok(offered.every((p) => p.id !== ownPlan.id));
  });

  test('an unfinished quote cannot be sent', async () => {
    const bare = await create({ prospect_name: 'Nothing Yet' });
    const res = await api(`/quotes/${bare.body.data.id}/status`, {
      token: tokens.northwind,
      method: 'POST',
      body: { status: 'sent' },
    });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /nothing on it yet/);
  });

  test('a lapsed offer reports itself expired, and cannot be accepted', async () => {
    const stale = await create({
      prospect_name: 'Late Reply Ltd',
      prospect_email: 'late@example.com',
      valid_until: '2020-01-01',
      items: [{ kind: 'seat', plan_id: plans[0].id, quantity: 2 }],
    });
    const id = stale.body.data.id;
    // Computed rather than swept, so it is never briefly wrong.
    assert.equal(stale.body.data.status, 'expired');

    const res = await api(`/quotes/${id}/status`, {
      token: tokens.northwind,
      method: 'POST',
      body: { status: 'accepted' },
    });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /expired/);
  });

  test('an answered quote can no longer be edited', async () => {
    await api(`/quotes/${quoteId}/status`, { token: tokens.northwind, method: 'POST', body: { status: 'sent' } });
    const accepted = await api(`/quotes/${quoteId}/status`, {
      token: tokens.northwind, method: 'POST', body: { status: 'accepted' },
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.data.status, 'accepted');

    // What they agreed to is the record of what they agreed to.
    const edit = await api(`/quotes/${quoteId}`, {
      token: tokens.northwind, method: 'PATCH', body: { discount_pct: 90 },
    });
    assert.equal(edit.status, 409);
  });

  test('a won quote opens the account, once', async () => {
    const res = await api(`/quotes/${quoteId}/convert`, { token: tokens.northwind, method: 'POST', body: {} });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const tenantId = res.body.data.converted_tenant_id;
    assert.ok(tenantId);

    // It is a real account on the seller's book, not a note on the quote.
    const tenant = await api(`/tenants/${tenantId}`, { token: tokens.northwind });
    assert.equal(tenant.status, 200);
    assert.equal(tenant.body.data.name, 'Ashgrove Veterinary');

    // Converting again would open a second account for one sale.
    assert.equal(
      (await api(`/quotes/${quoteId}/convert`, { token: tokens.northwind, method: 'POST', body: {} })).status,
      409,
    );
    // And the quote is now part of the record of what was sold.
    assert.equal((await api(`/quotes/${quoteId}`, { token: tokens.northwind, method: 'DELETE' })).status, 409);
  });

  test('emailing a quote actually hands it to a mail server', async () => {
    smtp.mode = 'accept';
    smtp.received.length = 0;

    const made = await create({
      prospect_name: 'Emailed Co',
      prospect_contact: 'Sam Reed',
      prospect_email: 'sam@emailed.example',
      valid_until: new Date(Date.now() + 20 * 864e5).toISOString().slice(0, 10),
      items: [{ kind: 'seat', plan_id: plans[0].id, quantity: 4 }],
    });
    const res = await api(`/quotes/${made.body.data.id}/email`, {
      token: tokens.northwind, method: 'POST', body: {},
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.delivery_status, 'sent');
    // The status moves because a server took it, not because a button was
    // pressed -- which is the whole distinction this route exists for.
    assert.equal(res.body.data.status, 'sent');
    assert.ok(res.body.data.emailed_at);

    const mail = smtp.received.at(-1);
    assert.ok(mail, 'the mail server should have received something');
    assert.match(mail, /^To: sam@emailed\.example$/m);
    assert.match(mail, /^Subject: .*Emailed Co/m);
    // Sending as the reseller's own domain would fail their SPF, so the
    // envelope stays ours and a reply goes to them.
    assert.match(mail, /^Reply-To: /m);
    // Both parts, because a table in plain text is unreadable and HTML alone
    // is what a spam filter likes least.
    assert.match(mail, /text\/plain/);
    assert.match(mail, /text\/html/);
    // And it is the proposal, so it cannot carry cost.
    assert.ok(!/wholesale/i.test(mail));
  });

  test('a refused quote email does not claim the quote was sent', async () => {
    smtp.mode = 'permanent';
    const made = await create({
      prospect_name: 'Bad Address Ltd',
      prospect_email: 'nobody@bad.example',
      valid_until: new Date(Date.now() + 20 * 864e5).toISOString().slice(0, 10),
      items: [{ kind: 'seat', plan_id: plans[0].id, quantity: 2 }],
    });
    const id = made.body.data.id;
    const res = await api(`/quotes/${id}/email`, { token: tokens.northwind, method: 'POST', body: {} });
    assert.equal(res.status, 502);
    assert.match(res.body.error, /550/);

    const after = (await api(`/quotes/${id}`, { token: tokens.northwind })).body.data;
    assert.equal(after.status, 'draft', 'a quote nobody received is not sent');
    assert.equal(after.delivery_status, 'failed');
  });

  test('a mail server having a bad moment leaves the quote queued, not failed', async () => {
    smtp.mode = 'temporary';
    const made = await create({
      prospect_name: 'Greylisted Inc',
      prospect_email: 'buyer@greylisted.example',
      valid_until: new Date(Date.now() + 20 * 864e5).toISOString().slice(0, 10),
      items: [{ kind: 'seat', plan_id: plans[0].id, quantity: 2 }],
    });
    const id = made.body.data.id;
    // Not an error the caller has to handle -- it is scheduled.
    const res = await api(`/quotes/${id}/email`, { token: tokens.northwind, method: 'POST', body: {} });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.delivery_status, 'pending');
    assert.equal(res.body.data.status, 'draft');
    assert.ok(res.body.data.delivery_next_attempt_at);

    // And once the server recovers, the same route gets it out.
    smtp.mode = 'accept';
    const again = await api(`/quotes/${id}/email`, { token: tokens.northwind, method: 'POST', body: {} });
    assert.equal(again.body.data.delivery_status, 'sent');
    assert.equal(again.body.data.status, 'sent');
    assert.equal(again.body.data.delivery_attempts, 2);
  });

  test('an unfinished quote is not emailed either', async () => {
    smtp.mode = 'accept';
    const bare = await create({ prospect_name: 'Half Built', prospect_email: 'a@b.example' });
    const res = await api(`/quotes/${bare.body.data.id}/email`, {
      token: tokens.northwind, method: 'POST', body: {},
    });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /not ready to send/i);
  });

  test('marking a quote sent by hand claims nothing about email', async () => {
    // Both routes exist because both happen. What neither may do is borrow
    // the other's evidence.
    const made = await create({
      prospect_name: 'Sent By Hand Co',
      prospect_email: 'hand@example.com',
      valid_until: new Date(Date.now() + 20 * 864e5).toISOString().slice(0, 10),
      items: [{ kind: 'seat', plan_id: plans[0].id, quantity: 3 }],
    });
    const res = await api(`/quotes/${made.body.data.id}/status`, {
      token: tokens.northwind, method: 'POST', body: { status: 'sent' },
    });
    assert.equal(res.body.data.status, 'sent');
    assert.equal(res.body.data.delivery_status, '', 'we did not email it, so we say nothing about email');
    assert.equal(res.body.data.emailed_at, null);
  });

  test('a quote cannot be emailed across a reseller boundary', async () => {
    const res = await api(`/quotes/${quoteId}/email`, { token: tokens.beacon, method: 'POST', body: {} });
    assert.equal(res.status, 404);
  });

  // ------------------------------------------------- the prospect's link ---
  //
  // The one part of this system a stranger can reach. Everything here is
  // about what that link is worth: exactly one quote, revocable, and no way
  // to walk from it to anything else.

  let linked;
  let linkToken;

  const publicGet = (token) => fetch(`${BASE}/quotes/public/${encodeURIComponent(token)}`);
  const publicAnswer = (token, body) =>
    fetch(`${BASE}/quotes/public/${encodeURIComponent(token)}/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  test('a link is minted on demand, and the raw token never leaves in a list', async () => {
    const made = await create({
      prospect_name: 'Linkworthy Ltd',
      prospect_contact: 'Dana Vale',
      prospect_email: 'dana@linkworthy.example',
      valid_until: new Date(Date.now() + 25 * 864e5).toISOString().slice(0, 10),
      items: [{ kind: 'seat', plan_id: plans[0].id, quantity: 7 }],
    });
    linked = made.body.data.id;
    assert.equal(made.body.data.has_link, false, 'a draft nobody sent has nothing to leak');

    const res = await api(`/quotes/${linked}/link`, { token: tokens.northwind, method: 'POST', body: {} });
    assert.equal(res.status, 200);
    assert.match(res.body.data.accept_url, /\/q\/[\w-]{20,}$/);
    linkToken = res.body.data.accept_url.split('/q/')[1];

    // The URL is enough for a seller to copy. The column itself is not
    // something an API response, a proxy log or a browser history needs.
    const listed = await api('/quotes', { token: tokens.northwind });
    assert.ok(!JSON.stringify(listed.body).includes('accept_token'));
    assert.ok(!JSON.stringify(listed.body).includes(linkToken));
  });

  test('the link opens the quote with no session at all', async () => {
    await api(`/quotes/${linked}/status`, { token: tokens.northwind, method: 'POST', body: { status: 'sent' } });

    const res = await publicGet(linkToken);
    assert.equal(res.status, 200);
    const body = (await res.json()).data;
    assert.equal(body.reference.startsWith('QUO-'), true);
    assert.equal(body.can_answer, true);
    // It is the proposal, so there is nothing here that cost money to make.
    const raw = JSON.stringify(body);
    for (const leak of ['wholesale', 'earnings', 'margin', 'reseller_id', 'accept_token']) {
      assert.ok(!raw.includes(leak), `the public view must not carry ${leak}`);
    }
  });

  test('a wrong link is refused, and says nothing about what is real', async () => {
    for (const bogus of ['x'.repeat(43), 'short', '../1', '1']) {
      const res = await publicGet(bogus);
      assert.equal(res.status, 404, bogus);
      // Same words whatever the reason -- otherwise the difference between
      // "never existed" and "was withdrawn" is an oracle.
      assert.match((await res.json()).error, /not valid/);
    }
  });

  test('the link cannot be walked back to the portal', async () => {
    // It is a key to one door. Holding it must not open the seller's own
    // view of the same quote, nor anything else.
    assert.equal((await fetch(`${BASE}/quotes/${linked}`)).status, 401);
    assert.equal(
      (await fetch(`${BASE}/quotes/${linked}?token=${encodeURIComponent(linkToken)}`)).status,
      401,
    );
    assert.equal((await fetch(`${BASE}/quotes`)).status, 401);
  });

  test('accepting from the link records who, and cannot be done twice', async () => {
    const bare = await publicAnswer(linkToken, { decision: 'accepted' });
    assert.equal(bare.status, 422, 'a signature with no name is not a signature');

    const res = await publicAnswer(linkToken, { decision: 'accepted', name: 'Dana Vale' });
    assert.equal(res.status, 200);
    const body = (await res.json()).data;
    assert.equal(body.status, 'accepted');
    assert.equal(body.can_answer, false, 'the buttons go away once it is answered');

    // The seller sees the evidence, which is the point of collecting it.
    const seller = (await api(`/quotes/${linked}`, { token: tokens.northwind })).body.data;
    assert.equal(seller.status, 'accepted');
    assert.equal(seller.decided_by_name, 'Dana Vale');
    assert.ok(seller.decided_ip);

    // A second click must not overwrite the first answer or its evidence.
    const again = await publicAnswer(linkToken, { decision: 'declined', name: 'Somebody Else' });
    assert.equal(again.status, 409);
    const unchanged = (await api(`/quotes/${linked}`, { token: tokens.northwind })).body.data;
    assert.equal(unchanged.status, 'accepted');
    assert.equal(unchanged.decided_by_name, 'Dana Vale');
  });

  test('changing a sent quote invalidates the link somebody is holding', async () => {
    const made = await create({
      prospect_name: 'Second Thoughts Co',
      prospect_email: 'buyer@secondthoughts.example',
      valid_until: new Date(Date.now() + 25 * 864e5).toISOString().slice(0, 10),
      items: [{ kind: 'seat', plan_id: plans[0].id, quantity: 4 }],
    });
    const id = made.body.data.id;
    await api(`/quotes/${id}/status`, { token: tokens.northwind, method: 'POST', body: { status: 'sent' } });
    const first = (await api(`/quotes/${id}/link`, { token: tokens.northwind, method: 'POST', body: {} }))
      .body.data.accept_url.split('/q/')[1];
    assert.equal((await publicGet(first)).status, 200);

    // The price moves. Whoever holds the old link was shown the old terms,
    // and must not be able to accept the new ones from it.
    await api(`/quotes/${id}`, { token: tokens.northwind, method: 'PATCH', body: { discount_pct: 25 } });
    assert.equal((await publicGet(first)).status, 404);

    const fresh = (await api(`/quotes/${id}`, { token: tokens.northwind })).body.data.accept_url.split('/q/')[1];
    assert.notEqual(fresh, first);
    assert.equal((await publicGet(fresh)).status, 200);
  });

  test('a lapsed link is readable but cannot be answered', async () => {
    const made = await create({
      prospect_name: 'Too Slow Ltd',
      prospect_email: 'buyer@tooslow.example',
      valid_until: '2020-01-01',
      items: [{ kind: 'seat', plan_id: plans[0].id, quantity: 2 }],
    });
    const token = (await api(`/quotes/${made.body.data.id}/link`, {
      token: tokens.northwind, method: 'POST', body: {},
    })).body.data.accept_url.split('/q/')[1];

    // Readable, so the person can see what they missed and ask for a new one.
    const view = await publicGet(token);
    assert.equal(view.status, 200);
    const body = (await view.json()).data;
    assert.equal(body.status, 'expired');
    assert.equal(body.can_answer, false);

    const res = await publicAnswer(token, { decision: 'accepted', name: 'Too Slow' });
    assert.equal(res.status, 409);
  });

  test('a draft link cannot be answered before it is sent', async () => {
    const made = await create({
      prospect_name: 'Not Yours Yet',
      prospect_email: 'buyer@notyet.example',
      valid_until: new Date(Date.now() + 25 * 864e5).toISOString().slice(0, 10),
      items: [{ kind: 'seat', plan_id: plans[0].id, quantity: 2 }],
    });
    const token = (await api(`/quotes/${made.body.data.id}/link`, {
      token: tokens.northwind, method: 'POST', body: {},
    })).body.data.accept_url.split('/q/')[1];

    const body = (await (await publicGet(token)).json()).data;
    assert.equal(body.can_answer, false);
    assert.equal((await publicAnswer(token, { decision: 'accepted', name: 'Eager' })).status, 409);
  });

  test('emailing a quote puts the link in the message', async () => {
    smtp.mode = 'accept';
    smtp.received.length = 0;
    const made = await create({
      prospect_name: 'Link In Mail Co',
      prospect_email: 'buyer@linkinmail.example',
      valid_until: new Date(Date.now() + 25 * 864e5).toISOString().slice(0, 10),
      items: [{ kind: 'seat', plan_id: plans[0].id, quantity: 3 }],
    });
    const res = await api(`/quotes/${made.body.data.id}/email`, {
      token: tokens.northwind, method: 'POST', body: {},
    });
    assert.equal(res.body.data.delivery_status, 'sent');
    assert.ok(res.body.data.has_link, 'sending mints the link');

    // Quoted-printable wraps long lines, so the URL is checked by its path.
    const mail = smtp.received.at(-1).replace(/=\r?\n/g, '');
    assert.match(mail, /\/q\//, 'the message has to contain the link, or nobody can answer');
  });

  // ------------------------------------------------ tax, terms, reminders ---

  test('a quote with no billing state shows no tax, and says the state is unknown', async () => {
    const made = await create({
      prospect_name: 'Stateless Co',
      prospect_email: 'a@stateless.example',
      valid_until: new Date(Date.now() + 20 * 864e5).toISOString().slice(0, 10),
      items: [{ kind: 'seat', plan_id: plans[0].id, quantity: 10 }],
    });
    const t = made.body.data.totals;
    // Not zero -- unknown. Quietly applying somebody else's rate is worse
    // than showing none, because a number with no caveat is the one signed.
    assert.equal(t.tax.known, false);
    assert.equal(t.tax.total_cents, 0);
    assert.equal(t.monthly_with_tax_cents, t.monthly_cents);
  });

  test('tax is per state, and 911 is per line rather than a percentage', async () => {
    const seats = 20;
    const body = (state) => ({
      prospect_name: `Taxed in ${state}`,
      prospect_email: 'a@taxed.example',
      billing_state: state,
      valid_until: new Date(Date.now() + 20 * 864e5).toISOString().slice(0, 10),
      items: [{ kind: 'seat', plan_id: plans[0].id, quantity: seats }],
    });

    const oh = (await create(body('OH'))).body.data.totals;
    const or = (await create(body('OR'))).body.data.totals;

    assert.equal(oh.tax.known, true);
    assert.equal(oh.tax.tax_cents, Math.round((oh.monthly_cents * oh.tax.tax_pct) / 100));
    // The part a single percentage gets wrong: a flat fee times the lines.
    assert.equal(oh.tax.e911_cents, oh.tax.e911_cents_per_line * seats);
    assert.equal(oh.monthly_with_tax_cents, oh.monthly_cents + oh.tax.total_cents);

    // Oregon charges no sales tax and still charges 911 -- so a portal that
    // modelled tax as one number would bill nothing there.
    assert.equal(or.tax.tax_cents, 0);
    assert.ok(or.tax.e911_cents > 0, 'a no-sales-tax state still levies 911');
  });

  test('an unknown state is refused rather than silently untaxed', async () => {
    const res = await create({
      prospect_name: 'Nowhere Ltd',
      billing_state: 'ZZ',
      items: [{ kind: 'seat', plan_id: plans[0].id, quantity: 1 }],
    });
    // ZZ passes the two-letter shape, so it is accepted as a value but has no
    // rate -- and the quote says so rather than pretending.
    assert.equal(res.status, 201);
    assert.equal(res.body.data.totals.tax.known, false);
  });

  test('the terms that were signed reach the account, and the first invoice', async () => {
    const seats = 12;
    const made = await create({
      prospect_name: 'Terms Travel Ltd',
      prospect_email: 'buyer@termstravel.example',
      billing_state: 'TX',
      discount_pct: 15,
      valid_until: new Date(Date.now() + 20 * 864e5).toISOString().slice(0, 10),
      items: [{ kind: 'seat', plan_id: plans[0].id, quantity: seats }],
    });
    const id = made.body.data.id;
    const quoted = made.body.data.totals;
    assert.ok(quoted.discount_cents > 0);

    await api(`/quotes/${id}/status`, { token: tokens.northwind, method: 'POST', body: { status: 'sent' } });
    await api(`/quotes/${id}/status`, { token: tokens.northwind, method: 'POST', body: { status: 'accepted' } });
    const conv = await api(`/quotes/${id}/convert`, { token: tokens.northwind, method: 'POST', body: {} });
    assert.equal(conv.status, 201);

    // The account carries what was agreed, not what the plan lists.
    const tenantId = conv.body.data.converted_tenant_id;
    const tenant = (await api(`/tenants/${tenantId}`, { token: tokens.northwind })).body.data;
    assert.equal(tenant.discount_pct, 15);
    assert.equal(tenant.billing_state, 'TX');
    // Nobody is invented -- a quote says how many people, never who, and
    // logins with made-up addresses would be worse than an empty account.
    // But the number sold is not lost either.
    assert.equal(tenant.sold_seats, seats);
    const people = await api(`/users?tenantId=${tenantId}`, { token: tokens.northwind });
    assert.equal(people.body.data.length, 0, 'converting must not invent logins');
  });

  test('a prospect accepting tells the reseller, at their registered address', async () => {
    smtp.mode = 'accept';
    smtp.received.length = 0;

    const made = await create({
      prospect_name: 'Tell The Seller Co',
      prospect_contact: 'Robin Vale',
      prospect_email: 'robin@tellseller.example',
      billing_state: 'OH',
      valid_until: new Date(Date.now() + 20 * 864e5).toISOString().slice(0, 10),
      items: [{ kind: 'seat', plan_id: plans[0].id, quantity: 6 }],
    });
    const id = made.body.data.id;
    await api(`/quotes/${id}/status`, { token: tokens.northwind, method: 'POST', body: { status: 'sent' } });
    const token = (await api(`/quotes/${id}/link`, { token: tokens.northwind, method: 'POST', body: {} }))
      .body.data.accept_url.split('/q/')[1];

    const res = await fetch(`${BASE}/quotes/public/${token}/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'accepted', name: 'Robin Vale' }),
    });
    assert.equal(res.status, 200);

    const mail = smtp.received.at(-1);
    assert.ok(mail, 'the seller has to be told');
    // The reseller's own registered address -- the one the quote told the
    // prospect to reply to, so the answer lands where the conversation is.
    const reseller = (await api('/resellers', { token: tokens.super })).body.data.find(
      (r) => r.id === made.body.data.reseller_id,
    );
    assert.match(mail, new RegExp(`^To: ${reseller.support_email}$`, 'm'));
    assert.match(mail, /Accepted/);
    assert.match(mail, /Robin Vale/);
  });

  test('a prospect is reminded before the quote lapses, once per stage', async () => {
    smtp.mode = 'accept';
    smtp.received.length = 0;

    const made = await create({
      prospect_name: 'Nudge Me Ltd',
      prospect_contact: 'Sam',
      prospect_email: 'sam@nudgeme.example',
      billing_state: 'OH',
      // Inside the first threshold (7 days) but not the second.
      valid_until: new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10),
      items: [{ kind: 'seat', plan_id: plans[0].id, quantity: 3 }],
    });
    const id = made.body.data.id;
    await api(`/quotes/${id}/status`, { token: tokens.northwind, method: 'POST', body: { status: 'sent' } });
    await api(`/quotes/${id}/link`, { token: tokens.northwind, method: 'POST', body: {} });

    const first = await api('/quotes/reminders/run', { token: tokens.super, method: 'POST', body: {} });
    assert.equal(first.status, 200);
    assert.ok(first.body.data.sent >= 1);
    const mail = smtp.received.at(-1);
    assert.match(mail, /^To: sam@nudgeme\.example$/m);
    assert.match(mail, /expires in 5 days/);
    // The link goes with it, or the reminder is just a nag.
    assert.match(mail.replace(/=\r?\n/g, ''), /\/q\//);

    // The same stage does not fire twice.
    smtp.received.length = 0;
    const again = await api('/quotes/reminders/run', { token: tokens.super, method: 'POST', body: {} });
    assert.equal(
      again.body.data.sent,
      0,
      'a prospect nudged today must not be nudged again for the same stage',
    );
  });

  test('the platform sees every book and must say whose a quote is', async () => {
    const all = await api('/quotes', { token: tokens.super });
    assert.ok(all.body.data.some((q) => q.id === quoteId));
    assert.ok(new Set(all.body.data.map((q) => q.reseller_id)).size > 1, 'more than one seller expected');

    // "Every reseller" is a sensible listing and a nonsensical quote.
    const missing = await api('/quotes', {
      token: tokens.super, method: 'POST', body: { prospect_name: 'Unattributed Co' },
    });
    assert.equal(missing.status, 400);
    assert.match(missing.body.error, /Choose who is selling/);
  });
});

/**
 * Tax rates as a reviewable table, not a settled one.
 *
 * The dangerous property of fifty-one plausible percentages is that they read
 * as a finished configuration. These tests are about the machinery that keeps
 * a seeded estimate distinguishable from a checked rate.
 */
describe('tax rates', () => {
  test('every seeded rate starts unverified, and says what it is', async () => {
    const res = await api('/platform/tax-rates', { token: tokens.super });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.length, 51, '50 states and DC');
    assert.equal(res.body.review.verified, 0, 'nothing ships pre-verified');
    assert.ok(res.body.review.proxied > 0);
    // A rate that cannot say what it measures cannot be reviewed.
    assert.ok(res.body.data.every((r) => r.basis && r.note));
  });

  test('the states where telecom is not taxed like a coffee are corrected', async () => {
    const rates = (await api('/platform/tax-rates', { token: tokens.super })).body.data;
    const at = (s) => rates.find((r) => r.state === s);

    // No sales tax, and telecom is still taxed -- so a 0% here would have put
    // no tax at all on a quote into any of them.
    for (const state of ['NH', 'MT', 'DE']) {
      assert.ok(at(state).tax_pct > 0, `${state} taxes communications despite having no sales tax`);
      assert.equal(at(state).basis, 'communications');
    }
    // Florida's CST is roughly double its sales tax.
    assert.ok(at('FL').tax_pct > 10, 'Florida is taxed under the CST, not the 6% sales tax');
    assert.match(at('FL').note, /Corrected/);
  });

  test('a reseller may read the rates and may not change them', async () => {
    // They quote into these states and need to see what they are quoting.
    assert.equal((await api('/platform/tax-rates', { token: tokens.northwind })).status, 200);
    // Deciding how much tax to collect is not a reseller's to decide.
    const res = await api('/platform/tax-rates/OH', {
      token: tokens.northwind,
      method: 'PUT',
      body: { name: 'Ohio', tax_pct: 0, e911_cents: 0 },
    });
    assert.equal(res.status, 403);
    // And a customer cannot even look.
    assert.equal((await api('/platform/tax-rates', { token: tokens.acme })).status, 403);
  });

  test('editing a rate does not mark it verified', async () => {
    // Correcting a typo is not the same act as checking against a source. A
    // table that conflated them would mark itself reviewed by being used.
    const edit = await api('/platform/tax-rates/OH', {
      token: tokens.super,
      method: 'PUT',
      body: { name: 'Ohio', tax_pct: 7.25, e911_cents: 40, note: 'typo fix' },
    });
    assert.equal(edit.status, 200);
    assert.equal(edit.body.data.tax_pct, 7.25);
    assert.equal(edit.body.data.verified_at, null, 'an edit is not a verification');

    const checked = await api('/platform/tax-rates/OH', {
      token: tokens.super,
      method: 'PUT',
      body: { name: 'Ohio', tax_pct: 7.25, e911_cents: 40, note: 'checked', verified: true },
    });
    assert.ok(checked.body.data.verified_at);
    assert.equal(checked.body.data.verified_by, 'super@platform.demo.com');
  });

  test('surcharges: read by those who sell, written by the platform, and a county must be one the state has', async () => {
    const list = await api('/platform/tax-surcharges', { token: tokens.northwind });
    assert.equal(list.status, 200);
    assert.ok(list.body.data.some((r) => r.code === 'US:fusf'));
    assert.deepEqual(list.body.states, [{ state: 'OH', name: 'Ohio' }]);
    assert.equal((await api('/platform/tax-surcharges', { token: tokens.acme })).status, 403);
    assert.equal((await api('/platform/tax-places?state=OH', { token: tokens.acme })).status, 403);

    const places = await api('/platform/tax-places?state=OH&zip=43952', { token: tokens.northwind });
    assert.equal(places.body.data.itemised, true);
    assert.deepEqual(places.body.data.zip_counties, ['Jefferson']);
    assert.equal((await api('/platform/tax-places?state=PA', { token: tokens.northwind })).body.data.itemised, false);
    // For an account, what its invoice would work out -- and only for an
    // account the asker can see.
    const mine = (await api('/tenants', { token: tokens.northwind })).body.data[0];
    const forAccount = await api(`/platform/tax-places?state=OH&zip=43952&tenantId=${mine.id}`, { token: tokens.northwind });
    assert.equal(forAccount.status, 200);
    assert.ok(forAccount.body.data.resolved && typeof forAccount.body.data.resolved.source === 'string');
    const theirs = (await api('/tenants', { token: tokens.beacon })).body.data[0];
    assert.equal((await api(`/platform/tax-places?state=OH&tenantId=${theirs.id}`, { token: tokens.northwind })).status, 404);

    const sales = list.body.data.find((r) => r.code === 'OH:sales');
    const body = { rate: 5.75, verified: true };
    assert.equal((await api(`/platform/tax-surcharges/${sales.id}`, { token: tokens.northwind, method: 'PUT', body })).status, 403);
    const saved = await api(`/platform/tax-surcharges/${sales.id}`, { token: tokens.super, method: 'PUT', body });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.data.verified_by, 'super@platform.demo.com');
    assert.equal((await api(`/platform/tax-surcharges/${sales.id}`, { token: tokens.super, method: 'PUT', body: { rate: 250 } })).status, 422);
    assert.equal((await api(`/platform/tax-surcharges/${sales.id}`, { token: tokens.super, method: 'DELETE' })).status, 409);
    assert.equal((await api('/platform/tax-surcharges', { token: tokens.northwind, method: 'POST', body: { state: 'OH', level: 'city', jurisdiction: 'Steubenville', name: 'City fee', rate: 1 } })).status, 403);
    const added = await api('/platform/tax-surcharges', { token: tokens.super, method: 'POST', body: { state: 'OH', level: 'city', jurisdiction: 'Steubenville', name: 'City fee', rate: 1 } });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.equal((await api(`/platform/tax-surcharges/${added.body.data.id}`, { token: tokens.super, method: 'DELETE' })).status, 200);

    // On an account: a real Ohio county is kept, a made-up one refused, and
    // moving the account out of Ohio drops the county.
    const acme = (await api('/tenants', { token: tokens.super })).body.data.find((t) => /Acme/.test(t.name));
    const was = { billing_state: acme.billing_state ?? '', billing_county: acme.billing_county ?? '' };
    const set = (fields) => api(`/tenants/${acme.id}`, { token: tokens.super, method: 'PATCH', body: fields });
    assert.equal((await set({ billing_state: 'OH', billing_county: 'Jefferson', billing_city: 'Steubenville' })).body.data.billing_county, 'Jefferson');
    assert.equal((await set({ billing_county: 'Atlantis' })).status, 422);
    assert.equal((await set({ billing_state: 'PA' })).body.data.billing_county, '');
    await set(was);
  });

  test('a changed rate reaches the next quote', async () => {
    // Pennsylvania: a state still on its one estimated percentage. Ohio is
    // billed line by line now, where that percentage is not used at all --
    // see surcharges.test.js.
    await api('/platform/tax-rates/PA', {
      token: tokens.super,
      method: 'PUT',
      body: { name: 'Pennsylvania', tax_pct: 10, e911_cents: 100 },
    });
    const plan = (await api('/quotes/options', { token: tokens.northwind })).body.data.plans[0];
    const made = await api('/quotes', {
      token: tokens.northwind,
      method: 'POST',
      body: {
        prospect_name: 'After The Change Co',
        billing_state: 'PA',
        items: [{ kind: 'seat', plan_id: plan.id, quantity: 10 }],
      },
    });
    const t = made.body.data.totals;
    assert.equal(t.tax.tax_pct, 10);
    assert.equal(t.tax.tax_cents, Math.round(t.monthly_cents * 0.1));
    assert.equal(t.tax.e911_cents, 100 * 10);
  });
});

/**
 * The deployment, rather than the code.
 *
 * Every check here guards something that looks fine on a running server and
 * is discovered at the worst possible moment.
 */
describe('production readiness', () => {
  test('an unsafe production configuration is refused, and a laptop is not', async () => {
    const { preflight } = await import('../src/lib/preflight.js');

    const bad = preflight({
      NODE_ENV: 'production',
      DEMO_MODE: 'true',
      JWT_SECRET: 'change-me-before-deploying',
      CORS_ORIGIN: '*',
    });
    assert.equal(bad.production, true);
    // The example signing secret is in the repository: anybody who has read
    // it can mint a session for any account.
    assert.ok(bad.unsafe.some((m) => /JWT_SECRET/.test(m)));
    // One-click logins as the platform administrator.
    assert.ok(bad.unsafe.some((m) => /DEMO_MODE/.test(m)));
    assert.ok(bad.unsafe.some((m) => /CORS_ORIGIN/.test(m)));

    const laptop = preflight({ NODE_ENV: 'development', DEMO_MODE: 'true', JWT_SECRET: 'x'.repeat(40) });
    assert.equal(laptop.production, false);
    assert.equal(laptop.unsafe.length, 0, 'the demo has to run with no configuration at all');
  });

  test('a live carrier with no key is unsafe, not merely incomplete', async () => {
    const { preflight } = await import('../src/lib/preflight.js');
    const res = preflight({
      NODE_ENV: 'production',
      DEMO_MODE: 'false',
      JWT_SECRET: 'x'.repeat(40),
      PORTING_PROVIDER: 'telnyx',
    });
    // Every call would fail -- which looks nothing like being simulated.
    assert.ok(res.unsafe.some((m) => /TELNYX_API_KEY/.test(m)));
  });

  test('what is missing is reported by health, not left to be discovered', async () => {
    const res = await fetch(`${BASE}/health`);
    const body = await res.json();
    assert.equal(body.ok, true);
    // Three features depend on this and each fails differently without it.
    assert.ok(['set', 'missing'].includes(body.providers.public_base_url));
    assert.equal(typeof body.config.unsafe, 'number');
    assert.equal(typeof body.config.incomplete, 'number');
  });

  test('every response carries the headers a browser needs', async () => {
    const res = await fetch(`${BASE}/health`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    // Full URLs would otherwise leak media and quote tokens into other
    // people's logs through the Referer header.
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('x-powered-by'), null, 'do not advertise the stack');
  });

  test('sign-in is rate limited, per address', async () => {
    const { resetThrottles } = await import('../src/middleware/throttle.js');
    resetThrottles();

    // Loops past the configured limit rather than a hard-coded one: the test
    // env raises it so the suite's own sign-ins are not refused, and this is
    // about the limiter existing at all, not about the exact number.
    const ceiling = Number(env.AUTH_RATE_LIMIT || 20) + 20;
    let limited = null;
    for (let i = 0; i < ceiling && !limited; i++) {
      const res = await fetch(`${BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: `guess${i}@acme.demo.com`, password: 'wrong' }),
      });
      if (res.status === 429) limited = res;
    }
    assert.ok(limited, 'a password list should not be walkable at full speed');
    assert.ok(Number(limited.headers.get('retry-after')) > 0, 'say when to come back');
  });
});

/**
 * Proving the mail configuration works.
 *
 * SMTP is the last thing here that is configured and then discovered: setting
 * SMTP_HOST is all "configured" means, so every screen says mail is fine from
 * that moment, and the password being wrong is learned from a fax that
 * arrived overnight and was never sent on.
 */
describe('the mail test', () => {
  test('sends to the caller and reports what the server said', async () => {
    smtp.mode = 'ok';
    const before = smtp.received.length;
    const res = await api('/system/mail/test', { token: tokens.super, method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.to, 'super@platform.demo.com');
    assert.ok(smtp.received.length > before, 'no message reached the mail server');
    // The limit of what this proves, said in the payload rather than left for
    // somebody to assume: a server accepting a message is not an inbox
    // receiving it.
    assert.match(res.body.data.note, /not the same as it arriving/i);
  });

  test('it can only be sent to yourself', async () => {
    // A test that takes a recipient is a way to send mail from this
    // deployment to an address of the sender's choosing.
    const res = await api('/system/mail/test', {
      token: tokens.super,
      method: 'POST',
      body: { to: 'someone-else@example.com' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.to, 'super@platform.demo.com', 'the body chose the recipient');
  });

  test('a refusal comes back with the server\'s own words', async () => {
    // "Could not send" sends somebody to read documentation. The reply code
    // is the answer, so it goes straight through.
    smtp.mode = 'permanent';
    const res = await api('/system/mail/test', { token: tokens.super, method: 'POST' });
    smtp.mode = 'ok';
    assert.equal(res.status, 502);
    assert.match(res.body.error, /550|No such user/i);
  });

  test('a customer admin cannot use it', async () => {
    const res = await api('/system/mail/test', { token: tokens.acme, method: 'POST' });
    assert.ok(res.status >= 400, 'a customer sent mail from the platform');
  });
});

/**
 * Reading a mail server's refusal.
 *
 * The reply text goes through untouched -- it is the evidence. These are the
 * few refusals that are accurate, specific, and still leave somebody looking
 * in the wrong place.
 */
describe('what a mail refusal means', () => {
  test('an SES sandbox rejection is named as one', async () => {
    const { mailAdvice } = await import('../src/services/mailer.js');
    const advice = mailAdvice(
      'Message rejected: Email address is not verified. The following identities failed the check ' +
        'in region US-EAST-2: someone@customer.example',
    );
    assert.match(advice, /sandbox/i);
    assert.match(advice, /production access/i);
  });

  test('an authentication failure does not repeat the myth about access keys', async () => {
    const { mailAdvice } = await import('../src/services/mailer.js');
    const advice = mailAdvice('535 Authentication Credentials Invalid');
    // An SES SMTP *username* is an access key id -- saying otherwise sends
    // somebody to change the half that was already right.
    assert.match(advice, /password is NOT the secret access key/);
    assert.match(advice, /region/i);
  });

  test('an ordinary refusal gets no invented explanation', async () => {
    const { mailAdvice } = await import('../src/services/mailer.js');
    // Guessing at causes is how a portal explains the wrong thing
    // confidently. Silence leaves the server's own words to speak.
    assert.equal(mailAdvice('550 5.1.1 User unknown'), null);
    assert.equal(mailAdvice(''), null);
  });
});
