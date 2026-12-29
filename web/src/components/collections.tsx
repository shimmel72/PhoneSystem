import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { fieldErrors, put, useAction } from '../lib/hooks';
import { date, dateTime } from '../lib/format';
import { Badge, Button, Card, CardHeader, ErrorNote, Field, Input, Select, Toggle } from './ui';

export type CollectionSettings = {
  invoice_emails: boolean;
  invoice_emails_since: string | null;
  remittance: string;
  reminders: boolean;
  reminders_since: string | null;
  reminder_days: number[];
  late_fee: boolean;
  late_fee_since: string | null;
  late_fee_kind: 'fixed' | 'percent';
  late_fee_cents: number;
  late_fee_pct: number;
  late_fee_days: number;
  auto_restrict: boolean;
  auto_restrict_since: string | null;
  restrict_notice_days: number;
  restrict_grace_days: number;
  contract_reminders: boolean;
  contract_customer_emails: boolean;
  contract_words: string;
  mail: { configured: boolean; driver: string; describe: string };
  invoice_emails_env: '' | 'on' | 'off';
  invoice_emails_effective: boolean;
};

export type AccountCollectionsData = {
  restricted: boolean;
  restricted_at: string | null;
  restricted_by?: string;
  restricted_reason?: string;
  notices: { kind: string; step: number; sent: number; created_at: string; detail: string; number: string }[];
  bounce: { address: string; kind: string; detail: string; since: string } | null;
};

/** What each kind of notice is called where staff read the history. */
const NOTICE = {
  reminder: (n: { step: number }) => `Reminder, ${n.step} days past due`,
  late_fee: () => 'Late fee added',
  restrict_notice: () => 'Final notice before restricting calls',
  restricted: () => 'Calling restricted',
} as Record<string, (n: { step: number }) => string>;

/** The emergency and relay numbers a restriction never touches, said the same way everywhere. */
export const STILL_CONNECT = '911, 933, 988 and 711';

/**
 * The platform's collections settings: emailing invoices with a PDF, how to
 * pay, past-due reminders, a late fee and restricting calling. Everything
 * starts off, and each switch acts only on invoices issued from the day it is
 * turned on -- said beside it, so nobody expects it to chase last year.
 */
export function CollectionsSettings() {
  const { data } = useQuery({
    queryKey: ['collections-settings'],
    queryFn: () => api<CollectionSettings>('/billing/collections/settings'),
  });
  const [form, setForm] = useState<CollectionSettings | null>(null);
  const [days, setDays] = useState('');
  const [fee, setFee] = useState('');
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!data) return;
    setForm(data);
    setDays(data.reminder_days.join(', '));
    setFee(data.late_fee_kind === 'fixed' ? (data.late_fee_cents / 100).toFixed(2) : String(data.late_fee_pct));
  }, [data]);

  const save = useAction({
    request: () => {
      const f = form!;
      const typed = Number(fee.replace(/[$,%\s]/g, ''));
      return put('/billing/collections/settings', {
        invoice_emails: f.invoice_emails,
        remittance: f.remittance,
        reminders: f.reminders,
        reminder_days: days.split(/[\s,]+/).filter(Boolean).map(Number),
        late_fee: f.late_fee,
        late_fee_kind: f.late_fee_kind,
        ...(f.late_fee_kind === 'fixed'
          ? { late_fee_cents: Number.isFinite(typed) ? Math.round(typed * 100) : 0 }
          : { late_fee_pct: Number.isFinite(typed) ? typed : 0 }),
        late_fee_days: f.late_fee_days,
        auto_restrict: f.auto_restrict,
        restrict_notice_days: f.restrict_notice_days,
        restrict_grace_days: f.restrict_grace_days,
        contract_reminders: f.contract_reminders,
        contract_customer_emails: f.contract_customer_emails,
        contract_words: f.contract_words,
      });
    },
    invalidate: [['collections-settings']],
    success: 'Collections settings saved',
  });
  const errors = fieldErrors(save.error);

  if (!data || !form) return null;
  const set = <K extends keyof CollectionSettings>(key: K, value: CollectionSettings[K]) => setForm((f) => ({ ...f!, [key]: value }));
  const on = [data.invoice_emails_effective && 'invoice emails', data.reminders && 'reminders', data.late_fee && 'late fee', data.auto_restrict && 'restricting calls', data.contract_customer_emails && 'telling customers about contract terms'].filter(Boolean);
  const since = (d: string | null) => (d ? `On since ${date(d)}: invoices issued from that day.` : 'Applies to invoices issued from the day it is turned on.');

  return (
    <Card className="mb-6">
      <CardHeader
        title="Collections"
        subtitle={on.length ? `On: ${on.join(', ')}` : 'Off — invoices are not emailed with a PDF, nobody is reminded, charged a late fee or restricted'}
        action={<Button size="sm" onClick={() => setShown((s) => !s)}>{shown ? 'Hide settings' : 'Settings'}</Button>}
      />
      {shown && (
        <div className="space-y-6 px-5 py-4 text-sm">
          {!data.mail.configured && (
            <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-300">
              No mail is set up on this server ({data.mail.describe}), so nothing below can be emailed. Reminders wait
              for mail, and no account is restricted without a notice that was delivered.
            </p>
          )}

          <section className="space-y-3">
            <Toggle checked={form.invoice_emails} onChange={(v) => set('invoice_emails', v)} label="Email each new invoice with a PDF" />
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              {data.invoice_emails_env
                ? `INVOICE_EMAILS=${data.invoice_emails_env === 'on' ? 'true' : 'false'} in the server's settings file decides this, and overrides the switch here.`
                : since(data.invoice_emails_since)}
            </p>
            <Field
              label="How to pay"
              hint="Printed on the PDF and in invoice emails and reminders, for accounts the platform bills. Bank details, a mailing address for cheques — never a password."
            >
              <textarea
                className="block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm dark:border-neutral-700 dark:bg-neutral-950"
                rows={3}
                maxLength={2000}
                value={form.remittance}
                onChange={(e) => set('remittance', e.target.value)}
              />
            </Field>
          </section>

          <section className="space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
            <Toggle checked={form.reminders} onChange={(v) => set('reminders', v)} label="Remind accounts of past-due invoices" />
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              {since(data.reminders_since)} Each reminder is sent once. They stop when the invoice is paid, when the account's credit
              covers it, or when the account is cancelled.
            </p>
            <Field label="Days past due" hint="Up to six, separated by commas" error={errors.reminder_days}>
              <Input className="max-w-xs" value={days} onChange={(e) => setDays(e.target.value)} />
            </Field>
          </section>

          <section className="space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
            <Toggle checked={form.late_fee} onChange={(v) => set('late_fee', v)} label="Add a late fee" />
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              {since(data.late_fee_since)} Once per invoice, as a one-time charge on the account's next invoice, not taxed. It can be
              removed from the account's charges before that invoice is made.
            </p>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Kind">
                <Select value={form.late_fee_kind} onChange={(e) => set('late_fee_kind', e.target.value as 'fixed' | 'percent')}>
                  <option value="fixed">A fixed amount</option>
                  <option value="percent">A percentage of what is owed</option>
                </Select>
              </Field>
              <Field label={form.late_fee_kind === 'fixed' ? 'Amount ($)' : 'Percent'} error={errors.late_fee_cents ?? errors.late_fee_pct}>
                <Input inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value)} />
              </Field>
              <Field label="Days past due" error={errors.late_fee_days}>
                <Input type="number" min={1} value={form.late_fee_days} onChange={(e) => set('late_fee_days', Number(e.target.value))} />
              </Field>
            </div>
          </section>

          <section className="space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
            <Toggle checked={form.auto_restrict} onChange={(v) => set('auto_restrict', v)} label="Restrict outgoing calls of accounts that do not pay" />
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              {since(data.auto_restrict_since)} A final notice is emailed first; calls out are restricted only if it was delivered, and
              only after the days given. {STILL_CONNECT} always connect, and calls in and voicemail keep working,
              except that a call sent on to an outside number does not go there. Lifted on its own once the account has paid.
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Final notice, days past due" error={errors.restrict_notice_days}>
                <Input type="number" min={1} value={form.restrict_notice_days} onChange={(e) => set('restrict_notice_days', Number(e.target.value))} />
              </Field>
              <Field label="Restrict, days after the notice" error={errors.restrict_grace_days}>
                <Input type="number" min={1} value={form.restrict_grace_days} onChange={(e) => set('restrict_grace_days', Number(e.target.value))} />
              </Field>
            </div>
          </section>

          <section className="space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
            <Toggle checked={form.contract_reminders} onChange={(v) => set('contract_reminders', v)} label="Remind us when a contract term is nearly up" />
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              90, 60 and 30 days before, to the reseller's support address, and to ALERT_EMAIL for accounts the platform
              provides. The start and term are on each account under Settings, Status and contract.
            </p>
            <Toggle
              checked={form.contract_customer_emails}
              onChange={(v) => set('contract_customer_emails', v)}
              label="Tell the customer too"
            />
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              To the account's billing contact on the same days, starting with every contract that has 90 days or less to
              run when you turn this on. Never to a wholesale reseller's customers: their contract is with the reseller.
            </p>
            <Field
              label="What the customer is told"
              error={errors.contract_words}
              hint="Follows the date, and whether the contract renews by itself. The law often says what must be said about a contract that renews: have your lawyer write this."
            >
              <textarea
                className="block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm dark:border-neutral-700 dark:bg-neutral-950"
                rows={3}
                maxLength={2000}
                value={form.contract_words}
                onChange={(e) => set('contract_words', e.target.value)}
              />
            </Field>
          </section>

          <ErrorNote error={save.error} />
          <div className="flex justify-end">
            <Button needs="PUT /api/billing/collections/settings" variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
              {save.isPending ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}

/**
 * One account's collections: whether its outgoing calls are restricted,
 * whether its billing email is bouncing, and what reminders it has had.
 *
 * `manage` is whoever bills the account, and may restrict or lift it. The
 * account itself sees this only when there is something to tell it.
 */
export function AccountCollections({ tenantId, manage = false }: { tenantId?: number; manage?: boolean }) {
  const key = tenantId ?? 'own';
  const { data } = useQuery({
    queryKey: ['collections-account', key],
    queryFn: () => api<AccountCollectionsData>(`/billing/collections/account${tenantId ? qs({ tenantId }) : ''}`),
  });
  const [reason, setReason] = useState('');
  const [notify, setNotify] = useState(true);
  const change = useAction({
    request: (restricted: boolean) =>
      put(`/billing/collections/account/${tenantId}/restriction`, restricted ? { restricted, notify, ...(reason.trim() ? { reason: reason.trim() } : {}) } : { restricted }),
    invalidate: [['collections-account'], ['tenants']],
    success: (_d: unknown, restricted: boolean) =>
      restricted ? 'Outgoing calls restricted — the phones have it within a minute' : 'Restriction lifted — calls out work again within a minute',
  });

  if (!data) return null;
  const quiet = !data.restricted && !data.bounce;
  if (!manage && quiet) return null;

  return (
    <Card className="mb-6">
      <CardHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            Calling and collections
            {data.restricted && <Badge tone="critical">outgoing calls restricted</Badge>}
            {data.bounce && <Badge tone="warning">{data.bounce.kind === 'complaint' ? 'billing email marked as spam' : 'billing email is bouncing'}</Badge>}
          </span>
        }
        subtitle={
          data.restricted
            ? `Since ${dateTime(data.restricted_at)}. Calls to outside numbers are refused with a short recording. ${STILL_CONNECT} still connect, and calls in and voicemail work as usual, except that a call sent on to an outside number does not go there.`
            : 'Outgoing calls are not restricted.'
        }
      />
      <div className="space-y-4 px-5 py-4 text-sm">
        {data.restricted && !manage && (
          <p className="text-slate-700 dark:text-neutral-300">
            Paying what is past due lifts the restriction — on its own once the payment is recorded.
          </p>
        )}
        {data.restricted && manage && data.restricted_reason && (
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {data.restricted_reason} — {data.restricted_by === 'auto' ? 'restricted by the collections run' : `by ${data.restricted_by}`}
          </p>
        )}
        {data.bounce && (
          <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-300">
            {data.bounce.kind === 'complaint'
              ? `Somebody at ${data.bounce.address} marked an email from here as spam on ${dateTime(data.bounce.since)}. The mail service may stop delivering there — `
              : `Mail to ${data.bounce.address} was refused on ${dateTime(data.bounce.since)}: ${data.bounce.detail || 'the address does not take mail'}. Invoices and reminders are not reaching the account — `}
            {manage ? 'correct its billing email' : 'correct the billing email in your account details'}.
          </p>
        )}
        {manage && (
          <div className="flex flex-wrap items-end gap-3">
            {data.restricted ? (
              <Button needs="PUT /api/billing/collections/account/:tenantId/restriction" disabled={change.isPending} onClick={() => change.mutate(false)}>
                Lift the restriction
              </Button>
            ) : (
              <>
                <Field label="Reason" hint="Seen by staff, not the account" className="min-w-56 flex-1">
                  <Input value={reason} maxLength={200} placeholder="Restricted by staff for non-payment" onChange={(e) => setReason(e.target.value)} />
                </Field>
                <label className="flex items-center gap-2 pb-2 text-xs">
                  <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
                  Email the account
                </label>
                <Button needs="PUT /api/billing/collections/account/:tenantId/restriction"
                  variant="danger"
                  disabled={change.isPending}
                  onClick={() =>
                    confirm(`Restrict this account's outgoing calls? ${STILL_CONNECT} still connect, and calls in and voicemail keep working, except that a call sent on to an outside number does not go there.`) &&
                    change.mutate(true)
                  }
                >
                  Restrict outgoing calls
                </Button>
              </>
            )}
          </div>
        )}
        {manage && data.notices.length > 0 && (
          <ul className="space-y-1 text-xs text-slate-600 dark:text-neutral-400">
            {data.notices.slice(0, 10).map((n, i) => (
              <li key={i}>
                {dateTime(n.created_at)} · {n.number} · {(NOTICE[n.kind] ?? (() => n.kind))(n)}
                {n.kind !== 'late_fee' && n.kind !== 'restricted' && !n.sent ? ` — not sent: ${n.detail}` : ''}
              </li>
            ))}
          </ul>
        )}
        {manage && quiet && !data.notices.length && (
          <p className="text-xs text-slate-500 dark:text-neutral-400">No reminders or notices yet.</p>
        )}
      </div>
    </Card>
  );
}
