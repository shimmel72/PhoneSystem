import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * The two answers a browser needs before it draws anything, and the headers
 * on the file it draws with.
 *
 * The interface gates itself on /api/health -- nothing below the shell is
 * mounted until that answers -- so the endpoint has to answer with no session
 * and no work. And the shell itself must never be served from a cache: a
 * proxy holding yesterday's index.html runs yesterday's bundle against
 * today's API, which shows up as a tile saying 404 and nothing saying why.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;

describe('serving the interface', () => {
  before(async () => {
    // What is tested here is the server handing out the built interface, so
    // it has to have been built. Said here, in words, because the alternative
    // is a 503 two tests down that reads like a broken server.
    assert.ok(
      fs.existsSync(path.join(ROOT, '..', 'web', 'dist', 'index.html')),
      'The interface is not built, so there is nothing to serve. Run `npm run build` in the repository root first '
        + '(not in server/, which has no build of its own). CI does, before `npm test`.',
    );
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-'));
    const dbPath = path.join(dir, 'test.db');
    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', "const { migrate } = await import('./src/db/index.js'); migrate();"],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );
    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        MFA_REQUIRED: 'false',
      },
    });
    // `base` ends in /api; the shell lives above it.
    BASE = proc.origin;
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('health answers without a session, and says the process is up', async () => {
    const res = await fetch(`${BASE}/api/health`, { headers: { accept: 'application/json' } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.service, 'phonesystem-api');
  });

  test('the shell is served for any non-API path, and never from a cache', async () => {
    for (const p of ['/', '/routing', '/some/deep/route']) {
      const res = await fetch(`${BASE}${p}`);
      assert.equal(res.status, 200, p);
      assert.match(res.headers.get('content-type') ?? '', /text\/html/, p);
      // The one file that decides which bundle runs. A cached copy is an old
      // interface against a new API, with nothing on screen saying so.
      assert.match(res.headers.get('cache-control') ?? '', /no-cache/, `${p} should not be cacheable`);
      assert.match(await res.text(), /<div id="root">/, p);
    }
  });

  test('the bundles the shell names are kept for a year, because their names are their content', async () => {
    const shell = await (await fetch(`${BASE}/`)).text();
    const src = /<script[^>]+src="(\/assets\/[^"]+\.js)"/.exec(shell)?.[1];
    assert.ok(src, 'the shell should reference a hashed bundle');
    const res = await fetch(`${BASE}${src}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control') ?? '', /immutable/);
    assert.match(res.headers.get('cache-control') ?? '', /max-age=31536000/);
  });

  test('an unknown API path is an API answer, not the shell', async () => {
    // The catch-all must never swallow /api: a route that moved would then
    // return HTML with a 200 to a fetch expecting JSON, which parses as an
    // empty list rather than as a mistake.
    const res = await fetch(`${BASE}/api/definitely-not-a-route`);
    assert.notEqual(res.status, 200);
    assert.doesNotMatch(res.headers.get('content-type') ?? '', /text\/html/);
  });
});
