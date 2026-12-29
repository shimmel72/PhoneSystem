import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { secretKey } from './secrets.js';
import { carriesPhi } from './phi.js';

/**
 * The recordings, voicemail and faxes, encrypted where they sit.
 *
 * The credentials in the database have been AES-256-GCM since the beginning
 * and the audio beside them was plaintext -- which is the wrong way round for
 * a medical account, where the recording *is* the sensitive thing and a SIP
 * password is only a way of making phone calls.
 *
 * ---------------------------------------------------------------------------
 * The honest shape of this, before anything else
 *
 * The portal does not write these files. Asterisk does: MixMonitor writes the
 * recording, app_voicemail writes the message, ReceiveFax writes the TIFF. So
 * there is no moment at which this code could encrypt on the way to disk, and
 * pretending otherwise would be the worst kind of security feature -- one that
 * reports success about a thing it never did.
 *
 * What happens instead is that a file is *sealed* shortly after the switch
 * writes it, by the same sweep that already indexes it. Between the switch
 * closing the file and the seal there is a window, usually seconds, in which
 * the plaintext is on disk. That window is real and is written down here
 * rather than glossed: closing it needs full-disk encryption underneath
 * Asterisk (LUKS on the spool volume), which is a deployment decision, and
 * docs/hipaa.md says so.
 *
 * What sealing does buy is everything that happens to a file *after* it is
 * written: a backup tarball, a copied directory, a disk sent for warranty
 * replacement, an operator with shell access and no business listening to a
 * patient's voicemail. The key lives outside the database and, properly
 * deployed, outside the backup.
 * ---------------------------------------------------------------------------
 *
 * The stored form is self-describing, so nothing here needs the database to
 * read a file back:
 *
 *   'PSMV1' | plaintext length (8 bytes BE) | iv (12) | tag (16) | ciphertext
 *
 * GCM rather than CTR because it authenticates: a file altered on disk fails
 * to open rather than playing as plausible noise. The cost is that it cannot
 * be decrypted from the middle, so a range request reads the whole file and
 * slices -- fine for a voicemail, and the reason there is a size ceiling
 * below.
 */

const MAGIC = Buffer.from('PSMV1', 'ascii');
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = MAGIC.length + 8 + IV_LEN + TAG_LEN;

/** What a sealed file is called: the same path with .enc after it. */
export const ENC_SUFFIX = '.enc';
export const sealedPath = (absolute) => `${absolute}${ENC_SUFFIX}`;

/**
 * Which accounts get this.
 *
 *   phi  (default)  only accounts marked as carrying health information
 *   all             every account on the platform
 *   off             nobody
 *
 * `phi` rather than `all` by default for the same reason the flag exists at
 * all: a switch has one medical practice and forty businesses that are not,
 * and turning an unfamiliar cryptosystem on over an estate that did not ask
 * for it is how a deployment loses audio. `all` is the better answer once a
 * deployment has run on `phi` for a while and trusts it.
 */
export function policy() {
  const wanted = String(process.env.MEDIA_ENCRYPTION || '').trim().toLowerCase();
  return ['off', 'phi', 'all'].includes(wanted) ? wanted : 'phi';
}

/** Whether a file belonging to this account should be sealed. */
export function shouldSeal(tenantId) {
  const mode = policy();
  if (mode === 'off') return false;
  if (mode === 'all') return true;
  return carriesPhi(tenantId);
}

/**
 * The ceiling on what will be decrypted into memory at once.
 *
 * A sealed file is read whole -- GCM cannot be opened from the middle -- so a
 * pathological file would be a way to exhaust the process. 256 MB is far
 * above any voicemail or any call this platform records and far below
 * anything that would matter; a file past it is refused with a reason rather
 * than allocated.
 */
const MAX_BYTES = Number(process.env.MEDIA_MAX_BYTES || 256 * 1024 * 1024);

export class MediaError extends Error {
  constructor(message, { code = 'media' } = {}) {
    super(message);
    this.code = code;
  }
}

// ----------------------------------------------------------------- sealing ---

/**
 * Seals one file in place: writes the encrypted form beside it, fsyncs, and
 * only then removes the plaintext.
 *
 * That order is the whole of the crash safety. Removing the plaintext first,
 * or trusting the write without a flush, means a power cut between the two
 * steps loses the recording -- and a retention system that loses audio is
 * worse than one that keeps it too long.
 *
 * Returns the hash and length of the *plaintext*, which is what the database
 * records and what an integrity check compares against later.
 */
export function sealFile(absolute) {
  if (!absolute || !fs.existsSync(absolute)) {
    throw new MediaError(`Nothing to seal at ${absolute}`, { code: 'missing' });
  }
  const stored = sealBuffer(absolute, fs.readFileSync(absolute));
  fs.unlinkSync(absolute);
  return stored;
}

/**
 * Stores bytes sealed that were never a file: what `absolute` would hold in
 * the clear is written as its sealed form alone. For what the portal is handed
 * itself, where there is no switch to write it first.
 */
export function sealBuffer(absolute, plain) {
  if (plain.length > MAX_BYTES) {
    throw new MediaError(`${absolute} is ${plain.length} bytes, past MEDIA_MAX_BYTES`, { code: 'too_big' });
  }

  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', secretKey(), iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();

  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(plain.length));
  const out = Buffer.concat([MAGIC, length, iv, tag, body]);

  const target = sealedPath(absolute);
  const temp = `${target}.tmp`;
  const fd = fs.openSync(temp, 'w', 0o600);
  try {
    fs.writeSync(fd, out);
    // Not optional. Without it the rename can land before the bytes do, and
    // the plaintext is deleted a line later.
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, target);

  return {
    sha256: crypto.createHash('sha256').update(plain).digest('hex'),
    bytes: plain.length,
  };
}

/** Puts a sealed file back as plaintext -- for turning the feature off again. */
export function unsealFile(absolute) {
  const sealed = sealedPath(absolute);
  if (!fs.existsSync(sealed)) return false;
  const plain = openSealed(sealed);
  const temp = `${absolute}.tmp`;
  const fd = fs.openSync(temp, 'w', 0o600);
  try {
    fs.writeSync(fd, plain);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, absolute);
  fs.unlinkSync(sealed);
  return true;
}

function openSealed(sealed) {
  const raw = fs.readFileSync(sealed);
  if (raw.length < HEADER_LEN || !raw.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new MediaError(`${sealed} is not a sealed media file`, { code: 'not_sealed' });
  }
  let at = MAGIC.length;
  const length = Number(raw.readBigUInt64BE(at));
  at += 8;
  const iv = raw.subarray(at, at + IV_LEN);
  at += IV_LEN;
  const tag = raw.subarray(at, at + TAG_LEN);
  at += TAG_LEN;

  const decipher = crypto.createDecipheriv('aes-256-gcm', secretKey(), iv);
  decipher.setAuthTag(tag);
  let plain;
  try {
    plain = Buffer.concat([decipher.update(raw.subarray(at)), decipher.final()]);
  } catch {
    // The two reasons are worth telling apart in the message, because they
    // send somebody to completely different places: a changed key is a
    // configuration mistake that a restore can fix, and a changed file is an
    // integrity failure that has to be reported.
    throw new MediaError(
      `${sealed} would not decrypt -- either SECRET_KEY has changed or the file has been altered`,
      { code: 'tampered' },
    );
  }
  if (plain.length !== length) {
    throw new MediaError(`${sealed} is not the length it claims`, { code: 'tampered' });
  }
  return plain;
}

/**
 * What every indexing path wants: the file measured, hashed, and sealed if
 * this account's media is sealed.
 *
 * One function because the alternative is three copies of the same three
 * lines, and the failure mode of three copies is the one where a new kind of
 * media is added and quietly stays in the clear.
 *
 * A seal that fails does not fail the indexing. The recording exists and the
 * row has to exist too, or the platform has audio on disk that nothing knows
 * about and nothing will ever delete; the sweep tries again, and the
 * compliance report counts what is still in the clear.
 */
export function sealIfWanted(tenantId, absolute) {
  const at = locate(absolute);
  if (!at.exists) return { exists: false, bytes: 0, sha256: '', sealed: false };
  if (at.sealed) {
    const plain = openSealed(at.path);
    return { exists: true, bytes: plain.length, sha256: sha256Of(plain), sealed: true };
  }
  if (!shouldSeal(tenantId)) {
    const plain = fs.readFileSync(at.path);
    return { exists: true, bytes: plain.length, sha256: sha256Of(plain), sealed: false };
  }
  try {
    const { sha256, bytes } = sealFile(at.path);
    return { exists: true, bytes, sha256, sealed: true };
  } catch (err) {
    console.error(`[media] could not seal ${absolute}: ${err.message}`);
    const plain = fs.readFileSync(at.path);
    return { exists: true, bytes: plain.length, sha256: sha256Of(plain), sealed: false };
  }
}

// ----------------------------------------------------------------- reading ---

/**
 * Where a file actually is, and in which form.
 *
 * Both forms are looked for on every read, always, and that is deliberate:
 * an estate mid-sweep has some of each, turning the policy off leaves sealed
 * files behind, and a reader that trusted the setting rather than the disk
 * would fail on exactly those.
 */
export function locate(absolute) {
  if (!absolute) return { exists: false, sealed: false, path: null };
  const enc = sealedPath(absolute);
  if (fs.existsSync(enc)) return { exists: true, sealed: true, path: enc };
  if (fs.existsSync(absolute)) return { exists: true, sealed: false, path: absolute };
  return { exists: false, sealed: false, path: null };
}

export const mediaExists = (absolute) => locate(absolute).exists;

/** The size of the media as the listener hears it, not as it sits on disk. */
export function mediaBytes(absolute) {
  const at = locate(absolute);
  if (!at.exists) return 0;
  if (!at.sealed) return fs.statSync(at.path).size;
  // From the header, so this stays cheap on a large file.
  const fd = fs.openSync(at.path, 'r');
  try {
    const head = Buffer.alloc(MAGIC.length + 8);
    fs.readSync(fd, head, 0, head.length, 0);
    if (!head.subarray(0, MAGIC.length).equals(MAGIC)) return fs.statSync(at.path).size;
    return Number(head.readBigUInt64BE(MAGIC.length));
  } finally {
    fs.closeSync(fd);
  }
}

/** The whole file, decrypted if it needs to be. */
export function readMedia(absolute) {
  const at = locate(absolute);
  if (!at.exists) throw new MediaError(`No media at ${absolute}`, { code: 'missing' });
  return at.sealed ? openSealed(at.path) : fs.readFileSync(at.path);
}

/**
 * A stream of the file, or of one byte range of it.
 *
 * Plain files stream from disk as before -- an hour-long recording should not
 * be read into memory because the feature exists. A sealed file is decrypted
 * whole and the range sliced from it, which is what GCM costs and why
 * MAX_BYTES is checked at seal time.
 */
export function streamMedia(absolute, range = null) {
  const at = locate(absolute);
  if (!at.exists) throw new MediaError(`No media at ${absolute}`, { code: 'missing' });

  if (!at.sealed) {
    return range
      ? fs.createReadStream(at.path, { start: range.start, end: range.end })
      : fs.createReadStream(at.path);
  }
  const plain = openSealed(at.path);
  return Readable.from(range ? plain.subarray(range.start, range.end + 1) : plain);
}

/**
 * Hands a real plaintext path to something that can only take one.
 *
 * ffmpeg, spandsp's TIFF reader and the transcription upload all take a file
 * rather than bytes. For a sealed file that means a temporary copy, which is
 * plaintext on disk -- so it is written 0600 into the process's own temporary
 * directory and removed in a finally, including when the callback throws.
 *
 * Callers that can take a Buffer should use readMedia instead. This exists for
 * the ones that cannot.
 */
export function withPlaintext(absolute, fn) {
  const at = locate(absolute);
  if (!at.exists) throw new MediaError(`No media at ${absolute}`, { code: 'missing' });
  if (!at.sealed) return fn(at.path);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psmedia-'));
  const temp = path.join(dir, path.basename(absolute));
  try {
    fs.writeFileSync(temp, openSealed(at.path), { mode: 0o600 });
    const out = fn(temp);
    // A promise has to be waited for, or the file is removed while whatever
    // was handed it is still reading.
    if (out && typeof out.then === 'function') {
      return out.finally(() => fs.rmSync(dir, { recursive: true, force: true }));
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return out;
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

/** Removes a file in whichever form it is in. Used by every disposal path. */
export function removeMedia(absolute) {
  const at = locate(absolute);
  if (!at.exists) return false;
  fs.unlinkSync(at.path);
  return true;
}

// --------------------------------------------------------------- integrity ---

export const sha256Of = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * Whether the file on disk is still the file that was recorded.
 *
 * 45 CFR 164.312(c)(1) asks for a way to tell that ePHI has not been altered
 * or destroyed improperly, and a stored hash is the cheap honest version of
 * it. Not a defence against somebody who can also rewrite the database -- it
 * is a smoke detector, not a lock.
 *
 * Returns a verdict rather than throwing, because every caller wants to say
 * something different about it: the sweep counts, the download refuses, the
 * report lists.
 */
export function verifyMedia(absolute, expected) {
  const at = locate(absolute);
  if (!at.exists) return { ok: false, reason: 'missing', sha256: '' };
  let plain;
  try {
    plain = at.sealed ? openSealed(at.path) : fs.readFileSync(at.path);
  } catch (err) {
    return { ok: false, reason: err.code === 'tampered' ? 'tampered' : 'unreadable', sha256: '' };
  }
  const sha256 = sha256Of(plain);
  // Nothing to compare against is not a pass and not a failure: it is a file
  // recorded before hashes were kept, and saying "ok" about it would be a lie
  // the report then repeats.
  if (!expected) return { ok: null, reason: 'unknown', sha256 };
  return { ok: sha256 === expected, reason: sha256 === expected ? '' : 'changed', sha256 };
}
