import { db } from '../db/index.js';

/**
 * FILTER(), the switch's own way of dropping every character that is not on a
 * list, and the lists this platform uses it with.
 *
 * It is what stands between a value nobody has checked -- a caller's name, an
 * address, a phone's name -- and the places it is written: a shell command, a
 * field of a manager event, a SIP header. So there is one place that says what
 * each of those may hold.
 *
 * The hyphen goes FIRST in a list. Anywhere else FILTER() reads it as the
 * middle of a range, and at the very end it reads a range that ends where it
 * began: `0-9._-` keeps the `_` and drops every hyphen, without a word in the
 * log. Every phone's name has one (`acme-1004`), and for as long as the lists
 * ended that way the switch reported phones nobody has: the forwarding codes
 * said "activated" and changed nothing, and no hot desk could be signed in to.
 * Read the same way by Asterisk 20 and 22, and it needs no backslash, so there
 * is nothing in it for a layer of the configuration's own quoting to take off.
 *
 * No list holds a quote, a backtick, a dollar, a backslash, a comma, a colon, a
 * semicolon, a bracket of any kind or a line break. Nothing that is let through
 * can end a shell word, begin another field, or start a line.
 */
export const KEPT = {
  /** A phone's name, or the switch's own id for a call. */
  name: '-A-Za-z0-9._',
  /** A person's name, a street address or an email: into the 911 alert's shell command, and into events. */
  text: '-A-Za-z0-9 .#/@+_',
  /** What somebody dialled, star codes included. */
  dialled: '-A-Za-z0-9 .#*/@+_',
  /** A caller's name on its way to a screen, O'Brien's included. */
  caller: "-A-Za-z0-9 .'",
  /**
   * The last part of a file's name, from the call's id. No hyphen and no dot,
   * and it never had either: the files already on disk are named this way.
   */
  file: 'A-Za-z0-9_',
};

/** An expression with everything not on the list taken out of it. `value` is dialplan text: `${CALLERID(name)}`. */
export const keep = (list, value) => {
  if (!Object.hasOwn(KEPT, list)) throw new Error(`no such list of characters: ${list}`);
  return `\${FILTER(${KEPT[list]},${value})}`;
};

/**
 * The registered name of the phone an event is about, or the name as it came
 * when no phone fits.
 *
 * A switch that has not been given its new configuration yet goes on sending
 * names with the hyphens gone, and so does a call that was up when it was. Such
 * a name is matched to the one phone on the account it can be; where two would
 * fit, to neither.
 */
export function phoneNamed(tenantId, name) {
  const said = String(name ?? '');
  if (!said) return '';
  const exact = db.prepare('SELECT 1 FROM devices WHERE tenant_id = ? AND sip_username = ?').get(Number(tenantId), said);
  if (exact || said.includes('-')) return said;
  const alike = db
    .prepare("SELECT sip_username FROM devices WHERE tenant_id = ? AND replace(sip_username, '-', '') = ? LIMIT 2")
    .all(Number(tenantId), said);
  return alike.length === 1 ? alike[0].sip_username : said;
}
