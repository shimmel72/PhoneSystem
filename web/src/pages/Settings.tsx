import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, getToken, setToken, qs } from '../lib/api';
import { useAuth, ROLE_LABEL } from '../lib/auth';
import { useTenant, useTenantParam } from '../lib/tenant';
import { patch, post, put, useAction } from '../lib/hooks';
import {
  Badge, Button, Card, CardHeader, ErrorNote, Field, Input, LoadingBlock, PageHeader, Select,
  StatusDot, useToast,
} from '../components/ui';
import { currentZone, duration } from '../lib/format';
import { zoneLabel, zonesFor } from '../lib/timezones';

export function Settings() {
  const { user, isCustomer, isReseller, isSuper, canEdit } = useAuth();
  const { current, switchable } = useTenant();
  const params = useTenantParam();
  const toast = useToast();
  const [configKind, setConfigKind] = useState<'pjsip' | 'dialplan'>('dialplan');

  const tenantId = isCustomer ? user?.tenant_id : current?.id;

  const { data: tenant } = useQuery({
    queryKey: ['tenant', tenantId],
    queryFn: () => api<any>(`/tenants/${tenantId}`),
    enabled: !!tenantId,
  });

  const { data: config, isLoading: configLoading } = useQuery({
    queryKey: ['config', configKind, params],
    queryFn: () => api<string>(`/system/config/${configKind}${qs(params)}`, { raw: true }),
    enabled: !!tenantId && user?.role !== 'customer_user',
  });

  return (
    <>
      <PageHeader title="Settings" subtitle="Your profile, account details and generated Asterisk configuration" />

      <div className="grid gap-4 lg:grid-cols-2">
        <ProfileCard />
        <TimeZoneCard />
        <PasswordCard />
        {canEdit && <MailCard />}

        {tenant && (
          <Card className="lg:col-span-2">
            <CardHeader
              title="Account details"
              subtitle={
                isCustomer
                  ? 'Contact information we use for billing and support'
                  : `Company record for ${tenant.name}`
              }
            />
            <AccountForm tenant={tenant} canEdit={canEdit} />
          </Card>
        )}

        {isReseller && <BrandingCard />}

        {tenantId && user?.role !== 'customer_user' && (
          <Card className="lg:col-span-2">
            <CardHeader
              title="Generated Asterisk configuration"
              subtitle="What your settings produce on the switch -- read-only"
              action={
                <div className="flex gap-2">
                  <Select value={configKind} onChange={(e) => setConfigKind(e.target.value as any)} className="py-1.5 text-xs">
                    <option value="dialplan">extensions.conf</option>
                    <option value="pjsip">pjsip.conf</option>
                  </Select>
                  <Button
                    size="sm"
                    onClick={() => {
                      navigator.clipboard?.writeText(config ?? '');
                      toast('Configuration copied to clipboard', 'info');
                    }}
                  >
                    Copy
                  </Button>
                </div>
              }
            />
            {configLoading ? (
              <LoadingBlock />
            ) : (
              <pre className="max-h-96 overflow-auto bg-slate-50 p-4 font-mono text-[11px] leading-relaxed text-slate-700 dark:bg-neutral-950 dark:text-neutral-300">
                {config}
              </pre>
            )}
          </Card>
        )}

        {isSuper && <SwitchCard />}

        <Card className="lg:col-span-2">
          <CardHeader title="API access" subtitle="The portal talks to the same REST API you can automate against" />
          <div className="space-y-3 p-5 text-sm text-slate-600 dark:text-neutral-400">
            <p>
              Every screen here is a client of <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs dark:bg-neutral-800">/api</code>,
              authenticated with a bearer token and scoped by your role ({ROLE_LABEL[user!.role]}).
            </p>
            <pre className="overflow-x-auto rounded-lg bg-slate-900 p-4 font-mono text-[11px] text-slate-100">
{`curl ${location.origin}/api/dashboard \\
  -H "Authorization: Bearer ${(getToken() ?? '').slice(0, 24)}..."`}
            </pre>
          </div>
        </Card>
      </div>
    </>
  );
}

/**
 * Which switch this portal is driving, and what it says about itself.
 *
 * The version used to be asked of the wrong AMI action -- CoreStatus, which
 * has never returned one -- so it read "unknown" on a switch that was working
 * perfectly, which is indistinguishable from one that cannot be reached.
 *
 * The two settings underneath are here because the portal depends on both and
 * neither is visible anywhere else: CDRs off means no call history and no
 * invoices, however healthy every other screen looks, and realtime on means
 * the switch is reading configuration from somewhere other than the files
 * this portal generates.
 */
function SwitchCard() {
  const { data, isLoading } = useQuery({
    queryKey: ['pbx-status'],
    queryFn: () => api<any>('/system/status'),
    refetchInterval: 30_000,
  });

  const rows: [string, React.ReactNode][] = [
    ['Asterisk version', data?.version ?? <span className="text-slate-400">{data?.version_error ?? 'not reported'}</span>],
    ['Manager (AMI) version', data?.ami_version ?? '--'],
    ['Connected to', data?.endpoint ?? '--'],
    ['Driver', data?.driver === 'ami' ? 'Live AMI' : 'Simulated'],
    ['Up for', data?.uptime_seconds != null ? duration(data.uptime_seconds) : '--'],
    ['Last reload', data?.reloaded ?? '--'],
    [
      'Call records',
      data?.cdr_enabled == null ? '--' : data.cdr_enabled
        ? 'Enabled on the switch'
        : <span className="text-rose-600 dark:text-rose-400">Disabled — no call history or invoices</span>,
    ],
    ['Realtime config', data?.realtime_enabled == null ? '--' : data.realtime_enabled ? 'On' : 'Off (generated files)'],
  ];

  return (
    <Card className="lg:col-span-2">
      <CardHeader
        title="The switch"
        subtitle="What Asterisk reports about itself"
        action={
          <Badge tone={data?.connected ? 'good' : 'critical'}>
            <StatusDot tone={data?.connected ? 'good' : 'critical'} />
            {data?.connected ? 'Connected' : 'Not connected'}
          </Badge>
        }
      />
      {isLoading ? (
        <LoadingBlock />
      ) : (
        <dl className="grid gap-x-6 gap-y-3 p-5 text-sm sm:grid-cols-2">
          {rows.map(([label, value]) => (
            <div key={label} className="flex justify-between gap-4 border-b border-slate-100 pb-2 dark:border-neutral-800">
              <dt className="text-slate-500 dark:text-neutral-400">{label}</dt>
              <dd className="text-right font-medium text-slate-900 dark:text-neutral-100">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {!data?.connected && data?.error && (
        <p className="px-5 pb-5 text-xs text-rose-600 dark:text-rose-400">{data.error}</p>
      )}
    </Card>
  );
}

/**
 * Whether mail actually works.
 *
 * SMTP is configured in server/.env and then discovered. Every screen says
 * mail is configured the moment SMTP_HOST is set -- that is all "configured"
 * means -- and the first time anybody learns the password is wrong is a fax
 * that arrived overnight and was never emailed on, or a quote a customer
 * never received.
 *
 * One button, and the failure text is the point of it. The mail server's own
 * words come straight through: "535 5.7.8 Username and Password not accepted"
 * is the answer, where "could not send" is the start of an afternoon.
 */
function MailCard() {
  const { user } = useAuth();
  const [result, setResult] = useState<any>(null);

  const send = useAction({
    request: () => post('/system/mail/test'),
    success: 'Test message sent',
    onDone: (data: any) => setResult(data?.data ?? null),
  });

  return (
    <Card className="lg:col-span-2">
      <CardHeader
        title="Email delivery"
        subtitle="Quotes, received faxes and new-user welcome messages go out this way"
      />
      <div className="space-y-3 p-5">
        <ErrorNote error={send.error} />
        <p className="text-sm text-slate-600 dark:text-neutral-400">
          Sends a test message to <strong>{user?.email}</strong>. It can only go to you.
        </p>
        <Button variant="primary" disabled={send.isPending} onClick={() => send.mutate(undefined)}>
          {send.isPending ? 'Sending...' : 'Send a test email'}
        </Button>
        {result && (
          <div className="rounded-lg bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:bg-neutral-900 dark:text-neutral-400">
            <p className="font-medium text-slate-800 dark:text-neutral-200">
              {result.via} — {result.detail}
            </p>
            <p className="mt-0.5">{result.note}</p>
          </div>
        )}
      </div>
    </Card>
  );
}

function ProfileCard() {
  const { user } = useAuth();
  return (
    <Card>
      <CardHeader title="Your profile" />
      <dl className="divide-y divide-slate-100 px-5 text-sm dark:divide-neutral-800">
        {[
          ['Name', user?.name],
          ['Email', user?.email],
          ['Access level', ROLE_LABEL[user!.role]],
          ['Reseller', user?.reseller?.name ?? 'Platform'],
          ['Account', user?.tenant?.name ?? '--'],
          // Said here as well as in the card that sets it, because "why does
          // this call say 2:14" is a question somebody asks while looking at
          // a call log, not while looking for a preference.
          ['Times shown in', zoneLabel(currentZone())],
        ].map(([k, v]) => (
          <div key={k as string} className="flex justify-between gap-4 py-3">
            <dt className="text-slate-500 dark:text-neutral-400">{k}</dt>
            <dd className="text-slate-900 dark:text-neutral-100">{v}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

/**
 * What zone this person reads times in.
 *
 * Theirs alone: it changes what they see and nothing about the system. That
 * is why it sits beside their password rather than in the account details
 * below, which are settings one person makes on everybody's behalf.
 *
 * "Follow the account" is the default and stays an explicit option, because a
 * technician who set their own zone while travelling needs a way back that is
 * not guessing which city their customer is in.
 */
function TimeZoneCard() {
  const { user, refreshUser } = useAuth();
  const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const accountZone = user?.tenant?.timezone;
  const [choice, setChoice] = useState(user?.timezone_own ?? '');

  const save = useAction({
    request: () => put('/auth/timezone', { timezone: choice }),
    // The whole page re-renders in the new zone the moment this returns,
    // because the formatters read from the same place the auth context sets.
    onDone: (d: any) => refreshUser(d.user ?? d),
    success: 'Times now shown in your zone',
  });

  // What they will actually see, worked out the same way the server does, so
  // the line below is never a different answer from the screens behind it.
  const effective = choice || accountZone || device;

  return (
    <Card>
      <CardHeader
        title="Time zone"
        subtitle="Every time on every screen is shown in this zone"
      />
      <div className="space-y-4 p-5">
        <ErrorNote error={save.error} />
        <Field
          label="Show times in"
          hint={
            accountZone
              ? undefined
              : 'You have no account zone to follow, so this is worth setting'
          }
        >
          <Select value={choice} onChange={(e) => setChoice(e.target.value)}>
            <option value="">
              {accountZone ? `Follow the account — ${zoneLabel(accountZone)}` : 'Follow the account'}
            </option>
            {zonesFor(device, user?.timezone_own).map((tz) => (
              <option key={tz} value={tz}>
                {zoneLabel(tz)}
              </option>
            ))}
          </Select>
        </Field>

        {/* The one-click answer for the common case, offered rather than
            applied: a setting the portal writes on its own is one nobody
            knows is there when it turns out to be wrong.
            Only worth saying when the device disagrees with what is in
            effect -- otherwise it is a line telling somebody something they
            can already see. */}
        {device !== effective && (
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            This device is in {zoneLabel(device)}.{' '}
            <button
              type="button"
              className="text-indigo-600 hover:underline dark:text-indigo-400"
              onClick={() => setChoice(device)}
            >
              Use it instead
            </button>
          </p>
        )}

        {/* A preview of an unsaved choice, and nothing at all once it is
            saved -- by then every timestamp on every other screen is the
            demonstration. */}
        {choice !== (user?.timezone_own ?? '') && (
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            Times would read <span className="tnum">{dateTimeIn(effective)}</span>.
          </p>
        )}

        <Button
          variant="primary"
          disabled={save.isPending || choice === (user?.timezone_own ?? '')}
          onClick={() => save.mutate(undefined)}
        >
          {save.isPending ? 'Saving...' : 'Save'}
        </Button>
      </div>
    </Card>
  );
}

/** The clock in a zone the reader has not committed to yet, for the preview. */
const dateTimeIn = (zone: string) => {
  try {
    return new Date().toLocaleString('en-US', {
      timeZone: zone,
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    });
  } catch {
    return 'an unrecognised zone';
  }
};

function PasswordCard() {
  const [form, setForm] = useState({ current_password: '', new_password: '' });
  const change = useAction({
    request: () => post('/auth/change-password', form),
    success: 'Password changed',
    onDone: (data: any) => {
      // Changing a password ends every session issued before it, including
      // this one. The server hands back a replacement in the same response;
      // without keeping it the next click is a 401 and the change looks like
      // it failed.
      if (data?.token) setToken(data.token);
      setForm({ current_password: '', new_password: '' });
    },
  });

  return (
    <Card>
      <CardHeader title="Change password" />
      <div className="space-y-4 p-5">
        <ErrorNote error={change.error} />
        <Field label="Current password">
          <Input
            type="password"
            value={form.current_password}
            onChange={(e) => setForm((f) => ({ ...f, current_password: e.target.value }))}
          />
        </Field>
        <Field label="New password" hint="At least 8 characters">
          <Input
            type="password"
            value={form.new_password}
            onChange={(e) => setForm((f) => ({ ...f, new_password: e.target.value }))}
          />
        </Field>
        <Button
          variant="primary"
          disabled={change.isPending || form.new_password.length < 8}
          onClick={() => change.mutate(undefined)}
        >
          Update password
        </Button>
      </div>
    </Card>
  );
}

function AccountForm({ tenant, canEdit }: { tenant: any; canEdit: boolean }) {
  const [form, setForm] = useState({
    billing_email: tenant.billing_email,
    phone: tenant.phone,
    address: tenant.address,
    timezone: tenant.timezone,
    emergency_notify: tenant.emergency_notify ?? '',
    voicemail_retention_days: tenant.voicemail_retention_days ?? 90,
    operator_type: tenant.operator_type ?? '',
    operator_id: tenant.operator_id ?? null,
    max_hops: tenant.max_hops ?? 15,
    hop_limit_type: tenant.hop_limit_type ?? '',
    hop_limit_id: tenant.hop_limit_id ?? null,
  });

  const save = useAction({
    request: () => patch(`/tenants/${tenant.id}`, form),
    invalidate: [['tenant', tenant.id], ['tenants']],
    success: 'Account details saved',
  });

  return (
    <div className="space-y-4 p-5">
      <ErrorNote error={save.error} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Billing email">
          <Input
            type="email"
            value={form.billing_email}
            disabled={!canEdit}
            onChange={(e) => setForm((f) => ({ ...f, billing_email: e.target.value }))}
          />
        </Field>
        <Field label="Main phone">
          <Input value={form.phone} disabled={!canEdit} onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))} />
        </Field>
        <Field label="Address">
          <Input value={form.address} disabled={!canEdit} onChange={(e) => setForm((f) => ({ ...f, address: e.target.value }))} />
        </Field>
        <Field
          label="Time zone"
          hint="What everyone on this account sees times in, unless they have set their own"
        >
          <Select
            value={form.timezone}
            disabled={!canEdit}
            onChange={(e) => setForm((f) => ({ ...f, timezone: e.target.value }))}
          >
            {zonesFor(form.timezone).map((tz) => (
              <option key={tz} value={tz}>
                {zoneLabel(tz)}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="911 alert recipient"
          className="sm:col-span-2"
          hint="Told whenever someone here dials 911, so a person on site can meet the responders — required by Kari's Law"
        >
          <Input
            value={form.emergency_notify}
            disabled={!canEdit}
            placeholder="frontdesk@yourcompany.com"
            onChange={(e) => setForm((f) => ({ ...f, emergency_notify: e.target.value }))}
          />
        </Field>

        {/* The account's default, so retention is one decision an
            administrator makes rather than one per mailbox. A person set to
            "follow the account" takes this; a person who has chosen their own
            keeps it, and somebody set to "never" is never swept by this. */}
        <Field
          label="Delete voicemail after"
          className="sm:col-span-2"
          hint={
            Number(form.voicemail_retention_days) > 0
              ? `Mailboxes set to follow the account delete messages after ${form.voicemail_retention_days} days. Anyone who picked their own keeps it.`
              : 'Messages are kept until somebody deletes them'
          }
        >
          <Select
            value={String(form.voicemail_retention_days)}
            disabled={!canEdit}
            onChange={(e) => setForm((f) => ({ ...f, voicemail_retention_days: Number(e.target.value) }))}
          >
            <option value="0">Never</option>
            <option value="30">30 days</option>
            <option value="60">60 days</option>
            <option value="90">90 days</option>
            <option value="180">180 days</option>
            <option value="365">A year</option>
          </Select>
        </Field>

        <OperatorField form={form} setForm={setForm} tenant={tenant} canEdit={canEdit} />
      </div>

      <LoopProtection form={form} setForm={setForm} tenant={tenant} canEdit={canEdit} />

      <dl className="grid gap-3 border-t border-slate-200 pt-4 text-sm sm:grid-cols-3 dark:border-neutral-800">
        {[
          ['SIP domain', tenant.sip_domain],
          ['Plan', tenant.plan_name ?? 'None'],
          ['Concurrent calls', tenant.max_channels],
          ['Support email', tenant.support_email],
          ['Support phone', tenant.support_phone],
          ['Provider', tenant.brand_name ?? tenant.reseller_name],
        ].map(([k, v]) => (
          <div key={k as string}>
            <dt className="text-xs text-slate-500 dark:text-neutral-400">{k}</dt>
            <dd className="text-slate-900 dark:text-neutral-100">{v || '--'}</dd>
          </div>
        ))}
      </dl>

      {canEdit && (
        <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
          {save.isPending ? 'Saving...' : 'Save account details'}
        </Button>
      )}
    </div>
  );
}

/** Resellers control how the portal looks to their own customers. */
function BrandingCard() {
  const { user } = useAuth();
  const { data: reseller } = useQuery({
    queryKey: ['reseller', user?.reseller_id],
    queryFn: () => api<any>(`/resellers/${user!.reseller_id}`),
    enabled: !!user?.reseller_id,
  });
  const [form, setForm] = useState<any>(null);
  const values = form ?? reseller ?? {};

  const save = useAction({
    request: () =>
      patch(`/resellers/${user!.reseller_id}`, {
        brand_name: values.brand_name,
        brand_color: values.brand_color,
        support_email: values.support_email,
        support_phone: values.support_phone,
      }),
    invalidate: [['reseller', user?.reseller_id]],
    success: 'Branding updated -- your customers see this immediately',
  });

  if (!reseller) return null;
  const set = (p: any) => setForm({ ...values, ...p });

  return (
    <Card className="lg:col-span-2">
      <CardHeader title="Your branding" subtitle="What your customers see when they sign in to the portal" />
      <div className="space-y-4 p-5">
        <ErrorNote error={save.error} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Brand name">
            <Input value={values.brand_name ?? ''} onChange={(e) => set({ brand_name: e.target.value })} />
          </Field>
          <Field label="Brand colour">
            <div className="flex gap-2">
              <input
                type="color"
                value={values.brand_color ?? '#4f46e5'}
                onChange={(e) => set({ brand_color: e.target.value })}
                className="h-9.5 w-12 rounded-lg border border-slate-300 dark:border-neutral-700"
              />
              <Input value={values.brand_color ?? ''} onChange={(e) => set({ brand_color: e.target.value })} />
            </div>
          </Field>
          <Field label="Support email">
            <Input value={values.support_email ?? ''} onChange={(e) => set({ support_email: e.target.value })} />
          </Field>
          <Field label="Support phone">
            <Input value={values.support_phone ?? ''} onChange={(e) => set({ support_phone: e.target.value })} />
          </Field>
        </div>
        <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
          Save branding
        </Button>
      </div>
    </Card>
  );
}

/**
 * Who a caller reaches by pressing 0 instead of leaving a message.
 *
 * One setting for the whole account rather than one per mailbox, because it
 * answers "who picks up the phone here" — a fact about the company. Per
 * mailbox it would be a field a hundred people each leave blank, and a
 * caller's experience of pressing 0 would depend on whose voicemail they
 * happened to reach.
 *
 * Blank turns the escape off, which is what every mailbox did before this
 * existed. Not left as an accident: a caller who presses 0 and gets nothing
 * is worse than one who was never invited to.
 */
/**
 * A cap on how many times one call may be handed on.
 *
 * Routing is a graph the customer draws, and nothing stops them drawing a
 * cycle: a menu whose "press 2" is a ring group whose no-answer fallback is
 * that menu. Every hop in that is individually correct, so nothing refuses the
 * save — and Asterisk has no hop count of its own. The caller hears greeting,
 * ringing, greeting, ringing until they give up, holding a channel the whole
 * time, and no screen anywhere would mention it.
 *
 * Kept out of the grid above and given its own block, because it is the one
 * setting here somebody has to read a sentence about before the number means
 * anything.
 */
function LoopProtection({
  form, setForm, tenant, canEdit,
}: { form: any; setForm: any; tenant: any; canEdit: boolean }) {
  const { isCustomer } = useAuth();
  const scoped = isCustomer ? {} : { tenantId: tenant.id };

  const kind = form.hop_limit_type;
  const source = {
    extension: '/extensions',
    ring_group: '/routing/ring-groups',
    queue: '/queues',
    ivr: '/routing/ivrs',
    voicemail: '/voicemail/boxes',
  }[kind as string];

  const { data: options = [] } = useQuery({
    queryKey: ['hop-limit-targets', kind, tenant.id],
    queryFn: () => api<any[]>(`${source}${qs(scoped as any)}`),
    enabled: !!source,
  });

  const off = Number(form.max_hops) === 0;

  return (
    <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
      <div>
        <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">Loop protection</p>
        <p className="mt-0.5 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
          A menu that sends a caller to a group whose no-answer goes back to that menu rings forever. Each
          step is correct on its own, so nothing refuses to save it, and the switch has no limit of its own —
          the caller hears the same greeting until they hang up, holding a channel the whole time.
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Hand a call on at most"
          hint={off ? 'No limit. A cycle in the routing will ring until the caller gives up.' : undefined}
        >
          <Select
            value={String(form.max_hops)}
            disabled={!canEdit}
            onChange={(e) => setForm((f: any) => ({ ...f, max_hops: Number(e.target.value) }))}
          >
            <option value="5">5 times</option>
            <option value="10">10 times</option>
            <option value="15">15 times (recommended)</option>
            <option value="25">25 times</option>
            <option value="0">No limit</option>
          </Select>
        </Field>

        {!off && (
          <Field
            label="Then send the caller to"
            hint={
              form.hop_limit_type
                ? undefined
                : // The honest default, and worth saying why: a loop means the
                  // routing is wrong, and a mailbox nobody checks hides it.
                  'Plays "not in service" and hangs up. A loop means the routing is wrong, and a mailbox nobody reads would hide that.'
            }
          >
            <div className="grid gap-2 sm:grid-cols-2">
              <Select
                value={form.hop_limit_type}
                disabled={!canEdit}
                onChange={(e) =>
                  setForm((f: any) => ({ ...f, hop_limit_type: e.target.value, hop_limit_id: null }))
                }
              >
                <option value="">Say it and hang up</option>
                <option value="extension">A person</option>
                <option value="ring_group">A ring group</option>
                <option value="queue">A queue</option>
                <option value="ivr">A menu</option>
                <option value="voicemail">A mailbox</option>
              </Select>
              {!!source && (
                <Select
                  value={form.hop_limit_id ?? ''}
                  disabled={!canEdit}
                  onChange={(e) =>
                    setForm((f: any) => ({
                      ...f,
                      hop_limit_id: e.target.value ? Number(e.target.value) : null,
                    }))
                  }
                >
                  <option value="">Choose...</option>
                  {options.map((o: any) => (
                    <option key={o.id} value={o.id}>
                      {o.number ?? o.mailbox} — {o.display_name ?? o.name}
                    </option>
                  ))}
                </Select>
              )}
            </div>
          </Field>
        )}
      </div>

      {!off && (
        <p className="text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
          Only hand-offs count — a menu, a group, a queue, a receptionist. A caller pressing keys in one menu
          is being indecisive, not looping, and is never cut off for it.
        </p>
      )}
    </div>
  );
}

function OperatorField({
  form, setForm, tenant, canEdit,
}: { form: any; setForm: any; tenant: any; canEdit: boolean }) {
  const { isCustomer } = useAuth();
  const scoped = isCustomer ? {} : { tenantId: tenant.id };

  // Fetched only once a kind is chosen, so opening Settings does not pull
  // four lists nobody is going to look at.
  const kind = form.operator_type;
  const source = {
    extension: '/extensions',
    ring_group: '/routing/ring-groups',
    queue: '/queues',
    ivr: '/routing/ivrs',
  }[kind as string];

  const { data: options = [] } = useQuery({
    queryKey: ['operator-targets', kind, tenant.id],
    queryFn: () => api<any[]>(`${source}${qs(scoped as any)}`),
    enabled: !!source,
  });

  const label = (o: any) => `${o.number} — ${o.display_name ?? o.name}`;

  return (
    <Field
      label="Press 0 for"
      className="sm:col-span-2"
      hint={
        form.operator_type
          ? 'A caller listening to any mailbox on this account can press 0 to reach this instead'
          : 'Pressing 0 does nothing. Callers can only leave a message.'
      }
    >
      <div className="grid gap-2 sm:grid-cols-2">
        <Select
          value={form.operator_type}
          disabled={!canEdit}
          onChange={(e) =>
            // The id is cleared with the kind. Left behind it is an id from
            // the previous list, which resolves to a different thing or to
            // nothing — and a "press 0" that silently goes nowhere is the
            // failure this whole field exists to prevent.
            setForm((f: any) => ({ ...f, operator_type: e.target.value, operator_id: null }))
          }
        >
          <option value="">Nobody — leave a message only</option>
          <option value="extension">A person</option>
          <option value="ring_group">A ring group</option>
          <option value="queue">A queue</option>
          <option value="ivr">A menu</option>
        </Select>

        {!!source && (
          <Select
            value={form.operator_id ?? ''}
            disabled={!canEdit}
            onChange={(e) =>
              setForm((f: any) => ({ ...f, operator_id: e.target.value ? Number(e.target.value) : null }))
            }
          >
            <option value="">Choose...</option>
            {options.map((o: any) => (
              <option key={o.id} value={o.id}>
                {label(o)}
              </option>
            ))}
          </Select>
        )}
      </div>
    </Field>
  );
}
