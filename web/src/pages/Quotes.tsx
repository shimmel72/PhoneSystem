import { useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, apiPage, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { del, fieldErrors, patch, post, useAction, usePaging } from '../lib/hooks';
import { dateTime, money, number } from '../lib/format';
import { StatTile } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, Column, DataTable, EmptyState, ErrorNote, Field, Input,
  LoadingBlock, Modal, PageHeader, Select, cx, useToast,
} from '../components/ui';
import { TaxPlaceFields, taxLineLabel, type TaxLine } from '../components/tax-surcharges';

/**
 * Quoting: what a deal would cost, and what it would earn, before it exists.
 *
 * A selling tool, so it belongs to the two roles that sell. The screen is
 * built around the one question a seller actually has — "can I do this
 * price?" — which is why margin sits next to the total rather than on a
 * separate tab, and why the customer-facing version is a deliberate,
 * separate click.
 */

type Tax = {
  state: string;
  state_name?: string;
  known: boolean;
  tax_pct: number;
  tax_cents: number;
  e911_cents_per_line: number;
  e911_cents: number;
  total_cents: number;
  /** Each tax and surcharge as its own line; an itemised state has several. */
  lines?: TaxLine[];
  itemised?: boolean;
  warnings?: string[];
};

type Totals = {
  monthly_list_cents: number;
  discount_cents: number;
  monthly_cents: number;
  onetime_cents: number;
  credit_cents: number;
  seats: number;
  tax: Tax;
  monthly_with_tax_cents: number;
  wholesale_monthly_cents?: number;
};

type Item = {
  id?: number;
  kind: 'seat' | 'number' | 'onetime' | 'credit';
  plan_id: number | null;
  description: string;
  quantity: number;
  unit_cents: number;
  wholesale_unit_cents: number;
  recurring: number;
};

type Quote = {
  id: number;
  reference: string;
  reseller_id: number;
  reseller_name: string;
  brand_name: string;
  prospect_name: string;
  prospect_contact: string;
  prospect_email: string;
  status: 'draft' | 'sent' | 'accepted' | 'declined' | 'expired';
  stored_status: string;
  valid_until: string | null;
  term_months: number;
  discount_pct: number;
  billing_state: string;
  billing_county?: string;
  billing_city?: string;
  notes: string;
  created_by: string;
  created_at: string;
  // Separate from `status` on purpose: "somebody sent it" and "a mail server
  // took it from us" are different claims, and only the second is ours.
  delivery_status: '' | 'pending' | 'sent' | 'filed' | 'skipped' | 'failed';
  delivery_error: string;
  delivery_attempts: number;
  emailed_at: string | null;
  emailed_to: string;
  accept_url: string | null;
  has_link: boolean;
  decided_by_name: string;
  decided_ip: string;
  decided_at: string | null;
  /** The 911 notice, and the terms once published, as acknowledged on the link. */
  acknowledgements?: { document: string; version: string; accepted_at: string }[];
  converted_tenant_id: number | null;
  converted_tenant_name: string | null;
  lines?: number;
  items: Item[];
  totals: Totals;
  earnings_cents?: number;
  gaps: string[];
  margin: {
    agreement: { id: number | null; name: string; model: string; rate: number };
    earnings_cents: number;
    wholesale_cents: number;
    gross_cents: number;
    models: { id: number; name: string; model: string; rate: number; earnings_cents: number; platform_cents: number }[];
  };
};

type Options = {
  plans: { id: number; reseller_id: number | null; name: string; monthly_price_cents: number; wholesale_price_cents: number }[];
  resellers: { id: number; name: string; brand_name: string }[];
  tenants: { id: number; name: string; reseller_id: number }[];
  states: { state: string; name: string; tax_pct: number; e911_cents: number; itemised?: boolean }[];
  default_number_cents: number;
};

const STATUS_TONE: Record<string, any> = {
  draft: 'neutral',
  sent: 'info',
  accepted: 'good',
  declined: 'neutral',
  expired: 'warning',
};

/** How each earning model reads, so a margin figure explains itself. */
const MODEL_LABEL: Record<string, (rate: number) => string> = {
  coop: () => 'customer price − your buy price',
  markup: () => 'retail − wholesale',
  discount: (r) => `${r}% of retail`,
  fixed_margin: (r) => `${money(r)} per seat`,
  revshare: (r) => `${r}% of what is collected`,
};

export function Quotes() {
  const { isPlatform: isSuper } = useAuth();
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);

  const query = { ...(status ? { status } : {}), ...(search ? { q: search } : {}) };
  const paging = usePaging('quotes', query);
  const key = ['quotes', query, paging.offset, paging.limit];
  const { data, isLoading } = useQuery({
    queryKey: key,
    queryFn: () => apiPage<Quote>(`/quotes${qs({ ...query, limit: paging.limit, offset: paging.offset } as any)}`),
  });
  const { data: options } = useQuery({
    queryKey: ['quote-options'],
    queryFn: () => api<Options>('/quotes/options'),
  });

  // Arriving from a reseller: theirs only. A page reached from
  // "Northwind — quotes" that listed every quote on the platform would not
  // have answered the question that was asked.
  const [urlParams] = useSearchParams();
  const resellerFilter = urlParams.get('reseller') ? Number(urlParams.get('reseller')) : null;
  const rows = (data?.data ?? []).filter(
    (q: any) => resellerFilter === null || q.reseller_id === resellerFilter,
  );
  const summary = data as any;

  const columns: Column<Quote>[] = [
    {
      key: 'ref',
      header: 'Quote',
      render: (q) => (
        <div>
          <p className="tnum font-medium text-slate-900 dark:text-neutral-100">{q.reference}</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">{dateTime(q.created_at)}</p>
        </div>
      ),
    },
    {
      key: 'who',
      header: 'Prospect',
      render: (q) => (
        <div>
          <p className="text-slate-800 dark:text-neutral-200">{q.prospect_name}</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {isSuper ? q.reseller_name : q.prospect_contact || q.prospect_email}
          </p>
        </div>
      ),
    },
    {
      key: 'size',
      header: 'Seats',
      align: 'right',
      render: (q) => <span className="tnum">{q.totals.seats || '—'}</span>,
    },
    {
      key: 'monthly',
      header: 'Monthly',
      align: 'right',
      render: (q) => (
        <div className="tnum">
          <p className="font-medium text-slate-900 dark:text-neutral-100">{money(q.totals.monthly_cents)}</p>
          {q.totals.onetime_cents > 0 && (
            <p className="text-xs text-slate-500 dark:text-neutral-400">+{money(q.totals.onetime_cents)} once</p>
          )}
        </div>
      ),
    },
    {
      key: 'earns',
      header: 'You earn',
      align: 'right',
      render: (q) => (
        <span className="tnum text-emerald-700 dark:text-emerald-400">{money(q.earnings_cents ?? 0)}</span>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (q) => (
        <div>
          <Badge tone={STATUS_TONE[q.status]}>{q.status}</Badge>
          {q.converted_tenant_name && (
            <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">→ {q.converted_tenant_name}</p>
          )}
          {/* An offer with a date on it is a date somebody has to act before. */}
          {q.status === 'sent' && q.valid_until && (
            <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">until {q.valid_until}</p>
          )}
          {['failed', 'pending', 'skipped'].includes(q.delivery_status) && (
            <p className="mt-0.5 text-xs text-amber-600 dark:text-amber-400" title={q.delivery_error}>
              not emailed
            </p>
          )}
        </div>
      ),
    },
    {
      key: 'act',
      header: '',
      align: 'right',
      render: (q) => (
        <Button size="sm" onClick={() => setOpen(q.id)}>
          Open
        </Button>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Quotes"
        subtitle="Price a deal, see what it earns, and turn a won one into an account"
        actions={
          <Button needs="POST /api/quotes" variant="primary" onClick={() => setCreating(true)}>
            New quote
          </Button>
        }
      />

      <div className="mb-6 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <StatTile label="Open pipeline" value={money(summary?.pipeline_cents ?? 0)} sub="Monthly, drafts and sent" />
        <StatTile label="Won" value={money(summary?.won_cents ?? 0)} sub="Monthly, accepted" />
        <StatTile label="Quotes" value={number(summary?.total ?? 0)} sub="In this view" />
        <StatTile
          label="Awaiting an answer"
          value={number(rows.filter((q) => q.status === 'sent').length)}
          sub={
            rows.some((q) => q.status === 'expired')
              ? `${rows.filter((q) => q.status === 'expired').length} lapsed with no answer`
              : 'None lapsed'
          }
          tone={rows.some((q) => q.status === 'expired') ? 'warning' : undefined}
        />
      </div>

      <Card>
        <CardHeader
          title="Deals"
          subtitle={isSuper ? 'Every reseller, and the house account' : 'Your book'}
          action={
            <div className="flex gap-2">
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search prospect or reference"
                className="w-56"
              />
              <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status" className="w-40">
                <option value="">Any status</option>
                {['draft', 'sent', 'accepted', 'declined', 'expired'].map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </Select>
            </div>
          }
        />
        {isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable
            columns={columns}
            rows={rows}
            rowKey={(q) => q.id}
            onRowClick={(q) => setOpen(q.id)}
            empty="No quotes yet — price the first deal"
            paginate={{ ...paging, total: data?.total ?? 0 }}
          />
        )}
      </Card>

      {creating && options && (
        <QuoteEditor options={options} invalidate={key} onClose={() => setCreating(false)} />
      )}
      {open !== null && (
        <QuoteDetail id={open} options={options} invalidate={key} onClose={() => setOpen(null)} />
      )}
    </>
  );
}

// ------------------------------------------------------------------ detail ---

function QuoteDetail({
  id, options, invalidate, onClose,
}: { id: number; options?: Options; invalidate: any[]; onClose: () => void }) {
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [showProposal, setShowProposal] = useState(false);

  const { data: quote, isLoading } = useQuery({
    queryKey: ['quote', id],
    queryFn: () => api<Quote>(`/quotes/${id}`),
  });

  const move = useAction({
    request: (status: string) => post(`/quotes/${id}/status`, { status }),
    invalidate: [invalidate, ['quote', id]],
    success: (_d: any, status: string) => `Marked ${status}`,
  });
  const email = useAction({
    request: () => post(`/quotes/${id}/email`),
    invalidate: [invalidate, ['quote', id]],
    // A queued retry is not a send, and a green toast saying otherwise is the
    // failure this whole column exists to prevent. A permanent refusal comes
    // back as an error and is toasted by useAction itself.
    onDone: (d: any) => {
      const went = d.delivery_status === 'sent' || d.delivery_status === 'filed';
      toast(
        went ? `Emailed to ${d.emailed_to}` : d.delivery_error || 'Not sent yet — it will be retried',
        went ? 'good' : 'warning',
      );
    },
  });
  const convert = useAction({
    // envelope: what happened to the account's carrier trunk sits beside the
    // quote, and an account without a working one cannot call out.
    request: () => api<any>(`/quotes/${id}/convert`, { method: 'POST', body: {}, envelope: true }),
    invalidate: [invalidate, ['quote', id], ['tenants'], ['trunks']],
    success: (d: any) =>
      d.trunk?.warning
        ? `${d.data.converted_tenant_name} is open. ${d.trunk.warning}`
        : `${d.data.converted_tenant_name} is open — add people and numbers next`,
  });
  const link = useAction({
    request: (rotate: boolean) => post(`/quotes/${id}/link`, { rotate }),
    invalidate: [invalidate, ['quote', id]],
    onDone: (d: any, rotate: boolean) => {
      navigator.clipboard?.writeText(d.accept_url).catch(() => {});
      toast(rotate ? 'New link copied — the old one no longer works' : 'Link copied', 'good');
    },
  });
  const remove = useAction({
    request: () => del(`/quotes/${id}`),
    invalidate: [invalidate],
    success: 'Quote deleted',
    onDone: onClose,
  });

  if (isLoading || !quote) {
    return (
      <Modal open onClose={onClose} title="Quote" wide>
        <LoadingBlock />
      </Modal>
    );
  }

  if (editing && options) {
    return (
      <QuoteEditor
        quote={quote}
        options={options}
        invalidate={invalidate}
        onClose={() => setEditing(false)}
      />
    );
  }
  if (showProposal) return <Proposal id={id} onClose={() => setShowProposal(false)} />;

  const settled = quote.status === 'accepted' || quote.status === 'declined';
  const t = quote.totals;

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={`${quote.reference} — ${quote.prospect_name}`}
      description={`${quote.reseller_name} · ${quote.term_months} month term${quote.valid_until ? ` · valid to ${quote.valid_until}` : ''}`}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex gap-2">
            {!settled && (
              <Button needs="PATCH /api/quotes/:id" onClick={() => setEditing(true)} disabled={!options}>
                Edit
              </Button>
            )}
            <Button onClick={() => setShowProposal(true)}>Customer version</Button>
            {/* The prospect's own link. Minted on demand rather than at
                create time, so a quote nobody sends never has one. */}
            {!settled && (
              <Button needs="POST /api/quotes/:id/link" disabled={link.isPending} onClick={() => link.mutate(quote.has_link)}>
                {link.isPending ? 'Copying…' : quote.has_link ? 'Copy a new link' : 'Copy the link'}
              </Button>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            {quote.status === 'draft' && (
              <>
                {/* Two ways to send, and they claim different things. This
                    one hands it to a mail server; the other records that
                    somebody sent it themselves. */}
                <Button needs="POST /api/quotes/:id/status"
                  disabled={move.isPending || quote.gaps.length > 0}
                  title={quote.gaps.length ? `Not ready: ${quote.gaps.join(', ')}` : undefined}
                  onClick={() => move.mutate('sent')}
                >
                  I sent it myself
                </Button>
                <Button needs="POST /api/quotes/:id/email"
                  variant="primary"
                  disabled={email.isPending || quote.gaps.length > 0}
                  title={quote.gaps.length ? `Not ready: ${quote.gaps.join(', ')}` : undefined}
                  onClick={() => email.mutate(undefined)}
                >
                  {email.isPending ? 'Sending…' : 'Email it'}
                </Button>
              </>
            )}
            {/* Nothing went out, and it could. */}
            {quote.status !== 'draft' && ['failed', 'skipped', 'pending'].includes(quote.delivery_status) && (
              <Button needs="POST /api/quotes/:id/email" disabled={email.isPending} onClick={() => email.mutate(undefined)}>
                {email.isPending ? 'Sending…' : 'Try emailing again'}
              </Button>
            )}
            {(quote.status === 'sent' || quote.status === 'expired') && (
              <>
                <Button needs="POST /api/quotes/:id/status" disabled={move.isPending} onClick={() => move.mutate('declined')}>
                  Declined
                </Button>
                <Button needs="POST /api/quotes/:id/status" variant="primary" disabled={move.isPending} onClick={() => move.mutate('accepted')}>
                  Accepted
                </Button>
              </>
            )}
            {quote.status === 'accepted' && !quote.converted_tenant_id && (
              <Button needs="POST /api/quotes/:id/convert" variant="primary" disabled={convert.isPending} onClick={() => convert.mutate(undefined)}>
                {convert.isPending ? 'Opening…' : 'Open the account'}
              </Button>
            )}
            {!quote.converted_tenant_id && (
              <Button needs="DELETE /api/quotes/:id"
                variant="ghost"
                onClick={() => confirm(`Delete ${quote.reference}?`) && remove.mutate(undefined)}
              >
                Delete
              </Button>
            )}
          </div>
        </div>
      }
    >
      {/* What is missing before this can go anywhere. Same idea as the
          resources screen: a record that exists is not one that is ready. */}
      {quote.gaps.length > 0 && <Note tone="warning">Not ready to send — {quote.gaps.join(', ')}</Note>}
      {quote.status === 'expired' && (
        <Note tone="warning">
          This offer lapsed on {quote.valid_until}. Accepting it means honouring a price that has expired —
          extend the date first if that is not what you meant.
        </Note>
      )}
      <DeliveryNote quote={quote} />
      <LinkNote quote={quote} />
      {quote.decided_by_name && (
        <Note tone="good">
          {quote.status === 'accepted' ? 'Accepted' : 'Declined'} by <strong>{quote.decided_by_name}</strong>
          {quote.decided_ip ? ` from ${quote.decided_ip}` : ''} on {dateTime(quote.decided_at ?? '')}.
          {quote.status === 'accepted' &&
            (quote.acknowledgements?.length
              ? ` They acknowledged ${quote.acknowledgements
                  .map((a) => `${a.document === '911-notice' ? 'the 911 notice' : 'the service terms'} (version ${a.version})`)
                  .join(' and ')}, which carries to the account the quote opens.`
              : ' No 911 notice was acknowledged with it, so the account’s administrator is asked to accept it when they first sign in.')}
        </Note>
      )}
      {quote.converted_tenant_name && (
        <Note tone="good">
          Opened <strong>{quote.converted_tenant_name}</strong>. People and numbers are added on the account
          itself — a quote says how many, never which.
        </Note>
      )}

      <div className="grid gap-5 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <DataTable
            rows={quote.items}
            rowKey={(i, n) => i.id ?? n}
            dense
            empty="Nothing on this quote yet"
            columns={[
              { key: 'what', header: 'Line', render: (i: Item) => i.description },
              { key: 'qty', header: 'Qty', align: 'right', render: (i: Item) => <span className="tnum">{i.quantity}</span> },
              {
                key: 'unit', header: 'Unit', align: 'right',
                render: (i: Item) => (
                  <span className="tnum">
                    {money(i.unit_cents)}
                    {i.recurring ? <span className="text-xs text-slate-400">/mo</span> : null}
                  </span>
                ),
              },
              {
                key: 'amt', header: 'Amount', align: 'right',
                render: (i: Item) => (
                  <span className="tnum font-medium">{money(i.quantity * i.unit_cents)}</span>
                ),
              },
            ]}
          />

          <dl className="mt-4 space-y-1.5 border-t border-slate-200 pt-4 text-sm dark:border-neutral-800">
            {t.discount_cents > 0 && (
              <>
                <Row label="Monthly at list" value={money(t.monthly_list_cents)} />
                <Row label={`Discount (${quote.discount_pct}%)`} value={`− ${money(t.discount_cents)}`} />
              </>
            )}
            <Row label="Monthly" value={money(t.monthly_cents)} strong />
            <TaxRows tax={t.tax} seats={t.seats} />
            {t.tax.known && (
              <Row label="Monthly with tax" value={money(t.monthly_with_tax_cents)} strong />
            )}
            {/* Kept apart the whole way through: one number that mixed these
                would turn an install fee into a subscription. */}
            <Row label="One-time" value={money(t.onetime_cents)} strong />
            <Row
              label={`Over ${quote.term_months} months`}
              value={money(t.monthly_with_tax_cents * quote.term_months + t.onetime_cents)}
            />
          </dl>

          {quote.notes && (
            <p className="mt-4 text-sm whitespace-pre-wrap text-slate-600 dark:text-neutral-300">{quote.notes}</p>
          )}
        </div>

        <MarginPanel quote={quote} />
      </div>
    </Modal>
  );
}

/**
 * The link the prospect holds, and what it currently opens.
 *
 * Shown rather than hidden behind the button because the consequence is not
 * obvious: editing a sent quote rotates the link, so somebody who fixed a
 * typo needs to know the email they already sent now leads nowhere.
 */
function LinkNote({ quote }: { quote: Quote }) {
  if (!quote.has_link) return null;
  if (!quote.accept_url) {
    return (
      <Note tone="warning">
        A link exists, but the portal's public address is not configured (PUBLIC_BASE_URL), so there is no address to send anyone to.
      </Note>
    );
  }
  return (
    <p className="mb-4 text-xs break-all text-slate-500 dark:text-neutral-400">
      Prospect link: <span className="font-mono">{quote.accept_url}</span>
      {quote.status === 'sent' && ' — editing this quote will replace it, and the old one will stop working.'}
    </p>
  );
}

/**
 * Whether the portal itself emailed this, and what came of it.
 *
 * Blank when it did not try, which is the common case -- a quote marked sent
 * by hand has no delivery state, and inventing one would make "we emailed it"
 * indistinguishable from "somebody says they did".
 */
function DeliveryNote({ quote }: { quote: Quote }) {
  if (!quote.delivery_status) return null;

  if (quote.delivery_status === 'sent' || quote.delivery_status === 'filed') {
    return (
      <p className="mb-4 text-xs text-slate-500 dark:text-neutral-400">
        {quote.delivery_status === 'filed' ? 'Written to the mail outbox' : 'Emailed'} to{' '}
        {quote.emailed_to} on {dateTime(quote.emailed_at ?? '')}
      </p>
    );
  }
  return (
    <Note tone="warning">
      {quote.delivery_status === 'pending'
        ? `Not emailed yet — attempt ${quote.delivery_attempts} did not go through, and it will be retried. `
        : quote.delivery_status === 'skipped'
          ? 'Not emailed — no mail server is configured. '
          : 'The mail server refused it. '}
      {quote.delivery_error}
    </Note>
  );
}

/**
 * The tax lines, or an honest blank.
 *
 * Two lines rather than one because they are two different things: a
 * percentage of the bill, and a flat fee per line. Folding 911 into the
 * percentage would be wrong in opposite directions on a cheap and an
 * expensive plan at once.
 *
 * When the state is unset the figure is not zero, it is unknown -- and the
 * screen says so, because a total with no tax on it reads as the price.
 */
function TaxRows({ tax, seats }: { tax: Tax; seats: number }) {
  if (!tax?.known) {
    return (
      <div className="flex justify-between gap-4 text-xs text-amber-600 dark:text-amber-400">
        <span>Tax</span>
        <span>set a billing state to estimate it</span>
      </div>
    );
  }
  // A state billed line by line: the federal and state universal service
  // funds and the state, county and city surcharges, each as it will read on
  // the invoice -- and a plain statement when the county line is missing.
  if (tax.itemised && tax.lines) {
    return (
      <>
        {tax.lines.map((l) => (
          <Row key={l.code} label={taxLineLabel(l)} value={money(l.amount_cents)} />
        ))}
        {(tax.warnings ?? []).map((w) => (
          <p key={w} className="text-xs text-amber-600 dark:text-amber-400">
            {w}
          </p>
        ))}
      </>
    );
  }
  return (
    <>
      <Row label={`${tax.state} tax (${tax.tax_pct}%)`} value={money(tax.tax_cents)} />
      {tax.e911_cents > 0 && (
        <Row
          label={`911 fee (${money(tax.e911_cents_per_line)} × ${seats})`}
          value={money(tax.e911_cents)}
        />
      )}
    </>
  );
}

/** A short standing note above the content, in the tone the situation calls for. */
function Note({ tone, children }: { tone: 'warning' | 'good'; children: ReactNode }) {
  return (
    <p
      className={cx(
        'mb-4 rounded-lg px-3 py-2 text-sm',
        tone === 'warning'
          ? 'bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
          : 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
      )}
    >
      {children}
    </p>
  );
}

function Row({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="text-slate-500 dark:text-neutral-400">{label}</dt>
      <dd className={cx('tnum', strong && 'font-semibold text-slate-900 dark:text-neutral-100')}>{value}</dd>
    </div>
  );
}

/**
 * What the deal is worth to the seller.
 *
 * Marked internal in as many words, because the number beside it is the one
 * that goes to the customer and the two are one careless screenshot apart.
 */
function MarginPanel({ quote }: { quote: Quote }) {
  const m = quote.margin;
  const mine = m.agreement;

  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-neutral-800 dark:bg-neutral-950">
      <p className="text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
        Internal — never shown to the customer
      </p>

      <dl className="mt-3 space-y-1.5 text-sm">
        <Row label="Monthly billed" value={money(quote.totals.monthly_cents)} />
        <Row label="Wholesale cost" value={money(m.wholesale_cents)} />
        <Row label="Gross margin" value={money(m.gross_cents)} />
      </dl>

      <div className="mt-4 rounded-lg bg-white p-3 dark:bg-neutral-900">
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          You earn, under {mine.name}
          {MODEL_LABEL[mine.model] ? ` (${MODEL_LABEL[mine.model](mine.rate)})` : ''}
        </p>
        <p className="tnum mt-0.5 text-2xl font-semibold text-emerald-700 dark:text-emerald-400">
          {money(m.earnings_cents)}
          <span className="text-sm font-normal text-slate-500 dark:text-neutral-400"> / month</span>
        </p>
        {mine.model === 'revshare' && (
          // Worth naming: nothing has been collected on a deal that has not
          // closed, so this figure assumes the customer pays in full.
          <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
            Revenue share pays on what is collected — this assumes they pay in full.
          </p>
        )}
        {mine.model === 'coop' && (
          <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
            Paid to you each month on what the customer has actually paid — this assumes they pay in full.
          </p>
        )}
      </div>

      <p className="mt-4 text-xs font-medium text-slate-500 dark:text-neutral-400">
        The same deal on other terms
      </p>
      <table className="mt-1.5 w-full text-xs">
        <tbody>
          {m.models.map((row) => (
            <tr key={row.id} className={cx(row.id === mine.id && 'font-semibold')}>
              <td className="py-0.5 text-slate-600 dark:text-neutral-300">{row.name}</td>
              <td className="tnum py-0.5 text-right text-slate-700 dark:text-neutral-200">
                {money(row.earnings_cents)}
              </td>
              <td className="tnum py-0.5 text-right text-slate-400 dark:text-neutral-500">
                platform {money(row.platform_cents)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- proposal ---

/**
 * The version that goes to the customer.
 *
 * Fetched from its own endpoint rather than filtered here — what leaves the
 * building should be safe because of what the server sent, not because of
 * what this component remembered to leave out.
 */
function Proposal({ id, onClose }: { id: number; onClose: () => void }) {
  const { data, isLoading } = useQuery({
    queryKey: ['quote-proposal', id],
    queryFn: () => api<any>(`/quotes/${id}/proposal`),
  });

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title="Customer version"
      description="No cost or margin figures appear on this — it is the page you send."
      footer={
        <div className="flex w-full justify-between">
          <Button onClick={onClose}>Back</Button>
          <Button variant="primary" onClick={() => window.print()}>
            Print or save as PDF
          </Button>
        </div>
      }
    >
      {isLoading || !data ? (
        <LoadingBlock />
      ) : (
        <div className="print-quote rounded-xl border border-slate-200 bg-white p-6 dark:border-neutral-800 dark:bg-neutral-900">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <h2 className="text-lg font-semibold text-slate-900 dark:text-neutral-100">{data.from.name}</h2>
              <p className="text-xs text-slate-500 dark:text-neutral-400">
                {data.from.email} {data.from.phone ? `· ${data.from.phone}` : ''}
              </p>
            </div>
            <div className="text-right">
              <p className="tnum text-sm font-medium text-slate-900 dark:text-neutral-100">{data.reference}</p>
              {data.valid_until && (
                <p className="text-xs text-slate-500 dark:text-neutral-400">Valid until {data.valid_until}</p>
              )}
            </div>
          </div>

          <div className="mt-5 border-t border-slate-200 pt-4 dark:border-neutral-800">
            <p className="text-xs tracking-wide text-slate-500 uppercase dark:text-neutral-400">Prepared for</p>
            <p className="font-medium text-slate-900 dark:text-neutral-100">{data.prospect_name}</p>
            {data.prospect_contact && (
              <p className="text-sm text-slate-600 dark:text-neutral-300">{data.prospect_contact}</p>
            )}
          </div>

          <table className="mt-5 w-full text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-left text-xs text-slate-500 uppercase dark:border-neutral-800 dark:text-neutral-400">
                <th className="py-2">Item</th>
                <th className="py-2 pl-3 text-right">Qty</th>
                <th className="py-2 pl-3 text-right">Unit</th>
                <th className="py-2 pl-3 text-right">Amount</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-neutral-800">
              {data.items.map((i: any, n: number) => (
                <tr key={n}>
                  <td className="py-2 text-slate-700 dark:text-neutral-300">{i.description}</td>
                  <td className="tnum py-2 pl-3 text-right">{i.quantity}</td>
                  <td className="tnum py-2 pl-3 text-right">
                    {money(i.unit_cents)}
                    {i.recurring ? <span className="text-xs text-slate-400">/mo</span> : null}
                  </td>
                  <td className="tnum py-2 pl-3 text-right font-medium">{money(i.amount_cents)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <dl className="mt-4 space-y-1.5 border-t border-slate-200 pt-4 text-sm dark:border-neutral-800">
            {data.totals.discount_cents > 0 && (
              <Row label="Discount" value={`− ${money(data.totals.discount_cents)}`} />
            )}
            <Row label="Monthly" value={money(data.totals.monthly_cents)} />
            <TaxRows tax={data.totals.tax} seats={data.totals.seats} />
            <Row
              label={data.totals.tax?.known ? 'Monthly total' : 'Monthly'}
              value={money(data.totals.monthly_with_tax_cents ?? data.totals.monthly_cents)}
              strong
            />
            <Row label="One-time" value={money(data.totals.onetime_cents)} strong />
          </dl>

          {data.notes && (
            <p className="mt-5 text-sm whitespace-pre-wrap text-slate-600 dark:text-neutral-300">{data.notes}</p>
          )}
          <p className="mt-5 text-xs text-slate-400 dark:text-neutral-500">
            {data.term_months} month term.{' '}
            {data.totals.tax?.known
              ? 'Tax and 911 fees are estimated from state rates and may vary by locality.'
              : 'Prices exclude taxes and regulatory fees.'}
            {data.scope_note && ` ${data.scope_note}`}
          </p>
        </div>
      )}
    </Modal>
  );
}

// ------------------------------------------------------------------ editor ---

const blankItem = (kind: Item['kind']): Item => ({
  kind,
  plan_id: null,
  description: '',
  quantity: 1,
  unit_cents: 0,
  wholesale_unit_cents: 0,
  // Seats and numbers bill every month; a fee or a credit is a one-off. The
  // server applies the same rule when it prices the line, and getting it
  // wrong here showed a subscription in the one-time column while the saved
  // quote said otherwise.
  recurring: kind === 'seat' || kind === 'number' ? 1 : 0,
});

function QuoteEditor({
  quote, options, invalidate, onClose,
}: { quote?: Quote; options: Options; invalidate: any[]; onClose: () => void }) {
  const { isPlatform: isSuper } = useAuth();
  const [form, setForm] = useState({
    reseller_id: quote?.reseller_id ?? options.resellers[0]?.id ?? 0,
    prospect_name: quote?.prospect_name ?? '',
    prospect_contact: quote?.prospect_contact ?? '',
    prospect_email: quote?.prospect_email ?? '',
    valid_until: quote?.valid_until ?? new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10),
    term_months: quote?.term_months ?? 12,
    discount_pct: quote?.discount_pct ?? 0,
    billing_state: quote?.billing_state ?? '',
    billing_county: quote?.billing_county ?? '',
    billing_city: quote?.billing_city ?? '',
    notes: quote?.notes ?? '',
  });
  const [items, setItems] = useState<Item[]>(
    quote?.items?.length
      ? quote.items
      : [{ ...blankItem('seat'), plan_id: options.plans[0]?.id ?? null, quantity: 10 }],
  );

  const set = (patchIn: Partial<typeof form>) => setForm((f) => ({ ...f, ...patchIn }));
  const setItem = (i: number, next: Partial<Item>) =>
    setItems((list) => list.map((it, n) => (n === i ? { ...it, ...next } : it)));

  const body = () => ({
    ...form,
    ...(isSuper && !quote ? { reseller_id: form.reseller_id } : {}),
    items: items
      .filter((i) => i.quantity > 0)
      .map((i) => ({
        kind: i.kind,
        plan_id: i.kind === 'seat' ? i.plan_id : undefined,
        description: i.description || undefined,
        quantity: i.quantity,
        // A seat with no override is priced from the catalogue on the server,
        // so the plan's price is captured there rather than round-tripped
        // through a form that may be showing a stale one.
        unit_cents: i.kind === 'seat' && !i.unit_cents ? undefined : i.unit_cents,
        wholesale_unit_cents: i.kind === 'seat' ? undefined : i.wholesale_unit_cents,
        recurring: i.recurring === 1,
      })),
  });

  const save = useAction({
    request: () => (quote ? patch(`/quotes/${quote.id}`, body()) : post('/quotes', body())),
    invalidate: [invalidate, ...(quote ? [['quote', quote.id]] : [])],
    success: quote ? 'Quote updated' : 'Quote created',
    onDone: onClose,
  });
  const errors = fieldErrors(save.error);

  // Priced here as well as on the server so the figure moves as somebody
  // types. The server's answer is what is stored — this is a preview, and it
  // uses the same rules so the two never disagree on screen.
  const planOf = (id: number | null) => options.plans.find((p) => p.id === id);
  const unitOf = (i: Item) => (i.kind === 'seat' ? (i.unit_cents || planOf(i.plan_id)?.monthly_price_cents || 0) : i.unit_cents);
  const monthlyList = items.filter((i) => i.recurring).reduce((t, i) => t + i.quantity * unitOf(i), 0);
  const onetime = items.filter((i) => !i.recurring).reduce((t, i) => t + i.quantity * unitOf(i), 0);
  const discount = Math.round((monthlyList * form.discount_pct) / 100);

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={quote ? `Edit ${quote.reference}` : 'New quote'}
      description="Prices are captured as they stand today, so the offer does not move if list pricing does."
      footer={
        <div className="flex w-full items-center justify-between gap-4">
          <div className="tnum text-sm">
            <span className="font-semibold text-slate-900 dark:text-neutral-100">
              {money(monthlyList - discount)}
            </span>
            <span className="text-slate-500 dark:text-neutral-400">/mo</span>
            {onetime > 0 && (
              <span className="text-slate-500 dark:text-neutral-400"> + {money(onetime)} once</span>
            )}
          </div>
          <div className="flex gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
              {save.isPending ? 'Saving…' : quote ? 'Save' : 'Create quote'}
            </Button>
          </div>
        </div>
      }
    >
      {!Object.keys(errors).length && <ErrorNote error={save.error} />}

      <div className="grid gap-3 sm:grid-cols-2">
        {isSuper && !quote && (
          <Field label="Selling as" hint="The house account sells direct">
            <Select value={form.reseller_id} onChange={(e) => set({ reseller_id: Number(e.target.value) })}>
              {options.resellers.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.brand_name || r.name}
                </option>
              ))}
            </Select>
          </Field>
        )}
        <Field label="Prospect" error={errors.prospect_name}>
          <Input value={form.prospect_name} onChange={(e) => set({ prospect_name: e.target.value })} />
        </Field>
        <Field label="Contact">
          <Input value={form.prospect_contact} onChange={(e) => set({ prospect_contact: e.target.value })} />
        </Field>
        <Field label="Email" error={errors.prospect_email}>
          <Input type="email" value={form.prospect_email} onChange={(e) => set({ prospect_email: e.target.value })} />
        </Field>
        <Field label="Valid until" hint="An offer with no end is a price somebody can hold you to">
          <Input type="date" value={form.valid_until ?? ''} onChange={(e) => set({ valid_until: e.target.value })} />
        </Field>
        <Field label="Term (months)">
          <Input
            type="number"
            value={form.term_months}
            onChange={(e) => set({ term_months: Number(e.target.value) })}
          />
        </Field>
        <Field
          label="Billed in"
          hint="Decides the tax, and travels to the account when this is won"
        >
          <Select value={form.billing_state} onChange={(e) => set({ billing_state: e.target.value, billing_county: '' })}>
            <option value="">Not set — no tax shown</option>
            {options.states.map((st) => (
              <option key={st.state} value={st.state}>
                {st.name} — {st.itemised ? 'itemised surcharges' : `${st.tax_pct}%`} + {money(st.e911_cents)}/line
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Deal discount %" hint="Applies to the monthly, not to one-time fees">
          <Input
            type="number"
            value={form.discount_pct}
            onChange={(e) => set({ discount_pct: Number(e.target.value) })}
          />
        </Field>
      </div>

      {/* The county and city, where the state's surcharges depend on them. A
          prospect has no address on file, so there is no ZIP to work it out
          from: it is chosen. */}
      <div className="mt-3">
        <TaxPlaceFields
          state={form.billing_state}
          county={form.billing_county}
          city={form.billing_city}
          onChange={(p) => set(p)}
        />
      </div>

      <p className="mt-5 mb-2 text-xs font-medium tracking-wide text-slate-500 uppercase dark:text-neutral-400">
        Lines
      </p>
      {/* Only the first row carries a visible label -- the rest read as a
          table body -- so each control names itself for anybody not seeing
          the layout. */}
      <div className="space-y-2" role="group" aria-label="Quote lines">
        {items.map((item, i) => (
          <div key={i} className="grid items-end gap-2 sm:grid-cols-12">
            <Field label={i === 0 ? 'Kind' : undefined} className="sm:col-span-2">
              <Select
                aria-label={`Line ${i + 1} kind`}
                value={item.kind}
                onChange={(e) => {
                  const kind = e.target.value as Item['kind'];
                  setItem(i, {
                    kind,
                    recurring: kind === 'seat' || kind === 'number' ? 1 : 0,
                    plan_id: kind === 'seat' ? (options.plans[0]?.id ?? null) : null,
                    unit_cents: kind === 'number' ? options.default_number_cents : item.unit_cents,
                  });
                }}
              >
                <option value="seat">Seats</option>
                <option value="number">Numbers</option>
                <option value="onetime">One-time</option>
                <option value="credit">Credit</option>
              </Select>
            </Field>

            {item.kind === 'seat' ? (
              <Field label={i === 0 ? 'Plan' : undefined} className="sm:col-span-4">
                <Select
                  aria-label={`Line ${i + 1} plan`}
                  value={item.plan_id ?? ''}
                  onChange={(e) => setItem(i, { plan_id: Number(e.target.value), unit_cents: 0 })}
                >
                  {options.plans.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} — {money(p.monthly_price_cents)}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : (
              <Field label={i === 0 ? 'Description' : undefined} className="sm:col-span-4">
                <Input
                  aria-label={`Line ${i + 1} description`}
                  value={item.description}
                  onChange={(e) => setItem(i, { description: e.target.value })}
                  placeholder={item.kind === 'number' ? 'Local numbers' : 'Installation'}
                />
              </Field>
            )}

            <Field label={i === 0 ? 'Qty' : undefined} className="sm:col-span-2">
              <Input
                aria-label={`Line ${i + 1} quantity`}
                type="number"
                value={item.quantity}
                onChange={(e) => setItem(i, { quantity: Number(e.target.value) })}
              />
            </Field>
            <Field label={i === 0 ? 'Unit $' : undefined} className="sm:col-span-2">
              <Input
                aria-label={`Line ${i + 1} unit price`}
                type="number"
                step="0.01"
                value={(unitOf(item) / 100).toFixed(2)}
                onChange={(e) => setItem(i, { unit_cents: Math.round(Number(e.target.value) * 100) })}
              />
            </Field>
            <div className="sm:col-span-2 flex items-center justify-between gap-2 pb-1">
              <span className="tnum text-sm text-slate-600 dark:text-neutral-300">
                {money(item.quantity * unitOf(item))}
              </span>
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Remove line ${i + 1}`}
                onClick={() => setItems((list) => list.filter((_, n) => n !== i))}
              >
                Remove
              </Button>
            </div>
          </div>
        ))}
      </div>

      <div className="mt-2 flex gap-2">
        <Button size="sm" onClick={() => setItems((l) => [...l, { ...blankItem('seat'), plan_id: options.plans[0]?.id ?? null }])}>
          Add seats
        </Button>
        <Button
          size="sm"
          onClick={() => setItems((l) => [...l, { ...blankItem('number'), description: 'Local numbers', unit_cents: options.default_number_cents }])}
        >
          Add numbers
        </Button>
        <Button size="sm" onClick={() => setItems((l) => [...l, blankItem('onetime')])}>
          Add a one-time fee
        </Button>
      </div>

      <Field label="Notes" className="mt-5" hint="Appears on the customer version">
        <textarea
          rows={3}
          value={form.notes}
          onChange={(e) => set({ notes: e.target.value })}
          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm focus:border-brand-500 focus:ring-1 focus:ring-brand-500 focus:outline-none dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
        />
      </Field>

      {!items.some((i) => i.kind === 'seat' && i.quantity > 0) && (
        <EmptyState title="No seats on this quote" hint="A deal with nobody to bill for has no monthly revenue." />
      )}
    </Modal>
  );
}
