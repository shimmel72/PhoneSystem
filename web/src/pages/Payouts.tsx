import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, download } from '../lib/api';
import { ProgrammeRecords } from '../components/reseller-programme';
import { PaidTo, ResellerMoney } from '../components/reseller-money';
import { useAuth } from '../lib/auth';
import { may } from '../lib/may';
import { useReseller } from '../lib/reseller';
import { post, useAction } from '../lib/hooks';
import { date, dateTime, money } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal, PageHeader,
  type Column,
} from '../components/ui';

/**
 * What a Co-Op reseller has earned, and what they have been paid.
 *
 * Under Co-Op the platform bills the reseller's customers and collects, and
 * pays the reseller the difference between what each customer paid and the
 * reseller's buy price. This is that account: what is waiting, when it will
 * be paid, every statement so far, and the invoices each amount came from.
 *
 * A reseller sees their own. The platform, outside any reseller, sees
 * everybody -- who is owed what and which statements are waiting -- and is
 * the one who cuts a statement early or marks one paid. Inside a reseller it
 * sees that reseller's, with the same two buttons.
 */

type Line = {
  id: number;
  kind: 'margin' | 'reversal';
  tenant_name: string;
  invoice_number: string;
  retail_cents: number;
  wholesale_cents: number;
  total_cents: number;
  collected_cents: number;
  amount_cents: number;
  created_at: string;
};
type Statement = {
  id: number;
  reseller_id: number;
  reseller_name: string;
  number: string;
  period: string;
  total_cents: number;
  status: 'due' | 'paid';
  issued_at: string;
  due_date: string;
  paid_at: string | null;
  paid_reference: string;
  paid_by: string;
  lines?: Line[];
};
type Mine = {
  reseller: { id: number; name: string };
  coop: boolean;
  /** The platform's own direct sales: earns nothing. */
  house?: boolean;
  /** On wholesale terms: buys from the platform and bills its own customers. */
  wholesale?: boolean;
  coop_since: string | null;
  minimum_cents: number;
  next_payout_date: string;
  pending: { total_cents: number; payable: boolean; lines: Line[] };
  statements: Statement[];
  paid_cents: number;
  due_cents: number;
};
type Overview = {
  minimum_cents: number;
  next_payout_date: string;
  /** The platform's own direct sales, in none of these figures. */
  house: { id: number; name: string } | null;
  resellers: {
    reseller_id: number; reseller_name: string; coop: boolean; pending_cents: number; due_cents: number; paid_cents: number;
    details: { method_name: string | null; last4: string; hold_until: string | null };
    tax_form: { kind: string } | null;
  }[];
  due: Statement[];
};

const lineColumns: Column<Line>[] = [
  { key: 'invoice', header: 'Invoice', mobile: 'title', render: (l) => <span className="tnum font-medium text-slate-900 dark:text-neutral-100">{l.invoice_number}</span> },
  { key: 'account', header: 'Account', render: (l) => l.tenant_name || '—' },
  { key: 'when', header: 'Recorded', render: (l) => <span className="text-xs">{date(l.created_at)}</span> },
  {
    key: 'basis', header: 'From',
    // What the amount was worked out from, so nobody has to take it on trust.
    render: (l) => (
      <span className="text-xs text-slate-500 dark:text-neutral-400">
        {money(l.retail_cents)} charged − {money(l.wholesale_cents)} buy price
        {l.collected_cents < l.total_cents ? `, ${money(l.collected_cents)} of ${money(l.total_cents)} collected` : ''}
      </span>
    ),
  },
  {
    key: 'amount', header: 'Earned', align: 'right',
    render: (l) => (
      <span className={`tnum font-medium ${l.amount_cents < 0 ? 'text-red-700 dark:text-red-400' : 'text-slate-900 dark:text-neutral-100'}`}>
        {money(l.amount_cents)}
        {l.kind === 'reversal' ? ' (taken back)' : ''}
      </span>
    ),
  },
];

export function Payouts() {
  const { isPlatform: isSuper, user } = useAuth();
  const viewing = useReseller();
  // The operator outside any reseller sees everybody; anyone else sees one.
  const everybody = isSuper && !viewing.viewing;
  const { data, isLoading, error } = useQuery({
    queryKey: ['payouts', everybody ? 'all' : (viewing.current?.id ?? 'own')],
    queryFn: () => api<Mine & { overview?: Overview }>('/billing/payouts'),
  });
  const [open, setOpen] = useState<number | null>(null);
  const [paying, setPaying] = useState<Statement | null>(null);

  const run = useAction<number | undefined, { cut: Statement[] }>({
    request: (resellerId) => post('/billing/payouts/run', resellerId ? { reseller_id: resellerId } : {}) as Promise<{ cut: Statement[] }>,
    invalidate: [['payouts']],
    success: (d) =>
      d.cut.length
        ? `${d.cut.length} statement${d.cut.length === 1 ? '' : 's'} cut — now pay ${d.cut.length === 1 ? 'it' : 'them'} and mark ${d.cut.length === 1 ? 'it' : 'them'} paid`
        : 'Nothing to pay out: nobody is owed the minimum yet',
  });

  if (isLoading) return <LoadingBlock />;
  if (error || !data) return <ErrorNote error={error ?? new Error('Payouts could not be loaded')} />;

  const statementColumns: Column<Statement>[] = [
    { key: 'number', header: 'Statement', mobile: 'title', render: (s) => <span className="tnum font-medium text-slate-900 dark:text-neutral-100">{s.number}</span> },
    ...(everybody ? [{ key: 'reseller', header: 'Reseller', render: (s: Statement) => s.reseller_name } as Column<Statement>] : []),
    { key: 'due', header: 'Due', render: (s) => <span className="text-xs">{date(s.due_date)}</span> },
    {
      key: 'status', header: 'Status',
      render: (s) =>
        s.status === 'paid' ? (
          <span>
            <Badge tone="good">paid</Badge>
            <span className="ml-2 text-xs text-slate-500 dark:text-neutral-400">
              {s.paid_at ? dateTime(s.paid_at) : ''}
              {s.paid_reference ? ` · ${s.paid_reference}` : ''}
            </span>
          </span>
        ) : (
          <Badge tone="warning">due</Badge>
        ),
    },
    { key: 'total', header: 'Amount', align: 'right', render: (s) => <span className="tnum font-medium">{money(s.total_cents)}</span> },
    {
      key: 'actions', header: '', align: 'right', mobile: 'actions',
      render: (s) => (
        <div className="flex justify-end gap-2">
          <Button size="sm" onClick={() => setOpen(s.id)}>View</Button>
          <Button size="sm" variant="ghost" onClick={() => download(`/reseller-programme/statements/${s.id}.pdf`, `${s.number}.pdf`)}>PDF</Button>
          <Button size="sm" variant="ghost" onClick={() => download(`/reseller-programme/statements/${s.id}.csv`, `${s.number}.csv`)}>CSV</Button>
          {isSuper && s.status === 'due' && (
            <Button needs="POST /api/billing/payouts/statements/:id/paid" size="sm" variant="primary" onClick={() => setPaying(s)}>Mark paid</Button>
          )}
        </div>
      ),
    },
  ];

  const rules = (minimum: number, next: string) =>
    `Paid on the last day of each month (next: ${date(next)}), once at least ${money(minimum)} is owed. Less than that carries into the following month.`;

  if (everybody && data.overview) {
    const o = data.overview;
    const owed = o.resellers.reduce((t, r) => t + r.pending_cents, 0);
    return (
      <>
        <PageHeader
          title="Reseller payouts"
          subtitle="What each Co-Op reseller has earned on money you collected, and what you have paid them"
          actions={
            <Button needs="POST /api/billing/payouts/run" disabled={run.isPending} onClick={() => confirm('Cut statements now for every reseller who is owed the minimum? They are normally cut on the last day of the month.') && run.mutate(undefined)}>
              {run.isPending ? 'Cutting…' : 'Pay out now'}
            </Button>
          }
        />
        <div className="mb-6 grid gap-4 sm:grid-cols-3">
          {[
            { label: 'Earned, not yet on a statement', value: money(owed) },
            { label: 'Statements waiting to be paid', value: money(o.due.reduce((t, s) => t + s.total_cents, 0)) },
            { label: 'Paid so far', value: money(o.resellers.reduce((t, r) => t + r.paid_cents, 0)) },
          ].map((s) => (
            <Card key={s.label} className="px-4 py-3">
              <p className="text-xs text-slate-500 dark:text-neutral-400">{s.label}</p>
              <p className="tnum mt-1 text-xl font-semibold text-slate-900 dark:text-neutral-50">{s.value}</p>
            </Card>
          ))}
        </div>
        <p className="mb-6 text-xs text-slate-500 dark:text-neutral-400">
          {rules(o.minimum_cents, o.next_payout_date)} The money is sent from your bank; marking a statement paid records that it was.
        </p>
        <ErrorNote error={run.error} />

        <Card className="mb-6">
          <CardHeader title="Waiting to be paid" subtitle="Send each one, then mark it paid with the transfer's reference" />
          <DataTable columns={statementColumns} rows={o.due} rowKey={(s) => s.id} dense empty="Nothing is waiting to be paid" />
        </Card>

        <Card>
          <CardHeader title="By reseller" subtitle="Open a reseller and choose Payouts to see their statements and the invoices behind each amount" />
          <DataTable
            columns={[
              { key: 'name', header: 'Reseller', mobile: 'title', render: (r) => <span className="font-medium text-slate-900 dark:text-neutral-100">{r.reseller_name}</span> },
              { key: 'terms', header: 'Agreement', render: (r) => (r.coop ? <Badge tone="info">Co-Op</Badge> : <Badge tone="neutral">other terms</Badge>) },
              { key: 'to', header: 'Paid to', render: (r) => (r.coop || r.details.method_name || r.details.hold_until ? <PaidTo details={r.details} form={r.tax_form} /> : '—') },
              { key: 'pending', header: 'Earned, not yet paid out', align: 'right', render: (r) => <span className="tnum">{money(r.pending_cents)}</span> },
              { key: 'due', header: 'Due', align: 'right', render: (r) => <span className="tnum">{money(r.due_cents)}</span> },
              { key: 'paid', header: 'Paid', align: 'right', render: (r) => <span className="tnum">{money(r.paid_cents)}</span> },
            ]}
            rows={o.resellers}
            rowKey={(r) => r.reseller_id}
            dense
            empty="No resellers yet"
          />
          {o.house && (
            <p className="border-t border-slate-200 px-5 py-3 text-xs text-slate-500 dark:border-neutral-800 dark:text-neutral-400">
              {o.house.name} is your own direct sales: it earns nothing and is in none of these figures.
            </p>
          )}
        </Card>

        {open && <StatementDetail id={open} onClose={() => setOpen(null)} />}
        {paying && <MarkPaid statement={paying} onClose={() => setPaying(null)} />}
      </>
    );
  }

  const mine = data;
  return (
    <>
      <PageHeader
        title={isSuper ? `${mine.reseller.name} — payouts` : 'Payouts'}
        subtitle={
          isSuper
            ? 'What this reseller has earned on money you collected from their customers'
            : 'What you have earned on your customers’ paid invoices, and what you have been paid'
        }
        actions={
          isSuper && mine.coop ? (
            <Button needs="POST /api/billing/payouts/run" disabled={run.isPending || !mine.pending.payable} onClick={() => confirm(`Cut a statement now for ${money(mine.pending.total_cents)}?`) && run.mutate(mine.reseller.id)}>
              {run.isPending ? 'Cutting…' : 'Pay out now'}
            </Button>
          ) : undefined
        }
      />

      {!mine.coop ? (
        <Card className="px-5 py-4">
          <p className="text-sm text-slate-700 dark:text-neutral-200">
            {mine.house ? (
              'These are the platform’s own direct sales, so nothing is earned on them and nothing is paid out.'
            ) : (
              <>
                {isSuper ? 'This reseller is' : 'You are'} not on the Co-Op agreement, so nothing is paid out from here.
                Payouts are for resellers whose customers are billed by the platform.
              </>
            )}
          </p>
        </Card>
      ) : (
        <>
          <div className="mb-6 grid gap-4 sm:grid-cols-3">
            {[
              { label: 'Earned, not yet paid out', value: money(mine.pending.total_cents) },
              { label: 'On a statement, being paid', value: money(mine.due_cents) },
              { label: 'Paid so far', value: money(mine.paid_cents) },
            ].map((s) => (
              <Card key={s.label} className="px-4 py-3">
                <p className="text-xs text-slate-500 dark:text-neutral-400">{s.label}</p>
                <p className="tnum mt-1 text-xl font-semibold text-slate-900 dark:text-neutral-50">{s.value}</p>
              </Card>
            ))}
          </div>
          <p className="mb-6 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
            {isSuper ? 'They earn' : 'You earn'} what a customer was charged, before tax, less {isSuper ? 'their' : 'your'} buy price — when the
            invoice is paid, and in proportion if it is paid in part. {rules(mine.minimum_cents, mine.next_payout_date)}
            {mine.coop_since ? ` Counted on invoices issued since ${date(mine.coop_since)}.` : ''}
          </p>
          <ErrorNote error={run.error} />

          <Card className="mb-6">
            <CardHeader
              title="Earned, not yet paid out"
              subtitle={
                mine.pending.total_cents <= 0
                  ? 'Nothing waiting'
                  : mine.pending.payable
                    ? `${money(mine.pending.total_cents)} will be on the statement cut ${date(mine.next_payout_date)}`
                    : `${money(mine.pending.total_cents)} so far — paid out once it reaches ${money(mine.minimum_cents)}`
              }
            />
            <DataTable columns={lineColumns} rows={mine.pending.lines} rowKey={(l) => l.id} dense empty="Nothing has been collected since the last statement" paginate="payout-pending" />
          </Card>

          <Card>
            <CardHeader title="Statements" subtitle="Each is one payment, and lists the invoices it was for" />
            <DataTable columns={statementColumns} rows={mine.statements} rowKey={(s) => s.id} dense empty="No statement yet" paginate="payout-statements" />
          </Card>
        </>
      )}

      {/* Not for a technician with pricing access: that is for quoting, and
          the server keeps bank details to administrators. */}
      {user?.role !== 'reseller_tech' && may('GET /api/reseller-programme/:resellerId/money') && !mine.house && !mine.wholesale && <ResellerMoney resellerId={mine.reseller.id} isSuper={isSuper} />}

      <ProgrammeRecords resellerId={mine.reseller.id} isSuper={isSuper} wholesale={!mine.coop && Boolean(mine.wholesale)} />

      {open && <StatementDetail id={open} onClose={() => setOpen(null)} />}
      {paying && <MarkPaid statement={paying} onClose={() => setPaying(null)} />}
    </>
  );
}

function StatementDetail({ id, onClose }: { id: number; onClose: () => void }) {
  const { data, isLoading, error } = useQuery({
    queryKey: ['payouts', 'statement', id],
    queryFn: () => api<Statement>(`/billing/payouts/statements/${id}`),
  });
  return (
    <Modal open onClose={onClose} title={data ? `Statement ${data.number}` : 'Statement'} wide>
      {isLoading ? (
        <LoadingBlock />
      ) : error || !data ? (
        <ErrorNote error={error ?? new Error('The statement could not be loaded')} />
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-sm text-slate-600 dark:text-neutral-300">
              {data.reseller_name} · due {date(data.due_date)}
              {data.status === 'paid' ? ` · paid ${data.paid_at ? dateTime(data.paid_at) : ''}${data.paid_reference ? ` (${data.paid_reference})` : ''}` : ' · not yet paid'}
            </p>
            <p className="tnum text-xl font-semibold text-slate-900 dark:text-neutral-50">{money(data.total_cents)}</p>
          </div>
          <DataTable columns={lineColumns} rows={data.lines ?? []} rowKey={(l) => l.id} dense empty="No lines" />
        </div>
      )}
    </Modal>
  );
}

function MarkPaid({ statement, onClose }: { statement: Statement; onClose: () => void }) {
  const [reference, setReference] = useState('');
  const [another, setAnother] = useState(false);
  // Where it goes, and whether that was changed in the last three days.
  const { data: where } = useQuery({
    queryKey: ['reseller-money', statement.reseller_id],
    queryFn: () =>
      api<{
        details: { method_name: string; account_last4: string } | null;
        held: { hold_until: string; account_last4: string } | null;
      }>(`/reseller-programme/${statement.reseller_id}/money`),
  });
  const paid = useAction({
    request: () => post(`/billing/payouts/statements/${statement.id}/paid`, { reference, ...(where?.held ? { another_way: another } : {}) }),
    invalidate: [['payouts']],
    success: `${statement.number} marked paid`,
    onDone: onClose,
  });
  return (
    <Modal
      open
      onClose={onClose}
      title={`Mark ${statement.number} paid`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={paid.isPending || Boolean(where?.held && !another)} onClick={() => paid.mutate(undefined)}>
            {paid.isPending ? 'Saving…' : `Mark ${money(statement.total_cents)} paid`}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <p className="text-sm text-slate-600 dark:text-neutral-300">
          This records that you have sent {statement.reseller_name} {money(statement.total_cents)}. It does not move any
          money: send the payment from your bank first.
        </p>
        {where?.details && (
          <p className="text-sm text-slate-600 dark:text-neutral-300">
            Payouts go by {where.details.method_name.toLowerCase().replace('ach', 'ACH')}
            {where.details.account_last4 ? `, to the account ending ${where.details.account_last4}` : ''}.
          </p>
        )}
        {where?.held && (
          <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200">
            <p>
              Their payout details were changed, and the new ones{where.held.account_last4 ? ` (ending ${where.held.account_last4})` : ''} are on hold until{' '}
              {dateTime(where.held.hold_until)}. Send nothing to them before then.
            </p>
            <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-0.5" checked={another} onChange={(e) => setAnother(e.target.checked)} />
              {where.details ? 'I paid it to the details from before, or another way' : 'I paid it another way'}
            </label>
          </div>
        )}
        <Field label="Reference" hint="The transfer or cheque number, so the payment can be found later. Optional.">
          <Input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="ACH 4417" maxLength={200} />
        </Field>
        <ErrorNote error={paid.error} />
      </div>
    </Modal>
  );
}
