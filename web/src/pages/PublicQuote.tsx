import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { money } from '../lib/format';
import { Button, Input, LoadingBlock, cx } from '../components/ui';
import { setPageTitle } from '../lib/title';
import { taxLineLabel, type TaxLine } from '../components/tax-surcharges';
import {
  AcceptBox, LegalDocumentView, acknowledgementOf, checkboxText, type LegalDocument,
} from '../components/Acknowledgement';

/**
 * A quote, as the person being sold to sees it.
 *
 * Outside the portal entirely: no sidebar, no sign-in, no mention of who runs
 * the switch. Whoever opens this has no account and is not going to make one
 * to say yes — the link they were sent is the credential, and it opens
 * exactly one quote.
 *
 * Everything here comes from /quotes/public/:token, which is built from the
 * same proposal shape the seller's "customer version" uses, so there is no
 * wholesale price or margin figure to accidentally render.
 */

type PublicQuote = {
  reference: string;
  status: 'draft' | 'sent' | 'accepted' | 'declined' | 'expired';
  prospect_name: string;
  prospect_contact: string;
  from: { name: string; email: string; phone: string };
  valid_until: string | null;
  term_months: number;
  /** What is being sold and what is not, in one sentence. */
  scope_note?: string;
  notes: string;
  items: { description: string; quantity: number; unit_cents: number; amount_cents: number; recurring: number }[];
  totals: {
    monthly_cents: number;
    onetime_cents: number;
    discount_cents: number;
    seats: number;
    monthly_with_tax_cents: number;
    tax: {
      known: boolean;
      state: string;
      tax_pct: number;
      tax_cents: number;
      e911_cents_per_line: number;
      e911_cents: number;
      total_cents: number;
      itemised?: boolean;
      lines?: TaxLine[];
    };
  };
  can_answer: boolean;
  /**
   * What accepting acknowledges: the 911 notice, and the service terms once
   * the platform has published a version. Empty once answered.
   */
  documents?: LegalDocument[];
  why_not: string;
  decided_by_name: string;
  decided_at: string | null;
};

export function PublicQuote() {
  useEffect(() => setPageTitle('Your quote'), []);
  const { token = '' } = useParams();
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState<'accepted' | 'declined' | null>(null);
  const [problem, setProblem] = useState('');
  const [ticked, setTicked] = useState<Record<string, boolean>>({});

  const { data, isLoading, isError } = useQuery({
    queryKey: ['public-quote', token],
    queryFn: () => api<PublicQuote>(`/quotes/public/${encodeURIComponent(token)}`),
    retry: false,
  });

  const documents = data?.documents ?? [];
  const everyBox = documents.every((d) => ticked[d.document]);

  async function answer(decision: 'accepted' | 'declined') {
    setProblem('');
    setBusy(decision);
    try {
      await api(`/quotes/public/${encodeURIComponent(token)}/answer`, {
        method: 'POST',
        // Which version of each document was on the screen, so the record says
        // what was read -- and a page left open across a new version is told
        // to reload rather than accepting the old one.
        body: decision === 'accepted' ? { decision, name, acknowledged: documents.map(acknowledgementOf) } : { decision, name },
      });
      await qc.invalidateQueries({ queryKey: ['public-quote', token] });
    } catch (err) {
      setProblem(err instanceof Error ? err.message : 'Something went wrong');
      // A newer version of a document arrived while the page was open: show it.
      if (err instanceof ApiError && err.status === 409) {
        setTicked({});
        await qc.invalidateQueries({ queryKey: ['public-quote', token] });
      }
    } finally {
      setBusy(null);
    }
  }

  if (isLoading) {
    return (
      <Shell>
        <LoadingBlock label="Opening your quote" />
      </Shell>
    );
  }

  // One message for a wrong link and a withdrawn one alike. Telling a stranger
  // which links used to be real is telling them something.
  if (isError || !data) {
    return (
      <Shell>
        <h1 className="text-lg font-semibold text-slate-900 dark:text-neutral-100">This link is not valid</h1>
        <p className="mt-2 text-sm text-slate-600 dark:text-neutral-300">
          It may have expired, or the quote may have been updated and re-sent. Check for a newer email, or reply
          to whoever sent it and ask for a fresh link.
        </p>
      </Shell>
    );
  }

  const answered = data.status === 'accepted' || data.status === 'declined';

  return (
    <Shell>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-neutral-100">{data.from.name}</h1>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">
            {data.from.email}
            {data.from.phone ? ` · ${data.from.phone}` : ''}
          </p>
        </div>
        <div className="text-right">
          <p className="tnum text-sm font-medium text-slate-900 dark:text-neutral-100">{data.reference}</p>
          {data.valid_until && (
            <p className="text-xs text-slate-500 dark:text-neutral-400">Valid until {data.valid_until}</p>
          )}
        </div>
      </div>

      <div className="mt-6 border-t border-slate-200 pt-5 dark:border-neutral-800">
        <p className="text-xs tracking-wide text-slate-500 uppercase dark:text-neutral-400">Prepared for</p>
        <p className="font-medium text-slate-900 dark:text-neutral-100">{data.prospect_name}</p>
        {data.prospect_contact && (
          <p className="text-sm text-slate-600 dark:text-neutral-300">{data.prospect_contact}</p>
        )}
      </div>

      <div className="mt-6 overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-slate-200 text-left text-xs tracking-wide text-slate-500 uppercase dark:border-neutral-800 dark:text-neutral-400">
              <th className="py-2">Item</th>
              <th className="py-2 pl-3 text-right">Qty</th>
              <th className="py-2 pl-3 text-right">Unit</th>
              <th className="py-2 pl-3 text-right">Amount</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-neutral-800">
            {data.items.map((i, n) => (
              <tr key={n}>
                <td className="py-2.5 text-slate-700 dark:text-neutral-300">{i.description}</td>
                <td className="tnum py-2.5 pl-3 text-right">{i.quantity}</td>
                <td className="tnum py-2.5 pl-3 text-right">
                  {money(i.unit_cents)}
                  {i.recurring ? <span className="text-xs text-slate-400">/mo</span> : null}
                </td>
                <td className="tnum py-2.5 pl-3 text-right font-medium">{money(i.amount_cents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <dl className="mt-4 space-y-1.5 border-t border-slate-200 pt-4 text-sm dark:border-neutral-800">
        {data.totals.discount_cents > 0 && (
          <Line label="Discount" value={`− ${money(data.totals.discount_cents)}`} />
        )}
        {/* Never one number over both: a one-time fee that reads as monthly is
            the misunderstanding this page exists to avoid. */}
        <Line label="Monthly" value={money(data.totals.monthly_cents)} />
        {/* A state billed line by line: each tax and surcharge as it will
            read on the invoice. */}
        {data.totals.tax?.known && data.totals.tax.itemised && data.totals.tax.lines &&
          data.totals.tax.lines.map((l) => <Line key={l.code} label={taxLineLabel(l)} value={money(l.amount_cents)} />)}
        {data.totals.tax?.known && !(data.totals.tax.itemised && data.totals.tax.lines) && (
          <>
            <Line
              label={`${data.totals.tax.state} tax (${data.totals.tax.tax_pct}%)`}
              value={money(data.totals.tax.tax_cents)}
            />
            {data.totals.tax.e911_cents > 0 && (
              <Line
                label={`911 fee (${money(data.totals.tax.e911_cents_per_line)} × ${data.totals.seats})`}
                value={money(data.totals.tax.e911_cents)}
              />
            )}
          </>
        )}
        <Line
          label={data.totals.tax?.known ? 'Monthly total' : 'Monthly'}
          value={money(data.totals.monthly_with_tax_cents ?? data.totals.monthly_cents)}
          strong
        />
        <Line label="One-time" value={money(data.totals.onetime_cents)} strong />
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

      <div className="mt-7 border-t border-slate-200 pt-6 dark:border-neutral-800">
        {answered ? (
          <p
            className={cx(
              'rounded-lg px-4 py-3 text-sm',
              data.status === 'accepted'
                ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
                : 'bg-slate-100 text-slate-700 dark:bg-neutral-800 dark:text-neutral-300',
            )}
          >
            {data.why_not} Nothing further is needed here — {data.from.name} has been told.
          </p>
        ) : !data.can_answer ? (
          <p className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-300">
            {data.why_not} Reply to {data.from.email || 'the sender'} and they will send an updated quote.
          </p>
        ) : (
          <>
            {documents.map((d) => (
              <div key={d.document} className="mb-5 space-y-3">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-neutral-100">{d.title}</h2>
                <LegalDocumentView doc={d} />
                <AcceptBox
                  checked={!!ticked[d.document]}
                  onChange={(v) => setTicked((t) => ({ ...t, [d.document]: v }))}
                >
                  {checkboxText(d, data.prospect_name)}
                </AcceptBox>
              </div>
            ))}
            <p className="text-sm text-slate-600 dark:text-neutral-300">
              Type your name to accept this quote{documents.length ? ' and what you have ticked above' : ''}. This is
              the same as signing it.
            </p>
            {problem && (
              <p className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/50 dark:text-red-300">
                {problem}
              </p>
            )}
            <div className="mt-3 flex flex-wrap items-end gap-3">
              <label className="min-w-56 flex-1">
                <span className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-neutral-300">
                  Your full name
                </span>
                <Input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
              </label>
              <Button
                variant="primary"
                disabled={busy !== null || !name.trim() || !everyBox}
                onClick={() => answer('accepted')}
              >
                {busy === 'accepted' ? 'Accepting…' : 'Accept this quote'}
              </Button>
              <Button disabled={busy !== null} onClick={() => answer('declined')}>
                {busy === 'declined' ? 'Sending…' : 'Decline'}
              </Button>
            </div>
          </>
        )}
      </div>
    </Shell>
  );
}

function Line({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="text-slate-500 dark:text-neutral-400">{label}</dt>
      <dd className={cx('tnum', strong && 'font-semibold text-slate-900 dark:text-neutral-100')}>{value}</dd>
    </div>
  );
}

/** No navigation and no branding of ours — this page belongs to the seller. */
function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="min-h-screen bg-slate-50 px-4 py-10 dark:bg-neutral-950">
      <div className="mx-auto max-w-2xl rounded-xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8 dark:border-neutral-800 dark:bg-neutral-900">
        {children}
      </div>
    </main>
  );
}
