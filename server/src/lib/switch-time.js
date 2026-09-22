/**
 * A time the switch wrote, as the portal stores times: UTC, `YYYY-MM-DD HH:MM:SS`.
 *
 * ---------------------------------------------------------------------------
 * Why a conversion is needed at all
 *
 * Every time the portal stamps itself is UTC in that form, and everything that
 * reads one -- the web's date formatter, the app's, SQLite's date() against
 * date('now') -- assumes UTC. Asterisk does not write UTC. The StartTime on an
 * AMI Cdr event is `%Y-%m-%d %T` in the Asterisk process's local zone, and it
 * was stored as it arrived. On a switch whose clock is set to a local zone,
 * every call in Recents was hours out, in whichever direction the zone lies
 * from Greenwich, while every voicemail was right -- those carry an epoch.
 *
 * The switch's zone is taken to be this process's own, which is right whenever
 * the two share a host and nothing sets TZ for one and not the other. Where
 * it is not, SWITCH_TIMEZONE names the switch's zone (an IANA name such as
 * America/Chicago) and the conversion uses that instead, daylight saving and
 * all, through Intl rather than a table of offsets.
 * ---------------------------------------------------------------------------
 */

const WALL = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/;

/** UTC, in the form the portal stores. */
export const stamp = (date) => date.toISOString().replace('T', ' ').slice(0, 19);

/**
 * @param value  What the switch sent -- usually `2026-09-22 13:50:12`; an ISO
 *               string with a zone is trusted; nothing means now.
 * @param zone   The switch's zone, defaulting to SWITCH_TIMEZONE, else this
 *               process's own.
 */
export function switchTimeToUtc(value, { zone = process.env.SWITCH_TIMEZONE || '', now = () => new Date() } = {}) {
  const s = String(value ?? '').trim();
  if (!s) return stamp(now());

  // A zone of its own: nothing to assume.
  if (/([Zz]|[+-]\d{2}:?\d{2})$/.test(s) && s.includes('T')) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? stamp(now()) : stamp(d);
  }

  const m = WALL.exec(s);
  if (!m) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? stamp(now()) : stamp(d);
  }
  const [y, mo, d, h, mi, se] = m.slice(1).map((part) => Number(part ?? 0));
  const utc = zone ? wallClockInZone({ y, mo, d, h, mi, se }, zone) : new Date(y, mo - 1, d, h, mi, se).getTime();
  return stamp(new Date(utc));
}

/**
 * The instant a wall-clock reading in a named zone stands for.
 *
 * Intl can say what a given instant reads as in a zone, not the reverse, so
 * the reverse is found by iteration: guess the offset at the reading taken
 * as UTC, apply it, and correct once more at the corrected instant -- which
 * settles the hour either side of a daylight-saving change.
 */
function wallClockInZone({ y, mo, d, h, mi, se }, zone) {
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, se);
  let guess = asUtc;
  for (let i = 0; i < 2; i++) guess = asUtc - offsetAt(zone, guess);
  return guess;
}

/** Milliseconds the zone is ahead of UTC at the instant given. */
function offsetAt(zone, utcMs) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const get = (type) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const read = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return read - utcMs;
}

/** The zone the conversion is using, for the doctor to say so. */
export function switchZone() {
  return process.env.SWITCH_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}
