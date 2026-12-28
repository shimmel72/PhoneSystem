import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { patch, post, useAction } from '../lib/hooks';
import { date, phone } from '../lib/format';
import { Badge, Button, ErrorNote, Field, Input, LoadingBlock, Modal, StatusDot, statusTone } from './ui';

/**
 * Cancelling and reactivating an account, and the contract it carries.
 *
 * Shared by the Customers list and the account's own Settings page, so the
 * two cannot describe a cancellation differently.
 */

/** The parts of an account row these screens read. */
export type AccountRecord = {
  id: number;
  name: string;
  status: string;
  cancelled_on?: string | null;
  cancel_reason?: string;
  cancelled_by?: string;
  contract_start?: string | null;
  contract_term_months?: number | null;
  contract_renews_on?: string | null;
  /** Months it renews for by itself when the term is up; null when it does not. */
  contract_renew_months?: number | null;
  contract_state?: 'none' | 'monthly' | 'in_term' | 'out_of_term';
  /** The day the term is up, and how many days that is from today. */
  contract_ends_on?: string | null;
  contract_days_left?: number | null;
  trial_ends?: string | null;
  purge_after?: string | null;
};

/** Whether an account's term is up within 90 days, which is when the first reminder goes. */
export const contractEndingSoon = (t: AccountRecord) =>
  t.status !== 'cancelled' && t.contract_state === 'in_term' && (t.contract_days_left ?? Infinity) <= 90;
export const outOfTerm = (t: AccountRecord) => t.status !== 'cancelled' && t.contract_state === 'out_of_term';

/** Said beside an account only when its contract needs somebody: the term is up, or nearly. */
export function ContractBadge({ tenant }: { tenant: AccountRecord }) {
  if (outOfTerm(tenant)) {
    return <Badge tone="warning" title={`The term was up on ${date(tenant.contract_ends_on)}. Service and billing carry on.`}>out of term</Badge>;
  }
  if (!contractEndingSoon(tenant)) return null;
  return (
    <Badge tone="neutral" title={tenant.contract_renew_months ? `Renews by itself for ${tenant.contract_renew_months} months` : 'Does not renew by itself'}>
      {tenant.contract_renew_months ? 'renews' : 'term up'} {date(tenant.contract_ends_on)}
    </Badge>
  );
}

/** The account's status, with the day a cancellation took effect. */
export function AccountStatus({ tenant }: { tenant: AccountRecord }) {
  return (
    <div>
      <Badge tone={statusTone(tenant.status)}>
        <StatusDot tone={statusTone(tenant.status)} />
        {tenant.status}
      </Badge>
      {tenant.status === 'cancelled' && tenant.cancelled_on && (
        <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">from {date(tenant.cancelled_on)}</p>
      )}
      {tenant.status === 'trial' && tenant.trial_ends && (
        <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">trial ends {date(tenant.trial_ends)}</p>
      )}
    </div>
  );
}

/**
 * Cancel an account: what will happen, said before anybody presses the
 * button, then the date and the reason.
 *
 * The numbers and the 911 registrations are named because they are the two
 * things cancelling deliberately does not touch, and the two somebody will
 * otherwise assume went with it.
 */
export function CancelAccountModal({ tenant, onClose }: { tenant: AccountRecord; onClose: () => void }) {
  const [effective, setEffective] = useState('');
  const [reason, setReason] = useState('');

  // The same preview the delete dialog reads: the numbers on the account.
  const { data, isLoading } = useQuery({
    queryKey: ['tenant-deletion', tenant.id],
    queryFn: () => api<any>(`/tenants/${tenant.id}/deletion`),
  });

  const cancel = useAction({
    request: () =>
      api(`/tenants/${tenant.id}/cancel`, {
        method: 'POST',
        body: { effective_date: effective, reason },
        envelope: true,
      }),
    invalidate: [['tenants'], ['tenant'], ['dids'], ['dashboard'], ['tenant-deletion', tenant.id], ['e911-coverage']],
    success: (res: any) => {
      const c = res?.closure ?? {};
      const kept = [
        c.numbers_kept?.length ? `${c.numbers_kept.length} number(s) stay with the account` : '',
        c.e911_registered?.length ? `${c.e911_registered.length} 911 registration(s) are still at the carrier` : '',
      ].filter(Boolean);
      return `${tenant.name} cancelled${kept.length ? ` — ${kept.join('; ')}` : ''}`;
    },
    tone: (res: any) => (res?.closure?.e911_registered?.length ? 'warning' : 'good'),
    onDone: onClose,
  });

  const numbers: { e164: string }[] = data?.numbers_released ?? [];

  return (
    <Modal
      open
      onClose={onClose}
      title={`Cancel ${tenant.name}`}
      description="Service stops; the account and its records stay"
      footer={
        <>
          <Button onClick={onClose}>Keep the account</Button>
          <Button
            variant="danger"
            disabled={cancel.isPending || reason.trim().length < 2}
            onClick={() => cancel.mutate(undefined)}
          >
            {cancel.isPending ? 'Cancelling…' : 'Cancel this account'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={cancel.error} />

        <div>
          <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">What happens</p>
          <ul className="mt-1.5 list-disc space-y-1 pl-5 text-sm text-slate-600 dark:text-neutral-400">
            <li>Its phones stop registering and its numbers stop reaching anything, within a minute.</li>
            <li>Its people can no longer sign in to the portal or the apps. They are told to contact you.</li>
            <li>No new invoice is made after the date below. Invoices already issued stay, and can still be paid.</li>
            <li>Its invoices, payments and call records are kept. You can reactivate it at any time.</li>
          </ul>
        </div>

        {isLoading ? (
          <LoadingBlock />
        ) : (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
            <p>
              <span className="font-medium">Numbers stay with the account until you release or port them.</span>{' '}
              {numbers.length
                ? `It holds ${numbers.length}: ${numbers.map((n) => phone(n.e164)).join(', ')}. The carrier keeps billing for them until then.`
                : 'It holds none.'}
            </p>
            <p className="mt-1.5">
              <span className="font-medium">911 registrations stay until removed.</span> Whatever the carrier
              holds for its phones is not touched; its Emergency page lists each one.
            </p>
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-[200px_1fr]">
          <Field label="Effective from" hint="Empty for today. Today or earlier.">
            <Input type="date" value={effective} onChange={(e) => setEffective(e.target.value)} />
          </Field>
          <Field label="Reason" hint="For whoever reads this later. The customer does not see it.">
            <Input
              value={reason}
              maxLength={300}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Moved to another provider"
            />
          </Field>
        </div>
      </div>
    </Modal>
  );
}

/** Put a cancelled account back in service. */
export function ReactivateAccountModal({ tenant, onClose }: { tenant: AccountRecord; onClose: () => void }) {
  const reactivate = useAction({
    request: () => post(`/tenants/${tenant.id}/reactivate`, {}),
    invalidate: [['tenants'], ['tenant'], ['dids'], ['dashboard'], ['tenant-deletion', tenant.id], ['e911-coverage']],
    success: `${tenant.name} is active again`,
    onDone: onClose,
  });
  return (
    <Modal
      open
      onClose={onClose}
      title={`Reactivate ${tenant.name}`}
      description={tenant.cancelled_on ? `Cancelled from ${date(tenant.cancelled_on)}` : undefined}
      footer={
        <>
          <Button onClick={onClose}>Not now</Button>
          <Button variant="primary" disabled={reactivate.isPending} onClick={() => reactivate.mutate(undefined)}>
            {reactivate.isPending ? 'Reactivating…' : 'Reactivate'}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm text-slate-600 dark:text-neutral-400">
        <ErrorNote error={reactivate.error} />
        {tenant.cancel_reason && (
          <p>
            Reason given: <span className="text-slate-900 dark:text-neutral-100">{tenant.cancel_reason}</span>
          </p>
        )}
        <p>
          It becomes active. Its phones register again and its numbers ring again within a minute, its people
          can sign in, and it is billed again from its next billing day. Numbers or 911 registrations removed
          while it was cancelled stay removed.
        </p>
      </div>
    </Modal>
  );
}

/**
 * The account's status and contract, on its own page.
 *
 * Editable by the platform and the account's reseller; read-only for the
 * account's own administrator, who can see what they signed up to and not
 * change it.
 */
export function ContractPanel({ tenant, canEdit, canCancel }: { tenant: AccountRecord; canEdit: boolean; canCancel: boolean }) {
  const [form, setForm] = useState({
    contract_start: tenant.contract_start ?? '',
    contract_term_months: tenant.contract_term_months ?? '',
    trial_ends: tenant.trial_ends ?? '',
    renews: Boolean(tenant.contract_renew_months),
    contract_renew_months: String(tenant.contract_renew_months || tenant.contract_term_months || 12),
  });
  const [cancelling, setCancelling] = useState(false);
  const [reactivating, setReactivating] = useState(false);

  const save = useAction({
    request: () =>
      patch(`/tenants/${tenant.id}`, {
        contract_start: form.contract_start,
        contract_term_months: form.contract_term_months === '' ? null : Number(form.contract_term_months),
        trial_ends: form.trial_ends,
        contract_renew_months: form.renews ? Number(form.contract_renew_months) : null,
      }),
    invalidate: [['tenant'], ['tenants']],
    success: 'Contract saved',
  });

  const term =
    tenant.contract_term_months == null
      ? 'Not recorded'
      : tenant.contract_term_months === 0
        ? 'Month to month'
        : `${tenant.contract_term_months} months`;

  return (
    <div className="space-y-4 p-5">
      <ErrorNote error={save.error} />

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs text-slate-500 dark:text-neutral-400">Status</p>
          <div className="mt-1">
            <AccountStatus tenant={tenant} />
          </div>
          {tenant.status === 'cancelled' && (
            <p className="mt-1.5 max-w-xl text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
              No service, and nobody here can sign in. Its numbers stay with it until they are released or
              ported, and 911 registrations stay at the carrier until removed.
              {tenant.purge_after && ` Its records are kept; it can be purged from ${date(tenant.purge_after)}.`}
              {tenant.cancel_reason && ` Reason: ${tenant.cancel_reason}.`}
            </p>
          )}
        </div>
        {canCancel &&
          (tenant.status === 'cancelled' ? (
            <Button onClick={() => setReactivating(true)}>Reactivate</Button>
          ) : (
            <Button variant="ghost" onClick={() => setCancelling(true)}>
              Cancel account
            </Button>
          ))}
      </div>

      {canEdit ? (
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Contract start">
            <Input
              type="date"
              value={form.contract_start}
              onChange={(e) => setForm((f) => ({ ...f, contract_start: e.target.value }))}
            />
          </Field>
          <Field label="Term, in months" hint="0 for month to month. Empty if not recorded.">
            <Input
              type="number"
              min={0}
              max={120}
              value={form.contract_term_months}
              onChange={(e) => setForm((f) => ({ ...f, contract_term_months: e.target.value }))}
            />
          </Field>
          <Field label="Trial ends" hint="Shown only. Nothing happens on the day by itself.">
            <Input
              type="date"
              value={form.trial_ends}
              onChange={(e) => setForm((f) => ({ ...f, trial_ends: e.target.value }))}
            />
          </Field>
          <div className="space-y-2 sm:col-span-3">
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={form.renews}
                onChange={(e) => setForm((f) => ({ ...f, renews: e.target.checked }))}
              />
              <span>
                The contract renews by itself when the term is up
                <span className="block text-xs text-slate-500 dark:text-neutral-400">
                  Only when the signed contract says so. It changes the date shown and what the reminders say: no price
                  and no service changes on the day either way.
                </span>
              </span>
            </label>
            {form.renews && (
              <Field label="Renews for, in months" className="max-w-48">
                <Input
                  type="number"
                  min={1}
                  max={120}
                  value={form.contract_renew_months}
                  onChange={(e) => setForm((f) => ({ ...f, contract_renew_months: e.target.value }))}
                />
              </Field>
            )}
          </div>
        </div>
      ) : null}

      <dl className="grid gap-3 text-sm sm:grid-cols-4">
        {[
          ['Contract start', tenant.contract_start ? date(tenant.contract_start) : 'Not recorded'],
          ['Term', term],
          [
            tenant.contract_renew_months ? 'Renews on' : 'Term up on',
            tenant.contract_ends_on
              ? `${date(tenant.contract_ends_on)}${tenant.contract_state === 'out_of_term' ? ' — out of term' : ''}`
              : '—',
          ],
          ['Trial ends', tenant.trial_ends ? date(tenant.trial_ends) : '—'],
        ].map(([k, v]) => (
          <div key={k}>
            <dt className="text-xs text-slate-500 dark:text-neutral-400">{k}</dt>
            <dd className="text-slate-900 dark:text-neutral-100">{v}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-slate-500 dark:text-neutral-400">
        {tenant.contract_renew_months
          ? `It renews by itself for ${tenant.contract_renew_months} month${tenant.contract_renew_months === 1 ? '' : 's'} at a time.`
          : tenant.contract_state === 'out_of_term'
            ? 'The term is up and does not renew by itself. Service and billing carry on as they are.'
            : 'It does not renew by itself. When the term is up, service and billing carry on as they are.'}
      </p>

      {canEdit && (
        <Button
          variant="primary"
          disabled={save.isPending || (form.renews && !(Number(form.contract_renew_months) >= 1))}
          onClick={() => save.mutate(undefined)}
        >
          {save.isPending ? 'Saving…' : 'Save contract'}
        </Button>
      )}

      {cancelling && <CancelAccountModal tenant={tenant} onClose={() => setCancelling(false)} />}
      {reactivating && <ReactivateAccountModal tenant={tenant} onClose={() => setReactivating(false)} />}
    </div>
  );
}
