/**
 * Two things about a switch on a public address that look fine and are not:
 * a ban that never reaches the firewall, and a log that nothing trims.
 *
 * They were found together. A server's disk filled with 48 GB of Asterisk
 * logs; the portal could not write a sign-in and Asterisk could not save a
 * registration, so the portal refused every login and every phone dropped.
 * The logs were registration guessing -- 83 million refused attempts -- from
 * addresses fail2ban listed as banned. Not one of those bans was in the
 * firewall: the jail asked for both protocols in one rule, the firewall
 * refused the rule, and fail2ban counted the ban anyway.
 *
 * `fail2ban-client status` showed a healthy jail with thousands of bans the
 * whole time, which is why these are checked from what actually happened --
 * the firewall's refusals in fail2ban's own log, and the size of the files --
 * and not from what is configured.
 *
 * Kept apart from asterisk-doctor.mjs so it can be tested: nothing here
 * reads a file or runs a command.
 */

/**
 * Bans fail2ban could not carry out, from the text of its log.
 *
 * A failed ban is logged as an ERROR naming the jail and the action, and
 * just before it, the firewall's own words on stderr. Returned per jail and
 * action, with the firewall's reason and how many times.
 */
export function failedBans(logText) {
  const found = new Map();
  let reason = '';
  for (const line of String(logText ?? '').split('\n')) {
    const said = /\bERROR\b.*--\s*stderr:\s*'?(.*?)'?\s*$/.exec(line);
    if (said) {
      reason = said[1].replace(/^Error:\s*/i, '').trim();
      continue;
    }
    const failed = /\bERROR\b\s+Failed to execute ban jail '([^']+)' action '([^']+)'/.exec(line);
    if (!failed) continue;
    const key = `${failed[1]}\n${failed[2]}`;
    const entry = found.get(key) ?? { jail: failed[1], action: failed[2], reason: '', count: 0, last: '' };
    entry.count += 1;
    if (reason) entry.reason = reason;
    entry.last = (/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/.exec(line) || [])[1] ?? entry.last;
    found.set(key, entry);
    reason = '';
  }
  return [...found.values()];
}

/**
 * Failed bans since fail2ban last started, which is what says whether it is
 * failing *now*. A fix is a changed setting and a restart, and the errors
 * from before the restart stay in the log for weeks.
 */
export function failedBansSinceStart(logText) {
  const text = String(logText ?? '');
  // "Starting Fail2ban v1.0.2" is the first thing a start writes.
  const at = text.lastIndexOf('Starting Fail2ban');
  return failedBans(at === -1 ? text : text.slice(at));
}

/**
 * Whether a jail's settings ask a firewalld rich rule for two protocols at
 * once, which firewalld refuses (INVALID_PROTOCOL) -- so no ban is ever
 * made. `settings` is the jail's effective options, as text of the form
 * fail2ban's files use (`key = value` lines, later ones winning).
 */
export function unbannableSettings(settings) {
  const value = (key) => {
    const all = [...String(settings ?? '').matchAll(new RegExp(`^\\s*${key}\\s*=\\s*(.*?)\\s*$`, 'gm'))];
    return all.length ? all.at(-1)[1] : '';
  };
  const protocol = value('protocol');
  const banaction = value('banaction');
  const several = protocol.split(',').map((p) => p.trim()).filter(Boolean).length > 1;
  // The actions that take a list of protocols: fail2ban's nftables ones
  // loop over it. Everything built on one iptables or firewalld rule does not.
  const loops = /^nftables/.test(banaction);
  return several && !loops ? { protocol, banaction } : null;
}

/**
 * Whether anything trims the switch's logs: a logrotate file that names the
 * directory or a file in it. `configs` is the text of each file under
 * /etc/logrotate.d.
 */
export function rotationCovers(configs, logDir, file) {
  const dir = String(logDir).replace(/\/+$/, '');
  const target = `${dir}/${file}`;
  for (const text of configs ?? []) {
    // The paths before each "{", which may be several and may be globs.
    for (const head of String(text).split('{').slice(0, -1)) {
      const paths = head.split('}').at(-1).split(/\s+/).filter((p) => p.startsWith('/'));
      for (const p of paths) {
        const pattern = new RegExp(`^${p.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`);
        if (pattern.test(target)) return true;
      }
    }
  }
  return false;
}

/** Sizes as a person reads them. */
export function size(bytes) {
  const GB = 1024 ** 3;
  const MB = 1024 ** 2;
  return bytes >= GB ? `${(bytes / GB).toFixed(1)} GB` : `${Math.round(bytes / MB)} MB`;
}

/**
 * The jails that are about Asterisk, from `fail2ban-client status`, with
 * this repository's own first.
 *
 * There is often more than one. fail2ban ships a jail called `asterisk`,
 * and a server that turned it on before installing ours has both -- and
 * "the first jail with asterisk in its name" is then the stock one, which
 * on RHEL-family systems reads the journal, matches nothing and bans
 * nobody. Asking that jail how things are going gets "nobody is banned"
 * about a server with a hundred and fifty bans in the jail beside it.
 */
export function asteriskJails(statusText) {
  const line = (/Jail list:\s*(.*)/.exec(String(statusText ?? '')) || [])[1] ?? '';
  const jails = line.split(/[,\s]+/).filter((j) => /asterisk/i.test(j));
  const ours = (j) => (/^phonesystem-/.test(j) ? 0 : 1);
  return jails.sort((a, b) => ours(a) - ours(b));
}

/**
 * The jail that makes a third ban permanent, if it is running: this
 * repository's `phonesystem-repeat`. Named, not searched for by a word in
 * it -- the stock `recidive` jail is the same idea with a week's ban, and
 * on a firewalld system with a firewall action that cannot carry it out.
 */
export const REPEAT_JAIL = 'phonesystem-repeat';
export function repeatJail(statusText) {
  const line = (/Jail list:\s*(.*)/.exec(String(statusText ?? '')) || [])[1] ?? '';
  return line.split(/[,\s]+/).includes(REPEAT_JAIL) ? REPEAT_JAIL : '';
}

/** How many addresses a jail holds, from `fail2ban-client status <jail>`. */
export function currentlyBanned(jailStatusText) {
  const n = (/Currently banned:\s*(\d+)/.exec(String(jailStatusText ?? '')) || [])[1];
  return n === undefined ? null : Number(n);
}

/**
 * The commands that put in place what phonesystem-exemptions.local names, to
 * go before any fix that copies deploy/fail2ban/jail.d/ by hand.
 *
 * That directory holds the .local beside the jails, so a copy of all of it
 * installs it, and it has both jails ask /usr/local/sbin/phonesystem-f2b-ignore
 * before they count anything. Without the helper fail2ban logs errors for
 * every question -- each address in the SIP jail every five minutes, each ban
 * the repeat jail reads -- and counts the failure anyway. Without the date the
 * repeat jail counts four weeks of bans from before it was installed, which
 * is what the .local is there to stop. scripts/update.sh does the same on
 * every update; this is for a server it has not run on yet.
 *
 * The date is written only if there is none, and its directory made only if
 * it is missing, as the update does: the first date written is the one the
 * jail was installed on. Looked for through sudo, because whoever pastes this
 * may not be able to see into the directory, and would then overwrite it.
 *
 * The two paths are the ones the .local names, and parameters only so that
 * the commands can be tried somewhere harmless.
 */
export function exemptionPrerequisites(repo, {
  helper = '/usr/local/sbin/phonesystem-f2b-ignore',
  since = '/var/lib/phonesystem/repeat-jail-since',
} = {}) {
  const dir = since.slice(0, since.lastIndexOf('/'));
  return `sudo install -m 0755 -o root -g root ${repo}/deploy/bin/phonesystem-f2b-ignore ${helper} && ` +
    `{ sudo test -f ${since} || { { sudo test -d ${dir} || sudo install -d -m 0755 -o root -g root ${dir}; } && ` +
    `date +%s | sudo tee ${since} >/dev/null && sudo chmod 0644 ${since}; }; }`;
}
