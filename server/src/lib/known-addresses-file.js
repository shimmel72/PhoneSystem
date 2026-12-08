import fs from 'node:fs';
import path from 'node:path';
import { knownAddresses } from './known-addresses.js';

/**
 * The known addresses, written where the SIP jail's helper can read them.
 *
 * fail2ban runs as root and asks deploy/bin/phonesystem-f2b-ignore about
 * each failure before it counts it; the helper looks the address up in this
 * file. A file rather than a socket or a query because the helper is root
 * and should depend on nothing the portal could make it wait on: a file is
 * there or it is not, and if the portal stops writing it the helper notices
 * from its age and exempts nobody.
 *
 * In the portal's runtime directory, beside the unban and apply spools
 * (RuntimeDirectory=phonesystem on the unit, see deploy/systemd/README.md).
 * It is tmpfs and is removed when the portal stops, which is right: a list
 * nobody is keeping current should not outlive the thing that keeps it.
 *
 * Written on every node, not only the leader. fail2ban runs on each host and
 * reads its own /run, so a follower that did not write one would have its
 * jail exempting nobody.
 */

export const KNOWN_ADDRESSES_FILE = () =>
  process.env.KNOWN_ADDRESSES_FILE || '/run/phonesystem/known-addresses';

/** Often enough that a phone that has just signed in is listed within a minute. */
export const KNOWN_ADDRESSES_INTERVAL_MS = 60_000;

/** The file's contents: a header, then one `<ip>\t<reasons>` line each. */
export function formatKnownAddresses(list, now = new Date()) {
  const lines = [`# phonesystem known addresses, written ${new Date(now).toISOString()}`];
  for (const { ip, reasons } of list) lines.push(`${ip}\t${reasons.join(',')}`);
  return `${lines.join('\n')}\n`;
}

/**
 * Write the file, atomically.
 *
 * The temporary file is created exclusively ('wx') and then renamed over the
 * real one, so the helper reads either the old list or the new one and never
 * half of either. Exclusive because the directory belongs to a service
 * account and this must not write through anything already standing at that
 * name: a symlink left there is removed and the create tried once more, and
 * the rename replaces whatever is at the destination rather than following it.
 *
 * Throws on failure; the caller decides what that is worth.
 */
export function writeKnownAddresses({ file = KNOWN_ADDRESSES_FILE(), now = new Date(), list } = {}) {
  const body = formatKnownAddresses(list ?? knownAddresses(now), now);
  const dir = path.dirname(file);
  // Normally already there (systemd makes it). Readable by root whatever
  // the mode, so only the portal's own umask decides this.
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });

  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o644);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    // Left by an earlier run of this process id that died mid-write, or put
    // there. unlink removes the name, never what a symlink points at.
    fs.unlinkSync(tmp);
    fd = fs.openSync(tmp, 'wx', 0o644);
  }
  try {
    fs.writeSync(fd, body);
    // Whatever the umask: root reads it either way, but the doctor and an
    // operator with less should be able to as well.
    fs.fchmodSync(fd, 0o644);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return body;
}

let failing = false;

/**
 * One pass, which never throws. Said once when it starts failing and once
 * when it recovers, not every minute in between: the file failing to be
 * written means the jail is back to counting every phone, which is worth one
 * clear line, and sixty a minute of it is how that line stops being read.
 */
export function refreshKnownAddresses(file = KNOWN_ADDRESSES_FILE()) {
  try {
    writeKnownAddresses({ file });
    if (failing) console.log(`[fail2ban] writing the phones' addresses to ${file} again`);
    failing = false;
    return true;
  } catch (err) {
    if (!failing) {
      console.warn(
        `[fail2ban] could not write the phones' addresses to ${file} (${err.message}). ` +
          'Until it can, the SIP jail exempts no phone: one with a stale password can get its ' +
          'address banned. The portal needs RuntimeDirectory=phonesystem on its unit -- see ' +
          'deploy/systemd/README.md -- or KNOWN_ADDRESSES_FILE set somewhere it can write.',
      );
    }
    failing = true;
    return false;
  }
}

/** Write now and every minute after. Returns the timer, unreferenced. */
export function startKnownAddressesFile() {
  refreshKnownAddresses();
  const timer = setInterval(() => refreshKnownAddresses(), KNOWN_ADDRESSES_INTERVAL_MS);
  timer.unref?.();
  return timer;
}
