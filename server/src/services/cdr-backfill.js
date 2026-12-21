import fs from 'node:fs';
import path from 'node:path';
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
  // Control characters out: a line break kept inside a quoted field is the
  // field's own text, and is no more wanted in a number or a path than it is
  // on the manager interface, where it would have ended the header.
  FIELDS.forEach((name, k) => {
    e[name] = String(cells[k + 1] ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ');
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

/** The longest record believed. Real ones are a few hundred bytes. */
const MAX_RECORD = 64 * 1024;

/**
 * Each record of a file, plain or gzipped, without holding the file in memory.
 *
 * A record, not a line. CSV_QUOTE doubles a quote inside a field but leaves a
 * line break alone, so a caller name or a dialled string carrying one would
 * split its record in two -- and a reader taking a line as a record could be
 * handed a second, made-up record by whoever chose that caller name, filed
 * against any account it liked. A line break inside quotes is part of the
 * field, as CSV has it, so lines are joined until the quotes balance. Only a
 * line feed ends a line (a lone carriage return is text), and anything longer
 * than a record could be is dropped rather than buffered without end.
 *
 * Every error -- a rotation renamed or removed between being listed and being
 * opened, a file that cannot be read, a broken compressed one -- ends the
 * file, never the process.
 */
async function* recordsOf(full) {
  const raw = fs.createReadStream(full);
  let stream = raw;
  if (full.endsWith('.gz')) {
    const gunzip = zlib.createGunzip();
    raw.on('error', (err) => gunzip.destroy(err));
    stream = raw.pipe(gunzip);
  }
  stream.setEncoding('utf8');
  let buffer = '';
  let pending = null;
  let joined = 0;
  let discarding = false;
  // A record spanning more lines than this is not one: a line cut short (a
  // crash mid-write) leaves its quotes unbalanced, and without a limit it
  // would swallow every record after it.
  const MAX_LINES = 4;
  const take = (line) => {
    const text = pending === null ? line : `${pending}\n${line}`;
    joined = pending === null ? 1 : joined + 1;
    if (text.length > MAX_RECORD || joined > MAX_LINES) {
      pending = null;
      return { bad: true };
    }
    if ((text.match(/"/g)?.length ?? 0) % 2 === 1) {
      pending = text;
      return null;
    }
    pending = null;
    return { text: text.replace(/\r$/, '') };
  };
  try {
    for await (const chunk of stream) {
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (discarding) {
          discarding = false;
          yield { bad: true };
          continue;
        }
        const got = take(line);
        if (got) yield got;
      }
      if (buffer.length > MAX_RECORD) {
        buffer = '';
        pending = null;
        discarding = true;
      }
    }
    if (pending !== null || discarding) yield { bad: true };
    else if (buffer) {
      const got = take(buffer);
      if (got) yield got;
    }
  } finally {
    raw.destroy();
    stream.destroy?.();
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
      for await (const record of recordsOf(full)) {
        if (record.bad) {
          result.bad_lines += 1;
          continue;
        }
        if (!record.text.trim()) continue;
        const e = parseCdrLine(record.text);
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
