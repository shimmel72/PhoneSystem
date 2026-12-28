import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { del, fieldErrors, post, useAction } from '../lib/hooks';
import { date, money, number } from '../lib/format';
import { Badge, Button, Card, CardHeader, ErrorNote, Field, Input, Modal, Select } from './ui';

type Charge = {
  id: number;
  description: string;
  quantity: number;
  unit_cents: number;
  amount_cents: number;
  taxable: boolean;
  wholesale_cents?: number; // only to those who price
  pending: boolean;
  invoice_number: string | null;
  created_at: string;
  created_by: string;
};

type Credit = {
  id: number;
  amount_cents: number;
  remaining_cents: number;
  used_cents: number;
  returned_cents?: number;
  undone_cents?: number;
  reason: string;
  funded_by?: 'platform' | 'reseller' | 'customer'; // not shown to the account
  created_at: string;
};

/** Money sent back to a customer, as whoever bills them wrote it down. */
type Returned = {
  id: number;
  credit_id: number;
  amount_cents: number; // minus when it takes an earlier one back
  returned_on: string;
  method: string;
  reference: string;
  undoes_id: number | null;
  undone: boolean;
};

const HOW: [string, string][] = [
  ['check', 'Cheque'],
  ['transfer', 'Bank transfer'],
  ['ach', 'ACH'],
  ['card', 'Card, refunded elsewhere'],
  ['cash', 'Cash'],
  ['other', 'Other'],
];
const how = (method: string) => HOW.find(([k]) => k === method)?.[1] ?? method;

/** Everything that shows a bill, so a change here is seen everywhere it matters. */
const FRESH = [['charges'], ['credits'], ['usage'], ['invoices'], ['invoice']];

/** "12.50" -> 1250. Not a number, or nothing, is null. */
const toCents = (typed: string) => {
  const n = Number(String(typed).replace(/[$,\s]/g, ''));
  return typed.trim() === '' || !Number.isFinite(n) ? null : Math.round(n * 100);
};

/**
 * An account's one-time charges and credit: what waits for its next invoice
 * besides the month's service, and what has already been billed.
 *
 * `manage` is whoever bills the account, and adds and removes; without it
 * this only shows -- which is what the account itself sees on its Billing
 * page, where it says nothing at all until there is something to say.
 */
export function AccountCharges({ tenantId, manage = false }: { tenantId?: number; manage?: boolean }) {
  const key = tenantId ?? 'own';
  const query = tenantId ? qs({ tenantId }) : '';
  const [adding, setAdding] = useState<'charge' | 'credit' | null>(null);
  const [returning, setReturning] = useState<Credit | null>(null);

  const { data: charges = [] } = useQuery({
    queryKey: ['charges', key],
    queryFn: () => api<Charge[]>(`/billing/charges${query}`),
  });
  const { data: credit } = useQuery({
    queryKey: ['credits', key],
    queryFn: () => api<{ credits: Credit[]; balance_cents: number; returns?: Returned[] }>(`/billing/credits${query}`),
  });
  const credits = credit?.credits ?? [];

  const remove = useAction({
    request: (c: Charge) => del(`/billing/charges/${c.id}`),
    invalidate: FRESH,
    success: 'Charge removed',
  });

  const returns = credit?.returns ?? [];
  const undoReturn = useAction({
    request: (r: Returned) => post(`/billing/credits/${r.credit_id}/returns/${r.id}/undo`, {}),
    invalidate: FRESH,
    success: 'Undone. The money is held as their credit again',
  });

  const waiting = charges.filter((c) => c.pending);
  const billed = charges.filter((c) => !c.pending);
  if (!manage && !charges.length && !credits.length) return null;

  return (
    <Card className="mb-6">
      <CardHeader
        title="One-time charges and credit"
        subtitle="A charge waits for the account's next invoice and is billed on it once. Credit comes off the next invoice before tax, never below zero, and what is left waits for the one after."
        action={
          manage && (
            <div className="flex shrink-0 gap-2">
              <Button needs="POST /api/billing/charges" size="sm" onClick={() => setAdding('charge')}>Add a charge</Button>
              <Button needs="POST /api/billing/credits" size="sm" onClick={() => setAdding('credit')}>Give credit</Button>
            </div>
          )
        }
      />
      <div className="grid gap-6 px-5 py-4 lg:grid-cols-2">
        <section>
          <h4 className="mb-2 text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
            On the next invoice
          </h4>
          {waiting.length ? (
            <ul className="divide-y divide-slate-100 text-sm dark:divide-neutral-800">
              {waiting.map((c) => (
                <li key={c.id} className="flex items-center justify-between gap-3 py-2">
                  <span className="min-w-0">
                    <span className="block truncate text-slate-900 dark:text-neutral-100">
                      {c.description}
                      {c.quantity > 1 && <span className="text-slate-500 dark:text-neutral-400"> × {number(c.quantity)}</span>}
                    </span>
                    <span className="text-xs text-slate-500 dark:text-neutral-400">
                      added {date(c.created_at)}
                      {c.taxable ? '' : ' · not taxed'}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    <span className="tnum">{money(c.amount_cents)}</span>
                    {manage && (
                      <Button needs="DELETE /api/billing/charges/:id"
                        size="sm"
                        variant="ghost"
                        disabled={remove.isPending}
                        onClick={() => confirm(`Remove “${c.description}”? It will not be billed.`) && remove.mutate(c)}
                      >
                        Remove
                      </Button>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-slate-500 dark:text-neutral-400">No one-time charges are waiting.</p>
          )}
          {billed.length > 0 && (
            <>
              <h4 className="mt-4 mb-2 text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
                Already billed
              </h4>
              <ul className="space-y-1 text-xs text-slate-600 dark:text-neutral-400">
                {billed.slice(0, 10).map((c) => (
                  <li key={c.id} className="flex justify-between gap-3">
                    <span className="min-w-0 truncate">
                      {c.description}
                      {c.quantity > 1 ? ` × ${number(c.quantity)}` : ''} · on {c.invoice_number}
                    </span>
                    <span className="tnum shrink-0">{money(c.amount_cents)}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>

        <section>
          <h4 className="mb-2 flex items-center justify-between gap-2 text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
            <span>Credit</span>
            <span className="tnum text-sm font-semibold tracking-normal text-slate-900 normal-case dark:text-neutral-100">
              {money(credit?.balance_cents ?? 0)} to use
            </span>
          </h4>
          {credits.length ? (
            <ul className="divide-y divide-slate-100 text-sm dark:divide-neutral-800">
              {credits.map((c) => (
                <li key={c.id} className="flex items-center justify-between gap-3 py-2">
                  <span className="min-w-0">
                    <span className="block truncate text-slate-900 dark:text-neutral-100">{c.reason}</span>
                    <span className="text-xs text-slate-500 dark:text-neutral-400">
                      {money(c.amount_cents)} {c.funded_by === 'customer' ? 'paid by them, kept' : 'given'} {date(c.created_at)}
                      {c.used_cents > 0 && ` · ${money(c.used_cents)} used`}
                      {!!c.returned_cents && ` · ${money(c.returned_cents)} returned`}
                      {!!c.undone_cents && ` · ${money(c.undone_cents)} was a payment since undone`}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    {manage && c.funded_by === 'customer' && c.remaining_cents > 0 && (
                      <Button needs="POST /api/billing/credits/:id/return" size="sm" variant="ghost" onClick={() => setReturning(c)}>
                        Money returned
                      </Button>
                    )}
                    {c.remaining_cents > 0 ? (
                      <span className="tnum">{money(c.remaining_cents)}</span>
                    ) : (
                      <Badge tone="neutral">{c.used_cents > 0 ? 'used' : c.returned_cents ? 'returned' : c.undone_cents ? 'undone' : 'used'}</Badge>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-slate-500 dark:text-neutral-400">No credit has been given.</p>
          )}
          {manage && returns.length > 0 && (
            <>
              <h4 className="mt-4 mb-2 text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
                Money returned to them
              </h4>
              <ul className="space-y-1 text-xs text-slate-600 dark:text-neutral-400">
                {returns.slice(0, 20).map((r) => (
                  <li key={r.id} className="flex items-center justify-between gap-3">
                    <span className="min-w-0 truncate">
                      {r.undoes_id ? 'Taken back: ' : ''}
                      {date(r.returned_on)} · {how(r.method)}
                      {r.reference ? ` · ${r.reference}` : ''}
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      {!r.undoes_id && !r.undone && (
                        <Button needs="POST /api/billing/credits/:id/returns/:returnId/undo"
                          size="sm"
                          variant="ghost"
                          disabled={undoReturn.isPending}
                          onClick={() =>
                            confirm(`Undo this record of ${money(r.amount_cents)} returned? The money becomes their credit again and pays what they owe.`) &&
                            undoReturn.mutate(r)
                          }
                        >
                          Undo
                        </Button>
                      )}
                      <span className="tnum">{money(r.amount_cents)}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      </div>
      <div className="px-5 pb-4">
        <ErrorNote error={remove.error ?? undoReturn.error} />
      </div>
      {adding === 'charge' && tenantId && <AddCharge tenantId={tenantId} onClose={() => setAdding(null)} />}
      {adding === 'credit' && tenantId && <GiveCredit tenantId={tenantId} onClose={() => setAdding(null)} />}
      {returning && <MoneyReturned credit={returning} onClose={() => setReturning(null)} />}
    </Card>
  );
}

/** Writes down money sent back to a customer who had paid too much. It sends nothing. */
function MoneyReturned({ credit, onClose }: { credit: Credit; onClose: () => void }) {
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const [form, setForm] = useState({ amount: (credit.remaining_cents / 100).toFixed(2), on: today, method: 'check', reference: '' });
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));
  const cents = toCents(form.amount);
  const save = useAction({
    request: () =>
      post(`/billing/credits/${credit.id}/return`, {
        amount_cents: cents ?? 0, returned_on: form.on, method: form.method, reference: form.reference.trim(),
      }),
    invalidate: FRESH,
    success: 'Recorded',
    onDone: onClose,
  });
  const errors = fieldErrors(save.error);
  return (
    <Modal
      open
      onClose={onClose}
      title="Money returned to the customer"
      description="Records a refund you have already sent, so the same money is not also taken off their next bill. The portal does not send it."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending || !cents || cents <= 0 || !form.on} onClick={() => save.mutate(undefined)}>
            {save.isPending ? 'Recording…' : cents ? `Record ${money(cents)} returned` : 'Record it'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Amount ($)" error={errors.amount_cents} hint={`Up to ${money(credit.remaining_cents)}`}>
            <Input inputMode="decimal" value={form.amount} onChange={(e) => set({ amount: e.target.value })} />
          </Field>
          <Field label="Sent on" error={errors.returned_on}>
            <Input type="date" value={form.on} max={today} onChange={(e) => set({ on: e.target.value })} />
          </Field>
          <Field label="How" error={errors.method}>
            <Select value={form.method} onChange={(e) => set({ method: e.target.value })}>
              {HOW.map(([k, label]) => (
                <option key={k} value={k}>{label}</option>
              ))}
            </Select>
          </Field>
          <Field label="Reference" error={errors.reference} hint="The cheque number or the transfer's id">
            <Input value={form.reference} maxLength={200} onChange={(e) => set({ reference: e.target.value })} />
          </Field>
        </div>
      </div>
    </Modal>
  );
}

function AddCharge({ tenantId, onClose }: { tenantId: number; onClose: () => void }) {
  const { isSuper } = useAuth();
  const [form, setForm] = useState({ description: '', amount: '', quantity: '1', taxable: true, share: '' });
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));
  const unit = toCents(form.amount);
  const quantity = Math.max(1, Math.floor(Number(form.quantity) || 1));
  const share = toCents(form.share);

  const save = useAction({
    request: () =>
      post('/billing/charges', {
        tenant_id: tenantId,
        description: form.description,
        unit_cents: unit ?? 0,
        quantity,
        taxable: form.taxable,
        ...(isSuper && share !== null ? { wholesale_cents: share } : {}),
      }),
    invalidate: FRESH,
    success: 'Charge added — it is billed on the next invoice',
    onDone: onClose,
  });
  const errors = fieldErrors(save.error);

  return (
    <Modal
      open
      onClose={onClose}
      title="Add a one-time charge"
      description="An installation, a handset, a set-up fee. It is billed once, on the account's next invoice, and can be removed until then."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending || !unit || !form.description.trim()} onClick={() => save.mutate(undefined)}>
            {save.isPending ? 'Adding…' : unit ? `Add ${money(unit * quantity)}` : 'Add charge'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <Field label="What it is for" error={errors.description} hint="The customer reads this on their invoice">
          <Input value={form.description} maxLength={200} onChange={(e) => set({ description: e.target.value })} placeholder="Installation" />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Price each ($)" error={errors.unit_cents}>
            <Input inputMode="decimal" value={form.amount} onChange={(e) => set({ amount: e.target.value })} placeholder="150.00" />
          </Field>
          <Field label="How many" error={errors.quantity}>
            <Input type="number" min={1} value={form.quantity} onChange={(e) => set({ quantity: e.target.value })} />
          </Field>
        </div>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={form.taxable} onChange={(e) => set({ taxable: e.target.checked })} />
          <span>
            Taxed
            <span className="block text-xs text-slate-500 dark:text-neutral-400">
              The account's tax is worked out on it like the service. Untick for something that is not taxed where the
              account is, such as installation labour in many states.
            </span>
          </span>
        </label>
        {isSuper && (
          <Field
            label="The platform's share ($, optional)"
            error={errors.wholesale_cents}
            hint="Leave empty and all of it is the platform's. Under Co-Op the reseller earns what is above this, once it is paid."
          >
            <Input inputMode="decimal" value={form.share} onChange={(e) => set({ share: e.target.value })} />
          </Field>
        )}
      </div>
    </Modal>
  );
}

function GiveCredit({ tenantId, onClose }: { tenantId: number; onClose: () => void }) {
  const [form, setForm] = useState({ amount: '', reason: '' });
  const cents = toCents(form.amount);
  const save = useAction({
    request: () => post('/billing/credits', { tenant_id: tenantId, amount_cents: cents ?? 0, reason: form.reason }),
    invalidate: FRESH,
    success: 'Credit given — it comes off the next invoice',
    onDone: onClose,
  });
  const errors = fieldErrors(save.error);

  return (
    <Modal
      open
      onClose={onClose}
      title="Give the account credit"
      description="It comes off the next invoice before tax, never below zero; what is left waits for the invoice after. To use it on an invoice already issued, open that invoice and apply it there."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending || !cents || form.reason.trim().length < 2} onClick={() => save.mutate(undefined)}>
            {save.isPending ? 'Saving…' : cents ? `Give ${money(cents)}` : 'Give credit'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <Field label="Amount ($)" error={errors.amount_cents}>
          <Input inputMode="decimal" value={form.amount} onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))} placeholder="25.00" />
        </Field>
        <Field label="Why" error={errors.reason} hint="The customer reads this on their invoice">
          <Input value={form.reason} maxLength={200} onChange={(e) => setForm((f) => ({ ...f, reason: e.target.value }))} placeholder="Outage on March 3" />
        </Field>
      </div>
    </Modal>
  );
}
