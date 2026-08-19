/**
 * The zones somebody picks from.
 *
 * Curated rather than the ~400 the browser knows about. This is a North
 * American phone platform — E.164 in the NANP, 911, CNAM — so the zones its
 * customers are in are a short list, and a `<select>` of four hundred entries
 * is one nobody can find their own in.
 *
 * `zonesFor()` adds the reader's actual zone when it is not on the list, so
 * somebody working from Berlin is not stuck picking the nearest American city.
 */

export const COMMON_ZONES = [
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Phoenix',
  'America/Los_Angeles',
  'America/Anchorage',
  'Pacific/Honolulu',
  'America/Puerto_Rico',
  'America/Toronto',
  'America/Vancouver',
  'UTC',
];

/** The list to show, with `extra` folded in when it is a zone we do not list. */
export function zonesFor(...extra: (string | null | undefined)[]) {
  const out = [...COMMON_ZONES];
  for (const zone of extra) {
    if (zone && !out.includes(zone)) out.splice(out.length - 1, 0, zone);
  }
  return out;
}

/**
 * `America/New_York — Eastern Time (EDT, now 1:42 PM)`.
 *
 * The IANA name alone is a poor label: somebody in Indiana has to know that
 * their state is on New York time, and nobody knows offhand whether they are
 * currently in EST or EDT. Showing the current clock in each zone turns
 * picking one from a recall problem into a recognition problem — you find
 * yourself by looking for the time it is where you are.
 */
export function zoneLabel(zone: string, at: Date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).formatToParts(at);
    const clock = parts.filter((p) => ['hour', 'minute', 'literal', 'dayPeriod'].includes(p.type))
      .map((p) => p.value)
      .join('')
      .trim();
    const abbr = parts.find((p) => p.type === 'timeZoneName')?.value ?? '';
    const city = zone.split('/').pop()?.replace(/_/g, ' ') ?? zone;
    return `${city} — ${clock}${abbr ? ` ${abbr}` : ''}`;
  } catch {
    // A zone this browser cannot convert into. Naming it is more use than
    // dropping it from the list, which would silently hide somebody's own
    // stored setting from them.
    return zone;
  }
}
