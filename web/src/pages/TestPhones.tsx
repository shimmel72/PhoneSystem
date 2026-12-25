import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenant, useTenantScope } from '../lib/tenant';
import { del, post, useAction } from '../lib/hooks';
import { relative } from '../lib/format';
import {
  Bench, Checks, Counts, Limits, PhoneDrawing, ReportView, ResultBadge, TRANSPORT_WORDS, useCatalogue,
  type Report, type Result, type Session, type VirtualPhone,
} from '../components/test-phone';
import { Badge, Button, Card, CardHeader, DataTable, EmptyState, ErrorNote, Field, LoadingBlock, Modal, Select, type Column } from '../components/ui';
import { KeysModal } from './Devices';

type TestPhone = {
  id: number; label: string; virtual_phone: string; virtual_until: string; vendor: string; model: string; transport: string;
  extension_id: number; extension_number: string; extension_name: string; template_name: string; phone_model_id: number;
};
type LineRow = { id: number; number: string; display_name: string; phones: number };
type Template = { id: number; vendor: string; model: string; template: string; format: string; file_pattern: string; status: string };
type MatrixRow = { phone: VirtualPhone; template: { vendor: string; model: string }; transport: string; verdict: Result; counts: Record<Result, number>; checks: any[] };

const BASE = '/provisioning/test-phones';

/**
 * Trying a make, a model and a template with no phone on the desk.
 *
 * Inside an account a phone can be plugged in: a line of its own is made for
 * it, it registers with the switch, and it takes calls. With no account chosen
 * there is no line to give it, so only its file is read.
 */
export function TestPhones({ templates }: { templates: Template[] }) {
  const { isSuper, isResellerAdmin } = useAuth();
  const { entered, current } = useTenant();
  const { params, ready } = useTenantScope();
  const qc = useQueryClient();
  const writesTemplates = isSuper || isResellerAdmin;
  const { data: catalogue, error: catalogueError } = useCatalogue();
  const list = useQuery({
    queryKey: ['test-phones', params],
    queryFn: () => api<{ data: TestPhone[]; sessions: Session[]; lines: LineRow[] }>(`${BASE}${qs(params)}`, { envelope: true }),
    enabled: ready && entered,
    refetchInterval: 15_000,
  });

  const [vendor, setVendor] = useState('Yealink');
  const [phoneId, setPhoneId] = useState('');
  const [lineId, setLineId] = useState('');
  const [transport, setTransport] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [open, setOpen] = useState<{ phone: TestPhone; start: boolean; session: Session | null; turn: number } | null>(null);
  const [keys, setKeys] = useState<TestPhone | null>(null);

  const vendors = useMemo(() => [...new Set((catalogue?.data ?? []).map((p) => p.vendor))], [catalogue]);
  const phones = (catalogue?.data ?? []).filter((p) => p.vendor === vendor);
  const phone = phones.find((p) => p.id === phoneId) ?? phones[0];
  const lines = list.data?.lines ?? [];
  const line = lines.find((l) => String(l.id) === lineId) ?? lines[0];
  const via = transport || catalogue?.default_transport || '';
  const choices = templates.filter((t) => t.vendor === vendor && t.status === 'active');
  const template = choices.find((t) => String(t.id) === templateId) ?? null;
  const testPhones = list.data?.data ?? [];

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['test-phones'] });
    qc.invalidateQueries({ queryKey: ['devices'] });
  };
  const show = (p: TestPhone, start: boolean, session: Session | null = null) => {
    setOpen({ phone: p, start, session, turn: Date.now() });
    read.reset();
  };

  const make = useAction({
    request: () =>
      post(`${BASE}${qs(params)}`, {
        phone: phone!.id, extension_id: line!.id, transport: via, ...(template ? { phone_model_id: template.id } : {}),
      }),
    onDone: (made: TestPhone) => {
      refresh();
      show(made, true);
    },
  });
  /** One made earlier for the same thing is used again rather than joined by another. */
  const plugIn = () => {
    const same = testPhones.find(
      (t) => t.virtual_phone === phone?.id && t.extension_id === line?.id && t.transport === via && (!template || t.phone_model_id === template.id),
    );
    if (!same) return make.mutate(undefined);
    const session = list.data?.sessions.find((s) => s.device_id === same.id && s.status !== 'ended') ?? null;
    return show(same, !session, session);
  };

  const read = useAction({
    request: () => {
      const from = template ?? choices.find((t) => `${t.vendor} ${t.model}` === phone?.starter);
      if (!from) throw new Error(`There is no active template for the ${phone?.vendor} ${phone?.name}. Choose one from the list.`);
      return post(`${BASE}/rehearse/template`, {
        template: from.template, format: from.format, file_pattern: from.file_pattern, vendor: from.vendor, model: from.model, phone: phone!.id, transport: via,
      });
    },
    onDone: () => setOpen(null),
  });
  const report = read.data as Report | undefined;

  const remove = useAction({
    request: (p: TestPhone) => del(`${BASE}/${p.id}`),
    success: (_r: any, p: TestPhone) => `${p.label} removed`,
    onDone: (_r: any, p: TestPhone) => {
      refresh();
      if (open?.phone.id === p.id) setOpen(null);
    },
  });

  const columns: Column<TestPhone>[] = [
    {
      key: 'label',
      header: 'Test phone',
      render: (p) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">{p.vendor} {p.model} <Badge tone="info" className="ml-1">Test phone</Badge></p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">{TRANSPORT_WORDS[p.transport] ?? p.transport} · {p.template_name}</p>
        </div>
      ),
    },
    { key: 'line', header: 'Rings as', render: (p) => <span className="text-sm">{p.extension_number} {p.extension_name}</span> },
    {
      key: 'state',
      header: 'Now',
      render: (p) => {
        const s = list.data?.sessions.find((x) => x.device_id === p.id && x.status !== 'ended');
        return s ? <Badge tone="good">plugged in</Badge> : <Badge tone="neutral">unplugged</Badge>;
      },
    },
    { key: 'until', header: 'Removes itself', render: (p) => <span className="text-xs">{hoursUntil(p.virtual_until)}</span> },
    {
      key: 'act',
      header: '',
      align: 'right',
      render: (p) => {
        const s = list.data?.sessions.find((x) => x.device_id === p.id && x.status !== 'ended') ?? null;
        return (
          <div className="flex flex-wrap justify-end gap-1.5">
            <Button size="sm" onClick={() => show(p, !s, s)}>{s ? 'Show' : 'Plug in'}</Button>
            <Button size="sm" onClick={() => setKeys(p)}>Keys</Button>
            <Button size="sm" variant="ghost" disabled={remove.isPending} onClick={() => remove.mutate(p)}>Remove</Button>
          </div>
        );
      },
    },
  ];

  if (!catalogue) return catalogueError ? <ErrorNote error={catalogueError} /> : <LoadingBlock />;
  const liveOff = !catalogue.live.ok;

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader
          title="Try a phone you do not have"
          subtitle={
            entered
              ? `Software that acts like the model you choose, on a line at ${current?.name ?? 'this account'}`
              : 'Open one of your accounts to plug one in. Outside an account only its file can be read.'
          }
        />
        <div className="space-y-4 px-5 py-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Field label="Make">
              <Select value={vendor} onChange={(e) => { setVendor(e.target.value); setPhoneId(''); setTemplateId(''); }}>
                {vendors.map((v) => <option key={v}>{v}</option>)}
              </Select>
            </Field>
            <Field label="Model">
              <Select value={phone?.id ?? ''} onChange={(e) => setPhoneId(e.target.value)}>
                {phones.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </Select>
            </Field>
            {entered && (
              <Field label="Line it rings as">
                <Select value={line ? String(line.id) : ''} onChange={(e) => setLineId(e.target.value)}>
                  {!lines.length && <option value="">No lines on this account</option>}
                  {lines.map((l) => <option key={l.id} value={l.id}>{l.number} {l.display_name}</option>)}
                </Select>
              </Field>
            )}
            <Field label="Connecting by">
              <Select value={via} onChange={(e) => setTransport(e.target.value)}>
                {catalogue.transports.map((t) => <option key={t} value={t}>{TRANSPORT_WORDS[t]}</option>)}
              </Select>
            </Field>
            <Field label="Template">
              <Select value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
                <option value="">The one for this model</option>
                {choices.map((t) => <option key={t.id} value={t.id}>{t.model}</option>)}
              </Select>
            </Field>
          </div>
          {entered && line && line.phones > 0 && (
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              {line.phones === 1
                ? `${line.number} already rings a real phone. It keeps working, and rings along with this one.`
                : `${line.number} already rings ${line.phones} real phones. They keep working, and ring along with this one.`}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {entered && (
              <Button variant="primary" disabled={!phone || !line || liveOff || make.isPending} onClick={plugIn}>
                {make.isPending ? 'Making it…' : 'Plug it in'}
              </Button>
            )}
            {writesTemplates && (
              <Button variant={entered ? 'secondary' : 'primary'} disabled={!phone || read.isPending} onClick={() => read.mutate(undefined)}>
                {read.isPending ? 'Reading…' : 'Only read its file'}
              </Button>
            )}
          </div>
          {entered && liveOff && <p className="text-xs text-amber-700 dark:text-amber-400">{catalogue.live.reason}</p>}
          <ErrorNote error={make.error ?? read.error ?? list.error} />
          <Limits>{catalogue.limits}</Limits>
        </div>
      </Card>

      {open && (
        <Card>
          <CardHeader title={open.phone.label} subtitle="It rings with its line’s other phones while it is plugged in" action={<Button size="sm" variant="ghost" onClick={() => setOpen(null)}>Hide</Button>} />
          <div className="px-5 py-4">
            <Bench key={open.turn} device={{ id: open.phone.id, label: open.phone.label, test_phone: true }} start={open.start} session={open.session} onSettled={refresh} />
          </div>
        </Card>
      )}
      {!open && report && (
        <Card>
          <CardHeader title={`${report.phone.vendor} ${report.phone.name}, on a made-up line`} subtitle="Its file was read. Nothing was plugged in." />
          <div className="space-y-5 px-5 py-4">
            <PhoneDrawing report={report} />
            <ReportView report={report} />
          </div>
        </Card>
      )}

      {entered && (
        <Card>
          <CardHeader
            title="Test phones on this account"
            subtitle={`Not counted or billed as phones. Each removes itself after ${catalogue.live.hours} hours; up to ${catalogue.live.test_phones} at a time.`}
          />
          {testPhones.length ? (
            <DataTable columns={columns} rows={testPhones} rowKey={(p) => p.id} dense />
          ) : (
            <EmptyState title="No test phones" hint="Choose a make and model above and press Plug it in." />
          )}
        </Card>
      )}
      <ErrorNote error={remove.error} />

      {writesTemplates && <EveryModel />}
      {keys && (
        <KeysModal
          device={keys as any}
          onClose={() => {
            setKeys(null);
            qc.invalidateQueries({ queryKey: ['test-phone-report', keys.id] });
          }}
        />
      )}
    </div>
  );
}

const hoursUntil = (at: string) => {
  const minutes = Math.round((Date.parse(at) - Date.now()) / 60_000);
  if (minutes < 2) return 'any moment';
  return minutes < 90 ? `in ${minutes} minutes` : `in ${Math.round(minutes / 60)} hours`;
};

/** Every shipped template on every model it says it covers. */
function EveryModel() {
  const [showing, setShowing] = useState<MatrixRow | null>(null);
  const [make, setMake] = useState('');
  const [ran, setRan] = useState('');
  const run = useAction({
    request: () => post(`${BASE}/matrix`, {}),
    onDone: () => setRan(new Date().toISOString()),
  });
  const rows = (run.data as MatrixRow[] | undefined) ?? [];
  const shown = make ? rows.filter((r) => r.phone.vendor === make) : rows;
  const totals = rows.reduce<Record<Result, number>>(
    (t, r) => ({ ...t, [r.verdict]: (t[r.verdict] ?? 0) + 1 }),
    { pass: 0, problem: 0, warning: 0, not_known: 0 },
  );
  const columns: Column<MatrixRow>[] = [
    { key: 'phone', header: 'Phone', render: (r) => <span className="font-medium text-slate-900 dark:text-neutral-100">{r.phone.vendor} {r.phone.name}</span> },
    { key: 'template', header: 'Template', render: (r) => <span className="text-xs">{r.template.vendor} {r.template.model}</span> },
    { key: 'via', header: 'Connecting by', render: (r) => <span className="text-xs">{TRANSPORT_WORDS[r.transport]}</span> },
    { key: 'verdict', header: 'Result', render: (r) => <ResultBadge result={r.verdict} /> },
    { key: 'counts', header: 'Found', render: (r) => <Counts counts={r.counts} /> },
    { key: 'act', header: '', align: 'right', render: (r) => r.checks.length > 0 && <Button size="sm" onClick={() => setShowing(r)}>What it found</Button> },
  ];
  return (
    <Card>
      <CardHeader
        title="Test every model"
        subtitle={ran ? `${rows.length} tests, ${relative(ran)}` : 'Reads each shipped template as every model it covers. Nothing is plugged in.'}
        action={
          <Button disabled={run.isPending} onClick={() => run.mutate(undefined)}>
            {run.isPending ? 'Testing…' : ran ? 'Test again' : 'Test every model'}
          </Button>
        }
      />
      <ErrorNote error={run.error} />
      {rows.length > 0 && (
        <>
          <div className="flex flex-wrap items-center gap-3 px-5 py-3">
            <Counts counts={totals} />
            <Select aria-label="Show one make" className="!w-auto sm:ml-auto" value={make} onChange={(e) => setMake(e.target.value)}>
              <option value="">Every make</option>
              {[...new Set(rows.map((r) => r.phone.vendor))].map((v) => <option key={v}>{v}</option>)}
            </Select>
          </div>
          <p className="px-5 pb-3 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
            “Not known” is not a fault: the file uses a name or a value we could not find in the maker’s documents, so it is not called a pass.
          </p>
          <DataTable columns={columns} rows={shown} rowKey={(r) => `${r.phone.id}-${r.transport}`} dense paginate="test-phone-matrix" />
        </>
      )}
      {showing && (
        <Modal
          open
          wide
          title={`${showing.phone.vendor} ${showing.phone.name}`}
          description={`${showing.template.vendor} ${showing.template.model} · ${TRANSPORT_WORDS[showing.transport]}`}
          onClose={() => setShowing(null)}
          footer={<Button onClick={() => setShowing(null)}>Close</Button>}
        >
          <Checks checks={showing.checks} />
        </Modal>
      )}
    </Card>
  );
}
