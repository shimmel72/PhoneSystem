import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, download, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { may } from '../lib/may';
import { useTenant, useTenantScope } from '../lib/tenant';
import { del, fieldErrors, patch, post, put, useAction } from '../lib/hooks';
import { StatTile } from '../components/charts';
import { relative, timeOfDay } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, Column, DataTable, EmptyState, ErrorNote, Field, Input,
  LoadingBlock, Modal, PageHeader, Select, StatusDot, cx,
} from '../components/ui';
import { TemplateTest } from '../components/test-phone';
import { PhoneDirectoryCard } from '../components/phone-directory';
import { TestPhones } from './TestPhones';

/**
 * Phone provisioning.
 *
 * A phone that supports it boots, asks a server for a file named after its own
 * MAC address, and configures itself from what comes back. Two halves, and
 * this screen is both of them: the makes and models the platform knows how to
 * write a file for, and the phones on this account that a file can be built
 * for right now.
 *
 * The second half is the one that earns the screen. "Which of these twelve
 * handsets can I actually provision, and what is the other three waiting for"
 * is otherwise a question you answer by opening twelve device records.
 */

type Model = {
  id: number;
  reseller_id: number | null;
  reseller_name: string | null;
  vendor: string;
  model: string;
  file_pattern: string;
  format: 'text' | 'xml';
  template: string;
  notes: string;
  status: string;
  devices?: number;
  /** Whether this is a template the platform ships, and how it stands. */
  shipped?: boolean;
  standing?: 'current' | 'behind' | 'edited' | 'custom';
  /** Whether this is a reseller's copy of a starter rather than the platform's row. */
  copy?: boolean;
  /** For an edited starter: which shipped version it is closest to, and what differs. */
  drift?: { from: string; size: number; added: string[]; removed: string[]; summary: string };
};

type Variable = { name: string; description: string };

type Ready = {
  device_id: number;
  label: string;
  mac: string;
  filename: string;
  model: string;
  registered: boolean;
  open: boolean;
  always: boolean;
  open_until: string | null;
  provisioned_at: string | null;
  provisioned_ip: string;
  provisioned_agent: string;
  has_credentials: boolean;
  // The account's, which the vendor's cloud holds. Not this handset's: a phone
  // that has never been registered is still served by its window, so this is
  // reported rather than acted on.
  has_account_credential: boolean;
  vendor: string;
  redirect_status: string;
  redirect_error: string;
  redirect_at: string | null;
  // Why nothing registers this phone by itself, or ''. Poly and Grandstream only.
  redirect_waits?: string;
  refused_at: string | null;
  refused_reason: string;
};

type Server = {
  enabled: boolean;
  always: boolean;
  url: string;
  problem: string | null;
  window_minutes: number;
};
type Blocked = { device_id: number; label: string; problems: string[] };

export function Provisioning() {
  const { canEdit, isPlatform, isSuper, isCustomer } = useAuth();
  const { entered, current } = useTenant();
  const { params, ready } = useTenantScope();
  const [editing, setEditing] = useState<Model | null>(null);
  const [creating, setCreating] = useState(false);
  const [viewing, setViewing] = useState<Ready | null>(null);
  const [error, setError] = useState<unknown>(null);
  // Sub-tabs. The console is a platform-admin screen -- it reads across every
  // reseller's account at once -- so the tab itself does not exist for anybody
  // else rather than being a tab that answers 403.
  const [tab, setTab] = useState<'phones' | 'test' | 'console'>('phones');

  const { data: catalogue, isLoading } = useQuery({
    queryKey: ['phone-models'],
    queryFn: () => api<any>('/provisioning/models', { envelope: true }),
  });
  const models: Model[] = catalogue?.data ?? [];
  const variables: Variable[] = catalogue?.variables ?? [];

  // Only inside a customer: the per-phone half needs to know whose phones.
  const { data: status } = useQuery({
    queryKey: ['provisioning-status', params],
    queryFn: () => api<any>(`/provisioning/status${qs(params)}`),
    enabled: ready && entered,
  });
  const readyPhones: Ready[] = status?.ready ?? [];
  const blocked: Blocked[] = status?.blocked ?? [];
  const server: Server | null = status?.server ?? null;
  const redirectVendors: Record<string, boolean> = status?.redirect ?? {};
  const canAutoRegister = (v: string) => redirectVendors[v] === true;

  const invalidateStatus: any[] = [['provisioning-status'], ['devices']];

  // Registering a phone with its vendor is the zero-touch path: point the MAC
  // here and ship the box. It fails loudly per phone, so the register/bulk
  // actions surface exactly which handset the vendor would not take.
  const register = useAction({
    request: (p: Ready) => post(`/provisioning/devices/${p.device_id}/redirect${qs(params)}`, {}),
    invalidate: invalidateStatus,
    success: (_res: any, p: Ready) => `${p.label} registered — ship it, it will provision itself on boot`,
  });
  const deregister = useAction({
    request: (p: Ready) => del(`/provisioning/devices/${p.device_id}/redirect${qs(params)}`),
    invalidate: invalidateStatus,
    // It stays removed -- nothing registers it again by itself -- so say so.
    // A vendor that refuses is an error, not this: the row is left as it was.
    // The one caveat a success can carry is a vendor nobody could ask.
    success: (res: any, p: Ready) =>
      res?.redirect_error
        ? `${p.label} is marked removed and will not be registered again. ${res.redirect_error}`
        : `${p.label} removed from the vendor — it stays removed until you press Register`,
  });
  const bulkRegister = useAction({
    request: () => post(`/provisioning/redirect/bulk${qs(params)}`, {}),
    invalidate: invalidateStatus,
    success: (res: any) => {
      const n = res?.registered?.length ?? 0;
      const f = res?.failed?.length ?? 0;
      const left = res?.left_alone?.length ?? 0;
      const said = f ? `${n} registered, ${f} could not be — see each phone below` : `${n} phone(s) registered`;
      return left ? `${said}. ${left} already working here, left alone` : said;
    },
  });

  // Opening a handset is the ordinary act here: an installer is standing at a
  // desk and the phone needs to be able to fetch for the next few minutes.
  const openWindow = useAction({
    request: (p: Ready) => post(`/provisioning/devices/${p.device_id}/open${qs(params)}`, {}),
    invalidate: invalidateStatus,
    success: (res: any) => `Open for ${res?.minutes ?? 60} minutes — the phone can fetch ${res?.filename ?? 'its file'} now`,
  });
  const closeWindow = useAction({
    request: (p: Ready) => post(`/provisioning/devices/${p.device_id}/close${qs(params)}`, {}),
    invalidate: invalidateStatus,
    success: 'Closed',
  });
  // Ends the deadlock described on the button itself: a phone held to a
  // password it was never given, on a row whose Open button is hidden because
  // that very password exists.
  const clearCredential = useAction({
    request: (p: Ready) =>
      post(`/provisioning/devices/${p.device_id}/credentials${qs(params)}`, { clear: true }),
    invalidate: invalidateStatus,
    success: (_res: any, p: Ready) =>
      `${p.label} can fetch again — it will pick up the current credential from its own file`,
  });

  const push = useAction({
    request: (p: Ready) => post(`/provisioning/devices/${p.device_id}/push${qs(params)}`, {}),
    invalidate: invalidateStatus,
    success: (res: any) => res?.message ?? 'Sent',
    // The switch answers 200 having refused to send anything -- an Asterisk
    // with res_pjsip_notify.so unloaded says so in the body, not in the
    // status. Toasting that green put "Invalid/unknown command: PJSIPNotify"
    // on the screen beside a tick, which is the one thing these screens exist
    // not to do.
    tone: (res: any) => (res?.sent ? 'good' : 'critical'),
  });

  // Editing a template is the reseller's or the platform's; a customer picks
  // from what they are offered.
  const mayEdit = canEdit && !isCustomer;
  const mine = (m: Model) => (isPlatform || m.reseller_id !== null) && may('PATCH /api/provisioning/models/:id');

  const remove = useAction({
    request: (m: Model) => del(`/provisioning/models/${m.id}`),
    invalidate: [['phone-models']],
    success: 'Phone model removed',
  });
  const copy = useAction({
    request: (m: Model) => post(`/provisioning/models/${m.id}/copy`),
    invalidate: [['phone-models']],
    success: 'Copied — this one is yours to edit',
  });

  const bundle = useAction({
    request: () => download(`/provisioning/bundle${qs(params)}`, 'provisioning.tar'),
    success: 'Archive downloaded — unpack it into your provisioning directory',
  });

  const modelColumns: Column<Model>[] = [
    {
      key: 'model',
      header: 'Phone',
      render: (m) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">
            {m.vendor} {m.model}
          </p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {m.reseller_name ? `${m.reseller_name}'s own` : 'Platform template'}
            {m.status !== 'active' && ' · disabled'}
          </p>
          {/* The first sentence of the notes, which is where each template
              says which handsets it covers. Without it somebody holding a
              T43U has no way to tell from this list that "T4x / T5x series"
              is their phone -- and the model string cannot simply be renamed
              to list them, because it is the key the upgrade matches a
              starter template on. */}
          {m.notes ? (
            <p className="mt-0.5 max-w-xl text-xs text-slate-400 dark:text-neutral-500">
              {m.notes.split('. ')[0]}.
            </p>
          ) : null}
        </div>
      ),
    },
    {
      key: 'file',
      header: 'Phone asks for',
      render: (m) => <span className="tnum text-xs">{m.file_pattern}</span>,
    },
    { key: 'format', header: 'Format', render: (m) => <Badge tone="neutral">{m.format}</Badge> },
    {
      key: 'devices',
      header: 'In use',
      align: 'right',
      render: (m) => <span className="tnum text-xs">{m.devices ?? 0}</span>,
    },
    {
      key: 'act',
      header: '',
      align: 'right',
      render: (m) =>
        mayEdit && (
          <div className="flex justify-end gap-1.5">
            <Button size="sm" onClick={() => setEditing(m)}>
              {mine(m) ? 'Edit' : 'View'}
            </Button>
            {!mine(m) && (
              <Button needs="POST /api/provisioning/models/:id/copy" size="sm" onClick={() => copy.mutate(m)}>
                Copy
              </Button>
            )}
            {mine(m) && (
              <Button needs="DELETE /api/provisioning/models/:id"
                size="sm"
                variant="ghost"
                onClick={() => confirm(`Remove the ${m.vendor} ${m.model} template?`) && remove.mutate(m)}
              >
                Delete
              </Button>
            )}
          </div>
        ),
    },
  ];

  const phoneColumns: Column<Ready>[] = [
    {
      key: 'label',
      header: 'Phone',
      render: (p) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">{p.label}</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">{p.model}</p>
        </div>
      ),
    },
    {
      key: 'file',
      header: 'Serves as',
      render: (p) => (
        <div>
          <p className="tnum text-xs text-slate-800 dark:text-neutral-200">{p.filename}</p>
          <p className="tnum text-[11px] text-slate-500 dark:text-neutral-400">{p.mac}</p>
        </div>
      ),
    },
    {
      // Three states and they mean different things to whoever is standing at
      // the phone: it can fetch now, it fetched already, or it cannot fetch at
      // all until somebody opens it.
      key: 'state',
      header: 'Phone can fetch',
      render: (p) =>
        !server?.enabled ? (
          <span className="text-xs text-slate-400">no URL yet</span>
        ) : p.always ? (
          <Badge tone="good">always</Badge>
        ) : p.open ? (
          <Badge tone="good">
            <StatusDot tone="good" />
            open{p.open_until ? ` until ${timeOfDay(p.open_until)}` : ''}
          </Badge>
        ) : (
          <Badge tone="neutral">closed</Badge>
        ),
    },
    {
      // The zero-touch half: has the vendor been told to send this MAC here.
      // Only meaningful for a make the portal can register automatically; the
      // rest say "manual", because the phone still has to be pointed here, just
      // not from in here.
      //
      // Registration happens by itself now, on every path that adds or changes
      // a phone, with a sweep behind it. So the two unregistered states read as
      // progress rather than as chores: a failure is being retried, and a phone
      // that has not been attempted is waiting its turn. The Retry button stays
      // for the operator who does not want to wait a quarter of an hour.
      //
      // "removed" is the one that is not progress: somebody deregistered the
      // phone, and it is left that way until Register is pressed again. It must
      // not fall through to "queued", which would promise the opposite.
      key: 'redirect',
      header: 'Zero-touch',
      render: (p) =>
        p.redirect_status === 'registered' && p.redirect_error ? (
          // Registered, with a caveat. The phone will be redirected, so this is
          // not a failure -- but something the vendor would not accept was
          // dropped to get here, and a plain green badge would be the last
          // chance anybody had to notice.
          <Badge tone="warning" title={p.redirect_error}>
            registered, with a warning
          </Badge>
        ) : p.redirect_status === 'registered' ? (
          <Badge tone="good">
            <StatusDot tone="good" />
            registered
          </Badge>
        ) : p.redirect_status === 'blocked' ? (
          // Not this phone's fault and not a vendor refusal: something on the
          // account or the deployment means nothing can be registered. Shown
          // in full rather than on hover, because it names one setting that
          // fixes every handset here at once.
          <div>
            <Badge tone="warning" title={p.redirect_error}>
              not set up
            </Badge>
            {p.redirect_waits && (
              <p className="mt-1 max-w-[16rem] text-[11px] leading-snug text-slate-500 dark:text-neutral-400">
                {p.redirect_waits}
              </p>
            )}
          </div>
        ) : p.redirect_status === 'failed' ? (
          <Badge tone="critical" title={p.redirect_waits ? p.redirect_error : `${p.redirect_error} — retried automatically`}>
            failed
          </Badge>
        ) : p.redirect_status === 'removed' ? (
          <Badge
            tone={p.redirect_error ? 'warning' : 'neutral'}
            title={
              p.redirect_error ||
              'Deregistered on purpose. It is not registered again automatically — press Register to point it here again.'
            }
          >
            removed
          </Badge>
        ) : canAutoRegister(p.vendor) && p.redirect_waits ? (
          <div>
            <span className="text-xs text-slate-400" title={p.redirect_waits}>
              press Register
            </span>
            {/* What came of it, when somebody did. */}
            {p.redirect_error && (
              <p className="mt-1 max-w-[16rem] text-[11px] leading-snug text-slate-500 dark:text-neutral-400">{p.redirect_error}</p>
            )}
          </div>
        ) : canAutoRegister(p.vendor) ? (
          <span className="text-xs text-slate-400" title="Registered automatically; this one has not been done yet">
            queued
          </span>
        ) : (
          <span className="text-xs text-slate-400" title="Point this MAC here in the vendor's console">
            manual
          </span>
        ),
    },
    {
      key: 'last',
      header: 'Last fetched',
      render: (p) =>
        // A phone that asked since its last successful fetch and was turned
        // away. Shown ahead of the timestamp because it is the newer fact and
        // the more useful one: "Last fetched 15 minutes ago" on its own reads
        // as a phone that has gone quiet, when in truth it knocked a minute
        // ago and the portal said no.
        p.refused_at && (!p.provisioned_at || p.refused_at > p.provisioned_at) ? (
          <div>
            <p className="text-xs font-medium text-amber-700 dark:text-amber-400">
              asked {relative(p.refused_at)} — refused
            </p>
            <p className="text-[11px] leading-snug text-amber-700/80 dark:text-amber-400/80">
              {p.refused_reason}
            </p>
            {p.provisioned_at && (
              <p className="text-[11px] text-slate-500 dark:text-neutral-400">
                last got a file {relative(p.provisioned_at)}
              </p>
            )}
          </div>
        ) : p.provisioned_at ? (
          <div>
            <p className="text-xs text-slate-800 dark:text-neutral-200">{relative(p.provisioned_at)}</p>
            {/* The phone names its own firmware here, which is the first thing
                to check when a handset fetches its file and nothing changes:
                a parameter the firmware does not recognise is ignored in
                silence. Full string on hover; the model and version is the
                part worth seeing at a glance. */}
            <p
              className="tnum truncate text-[11px] text-slate-500 dark:text-neutral-400"
              title={p.provisioned_agent || undefined}
            >
              {firmwareOf(p.provisioned_agent) || p.provisioned_ip}
            </p>
          </div>
        ) : (
          <span className="text-xs text-slate-400">never</span>
        ),
    },
    {
      key: 'act',
      header: '',
      align: 'right',
      render: (p) => (
        <div className="flex flex-wrap justify-end gap-1.5">
          {/* Register with the vendor, when the make supports it and the phone
              is not already registered. This is the button that means "ship
              it and forget it". */}
          {/* Deregister does not depend on the vendor account being there. A
              phone registered before the API key was taken away still has to
              be something the portal can be told to stop registering; the row
              then says the vendor was not asked. */}
          {server?.enabled &&
            (p.redirect_status === 'registered' ? (
              <Button needs="DELETE /api/provisioning/devices/:id/redirect"
                size="sm"
                variant="ghost"
                disabled={deregister.isPending}
                onClick={() => confirm(`Stop pointing ${p.label} here at the vendor?`) && deregister.mutate(p)}
              >
                Deregister
              </Button>
            ) : !canAutoRegister(p.vendor) ? null : (
              <Button needs="POST /api/provisioning/devices/:id/redirect"
                size="sm"
                variant="secondary"
                disabled={register.isPending}
                // A phone that works is asked about first: Grandstream's cloud
                // hands a phone that is switched on its new address at once.
                onClick={() =>
                  (!(p.redirect_waits && p.provisioned_at) ||
                    confirm(
                      ['yealink', 'fanvil'].includes(p.vendor)
                        ? `${p.label} already gets its settings here without a password. Registering it gives it one, ` +
                            'and it gets no more changes from here until it is reset to factory settings. Register it?'
                        : `${p.label} already gets its settings here. Registering it only matters if it is ever reset to ` +
                            'factory settings, and it may restart. Register it?',
                    )) &&
                  register.mutate(p)
                }
              >
                {p.redirect_status === 'failed' ? 'Retry' : 'Register'}
              </Button>
            ))}
          {server?.enabled && !p.always && !p.has_credentials && (
            <Button needs="POST /api/provisioning/devices/:id/open"
              size="sm"
              variant={p.open ? 'ghost' : 'secondary'}
              disabled={openWindow.isPending || closeWindow.isPending}
              onClick={() => (p.open ? closeWindow : openWindow).mutate(p)}
            >
              {p.open ? 'Close' : 'Open'}
            </Button>
          )}
          {/* The way out of the one state a phone cannot leave on its own.
              A handset holding its own password is held to it, and a window
              does not let it in -- which is right for a phone that has the
              password and wrong for one that never received it. That happens
              when a registration failed after the credential was minted: the
              vendor never carried it, the file it would have arrived in is
              refused, and the Open button is hidden precisely because the
              credential exists. Clearing it puts the phone back on the account
              credential, which the file now carries, and it becomes
              self-sufficient on its next fetch. */}
          {p.has_credentials && p.refused_at && (
            <Button needs="POST /api/provisioning/devices/:id/credentials"
              size="sm"
              disabled={clearCredential.isPending}
              title={
                'This phone is being asked for a password it does not have. Clearing it lets the '
                + 'phone fetch again and pick up the current one from its own file.'
              }
              onClick={() =>
                confirm(
                  `Clear ${p.label}'s provisioning password? It can then fetch through the `
                  + 'account, and will pick up the current credential from its file.',
                ) && clearCredential.mutate(p)
              }
            >
              Clear password
            </Button>
          )}
          {/* Only for a phone that is registered: one that is not has nothing
              to be told and does not know where to look. */}
          {p.registered && p.provisioned_at && (
            <Button needs="POST /api/provisioning/devices/:id/push" size="sm" disabled={push.isPending} onClick={() => push.mutate(p)}>
              Re-read
            </Button>
          )}
          <Button needs="GET /api/provisioning/devices/:id/file" size="sm" onClick={() => setViewing(p)}>
            File
          </Button>
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Phone provisioning"
        subtitle={
          entered
            ? `Config files for ${current?.name ?? 'this account'}'s handsets, and the makes and models they are built from`
            : 'The makes and models this platform can write a config file for'
        }
        actions={
          <div className="flex gap-2">
            {entered && Object.values(redirectVendors).some(Boolean) && (
              <Button needs="POST /api/provisioning/redirect/bulk"
                disabled={bulkRegister.isPending || !server?.enabled || !readyPhones.length}
                onClick={() =>
                  confirm('Register every ready phone with its vendor, pointing them all here?') &&
                  bulkRegister.mutate(undefined)
                }
              >
                {bulkRegister.isPending ? 'Registering…' : 'Register all'}
              </Button>
            )}
            {entered && (
              <Button needs="GET /api/provisioning/bundle" disabled={bundle.isPending || !readyPhones.length} onClick={() => bundle.mutate(undefined)}>
                {bundle.isPending ? 'Building…' : 'Download all'}
              </Button>
            )}
            {mayEdit && (
              <Button needs="POST /api/provisioning/models" variant="primary" onClick={() => setCreating(true)}>
                Add a phone model
              </Button>
            )}
          </div>
        }
      />

      <ErrorNote
        error={
          error ??
          bundle.error ??
          copy.error ??
          remove.error ??
          openWindow.error ??
          push.error ??
          register.error ??
          deregister.error ??
          clearCredential.error ??
          bulkRegister.error
        }
      />

      {(canEdit || isPlatform) && (
        <div className="mb-4 flex flex-wrap gap-1 rounded-lg border border-slate-200 bg-white p-1 dark:border-neutral-800 dark:bg-neutral-900">
          {([
            { id: 'phones', label: 'Phones & templates' },
            ...(canEdit ? [{ id: 'test', label: 'Test phones' } as const] : []),
            ...(isPlatform ? [{ id: 'console', label: 'Vendor console' } as const] : []),
          ] as const).map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={cx(
                'rounded-md px-3 py-1.5 text-sm font-medium transition',
                tab === t.id
                  ? 'bg-brand-600 text-white'
                  : 'text-slate-600 hover:bg-slate-100 dark:text-neutral-400 dark:hover:bg-neutral-800',
              )}
            >
              {t.label}
            </button>
          ))}
        </div>
      )}

      {isPlatform && tab === 'console' && <VendorConsole />}

      {canEdit && tab === 'test' && <TestPhones key={current?.id ?? 'none'} templates={models as any} />}

      {tab !== 'test' && !(isPlatform && tab === 'console') && (
        <>
      <div className="mb-6 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <StatTile label="Phone models" value={String(models.length)} sub="Makes and models with a template" />
        {entered ? (
          <>
            <StatTile
              label="Phones ready"
              value={String(readyPhones.length)}
              tone={readyPhones.length ? 'good' : undefined}
              sub="A file can be built for these now"
            />
            <StatTile
              label="Waiting on something"
              value={String(blocked.length)}
              tone={blocked.length ? 'warning' : undefined}
              sub="Usually a missing MAC or model"
            />
            <StatTile
              label="Vendors"
              value={String(new Set(models.map((m) => m.vendor)).size)}
              sub="Yealink, Fanvil, Grandstream, Polycom, Snom, Cisco…"
            />
          </>
        ) : (
          <>
            <StatTile
              label="Vendors"
              value={String(new Set(models.map((m) => m.vendor)).size)}
              sub="Makes covered by a template"
            />
            <StatTile
              label="Yours"
              value={String(models.filter((m) => m.reseller_id !== null).length)}
              sub="Templates you added or copied"
            />
            <StatTile
              label="Phones using them"
              value={String(models.reduce((n, m) => n + (m.devices ?? 0), 0))}
              sub="Across every account"
            />
          </>
        )}
      </div>

      {entered && <ServerCard server={server} params={params} />}

      {entered && <PhoneDirectoryCard key={current?.id ?? 'none'} params={params} canChange={canEdit} />}

      {/* The vendor account that makes zero-touch possible. Reseller/platform
          only -- it is their relationship with the hardware vendor, and a
          customer never sees it. */}
      {mayEdit && may('GET /api/provisioning/redirect-account') &&
        REDIRECT_VENDORS.filter((v) => isSuper || !v.platform).map((v) => <RedirectAccountCard key={v.vendor} {...v} />)}

      {/* A customer's half of Poly, which only a person can do. */}
      {isSuper && entered && server?.enabled && redirectVendors.polycom && (
        <PolyProfileCard key={`poly-${current?.id ?? 'none'}`} params={params} customer={current?.name ?? 'this account'} />
      )}

      {entered && (
        <>
          {/* Full width, because the row now carries actions -- Register,
              Open, Re-read, File -- and a half-width card clipped them off the
              right edge where nobody could reach them. */}
          <Card className="mb-6">
            <CardHeader
              title="Phones ready to provision"
              subtitle="Register a phone to point its MAC here at the vendor, or serve the file yourself"
            />
            <DataTable
              columns={phoneColumns}
              rows={readyPhones}
              rowKey={(p) => p.device_id}
              dense
              empty="No phone here has both a model and a MAC address yet"
            />
          </Card>

          <Card className="mb-6">
            <CardHeader
              title="Not ready yet"
              subtitle="What each one is waiting for — none of this is visible on the device list"
            />
            {blocked.length ? (
              // Grouped by reason rather than listed per phone. An account
              // where twenty handsets are all missing a template produced
              // twenty identical paragraphs, and the one phone with a
              // different problem was invisible in the middle of them.
              <ul className="max-h-[28rem] divide-y divide-slate-200 overflow-y-auto dark:divide-neutral-800">
                {groupByReason(blocked).map((group) => (
                  <li key={group.reason} className="px-5 py-3">
                    <p className="text-xs leading-relaxed text-amber-700 dark:text-amber-400">{group.reason}</p>
                    <p className="mt-1.5 text-xs text-slate-600 dark:text-neutral-400">
                      <span className="font-medium text-slate-900 dark:text-neutral-100">
                        {group.labels.length} phone{group.labels.length === 1 ? '' : 's'}:
                      </span>{' '}
                      {group.labels.slice(0, 8).join(', ')}
                      {group.labels.length > 8 && ` and ${group.labels.length - 8} more`}
                    </p>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="px-5 py-6">
                <p className="text-sm text-slate-500 dark:text-neutral-400">
                  Every active phone on this account can be provisioned.
                </p>
              </div>
            )}
          </Card>
        </>
      )}

      <Card>
        <CardHeader
          title="Phone models"
          subtitle="One template per make and model — the file name the phone asks for, and what goes in it"
        />
        {isLoading ? (
          <LoadingBlock />
        ) : models.length ? (
          <DataTable columns={modelColumns} rows={models} rowKey={(m) => m.id} paginate="phone-models" />
        ) : (
          <EmptyState
            title="No phone models yet"
            hint="Add the make and model of a handset, and the config file it expects, and every phone of that model can be provisioned from it."
            action={mayEdit && <Button needs="POST /api/provisioning/models" variant="primary" onClick={() => setCreating(true)}>Add a phone model</Button>}
          />
        )}
      </Card>

        </>
      )}

      {(creating || editing) && (
        <ModelModal
          model={editing}
          variables={variables}
          readOnly={!!editing && !mine(editing)}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      )}
      {viewing && <FileModal phone={viewing} onClose={() => setViewing(null)} />}
    </>
  );
}

/**
 * The makes whose cloud can be told where to send a phone, and what to call
 * the two fields on each.
 *
 * One card per make. A reseller may well have both -- the accounts are
 * separate relationships with separate hardware vendors -- and each is stored
 * against its own row, so filling one in does not disturb the other.
 *
 * The wording is per vendor because the words are not interchangeable. Yealink
 * issues an "access key ID and secret" for RPS or YMCS; Fanvil issues a
 * "client ID and secret" for FDPS. Somebody holding a Fanvil credential should
 * find the field it goes in named the way Fanvil named it.
 */
type RedirectVendor = {
  vendor: string;
  title: string;
  blurb: string;
  idLabel: string;
  idPlaceholder: string;
  secretLabel: string;
  secretPlaceholder: string;
  basePlaceholder: string;
  baseHint: string;
  /** One account for every customer, set up by a full administrator only. */
  platform?: boolean;
  /** What some makers ask for on top of an ID and a secret. */
  loginLabel?: string;
  loginPlaceholder?: string;
  loginHint?: string;
  passwordLabel?: string;
};

const REDIRECT_VENDORS: RedirectVendor[] = [
  {
    vendor: 'yealink',
    title: 'Yealink zero-touch (RPS / YMCS)',
    blurb:
      'The API key from your Yealink Device Management / RPS account. With it, registering a phone ' +
      'here tells Yealink to send that MAC to this portal — so a handset shipped in a box ' +
      'configures itself when the customer plugs it in, on a network you never touch.',
    idLabel: 'Access key ID',
    idPlaceholder: 'from Yealink → API',
    secretLabel: 'Access key secret',
    secretPlaceholder: 'shown once by Yealink',
    basePlaceholder: 'https://dm.yealink.com',
    baseHint:
      'Leave blank for the global cloud. Set it if your Yealink account is in another region and a ' +
      'key here is refused — a YMCS host here switches the portal to the YMCS protocol on its own.',
  },
  {
    vendor: 'fanvil',
    title: 'Fanvil zero-touch (FDPS)',
    blurb:
      'The client credentials from your Fanvil Device Provisioning Service account. Registering a ' +
      'phone here puts its MAC in an FDPS configuration group pointing at this portal, so the ' +
      'handset provisions itself the first time it is plugged in.',
    idLabel: 'Client ID',
    idPlaceholder: 'from Fanvil → OpenAPI',
    secretLabel: 'Client secret',
    secretPlaceholder: 'shown once by Fanvil',
    basePlaceholder: 'https://fdps-eu.fanvil.com',
    baseHint:
      'Fanvil runs fdps-eu.fanvil.com and fdps-hk.fanvil.com, and an account exists on one of them. ' +
      'A key issued for the other is refused exactly as though it were wrong, so set this to the ' +
      'server your account is on. Blank uses the EU one.',
  },
  {
    vendor: 'polycom',
    platform: true,
    title: 'Poly zero-touch (ZTP)',
    blurb:
      'Your ZTP API account, which Poly gives out by email and which is not your sign-in to the ZTP console. ' +
      'One account covers every customer. New Poly phones are then registered as they are added; phones that ' +
      'are already here are left alone until you press Register on them. Each customer also needs a profile ' +
      'made once in the ZTP console — open the customer and this page shows what to put in it.',
    idLabel: 'API user name',
    idPlaceholder: 'from Poly',
    secretLabel: 'API password',
    secretPlaceholder: 'from Poly',
    loginLabel: 'Company ID',
    loginPlaceholder: 'from Poly',
    loginHint: 'Poly calls it the ISP name. Capitals matter.',
    basePlaceholder: 'https://ztpconsole.polycom.com',
    baseHint: 'Leave blank unless Poly gave you another address.',
  },
  {
    vendor: 'grandstream',
    platform: true,
    title: 'Grandstream zero-touch (GDMS)',
    blurb:
      'Your GDMS account with API access. One account covers every customer. New Grandstream phones are then ' +
      'added to GDMS as they are added here, if their serial number is filled in; phones that are already ' +
      'here are left alone until you press Register on them.',
    idLabel: 'API client ID',
    idPlaceholder: 'from GDMS → API Developer',
    secretLabel: 'API client secret',
    secretPlaceholder: 'from GDMS → API Developer',
    loginLabel: 'GDMS user name',
    loginPlaceholder: 'the name you sign in to GDMS with',
    passwordLabel: 'GDMS password',
    basePlaceholder: 'https://www.gdms.cloud',
    baseHint: 'Leave blank for the US cloud. For an account in Europe, https://eu.gdms.cloud.',
  },
];

/**
 * The vendor account that lets a phone be pointed here without touching it.
 *
 * Set up once for the whole reseller: it is their account with the hardware
 * vendor, under which their stock is registered, not anything a customer
 * configures. The secret comes back masked and is only overwritten when a new
 * one is typed, so opening this screen and saving does not wipe a working key.
 *
 * Test connection is the point of trust here: this is an integration the
 * portal cannot exercise from its own tests, and a key issued for the wrong
 * region fails exactly like a wrong key -- so the operator finds out against
 * the live service, in the vendor's own words, rather than at a customer site.
 */
type ConsoleRow = {
  mac: string;
  state: 'linked' | 'vendor_only' | 'portal_only' | 'removed_here';
  vendor_account: string;
  vendor_model: string;
  vendor_ip: string;
  vendor_points_at: string;
  vendor_owner: string;
  vendor_created: string;
  vendor_serial: string;
  also_in: string[];
  device_id: number | null;
  label: string;
  tenant_name: string;
  reseller_name: string;
  serial_number: string;
  model: string;
  device_status: string;
  redirect_status: string;
  redirect_error: string;
  redirect_at: string | null;
  provisioned_at: string | null;
  provisioned_ip: string;
  provisioned_agent: string;
  refused_at: string | null;
  refused_reason: string;
};

/** What each state means, in the words somebody needs to act on it. */
const STATE_COPY: Record<ConsoleRow['state'], { label: string; tone: 'good' | 'warning' | 'critical'; hint: string }> = {
  linked: {
    label: 'linked',
    tone: 'good',
    hint: 'The vendor holds this MAC and this portal knows the phone.',
  },
  vendor_only: {
    label: 'orphan at vendor',
    tone: 'warning',
    hint:
      'The vendor is still pointing this MAC here, and no device on this portal has it. Usually a ' +
      'phone deleted while the vendor was unreachable, or hardware that moved. It will keep being ' +
      'redirected here and refused.',
  },
  portal_only: {
    label: 'not at vendor',
    tone: 'critical',
    hint:
      'This portal says the phone is registered and the vendor has never heard of it. The row is ' +
      'wrong: the handset will boot, find nothing, and come up blank. Press Register on it again.',
  },
  removed_here: {
    label: 'removed here, still at vendor',
    tone: 'warning',
    hint:
      'This phone was deregistered on this portal and the vendor is pointing its MAC here. Either ' +
      'the MAC was put back at the vendor afterwards — in its own console, or by another system on ' +
      'the same account — or the vendor could not be asked when the phone was deregistered, which ' +
      'its row then says. Delete the MAC in the vendor’s console, or press Register here if the ' +
      'phone should be pointed here after all.',
  },
};

/**
 * What the vendor's cloud holds, beside what this portal believes.
 *
 * Platform admin only, and a different question from every other panel on this
 * screen. The rest report the portal's own record -- `redirect_status` says
 * registered because a call once returned success, which is a record of
 * something that happened rather than a fact about now. The two drift both
 * ways, and neither direction is visible from one side alone:
 *
 *   a MAC the vendor still points here that this portal has no device for,
 *   which accumulates silently and is found when somebody plugs the phone in;
 *
 *   a row that says registered about a handset the vendor does not have, which
 *   every other screen here reports as fine.
 *
 * So the table is sorted worst first and the two disagreements are named in
 * words rather than left as a status anybody has to interpret.
 */
function VendorConsole() {
  const [vendor, setVendor] = useState('fanvil');
  const [showLinked, setShowLinked] = useState(false);

  const { data, isFetching, error, refetch } = useQuery({
    queryKey: ['vendor-console', vendor],
    queryFn: () => api<any>(`/provisioning/vendor-console?vendor=${vendor}`, { envelope: true }),
    // One live call per reseller account to a third party, so it is not
    // something to repeat because a window regained focus.
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  });

  const rows: ConsoleRow[] = data?.data ?? [];
  const counts = data?.counts ?? { linked: 0, vendor_only: null, portal_only: 0, unchecked: 0 };
  // Whether every account for this make was actually read. When it was not,
  // this screen must not report a count of phones missing at the vendor: it
  // did not establish one, and a screenful of red about phones that are very
  // likely fine is the one thing that would stop anybody trusting it.
  const complete: boolean = data?.complete ?? true;
  // Whether everything an account holds could be listed. The Yealink RPS JSON
  // API can fall back to asking about the MACs we already know, which settles
  // what is missing but cannot discover what we never asked about -- so the
  // orphan count is withheld rather than shown as none found.
  const enumerated: boolean = data?.enumerated ?? true;
  const problems: string[] = data?.problems ?? [];
  const accounts: any[] = data?.accounts ?? [];
  const shown = showLinked ? rows : rows.filter((r) => r.state !== 'linked');

  const columns: Column<ConsoleRow>[] = [
    {
      key: 'mac',
      header: 'MAC / phone',
      render: (r) => (
        <div>
          <p className="font-mono text-xs font-medium text-slate-900 dark:text-neutral-100">{r.mac}</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {r.label || <span className="italic">not on this portal</span>}
            {r.tenant_name && ` · ${r.tenant_name}`}
          </p>
          {r.also_in.length > 0 && (
            <p className="text-xs text-amber-600 dark:text-amber-400">
              also in {r.also_in.join(', ')}
            </p>
          )}
        </div>
      ),
    },
    {
      key: 'state',
      header: 'Agreement',
      render: (r) => (
        <div title={STATE_COPY[r.state].hint}>
          <Badge tone={STATE_COPY[r.state].tone}>{STATE_COPY[r.state].label}</Badge>
        </div>
      ),
    },
    {
      key: 'serial',
      header: 'Serial',
      render: (r) => (
        <div className="text-xs">
          {/* The portal's, because FDPS does not carry one at all. Where a
              cloud does return one it is shown underneath rather than instead:
              the two disagreeing is the interesting case, and a single column
              would hide it. */}
          <p className="font-mono text-slate-700 dark:text-neutral-300">
            {r.serial_number || <span className="font-sans italic text-slate-400">none recorded</span>}
          </p>
          {r.vendor_serial && r.vendor_serial.toLowerCase() !== r.serial_number.toLowerCase() && (
            <p className="font-mono text-amber-600 dark:text-amber-400">vendor: {r.vendor_serial}</p>
          )}
        </div>
      ),
    },
    {
      key: 'model',
      header: 'Model',
      render: (r) => (
        <div className="text-xs">
          <p className="text-slate-700 dark:text-neutral-300">{r.model || '—'}</p>
          {r.vendor_model && r.vendor_model !== r.model && (
            <p className="text-slate-400 dark:text-neutral-500">vendor: {r.vendor_model}</p>
          )}
        </div>
      ),
    },
    {
      key: 'points_at',
      header: 'Vendor record',
      render: (r) =>
        r.state === 'portal_only' ? (
          <span className="text-xs italic text-slate-400">no record</span>
        ) : (
          <div className="text-xs">
            <p className="text-slate-700 dark:text-neutral-300">{r.vendor_points_at || '—'}</p>
            <p className="text-slate-400 dark:text-neutral-500">
              {r.vendor_account}
              {r.vendor_ip && ` · last IP ${r.vendor_ip}`}
            </p>
          </div>
        ),
    },
    {
      key: 'portal',
      header: 'This portal says',
      render: (r) =>
        r.device_id === null ? (
          <span className="text-xs italic text-slate-400">no device</span>
        ) : (
          <div className="text-xs">
            <p className="text-slate-700 dark:text-neutral-300">
              {r.redirect_status || 'never registered'}
              {r.device_status && r.device_status !== 'active' && ` · ${r.device_status === 'emergency_only' ? 'emergency calls only' : r.device_status}`}
            </p>
            {r.redirect_error && (
              <p className="text-amber-600 dark:text-amber-400">{r.redirect_error}</p>
            )}
          </div>
        ),
    },
    {
      key: 'fetched',
      header: 'Last fetched',
      render: (r) => (
        <div className="text-xs">
          {r.provisioned_at ? (
            <>
              <p className="text-slate-700 dark:text-neutral-300" title={r.provisioned_at}>
                {relative(r.provisioned_at)}
              </p>
              {/* The firmware, which is the first thing to check when a phone
                  fetches its file and nothing changes: a config written for
                  the wrong firmware family downloads perfectly, applies
                  nothing, and reports no error. */}
              <p className="max-w-xs truncate text-slate-400 dark:text-neutral-500" title={r.provisioned_agent}>
                {r.provisioned_agent || r.provisioned_ip}
              </p>
            </>
          ) : r.refused_at ? (
            <p className="text-amber-600 dark:text-amber-400" title={r.refused_reason}>
              refused {relative(r.refused_at)}
            </p>
          ) : (
            <span className="italic text-slate-400">never</span>
          )}
        </div>
      ),
    },
  ];

  return (
    <>
      <ErrorNote error={error} />

      <div className="mb-6 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <StatTile label="In step" value={String(counts.linked)} sub="Vendor and portal agree" />
        <StatTile
          label="Orphans at the vendor"
          value={enumerated ? String(counts.vendor_only ?? 0) : '—'}
          tone={enumerated && counts.vendor_only ? 'warning' : undefined}
          sub={
            enumerated
              ? 'Pointed here, unknown to this portal'
              : 'Not looked for — this account cannot be listed'
          }
        />
        <StatTile
          label="Missing at the vendor"
          value={complete ? String(counts.portal_only) : '—'}
          tone={complete && counts.portal_only ? 'warning' : undefined}
          sub={
            complete
              ? 'Said to be registered, but is not'
              : `Not checked — ${counts.unchecked} phone(s) claim to be registered`
          }
        />
        <StatTile label="Accounts read" value={String(accounts.length)} sub="Across every reseller" />
      </div>

      <Card className="mb-6">
        <CardHeader
          title="Vendor console"
          subtitle="What the vendor's cloud actually holds, checked against what this portal believes"
          action={
            <div className="flex flex-wrap items-center gap-2">
              <Select value={vendor} onChange={(e) => setVendor(e.target.value)} aria-label="Vendor">
                <option value="fanvil">Fanvil (FDPS)</option>
                <option value="yealink">Yealink (RPS / YMCS)</option>
                <option value="polycom">Poly (ZTP)</option>
                <option value="grandstream">Grandstream (GDMS)</option>
              </Select>
              <Button onClick={() => setShowLinked((v) => !v)}>
                {showLinked ? 'Only disagreements' : `Show all ${rows.length}`}
              </Button>
              <Button variant="primary" disabled={isFetching} onClick={() => refetch()}>
                {isFetching ? 'Reading…' : 'Refresh'}
              </Button>
            </div>
          }
        />

        {/* Named rather than swallowed. A console that quietly drew nothing
            because one reseller's key expired is exactly the silence this
            screen exists to remove. */}
        {problems.map((p) => (
          <p
            key={p}
            className="mb-3 rounded-lg bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:bg-amber-950/40 dark:text-amber-300"
          >
            {p}
          </p>
        ))}

        {isFetching && !rows.length ? (
          <LoadingBlock label="Asking the vendor" />
        ) : (
          <DataTable
            columns={columns}
            rows={shown}
            rowKey={(r) => r.mac}
            empty={
              rows.length
                ? 'Every phone the vendor holds matches a device here.'
                : 'Nothing came back. Either no phone has been registered with this vendor yet, or no account is set up.'
            }
            paginate="vendor-console"
          />
        )}
      </Card>
    </>
  );
}

function RedirectAccountCard({
  vendor,
  title,
  blurb,
  idLabel,
  idPlaceholder,
  secretLabel,
  secretPlaceholder,
  basePlaceholder,
  baseHint,
  loginLabel,
  loginPlaceholder,
  loginHint,
  passwordLabel,
}: RedirectVendor) {
  const { data, refetch } = useQuery({
    queryKey: ['redirect-account', vendor],
    queryFn: () => api<any>(`/provisioning/redirect-account?vendor=${vendor}`),
  });
  const [form, setForm] = useState<any>(null);
  const [tested, setTested] = useState<{ ok: boolean; detail: string } | null>(null);

  // Seed the form from the server once, then leave it to the user. The secret
  // is never sent back, so its field starts blank with a placeholder saying a
  // key is already stored.
  const f = form ?? {
    access_key_id: data?.access_key_id ?? '',
    access_key: '',
    base_url: data?.base_url ?? '',
    ...(loginLabel ? { login_name: data?.login_name ?? '' } : {}),
    ...(passwordLabel ? { login_password: '' } : {}),
  };
  const set = (p: any) => setForm({ ...f, ...p });

  const save = useAction({
    request: () => put('/provisioning/redirect-account', { vendor, ...f }),
    invalidate: [['redirect-account', vendor], ['provisioning-status']],
    success: 'Saved',
    onDone: () => {
      setTested(null);
      // The secrets are kept on the server now, so not here as well.
      if (loginLabel) setForm(null);
      refetch();
    },
  });
  const wrong = fieldErrors(save.error);

  const test = useAction({
    request: () => post('/provisioning/redirect-account/test', { vendor }),
    invalidate: [['redirect-account', vendor]],
    onDone: (res: any) => setTested(res),
  });

  return (
    <Card className="mb-6 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-neutral-100">{title}</h3>
          <p className="mt-0.5 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">{blurb}</p>
        </div>
        {data?.configured && (
          <Badge tone={data.status === 'ok' ? 'good' : data.status === 'error' ? 'critical' : 'neutral'}>
            {data.status === 'ok' ? 'connected' : data.status === 'error' ? 'key rejected' : 'not tested'}
          </Badge>
        )}
      </div>

      <ErrorNote error={save.error ?? test.error} />

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <Field label={idLabel} error={wrong.access_key_id}>
          <Input autoComplete="off" value={f.access_key_id} onChange={(e) => set({ access_key_id: e.target.value })} placeholder={idPlaceholder} />
        </Field>
        <Field
          label={secretLabel}
          error={wrong.access_key}
          hint={data?.configured ? 'A key is stored — leave blank to keep it' : undefined}
        >
          <Input
            type="password"
            autoComplete="new-password"
            value={f.access_key}
            onChange={(e) => set({ access_key: e.target.value })}
            placeholder={data?.configured ? '••••••••••••' : secretPlaceholder}
          />
        </Field>
        {loginLabel && (
          <Field label={loginLabel} error={wrong.login_name} hint={loginHint}>
            <Input
              autoComplete="off"
              value={f.login_name}
              onChange={(e) => set({ login_name: e.target.value })}
              placeholder={loginPlaceholder}
            />
          </Field>
        )}
        {passwordLabel && (
          <Field
            label={passwordLabel}
            error={wrong.login_password}
            hint={data?.has_login_secret ? 'Stored in the form Grandstream asks for — leave blank to keep it' : undefined}
          >
            <Input
              type="password"
              autoComplete="new-password"
              value={f.login_password}
              onChange={(e) => set({ login_password: e.target.value })}
              placeholder={data?.has_login_secret ? '••••••••••••' : undefined}
            />
          </Field>
        )}
        <Field label="API base URL" className="sm:col-span-2" hint={baseHint}>
          <Input value={f.base_url} onChange={(e) => set({ base_url: e.target.value })} placeholder={basePlaceholder} />
        </Field>
      </div>

      <div className="mt-3 flex items-center gap-2">
        <Button variant="primary" size="sm" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>
        <Button
          size="sm"
          disabled={test.isPending || !data?.configured}
          onClick={() => test.mutate(undefined)}
        >
          {test.isPending ? 'Testing…' : 'Test connection'}
        </Button>
      </div>

      {tested && (
        <p
          className={cx(
            'mt-3 rounded-lg px-3 py-2.5 text-xs leading-relaxed',
            tested.ok
              ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300'
              : 'bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300',
          )}
        >
          {tested.ok ? '✓ ' : ''}
          {tested.detail}
        </p>
      )}

      {data?.last_error && !tested && (
        <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
          Last test: {data.last_error}
        </p>
      )}
    </Card>
  );
}

/**
 * The profile in Poly's console that sends one customer's phones here.
 *
 * Poly's API can put a phone under a profile and cannot make one, so this is
 * the one step nobody can do for the operator. It shows exactly what to type
 * there, and is told when it is done; until then no Poly phone on the account
 * is registered, because Poly would not say that the profile is missing.
 */
function PolyProfileCard({ params, customer }: { params: any; customer: string }) {
  const { data, error } = useQuery({
    queryKey: ['poly-profile', params],
    queryFn: () => api<any>(`/provisioning/poly-profile${qs(params)}`),
  });
  const [name, setName] = useState<string | null>(null);
  const [password, setPassword] = useState<string | null>(null);

  const fresh: any[] = [['poly-profile'], ['provisioning-status']];
  const make = useAction({
    request: () => post(`/provisioning/account-credentials${qs(params)}`, {}),
    invalidate: fresh,
    success: 'Login made',
  });
  const show = useAction({
    request: () => api<any>(`/provisioning/account-credentials${qs(params)}`),
    invalidate: [],
    onDone: (res: any) => setPassword(res?.password ?? ''),
  });
  const save = useAction({
    request: (ready: boolean) =>
      put(`/provisioning/poly-profile${qs(params)}`, { name: ready ? typed.trim() : '', login: data?.login }),
    invalidate: fresh,
    success: (_res: any, ready: boolean) =>
      ready ? 'Saved — new Poly phones here are registered by themselves now' : 'Saved',
    onDone: () => setName(null),
  });

  if (!data) return error ? <ErrorNote error={error} /> : null;
  const typed = name ?? (data.name || data.suggested_name || '');

  const line = (label: string, value: string) => (
    <div className="grid gap-0.5 sm:grid-cols-[10rem_1fr] sm:gap-3">
      <dt className="text-xs text-slate-500 dark:text-neutral-400">{label}</dt>
      <dd className="tnum min-w-0 break-all font-mono text-xs text-slate-800 dark:text-neutral-200">{value}</dd>
    </div>
  );

  return (
    <Card className="mb-6 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-neutral-100">Poly profile for {customer}</h3>
          <p className="mt-0.5 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
            Make one profile in Poly&rsquo;s ZTP console with the values below, then say here that it is there. Poly gives
            the portal no way to make it, or to check it.
          </p>
        </div>
        <Badge tone={data.ready ? 'good' : 'warning'}>
          {data.ready ? 'made' : data.out_of_date ? 'has the old login' : 'not made yet'}
        </Badge>
      </div>

      <ErrorNote error={make.error ?? show.error ?? save.error} />

      {!data.login ? (
        <div className="mt-4">
          <p className="mb-3 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
            The profile has to hold a login for this customer&rsquo;s phones, and there is none yet.
          </p>
          <Button size="sm" variant="primary" disabled={make.isPending} onClick={() => make.mutate(undefined)}>
            Make the login
          </Button>
        </div>
      ) : (
        <>
          {data.out_of_date && (
            <p className="mt-4 rounded-lg bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
              This customer&rsquo;s login was replaced after the profile was made. Put the new one in the profile, then
              press the button below.
            </p>
          )}
          <dl className="mt-4 space-y-2.5">
            {line('Server type', data.server_type)}
            {line('Server address', data.server_address)}
            {line('Server user', data.login)}
            <div className="grid gap-0.5 sm:grid-cols-[10rem_1fr] sm:gap-3">
              <dt className="text-xs text-slate-500 dark:text-neutral-400">Server password</dt>
              <dd className="tnum min-w-0 break-all font-mono text-xs text-slate-800 dark:text-neutral-200">
                {password ?? (
                  <Button size="sm" disabled={show.isPending} onClick={() => show.mutate(undefined)}>
                    Show
                  </Button>
                )}
              </dd>
            </div>
          </dl>
          <div className="mt-4">
            <Field label="Profile name" hint="Exactly as it is in the ZTP console. The name shown here is a suggestion.">
              <Input value={typed} onChange={(e) => setName(e.target.value)} />
            </Field>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="primary"
              disabled={save.isPending || !typed.trim() || (data.ready && typed.trim() === data.name)}
              onClick={() => save.mutate(true)}
            >
              The profile is made
            </Button>
            {data.name && (
              <Button size="sm" variant="ghost" disabled={save.isPending} onClick={() => save.mutate(false)}>
                It is gone
              </Button>
            )}
          </div>
        </>
      )}
    </Card>
  );
}

/**
 * The address the phones fetch from, and the switch that decides when.
 *
 * On this screen rather than in Settings because it is half of the job: a
 * template with nowhere to serve it from provisions nothing, and the two
 * questions somebody has here -- "what URL do I put in the phone" and "why is
 * it not answering" -- are answered in the same place.
 */
function ServerCard({ server, params }: { server: Server | null; params: any }) {
  const [copied, setCopied] = useState(false);

  const enable = useAction({
    request: () => post(`/provisioning/server/token${qs(params)}`, {}),
    invalidate: [['provisioning-status'], ['provisioning-phonebook']],
    success: 'Provisioning URL ready',
  });

  if (!server) return null;

  return (
    <Card className="mb-6 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-neutral-100">
            Provisioning URL
          </h3>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">
            What the phones fetch from. Put it in the handset, or hand it out with DHCP option 66.
          </p>
        </div>
        {/* Issued once and then permanent. There is no New URL and no Switch
            off: the address is written into the vendor's cloud for every phone
            registered through RPS or FDPS, and into the handsets themselves by
            their config file, so changing it here would strand the fleet at
            sites nobody can reach -- silently, until a phone is next reset. */}
        {!server.enabled && (
          <div className="flex gap-2">
            <Button needs="POST /api/provisioning/server/token" variant="primary" size="sm" disabled={enable.isPending} onClick={() => enable.mutate(undefined)}>
              Turn it on
            </Button>
          </div>
        )}
      </div>

      <ErrorNote error={enable.error} />

      {server.enabled ? (
        <>
          <div className="mt-4 flex items-center gap-2">
            <code className="tnum block flex-1 overflow-x-auto rounded-lg bg-slate-900 px-3 py-2 font-mono text-[11px] text-slate-100">
              {server.url || "The portal's public address is not configured (PUBLIC_BASE_URL)"}
            </code>
            {/* Part of it is hidden from a limited staff login: a phone given that address would find nothing. */}
            {server.url && !server.url.includes('(hidden)') && (
              <Button
                size="sm"
                onClick={() => {
                  navigator.clipboard?.writeText(server.url);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 2000);
                }}
              >
                {copied ? 'Copied' : 'Copy'}
              </Button>
            )}
          </div>

          <p className="mt-3 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
            <span className="font-medium text-slate-600 dark:text-neutral-300">
              This address is permanent.
            </span>{' '}
            It is written into the vendor&rsquo;s cloud for every phone registered through one, and into the handsets themselves by the file they fetch, so it cannot be reissued
            or switched off from here — a new one would strand the fleet at sites nobody can reach,
            and nothing would report it until a phone was next reset.
          </p>
          <p className="mt-2 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
            Phones on this account fetch <span className="font-medium">whenever they boot</span>,
            which is what a handset redirected here by RPS or FDPS needs: it is unboxed or factory
            reset at a moment nobody chose. It also means the URL hands out SIP passwords
            continuously — so give each phone its own credentials, which is what the endpoint
            checks and the only thing here that can still be reissued.
          </p>
        </>
      ) : (
        <p className="mt-3 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
          Off. You can still download config files and serve them yourself — turning this on means the
          portal answers the phones directly, which is what makes a handset configure itself from
          nothing but its MAC address.
        </p>
      )}

      {server.problem && (
        <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
          {server.problem}
        </p>
      )}
    </Card>
  );
}

/**
 * The model and firmware out of a phone's User-Agent.
 *
 * Yealink sends "Yealink SIP-T54W 96.86.0.15 00:15:65:ab:cd:ef" and the
 * middle of that is the answer to the question a fetched-but-unapplied file
 * raises. Anything unrecognised is shown as it arrived rather than guessed at.
 */
function firmwareOf(agent: string | undefined) {
  if (!agent) return '';
  const version = /\b\d+\.\d+\.\d+[\d.]*/.exec(agent)?.[0];
  const model = /(SIP-\w+|VVX[\w -]*|GXP\w+|GRP\w+)/i.exec(agent)?.[0];
  return [model, version].filter(Boolean).join(' ') || agent.slice(0, 28);
}

/** Phones waiting on the same thing, said once. */
function groupByReason(blocked: Blocked[]) {
  const groups = new Map<string, string[]>();
  for (const b of blocked) {
    const reason = b.problems.join(' ');
    groups.set(reason, [...(groups.get(reason) ?? []), b.label]);
  }
  return [...groups]
    .map(([reason, labels]) => ({ reason, labels }))
    .sort((a, b) => b.labels.length - a.labels.length);
}

const textareaClass =
  'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs shadow-sm ' +
  'focus:border-brand-500 focus:ring-1 focus:ring-brand-500 focus:outline-none ' +
  'dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100';

function ModelModal({
  model,
  variables,
  readOnly,
  onClose,
}: {
  model: Model | null;
  variables: Variable[];
  readOnly: boolean;
  onClose: () => void;
}) {
  const [form, setForm] = useState<any>(
    model ?? {
      vendor: '',
      model: '',
      file_pattern: '{mac}.cfg',
      format: 'text',
      template: '',
      notes: '',
      status: 'active',
    },
  );
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));
  const [preview, setPreview] = useState<any>(null);
  const [restored, setRestored] = useState(false);
  const drifted = model?.standing === 'edited' && !restored;
  // Testing is open to whoever may write templates, and to somebody reading a
  // platform one too: it changes nothing.
  const { isSuper, isResellerAdmin } = useAuth();
  const [testing, setTesting] = useState(false);

  const save = useAction({
    request: (body: any) =>
      model ? patch(`/provisioning/models/${model.id}`, body) : post('/provisioning/models', body),
    invalidate: [['phone-models']],
    success: model ? 'Template saved' : 'Phone model added',
    onDone: onClose,
  });

  /**
   * Puts a starter back to the template this release ships.
   *
   * The only way out of a state the upgrade mechanism will not touch: a
   * starter that has been edited is never replaced automatically -- an upgrade
   * that overwrote somebody's edits would undo decisions -- so every parameter
   * added since the edit is missing from the files it renders, for good, and
   * nothing on this screen said so.
   *
   * It asks first, because it discards work.
   */
  const restore = useAction({
    request: () => post(`/provisioning/models/${model?.id}/restore`),
    invalidate: [['phone-models']],
    success: 'Restored — re-read or reboot the phones on this model to pick it up',
    onDone: (d: any) => {
      setForm({ ...form, template: d?.template ?? form.template });
      // The banner and the button come off the row this modal was opened with,
      // and that object does not change under it when the list refetches. Say
      // so locally, or the warning sits there over a template that no longer
      // has anything wrong with it.
      setRestored(true);
    },
  });

  const tryIt = useAction({
    request: () =>
      post('/provisioning/preview', {
        template: form.template,
        format: form.format,
        file_pattern: form.file_pattern,
      }),
    onDone: setPreview,
  });

  // Named here as well as refused by the server, because the server only sees
  // it on save and this is the thing somebody is looking at while typing.
  const known = new Set(variables.map((v) => v.name));
  const unknown = [
    ...new Set(
      [...String(form.template ?? '').matchAll(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi)]
        .map((m) => m[1])
        .filter((n) => !known.has(n.toLowerCase())),
    ),
  ];

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={model ? `${model.vendor} ${model.model}` : 'Add a phone model'}
      description={
        readOnly
          ? 'A platform template. Copy it from the list to make one you can edit.'
          : 'The file this make and model asks for when it boots, and what goes in it'
      }
      footer={
        <>
          <Button onClick={onClose}>{readOnly ? 'Close' : 'Cancel'}</Button>
          {(isSuper || isResellerAdmin) && (
            <Button disabled={!form.template} aria-expanded={testing} onClick={() => setTesting((v) => !v)}>
              {testing ? 'Hide test' : 'Test'}
            </Button>
          )}
          {!readOnly && (
            <>
              {drifted && (
                <Button needs="POST /api/provisioning/models/:id/restore"
                  disabled={restore.isPending}
                  onClick={() =>
                    confirm(
                      'Replace this template with the one this release ships?\n\n'
                        + 'Your edits are discarded. The text being replaced is kept in the '
                        + 'activity log.',
                    ) && restore.mutate(undefined)
                  }
                >
                  {restore.isPending ? 'Restoring…' : 'Restore shipped template'}
                </Button>
              )}
              <Button needs="POST /api/provisioning/preview" disabled={tryIt.isPending} onClick={() => tryIt.mutate(undefined)}>
                {tryIt.isPending ? 'Rendering…' : 'Preview'}
              </Button>
              <Button needs="PATCH /api/provisioning/models/:id" variant="primary" disabled={save.isPending} onClick={() => save.mutate(form)}>
                {save.isPending ? 'Saving…' : 'Save'}
              </Button>
            </>
          )}
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error ?? tryIt.error ?? restore.error} />

        {/* Said on the screen, not only in a script. A starter that has drifted
            never upgrades again, and until now the only sign of it was a
            setting that quietly did not reach the phones. */}
        {drifted && (
          <div className="space-y-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
            <p>
              This has been edited away from the template the platform ships, so it is left alone by
              upgrades — anything added to the shipped one since is missing here. Restore it below to
              take the current one, or keep yours and add the parameters by hand.
            </p>
            {/* What restoring would discard, so the choice is made knowing the
                cost: two lines added reads very differently from a different file. */}
            {model?.drift?.summary && (
              <p className="font-medium">
                {model.drift.summary[0].toUpperCase() + model.drift.summary.slice(1)}.
              </p>
            )}
            {model?.drift && model.drift.added.length > 0 && (
              <p className="truncate font-mono text-[11px]">
                + {model.drift.added.slice(0, 3).map((l) => l.trim()).join('  ·  ')}
                {model.drift.added.length > 3 ? ` … and ${model.drift.added.length - 3} more` : ''}
              </p>
            )}
            {model?.drift && model.drift.removed.length > 0 && (
              <p className="truncate font-mono text-[11px]">
                − {model.drift.removed.slice(0, 3).map((l) => l.trim()).join('  ·  ')}
                {model.drift.removed.length > 3
                  ? ` … and ${model.drift.removed.length - 3} more`
                  : ''}
              </p>
            )}
          </div>
        )}
        {model?.standing === 'behind' && (
          <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
            An older version of the shipped template. Restarting the portal replaces it with the
            current one.
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Make" error={fieldErrors(save.error).vendor}>
            <Input
              value={form.vendor}
              disabled={readOnly}
              onChange={(e) => set({ vendor: e.target.value })}
              placeholder="Yealink"
            />
          </Field>
          <Field label="Model" error={fieldErrors(save.error).model}>
            <Input
              value={form.model}
              disabled={readOnly}
              onChange={(e) => set({ model: e.target.value })}
              placeholder="T54W"
            />
          </Field>
          <Field
            label="File the phone asks for"
            hint="{mac} becomes the handset's own MAC — Yealink {mac}.cfg, Grandstream cfg{mac}.xml, Polycom {mac}-phone.cfg"
          >
            <Input
              value={form.file_pattern}
              disabled={readOnly}
              onChange={(e) => set({ file_pattern: e.target.value })}
            />
          </Field>
          <Field label="Format" hint="Decides how a value with an & or a < in it is escaped">
            <Select value={form.format} disabled={readOnly} onChange={(e) => set({ format: e.target.value })}>
              <option value="text">Plain text (key = value)</option>
              <option value="xml">XML</option>
            </Select>
          </Field>
        </div>

        <Field
          label="Template"
          error={fieldErrors(save.error).template}
          hint="Anything in {{double braces}} is replaced per phone. Everything else is copied through."
        >
          <textarea
            rows={14}
            spellCheck={false}
            value={form.template}
            disabled={readOnly}
            onChange={(e) => set({ template: e.target.value })}
            className={textareaClass}
          />
        </Field>

        {/* A placeholder that names nothing renders as those characters, and
            the phone stores them as its password. Said while somebody is
            typing, not when a handset fails to register three days later. */}
        {!!unknown.length && (
          <p className="rounded-lg bg-red-50 px-3 py-2.5 text-xs leading-relaxed text-red-700 dark:bg-red-950/40 dark:text-red-300">
            Nothing is called {unknown.map((u) => `{{${u}}}`).join(', ')}. A phone would be given those
            characters exactly as written.
          </p>
        )}

        <details className="rounded-lg border border-slate-200 px-3 py-2 dark:border-neutral-800">
          <summary className="cursor-pointer text-xs font-medium text-slate-700 dark:text-neutral-300">
            What you can put in the template ({variables.length})
          </summary>
          <dl className="mt-2 space-y-1">
            {variables.map((v) => (
              <div key={v.name} className="flex gap-3 text-xs">
                <dt className="tnum w-44 shrink-0 font-mono text-brand-700 dark:text-brand-400">
                  {`{{${v.name}}}`}
                </dt>
                <dd className="text-slate-600 dark:text-neutral-400">{v.description}</dd>
              </div>
            ))}
          </dl>
        </details>

        <Field label="Notes" hint="Firmware this was written for, where the provisioning URL lives on the phone">
          <textarea
            rows={2}
            value={form.notes}
            disabled={readOnly}
            onChange={(e) => set({ notes: e.target.value })}
            className={cx(textareaClass, 'font-sans')}
          />
        </Field>

        {!readOnly && (
          <Field label="Status">
            <Select value={form.status} onChange={(e) => set({ status: e.target.value })}>
              <option value="active">Active</option>
              <option value="disabled">Disabled — cannot be used for new files</option>
            </Select>
          </Field>
        )}

        {testing && <TemplateTest form={form} />}

        {preview && (
          <div>
            <p className="mb-1.5 text-xs font-medium text-slate-700 dark:text-neutral-300">
              Rendered against a sample phone, saved as{' '}
              <span className="tnum font-mono">{preview.filename}</span>
            </p>
            <pre className="max-h-64 overflow-auto rounded-lg bg-slate-900 px-3 py-2.5 font-mono text-[11px] leading-relaxed text-slate-100">
              {preview.body}
            </pre>
            <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">
              The password here is a placeholder, not a real credential.
            </p>
          </div>
        )}
      </div>
    </Modal>
  );
}

/** The exact bytes a phone would be served. */
function FileModal({ phone, onClose }: { phone: Ready; onClose: () => void }) {
  const { data, isLoading, error } = useQuery({
    queryKey: ['provisioning-file', phone.device_id],
    queryFn: () => api<any>(`/provisioning/devices/${phone.device_id}`),
  });

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={phone.label}
      description={`${phone.model} · served as ${phone.filename}`}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button
            variant="primary"
            onClick={() => download(`/provisioning/devices/${phone.device_id}/file`, phone.filename)}
          >
            Download
          </Button>
        </>
      }
    >
      {isLoading ? (
        <LoadingBlock />
      ) : (
        <div className="space-y-3">
          <ErrorNote error={error} />
          {!!data?.unknown?.length && (
            <p className="rounded-lg bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
              This template refers to {data.unknown.map((u: string) => `{{${u}}}`).join(', ')}, which is
              nothing — those characters are in the file below exactly as written.
            </p>
          )}
          {data?.warning && (
            <p className="rounded-lg bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
              {data.warning}
            </p>
          )}
          <pre className="max-h-[45vh] overflow-auto rounded-lg bg-slate-900 px-3 py-2.5 font-mono text-[11px] leading-relaxed text-slate-100">
            {data?.body}
          </pre>
          {/* The file is the credential. Anybody who can fetch it can register
              as this phone, which is the whole reason provisioning servers are
              worth locking down. */}
          <p className="rounded-lg bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:bg-neutral-900 dark:text-neutral-400">
            This file contains the handset's SIP password in the clear — a phone has to be able to read
            it. Serve it over HTTPS, from a directory that is not browsable, and delete it once the
            phone has taken it if your provisioning server can.
          </p>
        </div>
      )}
    </Modal>
  );
}
