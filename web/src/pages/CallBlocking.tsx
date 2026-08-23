import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenant, useTenantParam } from '../lib/tenant';
import { del, patch, post, useAction } from '../lib/hooks';
import { relative } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, Column, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal,
  PageHeader, Select,
} from '../components/ui';

type Block = {
  id: number;
  kind: 'number' | 'prefix' | 'area_code' | 'pattern' | 'anonymous';
  value: string;
  action: 'hangup' | 'busy' | 'message' | 'voicemail';
  action_id: number | null;
  prompt: string;
  note: string;
  hits: number;
  last_hit_at: string | null;
  label: string;
  patterns: string[];
};

const KINDS = [
  { value: 'number', label: 'One number', hint: 'Exactly this caller' },
  { value: 'area_code', label: 'An area code', hint: 'Every caller from an NPA' },
  { value: 'prefix', label: 'Anything starting with', hint: 'A country code, an exchange, a dialler’s block' },
  { value: 'anonymous', label: 'Withheld caller ID', hint: 'Callers who hide their number' },
  { value: 'pattern', label: 'A pattern', hint: 'For what the others cannot say' },
];

const ACTIONS: Record<Block['action'], string> = {
  hangup: 'Dropped without answering',
  busy: 'Engaged tone',
  message: 'Plays a message',
  voicemail: 'Goes to voicemail',
};

/**
 * Callers this account does not want to hear from.
 *
 * Its own page rather than a tab inside routing, because it is not routing: it
 * runs before every other decision about a call, including the after-hours
 * one, and reads as a list of exceptions rather than a flow.
 *
 * The two columns that matter are the ones a block list normally hides. What
 * each rule actually matches, because the expansion is not obvious and a rule
 * that matches nothing looks identical to one that works. And what it has
 * caught, because a list nobody can see the effect of grows until it is
 * blocking customers, and the only other way to find out is somebody
 * complaining they cannot get through.
 */
export function CallBlocking() {
  const { canEdit, isCustomer } = useAuth();
  const { current, switchable } = useTenant();
  const params = useTenantParam();
  const [editing, setEditing] = useState<Block | null>(null);
  const [creating, setCreating] = useState(false);

  const key = ['call-blocks', params];
  const { data: rows = [], isLoading } = useQuery({
    queryKey: key,
    queryFn: () => api<Block[]>(`/call-blocks${qs(params)}`),
  });

  const remove = useAction({
    request: (r: Block) => del(`/call-blocks/${r.id}`),
    invalidate: [key],
    success: 'Rule removed',
  });

  if (switchable && !current) {
    return <PageHeader title="Call blocking" subtitle="Pick a customer account in the top bar" />;
  }

  const columns: Column<Block>[] = [
    {
      key: 'what',
      header: 'Blocks',
      render: (r) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">{r.label}</p>
          {r.note && <p className="text-xs text-slate-500 dark:text-neutral-400">{r.note}</p>}
        </div>
      ),
    },
    {
      key: 'matches',
      header: 'Matches',
      render: (r) =>
        r.patterns.length ? (
          <div className="flex flex-wrap gap-1">
            {r.patterns.map((p) => (
              <code key={p} className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] dark:bg-neutral-800">
                {p}
              </code>
            ))}
          </div>
        ) : (
          // The state worth surfacing loudly: the rule is saved, shown, and
          // matching nothing at all.
          <Badge tone="critical">matches nothing</Badge>
        ),
    },
    {
      key: 'action',
      header: 'The caller gets',
      render: (r) => <span className="text-xs">{ACTIONS[r.action]}</span>,
    },
    {
      key: 'hits',
      header: 'Caught',
      align: 'right' as const,
      render: (r) => (
        <div>
          <span className="tnum font-medium">{r.hits}</span>
          {r.last_hit_at && (
            <p className="text-xs text-slate-500 dark:text-neutral-400">{relative(r.last_hit_at)}</p>
          )}
        </div>
      ),
    },
    {
      key: 'actions',
      header: '',
      align: 'right' as const,
      render: (r) =>
        canEdit && (
          <div className="flex justify-end gap-1.5">
            <Button size="sm" onClick={() => setEditing(r)}>
              Edit
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => confirm(`Stop blocking ${r.label.toLowerCase()}?`) && remove.mutate(r)}
            >
              Remove
            </Button>
          </div>
        ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Call blocking"
        subtitle={
          switchable ? `Callers ${current?.name} does not want to hear from` : 'Callers you do not want to hear from'
        }
        actions={
          canEdit && (
            <Button variant="primary" onClick={() => setCreating(true)}>
              Block a caller
            </Button>
          )
        }
      />

      <Card>
        <CardHeader
          title="Blocked callers"
          subtitle="Checked before anything else, so a blocked caller never reaches a menu, a mailbox or the night greeting"
        />
        {isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable
            columns={columns}
            rows={rows}
            rowKey={(r) => r.id}
            paginate="call-blocks"
            empty="Nobody is blocked"
          />
        )}
      </Card>

      {rows.length > 0 && (
        <p className="mt-3 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
          Blocking is not the same as spam filtering. This list is exact — it catches who you name and nobody
          else. Emergency calls are never affected.
        </p>
      )}

      {(creating || editing) && (
        <BlockModal
          row={editing}
          params={params}
          isCustomer={isCustomer}
          invalidate={key}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      )}
    </>
  );
}

function BlockModal({
  row, params, isCustomer, invalidate, onClose,
}: {
  row: Block | null;
  params: any;
  isCustomer: boolean;
  invalidate: any[];
  onClose: () => void;
}) {
  const [form, setForm] = useState<any>(
    row ?? { kind: 'number', value: '', action: 'hangup', action_id: null, prompt: '', note: '' },
  );
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  const { data: boxes = [] } = useQuery({
    queryKey: ['vm-boxes', params],
    queryFn: () => api<any[]>(`/voicemail/boxes${qs(params)}`),
    enabled: form.action === 'voicemail',
  });

  const save = useAction({
    request: (body: any) =>
      row ? patch(`/call-blocks/${row.id}`, body) : post(`/call-blocks${qs(params)}`, body),
    invalidate: [invalidate],
    success: row ? 'Rule saved' : 'Caller blocked',
    onDone: onClose,
  });

  const kind = KINDS.find((k) => k.value === form.kind)!;

  return (
    <Modal
      open
      onClose={onClose}
      title={row ? 'Edit block rule' : 'Block a caller'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(form)}>
            {save.isPending ? 'Saving...' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />

        <Field label="Block" hint={kind.hint}>
          <Select value={form.kind} onChange={(e) => set({ kind: e.target.value, value: '' })}>
            {KINDS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </Select>
        </Field>

        {form.kind !== 'anonymous' && (
          <Field
            label={
              form.kind === 'area_code'
                ? 'Area code'
                : form.kind === 'prefix'
                  ? 'Starting with'
                  : form.kind === 'pattern'
                    ? 'Pattern'
                    : 'Number'
            }
            hint={
              form.kind === 'pattern'
                ? 'Asterisk pattern syntax: X any digit, N 2-9, Z 1-9, [1-3] a range, . one or more'
                : 'Typed however you like — brackets and dashes are ignored, and it matches whichever way the carrier presents the call'
            }
          >
            <Input
              value={form.value}
              onChange={(e) => set({ value: e.target.value })}
              placeholder={
                form.kind === 'area_code'
                  ? '303'
                  : form.kind === 'prefix'
                    ? '1900'
                    : form.kind === 'pattern'
                      ? '_1800NXXXXXX'
                      : '(303) 555-1212'
              }
            />
          </Field>
        )}

        <Field
          label="The caller gets"
          hint={
            form.action === 'hangup'
              ? 'Nothing. The call is dropped without answering, which is what a blocked call should look like from the outside — answering tells a dialler the number is live.'
              : form.action === 'busy'
                ? 'An engaged tone. A dialler often reads that as “try later” and does.'
                : form.action === 'voicemail'
                  ? 'A mailbox. For a rule you are not sure about — a wrongly blocked customer leaves a message instead of vanishing.'
                  : undefined
          }
        >
          <Select value={form.action} onChange={(e) => set({ action: e.target.value, action_id: null })}>
            <option value="hangup">Dropped without answering</option>
            <option value="busy">Engaged tone</option>
            <option value="message">A message, then hang up</option>
            <option value="voicemail">Voicemail</option>
          </Select>
        </Field>

        {form.action === 'voicemail' && (
          <Field label="Which mailbox">
            <Select
              value={form.action_id ?? ''}
              onChange={(e) => set({ action_id: e.target.value ? Number(e.target.value) : null })}
            >
              <option value="">Choose...</option>
              {boxes.map((b: any) => (
                <option key={b.id} value={b.id}>
                  {b.mailbox} — {b.name}
                </option>
              ))}
            </Select>
          </Field>
        )}

        {form.action === 'message' && (
          <Field label="Sound file" hint="Leave blank for the standard “not in service” message">
            <Input
              value={form.prompt}
              onChange={(e) => set({ prompt: e.target.value })}
              placeholder="custom/we-do-not-take-sales-calls"
            />
          </Field>
        )}

        <Field
          label="Why"
          hint="For whoever reads this list in two years. A rule nobody dares remove is one that keeps blocking a customer forever."
        >
          <Input
            value={form.note}
            onChange={(e) => set({ note: e.target.value })}
            placeholder="Kept calling about vehicle warranties"
          />
        </Field>

        {!isCustomer && (
          <p className="text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
            This applies to every number on the account. Emergency calls are never affected.
          </p>
        )}
      </div>
    </Modal>
  );
}
