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
