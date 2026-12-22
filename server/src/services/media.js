import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';

/**
 * An account's own hold music and recorded prompts.
 *
 * Uploaded in the portal, converted to the one format Asterisk plays (see
 * services/audio.js), and kept per account:
 *
 *   <voicemail spool>/portal-media/tenant-<id>/prompts/<name>.wav
 *   <voicemail spool>/portal-media/tenant-<id>/moh/<name>/<name>.wav
 *
 * Inside the voicemail spool because that is the one directory a deployment
 * already has where the portal writes and Asterisk reads -- greetings go
 * there for the same reason. Nothing else on the platform looks at
 * `portal-media`: app_voicemail only opens the mailboxes it is configured
 * with, and the portal's own mailbox scans only the tenant-<id> folders.
 *
 * A name is the only handle anything else has on a file, and it is always
 * read together with an account: a queue, a menu or an account setting
 * stores `prompt:<name>` or `moh:<name>`, and the generators resolve it
 * against *that* account's rows and folder (services/media-refs.js). There is
 * no way to write another account's path into a reference, because no path
 * is ever stored.
 */

export const KINDS = { prompt: 'Prompt', moh: 'Hold music' };
/** The switch's name for an uploaded class; never accepted as a typed name. */
export const UPLOADED_CLASS = /^t\d+-/;
/**
 * A stock class name no file may hold: the one word the tripwire
 * (lib/config-tripwire.js) refuses a generated file for without a
 * parenthesis, and it fits the class-name pattern. res_parking.conf and the
 * queue file are every account's, so one lot or queue saved with it would
 * stop the file changing for everybody. Refused on the way in
 * (mediaRefProblem) and written as `default` on the way out (mohClassFor).
 */
export const UNWRITABLE_CLASS = /monitor_exec/i;
/** A sound that ships with the switch: letters, digits, `_ - . /`. */
export const STOCK_SOUND = /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,120}$/;
export const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** Longest recording accepted, in seconds. */
export const MAX_SECONDS = { prompt: 5 * 60, moh: 20 * 60 };
/** Largest upload accepted, before conversion. */
export const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;

const here = path.dirname(new URL(import.meta.url).pathname);

/** The same spool the voicemail store uses; see services/voicemail.js storageRoot(). */
export function mediaRoot(env = process.env) {
  const spool = path.resolve(env.VOICEMAIL_DIR || path.join(here, '..', '..', 'data', 'voicemail'));
  return path.join(spool, 'portal-media');
}

/** A typed name as a stored one: lower case, hyphens, nothing else. */
export const slug = (v) =>
  String(v ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

const tenantDir = (tenantId) => path.join(mediaRoot(), `tenant-${Number(tenantId)}`);

/** Where a file lives. Name checked again here: this is the line that holds. */
export function mediaPath(tenantId, kind, name) {
  if (!NAME.test(String(name ?? '')) || !KINDS[kind]) return null;
  return kind === 'prompt'
    ? path.join(tenantDir(tenantId), 'prompts', `${name}.wav`)
    : path.join(tenantDir(tenantId), 'moh', name, `${name}.wav`);
}

/** The switch's name for an account's hold-music class. */
export const mohClassName = (tenantId, name) => `t${Number(tenantId)}-${name}`;

/**
 * Whether the table exists yet. The sync runs from the checkout the moment
 * an update pulls it, and the portal -- which is what creates the table --
 * may not have restarted yet; a generator that asked for it would fail every
 * minute until it did, and the switch would stop getting any changes at all.
 */
export function mediaTableReady() {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'media_files'").get());
}

export function findMedia(tenantId, kind, name) {
  if (!mediaTableReady()) return null;
  return db.prepare('SELECT * FROM media_files WHERE tenant_id = ? AND kind = ? AND name = ?').get(Number(tenantId), kind, String(name)) ?? null;
}

/** Whether the file is really there -- a row whose file was removed is "broken". */
export function mediaPresent(row) {
  const file = row && mediaPath(row.tenant_id, row.kind, row.name);
  return Boolean(file && fs.existsSync(file));
}

/**
 * Where an account's stored references point, so a list can say what uses a
 * file and a delete can say what will break.
 */
export function referencesTo(tenantId, kind, name) {
  const value = `${kind}:${name}`;
  const out = [];
  if (kind === 'moh') {
    for (const q of db.prepare('SELECT id, number, name FROM queues WHERE tenant_id = ? AND music_class = ?').all(tenantId, value)) {
      out.push({ type: 'queue', id: q.id, label: `queue ${q.number} ${q.name}` });
    }
    for (const p of db.prepare('SELECT id, name FROM park_groups WHERE tenant_id = ? AND music_class = ?').all(tenantId, value)) {
      out.push({ type: 'park_group', id: p.id, label: `park group ${p.name}` });
    }
    const t = db.prepare('SELECT id FROM tenants WHERE id = ? AND moh_class = ?').get(tenantId, value);
    if (t) out.push({ type: 'account', id: t.id, label: 'the account\'s hold music' });
  } else {
    for (const q of db
      .prepare('SELECT id, number, name FROM queues WHERE tenant_id = ? AND ? IN (join_announce, periodic_announce, agent_announce)')
      .all(tenantId, value)) {
      out.push({ type: 'queue', id: q.id, label: `queue ${q.number} ${q.name}` });
    }
    for (const i of db.prepare('SELECT id, number, name FROM ivrs WHERE tenant_id = ? AND greeting = ?').all(tenantId, value)) {
      out.push({ type: 'ivr', id: i.id, label: `menu ${i.number} ${i.name}` });
    }
    const t = db.prepare('SELECT id FROM tenants WHERE id = ? AND after_hours_prompt = ?').get(tenantId, value);
    if (t) out.push({ type: 'account', id: t.id, label: 'the after-hours announcement' });
  }
  return out;
}

export function listMedia(tenantId) {
  return db
    .prepare('SELECT * FROM media_files WHERE tenant_id = ? ORDER BY kind, name')
    .all(Number(tenantId))
    .map((r) => ({ ...r, present: mediaPresent(r), used_by: referencesTo(r.tenant_id, r.kind, r.name) }));
}

/**
 * What is wrong with a stored reference, or null when nothing is. Only the
 * account's own names are ever looked at.
 *
 * A value without a prefix is a sound or class that ships with the switch
 * (custom/welcome, default) and is not checked here -- the portal cannot see
 * the switch's sound folder -- but its shape is.
 */
export function mediaRefProblem(tenantId, kind, value) {
  const v = String(value ?? '').trim();
  if (!v) return null;
  const prefix = `${kind}:`;
  if (v.startsWith('prompt:') || v.startsWith('moh:')) {
    if (!v.startsWith(prefix)) {
      return kind === 'moh' ? 'That is a recorded prompt, not hold music.' : 'That is hold music, not a recorded prompt.';
    }
    const name = v.slice(prefix.length);
    const row = NAME.test(name) ? findMedia(tenantId, kind, name) : null;
    if (!row) return `No ${KINDS[kind].toLowerCase()} called "${name}" has been uploaded to this account. Upload it under Settings, Calls, Hold music and prompts, or pick one from the list.`;
    if (!mediaPresent(row)) return `The file for "${name}" is missing from the server. Upload it again under Settings, Calls, Hold music and prompts.`;
    return null;
  }
  if (kind === 'moh') {
    // t<account>-<name> is how uploaded music is named on the switch, so a
    // name of that shape typed in would play another account's upload.
    if (UPLOADED_CLASS.test(v)) return `"${v}" is not a name you can use. Pick hold music you uploaded from the list.`;
    return /^[A-Za-z0-9_-]{1,60}$/.test(v) && !UNWRITABLE_CLASS.test(v)
      ? null
      : `"${v}" is not a hold-music name. Use "default" or pick one you uploaded.`;
  }
  return STOCK_SOUND.test(v) && !v.includes('..') ? null : `"${v}" is not a sound name. Pick a prompt you uploaded.`;
}

/**
 * Refuses a save that names a prompt or hold music the account does not have.
 * Only fields that changed are checked, so an unrelated edit to a queue whose
 * file has since gone still saves (and the queue shows it as broken).
 */
export function assertMediaRefs(tenantId, fields, body, existing = {}) {
  for (const [field, { kind, label }] of Object.entries(fields)) {
    // Stored trimmed, so what is saved is exactly what is looked up -- a
    // trailing space would resolve on the switch and be missed by "used by".
    if (typeof body[field] === 'string') body[field] = body[field].trim();
    if (body[field] === undefined || body[field] === existing[field]) continue;
    const problem = mediaRefProblem(tenantId, kind, body[field]);
    if (problem) throw new HttpError(422, `${label}: ${problem}`);
  }
}

/** The stored references on a row that no longer resolve, for the screen. */
export function brokenRefs(tenantId, fields, row) {
  const out = [];
  for (const [field, { kind, label }] of Object.entries(fields)) {
    const v = String(row?.[field] ?? '');
    if (!v.startsWith(`${kind}:`)) continue;
    const problem = mediaRefProblem(tenantId, kind, v);
    if (problem) out.push({ field, label, value: v, problem });
  }
  return out;
}

export const QUEUE_MEDIA = {
  music_class: { kind: 'moh', label: 'Hold music' },
  join_announce: { kind: 'prompt', label: 'Announcement on joining' },
  periodic_announce: { kind: 'prompt', label: 'Periodic announcement' },
  agent_announce: { kind: 'prompt', label: 'Announcement to the agent' },
};
export const IVR_MEDIA = { greeting: { kind: 'prompt', label: 'Greeting' } };
export const PARK_MEDIA = { music_class: { kind: 'moh', label: 'Hold music' } };
export const ACCOUNT_MEDIA = {
  moh_class: { kind: 'moh', label: 'Hold music' },
  after_hours_prompt: { kind: 'prompt', label: 'After-hours announcement' },
};

/**
 * Writes a converted recording where the switch can play it.
 *
 * Readable by Asterisk, which runs as another user: the folders take the
 * spool's group and are group-readable, the same arrangement greetings rely
 * on (see services/voicemail.js).
 */
export function writeMedia(tenantId, kind, name, wav) {
  const file = mediaPath(tenantId, kind, name);
  if (!file) throw new HttpError(422, 'That name cannot be used. Use letters, numbers and hyphens.');
  const root = mediaRoot();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o2775 });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, wav, { mode: 0o644 });
    fs.renameSync(tmp, file);
  } catch (err) {
    throw new HttpError(
      500,
      `The file could not be saved on the server (${err.code || err.message}). The portal needs to be able to write ${root}: ` +
        'it is inside the voicemail spool, so the same group and permissions that let it save greetings apply.',
    );
  }
  // Group of the spool, so Asterisk (in that group) can read it. Best effort.
  try {
    const spool = fs.statSync(path.dirname(root));
    for (const p of [root, tenantDir(tenantId), path.dirname(file), file]) {
      try {
        fs.chownSync(p, fs.statSync(p).uid, spool.gid);
      } catch {}
    }
  } catch {}
  return file;
}

export function removeMediaFile(row) {
  const file = mediaPath(row.tenant_id, row.kind, row.name);
  if (!file) return;
  fs.rmSync(file, { force: true });
  if (row.kind === 'moh') fs.rmSync(path.dirname(file), { recursive: true, force: true });
}

// ------------------------------------------------------------ hold music ---

export const MOH_MARKER = '; generated by the Skyway portal -- hold music';
export const MOH_FILE = 'musiconhold_portal.conf';
export const MOH_INCLUDE = `#tryinclude "${MOH_FILE}"`;

/**
 * The accounts' own hold-music classes, for musiconhold.conf to include.
 * One class per uploaded file whose file is there, named t<account>-<name>
 * so no two accounts can share one. Empty when nobody has uploaded any.
 */
export function renderMusicOnHold() {
  if (!mediaTableReady()) return '';
  const rows = db
    .prepare(
      `SELECT m.* FROM media_files m JOIN tenants t ON t.id = m.tenant_id
        WHERE m.kind = 'moh' AND t.status != 'cancelled' ORDER BY m.tenant_id, m.name`,
    )
    .all()
    .filter(mediaPresent);
  if (!rows.length) return '';
  const L = [MOH_MARKER, `; ${new Date().toISOString()}`, '; Uploaded in the portal (Settings, Calls, Hold music and prompts). Do not edit.', ''];
  for (const r of rows) {
    L.push(`[${mohClassName(r.tenant_id, r.name)}]`, 'mode=files', `directory=${path.dirname(mediaPath(r.tenant_id, 'moh', r.name))}`, 'sort=alpha', '');
  }
  return L.join('\n') + '\n';
}

/**
 * musiconhold.conf with the include for the generated file, or null when it
 * already has one. The rest of the file is the switch's and left as it is.
 */
export function musicOnHoldWithInclude(existing) {
  const includes = new RegExp(`^\\s*#(?:try)?include\\s+"?${MOH_FILE.replace('.', '\\.')}"?\\s*$`);
  if (existing != null && existing.split('\n').some((l) => includes.test(l))) return null;
  const base = existing ?? '[default]\nmode=files\ndirectory=moh\n';
  return `${base.replace(/\n*$/, '\n')}\n; The accounts' own hold music, written by the portal.\n${MOH_INCLUDE}\n`;
}
