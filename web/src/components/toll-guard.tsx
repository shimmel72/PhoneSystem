import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { may } from '../lib/may';
import { patch, post, put, useAction } from '../lib/hooks';
import { dateTime } from '../lib/format';
import { Badge, Button, Card, CardHeader, ErrorNote, Field, Input, Select } from './ui';

/**
 * The account's two daily calling limits, on its edit screen: international
 * and premium calls, and every call to an outside number.
 *
 * Today's usage against each limit, whether it has stopped anything, and --
 * for a reseller administrator or the platform -- the figures themselves and
 * the button that lets calls go on. Blank figures follow the platform's
 * (Traceback & trust, Daily calling limits); so does blocking unless the account
 * has its own.
 */

type Limits = { limit_cents: number; limit_minutes: number; alert_percent: number; auto_block: boolean };
type Own = { limit_cents: number | null; limit_minutes: number | null; auto_block: boolean | null };
type Usage = { day: string; calls: number; failed?: number; sent_on?: number; minutes: number; cost_cents: number };
type Blocked = { at: string; reason: string } | null;
/** Which figure a person chose. Only those can stop anybody. */
type Chosen = { chosen: { cents: boolean; minutes: boolean } };
type One<L> = { usage: Usage; limits: L; own: Own; blocked: Blocked; platform: Limits & Partial<Chosen> };
type Guard = One<Limits> & { total: One<Limits & Chosen & { blocks: boolean }> };

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const count = (n: number) => n.toLocaleString('en-US');

type Figures = { dollars: string; minutes: string; block: string };
const figuresOf = (own: Own): Figures => ({
  dollars: own.limit_cents === null ? '' : String(own.limit_cents / 100),
  minutes: own.limit_minutes === null ? '' : String(own.limit_minutes),
  block: own.auto_block === null ? '' : own.auto_block ? 'on' : 'off',
});
const badMoney = (v: string) => v.trim() !== '' && !/^\d+(\.\d{1,2})?$/.test(v.trim());
const badMinutes = (v: string) => v.trim() !== '' && !/^\d+$/.test(v.trim());
const numberOr = (v: string) => (v.trim() === '' ? null : Number(v));

export function TollGuardSection({ tenantId }: { tenantId: number }) {
  const key = ['toll-guard', tenantId];
  const record = useQuery({ queryKey: key, queryFn: () => api<Guard>(`/tenants/${tenantId}/toll-guard`) });
  const g = record.data;
  if (!g) return <ErrorNote error={record.error} />;
  const i = g.usage;
  const t = g.total;
  // Only a figure somebody chose can stop calls, so it says which one nobody did.
  const { cents, minutes } = t.limits.chosen;
  const starting = cents && minutes ? '' : cents ? 'The minutes figure is a starting figure' : minutes ? 'The dollar figure is a starting figure' : 'The limit is a starting figure';
  return (
    <>
      <LimitSection
        key={`intl-${tenantId}`}
        tenantId={tenantId}
        guard={g}
        prefix=""
        title="International calling limit"
        stops="Block international calling"
        hint="Blocking switches off international and premium calling only"
        saved="International limit saved"
        lift={{ path: 'unblock', done: 'International calling unblocked for the rest of today' }}
      >
        Today ({i.day}): {count(i.calls)} international or premium call{i.calls === 1 ? '' : 's'}, {count(i.minutes)} of{' '}
        {g.limits.limit_minutes ? count(g.limits.limit_minutes) : 'unlimited'} minutes, {dollars(i.cost_cents)} of{' '}
        {g.limits.limit_cents ? dollars(g.limits.limit_cents) : 'unlimited'}.
        {i.failed ? ` ${count(i.failed)} more did not go through, and ${i.failed === 1 ? 'is' : 'are'} not counted.` : ''} You are
        emailed at {g.limits.alert_percent}% and past the limit. This limit does not count domestic
        calls. 911, 933, 988 and 711 are never limited.
      </LimitSection>
      <LimitSection
        key={`total-${tenantId}`}
        tenantId={tenantId}
        guard={t}
        prefix="total_"
        title="Limit on all outside calls"
        stops="Stop outside calls"
        hint="Stops every outside number except toll-free, until somebody lets them go on"
        saved="Limit on outside calls saved"
        lift={{ path: 'total/unblock', done: 'Outside calls go through again, for the rest of today at least' }}
        only={
          t.limits.auto_block && !t.limits.blocks
            ? 'Set to stop calls, but nobody has chosen a figure, so it only warns.'
            : undefined
        }
      >
        Today ({t.usage.day}): {count(t.usage.calls)} call{t.usage.calls === 1 ? '' : 's'} to outside numbers,{' '}
        {count(t.usage.minutes)} of {t.limits.limit_minutes ? count(t.limits.limit_minutes) : 'unlimited'} minutes,{' '}
        {dollars(t.usage.cost_cents)} of {t.limits.limit_cents ? dollars(t.limits.limit_cents) : 'unlimited'}, at the
        platform’s own rates.
        {t.usage.sent_on ? ` ${count(t.usage.sent_on)} came in and ${t.usage.sent_on === 1 ? 'was' : 'were'} sent on outside.` : ''}{' '}
        {starting && `${starting} worked out from the last 60 days, and only warns. `}
        You are emailed at {t.limits.alert_percent}% and past the limit. A call is counted when it ends. 911, 933, 988, 711,
        toll-free numbers and extensions are never counted or stopped, and neither is a call that comes in, unless it is sent
        on to an outside number.
      </LimitSection>
    </>
  );
}

function LimitSection({
  tenantId, guard, prefix, title, stops, hint, saved, lift, only, children,
}: {
  tenantId: number;
  guard: { limits: Limits; own: Own; blocked: Blocked; platform: Limits };
  prefix: '' | 'total_';
  title: string;
  stops: string;
  hint: string;
  saved: string;
  lift: { path: string; done: string };
  /** Why it does not block although it is set to. */
  only?: string;
  children: React.ReactNode;
}) {
  const { user, isPlatform } = useAuth();
  const mayDecide = user?.role === 'reseller_admin' || (isPlatform && may('PATCH /api/tenants/:id/toll-guard'));
  const key = ['toll-guard', tenantId];
  const [form, setForm] = useState<Figures>(() => figuresOf(guard.own));
  const invalid = badMoney(form.dollars) || badMinutes(form.minutes);
  const save = useAction({
    request: () =>
      patch(`/tenants/${tenantId}/toll-guard`, {
        [`${prefix}limit_dollars`]: numberOr(form.dollars),
        [`${prefix}limit_minutes`]: numberOr(form.minutes),
        [`${prefix}auto_block`]: form.block === '' ? null : form.block === 'on',
      }),
    invalidate: [key],
    success: saved,
  });
  const unblock = useAction({
    request: () => post(`/tenants/${tenantId}/toll-guard/${lift.path}`, {}),
    invalidate: [key, ['tenants']],
    success: lift.done,
  });
  const p = guard.platform;
  const blocks = guard.limits.auto_block && !only;

  return (
    <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
      <p className="text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">{title}</p>
      <p className="text-sm text-slate-600 dark:text-neutral-300">{children}</p>
      {guard.blocked ? (
        <div className="flex flex-wrap items-center gap-3">
          <Badge tone="critical">blocked</Badge>
          <span className="text-sm text-slate-600 dark:text-neutral-300">
            Since {dateTime(guard.blocked.at)}. {guard.blocked.reason}
          </span>
          {mayDecide && (
            <Button needs="POST /api/tenants/:id/toll-guard/unblock" size="sm" variant="primary" disabled={unblock.isPending} onClick={() => unblock.mutate(undefined)}>
              Unblock
            </Button>
          )}
          <ErrorNote error={unblock.error} />
        </div>
      ) : (
        <p className="text-sm text-slate-600 dark:text-neutral-300">
          <Badge tone={blocks ? 'info' : 'neutral'}>{blocks ? 'blocks at the limit' : 'alerts only'}</Badge> {only}
        </p>
      )}
      {mayDecide && (
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Daily limit ($)" hint={`Blank: the platform’s ${p.limit_cents ? dollars(p.limit_cents) : 'none'}. 0: none`}>
            <Input inputMode="decimal" value={form.dollars} onChange={(e) => setForm({ ...form, dollars: e.target.value })} />
          </Field>
          <Field label="Daily limit (minutes)" hint={`Blank: the platform’s ${p.limit_minutes ? count(p.limit_minutes) : 'none'}. 0: none`}>
            <Input inputMode="numeric" value={form.minutes} onChange={(e) => setForm({ ...form, minutes: e.target.value })} />
          </Field>
          <Field label="At the limit" hint={hint}>
            <Select value={form.block} onChange={(e) => setForm({ ...form, block: e.target.value })}>
              <option value="">Platform setting ({p.auto_block ? 'block' : 'alert only'})</option>
              <option value="off">Alert only</option>
              <option value="on">{stops}</option>
            </Select>
          </Field>
          <div className="space-y-2 sm:col-span-3">
            <Button needs="PATCH /api/tenants/:id/toll-guard" size="sm" disabled={save.isPending || invalid} onClick={() => save.mutate(undefined)}>Save limit</Button>
            {invalid && <span className="ml-3 text-xs text-red-600 dark:text-red-400">Dollars and whole minutes only, or blank.</span>}
            <ErrorNote error={save.error} />
          </div>
        </div>
      )}
    </div>
  );
}

// ----------------------------------------------------------- the platform ---

type Saved = {
  limit_dollars: number | null; limit_minutes: number | null; auto_block: boolean | null;
  total_limit_dollars: number | null; total_limit_minutes: number | null; total_auto_block: boolean | null;
};
type Busiest = { name: string; day: string };
type Platform = {
  saved: Saved;
  /** Settings that are in server/.env, which come before anything saved here: field to variable. */
  env: Partial<Record<keyof Saved, string>>;
  international: Limits;
  total: Limits & Chosen;
  starting: {
    limit_cents: number; limit_minutes: number; days: number; times: number;
    busiest: { minutes: (Busiest & { minutes: number }) | null; cost: (Busiest & { cost_cents: number }) | null };
  };
};

const text = (v: number | null) => (v === null ? '' : String(v));

/** The platform's own figures for both limits, for every account that has none of its own. Platform administrators only. */
export function CallingLimitsCard() {
  const key = ['calling-limits'];
  const record = useQuery({ queryKey: key, queryFn: () => api<Platform>('/calling-limits') });
  const [form, setForm] = useState<Record<'intl' | 'total', Figures> | null>(null);
  useEffect(() => {
    if (!record.data || form) return;
    const { saved, env, international, total } = record.data;
    const of = (prefix: '' | 'total_', now: Limits): Figures => {
      const s = (name: 'limit_dollars' | 'limit_minutes' | 'auto_block') => `${prefix}${name}` as keyof Saved;
      return {
        dollars: env[s('limit_dollars')] ? String(now.limit_cents / 100) : text(saved[s('limit_dollars')] as number | null),
        minutes: env[s('limit_minutes')] ? String(now.limit_minutes) : text(saved[s('limit_minutes')] as number | null),
        block: now.auto_block ? 'on' : 'off',
      };
    };
    setForm({ intl: of('', international), total: of('total_', total) });
  }, [record.data, form]);

  const save = useAction({
    request: (body: Record<string, unknown>) => put('/calling-limits', body),
    invalidate: [key, ['toll-guard']],
    success: 'Daily calling limits saved',
  });

  const d = record.data;
  if (!d || !form) return record.error ? <Card><div className="p-5"><ErrorNote error={record.error} /></div></Card> : null;
  const { busiest } = d.starting;
  const send = (which: 'intl' | 'total') => {
    const prefix = which === 'total' ? 'total_' : '';
    const f = form[which];
    const body: Record<string, unknown> = {
      [`${prefix}limit_dollars`]: numberOr(f.dollars),
      [`${prefix}limit_minutes`]: numberOr(f.minutes),
      [`${prefix}auto_block`]: f.block === 'on',
    };
    for (const field of Object.keys(d.env)) delete body[field];
    save.mutate(body);
  };
  const fields = (which: 'intl' | 'total', blank: { dollars: string; minutes: string }, stops: string) => {
    const f = form[which];
    const prefix = which === 'total' ? 'total_' : '';
    const from = (name: string) => d.env[`${prefix}${name}` as keyof Saved];
    const hint = (name: string, otherwise: string) => (from(name) ? `Set by ${from(name)} in server/.env` : otherwise);
    const set = (more: Partial<Figures>) => setForm({ ...form, [which]: { ...f, ...more } });
    const invalid = badMoney(f.dollars) || badMinutes(f.minutes);
    const fixed = ['limit_dollars', 'limit_minutes', 'auto_block'].every((name) => from(name));
    return (
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Daily limit ($)" hint={hint('limit_dollars', `Blank: ${blank.dollars}. 0: none`)}>
          <Input inputMode="decimal" disabled={Boolean(from('limit_dollars'))} value={f.dollars} onChange={(e) => set({ dollars: e.target.value })} />
        </Field>
        <Field label="Daily limit (minutes)" hint={hint('limit_minutes', `Blank: ${blank.minutes}. 0: none`)}>
          <Input inputMode="numeric" disabled={Boolean(from('limit_minutes'))} value={f.minutes} onChange={(e) => set({ minutes: e.target.value })} />
        </Field>
        <Field label="At the limit" hint={hint('auto_block', 'An account can have its own, on its edit screen')}>
          <Select disabled={Boolean(from('auto_block'))} value={f.block} onChange={(e) => set({ block: e.target.value })}>
            <option value="off">Alert only</option>
            <option value="on">{stops}</option>
          </Select>
        </Field>
        <div className="sm:col-span-3">
          <Button needs="PUT /api/calling-limits" size="sm" variant="primary" disabled={save.isPending || invalid || fixed} onClick={() => send(which)}>Save</Button>
          {invalid && <span className="ml-3 text-xs text-red-600 dark:text-red-400">Dollars and whole minutes only, or blank.</span>}
        </div>
      </div>
    );
  };

  return (
    <Card>
      <CardHeader
        title="Daily calling limits"
        subtitle={`For every account that has no figures of its own. The reseller’s support address and the platform’s alert address are emailed at ${d.total.alert_percent}% of a limit and past it, once each a day. Calls are counted when they end.`}
      />
      <div className="space-y-6 p-5">
        <section className="space-y-3">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-neutral-100">All outside calls</h3>
          <p className="text-sm text-slate-600 dark:text-neutral-300">
            Every call an account pays for, forwarded calls and calls to a mobile phone included, in minutes and in what
            they cost at the platform’s own rates.{' '}
            {busiest.minutes || busiest.cost ? (
              <>
                The busiest day of any account in the last {d.starting.days} days was{' '}
                {busiest.minutes && `${count(busiest.minutes.minutes)} minutes (${busiest.minutes.name}, ${busiest.minutes.day})`}
                {busiest.minutes && busiest.cost && ' and '}
                {busiest.cost && `${dollars(busiest.cost.cost_cents)} (${busiest.cost.name}, ${busiest.cost.day})`}.
              </>
            ) : (
              <>No outside calls were made in the last {d.starting.days} days.</>
            )}{' '}
            The starting figure is {d.starting.times} times that, and never less than $50 and 1,000 minutes:{' '}
            <strong>{dollars(d.starting.limit_cents)}</strong> and <strong>{count(d.starting.limit_minutes)} minutes</strong>. It
            is used to warn until you save figures here, and never stops a call.
          </p>
          <Button needs="PUT /api/calling-limits"
            size="sm"
            disabled={Boolean(d.env.total_limit_dollars || d.env.total_limit_minutes)}
            onClick={() =>
              setForm({ ...form, total: { ...form.total, dollars: String(d.starting.limit_cents / 100), minutes: String(d.starting.limit_minutes) } })
            }
          >
            Fill in the starting figure
          </Button>
          {fields('total', { dollars: dollars(d.starting.limit_cents), minutes: count(d.starting.limit_minutes) }, 'Stop outside calls')}
          {form.total.block === 'on' && (
            <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
              An account past the limit cannot call outside numbers until a reseller administrator or the platform lets it
              go on. 911, 933, 988, 711, toll-free numbers and extensions always work, and callers still get through, except
              where a call is sent on to an outside number. Its administrators are emailed when it happens.
            </p>
          )}
        </section>
        <section className="space-y-3 border-t border-slate-200 pt-5 dark:border-neutral-800">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-neutral-100">International and premium calls</h3>
          <p className="text-sm text-slate-600 dark:text-neutral-300">
            Counted in the limit above as well. Blocking here switches off international and premium calling only.
          </p>
          {fields('intl', { dollars: '$50.00', minutes: '120' }, 'Block international calling')}
        </section>
        <ErrorNote error={save.error} />
      </div>
    </Card>
  );
}
