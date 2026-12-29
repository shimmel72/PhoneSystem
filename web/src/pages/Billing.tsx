import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, download } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fieldErrors, del, post, useAction } from '../lib/hooks';
import { date, money, number } from '../lib/format';
import { StatTile } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal,
  PageHeader, Select, StatusDot, statusTone, Toggle, useToast, cx,
} from '../components/ui';

/** What the portal can do about cards, and how the account being looked at pays. */
export type CardPayments = {
  enabled: boolean;
  test_mode: boolean;
  retry_days: number[];
  autopay?: boolean;
  autopay_since?: string | null;
  card?: { id: number; brand: string; last4: string; exp_month: number; exp_year: number } | null;
  provider?: string;
  webhook?: boolean;
  problems?: string[];
};

/**
 * Sends the browser to a page the card processor hosts. The card is typed
 * there, never here; the processor sends the browser back to `returnPath`
 * when it is done.
 */
export async function goToProcessor(path: string, body: Record<string, unknown>) {
  const page = await api<{ url: string }>(path, { method: 'POST', body });
  // Somewhere on the web, over https, and nothing else: an address is about
  // to be followed, and "javascript:" is an address too.
  if (!/^https:\/\//i.test(page.url)) throw new Error('The payment page address was not one that can be opened.');
  window.location.assign(page.url);
  // The page is leaving. Never resolving keeps the button saying
  // "Opening…" rather than flickering back before the redirect lands.
  return new Promise<never>(() => {});
}
import { taxLineLabel, type TaxLine } from '../components/tax-surcharges';
import { AccountCharges } from '../components/account-charges';
import { AccountCollections } from '../components/collections';
import { AccountTaxExemption } from '../components/tax-exemption';

/** What each kind of invoice line is, in words, beside its description. */
const KIND_LABEL: Record<string, string> = {
  recurring: 'monthly',
  prorated: 'part month',
  onetime: 'one-time',
  usage: 'usage',
  credit: 'credit',
};

/** A payment's method, as the invoice lists it. */
const PAYMENT_WORDS: Record<string, string> = {
  refund: 'refund to card',
  credit: 'account credit',
  to_credit: 'not needed here, kept',
  undone: 'payment undone',
};

/** How money arrived, as the person recording it would say it. */
const PAYMENT_METHODS: [string, string][] = [
  ['check', 'Cheque'],
  ['transfer', 'Bank transfer'],
  ['ach', 'ACH'],
  ['card', 'Card, taken elsewhere'],
  ['cash', 'Cash'],
  ['other', 'Other'],
];

/** Customer-facing billing: what you owe, what you used, how you pay. */
export function Billing() {
  const { canEdit } = useAuth();
  const [openInvoice, setOpenInvoice] = useState<number | null>(null);
  const [addingCard, setAddingCard] = useState(false);

  const { data: usage, isLoading } = useQuery({ queryKey: ['usage'], queryFn: () => api<any>('/billing/usage') });
  const { data: invoices = [] } = useQuery({ queryKey: ['invoices'], queryFn: () => api<any[]>('/billing/invoices') });
  const { data: cards = [] } = useQuery({
    queryKey: ['payment-methods'],
    queryFn: () => api<any[]>('/billing/payment-methods'),
  });

  const { data: cardPayments } = useQuery({
    queryKey: ['card-payments'],
    queryFn: () => api<CardPayments>('/billing/card-payments'),
  });
  const taking = Boolean(cardPayments?.enabled);
  // Back to this page, in this tab -- which is still inside the same
  // account when the processor returns it, for a customer and for staff.
  const returnPath = '/billing';

  const removeCard = useAction({
    request: (c: any) => del(`/billing/payment-methods/${c.id}`),
    invalidate: [['payment-methods'], ['card-payments']],
    success: 'Payment method removed',
  });

  const addCard = useAction({
    request: () => goToProcessor('/billing/payment-methods/setup', { return_path: returnPath }),
  });

  const autopay = useAction({
    request: (enabled: boolean) => api('/billing/autopay', { method: 'PUT', body: { enabled } }),
    invalidate: [['card-payments']],
    success: (_d: unknown, enabled: boolean) =>
      enabled ? 'Autopay is on — each new invoice is charged to the card on file' : 'Autopay is off',
  });

  // Back from the processor's page: `checkout` is the finished page's id,
  // or "cancelled". Told to the server once, then taken out of the address
  // so a reload does not ask again. `invoice` is the link in an invoice
  // email, and opens that invoice.
  const [params, setParams] = useSearchParams();
  const qc = useQueryClient();
  const toast = useToast();
  const handled = useRef('');
  useEffect(() => {
    const checkout = params.get('checkout');
    const wanted = params.get('invoice');
    if (wanted && /^\d+$/.test(wanted)) setOpenInvoice(Number(wanted));
    if (!checkout && !wanted) return;
    const next = new URLSearchParams(params);
    next.delete('checkout');
    next.delete('invoice');
    setParams(next, { replace: true });
    if (!checkout || handled.current === checkout) return;
    handled.current = checkout;
    if (checkout === 'cancelled') return toast('Nothing was charged — the payment page was closed', 'warning');
    api<any>('/billing/checkout/confirm', { method: 'POST', body: { session_id: checkout } })
      .then((r) => {
        if (!r.done) toast('That payment has not completed yet. It will show here when it does.', 'warning');
        else if (r.kind === 'card') toast(`${String(r.brand).toUpperCase()} ending ${r.last4} saved${r.autopay ? ' — autopay is on' : ''}`, 'good');
        else toast(`Payment of ${money(r.amount_cents)} received${r.number ? ` for ${r.number}` : ''}. Thank you.`, 'good');
        for (const key of ['invoices', 'invoice', 'payment-methods', 'card-payments', 'usage', 'dashboard']) {
          qc.invalidateQueries({ queryKey: [key] });
        }
      })
      .catch((err) => toast(err?.message ?? 'The payment could not be confirmed', 'critical'));
  }, [params, setParams, qc, toast]);

  if (isLoading || !usage) return <LoadingBlock label="Loading billing" />;

  const outstanding = invoices
    .filter((i) => i.status === 'open' || i.status === 'overdue')
    .reduce((s, i) => s + (i.total_cents - (i.paid_cents ?? 0)), 0);

  return (
    <>
      <PageHeader title="Billing" subtitle="Who is subscribed, what it costs, invoices and payment methods" />
      {/* Says nothing unless calls out are restricted or the billing email bounces. */}
      <AccountCollections />
      {/* Says nothing for an account with no tax exemption; never shown to
          an account's plain users, whom the server refuses it anyway. */}
      {canEdit && <AccountTaxExemption tenantId={usage.tenant_id} />}

      <div className="mb-6 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <StatTile label="Current estimate" value={money(usage.estimated_total_cents)} sub="Including tax, so far this period" />
        <StatTile
          label="Balance due"
          value={money(outstanding)}
          tone={outstanding > 0 ? 'warning' : 'good'}
          sub={outstanding > 0 ? 'See the invoices below' : 'Nothing outstanding'}
        />
        <StatTile
          label="Outbound minutes"
          value={number(usage.outbound_minutes)}
          sub={usage.usage_billed ? 'Billed on the next invoice' : 'Unlimited — never billed'}
        />
        <StatTile
          label="Subscriptions"
          value={`${number(usage.seats)} user${usage.seats === 1 ? '' : 's'}`}
          sub={`${usage.extensions} extensions · ${usage.dids} numbers`}
        />
      </div>

      <div className="mb-6 grid gap-4 lg:grid-cols-[1fr_1.4fr]">
        <Card className="p-5">
          <h3 className="mb-4 text-sm font-semibold text-slate-900 dark:text-neutral-100">This billing period</h3>
          <div className="space-y-4">
            {/* A subscription is per person, so the bill is a list of people
                on plans -- there is no meter to show and no allowance to
                run down. */}
            <dl className="space-y-1.5 text-sm">
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500 dark:text-neutral-400">Period</dt>
                <dd className="tnum">{`${date(usage.period_start)} – ${date(usage.period_end)}`}</dd>
              </div>
              {usage.plans.map((p: any) => (
                <div key={p.plan_id} className="flex justify-between gap-2">
                  <dt className="text-slate-500 dark:text-neutral-400">
                    {p.plan_name} × {p.seats} {p.seats === 1 ? 'user' : 'users'}
                  </dt>
                  <dd className="tnum">{money(p.seats * p.monthly_price_cents)}</dd>
                </div>
              ))}
              {!usage.plans.length && (
                <p className="text-xs text-slate-500 dark:text-neutral-400">
                  Nobody on this account is subscribed to a plan yet.
                </p>
              )}
              {/* The numbers, each at its monthly price, and the archive:
                  the same lines the invoice will carry, so what is read here
                  all month is what arrives. */}
              {(usage.number_lines ?? []).map((n: any, i: number) => (
                <div key={`n${i}`} className="flex justify-between gap-2">
                  <dt className="text-slate-500 dark:text-neutral-400">{n.description}</dt>
                  <dd className="tnum">{money(n.quantity * n.unit_cents)}</dd>
                </div>
              ))}
              {usage.archive && (
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-500 dark:text-neutral-400">{usage.archive.description}</dt>
                  <dd className="tnum">{money(usage.archive.cents)}</dd>
                </div>
              )}
              {usage.discount_cents > 0 && (
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-500 dark:text-neutral-400">Agreed discount ({usage.discount_pct}%)</dt>
                  <dd className="tnum">− {money(usage.discount_cents)}</dd>
                </div>
              )}
              {/* Each tax and surcharge as the invoice will carry it, where
                  the account's state is billed line by line; one figure
                  otherwise. */}
              {usage.tax?.itemised && usage.tax.lines?.length ? (
                usage.tax.lines.map((l: TaxLine, i: number) => (
                  <div
                    key={l.code}
                    className={cx('flex justify-between gap-2', i === 0 && 'border-t border-slate-200 pt-2 dark:border-neutral-800')}
                  >
                    <dt className="text-slate-500 dark:text-neutral-400">{taxLineLabel(l)}</dt>
                    <dd className="tnum">{money(l.amount_cents)}</dd>
                  </div>
                ))
              ) : (
                <div className="flex justify-between gap-2 border-t border-slate-200 pt-2 dark:border-neutral-800">
                  <dt className="text-slate-500 dark:text-neutral-400">Tax</dt>
                  <dd className="tnum">{money(usage.tax_cents)}</dd>
                </div>
              )}
              {usage.tax_exemption && (
                <p className="text-xs text-slate-500 dark:text-neutral-400">{usage.tax_exemption}</p>
              )}
              <div className="flex justify-between border-t border-slate-200 pt-2 dark:border-neutral-800">
                <dt className="font-medium">Estimated total</dt>
                <dd className="tnum font-semibold">{money(usage.estimated_total_cents)}</dd>
              </div>
            </dl>

            {/* The estimate is the recurring bill. What else waits for the
                next invoice is said beside it rather than folded in, so the
                number above stays the one that repeats every month. */}
            {(usage.pending_charges_cents > 0 || usage.credit_cents > 0) && (
              <p className="text-xs text-slate-500 dark:text-neutral-400">
                Also on the next invoice:{' '}
                {[
                  ...(usage.pending_charges_cents > 0 ? [`${money(usage.pending_charges_cents)} of one-time charges`] : []),
                  ...(usage.credit_cents > 0 ? [`${money(usage.credit_cents)} of credit off`] : []),
                ].join(' and ')}
                .
              </p>
            )}

            {usage.usage_billed ? (
              <div className="rounded-lg bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:bg-neutral-900 dark:text-neutral-400">
                <span className="font-medium text-slate-800 dark:text-neutral-200">Usage is billed.</span>{' '}
                {number(usage.calls)} calls and {number(usage.outbound_minutes + usage.inbound_minutes)} minutes
                this period. Calls out, and any AI receptionist and transcription minutes, are billed on the next
                invoice, with the detail to download from it.
              </div>
            ) : (
              <div className="rounded-lg bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:bg-neutral-900 dark:text-neutral-400">
                <span className="font-medium text-slate-800 dark:text-neutral-200">Calling is included.</span>{' '}
                {number(usage.calls)} calls and {number(usage.outbound_minutes + usage.inbound_minutes)} minutes
                this period, none of them billed — your plans have no minute cap.
              </div>
            )}
          </div>
        </Card>

        <Card>
          <CardHeader
            title="Invoices"
            subtitle="Statements for the last twelve periods"
            action={
              invoices.length > 0 && (
                <Button
                  size="sm"
                  onClick={() =>
                    download('/billing/invoices.csv', 'invoices.csv').catch((err) =>
                      toast(err?.message ?? 'Could not download the invoices', 'critical'),
                    )
                  }
                >
                  Export CSV
                </Button>
              )
            }
          />
          <DataTable
            rows={invoices}
            rowKey={(i: any) => i.id}
            dense
            paginate="billing-invoices"
            empty="No invoices yet"
            columns={[
              { key: 'num', header: 'Invoice', render: (i: any) => <span className="tnum font-medium">{i.number}</span> },
              { key: 'period', header: 'Period', render: (i: any) => <span className="text-xs">{date(i.period_start)}</span> },
              { key: 'due', header: 'Due', render: (i: any) => <span className="text-xs">{date(i.due_date)}</span> },
              {
                key: 'status', header: 'Status',
                render: (i: any) => (
                  <Badge tone={statusTone(i.status)}>
                    <StatusDot tone={statusTone(i.status)} />
                    {i.status}
                  </Badge>
                ),
              },
              { key: 'total', header: 'Total', align: 'right', render: (i: any) => <span className="tnum font-medium">{money(i.total_cents)}</span> },
              {
                key: 'act', header: '', align: 'right',
                render: (i: any) => (
                  // "Pay" promised a charge that never happens: the portal
                  // records a payment taken elsewhere -- bank transfer, or a
                  // card run through a terminal. Somebody who pressed a button
                  // labelled Pay and saw the invoice go green would believe
                  // money had moved.
                  <Button size="sm" variant={taking && canEdit && (i.status === 'open' || i.status === 'overdue') ? 'primary' : 'secondary'} onClick={() => setOpenInvoice(i.id)}>
                    {taking && canEdit && (i.status === 'open' || i.status === 'overdue') ? 'View & pay' : 'View'}
                  </Button>
                ),
              },
            ]}
          />
        </Card>
      </div>

      {/* Only when there is something: a charge waiting, or credit. */}
      <AccountCharges />

      <Card>
        <CardHeader
          title="Payment methods"
          subtitle={
            taking
              ? 'Cards are saved on our card processor’s secure page. The portal keeps only the brand and the last four digits.'
              : 'Cards on file. The portal records payments; it does not charge them.'
          }
          action={
            canEdit &&
            (taking ? (
              <Button size="sm" disabled={addCard.isPending} onClick={() => addCard.mutate(undefined)}>
                {addCard.isPending ? 'Opening…' : 'Add card'}
              </Button>
            ) : (
              <Button size="sm" onClick={() => setAddingCard(true)}>Add card</Button>
            ))
          }
        />
        {/* Autopay is the account's say-so to be charged, so it is a switch
            they can see and turn off, with what it will do spelled out. */}
        {taking && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3 dark:border-neutral-800">
            <div className="min-w-0">
              <Toggle
                label="Pay each invoice automatically"
                checked={Boolean(cardPayments?.autopay)}
                disabled={!canEdit || autopay.isPending || (!cardPayments?.card && !cardPayments?.autopay)}
                onChange={(v) => autopay.mutate(v)}
              />
              <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">
                {cardPayments?.autopay && cardPayments.card
                  ? `On. Each new invoice is charged to the ${cardPayments.card.brand.toUpperCase()} ending ${cardPayments.card.last4} when it is issued, and you are emailed either way.`
                  : cardPayments?.card
                    ? 'Off. Invoices are paid from this page with “Pay now”.'
                    : 'Add a card to turn this on.'}
              </p>
            </div>
            <ErrorNote error={autopay.error ?? addCard.error} />
          </div>
        )}
        <DataTable
          rows={cards}
          rowKey={(c: any) => c.id}
          dense
          empty="No payment method on file"
          columns={[
            {
              key: 'brand', header: 'Card',
              render: (c: any) => (
                <span className="flex items-center gap-2">
                  <span className="rounded bg-slate-100 px-2 py-0.5 text-xs font-medium uppercase dark:bg-neutral-800">
                    {c.brand}
                  </span>
                  <span className="tnum">•••• {c.last4}</span>
                  {c.is_default ? <Badge tone="good">default</Badge> : null}
                  {taking && !c.chargeable ? (
                    <Badge tone="neutral" title="A note of a card, not one the portal can charge: it was typed in by hand, or saved with a card processor the portal no longer uses. Add the card again to use it.">
                      not chargeable
                    </Badge>
                  ) : null}
                </span>
              ),
            },
            { key: 'holder', header: 'Holder', render: (c: any) => c.holder || '—' },
            {
              key: 'exp', header: 'Expires',
              render: (c: any) => <span className="tnum">{String(c.exp_month).padStart(2, '0')}/{c.exp_year}</span>,
            },
            ...(canEdit
              ? [
                  {
                    key: 'act', header: '', align: 'right' as const,
                    render: (c: any) => (
                      <Button size="sm" variant="ghost" onClick={() => confirm('Remove this card?') && removeCard.mutate(c)}>
                        Remove
                      </Button>
                    ),
                  },
                ]
              : []),
          ]}
        />
      </Card>

      {openInvoice && <InvoiceDetail invoiceId={openInvoice} onClose={() => setOpenInvoice(null)} />}
      {addingCard && <AddCardModal onClose={() => setAddingCard(false)} />}
    </>
  );
}

export function InvoiceDetail({
  invoiceId, onClose, adminView, readOnly,
}: { invoiceId: number; onClose: () => void; adminView?: boolean; readOnly?: boolean }) {
  const { canEdit } = useAuth();
  // Looking at an account's invoice from outside it, and allowed to act on
  // it. A Co-Op reseller looks and does not act: the platform bills their
  // customers, and the server would refuse every button left on show.
  const manage = Boolean(adminView) && !readOnly;
  const { data: invoice, isLoading } = useQuery({
    queryKey: ['invoice', invoiceId],
    queryFn: () => api<any>(`/billing/invoices/${invoiceId}`),
  });
  const { data: cards = [] } = useQuery({
    queryKey: ['payment-methods', invoice?.tenant_id],
    queryFn: () => api<any[]>(`/billing/payment-methods${adminView ? `?tenantId=${invoice.tenant_id}` : ''}`),
    enabled: !!invoice,
  });

  // Recording money that arrived some other way: how much, how it came,
  // and what finds it at the bank -- the cheque number, the transfer's id.
  const [recording, setRecording] = useState(false);
  const [payment, setPayment] = useState({ amount: '', method: 'check', reference: '' });
  const pay = useAction({
    request: () => {
      const typed = Number(payment.amount.replace(/[$,\s]/g, ''));
      const cents = payment.amount.trim() && Number.isFinite(typed) ? Math.round(typed * 100) : undefined;
      const card = payment.method === 'card' && !payment.reference.trim() ? cards.find((c) => c.is_default)?.id : undefined;
      return post(`/billing/invoices/${invoiceId}/pay`, {
        method: payment.method,
        ...(cents ? { amount_cents: cents } : {}),
        ...(payment.reference.trim() ? { reference: payment.reference.trim() } : {}),
        ...(card ? { payment_method_id: card } : {}),
      });
    },
    invalidate: [['invoices'], ['invoice', invoiceId], ['dashboard'], ['usage'], ['credits']],
    success: 'Payment recorded',
    onDone: onClose,
  });
  // More than is owed is usually a slip of the decimal point, and sometimes a
  // customer paying ahead. Said before it is recorded, with what happens to it.
  const recordPayment = () => {
    const typed = Math.round(Number(payment.amount.replace(/[$,\s]/g, '')) * 100);
    const over = typed - (invoice.total_cents - paid);
    if (over > 0 && !confirm(`That is ${money(over)} more than is owed on this invoice. Record all of it, and keep the ${money(over)} as the account's credit? It pays anything else the account owes, then its next invoices.`)) return;
    pay.mutate(undefined);
  };
  const keepStranded = useAction({
    request: () => post(`/billing/invoices/${invoiceId}/keep-as-credit`, {}),
    invalidate: [['invoices'], ['invoice', invoiceId], ['dashboard'], ['usage'], ['credits']],
    success: 'Kept as the account\'s credit',
  });

  // The account's credit, used on this invoice the way a payment is.
  const applyCredit = useAction({
    request: () => post(`/billing/invoices/${invoiceId}/apply-credit`, {}),
    invalidate: [['invoices'], ['invoice', invoiceId], ['dashboard'], ['usage'], ['credits']],
    success: 'Credit applied to the invoice',
  });
  const [downloading, setDownloading] = useState(false);
  const toast = useToast();
  const downloadUsage = async () => {
    setDownloading(true);
    try {
      await download(`/billing/invoices/${invoiceId}/usage.csv`, `${invoice?.number ?? 'invoice'}-usage.csv`);
    } catch (err: any) {
      toast(err?.message ?? 'The usage could not be downloaded', 'critical');
    } finally {
      setDownloading(false);
    }
  };

  // The invoice as a PDF, for whoever can see it: to keep, print or forward.
  const [gettingPdf, setGettingPdf] = useState(false);
  const downloadPdf = async () => {
    setGettingPdf(true);
    try {
      await download(`/billing/invoices/${invoiceId}/pdf`, `${invoice?.number ?? 'invoice'}.pdf`);
    } catch (err: any) {
      toast(err?.message ?? 'The PDF could not be downloaded', 'critical');
    } finally {
      setGettingPdf(false);
    }
  };

  const voidIt = useAction({
    request: () => post(`/billing/invoices/${invoiceId}/void`),
    invalidate: [['invoices'], ['invoice', invoiceId], ['usage'], ['credits']],
    success: 'Invoice voided',
    onDone: onClose,
  });

  const issue = useAction({
    request: () => post('/billing/invoices/issue', { ids: [invoiceId] }),
    invalidate: [['invoices'], ['invoice', invoiceId], ['dashboard'], ['billing-schedule']],
    success: 'Invoice issued',
    onDone: onClose,
  });

  // For an invoice that should not exist -- a run made by accident. One
  // with money against it is kept: the server refuses, and Void is what
  // takes back a bill that was real.
  const remove = useAction({
    request: () => del(`/billing/invoices/${invoiceId}`),
    invalidate: [['invoices'], ['dashboard'], ['usage'], ['billing-schedule']],
    success: 'Invoice deleted',
    onDone: onClose,
  });

  const { isPlatform: isSuper } = useAuth();
  const { data: cardPayments } = useQuery({
    queryKey: ['card-payments', adminView ? invoice?.tenant_id : 'own'],
    queryFn: () => api<CardPayments>(`/billing/card-payments${adminView ? `?tenantId=${invoice.tenant_id}` : ''}`),
    enabled: !!invoice,
  });
  const taking = Boolean(cardPayments?.enabled);
  const fresh: any[] = [['invoices'], ['invoice', invoiceId], ['dashboard'], ['usage'], ['billing-schedule']];

  // The account pays on the processor's page, and comes back to Billing.
  const payNow = useAction({
    request: () => goToProcessor(`/billing/invoices/${invoiceId}/checkout`, { return_path: '/billing' }),
  });
  const chargeCard = useAction({
    request: () => post(`/billing/invoices/${invoiceId}/charge`),
    invalidate: fresh,
    success: 'The card on file was charged',
    onDone: onClose,
  });
  const emailIt = useAction({
    request: () => post(`/billing/invoices/${invoiceId}/send`),
    invalidate: [['invoice', invoiceId]],
    success: 'Invoice emailed to the account',
  });
  const refund = useAction({
    request: (p: { id: number; amount_cents?: number }) => post(`/billing/payments/${p.id}/refund`, p.amount_cents ? { amount_cents: p.amount_cents } : {}),
    invalidate: fresh,
    success: 'Refund sent to the card',
  });
  const refundedOf = (p: any) =>
    -(invoice?.payments ?? []).filter((r: any) => r.refunds_payment_id === p.id).reduce((t: number, r: any) => t + r.amount_cents, 0);
  const askRefund = (p: any) => {
    const left = p.amount_cents - refundedOf(p);
    const typed = prompt(`Refund how much of this payment to the card? Up to ${money(left)}.`, (left / 100).toFixed(2));
    if (typed === null) return;
    const cents = Math.round(Number(typed.replace(/[$,\s]/g, '')) * 100);
    if (!Number.isFinite(cents) || cents <= 0 || cents > left) return alert(`Enter an amount between $0.01 and ${money(left)}.`);
    if (confirm(`Send ${money(cents)} back to the card? This cannot be undone from the portal.`)) refund.mutate({ id: p.id, amount_cents: cents });
  };

  // A payment typed wrongly, or on the wrong account. Taken back by a second
  // entry; one taken by card is refunded instead.
  const [undoing, setUndoing] = useState<any>(null);
  const [undoWhy, setUndoWhy] = useState('');
  const undo = useAction({
    request: () => post(`/billing/payments/${undoing.id}/undo`, { reason: undoWhy.trim() }),
    invalidate: [...fresh, ['invoice'], ['credits']],
    success: (d: any) =>
      d.owed.length ? `Payment undone. Owed again: ${d.owed.map((i: any) => `${i.number}, ${money(i.owed_cents)}`).join('; ')}` : 'Payment undone',
    onDone: () => {
      setUndoing(null);
      setUndoWhy('');
    },
  });
  const undoable = (p: any) =>
    p.status === 'succeeded' && p.amount_cents > 0 && !p.processor_id && !p.credit_id && !p.undoes_payment_id && p.method !== 'to_credit' &&
    !invoice.payments.some((r: any) => r.undoes_payment_id === p.id);

  const payable = invoice && (invoice.status === 'open' || invoice.status === 'overdue');
  // A paid invoice with nothing paid is one credit brought to $0.00 as it
  // was made, and can be taken back like any other run made by mistake.
  const deletable = invoice && !invoice.payments?.length && (invoice.status !== 'paid' || invoice.total_cents === 0);
  // Settled with credit alone: no money was for it, so it can still be voided.
  const paidByCredit =
    invoice?.status === 'paid' && invoice.payments?.length > 0 && invoice.payments.every((p: any) => p.credit_id || p.status !== 'succeeded');
  const paid = invoice?.payments?.reduce((s: number, p: any) => s + (p.status === 'succeeded' ? p.amount_cents : 0), 0) ?? 0;

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={invoice ? `Invoice ${invoice.number}` : 'Invoice'}
      description={
        invoice
          ? `${invoice.billed_by ? `Billed by ${invoice.billed_by} to ` : ''}${invoice.tenant.name} · ${date(invoice.period_start)} – ${date(invoice.period_end)}`
          : undefined
      }
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          {invoice && (
            <Button disabled={gettingPdf} onClick={downloadPdf}>
              {gettingPdf ? 'Downloading…' : 'Download PDF'}
            </Button>
          )}
          {manage && deletable && (
            <Button needs="DELETE /api/billing/invoices/:id"
              variant="danger"
              disabled={remove.isPending}
              onClick={() =>
                confirm(
                  `Delete ${invoice.number}? It is removed altogether, and the period can be billed again. ` +
                    'Billing will not remake it on its own — run billing by hand if it should exist.',
                ) && remove.mutate(undefined)
              }
            >
              Delete
            </Button>
          )}
          {manage && invoice?.status === 'draft' && (
            <Button needs="POST /api/billing/invoices/issue" variant="primary" disabled={issue.isPending} onClick={() => issue.mutate(undefined)}>
              {issue.isPending ? 'Issuing…' : 'Issue'}
            </Button>
          )}
          {manage && (payable || paidByCredit) && (
            <Button needs="POST /api/billing/invoices/:id/void"
              onClick={() =>
                (paid <= 0 || confirm(`Void ${invoice.number}? The ${money(paid)} on it goes back to the account as credit, and pays whatever it owes next.`)) &&
                voidIt.mutate(undefined)
              }
              disabled={voidIt.isPending}
            >
              Void
            </Button>
          )}
          {/*
            Recording a payment belongs to whoever bills the account, not to
            the account. Nothing here charges a card -- it writes down money
            that arrived some other way -- so a customer pressing "Pay" would
            have been marking their own invoice settled and being thanked for
            it. They see the invoice and what is outstanding; paying is a
            conversation with their provider.
          */}
          {payable && manage && invoice.credit_cents > 0 && (
            <Button needs="POST /api/billing/invoices/:id/apply-credit"
              disabled={applyCredit.isPending}
              onClick={() =>
                confirm(`Use ${money(Math.min(invoice.credit_cents, invoice.total_cents - paid))} of the account's credit to pay this invoice?`) &&
                applyCredit.mutate(undefined)
              }
            >
              {applyCredit.isPending ? 'Applying…' : `Apply ${money(Math.min(invoice.credit_cents, invoice.total_cents - paid))} credit`}
            </Button>
          )}
          {payable && manage && !recording && (
            <Button needs="POST /api/billing/invoices/:id/pay"
              variant={taking ? 'secondary' : 'primary'}
              onClick={() => {
                setPayment((p) => ({ ...p, amount: ((invoice.total_cents - paid) / 100).toFixed(2) }));
                setRecording(true);
              }}
            >
              Record a payment…
            </Button>
          )}
          {manage && invoice && invoice.status !== 'draft' && invoice.status !== 'void' && (
            <Button needs="POST /api/billing/invoices/:id/send" disabled={emailIt.isPending} onClick={() => emailIt.mutate(undefined)}>
              {emailIt.isPending ? 'Sending…' : 'Email invoice'}
            </Button>
          )}
          {/* Money actually moves here, so it is offered to the account as
              well as to whoever bills it -- unlike recording a payment. */}
          {payable && manage && taking && cardPayments?.card && (
            <Button needs="POST /api/billing/invoices/:id/charge"
              variant="primary"
              disabled={chargeCard.isPending}
              onClick={() =>
                confirm(`Charge ${money(invoice.total_cents - paid)} to the ${cardPayments.card!.brand.toUpperCase()} ending ${cardPayments.card!.last4} now?`) &&
                chargeCard.mutate(undefined)
              }
            >
              {chargeCard.isPending ? 'Charging…' : `Charge card ending ${cardPayments.card.last4}`}
            </Button>
          )}
          {payable && !adminView && taking && canEdit && (
            <Button variant="primary" disabled={payNow.isPending} onClick={() => payNow.mutate(undefined)}>
              {payNow.isPending ? 'Opening…' : `Pay ${money(invoice.total_cents - paid)} now`}
            </Button>
          )}
        </>
      }
    >
      {isLoading || !invoice ? (
        <LoadingBlock />
      ) : (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Badge tone={statusTone(invoice.status)}>
              <StatusDot tone={statusTone(invoice.status)} />
              {invoice.status}
            </Badge>
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              Issued {date(invoice.issued_at)} · due {date(invoice.due_date)}
              {invoice.paid_at && ` · paid ${date(invoice.paid_at)}`}
            </p>
          </div>

          <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-neutral-800">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 dark:bg-neutral-800/60">
                <tr>
                  <th className="px-4 py-2 text-left text-xs font-medium text-slate-500 uppercase dark:text-neutral-400">Description</th>
                  <th className="px-4 py-2 text-right text-xs font-medium text-slate-500 uppercase dark:text-neutral-400">Qty</th>
                  <th className="px-4 py-2 text-right text-xs font-medium text-slate-500 uppercase dark:text-neutral-400">Unit</th>
                  <th className="px-4 py-2 text-right text-xs font-medium text-slate-500 uppercase dark:text-neutral-400">Amount</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-neutral-800">
                {invoice.items.map((item: any) => (
                  <tr key={item.id}>
                    <td className="px-4 py-2.5">
                      {item.description}
                      <span className="ml-2 text-xs text-slate-400 dark:text-neutral-500">{KIND_LABEL[item.kind] ?? item.kind}</span>
                    </td>
                    <td className="tnum px-4 py-2.5 text-right">{number(item.quantity)}</td>
                    <td className="tnum px-4 py-2.5 text-right">{money(item.unit_cents)}</td>
                    <td className="tnum px-4 py-2.5 text-right font-medium">{money(item.amount_cents)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="border-t border-slate-200 dark:border-neutral-800">
                {[
                  ['Subtotal', invoice.subtotal_cents],
                  // Line by line where the invoice kept them; an invoice from
                  // before that, or with nothing kept, shows its one figure.
                  ...(invoice.surcharges?.length
                    ? invoice.surcharges.map((l: TaxLine) => [taxLineLabel(l), l.amount_cents])
                    : [['Tax & surcharges', invoice.tax_cents]]),
                ].map(([label, value]: any) => (
                  <tr key={label}>
                    <td colSpan={3} className="px-4 py-1.5 text-right text-slate-500 dark:text-neutral-400">{label}</td>
                    <td className="tnum px-4 py-1.5 text-right">{money(value)}</td>
                  </tr>
                ))}
                {/* Which taxes the account's certificate kept off, in the
                    words the PDF prints. Absent on every other invoice. */}
                {invoice.tax_exemption && (
                  <tr>
                    <td colSpan={4} className="px-4 py-1.5 text-right text-xs text-slate-500 dark:text-neutral-400">
                      {invoice.tax_exemption}
                    </td>
                  </tr>
                )}
                <tr>
                  <td colSpan={3} className="px-4 py-2 text-right font-semibold">Total</td>
                  <td className="tnum px-4 py-2 text-right font-semibold">{money(invoice.total_cents)}</td>
                </tr>
                {paid > 0 && (
                  <tr>
                    <td colSpan={3} className="px-4 py-1.5 text-right text-slate-500 dark:text-neutral-400">Paid</td>
                    <td className="tnum px-4 py-1.5 text-right text-emerald-600 dark:text-emerald-400">-{money(paid)}</td>
                  </tr>
                )}
              </tfoot>
            </table>
          </div>

          {/* The calls and minutes its usage lines were made of. */}
          {invoice.usage_records > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-slate-50 px-3 py-2.5 text-xs text-slate-600 dark:bg-neutral-900 dark:text-neutral-400">
              <span>
                The usage on this invoice is {number(invoice.usage_records)} call{invoice.usage_records === 1 ? '' : 's'} and
                minute record{invoice.usage_records === 1 ? '' : 's'}.
              </span>
              <Button needs="GET /api/billing/invoices/:id/usage.csv" size="sm" disabled={downloading} onClick={downloadUsage}>
                {downloading ? 'Downloading…' : 'Download the detail (CSV)'}
              </Button>
            </div>
          )}

          {recording && payable && manage && (
            <div className="space-y-3 rounded-lg border border-slate-200 px-4 py-3 dark:border-neutral-800">
              <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">Record a payment</p>
              <p className="text-xs text-slate-500 dark:text-neutral-400">
                Money that arrived some other way. Nothing is charged here.
              </p>
              <div className="grid gap-3 sm:grid-cols-3">
                <Field label="Amount ($)">
                  <Input inputMode="decimal" value={payment.amount} onChange={(e) => setPayment((p) => ({ ...p, amount: e.target.value }))} />
                </Field>
                <Field label="How it was paid">
                  <Select value={payment.method} onChange={(e) => setPayment((p) => ({ ...p, method: e.target.value }))}>
                    {PAYMENT_METHODS.map(([value, label]) => (
                      <option key={value} value={value}>{label}</option>
                    ))}
                  </Select>
                </Field>
                <Field label="Reference" hint="Cheque number or transfer id">
                  <Input maxLength={200} value={payment.reference} onChange={(e) => setPayment((p) => ({ ...p, reference: e.target.value }))} />
                </Field>
              </div>
              <div className="flex justify-end gap-2">
                <Button size="sm" onClick={() => setRecording(false)}>Cancel</Button>
                <Button size="sm" variant="primary" disabled={pay.isPending} onClick={recordPayment}>
                  {pay.isPending ? 'Recording…' : 'Record payment'}
                </Button>
              </div>
            </div>
          )}

          {invoice.payments.length > 0 && (
            <div>
              <p className="mb-1.5 text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
                Payments
              </p>
              <ul className="space-y-1 text-sm">
                {invoice.payments.map((p: any) => (
                  <li key={p.id} className="flex items-center justify-between gap-3 text-slate-600 dark:text-neutral-300">
                    <span className="min-w-0 truncate">
                      {date(p.created_at)} · {p.method === 'to_credit' && p.amount_cents > 0 ? 'brought back from credit' : (PAYMENT_WORDS[p.method] ?? p.method)}
                      {p.reference && p.method !== 'refund' && !/^pi_/.test(p.reference) ? ` · ${p.reference}` : ''}
                      {p.status === 'reversed' ? ' · given back to the account' : ''}
                    </span>
                    <span className="flex items-center gap-3">
                      {/* The platform's alone: the money comes out of its
                          account at the processor. */}
                      {adminView && isSuper && taking && p.method === 'card' && p.processor_id && (!p.processor || p.processor === cardPayments?.provider) && p.amount_cents - refundedOf(p) > 0 && (
                        <Button needs="POST /api/billing/payments/:id/refund" size="sm" variant="ghost" disabled={refund.isPending} onClick={() => askRefund(p)}>
                          Refund
                        </Button>
                      )}
                      {manage && undoable(p) && (
                        <Button needs="POST /api/billing/payments/:id/undo" size="sm" variant="ghost" onClick={() => setUndoing(p)}>
                          Undo
                        </Button>
                      )}
                      <span className={p.amount_cents < 0 ? 'tnum text-amber-700 dark:text-amber-400' : 'tnum'}>{money(p.amount_cents)}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {undoing && (
            <div className="space-y-3 rounded-lg border border-slate-200 p-4 dark:border-neutral-800">
              <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">
                Undo the {money(undoing.amount_cents)} recorded {date(undoing.created_at)}
              </p>
              <p className="text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
                For a payment recorded by mistake. Both entries stay on record, and what it paid is owed again, here and
                on any other invoice the extra was used on. It moves no money.
              </p>
              <Field label="What was wrong with it" error={fieldErrors(undo.error).reason} hint="Shown beside the correction. The customer can see it.">
                <Input value={undoWhy} maxLength={200} onChange={(e) => setUndoWhy(e.target.value)} placeholder="Typed $1,000.00 for $100.00" />
              </Field>
              <div className="flex justify-end gap-2">
                <Button size="sm" onClick={() => setUndoing(null)}>Cancel</Button>
                <Button size="sm" variant="danger" disabled={undo.isPending || undoWhy.trim().length < 2} onClick={() => undo.mutate(undefined)}>
                  {undo.isPending ? 'Undoing…' : 'Undo payment'}
                </Button>
              </div>
            </div>
          )}

          {/* Recorded before the portal kept what an invoice did not need. */}
          {manage && invoice.stranded_cents > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
              <span>
                {money(invoice.stranded_cents)} was recorded here that this invoice {invoice.status === 'void' ? 'no longer needs' : 'did not need'}, and
                nothing else has used it. If it has not been returned or credited some other way, keep it as the account's credit.
              </span>
              <Button needs="POST /api/billing/invoices/:id/keep-as-credit"
                size="sm"
                disabled={keepStranded.isPending}
                onClick={() => confirm(`Keep ${money(invoice.stranded_cents)} as the account's credit?`) && keepStranded.mutate(undefined)}
              >
                {keepStranded.isPending ? 'Keeping…' : 'Keep as credit'}
              </Button>
            </div>
          )}

          {/* Why it is still unpaid, when a card was tried: what the bank
              said, and whether autopay will try again. */}
          {payable && invoice.pay_error && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
              <span className="font-medium">The last card payment did not go through.</span> {invoice.pay_error}
              {invoice.pay_next_at
                ? ` Autopay will try again on ${date(invoice.pay_next_at)}.`
                : invoice.pay_attempts > 0
                  ? ' Autopay will not try this invoice again.'
                  : ''}
            </div>
          )}

          <ErrorNote error={pay.error ?? undo.error ?? keepStranded.error ?? applyCredit.error ?? voidIt.error ?? payNow.error ?? chargeCard.error ?? emailIt.error ?? refund.error ?? issue.error ?? remove.error} />
        </div>
      )}
    </Modal>
  );
}

function AddCardModal({ onClose }: { onClose: () => void }) {
  const [form, setForm] = useState({
    brand: 'visa',
    last4: '',
    exp_month: 12,
    exp_year: new Date().getFullYear() + 2,
    holder: '',
    is_default: true,
  });

  const save = useAction({
    request: () => post('/billing/payment-methods', form),
    invalidate: [['payment-methods']],
    success: 'Payment method added',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title="Add a payment method"
      description="Only the card's brand, last four digits, expiry and name are kept here, for the record. The portal records payments; it does not charge cards."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
            Save card
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Card brand">
            <Select value={form.brand} onChange={(e) => setForm((f) => ({ ...f, brand: e.target.value }))}>
              <option value="visa">Visa</option>
              <option value="mastercard">Mastercard</option>
              <option value="amex">American Express</option>
              <option value="discover">Discover</option>
            </Select>
          </Field>
          <Field label="Last 4 digits">
            <Input value={form.last4} maxLength={4} onChange={(e) => setForm((f) => ({ ...f, last4: e.target.value }))} placeholder="4242" />
          </Field>
          <Field label="Expiry month">
            <Input type="number" min={1} max={12} value={form.exp_month} onChange={(e) => setForm((f) => ({ ...f, exp_month: Number(e.target.value) }))} />
          </Field>
          <Field label="Expiry year">
            <Input type="number" value={form.exp_year} onChange={(e) => setForm((f) => ({ ...f, exp_year: Number(e.target.value) }))} />
          </Field>
        </div>
        <Field label="Cardholder name">
          <Input value={form.holder} onChange={(e) => setForm((f) => ({ ...f, holder: e.target.value }))} />
        </Field>
      </div>
    </Modal>
  );
}
