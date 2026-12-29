import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { onlyWhatMay } from '../lib/may';
import { useAuth } from '../lib/auth';
import { useTenant, useTenantParam } from '../lib/tenant';
import { del, patch, post, put, useAction } from '../lib/hooks';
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
  { value: 'area_code', label: 'An area code', hint: 'Every caller from one area code' },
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

  // Not until an account is chosen. The page already refuses to render
  // without one; firing the query anyway just puts a 400 in everybody's
  // console and a red line in the server log for a screen nobody is looking
  // at yet.
  const scoped = !switchable || !!current;
  const key = ['call-blocks', params];
  const { data: rows = [], isLoading } = useQuery({
    queryKey: key,
    queryFn: () => api<Block[]>(`/call-blocks${qs(params)}`),
    enabled: scoped,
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

      <SpamFilter params={params} canEdit={canEdit} />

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
            {save.isPending ? 'Saving…' : 'Save'}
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
                ? 'Pattern syntax: X any digit, N 2-9, Z 1-9, [1-3] a range, . one or more'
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
              <option value="">Choose…</option>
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

const LEVELS = [
  {
    id: 'fraud',
    title: 'Failed verification',
    blurb:
      'Somebody signed this call and the signature did not check out. Often a false number, but a genuine caller whose phone company has a certificate fault lands here too, and is refused if you choose that.',
  },
  {
    id: 'spam',
    title: 'Known nuisance',
    blurb: 'On the shared list, on yours, or the carrier said so.',
  },
  {
    id: 'possible',
    title: 'Nobody vouched for it',
    blurb:
      'Nothing is provably wrong and nothing vouches for it either — no attestation, or the weakest one, which says only that the call entered the network somewhere. Plenty of legitimate calls land here.',
  },
] as const;

/**
 * The spam filter.
 *
 * On the same page as blocking because they are the same job seen from two
 * ends — who you named, and who the network thinks you would not want — but in
 * their own card, because the answers are of a completely different kind. A
 * block list is exact and yours. This is a judgement, mostly somebody else's,
 * and it will be wrong sometimes.
 *
 * Which is why the label is not one of the choices. Every call at every level
 * is labelled on the handset and in the history; what the account picks is
 * whether it rings, takes a message, or is refused. A filter that silently
 * drops calls is one nobody trusts, and a business that loses a real customer
 * to it switches the whole thing off — so the honest default at the softest
 * level is "ring anyway, labelled".
 */
export function SpamFilter({ params, canEdit }: { params: any; canEdit: boolean }) {
  const key = ['spam', params];
  const { data, isLoading } = useQuery({
    queryKey: key,
    queryFn: () => api<any>(`/spam${qs(params)}`),
  });


  const [form, setForm] = useState<any>(null);
  const [marking, setMarking] = useState(false);

  const { data: boxes = [] } = useQuery({
    queryKey: ['vm-boxes', params],
    queryFn: () => api<any[]>(`/voicemail/boxes${qs(params)}`),
  });

  const save = useAction({
    request: (body: any) => put(`/spam/settings${qs(params)}`, body),
    invalidate: [key],
    success: 'Spam filter saved',
  });

  const unmark = useAction({
    request: (n: any) => del(`/spam/numbers/${n.id}`),
    invalidate: [key],
    success: 'Removed',
  });

  if (isLoading || !data) return null;

  const s = form ?? data.settings;
  const set = (p: any) => setForm({ ...s, ...p });

  return (
    <>
      <Card className="mt-4">
        <CardHeader
          title="Spam filter"
          subtitle="What the network thinks of a caller, and what you want done about it"
          action={
            canEdit && (
              <Button size="sm" onClick={() => setMarking(true)}>
                Mark a number
              </Button>
            )
          }
        />
        <div className="space-y-4 p-5">
          <ErrorNote error={save.error} />

          <label className="flex cursor-pointer items-start gap-2.5">
            <input
              type="checkbox"
              checked={!!s.enabled}
              disabled={!canEdit}
              onChange={(e) => set({ enabled: e.target.checked })}
              className="mt-0.5 h-4 w-4 rounded border-slate-300 text-brand-600"
            />
            <span>
              <span className="text-sm font-medium text-slate-900 dark:text-neutral-100">
                Check inbound calls for spam
              </span>
              <span className="mt-0.5 block text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
                Off, nothing is checked and no call is labelled. Emergency calls are never affected.
              </span>
            </span>
          </label>

          {!!data.settings.enabled && !data.settings.verification_acts && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
              Caller verification — “Failed verification” and “Nobody vouched for it” below — did not work
              before December 2026. It does now, but until these settings are saved again it refuses nobody and
              sends nobody to voicemail: a call that fails it rings, labelled. Saving puts every choice below
              into effect, so check them first.
            </p>
          )}

          {!!s.enabled && (
            <div className="space-y-4">
              {LEVELS.map((lv) => (
                <div
                  key={lv.id}
                  className="rounded-lg border border-slate-200 px-4 py-3 dark:border-neutral-800"
                >
                  <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">{lv.title}</p>
                  <p className="mt-0.5 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
                    {lv.blurb}
                  </p>
                  <div className="mt-2.5 grid gap-3 sm:grid-cols-3">
                    <Field label="The call">
                      <Select
                        value={s[`${lv.id}_action`]}
                        disabled={!canEdit}
                        onChange={(e) =>
                          set({ [`${lv.id}_action`]: e.target.value, [`${lv.id}_action_id`]: null })
                        }
                      >
                        <option value="ring">Rings anyway</option>
                        <option value="voicemail">Goes to voicemail</option>
                        <option value="reject">Is refused</option>
                      </Select>
                    </Field>
                    {s[`${lv.id}_action`] === 'voicemail' && (
                      <Field label="Mailbox">
                        <Select
                          value={s[`${lv.id}_action_id`] ?? ''}
                          disabled={!canEdit}
                          onChange={(e) =>
                            set({ [`${lv.id}_action_id`]: e.target.value ? Number(e.target.value) : null })
                          }
                        >
                          <option value="">Choose…</option>
                          {boxes.map((b: any) => (
                            <option key={b.id} value={b.id}>
                              {b.mailbox} — {b.name}
                            </option>
                          ))}
                        </Select>
                      </Field>
                    )}
                    <Field
                      label="Shown on the phone as"
                      hint="Kept short — a handset shows about 16 characters"
                    >
                      <Input
                        value={s[`${lv.id}_label`]}
                        disabled={!canEdit}
                        maxLength={12}
                        onChange={(e) => set({ [`${lv.id}_label`]: e.target.value })}
                      />
                    </Field>
                  </div>
                </div>
              ))}

              <p className="text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
                Every call at every level is labelled on the handset and in your call history, whatever you
                choose above. That is not optional: a filter that silently drops calls is one nobody trusts.
              </p>
            </div>
          )}

          {canEdit && (
            <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(s)}>
              {save.isPending ? 'Saving…' : 'Save spam settings'}
            </Button>
          )}
        </div>
      </Card>

      {data.numbers.length > 0 && (
        <Card className="mt-4">
          <CardHeader
            title="Numbers you have marked"
            subtitle="Yours beats the shared list, in both directions — including marking something clean that everybody else treats as spam"
          />
          <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
            {data.numbers.map((n: any) => (
              <li key={n.id} className="flex items-center justify-between gap-3 px-5 py-2.5 text-sm">
                <div className="min-w-0">
                  <span className="tnum font-medium text-slate-900 dark:text-neutral-100">{n.e164}</span>
                  <Badge
                    tone={n.level === 'clean' ? 'good' : n.level === 'fraud' ? 'critical' : 'warning'}
                    className="ml-2"
                  >
                    {n.level}
                  </Badge>
                  {n.reason && (
                    <span className="ml-2 text-xs text-slate-500 dark:text-neutral-400">{n.reason}</span>
                  )}
                </div>
                {canEdit && (
                  <Button needs="DELETE /api/spam/numbers/:id" size="sm" variant="ghost" onClick={() => unmark.mutate(n)}>
                    Remove
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {marking && <MarkNumberModal params={params} invalidate={key} onClose={() => setMarking(false)} />}
    </>
  );
}

function MarkNumberModal({
  params, invalidate, onClose,
}: { params: any; invalidate: any[]; onClose: () => void }) {
  const { isSuper } = useAuth();
  const [form, setForm] = useState<any>({ e164: '', level: 'spam', reason: '', platform: false });
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  const save = useAction({
    request: (body: any) => post(`/spam/numbers${qs(params)}`, onlyWhatMay('POST /api/spam/numbers', body)),
    invalidate: [invalidate],
    success: 'Marked',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title="Mark a number"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(form)}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <Field label="Number">
          <Input value={form.e164} onChange={(e) => set({ e164: e.target.value })} placeholder="+13035551212" />
        </Field>
        <Field
          label="Treat it as"
          hint={
            form.level === 'clean'
              ? 'For a number the shared list calls spam that is a supplier of yours. Your opinion wins.'
              : undefined
          }
        >
          <Select value={form.level} onChange={(e) => set({ level: e.target.value })}>
            <option value="spam">Spam</option>
            <option value="fraud">Fraud</option>
            <option value="clean">Not spam — never filter this one</option>
          </Select>
        </Field>
        <Field label="Why" hint="For whoever reads this list later">
          <Input value={form.reason} onChange={(e) => set({ reason: e.target.value })} />
        </Field>
        {isSuper && (
          <label className="flex cursor-pointer items-start gap-2.5">
            <input
              type="checkbox"
              checked={!!form.platform}
              onChange={(e) => set({ platform: e.target.checked })}
              className="mt-0.5 h-4 w-4 rounded border-slate-300 text-brand-600"
            />
            <span>
              <span className="text-sm text-slate-900 dark:text-neutral-100">Add to the shared list</span>
              <span className="mt-0.5 block text-xs text-slate-500 dark:text-neutral-400">
                Every account on the platform, including other resellers' customers. Any of them can still
                mark it clean for themselves.
              </span>
            </span>
          </label>
        )}
      </div>
    </Modal>
  );
}
