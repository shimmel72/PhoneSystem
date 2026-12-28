import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { dateTime } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, DataTable, ErrorNote, Field, Modal, Select, Toggle, useToast,
} from './ui';

type Person = { id: number; name: string; email: string };
type Report = {
  id: number;
  frequency: 'daily' | 'weekly' | 'monthly';
  enabled: boolean;
  recipients: number[];
  sends_to: Person[];
  last_sent_at: string | null;
  last_error: string;
};
type Listing = { data: Report[]; recipients: Person[]; mail_configured: boolean; timezone: string };

const WHEN: Record<Report['frequency'], string> = {
  daily: 'Every morning, for the day before',
  weekly: 'Every Monday, for the week before',
  monthly: 'On the 1st, for the month before',
};

/**
 * Call summaries emailed on a schedule. None exist until somebody adds one,
 * and they go only to the account's own administrators.
 */
export function CallReports({ tenantId }: { tenantId?: number | null }) {
  const toast = useToast();
  const client = useQueryClient();
  const scope = tenantId ? { tenantId } : {};
  const key = ['call-reports', tenantId ?? 'own'];
  const { data } = useQuery({
    queryKey: key,
    queryFn: () => api<Listing>(`/cdrs/reports${qs(scope)}`, { envelope: true }),
  });
  const [editing, setEditing] = useState<Partial<Report> | null>(null);
  const [error, setError] = useState<unknown>(null);
  const refresh = () => client.invalidateQueries({ queryKey: key });

  const save = useMutation({
    mutationFn: (r: Partial<Report>) =>
      r.id
        ? api(`/cdrs/reports/${r.id}${qs(scope)}`, { method: 'PATCH', body: { frequency: r.frequency, recipients: r.recipients } })
        : api(`/cdrs/reports${qs(scope)}`, { method: 'POST', body: { frequency: r.frequency, recipients: r.recipients } }),
    onSuccess: () => {
      setEditing(null);
      setError(null);
      refresh();
      toast('Report saved');
    },
    onError: setError,
  });
  const toggle = useMutation({
    mutationFn: (r: Report) => api(`/cdrs/reports/${r.id}`, { method: 'PATCH', body: { enabled: !r.enabled } }),
    onSuccess: refresh,
    onError: (e: any) => toast(e?.message ?? 'Could not change the report', 'critical'),
  });
  const remove = useMutation({
    mutationFn: (r: Report) => api(`/cdrs/reports/${r.id}`, { method: 'DELETE' }),
    onSuccess: () => {
      refresh();
      toast('Report removed');
    },
    onError: (e: any) => toast(e?.message ?? 'Could not remove the report', 'critical'),
  });
  const sendNow = useMutation({
    mutationFn: (r: Report) => api(`/cdrs/reports/${r.id}/send`, { method: 'POST' }),
    onSuccess: () => toast('Sent. Check the inbox of everyone it goes to.'),
    onError: (e: any) => toast(e?.message ?? 'Could not send the report', 'critical'),
  });

  const reports = data?.data ?? [];
  const people = data?.recipients ?? [];

  return (
    <Card className="mb-6">
      <CardHeader
        title="Scheduled reports"
        subtitle={`A call summary emailed to the account’s administrators. Days run on the account’s time zone${data?.timezone ? ` (${data.timezone})` : ''}.`}
        action={
          <Button needs="POST /api/cdrs/reports"
            size="sm"
            onClick={() => {
              setError(null);
              setEditing({ frequency: 'weekly', recipients: [] });
            }}
          >
            Add report
          </Button>
        }
      />
      {data && !data.mail_configured && (
        <p className="border-b border-slate-200 px-4 py-3 text-sm text-amber-800 dark:border-neutral-800 dark:text-amber-300">
          Email is not set up on this server yet, so reports will wait until it is. Nothing else is affected.
        </p>
      )}
      <DataTable
        rows={reports}
        rowKey={(r: Report) => r.id}
        dense
        empty="No scheduled reports. Add one to have a call summary emailed daily, weekly or monthly."
        columns={[
          {
            key: 'when', header: 'When',
            render: (r: Report) => (
              <span className="text-sm">
                <span className="capitalize">{r.frequency}</span>
                <span className="block text-xs text-slate-500 dark:text-neutral-400">{WHEN[r.frequency]}</span>
              </span>
            ),
          },
          {
            key: 'to', header: 'Sent to',
            render: (r: Report) => (
              <span className="text-xs">{r.sends_to.length ? r.sends_to.map((p) => p.name || p.email).join(', ') : 'Nobody — choose an administrator'}</span>
            ),
          },
          {
            key: 'last', header: 'Last sent',
            render: (r: Report) => (
              <span className="text-xs">
                {r.last_sent_at ? dateTime(r.last_sent_at) : 'Not yet'}
                {r.last_error && <span className="block text-amber-700 dark:text-amber-300">{r.last_error}</span>}
              </span>
            ),
          },
          {
            key: 'on', header: 'Status',
            render: (r: Report) => <Badge tone={r.enabled ? 'good' : 'neutral'}>{r.enabled ? 'on' : 'off'}</Badge>,
          },
          {
            key: 'actions', header: '', align: 'right',
            render: (r: Report) => (
              <span className="flex flex-wrap justify-end gap-2">
                <Button needs="PATCH /api/cdrs/reports/:id" size="sm" onClick={() => toggle.mutate(r)}>{r.enabled ? 'Turn off' : 'Turn on'}</Button>
                <Button needs="POST /api/cdrs/reports/:id/send" size="sm" onClick={() => sendNow.mutate(r)} disabled={sendNow.isPending}>Send now</Button>
                <Button needs="PATCH /api/cdrs/reports/:id" size="sm" onClick={() => { setError(null); setEditing(r); }}>Edit</Button>
                <Button needs="DELETE /api/cdrs/reports/:id" size="sm" variant="danger" onClick={() => remove.mutate(r)}>Remove</Button>
              </span>
            ),
          },
        ]}
      />

      <Modal
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={editing?.id ? 'Change report' : 'Add a scheduled report'}
        description="A summary of calls in, out and missed, with the busiest lines."
        footer={
          <>
            <Button onClick={() => setEditing(null)}>Cancel</Button>
            <Button variant="primary" disabled={save.isPending} onClick={() => editing && save.mutate(editing)}>
              Save
            </Button>
          </>
        }
      >
        <ErrorNote error={error} />
        <div className="grid gap-4">
          <Field label="How often">
            <Select
              value={editing?.frequency ?? 'weekly'}
              onChange={(e) => setEditing((r) => ({ ...r, frequency: e.target.value as Report['frequency'] }))}
            >
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
              <option value="monthly">Monthly</option>
            </Select>
          </Field>
          <Field label="Send to">
            <div className="grid gap-2">
              {people.length === 0 && (
                <p className="text-sm text-slate-500 dark:text-neutral-400">This account has no active administrators to send it to.</p>
              )}
              {people.map((p) => {
                const chosen = (editing?.recipients ?? []).includes(p.id);
                return (
                  <Toggle
                    key={p.id}
                    checked={chosen}
                    label={`${p.name} (${p.email})`}
                    onChange={(on) =>
                      setEditing((r) => ({
                        ...r,
                        recipients: on
                          ? [...(r?.recipients ?? []), p.id]
                          : (r?.recipients ?? []).filter((id) => id !== p.id),
                      }))
                    }
                  />
                );
              })}
            </div>
          </Field>
        </div>
      </Modal>
    </Card>
  );
}
