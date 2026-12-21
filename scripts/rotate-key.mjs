#!/usr/bin/env node
/**
 * Replaces the encryption key that protects stored credentials and sealed
 * media, and re-encrypts everything under the new one.
 *
 *   sudo node scripts/rotate-key.mjs           # checks, says what it would do
 *   sudo node scripts/rotate-key.mjs --yes     # does it
 *   sudo node scripts/rotate-key.mjs --yes --to-env
 *                       # and keeps the new key in server/.env as SECRET_KEY
 *                       # instead of in secret.key beside the database
 *
 * The key is data/secret.key beside the database, or SECRET_KEY in
 * server/.env. It opens every SIP password, voicemail PIN, trunk password
 * and carrier PIN in the database, and every recording, voicemail and fax
 * sealed on disk. Rotating it is what to do when the old one may have been
 * seen -- a copy of the data directory left somewhere, a laptop lost, a
 * person who had root leaving.
 *
 * The order, and why:
 *
 *   1. Refuses while the portal or the switch sync is running. Both read the
 *      key, and a value written by the portal mid-rotation would be under
 *      whichever key it happened to hold.
 *   2. Takes a backup through scripts/backup.mjs, and stops if that fails.
 *      The backup's key bundle holds the old key: the way back.
 *   3. Makes the new key and keeps it beside the old one as secret.key.next
 *      until the end, with a progress file (key-rotation.json) naming it.
 *   4. Re-encrypts every encrypted value in the database, one table per
 *      transaction, and every sealed media file, each written beside itself
 *      and renamed over.
 *   5. Puts the new key in place, and proves one stored credential opens
 *      with it.
 *
 * It can be run again after any interruption -- a power cut, a full disk,
 * Ctrl-C -- and carries on from where it was: a value opens with the old key
 * (still to move), the new one (moved already) or neither (damaged, left
 * alone and reported). Nothing is ever guessed.
 *
 * No key is ever printed, logged or put on a command line.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import { loadEnv } from './lib/load-env.mjs';
import { backupSettings, findKey, keyFingerprint, proveKey } from './lib/backup.mjs';
import { fileOpensWith, rekeyDatabase, rekeyFile, scanDatabase, sealedFiles, setEnvLine, writeSecretFile } from './lib/key-rotation.mjs';

const APP = path.join(import.meta.dirname, '..');
const SERVER = path.join(APP, 'server');
const ENV_FILE = process.env.PHONESYSTEM_ENV_FILE || path.join(SERVER, '.env');
const SELF = `sudo node ${path.join(APP, 'scripts', 'rotate-key.mjs')}`;
const say = (line = '') => console.log(line);

const args = process.argv.slice(2);
const known = ['--yes', '--to-env', '--help', '-h', '--accept-unreadable', '--use-key'];
const useKeyAt = args.indexOf('--use-key');
const useKeyFile = useKeyAt >= 0 ? args[useKeyAt + 1] : '';
if (
  args.some((a, i) => !known.includes(a) && !(useKeyAt >= 0 && i === useKeyAt + 1)) ||
  (useKeyAt >= 0 && !useKeyFile) ||
  args.includes('--help') ||
  args.includes('-h')
) {
  say('Usage:');
  say(`  ${SELF}                check, and say what would happen`);
  say(`  ${SELF} --yes          rotate the key`);
  say(`  ${SELF} --yes --to-env rotate, and keep the new key in server/.env as SECRET_KEY`);
  say(`  ${SELF} --yes --use-key FILE   move everything onto the key in FILE (64 hex characters)`);
  say('                                  instead of a new one: how a rotation is undone');
  say('See docs/encryption.md.');
  process.exit(args.includes('--help') || args.includes('-h') ? 0 : 2);
}
const doIt = args.includes('--yes');
const toEnv = args.includes('--to-env');

function stop(message, code = 1) {
  say('');
  say(message);
  process.exit(code);
}

// Whatever SECRET_KEY this shell already had, before server/.env is read
// into the environment below.
const shellKey = String(process.env.SECRET_KEY ?? '').trim();

let fileEnv;
let portalEnv = {};
try {
  fileEnv = loadEnv(ENV_FILE);
  // The portal reads server/.env with dotenv, so SECRET_KEY is read here with
  // dotenv too. A key line with a comment after it, or an `export` in front,
  // reads one way to dotenv and another to a hand-written parser -- and
  // rotating from the key the portal does not use is rotating away the one
  // it does.
  if (fs.existsSync(ENV_FILE)) {
    portalEnv = createRequire(path.join(SERVER, 'package.json'))('dotenv').parse(fs.readFileSync(ENV_FILE));
  }
} catch (err) {
  stop(`Cannot read ${ENV_FILE} (${err.code || err.message}). It holds credentials; run this as root:\n  ${SELF}`);
}

const settings = backupSettings({ env: process.env, serverDir: SERVER });
const keyFile = settings.keyFile;
const nextFile = `${keyFile}.next`;
const journalFile = path.join(path.dirname(settings.dbPath), 'key-rotation.json');

// Where the key in use comes from. SECRET_KEY set somewhere other than
// server/.env -- a systemd unit, say -- is a place this cannot write, and
// rotating a key it cannot then install would leave the portal unable to
// read its own database.
const fileKey = String(portalEnv.SECRET_KEY ?? '').trim();
if (shellKey && shellKey !== fileKey) {
  stop(
    'SECRET_KEY is set in this shell or the service unit, not in server/.env, so this script could not\n' +
      'install a new key where the portal reads it. Move SECRET_KEY into server/.env first (see\n' +
      'docs/encryption.md), or unset it for this command if the unit does not set it.',
  );
}

const readJournal = () => {
  try {
    return JSON.parse(fs.readFileSync(journalFile, 'utf8'));
  } catch {
    return null;
  }
};
const writeJournal = (j) => writeSecretFile(journalFile, JSON.stringify(j, null, 2) + '\n', { like: settings.dbPath, mode: 0o600 });

// One rotation at a time. Two at once would each make a key of their own,
// move some of the data onto it, and install whichever finished last.
const lockFile = path.join(path.dirname(settings.dbPath), 'key-rotation.lock');
function takeLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx', mode: 0o600 });
      process.on('exit', () => {
        try {
          if (fs.readFileSync(lockFile, 'utf8') === String(process.pid)) fs.rmSync(lockFile, { force: true });
        } catch {}
      });
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const pid = Number(fs.readFileSync(lockFile, 'utf8'));
      let alive = false;
      try {
        process.kill(pid, 0);
        alive = true;
      } catch (e) {
        alive = e.code === 'EPERM';
      }
      if (alive) stop(`Another key rotation is running (process ${pid}). Let it finish; run this again only if it has stopped.`);
      fs.rmSync(lockFile, { force: true }); // left by a run that died
    }
  }
  stop(`Could not take ${lockFile}. Nothing was changed.`);
}

let journal = readJournal();
const current = findKey({ envValues: { SECRET_KEY: fileKey }, keyFile });

say(`Key rotation for ${settings.dbPath}`);
say(`  key in use:  ${current.source === 'env' ? 'SECRET_KEY in server/.env' : current.source === 'file' ? keyFile : `none usable (${current.source})`}`);
if (current.key) say(`  fingerprint: ${keyFingerprint(current.key)} (a name for the key, not the key)`);
if (journal) say(`  an earlier rotation was interrupted (${journal.phase}, started ${journal.started}); it will be finished`);

if (!current.key && !journal) stop('There is no usable key to rotate. Nothing was changed.');

// --------------------------------------------------- is anything running ---

function running() {
  const found = [];
  const units = ['phonesystem.service', 'phonesystem-sync.timer', 'phonesystem-sync.service', 'phonesystem-apply.path', 'phonesystem-backup.timer'];
  for (const unit of units) {
    const r = spawnSync('systemctl', ['is-active', unit], { encoding: 'utf8' });
    if (r.error) break; // no systemd here
    // Anything but stopped counts as running: reloading and deactivating
    // units still have the key in memory and may still write.
    if (!['inactive', 'failed', 'unknown', ''].includes(r.stdout.trim())) found.push(unit);
  }
  return found;
}

async function portalAnswers() {
  const port = Number(process.env.PORT || fileEnv.PORT || 4000);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) });
    return res.status < 500 || res.status === 503;
  } catch {
    return false;
  }
}

const busy = running();
const answering = await portalAnswers();
if (busy.length || answering) {
  stop(
    'Stop the portal and the switch sync first -- both read the key, and must not write while it changes:\n' +
      `  sudo systemctl stop ${busy.length ? busy.join(' ') : 'phonesystem'}\n` +
      `Then run this again. Afterwards start them with:\n  sudo systemctl start ${busy.length ? busy.join(' ') : 'phonesystem'}\n` +
      'Phones stay registered while the portal is stopped; nothing new can be saved until it is back.',
  );
}

// ------------------------------------------------ does the key open it ---

const Database = createRequire(path.join(SERVER, 'package.json'))('better-sqlite3');
const db = new Database(settings.dbPath);
db.pragma('busy_timeout = 10000');
const mediaFiles = sealedFiles(Object.values(settings.media));

let targetKey = null;
if (useKeyFile) {
  let text = '';
  try {
    text = fs.readFileSync(useKeyFile, 'utf8').trim();
  } catch (err) {
    stop(`Cannot read ${useKeyFile} (${err.code || err.message}).`);
  }
  targetKey = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, 'hex') : null;
  if (!targetKey) stop(`${useKeyFile} does not hold a key: it must be 64 hex characters, as secret.key is.`);
}

if (!journal) {
  // Before anything changes, the key in use has to be the one the data is
  // on. A key that opens nothing -- the wrong file, a line the portal reads
  // differently -- would otherwise be rotated away and the data left
  // readable by no key at all.
  const scan = scanDatabase(db, current.key);
  const mediaState = { old: 0, neither: [] };
  for (const f of mediaFiles) {
    const w = fileOpensWith(f, current.key);
    if (w === 'old') mediaState.old++;
    else if (w === 'neither') mediaState.neither.push(f);
  }
  say(`  stored credentials: ${scan.opens} open with this key${scan.unreadable ? `, ${scan.unreadable} do not` : ''}`);
  say(`  sealed media files: ${mediaState.old} open with this key${mediaState.neither.length ? `, ${mediaState.neither.length} do not` : ''}`);
  if ((scan.unreadable && !scan.opens) || (mediaState.neither.length && !mediaState.old)) {
    stop(
      'The key in use opens none of what it should, so it is not the key this data is on. Nothing was changed.\n' +
        'Check server/.env and secret.key against the key bundle of your last backup (docs/backup-restore.md).',
    );
  }
  if ((scan.unreadable || mediaState.neither.length) && !args.includes('--accept-unreadable')) {
    for (const w of scan.where) say(`    does not open: ${w}`);
    for (const f of mediaState.neither.slice(0, 20)) say(`    does not open: ${f}`);
    stop(
      'Some values do not open with the key in use (listed above): they were damaged or written with another key\n' +
        'before now. Nothing was changed. Rotating leaves them exactly as they are; to go ahead anyway, add\n' +
        '--accept-unreadable.',
    );
  }
}

if (!doIt) {
  say('');
  say('Nothing is running that reads the key. With --yes this will:');
  say('  1. take a backup with scripts/backup.mjs (it keeps the old key in its key bundle),');
  say('  2. make a new key and re-encrypt every stored credential and every sealed media file,');
  say(`  3. put the new key in ${toEnv || current.source === 'env' ? 'server/.env as SECRET_KEY' : keyFile}.`);
  say(`Run: ${SELF} --yes${toEnv ? ' --to-env' : ''}`);
  process.exit(0);
}

// ----------------------------------------------------------------- backup ---

takeLock();
// Read again under the lock: a run that finished while this one was starting
// has changed what there is to do.
journal = readJournal();

let newKey;
if (!journal) {
  // A key file with no progress file beside it is from a run that stopped
  // before it moved anything (the progress file is written first): nothing
  // is on it, and it goes.
  fs.rmSync(nextFile, { force: true });
  say('');
  say('Taking a backup first...');
  const backup = spawnSync(process.execPath, [path.join(APP, 'scripts', 'backup.mjs')], { stdio: 'inherit', env: process.env });
  if (backup.status !== 0) stop('The backup did not finish, so the key was not changed. Fix what it reported and run this again.');
  newKey = targetKey ?? crypto.randomBytes(32);
  if (keyFingerprint(newKey) === keyFingerprint(current.key)) stop('That is the key already in use. Nothing was changed.');
  writeSecretFile(nextFile, newKey.toString('hex'), { like: fs.existsSync(keyFile) ? keyFile : settings.dbPath, mode: 0o600, exclusive: true });
  journal = {
    started: new Date().toISOString(),
    phase: 'database',
    to: toEnv || current.source === 'env' ? 'env' : 'file',
    oldFingerprint: keyFingerprint(current.key),
    newFingerprint: keyFingerprint(newKey),
  };
  writeJournal(journal);
} else {
  try {
    newKey = Buffer.from(fs.readFileSync(nextFile, 'utf8').trim(), 'hex');
  } catch {
    newKey = null;
  }
  if (!newKey || newKey.length !== 32 || keyFingerprint(newKey) !== journal.newFingerprint) {
    // The new key is already in place (the run stopped after installing it),
    // or it is gone. Which, is told by the key in use now.
    if (current.key && keyFingerprint(current.key) === journal.newFingerprint) {
      fs.rmSync(journalFile, { force: true });
      stop('The rotation had already finished; only its progress file was left, and it has been removed.', 0);
    }
    stop(
      `${nextFile} is missing or is not the key this rotation started with, so it cannot be finished safely.\n` +
        'Nothing more was changed. Restore the key from the backup taken when it started (docs/backup-restore.md).',
    );
  }
}

// Stopped after the new key was installed and before the tidying: the key in
// use is already the new one, so all that is left is to tidy.
if (current.key && keyFingerprint(current.key) === journal.newFingerprint) {
  if (journal.to === 'env') fs.rmSync(keyFile, { force: true });
  fs.rmSync(nextFile, { force: true });
  fs.rmSync(journalFile, { force: true });
  stop('The rotation had already installed the new key; what it left behind has been tidied. Nothing else to do.', 0);
}

// The key the data is on now. After an interruption that is still the one in
// use -- the new key is only installed as the last step.
const oldKey = current.key;
if (!oldKey || keyFingerprint(oldKey) !== journal.oldFingerprint) {
  stop('The key in use is not the one this rotation started from. Nothing more was changed. See docs/encryption.md.');
}

// --------------------------------------------------------------- database ---

say('');
say('Re-encrypting stored credentials...');
const dbTotals = rekeyDatabase(db, oldKey, newKey);
say(`  ${dbTotals.moved} moved, ${dbTotals.already} already on the new key, ${dbTotals.unreadable} unreadable with either`);
for (const w of dbTotals.where) say(`    unreadable: ${w}`);
journal.phase = 'media';
writeJournal(journal);

// ------------------------------------------------------------------ media ---

say('Re-encrypting sealed recordings, voicemail and faxes...');
const media = { moved: 0, already: 0, unreadable: 0, 'not-sealed': 0 };
const unreadableFiles = [];
for (const file of mediaFiles) {
  let result;
  try {
    result = rekeyFile(file, oldKey, newKey);
  } catch (err) {
    stop(`Could not rewrite ${file} (${err.code || err.message}). Fix that (a full disk, permissions) and run this again; it carries on.`);
  }
  media[result]++;
  if (result === 'unreadable' && unreadableFiles.length < 20) unreadableFiles.push(file);
}
say(`  ${media.moved} moved, ${media.already} already on the new key, ${media.unreadable} unreadable with either`);
for (const f of unreadableFiles) say(`    unreadable: ${f}`);
journal.phase = 'install';
writeJournal(journal);

// ---------------------------------------------------------------- install ---

// The key about to be installed must be the one this run holds and the one
// on disk beside it: anything else means something else wrote there.
let onDisk = '';
try {
  onDisk = fs.readFileSync(nextFile, 'utf8').trim();
} catch {}
if (onDisk !== newKey.toString('hex')) {
  stop(`${nextFile} no longer holds the key this run moved the data to. Nothing was installed. Do not delete it; see docs/encryption.md.`);
}

if (journal.to === 'env') {
  const before = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8') : '';
  writeSecretFile(ENV_FILE, setEnvLine(before, 'SECRET_KEY', newKey.toString('hex')), fs.existsSync(ENV_FILE) ? {} : { like: settings.dbPath, mode: 0o600 });
  // With the key in server/.env, a secret.key beside the database is no
  // longer read -- SECRET_KEY wins -- and leaving the old one there would be
  // leaving the old key on the data volume this was meant to take it off.
  fs.rmSync(keyFile, { force: true });
  fs.rmSync(nextFile, { force: true });
} else {
  // Written through a link rather than over it, so a key kept on another
  // volume stays there.
  writeSecretFile(keyFile, newKey.toString('hex'), { like: fs.existsSync(keyFile) ? keyFile : nextFile, mode: 0o600 });
  fs.rmSync(nextFile, { force: true });
}

const proof = proveKey(db, newKey);
db.close();
fs.rmSync(journalFile, { force: true });

say('');
say(`Done. The new key is in ${journal.to === 'env' ? 'server/.env (SECRET_KEY)' : keyFile}; fingerprint ${journal.newFingerprint}.`);
if (proof.state === 'proved') say(`Checked: ${proof.where} opens with the new key.`);
if (dbTotals.unreadable || media.unreadable) {
  say('Some values could not be opened with the old key either; they were left exactly as they were and listed above.');
}
say('');
say('Now:');
say('  sudo systemctl start phonesystem phonesystem-sync.timer phonesystem-apply.path phonesystem-backup.timer');
say('  sudo node scripts/asterisk-doctor.mjs');
say('  sudo node scripts/backup.mjs           # a backup with the new key in its key bundle');
say('and copy the new key bundle off this server, as after the first backup (docs/backup-restore.md).');
say('The old key is in the key bundle of the backup taken before this ran: keep that until you are sure.');
say('To undo, put that old key in a file and run this again with --use-key <file>: it moves everything');
say('back onto it, including the recordings, which restoring the backup would not.');
