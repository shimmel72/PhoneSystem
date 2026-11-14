import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { put, useAction } from '../lib/hooks';
import { dateTime, money } from '../lib/format';
import { StatTile } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, Column, DataTable, ErrorNote, Field, Input,
  LoadingBlock, Modal, PageHeader, Select, Toggle, cx,
} from '../components/ui';
import { SurchargesCard, useSurcharges } from '../components/tax-surcharges';

/**
 * The tax table, and how much of it anybody has actually checked.
 *
 * The screen is built around the second half of that sentence. Fifty-one rows
 * of plausible-looking percentages read as a finished configuration, and the
 * only thing separating a verified rate from a seeded guess is whether a
 * person ever looked — so that is the column the page leads with, not an
 * afterthought in a tooltip.
 */

type Rate = {
  state: string;
  name: string;
  tax_pct: number;
  e911_cents: number;
  note: string;
  basis: 'communications' | 'sales-tax proxy';
  verified_at: string | null;
  verified_by: string;
  updated_at: string;
  /** Billed line by line (federal and state USF, state, county and city) rather than at tax_pct. */
  itemised: number;
};

type Review = { total: number; verified: number; proxied: number };

export function TaxRates() {
  const { isSuper } = useAuth();
  const [editing, setEditing] = useState<Rate | null>(null);
  const [onlyUnverified, setOnlyUnverified] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: ['tax-rates'],
    queryFn: () => api<any>('/platform/tax-rates', { envelope: true }),
  });

  const { data: surcharges } = useSurcharges();
  const rates: Rate[] = data?.data ?? [];
  const review: Review = data?.review ?? { total: 0, verified: 0, proxied: 0 };
  const rows = onlyUnverified ? rates.filter((r) => !r.verified_at) : rates;

  const columns: Column<Rate>[] = [
    {
      key: 'state',
      header: 'State',
      render: (r) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">
            <span className="tnum">{r.state}</span> — {r.name}
          </p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {r.itemised
              ? 'Billed line by line — only the 911 fee here is used'
              : r.basis === 'communications'
                ? 'Communications tax'
                : 'Approximated from sales tax'}
          </p>
        </div>
      ),
    },
    {
      key: 'pct',
      header: 'Tax',
      align: 'right',
      render: (r) =>
        r.itemised ? (
          // The percentage is not what an itemised state is billed at; saying
          // so here stops it being read as the rate.
          <Badge tone="info">itemised above</Badge>
        ) : (
          <span className="tnum">{r.tax_pct}%</span>
        ),
    },
    {
      key: 'fee',
      header: '911 / line',
      align: 'right',
      render: (r) => <span className="tnum">{money(r.e911_cents)}</span>,
    },
    {
      key: 'checked',
      header: 'Checked',
      render: (r) =>
        r.verified_at ? (
          <div>
            <Badge tone="good">verified</Badge>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">
              {r.verified_by} · {dateTime(r.verified_at)}
            </p>
          </div>
        ) : (
          // Not "unknown" and not blank: an estimate nobody has checked, said
          // plainly, because it is going on somebody's invoice.
          <Badge tone="warning">estimate</Badge>
        ),
    },
    {
      key: 'note',
      header: 'Basis',
      render: (r) => (
        <p className="max-w-md text-xs text-slate-500 dark:text-neutral-400">{r.note}</p>
      ),
    },
    ...(isSuper
      ? [
          {
            key: 'act',
            header: '',
            align: 'right' as const,
            render: (r: Rate) => (
              <Button size="sm" onClick={() => setEditing(r)}>
                Edit
              </Button>
            ),
          },
        ]
      : []),
  ];

  return (
    <>
      <PageHeader
        title="Tax rates"
        subtitle="What a quote and an invoice are taxed at, by state"
      />

      {/* Said once, at the top, in the place somebody looks before trusting
          the table. Everything below is an estimate until a person says
          otherwise. */}
      <div className="mb-6 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
        <p className="font-medium">These are not tax advice — check each figure before it goes on an invoice.</p>
        <p className="mt-1">
          Real communications tax is federal USF plus state USF plus state, county and city surcharges. Ohio is
          billed that way: its lines are listed first, each from its published source. Every other state is still
          one estimated percentage, most of them approximating telecom tax with the general <em>sales</em> tax,
          which is the wrong basis in several states. Check each figure against a current source and mark it
          verified, so the difference between checked and unchecked is visible.
        </p>
      </div>

      <div className="mb-6 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <StatTile label="States" value={review.total} sub="50 states and DC" />
        <StatTile
          label="Verified"
          value={`${review.verified} of ${review.total}`}
          tone={review.verified === review.total ? 'good' : 'warning'}
          sub={review.verified ? 'Checked against a source' : 'Nobody has checked any of them'}
        />
        <StatTile
          label="On a sales-tax proxy"
          value={review.proxied}
          tone={review.proxied ? 'warning' : 'good'}
          sub="Not how telecom is taxed everywhere"
        />
        <StatTile
          label="Corrected on load"
          value={review.total - review.proxied}
          sub="Where telecom tax differs from sales tax"
        />
      </div>

      <SurchargesCard canEdit={isSuper} />

      <Card>
        <CardHeader
          title="By state"
          subtitle="Used by every quote and invoice whose account names a state"
          action={
            <Toggle
              checked={onlyUnverified}
              onChange={setOnlyUnverified}
              label="Only the unchecked"
            />
          }
        />
        {isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable
            columns={columns}
            rows={rows}
            rowKey={(r) => r.state}
            paginate="tax-rates"
            empty={onlyUnverified ? 'Every state has been checked' : 'No rates loaded'}
          />
        )}
      </Card>

      {editing && (
        <RateEditor
          rate={editing}
          // Only a state that has lines of its own can be billed by them.
          canItemise={(surcharges?.data ?? []).some((s) => s.state === editing.state)}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

function RateEditor({ rate, canItemise, onClose }: { rate: Rate; canItemise: boolean; onClose: () => void }) {
  const [form, setForm] = useState({
    name: rate.name,
    tax_pct: rate.tax_pct,
    e911_dollars: (rate.e911_cents / 100).toFixed(2),
    basis: rate.basis,
    note: rate.note,
    verified: false,
    itemised: Boolean(rate.itemised),
  });
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));

  const save = useAction({
    request: () =>
      put(`/platform/tax-rates/${rate.state}`, {
        name: form.name,
        tax_pct: form.tax_pct,
        e911_cents: Math.round(Number(form.e911_dollars) * 100),
        basis: form.basis,
        note: form.note,
        verified: form.verified,
        ...(canItemise ? { itemised: form.itemised } : {}),
      }),
    invalidate: [['tax-rates'], ['tax-surcharges'], ['tax-places'], ['quote-options']],
    success: form.verified ? `${rate.state} saved and marked verified` : `${rate.state} saved`,
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={`${rate.state} — ${rate.name}`}
      description="Applied to the recurring subtotal on every quote and invoice billed in this state."
      footer={
        <div className="flex w-full justify-between gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </div>
      }
    >
      <ErrorNote error={save.error} />

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="State name">
          <Input value={form.name} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label="What this rate is" hint="Sales tax is the wrong basis for telecom in several states">
          <Select value={form.basis} onChange={(e) => set({ basis: e.target.value as Rate['basis'] })}>
            <option value="communications">Communications tax</option>
            <option value="sales-tax proxy">Approximated from sales tax</option>
          </Select>
        </Field>
        <Field label="Tax %" hint="Applied to the monthly subtotal">
          <Input
            type="number"
            step="0.01"
            value={form.tax_pct}
            onChange={(e) => set({ tax_pct: Number(e.target.value) })}
          />
        </Field>
        <Field label="911 fee per line" hint="A flat amount per seat, per month — not a percentage">
          <Input
            type="number"
            step="0.01"
            value={form.e911_dollars}
            onChange={(e) => set({ e911_dollars: e.target.value })}
          />
        </Field>
      </div>

      <Field label="Basis / source" className="mt-3" hint="Where the figure came from, for whoever reviews it next">
        <textarea
          rows={3}
          value={form.note}
          onChange={(e) => set({ note: e.target.value })}
          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm focus:border-brand-500 focus:ring-1 focus:ring-brand-500 focus:outline-none dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
        />
      </Field>

      {canItemise && (
        <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 dark:border-neutral-800 dark:bg-neutral-950">
          <Toggle checked={form.itemised} onChange={(v) => set({ itemised: v })} label="Bill this state line by line" />
          <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">
            On: invoices and quotes carry the federal universal service fund and this state's own state, county and
            city surcharges, each as its own line, and the Tax % above is not used. Off: the one percentage above.
            The 911 fee is charged either way.
          </p>
        </div>
      )}

      {/* Separate from saving on purpose. Correcting a typo is not the same
          act as checking a rate against a source, and a table that treated
          them alike would mark itself reviewed by being used. */}
      <div
        className={cx(
          'mt-4 rounded-lg border px-3 py-2.5',
          form.verified
            ? 'border-emerald-200 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950'
            : 'border-slate-200 bg-slate-50 dark:border-neutral-800 dark:bg-neutral-950',
        )}
      >
        <Toggle
          checked={form.verified}
          onChange={(v) => set({ verified: v })}
          label="I checked this against a current source"
        />
        <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">
          {rate.verified_at
            ? `Last verified by ${rate.verified_by} on ${dateTime(rate.verified_at)}.`
            : 'Never verified. Leave this off if you are only fixing a typo.'}
        </p>
      </div>
    </Modal>
  );
}
