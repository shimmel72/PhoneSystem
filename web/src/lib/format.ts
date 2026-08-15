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

export const date = (value: string | null | undefined) =>
  value ? new Date(value.replace(' ', 'T')).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '--';

export const dateTime = (value: string | null | undefined) =>
  value
    ? new Date(value.replace(' ', 'T')).toLocaleString('en-US', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      })
    : '--';

export const relative = (value: string | null | undefined) => {
  if (!value) return 'never';
  const then = new Date(value.replace(' ', 'T') + (value.includes('Z') ? '' : 'Z')).getTime();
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
  if (!value) return '--';
  const d = value.replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('1')) return `(${d.slice(1, 4)}) ${d.slice(4, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
  return value;
};

export const percent = (value: number, total: number) =>
  total ? `${Math.round((value / total) * 100)}%` : '0%';
