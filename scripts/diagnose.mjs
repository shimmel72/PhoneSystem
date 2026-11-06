#!/usr/bin/env node
/**
 * What this deployment is actually running, and where.
 *
 * Written after an afternoon of guessing. A change that had been on main for
 * hours was not on the server, because every `git pull` was failing on
 * ownership and printing an error nobody connected to the symptom -- the
 * symptom being a migration that "never fired", from code that was not there
 * to fire. Each round of that costs a message in each direction, and every
 * question it answers is one a program can answer for itself.
 *
 * So: the commit on disk, whether the working tree matches it, which database
 * file gets opened and by whom, what is in it, and whether the process
 * currently serving traffic agrees with any of that. Read-only throughout --
 * it opens the database, counts rows and changes nothing.
 *
 *   node scripts/diagnose.mjs
 *   node scripts/diagnose.mjs --url http://localhost:4000
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.join(import.meta.dirname, '..');
const args = process.argv.slice(2);
const urlAt = args.indexOf('--url');
const URL_BASE = urlAt >= 0 ? args[urlAt + 1] : null;

const ok = (s) => `  ok    ${s}`;
const warn = (s) => `  WARN  ${s}`;
const bad = (s) => `  FAIL  ${s}`;
const out = [];
const say = (...l) => out.push(...l);

const sh = (cmd, cmdArgs) => {
  try {
    return execFileSync(cmd, cmdArgs, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    // The message matters as much as the failure: "dubious ownership" is a
    // different problem from "not a git repository", and both look like
    // "git did not work" if the error is thrown away.
    return { error: (err.stderr?.toString() || err.message).trim().split('\n')[0] };
  }
};

say('', 'Skyway deployment check', `  ${ROOT}`, '');

// ---------------------------------------------------------------- the code --
say('Code');
const head = sh('git', ['log', '--oneline', '-1']);
if (head.error) {
  say(bad(`git: ${head.error}`));
  if (/dubious ownership/i.test(head.error)) {
    const owner = (() => {
      try {
        const { uid } = fs.statSync(ROOT);
        return `uid ${uid}`;
      } catch {
        return 'unknown';
      }
    })();
    say(
      '        This directory is owned by another account, so git refuses to',
      `        run here as you. It is ${owner}; you are uid ${process.getuid?.() ?? '?'}.`,
      '        Every `git pull` you have run has failed this way, which means',
      '        the code below is whatever was last successfully checked out.',
      '        Run git as the owner:  sudo -u phonesystem -H git pull',
    );
  }
} else {
  say(ok(`HEAD ${head}`));
  const dirty = sh('git', ['status', '--porcelain']);
  if (!dirty.error && dirty) say(warn(`${dirty.split('\n').length} file(s) modified locally`));
}

// Whether specific changes are present, checked by content rather than by
// commit -- a checkout can be at the right commit with a stale build, and a
// grep answers the question the version number only implies.
const markers = [
  ['agreement seeding', 'server/src/db/index.js', 'agreementSeed'],
  ['optional foreign keys', 'server/src/lib/http.js', 'optionalId'],
  ['config sync', 'scripts/sync-asterisk.mjs', null],
  ['production db init', 'scripts/init-db.mjs', null],
  ['field-level errors', 'web/src/lib/errors.ts', 'problemsIn'],
  ['buying numbers', 'server/src/services/number-provider.js', null],
  ['per-account connection', 'server/src/routes/tenants.js', 'assertConnectionFree'],
];
for (const [label, file, needle] of markers) {
  const full = path.join(ROOT, file);
  if (!fs.existsSync(full)) say(bad(`${label}: ${file} is missing -- this checkout predates it`));
  else if (needle && !fs.readFileSync(full, 'utf8').includes(needle)) {
    say(bad(`${label}: ${file} is present but has no ${needle} -- older version`));
  } else say(ok(label));
}

// ------------------------------------------------------------ the database --
say('', 'Database');
process.chdir(path.join(ROOT, 'server'));
await import('dotenv/config');

const configured = process.env.DB_PATH;
if (!configured) {
  say(warn('DB_PATH is unset in server/.env; falling back to server/data/phonesystem.db'));
} else if (!path.isAbsolute(configured)) {
  say(
    bad(`DB_PATH is relative (${configured})`),
    '        It resolves against the working directory, which differs between',
    '        your shell and systemd -- so the service and your commands can',
    '        open two different files and each look correct. Make it absolute.',
  );
} else say(ok(`DB_PATH ${configured}`));

// Resolved the same way the server resolves it, but checked before opening:
// better-sqlite3 creates a database that is not there, and a check that
// silently makes an empty one is worse than no check -- the next start reads
// the new file, finds nothing, and the real database looks like it lost
// everything.
const resolved = configured
  ? path.resolve(configured)
  : path.join(ROOT, 'server', 'data', 'phonesystem.db');

if (!fs.existsSync(resolved)) {
  say(
    bad(`no database at ${resolved}`),
    '        Nothing has created it yet, or DB_PATH points somewhere else than',
    '        the file you meant. Create it with:  npm run init-db',
  );
} else {
  const stat = fs.statSync(resolved);
  say(ok(`found ${resolved} (${(stat.size / 1024).toFixed(0)} KB, modified ${stat.mtime.toISOString()})`));

  // Everything below is best-effort. A diagnostic that throws is useless in
  // exactly the situation it exists for, so each query answers "cannot tell"
  // rather than ending the run.
  try {
    const { db } = await import('../server/src/db/index.js');
    const count = (sql) => {
      try {
        return db.prepare(sql).get().n;
      } catch {
        return null;
      }
    };
    const tables = count("SELECT count(*) AS n FROM sqlite_master WHERE type='table'");
    if (!tables) {
      say(bad('the file has no tables -- it is not a Skyway database, or it was just created empty'));
    } else {
      const users = count('SELECT count(*) AS n FROM users');
      say(ok(`${tables} tables, ${users} user(s), ${count('SELECT count(*) AS n FROM resellers')} reseller(s)`));

      let plans = [];
      try {
        plans = db.prepare('SELECT name, model, rate FROM reseller_plans ORDER BY id').all();
      } catch {
        say(bad('there is no reseller_plans table -- this database predates reseller agreements'));
      }
      if (plans.length) {
        say(ok(`${plans.length} agreement(s): ${plans.map((p) => `${p.name} (${p.model})`).join(', ')}`));
      } else {
        say(
          bad('no reseller agreements -- the reseller form will have an empty dropdown'),
          '        They are seeded by migrate(), which runs at boot. If the code',
          '        check above passed, restart the service; if it failed, the seed',
          '        is not in this checkout yet.',
        );
      }
      if (users === 0) say(warn('no users -- run scripts/create-admin.mjs before trying to sign in'));
    }
  } catch (err) {
    say(bad(`could not read the database: ${err.message}`));
  }
}

// ------------------------------------------------------------ the service ---
if (URL_BASE) {
  say('', 'Running service');
  try {
    const res = await fetch(`${URL_BASE.replace(/\/$/, '')}/api/health`, { signal: AbortSignal.timeout(5000) });
    const h = await res.json();
    if (!h.providers) {
      // Asked from outside: health says only that the portal is up, and the
      // rest answers from the server itself or a private network.
      say(ok(`up ${Math.round((h.uptime_seconds ?? 0) / 60)} min`), 'run this on the server (URL http://localhost:4000) for the configuration checks');
      throw Object.assign(new Error('limited'), { quiet: true });
    }
    say(
      ok(`up ${Math.round(h.uptime_seconds / 60)} min, driver ${h.asterisk_driver}, demo ${h.demo_mode}`),
      h.config?.unsafe ? bad(`${h.config.unsafe} unsafe configuration problem(s)`) : ok('no unsafe configuration'),
    );
    // The one comparison that catches a service and a shell working on
    // different files while both look healthy.
    const serving = path.basename(h.database || '');
    const local = path.basename(process.env.DB_PATH || '');
    if (serving && local && serving !== local) {
      say(bad(`the service is serving ${serving} but this shell reads ${local} -- two different databases`));
    } else if (serving) say(ok(`serving ${serving}`));
    // Is the process older than the code it is supposed to be running?
    //
    // This is the failure that keeps costing a round trip. `git pull` and
    // `npm run build` change the disk; the running process keeps whatever it
    // loaded at start. The symptom is a screen that has a new button and an
    // API that answers "Endpoint not found" for it -- the build landed, the
    // restart did not. No credentials needed to spot it: the newest source
    // file simply has to be older than the process.
    const startedAt = Date.now() - h.uptime_seconds * 1000;
    let newest = 0;
    let newestFile = '';
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(js|mjs|json)$/.test(entry.name)) {
          const { mtimeMs } = fs.statSync(full);
          if (mtimeMs > newest) ((newest = mtimeMs), (newestFile = path.relative(ROOT, full)));
        }
      }
    };
    try {
      walk(path.join(ROOT, 'server', 'src'));
    } catch {
      /* not fatal */
    }

    if (newest && newest > startedAt) {
      const behind = Math.round((newest - startedAt) / 60000);
      say(
        bad(`the running process is older than the code on disk`),
        `        ${newestFile} changed ${behind} minute(s) after this process started.`,
        '        It is serving what it loaded at boot, so a route added since',
        '        then answers "Endpoint not found". Restart it.',
      );
    } else if (h.uptime_seconds < 120) say(ok('recently restarted'));
    else say(ok(`running for ${Math.round(h.uptime_seconds / 3600)}h, and current with the code on disk`));
  } catch (err) {
    if (!err.quiet) say(warn(`no answer from ${URL_BASE}: ${err.message}`));
  }
} else {
  say('', 'Running service', '  (pass --url http://localhost:4000 to check it too)');
}

say('');
console.log(out.join('\n'));
