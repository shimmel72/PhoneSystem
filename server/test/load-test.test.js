import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { demoPortal, ADMIN } from './helpers/demo.js';

/**
 * scripts/load-test.mjs against a demo portal: it signs in, reads, and
 * reports; it will not run against another machine without being told the
 * server is yours; and the password never goes on the command line.
 */

const SCRIPT = path.join(import.meta.dirname, '..', '..', 'scripts', 'load-test.mjs');
let portal;
before(async () => {
  portal = await demoPortal({ prefix: 'load-test-' });
});
after(() => portal?.stop());

const run = (args, env = {}) =>
  promisify(execFile)(process.execPath, [SCRIPT, ...args], { env: { ...process.env, ...env }, timeout: 30_000 }).then(
    (r) => ({ code: 0, ...r }),
    (e) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }),
  );

test('reports requests, answer times and failures', async () => {
  const origin = portal.base.replace(/\/api$/, '');
  const r = await run(['--url', origin, '--email', ADMIN, '--seconds', '1', '--concurrency', '3', '--paths', '/api/extensions,/api/auth/me'], {
    LOAD_TEST_PASSWORD: 'demo1234',
  });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /Requests:\s+\d+/);
  assert.match(r.stdout, /Answered OK:\s+[1-9]/);
  assert.match(r.stdout, /Failed:\s+0/);
  assert.ok(!r.stdout.includes('demo1234'));
});

test('refuses a server that is not this machine unless told it is yours', async () => {
  const r = await run(['--url', 'https://portal.example.com', '--email', ADMIN, '--seconds', '1'], { LOAD_TEST_PASSWORD: 'x' });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--i-own-this-server/);
});

test('a wrong password stops it before any load', async () => {
  const origin = portal.base.replace(/\/api$/, '');
  const r = await run(['--url', origin, '--email', ADMIN, '--seconds', '1'], { LOAD_TEST_PASSWORD: 'not-the-password' });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Could not sign in/);
});
