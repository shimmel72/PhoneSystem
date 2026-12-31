import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, setToken, qs } from '../lib/api';
import { useAuth, ROLE_LABEL } from '../lib/auth';
import { may, onlyWhatMay } from '../lib/may';
import { useTenant, useTenantParam } from '../lib/tenant';
import { del, patch, post, put, useAction } from '../lib/hooks';
import {
  Badge, Button, Card, CardHeader, cx, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal, PageHeader,
  Select, StatusDot, Toggle, useToast, type Column,
} from '../components/ui';
import { currentZone, dateTime, duration, relative } from '../lib/format';
import { MfaEnrolment } from '../components/MfaEnrolment';
import { OwnBackupCodes } from '../components/two-step';
import { SmsFactor } from '../components/SmsFactor';
import { zoneLabel, zonesFor } from '../lib/timezones';
import { ContractPanel } from '../components/account-closure';
import { SsoCard } from '../components/sso';
import { PlatformDirectoryCard, StaffDirectoryCard } from './StaffDirectory';
import { IntegrationsCard } from '../components/integrations';
import { ConnectedServicesCard, ConnectorAppsCard } from '../components/connected-services';
import { TeamsAppCard, TeamsPresenceCard } from '../components/teams-app';
import { CalendarsCard, OwnCalendarAppCard } from '../components/calendars';
import { MediaLibrary } from '../components/media-picker';
import { MaintenanceCard } from '../components/maintenance';
import { SoftphoneSettingsCard } from '../components/softphone';
import { PersonalPortalCard } from '../components/personal-portal';
import { RingNoticeCard } from '../components/RingNotice';
import { CallingBrowsersCard, CallingBrowsersSettings } from '../components/calling-browsers';
import { ChatSettingsCard } from '../components/chat/settings';
import { PresenceSettingsCard } from '../components/presence';

/**
 * Settings, in tabs.
 *
 * One column of cards had grown to nine, and the page had stopped being a
 * place you go to change something -- it was a place you scroll through
 * looking for it. Worse, the order was arbitrary: your own password sat above
 * the company's opening hours, which sat above the switch's Asterisk version,
 * and nothing said which of those was yours to change.
 *
 * The tabs are drawn along the line of *whose setting is this*, because that
 * is the question somebody actually has:
 *
 *   You        your profile, your timezone, your password. Everybody has
 *              these and nobody else's are here.
 *   Account    the company record and the people we deal with.
 *   Calls      how calls behave for the whole account -- opening hours, and
 *              the cap on how many times one may be handed on.
 *   Branding   what a reseller's customers see. Only a reseller has one.
 *   System     mail delivery, the switch, the generated config, the API.
 *              Read-mostly, and none of it is a customer's business.
 *
 * Which tabs exist depends on the role, so nobody is shown a tab that would be
 * empty -- an empty tab is worse than a missing one, because it reads as
 * something being broken.
 */
export function Settings() {
  const { user, isCustomer, isReseller, isSuper, isPlatform, canEdit } = useAuth();
  const { current, switchable } = useTenant();
  const params = useTenantParam();
  const toast = useToast();
  const [configKind, setConfigKind] = useState<'pjsip' | 'dialplan'>('dialplan');

  const tenantId = isCustomer ? user?.tenant_id : current?.id;
  const isPlainUser = user?.role === 'customer_user';

  const { data: tenant } = useQuery({
    queryKey: ['tenant', tenantId],
    queryFn: () => api<any>(`/tenants/${tenantId}`),
    enabled: !!tenantId,
  });

  const tabs = [
    { id: 'you', label: 'You', show: true },
    { id: 'account', label: 'Account', show: !!tenant },
    { id: 'calls', label: 'Calls', show: !!tenant && !isPlainUser && may('GET /api/tenants/:id/hours') },
    { id: 'integrations', label: 'Integrations', show: !!tenant && !isPlainUser && (canEdit || isPlatform) && may('GET /api/integrations') },
    { id: 'branding', label: 'Branding', show: isReseller || isSuper },
    { id: 'system', label: 'System', show: !isPlainUser },
  ].filter((t) => t.show);

  // Named in the address by what sends somebody here: an email, a service they come back from.
  const [address] = useSearchParams();
  const [tab, setTab] = useState(address.get('tab') ?? 'you');
  // The account tabs disappear when a reseller steps out of a customer. Left
  // on one of them the page would render nothing at all, which reads as a
  // broken screen rather than as a tab that no longer applies.
  const active = tabs.some((t) => t.id === tab) ? tab : 'you';

  const { data: config, isLoading: configLoading } = useQuery({
    queryKey: ['config', configKind, params],
    queryFn: () => api<string>(`/system/config/${configKind}${qs(params)}`, { raw: true }),
    enabled: !!tenantId && !isPlainUser && active === 'system' && may('GET /api/system/config/:kind'),
  });

  return (
    <>
      <PageHeader
        title="Settings"
        subtitle={
          switchable && current
            ? `Your profile, and how ${current.name} is set up`
            : 'Your profile, your account, and how the switch is configured'
        }
      />

      <div className="mb-4 flex flex-wrap gap-1 rounded-lg border border-slate-200 bg-white p-1 dark:border-neutral-800 dark:bg-neutral-900">
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={cx(
              'rounded-md px-3 py-1.5 text-sm font-medium transition',
              active === t.id
                ? 'bg-brand-600 text-white'
                : 'text-slate-600 hover:bg-slate-100 dark:text-neutral-400 dark:hover:bg-neutral-800',
            )}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="grid gap-4 lg:grid-cols-2 [&>*]:min-w-0">
        {active === 'you' && (
          <>
            <ProfileCard />
            <TimeZoneCard />
            <RingNoticeCard />
            <TeamsPresenceCard />
            <CalendarsCard />
            <CallingBrowsersCard />
            <PasswordCard />
            <SecondFactorCard />
          </>
        )}

        {active === 'account' && tenant && (
          <>
            <Card className="lg:col-span-2">
              <CardHeader
                title="Account details"
                subtitle={
                  isCustomer
                    ? 'Contact information we use for billing and support'
                    : `Company record for ${tenant.name}`
                }
              />
              {/* Billing changes the address and who is billed, and no phone settings. */}
              <AccountForm tenant={tenant} canEdit={canEdit || (isPlatform && may('PATCH /api/tenants/:id'))} />
            </Card>
            {/* Upstream records the contract and closes the account; the
                account's own administrator reads both. A plain user sees
                neither -- it is not theirs to act on. */}
            {!isPlainUser && (
              <Card className="lg:col-span-2">
                <CardHeader
                  title="Status and contract"
                  subtitle={
                    isCustomer
                      ? 'What your account is on, as your provider has recorded it'
                      : 'Whether the account is in service, and the contract it was sold on'
                  }
                />
                <ContractPanel
                  key={`${tenant.id}-${tenant.status}`}
                  tenant={tenant}
                  canEdit={canEdit && !isCustomer && may('PATCH /api/tenants/:id#contract_start')}
                  canCancel={canEdit && !isCustomer && may('POST /api/tenants/:id/cancel')}
                />
              </Card>
            )}
            {may('GET /api/contacts') && <ContactsCard tenant={tenant} canEdit={canEdit} />}
            {/* The account's own identity provider: its administrators' to set up. */}
            {canEdit && !isPlainUser && (isSuper || !isPlatform) && <SsoCard params={params} />}
            {/* Entra or Okta adding and switching off people: the administrators' to set up, the provider's to read and switch off. */}
            {!isPlainUser && may('GET /api/staff-directory') && <StaffDirectoryCard key={`directory-${tenant.id}`} params={params} />}
          </>
        )}

        {active === 'calls' && tenant && (
          <>
            <Card className="lg:col-span-2">
              <CardHeader
                title="Opening hours and night mode"
                subtitle="When the office is open, where calls go when it is not, and the switch to close early"
              />
              <HoursCard tenant={tenant} canEdit={canEdit} />
            </Card>
            <Card className="lg:col-span-2">
              <CardHeader
                title="Loop protection"
                subtitle="A cap on how many times one call may be handed between menus, groups and queues"
              />
              <LoopProtectionCard tenant={tenant} canEdit={canEdit} />
            </Card>
            {may('GET /api/users/personal-portal') && <Card className="lg:col-span-2">
              <CardHeader
                title="A web page for people who only have a phone"
                subtitle="Their own line, voicemail, calls and recordings in a web browser, and nothing else of the account's"
              />
              <PersonalPortalCard tenant={tenant} canEdit={canEdit} />
            </Card>}
            <Card className="lg:col-span-2">
              <CardHeader
                title="Browser phone"
                subtitle="Calling from the portal in a web browser, for the people you choose"
              />
              <SoftphoneSettingsCard tenant={tenant} canEdit={canEdit} />
            </Card>
            {may('GET /api/calling-browsers/account') && <Card className="lg:col-span-2">
              <CardHeader
                title="Calling from web pages"
                subtitle="A press on a number on any page, in the browser of whoever connects theirs"
              />
              <CallingBrowsersSettings key={tenant.id} tenant={tenant} canEdit={canEdit} />
            </Card>}
            {/* Draws nothing for a customer until it is available to them. */}
            {may('GET /api/chat/settings') && <ChatSettingsCard key={`chat-${tenant.id}`} tenantId={tenant.id} className="lg:col-span-2" />}
            {may('GET /api/presence/settings') && <PresenceSettingsCard key={`presence-${tenant.id}`} tenantId={tenant.id} className="lg:col-span-2" />}
            <Card className="lg:col-span-2">
              <CardHeader
                title="Phone codes"
                subtitle="Star codes anybody on the account can dial from a desk phone or the app"
              />
              <FeatureCodesCard tenant={tenant} canEdit={canEdit} />
            </Card>
            <Card className="lg:col-span-2">
              <CardHeader
                title="Hold music and prompts"
                subtitle="Your own recordings for queues, menus, calls on hold and after hours. Converted to what the phones play when you upload them."
              />
              <MediaLibrary params={isCustomer ? {} : { tenantId: tenant.id }} canEdit={canEdit} />
            </Card>
          </>
        )}

        {/* API keys and webhooks: the account's own administrators', or staff to revoke. */}
        {active === 'integrations' && tenant && (
          <>
            {may('GET /api/connectors') && <ConnectedServicesCard key={`${tenant.id}`} params={params} />}
            {may('GET /api/connectors/teams') && <TeamsAppCard key={`teams-${tenant.id}`} params={params} />}
            {may('GET /api/connectors/calendar-apps') && <OwnCalendarAppCard key={`calendars-${tenant.id}`} params={params} />}
            <IntegrationsCard params={params} />
          </>
        )}

        {active === 'branding' && (isSuper ? <PlatformBrandingCard /> : <BrandingCard />)}

        {active === 'system' && (
          <>
            {canEdit && may('POST /api/system/reload') && <ApplyCard />}
            {/* The mail card asks an endpoint that answers staff only, so a
                customer administrator was shown a card that could only fail. */}
            {(canEdit || isPlatform) && !isCustomer && may('GET /api/system/mail') && <MailCard />}
            {isPlatform && may('GET /api/system/mail/returned') && <ReturnedMailCard />}
            {isPlatform && <SwitchCard />}
            {isSuper && <PlatformOptionsCard />}
            {isSuper && <ConnectorAppsCard />}
            {isPlatform && may('GET /api/platform/directory') && <PlatformDirectoryCard />}
            {(isSuper || user?.role === 'reseller_admin') && <MaintenanceCard />}

            {tenantId && may('GET /api/system/config/:kind') && (
              <Card className="lg:col-span-2">
                <CardHeader
                  title="Generated Asterisk configuration"
                  subtitle="What your settings produce on the switch — read-only"
                  action={
                    <div className="flex gap-2">
                      <Select
                        aria-label="Which file"
                        value={configKind}
                        onChange={(e) => setConfigKind(e.target.value as any)}
                        className="py-1.5 text-xs"
                      >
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

            <Card className="lg:col-span-2">
              <CardHeader
                title="API access"
                subtitle="The portal talks to the same REST API you can automate against"
              />
              <div className="space-y-3 p-5 text-sm text-slate-600 dark:text-neutral-400">
                <p>
                  Every screen here is a client of{' '}
                  <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs dark:bg-neutral-800">/api</code>,
                  authenticated with a bearer token and scoped by your role ({ROLE_LABEL[user!.role]}).
                </p>
                <pre className="overflow-x-auto rounded-lg bg-slate-900 p-4 font-mono text-[11px] text-slate-100">
{`curl ${location.origin}/api/dashboard \\
  -H "Authorization: Bearer <your token>"`}
                </pre>
              </div>
            </Card>
          </>
        )}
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
/**
 * Apply changes to the switch, now, for whoever just made them.
 *
 * The switch takes changes on its own within a minute. This is the same act
 * at the press of a button, by any administrator: the files are written and
 * only the modules that changed are reloaded, gracefully, so calls in
 * progress carry on. The answer says what was written and reloaded -- or
 * that the files could not be written first, when the apply unit is not
 * installed on the host, in which case the switch re-reads what it has.
 */
function ApplyCard() {
  const [result, setResult] = useState<any>(null);
  const apply = useAction({
    request: () => post('/system/reload'),
    success: (d: any) => d?.message ?? 'Applied',
    tone: (d: any) => (d?.ok ? 'good' : 'warning'),
    // The action hands back the unwrapped answer; kept on the card as well
    // as in the toast, because the toast is gone before the reload list has
    // been read.
    onDone: (data: any) => setResult(data?.data ?? data ?? null),
  });
  return (
    <Card className="lg:col-span-2">
      <CardHeader
        title="Apply changes to the switch"
        subtitle="Changes reach the switch on their own within a minute. This does it now, without dropping calls in progress."
        action={
          <Button needs="POST /api/system/reload" variant="primary" disabled={apply.isPending} onClick={() => apply.mutate(undefined)}>
            {apply.isPending ? 'Applying…' : 'Apply now'}
          </Button>
        }
      />
      <div className="space-y-2 p-5 text-sm">
        <ErrorNote error={apply.error} />
        {result && (
          <>
            <p className={result.ok ? 'text-slate-700 dark:text-neutral-300' : 'text-amber-700 dark:text-amber-400'}>
              {result.message}
            </p>
            {result.note && <p className="text-xs text-slate-500 dark:text-neutral-400">{result.note}</p>}
            {Array.isArray(result.reloads) && result.reloads.length > 0 && (
              <ul className="text-xs text-slate-500 dark:text-neutral-400">
                {result.reloads.map((r: any) => (
                  <li key={r.command}>
                    <code>{r.command}</code> — {r.ok ? 'reloaded' : `refused: ${r.detail}`}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </Card>
  );
}

function SwitchCard() {
  const { data, isLoading } = useQuery({
    queryKey: ['pbx-status'],
    queryFn: () => api<any>('/system/status'),
    refetchInterval: 30_000,
  });

  const rows: [string, React.ReactNode][] = [
    ['Asterisk version', data?.version ?? <span className="text-slate-400">{data?.version_error ?? 'not reported'}</span>],
    ['Manager (AMI) version', data?.ami_version ?? '—'],
    ['Connected to', data?.endpoint ?? '—'],
    ['Driver', data?.driver === 'ami' ? 'Live AMI' : 'Simulated'],
    ['Up for', data?.uptime_seconds != null ? duration(data.uptime_seconds) : '—'],
    ['Last reload', data?.reloaded ?? '—'],
    [
      'Call records',
      data?.cdr_enabled == null ? '—' : data.cdr_enabled
        ? 'Enabled on the switch'
        : <span className="text-rose-600 dark:text-rose-400">Disabled — no call history or invoices</span>,
    ],
    ['Realtime config', data?.realtime_enabled == null ? '—' : data.realtime_enabled ? 'On' : 'Off (generated files)'],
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

type ReturnedMail = {
  driver: string;
  amazon: { url: string; topic: string; confirmed_at: string | null; last_at: string | null };
  telnyx: { url: string; key: boolean; last_at: string | null };
  addresses: { id: number; address: string; kind: string; source: string; detail: string; created_at: string; used_for: { what: string; account: string }[] }[];
};

const USED_FOR: Record<string, string> = { 911: '911 notices', billing: 'Billing', user: 'User' };

/** The address to paste at Amazon or Telnyx. */
function PasteThere({ url }: { url: string }) {
  if (!url) return <p className="text-sm text-amber-700 dark:text-amber-400">Set PUBLIC_BASE_URL on the server first.</p>;
  return <code className="block break-all rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-700 dark:bg-neutral-900 dark:text-neutral-300">{url}</code>;
}

/**
 * Mail that came back. Amazon and Telnyx accept every message and find out
 * later that the address is bad, and say so only if they are asked to.
 */
function ReturnedMailCard() {
  const { data } = useQuery({ queryKey: ['returned-mail'], queryFn: () => api<ReturnedMail>('/system/mail/returned') });
  const [typed, setTyped] = useState<string | null>(null);
  const topic = typed ?? data?.amazon.topic ?? '';
  const save = useAction({
    request: () => put('/system/mail/amazon-topic', { topic }),
    invalidate: [['returned-mail']],
    success: 'Saved',
    onDone: () => setTyped(null),
  });
  const clear = useAction({
    request: (id: number) => post(`/system/mail/returned/${id}/clear`),
    invalidate: [['returned-mail'], ['tenants'], ['collections-account']],
    success: 'Taken off the list',
  });
  if (!data) return null;
  const { amazon, telnyx } = data;
  const columns: Column<ReturnedMail['addresses'][number]>[] = [
    { key: 'address', header: 'Address', render: (r) => <span className="block min-w-44 break-all font-medium">{r.address}</span> },
    { key: 'what', header: 'What happened', render: (r) => (
      <div className="max-w-md">
        <Badge tone="warning">{r.kind === 'complaint' ? 'Marked as spam' : 'Came back'}</Badge>
        <p className="mt-1 break-words text-xs text-slate-500 dark:text-neutral-400">{r.detail || 'No reason given'}</p>
      </div>
    ) },
    { key: 'used', header: 'Used for', render: (r) => r.used_for.length
      ? <ul>{r.used_for.map((u, i) => <li key={i}>{USED_FOR[u.what]}{u.account && `, ${u.account}`}</li>)}</ul>
      : <span className="text-slate-500 dark:text-neutral-400">Nothing now</span> },
    { key: 'when', header: 'Last time', render: (r) => <span className="whitespace-nowrap">{dateTime(r.created_at)}</span> },
    { key: 'do', header: '', render: (r) => <Button needs="POST /api/system/mail/returned/:id/clear" size="sm" disabled={clear.isPending} onClick={() => clear.mutate(r.id)}>Clear</Button> },
  ];
  return (
    <Card className="lg:col-span-2">
      <CardHeader title="Mail that came back" subtitle="Addresses that refused an email or marked one as spam. The portal still sends to them." />
      <div className="space-y-3 p-5">
        {(data.driver === 'ses' || amazon.topic) && (
          <div className="space-y-3">
            <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
              Amazon
              <Badge tone={amazon.confirmed_at ? 'good' : 'neutral'}>{!amazon.topic ? 'Not set up' : amazon.confirmed_at ? 'Connected' : 'Waiting for Amazon'}</Badge>
              {amazon.last_at && <span className="text-xs font-normal text-slate-500 dark:text-neutral-400">Last notice {dateTime(amazon.last_at)}</span>}
            </p>
            <ErrorNote error={save.error} />
            <div className="flex flex-wrap items-end gap-2">
              <Field label="SNS topic" hint="Save it before you add the address below to the topic" className="min-w-0 flex-1 basis-72">
                <Input value={topic} onChange={(e) => setTyped(e.target.value)} placeholder="arn:aws:sns:us-east-2:123456789012:mail-bounces" />
              </Field>
              <Button needs="PUT /api/system/mail/amazon-topic" className="mb-5" disabled={save.isPending || topic.trim() === amazon.topic} onClick={() => save.mutate(undefined)}>Save</Button>
            </div>
            <PasteThere url={amazon.url} />
            <p className="text-xs text-slate-500 dark:text-neutral-400">The steps are in docs/amazon-ses.md.</p>
          </div>
        )}
        {data.driver === 'telnyx' && (
          <div className="space-y-3">
            <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
              Telnyx
              <Badge tone={telnyx.last_at ? 'good' : 'neutral'}>{telnyx.last_at ? 'Connected' : 'Nothing received yet'}</Badge>
              {telnyx.last_at && <span className="text-xs font-normal text-slate-500 dark:text-neutral-400">Last notice {dateTime(telnyx.last_at)}</span>}
            </p>
            {!telnyx.key && <p className="text-sm text-amber-700 dark:text-amber-400">Set TELNYX_PUBLIC_KEY on the server first. Without it every notice is refused.</p>}
            <PasteThere url={telnyx.url} />
            <p className="text-xs text-slate-500 dark:text-neutral-400">The steps are in docs/telnyx-email.md.</p>
          </div>
        )}
        {data.driver !== 'ses' && data.driver !== 'telnyx' && !amazon.topic && (
          <p className="text-sm text-slate-600 dark:text-neutral-400">Your mail server says at once when it refuses an address. A message returned later goes to the mailbox in MAIL_FROM.</p>
        )}
      </div>
      <DataTable columns={columns} rows={data.addresses} rowKey={(r) => r.id} paginate="returned-mail" empty="No address is refusing mail" />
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
  // Which transport, and why, before anything is sent. "Still using SES" is
  // a thing this card says, not a thing a refusal from SES implies.
  const { data: mail } = useQuery({
    queryKey: ['mail-transport'],
    queryFn: () => api<any>('/system/mail'),
  });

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
        {mail && (
          <dl className="rounded-lg border border-slate-200 px-3 py-2.5 text-xs dark:border-neutral-800">
            <div className="flex flex-wrap justify-between gap-x-4 gap-y-1">
              <dt className="text-slate-500 dark:text-neutral-400">Sending through</dt>
              <dd className="font-medium text-slate-800 dark:text-neutral-200">{mail.via}</dd>
            </div>
            <div className="mt-1 flex flex-wrap justify-between gap-x-4 gap-y-1">
              <dt className="text-slate-500 dark:text-neutral-400">Because</dt>
              <dd className="text-right text-slate-700 dark:text-neutral-300">{mail.why}</dd>
            </div>
            <p className="mt-1.5 text-slate-500 dark:text-neutral-400">
              Read from the server as it is running now. A change to the server's environment file takes
              effect at the next restart.
            </p>
          </dl>
        )}
        {may('POST /api/system/mail/test') && (
          <p className="text-sm text-slate-600 dark:text-neutral-400">
            Sends a test message to <strong>{user?.email}</strong>. It can only go to you.
          </p>
        )}
        <Button needs="POST /api/system/mail/test" variant="primary" disabled={send.isPending} onClick={() => send.mutate(undefined)}>
          {send.isPending ? 'Sending…' : 'Send a test email'}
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
          user?.is_staff ? ['Reseller', user.reseller?.name ?? 'Platform'] : ['Provider', user?.brand?.name],
          ['Account', user?.tenant?.name ?? '—'],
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
export function TimeZoneCard() {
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
              className="text-brand-600 hover:underline dark:text-brand-400"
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
          {save.isPending ? 'Saving…' : 'Save'}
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

export function PasswordCard({ note }: { note?: string } = {}) {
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
      <CardHeader title="Change password" subtitle={note} />
      <div className="space-y-4 p-5">
        <ErrorNote error={change.error} />
        <Field label="Current password">
          <Input
            type="password"
            value={form.current_password}
            onChange={(e) => setForm((f) => ({ ...f, current_password: e.target.value }))}
          />
        </Field>
        <Field label="New password" hint="At least 12 characters, and not a common one. Three or four unrelated words do well.">
          <Input
            type="password"
            value={form.new_password}
            onChange={(e) => setForm((f) => ({ ...f, new_password: e.target.value }))}
          />
        </Field>
        <Button
          variant="primary"
          disabled={change.isPending || form.new_password.length < 12}
          onClick={() => change.mutate(undefined)}
        >
          Update password
        </Button>
      </div>
    </Card>
  );
}

/**
 * The second factor, and where this account is signed in.
 *
 * Voluntary here for everybody, and not removable by anyone whose account can
 * reach health information -- the server refuses that, and the button says so
 * rather than letting somebody find out from a 403.
 */
export function SecondFactorCard() {
  const { user } = useAuth();
  const [enrolling, setEnrolling] = useState(false);
  const [password, setPassword] = useState('');
  const me = useQuery({ queryKey: ['me'], queryFn: () => api<{ user: any }>('/auth/me') });
  const sessions = useQuery({
    queryKey: ['sessions'],
    queryFn: () =>
      api<{ data: any[]; limits: { idle_minutes: number; max_hours: number } }>(
        '/auth/sessions',
        // The limits ride alongside the list, so the whole payload is wanted.
        { envelope: true },
      ),
  });
  // Browsers that will not be asked for a code. Only meaningful with an
  // authenticator on, and the server refuses the route without one.
  const devices = useQuery({
    queryKey: ['trusted-devices'],
    queryFn: () => api<{ data: any[]; days: number }>('/auth/devices', { envelope: true }),
    enabled: Boolean(me.data?.user?.mfa_enabled),
  });
  const on = Boolean(me.data?.user?.mfa_enabled);
  const required = Boolean(me.data?.user?.mfa_required);
  // The other channel. `available` is the platform's answer rather than this
  // account's: offering "text me a code" on a deployment with no SMS provider
  // is offering a button that fails at the worst moment.
  const smsOn = Boolean(me.data?.user?.mfa_sms_enabled);
  const smsAvailable = Boolean(me.data?.user?.mfa_sms_available);
  const [smsPassword, setSmsPassword] = useState('');

  const disable = useAction({
    request: () => post('/auth/mfa/disable', { password }),
    success: 'Authenticator removed',
    onDone: () => {
      setPassword('');
      me.refetch();
    },
  });

  const removeSms = useAction({
    request: () => post('/auth/mfa/sms/remove', { password: smsPassword }),
    success: 'That number will no longer receive codes',
    onDone: () => {
      setSmsPassword('');
      me.refetch();
    },
  });

  const endOthers = useAction({
    request: () => post('/auth/sessions/end-others', {}),
    success: 'Every other session ended',
    onDone: () => sessions.refetch(),
  });

  const forget = useAction({
    request: (d: any) => del(`/auth/devices/${d.id}`),
    success: 'That browser will be asked for a code',
    onDone: () => devices.refetch(),
  });

  const forgetAll = useAction({
    request: () => post('/auth/devices/forget-all', {}),
    success: 'Every browser will be asked for a code',
    onDone: () => devices.refetch(),
  });

  return (
    <Card>
      <CardHeader
        title="Two-factor authentication"
        subtitle={
          on || smsOn ? 'On for this login' : 'A code as well as your password'
        }
      />
      <div className="space-y-4 p-5">
        {enrolling ? (
          <MfaEnrolment
            onDone={() => {
              setEnrolling(false);
              me.refetch();
            }}
          />
        ) : on ? (
          <>
            <p className="text-sm text-slate-600 dark:text-neutral-300">
              Signing in on a new browser asks for a code from your authenticator app.
            </p>
            {/* No removal form where it is required. The server refuses it
                either way, and a button whose only outcome is a 403 reads as
                the portal being broken rather than as a policy — so the rule
                is stated instead, in the server's own words for it. */}
            {required ? (
              <p className="text-sm text-slate-500 dark:text-neutral-400">
                {me.data?.user?.mfa_required_reason} It cannot be removed.
              </p>
            ) : (
              <>
                <ErrorNote error={disable.error} />
                <Field label="Password" hint="Needed to remove it">
                  <Input
                    type="password" value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </Field>
                <Button
                  disabled={disable.isPending || password.length < 1}
                  onClick={() => disable.mutate(undefined)}
                >
                  Remove the authenticator
                </Button>
              </>
            )}
          </>
        ) : (
          <>
            <p className="text-sm text-slate-600 dark:text-neutral-300">
              A stolen password is enough to sign in as {user?.name ?? 'you'} today. This makes it
              not enough.
            </p>
            <Button variant="primary" onClick={() => setEnrolling(true)}>
              Set up an authenticator app
            </Button>
          </>
        )}

        {/* The other channel, offered under the app rather than beside it --
            the order on the page is the order they should be chosen in. */}
        {smsAvailable && !enrolling ? (
          <div className="border-t border-slate-200 pt-4 dark:border-neutral-800">
            <div className="mb-2 text-sm font-medium">
              A code by text {smsOn ? '' : '(optional)'}
            </div>
            {smsOn ? (
              <div className="space-y-3">
                <p className="text-sm text-slate-600 dark:text-neutral-300">
                  Codes can be texted to {me.data?.user?.mfa_sms_masked}.
                </p>
                <ErrorNote error={removeSms.error} />
                <Field label="Password" hint="Needed to remove the number">
                  <Input
                    type="password" value={smsPassword}
                    onChange={(e) => setSmsPassword(e.target.value)}
                  />
                </Field>
                <Button
                  disabled={removeSms.isPending || smsPassword.length < 1}
                  onClick={() => removeSms.mutate(undefined)}
                >
                  Remove the number
                </Button>
              </div>
            ) : (
              <SmsFactor masked="" onChanged={() => me.refetch()} />
            )}
          </div>
        ) : null}

        {(on || smsOn) && !enrolling ? <OwnBackupCodes byText={!on} /> : null}

        {on && devices.data?.data?.length ? (
          <div className="border-t border-slate-200 pt-4 dark:border-neutral-800">
            <div className="mb-1 text-sm font-medium">Browsers that skip the code</div>
            {/* The expiry is shown rather than left implicit. Being asked for a
                code one morning after weeks of not being asked reads as a bug
                unless somebody was told when the trust runs out. */}
            <p className="mb-2 text-xs text-slate-500 dark:text-neutral-400">
              Each is remembered for {devices.data.days ?? 30} days from when you ticked the box.
              Signing out does not forget one; changing your password does.
            </p>
            <ul className="space-y-2 text-sm text-slate-600 dark:text-neutral-300">
              {devices.data.data.map((d: any) => (
                <li key={d.id} className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate font-mono text-xs">{d.label || 'Unknown browser'}</div>
                    <div className="text-xs text-slate-400 dark:text-neutral-500">
                      {d.ip ? `${d.ip} — ` : ''}until {relative(d.expires_at)}
                      {d.last_used_at ? `, last used ${relative(d.last_used_at)}` : ''}
                    </div>
                  </div>
                  <Button disabled={forget.isPending} onClick={() => forget.mutate(d)}>
                    Forget
                  </Button>
                </li>
              ))}
            </ul>
            <ErrorNote error={forget.error ?? forgetAll.error} />
            <Button
              className="mt-3"
              disabled={forgetAll.isPending}
              onClick={() => forgetAll.mutate(undefined)}
            >
              Forget every browser
            </Button>
          </div>
        ) : null}

        {sessions.data?.data?.length ? (
          <div className="border-t border-slate-200 pt-4 dark:border-neutral-800">
            <div className="mb-1 text-sm font-medium">Where you are signed in</div>
            {/* The limits, said plainly.
                A timeout nobody was told about is indistinguishable from a
                bug: being signed out at four o'clock reads as the portal
                having dropped you, and the person it happens to files a
                ticket rather than shrugging. */}
            <p className="mb-2 text-xs text-slate-500 dark:text-neutral-400">
              {[
                sessions.data?.limits?.idle_minutes
                  ? `Signed out after ${sessions.data.limits.idle_minutes} minutes without activity`
                  : null,
                sessions.data?.limits?.max_hours
                  ? `and after ${sessions.data.limits.max_hours} hours either way`
                  : null,
              ]
                .filter(Boolean)
                .join(' ') || 'This session has no time limit set.'}
              .
            </p>
            <ul className="space-y-1 text-sm text-slate-600 dark:text-neutral-300">
              {sessions.data.data.map((s: any, i: number) => (
                <li key={i}>
                  {s.current ? 'This browser' : s.audience} — {s.ip || 'unknown address'}, last used{' '}
                  {relative(s.last_seen_at)}
                </li>
              ))}
            </ul>
            {sessions.data.data.length > 1 && (
              <Button className="mt-3" onClick={() => endOthers.mutate(undefined)}>
                Sign out everywhere else
              </Button>
            )}
          </div>
        ) : null}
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
  });

  const save = useAction({
    request: () => patch(`/tenants/${tenant.id}`, onlyWhatMay('PATCH /api/tenants/:id', form)),
    invalidate: [['tenant', tenant.id], ['tenants']],
    success: 'Account details saved',
  });
  // Support and Billing each change some of these and read the rest.
  const off = (field: string) => !canEdit || !may(`PATCH /api/tenants/:id#${field}`);

  return (
    <div className="space-y-4 p-5">
      <ErrorNote error={save.error} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Billing email">
          <Input
            type="email"
            value={form.billing_email}
            disabled={off('billing_email')}
            onChange={(e) => setForm((f) => ({ ...f, billing_email: e.target.value }))}
          />
        </Field>
        <Field label="Main phone">
          <Input value={form.phone} disabled={off('phone')} onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))} />
        </Field>
        <Field label="Address">
          <Input value={form.address} disabled={off('address')} onChange={(e) => setForm((f) => ({ ...f, address: e.target.value }))} />
        </Field>
        <Field
          label="Time zone"
          hint="What everyone on this account sees times in, unless they have set their own"
        >
          <Select
            value={form.timezone}
            disabled={off('timezone')}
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
            disabled={off('emergency_notify')}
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
            disabled={off('voicemail_retention_days')}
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

        <OperatorField form={form} setForm={setForm} tenant={tenant} canEdit={!off('operator_type')} />
      </div>


      <dl className="grid gap-3 border-t border-slate-200 pt-4 text-sm sm:grid-cols-3 dark:border-neutral-800">
        {[
          ['SIP domain', tenant.sip_domain],
          ['Plan', tenant.plan_name ?? 'None'],
          ['Concurrent calls', tenant.max_channels],
          ['Support email', tenant.support_email],
          ['Support phone', tenant.support_phone],
          ['Provider', tenant.provider_name],
        ].map(([k, v]) => (
          <div key={k as string}>
            <dt className="text-xs text-slate-500 dark:text-neutral-400">{k}</dt>
            <dd className="text-slate-900 dark:text-neutral-100">{v || '—'}</dd>
          </div>
        ))}
      </dl>

      {canEdit && (
        <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
          {save.isPending ? 'Saving…' : 'Save account details'}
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
    success: 'Branding updated — your customers see this immediately',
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
        <ResellerLogo resellerId={user!.reseller_id!} />
      </div>
    </Card>
  );
}

/**
 * Platform switches for what customers are sent and offered. Each is off
 * until the operator turns it on, because each is something customers would
 * start receiving.
 */
function PlatformOptionsCard() {
  const { data } = useQuery({
    queryKey: ['platform-options'],
    queryFn: () =>
      api<{ port_status_emails: boolean; signup_enabled: boolean; signup_reseller_id: number | null }>('/onboarding/options'),
  });
  const { data: resellers = [] } = useQuery({ queryKey: ['resellers'], queryFn: () => api<any[]>('/resellers') });
  const save = useAction({
    request: (body: any) => put('/onboarding/options', body),
    invalidate: [['platform-options']],
    success: 'Saved',
  });
  if (!data) return null;
  return (
    <Card className="lg:col-span-2">
      <CardHeader title="Customer notices" subtitle="What customers are emailed. Off until you turn it on." />
      <div className="space-y-3 p-5">
        <Toggle
          checked={data.port_status_emails}
          onChange={(v) => save.mutate({ port_status_emails: v })}
          label="Email an account's administrators each time a number transfer (port) changes stage"
        />
        <div className="space-y-2 border-t border-slate-200 pt-3 dark:border-neutral-800">
          <Field
            label="New self-service sign-ups belong to"
            hint="A business that opens an account itself is placed under this reseller, as a trial that cannot call outside numbers until you verify it under Traceback & trust."
          >
            <Select
              value={data.signup_reseller_id ?? ''}
              onChange={(e) => e.target.value && save.mutate({ signup_reseller_id: Number(e.target.value) })}
            >
              <option value="">Choose…</option>
              {resellers.map((r: any) => (
                <option key={r.id} value={r.id}>
                  {r.brand_name || r.name}
                </option>
              ))}
            </Select>
          </Field>
          <Toggle
            checked={data.signup_enabled}
            onChange={(v) => save.mutate({ signup_enabled: v })}
            label="Let businesses open an account themselves (an “Open an account” link on the sign-in page)"
          />
        </div>
        <SupportOptions />
        <ErrorNote error={save.error} />
      </div>
    </Card>
  );
}

/** Where customers' requests for help go, and the public status page. */
function SupportOptions() {
  const { data } = useQuery({
    queryKey: ['support-settings'],
    queryFn: () => api<{ support_email: string; status_page_enabled: boolean }>('/support/settings'),
  });
  const [email, setEmail] = useState<string | null>(null);
  const save = useAction({
    request: (body: any) => put('/support/settings', body),
    invalidate: [['support-settings']],
    success: 'Saved',
  });
  if (!data) return null;
  return (
    <div className="space-y-3 border-t border-slate-200 pt-3 dark:border-neutral-800">
      <Field
        label="Support requests go to"
        hint="One or more addresses, separated by commas. Empty means ALERT_EMAIL. A wholesale reseller's own support address is told as well, for its customers."
      >
        <div className="flex gap-2">
          <Input value={email ?? data.support_email} onChange={(e) => setEmail(e.target.value)} placeholder="support@yourcompany.com" />
          <Button disabled={email === null || save.isPending} onClick={() => save.mutate({ support_email: email ?? '' })}>
            Save
          </Button>
        </div>
      </Field>
      <Toggle
        checked={data.status_page_enabled}
        onChange={(v) => save.mutate({ status_page_enabled: v })}
        label="Public status page at /status (portal, calling and phones, with uptime, from the watchdog's checks)"
      />
      <ErrorNote error={save.error} />
    </div>
  );
}

/** A picked file as base64, for the JSON upload routes. */
const fileAsBase64 = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

/**
 * A reseller's logo and the address their customers sign in at. The logo is
 * theirs to change; the address needs a DNS record and a certificate on the
 * server, so only the platform operator sets it.
 */
function ResellerLogo({ resellerId }: { resellerId: number }) {
  const { data } = useQuery({
    queryKey: ['reseller-brand', resellerId],
    queryFn: () => api<{ logo_url: string | null; custom_domain: string }>(`/branding/resellers/${resellerId}`),
  });
  const upload = useAction({
    request: async (file: File) => put(`/branding/resellers/${resellerId}/logo`, { data: await fileAsBase64(file) }),
    invalidate: [['reseller-brand', resellerId], ['me']],
    success: 'Logo uploaded',
  });
  const remove = useAction({
    request: () => del(`/branding/resellers/${resellerId}/logo`),
    invalidate: [['reseller-brand', resellerId], ['me']],
    success: 'Logo removed',
  });
  return (
    <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
      <Field label="Logo" hint="PNG or JPEG, up to 512 KB. Shown in the portal's corner and on your sign-in page.">
        <div className="flex flex-wrap items-center gap-3">
          {data?.logo_url && <img src={data.logo_url} alt="Your logo" className="h-10 max-w-[10rem] object-contain" />}
          <input
            type="file"
            accept="image/png,image/jpeg"
            onChange={(e) => e.target.files?.[0] && upload.mutate(e.target.files[0])}
            className="text-sm"
          />
          {data?.logo_url && (
            <Button size="sm" variant="ghost" onClick={() => remove.mutate(undefined)}>
              Remove
            </Button>
          )}
        </div>
      </Field>
      <ErrorNote error={upload.error || remove.error} />
      <p className="text-xs text-slate-500 dark:text-neutral-400">
        {data?.custom_domain
          ? `Your customers can sign in at https://${data.custom_domain}, which shows your logo and name.`
          : 'Your own sign-in address (for example portal.yourcompany.com) is set up by the platform operator; ask them.'}
      </p>
    </div>
  );
}

/**
 * The platform's own name, colour and tab icon -- one name for the portal,
 * the sign-in page, the authenticator app and the emails -- and the address
 * each reseller's customers sign in at.
 */
function PlatformBrandingCard() {
  const { data } = useQuery({
    queryKey: ['platform-brand'],
    queryFn: () =>
      api<{ name: string; shown_as: string; color: string; favicon: boolean; mfa_issuer_env: boolean; platform_name_env: string }>(
        '/branding',
      ),
  });
  const [form, setForm] = useState<{ name: string; color: string } | null>(null);
  const values = form ?? { name: data?.name ?? '', color: data?.color ?? '' };
  const save = useAction({
    request: () => put('/branding', { name: values.name, ...(values.color ? { color: values.color } : {}) }),
    invalidate: [['platform-brand'], ['brand']],
    success: 'Branding saved',
    onDone: () => setForm(null),
  });
  const favicon = useAction({
    request: async (file: File) => put('/branding/favicon', { data: await fileAsBase64(file) }),
    invalidate: [['platform-brand'], ['brand']],
    success: 'Tab icon uploaded',
  });
  const noFavicon = useAction({
    request: () => del('/branding/favicon'),
    invalidate: [['platform-brand'], ['brand']],
    success: 'Tab icon removed',
  });
  const { data: resellers = [] } = useQuery({ queryKey: ['resellers'], queryFn: () => api<any[]>('/resellers') });
  const [pick, setPick] = useState('');
  const [domain, setDomain] = useState('');
  const setDomainFor = useAction({
    request: () => put(`/branding/resellers/${pick}/domain`, { domain }),
    invalidate: [['resellers'], ['reseller-brand']],
    success: (d: any) => (d?.custom_domain ? `Sign-in address set to ${d.custom_domain}` : 'Sign-in address removed'),
  });
  if (!data) return null;
  const set = (p: Partial<{ name: string; color: string }>) => setForm({ ...values, ...p });

  return (
    <Card className="lg:col-span-2">
      <CardHeader
        title="Platform branding"
        subtitle="One name for the portal, the sign-in page, the authenticator app and every email the platform sends"
      />
      <div className="space-y-4 p-5">
        <ErrorNote error={save.error || favicon.error || noFavicon.error} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Platform name"
            hint={
              data.name
                ? undefined
                : `Not set, so the portal shows "${data.shown_as}" and emails ${
                    data.platform_name_env ? `"${data.platform_name_env}" (PLATFORM_NAME)` : '"Cloud Pathway"'
                  }, as before.`
            }
          >
            <Input value={values.name} maxLength={60} onChange={(e) => set({ name: e.target.value })} placeholder={data.shown_as} />
          </Field>
          <Field label="Colour" hint="Used for the initial when there is no icon">
            <div className="flex gap-2">
              <input
                type="color"
                value={values.color || '#3b82f6'}
                onChange={(e) => set({ color: e.target.value })}
                className="h-9.5 w-12 rounded-lg border border-slate-300 dark:border-neutral-700"
              />
              <Input value={values.color} onChange={(e) => set({ color: e.target.value })} placeholder="#3b82f6" />
            </div>
          </Field>
        </div>
        {data.mfa_issuer_env && (
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            MFA_ISSUER is set in server/.env, so authenticator apps keep using that label instead of this name.
          </p>
        )}
        <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
          Save branding
        </Button>

        <Field label="Tab icon" hint="PNG or ICO, up to 256 KB, square. Shown in the browser tab and beside the name.">
          <div className="flex flex-wrap items-center gap-3">
            {data.favicon && <img src={`/api/brand/favicon?v=${Date.now()}`} alt="Tab icon" className="h-8 w-8 object-contain" />}
            <input
              type="file"
              accept="image/png,image/x-icon,.ico"
              onChange={(e) => e.target.files?.[0] && favicon.mutate(e.target.files[0])}
              className="text-sm"
            />
            {data.favicon && (
              <Button size="sm" variant="ghost" onClick={() => noFavicon.mutate(undefined)}>
                Remove
              </Button>
            )}
          </div>
        </Field>

        <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-neutral-800">
          <p className="text-sm font-medium">A reseller&rsquo;s own sign-in address</p>
          <p className="text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
            Their customers sign in at this address and see the reseller&rsquo;s logo and name (the platform&rsquo;s name, for a
            reseller on Co-Op or revenue share). It needs a DNS record and a
            certificate on this server first: see docs/white-label.md. Leave it empty to remove it.
          </p>
          <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
            <Field label="Reseller">
              <Select
                value={pick}
                onChange={(e) => {
                  setPick(e.target.value);
                  setDomain(resellers.find((r: any) => String(r.id) === e.target.value)?.custom_domain ?? '');
                }}
              >
                <option value="">Choose…</option>
                {resellers.map((r: any) => (
                  <option key={r.id} value={r.id}>
                    {r.brand_name || r.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Address">
              <Input value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="portal.reseller.com" />
            </Field>
            <Button disabled={!pick || setDomainFor.isPending} onClick={() => setDomainFor.mutate(undefined)}>
              Save address
            </Button>
          </div>
          <ErrorNote error={setDomainFor.error} />
          {pick && <ResellerLogo resellerId={Number(pick)} />}
        </div>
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
/**
 * Its own card on the Calls tab, with its own save.
 *
 * It used to ride along inside the account form, which put a routing decision
 * under a heading about billing addresses -- and meant changing the cap
 * re-sent every contact field with it.
 */
/**
 * The codes, and the switch for the forwarding and do-not-disturb ones,
 * which are off until the account turns them on.
 */
function FeatureCodesCard({ tenant, canEdit }: { tenant: any; canEdit: boolean }) {
  const { isCustomer } = useAuth();
  const scoped = isCustomer ? {} : { tenantId: tenant.id };
  const { data } = useQuery({
    queryKey: ['feature-codes', tenant.id],
    queryFn: () => api<{ star_codes_enabled: boolean; codes: { code: string; what: string; available: boolean; group: string }[] }>(
      `/extensions/feature-codes${qs(scoped)}`,
    ),
  });
  const save = useAction({
    request: (on: boolean) => put(`/extensions/feature-codes${qs(scoped)}`, { star_codes_enabled: on }),
    invalidate: [['feature-codes', tenant.id]],
    success: (d: any) => (d.star_codes_enabled ? 'Forwarding and do-not-disturb codes are on' : 'Forwarding and do-not-disturb codes are off'),
  });
  if (!data) return <div className="p-5 text-sm text-slate-500">Loading…</div>;
  return (
    <div className="space-y-4 p-5">
      <ErrorNote error={save.error} />
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 dark:border-neutral-800 dark:bg-neutral-900">
        <p className="text-sm text-slate-700 dark:text-neutral-300">
          Forwarding (*72, *73) and do-not-disturb (*78, *79) codes are{' '}
          <strong>{data.star_codes_enabled ? 'on' : 'off'}</strong>. A forward set from a phone goes to outside numbers
          only, with the line&apos;s caller ID, and shows on the person&apos;s Forwarding tab.
        </p>
        {canEdit && (
          <Button disabled={save.isPending} onClick={() => save.mutate(!data.star_codes_enabled)}>
            {data.star_codes_enabled ? 'Turn them off' : 'Turn them on'}
          </Button>
        )}
      </div>
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
        {data.codes.map((c) => (
          <div key={c.code} className="contents">
            <dt className={`tnum font-medium ${c.available ? 'text-slate-800 dark:text-neutral-200' : 'text-slate-400 dark:text-neutral-600'}`}>
              {c.code}
            </dt>
            <dd className={c.available ? 'text-slate-600 dark:text-neutral-400' : 'text-slate-400 dark:text-neutral-600'}>
              {c.what}
              {!c.available && ' (not switched on)'}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function LoopProtectionCard({ tenant, canEdit }: { tenant: any; canEdit: boolean }) {
  const [form, setForm] = useState({
    max_hops: tenant.max_hops ?? 15,
    hop_limit_type: tenant.hop_limit_type ?? '',
    hop_limit_id: tenant.hop_limit_id ?? null,
  });

  const save = useAction({
    request: () => patch(`/tenants/${tenant.id}`, form),
    invalidate: [['tenant', tenant.id]],
    success: 'Loop protection saved',
  });

  return (
    <div className="space-y-4 p-5">
      <ErrorNote error={save.error} />
      <LoopProtection form={form} setForm={setForm} tenant={tenant} canEdit={canEdit} />
      {canEdit && (
        <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
          {save.isPending ? 'Saving…' : 'Save loop protection'}
        </Button>
      )}
    </div>
  );
}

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
    <div className="space-y-3">
      <div>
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
                  <option value="">Choose…</option>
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
            <option value="">Choose…</option>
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

const WEEKDAYS = [
  { id: 1, label: 'Monday' },
  { id: 2, label: 'Tuesday' },
  { id: 3, label: 'Wednesday' },
  { id: 4, label: 'Thursday' },
  { id: 5, label: 'Friday' },
  { id: 6, label: 'Saturday' },
  { id: 0, label: 'Sunday' },
];

/**
 * Opening hours, holidays, and the button that overrides both.
 *
 * Three things edited at completely different moments — the schedule once when
 * the account is set up, the holidays each December, and the override at 4pm on
 * a Friday by somebody already putting their coat on — so the override is a
 * button at the top rather than a field in a form somebody has to remember to
 * save.
 *
 * The override is written to the switch over AMI, not into the generated
 * config, so it takes effect on the next call. If the switch cannot be reached
 * that is said out loud: an override the portal shows and the switch never
 * heard about is the worst of both.
 */
function HoursCard({ tenant, canEdit }: { tenant: any; canEdit: boolean }) {
  const toast = useToast();
  const key = ['tenant-hours', tenant.id];
  const { data, isLoading } = useQuery({
    queryKey: key,
    queryFn: () => api<any>(`/tenants/${tenant.id}/hours`),
  });

  const [days, setDays] = useState<Record<number, any> | null>(null);
  const [adding, setAdding] = useState(false);

  // Seeded from the server once, then owned by the form. A day with no row is
  // closed, which is what leaving it out means.
  const rows: Record<number, any> =
    days ??
    Object.fromEntries(
      WEEKDAYS.map((d) => {
        const saved = (data?.days ?? []).find((x: any) => x.weekday === d.id);
        return [
          d.id,
          saved
            ? { open_time: saved.open_time, close_time: saved.close_time, closed: !!saved.closed, on: !saved.closed }
            : { open_time: '09:00', close_time: '17:00', closed: false, on: false },
        ];
      }),
    );

  const setDay = (id: number, p: any) => setDays({ ...rows, [id]: { ...rows[id], ...p } });

  const saveHours = useAction({
    request: () =>
      put(`/tenants/${tenant.id}/hours`, {
        // Only the days that are on. A day left off has no row, which reads as
        // closed — the same thing, said by omission.
        days: WEEKDAYS.filter((d) => rows[d.id].on).map((d) => ({
          weekday: d.id,
          open_time: rows[d.id].open_time,
          close_time: rows[d.id].close_time,
        })),
      }),
    invalidate: [key],
    success: 'Opening hours saved',
  });

  const override = useAction({
    request: (mode: string) => post(`/tenants/${tenant.id}/night-mode`, { mode }),
    invalidate: [key],
    // A 200 does not mean the switch heard it. Saying so is the whole reason
    // this endpoint reports separately from the row it wrote.
    success: (d: any) =>
      d?.pushed === false
        ? `Saved, but the switch was not reached: ${d.push_error}. The schedule is still in charge.`
        : 'Night mode set — it applies to the next call',
    tone: (d: any) => (d?.pushed === false ? 'warning' : 'good'),
  });

  const removeHoliday = useAction({
    request: (h: any) => del(`/tenants/${tenant.id}/holidays/${h.id}`),
    invalidate: [key],
    success: 'Holiday removed',
  });

  if (isLoading || !data) return <LoadingBlock />;

  const mode = data.night_mode ?? 'auto';

  return (
    <div className="space-y-5 p-5">
      {/* The override first, because it is the thing somebody opens this page
          in a hurry to press. */}
      <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 dark:border-neutral-800 dark:bg-neutral-900">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">Right now</p>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">
              {mode === 'auto'
                ? 'Following the schedule below.'
                : mode === 'open'
                  ? 'Held open, whatever the schedule says.'
                  : 'Held closed, whatever the schedule says.'}
            </p>
          </div>
          <div className="flex gap-1.5">
            {[
              ['auto', 'Follow schedule'],
              ['open', 'Open now'],
              ['closed', 'Close now'],
            ].map(([value, label]) => (
              <Button
                key={value}
                size="sm"
                variant={mode === value ? 'primary' : undefined}
                disabled={!canEdit || override.isPending}
                onClick={() => override.mutate(value)}
              >
                {label}
              </Button>
            ))}
          </div>
        </div>
      </div>

      <div>
        <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">
          Open hours <span className="font-normal text-slate-500 dark:text-neutral-400">({data.timezone})</span>
        </p>
        <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">
          Times are local to the account. A day switched off is closed all day. An office, team, number,
          menu or queue that keeps different hours can have a schedule of its own under Opening hours.
        </p>
        <div className="mt-2 space-y-1.5">
          {WEEKDAYS.map((d) => (
            <div key={d.id} className="flex flex-wrap items-center gap-3">
              <label className="flex w-32 shrink-0 cursor-pointer items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={rows[d.id].on}
                  disabled={!canEdit}
                  onChange={(e) => setDay(d.id, { on: e.target.checked })}
                  className="h-4 w-4 rounded border-slate-300 text-brand-600"
                />
                {d.label}
              </label>
              {rows[d.id].on ? (
                <div className="flex items-center gap-2">
                  <Input
                    type="time"
                    className="w-32"
                    aria-label={`${d.label} opens`}
                    value={rows[d.id].open_time}
                    disabled={!canEdit}
                    onChange={(e) => setDay(d.id, { open_time: e.target.value })}
                  />
                  <span className="text-xs text-slate-400">to</span>
                  <Input
                    type="time"
                    className="w-32"
                    aria-label={`${d.label} closes`}
                    value={rows[d.id].close_time}
                    disabled={!canEdit}
                    onChange={(e) => setDay(d.id, { close_time: e.target.value })}
                  />
                </div>
              ) : (
                <span className="text-xs text-slate-400 dark:text-neutral-500">Closed</span>
              )}
            </div>
          ))}
        </div>
        <ErrorNote error={saveHours.error} />
        {canEdit && (
          <Button
            className="mt-3"
            variant="primary"
            disabled={saveHours.isPending}
            onClick={() => saveHours.mutate(undefined)}
          >
            {saveHours.isPending ? 'Saving…' : 'Save hours'}
          </Button>
        )}
      </div>

      <AfterHoursField tenant={tenant} canEdit={canEdit} data={data} />

      <div className="border-t border-slate-200 pt-4 dark:border-neutral-800">
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">Holidays</p>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">
              These beat the weekly schedule, so a holiday falling on a Tuesday closes the office.
            </p>
          </div>
          {canEdit && <Button size="sm" onClick={() => setAdding(true)}>Add a holiday</Button>}
        </div>

        {data.holidays.length ? (
          <ul className="mt-2 space-y-1">
            {data.holidays.map((h: any) => (
              <li
                key={h.id}
                className="flex items-center justify-between gap-3 rounded-md px-2 py-1.5 text-sm hover:bg-slate-50 dark:hover:bg-neutral-800"
              >
                <div className="min-w-0">
                  <span className="font-medium text-slate-900 dark:text-neutral-100">{h.name}</span>
                  <span className="ml-2 tnum text-xs text-slate-500 dark:text-neutral-400">
                    {h.on_date}
                    {h.recurring ? ' · every year' : ''}
                  </span>
                  <span className="ml-2 text-xs text-slate-500 dark:text-neutral-400">
                    {h.closed ? 'closed all day' : `open ${h.open_time}–${h.close_time}`}
                    {h.dest_label ? ` · goes to ${h.dest_label}` : ''}
                  </span>
                </div>
                {canEdit && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => confirm(`Remove ${h.name}?`) && removeHoliday.mutate(h)}
                  >
                    Remove
                  </Button>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-xs text-slate-500 dark:text-neutral-400">None yet.</p>
        )}
      </div>

      {adding && (
        <HolidayModal tenant={tenant} invalidate={key} onClose={() => setAdding(false)} toast={toast} />
      )}
    </div>
  );
}

/** Where calls go while the office is closed. Empty means nothing changes. */
function AfterHoursField({ tenant, canEdit, data }: { tenant: any; canEdit: boolean; data: any }) {
  const [form, setForm] = useState({
    after_hours_type: data.after_hours_type ?? '',
    after_hours_id: data.after_hours_id ?? null,
  });

  const source = {
    extension: '/extensions',
    ring_group: '/routing/ring-groups',
    queue: '/queues',
    ivr: '/routing/ivrs',
    voicemail: '/voicemail/boxes',
    ai_receptionist: '/routing/ai-receptionists',
  }[form.after_hours_type as string];

  const { data: options = [] } = useQuery({
    queryKey: ['after-hours-targets', form.after_hours_type, tenant.id],
    queryFn: () => api<any[]>(`${source}${qs({ tenantId: tenant.id } as any)}`),
    enabled: !!source,
  });

  const save = useAction({
    request: () => patch(`/tenants/${tenant.id}`, form),
    invalidate: [['tenant-hours', tenant.id], ['tenant', tenant.id]],
    success: 'After-hours routing saved',
  });

  return (
    <div className="border-t border-slate-200 pt-4 dark:border-neutral-800">
      <Field
        label="While closed, send callers to"
        hint={
          form.after_hours_type
            ? undefined
            : // Deliberately a no-op rather than a hang-up: an account that
              // sets hours and has not chosen this should see no change, not
              // discover at 6pm that its calls have started disappearing.
              'Nothing chosen, so calls carry on to wherever each number normally goes — setting hours alone changes nothing.'
        }
      >
        <div className="grid gap-2 sm:grid-cols-2">
          <Select
            value={form.after_hours_type}
            disabled={!canEdit}
            onChange={(e) => setForm({ after_hours_type: e.target.value, after_hours_id: null })}
          >
            <option value="">Nothing — route as normal</option>
            <option value="voicemail">A mailbox</option>
            <option value="ivr">A menu</option>
            <option value="extension">A person</option>
            <option value="ring_group">A ring group</option>
            <option value="queue">A queue</option>
            <option value="ai_receptionist">An AI receptionist</option>
            <option value="hangup">Say goodbye and hang up</option>
          </Select>
          {!!source && (
            <Select
              value={form.after_hours_id ?? ''}
              disabled={!canEdit}
              onChange={(e) =>
                setForm((f) => ({ ...f, after_hours_id: e.target.value ? Number(e.target.value) : null }))
              }
            >
              <option value="">Choose…</option>
              {options.map((o: any) => (
                <option key={o.id} value={o.id}>
                  {o.number ?? o.mailbox} — {o.display_name ?? o.name}
                </option>
              ))}
            </Select>
          )}
        </div>
      </Field>
      <ErrorNote error={save.error} />
      {canEdit && (
        <Button className="mt-3" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
          {save.isPending ? 'Saving…' : 'Save after-hours routing'}
        </Button>
      )}
    </div>
  );
}

function HolidayModal({
  tenant, invalidate, onClose, toast,
}: { tenant: any; invalidate: any[]; onClose: () => void; toast: any }) {
  const [form, setForm] = useState<any>({
    name: '',
    on_date: '',
    recurring: true,
    closed: true,
    open_time: '09:00',
    close_time: '13:00',
    dest_type: '',
    dest_id: null,
  });
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  const source = {
    extension: '/extensions',
    ring_group: '/routing/ring-groups',
    queue: '/queues',
    ivr: '/routing/ivrs',
    voicemail: '/voicemail/boxes',
    ai_receptionist: '/routing/ai-receptionists',
  }[form.dest_type as string];

  const { data: options = [] } = useQuery({
    queryKey: ['holiday-targets', form.dest_type, tenant.id],
    queryFn: () => api<any[]>(`${source}${qs({ tenantId: tenant.id } as any)}`),
    enabled: !!source,
  });

  const save = useAction({
    request: () =>
      post(`/tenants/${tenant.id}/holidays`, {
        ...form,
        // MM-DD for one that comes round every year, the full date for a
        // one-off. Sent in the shape the API stores, so the row says which it
        // is without a second flag to disagree with.
        on_date: form.recurring ? String(form.on_date).slice(5) : form.on_date,
      }),
    invalidate: [invalidate],
    success: 'Holiday added',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title="Add a holiday"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={save.isPending}
            onClick={() => (form.name && form.on_date ? save.mutate(undefined) : toast('Name it and give it a date', 'critical'))}
          >
            {save.isPending ? 'Saving…' : 'Add'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" hint="So whoever edits this next year knows what it is">
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="Christmas Day" />
          </Field>
          <Field label="Date">
            <Input type="date" value={form.on_date} onChange={(e) => set({ on_date: e.target.value })} />
          </Field>
        </div>

        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.recurring}
            onChange={(e) => set({ recurring: e.target.checked })}
            className="h-4 w-4 rounded border-slate-300 text-brand-600"
          />
          Every year on this date
        </label>

        <Field label="On the day">
          <Select value={form.closed ? '1' : '0'} onChange={(e) => set({ closed: e.target.value === '1' })}>
            <option value="1">Closed all day</option>
            <option value="0">Open for part of the day</option>
          </Select>
        </Field>

        {!form.closed && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Open at">
              <Input type="time" value={form.open_time} onChange={(e) => set({ open_time: e.target.value })} />
            </Field>
            <Field label="Close at">
              <Input type="time" value={form.close_time} onChange={(e) => set({ close_time: e.target.value })} />
            </Field>
          </div>
        )}

        <Field
          label="Callers hear"
          hint="Leave as the account default unless this day needs its own greeting — “closed for Christmas, back on the 2nd” is not the same message as “closed for the evening”."
        >
          <div className="grid gap-2 sm:grid-cols-2">
            <Select value={form.dest_type} onChange={(e) => set({ dest_type: e.target.value, dest_id: null })}>
              <option value="">The account's after-hours routing</option>
              <option value="voicemail">A mailbox</option>
              <option value="ivr">A menu</option>
              <option value="extension">A person</option>
              <option value="ring_group">A ring group</option>
              <option value="queue">A queue</option>
              <option value="ai_receptionist">An AI receptionist</option>
            </Select>
            {!!source && (
              <Select
                value={form.dest_id ?? ''}
                onChange={(e) => set({ dest_id: e.target.value ? Number(e.target.value) : null })}
              >
                <option value="">Choose…</option>
                {options.map((o: any) => (
                  <option key={o.id} value={o.id}>
                    {o.number ?? o.mailbox} — {o.display_name ?? o.name}
                  </option>
                ))}
              </Select>
            )}
          </div>
        </Field>
      </div>
    </Modal>
  );
}

const CONTACT_ROLES = [
  { id: 'billing', label: 'Billing' },
  { id: 'technical', label: 'Technical' },
  { id: 'emergency', label: 'After hours' },
  { id: 'legal', label: 'Legal' },
];

const AUTHORITY = [
  { id: 'none', label: 'Nothing', hint: 'A name on file. Authorises nothing.' },
  { id: 'info', label: 'May be told', hint: 'How the account is set up, and what it costs.' },
  { id: 'changes', label: 'May ask for changes', hint: 'Add a user, move a number, change routing.' },
  {
    id: 'contract',
    label: 'May ask for anything',
    hint: 'Including cancelling the account and porting numbers away. The irreversible ones.',
  },
];

const AUTHORITY_TONE: Record<string, any> = {
  none: 'neutral',
  info: 'neutral',
  changes: 'info',
  contract: 'warning',
};

/**
 * The people behind the account, as distinct from the logins on it.
 *
 * A login is somebody who uses the phone system. A contact is somebody the
 * provider deals with, and the two overlap much less than a portal usually
 * assumes — the person who pays has never signed in, the IT company managing
 * the handsets is not an employee, and the after-hours number belongs to a
 * facilities manager with no extension. Modelled as logins they would either
 * get access they do not need or be lost entirely, and what actually happens
 * is they end up on a sticky note.
 *
 * The authority column is what earns this its keep. When somebody rings
 * support asking to port a number away, the question is not whether they are
 * in the system but whether they are allowed to ask — and that is only
 * answerable if the account wrote it down in advance.
 */
function ContactsCard({ tenant, canEdit }: { tenant: any; canEdit: boolean }) {
  const { isCustomer } = useAuth();
  const scoped = isCustomer ? {} : { tenantId: tenant.id };
  const key = ['contacts', tenant.id];

  const { data: rows = [], isLoading } = useQuery({
    queryKey: key,
    queryFn: () => api<any[]>(`/contacts${qs(scoped as any)}`),
  });

  const [editing, setEditing] = useState<any | null>(null);
  const [adding, setAdding] = useState(false);

  const remove = useAction({
    request: (c: any) => del(`/contacts/${c.id}`),
    invalidate: [key],
    success: 'Contact removed',
  });

  return (
    <Card className="lg:col-span-2">
      <CardHeader
        title="Account contacts"
        subtitle="Who we deal with, and what each of them may authorise"
        action={canEdit && <Button size="sm" onClick={() => setAdding(true)}>Add a contact</Button>}
      />
      {isLoading ? (
        <LoadingBlock />
      ) : rows.length === 0 ? (
        <div className="p-5">
          <p className="text-sm text-slate-500 dark:text-neutral-400">Nobody listed yet.</p>
          <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
            Worth filling in before it matters. When somebody rings asking to cancel the account or move a
            number away, this is what says whether they were allowed to.
          </p>
        </div>
      ) : (
        <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
          {rows.map((c: any) => (
            <li key={c.id} className="flex flex-wrap items-start justify-between gap-3 px-5 py-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">
                  {c.name}
                  {c.is_primary && (
                    <Badge tone="good" className="ml-2">
                      primary
                    </Badge>
                  )}
                </p>
                {c.title && <p className="text-xs text-slate-500 dark:text-neutral-400">{c.title}</p>}
                <p className="mt-0.5 text-xs text-slate-600 dark:text-neutral-300">
                  {[c.email, c.phone].filter(Boolean).join(' · ') || (
                    <span className="text-amber-600 dark:text-amber-400">no way to reach them</span>
                  )}
                </p>
                <div className="mt-1 flex flex-wrap gap-1">
                  {c.roles.map((r: string) => (
                    <Badge key={r}>{CONTACT_ROLES.find((x) => x.id === r)?.label ?? r}</Badge>
                  ))}
                  <Badge tone={AUTHORITY_TONE[c.authority]}>
                    {AUTHORITY.find((a) => a.id === c.authority)?.label ?? c.authority}
                  </Badge>
                  {c.login_email && <Badge tone="neutral">signs in as {c.login_email}</Badge>}
                </div>
                {c.notes && (
                  <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">{c.notes}</p>
                )}
              </div>
              {canEdit && (
                <div className="flex gap-1.5">
                  <Button size="sm" onClick={() => setEditing(c)}>
                    Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => confirm(`Remove ${c.name}?`) && remove.mutate(c)}
                  >
                    Remove
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {(adding || editing) && (
        <ContactModal
          row={editing}
          tenant={tenant}
          scoped={scoped}
          invalidate={key}
          onClose={() => {
            setAdding(false);
            setEditing(null);
          }}
        />
      )}
    </Card>
  );
}

function ContactModal({
  row, tenant, scoped, invalidate, onClose,
}: { row: any | null; tenant: any; scoped: any; invalidate: any[]; onClose: () => void }) {
  const [form, setForm] = useState<any>(
    row ?? {
      name: '',
      title: '',
      email: '',
      phone: '',
      roles: [],
      authority: 'info',
      user_id: null,
      is_primary: false,
      notes: '',
    },
  );
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  const { data: logins = [] } = useQuery({
    queryKey: ['users', tenant.id],
    queryFn: () => api<any[]>(`/users${qs(scoped as any)}`),
  });

  const save = useAction({
    request: (body: any) => (row ? patch(`/contacts/${row.id}`, body) : post(`/contacts${qs(scoped)}`, body)),
    invalidate: [invalidate],
    success: row ? 'Contact saved' : 'Contact added',
    onDone: onClose,
  });

  const toggleRole = (id: string) =>
    set({ roles: form.roles.includes(id) ? form.roles.filter((r: string) => r !== id) : [...form.roles, id] });

  const authority = AUTHORITY.find((a) => a.id === form.authority)!;

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={row ? `Edit ${row.name}` : 'Add a contact'}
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
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name">
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} />
          </Field>
          <Field label="Job title" hint="Optional, and useful two years from now">
            <Input value={form.title} onChange={(e) => set({ title: e.target.value })} placeholder="Office manager" />
          </Field>
          <Field label="Email">
            <Input value={form.email} onChange={(e) => set({ email: e.target.value })} />
          </Field>
          <Field label="Phone">
            <Input value={form.phone} onChange={(e) => set({ phone: e.target.value })} />
          </Field>
        </div>

        <Field label="What they are for" hint="More than one is normal — most people are">
          <div className="mt-1 flex flex-wrap gap-2">
            {CONTACT_ROLES.map((r) => (
              <label
                key={r.id}
                className="flex cursor-pointer items-center gap-2 rounded-md border border-slate-200 px-2.5 py-1.5 text-sm dark:border-neutral-800"
              >
                <input
                  type="checkbox"
                  checked={form.roles.includes(r.id)}
                  onChange={() => toggleRole(r.id)}
                  className="h-4 w-4 rounded border-slate-300 text-brand-600"
                />
                {r.label}
              </label>
            ))}
          </div>
        </Field>

        <Field label="What support may do on their say-so" hint={authority.hint}>
          <Select value={form.authority} onChange={(e) => set({ authority: e.target.value })}>
            {AUTHORITY.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </Select>
        </Field>

        <Field
          label="Their login, if they have one"
          hint="Most contacts do not. Having one is not the same as being allowed to authorise things, which is why they are separate."
        >
          <Select
            value={form.user_id ?? ''}
            onChange={(e) => set({ user_id: e.target.value ? Number(e.target.value) : null })}
          >
            <option value="">No login</option>
            {logins.map((u: any) => (
              <option key={u.id} value={u.id}>
                {u.name} — {u.email}
              </option>
            ))}
          </Select>
        </Field>

        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={!!form.is_primary}
            onChange={(e) => set({ is_primary: e.target.checked })}
            className="h-4 w-4 rounded border-slate-300 text-brand-600"
          />
          Where support should start
        </label>

        <Field label="Notes">
          <Input value={form.notes} onChange={(e) => set({ notes: e.target.value })} />
        </Field>
      </div>
    </Modal>
  );
}
