import { useEffect, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { del, post, put, useAction } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { may } from '../lib/may';
import { useTenant } from '../lib/tenant';
import { phone as fmtPhone, dateTime } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, ErrorNote, Field, Input, LoadingBlock, Modal, Select, Toggle, type Tone,
} from './ui';
import { TollFreeModal } from './tollfree-form';

/**
 * Setting up business texting for an account: which numbers text and who
 * uses them, the business details the carriers' 10DLC registry needs, how
 * long conversations are kept, and who has opted out.
 *
 * The platform sees the same screen with its own controls added: turning
 * texting on, the daily limit, and the registration itself -- submitted to
 * Telnyx, or recorded by hand when it was done in the Telnyx portal.
 */

type State = 'not_started' | 'pending' | 'approved' | 'rejected';
type Brand = Record<string, string> & { status: State; reason: string; mode: string; provider_id: string; provider_status: string };
type Campaign = {
  id: number;
  name: string;
  status: State;
  reason: string;
  mode: string;
  provider_id: string;
  provider_status: string;
  use_case: string;
  description: string;
  message_flow: string;
  sample1: string;
  sample2: string;
  help_message: string;
  opt_out_message: string;
  embedded_link: number;
  embedded_phone: number;
  age_gated: number;
  direct_lending: number;
  gaps: string[];
  numbers: number;
};
type NumberRow = {
  id: number;
  e164: string;
  label: string;
  kind: 'local' | 'toll_free';
  texting: boolean;
  campaign_id: number | null;
  assignment: string;
  messaging_profile: { id: string; checked_at: string | null };
  tollfree: { status: State; reason: string; request_id: string; mode: string; checked_at: string | null; provider_status: string };
  people: number[];
  can_send: boolean;
  reason: string;
};
type Setup = {
  tenant_id: number;
  enabled: boolean;
  daily_limit: number;
  sent_today: number;
  retention_days: number;
  carrier: { simulated: boolean; describe: string };
  telnyx_ready: boolean;
  is_platform: boolean;
  brand: Brand;
  brand_gaps: string[];
  brand_awaiting_code: boolean;
  brand_locked: boolean;
  campaigns: Campaign[];
  numbers: NumberRow[];
  people: { id: number; name: string; email: string; role: string }[];
  opt_outs: number;
  choices: { entity_types: string[]; verticals: string[]; use_cases: string[]; states: State[] };
};

const STATE_WORDS: Record<State, [string, Tone]> = {
  not_started: ['Not started', 'neutral'],
  pending: ['Pending', 'warning'],
  approved: ['Approved', 'good'],
  rejected: ['Rejected', 'critical'],
};
export function StateBadge({ state }: { state: State }) {
  const [word, tone] = STATE_WORDS[state] ?? STATE_WORDS.not_started;
  return <Badge tone={tone}>{word}</Badge>;
}
/** A sub-path of a URL that may carry a query string. */
const at = (base: string, seg: string) => {
  const [path, query] = base.split('?');
  return `${path}/${seg}${query ? `?${query}` : ''}`;
};
const words = (s: string) => s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, ' ');

export function TextingSetup() {
  const { user } = useAuth();
  const { tenantId } = useTenant();
  const scoped = user?.is_staff && tenantId ? `tenantId=${tenantId}` : '';
  const q = (p: string) => `/texting${p}${scoped ? `${p.includes('?') ? '&' : '?'}${scoped}` : ''}`;
  const key = ['texting', 'setup', scoped];
  const { data, isLoading, error } = useQuery({
    queryKey: key,
    queryFn: () => api<Setup>(q('/setup')),
    enabled: !user?.is_staff || Boolean(tenantId),
  });

  // Staff outside any account have nothing to set up yet: say so plainly
  // rather than showing the server's refusal as an error.
  if (user?.is_staff && !tenantId) {
    return (
      <Card>
        <p className="px-5 py-4 text-sm text-slate-600 dark:text-neutral-300">
          Choose a customer account first to see and change its texting set-up.
        </p>
      </Card>
    );
  }
  if (isLoading) return <LoadingBlock label="Loading texting set-up" />;
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;
  const props = { data, q, keyOf: key };
  return (
    <div className="space-y-6">
      <Overview {...props} />
      <BrandCard {...props} />
      <Campaigns {...props} />
      <Numbers {...props} />
      <Keeping {...props} />
    </div>
  );
}

type Props = { data: Setup; q: (p: string) => string; keyOf: unknown[] };

function Overview({ data, q, keyOf }: Props) {
  const [limit, setLimit] = useState(String(data.daily_limit));
  useEffect(() => {
    setLimit(String(data.daily_limit));
  }, [data.daily_limit]);
  const save = useAction({
    request: (body: { enabled?: boolean; daily_limit?: number }) => put(q('/platform'), body),
    invalidate: [keyOf, ['texting']],
    success: 'Saved',
  });
  return (
    <Card>
      <CardHeader
        title="Texting on this account"
        subtitle="Two-way texting from the account’s numbers, through the platform’s carrier"
        action={<Badge tone={data.enabled ? 'good' : 'neutral'}>{data.enabled ? 'On' : 'Off'}</Badge>}
      />
      <div className="space-y-3 p-5 text-sm text-slate-700 dark:text-neutral-300">
        {data.carrier.simulated && (
          <p role="status" className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
            <strong>Simulated carrier:</strong> nothing is really sent. Texts are written to the server’s log.
          </p>
        )}
        {!data.enabled && !data.is_platform && (
          <p>Texting is off until your provider turns it on. You can fill in the business details below in the meantime.</p>
        )}
        <p>
          {data.sent_today} of {data.daily_limit} texts sent in the last 24 hours. The limit is set by your provider.
        </p>
        {data.is_platform && may('PUT /api/texting/platform') && (
          <div className="flex flex-wrap items-end gap-3 border-t border-slate-200 pt-3 dark:border-neutral-800">
            <span className="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-neutral-400">Platform</span>
            <Button needs="PUT /api/texting/platform" variant={data.enabled ? 'secondary' : 'primary'} size="sm" disabled={save.isPending} onClick={() => save.mutate({ enabled: !data.enabled })}>
              {data.enabled ? 'Turn texting off' : 'Turn texting on'}
            </Button>
            <Field label="Texts per 24 hours" className="w-40">
              <Input type="number" min={0} value={limit} onChange={(e) => setLimit(e.target.value)} />
            </Field>
            <Button needs="PUT /api/texting/platform" size="sm" disabled={save.isPending} onClick={() => save.mutate({ daily_limit: Number(limit) })}>
              Save limit
            </Button>
          </div>
        )}
        <ErrorNote error={save.error} />
      </div>
    </Card>
  );
}

/** The platform's three ways to move a registration along. */
function RegistrationActions({
  what, base, data, keyOf, row,
}: { what: string; base: string; data: Setup; keyOf: unknown[]; row: { status: State; provider_id: string; mode: string } }) {
  const [manual, setManual] = useState(false);
  const act = useAction({
    request: (action: string) => post(at(base, action)),
    invalidate: [keyOf],
    success: (_d, action) => (action === 'submit' ? `${what} submitted to Telnyx` : `${what} status checked`),
  });
  if (!data.is_platform || !may('POST /api/texting/platform/campaigns/:id/:action')) return null;
  const submitted = row.mode === 'telnyx' && row.provider_id;
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-slate-200 pt-3 dark:border-neutral-800">
      <span className="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-neutral-400">Platform</span>
      {!submitted && row.status !== 'approved' && (
        <Button needs="POST /api/texting/platform/campaigns/:id/:action" size="sm" variant="primary" disabled={!data.telnyx_ready || act.isPending} onClick={() => act.mutate('submit')}
          title={data.telnyx_ready ? undefined : 'No Telnyx API key on this platform: use “Record by hand”'}>
          Submit to Telnyx
        </Button>
      )}
      {submitted && (
        <Button needs="POST /api/texting/platform/campaigns/:id/:action" size="sm" disabled={!data.telnyx_ready || act.isPending} onClick={() => act.mutate('refresh')}>
          Check status now
        </Button>
      )}
      <Button needs="POST /api/texting/platform/campaigns/:id/:action" size="sm" variant="ghost" onClick={() => setManual(true)}>Record by hand</Button>
      <ErrorNote error={act.error} />
      {manual && <ManualModal what={what} url={at(base, 'manual')} keyOf={keyOf} row={row} onClose={() => setManual(false)} />}
    </div>
  );
}

function ManualModal({
  what, url, keyOf, row, onClose, idLabel = 'Telnyx id', states = ['not_started', 'pending', 'approved', 'rejected'],
}: { what: string; url: string; keyOf: unknown[]; row: { status: State; provider_id?: string }; onClose: () => void; idLabel?: string; states?: State[] }) {
  const [status, setStatus] = useState<State>(row.status);
  const [id, setId] = useState(row.provider_id ?? '');
  const [reason, setReason] = useState('');
  const save = useAction({
    request: () => post(url, { status, provider_id: id, request_id: id, reason }),
    invalidate: [keyOf],
    success: `${what} recorded`,
    onDone: onClose,
  });
  return (
    <Modal open onClose={onClose} title={`Record the ${what.toLowerCase()} by hand`}>
      <form className="space-y-3" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(undefined); }}>
        <p className="text-sm text-slate-600 dark:text-neutral-400">
          For a registration done in the Telnyx portal. Type what Telnyx shows.
        </p>
        <Field label={idLabel}><Input value={id} onChange={(e) => setId(e.target.value)} /></Field>
        <Field label="Status">
          <Select value={status} onChange={(e) => setStatus(e.target.value as State)}>
            {states.map((s) => <option key={s} value={s}>{STATE_WORDS[s][0]}</option>)}
          </Select>
        </Field>
        {status === 'rejected' && (
          <Field label="Why it was rejected"><Input value={reason} onChange={(e) => setReason(e.target.value)} required /></Field>
        )}
        <ErrorNote error={save.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={save.isPending}>Save</Button>
        </div>
      </form>
    </Modal>
  );
}

const BRAND_FIELDS: [string, string, string?][] = [
  ['display_name', 'Brand name (what customers know you as)'],
  ['company_name', 'Legal company name (as the IRS has it)'],
  ['ein', 'EIN', '12-3456789'],
  ['first_name', 'First name'],
  ['last_name', 'Last name'],
  ['mobile_phone', 'Mobile number for the one-time check'],
  ['stock_symbol', 'Stock symbol'],
  ['stock_exchange', 'Stock exchange'],
  ['website', 'Website', 'https://'],
  ['email', 'Contact email'],
  ['phone', 'Contact phone'],
  ['street', 'Street address'],
  ['city', 'City'],
  ['state', 'State (two letters)', 'OH'],
  ['postal_code', 'ZIP code'],
];

/** A sole proprietor has no EIN to check, so the registry texts them a code instead. */
function BrandCode({ data, q, keyOf }: Props) {
  const [code, setCode] = useState('');
  const send = useAction({ request: () => post(q('/brand/code')), invalidate: [keyOf], success: 'Code sent' });
  const confirm = useAction({
    request: () => post(q('/brand/code/confirm'), { code }),
    invalidate: [keyOf],
    success: 'The registry accepted the code',
    onDone: () => setCode(''),
  });
  return (
    <div className="space-y-3 rounded-lg border border-amber-300 bg-amber-50 p-4 dark:border-amber-700/60 dark:bg-amber-950/40">
      <p>
        One step is left: the registry texts a code to {data.brand.mobile_phone ? fmtPhone(data.brand.mobile_phone) : 'the mobile number below'},
        and it has to be typed in here. No campaign can be registered until then.
        {data.brand.code_sent_at ? ` Last sent ${dateTime(data.brand.code_sent_at)}.` : ''}
      </p>
      <form className="flex flex-wrap items-end gap-2" onSubmit={(e: FormEvent) => { e.preventDefault(); confirm.mutate(undefined); }}>
        <Button needs="POST /api/texting/brand/code" type="button" size="sm" disabled={!data.telnyx_ready || send.isPending} onClick={() => send.mutate(undefined)}>
          {data.brand.code_sent_at ? 'Send another code' : 'Send the code'}
        </Button>
        <Field needs="POST /api/texting/brand/code/confirm" label="Code from the text">
          <Input value={code} inputMode="numeric" autoComplete="one-time-code" onChange={(e) => setCode(e.target.value)} />
        </Field>
        <Button needs="POST /api/texting/brand/code/confirm" type="submit" size="sm" variant="primary" disabled={!code.trim() || confirm.isPending}>Confirm</Button>
      </form>
      <ErrorNote error={send.error ?? confirm.error} />
    </div>
  );
}

function BrandCard({ data, q, keyOf }: Props) {
  const [form, setForm] = useState<Record<string, string>>({});
  useEffect(() => {
    setForm({ ...data.brand });
  }, [data.brand]);
  // Read by Support and Read-only, whose form has no button to save it.
  const mayEdit = may('PUT /api/texting/brand');
  const locked = data.brand_locked || !mayEdit;
  const save = useAction({
    request: () => {
      const body: Record<string, string> = {};
      for (const k of ['entity_type', 'vertical', ...BRAND_FIELDS.map((f) => f[0])]) body[k] = form[k] ?? '';
      return put(q('/brand'), body);
    },
    invalidate: [keyOf],
    success: 'Business details saved',
  });
  const type = form.entity_type || 'PRIVATE_PROFIT';
  const shown = BRAND_FIELDS.filter(([k]) => {
    if (type === 'SOLE_PROPRIETOR') return !['company_name', 'ein', 'stock_symbol', 'stock_exchange'].includes(k);
    if (['first_name', 'last_name', 'mobile_phone'].includes(k)) return false;
    if (['stock_symbol', 'stock_exchange'].includes(k)) return type === 'PUBLIC_PROFIT';
    return true;
  });
  return (
    <Card>
      <CardHeader
        title="Business registration (10DLC brand)"
        subtitle="US carriers deliver business texts from local numbers only for a registered business"
        action={<StateBadge state={data.brand.status} />}
      />
      <div className="space-y-4 p-5 text-sm">
        {data.brand.status === 'rejected' && data.brand.reason && (
          <p role="alert" className="text-red-700 dark:text-red-300">Rejected: {data.brand.reason}. Correct the details and it can be submitted again.</p>
        )}
        {data.brand.provider_status && (
          <p className="text-xs text-slate-500 dark:text-neutral-400">Telnyx says: {data.brand.provider_status}{data.brand.provider_id ? ` (id ${data.brand.provider_id})` : ''}</p>
        )}
        {data.brand_awaiting_code && <BrandCode data={data} q={q} keyOf={keyOf} />}
        {data.brand_locked && <p className="text-slate-600 dark:text-neutral-400">These details are with the registry, so they cannot be changed here.</p>}
        <form className="grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); save.mutate(undefined); }}>
          <Field label="Kind of organisation">
            <Select value={type} disabled={locked} onChange={(e) => setForm({ ...form, entity_type: e.target.value })}>
              {data.choices.entity_types.map((t) => <option key={t} value={t}>{words(t)}</option>)}
            </Select>
          </Field>
          <Field label="Industry">
            <Select value={form.vertical ?? ''} disabled={locked} onChange={(e) => setForm({ ...form, vertical: e.target.value })}>
              <option value="">Choose…</option>
              {data.choices.verticals.map((t) => <option key={t} value={t}>{words(t)}</option>)}
            </Select>
          </Field>
          {shown.map(([k, label, placeholder]) => (
            <Field key={k} label={label}>
              <Input value={form[k] ?? ''} placeholder={placeholder} disabled={locked} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
            </Field>
          ))}
          {!data.brand_locked && (
            <div className="sm:col-span-2 flex items-center gap-3">
              <Button needs="PUT /api/texting/brand" type="submit" variant="primary" size="sm" disabled={save.isPending}>Save details</Button>
              {data.brand_gaps.length > 0 && (
                <span className="text-xs text-slate-500 dark:text-neutral-400">Still needed: {data.brand_gaps.join(', ')}.</span>
              )}
            </div>
          )}
          <div className="sm:col-span-2"><ErrorNote error={save.error} /></div>
        </form>
        <RegistrationActions what="Brand" base={q('/platform/brand')} data={data} keyOf={keyOf} row={data.brand} />
      </div>
    </Card>
  );
}

function Campaigns({ data, q, keyOf }: Props) {
  const [editing, setEditing] = useState<Campaign | 'new' | null>(null);
  const remove = useAction({ request: (id: number) => del(q(`/campaigns/${id}`)), invalidate: [keyOf], success: 'Campaign deleted' });
  return (
    <Card>
      <CardHeader
        title="What you text about (10DLC campaigns)"
        subtitle="Each local number sends under one approved campaign"
        action={<Button needs="POST /api/texting/campaigns" size="sm" onClick={() => setEditing('new')}>Add a campaign</Button>}
      />
      {!data.campaigns.length ? (
        <p className="p-5 text-sm text-slate-500 dark:text-neutral-400">No campaigns yet.</p>
      ) : (
        <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
          {data.campaigns.map((c) => (
            <li key={c.id} className="space-y-2 px-5 py-4 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-slate-900 dark:text-neutral-100">{c.name}</span>
                <Badge>{words(c.use_case)}</Badge>
                <StateBadge state={c.status} />
                <span className="text-xs text-slate-500 dark:text-neutral-400">{c.numbers} number{c.numbers === 1 ? '' : 's'}</span>
                <span className="ml-auto flex gap-2">
                  <Button needs="PUT /api/texting/campaigns/:id" size="sm" variant="ghost" onClick={() => setEditing(c)}>
                    {c.status === 'pending' || c.status === 'approved' ? 'View' : 'Edit'}
                  </Button>
                  {(c.status === 'not_started' || c.status === 'rejected') && (
                    <Button needs="DELETE /api/texting/campaigns/:id" size="sm" variant="ghost" onClick={() => remove.mutate(c.id)}>Delete</Button>
                  )}
                </span>
              </div>
              {c.status === 'rejected' && c.reason && <p className="text-red-700 dark:text-red-300">Rejected: {c.reason}</p>}
              {c.provider_status && <p className="text-xs text-slate-500 dark:text-neutral-400">Telnyx says: {c.provider_status}</p>}
              {c.gaps.length > 0 && c.status === 'not_started' && (
                <p className="text-xs text-slate-500 dark:text-neutral-400">Still needed: {c.gaps.join(', ')}.</p>
              )}
              <RegistrationActions what="Campaign" base={q(`/platform/campaigns/${c.id}`)} data={data} keyOf={keyOf} row={c} />
            </li>
          ))}
        </ul>
      )}
      <div className="px-5 pb-4"><ErrorNote error={remove.error} /></div>
      {editing && <CampaignModal data={data} q={q} keyOf={keyOf} campaign={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </Card>
  );
}

const CAMPAIGN_TEXT: [keyof Campaign, string, string][] = [
  ['description', 'What you send, and why', 'Order updates and appointment reminders for our customers'],
  ['message_flow', 'How people agree to receive texts', 'Customers tick a box at checkout that says…'],
  ['sample1', 'A sample text', 'Acme: your order #123 is ready to collect. Reply STOP to opt out.'],
  ['sample2', 'Another sample text', 'Acme: your appointment is tomorrow at 10am.'],
  ['help_message', 'Reply to HELP', 'Acme: call 216-555-0199 for help. Reply STOP to opt out.'],
  ['opt_out_message', 'Reply to STOP', 'Acme: you will receive no more texts. Reply START to resume.'],
];

function CampaignModal({ data, q, keyOf, campaign, onClose }: Props & { campaign: Campaign | null; onClose: () => void }) {
  const locked = Boolean(campaign && (campaign.status === 'pending' || campaign.status === 'approved'));
  const [form, setForm] = useState<Record<string, string | boolean>>(() => ({
    name: campaign?.name ?? '',
    use_case: campaign?.use_case ?? 'CUSTOMER_CARE',
    ...Object.fromEntries(CAMPAIGN_TEXT.map(([k]) => [k, String(campaign?.[k] ?? '')])),
    embedded_link: Boolean(campaign?.embedded_link),
    embedded_phone: Boolean(campaign?.embedded_phone),
    age_gated: Boolean(campaign?.age_gated),
    direct_lending: Boolean(campaign?.direct_lending),
  }));
  const save = useAction({
    request: () => (campaign ? put(q(`/campaigns/${campaign.id}`), locked ? { name: form.name } : form) : post(q('/campaigns'), form)),
    invalidate: [keyOf],
    success: 'Campaign saved',
    onDone: onClose,
  });
  return (
    <Modal open onClose={onClose} title={campaign ? campaign.name : 'A new campaign'}>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(undefined); }}>
        <Field label="Name (for you)"><Input value={String(form.name)} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
        <Field label="Use case">
          <Select value={String(form.use_case)} disabled={locked} onChange={(e) => setForm({ ...form, use_case: e.target.value })}>
            {data.choices.use_cases.map((u) => <option key={u} value={u}>{words(u)}</option>)}
          </Select>
        </Field>
        {CAMPAIGN_TEXT.map(([k, label, placeholder]) => (
          <Field key={k} label={label}>
            <textarea
              rows={2}
              value={String(form[k] ?? '')}
              placeholder={placeholder}
              disabled={locked}
              onChange={(e) => setForm({ ...form, [k]: e.target.value })}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 disabled:bg-slate-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:disabled:bg-neutral-900"
            />
          </Field>
        ))}
        <div className="grid gap-2 sm:grid-cols-2">
          {([['embedded_link', 'Texts contain links'], ['embedded_phone', 'Texts contain phone numbers'], ['age_gated', 'Age-restricted content'], ['direct_lending', 'Loans or lending']] as const).map(([k, label]) => (
            <Toggle key={k} checked={Boolean(form[k])} disabled={locked} label={label} onChange={(v) => setForm({ ...form, [k]: v })} />
          ))}
        </div>
        <ErrorNote error={save.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>Close</Button>
          <Button type="submit" variant="primary" disabled={save.isPending}>Save</Button>
        </div>
      </form>
    </Modal>
  );
}

function Numbers({ data, q, keyOf }: Props) {
  const [people, setPeople] = useState<NumberRow | null>(null);
  const [tollFree, setTollFree] = useState<NumberRow | null>(null);
  const [profile, setProfile] = useState<NumberRow | null>(null);
  const [form, setForm] = useState<number | null>(null);
  const change = useAction({
    request: ({ id, body }: { id: number; body: Record<string, unknown> }) => put(q(`/numbers/${id}`), body),
    invalidate: [keyOf, ['texting']],
    success: 'Saved',
  });
  const platform = useAction({
    request: ({ id, action }: { id: number; action: string }) => post(q(`/platform/numbers/${id}/${action}`)),
    invalidate: [keyOf],
    success: 'Done',
  });
  return (
    <Card>
      <CardHeader title="Numbers" subtitle="Turn texting on for a number, choose its campaign, and who besides administrators may use it" />
      <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
        {data.numbers.map((n) => {
          const campaign = data.campaigns.find((c) => c.id === n.campaign_id);
          return (
            <li key={n.id} className="space-y-2 px-5 py-4 text-sm">
              <div className="flex flex-wrap items-center gap-3">
                <span className="font-medium text-slate-900 dark:text-neutral-100">{fmtPhone(n.e164)}</span>
                {n.label && <span className="text-slate-500 dark:text-neutral-400">{n.label}</span>}
                <Badge>{n.kind === 'toll_free' ? 'Toll-free' : 'Local'}</Badge>
                <Toggle needs="PUT /api/texting/numbers/:id"
                  checked={n.texting}
                  label={n.texting ? 'Texting on' : 'Texting off'}
                  disabled={change.isPending || !data.enabled}
                  onChange={(v) => change.mutate({ id: n.id, body: { texting: v } })}
                />
                {n.texting && (
                  n.can_send ? <Badge tone="good">Can send</Badge> : <Badge tone="critical">Cannot send yet</Badge>
                )}
              </div>
              {n.kind === 'toll_free' && (
                // Shown whether or not texting is on for the number yet: it
                // takes a week or two, and is worth starting before.
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    Toll-free verification: <StateBadge state={n.tollfree.status} />
                    {n.tollfree.provider_status && <span className="text-xs text-slate-500 dark:text-neutral-400">Telnyx says: {n.tollfree.provider_status}</span>}
                    <Button needs="GET /api/texting/numbers/:id/tollfree-form" size="sm" onClick={() => setForm(n.id)}>
                      {n.tollfree.status === 'approved' || (n.tollfree.status === 'pending' && !n.tollfree.reason) ? 'View the form' : n.tollfree.status === 'not_started' ? 'Fill in the form' : 'Correct the form'}
                    </Button>
                  </div>
                  {n.tollfree.reason && (
                    <p className={n.tollfree.status === 'rejected' ? 'text-red-700 dark:text-red-300' : 'text-amber-800 dark:text-amber-300'}>
                      {n.tollfree.status === 'rejected' ? 'Rejected' : 'Sent back with a question'}: {n.tollfree.reason}
                    </p>
                  )}
                </div>
              )}
              {n.texting && (
                <div className="flex flex-wrap items-center gap-3">
                  {n.kind === 'local' ? (
                    <Field label="Campaign" className="w-64">
                      <Select
                        value={n.campaign_id ?? ''}
                        disabled={!may('PUT /api/texting/numbers/:id#campaign_id')}
                        onChange={(e) => change.mutate({ id: n.id, body: { campaign_id: e.target.value ? Number(e.target.value) : null } })}
                      >
                        <option value="">None</option>
                        {data.campaigns.map((c) => <option key={c.id} value={c.id}>{c.name} ({STATE_WORDS[c.status][0].toLowerCase()})</option>)}
                      </Select>
                    </Field>
                  ) : null}
                  <Button needs="PUT /api/texting/numbers/:id#people" size="sm" variant="ghost" onClick={() => setPeople(n)}>
                    People ({n.people.length})
                  </Button>
                  {n.kind === 'local' && n.assignment && <span className="text-xs text-slate-500 dark:text-neutral-400">At the carrier: {n.assignment}</span>}
                </div>
              )}
              {n.texting && !n.can_send && !(n.kind === 'toll_free' && n.tollfree.status === 'rejected') && <p className="text-red-700 dark:text-red-300">{n.reason}</p>}
              {n.texting && n.messaging_profile.checked_at && !n.messaging_profile.id && (
                <p className="text-red-700 dark:text-red-300">
                  On no messaging profile at the carrier, so nothing sent from it goes out.
                  {!data.is_platform ? ' Your provider has to choose one.' : may('POST /api/texting/platform/numbers/:id/:action') ? ' Choose one below.' : ' A full administrator has to choose one.'}
                </p>
              )}
              {(n.texting || n.kind === 'toll_free') && data.is_platform && may('POST /api/texting/platform/numbers/:id/:action') && (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-neutral-400">Platform</span>
                  <Button needs="POST /api/texting/platform/numbers/:id/:action" size="sm" variant="ghost" disabled={!data.telnyx_ready} onClick={() => setProfile(n)}>Messaging profile</Button>
                  {n.kind === 'local' && campaign?.mode === 'telnyx' && campaign.provider_id && (
                    <>
                      <Button needs="POST /api/texting/platform/numbers/:id/:action" size="sm" disabled={!data.telnyx_ready} onClick={() => platform.mutate({ id: n.id, action: 'assign' })}>Attach to campaign at Telnyx</Button>
                      <Button needs="POST /api/texting/platform/numbers/:id/:action" size="sm" variant="ghost" disabled={!data.telnyx_ready} onClick={() => platform.mutate({ id: n.id, action: 'assignment' })}>Check</Button>
                    </>
                  )}
                  {n.kind === 'toll_free' && (
                    <>
                      <Button needs="POST /api/texting/platform/numbers/:id/:action" size="sm" variant="ghost" onClick={() => setTollFree(n)}>Record verification</Button>
                      {n.tollfree.request_id && (
                        <Button needs="POST /api/texting/platform/numbers/:id/:action" size="sm" variant="ghost" disabled={!data.telnyx_ready} onClick={() => platform.mutate({ id: n.id, action: 'tollfree-refresh' })}>Check at Telnyx</Button>
                      )}
                    </>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <div className="px-5 pb-4"><ErrorNote error={change.error ?? platform.error} /></div>
      {people && <PeopleModal data={data} q={q} keyOf={keyOf} number={people} onClose={() => setPeople(null)} />}
      {profile && <ProfileModal q={q} keyOf={keyOf} number={profile} onClose={() => setProfile(null)} />}
      {form !== null && (
        <TollFreeModal didId={form} platform={data.is_platform} telnyxReady={data.telnyx_ready} q={q} keyOf={keyOf} onClose={() => setForm(null)} />
      )}
      {tollFree && (
        <ManualModal
          what="Toll-free verification"
          idLabel="Verification request id"
          url={q(`/platform/numbers/${tollFree.id}/tollfree`)}
          keyOf={keyOf}
          row={{ status: tollFree.tollfree.status, provider_id: tollFree.tollfree.request_id }}
          onClose={() => setTollFree(null)}
        />
      )}
    </Card>
  );
}

/** Which of the platform's messaging profiles a number is on at Telnyx. A number on none cannot send. */
function ProfileModal({ q, keyOf, number, onClose }: Pick<Props, 'q' | 'keyOf'> & { number: NumberRow; onClose: () => void }) {
  const [chosen, setChosen] = useState('');
  const profiles = useQuery({
    queryKey: ['texting', 'messaging-profiles'],
    queryFn: () => api<{ id: string; name: string; enabled: boolean; usual: boolean }[]>(q('/platform/messaging-profiles')),
  });
  const now = useQuery({
    queryKey: ['texting', 'messaging-profile', number.id],
    queryFn: () => api<{ numbers: NumberRow[] }>(q(`/platform/numbers/${number.id}/profile-refresh`), { method: 'POST' }),
    staleTime: 0,
  });
  const current = now.data?.numbers.find((n) => n.id === number.id)?.messaging_profile.id;
  const list = profiles.data ?? [];
  const name = (id: string) => list.find((p) => p.id === id)?.name ?? id;
  const value = chosen || current || list.find((p) => p.usual)?.id || '';
  const save = useAction({
    request: () => post(q(`/platform/numbers/${number.id}/profile`), { profile_id: value }),
    invalidate: [keyOf, ['texting', 'messaging-profile', number.id]],
    success: 'Messaging profile set',
    onDone: onClose,
  });
  return (
    <Modal open onClose={onClose} title={`Messaging profile for ${fmtPhone(number.e164)}`}>
      <form className="space-y-3 text-sm" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(undefined); }}>
        <p className="text-slate-600 dark:text-neutral-400">
          {now.isLoading && 'Asking Telnyx...'}
          {current === '' && 'Telnyx has this number on no messaging profile, so it cannot send texts.'}
          {current && `Telnyx has this number on "${name(current)}".`}
        </p>
        <Field label="Messaging profile" hint="Replies and STOP reach the portal only if the profile's webhook is this portal's.">
          <Select value={value} onChange={(e) => setChosen(e.target.value)}>
            <option value="">Choose…</option>
            {list.map((p) => <option key={p.id} value={p.id} disabled={!p.enabled}>{p.name}{p.enabled ? '' : ' (turned off at Telnyx)'}</option>)}
          </Select>
        </Field>
        <ErrorNote error={save.error ?? profiles.error ?? now.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={!value || value === current || save.isPending}>Save</Button>
        </div>
      </form>
    </Modal>
  );
}

function PeopleModal({ data, q, keyOf, number, onClose }: Props & { number: NumberRow; onClose: () => void }) {
  const [chosen, setChosen] = useState<Set<number>>(new Set(number.people));
  const save = useAction({
    request: () => put(q(`/numbers/${number.id}`), { people: [...chosen] }),
    invalidate: [keyOf],
    success: 'Saved',
    onDone: onClose,
  });
  return (
    <Modal open onClose={onClose} title={`Who may text from ${fmtPhone(number.e164)}`}>
      <div className="space-y-3 text-sm">
        <p className="text-slate-600 dark:text-neutral-400">
          Account administrators always can, and so can the person whose line this number rings.
        </p>
        <ul className="max-h-72 space-y-1 overflow-y-auto">
          {data.people.filter((p) => p.role !== 'customer_admin').map((p) => (
            <li key={p.id}>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={chosen.has(p.id)}
                  onChange={(e) => {
                    const next = new Set(chosen);
                    if (e.target.checked) next.add(p.id);
                    else next.delete(p.id);
                    setChosen(next);
                  }}
                />
                {p.name} <span className="text-slate-500 dark:text-neutral-400">{p.email}</span>
              </label>
            </li>
          ))}
        </ul>
        <ErrorNote error={save.error} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>Save</Button>
        </div>
      </div>
    </Modal>
  );
}

function Keeping({ data, q, keyOf }: Props) {
  const [days, setDays] = useState(String(data.retention_days));
  const [number, setNumber] = useState('');
  const [show, setShow] = useState(false);
  const optOuts = useQuery({
    queryKey: [...keyOf, 'opt-outs'],
    queryFn: () => api<{ number: string; keyword: string; source: string; opted_out_at: string }[]>(q('/opt-outs')),
    enabled: show,
  });
  const save = useAction({ request: () => put(q('/setup'), { retention_days: Number(days) }), invalidate: [keyOf], success: 'Saved' });
  const add = useAction({
    request: () => post(q('/opt-outs'), { number }),
    invalidate: [keyOf],
    success: 'Added to the opt-out list',
    onDone: () => {
      setNumber('');
      void optOuts.refetch();
    },
  });
  const undo = useAction({
    request: (n: string) => post(q('/platform/opt-outs/undo'), { number: n }),
    invalidate: [keyOf],
    success: 'Taken off the opt-out list',
    onDone: () => void optOuts.refetch(),
  });
  const SOURCE: Record<string, string> = { text: 'texted STOP', carrier: 'blocked by the carrier', admin: 'added by an administrator' };
  return (
    <Card>
      <CardHeader title="Keeping and opting out" />
      <div className="grid gap-6 p-5 text-sm md:grid-cols-2">
        <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); save.mutate(undefined); }}>
          <Field label="Keep conversations for (days)" hint="30 to 3650. Older texts and their pictures are deleted.">
            <Input type="number" min={30} max={3650} value={days} disabled={!may('PUT /api/texting/setup')} onChange={(e) => setDays(e.target.value)} />
          </Field>
          <Button needs="PUT /api/texting/setup" type="submit" size="sm" disabled={save.isPending}>Save</Button>
          <ErrorNote error={save.error} />
        </form>
        <div className="space-y-2">
          <p>
            {data.opt_outs} {data.opt_outs === 1 ? 'person has' : 'people have'} opted out. Somebody who texts STOP is not
            texted again until they text START.
          </p>
          <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); add.mutate(undefined); }}>
            <Field needs="POST /api/texting/opt-outs" label="Somebody who asked another way" className="flex-1">
              <Input value={number} onChange={(e) => setNumber(e.target.value)} placeholder="(415) 555-0123" />
            </Field>
            <Button needs="POST /api/texting/opt-outs" type="submit" size="sm" disabled={!number.trim() || add.isPending}>Add</Button>
          </form>
          <ErrorNote error={add.error} />
          <Button needs="GET /api/texting/opt-outs" size="sm" variant="ghost" onClick={() => setShow(!show)}>{show ? 'Hide the list' : 'Show the list'}</Button>
          {show && (
            <ul className="max-h-60 space-y-1 overflow-y-auto">
              {(optOuts.data ?? []).map((o) => (
                <li key={o.number}>
                  {fmtPhone(o.number)} <span className="text-slate-500 dark:text-neutral-400">· {SOURCE[o.source] ?? o.source} · {dateTime(o.opted_out_at)}</span>
                  {data.is_platform && o.source === 'carrier' && (
                    <Button needs="POST /api/texting/platform/opt-outs/undo"
                      size="sm"
                      variant="ghost"
                      disabled={!data.telnyx_ready || undo.isPending}
                      title="Asks Telnyx first, and does nothing if it holds a STOP from this person"
                      onClick={() => undo.mutate(o.number)}
                    >
                      Recorded by mistake
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
          <ErrorNote error={undo.error} />
        </div>
      </div>
    </Card>
  );
}
