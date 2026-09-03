import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * SIGTERM has to actually stop the process.
 *
 * `server.close()` waits for open connections, and a connection that has sent
 * request headers without finishing is neither idle nor complete -- so it is
 * waited on forever. One scanner, one monitoring probe, one browser socket
 * left mid-request is enough: `kill` appears to do nothing at all, and
 * `systemctl stop` blocks until systemd gives up and sends SIGKILL, ninety
 * seconds later by default.
 *
 * The visible damage is not the delay. A restart that silently does nothing
 * leaves the old process holding the port, so the new one crash-loops on
 * EADDRINUSE while the old code keeps serving -- and every symptom points at
 * the code that was just deployed.
 */

const SERVER = path.join(import.meta.dirname, '..');

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

/** Starts the server, holds a connection open in `mode`, then SIGTERMs it. */
async function timeToStop(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shutdown-'));
  const port = await freePort();
  const proc = spawn(process.execPath, ['src/index.js'], {
    cwd: SERVER,
    env: {
      ...process.env,
      PORT: String(port),
      DB_PATH: path.join(dir, 'test.db'),
      JWT_SECRET: 'a'.repeat(48),
      DEMO_MODE: 'false',
      SKIP_WEB_BUILD: '1',
      // Not a test about the second factor. Enrolment is required platform-wide
      // by default now, and it would hold every sign-in below at the enrol
      // step -- see mfaRequirement() in middleware/auth.js.
      MFA_REQUIRED: 'false',
      SHUTDOWN_GRACE_MS: '1500',
    },
    stdio: 'ignore',
  });

  for (let i = 0; i < 80; i++) {
    try {
      await fetch(`http://127.0.0.1:${port}/api/health`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  const held = net.createConnection(port, '127.0.0.1');
  await new Promise((r) => held.once('connect', r));
  if (mode === 'idle') {
    held.write('GET /api/health HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n');
    await new Promise((r) => held.once('data', r));
  } else {
    // Headers begun and never terminated: the case server.close() waits on.
    held.write('GET /api/health HTTP/1.1\r\nHost: x\r\n');
  }

  const started = Date.now();
  const exited = new Promise((resolve) => proc.once('exit', () => resolve(Date.now() - started)));
  proc.kill('SIGTERM');
  const ms = await Promise.race([exited, new Promise((r) => setTimeout(() => r(null), 15_000))]);

  held.destroy();
  proc.kill('SIGKILL');
  fs.rmSync(dir, { recursive: true, force: true });
  return ms;
}

describe('stopping the server', () => {
  test('an idle keep-alive does not delay shutdown', async () => {
    const ms = await timeToStop('idle');
    assert.ok(ms !== null, 'did not exit within 15s');
    assert.ok(ms < 1500, `took ${ms}ms -- an idle connection should be hung up at once`);
  });

  test('a connection stuck mid-request cannot hold the process open', async () => {
    // Without the backstop this never returns, and the operator sees a
    // restart that quietly did nothing.
    const ms = await timeToStop('stuck');
    assert.ok(ms !== null, 'did not exit within 15s -- SIGTERM is being ignored');
    assert.ok(ms < 10_000, `took ${ms}ms, longer than the grace period allows`);
  });
});
