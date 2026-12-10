#!/usr/bin/env node
/**
 * What scripts/update.sh needs from server/.env and the database before it
 * changes anything, so that an update can be undone.
 *
 *   node scripts/release.mjs where              where the database, its copies, the releases log and the health check are
 *   node scripts/release.mjs snapshot <commit>  a copy of the database, taken before an update from <commit>
 *   node scripts/release.mjs check <copy>       whether one of those copies can be put back
 *
 * An update used to pull, build and restart with no copy of the database
 * first and no record of where it had come from, so there was nothing to go
 * back to when one went wrong. update.sh now takes a copy before it pulls,
 * writes down the commit before and after in a releases log beside the data,
 * and `update.sh --rollback` goes back to the commit before the last update
 * -- with `--with-database`, to this copy as well. docs/deploy-centos10.md,
 * "10. Upgrades", is the owner's side of it.
 *
 * Only what needs server/.env or SQLite is here. update.sh writes and reads
 * the releases log itself, because a rollback can put the checkout back to a
 * commit from before this file existed and still has to finish.
 *
 * Every copy it takes is checked by SQLite before it is kept, five are kept,
 * and none is taken that would leave the disk below the floor the nightly
 * backup keeps to: a full disk has taken this server down before.
 *
 * update.sh treats every refusal here as a reason to go on without a copy,
 * never as a reason to stop the update.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { loadEnv } from './lib/load-env.mjs';
import {
  backupSettings, bytesText, countsOf, countsText, fits, integrity, parseStamp, snapshotDatabase, spaceAt, stampOf,
} from './lib/backup.mjs';
import { watchdogSettings } from './lib/watchdog.mjs';

const APP = path.join(import.meta.dirname, '..');
const SERVER = path.join(APP, 'server');
// Overridable, as in backup.mjs, so that this can be run against a scratch
// directory and not only ever for the first time on the live server.
const ENV_FILE = process.env.PHONESYSTEM_ENV_FILE || path.join(SERVER, '.env');

/** How many copies are kept. Each is the size of the database. */
export const KEEP = 5;
/** A copy's name: when it was taken, and the commit the checkout was at. */
const COPY = /^phonesystem-\d{8}T\d{6}Z-([0-9a-f]{4,64}|unknown)\.db$/;

// What update.sh reads back goes to stdout; everything said to the owner,
// to stderr, which update.sh prints as it is.
const tell = (line = '') => console.error(line);
const SKIP = 3;

const [command, ...args] = process.argv.slice(2);

function usage() {
  tell('Usage:');
  tell('  node scripts/release.mjs where');
  tell('  node scripts/release.mjs snapshot <commit>');
  tell('  node scripts/release.mjs check <copy>');
  tell('scripts/update.sh runs these; you do not need to.');
  process.exit(2);
}

let settings;
try {
  loadEnv(ENV_FILE);
  settings = backupSettings({ env: process.env, serverDir: SERVER });
} catch (err) {
  tell(`Cannot read ${ENV_FILE} (${err.code || err.message}), which says where the database is. Run the update with sudo.`);
  process.exit(SKIP);
}
const DATA = path.dirname(settings.dbPath);
const COPIES = path.join(DATA, 'pre-update');
const LOG = path.join(DATA, 'releases.log');

/** SQLite, from the server's own dependencies, or why not. */
function sqlite() {
  try {
    return createRequire(path.join(SERVER, 'package.json'))('better-sqlite3');
  } catch {
    tell(`The app's dependencies are not installed under ${APP}, so the database cannot be opened.`);
    process.exit(SKIP);
  }
}

/** The directory the copies are in, made if it is not there; null, having said why, if it cannot be used. */
function copiesDir() {
  try {
    const st = fs.lstatSync(COPIES);
    // Somebody else's link or file in its place is not followed or replaced.
    if (!st.isDirectory()) {
      tell(`${COPIES} is there and is not a directory, so no copy can be kept in it. Move it away.`);
      return null;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    fs.mkdirSync(COPIES, { mode: 0o700 });
  }
  // The database, whole: root's to read and nobody else's.
  fs.chmodSync(COPIES, 0o700);
  return COPIES;
}

/**
 * The copy the last update that moved the code took: the one `update.sh
 * --rollback --with-database` would put back now. Kept however many copies
 * come after it -- an update run again and again with nothing new takes a
 * copy every time, and would otherwise push out the only one that matters.
 * The releases log is update.sh's; it is only read here.
 */
function copyInUse() {
  let text = '';
  try {
    text = fs.readFileSync(LOG, 'utf8');
  } catch {
    return null;
  }
  let found = null;
  for (const line of text.split('\n')) {
    const [, kind, from, to, copy] = line.split('\t');
    if (kind === 'update' && from !== to) found = COPY.test(copy ?? '') ? copy : null;
    else if (kind === 'rollback') found = null;
  }
  return found;
}

/** The copies there are, newest first. */
function listCopies() {
  let names = [];
  try {
    names = fs.readdirSync(COPIES);
  } catch {}
  return names.filter((n) => COPY.test(n)).sort().reverse();
}

// ------------------------------------------------------------------- where ---

function where() {
  // One line each, `name=value`. update.sh checks each is a plain path
  // before it uses one.
  const lines = {
    db: settings.dbPath,
    data: DATA,
    snapshots: COPIES,
    log: LOG,
    // Asked the way the watchdog asks it, from PORT in server/.env.
    health: watchdogSettings({ env: process.env, serverDir: SERVER }).healthUrl,
  };
  for (const [name, value] of Object.entries(lines)) console.log(`${name}=${value}`);
  return 0;
}

// ---------------------------------------------------------------- snapshot ---

function snapshot(commit) {
  if (!/^([0-9a-f]{4,64}|unknown)$/.test(String(commit ?? ''))) usage();
  let bytes;
  try {
    bytes = fs.statSync(settings.dbPath).size;
  } catch {
    tell(`There is no database at ${settings.dbPath} yet, so there is nothing to take a copy of.`);
    return SKIP;
  }
  let walBytes = 0;
  try {
    walBytes = fs.statSync(`${settings.dbPath}-wal`).size;
  } catch {}
  const dir = copiesDir();
  if (!dir) return SKIP;
  // What a copy that died half-written left; only ever this file's own names.
  for (const name of fs.readdirSync(dir)) {
    if (/^phonesystem-.*\.db\.partial$/.test(name)) fs.rmSync(path.join(dir, name), { force: true });
  }

  const room = fits({ need: bytes + walBytes, room: spaceAt(dir), minFreeBytes: settings.minFreeBytes });
  if (!room.ok) {
    tell(
      `There is ${bytesText(room.free)} free where ${dir} is. A copy of the database needs up to ` +
        `${bytesText(room.need)} and must leave ${bytesText(room.floor)} free, so none was taken. ` +
        'Free some space, or set BACKUP_MIN_FREE_MB in server/.env to a lower floor.',
    );
    return SKIP;
  }

  const Database = sqlite();
  const name = `phonesystem-${stampOf(new Date())}-${commit}.db`;
  const partial = path.join(dir, `${name}.partial`);
  const file = path.join(dir, name);
  const owner = fs.statSync(settings.dbPath);
  let checked;
  try {
    ({ checked } = snapshotDatabase({ Database, from: settings.dbPath, to: partial }));
  } catch (err) {
    fs.rmSync(partial, { force: true });
    tell(`SQLite could not copy the database (${err.code || err.message}), so no copy was taken.`);
    return SKIP;
  } finally {
    // This runs as root. Where SQLite has had to make the database's
    // log or index beside it, they are root's, and the portal -- which is
    // not -- could not open its own database. They go back to its owner.
    for (const side of ['-wal', '-shm']) {
      try {
        const st = fs.statSync(settings.dbPath + side);
        if (st.uid !== owner.uid || st.gid !== owner.gid) fs.chownSync(settings.dbPath + side, owner.uid, owner.gid);
      } catch {}
    }
  }
  if (!checked.ok) {
    fs.rmSync(partial, { force: true });
    tell(
      `The copy of the database failed SQLite's integrity check (${checked.found.join('; ')}), so it was not kept. ` +
        `The live database may be damaged: ${path.join(APP, 'docs', 'backup-restore.md')} has what to do.`,
    );
    return SKIP;
  }
  fs.renameSync(partial, file);

  // Only once a new good one is there.
  const removed = [];
  const inUse = copyInUse();
  // Nor the one just taken, whatever a clock set back has named the others.
  for (const old of listCopies().slice(KEEP).filter((n) => n !== inUse && n !== name)) {
    fs.rmSync(path.join(dir, old), { force: true });
    removed.push(old);
  }
  console.log(name);
  tell(`Took a copy of the database before changing anything: ${file} (${bytesText(fs.statSync(file).size)}).`);
  tell(`The newest ${KEEP} copies are kept${removed.length ? `; ${removed.length} older one(s) removed` : ''}.`);
  return 0;
}

// ------------------------------------------------------------------- check ---

function check(name) {
  if (!COPY.test(String(name ?? ''))) usage();
  const file = path.join(COPIES, name);
  let st;
  try {
    st = fs.lstatSync(file);
  } catch {
    tell(`The copy taken before that update, ${file}, is not there any more (only the newest ${KEEP} are kept).`);
    return 1;
  }
  if (!st.isFile()) {
    tell(`${file} is not a file, so it is not a copy this can put back.`);
    return 1;
  }
  const Database = sqlite();
  let checked, counts;
  try {
    // For writing, because SQLite checks less through a read-only handle.
    // Nothing is written to it, and nothing else has it open.
    const db = new Database(file, { fileMustExist: true });
    try {
      checked = integrity(db);
      counts = countsOf(db);
    } finally {
      db.close();
    }
  } catch (err) {
    tell(`${file} does not open as a database (${err.code || err.message}), so it cannot be put back.`);
    return 1;
  } finally {
    for (const side of ['-wal', '-shm', '-journal']) fs.rmSync(file + side, { force: true });
  }
  if (!checked.ok) {
    tell(`${file} fails SQLite's integrity check (${checked.found.join('; ')}), so it cannot be put back.`);
    return 1;
  }
  // The database there now is moved aside, not removed, so the copy has to
  // fit beside it.
  const room = fits({ need: st.size, room: spaceAt(DATA), minFreeBytes: settings.minFreeBytes });
  if (!room.ok) {
    tell(
      `The copy is ${bytesText(room.need)} and there is ${bytesText(room.free)} free where ${DATA} is ` +
        `(${bytesText(room.floor)} has to stay free). The database there now is kept, so both must fit. Free some space first.`,
    );
    return 1;
  }
  const taken = parseStamp(name);
  tell(`The copy taken ${taken ? taken.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC') : 'before that update'} passes SQLite's integrity check and holds ${countsText(counts)}.`);
  return 0;
}

try {
  if (command === 'where') process.exitCode = where();
  else if (command === 'snapshot' && args.length === 1) process.exitCode = snapshot(args[0]);
  else if (command === 'check' && args.length === 1) process.exitCode = check(args[0]);
  else usage();
} catch (err) {
  tell(`${err.code || 'error'}: ${err.message}`);
  process.exitCode = SKIP;
}
