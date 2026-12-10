import fs from 'node:fs';
import path from 'node:path';

/**
 * What the watchdog last found, read from the file it leaves behind.
 *
 * scripts/watchdog.mjs runs every five minutes as root, from a timer of its
 * own, and writes down what it checked, what is wrong and who it told. The
 * portal reads that file for the Security page and the doctor reads it for
 * its own report, so the reading lives here, where both can reach it and
 * where it can be tested without either.
 *
 * A file rather than anything the portal is asked for, because the watchdog
 * exists for the day the portal is down: it must not depend on the thing it
 * is watching, and neither must what it leaves behind.
 *
 * Nothing here imports the database. A reader of this file has to work when
 * the database does not.
 */

/** How often the timer runs it (deploy/systemd/phonesystem-watchdog.timer). */
export const WATCHDOG_INTERVAL_MS = 5 * 60_000;

/**
 * How old the last run may be before "it has stopped" is the finding. Three
 * runs and a minute: one late run is the timer's own slack, three is not.
 */
export const WATCHDOG_STALE_AFTER_MS = 3 * WATCHDOG_INTERVAL_MS + 60_000;

/**
 * Where everything is, with nothing set.
 *
 * `PHONESYSTEM_HOST_ROOT` stands in for / so the whole of it can be run
 * against a scratch directory (scripts/backup.mjs reads the same name for the
 * same reason). WATCHDOG_STATE_FILE moves the state file alone.
 *
 * The second place is for the one day the first cannot be written: a full
 * disk. /run is memory, so the watchdog can still remember there that it has
 * already told somebody, and not tell them again every five minutes. A
 * directory of its own, not the portal's /run/phonesystem, which systemd
 * removes whenever the portal stops.
 */
export function watchdogPaths(env = process.env, serverDir = '') {
  const root = String(env.PHONESYSTEM_HOST_ROOT ?? '').trim() || '/';
  const set = String(env.WATCHDOG_STATE_FILE ?? '').trim();
  return {
    stateFile: set ? path.resolve(serverDir || '.', set) : path.join(root, 'var/lib/phonesystem/watchdog-state.json'),
    fallbackFile: path.join(root, 'run/phonesystem-watchdog/state.json'),
    timerFile: path.join(root, 'etc/systemd/system/phonesystem-watchdog.timer'),
  };
}

/** One state file, or why there is nothing to read from it. */
export function readStateFile(file) {
  let text;
  try {
    // Bounded on the way in as well as on the way out: the watchdog writes a
    // few kilobytes, and whatever else is at this name is not read whole.
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      if (size > 2 * 1024 * 1024) return { state: 'invalid' };
      text = fs.readFileSync(fd, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    return { state: err.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { state: 'invalid' };
    return { state: 'ok', data };
  } catch {
    return { state: 'invalid' };
  }
}

const time = (value) => {
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isNaN(at) ? null : at;
};

/**
 * The newer of the two places, when both can be read; otherwise whichever
 * can, and otherwise what was wrong with the first.
 */
export function readWatchdogState({ stateFile, fallbackFile }) {
  const first = readStateFile(stateFile);
  const second = fallbackFile ? readStateFile(fallbackFile) : { state: 'missing' };
  if (first.state === 'ok' && second.state === 'ok') {
    return (time(second.data.ranAt) ?? 0) > (time(first.data.ranAt) ?? 0)
      ? { ...second, file: fallbackFile }
      : { ...first, file: stateFile };
  }
  if (first.state === 'ok') return { ...first, file: stateFile };
  if (second.state === 'ok') return { ...second, file: fallbackFile };
  return { ...first, file: stateFile };
}

const text = (value, max = 600) => (typeof value === 'string' ? value.slice(0, max) : '');
const LEVELS = new Set(['ok', 'warn', 'fail', 'skip']);

/**
 * The watchdog's last results, in the shape the portal shows.
 *
 * Never throws, and never answers with nothing: a file that is missing, old
 * or unreadable is itself the finding. Once the timer is installed, "the
 * watchdog has not run" is a problem and is said as one; before that it is
 * only something the next update puts right.
 *
 * Everything read from the file is copied out field by field, as text of a
 * bounded length. Root wrote it, but a page that prints whatever a file holds
 * is a page somebody eventually finds a use for.
 */
export function watchdogView({ now = new Date(), env = process.env, serverDir = '', commands = {} } = {}) {
  const paths = watchdogPaths(env, serverDir);
  const update = commands.update ?? 'sudo ./scripts/update.sh';
  const look = commands.look ?? 'sudo node scripts/watchdog.mjs --once --verbose';
  let installed = null;
  try {
    fs.statSync(paths.timerFile);
    installed = true;
  } catch (err) {
    installed = err.code === 'ENOENT' ? false : null;
  }

  const view = {
    status: 'never',
    installed,
    headline: '',
    fix: null,
    ran_at: null,
    age_seconds: null,
    host: '',
    summary: { ok: 0, warn: 0, fail: 0, skip: 0 },
    checks: [],
    routes: [],
    waiting_to_send: 0,
  };

  let read;
  try {
    read = readWatchdogState(paths);
  } catch {
    read = { state: 'unreadable' };
  }

  if (read.state !== 'ok') {
    if (read.state === 'missing' && installed === false) {
      view.status = 'not_installed';
      view.headline = 'The watchdog is not installed on this server yet, so nothing tells anybody when the service breaks.';
      view.fix = `${update}   (the update installs it)`;
    } else if (read.state === 'missing') {
      view.status = 'never';
      view.headline = 'The watchdog has not run: there are no results from it. Until it does, nothing tells anybody when the service breaks.';
      view.fix = 'sudo systemctl enable --now phonesystem-watchdog.timer   (then: sudo systemctl status phonesystem-watchdog --no-pager)';
    } else {
      view.status = 'unreadable';
      view.headline = read.state === 'invalid'
        ? 'The watchdog\'s results could not be understood, so what it last found is not known. Its next run writes them again.'
        : 'The portal is not allowed to read the watchdog\'s results, so what it last found is not known.';
      view.fix = read.state === 'invalid' ? look : `sudo chmod 0644 ${paths.stateFile}`;
    }
    return view;
  }

  const data = read.data;
  const ranAt = time(data.ranAt);
  view.ran_at = ranAt === null ? null : new Date(ranAt).toISOString();
  view.age_seconds = ranAt === null ? null : Math.max(0, Math.round((now.getTime() - ranAt) / 1000));
  view.host = text(data.host, 200);

  const open = data.open && typeof data.open === 'object' ? data.open : {};
  for (const c of Array.isArray(data.checks) ? data.checks.slice(0, 40) : []) {
    if (!c || typeof c !== 'object' || !LEVELS.has(c.level)) continue;
    const id = text(c.id, 60);
    const since = time(open[id]?.since);
    view.checks.push({
      id,
      name: text(c.name, 120),
      level: c.level,
      title: text(c.title, 200),
      detail: text(c.detail),
      impact: text(c.impact),
      fix: text(c.fix),
      // Only for what is wrong now: when it was first seen wrong, and whether
      // anybody has been told.
      since: c.level === 'warn' || c.level === 'fail' ? (since === null ? null : new Date(since).toISOString()) : null,
      alerted: Boolean(open[id]?.alertedAt) && (c.level === 'warn' || c.level === 'fail'),
      // WATCHDOG_IGNORE names it: still checked and shown, never sent.
      ignored: c.ignored === true,
    });
    view.summary[c.level] += 1;
  }

  const routes = data.routes && typeof data.routes === 'object' ? data.routes : {};
  for (const name of ['email', 'sms', 'webhook', 'ping']) {
    const r = routes[name];
    if (!r || typeof r !== 'object') continue;
    const okAt = time(r.lastOkAt);
    const errorAt = time(r.lastErrorAt);
    view.routes.push({
      route: name,
      configured: r.configured === true,
      to: text(r.to, 200),
      why: text(r.why, 300),
      last_ok_at: okAt === null ? null : new Date(okAt).toISOString(),
      // An error older than the last success is history, not state.
      last_error: errorAt !== null && (okAt === null || errorAt > okAt) ? text(r.lastError, 300) : '',
      last_error_at: errorAt !== null && (okAt === null || errorAt > okAt) ? new Date(errorAt).toISOString() : null,
    });
  }
  view.waiting_to_send = Array.isArray(data.outbox) ? Math.min(data.outbox.length, 999) : 0;

  const minutes = view.age_seconds === null ? null : Math.round(view.age_seconds / 60);
  if (ranAt === null || now.getTime() - ranAt > WATCHDOG_STALE_AFTER_MS) {
    view.status = 'stale';
    view.headline =
      `The watchdog has stopped: its last run was ${minutes === null ? 'at a time that could not be read' : `${agoText(minutes)} ago`}, ` +
      'and it should run every five minutes. What is below is what it found then, not now, and nobody is being told about anything since.';
    view.fix = 'sudo systemctl status phonesystem-watchdog.timer phonesystem-watchdog --no-pager   (then: sudo systemctl enable --now phonesystem-watchdog.timer)';
  } else if (view.summary.fail || view.summary.warn) {
    const wrong = view.checks.filter((c) => c.level === 'fail' || c.level === 'warn');
    view.status = 'problems';
    view.headline = `${wrong.length === 1 ? 'One thing is' : `${wrong.length} things are`} wrong: ${wrong.map((c) => c.title || c.name).join('; ')}.`;
    view.fix = wrong[0].fix || look;
  } else {
    view.status = 'working';
    view.headline = `Everything the watchdog checked ${minutes ? `${agoText(minutes)} ago` : 'just now'} is working.`;
  }
  return view;
}

/** "7 minutes", "3 hours", "2 days". */
function agoText(minutes) {
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (minutes < 90) return plural(minutes, 'minute');
  if (minutes < 48 * 60) return plural(Math.round(minutes / 60), 'hour');
  return plural(Math.round(minutes / 1440), 'day');
}
