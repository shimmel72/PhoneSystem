import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, download, qs } from '../lib/api';
import { del, fieldErrors, patch, post, useAction } from '../lib/hooks';
import { currentZone, date, dateTime, number } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal, PageHeader, Select, Toggle, type Column,
} from '../components/ui';

/**
 * The operator's own paperwork: when filings are due, the outage log, and
 * how many lines there are in each state. It reminds and it counts. Nothing
 * here is sent to anybody, and the page does not say what applies.
 */

type Filing = {
  id: number; ours: boolean; name: string; note: string; link: string; due_on: string | null; every_months: number;
  status: 'suggested' | 'confirmed' | 'not_ours' | 'done'; days_left: number | null; following: string | null;
  history: { id: number; due_on: string; filed_on: string; reference: string }[];
};
type Outage = {
  id: number; started_at: string; discovered_at: string | null; ended_at: string | null; what: string; cause: string;
  lines: number; numbers: number; complete_loss: number; affected_911: 'yes' | 'no' | 'unknown'; told: string;
  minutes: number; user_minutes: number; updated_by: string;
};
type Data = {
  filings: Filing[]; outages: Outage[]; user_minutes: number; in_service: { lines: number; numbers: number };
  states: { state: string; accounts: number; lines: number }[]; counts: { as_of: string; taken_at: string }[];
};

const KEY = [['filings']];
const EVERY: Record<number, string> = { 0: 'Once', 1: 'Every month', 3: 'Every 3 months', 6: 'Every 6 months', 12: 'Every year', 24: 'Every 2 years' };
const area = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm focus:border-brand-500 focus:ring-1 focus:ring-brand-500 focus:outline-none dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100';
const small = 'text-xs text-slate-500 dark:text-neutral-400';

export function Filings() {
  const { data, error } = useQuery({ queryKey: ['filings'], queryFn: () => api<Data>('/platform/filings') });
  return (
    <div className="space-y-6">
      <PageHeader title="Filings" subtitle="Dates, outages and lines by state. The portal files nothing; check with your counsel what applies to you." />
      <ErrorNote error={error} />
      {!data ? !error && <LoadingBlock label="Loading" /> : (
        <>
          <Dates filings={data.filings} />
          <Outages data={data} />
          <Subscribers data={data} />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- dates ---

function Dates({ filings }: { filings: Filing[] }) {
  const [editing, setEditing] = useState<Filing | 'new' | null>(null);
  const [filed, setFiled] = useState<Filing | null>(null);
  const [showAside, setShowAside] = useState(false);
  const aside = filings.filter((f) => f.status === 'not_ours' || f.status === 'done');
  const rows = filings.filter((f) => showAside || !aside.includes(f));
  const set = useAction({
    request: ({ f, status }: { f: Filing; status: string }) => patch(`/platform/filings/dates/${f.id}`, { status }),
    invalidate: KEY,
    success: 'Saved',
  });

  const columns: Column<Filing>[] = [
    {
      key: 'name', header: 'Filing',
      render: (f) => (
        <div className="max-w-xl">
          <p className="font-medium text-slate-900 dark:text-neutral-100">{f.name}</p>
          {f.note && <p className={small}>{f.note}</p>}
          {f.link && <a className="text-xs text-blue-700 hover:underline dark:text-blue-400" href={f.link} target="_blank" rel="noopener noreferrer">Source</a>}
        </div>
      ),
    },
    {
      key: 'due', header: 'Due',
      render: (f) => (
        <div className="whitespace-nowrap">
          <p>{f.due_on ? date(f.due_on) : 'Date not announced'}</p>
          <p className={small}>{EVERY[f.every_months] ?? ''}</p>
        </div>
      ),
    },
    {
      key: 'status', header: 'Status',
      render: (f) =>
        f.status === 'not_ours' ? <Badge>Not ours</Badge>
          : f.status === 'done' ? <Badge tone="good">Filed</Badge>
            : f.status === 'suggested' ? <Badge>Not confirmed</Badge>
              : (f.days_left ?? 0) < 0 ? <Badge tone="critical">Past due</Badge>
                : (f.days_left ?? 99) <= 30 ? <Badge tone="warning">{f.days_left === 0 ? 'Due today' : `${f.days_left} days left`}</Badge>
                  : <Badge tone="good">Reminder set</Badge>,
    },
    {
      key: 'last', header: 'Last filed',
      render: (f) => f.history[0]
        ? <div><p className="whitespace-nowrap">{date(f.history[0].filed_on)}</p><p className={`${small} break-all`}>{f.history[0].reference}</p></div>
        : <span className={small}>None recorded</span>,
    },
    {
      key: 'do', header: '',
      render: (f) => (
        <div className="flex flex-wrap justify-end gap-1.5">
          {f.status === 'confirmed' && <Button size="sm" variant="primary" onClick={() => setFiled(f)}>Mark filed</Button>}
          {f.status !== 'not_ours' && f.status !== 'done' && (
            <Button size="sm" onClick={() => setEditing(f)}>{f.status === 'confirmed' ? 'Edit' : 'Confirm date'}</Button>
          )}
          {f.status === 'not_ours'
            ? <Button size="sm" onClick={() => (f.ours ? set.mutate({ f, status: 'suggested' }) : setEditing(f))}>Put back</Button>
            : f.status !== 'done' && <Button size="sm" variant="ghost" onClick={() => set.mutate({ f, status: 'not_ours' })}>Not ours</Button>}
        </div>
      ),
    },
  ];

  return (
    <Card>
      <CardHeader
        title="Filing dates"
        subtitle="You are emailed 30 and 7 days before a date you confirmed, and once if it passes"
        action={<Button size="sm" className="shrink-0" onClick={() => setEditing('new')}>Add a date</Button>}
      />
      <DataTable rows={rows} rowKey={(f) => f.id} columns={columns} paginate="filings" />
      {aside.length > 0 && (
        <div className="border-t border-slate-200 px-5 py-3 dark:border-neutral-800">
          <Toggle label={`Show ${aside.length} set aside`} checked={showAside} onChange={setShowAside} />
        </div>
      )}
      {editing && <EditDate filing={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      {filed && <MarkFiled filing={filed} onClose={() => setFiled(null)} />}
    </Card>
  );
}

function Foot({ onClose, onSave, busy, label = 'Save', extra }: { onClose: () => void; onSave: () => void; busy: boolean; label?: string; extra?: ReactNode }) {
  return (
    <div className="flex w-full flex-wrap justify-between gap-2">
      <Button onClick={onClose}>Cancel</Button>
      <div className="flex gap-2">
        {extra}
        <Button variant="primary" disabled={busy} onClick={onSave}>{busy ? 'Saving' : label}</Button>
      </div>
    </div>
  );
}

function EditDate({ filing, onClose }: { filing: Filing | null; onClose: () => void }) {
  const [form, setForm] = useState({ name: filing?.name ?? '', note: filing?.note ?? '', link: filing?.link ?? '', due_on: filing?.due_on ?? '', every_months: filing?.every_months ?? 12 });
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));
  const ours = Boolean(filing?.ours);
  const save = useAction({
    request: () => {
      const { name, link, ...rest } = form;
      return filing
        ? patch(`/platform/filings/dates/${filing.id}`, { ...rest, status: 'confirmed', ...(ours ? {} : { name, link }) })
        : post('/platform/filings/dates', form);
    },
    invalidate: KEY,
    success: 'Saved. You will be reminded.',
    onDone: onClose,
  });
  const remove = useAction({ request: () => del(`/platform/filings/dates/${filing!.id}`), invalidate: KEY, success: 'Removed', onDone: onClose });
  const wrong = fieldErrors(save.error);
  return (
    <Modal
      open
      onClose={onClose}
      title={filing ? filing.name : 'Add a filing date'}
      footer={
        <Foot
          onClose={onClose}
          onSave={() => save.mutate(undefined)}
          busy={save.isPending}
          label="Confirm"
          extra={filing && !ours && !filing.history.length ? <Button variant="ghost" onClick={() => confirm('Remove this date?') && remove.mutate(undefined)}>Remove</Button> : null}
        />
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error || remove.error} />
        {!ours && <Field label="Name" error={wrong.name}><Input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="State telephone company report" /></Field>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Due" error={wrong.due_on}><Input type="date" value={form.due_on} onChange={(e) => set({ due_on: e.target.value })} /></Field>
          <Field label="How often">
            <Select value={form.every_months} onChange={(e) => set({ every_months: Number(e.target.value) })}>
              {Object.entries(EVERY).map(([n, label]) => <option key={n} value={n}>{label}</option>)}
            </Select>
          </Field>
        </div>
        <Field label="Note" error={wrong.note}><textarea rows={2} className={area} value={form.note} onChange={(e) => set({ note: e.target.value })} /></Field>
        {!ours && <Field label="Web address" error={wrong.link}><Input value={form.link} onChange={(e) => set({ link: e.target.value })} placeholder="https://" /></Field>}
        {filing && filing.history.length > 0 && (
          <div>
            <p className="mb-1.5 text-xs font-medium text-slate-700 dark:text-neutral-300">Filed before</p>
            <ul className="space-y-1 text-sm">
              {filing.history.map((h) => <li key={h.id}>{date(h.filed_on)}, due {date(h.due_on)}{h.reference ? `. ${h.reference}` : ''}</li>)}
            </ul>
          </div>
        )}
      </div>
    </Modal>
  );
}

const todayHere = () => new Date().toLocaleDateString('en-CA', { timeZone: currentZone() });

function MarkFiled({ filing, onClose }: { filing: Filing; onClose: () => void }) {
  const [form, setForm] = useState({ filed_on: todayHere(), reference: '', next_due_on: filing.following ?? '' });
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));
  const save = useAction({
    request: () => post(`/platform/filings/dates/${filing.id}/filed`, { ...form, next_due_on: form.next_due_on || null }),
    invalidate: KEY,
    success: 'Written down',
    onDone: onClose,
  });
  const wrong = fieldErrors(save.error);
  return (
    <Modal open onClose={onClose} title={`${filing.name}: filed`} footer={<Foot onClose={onClose} onSave={() => save.mutate(undefined)} busy={save.isPending} />}>
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <Field label="Filed on" error={wrong.filed_on}><Input type="date" value={form.filed_on} onChange={(e) => set({ filed_on: e.target.value })} /></Field>
        <Field label="Confirmation number" error={wrong.reference}><Input value={form.reference} onChange={(e) => set({ reference: e.target.value })} /></Field>
        {filing.every_months > 0 && (
          <Field label="Next due" error={wrong.next_due_on} hint="Check this against the source. Leave it empty if the date is not announced yet.">
            <Input type="date" value={form.next_due_on} onChange={(e) => set({ next_due_on: e.target.value })} />
          </Field>
        )}
      </div>
    </Modal>
  );
}

// -------------------------------------------------------------- outages ---

const length = (m: number) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`);

function Outages({ data }: { data: Data }) {
  const [editing, setEditing] = useState<Outage | 'new' | null>(null);
  const columns: Column<Outage>[] = [
    { key: 'at', header: 'Started', render: (o) => <span className="whitespace-nowrap">{dateTime(o.started_at)}</span> },
    { key: 'len', header: 'Lasted', render: (o) => (o.ended_at ? <span className="whitespace-nowrap">{length(o.minutes)}</span> : <Badge tone="critical">Still going on</Badge>) },
    { key: 'what', header: 'What happened', render: (o) => <p className="max-w-md whitespace-pre-line break-words">{o.what}</p> },
    { key: 'lines', header: 'Lines', align: 'right', render: (o) => <span className="tnum">{number(o.lines)}</span> },
    { key: 'um', header: 'User-minutes', align: 'right', render: (o) => <span className="tnum">{number(o.user_minutes)}</span> },
    { key: '911', header: '911', render: (o) => (o.affected_911 === 'yes' ? <Badge tone="critical">Affected</Badge> : o.affected_911 === 'no' ? 'Not affected' : 'Not known') },
    { key: 'told', header: 'Told', render: (o) => <span className="break-words">{o.told || 'Nobody yet'}</span> },
    { key: 'do', header: '', render: (o) => <Button size="sm" onClick={() => setEditing(o)}>Edit</Button> },
  ];
  return (
    <Card>
      <CardHeader
        title="Outage log"
        subtitle="Write one down while it is going on, and fill in the rest afterwards"
        action={
          <div className="flex shrink-0 flex-col items-end gap-2 sm:flex-row">
            {data.outages.length > 0 && <Csv path="/platform/filings/outages.csv" name="outages.csv" />}
            <Button size="sm" onClick={() => setEditing('new')}>Log an outage</Button>
          </div>
        }
      />
      {data.outages.length > 0 && <DataTable rows={data.outages} rowKey={(o) => o.id} columns={columns} paginate="outages" />}
      <div className="border-t border-slate-200 p-5 text-sm dark:border-neutral-800">
        <p className="font-medium text-slate-900 dark:text-neutral-100">What the FCC asks to be told about</p>
        <ul className="mt-2 list-disc space-y-1.5 pl-5">
          <li>Service lost completely for 30 minutes or more, at {number(data.user_minutes)} user-minutes or more: within 24 hours of finding out.</li>
          <li>30 minutes or more that may affect a 911 center or 988: within 240 minutes, and the center itself within 30 minutes.</li>
          <li>A final report within 30 days of either.</li>
        </ul>
        <p className={`mt-2 ${small}`}>
          User-minutes are the minutes it lasted times the phone numbers affected. This is a summary of{' '}
          <a className="text-blue-700 hover:underline dark:text-blue-400" href="https://www.law.cornell.edu/cfr/text/47/4.9" target="_blank" rel="noopener noreferrer">47 CFR 4.9(g)</a>.
          Check with your counsel what counts. A state may ask as well.
        </p>
      </div>
      {editing && <EditOutage outage={editing === 'new' ? null : editing} inService={data.in_service} onClose={() => setEditing(null)} />}
    </Card>
  );
}

function Csv({ path, name }: { path: string; name: string }) {
  const [error, setError] = useState<unknown>(null);
  return (
    <span>
      <Button size="sm" onClick={() => { setError(null); download(path, name).catch(setError); }}>Download CSV</Button>
      <ErrorNote error={error} />
    </span>
  );
}

/**
 * A stored UTC time as the box shows it, and back, in the zone every other
 * time on the page is shown in. That is not always the browser's own.
 */
const shown = (utc: string | null) => {
  if (!utc) return '';
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: currentZone(), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(`${utc.replace(' ', 'T').replace(/Z$/, '')}Z`)).map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};
const stored = (local: string) => {
  if (!local) return null;
  const want = Date.parse(`${local}:00Z`);
  let at = want;
  // Twice, for a time beside a change of the clocks.
  for (let i = 0; i < 2; i += 1) at += want - Date.parse(`${shown(new Date(at).toISOString())}:00Z`);
  return new Date(at).toISOString();
};

function EditOutage({ outage, inService, onClose }: { outage: Outage | null; inService: { lines: number; numbers: number }; onClose: () => void }) {
  const [form, setForm] = useState({
    started_at: outage ? shown(outage.started_at) : shown(new Date().toISOString()),
    discovered_at: shown(outage?.discovered_at ?? null),
    ended_at: shown(outage?.ended_at ?? null),
    what: outage?.what ?? '', cause: outage?.cause ?? '', told: outage?.told ?? '',
    lines: String(outage?.lines ?? inService.lines), numbers: String(outage?.numbers ?? inService.numbers),
    complete_loss: Boolean(outage?.complete_loss), affected_911: outage?.affected_911 ?? 'unknown',
  });
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));
  const save = useAction({
    request: () => {
      const body = {
        ...form, started_at: stored(form.started_at), discovered_at: stored(form.discovered_at), ended_at: stored(form.ended_at),
        lines: Number(form.lines || 0), numbers: Number(form.numbers || 0),
      };
      return outage ? patch(`/platform/filings/outages/${outage.id}`, body) : post('/platform/filings/outages', body);
    },
    invalidate: KEY,
    success: 'Saved',
    onDone: onClose,
  });
  const remove = useAction({ request: () => del(`/platform/filings/outages/${outage!.id}`), invalidate: KEY, success: 'Removed', onDone: onClose });
  const wrong = fieldErrors(save.error);
  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={outage ? 'Outage' : 'Log an outage'}
      description={`Times are in ${currentZone()}.`}
      footer={
        <Foot
          onClose={onClose}
          onSave={() => save.mutate(undefined)}
          busy={save.isPending}
          extra={outage ? <Button variant="ghost" onClick={() => confirm('Remove this outage from the log? The activity log keeps what it said.') && remove.mutate(undefined)}>Remove</Button> : null}
        />
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error || remove.error} />
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Started" error={wrong.started_at}><Input type="datetime-local" value={form.started_at} onChange={(e) => set({ started_at: e.target.value })} /></Field>
          <Field label="Found out" error={wrong.discovered_at}><Input type="datetime-local" value={form.discovered_at} onChange={(e) => set({ discovered_at: e.target.value })} /></Field>
          <Field label="Ended" error={wrong.ended_at} hint="Empty while it goes on"><Input type="datetime-local" value={form.ended_at} onChange={(e) => set({ ended_at: e.target.value })} /></Field>
        </div>
        <Field label="What happened" error={wrong.what}><textarea rows={3} className={area} value={form.what} onChange={(e) => set({ what: e.target.value })} /></Field>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Lines affected" error={wrong.lines} hint={outage ? undefined : 'Everything in service'}><Input type="number" min={0} value={form.lines} onChange={(e) => set({ lines: e.target.value })} /></Field>
          <Field label="Phone numbers affected" error={wrong.numbers} hint={outage ? undefined : 'Everything in service'}><Input type="number" min={0} value={form.numbers} onChange={(e) => set({ numbers: e.target.value })} /></Field>
          <Field label="Was 911 affected?">
            <Select value={form.affected_911} onChange={(e) => set({ affected_911: e.target.value as Outage['affected_911'] })}>
              <option value="unknown">Not known</option>
              <option value="yes">Yes</option>
              <option value="no">No</option>
            </Select>
          </Field>
        </div>
        <Toggle label="Service was lost completely" checked={form.complete_loss} onChange={(v) => set({ complete_loss: v })} />
        <Field label="Cause" error={wrong.cause}><textarea rows={2} className={area} value={form.cause} onChange={(e) => set({ cause: e.target.value })} /></Field>
        <Field label="Who was told, and when" error={wrong.told}><textarea rows={2} className={area} value={form.told} onChange={(e) => set({ told: e.target.value })} placeholder="Customers by email 14:20, Telnyx ticket 12345" /></Field>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------- lines by state ---

function Subscribers({ data }: { data: Data }) {
  const [asOf, setAsOf] = useState('');
  const none = data.states.find((s) => !s.state);
  return (
    <Card>
      <CardHeader title="Lines by state" subtitle="By the 911 address of each phone, or the account’s address where it has none" />
      <div className="space-y-4 p-5">
        <div className="flex flex-wrap items-end gap-3">
          <div className="w-52">
            <Field label="As of">
              <Select value={asOf} onChange={(e) => setAsOf(e.target.value)}>
                <option value="">Now</option>
                {data.counts.map((c) => <option key={c.as_of} value={c.as_of}>{date(c.as_of)}</option>)}
              </Select>
            </Field>
          </div>
          <Csv path={`/platform/filings/subscribers.csv${qs({ as_of: asOf || undefined })}`} name="subscribers-by-state.csv" />
        </div>
        <p className={small}>
          The count is kept on June 30 and December 31, the days the FCC asks about. The file has no census tract: the FCC wants one for each address, and
          finding it needs an outside look-up.
        </p>
        {none && (
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
            {none.accounts === 1 ? '1 account has' : `${none.accounts} accounts have`} no state on file ({none.lines === 1 ? '1 line' : `${number(none.lines)} lines`}). They are at the end of the file.
          </p>
        )}
      </div>
      <DataTable
        rows={data.states}
        rowKey={(s) => s.state || 'none'}
        paginate="lines-by-state"
        empty="No accounts yet"
        columns={[
          { key: 'state', header: 'State', render: (s) => s.state || 'None on file' },
          { key: 'accounts', header: 'Accounts', align: 'right', render: (s) => <span className="tnum">{number(s.accounts)}</span> },
          { key: 'lines', header: 'Lines', align: 'right', render: (s) => <span className="tnum">{number(s.lines)}</span> },
        ]}
      />
    </Card>
  );
}
