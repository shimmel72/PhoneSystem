import { useState } from 'react';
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
  max_extensions: number;
  user_count: number;
  status: string;
};

type Agreement = {
  id: number;
  name: string;
  model: 'markup' | 'discount' | 'fixed_margin' | 'revshare';
  description: string;
  rate: number;
  status: string;
  reseller_count: number;
};

/** How each earning model reads to a human, and what its rate means. */
const MODELS: Record<Agreement['model'], { label: string; rateLabel: (r: number) => string }> = {
  markup: { label: 'Set your own retail', rateLabel: () => 'You keep retail − wholesale' },
  discount: { label: 'Wholesale discount', rateLabel: (r) => `${r}% off list price` },
  fixed_margin: { label: 'Flat margin', rateLabel: (r) => `${money(r)} per user / month` },
  revshare: { label: 'Revenue share', rateLabel: (r) => `${r}% of what is collected` },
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
          {plans.map((p) => (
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

      <Agreements />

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

/**
 * The second half of the page: not what a reseller sells, but how they get
 * paid for selling it. The platform maintains the shelf; a reseller sees the
 * options and which one is theirs.
 */
function Agreements() {
  const { isSuper } = useAuth();
  const [editing, setEditing] = useState<Agreement | null>(null);
  const [creating, setCreating] = useState(false);

  const { data: agreements = [], isLoading } = useQuery({
    queryKey: ['reseller-plans'],
    queryFn: () => api<Agreement[]>('/billing/reseller-plans'),
  });
  const { data: mine } = useQuery({
    queryKey: ['reseller-earnings'],
    queryFn: () => api<any>('/billing/reseller-earnings'),
    enabled: !isSuper,
  });

  const remove = useAction({
    request: (a: Agreement) => del(`/billing/reseller-plans/${a.id}`),
    invalidate: [['reseller-plans']],
    success: 'Agreement deleted',
  });

  return (
    <>
      <PageHeader
        className="mt-10"
        title="How resellers earn"
        subtitle={
          isSuper
            ? 'The agreements a reseller can sign up to — each one a different way of making money'
            : 'The agreement you are on decides what you keep on every subscription you sell'
        }
        actions={isSuper ? <Button onClick={() => setCreating(true)}>New agreement</Button> : undefined}
      />

      {isLoading ? (
        <LoadingBlock />
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          {agreements.map((a) => {
            const isMine = mine?.agreement?.id === a.id;
            return (
              <Card
                key={a.id}
                className={cx(
                  'flex flex-col p-5',
                  a.status !== 'active' && 'opacity-60',
                  isMine && 'ring-2 ring-indigo-500 dark:ring-indigo-400',
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <h3 className="text-base font-semibold text-slate-900 dark:text-neutral-50">{a.name}</h3>
                  {isMine ? <Badge tone="good">Yours</Badge> : <Badge tone="neutral">{MODELS[a.model]?.label ?? a.model}</Badge>}
                </div>

                <p className="mt-3 text-sm font-medium text-slate-800 dark:text-neutral-200">
                  {MODELS[a.model]?.rateLabel(a.rate) ?? a.rate}
                </p>
                <p className="mt-2 flex-1 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">{a.description}</p>

                <p className="mt-3 border-t border-slate-200 pt-3 text-xs text-slate-500 dark:border-neutral-800 dark:text-neutral-400">
                  {a.reseller_count === 1 ? '1 reseller' : `${number(a.reseller_count)} resellers`} on this agreement
                </p>

                {isSuper && (
                  <div className="mt-3 flex gap-2">
                    <Button size="sm" onClick={() => setEditing(a)}>
                      Edit
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => confirm(`Delete the ${a.name} agreement?`) && remove.mutate(a)}
                    >
                      Delete
                    </Button>
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}

      {mine && (
        <Card className="mt-4 p-5">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-neutral-50">This month, under your agreement</h3>
          <dl className="mt-3 grid gap-4 sm:grid-cols-4">
            {[
              ['Subscribed users', number(mine.seats)],
              ['Recurring per month', money(mine.mrr_cents)],
              ['Payments received this month', money(mine.collected_cents)],
              ['You keep', money(mine.earnings_cents)],
            ].map(([k, v]) => (
              <div key={k}>
                <dt className="text-xs text-slate-500 dark:text-neutral-400">{k}</dt>
                <dd className="tnum mt-0.5 text-lg font-semibold text-slate-900 dark:text-neutral-50">{v}</dd>
              </div>
            ))}
          </dl>
        </Card>
      )}

      {(creating || editing) && (
        <AgreementModal
          agreement={editing}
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
      max_extensions: 3,
      status: 'active',
    },
  );
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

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
          {isSuper && (
            <Field label="Wholesale per user ($/month)" hint="What a reseller pays the platform for one seat">
              <Input type="number" step="0.01" value={dollars(form.wholesale_price_cents)} onChange={setDollars('wholesale_price_cents')} />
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
      </div>
    </Modal>
  );
}

function AgreementModal({ agreement, onClose }: { agreement: Agreement | null; onClose: () => void }) {
  const [form, setForm] = useState<any>(
    agreement ?? { name: '', model: 'discount', description: '', rate: 30, status: 'active' },
  );
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  const save = useAction({
    request: (body: any) =>
      agreement ? patch(`/billing/reseller-plans/${agreement.id}`, body) : post('/billing/reseller-plans', body),
    invalidate: [['reseller-plans']],
    success: agreement ? 'Agreement updated' : 'Agreement created',
    onDone: onClose,
  });

  // What the rate means changes with the model, so the field has to say so.
  const rateHint: Record<string, string> = {
    markup: 'Not used — the reseller keeps whatever they add on top of wholesale',
    discount: 'Percent off list price',
    fixed_margin: 'Cents kept per subscribed user, per month',
    revshare: 'Percent of collected revenue',
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={agreement ? `Edit ${agreement.name}` : 'New reseller agreement'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(form)}>
            {save.isPending ? 'Saving...' : 'Save agreement'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <Field label="Name">
          <Input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="Wholesale Discount" />
        </Field>
        <Field label="Earning model">
          <Select value={form.model} onChange={(e) => set({ model: e.target.value })}>
            <option value="discount">Wholesale discount — buy at a discount off list</option>
            <option value="markup">Retail markup — set your own prices</option>
            <option value="fixed_margin">Flat margin — a set amount per user</option>
            <option value="revshare">Revenue share — a cut of what is collected</option>
          </Select>
        </Field>
        <Field label="Rate" hint={rateHint[form.model]}>
          <Input
            type="number"
            step="0.01"
            disabled={form.model === 'markup'}
            value={form.rate}
            onChange={(e) => set({ rate: Number(e.target.value) })}
          />
        </Field>
        <Field label="Description" hint="Shown to resellers when they compare agreements">
          <Input value={form.description} onChange={(e) => set({ description: e.target.value })} />
        </Field>
      </div>
    </Modal>
  );
}
