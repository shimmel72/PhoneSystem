import fs from 'node:fs';
import path from 'node:path';

/**
 * Which desk phones an update lost.
 *
 * "42 phones registered" before an update and 41 after says that something
 * went wrong for somebody and not for whom, and the one missing is found when
 * that customer rings to say so. So the update writes down which phones are
 * registered before it changes anything, and ten minutes after it has finished
 * the watchdog looks for each of them again and names the ones that are not
 * there, by account and by name. It says so and does nothing else: a phone can
 * be gone because somebody went home, and nobody's update is undone for that.
 *
 * Apps are left out, on a phone or in a browser. They come and go all day. So
 * are test phones.
 *
 * scripts/update.sh writes the list, scripts/watchdog.mjs reads it. The
 * watchdog does not open the database, so the names are written with it. Only
 * root can read the file.
 */

const MINUTE = 60_000;
/** Long enough for a phone to have registered again, and for the switch to have noticed one that is gone. */
export const WAIT_MS = 10 * MINUTE;
/** An update that stopped part of the way never says that it finished. */
const UNFINISHED_MS = 45 * MINUTE;
const FORGET_MS = 24 * 60 * MINUTE;
const NAME = 'Phones after the update';

const save = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(data)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
};
const load = (file) => {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(data?.phones) && !Number.isNaN(Date.parse(data.at)) ? data : null;
  } catch {
    return null;
  }
};

/** Who is registered now, or null when the switch did not say. `contacts` is the watchdog's reader of the same command. */
function registered(run, contacts) {
  const answer = run('asterisk', ['-rx', 'pjsip show contacts']);
  if (!/objects found/i.test(answer.stdout)) return null;
  return new Set(contacts(answer.stdout).filter((c) => !/^(Unavail|Unreachable)/i.test(c.status)).map((c) => c.aor));
}

/** Before an update: writes down the desk phones that are registered. Returns how many, or null when it could not be known. */
export function rememberPhones({ Database, dbPath, file, run, contacts, now = new Date() }) {
  const there = registered(run, contacts);
  if (!there) {
    fs.rmSync(file, { force: true }); // an older update's list is no answer to this one's question
    return null;
  }
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  let phones;
  try {
    phones = db.prepare(`
      SELECT d.sip_username AS id, d.label, t.name AS account, e.number, e.display_name AS person
        FROM devices d JOIN tenants t ON t.id = d.tenant_id LEFT JOIN extensions e ON e.id = d.extension_id
       WHERE d.status != 'disabled' AND d.kind NOT IN ('mobile', 'webrtc', 'softphone', 'test_phone')
       ORDER BY t.name, e.number, d.label`).all().filter((d) => there.has(d.id));
  } finally {
    db.close();
  }
  save(file, { at: now.toISOString(), finished: null, phones });
  return phones.length;
}

/** After it: the ten minutes start here. Returns how many phones there were before, or null when no list was made. */
export function updateFinished({ file, now = new Date() }) {
  const kept = load(file);
  if (!kept || kept.finished) return null;
  save(file, { ...kept, finished: now.toISOString() });
  return kept.phones.length;
}

/** "Acme: Front desk, extension 1001 (Dana Reyes)" */
export const called = (p) => `${p.account}: ${p.label || 'a phone'}${p.number ? `, extension ${p.number}${p.person ? ` (${p.person})` : ''}` : ''}`;

export function listPhones(phones, most = 8) {
  const some = phones.slice(0, most).map(called).join('; ');
  return phones.length > most ? `${some}; and ${phones.length - most} more` : some;
}

/**
 * Who is still missing. Returns null when there is nothing to look for: no
 * update lately. Otherwise { before, missing, waiting, since }.
 *
 * A phone that has been back once is not looked for again, whatever it does
 * later that day.
 */
export function phonesMissing({ file, run, contacts, now = new Date(), keep = true }) {
  const kept = load(file);
  if (!kept) return null;
  const finished = Date.parse(kept.finished ?? '') || Date.parse(kept.at) + UNFINISHED_MS;
  if (now.getTime() - finished > FORGET_MS || Date.parse(kept.at) > now.getTime() + MINUTE) {
    if (keep) fs.rmSync(file, { force: true });
    return null;
  }
  const there = registered(run, contacts);
  if (!there) return { before: kept.phones.length, missing: null, since: new Date(finished) };
  const waiting = now.getTime() - finished < WAIT_MS;
  const missing = (kept.missing ?? kept.phones).filter((p) => !there.has(p.id));
  // Not before the ten minutes are up: until the switch asks it, a phone that
  // is gone is still in its list.
  if (!waiting && keep && (!kept.missing || missing.length !== kept.missing.length)) save(file, { ...kept, missing });
  return { before: kept.phones.length, missing, waiting, since: new Date(finished) };
}

/** The watchdog's check. No result at all when there has been no update lately. */
export function checkPhonesBack({ asterisk = 'ok', file, run, contacts, now = new Date(), looking = false, when = (d) => d.toISOString() }) {
  const id = 'update-phones';
  const found = asterisk === 'ok' ? phonesMissing({ file, run, contacts, now, keep: !looking }) : null;
  if (!found) return null;
  const { before, missing, waiting, since } = found;
  const all = `${before} desk phone${before === 1 ? ' was' : 's were'} registered before the update that ended ${when(since)}`;
  if (!missing) return { id, name: NAME, level: 'skip', detail: 'not checked: the switch did not say which phones are registered' };
  if (waiting) return { id, name: NAME, level: 'skip', detail: `${all}. They are looked for again when ten minutes have gone by` };
  if (!missing.length) return { id, name: NAME, level: 'ok', detail: `${all}, and ${before === 1 ? 'it has' : 'all of them have'} been registered since` };
  return {
    id, name: NAME, level: 'warn',
    title: `${missing.length} phone${missing.length === 1 ? ' has' : 's have'} not come back since the update`,
    detail: `${all}. Not registered since: ${listPhones(missing)}`,
    impact: `${missing.length === 1 ? 'That phone cannot' : 'Those phones cannot'} make or receive calls, 911 included. One that somebody has unplugged looks the same.`,
    fix: `sudo node ${path.join(import.meta.dirname, '..', 'phones-back.mjs')}   (the whole list, as it is now). Restart one of the phones first`,
  };
}
