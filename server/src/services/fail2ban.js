import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import Database from 'better-sqlite3';

const run = promisify(execFile);

/**
 * What fail2ban is currently doing.
 *
 * Two ways to ask, because the obvious one usually does not work here. The
 * portal runs as `phonesystem` and fail2ban's control socket is root-owned
 * and mode 0700, so `fail2ban-client` is only available if the portal is root
 * (it is not) or somebody has written a sudoers rule.
 *
 * The database is the path that works without granting anything: fail2ban
 * keeps its state in SQLite, and reading it needs no privilege beyond being
 * able to open the file. It is opened read-only -- this is another process's
 * database and the portal has no business writing to it.
 *
 * When neither works the answer is "I cannot see it", said plainly with what
 * to do about it. That is a different thing from "no bans", and reporting an
 * empty list would be a screen quietly claiming a jail is doing nothing.
 */

const CLIENT_TIMEOUT = 4000;
// fail2ban's own naming. Validated before use even though execFile takes an
// argument array and never a shell -- a name that is not this shape did not
// come from fail2ban, and passing it on is not worth the thought.
const JAIL_NAME = /^[\w.\-]{1,64}$/;

const DB_CANDIDATES = [
  process.env.FAIL2BAN_DB,
  '/var/lib/fail2ban/fail2ban.sqlite3',
  '/var/lib/fail2ban/fail2ban.db',
].filter(Boolean);

export async function fail2banStatus() {
  const viaClient = await fromClient();
  if (viaClient) return viaClient;

  const viaDb = fromDatabase();
  if (viaDb) return viaDb;

  return {
    available: false,
    source: null,
    reason:
      'fail2ban could not be read. Either it is not installed, or the portal cannot reach it: ' +
      'its control socket is root-only and its database is not readable by this service account.',
    fix:
      'Install it with the shipped jail (deploy/fail2ban), then give the portal read access to ' +
      '/var/lib/fail2ban/fail2ban.sqlite3 -- or set FAIL2BAN_DB if it lives elsewhere.',
    jails: [],
    bans: [],
  };
}

/** fail2ban-client, when the portal can actually run it. */
async function fromClient() {
  let list;
  try {
    const { stdout } = await run('fail2ban-client', ['status'], { timeout: CLIENT_TIMEOUT });
    list = stdout;
  } catch {
    return null;
  }

  const names = (/Jail list:\s*(.*)$/m.exec(list)?.[1] ?? '')
    .split(/[,\s]+/)
    .map((n) => n.trim())
    .filter((n) => JAIL_NAME.test(n));

  const jails = [];
  const bans = [];
  for (const name of names) {
    let detail = '';
    try {
      const { stdout } = await run('fail2ban-client', ['status', name], { timeout: CLIENT_TIMEOUT });
      detail = stdout;
    } catch {
      jails.push({ name, enabled: true, currently_banned: null, total_banned: null, files: [] });
      continue;
    }
    const num = (label) => {
      const m = new RegExp(`${label}:\\s*(\\d+)`).exec(detail);
      return m ? Number(m[1]) : null;
    };
    const ips = (/Banned IP list:\s*(.*)$/m.exec(detail)?.[1] ?? '')
      .split(/\s+/)
      .map((ip) => ip.trim())
      .filter(Boolean);

    jails.push({
      name,
      enabled: true,
      currently_failed: num('Currently failed'),
      total_failed: num('Total failed'),
      currently_banned: num('Currently banned') ?? ips.length,
      total_banned: num('Total banned'),
      files: (/File list:\s*(.*)$/m.exec(detail)?.[1] ?? '').split(/\s+/).filter(Boolean),
    });
    // The client does not report when each ban started, so those stay null
    // rather than being invented.
    for (const ip of ips) bans.push({ ip, jail: name, banned_at: null, expires_at: null, permanent: null, count: null });
  }

  return { available: true, source: 'fail2ban-client', reason: null, fix: null, jails, bans };
}

/** fail2ban's own SQLite state, read-only. */
function fromDatabase() {
  const file = DB_CANDIDATES.find((p) => {
    try {
      fs.accessSync(p, fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  });
  if (!file) return null;

  let db;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
  } catch {
    return null;
  }

  try {
    const has = (table) =>
      db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name=?`).get(table).n > 0;
    if (!has('jails')) return null;

    const now = Math.floor(Date.now() / 1000);
    const jailRows = db.prepare('SELECT name, enabled FROM jails ORDER BY name').all();

    // `bips` is the currently-in-effect set; `bans` is the history. Older
    // fail2ban has only the second, so this falls back rather than showing
    // nothing on a version that still works perfectly well.
    const table = has('bips') ? 'bips' : 'bans';
    const rows = db
      .prepare(`SELECT ip, jail, timeofban, bantime, bancount FROM ${table}`)
      .all()
      .map((b) => {
        // A negative bantime is fail2ban's "permanent".
        const permanent = Number(b.bantime) < 0;
        const expires = permanent ? null : Number(b.timeofban) + Number(b.bantime);
        return {
          ip: b.ip,
          jail: b.jail,
          banned_at: new Date(Number(b.timeofban) * 1000).toISOString(),
          expires_at: expires ? new Date(expires * 1000).toISOString() : null,
          permanent,
          count: Number(b.bancount) || 1,
          active: permanent || expires > now,
        };
      })
      .filter((b) => b.active)
      .sort((a, b) => (a.banned_at < b.banned_at ? 1 : -1));

    const byJail = new Map();
    for (const b of rows) byJail.set(b.jail, (byJail.get(b.jail) ?? 0) + 1);

    return {
      available: true,
      source: 'database',
      // Worth saying: read this way the counters fail2ban keeps in memory --
      // how many failures it has seen but not yet acted on -- are not
      // available, and their absence should not read as zero.
      reason: null,
      fix: null,
      jails: jailRows.map((j) => ({
        name: j.name,
        enabled: Boolean(j.enabled),
        currently_failed: null,
        total_failed: null,
        currently_banned: byJail.get(j.name) ?? 0,
        total_banned: null,
        files: [],
      })),
      bans: rows,
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Nothing useful to do about a failed close on a read-only handle.
    }
  }
}

/**
 * Lift a ban, from the portal.
 *
 * Reading fail2ban's state can be done from its SQLite file with no privilege.
 * Changing it cannot: unbanning goes through fail2ban-client, and the control
 * socket is root-owned and mode 0700. The portal runs as `phonesystem`, so
 * this needs one narrow grant -- see deploy/sudoers.d/phonesystem-fail2ban,
 * which permits exactly this command and nothing else.
 *
 * Every jail is tried, not just the SIP one. Somebody locked out is locked out
 * by whichever jail caught them, they do not know which, and asking them to
 * find out before they can be let back in is asking the wrong person.
 *
 * `sudo -n` so a missing grant fails immediately with a message naming the
 * fix, rather than blocking on a password prompt nobody will ever see and
 * timing out as though fail2ban were broken.
 */
export async function unban(ip) {
  // Validated before it is ever an argument. execFile does not use a shell, so
  // this is not injection defence -- it is making sure a typo cannot quietly
  // unban something other than what the operator meant.
  if (!/^[0-9a-fA-F.:]{3,45}$/.test(String(ip ?? ''))) {
    throw new Error('That does not look like an IP address');
  }

  const state = await fail2banStatus();
  if (!state.jails.length) {
    return { lifted: [], failed: [], reason: state.reason ?? 'no jails are running' };
  }

  const lifted = [];
  const failed = [];
  for (const jail of state.jails) {
    try {
      await run('sudo', ['-n', 'fail2ban-client', 'set', jail.name, 'unbanip', String(ip)], {
        timeout: CLIENT_TIMEOUT,
      });
      lifted.push(jail.name);
    } catch (err) {
      // "not banned in this jail" is the ordinary case when several jails are
      // running and only one caught them. It is not a failure worth showing.
      const text = `${err.stdout ?? ''}${err.stderr ?? ''}${err.message ?? ''}`;
      if (/not banned|is not banned/i.test(text)) continue;
      failed.push({ jail: jail.name, error: text.slice(0, 200).trim() });
    }
  }
  return { lifted, failed, reason: null };
}
