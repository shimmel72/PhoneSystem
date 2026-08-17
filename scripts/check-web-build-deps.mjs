#!/usr/bin/env node
/**
 * Refuses to start a build that cannot possibly work, and says why.
 *
 * On a production install the deploy guide prunes dev dependencies after the
 * build -- vite is one, so `npm run build` on a pruned tree fails with
 *
 *   sh: line 1: vite: command not found
 *   npm error code 127
 *
 * which describes a missing binary rather than a deliberate step. The
 * reasonable next move from that message is to install vite, globally or as a
 * dependency, and both are wrong: the tree is *meant* to be without it
 * between builds. The right answer is `npm ci`, build, prune again -- which is
 * what scripts/update.sh does, and what nobody remembers at the moment they
 * hit this.
 *
 * Runs as web's `prebuild`, so it costs one module resolution per build and
 * turns a confusing exit 127 into the command to run.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(APP, 'web', 'package.json'));

try {
  require.resolve('vite');
} catch {
  console.error(
    '\nvite is not installed, so the interface cannot be built.\n\n' +
      'This is expected on a production install: the deploy guide prunes dev\n' +
      'dependencies after building, and vite is one of them. It is not missing,\n' +
      'it was removed on purpose -- do not install it globally.\n\n' +
      'Install everything, build, then prune again:\n\n' +
      `  sudo -u <owner> npm --prefix ${APP} ci\n` +
      `  sudo -u <owner> npm --prefix ${APP} run build\n` +
      `  sudo -u <owner> npm --prefix ${APP} prune --omit=dev\n\n` +
      `or let the update script do all of it, including the restart and the\n` +
      `push to Asterisk:\n\n` +
      `  sudo ${path.join(APP, 'scripts', 'update.sh')}\n`,
  );
  process.exit(1);
}
