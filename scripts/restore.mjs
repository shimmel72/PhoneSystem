#!/usr/bin/env node
/**
 * Checks that a backup can be restored, and restores one.
 *
 *   sudo node scripts/restore.mjs verify --latest
 *   sudo node scripts/restore.mjs verify  <data bundle> [--keys <key bundle>]
 *   sudo node scripts/restore.mjs restore <data bundle> [--keys <key bundle>]
 *                                         [--replace-env] [--switch-config] [--service-stopped]
 *
 * A backup nobody has restored is a hope, not a backup. `verify` is the
 * rehearsal that costs nothing: it unpacks a bundle somewhere out of the
 * way, opens the database, runs SQLite's integrity check, counts what is in
 * it, and -- given the key bundle -- proves the key is the right one by
 * opening one stored credential with it. It changes nothing on the server,
 * and it is what docs/backup-restore.md asks the owner to run every month.
 *
 * `restore` does all of that first and refuses on any doubt, before it has
 * touched anything. Then:
 *
 *   - it will not replace a database the portal has open. Two processes
 *     and one write-ahead log is how a database is corrupted, so the portal
 *     and the sync must be stopped, and it checks rather than trusts;
 *   - nothing is deleted. The database that was there is moved aside under
 *     a dated name, with its log beside it, and so are a secret.key or a
 *     server/.env that are being replaced;
 *   - it works out, before changing anything, which key the portal will
 *     read once it is done, and refuses if that key does not open the
 *     database being restored: a portal started on the wrong key cannot give
 *     a phone its password;
 *   - what goes back is owned by the service account again, with the modes
 *     it had, and SELinux's labels are put right where SELinux is;
 *   - it ends with the commands to run next, in order.
 *
 * The switch's configuration and this host's own settings are in the bundle
 * too. They are put back only when asked (--switch-config), and otherwise
 * laid out in a directory to copy from: on a host that is working, a
 * week-old nginx or firewall file is not something to write over the
 * current one unasked.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { parseEnv } from './lib/load-env.mjs';
import {
  DATA_PREFIX, KEYS_PREFIX, appCommit, backupSettings, bytesText, copyTree, countsOf, countsText, findKey, fits,
  integrity, listBundles, plainEnv, proveKey, readManifest, sha256File, spaceAt, stampOf, unpackBundle,
  unpackedBytes, writeFileAtomic,
} from './lib/backup.mjs';

const APP = path.join(import.meta.dirname, '..');
const SERVER = path.join(APP, 'server');

// SQLite is the server's dependency, so it is looked for from the server's
// directory. npm keeps a workspace's modules there or one directory up, as
// it sees fit, and asked for from scripts/ only the second would be found.
let Database;
try {
  Database = createRequire(path.join(SERVER, 'package.json'))('better-sqlite3');
} catch {
  console.error(`The app's dependencies are not installed under ${APP}, so the database cannot be opened and nothing was checked or changed.`);
  console.error('Install them, as the account that owns the checkout, then run this again:');
  console.error(`  cd ${APP} && sudo -u phonesystem npm ci`);
  process.exit(1);
}
// Overridable, like the paths in backup.mjs, so that the first time this
// runs is not the day it is needed.
const ENV_FILE = process.env.PHONESYSTEM_ENV_FILE || path.join(SERVER, '.env');
const SCRATCH = process.env.RESTORE_SCRATCH_DIR || os.tmpdir();
const KEEP = process.env.RESTORE_KEEP_DIR || '/root';
const SELF = `sudo node ${path.join(APP, 'scripts', 'restore.mjs')}`;
const DOC = path.join(APP, 'docs', 'backup-restore.md');

const say = (line = '') => console.log(line);

/** Something to tell the owner and stop on, as opposed to a bug. */
class Stop extends Error {}

function usage(code) {
  say('Usage:');
  say(`  ${SELF} verify --latest`);
  say(`  ${SELF} verify  <data bundle> [--keys <key bundle>]`);
  say(`  ${SELF} restore <data bundle> [--keys <key bundle>] [--replace-env] [--switch-config] [--service-stopped]`);
  say('');
  say('  verify             unpacks the backup out of the way and proves it can be restored; changes nothing');
  say('  restore            puts the database back (and, with --keys, its key and server/.env)');
  say('  --latest           the newest bundles in BACKUP_DIR and BACKUP_KEY_DIR');
  say('  --replace-env      use the server/.env from the backup where one is already here (which is moved aside)');
  say('  --switch-config    put /etc/asterisk back as well, instead of only laying it out to copy from');
  say('  --service-stopped  "I have stopped the portal", for a host where systemd cannot be asked');
  say('');
  say(`The runbook: ${DOC}`);
  process.exit(code);
}

const argv = process.argv.slice(2);
const mode = argv.shift();
const flags = new Set();
let dataBundle = '';
let keyBundle = '';
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--keys') keyBundle = argv[++i] ?? '';
  else if (['--latest', '--replace-env', '--switch-config', '--service-stopped'].includes(a)) flags.add(a);
  else if (a.startsWith('-') || dataBundle) usage(2);
  else dataBundle = a;
}
if (mode === '--help' || mode === '-h') usage(0);
if (!['verify', 'restore'].includes(mode)) usage(2);

const readOr = (file) => {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Stop(`cannot read ${file} (${err.code || err.message}) -- run this as root: ${SELF} ${process.argv.slice(2).join(' ')}`);
  }
};

/** Settings from a .env's values, with anything exported by hand for this run on top. */
const settingsFrom = (values) => {
  const env = { ...values };
  for (const [k, v] of Object.entries(process.env)) if (v) env[k] = v;
  return backupSettings({ env, serverDir: SERVER });
};

if (!dataBundle && !flags.has('--latest')) usage(2);
// What server/.env here holds now, read without making it this process's
// own settings: a restore may be about to put a different one in its place.
let liveEnvText = null;
let liveEnv = {};
// Set once a restore has begun to change things, for what is said if it stops.
let changing = false;

function begin() {
  liveEnvText = readOr(ENV_FILE);
  liveEnv = liveEnvText ? parseEnv(liveEnvText.toString('utf8')) : {};
  if (!flags.has('--latest')) return;
  const here = settingsFrom(liveEnv);
  dataBundle ||= listBundles(here.dataDir, DATA_PREFIX)[0]?.file ?? '';
  keyBundle ||= listBundles(here.keyDir, KEYS_PREFIX)[0]?.file ?? '';
  if (!dataBundle) {
    throw new Stop(`there is no backup in ${here.dataDir}. Take one first: sudo node ${path.join(APP, 'scripts', 'backup.mjs')}`);
  }
}

// ------------------------------------------------------------------ examine ---

/**
 * Unpacks the bundles into `scratch` and finds out everything that can be
 * found out without touching the server. Every line it prints is something
 * that was checked; the first thing that is wrong stops it.
 */
function examine(scratch, { owners }) {
  let bytes;
  try {
    bytes = fs.statSync(dataBundle).size;
  } catch (err) {
    throw new Stop(`there is no file at ${dataBundle} (${err.code || err.message})`);
  }
  say(`Checking ${dataBundle} (${bytesText(bytes)})`);

  let need;
  try {
    need = unpackedBytes(dataBundle);
  } catch (err) {
    throw new Stop(`${dataBundle} is not a backup this can read: ${String(err.stderr || err.message).trim().split('\n').pop()}`);
  }
  const room = fits({ need, room: spaceAt(scratch), minFreeBytes: settingsFrom(liveEnv).minFreeBytes });
  if (!room.ok) {
    throw new Stop(
      `unpacking it needs ${bytesText(need)} and there is ${bytesText(room.free)} free where ${SCRATCH} is. ` +
        `Name a directory with room: sudo RESTORE_SCRATCH_DIR=/some/disk node ${path.join(APP, 'scripts', 'restore.mjs')} ...`,
    );
  }

  const dataDir = path.join(scratch, 'data');
  fs.mkdirSync(dataDir, { mode: 0o700 });
  unpackBundle(dataBundle, dataDir, { owners });
  const manifest = readManifest(dataDir);
  if (!manifest || manifest.kind !== 'data') {
    throw new Stop(
      manifest?.kind === 'keys'
        ? `${dataBundle} is a key bundle, not a data bundle. The data bundle is the one named ${DATA_PREFIX}...; give this one with --keys`
        : `${dataBundle} was not made by scripts/backup.mjs (it has no manifest this can read)`,
    );
  }
  say(`  made ${manifest.createdAt} on ${manifest.host}${manifest.app?.commit ? `, by the app at commit ${manifest.app.commit}` : ''}`);

  const snapshot = path.join(dataDir, manifest.database.file);
  if (!fs.existsSync(snapshot)) throw new Stop('the bundle holds no database');
  if (sha256File(snapshot) !== manifest.database.sha256) {
    throw new Stop('the database in the bundle is not the one that was put into it (its checksum has changed) -- the file is damaged; use another backup');
  }

  // For writing, because SQLite checks less through a read-only handle.
  // This is the unpacked copy, and nothing is written to it.
  const db = new Database(snapshot, { fileMustExist: true });
  let checked, counts, proof = null, key = null, keyManifest = null;
  const keysDir = path.join(scratch, 'keys');
  try {
    checked = integrity(db);
    if (!checked.ok) throw new Stop(`the database fails SQLite's integrity check (${checked.found.join('; ')}) -- use another backup`);
    say("  the database opens and passes SQLite's integrity check");

    counts = countsOf(db);
    const then = manifest.database.counts;
    if (JSON.stringify(counts) !== JSON.stringify(then)) {
      throw new Stop(`the database holds ${countsText(counts)}, and held ${countsText(then)} when the backup was made -- use another backup`);
    }
    say(`  it holds ${countsText(counts)}, as it did when the backup was made`);

    // ---- the key
    if (keyBundle) {
      fs.mkdirSync(keysDir, { mode: 0o700 });
      try {
        unpackBundle(keyBundle, keysDir, { owners });
      } catch (err) {
        throw new Stop(`${keyBundle} is not a key bundle this can read: ${String(err.stderr || err.message).trim().split('\n').pop()}`);
      }
      keyManifest = readManifest(keysDir);
      if (!keyManifest || keyManifest.kind !== 'keys') throw new Stop(`${keyBundle} is not a key bundle (those are named ${KEYS_PREFIX}...)`);
      const bundledEnv = readOr(path.join(keysDir, 'server.env'));
      key = findKey({
        envValues: bundledEnv ? parseEnv(bundledEnv.toString('utf8')) : {},
        keyFile: path.join(keysDir, 'secret.key'),
      });
      proof = proveKey(db, key.key);
      if (proof.state === 'wrong-key') {
        throw new Stop(
          `THE KEY IN ${keyBundle} DOES NOT OPEN THIS DATABASE.\n` +
            (key.key
              ? '  It is a key, and not the one this database was written with.'
              : '  It holds no usable key at all (no secret.key, and no SECRET_KEY in its server.env).') +
            `\n  Restored with it, the portal could not read back one SIP password, voicemail PIN or trunk password,\n` +
            `  nor open a sealed recording. Look for the key bundle made at the same time as this data bundle\n` +
            `  (the same date in its name), or the copy you put somewhere else`,
        );
      }
      say(proof.state === 'proved'
        ? `  the key in ${keyBundle} opens a stored credential (${proof.where}): it is the key for this database`
        : `  nothing in this database is encrypted, so there was nothing to try the key in ${keyBundle} on`);
    }
  } finally {
    db.close();
  }
  return { manifest, snapshot, dataDir, keysDir: keyBundle ? keysDir : null, keyManifest, counts, key, proof };
}

function withScratch(work) {
  let scratch;
  try {
    fs.mkdirSync(SCRATCH, { recursive: true });
    scratch = fs.mkdtempSync(path.join(SCRATCH, 'phonesystem-restore-'));
    fs.chmodSync(scratch, 0o700);
    return work(scratch);
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------- verify ---

function verify() {
  return withScratch((scratch) => {
    examine(scratch, { owners: false });
    say('');
    if (!keyBundle) {
      say('THE KEY WAS NOT CHECKED: no key bundle was given. The database can be restored, but whether its stored');
      say('passwords could be read afterwards is not known. Check again with the key bundle:');
      say(`  ${SELF} verify ${dataBundle} --keys <the phonesystem-keys-... file>`);
    } else {
      say('This backup can be restored. Nothing on this server was changed.');
    }
    return 0;
  });
}

// ------------------------------------------------------------------ restore ---

/** What systemd says a unit is doing, or null when it cannot be asked. */
function unitState(unit) {
  let out = '';
  try {
    out = execFileSync('systemctl', ['is-active', unit], { encoding: 'utf8', env: plainEnv(), stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (err) {
    out = String(err.stdout ?? '');
  }
  const word = out.trim().split('\n')[0] ?? '';
  return /^(active|reloading|activating|deactivating|inactive|failed|unknown|maintenance)$/.test(word) ? word : null;
}

const UNITS = ['phonesystem.service', 'phonesystem-sync.timer', 'phonesystem-sync.service'];
const STOP_FIRST = `sudo systemctl stop ${UNITS.join(' ')}`;

const same = (a, b) => a !== null && b !== null && Buffer.compare(a, b) === 0;

function restore() {
  const stamp = stampOf(new Date());
  return withScratch((scratch) => {
    // Owners as the bundle recorded them, where this may set them at all.
    const found = examine(scratch, { owners: process.getuid() === 0 });
    say('');

    // ---- which server/.env will be in force afterwards
    const bundledEnv = found.keysDir ? readOr(path.join(found.keysDir, 'server.env')) : null;
    let envPlan = 'none';
    if (bundledEnv) {
      if (!liveEnvText) envPlan = 'install';
      else if (same(liveEnvText, bundledEnv)) envPlan = 'same';
      else envPlan = flags.has('--replace-env') ? 'replace' : 'keep';
    }
    const finalEnv = envPlan === 'install' || envPlan === 'replace' ? parseEnv(bundledEnv.toString('utf8')) : liveEnv;
    const settings = settingsFrom(finalEnv);
    const dbPath = settings.dbPath;
    const dataDir = path.dirname(dbPath);

    // ---- and which key the portal will read then
    const bundledKey = found.keysDir ? readOr(path.join(found.keysDir, 'secret.key')) : null;
    const liveKey = readOr(settings.keyFile);
    const keyPlan = !bundledKey ? 'none' : !liveKey ? 'install' : same(liveKey, bundledKey) ? 'same' : 'replace';
    const will = findKey({
      envValues: finalEnv,
      keyFile: bundledKey ? path.join(found.keysDir, 'secret.key') : settings.keyFile,
    });
    const db = new Database(found.snapshot, { fileMustExist: true });
    let opens;
    try {
      opens = proveKey(db, will.key);
    } finally {
      db.close();
    }
    if (opens.state === 'wrong-key') {
      const shadowed = envPlan === 'keep' && String(liveEnv.SECRET_KEY ?? '').trim();
      throw new Stop(
        'the key the portal would read after this restore does not open the passwords stored in this backup.\n' +
          (shadowed
            ? `  ${ENV_FILE} sets a SECRET_KEY, which the portal uses in preference to secret.key, and it is not this\n` +
              '  database\'s key. Run this again with --replace-env to use the server/.env from the backup instead\n' +
              '  (the one here is moved aside, not deleted)'
            : keyBundle
              ? `  Run this again with --replace-env, so that the server/.env from the backup is the one in force`
              : `  Give the key bundle that goes with this backup: --keys <the ${KEYS_PREFIX}... file made at the same time>`),
      );
    }

    // ---- the portal must not have the database open
    const states = UNITS.map((unit) => [unit, unitState(unit)]);
    const running = states.filter(([, s]) => ['active', 'reloading', 'activating', 'deactivating'].includes(s));
    if (running.length) {
      throw new Stop(
        `${running.map(([u, s]) => `${u} is ${s}`).join(' and ')}, and a database cannot be replaced under a running portal ` +
          `or a sync that is about to open it.\n  Stop them first, then run this again:\n    ${STOP_FIRST}`,
      );
    }
    if (states.some(([, s]) => s === null) && !flags.has('--service-stopped')) {
      throw new Stop(
        'systemd could not be asked whether the portal is running, and a database cannot be replaced under a running one.\n' +
          '  If nothing has the database open -- no portal, no sync -- run this again with --service-stopped',
      );
    }

    // ---- whose the restored files are to be, and whether there is room
    const owner = fs.statSync(fs.existsSync(dataDir) ? dataDir : APP);
    const serviceOwner = fs.statSync(fs.existsSync(SERVER) ? SERVER : APP);
    if (process.getuid() !== 0 && [owner, serviceOwner].some((o) => o.uid !== process.getuid())) {
      throw new Stop(`the restored files have to be given back to the service account, which only root can do. Run this as root: ${SELF} ...`);
    }
    const room = fits({ need: fs.statSync(found.snapshot).size, room: spaceAt(dataDir), minFreeBytes: settings.minFreeBytes });
    if (!room.ok) {
      throw new Stop(
        `the database is ${bytesText(room.need)} and there is ${bytesText(room.free)} free where ${dataDir} is ` +
          `(${bytesText(room.floor)} has to stay free). The database that is there now is kept, so both must fit`,
      );
    }
    const keep = path.join(KEEP, `phonesystem-restored-${stamp}`);
    try {
      fs.mkdirSync(keep, { recursive: true, mode: 0o700 });
    } catch (err) {
      throw new Stop(`cannot make ${keep} (${err.code || err.message}) -- run this as root`);
    }

    // ---- from here on, things change
    changing = true;
    const give = (file, to, mode) => {
      fs.chownSync(file, to.uid, to.gid);
      fs.chmodSync(file, mode);
    };
    const aside = (file) => {
      const to = `${file}.before-restore-${stamp}`;
      fs.renameSync(file, to);
      moved.push(to);
      return to;
    };
    const moved = [];
    const relabel = [];
    const did = [];

    if (envPlan === 'install' || envPlan === 'replace') {
      if (envPlan === 'replace') aside(ENV_FILE);
      writeFileAtomic(ENV_FILE, bundledEnv, 0o600);
      give(ENV_FILE, serviceOwner, 0o600);
      relabel.push(ENV_FILE);
      did.push(`${ENV_FILE}: put back from the backup`);
    } else if (envPlan === 'keep') {
      const beside = `${ENV_FILE}.from-backup-${stamp}`;
      writeFileAtomic(beside, bundledEnv, 0o600);
      give(beside, serviceOwner, 0o600);
      did.push(`${ENV_FILE}: KEPT as it is here. It differs from the one in the backup, which is beside it as`);
      did.push(`  ${beside} -- compare them (sudo diff), or restore again with --replace-env`);
    }

    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o750 });
      give(dataDir, owner, 0o750);
    }
    // The database that was here, with its log and index beside it under
    // the same new name, so that it still opens as what it was. Left with
    // its log in place, the restored file would have the old one's last
    // writes replayed into it.
    let mode = 0o640;
    if (fs.existsSync(dbPath)) {
      mode = fs.statSync(dbPath).mode & 0o777;
      const was = aside(dbPath);
      for (const side of ['-wal', '-shm']) {
        if (fs.existsSync(dbPath + side)) fs.renameSync(dbPath + side, was + side);
      }
      did.push(`${dbPath}: the database that was here is now ${was}`);
    } else {
      for (const side of ['-wal', '-shm']) fs.rmSync(dbPath + side, { force: true });
    }
    const incoming = `${dbPath}.restoring`;
    fs.copyFileSync(found.snapshot, incoming);
    const fd = fs.openSync(incoming, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    give(incoming, owner, mode);
    fs.renameSync(incoming, dbPath);
    did.push(`${dbPath}: restored -- ${countsText(found.counts)}`);

    const audit = path.join(found.dataDir, 'audit.log');
    if (fs.existsSync(audit) && settings.auditLog) {
      if (fs.existsSync(settings.auditLog)) aside(settings.auditLog);
      fs.copyFileSync(audit, settings.auditLog);
      give(settings.auditLog, owner, 0o600);
      did.push(`${settings.auditLog}: restored`);
    }

    if (keyPlan === 'install' || keyPlan === 'replace') {
      if (keyPlan === 'replace') aside(settings.keyFile);
      writeFileAtomic(settings.keyFile, bundledKey, 0o600);
      give(settings.keyFile, owner, 0o600);
      did.push(`${settings.keyFile}: put back from the backup`);
    }
    relabel.push(dataDir);

    // ---- the mobile apps' push keys, where server/.env named them by path
    //
    // Back where they were, for the service account, when nothing is there;
    // a different file already there is left alone and the backup's copy is
    // laid out beside the rest to compare with.
    for (const [name, to] of Object.entries(found.keyManifest?.restoresTo ?? {})) {
      if (!name.startsWith('push/') || !path.isAbsolute(to)) continue;
      const bundled = readOr(path.join(found.keysDir, name));
      if (!bundled) continue;
      const there = readOr(to);
      if (same(there, bundled)) continue;
      if (there) {
        fs.mkdirSync(path.join(keep, 'push'), { recursive: true, mode: 0o700 });
        writeFileAtomic(path.join(keep, name), bundled, 0o600);
        did.push(`${to}: KEPT as it is here. It differs from the backup's copy, which is in ${path.join(keep, name)}`);
        continue;
      }
      if (!fs.existsSync(path.dirname(to))) {
        fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o750 });
        give(path.dirname(to), serviceOwner, 0o750);
      }
      writeFileAtomic(to, bundled, 0o600);
      give(to, serviceOwner, 0o600);
      relabel.push(to);
      did.push(`${to}: put back from the backup (${name.slice('push/'.length)}, the mobile apps' push key)`);
    }

    // ---- the switch's configuration and the host's own settings
    const trees = [path.join(found.dataDir, 'asterisk'), found.keysDir && path.join(found.keysDir, 'asterisk')].filter(Boolean);
    if (flags.has('--switch-config')) {
      const etc = settings.asteriskEtc;
      if (fs.existsSync(etc)) {
        const was = `${etc}.before-restore-${stamp}`;
        copyTree(etc, was);
        moved.push(was);
      }
      let files = 0;
      for (const tree of trees) files += copyTree(tree, etc).files;
      relabel.push(etc);
      did.push(`${etc}: ${files} file(s) put back. The files the sync writes are not among them: it writes them next`);
    } else {
      for (const tree of trees) copyTree(tree, path.join(keep, 'asterisk'));
    }
    copyTree(path.join(found.dataDir, 'host'), path.join(keep, 'host'));
    for (const tree of [found.keysDir && path.join(found.keysDir, 'host')].filter(Boolean)) copyTree(tree, path.join(keep, 'host'));
    fs.copyFileSync(path.join(found.dataDir, 'MANIFEST.json'), path.join(keep, 'MANIFEST.json'));

    // ---- SELinux: what was just written has the label of where it was unpacked
    let labelled = '';
    try {
      execFileSync('restorecon', ['-RF', ...relabel], { env: plainEnv(), stdio: 'ignore' });
      labelled = 'SELinux labels put right on what was restored.';
    } catch (err) {
      if (err.code !== 'ENOENT') labelled = `restorecon could not relabel what was restored; run: sudo restorecon -RFv ${relabel.join(' ')}`;
    }

    say('Restored:');
    for (const line of did) say(`  ${line}`);
    if (labelled) say(`  ${labelled}`);
    say('');
    say(`As they were when the backup was made, to copy from -- nothing under /etc was changed${flags.has('--switch-config') ? ' but the switch\'s configuration' : ''}:`);
    say(`  ${keep}`);
    if (!flags.has('--switch-config')) say('    asterisk/   the switch\'s hand-installed files (those with a password in them -- manager.conf, pjsip-emergency.conf -- only if a key bundle was given)');
    say('    host/       the nginx site, fail2ban and firewall settings, systemd units, certbot\'s renewal settings');
    if (found.manifest.certificates?.length) {
      say(`  Certificates are not in a backup. There were: ${found.manifest.certificates.map((c) => c.names.join(' ')).join('; ')}`);
    }
    const here = appCommit(APP);
    if (found.manifest.app?.commit && here && found.manifest.app.commit !== here) {
      say('');
      say(`This backup was made by the app at commit ${found.manifest.app.commit}; this checkout is at ${here}.`);
      say(`If this checkout is the older of the two, update it before starting the portal: sudo ${path.join(APP, 'scripts', 'update.sh')}`);
    }
    say('');
    say('Recordings, voicemail and faxes are not in a data bundle. If BACKUP_MEDIA_DIR was set, the newest dated');
    say(`directory there holds them: ${DOC} says how to put them back.`);
    say('');
    say('Next, in this order:');
    say('  sudo systemctl start phonesystem                               # the portal, on the restored database');
    say('  sudo systemctl start phonesystem-sync.timer phonesystem-sync   # writes the switch\'s configuration from it');
    say(`  sudo node ${path.join(APP, 'scripts', 'asterisk-doctor.mjs')}`);
    say(`(If the second says the unit is not found, the sync is not installed on this host yet: sudo ${path.join(APP, 'scripts', 'install-sync.sh')})`);
    if (moved.length) {
      say('');
      say('Moved aside, not deleted. Remove them once the restored system has been checked:');
      for (const file of moved) say(`  ${file}`);
    }
    return 0;
  });
}

try {
  begin();
  process.exitCode = mode === 'verify' ? verify() : restore();
} catch (err) {
  // A full stop after a sentence, and never after a command somebody will paste.
  const said = err instanceof Stop ? err.message : `${err.code || 'error'}: ${err.message}`;
  const why = said.includes('\n') ? said.replace(/\.$/, '') : `${said.replace(/\.$/, '')}.`;
  say('');
  if (mode === 'verify') {
    say(`THIS BACKUP CANNOT BE RELIED ON: ${why}`);
  } else if (!changing) {
    say(`NOT RESTORED -- nothing on this server was changed: ${why}`);
  } else {
    // Whatever stopped it, nothing was deleted to get here: the lines above
    // say what was moved aside and where.
    say(`THE RESTORE STOPPED PART WAY: ${why}`);
    say('Do not start the portal. What was there before is still there, under names ending .before-restore-...;');
    say(`${DOC} says how to put it back by hand, or fix what stopped this and run it again.`);
  }
  process.exitCode = 1;
}
