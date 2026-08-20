import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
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

// Where the portal leaves unban requests for the root helper. Under /run so
// it is tmpfs -- an address waiting to be unbanned is not something to keep
// across a reboot, and a reboot clears fail2ban's in-memory bans anyway.
// Overridable so the tests do not need /run, and so an install that puts the
// portal somewhere unusual is not stuck with the default.
const SPOOL_DIR = process.env.UNBAN_SPOOL || '/run/phonesystem/unban';
// Generous: the helper has to be started by systemd before it can do anything,
// and a cold oneshot start is not instant. This only ever delays the error
// path -- a working helper answers in well under a second.
const HELPER_TIMEOUT = Number(process.env.UNBAN_TIMEOUT_MS) || 8000;
const HELPER_POLL = 150;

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

/**
 * Find a way to run fail2ban-client, if there is one.
 *
 * Two, tried in order, because which one works is a property of the host and
 * not something the portal can know:
 *
 *   fail2ban-client        -- the portal is root, or somebody has given the
 *                             service account access to the control socket.
 *   sudo -n fail2ban-client -- the sudoers grant in deploy/sudoers.d is
 *                             installed *and* the unit permits sudo at all.
 *
 * That last condition is not a given, and it is the one that bites: a unit
 * hardened with `NoNewPrivileges=true` cannot run any setuid binary, so sudo
 * refuses before it ever looks at sudoers -- "sudo: The 'no new privileges'
 * flag is set". Nothing about the grant is wrong in that case and editing it
 * will not help, which is exactly why the third mechanism (the helper, below)
 * exists.
 *
 * Returns the winning invoker along with the output it already fetched, so
 * probing costs nothing over just asking.
 */
async function probeClient() {
  const attempts = [
    (args) => run('fail2ban-client', args, { timeout: CLIENT_TIMEOUT }),
    (args) => run('sudo', ['-n', 'fail2ban-client', ...args], { timeout: CLIENT_TIMEOUT }),
  ];
  for (const invoke of attempts) {
    try {
      const { stdout } = await invoke(['status']);
      return { invoke, stdout };
    } catch {
      // Try the next one. Anything worth telling the operator is said by
      // whichever caller runs out of mechanisms.
    }
  }
  return null;
}

/** fail2ban-client, when the portal can actually run it. */
async function fromClient() {
  const probe = await probeClient();
  if (!probe) return null;

  const names = (/Jail list:\s*(.*)$/m.exec(probe.stdout)?.[1] ?? '')
    .split(/[,\s]+/)
    .map((n) => n.trim())
    .filter((n) => JAIL_NAME.test(n));

  const jails = [];
  const bans = [];
  for (const name of names) {
    let detail = '';
    try {
      const { stdout } = await probe.invoke(['status', name]);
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
 * socket is root-owned and mode 0700. So something has to bridge that gap, and
 * there are three ways to do it -- tried in order, because a deployment will
 * have exactly one of them and the portal cannot tell which from the inside.
 *
 *   1. Run the client directly. Works if the portal is root or has been given
 *      access to the socket. Costs nothing to try.
 *   2. sudo, with the pinned grant in deploy/sudoers.d/phonesystem-fail2ban.
 *   3. The root helper in deploy/systemd/phonesystem-unban.*, asked through a
 *      spool directory.
 *
 * Three looks like one too many until you hit the reason it is there: a
 * properly hardened unit sets `NoNewPrivileges=true`, and that flag makes sudo
 * impossible -- not denied, impossible, since the kernel will not honour the
 * setuid bit. The choice would otherwise be "unbanning works" or "the unit
 * stays hardened", and the helper is what makes that not a choice: it needs no
 * setuid at all, because the privileged side is a separate systemd unit that
 * was already root and the portal only ever hands it an address.
 *
 * Every jail is tried, not just the SIP one. Somebody locked out is locked out
 * by whichever jail caught them, they do not know which, and asking them to
 * find out before they can be let back in is asking the wrong person.
 */
export async function unban(ip) {
  // Validated before it is ever an argument, or ever written to the spool.
  // execFile does not use a shell so this is not injection defence -- it is
  // making sure a typo cannot quietly unban something other than what the
  // operator meant, and that the helper is never handed a line it has to
  // reason about. The helper validates it again anyway; it is root, and it
  // does not get to assume the portal is the only thing that can write there.
  if (!/^[0-9a-fA-F.:]{3,45}$/.test(String(ip ?? ''))) {
    throw new Error('That does not look like an IP address');
  }

  const probe = await probeClient();
  if (probe) return unbanWithClient(probe, String(ip));

  const viaHelper = await unbanViaHelper(String(ip));
  if (viaHelper) return viaHelper;

  return {
    lifted: [],
    failed: [],
    reason:
      'fail2ban could not be reached to lift the ban: the portal cannot run fail2ban-client ' +
      'directly, sudo did not work, and the unban helper did not answer. If the sudoers grant ' +
      'is installed, check `systemctl show phonesystem -p NoNewPrivileges` -- that flag makes ' +
      'sudo impossible no matter what sudoers says.',
    fix:
      'Install the helper: deploy/systemd/phonesystem-unban.{path,service} and ' +
      'deploy/bin/phonesystem-unban. See deploy/systemd/README.md.',
  };
}

/** Unbanning when the portal can talk to fail2ban itself. */
async function unbanWithClient(probe, ip) {
  const names = (/Jail list:\s*(.*)$/m.exec(probe.stdout)?.[1] ?? '')
    .split(/[,\s]+/)
    .map((n) => n.trim())
    .filter((n) => JAIL_NAME.test(n));

  if (!names.length) return { lifted: [], failed: [], reason: 'no jails are running' };

  const lifted = [];
  const failed = [];
  for (const name of names) {
    try {
      const { stdout } = await probe.invoke(['set', name, 'unbanip', ip]);
      // Some builds report "is not banned" and still exit 0, so the output is
      // checked either way rather than trusting the status code alone.
      if (/not banned/i.test(stdout ?? '')) continue;
      lifted.push(name);
    } catch (err) {
      // "not banned in this jail" is the ordinary case when several jails are
      // running and only one caught them. It is not a failure worth showing.
      const text = `${err.stdout ?? ''}${err.stderr ?? ''}${err.message ?? ''}`;
      if (/not banned/i.test(text)) continue;
      failed.push({ jail: name, error: text.slice(0, 200).trim() });
    }
  }
  return { lifted, failed, reason: null };
}

/**
 * Ask the root helper to do it.
 *
 * The whole protocol is one file in, one file out. The portal writes the
 * address, a systemd path unit notices the directory is no longer empty and
 * starts a oneshot service as root, and that service writes the result back.
 *
 * Deliberately not a socket or an HTTP call: a directory the portal may write
 * to and a unit file are both things an operator can read, audit and delete,
 * and there is no daemon to leave running. What the portal can cause is one
 * command with one argument it does not choose the shape of -- the helper
 * picks the jails itself, so even a fully compromised portal cannot name one.
 *
 * Both files are written to a temporary name and renamed into place, so
 * neither side can ever read the other's half-written message.
 *
 * Returns null -- not a failure -- when the helper is not installed, so the
 * caller can say something true about all three mechanisms instead of blaming
 * the last one tried.
 */
async function unbanViaHelper(ip) {
  const token = crypto.randomBytes(9).toString('hex');
  const req = path.join(SPOOL_DIR, `${token}.req`);
  const res = path.join(SPOOL_DIR, `${token}.res`);

  try {
    // 0700, stated rather than inherited.
    //
    // A file appearing in this directory makes a root process run
    // `fail2ban-client set <jail> unbanip <address>`. What stops a local user
    // asking for that is the directory being writable only by the portal --
    // and with no mode given, mkdir takes 0777 minus whatever umask the
    // service happens to run under. That is almost always 022 and gives 0755,
    // which is fine; it is fine by accident, and a unit with `UMask=0` in it
    // would hand every local account the ability to lift any ban.
    //
    // chmod as well as mkdir, because the mode argument only applies when the
    // directory is created and this has been shipping without one.
    fs.mkdirSync(SPOOL_DIR, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(SPOOL_DIR, 0o700);
    } catch {
      // Not ours to chmod -- somebody made it by hand as another user. The
      // write below will fail if that also means we cannot use it, which is
      // the honest outcome.
    }
    fs.writeFileSync(`${req}.tmp`, `${ip}\n`, { mode: 0o600 });
    fs.renameSync(`${req}.tmp`, req);
  } catch {
    // No spool directory and no way to make one: the helper is not installed,
    // or this unit cannot write to /run. Either way there is nothing to ask.
    return null;
  }

  const deadline = Date.now() + HELPER_TIMEOUT;
  while (Date.now() < deadline) {
    let body;
    try {
      body = fs.readFileSync(res, 'utf8');
    } catch {
      await sleep(HELPER_POLL);
      continue;
    }
    try {
      fs.unlinkSync(res);
    } catch {
      // The helper sweeps stale results itself; a failed delete is not worth
      // failing the unban over.
    }
    try {
      const parsed = JSON.parse(body);
      return { lifted: parsed.lifted ?? [], failed: parsed.failed ?? [], reason: parsed.reason ?? null };
    } catch {
      return { lifted: [], failed: [], reason: 'the unban helper returned something unreadable' };
    }
  }

  // Nobody came. Take the request back rather than leaving it for a helper
  // that starts an hour later and lifts a ban nobody is expecting any more.
  try {
    fs.unlinkSync(req);
  } catch {
    // Already consumed -- the helper is simply slower than the deadline.
  }
  return null;
}
