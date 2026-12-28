import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { del, post, put, useAction } from '../lib/hooks';
import { date, dateTime, number } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal,
  PageHeader,
} from '../components/ui';

/**
 * Wholesale rates: one deck, for every account on the platform.
 *
 * This page used to manage a shelf of decks — one per reseller, displacing the
 * platform's — and every arrangement of them had the same failure underneath:
 * a deck is created empty, an empty deck matches no prefix, and a call priced
 * against no prefix costs zero. No error, no log line, and the first sign of
 * it is an invoice that has been wrong all month.
 *
 * There is one deck now. What separates two accounts is not the rate but the
 * tax on top of it — the state each is billed in, resolved onto the account
 * when its trunk is created. So this page shows the rates, and the tax panel
 * shows which states are actually in use behind them.
 */

type Deck = {
  id: number;
  name: string;
  currency: string;
  rate_count: number;
  editable: boolean;
  wholesale: boolean;
  active: 0 | 1;
  /** How many accounts it prices — every account, for the wholesale deck. */
  tenant_count: number;
};

type Rate = {
  id: number;
  prefix: string;
  description: string;
  millicents_per_min: number;
  connect_fee_millicents: number;
  increment_sec: number;
};

/** What each state's accounts are costed at on top of wholesale. */
type TaxUse = {
  state: string;
  name: string;
  tax_pct: number;
  accounts: number;
  known: boolean;
};

/** Rates are stored in millicents/min so sub-cent pricing survives maths. */
const perMinute = (millicents: number) => `$${(millicents / 100000).toFixed(5).replace(/0+$/, '0')}`;

export function RateDecks() {
  const [adding, setAdding] = useState(false);
  const [renaming, setRenaming] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: ['rate-decks'],
    queryFn: () => api<{ data: Deck; retired: Deck[]; priced_as_rung_from?: string }>('/platform/rate-decks', { envelope: true }),
  });
  const deck = data?.data ?? null;
  const retired = data?.retired ?? [];
  /** When calls began to be priced by the number that was rung. UTC, as call records are. */
  const rungFrom = data?.priced_as_rung_from ?? '';

  const { data: rates = [], isLoading: ratesLoading } = useQuery({
    queryKey: ['rates', deck?.id],
    queryFn: () => api<Rate[]>(`/platform/rate-decks/${deck!.id}/rates`),
    enabled: !!deck,
  });

  const { data: taxUse = [] } = useQuery({
    queryKey: ['call-tax'],
    queryFn: () => api<TaxUse[]>('/platform/call-tax'),
  });

  const remove = useAction({
    request: (r: Rate) => del(`/platform/rate-decks/${deck!.id}/rates/${r.id}`),
    invalidate: [['rates', deck?.id], ['rate-decks']],
    success: 'Rate removed',
  });

  const rerate = useAction({
    request: () => post(`/platform/rate-decks/${deck!.id}/rerate`, {}),
    invalidate: [['cdrs'], ['cdr-summary'], ['dashboard'], ['call-tax']],
    success: (d: any) => `Re-priced ${number(d.rerated_calls)} calls across ${d.tenants} account(s)`,
  });

  return (
    <>
      <PageHeader
        title="Wholesale rates"
        subtitle="What a minute costs, by dialled prefix. Longest prefix wins, and every account is priced from this one deck."
        actions={
          deck?.editable && (
            <>
              <Button needs="POST /api/platform/rate-decks/:id/rerate" onClick={() => rerate.mutate(undefined)} disabled={rerate.isPending}>
                {rerate.isPending ? 'Re-rating…' : 'Re-rate existing calls'}
              </Button>
              <Button needs="POST /api/platform/rate-decks/:id/rates" variant="primary" onClick={() => setAdding(true)}>
                Add rate
              </Button>
            </>
          )
        }
      />

      {isLoading || !deck ? (
        <LoadingBlock />
      ) : (
        <div className="space-y-4">
          {/* An empty deck is the one state that has to be impossible to miss:
              it is not broken, nothing errors, and every call on the platform
              is being recorded at $0.00 until somebody adds a prefix. */}
          {deck.rate_count === 0 && (
            <Card>
              <div className="p-8 text-center">
                <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">
                  No rates yet — every call is costing $0.00
                </p>
                <p className="mx-auto mt-2 max-w-lg text-sm text-slate-500 dark:text-neutral-400">
                  A rate is the price of a minute for one dialled prefix. With none, nothing matches,
                  and every call is recorded at zero — call history and margin reporting will show
                  nothing spent. Start with <span className="tnum">1</span> for US &amp; Canada.
                </p>
                {deck.editable && (
                  <Button needs="POST /api/platform/rate-decks/:id/rates" variant="primary" className="mt-4" onClick={() => setAdding(true)}>
                    Add the first rate
                  </Button>
                )}
              </div>
            </Card>
          )}

          <Card>
            <CardHeader
              title={deck.name}
              subtitle={
                deck.editable
                  ? `Priced in ${deck.currency} — every account on the platform (${deck.tenant_count}) is costed from this deck, plus the tax for the state it is billed in`
                  : 'Read-only — the wholesale rates are set by the platform operator'
              }
              action={
                deck.editable && (
                  <Button needs="PUT /api/platform/rate-decks/:id" size="sm" variant="ghost" onClick={() => setRenaming(true)}>
                    Rename
                  </Button>
                )
              }
            />
            <ErrorNote error={remove.error || rerate.error} />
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
                  { key: 'desc', header: 'Destination', render: (r) => r.description || '—' },
                  {
                    key: 'rate', header: 'Per minute', align: 'right',
                    render: (r) => <span className="tnum">{perMinute(r.millicents_per_min)}</span>,
                  },
                  {
                    key: 'connect', header: 'Connect fee', align: 'right',
                    render: (r) => <span className="tnum">{r.connect_fee_millicents ? perMinute(r.connect_fee_millicents) : '—'}</span>,
                  },
                  { key: 'inc', header: 'Increment', align: 'right', render: (r) => `${r.increment_sec}s` },
                  ...(deck.editable
                    ? [
                        {
                          key: 'act', header: '', align: 'right' as const,
                          render: (r: Rate) => (
                            <Button needs="DELETE /api/platform/rate-decks/:id/rates/:rateId" size="sm" variant="ghost" onClick={() => remove.mutate(r)}>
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

          {rungFrom && (
            <Card>
              <CardHeader
                title="How a dialled number is looked up"
                subtitle={`Changed on ${date(rungFrom)}, for calls that started at ${dateTime(rungFrom)} or later`}
              />
              <div className="space-y-2 px-4 py-3 text-sm text-slate-600 dark:text-neutral-300">
                <p>
                  <strong>From then on</strong>, a call is priced by the number it rang, however it was
                  dialled. 614 555 0123 is Ohio and is priced under <span className="tnum">1</span>, and
                  011 44 20 7123 4567 is London and is priced under <span className="tnum">44</span>.
                </p>
                <p>
                  <strong>Before then</strong>, the digits were looked up as they were typed, so ten
                  digits could be priced as another country and 011 cost $0. Those calls keep the price
                  they have. “Re-rate existing calls” uses today’s rates and tax on them, and still looks
                  them up as they were typed.
                </p>
              </div>
            </Card>
          )}

          <Card>
            <CardHeader
              title="Tax on top, by state"
              subtitle="Resolved onto each account when its trunk is created, and applied to every call it places"
            />
            <DataTable
              rows={taxUse}
              rowKey={(t) => t.state || 'none'}
              dense
              empty="No accounts yet"
              columns={[
                {
                  key: 'state', header: 'State',
                  render: (t) =>
                    t.state ? (
                      <span className="tnum font-medium">{t.state}</span>
                    ) : (
                      <span className="text-slate-500 dark:text-neutral-400">Not set</span>
                    ),
                },
                { key: 'name', header: '', render: (t) => t.name || '—' },
                {
                  key: 'pct', header: 'On wholesale', align: 'right',
                  render: (t) => <span className="tnum">{t.tax_pct.toFixed(2)}%</span>,
                },
                {
                  key: 'accounts', header: 'Accounts', align: 'right',
                  render: (t) => <span className="tnum">{t.accounts}</span>,
                },
                {
                  key: 'status', header: '', align: 'right',
                  render: (t) =>
                    t.known ? (
                      <Badge tone="good">rated</Badge>
                    ) : (
                      // Costed at bare wholesale. Understated rather than
                      // wrong, and invisible without saying so here.
                      <Badge tone="warning">no rate</Badge>
                    ),
                },
              ]}
            />
            <p className="border-t border-slate-200 px-4 py-3 text-xs text-slate-500 dark:border-neutral-800 dark:text-neutral-400">
              An account with no billing state is costed at bare wholesale with no tax on it. Set the
              state on the account and its rate is resolved on save; use “Re-rate existing calls” if
              calls already costed should be recosted too.
            </p>
          </Card>

          {/* Decks from before this was collapsed. Kept — the rates in them are
              somebody's work — but they price nobody, and a retired deck
              sitting unlabelled beside the live one is exactly the confusion
              this page was rebuilt to end. */}
          {retired.length > 0 && (
            <Card>
              <CardHeader
                title="Retired decks"
                subtitle="From before one wholesale deck priced every account. Kept as they are; nothing is priced against them."
              />
              <DataTable
                rows={retired}
                rowKey={(d) => d.id}
                dense
                empty=""
                columns={[
                  { key: 'name', header: 'Deck', render: (d) => d.name },
                  { key: 'rates', header: 'Prefixes', align: 'right', render: (d) => <span className="tnum">{d.rate_count}</span> },
                  { key: 'status', header: '', align: 'right', render: () => <Badge tone="neutral">prices nobody</Badge> },
                ]}
              />
            </Card>
          )}
        </div>
      )}

      {adding && deck && <RateModal deckId={deck.id} onClose={() => setAdding(false)} />}
      {renaming && deck && <RenameModal deck={deck} onClose={() => setRenaming(false)} />}
    </>
  );
}

function RenameModal({ deck, onClose }: { deck: Deck; onClose: () => void }) {
  const [name, setName] = useState(deck.name);

  const save = useAction({
    request: () => put(`/platform/rate-decks/${deck.id}`, { name }),
    invalidate: [['rate-decks']],
    success: 'Renamed',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={`Rename ${deck.name}`}
      description="Only the name changes — the prefixes and what they cost stay as they are"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending || !name.trim()} onClick={() => save.mutate(undefined)}>
            {save.isPending ? 'Saving…' : 'Rename'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <Field label="Name" hint="What these rates are, e.g. “Wholesale US/CA 2027”">
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
      </div>
    </Modal>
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
