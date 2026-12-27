import net from 'node:net';
import { db } from '../db/index.js';

/**
 * The addresses our own phones are on.
 *
 * The SIP jail (deploy/fail2ban/jail.d/phonesystem-asterisk.conf) cannot tell
 * a scanner from a handset whose credentials the switch does not have. A
 * phone whose endpoint is missing, or whose secret was rotated under it,
 * fails exactly the way a guess does -- Asterisk logs ChallengeResponseFailed
 * with AccountID="<unknown>" for both -- and eight of those in an hour ban
 * the address it is on, which is usually an office's, on every port, for a
 * day. Three of those in four weeks and the repeat jail bans it for good.
 *
 * The portal is the one thing that knows where its phones have actually been
 * seen, so it says, and the jail asks before it counts a failure (see
 * deploy/bin/phonesystem-f2b-ignore). Three kinds of sighting count:
 *
 *   registered   the address in a registered contact's URI. With
 *                rewrite_contact=yes, which every handset endpoint has, that
 *                is where the REGISTER came from, not what the phone believes
 *                its own address to be.
 *   app          the address the mobile app last talked to the portal from.
 *                The app's first REGISTER after signing in can reach the
 *                switch before the switch has its endpoint, and that one has
 *                no registered contact yet to vouch for it.
 *   provisioned  the address a handset fetched its configuration from. The
 *                same case for a desk phone: it fetched its file, and is now
 *                registering with credentials the switch may not have yet.
 *
 * Each only while it is recent (the windows below), and only for a device
 * that is switched on. A switched-off device is one somebody decided should
 * not be on the switch, and its failures are counted like anybody's.
 *
 * The interface is small on purpose, because the doctor reads it too:
 * knownAddresses() for the list, the windows it uses, the two address
 * helpers the portal writes the columns with, and devicesByAddress() for
 * naming the phones behind an address.
 */

const HOUR = 60 * 60_000;

/** How long a registration vouches for its address after it was last seen. */
export const REGISTERED_WINDOW_MS = 24 * HOUR;
/** How long the app's last request vouches for its address. */
export const APP_WINDOW_MS = 24 * HOUR;
/**
 * How long a provisioning fetch vouches for its address. Longer than the
 * others because a desk phone fetches its file when it boots and rarely
 * again, and its registration (above) is what covers it after that.
 */
export const PROVISIONED_WINDOW_MS = 7 * 24 * HOUR;

/** Every reason an address can be listed for, in the order they are written. */
export const REASONS = Object.freeze(['registered', 'app', 'provisioned']);

/**
 * An address as fail2ban writes it, or '' for anything that is not an IP
 * literal.
 *
 * fail2ban compares what it is handed with what is listed character for
 * character, so the two have to be spelled the same way. It writes an IPv6
 * address compressed and in lower case, and an IPv4 address that arrived
 * mapped into IPv6 (::ffff:203.0.113.7, which is how Express reports an IPv4
 * client on a dual-stack socket) as plain IPv4 -- so this does too. A scoped
 * address (fe80::1%eth0) is refused: it is never a source fail2ban bans.
 */
export function addressLiteral(raw) {
  let s = String(raw ?? '').trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  if (!s || s.length > 64 || s.includes('%')) return '';
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(s);
  if (mapped) s = mapped[1];
  const family = net.isIP(s);
  if (family === 4) return s;
  if (family !== 6) return '';
  // The URL parser writes IPv6 the canonical way (RFC 5952), which is the
  // same spelling fail2ban's inet_ntop gives.
  const canonical = new URL(`http://[${s}]/`).hostname.slice(1, -1);
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (hexMapped) {
    const [hi, lo] = [parseInt(hexMapped[1], 16), parseInt(hexMapped[2], 16)];
    return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
  }
  return canonical;
}

/**
 * The address in a contact URI, or '' when it is not an IP literal.
 *
 *   sip:acme-app-x@203.0.113.7:51234;transport=ws   -> 203.0.113.7
 *   sip:acme-1001@[2001:db8::1]:5060                -> 2001:db8::1
 *   sip:acme-1001@phone.example.com                 -> ''
 *
 * A host name is ignored rather than looked up: the jail is handed the
 * address a packet came from, and a name says nothing about that.
 */
export function contactAddress(uri) {
  const m = /^<?sips?:(?:[^@>]*@)?(\[[^\]]*\]|[^:;>?]+)/i.exec(String(uri ?? '').trim());
  return m ? addressLiteral(m[1]) : '';
}

/**
 * Loopback and the unspecified address are never worth listing. fail2ban's
 * own ignoreip already covers loopback, and an address of all zeros is a
 * phone that did not know where it was, not somewhere a packet came from.
 */
const noise = (ip) => ip === '::1' || ip === '::' || ip === '0.0.0.0' || ip.startsWith('127.');

/** SQLite's own timestamp format, which every column here is written in. */
const stamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

/**
 * Every address one of our phones has been seen on recently.
 *
 * @param {Date|number} [now] the moment the windows are measured back from
 * @returns {{ ip: string, reasons: string[] }[]} one entry per address,
 *   sorted by address, with each reason it qualifies for (see REASONS) in
 *   that order. Only valid IP literals, spelled as fail2ban spells them.
 */
export function knownAddresses(now = new Date()) {
  const at = now instanceof Date ? now.getTime() : Number(now);
  // datetime() on both sides, so a timestamp written in ISO form somewhere
  // ('2026-12-08T09:00:00.000Z') compares as the time it is rather than as
  // text, where its 'T' sorts after every space.
  const rows = db
    .prepare(
      `SELECT contact_ip AS ip, 'registered' AS reason FROM devices
        WHERE status IN ('active', 'emergency_only') AND kind != 'test_phone' AND contact_ip != '' AND datetime(last_seen_at) >= datetime(?)
       UNION ALL
       SELECT app_seen_ip, 'app' FROM devices
        WHERE status = 'active' AND kind = 'mobile' AND app_seen_ip != ''
          AND datetime(app_seen_at) >= datetime(?)
       UNION ALL
       SELECT provisioned_ip, 'provisioned' FROM devices
        WHERE status IN ('active', 'emergency_only') AND provisioned_ip != '' AND datetime(provisioned_at) >= datetime(?)`,
    )
    .all(stamp(at - REGISTERED_WINDOW_MS), stamp(at - APP_WINDOW_MS), stamp(at - PROVISIONED_WINDOW_MS));

  const seen = new Map();
  for (const { ip: raw, reason } of rows) {
    // Normalised on the way out as well as on the way in: provisioned_ip was
    // written before any of this, as Express reported it.
    const ip = addressLiteral(raw);
    if (!ip || noise(ip)) continue;
    if (!seen.has(ip)) seen.set(ip, new Set());
    seen.get(ip).add(reason);
  }
  return [...seen]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([ip, reasons]) => ({ ip, reasons: REASONS.filter((r) => reasons.has(r)) }));
}

/**
 * The switched-on devices each address has been seen with, in any of the
 * three ways above, however long ago.
 *
 * Not a list anything is left alone for; knownAddresses() is that. This is
 * for naming the phones behind an address that is banned or refused, which
 * the doctor does, and it has no window because a ban is what makes an
 * office's phones go quiet: by the time somebody asks, every one of them may
 * be past its window.
 *
 * Switched-on only -- a phone kept for emergency calls is one, since the
 * switch still knows it -- for the same reason as the list. A switched-off device
 * that goes on trying from its address is meant to be counted and banned
 * there, so that address is not an office cut off, and the device is not a
 * phone of ours to name.
 *
 * @returns {Map<string, { sip_username: string, label: string, tenant: string }[]>}
 *   keyed by address as addressLiteral() spells it, each device once, in the
 *   order the devices were added
 */
export function devicesByAddress() {
  const rows = db
    .prepare(
      `SELECT d.sip_username, d.label, t.name AS tenant, d.contact_ip, d.app_seen_ip, d.provisioned_ip
         FROM devices d JOIN tenants t ON t.id = d.tenant_id
        WHERE d.status IN ('active', 'emergency_only') AND d.kind != 'test_phone' AND (d.contact_ip != '' OR d.app_seen_ip != '' OR d.provisioned_ip != '')
        ORDER BY d.id`,
    )
    .all();
  const byIp = new Map();
  for (const r of rows) {
    for (const raw of [r.contact_ip, r.app_seen_ip, r.provisioned_ip]) {
      const ip = addressLiteral(raw);
      if (!ip) continue;
      if (!byIp.has(ip)) byIp.set(ip, new Map());
      byIp.get(ip).set(r.sip_username, { sip_username: r.sip_username, label: r.label, tenant: r.tenant });
    }
  }
  return new Map([...byIp].map(([ip, devices]) => [ip, [...devices.values()]]));
}
