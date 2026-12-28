import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, untilSignedOut } from '../lib/api';
import { useAuth } from '../lib/auth';
import { currentZone, dateTime, fromLocalInput, localInput } from '../lib/format';
import { del, fieldErrors, post, useAction } from '../lib/hooks';
import { Badge, Button, Card, CardHeader, ErrorNote, Field, Input, Select } from './ui';

type Notice = { id: number; message: string; starts_at: string; ends_at: string };

/**
 * Planned work, at the top of the page between two times.
 *
 * It takes its own place in the page and pushes the rest down. It is not
 * fixed or floating, so it cannot cover a call or a 911 address. If the
 * request fails nothing is drawn.
 */
export function MaintenanceBanner({ from, className = 'border-b px-4 py-2.5 sm:px-6 lg:px-8' }: { from: '/maintenance/current' | '/notices'; className?: string }) {
  const { data } = useQuery({
    queryKey: ['maintenance-shown', from],
    queryFn: () => api<Notice[]>(from, { background: true }),
    refetchInterval: untilSignedOut(2 * 60_000),
    retry: false,
  });
  if (!Array.isArray(data) || !data.length) return null;
  return (
    <>
      {data.map((n) => (
        <div
          key={n.id}
          role="status"
          className={`border-sky-200 bg-sky-50 text-sm text-sky-950 dark:border-sky-900 dark:bg-sky-950 dark:text-sky-100 ${className}`}
        >
          <p className="mx-auto max-w-7xl [overflow-wrap:anywhere]">
            <span className="font-medium">{n.message}</span>{' '}
            <span className="opacity-80">Until {dateTime(n.ends_at)}.</span>
          </p>
        </div>
      ))}
    </>
  );
}

type Row = Notice & { reseller_id: number | null; reseller_name: string | null; created_by: string; state: 'coming' | 'showing' };

/** Writing them: the platform for everybody or one reseller, a reseller for its own accounts. */
export function MaintenanceCard() {
  const { isSuper } = useAuth();
  const blank = () => ({
    message: '', reseller_id: '', starts_at: localInput(new Date().toISOString()),
    ends_at: localInput(new Date(Date.now() + 2 * 3_600_000).toISOString()),
  });
  const [form, setForm] = useState(blank);
  const set = (p: Partial<typeof form>) => setForm({ ...form, ...p });
  const { data = [], error } = useQuery({ queryKey: ['maintenance'], queryFn: () => api<Row[]>('/maintenance') });
  const { data: resellers = [] } = useQuery({ queryKey: ['resellers'], queryFn: () => api<any[]>('/resellers'), enabled: isSuper });
  const refresh = [['maintenance'], ['maintenance-shown']];
  const add = useAction({
    request: () => post('/maintenance', {
      message: form.message, starts_at: fromLocalInput(form.starts_at) ?? '', ends_at: fromLocalInput(form.ends_at) ?? '',
      ...(isSuper ? { reseller_id: form.reseller_id } : {}),
    }),
    invalidate: refresh,
    success: 'Notice added',
    onDone: () => setForm(blank()),
  });
  const remove = useAction({ request: (id: number) => del(`/maintenance/${id}`), invalidate: refresh, success: 'Taken down' });
  const wrong = fieldErrors(add.error);

  return (
    <Card className="lg:col-span-2">
      <CardHeader
        title="Maintenance notice"
        subtitle={isSuper
          ? 'A line at the top of the portal and on the sign-in page, between two times'
          : 'A line your customers see at the top of the portal, and on the sign-in page at your own address'}
      />
      <div className="space-y-3 p-5">
        {data.length > 0 && (
          <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-neutral-800 dark:border-neutral-800">
            {data.map((n) => (
              <li key={n.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <Badge tone={n.state === 'showing' ? 'warning' : 'neutral'}>{n.state === 'showing' ? 'Showing now' : 'Coming'}</Badge>
                <div className="min-w-0 flex-1 basis-56">
                  <p className="break-words text-sm">{n.message}</p>
                  <p className="text-xs text-slate-500 dark:text-neutral-400">
                    {dateTime(n.starts_at)} to {dateTime(n.ends_at)}
                    {isSuper && ` · ${n.reseller_id ? n.reseller_name : 'Everybody'}`}
                  </p>
                </div>
                <Button size="sm" disabled={remove.isPending} onClick={() => remove.mutate(n.id)}>Take down</Button>
              </li>
            ))}
          </ul>
        )}
        <Field
          label="What people should know"
          error={wrong.message}
          hint={`Plain text. Anybody who opens the sign-in page can read it. ${form.message.length}/300`}
        >
          <textarea
            className="h-20 w-full rounded-lg border border-slate-300 bg-white p-2 text-sm dark:border-neutral-700 dark:bg-neutral-900"
            maxLength={300}
            value={form.message}
            onChange={(e) => set({ message: e.target.value })}
            placeholder="We are updating the phone system on Saturday night. Calls keep working. The portal will be away for a few minutes."
          />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="From" error={wrong.starts_at} hint={`${currentZone()} time`}>
            <Input type="datetime-local" value={form.starts_at} onChange={(e) => set({ starts_at: e.target.value })} />
          </Field>
          <Field label="Until" error={wrong.ends_at} hint="It goes away by itself">
            <Input type="datetime-local" value={form.ends_at} onChange={(e) => set({ ends_at: e.target.value })} />
          </Field>
          {isSuper && (
            <Field label="Who sees it" error={wrong.reseller_id}>
              <Select value={form.reseller_id} onChange={(e) => set({ reseller_id: e.target.value })}>
                <option value="">Everybody</option>
                {resellers.map((r: any) => <option key={r.id} value={r.id}>{r.brand_name || r.name} and its customers</option>)}
              </Select>
            </Field>
          )}
        </div>
        <ErrorNote error={add.error || error || remove.error} />
        <Button variant="primary" disabled={add.isPending || form.message.trim().length < 5} onClick={() => add.mutate(undefined)}>Add notice</Button>
      </div>
    </Card>
  );
}
