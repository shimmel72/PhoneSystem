import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { dateTime, number as fmtNumber } from '../lib/format';
import { Badge, LoadingBlock } from './ui';

/**
 * What the last pages to a group actually did, phone by phone.
 *
 * A silent page used to be diagnosable only at the switch console during
 * the page itself. Every paged leg now leaves an audio record when it ends:
 * how many packets the switch sent the phone and where, how many came back,
 * and whether the audio was encrypted. The verdict is worked out on the
 * server, so the doctor and this panel say the same thing.
 */

type Verdict = { state: 'good' | 'warning' | 'critical'; summary: string; detail: string };
type Leg = {
  id: number;
  uniqueid: string;
  linkedid: string;
  endpoint: string;
  rx_count: number | null;
  tx_count: number | null;
  rtp_dest: string;
  sip_remote: string;
  secure: number | null;
  created_at: string;
  device_label: string | null;
  vendor: string | null;
  model: string | null;
  extension: string | null;
  verdict: Verdict;
};

const TONE: Record<Verdict['state'], 'good' | 'warning' | 'critical'> = {
  good: 'good',
  warning: 'warning',
  critical: 'critical',
};

export function PagingResults({ groupId }: { groupId: number | null }) {
  const { data, isLoading } = useQuery({
    queryKey: ['paging-results', groupId],
    queryFn: () => api<Leg[]>(`/routing/paging-groups/${groupId}/pages`),
    enabled: groupId !== null,
    // Somebody testing a page has this open while they press the key.
    refetchInterval: 10_000,
  });

  if (groupId === null) {
    return <p className="text-xs text-slate-500">Save the group, then page it: what each phone did is listed here.</p>;
  }
  if (isLoading || !data) return <LoadingBlock />;
  if (!data.length) {
    return (
      <p className="text-xs text-slate-500">
        No page has been recorded for this group yet. Page it once and this fills in, phone by phone, within a
        few seconds of the page ending.
      </p>
    );
  }

  // One page is one linked id; the legs of the same page sit together.
  const pages = new Map<string, Leg[]>();
  for (const leg of data) {
    const key = leg.linkedid || leg.uniqueid;
    pages.set(key, [...(pages.get(key) ?? []), leg]);
  }

  return (
    <div className="space-y-3">
      <div>
        <div className="text-sm font-medium">Last pages</div>
        <div className="text-xs text-slate-500">
          Per phone: what the switch sent, where it sent it, and what came back. Newest first.
        </div>
      </div>
      {[...pages.values()].slice(0, 8).map((legs) => (
        <div
          key={legs[0].linkedid || legs[0].uniqueid}
          className="rounded-lg border border-slate-200 dark:border-neutral-800"
        >
          <div className="border-b border-slate-100 px-3 py-1.5 text-xs text-slate-500 dark:border-neutral-800">
            {dateTime(legs[0].created_at)}
          </div>
          <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
            {legs.map((leg) => (
              <li key={leg.id} className="px-3 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="tnum text-xs text-slate-500">{leg.extension ?? '—'}</span>
                  <span className="text-sm">{leg.device_label ?? leg.endpoint}</span>
                  {leg.model && <span className="text-xs text-slate-400">{[leg.vendor, leg.model].filter(Boolean).join(' ')}</span>}
                  <Badge tone={TONE[leg.verdict.state]} className="ml-auto">
                    {leg.verdict.summary}
                  </Badge>
                </div>
                <div className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-neutral-400">{leg.verdict.detail}</div>
                <div className="tnum mt-1 text-[11px] text-slate-400">
                  {fmtNumber(leg.tx_count)} sent to {leg.rtp_dest || 'nowhere'}
                  {' · '}
                  {fmtNumber(leg.rx_count)} received
                  {leg.sip_remote ? ` · SIP from ${leg.sip_remote}` : ''}
                  {leg.secure === 1 ? ' · SRTP' : leg.secure === 0 ? ' · plain RTP' : ''}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
