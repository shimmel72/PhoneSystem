import { useQuery } from '@tanstack/react-query';
import { apiPage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { usePaging } from '../lib/hooks';
import { dateTime } from '../lib/format';
import { Badge, Card, DataTable, LoadingBlock, PageHeader } from '../components/ui';

const TONE = (action: string) =>
  action.includes('deleted') ? 'critical'
  : action.includes('created') ? 'good'
  : action.includes('paid') ? 'info'
  : action.includes('credentials') || action.includes('secret') ? 'warning'
  : 'neutral';

/** Who changed what, scoped the same way as everything else. */
export function AuditLog() {
  const { isCustomer } = useAuth();
  const paging = usePaging('audit');
  const { data, isLoading } = useQuery({
    queryKey: ['audit', paging.offset, paging.limit],
    queryFn: () => apiPage<any>(`/system/audit?limit=${paging.limit}&offset=${paging.offset}`),
  });
  const entries = data?.data ?? [];

  return (
    <>
      <PageHeader
        title="Activity log"
        subtitle={isCustomer ? 'Changes made to your account' : 'Administrative actions across your scope'}
      />
      <Card>
        {isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable
            rows={entries}
            rowKey={(e) => e.id}
            dense
            empty="Nothing recorded yet"
            paginate={{ ...paging, total: data?.total ?? 0 }}
            columns={[
              { key: 'when', header: 'When', render: (e) => <span className="text-xs whitespace-nowrap">{dateTime(e.created_at)}</span> },
              {
                key: 'actor', header: 'Who',
                render: (e) => (
                  <div>
                    <p className="text-sm">{e.actor_email}</p>
                    <p className="text-xs text-slate-500 dark:text-neutral-400">{e.actor_role.replace('_', ' ')}</p>
                  </div>
                ),
              },
              { key: 'action', header: 'Action', render: (e) => <Badge tone={TONE(e.action) as any}>{e.action}</Badge> },
              {
                key: 'entity', header: 'Object',
                render: (e) => (
                  <span className="text-xs text-slate-600 dark:text-neutral-400">
                    {e.entity}
                    {e.entity_id ? ` #${e.entity_id}` : ''}
                  </span>
                ),
              },
              ...(!isCustomer
                ? [{ key: 'tenant', header: 'Account', render: (e: any) => <span className="text-xs">{e.tenant_name ?? '--'}</span> }]
                : []),
              { key: 'ip', header: 'IP', render: (e) => <code className="text-[11px] text-slate-400">{e.ip || '--'}</code> },
            ]}
          />
        )}
      </Card>
    </>
  );
}
