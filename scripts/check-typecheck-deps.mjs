#!/usr/bin/env node
/**
 * Refuses to start a type check that cannot possibly work, and says why.
 *
 * TypeScript and the React type definitions are development dependencies of
 * the web app. scripts/update.sh installs everything, builds the interface,
 * then prunes development dependencies, so on a production install
 * `npm run typecheck` fails with
 *
 *   sh: line 1: tsc: command not found
 *
 * which reads as something broken. Nothing is: the portal never runs tsc, it
 * serves the interface that was built before the prune. The check is for
 * development. This runs as the root package's `pretypecheck`, the same way
 * check-web-build-deps.mjs guards the build, and turns the exit 127 into what
 * to run instead.
 *
 * Takes the app directory as an optional argument, for the test.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(APP, 'web', 'package.json'));

const missing = ['typescript', '@types/react', '@types/react-dom'].filter((name) => {
  try {
    require.resolve(`${name}/package.json`);
    return false;
  } catch {
    return true;
  }
});

if (missing.length) {
  const owner = `$(stat -c %U ${APP})`;
  console.error(
    `\nThe type check needs ${missing.join(', ')}, which ${missing.length === 1 ? 'is' : 'are'} not installed here.\n\n` +
      'This is expected on a production install: the update script removes\n' +
      'development dependencies after it builds the interface. The portal does\n' +
      'not need them to run, and nothing is broken. Do not install TypeScript\n' +
      'globally.\n\n' +
      'The type check is meant for development, where it runs after every change.\n' +
      'To run it on this server anyway, install everything, check, then prune:\n\n' +
      `  sudo -u ${owner} npm --prefix ${APP} ci\n` +
      `  sudo -u ${owner} npm --prefix ${APP} run typecheck\n` +
      `  sudo -u ${owner} npm --prefix ${APP} prune --omit=dev\n`,
  );
  process.exit(1);
}
