#!/usr/bin/env node
/**
 * Builds the front end, but only when it is actually out of date.
 *
 * Run automatically as npm's `prestart`, so `npm run start` serves a working
 * portal instead of the API on its own. That is the behaviour this project
 * wants: one process serves both halves, so a `start` that leaves the
 * interface unbuilt is simply broken.
 *
 * The usual npm convention keeps build and start apart, and it exists for a
 * reason worth respecting rather than ignoring: in a real deployment you build
 * once into an image and then start many times -- restarts, crashes, scaling
 * -- and rebuilding on each of those is wasted work. Worse, production installs
 * often prune devDependencies, so vite is not there to run and an
 * unconditional build would turn every boot into a crash.
 *
 * So this is conditional on both counts:
 *
 *   Up to date already -- does nothing, costs one directory walk. This is the
 *   case on every restart of a deployed instance.
 *
 *   Needed but impossible -- warns and exits 0 rather than failing. A missing
 *   build is not a reason to refuse to start: the API is still useful, and the
 *   server serves a page explaining what to run. Exiting non-zero here would
 *   take down a deployment whose dist was simply built elsewhere.
 *
 * SKIP_WEB_BUILD=1 turns it off entirely, for images that build separately.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const web = path.join(root, 'web');
const dist = path.join(web, 'dist');

/** Newest mtime under a path, ignoring the directories that never matter. */
function newestMtime(target, skip = new Set(['node_modules', 'dist', '.git'])) {
  let newest = 0;
  const walk = (p) => {
    let stat;
    try {
      stat = fs.statSync(p);
    } catch {
      return;
    }
    if (stat.isDirectory()) {
      if (skip.has(path.basename(p))) return;
      for (const entry of fs.readdirSync(p)) walk(path.join(p, entry));
      return;
    }
    if (stat.mtimeMs > newest) newest = stat.mtimeMs;
  };
  walk(target);
  return newest;
}

const say = (msg) => console.log(`[web] ${msg}`);

if (process.env.SKIP_WEB_BUILD === '1') {
  say('SKIP_WEB_BUILD=1 -- leaving the interface alone');
  process.exit(0);
}

// The inputs vite actually reads. tsconfig and the lockfile are deliberately
// not included: neither changes what is emitted without something in here
// changing too, and a lockfile touch on every install would rebuild for nothing.
const sources = [
  path.join(web, 'src'),
  path.join(web, 'index.html'),
  path.join(web, 'vite.config.ts'),
  path.join(web, 'package.json'),
];

const built = fs.existsSync(dist) ? newestMtime(dist, new Set()) : 0;
const source = Math.max(...sources.map((s) => newestMtime(s)));

if (built && built >= source) {
  process.exit(0); // up to date, and silent -- this is the common case
}

say(built ? 'the interface is older than its sources -- rebuilding' : 'the interface is not built yet -- building');

try {
  execFileSync('npm', ['run', 'build', '--workspace', '@phonesystem/web'], {
    cwd: root,
    stdio: 'inherit',
  });
} catch {
  // Most often: devDependencies were pruned, so vite is not installed. The
  // server copes -- it serves a page saying what to run -- and refusing to
  // start would be a worse answer than starting without the interface.
  console.warn(
    '[web] could not build the interface (is vite installed?). Starting the API anyway;\n' +
      '[web] the browser will show what to run. Set SKIP_WEB_BUILD=1 to stop trying.',
  );
}
