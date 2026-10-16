import fs from 'node:fs';
import path from 'node:path';

/**
 * Refuses to run a diagnostic against a database that is not there.
 *
 * better-sqlite3 creates the file it is asked for, and server/src/db/index.js
 * makes the directory on the way. So a script that could not work out where
 * the real database is does not fail -- it makes an empty one and answers from
 * it. `--check` then reports no trunks, the rate deck reports no rates, and
 * every answer is confident and wrong, about a file nothing else will ever
 * read.
 *
 * The usual way to get there is permissions. server/.env holds credentials and
 * is not world-readable, so running one of these as yourself rather than as
 * the service account silently skips it -- DB_PATH never gets set, the
 * fallback under the checkout is used, and on a deployment where the checkout
 * is not writable you get EACCES from mkdir. That crash is the lucky outcome.
 * Where the checkout *is* writable, it succeeds.
 *
 * Called before importing the db module, so nothing has been created yet.
 */
export function requireDatabase({ serverDir, envFile, what = 'This' }) {
  const configured = process.env.DB_PATH;
  const resolved = configured
    ? path.resolve(serverDir, configured)
    : path.join(serverDir, 'data', 'phonesystem.db');

  if (fs.existsSync(resolved)) return resolved;

  // The command the reader should actually run, with the arguments they just
  // ran with still on it. Telling somebody to re-run "this script" leaves them
  // to reconstruct both the path and their own flags, and `npm run x -- --flag`
  // does not survive sudo intact anyway -- sudo replaces PATH, so the reliable
  // form is node called by absolute path, which is what this prints.
  const invocation = [process.argv[1], ...process.argv.slice(2)]
    .map((arg) => (/[^\w./=-]/.test(arg) ? JSON.stringify(arg) : arg))
    .join(' ');

  const lines = ['', `  ${what} needs the portal's database and there is none at:`, `    ${resolved}`, ''];

  if (!configured) {
    // Distinguish "the file does not say" from "we could not read the file",
    // because the fix is different and the second is the common one.
    const readable = (() => {
      try {
        fs.accessSync(envFile, fs.constants.R_OK);
        return true;
      } catch {
        return false;
      }
    })();

    if (!fs.existsSync(envFile)) {
      lines.push(`  There is no ${envFile}, so DB_PATH is unset and this fell back to the`,
        '  path above. Point it at the real database:', '',
        `    DB_PATH=/opt/phonesystem/data/phonesystem.db node ${invocation}`, '');
    } else if (!readable) {
      lines.push(`  ${envFile} exists and could not be read, so DB_PATH never loaded.`,
        '  It holds credentials, so it is not world-readable -- run this as the',
        '  account the service runs as, or with sudo:', '',
        `    sudo node ${invocation}`, '');
    } else {
      lines.push(`  ${envFile} does not set DB_PATH, so this fell back to the path above.`,
        '  If the service gets it from somewhere else -- a systemd Environment= or',
        '  EnvironmentFile= line -- pass the same value here:', '',
        `    DB_PATH=/opt/phonesystem/data/phonesystem.db node ${invocation}`, '');
    }
  } else {
    lines.push('  DB_PATH is set and names a file that does not exist. Check it is the',
      '  path the service actually opens:', '',
      '    systemctl show phonesystem -p Environment', '');
  }

  lines.push('  Nothing was created. A script that makes an empty database answers every',
    '  question confidently and wrongly.', '');
  console.error(lines.join('\n'));
  process.exit(1);
}

/**
 * Refuses to run against a database older than the feature being asked about.
 *
 * migrate() runs when the server boots, so a database is only as current as
 * the last restart. A script pulled down with `git pull` and run before the
 * service has been restarted is reading yesterday's schema, and what the
 * reader gets is `SqliteError: no such column: tax_state` with a stack trace
 * through better-sqlite3 -- which says nothing about restarting anything.
 *
 * Deliberately does not call migrate() to fix it. migrate() also drops columns
 * the previous version still selects, so running it from a CLI while the old
 * server is still up would take the portal down until somebody restarted it.
 * The restart is the fix; this only has to name it.
 *
 * @param {object}   db     the opened database
 * @param {string[][]} needs [table, column] pairs the caller is about to read
 * @param {string}   what   what the caller was trying to do
 * @param {string}   [expected] the file the configuration names (what
 *                   requireDatabase returned), when the caller has it
 */
export function requireMigrated({ db, needs, what = 'This', expected }) {
  // Opened the wrong file altogether? That is what a static import of any
  // module that reaches db/index.js does when it sits ahead of env.js in an
  // entry point: DB_PATH is read before .env is, the fallback under the
  // checkout is opened -- and created, empty -- and every column is then
  // "missing". Said as what it is, because the schema message below would
  // send the reader to restart a portal that never opens this file.
  if (expected && path.resolve(db.name) !== path.resolve(expected)) {
    console.error(
      [
        '',
        `  ${what} opened a different database from the one the configuration names:`,
        `    opened:     ${db.name}`,
        `    configured: ${expected}`,
        '',
        '  A module that opens the database was loaded before server/.env was read,',
        '  so DB_PATH was still unset. That is a bug in this script: env.js has to',
        '  be the first import in an entry point. Nothing was changed, but the file',
        '  it opened may be a stray, empty database this created; it is safe to',
        '  remove once nothing else is using it.',
        '',
      ].join('\n'),
    );
    process.exit(1);
  }

  const missing = needs.filter(([table, column]) => {
    const cols = db.prepare(`SELECT count(*) AS n FROM pragma_table_info(?) WHERE name = ?`);
    return cols.get(table, column).n === 0;
  });
  if (!missing.length) return;

  // Named, because "restart the portal" is the wrong fix when the portal is
  // already running current code against a *different* file: a second
  // checkout with its own server/.env, or a unit whose Environment= names
  // another path. The portal migrates the database it opens, and this read
  // one it has never opened -- which the reader can only tell by comparing
  // the path here with what the service has open.
  console.error(
    [
      '',
      `  ${what} needs schema this database does not have yet:`,
      ...missing.map(([table, column]) => `    ${table}.${column}`),
      '',
      `  Database: ${db.name}`,
      '',
      '  The columns are added when the portal boots, so either this is a copy of',
      '  the code that is newer than the last restart -- restart it and run this',
      '  again:',
      '',
      '    sudo systemctl restart phonesystem',
      '',
      '  -- or the portal is running current code against a different file. The',
      '  portal migrates the database it opens, so compare the path above with',
      '  the one the service has open:',
      '',
      '    sudo ls -l /proc/$(systemctl show phonesystem -p MainPID --value)/fd | grep -oE "/[^ ]*\\.db"',
      '    systemctl cat phonesystem | grep -E "^(WorkingDirectory|Environment|EnvironmentFile)="',
      '',
      '  If they differ, run this from the checkout the service runs, with its',
      '  server/.env -- and check the sync unit (systemctl cat phonesystem-sync)',
      '  runs from that checkout too, or the switch is rendered from the wrong data.',
      '',
      '  Nothing was changed.',
      '',
    ].join('\n'),
  );
  process.exit(1);
}
