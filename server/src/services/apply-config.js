import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Apply the portal's configuration to the switch, now, without dropping a
 * call -- for whoever just made the change.
 *
 * The switch takes changes on its own: the sync timer writes the generated
 * files every minute and reloads only the modules whose files changed. This
 * is the same act, done now, at the press of a button, by any administrator.
 * It used to be a platform-only button that reloaded PJSIP and nothing else
 * -- so a reseller who had just rebuilt a ring group could not make it live,
 * and a platform admin who pressed the button got the endpoints re-read and
 * the dialplan left as it was.
 *
 * Graceful, always. A module reload swaps the configuration in memory and
 * every channel already up carries on; nothing here ever issues a restart.
 *
 * Two ways to do it, tried in order:
 *
 *   1. Ask the sync. The portal cannot write /etc/asterisk -- that is root's,
 *      deliberately, so a web-facing service cannot rewrite the dialplan --
 *      but it can drop a request in a spool directory that a systemd path
 *      unit watches, and the sync service (already root, already the thing
 *      that writes the files on the timer) runs at once, writes what changed,
 *      reloads it, and leaves its report in the spool. Same protocol as the
 *      unban helper: one file in, one file out, both renamed into place.
 *
 *   2. Reload over AMI. When the path unit is not installed, or does not
 *      answer, the switch is told to re-read every generated file it has.
 *      Those are the files the timer last wrote, so a change made in the
 *      last minute may not be in them yet -- and the answer says so, rather
 *      than reporting "applied" about a file that was not written.
 */

export const APPLY_SPOOL = process.env.APPLY_SPOOL || '/run/phonesystem/apply';
const HELPER_TIMEOUT = Number(process.env.APPLY_TIMEOUT_MS || 60_000);
const HELPER_POLL = 250;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The commands the fallback issues; each is a graceful reload of one module. */
export const GRACEFUL_RELOADS = [
  'dialplan reload',
  'module reload res_pjsip.so',
  'module reload features',
  'module reload app_voicemail.so',
  'module reload res_parking.so',
];

export async function applyConfiguration({
  driver,
  spool = APPLY_SPOOL,
  timeoutMs = HELPER_TIMEOUT,
  pollMs = HELPER_POLL,
} = {}) {
  const viaSync = await applyViaSync({ spool, timeoutMs, pollMs });
  if (viaSync) return viaSync;

  const reload = await driver.reload();
  const reloads = reload.reloads ?? [];
  const failed = reloads.filter((r) => !r.ok);
  return {
    via: 'switch',
    ok: reload.success,
    written: null,
    removed: null,
    reloads,
    message: reload.success
      ? `The switch re-read its configuration files without dropping calls (${reloads.length} module reloads). `
        + 'Those files are the ones the sync timer last wrote, up to a minute ago -- a change made in the '
        + 'last minute may not be in them yet. Press again in a minute if it is not live.'
      : `The switch refused ${failed.length} reload(s): ${failed.map((f) => `${f.command} -- ${f.detail}`).join('; ')}`,
    note:
      'The apply unit is not installed, so this could not write the files first. '
      + 'Install deploy/systemd/phonesystem-apply.path (see deploy/systemd/README.md) and the button '
      + 'writes and reloads in one step.',
  };
}

/**
 * The spool protocol. Returns null -- not a failure -- when nothing can be
 * asked: no spool directory and no way to make one, or nobody answered in
 * time. Either is the fallback's case, and the caller says which it was.
 */
async function applyViaSync({ spool, timeoutMs, pollMs }) {
  const token = crypto.randomBytes(9).toString('hex');
  const req = path.join(spool, `${token}.req`);
  const res = path.join(spool, `${token}.res`);

  try {
    // 0700, stated: a file here makes a root process rewrite the switch's
    // configuration and reload it. Only the portal may ask.
    fs.mkdirSync(spool, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(spool, 0o700);
    } catch {
      // Not ours to chmod; the write below decides whether it is usable.
    }
    fs.writeFileSync(`${req}.tmp`, 'apply\n', { mode: 0o600 });
    fs.renameSync(`${req}.tmp`, req);
  } catch {
    return null;
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let body;
    try {
      body = fs.readFileSync(res, 'utf8');
    } catch {
      await sleep(pollMs);
      continue;
    }
    try {
      fs.unlinkSync(res);
    } catch {
      // The sync sweeps stale results itself.
    }
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      return {
        via: 'sync',
        ok: false,
        written: null,
        removed: null,
        reloads: [],
        message: 'The sync answered with something unreadable. Check `journalctl -u phonesystem-sync`.',
      };
    }
    const reloads = Array.isArray(parsed.reloads) ? parsed.reloads : [];
    const failed = reloads.filter((r) => !r.ok);
    // Files the sync would not write because they could run a program on
    // the switch (lib/config-tripwire.js). A value in the portal put that
    // there, so the answer names the files and where to look.
    const refused = Array.isArray(parsed.refused) ? parsed.refused : [];
    const written = Number(parsed.wrote ?? 0);
    const removed = Number(parsed.removed ?? 0);
    const ok = parsed.ok !== false && failed.length === 0 && refused.length === 0;
    const what = [
      `${written} file(s) written`,
      removed ? `${removed} removed` : '',
      `${reloads.length} module reload(s)`,
    ].filter(Boolean).join(', ');
    const problems = [
      failed.length ? `the switch refused ${failed.length}: ${failed.map((f) => `${f.command} -- ${f.detail}`).join('; ')}` : '',
      refused.length
        ? `${refused.length} file(s) were not written because they would run a program on the switch ` +
          `(${refused.map((f) => path.basename(f)).join(', ')}) -- see journalctl -u phonesystem-sync for the line`
        : '',
    ].filter(Boolean);
    return {
      via: 'sync',
      ok,
      written,
      removed,
      reloads,
      ...(refused.length ? { refused } : {}),
      message: ok
        ? `Applied: ${what}. Calls in progress were not touched.`
        : `${what}; ${problems.join('; ') || 'the sync reported a failure -- see journalctl -u phonesystem-sync'}`,
    };
  }

  // Nobody came. Take the request back, so a sync that starts later does not
  // force a reload nobody is waiting for.
  try {
    fs.unlinkSync(req);
  } catch {
    // Already consumed: the sync is merely slower than the deadline.
  }
  return null;
}
