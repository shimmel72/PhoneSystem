import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { post, useAction } from '../lib/hooks';
import { date, money, number } from '../lib/format';
import {
  Badge, Button, Card, Column, DataTable, LoadingBlock, PageHeader, Select, StatusDot, statusTone,
} from '../components/ui';
import { InvoiceDetail } from './Billing';

type Invoice = {
  id: number;
  number: string;
  tenant_id: number;
  tenant_name: string;
  reseller_name: string;
  period_start: string;
  status: string;
  total_cents: number;
  paid_cents: number;
  due_date: string;
};

/** The admin-side invoice book (customers get the friendlier Billing page). */
export function Invoices() {
  const [status, setStatus] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const { isSuper } = useAuth();

  const { data: invoices = [], isLoading } = useQuery({
    queryKey: ['invoices', status],
    queryFn: () => api<Invoice[]>(`/billing/invoices${qs({ status })}`),
  });

  const generate = useAction({
    request: () => post('/billing/invoices/generate', {}),
    invalidate: [['invoices'], ['dashboard']],
    success: (d: any) =>
      `${d.created.length} invoice(s) generated${d.skipped.length ? `, ${d.skipped.length} skipped` : ''}`,
  });

  const totals = invoices.reduce(
    (acc, i) => ({
      billed: acc.billed + i.total_cents,
      outstanding: acc.outstanding + (i.status === 'paid' || i.status === 'void' ? 0 : i.total_cents - i.paid_cents),
      overdue: acc.overdue + (i.status === 'overdue' ? i.total_cents : 0),
    }),
    { billed: 0, outstanding: 0, overdue: 0 },
  );

  const columns: Column<Invoice>[] = [
    { key: 'number', header: 'Invoice', render: (i) => <span className="tnum font-medium text-slate-900 dark:text-neutral-100">{i.number}</span> },
    { key: 'tenant', header: 'Account', render: (i) => <div><p>{i.tenant_name}</p><p className="text-xs text-slate-500 dark:text-neutral-400">{i.reseller_name}</p></div> },
    { key: 'period', header: 'Period', render: (i) => <span className="text-xs">{date(i.period_start)}</span> },
    { key: 'due', header: 'Due', render: (i) => <span className="text-xs">{date(i.due_date)}</span> },
    {
      key: 'status', header: 'Status',
      render: (i) => (
        <Badge tone={statusTone(i.status)}>
          <StatusDot tone={statusTone(i.status)} />
          {i.status}
        </Badge>
      ),
    },
    { key: 'total', header: 'Total', align: 'right', render: (i) => <span className="tnum font-medium">{money(i.total_cents)}</span> },
    {
      key: 'balance', header: 'Balance', align: 'right',
      render: (i) => {
        const bal = i.total_cents - i.paid_cents;
        return bal > 0 && i.status !== 'void' ? (
          <span className="tnum text-amber-700 dark:text-amber-400">{money(bal)}</span>
        ) : (
          <span className="text-xs text-slate-400">--</span>
        );
      },
    },
    {
      key: 'act', header: '', align: 'right',
      render: (i) => (
        <Button size="sm" onClick={() => setOpen(i.id)}>
          View
        </Button>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Invoices"
        subtitle="Billing across every account you manage"
        actions={
          <>
            <Select value={status} onChange={(e) => setStatus(e.target.value)} className="w-40">
              <option value="">All statuses</option>
              <option value="draft">Draft</option>
              <option value="open">Open</option>
              <option value="overdue">Overdue</option>
              <option value="paid">Paid</option>
              <option value="void">Void</option>
            </Select>
            <Button variant="primary" disabled={generate.isPending} onClick={() => generate.mutate(undefined)}>
              {generate.isPending ? 'Running…' : 'Run billing for this month'}
            </Button>
            {/* The year's money, laid out for a return. A new tab, because it
                is read beside a return rather than instead of this list, and
                the operator's alone: it shows every reseller's earnings. */}
            {isSuper && (
              <Button as="a" href="/tax-tool" target="_blank" rel="noopener noreferrer">
                Tax Tool
              </Button>
            )}
          </>
        }
      />

      <div className="mb-6 grid gap-4 sm:grid-cols-4">
        {[
          { label: 'Invoices', value: number(invoices.length) },
          { label: 'Billed', value: money(totals.billed) },
          { label: 'Outstanding', value: money(totals.outstanding) },
          { label: 'Overdue', value: money(totals.overdue) },
        ].map((s) => (
          <Card key={s.label} className="px-4 py-3">
            <p className="text-xs text-slate-500 dark:text-neutral-400">{s.label}</p>
            <p className="tnum mt-1 text-xl font-semibold text-slate-900 dark:text-neutral-50">{s.value}</p>
          </Card>
        ))}
      </div>

      <Card>
        {isLoading ? <LoadingBlock /> : <DataTable columns={columns} rows={invoices} rowKey={(i) => i.id} empty="No invoices yet — run billing to create the first batch" paginate="invoices" />}
      </Card>

      {open && <InvoiceDetail invoiceId={open} onClose={() => setOpen(null)} adminView />}
    </>
  );
}
