import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { del, patch, post, useAction } from '../lib/hooks';
import { money, number } from '../lib/format';
import {
  Badge, Button, Card, Column, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal,
  PageHeader, Select, StatusDot, statusTone,
} from '../components/ui';

type Reseller = {
  id: number;
  name: string;
  slug: string;
  brand_name: string;
  brand_color: string;
  support_email: string;
  support_phone: string;
  reseller_plan_id: number | null;
  agreement_name: string | null;
  agreement_model: string | null;
  agreement_rate: number | null;
  wholesale_discount_pct: number;
  status: string;
  tenant_count: number;
  active_tenants: number;
  extension_count: number;
  seat_count: number;
  did_count: number;
  revenue_cents: number;
};

type Agreement = { id: number; name: string; model: string; rate: number; description: string };

/** The rate means something different under each model, so spell it out. */
function rateSummary(model: string | null, rate: number | null) {
  if (rate === null || model === null) return '--';
  if (model === 'markup') return 'retail − wholesale';
  // Kept for any reseller still on a withdrawn agreement: the offer is gone,
  // the rows that reference it are not.
  if (model === 'fixed_margin') return `${money(rate)}/user`;
  return `${rate}%`;
}

export function Resellers() {
  const [editing, setEditing] = useState<Reseller | null>(null);
  const [creating, setCreating] = useState(false);

  const { data: resellers = [], isLoading } = useQuery({
    queryKey: ['resellers'],
    queryFn: () => api<Reseller[]>('/resellers'),
  });

  const remove = useAction({
    request: (r: Reseller) => del(`/resellers/${r.id}`),
    invalidate: [['resellers'], ['dashboard']],
    success: 'Reseller deleted',
  });

  const columns: Column<Reseller>[] = [
    {
      key: 'name',
      header: 'Reseller',
      render: (r) => (
        <div className="flex items-center gap-2.5">
          <span className="h-7 w-7 shrink-0 rounded-lg" style={{ background: r.brand_color }} />
          <div>
            {/* The name opens their book of customers. What you want after
                looking at a reseller is almost always who they sell to. */}
            <p className="font-medium text-slate-900 dark:text-neutral-100">
              <Link
                to={`/resellers/${r.id}`}
                className="hover:text-indigo-600 hover:underline dark:hover:text-indigo-400"
              >
                {r.name}
              </Link>
            </p>
            <p className="text-xs text-slate-500 dark:text-neutral-400">{r.brand_name}</p>
          </div>
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (r) => (
        <Badge tone={statusTone(r.status)}>
          <StatusDot tone={statusTone(r.status)} />
          {r.status}
        </Badge>
      ),
    },
    {
      key: 'tenants',
      header: 'Customers',
      align: 'right',
      render: (r) => (
        <span className="tnum">
          {r.active_tenants}
          <span className="text-slate-400"> / {r.tenant_count}</span>
        </span>
      ),
    },
    { key: 'seats', header: 'Subscribers', align: 'right', render: (r) => <span className="tnum">{number(r.seat_count)}</span> },
    { key: 'did', header: 'Numbers', align: 'right', render: (r) => <span className="tnum">{number(r.did_count)}</span> },
    {
      key: 'margin',
      header: 'Earns by',
      render: (r) => (
        <div>
          <p className="text-xs font-medium text-slate-800 dark:text-neutral-200">
            {r.agreement_name ?? 'Legacy discount'}
          </p>
          <p className="tnum text-xs text-slate-500 dark:text-neutral-400">
            {r.agreement_name ? rateSummary(r.agreement_model, r.agreement_rate) : `${r.wholesale_discount_pct}%`}
          </p>
        </div>
      ),
    },
    {
      key: 'rev',
      header: 'Collected',
      align: 'right',
      render: (r) => <span className="tnum font-medium">{money(r.revenue_cents)}</span>,
    },
    {
      key: 'actions',
      header: '',
      align: 'right',
      render: (r) => (
        <div className="flex justify-end gap-1.5">
          <Button size="sm" onClick={() => setEditing(r)}>
            Edit
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => confirm(`Delete ${r.name}? This only works with zero customers.`) && remove.mutate(r)}
          >
            Delete
          </Button>
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Resellers"
        subtitle="Partners who sell and support their own book of customers"
        actions={
          <Button variant="primary" onClick={() => setCreating(true)}>
            New reseller
          </Button>
        }
      />

      <Card>
        {isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable columns={columns} rows={resellers} rowKey={(r) => r.id} empty="No resellers yet" paginate="resellers" />
        )}
      </Card>

      {(creating || editing) && (
        <ResellerModal
          reseller={editing}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      )}
    </>
  );
}

function ResellerModal({ reseller, onClose }: { reseller: Reseller | null; onClose: () => void }) {
  const [form, setForm] = useState<any>(
    reseller ?? {
      name: '',
      slug: '',
      brand_name: '',
      brand_color: '#4f46e5',
      support_email: '',
      support_phone: '',
      reseller_plan_id: '',
      wholesale_discount_pct: 30,
      status: 'active',
      admin_email: '',
      admin_name: '',
      admin_password: '',
    },
  );
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  const { data: agreements = [] } = useQuery({
    queryKey: ['reseller-plans'],
    queryFn: () => api<Agreement[]>('/billing/reseller-plans'),
  });
  const chosen = agreements.find((a) => a.id === Number(form.reseller_plan_id));

  // Select the first agreement as soon as the list arrives, for a new
  // reseller who has not chosen one. There is no such thing as a reseller on
  // no terms, and leaving the field blank only invites somebody to submit it
  // that way -- which is how the first reseller on a fresh install used to
  // fail. An existing reseller keeps whatever it is already on.
  useEffect(() => {
    if (!reseller && !form.reseller_plan_id && agreements.length) {
      set({ reseller_plan_id: agreements[0].id });
    }
  }, [agreements, reseller, form.reseller_plan_id]);

  const save = useAction({
    request: (body: any) => (reseller ? patch(`/resellers/${reseller.id}`, body) : post('/resellers', body)),
    invalidate: [['resellers'], ['dashboard']],
    success: reseller ? 'Reseller updated' : 'Reseller created',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={reseller ? `Edit ${reseller.name}` : 'New reseller'}
      description="Resellers get their own branding, plans and customer book"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(form)}>
            {save.isPending ? 'Saving...' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Company name">
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} />
          </Field>
          {!reseller && (
            <Field label="Slug">
              <Input value={form.slug} onChange={(e) => set({ slug: e.target.value })} placeholder="northwind" />
            </Field>
          )}
          <Field label="Brand name" hint="Shown to their customers in the portal">
            <Input value={form.brand_name} onChange={(e) => set({ brand_name: e.target.value })} />
          </Field>
          <Field label="Brand colour">
            <div className="flex gap-2">
              <input
                type="color"
                value={form.brand_color}
                onChange={(e) => set({ brand_color: e.target.value })}
                className="h-9.5 w-12 rounded-lg border border-slate-300 dark:border-neutral-700"
              />
              <Input value={form.brand_color} onChange={(e) => set({ brand_color: e.target.value })} />
            </div>
          </Field>
          <Field label="Support email">
            <Input type="email" value={form.support_email} onChange={(e) => set({ support_email: e.target.value })} />
          </Field>
          <Field label="Support phone">
            <Input value={form.support_phone} onChange={(e) => set({ support_phone: e.target.value })} />
          </Field>
          <Field
            label="How they earn"
            className="sm:col-span-2"
            hint={chosen?.description ?? 'Their commercial agreement with the platform — set here, not by them'}
          >
            <Select
              value={form.reseller_plan_id ?? ''}
              onChange={(e) => set({ reseller_plan_id: e.target.value ? Number(e.target.value) : null })}
            >
              <option value="">Choose an agreement...</option>
              {agreements.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} — {rateSummary(a.model, a.rate)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Status">
            <Select value={form.status} onChange={(e) => set({ status: e.target.value })}>
              <option value="active">Active</option>
              <option value="suspended">Suspended</option>
            </Select>
          </Field>
        </div>

        {!reseller && (
          <div className="space-y-4 border-t border-slate-200 pt-4 dark:border-neutral-800">
            <p className="text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
              Reseller administrator
            </p>
            {/* Not optional in practice: a reseller with no login is a
                reseller who cannot sign in, and nothing else on this screen
                would have said so. Skipping it is still allowed -- somebody
                may be setting the company up before they know who runs it --
                but it is stated rather than left to be discovered. */}
            <p className="-mt-2 text-xs text-slate-500 dark:text-neutral-400">
              Their sign-in. Without it nobody at {form.name || 'this reseller'} can log in, and
              you will need to add a staff login for them before they can.
            </p>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Name">
                <Input value={form.admin_name} onChange={(e) => set({ admin_name: e.target.value })} />
              </Field>
              <Field label="Email">
                <Input type="email" value={form.admin_email} onChange={(e) => set({ admin_email: e.target.value })} />
              </Field>
              <Field
                label="Temporary password"
                error={
                  form.admin_email && (form.admin_password ?? '').length < 8
                    ? 'At least 8 characters'
                    : undefined
                }
                hint="They can change it after signing in"
              >
                <Input
                  value={form.admin_password}
                  onChange={(e) => set({ admin_password: e.target.value })}
                />
              </Field>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
