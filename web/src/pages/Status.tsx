import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Card } from '../components/ui';
import { setPageTitle } from '../lib/title';
import { SignInBrand } from '../components/Brand';

/**
 * The public status page: whether the portal, calling and phones are
 * working, and the uptime record. Open to anybody, and only there when the
 * operator has turned it on.
 */

type Status = {
  overall: 'operational' | 'degraded' | 'outage' | 'unknown';
  components: { key: string; name: string; status: string }[];
  checked_at: string | null;
  uptime: { last_24h: number | null; last_7d: number | null; last_30d: number | null; last_90d: number | null; days: { day: string; uptime: number | null; outage: boolean }[] };
};

const WORDS: Record<string, [string, string]> = {
  operational: ['All systems working', 'bg-emerald-500'],
  degraded: ['Some things are slow or partly working', 'bg-amber-500'],
  outage: ['Something is not working', 'bg-red-500'],
  unknown: ['Status not known right now', 'bg-slate-400'],
};

const pct = (n: number | null) => (n === null ? '—' : `${n}%`);

export function StatusPage() {
  useEffect(() => setPageTitle('System status'), []);
  const { data, error, isLoading } = useQuery({
    queryKey: ['public-status'],
    queryFn: async (): Promise<Status | null> => {
      const res = await fetch('/api/status');
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(String(res.status));
      return (await res.json()).data;
    },
    refetchInterval: 60_000,
  });

  return (
    <main className="min-h-screen bg-slate-100 px-4 py-10 dark:bg-neutral-950">
      <div className="mx-auto max-w-2xl space-y-4">
        <h1><SignInBrand /></h1>
        {isLoading ? null : error || !data ? (
          <Card className="p-6 text-sm text-slate-600 dark:text-neutral-300">There is no public status page here.</Card>
        ) : (
          <>
            <Card className="flex items-center gap-3 p-6">
              <span className={`h-3 w-3 rounded-full ${WORDS[data.overall][1]}`} aria-hidden />
              <div>
                <p className="text-lg font-semibold text-slate-900 dark:text-neutral-50">{WORDS[data.overall][0]}</p>
                {data.checked_at && (
                  <p className="text-xs text-slate-500 dark:text-neutral-400">
                    Last checked {new Date(data.checked_at).toLocaleString()}
                  </p>
                )}
              </div>
            </Card>
            <Card>
              <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
                {data.components.map((c) => (
                  <li key={c.key} className="flex items-center justify-between px-6 py-3 text-sm">
                    <span>{c.name}</span>
                    <span className="flex items-center gap-2 text-slate-600 dark:text-neutral-300">
                      <span className={`h-2 w-2 rounded-full ${(WORDS[c.status] ?? WORDS.unknown)[1]}`} aria-hidden />
                      {c.status}
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
            <Card className="p-6">
              <p className="mb-3 text-sm font-medium">Uptime</p>
              <div className="grid grid-cols-4 gap-3 text-center text-sm">
                {[
                  ['24 hours', data.uptime.last_24h],
                  ['7 days', data.uptime.last_7d],
                  ['30 days', data.uptime.last_30d],
                  ['90 days', data.uptime.last_90d],
                ].map(([label, value]) => (
                  <div key={label as string}>
                    <p className="text-lg font-semibold">{pct(value as number | null)}</p>
                    <p className="text-xs text-slate-500 dark:text-neutral-400">{label}</p>
                  </div>
                ))}
              </div>
              <div className="mt-4 flex h-8 items-end gap-px" aria-label="Uptime by day, last 90 days">
                {data.uptime.days.map((d) => (
                  <span
                    key={d.day}
                    title={d.uptime === null ? `${d.day}: no record` : `${d.day}: ${d.uptime}%`}
                    className={`flex-1 rounded-sm ${
                      d.uptime === null
                        ? 'bg-slate-200 dark:bg-neutral-800'
                        : d.outage
                          ? 'bg-red-500'
                          : d.uptime < 100
                            ? 'bg-amber-500'
                            : 'bg-emerald-500'
                    }`}
                    style={{ height: `${d.uptime === null ? 100 : Math.max(15, d.uptime)}%` }}
                  />
                ))}
              </div>
            </Card>
          </>
        )}
      </div>
    </main>
  );
}
