import crypto from 'node:crypto';
import { decrypt, encrypt } from '../lib/secrets.js';
import { randomPin } from '../lib/slug.js';
import { PIN_DIGITS, weakPin } from '../lib/pins.js';
import { HttpError } from '../lib/http.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from '../db/index.js';
import { mediaToken, verifyMediaToken } from '../lib/media-token.js';
import { readMedia, mediaExists, mediaBytes, removeMedia, locate } from '../lib/media-vault.js';

/**
 * Voicemail.
 *
 * A message is somebody speaking to one person in confidence, believing only
 * that person will hear it. That makes it *more* private than a call
 * recording, not less -- a recording at least announces itself. So access
 * here is narrower than anywhere else in the platform: the holder of the
 * mailbox, and nobody else by default.
 *
 * The switch owns taking messages and the retrieval menu; app_voicemail is
 * good at both and reimplementing them would be worse. This module owns the
 * mailboxes, who may hear what, and how long messages are kept -- and reads
 * the same spool Asterisk writes to, so the portal and the handset show the
 * same inbox rather than two divergent ones.
 */

const here = path.dirname(fileURLToPath(import.meta.url));

/** Retention default. Messages are not kept forever by accident. */
export const DEFAULT_RETENTION_DAYS = 90;

/**
 * A stored timestamp as an instant, whichever of the two shapes it is in.
 *
 * received_at is written two ways and always has been: SQLite's
 * `datetime('now')` default gives `2026-08-19 04:30:00`, and every path that
 * ingests a message passes an ISO string with a T and a Z. Code that assumes
 * the first appends its own 'Z' and produces `...000ZZ` on the second, which
 * is an Invalid Date -- and the NaN then travels, silently, into whatever it
 * was being used for.
 *
 * It lives here because three services need it and the arithmetic is subtle
 * enough that a fourth hand-rolled copy is a fourth chance to get it wrong.
 * It already went wrong twice: once writing `origtime=NaN` into a spool file,
 * and once making an age comparison NaN so a staleness check never fired and
 * every message passed it.
 */
export function asInstant(value) {
  const raw = String(value ?? '').trim();
  return new Date(/[Zz]|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`);
}

/** Minutes since a stored timestamp, or null when it cannot be read. */
export function minutesSince(value, now = Date.now()) {
  const at = asInstant(value).getTime();
  return Number.isFinite(at) ? (now - at) / 60_000 : null;
}

// ---------------------------------------------------------------- storage ---

/**
 * Asterisk's voicemail spool. The portal only ever reads from it, and only
 * through resolveFile().
 */
export function storageRoot() {
  return path.resolve(
    process.env.VOICEMAIL_DIR || path.join(here, '..', '..', 'data', 'voicemail'),
  );
}

/**
 * Turns a stored relative path into an absolute one, and refuses anything
 * that escapes the root.
 *
 * The check is on the resolved path rather than the string: `a/../../etc/
 * passwd` has no leading slash and looks harmless until it is joined. A row
 * in the database is not a trusted input -- Asterisk writes into this table's
 * territory too.
 */
export function resolveFile(relative) {
  const root = storageRoot();
  const full = path.resolve(root, String(relative ?? ''));
  return full === root || full.startsWith(root + path.sep) ? full : null;
}

/** `tenant-3/1001/INBOX/msg0000.wav` -- the shape app_voicemail already uses. */
export function relativePathFor({ tenantId, mailbox, folder = 'INBOX', msgId }) {
  const safe = (v) => String(v ?? '').replace(/[^A-Za-z0-9_-]/g, '') || 'x';
  return path.posix.join(`tenant-${Number(tenantId)}`, safe(mailbox), safe(folder), `${safe(msgId)}.wav`);
}

export const mimeFor = (format) =>
  ({ wav: 'audio/wav', WAV: 'audio/wav', mp3: 'audio/mpeg', gsm: 'audio/gsm', ogg: 'audio/ogg' })[
    String(format || '')
  ] ?? 'audio/wav';

/** The hash of the audio as recorded, whether or not it is sealed on disk. */
export function sha256File(absolute) {
  return crypto.createHash('sha256').update(readMedia(absolute)).digest('hex');
}

// --------------------------------------------------------------- mailboxes ---

export const boxFor = (id) =>
  db.prepare('SELECT * FROM voicemail_boxes WHERE id = ?').get(Number(id)) ?? null;

export const boxForExtension = (extensionId) =>
  db.prepare('SELECT * FROM voicemail_boxes WHERE extension_id = ?').get(Number(extensionId)) ?? null;

/**
 * Creates the mailbox for an extension if it has none.
 *
 * Called when an extension is created or has voicemail switched on, because a
 * line with voicemail enabled and no mailbox is the failure the dialplan
 * cannot see: VoiceMail() is generated, the caller is told to leave a message,
 * and the switch has nowhere to put it.
 */
export function ensureBoxForExtension(extension) {
  if (!extension?.voicemail_enabled) return boxForExtension(extension.id);
  const existing = boxForExtension(extension.id);
  if (existing) return existing;

  const info = db
    .prepare(
      `INSERT INTO voicemail_boxes (tenant_id, extension_id, mailbox, name, pin, email)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(tenant_id, mailbox) DO NOTHING`,
    )
    .run(
      extension.tenant_id,
      extension.id,
      extension.number,
      extension.display_name ?? '',
      extension.voicemail_pin || encrypt(randomPin(PIN_DIGITS)),
      // Only if the line is set to email its messages. An address on a
      // mailbox that is not meant to email is how messages quietly leave.
      extension.vm_to_email ? (extension.email ?? '') : '',
    );
  return info.changes
    ? boxFor(info.lastInsertRowid)
    : db
        .prepare('SELECT * FROM voicemail_boxes WHERE tenant_id = ? AND mailbox = ?')
        .get(extension.tenant_id, extension.number);
}

/**
 * Brings every mailbox into line with its extension. Idempotent, and run at
 * migration time so an existing install gets mailboxes for the lines that
 * have had voicemail switched on all along with nowhere to put a message.
 */
export function syncBoxes(tenantId = null) {
  const exts = db
    .prepare(
      `SELECT * FROM extensions
        WHERE voicemail_enabled = 1 ${tenantId ? 'AND tenant_id = ?' : ''}`,
    )
    .all(...(tenantId ? [Number(tenantId)] : []));
  let created = 0;
  for (const e of exts) {
    if (boxForExtension(e.id)) continue;
    if (ensureBoxForExtension(e)) created++;
  }
  return { extensions: exts.length, created };
}

/**
 * Where app_voicemail actually reads a mailbox PIN from.
 *
 * voicemail.conf sets `passwordlocation=spooldir`, so the authority is this
 * file beside the mailbox and the PIN in voicemail.conf is only a fallback for
 * when it does not exist. That was the right call for handset changes -- the
 * conf file is generated, so a PIN changed from the retrieval menu would be
 * reverted by the next sync -- and it quietly broke the other direction:
 * nothing wrote this file, so once it existed a PIN changed in the portal
 * could never reach the switch. The portal showed the new PIN, the phone kept
 * wanting the old one, and each looked right on its own.
 */
const secretPath = (box) => path.posix.join(`tenant-${box.tenant_id}`, box.mailbox, 'secret.conf');

/** What app_voicemail has for this mailbox, or null if it has never written one. */
export function spoolPin(box) {
  const file = resolveFile(secretPath(box));
  if (!file || !fs.existsSync(file)) return null;
  try {
    const pin = /^\s*password\s*=\s*(\S+)\s*$/m.exec(fs.readFileSync(file, 'utf8'))?.[1];
    // Digits only. Anything else is a file we do not understand, and acting
    // on it would be worse than leaving it alone.
    return pin && /^\d+$/.test(pin) ? { pin, at: fs.statSync(file).mtime } : null;
  } catch {
    return null;
  }
}

/**
 * Why a write into the spool did not happen, in the words that name the fix.
 *
 * The two failures look identical from the portal and are repaired in
 * completely different places, so they must not arrive as the same sentence.
 * A unix permission problem is fixed with group membership and a chmod. EROFS
 * is not a permission problem at all: on a systemd deployment it is the
 * sandbox -- `ProtectSystem=strict` plus `ReadOnlyPaths=/var/spool/asterisk`
 * makes the tree read-only for that process however the files are owned, and
 * no amount of chmod will move it.
 *
 * And it names the unit that hit the wall. Two processes write here under two
 * sandboxes: the portal, and the sync that runs as root every minute to push
 * PINs. The sentence used to blame the portal's unit whichever of them was
 * refused, and on a host where the portal's unit was already right that sent
 * somebody to re-check a file that was fine while the sync's own unit -- the
 * one that had actually been refused -- stayed as it was. The sync says who
 * it is through PHONESYSTEM_UNIT; anything else is the portal.
 *
 * Exported so the mapping can be tested. The tests run as root, and root
 * ignores permission bits -- there is no way to provoke a real EACCES from
 * inside them, so the sentence each errno produces is checked directly.
 */
export const cannotWrite = (target, err) => {
  if (err.code === 'EROFS') {
    const unit = process.env.PHONESYSTEM_UNIT || 'phonesystem';
    const repair =
      unit === 'phonesystem-sync'
        ? 're-run sudo scripts/install-sync.sh, which writes the unit with that line, or add it to ' +
          '/etc/systemd/system/phonesystem-sync.service and systemctl daemon-reload'
        : 'add it to /etc/systemd/system/phonesystem.service, then systemctl daemon-reload and ' +
          'restart the portal';
    return (
      `${target} is read-only for the ${unit} unit. That is the systemd sandbox rather than the ` +
      `file: the unit needs ReadWritePaths=${storageRoot()} (and not ReadOnlyPaths over it) -- ${repair}.`
    );
  }
  if (err.code === 'EACCES' || err.code === 'EPERM') {
    return (
      `the portal is not allowed to write ${target}. Add it to the group that owns the spool and ` +
      'let that group write: usermod -aG asterisk phonesystem, then ' +
      'chmod -R g+rwX /var/spool/asterisk/voicemail.'
    );
  }
  return `${target} could not be written: ${err.message}`;
};

/**
 * Every group a uid belongs to: its primary, and the ones it is listed in.
 *
 * Read from the passwd and group files rather than asked of the system,
 * because the question is about *another* user -- the one Asterisk runs as --
 * and there is no call that answers that for anybody but yourself.
 */
function groupsOf(uid) {
  const groups = new Set();
  let name = null;
  try {
    for (const line of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) {
      const [user, , id, gid] = line.split(':');
      if (id === String(uid)) {
        name = user;
        groups.add(Number(gid));
        break;
      }
    }
  } catch {
    // No passwd file to read. The caller falls back to the safe answer.
  }
  try {
    for (const line of fs.readFileSync('/etc/group', 'utf8').split('\n')) {
      const [, , gid, members] = line.split(':');
      if (name && String(members ?? '').split(',').includes(name)) groups.add(Number(gid));
    }
  } catch {
    // Same.
  }
  return groups;
}

/**
 * Whether a given user could open this file, worked out rather than tried.
 *
 * The portal cannot become the asterisk user to test it, and the question
 * matters: a PIN file the switch cannot read is a mailbox nobody can enter,
 * and it looks from every screen exactly like a PIN that was saved.
 *
 * Deliberately answers *true* when the system files cannot be read at all --
 * on a host where this cannot be determined, refusing to write the PIN would
 * be the more damaging guess.
 */
export function readableBy(uid, stat) {
  if (uid === null || uid === undefined) return true;
  const mode = stat.mode & 0o777;
  if (stat.uid === uid) return Boolean(mode & 0o400);
  if (groupsOf(uid).has(stat.gid)) return Boolean(mode & 0o040);
  return Boolean(mode & 0o004);
}

/**
 * Makes a file in the spool one Asterisk can actually read.
 *
 * This is the half that fails quietly. The portal and Asterisk are different
 * users, and a credential written 0600 by the portal into a tree owned by
 * asterisk is a file the switch cannot open -- which is *worse* than not
 * writing it at all: with no secret.conf app_voicemail falls back to the PIN
 * in voicemail.conf and the mailbox still opens, while an unreadable one is a
 * mailbox nobody can enter.
 *
 * Root hands the file over outright. A portal running as itself cannot, so it
 * does the next best thing: the group that owns the mailbox directory -- which
 * it must already be a member of, or it could not have written here -- and
 * 0640, which Asterisk reads as a member of that group. If neither works the
 * caller deletes the file rather than leaving a locked mailbox behind.
 */
function handOverToAsterisk(file, dirStat) {
  const me = typeof process.getuid === 'function' ? process.getuid() : null;
  // Nothing to hand over: same user, or a platform without any of this.
  if (me === null || !dirStat || dirStat.uid === me) return { ok: true };

  try {
    fs.chownSync(file, dirStat.uid, dirStat.gid);
    return { ok: true };
  } catch {
    // Not root, which is the normal case.
  }
  const failed = {
    ok: false,
    reason:
      `${file} could be written but not made readable by Asterisk, which runs as another user. ` +
      'The portal needs to be in the group that owns the mailbox, and that group needs to be one ' +
      'Asterisk is in too: usermod -aG asterisk phonesystem, then ' +
      'chgrp -R asterisk /var/spool/asterisk/voicemail, then restart the portal.',
  };
  try {
    fs.chownSync(file, me, dirStat.gid);
    fs.chmodSync(file, 0o640);
  } catch {
    return failed;
  }

  // Checked rather than assumed. Setting the file's group to the directory's
  // only helps if Asterisk is in that group -- and when the portal created
  // the mailbox directory itself, it is not: the group is the portal's own,
  // the chgrp and the chmod both succeed, and the result is a file the switch
  // cannot open. That is the case this check exists for, and it is invisible
  // from every screen.
  try {
    if (!readableBy(dirStat.uid, fs.statSync(file))) return failed;
  } catch {
    return failed;
  }
  return { ok: true };
}

/**
 * Writes the PIN where app_voicemail will read it.
 *
 * voicemail.conf only supplies a PIN when this file does not exist, so from
 * the first time anybody uses the retrieval menu it is the only thing the
 * switch reads. A PIN that reaches the database and not this file is a PIN
 * the portal displays and the phone refuses.
 *
 * 0600 against the mailbox's own owner, because this is a credential sitting
 * in a tree that also holds audio the portal serves.
 *
 * Returns the reason rather than a bare false. Both ways this fails are
 * repaired somewhere else entirely -- a systemd sandbox, or group membership
 * -- and "could not be written" sends somebody to look at neither.
 */
export function writeSpoolPin(box, pin) {
  const digits = String(pin ?? '').replace(/\D/g, '');
  if (!digits) return { ok: false, reason: 'a PIN with no digits in it is not written to the spool' };
  const file = resolveFile(secretPath(box));
  if (!file) return { ok: false, reason: 'that mailbox resolves outside the voicemail root' };

  const dir = path.dirname(file);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    return { ok: false, reason: cannotWrite(dir, err) };
  }

  // Read before writing: once the file exists the directory is still the
  // thing that says who Asterisk runs as.
  let dirStat = null;
  try {
    dirStat = fs.statSync(dir);
  } catch {
    // Just created it, or unreadable. Either way there is nothing to match.
  }

  try {
    fs.writeFileSync(file, `[general]\npassword = ${digits}\n`, { mode: 0o600 });
  } catch (err) {
    return { ok: false, reason: cannotWrite(file, err) };
  }

  const handed = handOverToAsterisk(file, dirStat);
  if (!handed.ok) {
    // A file the switch cannot read locks the mailbox. Falling back to
    // voicemail.conf keeps it open, so the file goes.
    try {
      fs.unlinkSync(file);
    } catch {
      // Then it is there and unreadable, which the reason already describes.
    }
    return handed;
  }
  return { ok: true };
}

/**
 * The one way a voicemail PIN changes.
 *
 * There were two places a PIN lived and only one of them was real. The
 * mailbox row is what voicemail.conf renders and what secret.conf is written
 * from; `extensions.voicemail_pin` is a seed, read once when the mailbox is
 * created and never again. The profile page wrote the seed and read the
 * mailbox back, so a PIN set there was accepted, stored, displayed as
 * something else, and never reached the phone -- which from a desk looks
 * exactly like a PIN that will not stick.
 *
 * So every caller comes through here, and here does all four things that have
 * to happen together:
 *
 *   refuse the PINs that get guessed. A mailbox answers from any phone in the
 *   world and app_voicemail has no lockout, so this is the whole control.
 *
 *   store it encrypted, with `pin_changed_at` stamped. That column decides
 *   which side wins when the spool and the portal disagree, and a PIN saved
 *   without it loses to a handset change made months earlier.
 *
 *   write secret.conf, now. voicemail.conf only supplies a PIN when that file
 *   does not exist, so from the first time anybody uses the retrieval menu it
 *   is the only thing app_voicemail reads.
 *
 *   carry the seed on the extension along with it, so the two cannot drift
 *   apart again and a mailbox rebuilt later starts from the number in use.
 *
 * Returns a warning rather than throwing when the spool cannot be written:
 * the PIN is saved and the portal is right about it, but the phone may still
 * want the old one, and that is worth saying on the screen where it happened.
 */
export function setMailboxPin(box, pin) {
  const digits = String(pin ?? '').replace(/\D/g, '');
  const why = weakPin(digits, { mailbox: box.mailbox });
  if (why) throw new HttpError(422, why);

  const stored = encrypt(digits);
  db.transaction(() => {
    db.prepare(
      `UPDATE voicemail_boxes
          SET pin = ?, pin_changed_at = datetime('now'), updated_at = datetime('now')
        WHERE id = ?`,
    ).run(stored, box.id);
    if (box.extension_id) {
      db.prepare('UPDATE extensions SET voicemail_pin = ? WHERE id = ?').run(stored, box.extension_id);
    }
  })();

  const written = writeSpoolPin(box, digits);
  if (written.ok) return { warning: null };
  return {
    // The reason, not a shrug. "Could not be written to the spool" is true of
    // a read-only sandbox, a missing group membership and a full disk alike,
    // and sends somebody to look at none of them.
    warning:
      'The PIN is saved, and the phone will not want it until the spool is written: ' +
      `${written.reason} Until then the switch keeps the previous PIN. ` +
      'The next `sudo systemctl start phonesystem-sync` writes it as root either way.',
  };
}

/**
 * Sets a PIN and makes the switch read it, which are two different things.
 *
 * This is the step that was missing, and it is invisible from every side.
 * app_voicemail reads secret.conf exactly once -- in `append_mailbox()`,
 * while it is loading voicemail.conf -- and keeps the PIN in memory from then
 * on. Every login is compared against that copy. So a secret.conf written
 * perfectly, owned correctly and readable by Asterisk still does nothing at
 * all until the module re-reads it: the file on disk says one number, the
 * switch is holding another, and the caller is told the password is
 * incorrect.
 *
 * A PIN changed from a handset does not need this, which is why it went
 * unnoticed: app_voicemail writes the file *and* updates its own copy.
 *
 * Reloading is best-effort. It goes through the AMI driver, which a
 * deployment may not have configured, may not have Command privilege on, and
 * which is simulated in development -- so the answer is carried into the
 * warning rather than thrown. The sync reloads it too, so the worst case is
 * a delay and not a PIN that never lands.
 */
export async function applyMailboxPin(box, pin) {
  const saved = setMailboxPin(box, pin);

  // Imported here rather than at the top: services/asterisk.js imports this
  // module, and a static import back would be a cycle.
  const { asterisk } = await import('./asterisk.js');
  // A new PIN is what somebody locked out of their mailbox is given, and it
  // has to work on the next call.
  const { clearLocks } = await import('./mailbox-lock.js');
  await clearLocks({ tenantId: box.tenant_id, mailbox: box.mailbox, driver: asterisk() });
  if (saved.warning) return saved;

  const reloaded = await asterisk()
    .reloadModule('app_voicemail.so')
    .catch((err) => ({ success: false, message: err.message }));

  if (reloaded.success) return { warning: null };
  return {
    warning:
      'The PIN is saved and written, and the switch has not re-read it yet, so the phone still ' +
      `wants the old one: ${reloaded.message}. app_voicemail keeps mailbox PINs in memory from ` +
      'when it loaded, so it has to be told. The next `sudo systemctl start phonesystem-sync` ' +
      'does it, or: sudo asterisk -rx "module reload app_voicemail.so"',
  };
}

/**
 * Makes the portal's PIN and the switch's agree, newest change winning.
 *
 * This used to copy one way only -- spool to portal -- on the reasoning that
 * a PIN changed from a handset is the live one and the portal should catch up.
 * True as far as it went, and it made a PIN changed in the portal impossible:
 * the sync read the older spool PIN back over the newly saved one, then
 * rendered voicemail.conf from the reverted value, which app_voicemail was
 * ignoring anyway. The change looked saved, showed correctly for a while, and
 * never reached the phone.
 *
 * Neither side is the authority. The most recent change is. `pin_changed_at`
 * records when the portal's was set -- a column of its own rather than
 * `updated_at`, which moves when somebody edits a mailbox name and would let
 * an unrelated save outrank a real handset change.
 *
 * A mailbox with no secret.conf gets one written from the portal's PIN, so the
 * two agree from the start instead of depending on a fallback that stops
 * applying the first time somebody uses the retrieval menu.
 */
export function reconcilePins() {
  const root = storageRoot();
  if (!fs.existsSync(root)) return { checked: 0, adopted: 0, pushed: 0 };

  const boxes = db.prepare("SELECT * FROM voicemail_boxes WHERE status = 'active'").all();
  let checked = 0;
  let adopted = 0;
  let pushed = 0;
  let failure = null;

  for (const box of boxes) {
    const ours = String(decrypt(box.pin) ?? '').replace(/\D/g, '');
    const theirs = spoolPin(box);
    checked++;

    if (!theirs) {
      // Never written by Asterisk. Seed it, so the switch and the portal are
      // reading the same number rather than agreeing by coincidence.
      //
      // This is the branch a fresh deployment spends all its time in, so a
      // spool that cannot be written has to be reported from here as well --
      // recording it only where the portal outranks the switch meant the
      // commonest case of all failed and said nothing.
      if (!ours) continue;
      const written = writeSpoolPin(box, ours);
      if (written.ok) pushed++;
      else if (!failure) failure = written.reason;
      continue;
    }
    if (theirs.pin === ours) continue;

    const changedHere = asInstant(box.pin_changed_at);
    // No record of the portal's PIN ever being changed means it is the one
    // seeded when the mailbox was made, so a handset change is necessarily
    // newer.
    const portalWins = changedHere && changedHere.getTime() > theirs.at.getTime();

    if (portalWins) {
      const written = writeSpoolPin(box, ours);
      if (written.ok) pushed++;
      // Said once, not per mailbox: on a deployment where the spool cannot be
      // written this is the same sentence a hundred times, and the sync's
      // output is where somebody looks when a PIN has not landed.
      else if (!failure) failure = written.reason;
    } else {
      db.prepare(
        `UPDATE voicemail_boxes SET pin = ?, pin_changed_at = ?, updated_at = datetime('now') WHERE id = ?`,
      ).run(encrypt(theirs.pin), theirs.at.toISOString(), box.id);
      adopted++;
    }
  }
  return { checked, adopted, pushed, failure };
}

/** @deprecated Kept as the old name; reconcilePins does both directions. */
export const syncPinsFromSpool = () => {
  const out = reconcilePins();
  return { checked: out.checked, updated: out.adopted };
};

// --------------------------------------------------------------- greetings ---

/**
 * The two greetings a mailbox can have, and the files app_voicemail reads
 * them from.
 *
 * These are not paths the portal invents. app_voicemail looks for particular
 * filenames inside the mailbox directory, and a greeting saved anywhere else
 * is a file nobody plays:
 *
 *   unavail  the normal greeting -- "you have reached...". The generated
 *            dialplan always calls VoiceMail() with the `u` flag, so this is
 *            the one every caller hears.
 *   temp     overrides it entirely while it exists. On holiday, off sick,
 *            closed for the afternoon. Kept as a separate file rather than
 *            replacing the normal one, so turning it off restores what was
 *            there instead of losing it.
 *   greet    the person's spoken name, not a greeting at all -- two or three
 *            words. Asterisk plays it in place of reading the extension
 *            digits out ("please leave a message for <name>"), it is what a
 *            caller hears in the dial-by-name directory before being put
 *            through, and it is what the retrieval menu says when somebody
 *            forwards a message to a colleague. Without it every one of those
 *            reads out a number.
 *
 * `busy` is the fourth, and it is only offered where something plays it. For
 * a person's mailbox nothing in the generated dialplan calls VoiceMail() with
 * `b`, so a busy greeting there would be a thing somebody spent time on that
 * no caller could ever reach -- which is why greetingsFor() reports the first
 * three unless asked for more. A ring group's mailbox is asked for all four:
 * its fallback plays `b` when the group was full or everybody was busy, which
 * is a different sentence from "nobody picked up" and deserves its own
 * recording.
 */
export const GREETINGS = { unavail: 'unavail', temp: 'temp', name: 'greet', busy: 'busy' };

/** What a person's mailbox is asked about: everything a caller can reach. */
export const PERSONAL_GREETINGS = ['unavail', 'temp', 'name'];
/** A ring group's, in the order they matter: the announcement comes first. */
export const GROUP_GREETINGS = ['name', 'unavail', 'busy', 'temp'];
/**
 * An IVR menu's: the greeting, the temporary one that overrides it until a
 * date, and what a key that leaves a message plays. No busy -- a menu is
 * never busy.
 */
export const IVR_GREETINGS = ['name', 'temp', 'unavail'];

/**
 * Which greetings this mailbox is asked about.
 *
 * A mailbox numbered like a ring group is that group's, whatever else it is,
 * and every slot the group's dialplan plays is offered -- the name recording
 * is the announcement, and the fallback reaches `busy`. One numbered like a
 * menu is that menu's, and its name recording is the menu greeting. Anything
 * else gets the three a caller can hear on a person's line. Decided by
 * looking, not by a flag on the row, because the mailbox is defined by its
 * number and a flag could disagree with that.
 */
export function greetingKindsFor(box) {
  if (box?.extension_id !== null) return PERSONAL_GREETINGS;
  const group = db
    .prepare('SELECT 1 FROM ring_groups WHERE tenant_id = ? AND number = ?')
    .get(box.tenant_id, String(box.mailbox));
  if (group) return GROUP_GREETINGS;
  const menu = db
    .prepare('SELECT 1 FROM ivrs WHERE tenant_id = ? AND number = ?')
    .get(box.tenant_id, String(box.mailbox));
  return menu ? IVR_GREETINGS : PERSONAL_GREETINGS;
}

/** The directory app_voicemail keeps one mailbox's files in. */
export const mailboxDir = (box) =>
  resolveFile(path.posix.join(`tenant-${box.tenant_id}`, String(box.mailbox)));

/** Where one greeting lives, relative to the voicemail root. */
export const greetingPath = (box, kind) =>
  path.posix.join(`tenant-${box.tenant_id}`, String(box.mailbox), `${GREETINGS[kind]}.wav`);

/**
 * Writes a greeting and records that it is there.
 *
 * The file and the column are set together on purpose. app_voicemail reads
 * the file and the portal reads the column, and a screen that says a greeting
 * is set while callers hear the default is the failure this whole area is
 * prone to.
 */
export function saveGreeting(box, kind, wav, { until = null } = {}) {
  const relative = greetingPath(box, kind);
  const full = resolveFile(relative);
  if (!full) throw new Error(`Refusing to write a greeting outside the voicemail root: ${relative}`);

  // The same two failures as the PIN file, and worth naming for the same
  // reason: a bare EACCES on this path reached the screen as "EACCES: permission
  // denied, open '/var/spool/...'", which is a stack trace wearing a sentence.
  try {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, wav);
  } catch (err) {
    throw new HttpError(500, `The greeting could not be saved: ${cannotWrite(full, err)}`);
  }
  // And it has to be a file Asterisk can play, which on a spool owned by
  // another user is not automatic.
  try {
    handOverToAsterisk(full, fs.statSync(path.dirname(full)));
  } catch {
    // Best effort: unlike the PIN file, a greeting the switch cannot read
    // falls back to the system greeting rather than locking anything.
  }

  if (kind === 'temp') {
    db.prepare(
      `UPDATE voicemail_boxes SET temp_greeting_path=?, temp_greeting_until=?, updated_at=datetime('now')
        WHERE id=?`,
    ).run(relative, until, box.id);
  } else if (kind === 'unavail') {
    db.prepare(
      `UPDATE voicemail_boxes SET greeting_path=?, updated_at=datetime('now') WHERE id=?`,
    ).run(relative, box.id);
  }
  // The name recording has no column, deliberately. Only two of the three
  // kinds ever had one, and greetingsFor() reads the spool rather than the
  // row anyway -- adding a third column would be a second place for the same
  // fact to be wrong, for a file whose presence is already the answer.
  //
  // The `else if` matters: this was an `else`, so once `name` existed a name
  // recording would have written its path into greeting_path and the portal
  // would have reported somebody's spoken name as their greeting.
  return boxFor(box.id);
}

/**
 * Removes a greeting, so callers hear the standard one again.
 *
 * The file has to go, not just the column. app_voicemail reads the directory,
 * not the database -- clearing the column alone would leave the holiday
 * greeting playing to every caller while the portal showed it as off, which
 * is the most expensive way for this to be wrong.
 */
export function clearGreeting(box, kind) {
  const full = resolveFile(greetingPath(box, kind));
  try {
    if (full) removeMedia(full);
  } catch (err) {
    // Reported rather than swallowed: the column is about to say there is no
    // greeting, and if the file is still there that statement is false.
    throw new Error(`The greeting file could not be removed: ${err.message}`);
  }
  if (kind === 'temp') {
    db.prepare(
      `UPDATE voicemail_boxes SET temp_greeting_path='', temp_greeting_until=NULL,
              updated_at=datetime('now') WHERE id=?`,
    ).run(box.id);
  } else if (kind === 'unavail') {
    db.prepare(`UPDATE voicemail_boxes SET greeting_path='', updated_at=datetime('now') WHERE id=?`)
      .run(box.id);
  }
  // Same as saveGreeting: the name recording is a file and nothing else, so
  // removing it is removing the file. An `else` here would clear the
  // greeting's column when somebody deleted their name recording.
  return boxFor(box.id);
}

/**
 * What each greeting actually is on disk, which is not always what the row
 * says.
 *
 * Asked rather than assumed because both sides can move without the other:
 * somebody records a greeting from the handset, or a spool is restored from a
 * backup that predates one. The file is the authority -- it is what callers
 * hear.
 */
export function greetingsFor(box, kinds = PERSONAL_GREETINGS) {
  return kinds.map((kind) => {
    const relative = greetingPath(box, kind);
    const full = resolveFile(relative);
    // locate() rather than existsSync: a sealed greeting is on disk under
    // another name, and reporting it absent would offer to record over a
    // greeting callers are hearing right now.
    const at = full ? locate(full) : { exists: false };
    const stat = at.exists ? fs.statSync(at.path) : null;
    return {
      kind,
      present: at.exists,
      bytes: at.exists ? mediaBytes(full) : 0,
      recorded_at: stat ? stat.mtime.toISOString() : null,
      until: kind === 'temp' ? (box.temp_greeting_until ?? null) : null,
    };
  });
}

/**
 * Takes down temporary greetings whose date has passed.
 *
 * The whole value of "until" is that nobody has to remember. A holiday
 * greeting still playing in February is the failure this prevents, and it is
 * one customers notice long before the provider does.
 */
export function expireTempGreetings({ now = new Date().toISOString() } = {}) {
  const due = db
    .prepare(
      `SELECT * FROM voicemail_boxes
        WHERE temp_greeting_until IS NOT NULL AND temp_greeting_until <= ?
          AND temp_greeting_path != ''`,
    )
    .all(now);
  let removed = 0;
  for (const box of due) {
    try {
      clearGreeting(box, 'temp');
      removed++;
    } catch (err) {
      console.error(`[voicemail] could not expire the temporary greeting on ${box.mailbox}: ${err.message}`);
    }
  }
  return { due: due.length, removed };
}

// ------------------------------------------------------------------ counts ---

/**
 * New and saved counts per mailbox -- what drives the message-waiting lamp on
 * the handset and the badge in the portal.
 */
export function counts(boxId) {
  return db
    .prepare(
      `SELECT coalesce(sum(CASE WHEN listened_at IS NULL THEN 1 ELSE 0 END), 0) AS unheard,
              coalesce(sum(CASE WHEN listened_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS heard,
              count(*) AS total,
              coalesce(sum(duration), 0) AS seconds
         FROM voicemail_messages
        WHERE box_id = ? AND status = 'stored'`,
    )
    .get(Number(boxId));
}

// ---------------------------------------------------------------- removal ---

/**
 * Whether a table has a column, asked of the database rather than assumed:
 * the places that can point at a mailbox were added over many releases.
 */
const hasColumns = (table, ...columns) => {
  try {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    return columns.every((c) => have.has(c));
  } catch {
    return false;
  }
};

/** Settings that name a destination as a type and an id, and how to say each. */
const POINTERS = [
  { table: 'ring_groups', type: 'fallback_type', id: 'fallback_id', say: (r) => `ring group ${r.name || r.number} when nobody answers` },
  { table: 'queues', type: 'overflow_type', id: 'overflow_id', say: (r) => `queue ${r.name || r.number} when it overflows` },
  { table: 'holidays', type: 'dest_type', id: 'dest_id', say: (r) => `the holiday ${r.name || ''}`.trim() },
  { table: 'schedules', type: 'closed_type', id: 'closed_id', say: (r) => `the opening-hours schedule ${r.name} while closed` },
  // A lot has two: where a call left too long goes, and -- for a lot that
  // sends it back to whoever parked it -- where it goes when they do not pick
  // up. Either can be a mailbox, and a lot pointing at one that has gone
  // leaves the caller with a warning in the log and nothing else.
  { table: 'park_groups', type: 'return_type', id: 'return_id', say: (r) => `parking lot ${r.name || ''} when nobody collects a call`.replace('  ', ' ') },
  { table: 'park_groups', type: 'no_answer_type', id: 'no_answer_id', say: (r) => `parking lot ${r.name || ''} when a call sent back to whoever parked it is not answered`.replace('  ', ' ') },
];
const ACCOUNT_POINTERS = [
  { type: 'after_hours_type', id: 'after_hours_id', say: 'the account’s after-hours destination' },
  { type: 'hop_limit_type', id: 'hop_limit_id', say: 'where a call goes after too many transfers' },
  { type: 'operator_type', id: 'operator_id', say: 'the account’s operator (0)' },
];

/**
 * What a mailbox is for, and what would be left behind without it.
 *
 * Read before one is removed, and shown to whoever is about to remove it.
 * A mailbox is not always what it looks like in a list: the one numbered
 * like a ring group holds that group's announcements, and the one on a line
 * is that line's voicemail, so "delete" means three different things.
 *
 *   kind       line        an extension's mailbox. Removing it turns
 *                          voicemail off on that line.
 *              ring_group  holds a ring group's greetings. Not removable
 *              menu        holds a menu's greetings.       while they exist.
 *              general     nobody's: a department box, or what a deleted
 *                          group or menu left behind.
 *   numbers    phone numbers that ring straight into it
 *   used_by    anything else that sends callers to it
 */
export function mailboxUse(box) {
  const number = String(box.mailbox);
  let kind = 'general';
  let owner = null;
  if (box.extension_id !== null && box.extension_id !== undefined) {
    kind = 'line';
    const line = db
      .prepare(
        `SELECT e.id, e.number, e.display_name, e.voicemail_enabled, u.name AS user_name
           FROM extensions e LEFT JOIN users u ON u.id = e.user_id WHERE e.id = ?`,
      )
      .get(box.extension_id);
    owner = line
      ? { id: line.id, number: line.number, name: line.user_name || line.display_name || '', voicemail_on: Boolean(line.voicemail_enabled) }
      : null;
  } else {
    const group = db.prepare('SELECT id, name, number FROM ring_groups WHERE tenant_id = ? AND number = ?').get(box.tenant_id, number);
    const menu = group ? null : db.prepare('SELECT id, name, number FROM ivrs WHERE tenant_id = ? AND number = ?').get(box.tenant_id, number);
    if (group) [kind, owner] = ['ring_group', { id: group.id, number: group.number, name: group.name }];
    else if (menu) [kind, owner] = ['menu', { id: menu.id, number: menu.number, name: menu.name }];
  }

  const numbers = db
    .prepare("SELECT e164 FROM dids WHERE tenant_id = ? AND destination_type = 'voicemail' AND destination_id = ? ORDER BY e164")
    .all(box.tenant_id, box.id)
    .map((d) => d.e164);

  const usedBy = [];
  for (const p of POINTERS) {
    if (!hasColumns(p.table, 'tenant_id', p.type, p.id)) continue;
    const rows = db
      .prepare(`SELECT * FROM ${p.table} WHERE tenant_id = ? AND ${p.type} = 'voicemail' AND ${p.id} = ?`)
      .all(box.tenant_id, box.id);
    for (const r of rows) usedBy.push(p.say(r));
  }
  // A schedule's holidays carry no account of their own; theirs is the schedule's.
  if (hasColumns('schedule_holidays', 'schedule_id', 'dest_type', 'dest_id')) {
    const rows = db
      .prepare(
        `SELECT h.name, s.name AS schedule FROM schedule_holidays h JOIN schedules s ON s.id = h.schedule_id
          WHERE s.tenant_id = ? AND h.dest_type = 'voicemail' AND h.dest_id = ?`,
      )
      .all(box.tenant_id, box.id);
    for (const r of rows) usedBy.push(`the day ${r.name} on the schedule ${r.schedule}`);
  }
  const account = db.prepare('SELECT * FROM tenants WHERE id = ?').get(box.tenant_id) ?? {};
  for (const p of ACCOUNT_POINTERS) {
    if (account[p.type] === 'voicemail' && Number(account[p.id]) === box.id) usedBy.push(p.say);
  }
  // Menu keys are a list inside one column.
  if (hasColumns('ivrs', 'tenant_id', 'options')) {
    for (const menu of db.prepare('SELECT name, number, options FROM ivrs WHERE tenant_id = ?').all(box.tenant_id)) {
      let options = [];
      try {
        options = JSON.parse(menu.options || '[]');
      } catch {
        options = [];
      }
      for (const o of Array.isArray(options) ? options : []) {
        if (o?.dest_type === 'voicemail' && Number(o?.dest_id) === box.id) {
          usedBy.push(`key ${o.digit ?? '?'} of the menu ${menu.name || menu.number}`);
        }
      }
    }
  }

  const dir = mailboxDir(box);
  let hasFiles = false;
  try {
    hasFiles = Boolean(dir) && fs.existsSync(dir);
  } catch {
    hasFiles = false;
  }
  return {
    kind,
    owner,
    numbers,
    used_by: usedBy,
    messages: counts(box.id),
    greetings: greetingsFor(box, greetingKindsFor(box)).filter((g) => g.present).length,
    has_files: hasFiles,
    // A group's or a menu's mailbox is theirs for as long as they exist: it
    // is where their announcements live, and one removed is made again the
    // next time the portal starts.
    removable: kind === 'line' || kind === 'general',
  };
}

/**
 * Removes a mailbox: its messages, its greetings, its PIN and the row.
 *
 * The files go first, and if they will not go nothing else is touched. The
 * switch keys everything on the mailbox number, so a folder left behind is
 * inherited by the next mailbox given that number -- somebody else's
 * greeting played to their callers, and somebody else's messages in their
 * inbox. Better a refusal that says why than a mailbox that is gone from
 * the list and still on the disk.
 *
 * A line's mailbox takes the line's voicemail with it, because a line with
 * voicemail on is given a mailbox again at the next start. Numbers that
 * rang straight into it are released to the account, as they are when
 * anything else a number rings is deleted.
 */
export function removeMailbox(box) {
  const use = mailboxUse(box);
  if (!use.removable) {
    const what = use.kind === 'ring_group' ? 'ring group' : 'menu';
    throw new HttpError(
      409,
      `Mailbox ${box.mailbox} belongs to the ${what} ${use.owner?.name || use.owner?.number}: it holds the ${what}’s `
        + `greetings and any messages left for it. Delete the ${what} and this mailbox can be removed.`,
    );
  }

  const dir = mailboxDir(box);
  // Only ever one mailbox's own folder: a name that is a plain number or
  // word, directly inside this account's part of the spool.
  const safe = /^[A-Za-z0-9_-]+$/.test(String(box.mailbox))
    && dir
    && path.basename(dir) === String(box.mailbox)
    && path.basename(path.dirname(dir)) === `tenant-${box.tenant_id}`;
  if (safe) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      throw new HttpError(
        500,
        `Mailbox ${box.mailbox} was not removed, because its recordings could not be deleted: ${cannotWrite(dir, err)} `
          + 'Nothing has been changed.',
      );
    }
  }

  let released = 0;
  db.transaction(() => {
    released = db
      .prepare(
        `UPDATE dids SET destination_type = 'unrouted', destination_id = NULL
          WHERE destination_type = 'voicemail' AND destination_id = ?`,
      )
      .run(box.id).changes;
    if (use.kind === 'line') {
      db.prepare('UPDATE extensions SET voicemail_enabled = 0 WHERE id = ?').run(box.extension_id);
    }
    // The messages go with the row (ON DELETE CASCADE).
    db.prepare('DELETE FROM voicemail_boxes WHERE id = ?').run(box.id);
  })();

  return { ...use, numbers_released: released };
}

// ------------------------------------------------------------------ access ---

/**
 * Whose mailbox is this? A message belongs to the person holding the line it
 * was left on. A general mailbox -- a DID that goes to voicemail, a
 * department box -- has no holder, so only administrators reach it.
 */
export function holderOf(box) {
  if (!box?.extension_id) return null;
  const row = db.prepare('SELECT user_id FROM extensions WHERE id = ?').get(box.extension_id);
  return row?.user_id ?? null;
}

/**
 * Who may hear a message.
 *
 *   customer_user   their own mailbox only
 *   customer_admin  any mailbox on their account -- they are the data
 *                   controller, and somebody has to be able to reach the
 *                   messages of a person who has left
 *   reseller/super  nobody's, unless the account has granted provider
 *                   playback -- the same switch that governs call recordings,
 *                   because it is the same question and one answer is easier
 *                   to reason about than two
 *
 * Returns a reason when the answer is no, so the API can say which of these
 * it was rather than a flat 403.
 */
export function playbackDenial(req, box, message, recordingSettings) {
  if (message && message.status === 'deleted') return 'This message has been deleted';
  if (message && message.status === 'missing') return 'The audio for this message is missing';

  const role = req.user.role;
  if (role === 'customer_user') {
    return holderOf(box) === req.user.id ? null : 'You can only listen to your own voicemail';
  }
  if (role === 'customer_admin') return null;
  // The platform operator runs the switch the message sits on; the grant
  // below is what an account extends to its *reseller*. A platform admin
  // can do anything for any customer or reseller, and that includes this.
  if (role === 'super_admin') return null;
  if (!recordingSettings?.allow_provider_playback) {
    return 'This account has not granted its provider access to call audio';
  }
  return null;
}

/** SQL narrowing a message query to what this caller may see. */
export function messageFilter(req) {
  const { sql, params } = req.scope.tenantFilter('m.tenant_id');
  if (req.user.role === 'customer_user') {
    // Their own lines only. A colleague's messages are not theirs to know
    // the existence of, let alone hear.
    return {
      sql: `${sql} AND m.box_id IN (
              SELECT b.id FROM voicemail_boxes b
               JOIN extensions e ON e.id = b.extension_id
              WHERE e.user_id = ?)`,
      params: [...params, req.user.id],
    };
  }
  return { sql, params };
}

// -------------------------------------------------------------- retention ---

export function expiryFor(receivedAt, days = DEFAULT_RETENTION_DAYS) {
  const n = Number(days);
  if (!Number.isFinite(n) || n <= 0) return null;
  const at = new Date(receivedAt);
  if (Number.isNaN(at.getTime())) return null;
  at.setUTCDate(at.getUTCDate() + n);
  return at.toISOString();
}

/**
 * Deletes the audio of expired messages, leaving the row marked deleted.
 *
 * Unheard messages are left alone whatever their age. Destroying something
 * nobody has listened to is a different act from clearing out an inbox that
 * has been read -- and a person back from three months' leave should still
 * find their messages.
 */
export function sweepExpired({ now = new Date().toISOString() } = {}) {
  const due = db
    .prepare(
      `SELECT id, path FROM voicemail_messages
        WHERE status = 'stored' AND listened_at IS NOT NULL
          AND expires_at IS NOT NULL AND expires_at <= ?`,
    )
    .all(now);

  let removed = 0;
  let failed = 0;
  for (const m of due) {
    const full = resolveFile(m.path);
    try {
      // removeMedia rather than unlink: a sealed file lives under a different
      // name, and deleting the plaintext name of one deletes nothing while
      // reporting that the audio is gone.
      if (full) removeMedia(full);
      db.prepare(
        `UPDATE voicemail_messages SET status='deleted', deleted_at=?, deleted_by='retention', bytes=0
          WHERE id=?`,
      ).run(now, m.id);
      removed++;
    } catch (err) {
      console.error(`[voicemail] could not delete ${m.path}: ${err.message}`);
      failed++;
    }
  }
  // The mailbox's own retention: delete messages after N days, whether or not
  // anybody listened.
  //
  // A separate rule from expires_at above, which is "delete N days after it
  // was heard" and only ever touches a message somebody has played. Both are
  // wanted and they answer different questions -- one is tidying, the other is
  // a retention policy somebody set because they do not want a year of
  // recorded voices sitting on a disk. Applied here rather than by stamping
  // expires_at at delivery, so changing the policy applies to messages already
  // in the box instead of only to ones that arrive afterwards.
  const aged = db
    .prepare(
      // -1 on the mailbox means follow the account. 0 means never, chosen
      // deliberately, and the two must not collapse: reading an existing 0 as
      // "follow the account" would delete messages somebody had explicitly
      // asked to keep, once, quietly, on the upgrade that introduced this.
      `SELECT m.id, m.path FROM voicemail_messages m
         JOIN voicemail_boxes b ON b.id = m.box_id
         JOIN tenants t ON t.id = b.tenant_id
        WHERE m.status = 'stored'
          AND CASE WHEN b.retention_days = -1 THEN t.voicemail_retention_days
                   ELSE b.retention_days END > 0
          AND julianday(?) - julianday(m.received_at) >=
              CASE WHEN b.retention_days = -1 THEN t.voicemail_retention_days
                   ELSE b.retention_days END`,
    )
    .all(now);
  for (const m of aged) {
    const full = resolveFile(m.path);
    try {
      // removeMedia rather than unlink: a sealed file lives under a different
      // name, and deleting the plaintext name of one deletes nothing while
      // reporting that the audio is gone.
      if (full) removeMedia(full);
      db.prepare(
        `UPDATE voicemail_messages SET status='deleted', deleted_at=?, deleted_by='retention', bytes=0
          WHERE id=?`,
      ).run(now, m.id);
      removed++;
    } catch (err) {
      console.error(`[voicemail] could not delete ${m.path}: ${err.message}`);
      failed++;
    }
  }

  const unheard = db
    .prepare(
      `SELECT count(*) AS n FROM voicemail_messages
        WHERE status='stored' AND listened_at IS NULL
          AND expires_at IS NOT NULL AND expires_at <= ?`,
    )
    .get(now).n;

  return { removed, failed, kept_unheard: unheard };
}

// -------------------------------------------------------- playback tokens ---

/**
 * Shared with recordings, keyed on a different `kind` -- so a token minted
 * for a call recording cannot fetch a voicemail message, and the reverse.
 */
export const playbackToken = (messageId, userId) => mediaToken('voicemail', messageId, userId);

export function verifyPlaybackToken(token, expectedId) {
  const claims = verifyMediaToken('voicemail', token, expectedId);
  return claims && { messageId: claims.id, userId: claims.userId, staff: claims.staff };
}

/**
 * Which greeting, folded into the token's `kind` rather than into its id.
 *
 * The kind derives the signing key (see lib/media-token.js), so a token
 * minted for the normal greeting does not merely compare unequal against the
 * temporary one -- it fails the signature check outright, with no branch left
 * to forget. The id stays the mailbox, which is what the route has.
 */
const greetingKind = (kind) => `voicemail-greeting/${GREETINGS[kind] ?? 'unknown'}`;

export const greetingToken = (boxId, kind, userId) =>
  mediaToken(greetingKind(kind), boxId, userId);

export function verifyGreetingToken(token, boxId, kind) {
  if (!Object.hasOwn(GREETINGS, kind)) return null;
  const claims = verifyMediaToken(greetingKind(kind), token, boxId);
  return claims && { boxId: claims.id, kind, userId: claims.userId, staff: claims.staff };
}
