import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { del, patch, post, put, useAction } from '../lib/hooks';
import { useReseller } from '../lib/reseller';
import { money, number } from '../lib/format';
import {
  Badge, Button, Card, Column, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal,
  PageHeader, PasswordField, Select, StatusDot, statusTone,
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
  house: number;
};

type Agreement = { id: number; name: string; model: string; rate: number; description: string };

/** The rate means something different under each model, so spell it out. */
function rateSummary(model: string | null, rate: number | null) {
  if (rate === null || model === null) return '—';
  if (model === 'markup') return 'retail − wholesale';
  // The platform bills the customer and pays the difference out monthly.
  if (model === 'coop') return 'customer price − buy price, paid monthly';
  // Kept for any reseller still on a withdrawn agreement: the offer is gone,
  // the rows that reference it are not.
  if (model === 'fixed_margin') return `${money(rate)}/user`;
  return `${rate}%`;
}

export function Resellers() {
  const [editing, setEditing] = useState<Reseller | null>(null);
  const [creating, setCreating] = useState(false);
  const viewing = useReseller();

  // The list of every reseller is the platform's view, so arriving here is
  // leaving whichever reseller the operator was inside. Otherwise the list
  // would be narrowed to that one reseller by the scope they are still in.
  useEffect(() => {
    viewing.leave();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
                className="hover:text-brand-600 hover:underline dark:hover:text-brand-400"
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
            {r.house ? 'Our own direct sales' : (r.agreement_name ?? 'Legacy discount')}
          </p>
          <p className="tnum text-xs text-slate-500 dark:text-neutral-400">
            {r.house ? 'earns nothing' : r.agreement_name ? rateSummary(r.agreement_model, r.agreement_rate) : `${r.wholesale_discount_pct}%`}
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
          <Button needs="PATCH /api/resellers/:id" size="sm" onClick={() => setEditing(r)}>
            Edit
          </Button>
          <Button needs="DELETE /api/resellers/:id"
            size="sm"
            variant="ghost"
            onClick={() => confirm(`Delete ${r.name}? This only works with zero customers. Its payout statements, bank details and tax forms go with it: download its payout records first (open the reseller, then Payouts).`) && remove.mutate(r)}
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
          <Button needs="POST /api/resellers" variant="primary" onClick={() => setCreating(true)}>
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
            {save.isPending ? 'Saving…' : 'Save'}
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
              <option value="">Choose an agreement…</option>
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

        {reseller && <OwnSales reseller={reseller} />}

        {/* An existing reseller edits the logins it has, rather than being
            offered a second one it does not need. */}
        {reseller && <ResellerLogins resellerId={reseller.id} name={reseller.name} />}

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
              <PasswordField
                label="Temporary password"
                required
                hint="They can change it after signing in"
                error={
                  form.admin_email && (form.admin_password ?? '').length < 12
                    ? 'At least 12 characters'
                    : undefined
                }
                value={form.admin_password}
                onChange={(v) => set({ admin_password: v })}
              />
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

/**
 * Marks this reseller as the platform's own direct sales. Its own button and
 * not a field of the form: it stops the reseller being paid, so what is owed
 * is said first, and nothing else being saved can do it by accident.
 */
function OwnSales({ reseller }: { reseller: Reseller }) {
  const [on, setOn] = useState(Boolean(reseller.house));
  const save = useAction({
    request: (body: { house: boolean; leave_unpaid?: boolean }) => put(`/resellers/${reseller.id}/house`, body),
    invalidate: [['resellers'], ['dashboard'], ['payouts']],
    success: (_d, v) => (v.house ? `${reseller.name} is now your own direct sales` : `${reseller.name} is an ordinary reseller again`),
    onDone: (_d, v) => setOn(v.house),
  });
  // Said before it is marked, because marking it leaves that unpaid.
  const { data: payouts } = useQuery({
    queryKey: ['payouts', reseller.id],
    queryFn: () => api<{ pending: { total_cents: number }; due_cents: number }>(`/billing/payouts?resellerId=${reseller.id}`),
  });
  const owed = payouts ? payouts.pending.total_cents + payouts.due_cents : 0;
  return (
    <div className="space-y-2 border-t border-slate-200 pt-4 dark:border-neutral-800">
      <p className="text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">Our own direct sales</p>
      <p className="text-xs text-slate-500 dark:text-neutral-400">
        {on
          ? 'This is where the customers you sold yourself live. It earns nothing, and is in no payout or total of what resellers were paid.'
          : 'For the one reseller that is really you, holding the customers you sold yourself. It earns nothing, is never paid out, and its customers see your name and are billed by you.'}
      </p>
      <Button
        size="sm"
        disabled={save.isPending || !payouts}
        onClick={() => {
          if (confirm(on ? `Make ${reseller.name} an ordinary reseller again? What it had earned before is owed again.` : `Mark ${reseller.name} as your own direct sales? It stops earning and is not paid out.${owed > 0 ? ` ${money(owed)} it has earned was never paid, and stays unpaid.` : ''}`)) {
            save.mutate({ house: !on, ...(!on && owed > 0 ? { leave_unpaid: true } : {}) });
          }
        }}
      >
        {on ? 'Make it an ordinary reseller' : 'Mark as our own direct sales'}
      </Button>
      <ErrorNote error={save.error} />
    </div>
  );
}

/**
 * The logins that can sign in as this reseller, edited where the reseller is.
 *
 * A reseller is an account and gets set up like one, which means its sign-in
 * belongs on its own screen rather than on a staff directory somewhere else.
 * Before this, somebody editing a reseller could not tell from here whether it
 * had a login at all -- and a reseller with none is a company that cannot sign
 * in, which nothing said out loud.
 *
 * The writes go to /staff, which already owns them: the same rank checks, the
 * same audit entries, the same welcome mail. This is the reseller's view of
 * them, not a second way to do it.
 */
function ResellerLogins({ resellerId, name }: { resellerId: number; name: string }) {
  const key = ['reseller', resellerId];
  const { data, isLoading } = useQuery({
    queryKey: key,
    queryFn: () => api<any>(`/resellers/${resellerId}`),
  });
  const logins: any[] = data?.logins ?? [];
  const [editing, setEditing] = useState<number | null>(null);
  const [draft, setDraft] = useState<any>({});
  const [adding, setAdding] = useState(false);
  const [fresh, setFresh] = useState({ email: '', name: '', password: '' });

  const save = useAction({
    request: (row: any) => patch(`/staff/${row.id}`, { email: row.email, name: row.name, status: row.status }),
    invalidate: [key, ['staff']],
    success: 'Login updated',
    onDone: () => setEditing(null),
  });

  const reset = useAction({
    request: ({ id, password }: any) => post(`/staff/${id}/reset-password`, { password }),
    invalidate: [key],
    success: 'Password changed — every session they had is now signed out',
  });

  const add = useAction({
    request: () =>
      post('/staff', { ...fresh, role: 'reseller_admin', reseller_id: resellerId }),
    invalidate: [key, ['staff']],
    success: 'Login created',
    onDone: () => {
      setAdding(false);
      setFresh({ email: '', name: '', password: '' });
    },
  });

  return (
    <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
      <p className="text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
        Sign-in
      </p>

      {isLoading ? (
        <LoadingBlock />
      ) : logins.length === 0 ? (
        // The state worth saying out loud: the company exists and nobody
        // there can get in.
        <p className="text-xs text-amber-700 dark:text-amber-400">
          Nobody at {name} can sign in — there is no login on this reseller yet.
        </p>
      ) : (
        <div className="space-y-2">
          {logins.map((l) => (
            <div
              key={l.id}
              className="rounded-lg border border-slate-200 p-2 dark:border-neutral-800"
            >
              {editing === l.id ? (
                <div className="space-y-2">
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Field label="Name">
                      <Input
                        value={draft.name ?? ''}
                        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                      />
                    </Field>
                    <Field label="Email">
                      <Input
                        type="email"
                        value={draft.email ?? ''}
                        onChange={(e) => setDraft({ ...draft, email: e.target.value })}
                      />
                    </Field>
                  </div>
                  <Field label="Status">
                    <Select
                      value={draft.status ?? 'active'}
                      onChange={(e) => setDraft({ ...draft, status: e.target.value })}
                    >
                      <option value="active">Active</option>
                      <option value="disabled">Disabled</option>
                    </Select>
                  </Field>
                  <ErrorNote error={save.error} />
                  <div className="flex gap-2">
                    <Button
                      variant="primary"
                      disabled={save.isPending}
                      onClick={() => save.mutate({ id: l.id, ...draft })}
                    >
                      {save.isPending ? 'Saving…' : 'Save'}
                    </Button>
                    <Button onClick={() => setEditing(null)}>Cancel</Button>
                  </div>
                </div>
              ) : (
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">
                      {l.name}
                      {l.status !== 'active' && (
                        <Badge tone="neutral" >{l.status}</Badge>
                      )}
                    </p>
                    <p className="text-xs text-slate-500 dark:text-neutral-400">{l.email}</p>
                    <p className="text-xs text-slate-400">
                      {l.role === 'reseller_admin' ? 'Administrator' : l.role}
                      {l.last_login_at ? ` · last signed in ${l.last_login_at}` : ' · never signed in'}
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-1.5">
                    <Button
                      size="sm"
                      onClick={() => {
                        setDraft({ name: l.name, email: l.email, status: l.status });
                        setEditing(l.id);
                      }}
                    >
                      Edit
                    </Button>
                    <Button
                      size="sm"
                      onClick={() => {
                        // Typed here rather than generated, so whoever changes
                        // it is the one who knows it. Said out loud that it
                        // ends their sessions, because it does.
                        const password = prompt(
                          `New password for ${l.email}. At least 12 characters. This signs them out everywhere.`,
                        );
                        if (password) reset.mutate({ id: l.id, password });
                      }}
                    >
                      Set password
                    </Button>
                  </div>
                </div>
              )}
            </div>
          ))}
          <ErrorNote error={reset.error} />
        </div>
      )}

      {adding ? (
        <div className="space-y-2 rounded-lg border border-slate-200 p-2 dark:border-neutral-800">
          <div className="grid gap-2 sm:grid-cols-2">
            <Field label="Name">
              <Input value={fresh.name} onChange={(e) => setFresh({ ...fresh, name: e.target.value })} />
            </Field>
            <Field label="Email">
              <Input
                type="email"
                value={fresh.email}
                onChange={(e) => setFresh({ ...fresh, email: e.target.value })}
              />
            </Field>
          </div>
          <PasswordField
            label="Temporary password"
            required
            hint="They can change it after signing in"
            error={fresh.password && fresh.password.length < 12 ? 'At least 12 characters' : undefined}
            value={fresh.password}
            onChange={(v) => setFresh({ ...fresh, password: v })}
          />
          <ErrorNote error={add.error} />
          <div className="flex gap-2">
            <Button
              variant="primary"
              disabled={add.isPending || !fresh.email || fresh.password.length < 12}
              onClick={() => add.mutate(undefined)}
            >
              {add.isPending ? 'Creating…' : 'Create login'}
            </Button>
            <Button onClick={() => setAdding(false)}>Cancel</Button>
          </div>
        </div>
      ) : (
        <Button onClick={() => setAdding(true)}>Add a login</Button>
      )}
    </div>
  );
}
