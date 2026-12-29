import { useState } from 'react';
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
  // What the platform lists this at, on a reseller's priced version of it.
  platform_price_cents?: number | null;
  max_extensions: number;
  user_count: number;
  status: string;
  // Whether calls and minutes are billed on top of the seat, and at what.
  // Off unless the platform turns it on for the plan.
  usage_billed?: boolean | number;
  call_markup_pct?: number;
  ai_minute_cents?: number;
  transcription_minute_cents?: number;
};

/** The Calling row on a plan's card: included, or what it costs on top. */
function callingTerms(p: Plan): string {
  if (!p.usage_billed) return 'Unlimited — no cap';
  const parts = [
    (p.call_markup_pct ?? 0) > 0 ? `calls at cost + ${p.call_markup_pct}%` : 'calls at cost',
    ...((p.ai_minute_cents ?? 0) > 0 ? [`receptionist ${money(p.ai_minute_cents!)}/min`] : []),
    ...((p.transcription_minute_cents ?? 0) > 0 ? [`transcription ${money(p.transcription_minute_cents!)}/min`] : []),
  ];
  return `Billed: ${parts.join(', ')}`;
}

/**
 * Subscription plans, from whichever end you sell them.
 *
 * The platform publishes the shelf: what a plan is called, how many lines it
 * carries, and what a seat on it costs a reseller. A reseller sets what they
 * charge for it and keeps the difference. Those are the only two decisions,
 * they belong to two different people, and this page is both of their views of
 * the same list -- which is why it is one page and not two.
 *
 * So a reseller has no "New plan" button and no fields but the price. Not to
 * keep the page tidy: wholesale is what they owe the platform, and an edit box
 * around it is an edit box around their own bill.
 */
export function Plans() {
  const { isPlatform: isSuper, user } = useAuth();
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

  // The platform edits its own shelf; a reseller edits nothing but the price,
  // which is a different modal reached by the same button. What neither may
  // touch is somebody else's row.
  const canEdit = (p: Plan) => (isSuper ? p.reseller_id === null : p.reseller_id === user?.reseller_id);
  // Pricing a platform plan for the first time. Not an edit of it -- it makes
  // the reseller their own priced version -- but it is the same act from the
  // reseller's side, so it is the same button.
  const canPrice = (p: Plan) => !isSuper && p.reseller_id === null;

  return (
    <>
      <PageHeader
        title="Subscription plans"
        subtitle={
          isSuper
            ? 'What your resellers sell, and what a seat on each costs them'
            : 'One plan per person, per month — every line they hold and unlimited calling included'
        }
        actions={
          // Plans are published by the platform. A reseller inventing one
          // would be inventing something with no wholesale behind it: nothing
          // it cost, nothing owed on it, and the whole price shown as margin.
          isSuper ? (
            <Button needs="POST /api/billing/plans" variant="primary" onClick={() => setCreating(true)}>
              New plan
            </Button>
          ) : null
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
                  ['Calling', callingTerms(p)],
                  ['Lines per user', number(p.max_extensions)],
                  ...(p.wholesale_price_cents === undefined
                    ? []
                    : [[isSuper ? 'Resellers pay' : 'You pay', `${money(p.wholesale_price_cents)}/user`] as [string, string]]),
                  // What the platform lists it at, on a plan a reseller has
                  // repriced. Shown only where it differs: identical numbers
                  // on two rows read as a mistake rather than as agreement.
                  ...(!isSuper &&
                  p.platform_price_cents != null &&
                  p.platform_price_cents !== p.monthly_price_cents
                    ? [['Platform lists at', `${money(p.platform_price_cents)}/user`] as [string, string]]
                    : []),
                  ['Users subscribed', number(p.user_count)],
                ].map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-2">
                    <dt className="text-slate-500 dark:text-neutral-400">{k}</dt>
                    <dd className="tnum text-slate-800 dark:text-neutral-200">{v}</dd>
                  </div>
                ))}
              </dl>

              <div className="mt-4 flex items-center gap-2 pt-1">
                {canEdit(p) && (
                  <>
                    <Button needs="PATCH /api/billing/plans/:id" size="sm" onClick={() => setEditing(p)}>
                      {isSuper ? 'Edit' : 'Change your price'}
                    </Button>
                    <Button needs="DELETE /api/billing/plans/:id"
                      size="sm"
                      variant="ghost"
                      onClick={() => confirm(`Delete the ${p.name} plan?`) && remove.mutate(p)}
                    >
                      Delete
                    </Button>
                  </>
                )}
                {canPrice(p) && (
                  <>
                    <Button needs="POST /api/billing/plans/:id/resell" size="sm" onClick={() => setEditing(p)}>
                      Set your price
                    </Button>
                    {/* Said rather than left to be inferred from a blank. A
                        plan nobody has priced still sells -- at the
                        platform's own price -- so the reseller is already
                        earning nothing on it and has no way to notice. */}
                    <span className="text-xs text-slate-400 dark:text-neutral-500">
                      selling at the platform price
                    </span>
                  </>
                )}
                {!canEdit(p) && !canPrice(p) && (
                  <p className="text-xs text-slate-400 dark:text-neutral-500">
                    {isSuper ? `${p.reseller_name ?? 'A reseller'}’s price` : 'Not yours to change'}
                  </p>
                )}
              </div>
            </Card>
          ))}
        </div>
      )}

      {/* Two different acts behind one button. The platform is editing the
          plan; a reseller is only ever setting their own price on it. */}
      {editing && !isSuper && <PriceModal plan={editing} onClose={() => setEditing(null)} />}
      {(creating || (editing && isSuper)) && (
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
 * A reseller setting what they charge for one of the platform's plans.
 *
 * One field, because there is one decision. Everything else on the card is the
 * platform's answer and is shown read-only beside it -- not to explain the
 * absence of an edit box, but because a price is decided against a cost and
 * putting them on separate screens is how somebody prices below it.
 *
 * Works the same whether or not they have priced this plan before: the route
 * is keyed on the platform plan, so it creates their version or moves the
 * price on the one they have.
 */
function PriceModal({ plan, onClose }: { plan: Plan; onClose: () => void }) {
  // A plan the reseller has already priced carries its source; one they have
  // not is the platform plan itself.
  const sourceId = plan.source_plan_id ?? plan.id;
  const [cents, setCents] = useState<number>(plan.monthly_price_cents);
  const cost = plan.wholesale_price_cents ?? 0;
  const margin = cents - cost;

  const save = useAction({
    request: () => post(`/billing/plans/${sourceId}/resell`, { monthly_price_cents: cents }),
    invalidate: [['plans']],
    success: 'Your price is set',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={`Your price for ${plan.name}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate({})}>
            {save.isPending ? 'Saving…' : 'Save price'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <dl className="space-y-1.5 rounded-lg bg-slate-50 px-3 py-2.5 text-sm dark:bg-neutral-900">
          {[
            ['Plan', plan.name],
            ['Lines per user', number(plan.max_extensions)],
            ['Costs you', `${money(cost)}/user/mo`],
          ].map(([k, v]) => (
            <div key={k} className="flex justify-between gap-2">
              <dt className="text-slate-500 dark:text-neutral-400">{k}</dt>
              <dd className="tnum text-slate-700 dark:text-neutral-300">{v}</dd>
            </div>
          ))}
        </dl>
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          Set by the platform. Your price is yours — you keep the difference.
        </p>

        <Field label="Your price per user ($/month)">
          <Input
            type="number"
            step="0.01"
            autoFocus
            value={((cents ?? 0) / 100).toFixed(2)}
            onChange={(e) => setCents(Math.round(Number(e.target.value) * 100))}
          />
        </Field>

        <div
          className={cx(
            'rounded-lg border px-3 py-2.5 text-sm',
            margin < 0
              ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/50 dark:text-red-300'
              : 'border-slate-200 bg-slate-50 text-slate-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400',
          )}
        >
          <span className="tnum">{money(cents ?? 0)}</span> your price −{' '}
          <span className="tnum">{money(cost)}</span> cost ={' '}
          <strong className="tnum">{money(margin)}</strong> per user, per month
          {margin < 0 && ' — you would be selling below cost'}
        </div>

        {/* Repricing the shelf is not the moment to change what somebody is
            already being charged, and a page that quietly did would be a page
            that reprices live subscriptions by accident. */}
        {plan.user_count > 0 && (
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {number(plan.user_count)} {plan.user_count === 1 ? 'person stays' : 'people stay'} on
            what they were sold. This sets the price for new subscriptions.
          </p>
        )}
      </div>
    </Modal>
  );
}

/**
 * Publishing or changing one of the platform's own plans.
 *
 * The operator's modal only. A reseller's half of this is PriceModal, which is
 * one field -- so what was a form with two shapes and a branch on every field
 * is now two forms that each say one thing.
 */
function PlanModal({ plan, onClose }: { plan: Plan | null; onClose: () => void }) {
  const [form, setForm] = useState<any>(
    plan ?? {
      name: '',
      description: '',
      monthly_price_cents: 2995,
      wholesale_price_cents: 1800,
      max_extensions: 3,
      status: 'active',
      usage_billed: false,
      call_markup_pct: 0,
      ai_minute_cents: 0,
      transcription_minute_cents: 0,
    },
  );
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  const cost = form.wholesale_price_cents ?? 0;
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
            {save.isPending ? 'Saving…' : 'Save plan'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600 dark:bg-neutral-900 dark:text-neutral-400">
          A plan is held by one person and covers everything they use — every line and every minute —
          unless you turn on billing for usage below. There is no allowance to set.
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
          <Field label="Wholesale per user ($/month)" hint="What a reseller pays the platform for one seat">
            <Input type="number" step="0.01" value={dollars(form.wholesale_price_cents)} onChange={setDollars('wholesale_price_cents')} />
          </Field>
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

        {/* Usage is off unless chosen here. When it is on, each invoice
            carries a line for calls, one for receptionist minutes and one for
            transcription minutes, each with the detail as a download. */}
        <div className="space-y-3 rounded-lg border border-slate-200 px-4 py-3 dark:border-neutral-800">
          <label className="flex items-start gap-2 text-sm text-slate-700 dark:text-neutral-300">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={!!form.usage_billed}
              onChange={(e) => set({ usage_billed: e.target.checked })}
            />
            <span>
              Bill usage on top of the seat price
              <span className="block text-xs text-slate-500 dark:text-neutral-400">
                Off: calling, the AI receptionist and transcription are included. On: each invoice adds what was used
                since the last one.
              </span>
            </span>
          </label>
          {!!form.usage_billed && (
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Calls: markup on cost (%)" hint="0 bills calls at what they cost">
                <Input
                  type="number"
                  step="1"
                  min="0"
                  value={form.call_markup_pct ?? 0}
                  onChange={(e) => set({ call_markup_pct: Math.max(0, Number(e.target.value) || 0) })}
                />
              </Field>
              <Field label="AI receptionist ($/minute)" hint="The time callers talk to it. 0 leaves it included">
                <Input type="number" step="0.01" min="0" value={dollars(form.ai_minute_cents)} onChange={setDollars('ai_minute_cents')} />
              </Field>
              <Field label="Transcription ($/minute)" hint="0 leaves it included">
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  value={dollars(form.transcription_minute_cents)}
                  onChange={setDollars('transcription_minute_cents')}
                />
              </Field>
            </div>
          )}
        </div>

        {/* What the two prices leave a reseller, while they are being decided
            rather than a month later on somebody's earnings screen.

            Not the platform's margin: both numbers here are the platform's, so
            the difference is the room a reseller has on this plan if they sell
            it at the listed price. A negative one means the shelf is published
            with nothing in it for anybody selling it. */}
        {(form.wholesale_price_cents ?? 0) > 0 && (
          <div
            className={cx(
              'rounded-lg border px-3 py-2.5 text-sm',
              markup < 0
                ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/50 dark:text-red-300'
                : 'border-slate-200 bg-slate-50 text-slate-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400',
            )}
          >
            <span className="tnum">{money(form.monthly_price_cents ?? 0)}</span> list −{' '}
            <span className="tnum">{money(cost)}</span> wholesale ={' '}
            <strong className="tnum">{money(markup)}</strong> per user, per month for a reseller
            {markup < 0 && ' — they would be selling below what you charge them'}
          </div>
        )}
      </div>
    </Modal>
  );
}
