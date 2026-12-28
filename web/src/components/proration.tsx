import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { put, useAction } from '../lib/hooks';
import { date, dateTime, money } from '../lib/format';
import { Badge, Button, Card, CardHeader, ErrorNote, LoadingBlock, Modal } from './ui';

type Status = { on: boolean; decided_by: 'server' | 'portal'; since: string | null };
type Preview = {
  accounts: {
    tenant_id: number;
    name: string;
    reseller_name: string;
    period_start: string;
    without_cents: number;
    with_cents: number;
    carried_cents: number;
    lines: { description: string; amount_cents: number }[];
  }[];
  skipped: { tenant_id: number; name: string; reason: string }[];
};

/**
 * Part months: whether somebody added or removed mid-month is billed by the
 * day. One switch for every account, so it opens on what it would mean for
 * each of them before it can be turned.
 */
export function PartMonths() {
  const [open, setOpen] = useState(false);
  const { data } = useQuery({ queryKey: ['proration'], queryFn: () => api<Status>('/billing/proration') });
  const off = useAction({
    request: () => put('/billing/proration', { on: false }),
    invalidate: [['proration']],
    success: 'Part months are no longer billed',
  });
  if (!data) return null;
  const fixed = data.decided_by === 'server';
  return (
    <Card className="mb-6">
      <CardHeader
        title="Part months"
        subtitle={
          (data.on
            ? 'On: somebody added or removed mid-month is charged or credited for those days on the next invoice.'
            : 'Off: somebody added mid-month starts on the next invoice, and nothing is given back when somebody is removed.') +
          (data.since ? ` Changes since ${dateTime(data.since)}.` : '') +
          (fixed ? ` BILLING_PRORATION in the server's settings file decides this.` : '')
        }
        action={
          <div className="flex shrink-0 items-center gap-2">
            <Badge tone={data.on ? 'good' : 'neutral'}>{data.on ? 'on' : 'off'}</Badge>
            {!fixed &&
              (data.on ? (
                <Button needs="PUT /api/billing/proration"
                  size="sm"
                  disabled={off.isPending}
                  onClick={() =>
                    confirm('Stop billing part months? Changes not billed yet are left as they are: nobody is charged or credited for them.') &&
                    off.mutate(undefined)
                  }
                >
                  Turn off
                </Button>
              ) : (
                <Button size="sm" onClick={() => setOpen(true)}>See what it would do</Button>
              ))}
          </div>
        }
      />
      {off.error && <div className="px-5 pb-4"><ErrorNote error={off.error} /></div>}
      {open && <WouldHave onClose={() => setOpen(false)} />}
    </Card>
  );
}

function WouldHave({ onClose }: { onClose: () => void }) {
  const { data, error } = useQuery({
    queryKey: ['proration', 'preview'],
    queryFn: () => api<Preview>('/billing/proration/preview'),
    // Always as things stand now: this is what the decision is made on.
    gcTime: 0,
    staleTime: 0,
  });
  const on = useAction({
    request: () => put('/billing/proration', { on: true }),
    invalidate: [['proration']],
    success: 'Part months are billed for changes made from now',
    onDone: onClose,
  });
  const changed = data?.accounts.filter((a) => a.lines.length) ?? [];
  const same = (data?.accounts.length ?? 0) - changed.length;
  return (
    <Modal
      open
      onClose={onClose}
      wide
      title="Bill part months"
      description="Each account's next invoice as it stands, and as it would have been with every change since the last invoice billed by the day. Totals include tax."
      footer={
        <>
          <Button onClick={onClose}>Leave it off</Button>
          <Button needs="PUT /api/billing/proration" variant="primary" disabled={!data || on.isPending} onClick={() => on.mutate(undefined)}>
            {on.isPending ? 'Turning on…' : 'Turn on from now'}
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-sm">
        <ErrorNote error={error ?? on.error} />
        <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs leading-relaxed text-slate-600 dark:bg-neutral-800 dark:text-neutral-300">
          Turning it on counts changes made from that moment.
          {changed.length > 0 &&
            ' The ones below were made before, so they are not billed or credited: they show what it would have done.'}
        </p>
        {!data && !error && <LoadingBlock />}
        {data && !changed.length && (
          <p className="text-slate-600 dark:text-neutral-300">
            Nobody has been added or removed since the last invoices, so no account's next invoice would be different.
          </p>
        )}
        {changed.length > 0 && (
          <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
            {changed.map((a) => (
              <li key={a.tenant_id} className="py-3">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                  <span>
                    <span className="font-medium text-slate-900 dark:text-neutral-100">{a.name}</span>
                    <span className="block text-xs text-slate-500 dark:text-neutral-400">
                      {a.reseller_name} · next invoice {date(a.period_start)}
                    </span>
                  </span>
                  <span className="tnum text-right">
                    {money(a.without_cents)} → <span className="font-medium">{money(a.with_cents)}</span>
                    {a.carried_cents > 0 && (
                      <span className="block text-xs text-slate-500 dark:text-neutral-400">and {money(a.carried_cents)} credit for the one after</span>
                    )}
                  </span>
                </div>
                <ul className="mt-1.5 space-y-0.5 text-xs text-slate-500 dark:text-neutral-400">
                  {a.lines.map((l, n) => (
                    <li key={n} className="flex justify-between gap-3">
                      <span>{l.description}</span>
                      <span className="tnum shrink-0">{money(l.amount_cents)}</span>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
        {data && changed.length > 0 && same > 0 && (
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {same} other account{same === 1 ? '' : 's'}: no difference.
          </p>
        )}
        {data && data.skipped.length > 0 && (
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            Nothing to bill: {data.skipped.map((s) => s.name).join(', ')}.
          </p>
        )}
      </div>
    </Modal>
  );
}
