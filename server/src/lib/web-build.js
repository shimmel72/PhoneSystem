import fs from 'node:fs';
import path from 'node:path';

/**
 * Is the interface being served older than the code it was built from?
 *
 * This exists because of a failure with no symptom. A deployment is updated
 * with `git pull` and a `systemctl restart`; the service comes up clean, the
 * API serves the new code, migrations run, the log says nothing -- and the
 * browser gets the *old* interface, because `web/dist` was never rebuilt.
 *
 * Two things conspire, and each is reasonable alone:
 *
 *   The systemd unit runs `node server/src/index.js` directly rather than
 *   `npm start`, so the prestart hook that would rebuild
 *   (scripts/build-web-if-needed.mjs) never runs at all.
 *
 *   It also sets `SKIP_WEB_BUILD=1`, because the deploy prunes
 *   devDependencies and vite is one of them -- so even if the hook did run it
 *   could not build.
 *
 * `scripts/update.sh` does it properly. Anybody who pulls by hand does not,
 * and gets a portal that behaves like the version they just replaced. The
 * symptom is somebody reporting a bug that was fixed, in code they are not
 * running, which is the most expensive kind of report to answer.
 *
 * So this does not try to fix it -- it cannot, vite is not there -- it says
 * so. Comparing mtimes is enough: git sets them to checkout time, so a pull
 * that changed anything under web/src leaves every one of those files newer
 * than the bundle built before it.
 */

/** Newest mtime under a path, skipping what never affects the build. */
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

/**
 * What the server is actually serving, and whether it matches the source.
 *
 * The same inputs vite reads, and the same ones the prestart hook compares --
 * deliberately, because two different answers to "is this stale" is worse than
 * one. `built` is the whole of dist rather than index.html: vite emits hashed
 * asset names, so index.html can be older than the chunk it points at.
 */
export function webBuildState(root = path.join(import.meta.dirname, '..', '..', '..')) {
  const web = path.join(root, 'web');
  const dist = path.join(web, 'dist');

  if (!fs.existsSync(dist)) return { present: false, stale: false };

  const built = newestMtime(dist, new Set());
  const source = Math.max(
    newestMtime(path.join(web, 'src')),
    newestMtime(path.join(web, 'index.html')),
    newestMtime(path.join(web, 'vite.config.ts')),
    newestMtime(path.join(web, 'package.json')),
  );

  return {
    present: true,
    // Only when there is something to compare against. A deployment that ships
    // dist without the sources -- a container built elsewhere -- has a source
    // mtime of 0 and must not be told its interface is out of date.
    stale: source > 0 && built > 0 && source > built,
    built_at: built ? new Date(built).toISOString() : null,
    source_at: source ? new Date(source).toISOString() : null,
  };
}

/**
 * Says it once, at boot, in the words that name the fix.
 *
 * Loud on purpose. This is the one condition where every other signal a person
 * has -- the service is up, the log is clean, the API answers -- points the
 * wrong way.
 */
export function warnIfWebIsStale(state = webBuildState()) {
  if (!state.present || !state.stale) return false;
  console.warn(
    '[web] ***** the interface in web/dist is OLDER than web/src *****\n' +
      `[web] built ${state.built_at}, source last changed ${state.source_at}\n` +
      '[web] The API is running the new code and the browser is being served the old\n' +
      '[web] interface. Nothing else will say so. Rebuild and restart:\n' +
      '[web]\n' +
      '[web]     npm install && npm run build && systemctl restart phonesystem\n' +
      '[web]\n' +
      '[web] or use scripts/update.sh, which does the whole update in the right order.',
  );
  return true;
}
