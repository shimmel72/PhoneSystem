import { db } from '../db/index.js';
import { EMERGENCY_KINDS, canCall911 } from '../lib/emergency-only.js';
import { formatAddress, isComplete, isDispatchable, locationFor } from './e911.js';

/**
 * A site's address, and whether each phone on the site is really there.
 *
 * A 911 address belongs to one phone and is registered for that phone. Being
 * put on a site changes none of it. What a site can do is offer: somebody who
 * has just put a phone on "Akron" is asked whether it is at Akron's address,
 * and what they press registers that phone as the 911 form does.
 *
 * Until they have answered, the phone is listed. The case that matters is a
 * phone moved from one office to another: its 911 address is still the old
 * office's, the registration is live, and every screen would call it covered.
 *
 * Asked about phones that stay where they are put. An app or a browser phone
 * goes about with its holder, who keeps its address (routes/e911.js).
 */

export const PARTS = ['street', 'unit', 'city', 'state', 'postal_code', 'country'];

/** The site's address in the parts a 911 address has, or null while any of them is missing. */
export function siteAddress(site) {
  if (!site || !isComplete(site)) return null;
  return Object.fromEntries(PARTS.map((p) => [p, String(site[p] ?? '').trim()]));
}

const plain = (v) => String(v ?? '').toLowerCase().replace(/[.,#]/g, ' ').replace(/\s+/g, ' ').trim();
const same = (a, b) =>
  ['street', 'city', 'state'].every((p) => plain(a[p]) === plain(b[p])) &&
  // The first five digits: the four after them are the post office's.
  plain(a.postal_code).slice(0, 5) === plain(b.postal_code).slice(0, 5) &&
  plain(a.country || 'US') === plain(b.country || 'US') &&
  // A site with no floor or suite of its own is matched by any in the building.
  (!plain(a.unit) || plain(a.unit) === plain(b.unit));

/**
 * What is written on the phone when somebody says to keep the address it has:
 * for this site, at this address. A site that moves, or a phone put on another
 * one, is asked about again.
 */
export const keptMark = (site) => `${site.id}|${PARTS.map((p) => plain(site[p])).join('|')}`;

/**
 * What has to be asked about one phone, or null.
 *
 *   offers   the site's address in one line, or '' when the site has none
 *   reason   why it is asked, in words
 *   may_keep whether it has an address that could be right as it is: one the
 *            carrier has. An address that is only saved here is not where
 *            responders would go, and "keep it" would sound as if it were
 *
 * `device` needs kind, status and site_check; `location` is its row in
 * e911_locations or null.
 */
export function siteCheck(device, site, location) {
  if (!site || !EMERGENCY_KINDS.includes(device.kind) || !canCall911(device.status)) return null;
  const has = isComplete(location);
  const now = formatAddress(location);
  const offered = siteAddress(site);
  const registered = isDispatchable(location);
  const asked = { site_id: site.id, site: site.name, may_keep: registered };
  if (!offered) {
    // Nothing to offer, but a phone that was moved may have the old office's.
    // One with nothing registered is on the list of those already.
    if (device.site_check !== 'ask' || !registered) return null;
    return { ...asked, offers: '', reason: `It was put on ${site.name}, and its 911 address is ${now}. Is it still there?` };
  }
  if (has && same(offered, location)) return null;
  if (has && device.site_check === keptMark(site)) return null;
  return {
    ...asked,
    offers: formatAddress(offered),
    reason: registered
      ? `It is on ${site.name}, and its 911 address is ${now}. Responders would be sent there.`
      : has
      ? `It is on ${site.name}. Its own 911 address, ${now}, is saved and not registered, so a 911 call from it carries no address.`
      : `It is on ${site.name} and has no complete 911 address of its own.`,
  };
}

/** The phones on this account's sites, each with its site and the row of its own 911 address. */
function phonesOnSites(tenantId, only) {
  return db
    .prepare(
      `SELECT d.id, d.label, d.kind, d.status, d.site_id, d.site_check, e.number, u.name AS user_name
         FROM devices d
         JOIN sites s           ON s.id = d.site_id AND s.tenant_id = d.tenant_id
         LEFT JOIN extensions e ON e.id = d.extension_id
         LEFT JOIN users u      ON u.id = d.user_id
        WHERE d.tenant_id = ? AND d.kind != 'test_phone' ${only ? 'AND d.id IN (SELECT value FROM json_each(?))' : ''}
        ORDER BY s.name COLLATE NOCASE, e.number, d.label`,
    )
    .all(...(only ? [Number(tenantId), JSON.stringify(only)] : [Number(tenantId)]));
}

/** Every phone somebody still has to answer about, or just the ones named. */
export function siteChecks(tenantId, only = null) {
  const sites = new Map(db.prepare('SELECT * FROM sites WHERE tenant_id = ?').all(Number(tenantId)).map((s) => [s.id, s]));
  if (!sites.size) return [];
  return phonesOnSites(tenantId, only).flatMap((d) => {
    const location = locationFor(d.id);
    const asked = siteCheck(d, sites.get(d.site_id), location);
    return asked
      ? [{ device_id: d.id, label: d.label, number: d.number, user_name: d.user_name, address: formatAddress(location), ...asked }]
      : [];
  });
}
