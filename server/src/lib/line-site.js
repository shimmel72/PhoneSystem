import { db } from '../db/index.js';

/**
 * Which site a line belongs to, for the number its calls show.
 *
 * People are on sites and phones are on sites; a line is on neither. So a line
 * is at the site of the person who holds it. A line nobody holds -- a lobby, a
 * warehouse -- or whose person is on no site is at the one its phones are on,
 * when that is one site.
 *
 * The person first, because the number goes with the person: somebody signed in
 * to a shared desk at another office calls as themselves (docs/hot-desking.md),
 * and moving a phone to another room is not a decision about caller ID.
 *
 * Nothing here is about 911, which is each phone's own address and callback
 * number whatever site anybody is on (services/e911.js).
 *
 * Every row is read with `*` rather than by naming the column: the switch's
 * files are written every minute, also in the minute between an update and the
 * portal's restart, when the database does not have the new column yet. It is
 * then a site with no caller ID, which is what it was.
 */
/** The line's site, or null; and the sites its phones are split between when that is why there is none. */
export function siteOfLine(tenantId, line) {
  const person = line?.user_id
    ? db
        .prepare(
          `SELECT s.* FROM users u JOIN sites s ON s.id = u.site_id AND s.tenant_id = u.tenant_id
            WHERE u.id = ? AND u.tenant_id = ?`,
        )
        .get(Number(line.user_id), Number(tenantId))
    : null;
  if (person) return { site: person, split: [] };
  const phones = line?.id
    ? db
        .prepare(
          `SELECT DISTINCT s.* FROM devices d JOIN sites s ON s.id = d.site_id AND s.tenant_id = d.tenant_id
            WHERE d.extension_id = ? AND d.tenant_id = ? AND d.kind != 'test_phone' AND d.status = 'active'
            ORDER BY s.name COLLATE NOCASE`,
        )
        .all(Number(line.id), Number(tenantId))
    : [];
  return phones.length === 1 ? { site: phones[0], split: [] } : { site: null, split: phones };
}
