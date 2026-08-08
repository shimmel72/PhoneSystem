import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { del, post, useAction } from '../lib/hooks';
import { number } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal,
  PageHeader, cx,
} from '../components/ui';

type Deck = { id: number; name: string; owner_type: string; owner_id: number | null; rate_count: number; editable: boolean };
type Rate = {
  id: number;
  prefix: string;
  description: string;
  millicents_per_min: number;
  connect_fee_millicents: number;
  increment_sec: number;
};

/** Rates are stored in millicents/min so sub-cent pricing survives maths. */
const perMinute = (millicents: number) => `$${(millicents / 100000).toFixed(5).replace(/0+$/, '0')}`;

export function RateDecks() {
  const [selected, setSelected] = useState<Deck | null>(null);
  const [adding, setAdding] = useState(false);

  const { data: decks = [], isLoading } = useQuery({
    queryKey: ['rate-decks'],
    queryFn: () => api<Deck[]>('/platform/rate-decks'),
  });

  const deck = selected ?? decks[0] ?? null;

  const { data: rates = [], isLoading: ratesLoading } = useQuery({
    queryKey: ['rates', deck?.id],
    queryFn: () => api<Rate[]>(`/platform/rate-decks/${deck!.id}/rates`),
    enabled: !!deck,
  });

  const remove = useAction({
    request: (r: Rate) => del(`/platform/rate-decks/${deck!.id}/rates/${r.id}`),
    invalidate: [['rates', deck?.id], ['rate-decks']],
    success: 'Rate removed',
  });

  const rerate = useAction({
    request: () => post(`/platform/rate-decks/${deck!.id}/rerate`, {}),
    invalidate: [['cdrs'], ['cdr-summary'], ['dashboard']],
    success: (d: any) => `Re-priced ${number(d.rerated_calls)} calls across ${d.tenants} account(s)`,
  });

  return (
    <>
      <PageHeader
        title="Rate decks"
        subtitle="What a minute costs, by dialled prefix. Longest prefix wins."
        actions={
          deck?.editable && (
            <>
              <Button onClick={() => rerate.mutate(undefined)} disabled={rerate.isPending}>
                {rerate.isPending ? 'Re-rating...' : 'Re-rate existing calls'}
              </Button>
              <Button variant="primary" onClick={() => setAdding(true)}>
                Add rate
              </Button>
            </>
          )
        }
      />

      {isLoading ? (
        <LoadingBlock />
      ) : (
        <div className="grid gap-4 lg:grid-cols-[260px_1fr]">
          <div className="space-y-2">
            {decks.map((d) => (
              <button
                key={d.id}
                onClick={() => setSelected(d)}
                className={cx(
                  'w-full rounded-xl border p-3.5 text-left transition',
                  deck?.id === d.id
                    ? 'border-indigo-400 bg-indigo-50 dark:border-indigo-500 dark:bg-indigo-950/50'
                    : 'border-slate-200 bg-white hover:border-slate-300 dark:border-neutral-800 dark:bg-neutral-900',
                )}
              >
                <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">{d.name}</p>
                <div className="mt-1.5 flex items-center gap-2">
                  <Badge tone={d.owner_type === 'platform' ? 'neutral' : 'info'}>{d.owner_type}</Badge>
                  <span className="text-xs text-slate-500 dark:text-neutral-400">{d.rate_count} prefixes</span>
                </div>
              </button>
            ))}
          </div>

          <Card>
            <CardHeader
              title={deck?.name ?? 'No deck selected'}
              subtitle={
                deck?.editable
                  ? 'Edit prefixes and per-minute pricing'
                  : 'Read-only -- this deck belongs to the platform operator'
              }
            />
            {ratesLoading ? (
              <LoadingBlock />
            ) : (
              <DataTable
                rows={rates}
                rowKey={(r) => r.id}
                dense
                paginate="rate-deck-rates"
                empty="No rates in this deck"
                columns={[
                  { key: 'prefix', header: 'Prefix', render: (r) => <span className="tnum font-medium">{r.prefix}</span> },
                  { key: 'desc', header: 'Destination', render: (r) => r.description || '--' },
                  {
                    key: 'rate', header: 'Per minute', align: 'right',
                    render: (r) => <span className="tnum">{perMinute(r.millicents_per_min)}</span>,
                  },
                  {
                    key: 'connect', header: 'Connect fee', align: 'right',
                    render: (r) => <span className="tnum">{r.connect_fee_millicents ? perMinute(r.connect_fee_millicents) : '--'}</span>,
                  },
                  { key: 'inc', header: 'Increment', align: 'right', render: (r) => `${r.increment_sec}s` },
                  ...(deck?.editable
                    ? [
                        {
                          key: 'act', header: '', align: 'right' as const,
                          render: (r: Rate) => (
                            <Button size="sm" variant="ghost" onClick={() => remove.mutate(r)}>
                              Remove
                            </Button>
                          ),
                        },
                      ]
                    : []),
                ]}
              />
            )}
          </Card>
        </div>
      )}

      {adding && deck && <RateModal deckId={deck.id} onClose={() => setAdding(false)} />}
    </>
  );
}

function RateModal({ deckId, onClose }: { deckId: number; onClose: () => void }) {
  const [form, setForm] = useState({ prefix: '', description: '', dollars: '0.0085', increment_sec: 6 });

  const save = useAction({
    request: () =>
      post(`/platform/rate-decks/${deckId}/rates`, {
        prefix: form.prefix,
        description: form.description,
        millicents_per_min: Math.round(Number(form.dollars) * 100000),
        increment_sec: form.increment_sec,
      }),
    invalidate: [['rates', deckId], ['rate-decks']],
    success: 'Rate saved',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title="Add or update a rate"
      description="Adding a prefix that already exists updates it in place"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
            Save rate
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Dialled prefix" hint="e.g. 1 for US/Canada, 4420 for London">
            <Input value={form.prefix} onChange={(e) => setForm((f) => ({ ...f, prefix: e.target.value }))} />
          </Field>
          <Field label="Destination name">
            <Input value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} placeholder="United Kingdom" />
          </Field>
          <Field label="Price per minute ($)" hint="Sub-cent values are fine">
            <Input value={form.dollars} onChange={(e) => setForm((f) => ({ ...f, dollars: e.target.value }))} />
          </Field>
          <Field label="Billing increment (seconds)">
            <Input type="number" value={form.increment_sec} onChange={(e) => setForm((f) => ({ ...f, increment_sec: Number(e.target.value) }))} />
          </Field>
        </div>
      </div>
    </Modal>
  );
}
