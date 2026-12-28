import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, download, qs } from '../lib/api';
import { may } from '../lib/may';
import { del, post, put, useAction } from '../lib/hooks';
import { date, dateTime, duration, phone } from '../lib/format';
import { CallingLimitsCard } from '../components/toll-guard';
import {
  Badge, Button, Card, CardHeader, DataTable, EmptyState, ErrorNote, Field, Input, Modal, PageHeader, Toggle,
  type Column,
} from '../components/ui';

/**
 * The platform's answer when a carrier asks "who placed this call".
 *
 * Three things, because a traceback request needs all three: finding the
 * call across every account, the list of numbers no call may present, and
 * whether new accounts must be verified before they dial abroad. The
 * operator's alone -- a traceback reads every account's call records.
 * docs/traceback-runbook.md is the procedure this page serves.
 */

type Call = {
  id: number;
  uniqueid: string;
  calldate: string;
  src: string;
  clid: string;
  dst: string;
  direction: string;
  disposition: string;
  duration: number;
  matched_by: string;
  tenant_id: number;
  tenant_name: string;
  reseller_name: string | null;
  device: { label: string; sip_username: string; mac: string; extension: string | null } | null;
  kyc: { business_name: string; contact_name: string; verified: boolean };
};

type Dno = { id: number; e164: string; reason: string; source: string; created_by: string; created_at: string };

const today = () => new Date().toISOString().slice(0, 10);

export function Trust() {
  return (
    <div className="space-y-4">
      <PageHeader
        title="Traceback & trust"
        subtitle="Find who placed a call, keep the do-not-originate list, decide whether new accounts are verified before they dial abroad, and set the daily calling limits"
      />
      <SignupsCard />
      {may('GET /api/trust/traceback') && <TracebackCard />}
      {may('GET /api/trust/unusual-calls') && <UnusualCard />}
      <DnoCard />
      <HoldCard />
      <CallingLimitsCard />
    </div>
  );
}

/** Accounts that signed themselves up and cannot call out until verified. */
function SignupsCard() {
  const { data } = useQuery({
    queryKey: ['pending-signups'],
    queryFn: () =>
      api<{ id: number; name: string; created_at: string; reseller_name: string; contact_name: string; contact_email: string; contact_phone: string }[]>(
        '/trust/signups',
      ),
  });
  if (!data?.length) return null;
  return (
    <Card>
      <CardHeader
        title="Sign-ups waiting to be checked"
        subtitle="These accounts opened themselves and cannot call outside numbers yet. Check who they are, then open the account (Accounts → Edit), add the identifier under Know your customer and press Mark verified."
      />
      <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
        {data.map((s) => (
          <li key={s.id} className="px-5 py-3 text-sm">
            <div className="font-medium">{s.name}</div>
            <div className="text-xs text-slate-500 dark:text-neutral-400">
              {s.contact_name} · {s.contact_email} · {s.contact_phone} · {s.reseller_name} · opened {dateTime(s.created_at)}
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}

type Unusual = {
  id: number; day: string; account: string; reseller: string; account_status: string;
  reasons: { key: string; text: string }[]; looked_by: string; looked_at: string | null; note: string;
};

/** Accounts whose calls of a day were unlike their own last thirty. A report: nothing is stopped by it. */
function UnusualCard() {
  const [open, setOpen] = useState<Unusual | null>(null);
  const [note, setNote] = useState('');
  const list = useQuery({
    queryKey: ['unusual-calls'],
    queryFn: () => api<{ rows: Unusual[]; email: boolean; through: string | null }>('/trust/unusual-calls'),
  });
  const email = useAction({ request: (on: boolean) => put('/trust/unusual-calls/email', { on }), invalidate: [['unusual-calls']], success: 'Saved' });
  const save = useAction({
    request: () => put(`/trust/unusual-calls/${open!.id}`, { note }),
    invalidate: [['unusual-calls']],
    success: 'Written down',
    onDone: () => setOpen(null),
  });
  const columns: Column<Unusual>[] = [
    { key: 'day', header: 'Day (UTC)', render: (u) => <span className="whitespace-nowrap">{date(u.day)}</span> },
    { key: 'account', header: 'Account', render: (u) => <div><p className="font-medium">{u.account}</p><p className="text-xs text-slate-500 dark:text-neutral-400">{u.reseller}</p></div> },
    { key: 'why', header: 'What was unusual', render: (u) => <ul className="max-w-xl space-y-1">{u.reasons.map((r) => <li key={r.key}>{r.text}</li>)}</ul> },
    {
      key: 'looked', header: 'Looked at',
      render: (u) => u.looked_at
        ? <div className="max-w-xs"><p className="break-words">{u.note}</p><p className="break-all text-xs text-slate-500 dark:text-neutral-400">{u.looked_by}, {dateTime(u.looked_at)}</p></div>
        : <Badge tone="warning">Not yet</Badge>,
    },
    { key: 'do', header: '', render: (u) => <Button needs="PUT /api/trust/unusual-calls/:id" size="sm" onClick={() => { setNote(u.note); setOpen(u); }}>{u.looked_at ? 'Edit' : 'Mark looked at'}</Button> },
  ];
  return (
    <Card>
      <CardHeader title="Unusual calling" subtitle="Each account’s calls of a day against its own last 30 days. Nothing is stopped because of it." />
      <div className="space-y-3 p-5">
        <Toggle needs="PUT /api/trust/unusual-calls/email" label="Email me when an account calls in an unusual way" checked={list.data?.email ?? true} disabled={!list.data || email.isPending} onChange={(on) => email.mutate(on)} />
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          {list.data?.through ? `Looked at through ${date(list.data.through)}.` : 'The first look is within the hour.'}
        </p>
        <ErrorNote error={list.error || email.error} />
      </div>
      {list.data && <DataTable columns={columns} rows={list.data.rows} rowKey={(u) => u.id} paginate="unusual-calls" empty="Nothing unusual so far" />}
      {open && (
        <Modal
          open
          onClose={() => setOpen(null)}
          title={`${open.account}, ${date(open.day)}`}
          footer={
            <div className="flex w-full justify-between gap-2">
              <Button onClick={() => setOpen(null)}>Cancel</Button>
              <Button variant="primary" disabled={!note.trim() || save.isPending} onClick={() => save.mutate(undefined)}>Save</Button>
            </div>
          }
        >
          <div className="space-y-4">
            <ErrorNote error={save.error} />
            <Field label="What you found">
              <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Spoke to the owner: appointment reminders" />
            </Field>
          </div>
        </Modal>
      )}
    </Card>
  );
}

function TracebackCard() {
  const [form, setForm] = useState({ number: '', called: '', from: `${today()}T00:00`, to: `${today()}T23:59` });
  const [query, setQuery] = useState<typeof form | null>(null);
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));

  const result = useQuery({
    queryKey: ['traceback', query],
    queryFn: () => api<{ calls: Call[]; truncated: boolean; limit: number }>(`/trust/traceback${qs(query!)}`),
    enabled: Boolean(query),
  });

  const columns: Column<Call>[] = [
    { key: 'calldate', header: 'Time (UTC)', render: (c) => <span className="whitespace-nowrap">{c.calldate}</span> },
    {
      key: 'call',
      header: 'Call',
      render: (c) => (
        <div className="text-xs leading-relaxed">
          <div>
            <Badge tone={c.direction === 'outbound' ? 'info' : 'neutral'}>{c.direction}</Badge>{' '}
            {phone(c.src)} → {phone(c.dst)}
          </div>
          <div className="text-slate-500">
            {c.disposition}, {duration(c.duration)} · matched by {c.matched_by}
          </div>
        </div>
      ),
    },
    {
      key: 'account',
      header: 'Account',
      render: (c) => (
        <div className="text-xs leading-relaxed">
          <div className="font-medium">{c.tenant_name}</div>
          <div className="text-slate-500">
            {c.reseller_name ?? ''}
            {c.kyc.business_name ? ` · on file: ${c.kyc.business_name}` : ' · no business on file'}
          </div>
          <Badge tone={c.kyc.verified ? 'good' : 'warning'}>{c.kyc.verified ? 'Verified' : 'Not verified'}</Badge>
        </div>
      ),
    },
    {
      key: 'device',
      header: 'Placed from',
      render: (c) =>
        c.device ? (
          <div className="text-xs leading-relaxed">
            <div>{c.device.label || c.device.sip_username}</div>
            <div className="text-slate-500">
              {c.device.sip_username}
              {c.device.mac ? ` · ${c.device.mac}` : ''}
              {c.device.extension ? ` · line ${c.device.extension}` : ''}
            </div>
          </div>
        ) : (
          <span className="text-xs text-slate-500">Not a phone on this platform</span>
        ),
    },
  ];

  return (
    <Card>
      <CardHeader
        title="Traceback search"
        subtitle="Every account's call records, by number and time. Each search and export is written to the activity log."
      />
      <div className="space-y-4 p-5">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Calling number" hint="As the carrier gave it; any format">
            <Input value={form.number} onChange={(e) => set({ number: e.target.value })} placeholder="+1 212 555 0100" />
          </Field>
          <Field label="Called number" hint="Optional, narrows the search">
            <Input value={form.called} onChange={(e) => set({ called: e.target.value })} placeholder="+1 312 555 0199" />
          </Field>
          <Field label="From (UTC)">
            <Input type="datetime-local" value={form.from} onChange={(e) => set({ from: e.target.value })} />
          </Field>
          <Field label="To (UTC)">
            <Input type="datetime-local" value={form.to} onChange={(e) => set({ to: e.target.value })} />
          </Field>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" onClick={() => setQuery({ ...form })}>
            Search
          </Button>
          <Button needs="GET /api/trust/traceback.csv"
            disabled={!query || !result.data?.calls.length}
            onClick={() => query && download(`/trust/traceback.csv${qs(query)}`, 'traceback.csv')}
          >
            Export evidence (CSV)
          </Button>
        </div>
        <ErrorNote error={result.error} />
        {result.data?.truncated && (
          <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
            Only the first {result.data.limit} matching calls are shown. Narrow the time window, or add the called
            number, to see the rest.
          </p>
        )}
        {query && result.data && (
          result.data.calls.length ? (
            <DataTable columns={columns} rows={result.data.calls} rowKey={(c) => String(c.id)} />
          ) : (
            <EmptyState
              title="No call matches"
              hint="Widen the time window — the carrier's time may be in another zone — or search by the called number alone."
            />
          )
        )}
      </div>
    </Card>
  );
}

function DnoCard() {
  const [number, setNumber] = useState('');
  const [reason, setReason] = useState('');
  const [importing, setImporting] = useState(false);
  const [text, setText] = useState('');
  const [source, setSource] = useState('');
  const [search, setSearch] = useState('');

  const list = useQuery({
    queryKey: ['dno', search],
    queryFn: () => api<Dno[]>(`/trust/dno${qs({ search })}`),
  });

  const add = useAction({
    request: () => post('/trust/dno', { number, reason }),
    invalidate: [['dno']],
    success: 'Added to the do-not-originate list',
    onDone: () => {
      setNumber('');
      setReason('');
    },
  });
  const bulk = useAction({
    request: () => api<any>('/trust/dno/import', { method: 'POST', body: { text, source: source || 'import' } }),
    invalidate: [['dno']],
    success: (r: any) =>
      `${r.added} added, ${r.already} already listed` +
      (r.invalid_count ? `, ${r.invalid_count} lines were not numbers` : '') +
      (r.over_limit ? `, ${r.over_limit} not added because the list holds its limit of ${r.limit}` : ''),
    tone: (r: any) => (r.invalid_count || r.over_limit ? 'warning' : 'good'),
    onDone: () => {
      setText('');
      setImporting(false);
    },
  });
  const remove = useAction({
    request: (id: number) => del(`/trust/dno/${id}`),
    invalidate: [['dno']],
    success: 'Removed from the list',
  });

  const columns: Column<Dno>[] = [
    { key: 'e164', header: 'Number', render: (r) => <span className="font-mono text-xs">{r.e164}</span> },
    { key: 'reason', header: 'Why', render: (r) => r.reason || <span className="text-slate-400">—</span> },
    { key: 'source', header: 'Source', render: (r) => r.source },
    { key: 'created_at', header: 'Added', render: (r) => <span className="text-xs">{dateTime(r.created_at)}</span> },
    {
      key: 'actions',
      header: '',
      render: (r) => (
        <Button needs="DELETE /api/trust/dno/:id" size="sm" variant="ghost" onClick={() => remove.mutate(r.id)}>
          Remove
        </Button>
      ),
    },
  ];

  return (
    <Card>
      <CardHeader
        title="Do-not-originate list"
        subtitle="No call leaves this platform presenting one of these numbers: the switch refuses it. Emergency calls are never checked. Holds up to 5,000 numbers."
      />
      <div className="space-y-4 p-5">
        <div className="grid gap-3 sm:grid-cols-[1fr_2fr_auto] sm:items-end">
          <Field label="Number">
            <Input value={number} onChange={(e) => setNumber(e.target.value)} placeholder="+1 800 555 0199" />
          </Field>
          <Field label="Why">
            <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Inbound-only number of a bank" />
          </Field>
          <div className="flex gap-2">
            <Button needs="POST /api/trust/dno" variant="primary" disabled={!number || add.isPending} onClick={() => add.mutate(undefined)}>
              Add
            </Button>
            <Button needs="POST /api/trust/dno/import" onClick={() => setImporting((v) => !v)}>{importing ? 'Close import' : 'Import a list'}</Button>
          </div>
        </div>
        <ErrorNote error={add.error} />
        {importing && (
          <div className="space-y-3 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
            <p className="text-xs leading-relaxed text-slate-600 dark:text-neutral-300">
              One number per line, optionally followed by a comma and the reason. A header row is skipped. Lines that
              are not numbers are reported, not guessed at.
            </p>
            <Field label="Where the list came from" hint="For example: the industry DNO list, December 2026">
              <Input value={source} onChange={(e) => setSource(e.target.value)} />
            </Field>
            <textarea
              aria-label="Numbers, one on each line"
              className="h-40 w-full rounded-lg border border-slate-300 bg-white p-2 font-mono text-xs dark:border-neutral-700 dark:bg-neutral-900"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={'8005550199,inbound only\n+12025550111'}
            />
            <ErrorNote error={bulk.error} />
            <Button variant="primary" disabled={!text.trim() || bulk.isPending} onClick={() => bulk.mutate(undefined)}>
              {bulk.isPending ? 'Importing…' : 'Import'}
            </Button>
          </div>
        )}
        <Field label="Find a number">
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="digits" />
        </Field>
        <ErrorNote error={list.error} />
        {list.data &&
          (list.data.length ? (
            <DataTable columns={columns} rows={list.data} rowKey={(r) => String(r.id)} paginate="dno" />
          ) : (
            <EmptyState title="The list is empty" hint="Nothing is checked until a number is added." />
          ))}
      </div>
    </Card>
  );
}

function HoldCard() {
  const settings = useQuery({
    queryKey: ['trust-settings'],
    queryFn: () => api<{ kyc_hold_international: boolean; kyc_hold_international_since: string | null }>('/trust/settings'),
  });
  const save = useAction({
    request: (on: boolean) => put('/trust/settings', { kyc_hold_international: on }),
    invalidate: [['trust-settings']],
    success: (_d: any, on: boolean) =>
      on ? 'New accounts now wait for verification before dialling abroad' : 'The hold is off',
  });
  const on = Boolean(settings.data?.kyc_hold_international);
  return (
    <Card>
      <CardHeader
        title="Verify before international calling"
        subtitle="When on, an account created from now on cannot dial abroad until platform staff mark its know-your-customer record verified (on the account's edit screen). Accounts that exist today are not affected."
      />
      <div className="flex flex-wrap items-center gap-3 p-5">
        <Toggle needs="PUT /api/trust/settings" checked={on} onChange={(v: boolean) => save.mutate(v)} label="Hold international calling for new accounts until verified" />
        {on && settings.data?.kyc_hold_international_since && (
          <span className="text-xs text-slate-500">On since {settings.data.kyc_hold_international_since} UTC</span>
        )}
        <ErrorNote error={settings.error || save.error} />
      </div>
    </Card>
  );
}
