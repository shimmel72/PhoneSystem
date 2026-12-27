export const money = (cents: number | null | undefined, opts: { cents?: boolean } = {}) => {
  const value = (cents ?? 0) / 100;
  return value.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: opts.cents === false ? 0 : 2,
    maximumFractionDigits: opts.cents === false ? 0 : 2,
  });
};

/** Compact money for stat tiles: $12.4k, $1.2M */
export const moneyShort = (cents: number | null | undefined) => {
  const v = (cents ?? 0) / 100;
  if (Math.abs(v) >= 1_000_000) return `$${(v / 1_000_000).toFixed(1)}M`;
  if (Math.abs(v) >= 1_000) return `$${(v / 1_000).toFixed(1)}k`;
  return money(cents, { cents: false });
};

export const number = (n: number | null | undefined) => (n ?? 0).toLocaleString('en-US');

/** 3725 -> "1h 2m", 95 -> "1m 35s" */
export const duration = (seconds: number | null | undefined) => {
  const s = Math.max(0, Math.round(seconds ?? 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
};

export const minutes = (seconds: number | null | undefined) =>
  `${Math.round((seconds ?? 0) / 60).toLocaleString('en-US')} min`;

/**
 * A timestamp from the server as a real moment.
 *
 * Everything the API returns is written by SQLite's `datetime('now')`, which
 * is UTC in a shape that is not ISO: a space instead of a T, and no timezone
 * marker. `new Date` reads a string like that as *local* time -- so on a
 * machine in New York every stored moment came back four or five hours early.
 *
 * That was not a cosmetic problem. `relative()` already appended the Z and was
 * right; `date()` and `dateTime()` did not, so the same instant rendered
 * differently depending on which of them a screen happened to use, and the
 * activity log timestamped events hours before they happened -- which is
 * exactly the sort of thing somebody scrolls straight past while looking for
 * an event that did occur.
 *
 * One definition, so the three of them cannot disagree again. An ISO string
 * that already carries a zone (anything the portal itself generated) is left
 * alone.
 */
export const moment = (value: string) =>
  new Date(/[Zz]|[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value.replace(' ', 'T')}Z`);

/**
 * The zone the signed-in person reads times in.
 *
 * Module-level rather than a hook, because these formatters are called from
 * table column definitions, sort comparators and toast strings — places that
 * are not components and cannot take one. The auth provider sets it as soon
 * as it knows who is signed in, and clears it on sign-out.
 *
 * `undefined` means the browser's own zone, which is both a sensible thing to
 * render before /auth/me answers and what a signed-out screen should use.
 *
 * The zone matters to `date()` as much as to `dateTime()`: a call at 8pm
 * Eastern is stored as the next day in UTC, so a date rendered in the wrong
 * zone puts it on the wrong day — which is worse than being an hour out,
 * because it moves the row out of the day somebody is looking for entirely.
 */
let viewerZone: string | undefined;

export function setViewerZone(zone: string | null | undefined) {
  // A zone the browser cannot convert into would throw inside every date on
  // every screen. Checked once here so a bad stored value degrades to the
  // browser's zone instead of a blank page.
  if (!zone) return void (viewerZone = undefined);
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    viewerZone = zone;
  } catch {
    viewerZone = undefined;
  }
}

/** What is in effect now, for a screen that wants to say so. */
export const currentZone = () =>
  viewerZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * A value that is a day and nothing else -- a billing period, a due date --
 * is that day everywhere. Read as a moment it is midnight in Greenwich,
 * which is the evening before in every American zone: a period that began
 * on the 14th was shown as beginning on the 13th.
 */
const DAY_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** "the 14th", for a day of the month. */
export const ordinal = (n: number) => {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
  return `${n}${suffix}`;
};

export const date = (value: string | null | undefined) =>
  value
    ? moment(value).toLocaleDateString('en-US', {
        timeZone: DAY_ONLY.test(value) ? 'UTC' : viewerZone,
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      })
    : '—';

/**
 * Date and time, in the reader's own timezone, and named.
 *
 * The zone is spelled out because this is a phone system: somebody reading a
 * call record or an activity log is often working out what happened relative
 * to something a customer told them on the phone, and a bare "2:14 PM" invites
 * them to assume a zone rather than know one. It also settles EST against EDT
 * without anybody having to remember the date.
 */
export const dateTime = (value: string | null | undefined) =>
  value
    ? moment(value).toLocaleString('en-US', {
        timeZone: viewerZone,
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short',
      })
    : '—';

/**
 * A stored UTC time as a datetime-local field takes it, and back, in the zone
 * every other time on the page is shown in. That is not always the browser's
 * own.
 */
export const localInput = (utc: string | null) => {
  if (!utc) return '';
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: currentZone(), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(`${utc.replace(' ', 'T').replace(/Z$/, '')}Z`)).map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};
export const fromLocalInput = (local: string) => {
  if (!local) return null;
  const want = Date.parse(`${local}:00Z`);
  let at = want;
  // Twice, for a time beside a change of the clocks.
  for (let i = 0; i < 2; i += 1) at += want - Date.parse(`${localInput(new Date(at).toISOString())}:00Z`);
  return new Date(at).toISOString();
};

/** Just the clock, in the reader's own zone -- for something happening today. */
export const timeOfDay = (value: string | null | undefined) =>
  value
    ? moment(value).toLocaleTimeString('en-US', {
        timeZone: viewerZone,
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short',
      })
    : '—';

export const relative = (value: string | null | undefined) => {
  if (!value) return 'never';
  const then = moment(value).getTime();
  const mins = Math.round((Date.now() - then) / 60000);

  // Future times read forwards. Subtracting them from now gives a negative
  // number, which fell into the `< 1` branch -- so anything yet to happen
  // rendered as "just now". A ban with 24 hours left to run, an expiring
  // quote, a scheduled port: all of them claimed to have happened already.
  if (mins < 0) {
    const ahead = -mins;
    if (ahead < 1) return 'in a moment';
    if (ahead < 60) return `in ${ahead}m`;
    if (ahead < 1440) return `in ${Math.round(ahead / 60)}h`;
    return `in ${Math.round(ahead / 1440)}d`;
  }

  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  if (mins < 1440) return `${Math.round(mins / 60)}h ago`;
  return `${Math.round(mins / 1440)}d ago`;
};

/** +12165550100 -> (216) 555-0100 */
export const phone = (value: string | null | undefined) => {
  if (!value) return '—';
  const d = value.replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('1')) return `(${d.slice(1, 4)}) ${d.slice(4, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
  return value;
};

export const percent = (value: number, total: number) =>
  total ? `${Math.round((value / total) * 100)}%` : '0%';
