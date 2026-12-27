import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { del, post, put, useAction } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { useTenant } from '../lib/tenant';
import {
  Badge, Button, Card, CardHeader, EmptyState, ErrorNote, Field, Input, LoadingBlock, Modal, PageHeader, Select,
} from '../components/ui';

/**
 * Opening-hours schedules: named weeks with their own holidays, special days,
 * time zone and open/closed button, given to sites, departments, numbers,
 * menus and queues (server/src/services/schedules.js). The account's own
 * hours, under Settings → Calls, stay the default for everything else.
 *
 * Also "who is open now", for everybody on the account.
 */

const WEEKDAYS = [
  { id: 1, label: 'Monday' },
  { id: 2, label: 'Tuesday' },
  { id: 3, label: 'Wednesday' },
  { id: 4, label: 'Thursday' },
  { id: 5, label: 'Friday' },
  { id: 6, label: 'Saturday' },
  { id: 0, label: 'Sunday' },
];

type Day = { weekday: number; open_time: string; close_time: string; closed: number };
type Holiday = {
  id: number;
  name: string;
  on_date: string;
  recurring: number;
  closed: number;
  open_time: string;
  close_time: string;
  dest_label: string | null;
};
type Schedule = {
  id: number;
  name: string;
  timezone: string;
  zone: string;
  override: 'auto' | 'open' | 'closed';
  closed_type: string;
  closed_id: number | null;
  closed_label: string | null;
  days: Day[];
  holidays: Holiday[];
  open_now: boolean;
  reason: string;
  routes: boolean;
  used_by: Record<'site' | 'department' | 'did' | 'ivr' | 'queue', { id: number; label: string }[]>;
};
type Overview = { timezone: string; account: { night_mode: string; after_hours_type: string }; schedules: Schedule[] };
type Now = {
  account: { name: string; open: boolean; reason: string; zone: string; routes: boolean };
  schedules: { id: number; name: string; open: boolean; reason: string; zone: string; routes: boolean }[];
  sites: { id: number; name: string; schedule_id: number | null; schedule: string; open: boolean; reason: string; routes: boolean }[];
  departments: { id: number; name: string; schedule_id: number | null; schedule: string; open: boolean; reason: string; routes: boolean }[];
};

/** Query string for the account being looked at: staff pass it, an account's own people do not. */
export function useTenantQuery() {
  const { user } = useAuth();
  const { tenantId } = useTenant();
  const staff = Boolean(user?.is_staff);
  return { staff, tenantId, ready: !staff || Boolean(tenantId), q: staff && tenantId ? qs({ tenantId }) : '' };
}

export function OpeningHours() {
  const { user } = useAuth();
  const { q, ready, tenantId } = useTenantQuery();
  const canEdit = Boolean(user?.is_staff || user?.role === 'customer_admin');
  const key = ['schedules', tenantId];
  const { data, isLoading, error } = useQuery({
    queryKey: key,
    queryFn: () => api<Overview>(`/schedules${q}`),
    enabled: ready,
  });
  const [adding, setAdding] = useState(false);

  return (
    <div>
      <PageHeader
        title="Opening hours"
        subtitle="Who is open now, and separate hours for offices, teams, numbers, menus and queues"
        actions={canEdit && ready ? <Button variant="primary" onClick={() => setAdding(true)}>New schedule</Button> : undefined}
      />
      {!ready ? (
        <Card>
          <p className="px-5 py-4 text-sm text-slate-600 dark:text-neutral-300">Choose a customer account first.</p>
        </Card>
      ) : (
        <div className="space-y-6">
          <OpenNow />
          {isLoading ? (
            <LoadingBlock label="Loading schedules" />
          ) : error ? (
            <ErrorNote error={error} />
          ) : data ? (
            <>
              {!data.schedules.length && (
                <Card>
                  <EmptyState
                    title="No separate schedules"
                    hint="Everything follows the account’s hours (Settings → Calls). Make a schedule for an office, team or line that keeps different hours."
                  />
                </Card>
              )}
              {data.schedules.map((s) => (
                <ScheduleCard key={s.id} s={s} canEdit={canEdit} keyOf={key} />
              ))}
              <PlacesCard schedules={data.schedules} canEdit={canEdit} />
            </>
          ) : null}
        </div>
      )}
      {adding && <ScheduleModal onClose={() => setAdding(false)} keyOf={key} />}
    </div>
  );
}

function OpenBadge({ open }: { open: boolean }) {
  return <Badge tone={open ? 'good' : 'neutral'}>{open ? 'Open' : 'Closed'}</Badge>;
}

/** Who is open right now. Refreshed every minute while the page is open. */
function OpenNow() {
  const { q, tenantId } = useTenantQuery();
  const { data, error } = useQuery({
    queryKey: ['schedules-now', tenantId],
    queryFn: () => api<Now>(`/schedules/now${q}`),
    refetchInterval: 60_000,
  });
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;
  const rows = [
    { key: 'a', kind: 'Account', name: data.account.name, follows: '', open: data.account.open, reason: data.account.reason, routes: data.account.routes },
    ...data.schedules.map((s) => ({ key: `s${s.id}`, kind: 'Schedule', name: s.name, follows: '', open: s.open, reason: s.reason, routes: s.routes })),
    ...data.sites.map((s) => ({ key: `t${s.id}`, kind: 'Site', name: s.name, follows: s.schedule, open: s.open, reason: s.reason, routes: s.routes })),
    ...data.departments.map((s) => ({ key: `d${s.id}`, kind: 'Department', name: s.name, follows: s.schedule, open: s.open, reason: s.reason, routes: s.routes })),
  ];
  return (
    <Card>
      <CardHeader title="Who is open now" subtitle={`Each in its own time zone. The account’s is ${data.account.zone}.`} />
      <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
        {rows.map((r) => (
          <li key={r.key} className="flex flex-wrap items-center gap-3 px-5 py-2.5 text-sm">
            <span className="w-24 shrink-0 text-xs uppercase tracking-wide text-slate-500 dark:text-neutral-400">{r.kind}</span>
            <span className="font-medium text-slate-900 dark:text-neutral-100">{r.name}</span>
            <OpenBadge open={r.open} />
            <span className="text-slate-500 dark:text-neutral-400">
              {r.follows ? `${r.follows} · ` : ''}
              {r.reason}
              {!r.open && !r.routes ? ` · ${'nowhere is set for closed calls, so they still go where they usually go'}` : ''}
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function ScheduleCard({ s, canEdit, keyOf }: { s: Schedule; canEdit: boolean; keyOf: unknown[] }) {
  const { q, tenantId } = useTenantQuery();
  const [editing, setEditing] = useState(false);
  const [holiday, setHoliday] = useState(false);
  const invalidate = [keyOf, ['schedules-now', tenantId], ['schedules-applies', tenantId]];
  const override = useAction({
    request: (mode: string) => post(`/schedules/${s.id}/override${q}`, { mode }),
    invalidate,
    success: (d: any) =>
      d?.pushed === false ? `Saved, but the switch was not reached: ${d.push_error}. The schedule is still in charge.` : 'Set — it applies to the next call',
    tone: (d: any) => (d?.pushed === false ? 'warning' : 'good'),
  });
  const remove = useAction({
    request: () => del(`/schedules/${s.id}${q}`),
    invalidate,
    success: 'Schedule removed; what followed it is back on the account’s hours',
  });
  const removeHoliday = useAction({
    request: (h: Holiday) => del(`/schedules/${s.id}/holidays/${h.id}${q}`),
    invalidate,
    success: 'Removed',
  });
  const used = Object.entries(s.used_by).flatMap(([type, list]) =>
    list.map((x) => `${{ site: 'site', department: 'department', did: 'number', ivr: 'menu', queue: 'queue' }[type]} ${x.label}`),
  );
  return (
    <Card>
      <CardHeader
        title={s.name}
        subtitle={`${s.zone}${s.timezone ? '' : ' (the account’s time zone)'} · ${s.reason}`}
        action={<OpenBadge open={s.open_now} />}
      />
      <div className="space-y-4 p-5 text-sm text-slate-700 dark:text-neutral-300">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-2 text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-neutral-400">Right now</span>
          {[
            ['auto', 'Follow schedule'],
            ['open', 'Open now'],
            ['closed', 'Close now'],
          ].map(([mode, label]) => (
            <Button key={mode} size="sm" variant={s.override === mode ? 'primary' : undefined} disabled={!canEdit || override.isPending} onClick={() => override.mutate(mode)}>
              {label}
            </Button>
          ))}
        </div>
        <WeekEditor s={s} canEdit={canEdit} invalidate={invalidate} />
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">Holidays and special days</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">These beat the week: closed all day, or open different hours on that date.</p>
          {s.holidays.length ? (
            <ul className="mt-2 space-y-1">
              {s.holidays.map((h) => (
                <li key={h.id} className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{h.name}</span>
                  <span className="text-xs text-slate-500 dark:text-neutral-400">
                    {h.on_date}
                    {h.recurring ? ' · every year' : ''} · {h.closed ? 'closed all day' : `open ${h.open_time}–${h.close_time}`}
                    {h.dest_label ? ` · goes to ${h.dest_label}` : ''}
                  </span>
                  {canEdit && (
                    <Button size="sm" variant="ghost" disabled={removeHoliday.isPending} onClick={() => removeHoliday.mutate(h)}>
                      Remove
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">None.</p>
          )}
          {canEdit && (
            <Button size="sm" className="mt-2" onClick={() => setHoliday(true)}>
              Add a holiday or special day
            </Button>
          )}
        </div>
        <p>
          <strong>While closed:</strong> {s.closed_label ?? 'the account’s after-hours setting (Settings → Calls)'}
          {!s.routes && (
            <span className="block text-amber-700 dark:text-amber-400">
              Neither this schedule nor the account sends callers anywhere while closed, so this schedule — and its Close now
              button — changes nothing yet.
            </span>
          )}
        </p>
        <p>
          <strong>Used by:</strong> {used.length ? used.join(', ') : 'nothing yet. Give it to a site or department below, or to a number, menu or queue on its own screen.'}
        </p>
        <ErrorNote error={override.error || remove.error || removeHoliday.error} />
        {canEdit && (
          <div className="flex gap-2 border-t border-slate-200 pt-3 dark:border-neutral-800">
            <Button size="sm" onClick={() => setEditing(true)}>Rename, time zone, while closed</Button>
            <Button size="sm" variant="ghost" disabled={remove.isPending} onClick={() => confirm(`Remove ${s.name}? Everything using it goes back to the account’s hours.`) && remove.mutate(undefined)}>
              Remove schedule
            </Button>
          </div>
        )}
      </div>
      {editing && <ScheduleModal s={s} onClose={() => setEditing(false)} keyOf={keyOf} />}
      {holiday && <HolidayModal s={s} onClose={() => setHoliday(false)} invalidate={invalidate} />}
    </Card>
  );
}

function WeekEditor({ s, canEdit, invalidate }: { s: Schedule; canEdit: boolean; invalidate: unknown[][] }) {
  const { q } = useTenantQuery();
  const seed = () =>
    Object.fromEntries(
      WEEKDAYS.map((d) => {
        const saved = s.days.find((x) => x.weekday === d.id && !x.closed);
        return [d.id, saved ? { on: true, open_time: saved.open_time, close_time: saved.close_time } : { on: false, open_time: '09:00', close_time: '17:00' }];
      }),
    ) as Record<number, { on: boolean; open_time: string; close_time: string }>;
  const [rows, setRows] = useState(seed);
  useEffect(() => setRows(seed()), [JSON.stringify(s.days)]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = useAction({
    request: () =>
      put(`/schedules/${s.id}/hours${q}`, {
        days: WEEKDAYS.filter((d) => rows[d.id].on).map((d) => ({ weekday: d.id, open_time: rows[d.id].open_time, close_time: rows[d.id].close_time })),
      }),
    invalidate,
    success: 'Hours saved',
  });
  const set = (id: number, p: Partial<{ on: boolean; open_time: string; close_time: string }>) => setRows((r) => ({ ...r, [id]: { ...r[id], ...p } }));
  return (
    <div>
      <p className="font-medium text-slate-900 dark:text-neutral-100">The week</p>
      <div className="mt-2 space-y-1.5">
        {WEEKDAYS.map((d) => (
          <div key={d.id} className="flex flex-wrap items-center gap-3">
            <label className="flex w-32 shrink-0 items-center gap-2">
              <input type="checkbox" checked={rows[d.id].on} disabled={!canEdit} onChange={(e) => set(d.id, { on: e.target.checked })} className="h-4 w-4 rounded border-slate-300" />
              {d.label}
            </label>
            {rows[d.id].on ? (
              <div className="flex items-center gap-2">
                <Input type="time" className="w-32" aria-label={`${d.label} opens`} value={rows[d.id].open_time} disabled={!canEdit} onChange={(e) => set(d.id, { open_time: e.target.value })} />
                <span className="text-xs text-slate-400">to</span>
                <Input type="time" className="w-32" aria-label={`${d.label} closes`} value={rows[d.id].close_time} disabled={!canEdit} onChange={(e) => set(d.id, { close_time: e.target.value })} />
              </div>
            ) : (
              <span className="text-xs text-slate-400 dark:text-neutral-500">Closed</span>
            )}
          </div>
        ))}
      </div>
      <ErrorNote error={save.error} />
      {canEdit && (
        <Button size="sm" variant="primary" className="mt-2" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
          Save the week
        </Button>
      )}
    </div>
  );
}

const DEST_SOURCES: Record<string, string> = {
  extension: '/extensions',
  ring_group: '/routing/ring-groups',
  queue: '/queues',
  ivr: '/routing/ivrs',
  voicemail: '/voicemail/boxes',
  ai_receptionist: '/routing/ai-receptionists',
};

/** A destination: a kind, then the one of that kind. */
function DestinationFields({
  type, id, onChange, allowHangup, emptyLabel,
}: { type: string; id: number | null; onChange: (type: string, id: number | null) => void; allowHangup?: boolean; emptyLabel: string }) {
  const { tenantId } = useTenantQuery();
  const source = DEST_SOURCES[type];
  const { data: options = [] } = useQuery({
    queryKey: ['schedule-targets', type, tenantId],
    queryFn: () => api<any[]>(`${source}${qs({ tenantId } as any)}`),
    enabled: Boolean(source),
  });
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      <Select value={type} onChange={(e) => onChange(e.target.value, null)} aria-label="Where calls go">
        <option value="">{emptyLabel}</option>
        <option value="voicemail">A mailbox</option>
        <option value="ivr">A menu</option>
        <option value="extension">A person</option>
        <option value="ring_group">A ring group</option>
        <option value="queue">A queue</option>
        <option value="ai_receptionist">An AI receptionist</option>
        {allowHangup && <option value="hangup">Say goodbye and hang up</option>}
      </Select>
      {source && (
        <Select value={id ?? ''} onChange={(e) => onChange(type, e.target.value ? Number(e.target.value) : null)} aria-label="Which one">
          <option value="">Choose…</option>
          {options.map((o: any) => (
            <option key={o.id} value={o.id}>
              {o.number ?? o.mailbox} — {o.display_name ?? o.name}
            </option>
          ))}
        </Select>
      )}
    </div>
  );
}

function ScheduleModal({ s, onClose, keyOf }: { s?: Schedule; onClose: () => void; keyOf: unknown[] }) {
  const { q, tenantId } = useTenantQuery();
  const [form, setForm] = useState({
    name: s?.name ?? '',
    timezone: s?.timezone ?? '',
    closed_type: s?.closed_type ?? '',
    closed_id: s?.closed_id ?? null,
  });
  const save = useAction({
    request: () => (s ? put(`/schedules/${s.id}${q}`, form) : post(`/schedules${q}`, form)),
    invalidate: [keyOf, ['schedules-now', tenantId], ['schedules-applies', tenantId]],
    success: s ? 'Saved' : 'Schedule made, starting from the account’s week',
    onDone: onClose,
  });
  return (
    <Modal
      open
      onClose={onClose}
      title={s ? s.name : 'New schedule'}
      description="A named week of opening hours, for an office, a team or a line"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending || !form.name.trim()} onClick={() => save.mutate(undefined)}>
            {s ? 'Save' : 'Make schedule'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <Field label="Name">
          <Input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="Boston office" />
        </Field>
        <Field label="Time zone" hint="Leave empty to use the account’s. For example America/Chicago or Europe/London.">
          <Input value={form.timezone} onChange={(e) => setForm((f) => ({ ...f, timezone: e.target.value.trim() }))} placeholder="the account’s" />
        </Field>
        <Field label="While closed, send callers to">
          <DestinationFields
            type={form.closed_type}
            id={form.closed_id}
            allowHangup
            emptyLabel="The account’s after-hours setting"
            onChange={(closed_type, closed_id) => setForm((f) => ({ ...f, closed_type, closed_id }))}
          />
        </Field>
      </div>
    </Modal>
  );
}

function HolidayModal({ s, onClose, invalidate }: { s: Schedule; onClose: () => void; invalidate: unknown[][] }) {
  const { q } = useTenantQuery();
  const [form, setForm] = useState({
    name: '',
    on_date: '',
    recurring: false,
    closed: true,
    open_time: '10:00',
    close_time: '14:00',
    dest_type: '',
    dest_id: null as number | null,
  });
  const save = useAction({
    request: () =>
      post(`/schedules/${s.id}/holidays${q}`, {
        ...form,
        on_date: form.recurring ? form.on_date.slice(5) : form.on_date,
        open_time: form.closed ? '' : form.open_time,
        close_time: form.closed ? '' : form.close_time,
      }),
    invalidate,
    success: 'Added',
    onDone: onClose,
  });
  return (
    <Modal
      open
      onClose={onClose}
      title={`A day off the week for ${s.name}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending || !form.name || !form.on_date} onClick={() => save.mutate(undefined)}>
            Add
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <Field label="Name">
          <Input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="Christmas Day" />
        </Field>
        <Field label="Date">
          <Input type="date" value={form.on_date} onChange={(e) => setForm((f) => ({ ...f, on_date: e.target.value }))} />
        </Field>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={form.recurring} onChange={(e) => setForm((f) => ({ ...f, recurring: e.target.checked }))} />
          Every year on this date
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={!form.closed} onChange={(e) => setForm((f) => ({ ...f, closed: !e.target.checked }))} />
          Open different hours that day (otherwise closed all day)
        </label>
        {!form.closed && (
          <div className="flex items-center gap-2">
            <Input type="time" className="w-32" aria-label="Opens" value={form.open_time} onChange={(e) => setForm((f) => ({ ...f, open_time: e.target.value }))} />
            <span className="text-xs text-slate-400">to</span>
            <Input type="time" className="w-32" aria-label="Closes" value={form.close_time} onChange={(e) => setForm((f) => ({ ...f, close_time: e.target.value }))} />
          </div>
        )}
        <Field label="While closed that day, send callers to">
          <DestinationFields
            type={form.dest_type}
            id={form.dest_id}
            emptyLabel="Where this schedule usually sends them"
            onChange={(dest_type, dest_id) => setForm((f) => ({ ...f, dest_type, dest_id }))}
          />
        </Field>
      </div>
    </Modal>
  );
}

/** Sites and departments, and the schedule each follows. */
function PlacesCard({ schedules, canEdit }: { schedules: Schedule[]; canEdit: boolean }) {
  const { q, tenantId } = useTenantQuery();
  const { data } = useQuery({
    queryKey: ['schedules-now', tenantId],
    queryFn: () => api<Now>(`/schedules/now${q}`),
    refetchInterval: 60_000,
  });
  if (!data || (!data.sites.length && !data.departments.length)) return null;
  return (
    <Card>
      <CardHeader title="Sites and departments" subtitle="A number that rings somebody in a department or at a site follows its hours, unless the number, menu or queue has its own." />
      <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
        {[...data.sites.map((x) => ({ ...x, type: 'site' as const })), ...data.departments.map((x) => ({ ...x, type: 'department' as const }))].map((x) => (
          <li key={`${x.type}${x.id}`} className="flex flex-wrap items-center gap-3 px-5 py-2.5 text-sm">
            <span className="w-24 shrink-0 text-xs uppercase tracking-wide text-slate-500 dark:text-neutral-400">{x.type === 'site' ? 'Site' : 'Department'}</span>
            <span className="min-w-[8rem] font-medium text-slate-900 dark:text-neutral-100">{x.name}</span>
            <SchedulePicker type={x.type} id={x.id} value={x.schedule_id} schedules={schedules} disabled={!canEdit} />
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** Chooses the schedule something follows; empty is the account's hours. */
export function SchedulePicker({
  type, id, value, schedules, disabled, emptyLabel = 'Account hours',
}: { type: string; id: number; value: number | null; schedules: { id: number; name: string }[]; disabled?: boolean; emptyLabel?: string }) {
  const { q, tenantId } = useTenantQuery();
  const save = useAction({
    request: (schedule_id: number | null) => put(`/schedules/assign${q}`, { type, id, schedule_id }),
    invalidate: [['schedules', tenantId], ['schedules-now', tenantId], ['schedules-applies', tenantId]],
    success: 'Saved',
  });
  return (
    <span className="flex items-center gap-2">
      <Select
        aria-label="Opening hours"
        className="w-56"
        value={value ?? ''}
        disabled={disabled || save.isPending}
        onChange={(e) => save.mutate(e.target.value ? Number(e.target.value) : null)}
      >
        <option value="">{emptyLabel}</option>
        {schedules.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name}
          </option>
        ))}
      </Select>
      <ErrorNote error={save.error} />
    </span>
  );
}

/**
 * "Opening hours: Boston office, from the department Sales" -- shown wherever
 * a number, menu or queue's routing is edited, with a picker for its own.
 * Renders nothing for an account with no schedules, so those screens look
 * exactly as they did.
 */
export function ScheduleLine({ type, id }: { type: 'did' | 'ivr' | 'queue'; id: number }) {
  const { user } = useAuth();
  const { q, ready, tenantId } = useTenantQuery();
  const canEdit = Boolean(user?.is_staff || user?.role === 'customer_admin');
  const list = useQuery({
    queryKey: ['schedules', tenantId],
    queryFn: () => api<Overview>(`/schedules${q}`),
    enabled: ready,
  });
  const applies = useQuery({
    queryKey: ['schedules-applies', tenantId],
    queryFn: () => api<Record<string, Record<number, { name: string; via: string; via_label: string; own_schedule_id: number | null }>>>(`/schedules/applies${q}`),
    enabled: ready && Boolean(list.data?.schedules.length),
  });
  if (!list.data?.schedules.length) return null;
  const got = applies.data?.[type]?.[id];
  // Loaded and not listed: not on the account being looked at.
  if (applies.data && !got) return null;
  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
      <p>
        <strong className="text-slate-800 dark:text-neutral-200">Opening hours:</strong>{' '}
        {got ? `${got.name}${got.via === 'own' ? ' (set here)' : got.via === 'account' ? '' : `, from ${got.via_label}`}` : '…'}
      </p>
      {canEdit && (
        <div className="mt-1.5 flex items-center gap-2">
          <span>This one’s own:</span>
          <SchedulePicker type={type} id={id} value={got?.own_schedule_id ?? null} schedules={list.data.schedules} emptyLabel="None (follow the rest)" />
        </div>
      )}
    </div>
  );
}
