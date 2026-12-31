import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { del, post, put, useAction } from '../lib/hooks';
import { may } from '../lib/may';
import { money, relative } from '../lib/format';
import { Badge, Button, Card, CardHeader, ErrorNote, Field, Input, Modal, Select, StatusDot, Toggle } from '../components/ui';

/**
 * The account's staff directory: Microsoft Entra ID or Okta adding people to
 * the account and switching them off by itself (server/src/routes/
 * staff-directory.js, docs/staff-directory.md).
 *
 * Off until an administrator switches it on. What it may cost is asked here,
 * with the most it can come to, and nothing it does makes anybody an
 * administrator. A reseller or the platform sees the same page and may only
 * switch it off.
 */

type Token = { id: number; name: string; prefix: string; last_used_at: string | null; revoked_at: string | null; created_by?: string; created_at: string };
type Plan = { id: number; name: string; monthly_price_cents: number };
type Directory = {
  available: boolean;
  base_url_set: boolean;
  scim_url: string;
  set_up: boolean;
  enabled: boolean;
  protected_user_id: number | null;
  auto_service: boolean;
  service_plan_id: number | null;
  price_changed: boolean;
  service_max_seats: number;
  service_price_cents: number;
  ext_from: string;
  ext_to: string;
  service_allowed_by?: string;
  service_allowed_at: string | null;
  send_welcome: boolean;
  last_contact_at: string | null;
  tokens: Token[];
  summary: { managed: number; listed: number; removed: number; groups: number; waiting: number; started_seats: number };
  plans: Plan[];
  administrators?: { id: number; name: string; email: string }[];
  can_change: boolean;
};
type Group = { id: number; display_name: string; gives_monitor: boolean; gives_service: boolean; members: number };
type Waiting = { id: number; user_id: number; name: string; email: string; reason: string; sentence: string; since: string; active: boolean };
type LogLine = { id: number; at: string; method: string; target: string; status: number; note: string };

/** The form, as the server last said the settings are. */
const formOf = (d: Directory) => ({
  enabled: d.enabled, auto_service: d.auto_service, service_plan_id: d.service_plan_id ?? '', service_max_seats: d.service_max_seats || '',
  ext_from: d.ext_from, ext_to: d.ext_to, send_welcome: d.send_welcome, protected_user_id: d.protected_user_id ?? '', accept_charges: false,
});

/** The answers an administrator can give someone waiting, by why they wait. */
const ANSWERS: Record<string, [string, string][]> = {
  many_leaving: [['switch_off', 'Switch off'], ['keep_on', 'Keep on']],
  last_admin: [],
  admin_back: [['switch_on', 'Switch on'], ['leave', 'Leave switched off']],
  price_changed: [['agree_price', 'Agree to the new price'], ['leave', 'Leave without service']],
};
const SERVICE_ANSWERS: [string, string][] = [['give_service', 'Give service'], ['leave', 'Leave without service']];

export function StaffDirectoryCard({ params }: { params: Record<string, any> }) {
  const key = ['staff-directory', params];
  const { data, error } = useQuery({ queryKey: key, queryFn: () => api<Directory>(`/staff-directory${qs(params)}`), retry: false });
  const [form, setForm] = useState<any>(null);
  const [made, setMade] = useState<{ token: string; name: string } | null>(null);
  const [tokenName, setTokenName] = useState('');
  useEffect(() => {
    if (data && !form) setForm(formOf(data));
  }, [data, form]);

  const save = useAction({
    request: () =>
      put(`/staff-directory${qs(params)}`, {
        enabled: form.enabled,
        auto_service: form.auto_service,
        service_plan_id: form.service_plan_id ? Number(form.service_plan_id) : null,
        service_max_seats: Number(form.service_max_seats) || 0,
        ext_from: form.ext_from,
        ext_to: form.ext_to,
        send_welcome: form.send_welcome,
        protected_user_id: form.protected_user_id ? Number(form.protected_user_id) : null,
        accept_charges: form.accept_charges || undefined,
      }),
    invalidate: [key],
    success: (d: any) => (d.enabled ? 'The staff directory is on' : 'Saved; the staff directory is off'),
    // From the answer, not from the page's copy, which is still the one from
    // before the save until it is read again.
    onDone: (d: any) => setForm(formOf(d)),
  });
  const switchOff = useAction({
    request: () => del(`/staff-directory${qs(params)}`),
    invalidate: [key],
    success: 'The staff directory is off. Nobody was switched off.',
    onDone: (d: any) => setForm(formOf(d)),
  });
  const makeToken = useAction({
    request: () => post(`/staff-directory/tokens${qs(params)}`, { name: tokenName }),
    invalidate: [key],
    success: 'Token made. Copy it now: it is not shown again.',
    onDone: (d: any) => {
      setMade({ token: d.token, name: d.name });
      setTokenName('');
    },
  });
  const revoke = useAction({
    request: (id: number) => del(`/staff-directory/tokens/${id}${qs(params)}`),
    invalidate: [key],
    success: 'Token revoked',
  });

  if (error || !data || !form) return null;
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));
  const plan = data.plans.find((p) => p.id === Number(form.service_plan_id));
  const most = plan ? plan.monthly_price_cents * (Number(form.service_max_seats) || 0) : 0;
  // Asked only when it could cost more than what was agreed, as the server asks.
  const rises = Boolean(plan) && (!data.auto_service || (Number(form.service_max_seats) || 0) > data.service_max_seats
    || plan!.monthly_price_cents > data.service_price_cents || plan!.id !== data.service_plan_id);
  const live = data.tokens.filter((t) => !t.revoked_at);
  const change = data.can_change;

  return (
    <Card className="lg:col-span-2">
      <CardHeader
        title="Staff directory"
        subtitle="People added and switched off by Microsoft Entra ID or Okta, as they join and leave your company"
        action={
          <Badge tone={data.enabled ? 'good' : 'neutral'}>
            <StatusDot tone={data.enabled ? 'good' : 'neutral'} />
            {data.enabled ? 'On' : 'Off'}
          </Badge>
        }
      />
      <div className="space-y-5 p-5">
        {!data.available && (
          <p className="text-sm text-amber-700 dark:text-amber-300">Your provider has not made the staff directory available for this account.</p>
        )}
        {!data.base_url_set && (
          <p className="text-sm text-amber-700 dark:text-amber-300">
            This server has no public address set (PUBLIC_BASE_URL), so a staff directory cannot be switched on. Ask your provider.
          </p>
        )}
        <div className="space-y-1 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
          <p>
            Somebody the directory switches off cannot sign in, and their phone apps stop. Their desk phones make emergency calls only (911, 933,
            988, 711). Their line and phone number are kept, out of service, and their seat stops being billed. Nothing of the account’s is deleted, so
            switching them on again brings it back. Their own calendar is let go, and “In a call” in Teams taken away; back, they connect
            their calendar again.
          </p>
          <p>The directory never makes anybody an administrator, and never switches off the account’s last one.</p>
        </div>

        {data.enabled && (
          <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
            <Fact label="People it manages" value={data.summary.managed} />
            <Fact label="Groups" value={data.summary.groups} />
            <Fact label="Waiting for you" value={data.summary.waiting} tone={data.summary.waiting ? 'warning' : undefined} />
            <Fact label="Last heard from" value={data.last_contact_at ? relative(`${data.last_contact_at.replace(' ', 'T')}Z`) : 'never'} />
          </div>
        )}

        {change && (
          <>
            <Toggle checked={form.enabled} onChange={(v) => set({ enabled: v })} label="Let the directory add and switch off people" disabled={!data.available && !data.enabled} />

            <div className="space-y-3 rounded-lg border border-slate-200 p-4 dark:border-neutral-800">
              <p className="text-sm font-medium text-slate-800 dark:text-neutral-200">Phone service for the people it adds</p>
              <Toggle
                checked={form.auto_service}
                onChange={(v) => set({ auto_service: v, accept_charges: false })}
                label="Give each person a line, a voicemail box and a spare number of the account’s, on a plan"
              />
              {!form.auto_service && <p className="text-xs text-slate-500 dark:text-neutral-400">Off: they get a login only, which costs nothing. You give service on the Users page.</p>}
              {form.auto_service && (
                <>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Plan">
                      <Select value={form.service_plan_id} onChange={(e) => set({ service_plan_id: e.target.value, accept_charges: false })}>
                        <option value="">Choose a plan</option>
                        {data.plans.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}, {money(p.monthly_price_cents)} a month
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <Field label="Most people it may start service for" hint="Past this, people wait for you on the list below">
                      <Input inputMode="numeric" value={form.service_max_seats} onChange={(e) => set({ service_max_seats: e.target.value.replace(/\D/g, ''), accept_charges: false })} />
                    </Field>
                    <Field label="Extensions from">
                      <Input inputMode="numeric" value={form.ext_from} onChange={(e) => set({ ext_from: e.target.value.replace(/\D/g, '') })} />
                    </Field>
                    <Field label="to">
                      <Input inputMode="numeric" value={form.ext_to} onChange={(e) => set({ ext_to: e.target.value.replace(/\D/g, '') })} />
                    </Field>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-neutral-400">
                    A number is never bought for them: a spare number already on the account is used, never the one your calls show. Without one,
                    they wait. No desk phone is added; add one on the Devices page, where its 911 address is asked for.
                  </p>
                  {plan && most > 0 && rises && (
                    <label className="flex items-start gap-2 text-sm text-slate-700 dark:text-neutral-300">
                      <input type="checkbox" className="mt-0.5" checked={form.accept_charges} onChange={(e) => set({ accept_charges: e.target.checked })} />
                      <span>
                        I agree that each person the directory gives service to is billed {money(plan.monthly_price_cents)} a month, for up to{' '}
                        {form.service_max_seats}: at most <span className="font-medium">{money(most)} a month</span> more.
                      </span>
                    </label>
                  )}
                  {data.service_allowed_at && (
                    <p className="text-xs text-slate-500 dark:text-neutral-400">
                      Agreed to at {money(data.service_price_cents)} a person{data.service_allowed_by ? ` by ${data.service_allowed_by}` : ''}, {relative(`${data.service_allowed_at.replace(' ', 'T')}Z`)}.
                    </p>
                  )}
                  {data.price_changed && <p className="text-xs text-amber-700 dark:text-amber-300">The plan costs more than when it was agreed to. Nobody is given it until you agree again.</p>}
                </>
              )}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Never switched off by the directory" hint="Besides the last administrator, who never is">
                <Select value={form.protected_user_id} onChange={(e) => set({ protected_user_id: e.target.value })}>
                  <option value="">Nobody else</option>
                  {(data.administrators ?? []).map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} ({a.email})
                    </option>
                  ))}
                </Select>
              </Field>
              <div className="flex items-end pb-1">
                <Toggle checked={form.send_welcome} onChange={(v) => set({ send_welcome: v })} label="Email new people a welcome, at the account’s own addresses only" />
              </div>
            </div>
          </>
        )}

        <ErrorNote error={save.error || switchOff.error} />
        <div className="flex flex-wrap gap-2">
          {change && (
            <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
              Save
            </Button>
          )}
          {data.enabled && may('DELETE /api/staff-directory') && (
            <Button variant="ghost" disabled={switchOff.isPending} onClick={() => switchOff.mutate(undefined)}>
              Switch off
            </Button>
          )}
        </div>

        {(data.enabled || data.set_up) && (
          <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
            <p className="text-sm font-medium text-slate-800 dark:text-neutral-200">Connecting the directory</p>
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              In Entra ID or Okta, give the directory this address and a token from here. The steps are in your provider’s guide to the staff
              directory.
            </p>
            {data.scim_url && (
              <p className="text-xs">
                <span className="text-slate-500 dark:text-neutral-400">Address (tenant URL): </span>
                <code className="rounded bg-slate-100 px-1 break-all dark:bg-neutral-800">{data.scim_url}</code>
              </p>
            )}
            {made && (
              <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 p-3 text-xs dark:border-emerald-900/50 dark:bg-emerald-950/20">
                <p className="font-medium text-emerald-900 dark:text-emerald-200">{made.name}: copy this token now. It is not shown again.</p>
                <code className="mt-1 block rounded bg-white px-2 py-1 break-all text-slate-900 dark:bg-neutral-900 dark:text-neutral-100">{made.token}</code>
                <Button size="sm" className="mt-2" onClick={() => navigator.clipboard?.writeText(made.token)}>
                  Copy
                </Button>
              </div>
            )}
            {data.tokens.length > 0 && (
              <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 text-sm dark:divide-neutral-800 dark:border-neutral-800">
                {data.tokens.map((t) => (
                  <li key={t.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                    <div className="min-w-0">
                      <p className="font-medium text-slate-800 dark:text-neutral-200">
                        {t.name} <code className="text-xs text-slate-500 dark:text-neutral-400">{t.prefix}…</code>
                      </p>
                      <p className="text-xs text-slate-500 dark:text-neutral-400">
                        {t.revoked_at ? `Revoked ${relative(`${t.revoked_at.replace(' ', 'T')}Z`)}` : t.last_used_at ? `Last used ${relative(`${t.last_used_at.replace(' ', 'T')}Z`)}` : 'Not used yet'}
                      </p>
                    </div>
                    {!t.revoked_at && change && (
                      <Button size="sm" variant="ghost" onClick={() => revoke.mutate(t.id)}>
                        Revoke
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {change && live.length < 5 && (
              <div className="flex flex-wrap items-end gap-2">
                <Field label="New token" className="min-w-0 flex-1">
                  <Input placeholder="Entra ID" value={tokenName} onChange={(e) => setTokenName(e.target.value)} />
                </Field>
                <Button disabled={!tokenName.trim() || makeToken.isPending} onClick={() => makeToken.mutate(undefined)}>
                  Make a token
                </Button>
              </div>
            )}
            <ErrorNote error={makeToken.error || revoke.error} />
          </div>
        )}

        {(data.enabled || data.set_up) && (
          <>
            <WaitingList params={params} canChange={change} />
            <Groups params={params} canChange={change} />
            <RecentRequests params={params} />
          </>
        )}
      </div>
    </Card>
  );
}

function Fact({ label, value, tone }: { label: string; value: string | number; tone?: 'warning' }) {
  return (
    <div className="rounded-lg border border-slate-200 px-3 py-2 dark:border-neutral-800">
      <p className="text-xs text-slate-500 dark:text-neutral-400">{label}</p>
      <p className={tone ? 'font-medium text-amber-700 dark:text-amber-300' : 'font-medium text-slate-900 dark:text-neutral-100'}>{value}</p>
    </div>
  );
}

function WaitingList({ params, canChange }: { params: Record<string, any>; canChange: boolean }) {
  const key = ['staff-directory-waiting', params];
  const { data = [] } = useQuery({
    queryKey: key,
    queryFn: () => api<Waiting[]>(`/staff-directory/waiting${qs(params)}`),
    enabled: may('GET /api/staff-directory/waiting'),
    retry: false,
  });
  const qc = useQueryClient();
  const answer = useAction({
    // A refused answer can still have taken a stale question off the list (an
    // administrator switched on or off on the Users page since): shown again.
    request: ({ id, answer }: { id: number; answer: string }) =>
      post(`/staff-directory/waiting/${id}${qs(params)}`, { answer }).catch((err) => {
        void qc.invalidateQueries({ queryKey: key });
        throw err;
      }),
    invalidate: [key, ['staff-directory', params], ['users']],
    success: 'Done',
  });
  if (!data.length) return null;
  return (
    <div className="space-y-2 border-t border-slate-200 pt-4 dark:border-neutral-800">
      <p className="text-sm font-medium text-slate-800 dark:text-neutral-200">Waiting for you</p>
      <ul className="divide-y divide-slate-100 rounded-lg border border-amber-200 text-sm dark:divide-neutral-800 dark:border-amber-900/50">
        {data.map((w) => (
          <li key={w.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <div className="min-w-0">
              <p className="font-medium text-slate-800 dark:text-neutral-200">
                {w.name} <span className="text-xs font-normal text-slate-500 dark:text-neutral-400">{w.email}</span>
              </p>
              <p className="text-xs text-slate-600 dark:text-neutral-300">{w.sentence}</p>
            </div>
            {canChange && (
              <div className="flex flex-wrap gap-1.5">
                {(ANSWERS[w.reason] ?? SERVICE_ANSWERS).map(([a, label]) => (
                  <Button key={a} size="sm" variant={a === 'switch_off' ? 'danger' : 'secondary'} disabled={answer.isPending} onClick={() => answer.mutate({ id: w.id, answer: a })}>
                    {label}
                  </Button>
                ))}
              </div>
            )}
          </li>
        ))}
      </ul>
      <ErrorNote error={answer.error} />
    </div>
  );
}

function Groups({ params, canChange }: { params: Record<string, any>; canChange: boolean }) {
  const key = ['staff-directory-groups', params];
  const { data = [] } = useQuery({ queryKey: key, queryFn: () => api<Group[]>(`/staff-directory/groups${qs(params)}`), retry: false });
  const [asking, setAsking] = useState<Group | null>(null);
  const [password, setPassword] = useState('');
  const change = useAction({
    request: ({ id, body }: { id: number; body: Record<string, unknown> }) => put(`/staff-directory/groups/${id}${qs(params)}`, body),
    invalidate: [key, ['users']],
    success: 'Saved',
    onDone: () => {
      setAsking(null);
      setPassword('');
    },
  });
  if (!data.length) return null;
  return (
    <div className="space-y-2 border-t border-slate-200 pt-4 dark:border-neutral-800">
      <p className="text-sm font-medium text-slate-800 dark:text-neutral-200">Groups</p>
      <p className="text-xs text-slate-500 dark:text-neutral-400">
        A group gives nothing until you say so here. Once any group gives phone service, only its members get it. A group never makes anybody an
        administrator.
      </p>
      <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 text-sm dark:divide-neutral-800 dark:border-neutral-800">
        {data.map((g) => (
          <li key={g.id} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2">
            <p className="min-w-0 font-medium text-slate-800 dark:text-neutral-200">
              {g.display_name} <span className="text-xs font-normal text-slate-500 dark:text-neutral-400">{g.members} {g.members === 1 ? 'member' : 'members'}</span>
            </p>
            <div className="flex flex-wrap gap-4">
              <Toggle
                checked={g.gives_monitor}
                disabled={!canChange || change.isPending}
                onChange={(v) => (v ? setAsking(g) : change.mutate({ id: g.id, body: { gives_monitor: false } }))}
                label="Supervisors"
              />
              <Toggle
                checked={g.gives_service}
                disabled={!canChange || change.isPending}
                onChange={(v) => change.mutate({ id: g.id, body: { gives_service: v } })}
                label="Phone service"
              />
            </div>
          </li>
        ))}
      </ul>
      <ErrorNote error={asking ? null : change.error} />
      {asking && (
        <Modal
          open
          onClose={() => setAsking(null)}
          title={`Make the members of ${asking.display_name} supervisors?`}
          description="A supervisor can listen in to their colleagues' calls. Type your password to say it is you."
          footer={
            <>
              <Button onClick={() => setAsking(null)}>Cancel</Button>
              <Button variant="primary" disabled={!password || change.isPending} onClick={() => change.mutate({ id: asking.id, body: { gives_monitor: true, password } })}>
                Make them supervisors
              </Button>
            </>
          }
        >
          <div className="space-y-3">
            <Field label="Your password">
              <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
            <ErrorNote error={change.error} />
          </div>
        </Modal>
      )}
    </div>
  );
}

function RecentRequests({ params }: { params: Record<string, any> }) {
  const [open, setOpen] = useState(false);
  const { data = [] } = useQuery({
    queryKey: ['staff-directory-log', params],
    queryFn: () => api<LogLine[]>(`/staff-directory/log${qs({ ...params, limit: 50 })}`),
    enabled: open,
    retry: false,
  });
  return (
    <div className="border-t border-slate-200 pt-4 dark:border-neutral-800">
      <Button size="sm" variant="ghost" onClick={() => setOpen((o) => !o)}>
        {open ? 'Hide what the directory asked' : 'Show what the directory asked lately'}
      </Button>
      {open && (
        <ul className="mt-2 max-h-72 space-y-1 overflow-y-auto text-xs">
          {!data.length && <li className="text-slate-500 dark:text-neutral-400">Nothing yet.</li>}
          {data.map((l) => (
            <li key={l.id} className="flex flex-wrap gap-x-2 text-slate-600 dark:text-neutral-300">
              <span className="tnum text-slate-400 dark:text-neutral-500">{relative(`${l.at.replace(' ', 'T')}Z`)}</span>
              <span className="font-mono">
                {l.method} {l.target}
              </span>
              <Badge tone={l.status >= 400 ? (l.status >= 500 ? 'critical' : 'warning') : 'good'}>{l.status}</Badge>
              {l.note && <span className="text-slate-500 dark:text-neutral-400">{l.note}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The operator's: which accounts may connect a staff directory. */
export function PlatformDirectoryCard() {
  const key = ['platform-directory'];
  const { data } = useQuery({
    queryKey: key,
    queryFn: () =>
      api<{ access: string; in_use: number; saml_in_use?: number; accounts: { id: number; name: string; allowed: boolean; enabled: boolean; saml?: boolean; managed: number }[] }>('/platform/directory'),
    retry: false,
  });
  const save = useAction({
    request: (body: Record<string, unknown>) => put('/platform/directory', body),
    invalidate: [key],
    success: 'Saved',
  });
  if (!data) return null;
  const mayChange = may('PUT /api/platform/directory');
  // What closing it stops for these accounts, in a sentence for the confirmation.
  const losing = (accounts: typeof data.accounts) => {
    const using = accounts.filter((a) => a.enabled || a.saml);
    if (!using.length) return '';
    const dir = using.filter((a) => a.enabled).length;
    const saml = using.filter((a) => a.saml).length;
    const parts = [dir && `${dir} ${dir === 1 ? 'uses a staff directory' : 'use a staff directory'}`, saml && `${saml} ${saml === 1 ? 'signs in with SAML' : 'sign in with SAML'}`].filter(Boolean);
    return `Of the accounts this closes for, ${parts.join(' and ')}. Directory tokens stop working and SAML sign-in stops at once; people sign in with their passwords, nobody is switched off, and each account's administrators are emailed. Go ahead?`;
  };
  return (
    <Card className="lg:col-span-2">
      <CardHeader
        title="Staff directories and SAML sign-in"
        subtitle="Which customer accounts may connect Microsoft Entra ID or Okta to add and switch off their people, and sign in with SAML. Sign-in through Microsoft, Google or OpenID Connect is not affected."
      />
      <div className="space-y-3 p-5">
        <Field label="Accounts that may have one">
          <Select
            value={data.access}
            disabled={!mayChange || save.isPending}
            onChange={(e) => {
              const access = e.target.value;
              const open = (a: (typeof data.accounts)[number], how: string) => how === 'all' || (how === 'chosen' && a.allowed);
              const words = losing(data.accounts.filter((a) => open(a, data.access) && !open(a, access)));
              if (words && !window.confirm(words)) return;
              save.mutate({ access });
            }}
          >
            <option value="all">Every account (its administrator still has to switch it on)</option>
            <option value="chosen">Only the accounts ticked below</option>
            <option value="off">None</option>
          </Select>
        </Field>
        {data.accounts.length > 0 && (
          <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 text-sm dark:divide-neutral-800 dark:border-neutral-800">
            {data.accounts.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <span className="text-slate-800 dark:text-neutral-200">
                  {a.name}{' '}
                  <span className="text-xs text-slate-500 dark:text-neutral-400">
                    {a.enabled ? `directory on, ${a.managed} people` : 'directory off'}
                    {a.saml ? ', signs in with SAML' : ''}
                  </span>
                </span>
                <Toggle
                  checked={a.allowed}
                  disabled={!mayChange || save.isPending}
                  onChange={(v) => {
                    const words = !v && data.access === 'chosen' ? losing([a]) : '';
                    if (words && !window.confirm(words)) return;
                    save.mutate({ allowed: [{ tenant_id: a.id, allowed: v }] });
                  }}
                  label="Allowed when chosen"
                />
              </li>
            ))}
          </ul>
        )}
        <AllowAccount onAllow={(id) => save.mutate({ allowed: [{ tenant_id: id, allowed: true }] })} disabled={!mayChange || save.isPending} />
        <ErrorNote error={save.error} />
      </div>
    </Card>
  );
}

/** Ticking an account that has never had a directory: by its number on the Customers page. */
function AllowAccount({ onAllow, disabled }: { onAllow: (id: number) => void; disabled: boolean }) {
  const [id, setId] = useState('');
  return (
    <div className="flex flex-wrap items-end gap-2">
      <Field label="Allow another account, by its number" className="min-w-0 flex-1">
        <Input inputMode="numeric" value={id} onChange={(e) => setId(e.target.value.replace(/\D/g, ''))} />
      </Field>
      <Button disabled={disabled || !id} onClick={() => { onAllow(Number(id)); setId(''); }}>
        Allow
      </Button>
    </div>
  );
}
