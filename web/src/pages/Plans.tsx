import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { del, patch, post, useAction } from '../lib/hooks';
import { money, number } from '../lib/format';
import {
  Badge, Button, Card, ErrorNote, Field, Input, LoadingBlock, Modal, PageHeader, Select, cx,
} from '../components/ui';

type Plan = {
  id: number;
  reseller_id: number | null;
  reseller_name: string | null;
  name: string;
  description: string;
  monthly_price_cents: number;
  wholesale_price_cents?: number;
  source_plan_id?: number | null;
  source_plan_name?: string | null;
  max_extensions: number;
  user_count: number;
  status: string;
};

export function Plans() {
  const { isSuper, user } = useAuth();
  const [editing, setEditing] = useState<Plan | null>(null);
  const [creating, setCreating] = useState(false);

  const { data: plans = [], isLoading } = useQuery({
    queryKey: ['plans'],
    queryFn: () => api<Plan[]>('/billing/plans'),
  });

  const remove = useAction({
    request: (p: Plan) => del(`/billing/plans/${p.id}`),
    invalidate: [['plans']],
    success: 'Plan deleted',
  });

  // Arriving from a reseller: theirs, plus the platform plans they resell.
  // A page reached from "Northwind — pricing" that lists every plan on the
  // platform has not answered the question that was asked.
  const [params] = useSearchParams();
  const resellerFilter = params.get('reseller') ? Number(params.get('reseller')) : null;
  const shown =
    resellerFilter === null
      ? plans
      : plans.filter((p) => p.reseller_id === resellerFilter || p.reseller_id === null);

  // A reseller can edit their own plans but only resell the platform's.
  const canEdit = (p: Plan) => isSuper || p.reseller_id === user?.reseller_id;

  return (
    <>
      <PageHeader
        title="Subscription plans"
        subtitle="One plan per person, per month — every line they hold and unlimited calling included"
        actions={
          <Button variant="primary" onClick={() => setCreating(true)}>
            New plan
          </Button>
        }
      />

      {isLoading ? (
        <LoadingBlock />
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {shown.map((p) => (
            <Card key={p.id} className={cx('flex flex-col p-5', p.status !== 'active' && 'opacity-60')}>
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="text-base font-semibold text-slate-900 dark:text-neutral-50">{p.name}</h3>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">{p.description || 'No description'}</p>
                </div>
                <Badge tone={p.reseller_id ? 'info' : 'neutral'}>{p.reseller_id ? p.reseller_name ?? 'Own plan' : 'Platform'}</Badge>
              </div>

              <p className="tnum mt-4 text-2xl font-semibold text-slate-900 dark:text-neutral-50">
                {money(p.monthly_price_cents)}
                <span className="text-sm font-normal text-slate-500 dark:text-neutral-400">/user/mo</span>
              </p>

              <dl className="mt-4 space-y-1.5 border-t border-slate-200 pt-3 text-sm dark:border-neutral-800">
                {[
                  ['Calling', 'Unlimited — no cap'],
                  ['Lines per user', number(p.max_extensions)],
                  ...(p.wholesale_price_cents === undefined
                    ? []
                    : [['You pay', `${money(p.wholesale_price_cents)}/user`] as [string, string]]),
                  ['Users subscribed', number(p.user_count)],
                ].map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-2">
                    <dt className="text-slate-500 dark:text-neutral-400">{k}</dt>
                    <dd className="tnum text-slate-800 dark:text-neutral-200">{v}</dd>
                  </div>
                ))}
              </dl>

              <div className="mt-4 flex gap-2 pt-1">
                {canEdit(p) ? (
                  <>
                    <Button size="sm" onClick={() => setEditing(p)}>
                      Edit
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => confirm(`Delete the ${p.name} plan?`) && remove.mutate(p)}
                    >
                      Delete
                    </Button>
                  </>
                ) : (
                  <p className="text-xs text-slate-400 dark:text-neutral-500">Platform plan — resell as-is</p>
                )}
              </div>
            </Card>
          ))}
        </div>
      )}

      {(creating || editing) && (
        <PlanModal
          plan={editing}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      )}
    </>
  );
}

function PlanModal({ plan, onClose }: { plan: Plan | null; onClose: () => void }) {
  const { isSuper } = useAuth();
  const [form, setForm] = useState<any>(
    plan ?? {
      name: '',
      description: '',
      monthly_price_cents: 2995,
      wholesale_price_cents: 1800,
      source_plan_id: '',
      max_extensions: 3,
      status: 'active',
    },
  );
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  // The platform's shelf, which is what a reseller builds on and pays for.
  const { data: allPlans = [] } = useQuery({
    queryKey: ['plans'],
    queryFn: () => api<Plan[]>('/billing/plans'),
    enabled: !isSuper,
  });
  const platformPlans = allPlans.filter((p) => p.reseller_id === null && p.status === 'active');
  const base = platformPlans.find((p) => p.id === Number(form.source_plan_id));

  // Default to the first one rather than leaving it blank: a reseller plan has
  // to be built on something, and an empty select is only an invitation to
  // submit it empty.
  useEffect(() => {
    if (!isSuper && !form.source_plan_id && platformPlans.length) {
      set({ source_plan_id: platformPlans[0].id });
    }
  }, [platformPlans.length, isSuper, form.source_plan_id]);

  const cost = isSuper ? (form.wholesale_price_cents ?? 0) : (base?.wholesale_price_cents ?? 0);
  const markup = (form.monthly_price_cents ?? 0) - cost;

  const save = useAction({
    request: (body: any) => (plan ? patch(`/billing/plans/${plan.id}`, body) : post('/billing/plans', body)),
    invalidate: [['plans']],
    success: plan ? 'Plan updated' : 'Plan created',
    onDone: onClose,
  });

  const dollars = (cents: number) => ((cents ?? 0) / 100).toFixed(2);
  const setDollars = (key: string) => (e: any) => set({ [key]: Math.round(Number(e.target.value) * 100) });

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={plan ? `Edit ${plan.name}` : 'New subscription plan'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(form)}>
            {save.isPending ? 'Saving...' : 'Save plan'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600 dark:bg-neutral-900 dark:text-neutral-400">
          A plan is held by one person and covers everything they use — every line and every minute.
          There is no allowance to set and no overage to price.
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Plan name">
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="Business" />
          </Field>
          <Field label="Description">
            <Input value={form.description} onChange={(e) => set({ description: e.target.value })} />
          </Field>
          <Field label="Price per user ($/month)">
            <Input type="number" step="0.01" value={dollars(form.monthly_price_cents)} onChange={setDollars('monthly_price_cents')} />
          </Field>
          {isSuper ? (
            <Field label="Wholesale per user ($/month)" hint="What a reseller pays the platform for one seat">
              <Input type="number" step="0.01" value={dollars(form.wholesale_price_cents)} onChange={setDollars('wholesale_price_cents')} />
            </Field>
          ) : (
            <Field
              label="Built on"
              hint="The platform plan you are reselling. It sets what this costs you."
            >
              <Select
                value={form.source_plan_id ?? ''}
                onChange={(e) => set({ source_plan_id: e.target.value ? Number(e.target.value) : '' })}
              >
                {platformPlans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} — {money(p.wholesale_price_cents ?? 0)}/user
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Field label="Lines per user" hint="A desk phone and a softphone are two lines, one person">
            <Input type="number" value={form.max_extensions} onChange={(e) => set({ max_extensions: Number(e.target.value) })} />
          </Field>
          <Field label="Status">
            <Select value={form.status} onChange={(e) => set({ status: e.target.value })}>
              <option value="active">Active</option>
              <option value="retired">Retired</option>
            </Select>
          </Field>
        </div>

        {/* What this plan actually earns, while the price is being decided
            rather than a month later on an earnings screen. */}
        {(!isSuper || (form.wholesale_price_cents ?? 0) > 0) && (
          <div
            className={cx(
              'rounded-lg border px-3 py-2.5 text-sm',
              markup < 0
                ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/50 dark:text-red-300'
                : 'border-slate-200 bg-slate-50 text-slate-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400',
            )}
          >
            <span className="tnum">{money(form.monthly_price_cents ?? 0)}</span> retail −{' '}
            <span className="tnum">{money(cost)}</span> {isSuper ? 'wholesale' : 'cost'} ={' '}
            <strong className="tnum">{money(markup)}</strong> per user, per month
            {markup < 0 && ' — you would be selling below cost'}
          </div>
        )}
      </div>
    </Modal>
  );
}
