import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { databasePath } from '../../server/src/lib/db-path.js';

/**
 * What scripts/backup.mjs, scripts/restore.mjs and the doctor's Backups
 * section share.
 *
 * A backup here is two files, written to two different places:
 *
 *   phonesystem-data-<when>.tar.gz   the database, the audit log, and the
 *                                    settings of this host that are not in git
 *   phonesystem-keys-<when>.tar.gz   data/secret.key and server/.env
 *
 * Two, because the database holds every SIP password, voicemail PIN and
 * trunk password encrypted with a key that is kept outside it (see
 * server/src/lib/secrets.js). A copy of the database with the key beside it
 * is every one of those in clear to whoever gets the copy; a copy without the
 * key anywhere is a database nobody can read them back from. So the key
 * travels, and travels separately.
 *
 * Nothing in this file imports the server's database module: that module
 * migrates whatever it opens and generates a key where it finds none, and a
 * backup or a check of one must change nothing.
 */

export const DATA_PREFIX = 'phonesystem-data-';
export const KEYS_PREFIX = 'phonesystem-keys-';
export const FORMAT = 'phonesystem-backup/1';

const MB = 1024 ** 2;
const GB = 1024 ** 3;
const DAY = 24 * 60 * 60 * 1000;

/** How old the last good backup may be before the doctor calls it a fault. */
export const STALE_AFTER_MS = 2 * DAY;

// ----------------------------------------------------------------- settings ---

/**
 * Every setting, with the default that is safe on the server as it is.
 *
 * None of them has to be set. `problems` is what was set and could not be
 * used, each with the default that was used in its place: a mistyped number
 * must not turn into "keep nothing".
 */
export function backupSettings({ env = process.env, serverDir }) {
  const problems = [];
  const text = (name) => String(env[name] ?? '').trim();
  const dir = (name, fallback) => {
    const set = text(name);
    return set ? path.resolve(serverDir, set) : fallback;
  };
  const count = (name, fallback, least) => {
    const set = text(name);
    if (!set) return fallback;
    if (/^\d+$/.test(set) && Number(set) >= least) return Number(set);
    problems.push(`${name}=${set} is not a whole number of at least ${least}; using ${fallback}`);
    return fallback;
  };
  const target = (name, tool) => {
    const set = text(name);
    if (!set) return '';
    // Handed to rsync or rclone as one argument, never through a shell. It
    // still must not be something either would take for an option.
    if (!/^[A-Za-z0-9_.@:/~+=,%[\]-]+$/.test(set) || set.startsWith('-')) {
      problems.push(`${name} is not a target rsync or rclone can be given (letters, digits and . _ @ : / ~ + = , % - only); nothing is sent there`);
      return '';
    }
    // Both tools take a name with no host or remote in it for a directory
    // on this server, and would copy every bundle there and report it sent:
    // a second copy on the same disk, inside whatever directory the timer
    // runs in, with the doctor saying the backups are offsite. A disk
    // mounted here is what BACKUP_DIR is for.
    if (tool === 'rsync' && !/^([A-Za-z0-9_.+-]+@)?([A-Za-z0-9_.-]+|\[[0-9A-Fa-f:.]+\]):/.test(set)) {
      problems.push(
        `${name}=${set} names no other machine, so rsync would copy the bundles to a directory on this server and call them sent. ` +
          'It must look like user@host:/directory (the colon is what makes it another machine); nothing is sent there. ' +
          'To keep the bundles on another disk mounted here, point BACKUP_DIR at it instead',
      );
      return '';
    }
    if (tool === 'rclone' && !/^[A-Za-z0-9_][A-Za-z0-9_.+@-]*:/.test(set)) {
      problems.push(
        `${name}=${set} names no rclone remote, so rclone would copy the bundles to a directory on this server and call them sent. ` +
          'It must look like remote:bucket/directory, with a remote made by sudo rclone config; nothing is sent there',
      );
      return '';
    }
    return set;
  };

  const minFree = text('BACKUP_MIN_FREE_MB');
  let minFreeBytes = null;
  if (minFree) {
    if (/^\d+$/.test(minFree)) minFreeBytes = Number(minFree) * MB;
    else problems.push(`BACKUP_MIN_FREE_MB=${minFree} is not a whole number of megabytes; using the default floor`);
  }

  const dbPath = databasePath(env, serverDir);
  const recordings = dir('RECORDINGS_DIR', path.join(serverDir, 'data', 'recordings'));
  const auditSet = text('AUDIT_LOG_FILE');

  return {
    problems,
    dataDir: dir('BACKUP_DIR', '/var/backups/phonesystem'),
    keyDir: dir('BACKUP_KEY_DIR', '/root/phonesystem-keys'),
    mediaDir: text('BACKUP_MEDIA_DIR') ? path.resolve(serverDir, text('BACKUP_MEDIA_DIR')) : '',
    keepDaily: count('BACKUP_KEEP_DAILY', 14, 1),
    keepWeekly: count('BACKUP_KEEP_WEEKLY', 8, 0),
    minFreeBytes,
    offsite: { rsync: target('BACKUP_OFFSITE_RSYNC', 'rsync'), rclone: target('BACKUP_OFFSITE_RCLONE', 'rclone') },
    keysOffsite: { rsync: target('BACKUP_KEYS_OFFSITE_RSYNC', 'rsync'), rclone: target('BACKUP_KEYS_OFFSITE_RCLONE', 'rclone') },
    statusFile: dir('BACKUP_STATUS_FILE', '/var/lib/phonesystem/backup-status.json'),
    // What is backed up, found the way the server finds it.
    dbPath,
    keyFile: path.join(path.dirname(dbPath), 'secret.key'),
    auditLog: /^(off|none|false|0)$/i.test(auditSet)
      ? ''
      : auditSet
        ? path.resolve(serverDir, '..', auditSet)
        : path.join(path.dirname(dbPath), 'audit.log'),
    asteriskEtc: text('ASTERISK_ETC') || '/etc/asterisk',
    media: {
      recordings,
      'recordings-archive': dir('RECORDINGS_ARCHIVE_DIR', path.join(recordings, '..', 'recordings-archive')),
      voicemail: dir('VOICEMAIL_DIR', path.join(serverDir, 'data', 'voicemail')),
      fax: dir('FAX_DIR', path.join(recordings, '..', 'fax')),
      // Pictures sent by text, files sent in team chat, and the papers of
      // number ports. Encrypted with the same key, so replacing the key has to
      // find them as well: one left behind can never be opened again.
      texting: dir(
        'TEXTING_MEDIA_DIR',
        fs.existsSync(path.join(recordings, '..', 'texting'))
          ? path.join(recordings, '..', 'texting')
          : path.join(path.dirname(dbPath), 'texting'),
      ),
      chat: dir('CHAT_MEDIA_DIR', path.join(path.dirname(dbPath), 'chat')),
      porting: dir('PORTING_DIR', path.join(path.dirname(dbPath), 'porting')),
      // The tax forms resellers sent (services/reseller-tax-forms.js).
      'reseller-forms': path.join(path.dirname(dbPath), 'reseller-forms'),
    },
  };
}

// -------------------------------------------------------------------- names ---

/** `20261209T031742Z`: sorts as text, and says when without a timezone to guess. */
export const stampOf = (date) => date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

export const STAMP = /(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/;

/** When a bundle or media copy was made, from its name; null if it is not one of ours. */
export function parseStamp(name) {
  const m = STAMP.exec(String(name));
  if (!m) return null;
  const at = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
  return Number.isNaN(at.getTime()) ? null : at;
}

export const bundleName = (prefix, stamp) => `${prefix}${stamp}.tar.gz`;

/** The finished bundles in a directory, newest first. Anything half-written is not one. */
export function listBundles(dir, prefix) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const shape = new RegExp(`^${prefix}\\d{8}T\\d{6}Z\\.tar\\.gz$`);
  return names
    .filter((name) => shape.test(name))
    .map((name) => {
      const file = path.join(dir, name);
      let bytes = 0;
      try {
        bytes = fs.statSync(file).size;
      } catch {}
      return { name, file, at: parseStamp(name), bytes };
    })
    .sort((a, b) => b.at - a.at);
}

// ---------------------------------------------------------------- retention ---

const pad = (n) => String(n).padStart(2, '0');
/** The day a copy belongs to, by this server's clock: the timer runs at night here, not in UTC. */
const dayOf = (at) => `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
/** The Monday of its week. */
const weekOf = (at) => {
  const monday = new Date(at.getFullYear(), at.getMonth(), at.getDate() - ((at.getDay() + 6) % 7));
  return dayOf(monday);
};

/**
 * Which copies to keep and which to remove.
 *
 * The newest copy of each of the last `keepDaily` days that have one, and
 * then the newest of each of the `keepWeekly` weeks before those. Days and
 * weeks that HAVE a copy, not days on the calendar: when backups stop for a
 * month, the copies from before it are still the last fourteen, and nothing
 * here removes them for being old.
 *
 * `protect` names copies that are kept whatever the count says -- the last
 * one known to be good. And the newest is always kept: there is no setting
 * that makes this return an empty list.
 */
export function retentionPlan(items, { keepDaily = 14, keepWeekly = 8, protect = [] } = {}) {
  const sorted = [...items].sort((a, b) => b.at - a.at);
  const keep = new Set(protect);
  if (sorted.length) keep.add(sorted[0].name);

  const days = new Set();
  const weeksWithADaily = new Set();
  for (const item of sorted) {
    const day = dayOf(item.at);
    if (days.has(day)) continue;
    if (days.size >= Math.max(1, keepDaily)) break;
    days.add(day);
    weeksWithADaily.add(weekOf(item.at));
    keep.add(item.name);
  }

  const weeks = new Set();
  for (const item of sorted) {
    if (days.has(dayOf(item.at))) continue;
    const week = weekOf(item.at);
    // A week one of the daily copies already stands for is not kept twice.
    if (weeksWithADaily.has(week) || weeks.has(week)) continue;
    if (weeks.size >= keepWeekly) break;
    weeks.add(week);
    keep.add(item.name);
  }

  return {
    keep: sorted.filter((i) => keep.has(i.name)),
    prune: sorted.filter((i) => !keep.has(i.name)),
  };
}

// --------------------------------------------------------------------- room ---

/** A size a person can read, down to kilobytes: a key bundle is a few of those. */
export function bytesText(bytes) {
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(bytes >= 10 * MB ? 0 : 1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Free and total bytes on the filesystem a path is on, or will be on once it is made. */
export function spaceAt(target) {
  let at = path.resolve(target);
  for (;;) {
    try {
      const st = fs.statfsSync(at);
      return { free: Number(st.bavail) * Number(st.bsize), total: Number(st.blocks) * Number(st.bsize) };
    } catch {
      const up = path.dirname(at);
      if (up === at) return null;
      at = up;
    }
  }
}

/**
 * What must still be free after a backup has been written.
 *
 * The larger of 2 GB and a twentieth of the filesystem, which is where the
 * doctor starts failing the disk: a backup must never be the thing that
 * takes the portal's sign-ins and every phone's registration down with a
 * full disk. BACKUP_MIN_FREE_MB replaces it.
 */
export const freeFloor = ({ total, minFreeBytes }) =>
  minFreeBytes ?? Math.max(2 * GB, Math.round(total * 0.05));

/**
 * Whether `need` bytes fit. `room` is spaceAt()'s answer; with none (statfs
 * refused) the answer is yes, because refusing every backup on a filesystem
 * that will not say how full it is would be worse than trying.
 */
export function fits({ need, room, minFreeBytes }) {
  if (!room) return { ok: true, floor: 0, free: null };
  const floor = freeFloor({ total: room.total, minFreeBytes });
  return { ok: room.free - need >= floor, floor, free: room.free, need };
}

/** Bytes under a path, links not followed; 0 for what is not there. */
export function bytesUnder(target) {
  let st;
  try {
    st = fs.lstatSync(target);
  } catch {
    return 0;
  }
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;
  let total = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(target);
  } catch {}
  for (const name of entries) total += bytesUnder(path.join(target, name));
  return total;
}

/** Whether two paths are the same directory, and whether one disk holds both. */
export function sameplace(a, b) {
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const ra = real(a);
  const rb = real(b);
  const inside = (x, y) => x === y || x.startsWith(y + path.sep);
  let sameFilesystem = false;
  try {
    sameFilesystem = fs.statSync(ra).dev === fs.statSync(rb).dev;
  } catch {}
  return { sameDirectory: inside(ra, rb) || inside(rb, ra), sameFilesystem };
}

// ---------------------------------------------------------------------- key ---

/** The AES key from what SECRET_KEY or secret.key holds, as server/src/lib/secrets.js derives it. */
export function keyBytes(value) {
  const text = String(value).trim();
  return /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, 'hex') : crypto.createHash('sha256').update(text).digest();
}

/**
 * A name for a key that is not the key: enough to say "the same one as last
 * time" or "not the one this database was written with", and no use to
 * anybody for anything else.
 */
export const keyFingerprint = (key) =>
  crypto.createHash('sha256').update('phonesystem key fingerprint\n').update(key).digest('hex').slice(0, 16);

/**
 * The key the portal would use, found the way it finds it: SECRET_KEY first,
 * then secret.key beside the database. `envValues` is what server/.env holds.
 *
 * Read, never made. The server generates a key where it finds none, which
 * is right for a first start and would be the unrecoverable move here.
 */
export function findKey({ envValues = {}, keyFile }) {
  const fromEnv = String(envValues.SECRET_KEY ?? '').trim();
  if (fromEnv) return { source: 'env', key: keyBytes(fromEnv) };
  let text;
  try {
    text = fs.readFileSync(keyFile, 'utf8');
  } catch (err) {
    return err.code === 'ENOENT' ? { source: 'none', key: null } : { source: 'unreadable', key: null, why: err.code || err.message };
  }
  const found = Buffer.from(text.trim(), 'hex');
  return found.length === 32 ? { source: 'file', key: found } : { source: 'invalid', key: null };
}

/**
 * The files server/.env points the mobile-app push settings at, when it
 * points at files rather than holding the key itself: the same reading as
 * server/src/services/push-provider.js (APNS_KEY with no BEGIN in it is a
 * path, FCM_SERVICE_ACCOUNT not starting with { is a path) and the same
 * resolveSecretPath rule (a relative path is measured from the .env's
 * directory). `to` is where each goes in the key bundle.
 */
export function pushKeyFiles(envValues = {}, envFile) {
  const out = [];
  const resolve = (given) => (path.isAbsolute(given) ? given : path.resolve(path.dirname(envFile), given));
  const apns = String(envValues.APNS_KEY ?? '').trim();
  if (apns && !apns.includes('BEGIN')) out.push({ setting: 'APNS_KEY', from: resolve(apns), to: 'push/APNS_KEY' });
  const fcm = String(envValues.FCM_SERVICE_ACCOUNT ?? '').trim();
  if (fcm && !fcm.startsWith('{')) out.push({ setting: 'FCM_SERVICE_ACCOUNT', from: resolve(fcm), to: 'push/FCM_SERVICE_ACCOUNT' });
  return out;
}

/** Opens one `enc:v1:` value. Throws when the key is not the one that wrote it. */
function openStored(stored, key) {
  const [iv, tag, body] = String(stored).slice('enc:v1:'.length).split(':');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]);
}

/** Every column the server encrypts: the list in encryptStoredSecrets, server/src/db/index.js. */
export const ENCRYPTED_COLUMNS = [
  ['devices', 'sip_password'],
  ['devices', 'provisioning_password'],
  ['tenants', 'provisioning_password'],
  ['redirect_accounts', 'access_key'],
  ['redirect_accounts', 'login_secret'],
  ['push_tokens', 'token'],
  ['voicemail_boxes', 'pin'],
  ['extensions', 'voicemail_pin'],
  ['trunks', 'password'],
  ['port_orders', 'account_pin'],
  ['reseller_payout_details', 'account_number'],
  ['reseller_tax_forms', 'tax_id'],
  ['connections', 'credential'],
  ['calendar_connections', 'credential'],
  ['connector_apps', 'client_secret'],
  ['connector_logins', 'answer'],
  ['connector_logins', 'verifier'],
  ['scim_people', 'attributes'],
  ['scim_people', 'held'],
];

/**
 * Proves a key goes with a database, by opening one stored credential with
 * it. What it opened is thrown away unread: the answer is only whether it
 * opened.
 *
 *   proved             one opened
 *   wrong-key          there are encrypted credentials and none opened
 *   nothing-encrypted  nothing in this database is encrypted, so there is
 *                      nothing to prove against
 */
export function proveKey(db, key) {
  let tried = 0;
  for (const [table, column] of ENCRYPTED_COLUMNS) {
    let row;
    try {
      row = db.prepare(`SELECT ${column} AS v FROM ${table} WHERE ${column} LIKE 'enc:v1:%' LIMIT 1`).get();
    } catch {
      continue; // a database from before the table or the column
    }
    if (!row) continue;
    tried++;
    if (!key) continue;
    try {
      openStored(row.v, key);
      return { state: 'proved', where: `${table}.${column}` };
    } catch {}
  }
  return { state: tried ? 'wrong-key' : 'nothing-encrypted' };
}

// ----------------------------------------------------------------- database ---

/** The whole of PRAGMA integrity_check: 'ok', or what it found. */
export function integrity(db) {
  const rows = db.pragma('integrity_check').map((r) => Object.values(r)[0]);
  return rows.length === 1 && rows[0] === 'ok' ? { ok: true, found: [] } : { ok: false, found: rows.slice(0, 5) };
}

/** What is in it, in the owner's words. A table that is not there counts as none. */
export function countsOf(db) {
  const n = (table) => {
    try {
      return db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
    } catch {
      return 0;
    }
  };
  return { accounts: n('tenants'), lines: n('extensions'), numbers: n('dids'), invoices: n('invoices') };
}

export const countsText = (c) =>
  `${c.accounts} account(s), ${c.lines} line(s), ${c.numbers} number(s), ${c.invoices} invoice(s)`;

/**
 * A copy of the live database at `to`, taken through SQLite, and SQLite's own
 * check of the copy. The one way anything here copies the database: the
 * nightly backup and the copy an update takes before it changes anything.
 *
 * Never a copy of the file. With a write-ahead log beside it the file is not
 * the database, and a copy taken while the portal writes can be one that
 * does not open. VACUUM INTO is one read transaction from start to finish:
 * what lands in `to` is the database as it stood at one instant, whatever
 * the portal writes meanwhile, and the portal is never made to wait.
 *
 * `inspect` is given the copy, open, for whatever else the caller wants to
 * know of it before it is closed; what it returns is returned beside
 * `checked`. A copy that fails the check is left where it is, for the caller
 * to say so and remove it.
 */
export function snapshotDatabase({ Database, from, to, inspect = () => ({}) }) {
  const live = new Database(from, { readonly: true, fileMustExist: true, timeout: 60_000 });
  try {
    live.prepare('VACUUM INTO ?').run(to);
  } finally {
    live.close();
  }
  fs.chmodSync(to, 0o600);

  // Opened for writing only because SQLite checks less through a read-only
  // handle; nothing is written to it.
  const copy = new Database(to, { fileMustExist: true });
  let found;
  try {
    found = { checked: integrity(copy), ...inspect(copy) };
  } finally {
    copy.close();
  }
  for (const side of ['-wal', '-shm', '-journal']) fs.rmSync(to + side, { force: true });
  return found;
}

export function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.allocUnsafe(1 << 20);
    for (let n; (n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0; ) hash.update(chunk.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

// -------------------------------------------------------------------- files ---

/**
 * Copies a file or a tree, keeping each thing's owner, mode and time, and
 * links as links.
 *
 * `skip(relative, stat)` returns why a path is left out, or nothing; what it
 * leaves out, and what could not be read, are reported to `left`. Owners are
 * kept where this process may set them (root) and are not an error where it
 * may not.
 */
export function copyTree(from, to, { skip = () => null, left = () => {}, relative = '' } = {}) {
  const done = { files: 0, bytes: 0 };
  let st;
  try {
    st = fs.lstatSync(from);
  } catch {
    return done;
  }
  const why = relative ? skip(relative, st) : null;
  if (why) {
    left(relative, why);
    return done;
  }
  const own = () => {
    try {
      fs.lchownSync(to, st.uid, st.gid);
    } catch {}
  };
  try {
    if (st.isSymbolicLink()) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.symlinkSync(fs.readlinkSync(from), to);
      own();
    } else if (st.isDirectory()) {
      fs.mkdirSync(to, { recursive: true });
      for (const name of fs.readdirSync(from).sort()) {
        const sub = copyTree(path.join(from, name), path.join(to, name), {
          skip, left, relative: relative ? `${relative}/${name}` : name,
        });
        done.files += sub.files;
        done.bytes += sub.bytes;
      }
      own();
      fs.chmodSync(to, st.mode & 0o7777);
      fs.utimesSync(to, st.atime, st.mtime);
    } else if (st.isFile()) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      own();
      fs.chmodSync(to, st.mode & 0o7777);
      fs.utimesSync(to, st.atime, st.mtime);
      done.files++;
      done.bytes += st.size;
    }
    // A socket, a device: not configuration, and not something tar should meet.
  } catch (err) {
    left(relative || from, `could not be read (${err.code || err.message})`);
  }
  return done;
}

/** A file put in place whole or not at all, with the mode it is to have from its first byte. */
export function writeFileAtomic(file, content, mode = 0o600) {
  const temp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(temp, 'w', mode);
  try {
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(temp, mode);
  fs.renameSync(temp, file);
}

// ---------------------------------------------------------------------- tar ---

/**
 * What a command this runs is given for an environment: where to find
 * programs and whose home it is, and nothing else. server/.env has been
 * read into this process by then, and tar, rsync and rclone have no business
 * inheriting the portal's credentials.
 */
export function plainEnv(env = process.env) {
  const out = { PATH: env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL: 'C' };
  for (const name of ['HOME', 'RCLONE_CONFIG', 'SSH_AUTH_SOCK']) if (env[name]) out[name] = env[name];
  return out;
}

function tar(args) {
  return execFileSync('tar', args, { encoding: 'utf8', env: plainEnv(), stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * MB });
}

/** Everything in `dir`, as one compressed file only its owner can read. */
export function packBundle(dir, file) {
  const partial = `${file}.partial`;
  fs.rmSync(partial, { force: true });
  // Made empty and private first, so there is no moment at which the file
  // exists with whatever mode tar's umask would have given it.
  fs.closeSync(fs.openSync(partial, 'w', 0o600));
  tar(['-czf', partial, '-C', dir, '.']);
  fs.chmodSync(partial, 0o600);
  const fd = fs.openSync(partial, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(partial, file);
  return fs.statSync(file).size;
}

/**
 * Unpacks a bundle into an empty directory.
 *
 * The names are read first and anything that would land outside the
 * directory is refused: a bundle is a file that has been somewhere else, and
 * is unpacked as root.
 */
export function unpackBundle(file, dir, { owners = false } = {}) {
  const names = tar(['-tzf', file]).split('\n').filter(Boolean);
  const outside = names.find((n) => n.startsWith('/') || n.split('/').includes('..'));
  if (outside) throw new Error(`${file} holds "${outside}", which would be written outside the directory it is unpacked into`);
  tar(['-xzf', file, '-C', dir, owners ? '--same-owner' : '--no-same-owner', '-p']);
  return names;
}

/** How large a bundle is once unpacked, from tar's own listing of it. */
export function unpackedBytes(file) {
  let total = 0;
  for (const line of tar(['-tvzf', file]).split('\n')) total += Number(/^\S+\s+\S+\s+(\d+)\s/.exec(line)?.[1] ?? 0);
  return total;
}

export function readManifest(dir) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'MANIFEST.json'), 'utf8'));
    return manifest && manifest.format === FORMAT ? manifest : null;
  } catch {
    return null;
  }
}

/** The commit the checkout is at, read from .git as a file: git itself refuses a repository root does not own. */
export function appCommit(app) {
  try {
    const head = fs.readFileSync(path.join(app, '.git', 'HEAD'), 'utf8').trim();
    const ref = /^ref: (.+)$/.exec(head)?.[1];
    if (!ref) return head.slice(0, 12);
    try {
      return fs.readFileSync(path.join(app, '.git', ref), 'utf8').trim().slice(0, 12);
    } catch {
      const packed = fs.readFileSync(path.join(app, '.git', 'packed-refs'), 'utf8');
      return new RegExp(`^([0-9a-f]+) ${ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm').exec(packed)?.[1].slice(0, 12) ?? '';
    }
  } catch {
    return '';
  }
}

// -------------------------------------------------------------------- media ---

export const MEDIA_STAMP = /^\d{8}T\d{6}Z$/;

/** The dated copies under the media destination, newest first, with whether each was finished. */
export function listMediaCopies(root) {
  let names;
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  return names
    .filter((name) => MEDIA_STAMP.test(name))
    .map((name) => ({
      name,
      dir: path.join(root, name),
      at: parseStamp(name),
      complete: fs.existsSync(path.join(root, name, '.complete')),
    }))
    .sort((a, b) => b.at - a.at);
}

/**
 * What a new copy of the recordings, voicemail and faxes would take.
 *
 * Each copy is a whole dated tree, and a file that has not changed since the
 * copy before is a hard link to it: the tree is complete on its own, an
 * unchanged recording costs a directory entry rather than its size again,
 * and removing an old copy never takes a file a newer one still needs. A
 * file the portal's retention has deleted is in the copies made before that
 * and in none made after, so it leaves the backups when those copies do.
 *
 * `sources` is { label: directory }. `previous` is the copies to link to,
 * the first that has the file winning: the last finished one, and then any
 * a stopped run left unfinished -- so that a first copy too large for one
 * night carries on the next night from where it got to.
 * secret.conf is left out of every tree: it is a mailbox PIN in clear, and
 * the sync writes it again from the database.
 */
export function planMedia({ sources, previous = [] }) {
  const plan = { files: [], bytesToCopy: 0, missing: [], links: 0, skipped: 0 };
  for (const [label, from] of Object.entries(sources)) {
    let st;
    try {
      st = fs.statSync(from);
    } catch {}
    if (!st?.isDirectory()) {
      plan.missing.push(label);
      continue;
    }
    const walk = (dir, relative) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        plan.skipped++;
        return;
      }
      for (const entry of entries) {
        const rel = relative ? `${relative}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, rel);
        } else if (entry.isFile() && entry.name !== 'secret.conf') {
          let file;
          try {
            file = fs.statSync(full);
          } catch {
            continue; // gone since the listing: retention, or a caller hanging up
          }
          let link = null;
          for (const copy of previous) {
            const before = path.join(copy, label, rel);
            try {
              const old = fs.statSync(before);
              if (old.isFile() && old.size === file.size && Math.floor(old.mtimeMs / 1000) === Math.floor(file.mtimeMs / 1000)) link = before;
            } catch {}
            if (link) break;
          }
          plan.files.push({ label, rel, from: full, size: file.size, atime: file.atime, mtime: file.mtime, link });
          if (link) plan.links++;
          else plan.bytesToCopy += file.size;
        } else {
          plan.skipped++; // a link or a socket: not a recording
        }
      }
    };
    walk(from, '');
  }
  return plan;
}

/** Carries a plan out into `target`, and marks the copy finished. */
export function runMedia({ plan, target, stamp }) {
  const done = { files: 0, copied: 0, linked: 0, bytesCopied: 0 };
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const made = new Set();
  for (const f of plan.files) {
    const to = path.join(target, f.label, f.rel);
    const parent = path.dirname(to);
    if (!made.has(parent)) {
      fs.mkdirSync(parent, { recursive: true });
      made.add(parent);
    }
    if (f.link) {
      try {
        fs.linkSync(f.link, to);
        done.linked++;
        done.files++;
        continue;
      } catch {
        // A filesystem that will not link: the file is copied like a new one.
      }
    }
    try {
      fs.copyFileSync(f.from, to);
      fs.utimesSync(to, f.atime, f.mtime);
    } catch (err) {
      if (err.code === 'ENOENT') continue; // deleted while this ran
      throw err;
    }
    done.copied++;
    done.files++;
    done.bytesCopied += f.size;
  }
  fs.writeFileSync(path.join(target, '.complete'), JSON.stringify({ stamp, ...done }) + '\n');
  return done;
}

// ------------------------------------------------------------------ offsite ---

/** The end of what a tool said, as one line short enough to keep. */
const lastWords = (text) =>
  String(text ?? '').replace(/[^\x20-\x7e\n]/g, '?').trim().split('\n').slice(-3).join(' / ').slice(-300);

const SSH = 'ssh -o BatchMode=yes -o ConnectTimeout=20';

/** A file at the far end, by its name: `remote:` and `host:` are a directory already, and take no slash. */
const farFile = (target, name) => (/[:/]$/.test(target) ? `${target}${name}` : `${target}/${name}`);

/** The tools' ways of doing the same three things: send, list, remove by name. */
const OFFSITE_TOOLS = {
  rsync: {
    send: (dir, target, pattern) =>
      ['-a', '--timeout=300', '--include', pattern, '--exclude', '*', '-e', SSH, `${dir}/`, target],
    // The trailing slash lists what is in the directory rather than the
    // directory itself; `host:` alone is already the far account's home.
    list: (target, pattern) =>
      ['--list-only', '--timeout=300', '--include', pattern, '--exclude', '*', '-e', SSH, target.endsWith(':') ? target : `${target.replace(/\/+$/, '')}/`],
    // An empty directory sent with --delete removes from the far end what
    // it does not have -- and the filter lets only the names given be
    // considered at all, so nothing else there can be removed.
    remove: (target, names, empty) => [[names, [
      '-r', '--delete', '--timeout=300', ...names.flatMap((n) => ['--include', `/${n}`]), '--exclude', '*', '-e', SSH, `${empty}/`, target,
    ]]],
  },
  rclone: {
    send: (dir, target, pattern) => ['copy', dir, target, '--include', pattern, '--contimeout', '30s', '--timeout', '5m', '--retries', '2'],
    list: (target, pattern) => ['lsf', target, '--files-only', '--include', pattern, '--contimeout', '30s', '--timeout', '5m'],
    remove: (target, names) => names.map((n) => [[n], ['deletefile', farFile(target, n), '--contimeout', '30s', '--timeout', '5m']]),
  },
};

/**
 * Sends the bundles in `dir` to each target, with a tool the owner installed
 * and set up: this repository holds no credential for either.
 *
 * Only this script's own bundles are sent, and nothing at the far end is
 * removed by the send. The far end is not made a mirror of this directory:
 * this directory is exactly what is lost or emptied when the server is
 * rebuilt or BACKUP_DIR is pointed at a new disk, and a mirror would then
 * remove every older copy from the one place that still had them.
 *
 * The far end is pruned on its own count instead, from a listing of what is
 * there: the same days and weeks as here (retentionPlan), never a bundle
 * this directory still holds, and never the newest. Without any pruning the
 * far disk fills, the sends start failing, and the copy that was meant to
 * survive this server stops being made. A listing or a removal that fails
 * removes nothing, and the bundles sent still count as sent. What does not
 * match the pattern is neither sent, listed nor removed.
 *
 * rsync runs ssh in batch mode, so a key that is not set up fails at once
 * and says so, where a password prompt would wait until the timer was killed.
 */
export function sendOffsite({ dir, prefix, targets, keepDaily = 14, keepWeekly = 8, timeoutMs = 3 * 60 * 60 * 1000 }) {
  const pattern = `${prefix}*.tar.gz`;
  const shape = new RegExp(`(?:^|\\s)(${prefix}\\d{8}T\\d{6}Z\\.tar\\.gz)$`);
  const run = (tool, args) =>
    execFileSync(tool, args, { env: plainEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, maxBuffer: 16 * MB });
  const why = (tool, err) =>
    err.code === 'ENOENT'
      ? `${tool} is not installed on this server`
      : err.code === 'ETIMEDOUT' || err.killed
        ? `${tool} was still running after ${span(timeoutMs)} and was stopped`
        : lastWords(err.stderr) || `${tool} failed (status ${err.status ?? '?'})`;
  const here = listBundles(dir, prefix).map((b) => b.name);

  return ['rsync', 'rclone'].filter((tool) => targets[tool]).map((tool) => {
    const target = targets[tool];
    const ways = OFFSITE_TOOLS[tool];
    try {
      run(tool, ways.send(dir, target, pattern));
    } catch (err) {
      return { tool, target, ok: false, detail: why(tool, err) };
    }
    const result = { tool, target, ok: true, detail: '', pruned: [], tidy: '' };
    let there;
    try {
      there = [...new Set(run(tool, ways.list(target, pattern)).split('\n').map((l) => shape.exec(l.trim())?.[1]).filter(Boolean))]
        .map((name) => ({ name, at: parseStamp(name) }));
    } catch (err) {
      result.tidy = `could not list what is there, so nothing there was removed (${why(tool, err)})`;
      return result;
    }
    const plan = retentionPlan(there, { keepDaily, keepWeekly, protect: here });
    const names = plan.prune.map((b) => b.name).filter((n) => !here.includes(n));
    if (!names.length) return result;
    let empty;
    try {
      if (tool === 'rsync') empty = fs.mkdtempSync(path.join(dir, '.staging-offsite-'));
      for (const [covers, args] of ways.remove(target, names, empty)) {
        run(tool, args);
        result.pruned.push(...covers);
      }
    } catch (err) {
      result.tidy = `could not remove the older copies there (${why(tool, err)}); they are kept`;
    } finally {
      if (empty) fs.rmSync(empty, { recursive: true, force: true });
    }
    return result;
  });
}

// ------------------------------------------------------------------- status ---

/** The status file, or why there is nothing to read from it. */
export function readStatus(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { state: err.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  try {
    const status = JSON.parse(text);
    return status && typeof status === 'object' ? { state: 'ok', status } : { state: 'invalid' };
  } catch {
    return { state: 'invalid' };
  }
}

/** "7 hours", "3 days": how long, to the nearest thing a person counts in. */
export function span(ms) {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (minutes < 90) return plural(minutes, 'minute');
  if (minutes < 48 * 60) return plural(Math.round(minutes / 60), 'hour');
  return plural(Math.round(minutes / 1440), 'day');
}

// ------------------------------------------------------------------- doctor ---

/**
 * The doctor's Backups section: what to say, given what was found.
 *
 * Read from the status file the backup writes, because the doctor is often
 * run as the service account and the bundles are root's: the status file is
 * the part anybody may read.
 *
 *   systemd   whether systemd answers here at all
 *   timer     { installed, active, state, since } -- `since` is when the timer
 *             was installed, for the two days before "never" is a fault
 *   read      readStatus()'s answer
 *   present   whether the file the status names is still there: true, false,
 *             or null when the directory could not be looked in
 *   settings  backupSettings()'s answer
 *   say       the commands to print: { backup, update, doc, doctor }
 */
export function backupChecks({ now = new Date(), systemd = true, timer = {}, read, present = null, settings, say: cmd }) {
  const out = [];
  const say = (level, name, detail, fix) => out.push({ level, name, detail, fix });
  const status = read.state === 'ok' ? read.status : null;
  const goodAt = status?.lastGood?.at ? new Date(status.lastGood.at) : null;
  const age = goodAt ? now - goodAt : null;
  const runNow = 'sudo systemctl start phonesystem-backup   (then: journalctl -u phonesystem-backup -n 40 --no-pager)';
  const failed = status && status.ok === false
    ? `the last attempt${status.finishedAt ? `, ${span(now - new Date(status.finishedAt))} ago,` : ''} failed: ${status.error || 'no reason was recorded'}`
    : '';

  // ---- the timer
  if (!systemd) {
    say('warn', 'Backup timer', 'no systemd here, so nothing is checked about when backups run',
      `Run it nightly from cron: 15 3 * * * root node ${cmd.backup}`);
  } else if (!timer.installed) {
    say('warn', 'Backup timer',
      'no backup timer is installed, so nothing takes a copy of the database unless somebody does it by hand',
      `${cmd.update} installs it -- ${cmd.doc} has the rest`);
  } else if (!timer.active) {
    say('bad', 'Backup timer', `the backup timer is installed but ${timer.state || 'not running'} -- no backup will be taken tonight`,
      'sudo systemctl enable --now phonesystem-backup.timer');
  } else {
    say('ok', 'Backup timer', 'installed and running: a backup is taken every night');
  }

  // ---- the last good backup
  const fresh = timer.installed && !(timer.since && now - new Date(timer.since) > STALE_AFTER_MS);
  if (read.state === 'unreadable' || read.state === 'invalid') {
    say('warn', 'Last backup', `${settings.statusFile} could not be read, so nothing is known about the last backup`,
      read.state === 'invalid' ? runNow : cmd.doctor);
  } else if (!goodAt) {
    const never = failed ? `no backup has ever succeeded -- ${failed}` : 'no backup has ever been taken';
    const cost = "losing this server would lose every customer's configuration, voicemail and billing history";
    if (timer.installed && !fresh) say('bad', 'Last backup', `${never} -- ${cost}`, runNow);
    else if (timer.installed) say('warn', 'Last backup', `${never}; the timer takes the first one tonight`, `To take it now: ${runNow}`);
    else say('warn', 'Last backup', `${never} -- ${cost}`, `${cmd.update} installs the nightly timer; to take one now: sudo node ${cmd.backup}`);
  } else if (present === false) {
    say('bad', 'Last backup',
      `the last good backup was ${span(age)} ago, and its file is gone: ${status.lastGood.file}`, runNow);
  } else if (age > STALE_AFTER_MS) {
    say(timer.installed ? 'bad' : 'warn', 'Last backup',
      `the last good backup is ${span(age)} old (${path.basename(status.lastGood.file || '')})${failed ? ` -- ${failed}` : ''}`,
      runNow);
  } else if (failed) {
    say('warn', 'Last backup', `${failed} -- the newest good one is ${span(age)} old`, runNow);
  } else {
    const c = status.lastGood.counts;
    say('ok', 'Last backup',
      `${span(age)} ago: ${path.basename(status.lastGood.file || '')}` +
        (status.lastGood.bytes ? ` (${bytesText(status.lastGood.bytes)}${c ? `; ${countsText(c)}` : ''})` : ''));
  }

  // ---- off this server
  const targets = [settings.offsite.rsync, settings.offsite.rclone].filter(Boolean);
  const sent = status?.offsite?.results ?? [];
  const refused = sent.filter((r) => !r.ok);
  const unusable = settings.problems.find((p) => /^BACKUP_OFFSITE_/.test(p));
  if (!targets.length && unusable) {
    say('warn', 'Backup offsite', `every copy is on this server: ${unusable}`,
      `Correct it in server/.env -- ${cmd.doc} says what each tool's target looks like`);
  } else if (!targets.length) {
    say('warn', 'Backup offsite',
      `every copy is on this server (${settings.dataDir}), and a backup on the same disk is lost with the disk`,
      `Set BACKUP_OFFSITE_RSYNC or BACKUP_OFFSITE_RCLONE in server/.env -- ${cmd.doc} says how to set either up`);
  } else if (refused.length) {
    say('warn', 'Backup offsite',
      `the last backup did not reach ${refused.map((r) => `${r.target} (${r.detail})`).join('; ')}` +
        (status.offsite.lastOkAt ? ` -- the last one that did was ${span(now - new Date(status.offsite.lastOkAt))} ago` : ' -- none ever has'),
      `${cmd.doc} has what each tool needs; then: ${runNow}`);
  } else if (!sent.length) {
    say('warn', 'Backup offsite', `set to ${targets.join(' and ')}, and nothing has been sent there yet`, runNow);
  } else {
    say('ok', 'Backup offsite', `the last backup was sent to ${sent.map((r) => r.target).join(' and ')}`);
  }

  // ---- the key, apart from what it unlocks
  const keys = status?.keys;
  const copied = keys?.copiedOffServer;
  const copyIt =
    `Copy the newest file in ${settings.keyDir} somewhere that is not this server (a password manager, a USB stick in a drawer), ` +
    `then tell the doctor: sudo node ${cmd.backup} --keys-copied   -- or set BACKUP_KEYS_OFFSITE_RSYNC and it is sent every night`;
  if (keys?.proof === 'wrong-key') {
    say('bad', 'Backup key',
      keys.keySource === 'none'
        ? 'the database holds encrypted credentials and no key for them was found in server/.env or beside the database, so the key bundle has none either'
        : 'the encryption key on this server does not open the credentials stored in the database, so the key bundle does not either',
      keys.keySource === 'none'
        ? 'If the portal is given SECRET_KEY some other way (an Environment= line in its unit), put it in server/.env, where the key bundle is made from'
        : 'See "Encryption key" above: restore the secret.key or SECRET_KEY that wrote this database');
  } else if (keys && keys.state !== 'written') {
    say('bad', 'Backup key',
      `the key bundle was not written (${keys.why || 'no reason was recorded'}) -- a database restored without its key cannot ` +
        'give back a SIP password, a voicemail PIN or a sealed recording',
      runNow);
  } else if (sameplace(settings.dataDir, settings.keyDir).sameDirectory || keys?.sameDirectory) {
    say('warn', 'Backup key',
      `the key bundle is kept with the data it unlocks (${settings.keyDir}) -- whoever copies one copies both`,
      'Set BACKUP_KEY_DIR in server/.env to a directory that is not inside BACKUP_DIR (the default is /root/phonesystem-keys)');
  } else if (keys?.sameFilesystem && !copied) {
    say('warn', 'Backup key',
      `the key bundle (${settings.keyDir}) is on the same disk as the data bundles and has not been copied off this server ` +
        '-- lose the disk and the offsite copies of the data are all there is, with nothing to open their passwords',
      copyIt);
  } else if (keys) {
    say('ok', 'Backup key',
      `kept apart from the data, in ${settings.keyDir}` +
        (copied ? `, and copied off this server (${copied.how}, ${span(now - new Date(copied.at))} ago)` : ''));
  }

  // ---- recordings, voicemail and faxes
  const media = status?.media;
  if (!settings.mediaDir) {
    say('warn', 'Backup media',
      'call recordings, voicemail and faxes are NOT backed up: no destination is named for them',
      `Set BACKUP_MEDIA_DIR in server/.env to a directory on another disk or a mounted share -- ${cmd.doc} says what it holds and how large it gets`);
  } else if (!media || media.state === 'not-configured') {
    say('warn', 'Backup media', `BACKUP_MEDIA_DIR is ${settings.mediaDir}, and nothing has been copied there yet`, runNow);
  } else if (media.state !== 'copied') {
    say('warn', 'Backup media',
      `recordings, voicemail and faxes were not copied last time: ${media.why || media.state}` +
        (media.lastOkAt ? ` -- the last copy was ${span(now - new Date(media.lastOkAt))} ago` : ''),
      runNow);
  } else if (media.sameFilesystem) {
    say('warn', 'Backup media',
      `recordings, voicemail and faxes are copied to ${settings.mediaDir}, which is on the same disk they are on`,
      'Point BACKUP_MEDIA_DIR at another disk or a mounted share');
  } else {
    say('ok', 'Backup media',
      `recordings, voicemail and faxes are copied to ${settings.mediaDir} (${media.files} file(s), ${media.copied} new last time)`);
  }

  return out;
}
