import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { switchTimeToUtc } from '../lib/switch-time.js';

/**
 * Filing the calls the portal missed while it was not listening.
 *
 * A finished call reaches the portal as one Cdr event on the manager
 * interface, sent once to whoever is connected. A restart, an update or a
 * dropped connection meant the calls that ended in the meantime were never
 * filed: missing from call history and from the bill, with nothing to say so.
 *
 * deploy/asterisk/cdr_custom.conf has Asterisk also write every record to a
 * local file. This reads it back -- when the portal connects to the switch and
 * every time it reconnects -- and hands each record to the same code that
 * files a live one, which refuses any it already has (see cdrKey). So a call
 * is filed exactly once, whichever arrives first.
 *
 * Nothing here is required. No file (a switch on another host, a server not
 * yet updated) is reported and skipped; a line that is not this format is
 * skipped; an error reading one file does not stop the next.
 */

/** Where the switch writes it. CDR_BACKFILL_FILE moves it; `off` turns reading it off. */
export function cdrFilePath(env = process.env) {
  const set = String(env.CDR_BACKFILL_FILE ?? '').trim();
  if (/^(off|none|false|0)$/i.test(set)) return null;
  return set || '/var/log/asterisk/cdr-custom/phonesystem.csv';
}

/** How far back to look, in days: CDR_BACKFILL_DAYS, 7 by default, 1 to 60. */
export function backfillDays(env = process.env) {
  const n = Math.floor(Number(env.CDR_BACKFILL_DAYS));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 60) : 7;
}

/**
 * The fields after the "ps1" marker, in the order cdr_custom.conf writes them,
 * named as the manager interface's Cdr event names them -- so a record from
 * the file is filed by exactly the code that files a live one.
 */
export const FIELDS = [
  'AccountCode', 'Source', 'Destination', 'DestinationContext', 'CallerID', 'Channel',
  'DestinationChannel', 'LastApplication', 'StartTime', 'AnswerTime', 'EndTime', 'Duration',
  'BillableSeconds', 'Disposition', 'UniqueID', 'UserField', 'CallDirection', 'DialedNumber',
];

/** One CSV line into its fields. Quoted fields, doubled quotes inside them. */
export function splitCsv(line) {
  const out = [];
  let i = 0;
  const s = String(line).replace(/\r$/, '');
  while (i <= s.length) {
    if (s[i] === '"') {
      let value = '';
      i += 1;
      for (;;) {
        if (i >= s.length) return null; // an unterminated quote: not a whole line
        if (s[i] === '"') {
          if (s[i + 1] === '"') {
            value += '"';
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        value += s[i];
        i += 1;
      }
      out.push(value);
      if (i < s.length && s[i] !== ',') return null;
      i += 1;
    } else {
      const end = s.indexOf(',', i);
      const stop = end === -1 ? s.length : end;
      out.push(s.slice(i, stop));
      i = stop + 1;
    }
  }
  return out;
}

/** A line of the file as a Cdr event, or null for anything that is not one. */
export function parseCdrLine(line) {
  const cells = splitCsv(line);
  if (!cells || cells[0] !== 'ps1' || cells.length !== FIELDS.length + 1) return null;
  const e = { Event: 'Cdr' };
  FIELDS.forEach((name, k) => {
    e[name] = cells[k + 1];
  });
  if (!e.UniqueID || !e.StartTime) return null;
  return e;
}

/**
 * What makes one record the same record from either source.
 *
 * Not the unique id alone: one call can produce several records with the same
 * id -- a call that rings two phones at once has a record per phone, a call
 * transferred has one per leg -- and deduplicating on the id would throw all
 * but the first away. The id, when the record started and ended, and which
 * channel it reached, are the same whether the record came over the manager
 * interface or out of the file, and differ between those legs.
 */
export function cdrKey(e) {
  const id = String(e.UniqueID || e.Uniqueid || '').trim();
  if (!id) return '';
  return [id, e.StartTime || '', e.EndTime || '', e.DestinationChannel || ''].map((v) => String(v).trim()).join('|');
}

/** The file and its rotated copies modified in the last `days`, oldest first. */
export function candidateFiles(file, days, now = Date.now()) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    return { files: [], error: err.code === 'ENOENT' ? null : err };
  }
  const since = now - days * 86_400_000;
  const files = [];
  for (const name of names) {
    if (name !== base && !name.startsWith(`${base}.`) && !name.startsWith(`${base}-`)) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile() && st.mtimeMs >= since) files.push({ full, mtime: st.mtimeMs });
    } catch {
      // Rotated away between the listing and the look: nothing to read.
    }
  }
  return { files: files.sort((a, b) => a.mtime - b.mtime).map((f) => f.full), error: null };
}

/** Each line of a file, plain or gzipped, without holding the file in memory. */
async function* linesOf(full) {
  const raw = fs.createReadStream(full);
  const stream = full.endsWith('.gz') ? raw.pipe(zlib.createGunzip()) : raw;
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) yield line;
  } finally {
    rl.close();
    raw.destroy();
  }
}

/**
 * Reads the file and its recent rotations and hands every record from the
 * last `days` to `store(event)`, which answers 'filed', 'duplicate' or
 * anything else (not filed, for its own reason). Never throws.
 */
export async function reconcileCdrs({ file = cdrFilePath(), days = backfillDays(), store, now = Date.now() } = {}) {
  const result = {
    file, files: 0, read: 0, filed: 0, duplicates: 0, not_filed: 0, bad_lines: 0, error: null,
    at: new Date(now).toISOString(),
  };
  if (!file) return { ...result, error: 'turned off (CDR_BACKFILL_FILE=off)' };
  const { files, error } = candidateFiles(file, days, now);
  if (error) return { ...result, error: `${path.dirname(file)} could not be read: ${error.message}` };
  if (!files.length) return { ...result, error: `${file} does not exist yet` };
  const cutoff = switchTimeToUtc(new Date(now - days * 86_400_000).toISOString());
  for (const full of files) {
    result.files += 1;
    try {
      for await (const line of linesOf(full)) {
        if (!line.trim()) continue;
        const e = parseCdrLine(line);
        if (!e) {
          result.bad_lines += 1;
          continue;
        }
        if (switchTimeToUtc(e.StartTime) < cutoff) continue;
        result.read += 1;
        let outcome;
        try {
          outcome = store(e);
        } catch {
          outcome = 'error';
        }
        if (outcome === 'filed') result.filed += 1;
        else if (outcome === 'duplicate') result.duplicates += 1;
        else result.not_filed += 1;
        // Let live events through between records: a week of a busy switch
        // is a lot of lines, and the calls happening now matter more.
        if (result.read % 500 === 0) await new Promise((r) => setImmediate(r));
      }
    } catch (err) {
      result.error = `${full} could not be read: ${err.message}`;
    }
  }
  return result;
}
