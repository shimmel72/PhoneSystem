import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, apiPage, download, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { may } from '../lib/may';
import { usePaging } from '../lib/hooks';
import { dateTime } from '../lib/format';
import { useTenant } from '../lib/tenant';
import { LogShipping } from '../components/log-shipping';
import { Badge, Button, Card, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal, PageHeader } from '../components/ui';

const TONE = (action: string) =>
  /deleted|removed|trimmed/.test(action) ? 'critical'
  : /created|added/.test(action) ? 'good'
  : action.includes('paid') ? 'info'
  : /credentials|secret|password|mfa|login/.test(action) ? 'warning'
  : 'neutral';

type Entry = {
  id: number;
  created_at: string;
  actor_email: string;
  actor_role: string;
  action: string;
  entity: string;
  entity_id: string;
  tenant_name: string | null;
  ip: string;
  detail: string;
};

type State = {
  entries: number;
  bytes: number;
  limit_bytes: number;
  retention_years?: number;
  oldest: string | null;
  file: { path: string; bytes: number | null } | null;
  last_trimmed: string | null;
};

const mb = (b: number | null | undefined) => `${((b ?? 0) / 1048576).toFixed(1)} MB`;

/** The detail as something readable: JSON pretty-printed, anything else as it came. */
function pretty(detail: string) {
  try {
    const parsed = JSON.parse(detail);
    return Object.keys(parsed ?? {}).length ? JSON.stringify(parsed, null, 2) : '';
  } catch {
    return detail;
  }
}

/**
 * Who changed what, and when: every change made in the portal, scoped the
 * same way as everything else. Administrators only -- the API refuses a plain
 * user, and so does the nav.
 */
export function AuditLog() {
  const { isCustomer, isPlatform } = useAuth();
  // Inside an account: that account's changes. In a staff console with none
  // open: everything this login's scope covers.
  const { tenantId, entered, loading } = useTenant();
  const params = entered && tenantId ? { tenantId } : {};
  const ready = !loading;
  const [filters, setFilters] = useState({ q: '', action: '', actor: '', from: '', to: '' });
  const [applied, setApplied] = useState(filters);
  const [open, setOpen] = useState<Entry | null>(null);
  const [exportError, setExportError] = useState<unknown>(null);
  const query = { ...params, ...applied };
  const paging = usePaging('audit', query);

  const { data, isPending } = useQuery({
    queryKey: ['audit', query, paging.offset, paging.limit],
    queryFn: () => apiPage<Entry>(`/system/audit${qs({ ...query, limit: paging.limit, offset: paging.offset })}`),
    enabled: ready,
  });
  const { data: state } = useQuery({
    queryKey: ['audit-state'],
    queryFn: () => api<State>('/system/audit/state'),
    enabled: isPlatform,
  });
  const entries = data?.data ?? [];
  const set = (p: Partial<typeof filters>) => setFilters((f) => ({ ...f, ...p }));
  const filtering = Object.values(applied).some(Boolean);

  return (
    <>
      <PageHeader
        title="Activity log"
        subtitle={isCustomer ? 'Every change made to your account, and who made it' : 'Every change made in the portal across your scope, and who made it'}
        actions={
          <Button
            onClick={async () => {
              setExportError(null);
              try {
                await download(`/system/audit${qs({ ...query, format: 'csv' })}`, 'activity-log.csv');
              } catch (err) {
                setExportError(err);
              }
            }}
          >
            Export CSV
          </Button>
        }
      />
      <ErrorNote error={exportError} />

      {isPlatform && state && (
        <p className="mb-4 text-xs text-slate-500 dark:text-neutral-400">
          {state.entries.toLocaleString()} entries, about {mb(state.bytes)} of the {mb(state.limit_bytes)} limit
          {state.oldest ? `, back to ${dateTime(state.oldest)}` : ''}. The oldest entries are removed when the log reaches the limit
          (AUDIT_LOG_MAX_MB){state.last_trimmed ? `; last trimmed ${dateTime(state.last_trimmed)}` : ''}.
          {state.retention_years ? ` Entries are kept ${state.retention_years} years (AUDIT_LOG_RETENTION_YEARS) and removed after that.` : ''}
          {state.file ? ` Also written to ${state.file.path} (${mb(state.file.bytes)}).` : ''}
        </p>
      )}

      {isPlatform && !entered && may('GET /api/platform/log-shipping') && <LogShipping />}

      <Card className="mb-4 p-4">
        <form
          className="grid gap-3 sm:grid-cols-[2fr_1fr_1fr_auto_auto_auto] sm:items-end"
          onSubmit={(e) => {
            e.preventDefault();
            setApplied(filters);
          }}
        >
          <Field label="Search">
            <Input value={filters.q} onChange={(e) => set({ q: e.target.value })} placeholder="Anything in the entry: a number, a name, an address…" />
          </Field>
          <Field label="Action starts with">
            <Input value={filters.action} onChange={(e) => set({ action: e.target.value })} placeholder="routing." />
          </Field>
          <Field label="Who">
            <Input value={filters.actor} onChange={(e) => set({ actor: e.target.value })} placeholder="name@company.com" />
          </Field>
          <Field label="From">
            <Input type="date" value={filters.from} onChange={(e) => set({ from: e.target.value })} />
          </Field>
          <Field label="To">
            <Input type="date" value={filters.to} onChange={(e) => set({ to: e.target.value })} />
          </Field>
          <div className="flex gap-2">
            <Button type="submit" variant="primary">
              Filter
            </Button>
            {filtering && (
              <Button
                type="button"
                onClick={() => {
                  const none = { q: '', action: '', actor: '', from: '', to: '' };
                  setFilters(none);
                  setApplied(none);
                }}
              >
                Clear
              </Button>
            )}
          </div>
        </form>
      </Card>

      <Card>
        {isPending ? (
          <LoadingBlock />
        ) : (
          <DataTable
            rows={entries}
            rowKey={(e) => e.id}
            dense
            empty={filtering ? 'Nothing matches those filters' : 'Nothing recorded yet'}
            paginate={{ ...paging, total: data?.total ?? 0 }}
            columns={[
              { key: 'when', header: 'When', render: (e) => <span className="whitespace-nowrap text-xs">{dateTime(e.created_at)}</span> },
              {
                key: 'actor',
                header: 'Who',
                render: (e) => (
                  <div>
                    <p className="text-sm">{e.actor_email}</p>
                    <p className="text-xs text-slate-500 dark:text-neutral-400">{e.actor_role.replace('_', ' ')}</p>
                  </div>
                ),
              },
              { key: 'action', header: 'Action', render: (e) => <Badge tone={TONE(e.action) as any}>{e.action}</Badge> },
              {
                key: 'entity',
                header: 'Object',
                render: (e) => (
                  <span className="text-xs text-slate-600 dark:text-neutral-400">
                    {e.entity}
                    {e.entity_id ? ` #${e.entity_id}` : ''}
                  </span>
                ),
              },
              ...(!isCustomer
                ? [{ key: 'tenant', header: 'Account', render: (e: Entry) => <span className="text-xs">{e.tenant_name ?? '—'}</span> }]
                : []),
              { key: 'ip', header: 'IP', render: (e) => <code className="text-[11px] text-slate-400">{e.ip || '—'}</code> },
              {
                key: 'detail',
                header: '',
                render: (e) =>
                  pretty(e.detail) ? (
                    <Button size="sm" onClick={() => setOpen(e)}>
                      Details
                    </Button>
                  ) : null,
              },
            ]}
          />
        )}
      </Card>

      {open && (
        <Modal open onClose={() => setOpen(null)} wide title={open.action} description={`${open.actor_email} · ${dateTime(open.created_at)}${open.ip ? ` · ${open.ip}` : ''}`}>
          <p className="mb-2 text-xs text-slate-500 dark:text-neutral-400">
            Passwords, PINs, keys and codes are never written to the log; they show as [redacted].
          </p>
          <pre className="max-h-[60vh] overflow-auto rounded-lg bg-slate-50 p-3 text-xs text-slate-800 dark:bg-neutral-900 dark:text-neutral-200">
            {pretty(open.detail)}
          </pre>
        </Modal>
      )}
    </>
  );
}
