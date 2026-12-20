import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Moving everything the encryption key protects onto a new key.
 *
 * Two kinds of thing are encrypted with it, in two formats, and both are
 * written by the server code this mirrors:
 *
 *   stored credentials  'enc:v1:<iv>:<tag>:<ciphertext>' in a database
 *                       column (server/src/lib/secrets.js)
 *   sealed media        a file ending .enc that starts 'PSMV1'
 *                       (server/src/lib/media-vault.js)
 *
 * Both are AES-256-GCM, which is what makes the rotation resumable without a
 * record of which rows are done: GCM refuses to open with the wrong key, so a
 * value opens with the old key (not yet moved), with the new one (moved
 * already, by a run that was interrupted), or with neither (damaged, and left
 * exactly as it was). Nothing is ever guessed.
 */

export const PREFIX = 'enc:v1:';
const MAGIC = Buffer.from('PSMV1', 'ascii');
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = MAGIC.length + 8 + IV_LEN + TAG_LEN;

function openValue(stored, key) {
  const [iv, tag, body] = String(stored).slice(PREFIX.length).split(':');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]);
}

function sealValue(plain, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return PREFIX + [iv.toString('base64'), cipher.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
}

const opens = (fn) => {
  try {
    return fn();
  } catch {
    return null;
  }
};

/** One stored value: { state: 'moved' | 'already' | 'unreadable', value }. */
export function rekeyValue(stored, oldKey, newKey) {
  const plain = opens(() => openValue(stored, oldKey));
  if (plain) return { state: 'moved', value: sealValue(plain, newKey) };
  if (opens(() => openValue(stored, newKey))) return { state: 'already', value: stored };
  return { state: 'unreadable', value: stored };
}

function openMedia(raw, key) {
  if (raw.length < HEADER_LEN || !raw.subarray(0, MAGIC.length).equals(MAGIC)) return null;
  let at = MAGIC.length + 8;
  const iv = raw.subarray(at, at + IV_LEN);
  at += IV_LEN;
  const tag = raw.subarray(at, at + TAG_LEN);
  at += TAG_LEN;
  return opens(() => {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(raw.subarray(at)), decipher.final()]);
  });
}

function sealMedia(plain, key) {
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(plain.length));
  return Buffer.concat([MAGIC, length, iv, cipher.getAuthTag(), body]);
}

/**
 * One sealed file, rewritten under the new key the way the vault writes one:
 * beside it, flushed, then renamed over it -- so a power cut leaves either
 * the old file or the new one, never half of either.
 */
export function rekeyFile(file, oldKey, newKey) {
  const raw = fs.readFileSync(file);
  if (raw.length < HEADER_LEN || !raw.subarray(0, MAGIC.length).equals(MAGIC)) return 'not-sealed';
  const plain = openMedia(raw, oldKey);
  if (!plain) return openMedia(raw, newKey) ? 'already' : 'unreadable';
  const temp = `${file}.rekey.tmp`;
  const fd = fs.openSync(temp, 'w', 0o600);
  try {
    fs.writeSync(fd, sealMedia(plain, newKey));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
  return 'moved';
}

/** Every sealed file under these directories. */
export function sealedFiles(dirs) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.enc')) out.push(full);
    }
  };
  for (const dir of dirs) walk(dir);
  return out;
}

/**
 * Every encrypted value in the database, moved to the new key.
 *
 * Every column of every table is looked at, rather than a list of the ones
 * known to be encrypted: a list is a thing a new feature forgets to join,
 * and a value left on the old key is a credential nobody can read the day
 * the old key is gone. One transaction per table, so an interrupted run
 * leaves each table wholly moved or wholly not.
 */
export function rekeyDatabase(db, oldKey, newKey) {
  const totals = { moved: 0, already: 0, unreadable: 0, where: [] };
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((r) => r.name);
  for (const table of tables) {
    const columns = db.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all().map((c) => c.name);
    const q = (name) => `"${name.replace(/"/g, '""')}"`;
    db.transaction(() => {
      for (const column of columns) {
        let rows;
        try {
          rows = db.prepare(`SELECT rowid AS _rid, ${q(column)} AS v FROM ${q(table)} WHERE ${q(column)} LIKE 'enc:v1:%'`).all();
        } catch {
          continue; // a table without rowids holds nothing of ours
        }
        if (!rows.length) continue;
        const update = db.prepare(`UPDATE ${q(table)} SET ${q(column)} = ? WHERE rowid = ?`);
        for (const row of rows) {
          const result = rekeyValue(row.v, oldKey, newKey);
          totals[result.state]++;
          if (result.state === 'moved') update.run(result.value, row._rid);
          if (result.state === 'unreadable' && totals.where.length < 20) totals.where.push(`${table}.${column} row ${row._rid}`);
        }
      }
    })();
  }
  return totals;
}

/** Replaces or adds NAME=value in a .env text, keeping everything else. */
export function setEnvLine(text, name, value) {
  const lines = String(text).split(/\r?\n/);
  let found = false;
  const out = lines.map((line) => {
    if (new RegExp(`^\\s*(export\\s+)?${name}\\s*=`).test(line)) {
      found = true;
      return `${name}=${value}`;
    }
    return line;
  });
  if (!found) {
    if (out.length && out[out.length - 1] === '') out.splice(out.length - 1, 0, `${name}=${value}`);
    else out.push(`${name}=${value}`);
  }
  return out.join('\n');
}

/**
 * Writes a file that holds a secret: beside it first, then renamed over.
 *
 * With the owner and mode of `like` (the file it replaces, or the one it
 * stands in for), because this runs as root and the portal does not: a key
 * file left owned by root at 0600 is a key the portal cannot read, and a
 * portal that cannot read its key refuses to start.
 */
export function writeSecretFile(file, text, like = file) {
  let owner = null;
  try {
    const st = fs.statSync(like);
    owner = { uid: st.uid, gid: st.gid, mode: st.mode & 0o777 };
  } catch {}
  const temp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(temp, 'w', owner?.mode ?? 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (owner) {
    fs.chmodSync(temp, owner.mode);
    try {
      fs.chownSync(temp, owner.uid, owner.gid);
    } catch {
      // Not root, and so not able to give it away -- in which case it is
      // already owned by whoever runs the portal from this account.
    }
  }
  fs.renameSync(temp, file);
}
