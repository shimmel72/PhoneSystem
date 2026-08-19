import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { del, post, put, useAction } from '../lib/hooks';
import { number } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal,
  PageHeader, Select, cx,
} from '../components/ui';

type Deck = {
  id: number;
  name: string;
  owner_type: string;
  owner_id: number | null;
  owner_name: string;
  currency: string;
  rate_count: number;
  editable: boolean;
  /** Whether this is the deck its owner's calls are actually priced against. */
  active: 0 | 1;
  /** How many accounts it prices. A deck in effect for nobody is worth seeing. */
  tenant_count: number;
};

type Reseller = { id: number; name: string };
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
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [newDeck, setNewDeck] = useState(false);
  const [renaming, setRenaming] = useState<Deck | null>(null);

  const { data: decks = [], isLoading } = useQuery({
    queryKey: ['rate-decks'],
    queryFn: () => api<Deck[]>('/platform/rate-decks'),
  });

  // Looked up by id rather than held as an object, so the panel re-renders
  // with the deck's new name and rate count after an edit instead of showing
  // the copy it was selected from.
  const deck = decks.find((d) => d.id === selectedId) ?? decks[0] ?? null;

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

  const activate = useAction({
    request: () => post(`/platform/rate-decks/${deck!.id}/activate`, {}),
    invalidate: [['rate-decks']],
    success: (d: any) =>
      d.accounts
        ? `${deck!.name} now prices ${d.accounts} account(s)`
        : `${deck!.name} is in effect — no accounts are priced by it yet`,
  });

  const removeDeck = useAction({
    request: () => del(`/platform/rate-decks/${deck!.id}`),
    invalidate: [['rate-decks']],
    success: (d: any) =>
      d.repriced_accounts
        ? `Deleted ${d.deleted} — ${d.repriced_accounts} account(s) moved onto the next deck`
        : `Deleted ${d.deleted}`,
    onDone: () => setSelectedId(null),
  });

  return (
    <>
      <PageHeader
        title="Rate decks"
        subtitle="What a minute costs, by dialled prefix. Longest prefix wins."
        actions={
          <>
            {deck?.editable && (
              <>
                <Button onClick={() => rerate.mutate(undefined)} disabled={rerate.isPending}>
                  {rerate.isPending ? 'Re-rating...' : 'Re-rate existing calls'}
                </Button>
                <Button onClick={() => setAdding(true)}>Add rate</Button>
              </>
            )}
            <Button variant="primary" onClick={() => setNewDeck(true)}>
              New deck
            </Button>
          </>
        }
      />

      {isLoading ? (
        <LoadingBlock />
      ) : (
        decks.length === 0 ? (
          /* A platform with no decks at all. Worth its own screen rather than
             an empty column beside "No deck selected": nothing here is broken,
             something has simply never been set up -- and until it is, every
             call is recorded at $0.00 with no error anywhere. */
          <Card>
            <div className="p-10 text-center">
              <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">
                No rate decks yet
              </p>
              <p className="mx-auto mt-2 max-w-md text-sm text-slate-500 dark:text-neutral-400">
                A deck holds the price of a minute for each dialled prefix. Until one is in effect,
                every call is recorded at $0.00 — call history and invoices will show nothing owed.
              </p>
              <Button variant="primary" className="mt-4" onClick={() => setNewDeck(true)}>
                Create the first deck
              </Button>
            </div>
          </Card>
        ) : (
        <div className="grid gap-4 lg:grid-cols-[260px_1fr]">
          <div className="space-y-2">
            {decks.map((d) => (
              <button
                key={d.id}
                onClick={() => setSelectedId(d.id)}
                className={cx(
                  'w-full rounded-xl border p-3.5 text-left transition',
                  deck?.id === d.id
                    ? 'border-indigo-400 bg-indigo-50 dark:border-indigo-500 dark:bg-indigo-950/50'
                    : 'border-slate-200 bg-white hover:border-slate-300 dark:border-neutral-800 dark:bg-neutral-900',
                )}
              >
                <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">{d.name}</p>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">{d.owner_name}</p>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  {/* Which deck actually prices calls is the question this
                      page could not answer before decks could be added, and
                      the one that decides what customers are charged. */}
                  {d.active ? (
                    <Badge tone="good">in effect</Badge>
                  ) : (
                    <Badge tone="neutral">draft</Badge>
                  )}
                  <span className="text-xs text-slate-500 dark:text-neutral-400">
                    {d.rate_count} prefixes
                  </span>
                  {/* `!!` because active is 0 or 1, not a boolean: `0 && …`
                      evaluates to 0, and React renders that as a stray digit
                      rather than as nothing. */}
                  {!!d.active && (
                    <span
                      className="text-xs text-slate-500 dark:text-neutral-400"
                      title="Accounts whose calls this deck prices"
                    >
                      · {d.tenant_count} account{d.tenant_count === 1 ? '' : 's'}
                    </span>
                  )}
                </div>
              </button>
            ))}
          </div>

          <Card>
            <CardHeader
              title={deck?.name ?? 'No deck selected'}
              subtitle={
                !deck
                  ? undefined
                  : !deck.editable
                    ? 'Read-only — this deck belongs to the platform operator'
                    : deck.active
                      ? `In effect for ${deck.owner_name} — pricing ${deck.tenant_count} account${deck.tenant_count === 1 ? '' : 's'}`
                      : `A draft for ${deck.owner_name}. Nothing is priced against it until you put it in effect.`
              }
              action={
                deck?.editable && (
                  <div className="flex gap-1">
                    {!deck.active && (
                      <Button
                        size="sm"
                        disabled={activate.isPending || !deck.rate_count}
                        title={
                          deck.rate_count
                            ? undefined
                            : 'A deck with no prefixes would price every call at zero'
                        }
                        onClick={() =>
                          confirm(
                            `Price ${deck.owner_name}'s calls against "${deck.name}" from now on?\n\n` +
                              'Calls already made keep the price they were rated at — use "Re-rate ' +
                              'existing calls" if you want history repriced too.',
                          ) && activate.mutate(undefined)
                        }
                      >
                        {activate.isPending ? 'Applying...' : 'Put in effect'}
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => setRenaming(deck)}>
                      Rename
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={removeDeck.isPending}
                      onClick={() =>
                        confirm(
                          `Delete "${deck.name}" and its ${deck.rate_count} prefixes?` +
                            (deck.tenant_count
                              ? `\n\n${deck.tenant_count} account(s) are priced against it. They will fall back ` +
                                'to the next deck that applies to them, which will change what they are charged.'
                              : ''),
                        ) && removeDeck.mutate(undefined)
                      }
                    >
                      Delete deck
                    </Button>
                  </div>
                )
              }
            />
            <ErrorNote error={activate.error || removeDeck.error} />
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
        )
      )}

      {adding && deck && <RateModal deckId={deck.id} onClose={() => setAdding(false)} />}
      {newDeck && <DeckModal onClose={() => setNewDeck(false)} onCreated={setSelectedId} />}
      {renaming && <DeckModal deck={renaming} onClose={() => setRenaming(null)} />}
    </>
  );
}

/**
 * Making a deck, or renaming one.
 *
 * A new deck is created as a draft — never in effect — because it is created
 * empty, and an empty deck matches no prefix and prices every call at zero.
 * The one exception the API makes is an owner who has no deck at all, which
 * the note below states rather than leaving somebody to discover.
 */
function DeckModal({
  deck,
  onClose,
  onCreated,
}: {
  deck?: Deck;
  onClose: () => void;
  onCreated?: (id: number) => void;
}) {
  const editing = !!deck;
  const [form, setForm] = useState({
    name: deck?.name ?? '',
    owner_type: deck?.owner_type ?? 'platform',
    owner_id: deck?.owner_id ? String(deck.owner_id) : '',
  });

  // Only needed to aim a new deck at somebody, so it is not fetched when
  // renaming — where the owner cannot be changed anyway.
  const { data: resellers = [] } = useQuery({
    queryKey: ['resellers-brief'],
    queryFn: () => api<Reseller[]>('/resellers'),
    enabled: !editing,
  });

  const save = useAction({
    request: () =>
      editing
        ? put(`/platform/rate-decks/${deck!.id}`, { name: form.name })
        : post('/platform/rate-decks', {
            name: form.name,
            owner_type: form.owner_type,
            owner_id: form.owner_type === 'reseller' ? Number(form.owner_id) : null,
          }),
    invalidate: [['rate-decks']],
    success: editing ? 'Deck renamed' : 'Deck created',
    onDone: (d: any) => {
      if (!editing && d?.id) onCreated?.(d.id);
      onClose();
    },
  });

  const ready = form.name.trim() && (editing || form.owner_type === 'platform' || form.owner_id);

  return (
    <Modal
      open
      onClose={onClose}
      title={editing ? `Rename ${deck!.name}` : 'New rate deck'}
      description={
        editing
          ? 'Only the name changes — the prefixes and what they cost stay as they are'
          : 'A deck holds the per-minute price of each dialled prefix'
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending || !ready} onClick={() => save.mutate(undefined)}>
            {save.isPending ? 'Saving...' : editing ? 'Rename' : 'Create deck'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <Field label="Name" hint="What this deck is for, e.g. “Wholesale US/CA 2027”">
          <Input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
        </Field>

        {!editing && (
          <>
            <Field
              label="Belongs to"
              hint="A reseller's deck prices their customers' calls. The platform deck is what everyone else falls back to."
            >
              <Select
                value={form.owner_type}
                onChange={(e) => setForm((f) => ({ ...f, owner_type: e.target.value }))}
              >
                <option value="platform">Platform (wholesale)</option>
                <option value="reseller">A reseller</option>
              </Select>
            </Field>

            {form.owner_type === 'reseller' && (
              <Field label="Reseller">
                <Select
                  value={form.owner_id}
                  onChange={(e) => setForm((f) => ({ ...f, owner_id: e.target.value }))}
                >
                  <option value="">Choose a reseller...</option>
                  {resellers.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </Select>
              </Field>
            )}

            <p className="rounded-lg border border-slate-200 px-3 py-2.5 text-xs text-slate-600 dark:border-neutral-800 dark:text-neutral-400">
              A new deck starts empty, so it is created as a draft and prices nothing. Add the prefixes,
              then put it in effect. The exception is an owner who has no deck at all — there is nothing
              to displace, so it takes effect straight away.
            </p>
          </>
        )}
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
