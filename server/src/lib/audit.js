import fs from 'node:fs';
import path from 'node:path';
import { db, DB_PATH } from '../db/index.js';

/**
 * The audit log: who changed what in the portal, when, and from where.
 *
 * Two copies of the same entries, for two kinds of reader:
 *
 *   - the `audit_log` table, which the Activity log page reads, filtered and
 *     scoped like everything else;
 *   - `audit.log` beside the database (AUDIT_LOG_FILE), one JSON object per
 *     line, for somebody on the server with `tail -f`, and for shipping to
 *     anything that reads log files.
 *
 * Both are capped by size (AUDIT_LOG_MAX_MB, 100 by default) and trimmed from
 * the oldest end when they pass it -- an audit log that grows forever is one
 * that eventually fills the disk the phone system runs on. A trim is itself
 * recorded, so a gap at the start of the log is explained rather than
 * suspicious.
 *
 * Entries are written by the routes that know what they did (`audit()`), and
 * by middleware/audit-all.js for every other successful change a signed-in
 * user makes, so nothing that changes the portal goes unrecorded.
 */

/**
 * Prepared lazily, not at import time. ESM evaluates every module before the
 * entry point's first statement, so preparing here would hit `audit_log`
 * before index.js gets to call migrate() -- which crashes the server on a
 * database that has not been migrated yet, i.e. a fresh install.
 */
let insert = null;
const statement = () =>
  (insert ??= db.prepare(`
    INSERT INTO audit_log (actor_id, actor_email, actor_role, reseller_id, tenant_id,
                           action, entity, entity_id, detail, ip)
    VALUES (@actor_id, @actor_email, @actor_role, @reseller_id, @tenant_id,
            @action, @entity, @entity_id, @detail, @ip)
  `));

// ------------------------------------------------------------- redaction ---

/**
 * Field names whose values never reach the log: passwords, PINs, keys,
 * tokens, codes, card and carrier account numbers. Matched loosely on
 * purpose -- `keyterm` being masked costs nothing; a password being written
 * to a log file somebody can read costs everything.
 */
const SECRET = /pass|secret|token|pin$|^pin|_pin|key|auth|credential|otp|code$|cvv|cvc|card_?number|account_number|ssn|signature|private/i;
const MAX_STRING = 160;
const MAX_DETAIL = 4000;

/** A request body as something safe and short enough to keep. */
export function redact(value, depth = 0, name = '') {
  // A flag about a secret (`password_shown: true`) is not the secret.
  if (name && SECRET.test(name) && typeof value !== 'boolean') return value === '' || value == null ? value : '[redacted]';
  if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}... (${value.length} chars)` : value;
  }
  if (depth >= 3) return Array.isArray(value) ? `[${value.length} items]` : '{...}';
  if (Array.isArray(value)) {
    const items = value.slice(0, 10).map((v) => redact(v, depth + 1));
    return value.length > 10 ? [...items, `... ${value.length - 10} more`] : items;
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 40)) out[k] = redact(v, depth + 1, k);
    return out;
  }
  return String(value).slice(0, MAX_STRING);
}

/**
 * A request body as the catch-all keeps it: secrets masked, long values cut
 * short, the whole thing bounded. A route's own `audit()` detail is kept as
 * the route wrote it -- some keep a whole replaced template on purpose, so
 * the work it overwrote can be read back.
 */
export function summariseBody(body) {
  const text = JSON.stringify(redact(body ?? {}));
  return text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL)}... (truncated)` : JSON.parse(text);
}

const detailText = (detail) => (typeof detail === 'string' ? detail : JSON.stringify(detail ?? {}));

// ---------------------------------------------------------------- writing ---

/** Records an administrative action. Never throws into the request path. */
export function audit(req, { action, entity = '', entityId = '', tenantId = null, detail = {} }) {
  // Marks the request as recorded, so the catch-all (middleware/audit-all.js)
  // does not write a second, vaguer entry for the same change.
  if (req && typeof req === 'object') req.audited = true;
  const row = {
    actor_id: req?.user?.id ?? null,
    actor_email: req?.user?.email ?? 'anonymous',
    // Support, Billing and Read-only carry the platform's standing for the one
    // request the gate let through; what is written down is who they are.
    actor_role: req?.user?.platform_role ?? req?.user?.role ?? '',
    reseller_id: req?.user?.reseller_id ?? null,
    tenant_id: tenantId ?? req?.user?.tenant_id ?? null,
    action,
    entity,
    entity_id: String(entityId ?? ''),
    // A change made with an API key says which key, as well as whose it is.
    detail: !req?.apiKey
      ? detailText(detail)
      : typeof detail === 'string'
        ? `${detail} [API key ${req.apiKey.prefix}]`
        : detailText({ ...(detail ?? {}), api_key: req.apiKey.prefix }),
    ip: req?.ip || '',
  };
  record(row);
}

/** A row into both copies. */
function record(row) {
  try {
    statement().run(row);
  } catch (err) {
    console.error('[audit] failed to record', row.action, err.message);
  }
  appendFile(row);
  if (++sinceCheck >= CHECK_EVERY) {
    sinceCheck = 0;
    trimAuditLog();
  }
}

// ------------------------------------------------------------------- file ---

/** Where the file copy lives: AUDIT_LOG_FILE, else audit.log beside the database. */
export function auditFilePath() {
  const set = String(process.env.AUDIT_LOG_FILE ?? '').trim();
  if (/^(off|none|false|0)$/i.test(set)) return null;
  return set ? path.resolve(set) : path.join(path.dirname(DB_PATH), 'audit.log');
}

let fileFailed = false;

function appendFile(row) {
  const file = auditFilePath();
  if (!file) return;
  try {
    const line = JSON.stringify({ at: new Date().toISOString(), ...row, detail: safeParse(row.detail) });
    fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
    fileFailed = false;
  } catch (err) {
    // Said once, not on every change: a read-only directory would otherwise
    // fill the service log with the same sentence.
    if (!fileFailed) console.error(`[audit] cannot write ${file}: ${err.message}`);
    fileFailed = true;
  }
}

const safeParse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

// ---------------------------------------------------------------- the cap ---

/** The size each copy may reach, in bytes. AUDIT_LOG_MAX_MB, at least 1, 100 by default. */
export function auditLimitBytes() {
  const mb = Number(process.env.AUDIT_LOG_MAX_MB);
  return Math.round((Number.isFinite(mb) && mb >= 1 ? mb : 100) * 1024 * 1024);
}

/** Trimmed to this share of the limit, so a trim is not needed again at the next entry. */
const KEEP_SHARE = 0.9;
/** Size checks are a scan of the table; every this many entries, and on a timer. */
const CHECK_EVERY = 500;
let sinceCheck = 0;

/** What one row costs, near enough: the text it holds plus a fixed overhead for the rest. */
const ROW_BYTES = `(length(actor_email) + length(actor_role) + length(action) + length(entity)
  + length(entity_id) + length(detail) + length(ip) + length(created_at) + 48)`;

/** The table's size, estimated from what it holds. */
export function auditLogBytes() {
  return db.prepare(`SELECT COALESCE(SUM(${ROW_BYTES}), 0) AS bytes, count(*) AS rows, MIN(created_at) AS oldest FROM audit_log`).get();
}

/**
 * Keeps both copies under the limit, removing the oldest entries first.
 * Returns what it removed, for the caller that wants to say so.
 */
export function trimAuditLog({ limit = auditLimitBytes() } = {}) {
  const result = { tableRows: 0, tableBytes: 0, fileBytes: 0 };
  try {
    const { bytes } = auditLogBytes();
    if (bytes > limit) {
      const excess = bytes - Math.floor(limit * KEEP_SHARE);
      // Walk forward from the oldest until enough has been counted, then
      // remove everything up to there in one statement.
      let removed = 0;
      let cutoff = 0;
      let rows = 0;
      const page = db.prepare(`SELECT id, ${ROW_BYTES} AS b FROM audit_log WHERE id > ? ORDER BY id LIMIT 2000`);
      outer: for (;;) {
        const chunk = page.all(cutoff);
        if (!chunk.length) break;
        for (const r of chunk) {
          removed += r.b;
          cutoff = r.id;
          rows++;
          if (removed >= excess) break outer;
        }
      }
      if (cutoff) {
        // Whether the size limit is costing history the retention says to
        // keep. It is still trimmed -- a full disk takes the whole service
        // down -- but it is said, loudly, so the limit can be raised.
        const newest = db.prepare('SELECT created_at FROM audit_log WHERE id = ?').get(cutoff)?.created_at ?? '';
        result.insideRetention = Boolean(newest && newest >= auditCutoff());
        db.prepare('DELETE FROM audit_log WHERE id <= ?').run(cutoff);
        result.tableRows = rows;
        result.tableBytes = removed;
        if (result.insideRetention) {
          console.error(
            `[audit] the activity log reached AUDIT_LOG_MAX_MB and entries younger than the ${auditRetentionYears()}-year ` +
              'retention were removed to stay under it. Raise AUDIT_LOG_MAX_MB in server/.env (and make sure the disk has room).',
          );
        }
      }
    }
  } catch (err) {
    console.error('[audit] could not trim the table:', err.message);
  }

  const file = auditFilePath();
  try {
    if (file && fs.existsSync(file) && fs.statSync(file).size > limit) {
      result.fileBytes = trimFile(file, Math.floor(limit * KEEP_SHARE));
    }
  } catch (err) {
    console.error(`[audit] could not trim ${file}:`, err.message);
  }

  if (result.tableRows || result.fileBytes) {
    const oldest = auditLogBytes().oldest;
    const row = {
      actor_id: null,
      actor_email: 'system',
      actor_role: '',
      reseller_id: null,
      tenant_id: null,
      action: 'audit.trimmed',
      entity: 'audit_log',
      entity_id: '',
      detail: JSON.stringify({
        limit_mb: Math.round(limit / 1048576),
        removed_entries: result.tableRows,
        removed_file_bytes: result.fileBytes,
        oldest_kept: oldest,
        ...(result.insideRetention ? { inside_retention: true, retention_years: auditRetentionYears() } : {}),
      }),
      ip: '',
    };
    try {
      statement().run(row);
    } catch {}
    appendFile(row);
  }
  return result;
}

/**
 * The newest `keep` bytes of a file, starting at a line, written in place of
 * it. Through a temporary file and a rename, so a crash mid-trim leaves the
 * old file rather than half of one.
 */
function trimFile(file, keep) {
  const size = fs.statSync(file).size;
  const start = Math.max(0, size - keep);
  const fd = fs.openSync(file, 'r');
  let tail;
  try {
    tail = Buffer.alloc(size - start);
    fs.readSync(fd, tail, 0, tail.length, start);
  } finally {
    fs.closeSync(fd);
  }
  // From the first whole line.
  const nl = start > 0 ? tail.indexOf(0x0a) : -1;
  const kept = nl >= 0 ? tail.subarray(nl + 1) : tail;
  const tmp = `${file}.trim-${process.pid}`;
  fs.writeFileSync(tmp, kept, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return size - kept.length;
}

// ----------------------------------------------------------- by age ---

/**
 * How many years the activity log is kept: AUDIT_LOG_RETENTION_YEARS, seven
 * by default, never fewer than six.
 *
 * Six because the HIPAA documentation rules (45 CFR 164.316(b)(2)) expect
 * security records to be kept six years, and an activity log is one of them
 * (docs/hipaa.md); seven to match how long an account's own records are kept.
 * A smaller number is raised to six rather than obeyed, and anything that is
 * not a whole number of years is read as the default -- a typo must not start
 * deleting history.
 */
export const AUDIT_MIN_YEARS = 6;

export function auditRetentionYears(env = process.env) {
  const n = Math.floor(Number(String(env.AUDIT_LOG_RETENTION_YEARS ?? '').trim() || NaN));
  if (!Number.isFinite(n) || n < 1) return 7;
  return Math.max(AUDIT_MIN_YEARS, n);
}

/** The created_at before which an entry has been kept long enough. */
export function auditCutoff(env = process.env, now = new Date()) {
  const d = new Date(now);
  d.setUTCFullYear(d.getUTCFullYear() - auditRetentionYears(env));
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

let lastAgeDay = '';

/**
 * Removes entries older than the retention, from the table and from the file,
 * once a day at most, and records that it did. Nothing younger is touched.
 */
export async function expireAuditLog({ env = process.env, now = new Date(), force = false } = {}) {
  const result = { tableRows: 0, fileLines: 0, cutoff: auditCutoff(env, now) };
  const today = now.toISOString().slice(0, 10);
  if (!force && lastAgeDay === today) return { ...result, skipped: true };
  lastAgeDay = today;
  try {
    const batch = db.prepare('DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log WHERE created_at < ? ORDER BY id LIMIT 2000)');
    for (;;) {
      const n = batch.run(result.cutoff).changes;
      result.tableRows += n;
      if (n < 2000) break;
    }
  } catch (err) {
    console.error('[audit] could not remove expired entries:', err.message);
  }
  const file = auditFilePath();
  try {
    if (file && fs.existsSync(file)) result.fileLines = await expireFile(file, Date.parse(`${result.cutoff.replace(' ', 'T')}Z`));
  } catch (err) {
    console.error(`[audit] could not remove expired entries from ${file}:`, err.message);
  }
  if (result.tableRows || result.fileLines) {
    const row = {
      actor_id: null, actor_email: 'system', actor_role: '', reseller_id: null, tenant_id: null,
      action: 'audit.expired', entity: 'audit_log', entity_id: '',
      detail: JSON.stringify({
        retention_years: auditRetentionYears(env), older_than: result.cutoff,
        removed_entries: result.tableRows, removed_file_lines: result.fileLines,
      }),
      ip: '',
    };
    try {
      statement().run(row);
    } catch {}
    appendFile(row);
  }
  return result;
}

/** When a line of the file was written, in milliseconds, or null when it does not say. */
function lineTime(line) {
  try {
    const at = JSON.parse(line)?.at;
    const ms = typeof at === 'string' ? Date.parse(at) : NaN;
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

/**
 * The file without its lines from before `cutoffMs`, a line at a time so a
 * large file is never held in memory. Only rewritten when its first line is
 * that old -- the file is in time order, so otherwise there is nothing to do.
 * A line that does not say when it was written is kept.
 */
async function expireFile(file, cutoffMs) {
  const head = Buffer.alloc(64 * 1024);
  const fd = fs.openSync(file, 'r');
  let read;
  try {
    read = fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const first = head.subarray(0, read).toString('utf8').split('\n')[0];
  const firstAt = lineTime(first);
  if (firstAt === null || firstAt >= cutoffMs) return 0;

  const { createInterface } = await import('node:readline');
  const tmp = `${file}.expire-${process.pid}`;
  const out = fs.createWriteStream(tmp, { mode: 0o600 });
  let removed = 0;
  // Read only what is there now. Entries go on being appended while this
  // runs; they are copied across, unread, just before the swap.
  const size = fs.statSync(file).size;
  const rl = createInterface({ input: fs.createReadStream(file, { end: Math.max(0, size - 1) }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    const at = lineTime(line);
    if (at !== null && at < cutoffMs) {
      removed += 1;
      continue;
    }
    if (!out.write(`${line}\n`)) await new Promise((r) => out.once('drain', r));
  }
  await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
  // From here to the rename nothing yields, so nothing can be appended in
  // between: whatever arrived during the read is carried over, then the swap.
  const now = fs.statSync(file).size;
  if (now > size) {
    const fd = fs.openSync(file, 'r');
    try {
      const tail = Buffer.alloc(now - size);
      fs.readSync(fd, tail, 0, tail.length, size);
      fs.appendFileSync(tmp, tail);
    } finally {
      fs.closeSync(fd);
    }
  }
  fs.renameSync(tmp, file);
  return removed;
}

/** For the Activity log page: how big the log is against its limit. */
export function auditLogState() {
  const { bytes, rows, oldest } = auditLogBytes();
  const file = auditFilePath();
  let fileBytes = null;
  try {
    fileBytes = file && fs.existsSync(file) ? fs.statSync(file).size : null;
  } catch {}
  const lastTrim = db.prepare(`SELECT created_at, detail FROM audit_log WHERE action = 'audit.trimmed' ORDER BY id DESC LIMIT 1`).get();
  return {
    entries: rows,
    bytes,
    limit_bytes: auditLimitBytes(),
    retention_years: auditRetentionYears(),
    oldest,
    file: file ? { path: file, bytes: fileBytes } : null,
    last_trimmed: lastTrim?.created_at ?? null,
  };
}
