import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { del, post, put, useAction } from '../lib/hooks';
import { dateTime, money } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, Column, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal, Select, Toggle, cx,
} from './ui';

/**
 * The itemised surcharges: federal and state universal service, and the
 * state, county and city lines of a state billed line by line (Ohio).
 *
 * Each row is one line on an invoice. The page shows where every figure came
 * from and whether anybody here has checked it, because these are collected
 * on somebody else's behalf -- and it says so when the federal factor, which
 * the FCC resets every quarter, has not been looked at this quarter.
 */

export type Surcharge = {
  id: number;
  code: string;
  state: string;
  level: 'federal' | 'state' | 'county' | 'city';
  jurisdiction: string;
  name: string;
  kind: 'percent' | 'per_line';
  rate: number;
  applies_to_pct: number;
  enabled: number;
  review: string;
  note: string;
  seed_rate: number | null;
  verified_at: string | null;
  verified_by: string;
  updated_at: string;
};

type Review = {
  total: number;
  verified: number;
  quarter_started: string;
  stale: { id: number; name: string; updated_at: string }[];
  differs: { id: number; name: string; rate: number; shipped: number }[];
};

export type SurchargeData = { data: Surcharge[]; states: { state: string; name: string }[]; review: Review };

export function useSurcharges() {
  return useQuery({
    queryKey: ['tax-surcharges'],
    queryFn: () => api<SurchargeData>('/platform/tax-surcharges', { envelope: true }),
  });
}

const OWED_TO: Record<Surcharge['level'], string> = { federal: 'Federal', state: 'State', county: 'County', city: 'City' };

/** "42% of 64.9% of the bill", "5.75%", "$0.05 a line". */
export function rateText(s: Pick<Surcharge, 'kind' | 'rate' | 'applies_to_pct'>) {
  if (s.kind === 'per_line') return `${money(s.rate)} a line`;
  return s.applies_to_pct === 100 ? `${s.rate}%` : `${s.rate}% of ${s.applies_to_pct}% of the bill`;
}

const TEXTAREA =
  'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm focus:border-brand-500 focus:ring-1 focus:ring-brand-500 focus:outline-none dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100';

export function SurchargesCard({ canEdit }: { canEdit: boolean }) {
  const { data, isLoading } = useSurcharges();
  const [editing, setEditing] = useState<Surcharge | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  const rows = data?.data ?? [];
  const review = data?.review;
  const states = data?.states ?? [];

  const checked = (r: Surcharge) =>
    r.verified_at ? (
      <div>
        <Badge tone="good">verified</Badge>
        <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">
          {r.verified_by} · {dateTime(r.verified_at)}
        </p>
      </div>
    ) : (
      <Badge tone="warning">not checked by you</Badge>
    );

  const columns = (withPlace: boolean): Column<Surcharge>[] => [
    {
      key: 'name',
      header: 'Line on the invoice',
      render: (r) => (
        <div>
          <p className={cx('font-medium', r.enabled ? 'text-slate-900 dark:text-neutral-100' : 'text-slate-400 line-through dark:text-neutral-500')}>
            {r.name}
          </p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {withPlace ? r.jurisdiction : OWED_TO[r.level]}
            {!r.enabled && ' · switched off'}
            {r.rate === 0 && r.enabled ? ' · zero, so not on any bill' : ''}
          </p>
        </div>
      ),
    },
    { key: 'rate', header: 'Rate', align: 'right', render: (r) => <span className="tnum whitespace-nowrap">{rateText(r)}</span> },
    { key: 'checked', header: 'Checked', render: checked },
    { key: 'note', header: 'Source', render: (r) => <p className="max-w-md text-xs text-slate-500 dark:text-neutral-400">{r.note}</p> },
    ...(canEdit
      ? [
          {
            key: 'act',
            header: '',
            align: 'right' as const,
            render: (r: Surcharge) => (
              <Button size="sm" onClick={() => setEditing(r)}>
                Edit
              </Button>
            ),
          },
        ]
      : []),
  ];

  const federal = rows.filter((r) => r.level === 'federal');
  const needle = search.trim().toLowerCase();

  if (isLoading) {
    return (
      <Card className="mb-6">
        <LoadingBlock />
      </Card>
    );
  }
  if (!states.length) return null;

  return (
    <>
      {review && review.stale.length > 0 && (
        <div className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
          <p className="font-medium">A new quarter began on {review.quarter_started} and {review.stale.map((s) => s.name).join(', ')} has not been looked at since.</p>
          <p className="mt-1">
            The FCC sets a new universal service contribution factor every quarter. Check the current one, set it below and mark it
            verified — invoices keep using the old figure until you do.
          </p>
        </div>
      )}
      {review && review.differs.length > 0 && (
        <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
          <p className="font-medium">
            {review.differs.length === 1 ? 'One rate you set differs' : `${review.differs.length} rates you set differ`} from the published figure
          </p>
          <ul className="mt-1 text-xs">
            {review.differs.slice(0, 8).map((d) => (
              <li key={d.id}>
                {d.name}: yours is {d.rate}, the source now gives {d.shipped}
              </li>
            ))}
          </ul>
        </div>
      )}

      {states.map((st) => {
        const stateRows = rows.filter((r) => r.state === st.state && r.level === 'state');
        const counties = rows.filter((r) => r.state === st.state && r.level === 'county' && (!needle || r.jurisdiction.toLowerCase().includes(needle)));
        const cities = rows.filter((r) => r.state === st.state && r.level === 'city');
        return (
          <div key={st.state} className="mb-6 space-y-4">
            <Card>
              <CardHeader
                title={`${st.name}: surcharges on every bill`}
                subtitle={`${st.name} is billed line by line. These go on every ${st.name} invoice and quote, with the county and city lines below and the 911 fee per line; the state's single percentage in the table further down is not used.`}
                action={canEdit ? <Button onClick={() => setAdding(st.state)}>Add a surcharge</Button> : undefined}
              />
              <DataTable columns={columns(false)} rows={[...federal, ...stateRows]} rowKey={(r) => r.id} empty="None" />
            </Card>

            <Card>
              <CardHeader
                title={`${st.name}: by county`}
                subtitle="The line for the county an account is billed in — what the county, and any transit authority, adds to the state rate"
                action={<Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Find a county…" className="w-48" />}
              />
              <DataTable
                columns={columns(true)}
                rows={counties}
                rowKey={(r) => r.id}
                paginate={`tax-counties-${st.state}`}
                empty={needle ? 'No county by that name' : 'No counties loaded'}
              />
            </Card>

            <Card>
              <CardHeader
                title={`${st.name}: by city`}
                subtitle={
                  cities.length
                    ? 'Charged to accounts whose billing city matches'
                    : `No ${st.name} city has a surcharge in the table. Add one here if a city you serve levies its own, and it will go on the bills of accounts in that city.`
                }
              />
              {cities.length > 0 && <DataTable columns={columns(true)} rows={cities} rowKey={(r) => r.id} empty="None" />}
            </Card>
          </div>
        );
      })}

      {editing && <SurchargeEditor row={editing} onClose={() => setEditing(null)} />}
      {adding && <SurchargeAdder state={adding} counties={rows.filter((r) => r.state === adding && r.level === 'county').map((r) => r.jurisdiction)} onClose={() => setAdding(null)} />}
    </>
  );
}

function VerifiedBox({ checked, onChange, last }: { checked: boolean; onChange: (v: boolean) => void; last: string }) {
  return (
    <div
      className={cx(
        'mt-4 rounded-lg border px-3 py-2.5',
        checked
          ? 'border-emerald-200 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950'
          : 'border-slate-200 bg-slate-50 dark:border-neutral-800 dark:bg-neutral-950',
      )}
    >
      <Toggle checked={checked} onChange={onChange} label="I checked this against a current source" />
      <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">{last}</p>
    </div>
  );
}

function SurchargeEditor({ row, onClose }: { row: Surcharge; onClose: () => void }) {
  const perLine = row.kind === 'per_line';
  const [form, setForm] = useState({
    name: row.name,
    rate: perLine ? (row.rate / 100).toFixed(2) : String(row.rate),
    applies_to_pct: String(row.applies_to_pct),
    enabled: Boolean(row.enabled),
    note: row.note,
    verified: false,
  });
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));

  const save = useAction({
    request: () =>
      put(`/platform/tax-surcharges/${row.id}`, {
        name: form.name,
        rate: perLine ? Math.round(Number(form.rate) * 100) : Number(form.rate),
        ...(perLine ? {} : { applies_to_pct: Number(form.applies_to_pct) }),
        enabled: form.enabled,
        note: form.note,
        verified: form.verified,
      }),
    invalidate: [['tax-surcharges'], ['tax-places'], ['quote-options']],
    success: form.verified ? `${row.name} saved and marked verified` : `${row.name} saved`,
    onDone: onClose,
  });
  const remove = useAction({
    request: () => del(`/platform/tax-surcharges/${row.id}`),
    invalidate: [['tax-surcharges'], ['tax-places']],
    success: `${row.name} removed`,
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={row.name}
      description={`${OWED_TO[row.level]}${row.jurisdiction ? ` · ${row.jurisdiction}` : ''} · changes apply to invoices and quotes made from now on, never to one already issued`}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <div className="flex gap-2">
            <Button onClick={onClose}>Cancel</Button>
            {row.seed_rate === null && (
              <Button
                variant="danger"
                disabled={remove.isPending}
                onClick={() => window.confirm(`Remove ${row.name}? It stops being charged from the next invoice.`) && remove.mutate(undefined)}
              >
                Remove
              </Button>
            )}
          </div>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </div>
      }
    >
      <ErrorNote error={save.error ?? remove.error} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name" hint="How the line reads on the invoice" className="sm:col-span-2">
          <Input value={form.name} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label={perLine ? 'Amount per line' : 'Rate %'} hint={perLine ? 'Dollars per seat, per month' : undefined}>
          <Input type="number" step={perLine ? '0.01' : '0.001'} min={0} value={form.rate} onChange={(e) => set({ rate: e.target.value })} />
        </Field>
        {!perLine && (
          <Field label="Charged on % of the bill" hint="100 for a tax on the whole bill; 64.9 is the FCC's interstate share for VoIP">
            <Input type="number" step="0.1" min={0} max={100} value={form.applies_to_pct} onChange={(e) => set({ applies_to_pct: e.target.value })} />
          </Field>
        )}
      </div>
      {row.seed_rate !== null && Number(form.rate) !== (perLine ? row.seed_rate / 100 : row.seed_rate) && (
        <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">
          The published figure is {perLine ? money(row.seed_rate) : `${row.seed_rate}%`}. A rate you set is kept as you set it when the
          published one changes.
        </p>
      )}
      <Field label="Source" className="mt-3" hint="Where the figure came from, for whoever reviews it next">
        <textarea rows={3} value={form.note} onChange={(e) => set({ note: e.target.value })} className={TEXTAREA} />
      </Field>
      <div className="mt-3">
        <Toggle checked={form.enabled} onChange={(v) => set({ enabled: v })} label="Charge this on invoices" />
      </div>
      <VerifiedBox
        checked={form.verified}
        onChange={(v) => set({ verified: v })}
        last={
          row.verified_at
            ? `Last verified by ${row.verified_by} on ${dateTime(row.verified_at)}. Changing the rate clears that unless you tick this.`
            : 'Never verified here. Leave this off if you are only fixing a typo.'
        }
      />
    </Modal>
  );
}

function SurchargeAdder({ state, counties, onClose }: { state: string; counties: string[]; onClose: () => void }) {
  const [form, setForm] = useState({ level: 'city', jurisdiction: '', name: '', kind: 'percent', rate: '', note: '' });
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const perLine = form.kind === 'per_line';

  const save = useAction({
    request: () =>
      post('/platform/tax-surcharges', {
        state,
        level: form.level,
        ...(form.level === 'state' ? {} : { jurisdiction: form.jurisdiction }),
        name: form.name,
        kind: form.kind,
        rate: perLine ? Math.round(Number(form.rate) * 100) : Number(form.rate),
        note: form.note,
      }),
    invalidate: [['tax-surcharges'], ['tax-places']],
    success: 'Surcharge added',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title="Add a surcharge"
      description="A line of its own on the invoices it applies to, from the next invoice made"
      footer={
        <div className="flex w-full justify-between gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending || !form.name || form.rate === ''} onClick={() => save.mutate(undefined)}>
            {save.isPending ? 'Adding…' : 'Add'}
          </Button>
        </div>
      }
    >
      <ErrorNote error={save.error} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Charged to">
          <Select value={form.level} onChange={(e) => set({ level: e.target.value, jurisdiction: '' })}>
            <option value="city">Accounts in one city</option>
            <option value="county">Accounts in one county</option>
            <option value="state">Every account in {state}</option>
          </Select>
        </Field>
        {form.level === 'county' && (
          <Field label="County">
            <Select value={form.jurisdiction} onChange={(e) => set({ jurisdiction: e.target.value })}>
              <option value="">Choose…</option>
              {counties.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </Select>
          </Field>
        )}
        {form.level === 'city' && (
          <Field label="City" hint="As it is written on the account's billing city">
            <Input value={form.jurisdiction} onChange={(e) => set({ jurisdiction: e.target.value })} placeholder="Steubenville" />
          </Field>
        )}
        <Field label="Name" hint="How the line reads on the invoice" className="sm:col-span-2">
          <Input value={form.name} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label="Charged as">
          <Select value={form.kind} onChange={(e) => set({ kind: e.target.value })}>
            <option value="percent">A percentage of the bill</option>
            <option value="per_line">An amount per line, per month</option>
          </Select>
        </Field>
        <Field label={perLine ? 'Amount per line ($)' : 'Rate %'}>
          <Input type="number" step={perLine ? '0.01' : '0.001'} min={0} value={form.rate} onChange={(e) => set({ rate: e.target.value })} />
        </Field>
      </div>
      <Field label="Source" className="mt-3" hint="Where the figure came from, for whoever reviews it next">
        <textarea rows={2} value={form.note} onChange={(e) => set({ note: e.target.value })} className={TEXTAREA} />
      </Field>
    </Modal>
  );
}

// ---------------------------------------------------- on an account/quote ---

type Places = {
  state: string;
  itemised: boolean;
  counties: { name: string; rate: number }[];
  cities: string[];
  /** The counties the address could be in: one, or several when a ZIP straddles a line. */
  zip_counties: string[];
  /** For an existing account: what an invoice works out when no county is chosen, and from what. */
  resolved: { county: string; source: string } | null;
};

/** A ZIP code at the end of an address, as the server reads one. */
const zipOf = (address: string) => /\b(\d{5})(?:-\d{4})?\s*(?:,?\s*(?:US|USA|United States))?\s*$/.exec((address ?? '').trim())?.[1] ?? '';

/**
 * County and city, for a state billed line by line -- nothing at all for any
 * other state. The county is worked out from the address's ZIP code when the
 * ZIP is in one county; when it is in two, both are offered first and
 * somebody chooses, because the wrong county is the wrong tax.
 */
export function TaxPlaceFields({
  state,
  address = '',
  tenantId,
  county,
  city,
  onChange,
}: {
  state: string;
  address?: string;
  /** An account that exists: its verified 911 address is believed before the typed one, as on its invoice. */
  tenantId?: number;
  county: string;
  city: string;
  onChange: (patch: { billing_county?: string; billing_city?: string }) => void;
}) {
  const zip = zipOf(address);
  const { data } = useQuery({
    queryKey: ['tax-places', state, zip, tenantId ?? null],
    queryFn: () =>
      api<Places>(`/platform/tax-places?state=${encodeURIComponent(state)}${zip ? `&zip=${zip}` : ''}${tenantId ? `&tenantId=${tenantId}` : ''}`),
    enabled: Boolean(state),
  });
  const counties = useMemo(() => data?.counties ?? [], [data]);
  if (!state || !data?.itemised || !counties.length) return null;

  const likely = data.zip_counties;
  const auto = data.resolved ? data.resolved.county : likely.length === 1 ? likely[0] : '';
  const from = data.resolved?.source ?? (zip ? `ZIP ${zip}` : '');
  const rest = counties.filter((c) => !likely.includes(c.name));
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field
        label="County"
        hint={
          county
            ? 'Decides the county surcharge on the invoice'
            : auto
              ? `${auto} County will be charged, from the ${from.replace(/^ZIP (\d+)$/, 'ZIP $1 of the address')}`
              : likely.length > 1
                ? `The address is in ${likely.join(' or ')} — choose which, or no county surcharge is charged`
                : 'Not set: no county surcharge is charged until one is chosen'
        }
      >
        <Select value={county} onChange={(e) => onChange({ billing_county: e.target.value })}>
          <option value="">{auto ? `Worked out — ${auto}` : 'Not set'}</option>
          {likely.length > 0 && (
            <optgroup label="From the address">
              {counties
                .filter((c) => likely.includes(c.name))
                .map((c) => (
                  <option key={c.name} value={c.name}>
                    {c.name} — {c.rate}%
                  </option>
                ))}
            </optgroup>
          )}
          <optgroup label={likely.length ? 'Other counties' : 'Counties'}>
            {rest.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name} — {c.rate}%
              </option>
            ))}
          </optgroup>
        </Select>
      </Field>
      <Field label="City" hint={data.cities.length ? 'Decides any city surcharge' : 'For a city surcharge, where a city has one — none does yet'}>
        <Input list={`tax-cities-${state}`} value={city} onChange={(e) => onChange({ billing_city: e.target.value })} placeholder="Optional" />
        <datalist id={`tax-cities-${state}`}>
          {data.cities.map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
      </Field>
    </div>
  );
}

// ------------------------------------------------------------- on a bill ---

export type TaxLine = {
  code: string;
  level: string;
  name: string;
  kind: 'percent' | 'per_line';
  rate: number;
  applies_to_pct: number;
  quantity: number;
  amount_cents: number;
};

/** One surcharge line's label: the name, and the rate it was charged at. */
export const taxLineLabel = (l: TaxLine) =>
  l.kind === 'per_line'
    ? `${l.name} (${money(l.rate)} × ${l.quantity})`
    : `${l.name} (${l.rate}%${l.applies_to_pct !== 100 ? ` of ${l.applies_to_pct}%` : ''})`;
