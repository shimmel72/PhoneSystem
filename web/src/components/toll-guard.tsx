import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { patch, post, useAction } from '../lib/hooks';
import { dateTime } from '../lib/format';
import { Badge, Button, ErrorNote, Field, Input, Select } from './ui';

/**
 * The account's daily international and premium limit, on its edit screen.
 *
 * Today's usage against the limit, whether it is blocked, and -- for a
 * reseller administrator or the platform -- the limits themselves and the
 * button that lifts a block. Blank limits follow the platform's; blocking
 * follows the platform's setting unless the account has its own.
 */

type Guard = {
  usage: { day: string; calls: number; minutes: number; cost_cents: number };
  limits: { limit_cents: number; limit_minutes: number; alert_percent: number; auto_block: boolean };
  own: { limit_cents: number | null; limit_minutes: number | null; auto_block: boolean | null };
  blocked: { at: string; reason: string } | null;
  platform: { limit_cents: number; limit_minutes: number; auto_block: boolean };
};

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export function TollGuardSection({ tenantId }: { tenantId: number }) {
  const { user } = useAuth();
  const mayDecide = user?.role === 'super_admin' || user?.role === 'reseller_admin';
  const key = ['toll-guard', tenantId];
  const record = useQuery({ queryKey: key, queryFn: () => api<Guard>(`/tenants/${tenantId}/toll-guard`) });
  const [form, setForm] = useState<{ dollars: string; minutes: string; block: string } | null>(null);
  useEffect(() => {
    if (record.data && !form) {
      const own = record.data.own;
      setForm({
        dollars: own.limit_cents === null ? '' : String(own.limit_cents / 100),
        minutes: own.limit_minutes === null ? '' : String(own.limit_minutes),
        block: own.auto_block === null ? '' : own.auto_block ? 'on' : 'off',
      });
    }
  }, [record.data, form]);

  const bad = (v: string) => v.trim() !== '' && !/^\d+(\.\d{1,2})?$/.test(v.trim());
  const invalid = form ? bad(form.dollars) || (form.minutes.trim() !== '' && !/^\d+$/.test(form.minutes.trim())) : false;
  const save = useAction({
    request: () =>
      patch(`/tenants/${tenantId}/toll-guard`, {
        limit_dollars: form?.dollars.trim() === '' ? null : Number(form?.dollars),
        limit_minutes: form?.minutes.trim() === '' ? null : Number(form?.minutes),
        auto_block: form?.block === '' ? null : form?.block === 'on',
      }),
    invalidate: [key],
    success: 'International limit saved',
  });
  const unblock = useAction({
    request: () => post(`/tenants/${tenantId}/toll-guard/unblock`, {}),
    invalidate: [key],
    success: 'International calling unblocked for the rest of today',
  });

  const g = record.data;
  if (!g) return <ErrorNote error={record.error} />;
  const p = g.platform;

  return (
    <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
      <p className="text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
        International calling limit
      </p>
      <p className="text-sm text-slate-600 dark:text-neutral-300">
        Today ({g.usage.day}): {g.usage.calls} international or premium call{g.usage.calls === 1 ? '' : 's'},{' '}
        {g.usage.minutes} of {g.limits.limit_minutes || 'unlimited'} minutes, {dollars(g.usage.cost_cents)} of{' '}
        {g.limits.limit_cents ? dollars(g.limits.limit_cents) : 'unlimited'}. You are emailed at {g.limits.alert_percent}% and
        past the limit. Domestic calls and 911, 933, 988 and 711 are never limited.
      </p>
      {g.blocked ? (
        <div className="flex flex-wrap items-center gap-3">
          <Badge tone="critical">blocked</Badge>
          <span className="text-sm text-slate-600 dark:text-neutral-300">
            Since {dateTime(g.blocked.at)}. {g.blocked.reason}
          </span>
          {mayDecide && (
            <Button size="sm" variant="primary" disabled={unblock.isPending} onClick={() => unblock.mutate(undefined)}>
              Unblock
            </Button>
          )}
        </div>
      ) : (
        <p className="text-sm">
          <Badge tone={g.limits.auto_block ? 'info' : 'neutral'}>{g.limits.auto_block ? 'blocks at the limit' : 'alerts only'}</Badge>
        </p>
      )}
      {mayDecide && form && (
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Daily limit ($)" hint={`Blank: the platform’s ${dollars(p.limit_cents)}. 0: none`}>
            <Input inputMode="decimal" value={form.dollars} onChange={(e) => setForm({ ...form, dollars: e.target.value })} />
          </Field>
          <Field label="Daily limit (minutes)" hint={`Blank: the platform’s ${p.limit_minutes}. 0: none`}>
            <Input inputMode="numeric" value={form.minutes} onChange={(e) => setForm({ ...form, minutes: e.target.value })} />
          </Field>
          <Field label="At the limit" hint="Blocking switches off international and premium calling only">
            <Select value={form.block} onChange={(e) => setForm({ ...form, block: e.target.value })}>
              <option value="">Platform setting ({p.auto_block ? 'block' : 'alert only'})</option>
              <option value="off">Alert only</option>
              <option value="on">Block international calling</option>
            </Select>
          </Field>
          <div className="sm:col-span-3">
            <Button size="sm" disabled={save.isPending || invalid} onClick={() => save.mutate(undefined)}>Save limit</Button>
            {invalid && <span className="ml-3 text-xs text-red-600 dark:text-red-400">Dollars and whole minutes only, or blank.</span>}
          </div>
        </div>
      )}
    </div>
  );
}
