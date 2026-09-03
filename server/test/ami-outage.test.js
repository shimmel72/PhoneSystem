import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

import { preflight } from '../src/lib/preflight.js';
import { driverKind } from '../src/services/asterisk.js';

/**
 * A switch that is not answering must not take the portal with it.
 *
 * It used to. AmiClient re-emitted the socket's 'error' on itself, nothing
 * listened, and an EventEmitter with no 'error' listener throws -- so a
 * refused connection to 5038 was an unhandled 'error' event and the API
 * process died at boot. Under systemd that is a crash loop: the log shows
 * "[api] listening" every few seconds and nothing works.
 *
 * Asterisk restarting, manager.conf not reloaded yet, a firewall between the
 * two -- all ordinary, none of them a reason to stop answering the portal.
 */
describe('the switch being unreachable', () => {
  test('the two readings of ASTERISK_DRIVER agree', () => {
    // They did not. preflight compared the raw value to 'ami' while the
    // factory lower-cased it first, so a deployment with ASTERISK_DRIVER=AMI
    // was told "this is a simulated switch. No real call will be placed" and
    // then connected to the real one and placed real calls.
    for (const spelling of ['ami', 'AMI', 'Ami', ' ami ']) {
      assert.equal(driverKind({ ASTERISK_DRIVER: spelling }), 'ami', `${spelling} read as mock`);
    }
    assert.equal(driverKind({}), 'mock');
  });

  test('preflight does not call a real switch simulated', () => {
    const env = {
      NODE_ENV: 'production',
      JWT_SECRET: 'x'.repeat(48),
      ASTERISK_DRIVER: 'AMI',
      DEMO_MODE: 'false',
    };
    const { incomplete } = preflight(env);
    assert.ok(
      !incomplete.some((m) => m.includes('simulated switch')),
      'a live AMI deployment was warned that no real call would be placed',
    );
  });
});

describe('the API survives a refused AMI connection', () => {
  let dir;
  let proc;
  let BASE;
  const out = [];

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ami-'));
    const dbPath = path.join(dir, 'test.db');
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { migrate } = await import('./src/db/index.js'); migrate();`,
      ],
      { cwd: path.join(import.meta.dirname, '..'), env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    const port = await new Promise((resolve) => {
      const s = net.createServer();
      s.listen(0, () => {
        const { port: p } = s.address();
        s.close(() => resolve(p));
      });
    });
    // A port nothing is listening on, which is the whole point.
    const amiPort = await new Promise((resolve) => {
      const s = net.createServer();
      s.listen(0, () => {
        const { port: p } = s.address();
        s.close(() => resolve(p));
      });
    });

    BASE = `http://127.0.0.1:${port}/api`;
    proc = spawn(process.execPath, ['src/index.js'], {
      cwd: path.join(import.meta.dirname, '..'),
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
        ASTERISK_DRIVER: 'ami',
        AMI_PORT: String(amiPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => out.push(String(d)));
    proc.stderr.on('data', (d) => out.push(String(d)));

    for (let i = 0; i < 80; i++) {
      try {
        await fetch(`${BASE}/health`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  });

  after(() => {
    proc?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('it is still answering after several failed reconnects', async () => {
    // Long enough for the first retries. If the old bug were back the process
    // would already be gone and the fetch would be refused.
    await new Promise((r) => setTimeout(r, 5000));
    const res = await fetch(`${BASE}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.asterisk_driver, 'ami');
    assert.equal(proc.exitCode, null, 'the API process exited when the switch was unreachable');
  });

  test('it says why, once, and says the portal is still up', () => {
    const log = out.join('');
    assert.match(log, /AMI unavailable/);
    assert.match(log, /manager\.conf/, 'the message should name the thing to check');
    assert.match(log, /portal is running/);
    // Repeating the same line every retry buries everything else the log had
    // to say -- and a switch down for a weekend produces thousands of them.
    assert.equal(
      (log.match(/AMI unavailable/g) || []).length,
      1,
      'the same failure was logged more than once',
    );
  });
});

/**
 * A login the switch refuses.
 *
 * The one AMI failure an operator can fix in ten seconds -- a password that
 * does not match manager.conf -- was the one the portal said nothing about.
 * A refused *connection* reaches the 'error' listener and is reported; a
 * refused *login* only rejected the connect() promise, and every caller of
 * connect() swallows that on purpose so a dead switch cannot take the API
 * down at boot. So the reason existed and nobody ever saw it: the trunks
 * page said "switch unreachable" and the log said nothing at all.
 */
describe('an AMI login the switch refuses', () => {
  let server;
  let port;

  before(async () => {
    server = net.createServer((socket) => {
      socket.write('Asterisk Call Manager/7.0.3\r\n');
      socket.on('data', (chunk) => {
        if (!/Action:\s*Login/i.test(String(chunk))) return;
        const id = /ActionID:\s*(\S+)/i.exec(String(chunk))?.[1] ?? '1';
        socket.write(`Response: Error\r\nActionID: ${id}\r\nMessage: Authentication failed\r\n\r\n`);
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
  });

  after(() => server?.close());

  test('emits the reason instead of only rejecting, and names the fix', async () => {
    const { AmiClient } = await import('../src/services/ami.js');
    const client = new AmiClient({
      host: '127.0.0.1',
      port,
      username: 'portal',
      password: 'wrong',
      reconnect: false,
    });

    const heard = new Promise((resolve) => client.once('error', resolve));
    // Swallowed exactly the way the driver swallows it.
    await client.connect().catch(() => {});

    const err = await heard;
    assert.match(err.message, /Authentication failed/);
    assert.match(err.message, /AMI_USER and AMI_PASSWORD/, 'the message should name what to change');
    assert.equal(err.code, 'AMI_LOGIN_REJECTED');
    client.close?.();
  });
});
