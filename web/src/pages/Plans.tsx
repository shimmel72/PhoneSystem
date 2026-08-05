import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { del, patch, post, useAction } from '../lib/hooks';
import { money, number } from '../lib/format';
import {
  Badge, Button, Card, ErrorNote, Field, Input, LoadingBlock, Modal, PageHeader, cx,
} from '../components/ui';

type Plan = {
  id: number;
  reseller_id: number | null;
  reseller_name: string | null;
  name: string;
  description: string;
  monthly_price_cents: number;
  extension_price_cents: number;
  did_price_cents: number;
  included_minutes: number;
  overage_cents_per_min: number;
  max_extensions: number;
  tenant_count: number;
  status: string;
};

export function Plans() {
  const { isSuper, user } = useAuth();
  const [editing, setEditing] = useState<Plan | null>(null);
  const [creating, setCreating] = useState(false);

  const { data: plans = [], isLoading } = useQuery({ queryKey: ['plans'], queryFn: () => api<Plan[]>('/billing/plans') });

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
        title="Service plans"
        subtitle={isSuper ? 'Platform plans plus each reseller’s own packages' : 'Platform plans you can resell, and your own packages'}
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
                {money(p.monthly_price_cents, { cents: false })}
                <span className="text-sm font-normal text-slate-500 dark:text-neutral-400">/mo base</span>
              </p>

              <dl className="mt-4 space-y-1.5 border-t border-slate-200 pt-3 text-sm dark:border-neutral-800">
                {[
                  ['Per extension', `${money(p.extension_price_cents)}/mo`],
                  ['Per phone number', `${money(p.did_price_cents)}/mo`],
                  ['Included minutes', p.included_minutes ? number(p.included_minutes) : 'Metered'],
                  ['Overage', `${money(p.overage_cents_per_min)}/min`],
                  ['Extension cap', number(p.max_extensions)],
                  ['Accounts on plan', number(p.tenant_count)],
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
  const [form, setForm] = useState<any>(
    plan ?? {
      name: '',
      description: '',
      monthly_price_cents: 4900,
      extension_price_cents: 2495,
      did_price_cents: 100,
      included_minutes: 5000,
      overage_cents_per_min: 2,
      max_extensions: 50,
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

  const dollars = (cents: number) => (cents / 100).toFixed(2);
  const setDollars = (key: string) => (e: any) => set({ [key]: Math.round(Number(e.target.value) * 100) });

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={plan ? `Edit ${plan.name}` : 'New service plan'}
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
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Plan name">
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="Business" />
          </Field>
          <Field label="Description">
            <Input value={form.description} onChange={(e) => set({ description: e.target.value })} />
          </Field>
          <Field label="Monthly base ($)">
            <Input type="number" step="0.01" value={dollars(form.monthly_price_cents)} onChange={setDollars('monthly_price_cents')} />
          </Field>
          <Field label="Per extension ($)">
            <Input type="number" step="0.01" value={dollars(form.extension_price_cents)} onChange={setDollars('extension_price_cents')} />
          </Field>
          <Field label="Per phone number ($)">
            <Input type="number" step="0.01" value={dollars(form.did_price_cents)} onChange={setDollars('did_price_cents')} />
          </Field>
          <Field label="Included minutes" hint="0 makes every outbound minute metered">
            <Input type="number" value={form.included_minutes} onChange={(e) => set({ included_minutes: Number(e.target.value) })} />
          </Field>
          <Field label="Overage per minute (cents)">
            <Input type="number" value={form.overage_cents_per_min} onChange={(e) => set({ overage_cents_per_min: Number(e.target.value) })} />
          </Field>
          <Field label="Maximum extensions">
            <Input type="number" value={form.max_extensions} onChange={(e) => set({ max_extensions: Number(e.target.value) })} />
          </Field>
        </div>
      </div>
    </Modal>
  );
}
