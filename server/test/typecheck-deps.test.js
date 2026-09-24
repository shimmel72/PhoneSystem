import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * `npm run typecheck` on a production install.
 *
 * The update script prunes development dependencies after building, so tsc is
 * not there, and the bare failure was "sh: line 1: tsc: command not found".
 * The pretypecheck guard says instead that this is expected, that the portal
 * does not need it, and what to run.
 */

const REPO = path.join(import.meta.dirname, '..', '..');
const SCRIPT = path.join(REPO, 'scripts', 'check-typecheck-deps.mjs');
const check = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

describe('the type check on a pruned install', () => {
  test('is wired as the pre-script, so it runs before tsc does', () => {
    const scripts = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).scripts;
    assert.equal(scripts.pretypecheck, 'node scripts/check-typecheck-deps.mjs');
    assert.match(scripts.typecheck, /^tsc -p web --noEmit$/);
  });

  test('stays out of the way where the development dependencies are installed', () => {
    const r = check();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
  });

  test('explains a pruned tree and gives the commands, run as the owner', () => {
    // A stand-in for the production tree after `npm prune --omit=dev`: the
    // web package is there and none of its development dependencies are.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pruned-'));
    try {
      fs.mkdirSync(path.join(dir, 'web'));
      fs.writeFileSync(path.join(dir, 'web', 'package.json'), '{"name":"@phonesystem/web"}');
      const r = check(dir);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /typescript, @types\/react, @types\/react-dom/);
      assert.match(r.stderr, /expected on a production install/);
      assert.match(r.stderr, /does\s+not need them to run/);
      // Install, check, prune: as the owner, so the tree does not end up
      // owned by root and break the next update.
      const lines = r.stderr.split('\n').filter((l) => l.trim().startsWith('sudo -u'));
      assert.deepEqual(
        lines.map((l) => l.trim().replace(/^sudo -u \$\(stat -c %U [^)]+\) /, '')),
        [`npm --prefix ${dir} ci`, `npm --prefix ${dir} run typecheck`, `npm --prefix ${dir} prune --omit=dev`],
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
