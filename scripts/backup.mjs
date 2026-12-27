#!/usr/bin/env node
/**
 * Takes a backup of this deployment.
 *
 *   sudo node scripts/backup.mjs                 # what the nightly timer runs
 *   sudo node scripts/backup.mjs --keys-copied   # "I have put the key bundle somewhere else"
 *
 * Until this existed nothing copied the database at all: losing the one
 * server lost every customer's configuration, voicemail and billing history.
 * docs/backup-restore.md is the owner's side of it -- what is kept, where,
 * for how long, and how to get it back.
 *
 * What a run writes:
 *
 *   the data bundle   BACKUP_DIR (/var/backups/phonesystem). A snapshot of
 *                     the database taken through SQLite while the portal
 *                     runs -- never a copy of the file, which with a
 *                     write-ahead log beside it is not the database -- and
 *                     kept only once it has passed SQLite's own integrity
 *                     check. With it: the audit log, the switch's
 *                     hand-installed configuration, and the settings of this
 *                     host that a rebuild needs and git does not have.
 *   the key bundle    BACKUP_KEY_DIR (/root/phonesystem-keys), somewhere
 *                     else on purpose: data/secret.key and server/.env. The
 *                     database's stored passwords open only with that key,
 *                     so it has to exist somewhere, and must not sit in the
 *                     same file as what it opens.
 *   media             recordings, voicemail and faxes -- only when
 *                     BACKUP_MEDIA_DIR names somewhere for them. They can be
 *                     many times the size of everything else, and where they
 *                     go is the owner's decision.
 *   offsite           the bundles, sent with rsync or rclone to a target
 *                     the owner has set up, when one is named.
 *   the status file   BACKUP_STATUS_FILE (/var/lib/phonesystem/
 *                     backup-status.json): when it ran, what it wrote, what
 *                     it left out and why. The doctor reads it.
 *
 * Every setting is optional; server/.env.example lists them.
 *
 * It exits non-zero only when no usable data bundle came of the run. A key
 * bundle, media or an offsite send that failed is said, loudly, and recorded
 * in the status file for the doctor -- but the database is backed up, and
 * systemd is not told the run failed.
 *
 * The disk filling up has taken this deployment down before, so nothing here
 * writes without measuring first: a backup that would leave the filesystem
 * below its floor is refused, old copies are pruned to a fixed count, and a
 * run that dies leaves nothing behind that the next one does not remove.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { loadEnv } from './lib/load-env.mjs';
import { parseCertificate } from './lib/certificates.mjs';
import {
  DATA_PREFIX, FORMAT, KEYS_PREFIX, appCommit, backupSettings, bundleName, bytesText, bytesUnder, copyTree,
  countsOf, countsText, findKey, fits, keyFingerprint, listBundles, listMediaCopies, packBundle,
  planMedia, proveKey, pushKeyFiles, readStatus, retentionPlan, runMedia, sameplace, sendOffsite, sha256File, snapshotDatabase, spaceAt,
  stampOf, writeFileAtomic,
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
  console.error(`The app's dependencies are not installed under ${APP}, so the database cannot be opened and no backup was taken.`);
  console.error('Install them, as the account that owns the checkout, then run this again:');
  console.error(`  cd ${APP} && sudo -u phonesystem npm ci`);
  process.exit(1);
}
// Both overridable so this can be run against a scratch directory, and not
// only ever for the first time on the live server: which .env is read, and
// what stands in for / when the host's own settings are collected.
const ENV_FILE = process.env.PHONESYSTEM_ENV_FILE || path.join(SERVER, '.env');
const HOST_ROOT = process.env.PHONESYSTEM_HOST_ROOT || '/';

const say = (line = '') => console.log(line);
const SELF = `sudo node ${path.join(APP, 'scripts', 'backup.mjs')}`;
const DOC = path.join(APP, 'docs', 'backup-restore.md');

const args = process.argv.slice(2);
if (args.some((a) => !['--keys-copied'].includes(a))) {
  say('Usage:');
  say(`  ${SELF}                 take a backup now`);
  say(`  ${SELF} --keys-copied   record that the newest key bundle has been copied off this server`);
  say(`What is backed up and how to restore it: ${DOC}`);
  process.exit(args.includes('--help') || args.includes('-h') ? 0 : 2);
}

let fileEnv;
try {
  fileEnv = loadEnv(ENV_FILE);
} catch (err) {
  say(`Cannot read ${ENV_FILE} (${err.code || err.message}), which says where the database is.`);
  say(`It holds credentials and only the service account and root may read it. Run this as root:`);
  say(`  ${SELF}`);
  process.exit(1);
}

const settings = backupSettings({ env: process.env, serverDir: SERVER });
const ACK_FILE = path.join(path.dirname(settings.statusFile), 'backup-keys-copied.json');
const started = new Date();
const stamp = stampOf(started);
const previous = readStatus(settings.statusFile).status ?? null;
const key = findKey({ envValues: fileEnv, keyFile: settings.keyFile });
const fingerprint = key.key ? keyFingerprint(key.key) : '';

/** A failure with something to say to the owner, as opposed to a bug. */
class Stop extends Error {
  constructor(message, { refused = false } = {}) {
    super(message);
    this.refused = refused;
  }
}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

function writeStatus(status) {
  try {
    fs.mkdirSync(path.dirname(settings.statusFile), { recursive: true, mode: 0o755 });
    // Readable by anybody: the doctor is often run as the service account,
    // and there is nothing in it but times, sizes and file names.
    writeFileAtomic(settings.statusFile, JSON.stringify(status, null, 2) + '\n', 0o644);
    return true;
  } catch (err) {
    say(`Could not write ${settings.statusFile} (${err.code || err.message}), so the doctor will not know about this run.`);
    return false;
  }
}

// --------------------------------------------------------- --keys-copied ---

if (args.includes('--keys-copied')) {
  const newest = listBundles(settings.keyDir, KEYS_PREFIX)[0];
  if (!fingerprint || !newest) {
    say(!fingerprint
      ? 'There is no encryption key on this server to have copied (no SECRET_KEY in server/.env, no secret.key beside the database).'
      : `There is no key bundle in ${settings.keyDir} yet. Take a backup first:`);
    if (fingerprint) say(`  ${SELF}`);
    process.exit(1);
  }
  const ack = { fingerprint, at: new Date().toISOString(), bundle: newest.name };
  fs.mkdirSync(path.dirname(ACK_FILE), { recursive: true, mode: 0o755 });
  writeFileAtomic(ACK_FILE, JSON.stringify(ack, null, 2) + '\n', 0o644);
  if (previous?.keys && previous.keys.fingerprint === fingerprint) {
    writeStatus({ ...previous, keys: { ...previous.keys, copiedOffServer: { how: 'by hand', at: ack.at } } });
  }
  say(`Recorded: the encryption key (as in ${newest.file}) has been copied off this server.`);
  say('The doctor stops asking, and asks again if the key ever changes. server/.env is in that bundle too:');
  say('copy the newest bundle again after you change a setting you would not want to work out twice.');
  process.exit(0);
}

// ------------------------------------------------------------- one at a time ---

/** Refuses a second run over the first. A lock from a run that died is taken over. */
function lock(dir) {
  const file = path.join(dir, '.backup.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => fs.rmSync(file, { force: true });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let alive = false;
      try {
        const pid = Number(fs.readFileSync(file, 'utf8'));
        const fresh = Date.now() - fs.statSync(file).mtimeMs < 12 * 60 * 60 * 1000;
        if (pid > 0 && fresh) {
          try {
            process.kill(pid, 0);
            alive = true;
          } catch (e) {
            alive = e.code === 'EPERM';
          }
        }
      } catch {}
      if (alive) return null;
      fs.rmSync(file, { force: true });
    }
  }
  return null;
}

/** Removes what a run that died left half-made. Only ever this script's own names. */
function sweep(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {}
  for (const name of names) {
    if (/^\.staging-/.test(name) || /\.tar\.gz\.partial$/.test(name)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
}

/**
 * Removes an old copy, and says so rather than stopping when it cannot be
 * removed -- somebody made it immutable to keep that night, a disk went
 * read-only. Pruning happens after the new bundle is written, and a throw
 * there used to end the run with no key bundle, no copy offsite and no
 * status file, every night, while good bundles went on being written.
 * A bundle is a file and is removed as one: never a directory tree.
 */
const notRemoved = [];
function removeOld(target, what, { recursive = false } = {}) {
  try {
    fs.rmSync(target, { recursive, force: true });
    return true;
  } catch (err) {
    notRemoved.push(`${what} could not be removed, and is still there: ${target} (${err.code || err.message})`);
    return false;
  }
}

/** What was left out of a tree, as a few lines however many files it was. */
function grouped(left) {
  const by = new Map();
  for (const [what, why] of left) by.set(why, [...(by.get(why) ?? []), what]);
  return [...by].map(([why, what]) => ({ why, count: what.length, examples: what.slice(0, 5) }));
}

// ---------------------------------------------------------- the data bundle ---

/**
 * The host's own settings that a rebuild needs and git does not hold: each
 * path, and for a directory optionally which of the names in it.
 *
 * What is NOT here is as deliberate. /etc/letsencrypt/live and archive hold
 * the certificates' private keys: certbot issues new ones on a new host, and
 * the manifest records which names there were. deploy/ is in git. Anything
 * to do with high availability (keepalived, litestream) is the standby's own.
 */
const HOST_PATHS = [
  ['etc/nginx/nginx.conf'], ['etc/nginx/conf.d'], ['etc/nginx/default.d'],
  ['etc/fail2ban/jail.local'], ['etc/fail2ban/fail2ban.local'], ['etc/fail2ban/jail.d'],
  ['etc/fail2ban/filter.d', /^phonesystem-/],
  ['etc/systemd/system', /^(phonesystem|asterisk)[^/]*\.(service|timer|path)(\.d)?$/],
  ['etc/logrotate.d', /^(phonesystem|asterisk)/],
  ['etc/cron.hourly', /^phonesystem/],
  ['etc/letsencrypt/renewal'], ['etc/letsencrypt/renewal-hooks'], ['etc/letsencrypt/cli.ini'],
  ['etc/firewalld/zones'], ['etc/firewalld/direct.xml'], ['etc/firewalld/firewalld.conf'],
  ['etc/sudoers.d', /^phonesystem/],
  ['var/lib/phonesystem/repeat-jail-since'],
];

function hostFiles() {
  const out = [];
  for (const [relative, names] of HOST_PATHS) {
    const full = path.join(HOST_ROOT, relative);
    if (!names) {
      if (fs.existsSync(full)) out.push(relative);
      continue;
    }
    let entries = [];
    try {
      entries = fs.readdirSync(full);
    } catch {}
    for (const name of entries.sort()) if (names.test(name)) out.push(`${relative}/${name}`);
  }
  return out;
}

/**
 * Whether a switch configuration file has a password in clear: a line that
 * sets password, secret or md5_cred to something, the way Asterisk's own
 * files do (`password=`, `secret =`, `md5_cred=>`). A commented-out line
 * does not count. A file too large to look through is taken to have one,
 * which only moves it to the bundle that is kept closer.
 */
function holdsPassword(file, st) {
  if (st.size > 4 * 1024 * 1024) return true;
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return false; // copyTree says it could not be read
  }
  return /^[ \t]*(?:password|secret|md5_cred|auth_password|passwd)[ \t]*=>?[ \t]*[^\s;]/im.test(text);
}

/** Which certificates there were, by name and date, with the keys left where they are. */
function certificates() {
  const live = path.join(HOST_ROOT, 'etc/letsencrypt/live');
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(live);
  } catch {}
  for (const name of names.sort()) {
    try {
      const cert = parseCertificate(fs.readFileSync(path.join(live, name, 'fullchain.pem'), 'utf8'));
      if (cert) out.push({ lineage: path.join('/etc/letsencrypt/live', name), names: cert.names, notAfter: cert.notAfter });
    } catch {}
  }
  return out;
}

function dataBundle(forKeys) {
  let dbBytes;
  try {
    dbBytes = fs.statSync(settings.dbPath).size;
  } catch (err) {
    throw new Stop(
      `there is no database at ${settings.dbPath} (${err.code || err.message}) -- DB_PATH in ${ENV_FILE} says where it is, ` +
        'and root has to run this to read that file',
    );
  }
  dbBytes += bytesUnder(`${settings.dbPath}-wal`);
  const host = hostFiles();
  const others =
    bytesUnder(settings.auditLog) + bytesUnder(settings.asteriskEtc) +
    host.reduce((n, relative) => n + bytesUnder(path.join(HOST_ROOT, relative)), 0);

  fs.mkdirSync(settings.dataDir, { recursive: true, mode: 0o700 });
  sweep(settings.dataDir);

  // Twice over: the snapshot and the compressed bundle are both on this
  // disk for a moment, and a database of ciphertext hardly compresses.
  const room = fits({ need: 2 * (dbBytes + others), room: spaceAt(settings.dataDir), minFreeBytes: settings.minFreeBytes });
  if (!room.ok) {
    throw new Stop(
      `there is ${bytesText(room.free)} free where ${settings.dataDir} is, and this backup needs up to ${bytesText(room.need)} ` +
        `and must leave ${bytesText(room.floor)} free -- nothing was written, and no older backup was removed. ` +
        'Free some space, or point BACKUP_DIR in server/.env at a disk with room',
      { refused: true },
    );
  }

  const staging = path.join(settings.dataDir, `.staging-${stamp}`);
  fs.mkdirSync(staging, { mode: 0o700 });
  try {
    // ---- the database, as SQLite sees it
    const snapshot = path.join(staging, 'phonesystem.db');
    const { checked, counts, proof } = snapshotDatabase({
      Database,
      from: settings.dbPath,
      to: snapshot,
      inspect: (copy) => ({ counts: countsOf(copy), proof: proveKey(copy, key.key) }),
    });
    if (!checked.ok) {
      throw new Stop(
        `the copy of the database failed SQLite's integrity check (${checked.found.join('; ')}), so it was not kept. ` +
          `The live database may be damaged: ${DOC} has what to do`,
      );
    }

    // ---- the audit log
    let audit = { included: false, why: 'AUDIT_LOG_FILE turns the file copy off' };
    if (settings.auditLog) {
      try {
        fs.copyFileSync(settings.auditLog, path.join(staging, 'audit.log'));
        fs.chmodSync(path.join(staging, 'audit.log'), 0o600);
        audit = { included: true, bytes: fs.statSync(path.join(staging, 'audit.log')).size, source: settings.auditLog };
      } catch (err) {
        audit = {
          included: false,
          why: err.code === 'ENOENT' ? `there is none at ${settings.auditLog} yet` : `${settings.auditLog}: ${err.code || err.message}`,
        };
      }
    }

    // ---- the switch's configuration
    //
    // Everything in /etc/asterisk but what holds a password. The files the
    // sync writes with passwords in them are every phone's SIP password in
    // clear, which is exactly what the split between the two bundles keeps
    // out of this one; the sync writes them again from the database within
    // a minute of a restore, and a temporary file it left half-written is
    // one of those under another name. keys/ is the certificate's private
    // key. Any other file with a password line -- manager.conf's AMI
    // password, the 911 trunk's carrier password in pjsip-emergency.conf,
    // a trunk somebody typed in by hand -- goes to the key bundle instead,
    // decided by what is in it rather than by a list of names that the next
    // hand-installed file would not be on.
    const left = [];
    const asterisk = copyTree(settings.asteriskEtc, path.join(staging, 'asterisk'), {
      skip: (relative, st) => {
        if (relative === 'keys') return 'TLS private keys -- certbot issues them again and the update copies them back';
        if (/\.tmp-\d+$/.test(relative)) return 'a temporary file the sync left half-written -- the sync writes the real one again';
        if (/^pjsip\.d\/tenant-[^/]*\.conf$/.test(relative) || ['pjsip.d/trunks.conf', 'pjsip.d/portal-probe.conf', 'voicemail.conf'].includes(relative)) {
          return 'written by the sync from the database, with passwords in clear -- the sync writes it again';
        }
        const toKeys = () => forKeys.push({ from: path.join(settings.asteriskEtc, relative), to: path.join('asterisk', relative) });
        if (/^manager\.conf/.test(relative)) {
          toKeys();
          return 'holds the AMI password -- it is in the key bundle';
        }
        if (st.isFile() && holdsPassword(path.join(settings.asteriskEtc, relative), st)) {
          toKeys();
          return 'holds a password in clear -- it is in the key bundle';
        }
        return null;
      },
      left: (what, why) => left.push([`asterisk/${what}`, why]),
    });

    // ---- this host's own settings
    const hostDone = { files: 0, bytes: 0 };
    for (const relative of host) {
      const sub = copyTree(path.join(HOST_ROOT, relative), path.join(staging, 'host', relative), {
        relative,
        skip: (what, st) => {
          // A unit that hands the portal its key on an Environment= line is
          // the key. It goes where the key goes.
          if (!st.isFile() || !what.startsWith('etc/systemd/') || st.size > 1024 * 1024) return null;
          let text = '';
          try {
            text = fs.readFileSync(path.join(HOST_ROOT, what), 'utf8');
          } catch {}
          if (!/SECRET_KEY/.test(text)) return null;
          forKeys.push({ from: path.join(HOST_ROOT, what), to: path.join('host', what) });
          return 'sets SECRET_KEY -- it is in the key bundle';
        },
        left: (what, why) => left.push([`host/${what}`, why]),
      });
      hostDone.files += sub.files;
      hostDone.bytes += sub.bytes;
    }

    const manifest = {
      format: FORMAT,
      kind: 'data',
      stamp,
      createdAt: started.toISOString(),
      host: os.hostname(),
      app: { path: APP, commit: appCommit(APP) },
      database: {
        file: 'phonesystem.db', source: settings.dbPath, bytes: fs.statSync(snapshot).size,
        sha256: sha256File(snapshot), integrity: 'ok', counts,
      },
      key: { fingerprint, proof: proof.state },
      auditLog: audit,
      asterisk: { source: settings.asteriskEtc, files: asterisk.files },
      hostFiles: { root: HOST_ROOT, paths: host, files: hostDone.files },
      certificates: certificates(),
      media: settings.media,
      leftOut: grouped(left),
    };
    fs.writeFileSync(path.join(staging, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });

    const file = path.join(settings.dataDir, bundleName(DATA_PREFIX, stamp));
    const bytes = packBundle(staging, file);
    return { file, bytes, counts, proof: proof.state, audit, leftOut: manifest.leftOut, freeBefore: room.free };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

// ----------------------------------------------------------- the key bundle ---

function keyBundle(forKeys) {
  fs.mkdirSync(settings.keyDir, { recursive: true, mode: 0o700 });
  sweep(settings.keyDir);
  const staging = path.join(settings.keyDir, `.staging-${stamp}`);
  fs.mkdirSync(staging, { mode: 0o700 });
  try {
    const holds = [];
    const put = (from, to) => {
      try {
        fs.mkdirSync(path.dirname(path.join(staging, to)), { recursive: true });
        fs.copyFileSync(from, path.join(staging, to));
        fs.chmodSync(path.join(staging, to), 0o600);
        holds.push(to);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    };
    put(settings.keyFile, 'secret.key');
    put(ENV_FILE, 'server.env');
    for (const extra of forKeys) put(extra.from, extra.to);
    // The mobile apps' push keys, where server/.env names them by path: a
    // copy of server/.env without them is a rebuilt portal whose apps stop
    // ringing while closed, and Apple lets a .p8 be downloaded only once.
    const restoresTo = { 'secret.key': settings.keyFile, 'server.env': path.join(SERVER, '.env') };
    const pushMissing = [];
    for (const push of pushKeyFiles(fileEnv, ENV_FILE)) {
      put(push.from, push.to);
      if (holds.includes(push.to)) restoresTo[push.to] = push.from;
      else pushMissing.push(`${push.setting} names ${push.from}, and there is no file there`);
    }

    const manifest = {
      format: FORMAT,
      kind: 'keys',
      stamp,
      createdAt: started.toISOString(),
      host: os.hostname(),
      holds,
      // Which of the two the portal reads its key from, so a restore knows
      // where to look -- and that there was none, if there was none.
      key: {
        fingerprint,
        source: key.source === 'env' ? 'SECRET_KEY in server.env' : key.source === 'file' ? 'secret.key' : 'none found',
      },
      restoresTo,
    };
    fs.writeFileSync(path.join(staging, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    const file = path.join(settings.keyDir, bundleName(KEYS_PREFIX, stamp));
    const bytes = packBundle(staging, file);
    return { file, bytes, holds, pushMissing };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

// -------------------------------------------------------------------- media ---

function media() {
  const before = previous?.media ?? {};
  const fail = (state, why) => {
    say(`NOT COPIED this time: call recordings, voicemail and faxes -- ${why}.`);
    return { state, why, dir: settings.mediaDir, lastOkAt: before.lastOkAt ?? null };
  };
  for (const [label, source] of Object.entries(settings.media)) {
    if (fs.existsSync(source) && sameplace(source, settings.mediaDir).sameDirectory) {
      return fail('failed', `BACKUP_MEDIA_DIR (${settings.mediaDir}) is inside the ${label} directory, or holds it (${source}): name a directory of its own`);
    }
  }
  // Never made here. BACKUP_MEDIA_DIR is a disk or a share, and one that is
  // not mounted is an empty directory on the system disk, or none: made and
  // filled, it takes the system disk down to the floor with a copy of every
  // recording, after which the database backup is refused for want of room
  // every night -- and the copy is hidden under the mount point once the
  // share is back.
  let isDir = false;
  try {
    isDir = fs.statSync(settings.mediaDir).isDirectory();
  } catch {}
  if (!isDir) {
    return fail('missing',
      `BACKUP_MEDIA_DIR is ${settings.mediaDir}, and there is no directory there. If it is on a disk or a share, that is not ` +
        `mounted; mount it and the next backup copies them. If it is a new directory, make it once -- sudo mkdir -m 700 ${settings.mediaDir} -- ` +
        'and the next backup copies them');
  }
  try {
    // A copy a stopped run left unfinished is not a backup, but the files
    // in it are real: this run links to them instead of copying them again,
    // and then it goes.
    const copies = listMediaCopies(settings.mediaDir);
    const last = copies.find((c) => c.complete);
    const [unfinished, ...older] = copies.filter((c) => !c.complete);
    // Only the newest unfinished one: night after night of stopped runs
    // must not leave a directory behind each.
    for (const copy of older) removeOld(copy.dir, 'an unfinished copy of the recordings', { recursive: true });

    const plan = planMedia({ sources: settings.media, previous: [last, unfinished].filter(Boolean).map((c) => c.dir) });
    // On the disk the data bundles are written to, the recordings may not
    // take the room tomorrow night's database backup needs: that is the
    // backup that matters most, and it would be refused every night after.
    // Room is kept back for it -- twice the database, as dataBundle measures.
    const besideData = sameplace(settings.mediaDir, settings.dataDir).sameFilesystem;
    const reserve = besideData ? 2 * (bytesUnder(settings.dbPath) + bytesUnder(`${settings.dbPath}-wal`)) : 0;
    const room = fits({ need: plan.bytesToCopy + reserve, room: spaceAt(settings.mediaDir), minFreeBytes: settings.minFreeBytes });
    if (!room.ok) {
      return fail('refused',
        `there is ${bytesText(room.free)} free where ${settings.mediaDir} is, the new and changed files come to ` +
          `${bytesText(plan.bytesToCopy)}, ` +
          (reserve ? `${bytesText(reserve)} is kept back for the next database backup on the same disk, ` : '') +
          `and ${bytesText(room.floor)} must stay free`);
    }
    const done = runMedia({ plan, target: path.join(settings.mediaDir, stamp), stamp });
    if (unfinished) removeOld(unfinished.dir, 'an unfinished copy of the recordings', { recursive: true });

    const complete = listMediaCopies(settings.mediaDir).filter((c) => c.complete);
    const kept = retentionPlan(complete, { keepDaily: settings.keepDaily, keepWeekly: settings.keepWeekly, protect: [stamp] });
    const pruned = kept.prune.filter((old) => removeOld(old.dir, 'an old copy of the recordings', { recursive: true }));

    const sameFilesystem = Object.values(settings.media).some(
      (source) => fs.existsSync(source) && sameplace(source, settings.mediaDir).sameFilesystem,
    );
    say(`Recordings, voicemail and faxes: ${done.files} file(s) in ${path.join(settings.mediaDir, stamp)} -- ` +
      `${done.copied} new or changed (${bytesText(done.bytesCopied)}), ${done.linked} unchanged and not copied again.`);
    if (plan.missing.length) say(`  Not there to copy: ${plan.missing.map((l) => `${l} (${settings.media[l]})`).join(', ')}.`);
    if (sameFilesystem) {
      say(`  WARNING: ${settings.mediaDir} is on the same disk as the recordings it copies. Lose the disk and both are gone.`);
    }
    return {
      state: 'copied', dir: settings.mediaDir, copy: stamp, ...done, missing: plan.missing, skipped: plan.skipped,
      kept: kept.keep.length, pruned: pruned.map((c) => c.name), sameFilesystem, lastOkAt: new Date().toISOString(),
    };
  } catch (err) {
    return fail('failed', `${err.code || ''} ${err.message}`.trim());
  }
}

// ------------------------------------------------------------------ the run ---

function offsite(label, dir, prefix, targets, before) {
  const names = [targets.rsync, targets.rclone].filter(Boolean);
  if (!names.length) return { configured: false, results: [], lastOkAt: before?.lastOkAt ?? null };
  const results = sendOffsite({ dir, prefix, targets, keepDaily: settings.keepDaily, keepWeekly: settings.keepWeekly });
  for (const r of results) {
    say(r.ok
      ? `Sent the ${label} to ${r.target} (${r.tool})` + (r.pruned?.length ? `; ${r.pruned.length} older one(s) there removed on the same count as here.` : '.')
      : `NOT SENT: the ${label} did not reach ${r.target} -- ${r.detail}. ${DOC} has what ${r.tool} needs.`);
    if (r.ok && r.tidy) say(`  ${r.target}: ${r.tidy}. The copies sent tonight are there; only the clearing out of older ones did not happen.`);
  }
  const ok = results.every((r) => r.ok);
  return { configured: true, ok, results, lastOkAt: ok ? new Date().toISOString() : before?.lastOkAt ?? null };
}

function main() {
  say(`Backup of ${settings.dbPath}, ${started.toISOString()}`);
  for (const problem of settings.problems) say(`  ! ${problem}`);

  const status = {
    version: 1,
    startedAt: started.toISOString(),
    finishedAt: null,
    ok: false,
    error: null,
    refused: false,
    lastGood: previous?.lastGood ?? null,
    data: { dir: settings.dataDir },
    keys: { dir: settings.keyDir, state: 'failed', why: 'the run stopped before the key bundle' },
    media: { state: 'not-configured', lastOkAt: previous?.media?.lastOkAt ?? null },
    offsite: { configured: false, results: [], lastOkAt: previous?.offsite?.lastOkAt ?? null },
    keysOffsite: { configured: false, results: [], lastOkAt: previous?.keysOffsite?.lastOkAt ?? null },
    skipped: [],
    warnings: [...settings.problems],
  };
  const warn = (line) => {
    status.warnings.push(line);
    say(`WARNING: ${line}`);
  };

  try {
    fs.mkdirSync(settings.dataDir, { recursive: true, mode: 0o700 });
    release = lock(settings.dataDir);
  } catch (err) {
    status.error = `cannot write to ${settings.dataDir} (${err.code || err.message}) -- run this as root`;
  }
  if (release === null) {
    say(`Another backup is running (${path.join(settings.dataDir, '.backup.lock')}). This one did nothing.`);
    return 0;
  }

  // Everything after the lock in one try, so that whatever goes wrong the
  // status file is written and a good data bundle still counts: a throw
  // after the bundle was written used to leave the status file saying the
  // last run was the one before, and the doctor calling good backups stale.
  try {
    // ---- the data bundle: the part that decides whether this was a backup
    const forKeys = [];
    let data = null;
    if (!status.error) {
      try {
        data = dataBundle(forKeys);
      } catch (err) {
        status.error = err instanceof Stop ? err.message : `${err.code || 'error'}: ${err.message}`;
        status.refused = err instanceof Stop && err.refused;
      }
    }

    if (data) {
      status.ok = true;
      status.lastGood = { at: started.toISOString(), file: data.file, bytes: data.bytes, counts: data.counts };
      status.data = { dir: settings.dataDir, file: data.file, bytes: data.bytes, counts: data.counts, auditLog: data.audit, leftOut: data.leftOut };
      say(`Data bundle:  ${data.file} (${bytesText(data.bytes)})`);
      say(`  the database passed its integrity check: ${countsText(data.counts)}`);
      for (const group of data.leftOut) {
        status.skipped.push({ what: group.examples.join(', ') + (group.count > group.examples.length ? `, and ${group.count - group.examples.length} more` : ''), why: group.why });
      }
      if (!data.audit.included) status.skipped.push({ what: 'the audit log file', why: data.audit.why });

      // Only now, with a new good copy in place and never without one: the
      // copies past the count are removed, and the new one is never among them.
      const plan = retentionPlan(listBundles(settings.dataDir, DATA_PREFIX), {
        keepDaily: settings.keepDaily, keepWeekly: settings.keepWeekly, protect: [path.basename(data.file)],
      });
      const pruned = plan.prune.filter((old) => removeOld(old.file, 'an old data bundle'));
      status.data.kept = plan.keep.length;
      status.data.pruned = pruned.map((b) => b.name);
      say(`  ${plan.keep.length} kept in ${settings.dataDir}` +
        (pruned.length ? `, ${pruned.length} older removed` : '') +
        ` (${settings.keepDaily} daily, then ${settings.keepWeekly} weekly)`);
    } else {
      say('');
      say(`NO BACKUP WAS TAKEN: ${status.error}.`);
      say(status.lastGood
        ? `The last good one is still ${status.lastGood.file}, from ${status.lastGood.at}.`
        : 'There has never been a good one.');
      say('');
    }

    // ---- the key bundle
    //
    // Whether or not there is a data bundle to go with it: it is a few
    // kilobytes, and the older data bundles need their key as much as a new one.
    {
      try {
        const keys = keyBundle(forKeys);
        const where = sameplace(settings.dataDir, settings.keyDir);
        status.keys = {
          dir: settings.keyDir, state: 'written', file: keys.file, bytes: keys.bytes, holds: keys.holds,
          keySource: key.source, fingerprint, proof: data?.proof ?? previous?.keys?.proof ?? null, ...where, copiedOffServer: null,
        };
        say(`Key bundle:   ${keys.file} (${bytesText(keys.bytes)}; ${keys.holds.join(', ') || 'nothing to put in it'})`);
        const plan = retentionPlan(listBundles(settings.keyDir, KEYS_PREFIX), {
          keepDaily: settings.keepDaily, keepWeekly: settings.keepWeekly, protect: [path.basename(keys.file)],
        });
        for (const old of plan.prune) removeOld(old.file, 'an old key bundle');
        for (const missing of keys.pushMissing) {
          warn(`${missing}, so the mobile apps' push key is not in the key bundle. Put the file back where server/.env says, or correct the path.`);
        }

        if (where.sameDirectory) {
          warn(`THE KEY BUNDLE IS IN THE SAME DIRECTORY AS THE DATA IT UNLOCKS (${settings.keyDir}). Whoever copies one copies both. ` +
            'Set BACKUP_KEY_DIR in server/.env to a directory that is not inside BACKUP_DIR.');
        } else if (where.sameFilesystem) {
          warn(`THE KEY BUNDLE IS ON THE SAME DISK AS THE DATA BUNDLES (${settings.keyDir} and ${settings.dataDir}). ` +
            'If that disk is lost, the key is lost with it, and a copy of the data kept elsewhere cannot give back a ' +
            `single stored password. Keep a copy of the newest key bundle off this server: ${DOC} says how.`);
        }
        if (status.keys.proof === 'wrong-key') {
          warn(key.source === 'none' || key.source === 'unreadable' || key.source === 'invalid'
            ? `THE DATABASE HOLDS ENCRYPTED PASSWORDS AND NO USABLE KEY FOR THEM WAS FOUND (looked for SECRET_KEY in ${ENV_FILE} and for ${settings.keyFile}). The key bundle cannot open them.`
            : 'THE ENCRYPTION KEY ON THIS SERVER DOES NOT OPEN THE PASSWORDS STORED IN THE DATABASE. The key bundle cannot open them either.');
        }
      } catch (err) {
        status.keys = { dir: settings.keyDir, state: 'failed', why: `${err.code || 'error'}: ${err.message}`, keySource: key.source, fingerprint };
        warn(`THE KEY BUNDLE WAS NOT WRITTEN (${status.keys.why}). A database restored without its key cannot give back a stored password.`);
      }
    }

    // ---- off this server
    if (data) {
      status.offsite = offsite('data bundles', settings.dataDir, DATA_PREFIX, settings.offsite, previous?.offsite);
      if (!status.offsite.configured) {
        say(`NOT SENT ANYWHERE: every copy is on this server. A backup on the same disk is lost with the disk -- ${DOC} says how to name a second place.`);
      }
      if (status.keys.state === 'written') {
        status.keysOffsite = offsite('key bundles', settings.keyDir, KEYS_PREFIX, settings.keysOffsite, previous?.keysOffsite);
        const same = ['rsync', 'rclone'].filter((t) => settings.keysOffsite[t] && settings.keysOffsite[t] === settings.offsite[t]);
        if (same.length) {
          warn(`THE KEY BUNDLES ARE SENT TO THE SAME PLACE AS THE DATA BUNDLES (${same.map((t) => settings.offsite[t]).join(', ')}). ` +
            'Whoever gets into that place has both. Name a different target in BACKUP_KEYS_OFFSITE_RSYNC or BACKUP_KEYS_OFFSITE_RCLONE.');
        }
      }
    }
    if (status.keys.state === 'written' && fingerprint) {
      const ack = readJson(ACK_FILE);
      const sameKey = previous?.keys?.fingerprint === fingerprint;
      if (status.keysOffsite.configured && status.keysOffsite.ok) {
        status.keys.copiedOffServer = { how: `sent to ${status.keysOffsite.results.map((r) => r.target).join(' and ')}`, at: status.keysOffsite.lastOkAt };
      } else if (ack?.fingerprint === fingerprint) {
        status.keys.copiedOffServer = { how: 'by hand', at: ack.at };
      } else if (sameKey && previous.keys.copiedOffServer) {
        status.keys.copiedOffServer = previous.keys.copiedOffServer;
      }
    }

    // Written here as well as at the end: the copy of the recordings below can
    // run for a long time, and a run stopped during it has still taken a backup.
    for (const line of notRemoved.splice(0)) warn(line);
    status.finishedAt = new Date().toISOString();
    writeStatus(status);

    // ---- recordings, voicemail and faxes
    if (!settings.mediaDir) {
      say('NOT BACKED UP: call recordings, voicemail and faxes. No destination is named for them -- set BACKUP_MEDIA_DIR');
      say(`  in server/.env to a directory on another disk to have them copied (${DOC} says how large that gets).`);
      status.skipped.push({ what: 'call recordings, voicemail and faxes', why: 'BACKUP_MEDIA_DIR is not set' });
    } else {
      status.media = media();
    }
  } catch (err) {
    const what = `${err.code || 'error'}: ${err.message}`;
    if (status.ok) {
      warn(`THE BACKUP STOPPED PART WAY, after the data bundle was written (${what}). The data bundle is good; what came after it may not have happened.`);
    } else {
      status.error ||= what;
      say(`NO BACKUP WAS TAKEN: ${status.error}.`);
    }
  }
  for (const line of notRemoved.splice(0)) warn(line);

  status.finishedAt = new Date().toISOString();
  writeStatus(status);
  if (status.ok) {
    say('');
    say(`Done. To check that this backup can be restored: sudo node ${path.join(APP, 'scripts', 'restore.mjs')} verify --latest`);
  }
  return status.ok ? 0 : 1;
}

// The lock, or null when another run holds it. Let go however the run ends.
let release;
try {
  process.exitCode = main();
} finally {
  release?.();
}
