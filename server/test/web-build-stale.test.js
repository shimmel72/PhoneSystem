import { test, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { webBuildState, warnIfWebIsStale } from '../src/lib/web-build.js';

/**
 * Serving yesterday's interface from today's server.
 *
 * The failure with no symptom, and the reason this file exists at all: a
 * deployment is updated with `git pull` and a `systemctl restart`, everything
 * comes up clean, the API runs the new code -- and the browser is handed the
 * old bundle, because nothing rebuilt web/dist.
 *
 * Nothing on the machine says so. The service is active, the log is quiet,
 * /api/health is 200. The only visible sign is a person reporting that a fix
 * did not work, in code they are not running, which is the most expensive
 * report there is to answer.
 *
 * Two entirely reasonable decisions cause it together: the systemd unit runs
 * node directly rather than `npm start`, so the prestart hook that rebuilds
 * never fires, and it sets SKIP_WEB_BUILD=1 because the deploy prunes the
 * devDependency that would do the building.
 */

let dir;

/** A tree shaped like the repository, with mtimes we control. */
const build = ({ srcAt, distAt, dist = true }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webbuild-'));
  const web = path.join(root, 'web');
  fs.mkdirSync(path.join(web, 'src'), { recursive: true });
  fs.writeFileSync(path.join(web, 'src', 'App.tsx'), 'x');
  fs.writeFileSync(path.join(web, 'index.html'), '<html>');
  fs.writeFileSync(path.join(web, 'vite.config.ts'), '//');
  fs.writeFileSync(path.join(web, 'package.json'), '{}');
  for (const f of ['src/App.tsx', 'index.html', 'vite.config.ts', 'package.json']) {
    fs.utimesSync(path.join(web, f), new Date(srcAt), new Date(srcAt));
  }
  if (dist) {
    fs.mkdirSync(path.join(web, 'dist', 'assets'), { recursive: true });
    fs.writeFileSync(path.join(web, 'dist', 'index.html'), '<html>');
    fs.writeFileSync(path.join(web, 'dist', 'assets', 'index-abc123.js'), 'x');
    // The asset after index.html, deliberately: vite emits hashed names, so
    // index.html is routinely older than the chunk it points at. Reading only
    // index.html would call a fresh build stale.
    fs.utimesSync(path.join(web, 'dist', 'index.html'), new Date(distAt - 5000), new Date(distAt - 5000));
    fs.utimesSync(path.join(web, 'dist', 'assets', 'index-abc123.js'), new Date(distAt), new Date(distAt));
  }
  return root;
};

describe('is the interface older than the code', () => {
  beforeEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  after(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a build made after the last edit is not stale', () => {
    dir = build({ srcAt: 1_000_000_000_000, distAt: 1_000_000_060_000 });
    const state = webBuildState(dir);
    assert.equal(state.present, true);
    assert.equal(state.stale, false);
  });

  test('a source edit after the build is', () => {
    // Exactly what a pull does: git sets mtimes to checkout time, so every
    // file it touched is newer than the bundle built before it.
    dir = build({ srcAt: 1_000_000_060_000, distAt: 1_000_000_000_000 });
    const state = webBuildState(dir);
    assert.equal(state.stale, true);
    assert.ok(state.built_at < state.source_at);
  });

  test('the whole of dist is read, not just its index.html', () => {
    // The build fixture writes index.html five seconds *before* the hashed
    // asset, which is what vite does. Reading index.html alone would make this
    // fresh build look stale by five seconds.
    dir = build({ srcAt: 1_000_000_000_000, distAt: 1_000_000_002_000 });
    assert.equal(webBuildState(dir).stale, false);
  });

  test('no build at all is reported as absent rather than stale', () => {
    // A different problem with a different fix, and the server already has a
    // page for it. Calling it stale would send somebody to rebuild something
    // that was never built.
    dir = build({ srcAt: 1_000_000_000_000, distAt: 0, dist: false });
    const state = webBuildState(dir);
    assert.equal(state.present, false);
    assert.equal(state.stale, false);
  });

  test('a bundle shipped without its sources is not accused of being old', () => {
    // A container built elsewhere has dist and no web/src. Source mtime is 0,
    // and 0 is not "very old" -- it is "nothing to compare against". Getting
    // this wrong would print the warning on every boot of every image, which
    // is how a warning becomes something people filter out.
    dir = build({ srcAt: 1_000_000_000_000, distAt: 1_000_000_060_000 });
    fs.rmSync(path.join(dir, 'web', 'src'), { recursive: true, force: true });
    fs.rmSync(path.join(dir, 'web', 'index.html'), { force: true });
    fs.rmSync(path.join(dir, 'web', 'vite.config.ts'), { force: true });
    fs.rmSync(path.join(dir, 'web', 'package.json'), { force: true });
    const state = webBuildState(dir);
    assert.equal(state.present, true);
    assert.equal(state.stale, false);
    // And says why, rather than reporting a date it does not have. "Nothing to
    // compare against" is a different answer from "the source is very old",
    // and the arithmetic happens to give the right result for both -- so this
    // pins the meaning rather than the outcome.
    assert.equal(state.source_at, null);
    assert.ok(state.built_at);
  });

  test('the warning names the fix, and only appears when it applies', () => {
    const said = [];
    const original = console.warn;
    console.warn = (...a) => said.push(a.join(' '));
    try {
      assert.equal(warnIfWebIsStale({ present: true, stale: false }), false);
      assert.equal(said.length, 0, 'a fresh build was warned about');

      const fired = warnIfWebIsStale({
        present: true, stale: true,
        built_at: '2026-01-01T00:00:00.000Z', source_at: '2026-02-01T00:00:00.000Z',
      });
      assert.equal(fired, true);
      // The command, not just the complaint. Somebody reading this at 4pm
      // needs the next thing to type.
      assert.match(said.join('\n'), /npm run build/);
      assert.match(said.join('\n'), /update\.sh/);
    } finally {
      console.warn = original;
    }
  });
});
