import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenant, useTenantParam } from '../lib/tenant';
import { dateTime, number } from '../lib/format';
import {
  Badge, Card, CardHeader, Column, DataTable, LoadingBlock, PageHeader, Select,
} from '../components/ui';

type Report = {
  overall: {
    legs: number;
    mos: number | null;
    jitter: number | null;
    rtt: number | null;
    lost: number | null;
    packets: number | null;
    poor: number;
  };
  by_endpoint: any[];
  daily: any[];
  worst: any[];
  poor_below: number;
  days: number;
};

/** 4.3 is toll quality; below 3.6 people start saying "it keeps breaking up". */
const mosTone = (mos: number | null) =>
  mos == null ? 'neutral' : mos >= 4.2 ? 'good' : mos >= 3.6 ? 'info' : mos >= 3.1 ? 'warning' : 'critical';

const mosWord = (mos: number | null) =>
  mos == null ? '—' : mos >= 4.2 ? 'excellent' : mos >= 3.6 ? 'good' : mos >= 3.1 ? 'patchy' : 'bad';

const num = (v: number | null, digits = 1) => (v == null ? '—' : v.toFixed(digits));

/**
 * What the audio has actually been like.
 *
 * Asterisk has kept these figures all along and nothing read them, so "the
 * calls are choppy" was a support conversation with no evidence on either
 * side. The answer is nearly always a network somebody can fix — if they know
 * which one.
 *
 * Grouped by phone rather than by call, because that is the question. One
 * handset on bad wifi drags an account's average down and looks like a
 * platform fault until it is split out.
 */
export function Quality() {
  const { isCustomer, isPlatform: isSuper } = useAuth();
  const { current, switchable } = useTenant();
  const params = useTenantParam();
  const [days, setDays] = useState('7');

  // The platform may look across everything; a reseller has to pick an
  // account, because "everything" would include their competitors' customers.
  const needsAccount = switchable && !current && !isSuper;

  const { data, isLoading } = useQuery({
    queryKey: ['quality', params, days],
    queryFn: () => api<Report>(`/system/quality${qs({ ...params, days } as any)}`),
    enabled: !needsAccount,
  });

  if (needsAccount) {
    return <PageHeader title="Call quality" subtitle="Pick a customer account in the top bar" />;
  }

  const endpointColumns: Column<any>[] = [
    {
      key: 'phone',
      header: 'Phone',
      render: (r) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">
            {r.extension ? `${r.extension} — ${r.extension_name}` : r.device_label || r.endpoint}
          </p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">{r.endpoint}</p>
        </div>
      ),
    },
    {
      key: 'mos',
      header: 'Quality',
      render: (r) => (
        <div className="flex items-center gap-2">
          <Badge tone={mosTone(r.mos)}>{num(r.mos, 2)}</Badge>
          <span className="text-xs text-slate-500 dark:text-neutral-400">{mosWord(r.mos)}</span>
        </div>
      ),
    },
    {
      key: 'jitter',
      header: 'Jitter',
      align: 'right' as const,
      render: (r) => <span className="tnum text-xs">{num(r.jitter)} ms</span>,
    },
    {
      key: 'rtt',
      header: 'Round trip',
      align: 'right' as const,
      render: (r) => <span className="tnum text-xs">{num(r.rtt, 0)} ms</span>,
    },
    {
      key: 'loss',
      header: 'Loss',
      align: 'right' as const,
      render: (r) => (
        <span className="tnum text-xs">
          {r.packets ? `${(((r.lost ?? 0) / (r.packets + (r.lost ?? 0))) * 100).toFixed(2)}%` : '—'}
        </span>
      ),
    },
    {
      key: 'legs',
      header: 'Calls',
      align: 'right' as const,
      render: (r) => (
        <div>
          <span className="tnum">{number(r.legs)}</span>
          {r.poor > 0 && (
            <p className="text-xs text-amber-600 dark:text-amber-400">{r.poor} poor</p>
          )}
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Call quality"
        subtitle={
          switchable && current
            ? `What ${current.name}'s calls have sounded like`
            : isCustomer
              ? 'What your calls have sounded like'
              : 'Across every account on this switch'
        }
        actions={
          <Select value={days} onChange={(e) => setDays(e.target.value)} aria-label="Period" className="w-40">
            <option value="1">Last 24 hours</option>
            <option value="7">Last 7 days</option>
            <option value="30">Last 30 days</option>
            <option value="90">Last 90 days</option>
          </Select>
        }
      />

      {isLoading || !data ? (
        <LoadingBlock />
      ) : data.overall.legs === 0 ? (
        <Card>
          <div className="p-5">
            <p className="text-sm text-slate-600 dark:text-neutral-300">Nothing measured yet.</p>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
              Figures are collected at the end of each call from the switch's own RTCP statistics, so they
              appear once calls have been made and the generated dialplan has been synced. Calls that were
              never answered are not measured — there was no audio to measure.
            </p>
          </div>
        </Card>
      ) : (
        <>
          <div className="mb-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {[
              {
                label: 'Average quality',
                value: num(data.overall.mos, 2),
                note: mosWord(data.overall.mos),
                tone: mosTone(data.overall.mos),
              },
              {
                label: 'Poor calls',
                value: number(data.overall.poor),
                note: `of ${number(data.overall.legs)} legs, below ${data.poor_below}`,
                tone: data.overall.poor > 0 ? 'warning' : 'good',
              },
              { label: 'Average jitter', value: `${num(data.overall.jitter)} ms`, note: 'under 30 is fine' },
              { label: 'Average round trip', value: `${num(data.overall.rtt, 0)} ms`, note: 'under 150 is fine' },
            ].map((c) => (
              <Card key={c.label}>
                <div className="p-4">
                  <p className="text-xs text-slate-500 dark:text-neutral-400">{c.label}</p>
                  <p className="mt-1 text-2xl font-semibold tabular-nums text-slate-900 dark:text-neutral-100">
                    {c.value}
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">{c.note}</p>
                </div>
              </Card>
            ))}
          </div>

          <Card>
            <CardHeader
              title="By phone"
              subtitle="Worst first. One handset on bad wifi drags the whole account's average down and looks like a platform fault until it is split out."
            />
            <DataTable
              columns={endpointColumns}
              rows={data.by_endpoint}
              rowKey={(r: any) => r.endpoint}
              paginate="quality"
              empty="No per-phone figures yet"
            />
          </Card>

          {data.daily.length > 1 && (
            <Card className="mt-4">
              <CardHeader
                title="Day by day"
                subtitle="Whether it has always been like this or started on Tuesday — a phone and an outage are fixed by different people"
              />
              <div className="space-y-1.5 p-5">
                {data.daily.map((d: any) => (
                  <div key={d.day} className="flex items-center gap-3">
                    <span className="w-24 shrink-0 text-xs tabular-nums text-slate-500 dark:text-neutral-400">
                      {d.day}
                    </span>
                    <div className="h-2 flex-1 overflow-hidden rounded-full bg-slate-100 dark:bg-neutral-800">
                      {/* Scaled from 1 to 4.5, the actual range of a MOS --
                          from zero it would compress every real difference
                          into the top fifth of the bar. */}
                      <div
                        className={
                          d.mos >= 4.2
                            ? 'h-full bg-emerald-500'
                            : d.mos >= 3.6
                              ? 'h-full bg-brand-500'
                              : d.mos >= 3.1
                                ? 'h-full bg-amber-500'
                                : 'h-full bg-rose-500'
                        }
                        style={{ width: `${Math.max(2, ((d.mos - 1) / 3.5) * 100)}%` }}
                      />
                    </div>
                    <span className="w-12 shrink-0 text-right text-xs tabular-nums">{num(d.mos, 2)}</span>
                    <span className="w-20 shrink-0 text-right text-xs text-slate-500 dark:text-neutral-400">
                      {number(d.legs)} legs
                    </span>
                  </div>
                ))}
              </div>
            </Card>
          )}

          <Card className="mt-4">
            <CardHeader
              title="Worst individual legs"
              subtitle="The specific calls to look at. Each row is one end of one call — a bad handset and a bad trunk are different faults."
            />
            <DataTable
              columns={[
                {
                  key: 'when',
                  header: 'When',
                  render: (r: any) => <span className="text-xs">{dateTime(r.created_at)}</span>,
                },
                {
                  key: 'who',
                  header: 'Leg',
                  render: (r: any) => (
                    <div>
                      <p className="text-xs font-medium">
                        {r.extension ? `${r.extension}` : r.device_label || r.endpoint || 'trunk'}
                      </p>
                      <p className="text-xs text-slate-500 dark:text-neutral-400">{r.direction}</p>
                    </div>
                  ),
                },
                {
                  key: 'mos',
                  header: 'Quality',
                  render: (r: any) => (
                    <span className="flex items-center gap-1.5">
                      <Badge tone={mosTone(r.mos)}>{num(r.mos, 2)}</Badge>
                      {/* Said out loud when it is ours rather than the
                          switch's — a number somebody might quote at their
                          carrier should not silently be an estimate. */}
                      {r.mos_derived ? (
                        <span
                          className="text-[11px] text-slate-400 dark:text-neutral-500"
                          title="Estimated here from loss, jitter and round trip — the switch does not report a MOS of its own"
                        >
                          est.
                        </span>
                      ) : null}
                    </span>
                  ),
                },
                {
                  key: 'jitter',
                  header: 'Jitter',
                  align: 'right' as const,
                  render: (r: any) => <span className="tnum text-xs">{num(r.rx_jitter)} ms</span>,
                },
                {
                  key: 'rtt',
                  header: 'Round trip',
                  align: 'right' as const,
                  render: (r: any) => <span className="tnum text-xs">{num(r.rtt, 0)} ms</span>,
                },
                {
                  key: 'lost',
                  header: 'Lost',
                  align: 'right' as const,
                  render: (r: any) => <span className="tnum text-xs">{number(r.rx_lost)}</span>,
                },
              ]}
              rows={data.worst}
              rowKey={(r: any) => r.id}
              paginate="quality-worst"
              empty="Nothing yet"
            />
          </Card>

          <p className="mt-3 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
            Quality is measured per leg, not per call. A call has two ends on two different networks — the
            carrier's trunk and somebody's desk or home broadband — and one figure for the pair averages away
            the only thing worth knowing, which is which end was bad.
          </p>
        </>
      )}
    </>
  );
}
