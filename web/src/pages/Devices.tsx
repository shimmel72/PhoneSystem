import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenant, useTenantScope } from '../lib/tenant';
import { del, patch, post, put, useAction } from '../lib/hooks';
import { relative } from '../lib/format';
import { fieldError, toastMessage } from '../lib/errors';
import { StatTile } from '../components/charts';
import { E911Badge, E911Gaps, LocationModal, e911Summary, type E911Row } from '../components/e911';
import {
  Badge, Button, Card, Column, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal,
  PageHeader, Select, StatusDot, cx,
} from '../components/ui';
import { DeviceTest } from '../components/test-phone';
import { SetupCode } from '../components/setup-code';
import { SiteChecksModal, useSites, type Site, type SiteCheck } from '../components/sites';

/** A device just added, with what the server says about 911 on it. */
type NewDevice = Device & { e911?: { registered: boolean; warning: string; notice_warning: string } };

type Device = {
  id: number;
  user_id: number | null;
  extension_id: number | null;
  label: string;
  kind: string;
  vendor: string;
  model: string;
  phone_model_id: number | null;
  phone_model_name: string | null;
  mac_address: string;
  serial_number: string;
  sip_username: string;
  transport: string;
  codecs: string;
  max_contacts: number;
  status: string;
  /** Who or what switched it off: 'admin', 'signed_out', 'login_off', 'line_off', or '' when on or not recorded. */
  disabled_by: string;
  last_seen_at: string | null;
  user_name: string | null;
  user_email: string | null;
  extension_number: string | null;
  extension_name: string | null;
  /** Where the handset stands. It says nothing about where a 911 call sends anybody. */
  site_id: number | null;
  install_id: string;
  app_seen_at: string | null;
  push_platform: string | null;
  push_status: string | null;
  push_error: string | null;
  is_mine: boolean;
};

/** One row of /system/registrations: what the switch says about a device right now. */
type Registration = {
  device_id: number;
  state: string;
  registered: boolean;
  on_switch: boolean;
  contact: string;
  user_agent: string;
  latency_ms: number | null;
  last_seen_at?: string | null;
};

type LiveTone = 'neutral' | 'good' | 'warning' | 'critical';

/** A device the mobile app signed itself in as, rather than one somebody added. */
const isAppInstall = (d: Device) => d.kind === 'mobile' && !!d.install_id;

/**
 * An app install nobody is signed in on.
 *
 * Signing out disables the row rather than deleting it -- the row is the
 * install's identity, and deleting it made signing back in mint a second
 * device. So a disabled app install is the ordinary aftermath of somebody
 * pressing sign out, not a fault.
 *
 * Unless an administrator switched it off, which is recorded since sign-in
 * stopped undoing it. One switched off before that was recorded is shown as
 * signed out, which is how signing in still treats it.
 */
const isSignedOut = (d: Device) => isAppInstall(d) && d.status === 'disabled' && d.disabled_by !== 'admin' && !wentOffWith(d);

/** Switched off along with a login or a line, and put back by itself when that is switched on again. */
const wentOffWith = (d: Device) => d.disabled_by === 'login_off' || d.disabled_by === 'line_off';
const WENT_OFF: Record<string, string> = {
  login_off: 'because the login it was with is switched off. It comes back by itself when that login is switched on again.',
  line_off: 'because its line is switched off. It comes back by itself when the line is in service again.',
};

/** Reaches 911, 933, 988 and 711 and no other number. */
const isEmergencyOnly = (d: { status: string }) => d.status === 'emergency_only';
/** What can be kept that way: a phone somebody can pick up where it stands. The server's list is lib/emergency-only.js. */
const CAN_STAY = ['desk_phone', 'ata', 'fax_ata', 'conference'];

/**
 * Whether this device gets its SIP credential without anybody typing it.
 *
 * A handset with a provisioning template reads it out of the config file it
 * fetches; the app is handed one when somebody signs in. Neither has ever
 * needed a password shown here, so neither gets one -- the server withholds
 * it, and this only decides what the button says.
 *
 * Deliberately not the whole of the server's test, which also checks the
 * template is usable. This is a label; the server's answer is the one that
 * decides, and it says why in `password_reason`.
 */
const selfProvisions = (d: Device) => d.kind === 'mobile' || d.phone_model_id !== null;

/**
 * A softphone somebody sets up themselves, which can be done by scanning a
 * code. The server says when one of these cannot be (its transport, or an
 * address the platform has not set), and the dialog shows that.
 */
const canScan = (d: Device) => d.kind === 'softphone' && d.phone_model_id === null && d.status === 'active';

/** Software standing in for a phone, made on the Phone provisioning page. */
const isTestPhone = (d: Device) => d.kind === 'test_phone';

/** Whether a device reads its settings out of a file, so there is one to test. */
const hasFile = (d: Device) => !['mobile', 'webrtc', 'softphone'].includes(d.kind) && (d.phone_model_id !== null || isTestPhone(d));

const KINDS: Record<string, string> = {
  desk_phone: 'Desk phone',
  softphone: 'Softphone',
  mobile: 'Mobile app',
  webrtc: 'Browser phone',
  ata: 'ATA / analogue',
  conference: 'Conference phone',
  test_phone: 'Test phone',
};

/**
 * Devices are the things that register. A person may have several, all
 * ringing on their line, which is why this is its own tab rather than a
 * field on the extension.
 */
export function Devices() {
  const { user, canEdit } = useAuth();
  const { current } = useTenant();
  const { params, ready } = useTenantScope();
  const [editing, setEditing] = useState<Device | null>(null);
  const [creating, setCreating] = useState(false);
  const [credentials, setCredentials] = useState<Device | null>(null);
  const [keys, setKeys] = useState<Device | null>(null);
  const [testing, setTesting] = useState<Device | null>(null);
  /** The softphone being set up by scanning. Out of sight while its 911 address is being typed, and back after. */
  const [scanning, setScanning] = useState<Device | null>(null);
  const [search, setSearch] = useState('');
  /**
   * Narrowed to one person, or one line, by clicking their name on a row.
   *
   * A device is named after its make now, so several on an account read the
   * same -- which is fine, because a phone is not found by its name. It is
   * found by whose desk it is on. The list is already one company's, so the
   * next question is always "which of these are Dana's", and the answer is on
   * every row already: clicking it is shorter than typing it, and cannot be
   * spelled wrong.
   *
   * By id rather than by name, because two people can share one.
   */
  const [userFilter, setUserFilter] = useState<{ id: number; name: string } | null>(null);
  const [extFilter, setExtFilter] = useState<string | null>(null);
  /** The device whose 911 address is being set, and the one just added without one. */
  const [locating, setLocating] = useState<E911Row | null>(null);
  const [justAdded, setJustAdded] = useState<NewDevice | null>(null);
  /**
   * `?user=<id>` arrives from the Users page's 911 column, which links to a
   * person's devices because that is where their 911 addresses are. Read once
   * the list is in, since the chip wants the name and the link carries an id.
   */
  const [searchParams, setSearchParams] = useSearchParams();

  // isPending, not isLoading. `isLoading` is `isPending && isFetching`, so a
  // query held back by `enabled` reports false -- and with `data` defaulted to
  // an empty list, the page then states as fact that there is nothing here.
  // "You have no users" when you have two is worse than a spinner.
  const { data: devices = [], isPending: isLoading } = useQuery({
    queryKey: ['devices', params],
    queryFn: () => api<Device[]>(`/devices${qs(params)}`),
    enabled: ready,
  });

  /**
   * What is registered right now, from the switch, every ten seconds.
   *
   * The Status column used to show the row's own `status` -- active or
   * disabled -- which is a decision somebody made in the edit dialog, read on
   * a list of phones as though it were a fact about the phones. It is not: a
   * device can be "active" and sitting unplugged in a drawer. The question
   * anybody looking at this page is asking is whether the handset is
   * registered, and the switch is the only thing that knows. This is the same
   * answer the Live calls page draws, joined to each row here and refreshed
   * without anybody pressing anything.
   *
   * The switch's silence is a state of its own, not a row of grey badges: a
   * portal that cannot ask says so, rather than showing every phone as
   * unregistered on a morning when the fault is the AMI connection.
   */
  const registrations = useQuery({
    queryKey: ['registrations', params],
    queryFn: () => api<Registration[]>(`/system/registrations${qs(params)}`),
    enabled: ready,
    refetchInterval: 10_000,
  });
  const liveByDevice = new Map((registrations.data ?? []).map((r) => [r.device_id, r]));

  /**
   * Each device's 911 address, from the same list the Emergency page reads.
   *
   * A 911 address belongs to a device, so this page -- where devices are
   * added -- shows whether each one has one, and sets it. The Emergency page
   * stays the full list; this is the same rows, joined by device.
   */
  const e911 = useQuery({
    queryKey: ['e911', params],
    queryFn: () => api<E911Row[]>(`/e911${qs(params)}`),
    enabled: ready,
  });
  const e911ByDevice = new Map((e911.data ?? []).map((r) => [r.device_id, r]));

  // An account with one office has no sites, and then nothing here speaks of them.
  const { data: sites = [] } = useSites(params, ready);
  const siteName = new Map(sites.map((s) => [s.id, s.name]));
  /** Phones just put on a site whose 911 address nobody has answered for there. */
  const [asking, setAsking] = useState<{ checks: SiteCheck[]; warning?: string } | null>(null);

  useEffect(() => {
    const wanted = Number(searchParams.get('user'));
    if (!wanted || !devices.length) return;
    const held = devices.find((d) => d.user_id === wanted);
    if (held) setUserFilter({ id: wanted, name: held.user_name ?? 'this person' });
    searchParams.delete('user');
    setSearchParams(searchParams, { replace: true });
  }, [devices, searchParams, setSearchParams]);

  /**
   * The one line the Status column says, in order of what matters most.
   *
   * Switched off and signed out come first: they are decisions, and a phone
   * somebody switched off is not "not registered" as though something were
   * wrong with it. Then the switch's answer, or the fact that it gave none.
   */
  const live = (d: Device): { tone: LiveTone; label: string; hint: string; detail?: string } => {
    if (isSignedOut(d)) {
      // Disabled in the same column and for the same reason a handset is --
      // it cannot register, it is not dialled -- but this one was switched
      // off by the person holding it, by signing out, and the row survives
      // so that signing back in is the same install rather than a second.
      return {
        tone: 'neutral',
        label: 'signed out',
        hint: 'Signed out on the phone: nobody is signed in on this install. Signing in on it switches it back on.',
      };
    }
    if (d.status === 'disabled') {
      return {
        tone: 'neutral',
        label: 'switched off',
        // An app install says who, because its holder cannot undo this one by
        // signing in -- the app is refused -- and the person they ask will
        // look here.
        hint: isAppInstall(d)
          ? wentOffWith(d)
            ? `Switched off ${WENT_OFF[d.disabled_by]}`
            : 'Switched off by an administrator: it is not dialled, and signing in on the app is refused. Edit it to switch it back on.'
          : wentOffWith(d)
            ? `Switched off ${WENT_OFF[d.disabled_by]}`
            : 'Disabled on the device: it is not dialled and cannot register. Edit it to switch it back on.',
      };
    }
    if (registrations.isError) {
      return {
        tone: 'warning',
        label: 'switch not answering',
        hint: 'The portal could not ask the switch who is registered, so this is unknown rather than off.',
      };
    }
    const r = liveByDevice.get(d.id);
    if (!r) return { tone: 'neutral', label: registrations.isPending ? 'checking…' : 'no answer', hint: '' };
    if (!r.on_switch) {
      return {
        tone: 'critical',
        label: 'unknown to switch',
        hint: 'The switch has no endpoint by this name. Its configuration has not been reloaded since the device was added, so this phone cannot register whatever it does.',
      };
    }
    const detail = [r.user_agent, r.latency_ms ? `${r.latency_ms} ms` : ''].filter(Boolean).join(' · ');
    if (r.state === 'Reachable') {
      return { tone: 'good', label: 'registered', hint: r.contact ? `Registered from ${r.contact}` : 'Registered', detail };
    }
    if (r.registered) {
      return {
        tone: 'warning',
        label: 'registered, not answering',
        hint: 'Registered, but not answering the switch\'s probes right now — usually a NAT that has gone quiet. Calls may not reach it.',
        detail,
      };
    }
    return { tone: 'critical', label: 'not registered', hint: 'No handset is registered as this device right now.' };
  };

  // Deleting a device also removes its 911 registration at the carrier. The
  // device is deleted whatever the carrier says; when the carrier could not be
  // reached, or refused, the toast says so and the Emergency page lists what
  // it still holds, with a button to remove it there.
  const remove = useAction({
    request: (d: Device) => del(`/devices/${d.id}`),
    invalidate: [['devices'], ['extensions'], ['e911'], ['e911-coverage'], ['e911-leftovers']],
    success: (data: any) =>
      data?.e911_carrier?.state === 'left' || data?.e911_carrier?.state === 'waiting'
        ? `Device removed. ${data.e911_carrier.message}`
        : 'Device removed',
    tone: (data: any) =>
      data?.e911_carrier?.state === 'left' || data?.e911_carrier?.state === 'waiting' ? 'warning' : 'good',
  });

  /** Whether the person looking may set this device's 911 address: an administrator, or its holder. */
  const mayLocate = (row: E911Row | undefined) => Boolean(row && (canEdit || row.is_mine));

  const mayTouch = (d: Device) => canEdit || d.is_mine;

  /**
   * What the table shows: everything, narrowed by whatever is switched on.
   *
   * The search covers what somebody would actually have in their hand or in a
   * ticket -- a person, a line, a make, a MAC off the sticker. The MAC is in
   * here although it is not a column: "which phone is 805ec0112233" is a real
   * question with no other way to ask it, and a search that quietly does not
   * cover the thing you pasted looks like the device is missing.
   */
  const needle = search.trim().toLowerCase();
  const matches = (d: Device) =>
    !needle
    || [
      d.label,
      d.phone_model_name,
      d.vendor,
      d.model,
      d.user_name,
      d.user_email,
      d.extension_number,
      d.extension_name,
      d.mac_address,
      d.sip_username,
      d.site_id ? siteName.get(d.site_id) : '',
    ].some((v) => String(v ?? '').toLowerCase().includes(needle));

  const rows = devices.filter(
    (d) =>
      matches(d)
      && (!userFilter || d.user_id === userFilter.id)
      && (!extFilter || d.extension_number === extFilter),
  );

  const filtered = Boolean(needle || userFilter || extFilter);

  // A test phone is not a phone anybody owns, so none of these count one.
  const real = devices.filter((d) => !isTestPhone(d));
  const stranded = real.filter((d) => d.user_id && !d.extension_id).length;

  // How many people hold more than one — the reason this page exists.
  const multiDevice = new Set(
    real
      .filter((d) => d.user_id)
      .map((d) => d.user_id)
      .filter((id, _, all) => all.filter((x) => x === id).length > 1),
  ).size;

  const columns: Column<Device>[] = [
    {
      key: 'label',
      header: 'Device',
      render: (d) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">
            {d.label}
            {d.is_mine && <span className="ml-2 text-xs text-slate-400">yours</span>}
            {isTestPhone(d) && (
              <Badge tone="info" className="ml-2" title="Not a real phone. It is not counted or billed, and it removes itself.">
                Test phone
              </Badge>
            )}
          </p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {KINDS[d.kind] ?? d.kind}
            {d.phone_model_name ? ` · ${d.phone_model_name}` : d.vendor ? ` · ${d.vendor} ${d.model}` : ''}
            {/* "signed in 2 hours ago" about a handset nobody is signed in on
                would be a plain untruth, and app_seen_at is the same stamp
                either way -- the last time the app was heard from. */}
            {isAppInstall(d) && d.app_seen_at
              ? ` · ${d.status === 'disabled' ? 'last used' : 'signed in'} ${relative(d.app_seen_at)}`
              : ''}
          </p>
          {isEmergencyOnly(d) && (
            <p
              className="text-xs font-medium text-amber-700 dark:text-amber-400"
              title={`It can call 911, 933, 988 and 711 and nothing else${WENT_OFF[d.disabled_by] ? `, ${WENT_OFF[d.disabled_by]}` : '.'}`}
            >
              Emergency calls only
            </p>
          )}
          {/* In words and not only as a badge further along: on a narrow
              screen the 911 column is off the edge. */}
          {d.status !== 'disabled' && mayLocate(e911ByDevice.get(d.id)) && !e911ByDevice.get(d.id)?.dispatchable && (
            <p className="text-xs font-medium text-red-600 dark:text-red-400">
              No registered 911 address
            </p>
          )}
          {canEdit && e911ByDevice.get(d.id)?.site_check?.may_keep && (
            <p className="text-xs font-medium text-amber-700 dark:text-amber-400" title={e911ByDevice.get(d.id)?.site_check?.reason}>
              911 address is not {siteName.get(d.site_id ?? 0) ?? 'its site'}’s
            </p>
          )}
        </div>
      ),
    },
    {
      key: 'user',
      header: 'Assigned to',
      // The name is the way in. A button rather than a link: it narrows this
      // list rather than going anywhere, and something that looks like a link
      // and does not navigate is worse than either.
      render: (d) =>
        d.user_name ? (
          <div>
            <button
              type="button"
              title={`Show only ${d.user_name}'s devices`}
              onClick={() => setUserFilter({ id: d.user_id as number, name: d.user_name as string })}
              className="rounded text-left text-sm text-slate-800 underline decoration-dotted underline-offset-2 hover:text-brand-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 dark:text-neutral-200 dark:hover:text-brand-400"
            >
              {d.user_name}
            </button>
            <p className="text-xs text-slate-500 dark:text-neutral-400">{d.user_email}</p>
          </div>
        ) : (
          <Badge tone="neutral">shared</Badge>
        ),
    },
    {
      key: 'ext',
      header: 'Rings as',
      render: (d) =>
        d.extension_number ? (
          <button
            type="button"
            title={`Show only devices that ring as ${d.extension_number}`}
            onClick={() => setExtFilter(d.extension_number)}
            className="tnum rounded text-sm underline decoration-dotted underline-offset-2 hover:text-brand-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 dark:hover:text-brand-400"
          >
            {d.extension_number}
          </button>
        ) : d.user_id ? (
          <span className="text-xs text-amber-600 dark:text-amber-400">
            {d.user_name} has no extension
          </span>
        ) : (
          <span className="text-xs text-slate-400 dark:text-neutral-500">shared — takes no calls</span>
        ),
    },
    ...(sites.length
      ? [
          {
            key: 'site',
            header: 'Site',
            render: (d: Device) => (
              <span className="text-sm">{d.site_id ? siteName.get(d.site_id) ?? '—' : <span className="text-xs text-slate-400 dark:text-neutral-500">none</span>}</span>
            ),
          } as Column<Device>,
        ]
      : []),
    /**
     * The SIP user, only where somebody has to type it into a phone.
     *
     * A handset with a provisioning template reads its own credentials out of
     * the file it fetches, and the app is handed them at sign-in -- so for
     * those the SIP username is an implementation detail on the switch, and a
     * column of them is a column of things nobody acts on. Worse, it reads as
     * something that needs configuring, which is exactly what it does not.
     *
     * On a phone with no template it is the opposite: it is the first thing
     * anybody needs, so it stays -- and the column disappears entirely on an
     * estate where every device provisions itself.
     */
    ...(devices.some((d) => !selfProvisions(d))
      ? [
          {
            key: 'sip',
            header: 'SIP user',
            render: (d: Device) =>
              selfProvisions(d) ? (
                <span className="text-xs text-slate-400 dark:text-neutral-600">provisioned</span>
              ) : (
                <span className="tnum text-xs">{d.sip_username}</span>
              ),
          } as Column<Device>,
        ]
      : []),
    {
      key: 'status',
      header: 'Status',
      render: (d) => {
        // Live, from the switch -- see `live` above. Not the row's own
        // active/disabled, which is a setting, and lives in the edit dialog.
        const s = live(d);
        return (
          <div className="flex flex-col items-start gap-1">
            <Badge tone={s.tone} title={s.hint}>
              <StatusDot tone={s.tone} />
              {s.label}
            </Badge>
            {s.detail && (
              <span className="text-[11px] text-slate-500 dark:text-neutral-400">{s.detail}</span>
            )}
            {/*
              Whether this app can be woken for a call. An install with no push
              token rings only while somebody is looking at it -- the phone is
              registered, the line is right, everything on every other screen
              says healthy, and the calls are missed anyway.

              Not asked of a signed-out install: its push token is destroyed at
              sign-out, so the warning would be true of every one of them and
              would send somebody chasing a push fault that is just a handset
              nobody is signed in on. Nor of one an administrator switched off,
              which is not dialled, so whether it could be woken is beside the
              point.
            */}
            {isAppInstall(d) &&
              d.status !== 'disabled' &&
              (d.push_status === 'active' ? (
                <Badge tone="good">can be woken</Badge>
              ) : d.push_status === 'rejected' ? (
                <Badge tone="critical" title={d.push_error ?? ''}>
                  push rejected
                </Badge>
              ) : (
                <Badge tone="warning">rings only when open</Badge>
              ))}
          </div>
        );
      },
    },
    {
      key: 'e911',
      header: '911',
      // Whether a 911 call from this device carries an address, and the way
      // to give it one. Per device, because that is where an address is kept:
      // the person holding it, and the line it rings as, have none.
      render: (d) => {
        const row = e911ByDevice.get(d.id);
        if (!row) {
          return (
            <span className="text-xs text-slate-400 dark:text-neutral-500">{e911.isPending ? 'checking…' : '—'}</span>
          );
        }
        return mayLocate(row) ? (
          <button
            type="button"
            title={`${e911Summary(row).hint} Click to set this device's 911 address.`}
            onClick={() => setLocating(row)}
            className="rounded text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
          >
            <E911Badge row={row} />
          </button>
        ) : (
          <E911Badge row={row} />
        );
      },
    },
    {
      key: 'seen',
      header: 'Last seen',
      // The switch's stamp when it has one, so this moves with the poll
      // rather than waiting for the list to be reloaded.
      render: (d) => (
        <span className="text-xs">{relative(liveByDevice.get(d.id)?.last_seen_at ?? d.last_seen_at)}</span>
      ),
    },
    {
      key: 'act',
      header: '',
      align: 'right',
      render: (d) =>
        mayTouch(d) && (
          <div className="flex justify-end gap-1.5">
            {/* Still the way to see what this endpoint is called and where it
                registers, which is as useful for a phone that provisions
                itself as for one somebody types into. It just no longer hands
                out a password for the ones that never needed it read. */}
            {canScan(d) && (
              <Button needs="POST /api/devices/:id/setup-code" size="sm" onClick={() => setScanning(d)}>
                Scan to set up
              </Button>
            )}
            {!isTestPhone(d) && (
              <Button needs="GET /api/devices/:id/credentials" size="sm" onClick={() => setCredentials(d)}>
                {selfProvisions(d) ? 'SIP details' : 'SIP setup'}
              </Button>
            )}
            {/* Reads the file as the phone would, with no phone: only for
                something that fetches one, and only for administrators. */}
            {canEdit && hasFile(d) && (
              <Button size="sm" onClick={() => setTesting(d)}>
                Test
              </Button>
            )}
            {/* Not for an app install: the keys are line keys beside a
                screen, and a softphone has none to program. */}
            {!isAppInstall(d) && canEdit && (
              <Button size="sm" onClick={() => setKeys(d)}>
                Keys
              </Button>
            )}
            {!isTestPhone(d) && (
              <Button size="sm" onClick={() => setEditing(d)}>
                Edit
              </Button>
            )}
            {canEdit && (
              <Button needs="DELETE /api/devices/:id"
                size="sm"
                variant="ghost"
                onClick={() =>
                  confirm(
                    isAppInstall(d)
                      ? `Sign ${d.label} out? The app stops ringing and its credential stops working ` +
                          'immediately. Signing in again on that handset sets up a new one.'
                      : `Remove ${d.label}?`,
                  ) && remove.mutate(d)
                }
              >
                {isAppInstall(d) ? 'Revoke' : 'Delete'}
              </Button>
            )}
          </div>
        ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Devices"
        subtitle={`Handsets, softphones and apps registered to ${current?.name ?? 'this account'} — one person can have several`}
        actions={
          <>
            <Input
              placeholder="Search people, lines, makes…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-52"
            />
            {canEdit && (
              <Button variant="primary" onClick={() => setCreating(true)}>
                Add device
              </Button>
            )}
          </>
        }
      />

      <E911Gaps params={params} />

      <div className="mb-6 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <StatTile label="Devices" value={String(real.length)} sub="Everything that registers" />
        <StatTile
          label="People with several"
          value={String(multiDevice)}
          sub="Desk phone and softphone ring together"
        />
        <StatTile
          label="Unassigned"
          value={String(real.filter((d) => !d.user_id).length)}
          sub="Shared handsets nobody owns"
        />
        {/* A shared handset with no line is a lobby phone, which is a real
            configuration and not a fault. The one worth flagging is a phone
            somebody was given whose owner has no extension: it registers, it
            looks assigned, and it never rings. */}
        <StatTile
          label="Assigned but silent"
          value={String(stranded)}
          tone={stranded ? 'warning' : undefined}
          sub={stranded ? 'Held by someone with no extension' : 'Every assigned phone rings a line'}
        />
      </div>

      {/* What is switched on, and how to switch it off.
          A filter set by clicking a cell is easy to forget having set, and a
          list that is quietly showing four of forty phones looks like a list
          of four phones -- so it says so, with the way out beside it. */}
      {(userFilter || extFilter) && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
          <span className="text-slate-500 dark:text-neutral-400">Showing only</span>
          {userFilter && (
            <button
              type="button"
              onClick={() => setUserFilter(null)}
              className="inline-flex items-center gap-1.5 rounded-full border border-slate-300 bg-white px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
            >
              {userFilter.name}
              <span aria-hidden className="text-slate-400">&times;</span>
              <span className="sr-only">Clear this filter</span>
            </button>
          )}
          {extFilter && (
            <button
              type="button"
              onClick={() => setExtFilter(null)}
              className="inline-flex items-center gap-1.5 rounded-full border border-slate-300 bg-white px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
            >
              <span className="tnum">extension {extFilter}</span>
              <span aria-hidden className="text-slate-400">&times;</span>
              <span className="sr-only">Clear this filter</span>
            </button>
          )}
        </div>
      )}

      <Card>
        {isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable
            columns={columns}
            rows={rows}
            rowKey={(d) => d.id}
            // Two different empty screens. "No devices yet" on an account with
            // forty of them, because somebody mistyped a search, is the page
            // telling a plain untruth about the estate.
            empty={
              filtered
                ? `No devices match${devices.length ? ` — ${devices.length} on this account` : ''}`
                : 'No devices yet'
            }
            paginate="devices"
          />
        )}
      </Card>

      {(creating || editing) && (
        <DeviceModal
          device={editing}
          params={params}
          sites={sites}
          onPlaced={(checks, warning) => setAsking({ checks, warning })}
          e911={editing ? e911ByDevice.get(editing.id) ?? null : null}
          onLocate={
            editing && mayLocate(e911ByDevice.get(editing.id))
              ? () => {
                  setLocating(e911ByDevice.get(editing.id) ?? null);
                  setEditing(null);
                }
              : undefined
          }
          onCreated={(d) => setJustAdded(d)}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      )}
      {justAdded && (
        <NoAddressYet
          device={justAdded}
          row={e911ByDevice.get(justAdded.id)}
          onSet={(row) => {
            setJustAdded(null);
            setLocating(row);
          }}
          onClose={() => setJustAdded(null)}
        />
      )}
      {asking && !locating && (
        <SiteChecksModal
          checks={asking.checks}
          warning={asking.warning}
          onOther={(id) => {
            const row = e911ByDevice.get(id);
            if (row) {
              setAsking(null);
              setLocating(row);
            }
          }}
          onClose={() => setAsking(null)}
        />
      )}
      {locating && <LocationModal target={locating} onClose={() => setLocating(null)} />}
      {scanning && !locating && (
        <SetupCode
          device={scanning}
          address={e911ByDevice.get(scanning.id) ?? null}
          addressKnown={e911.isSuccess}
          live={live(scanning)}
          onLocate={
            mayLocate(e911ByDevice.get(scanning.id)) ? () => setLocating(e911ByDevice.get(scanning.id) ?? null) : undefined
          }
          onTypeInstead={() => {
            setCredentials(scanning);
            setScanning(null);
          }}
          onClose={() => setScanning(null)}
        />
      )}
      {credentials && <CredentialsModal device={credentials} onClose={() => setCredentials(null)} />}
      {keys && <KeysModal device={keys} onClose={() => setKeys(null)} />}
      {testing && <DeviceTest device={{ ...testing, tenant: params }} onClose={() => setTesting(null)} />}
    </>
  );
}

/**
 * Said once, straight after a device is added: it has no 911 address yet.
 *
 * A new phone registers and rings within a minute, and nothing about it says
 * that a 911 call from it would reach the dispatcher with no address. This is
 * the moment somebody knows where it is going, so it asks then -- and it can
 * be put off, because the device is added either way.
 */
function NoAddressYet({
  device,
  row,
  onSet,
  onClose,
}: {
  device: NewDevice;
  row: E911Row | undefined;
  onSet: (row: E911Row) => void;
  onClose: () => void;
}) {
  return (
    <Modal
      open
      onClose={onClose}
      title={`${device.label} has no 911 address yet`}
      footer={
        <>
          <Button onClick={onClose}>Later</Button>
          <Button variant="primary" disabled={!row} onClick={() => row && onSet(row)}>
            {row ? 'Set 911 address' : 'Loading…'}
          </Button>
        </>
      }
    >
      <div className="space-y-2 text-sm text-slate-700 dark:text-neutral-300">
        <p>
          A 911 call from this device would reach the dispatcher with no address until one is set and registered
          with the carrier.
        </p>
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          Each device has its own address — where it is, not where its holder works. You can set it later from the
          911 column on this page, or on the Emergency (E911) page.
        </p>
        {device.e911?.notice_warning && (
          <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
            {device.e911.notice_warning} <Link to="/emergency" className="font-medium underline underline-offset-2">Say who is told</Link>
          </p>
        )}
      </div>
    </Modal>
  );
}

type Codec = { name: string; label: string; hint: string; wideband: boolean };

/**
 * Which codecs this device may use, in the order it should prefer them.
 *
 * Ordered rather than a set of checkboxes, because the order is the decision.
 * A switch answers an INVITE with the first codec both ends offer, so
 * `opus,ulaw` and `ulaw,opus` are two different phones: the second never
 * reaches Opus even on a call where both sides could do it. A picker that
 * collected the *set* and left the order to chance would look like it worked
 * and quietly hand every call to G.711.
 *
 * The catalogue comes from the server for the same reason the order does: the
 * names have to be ones lib/codecs.js knows, or they are dropped from the
 * endpoint's allow= line on save and the picker goes on showing them.
 */
function CodecPicker({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const { data } = useQuery({
    queryKey: ['codec-catalogue'],
    // envelope: true, because this endpoint answers { data, default } and the
    // extras are the point. Without it api() unwraps to the array and
    // `data?.data` is undefined -- an empty picker, silently.
    queryFn: () => api<{ data: Codec[]; default: string }>('/devices/codecs', { envelope: true }),
  });
  const catalogue = data?.data ?? [];
  const byName = new Map(catalogue.map((c) => [c.name, c]));

  const chosen = value.split(',').map((n) => n.trim()).filter((n) => byName.has(n));
  const rest = catalogue.filter((c) => !chosen.includes(c.name));

  const commit = (names: string[]) => onChange(names.join(','));
  const move = (from: number, to: number) => {
    if (to < 0 || to >= chosen.length) return;
    const next = [...chosen];
    [next[from], next[to]] = [next[to], next[from]];
    commit(next);
  };

  if (!catalogue.length) return <p className="text-xs text-slate-500">Loading codecs…</p>;

  return (
    <div className="space-y-2">
      <ol className="space-y-1">
        {chosen.map((name, i) => (
          <li
            key={name}
            className="flex items-center gap-2 rounded-md border border-slate-200 bg-white px-2 py-1.5 dark:border-neutral-700 dark:bg-neutral-900"
          >
            <span className="tnum w-5 text-xs text-slate-400">{i + 1}</span>
            <span className="flex-1 text-sm text-slate-800 dark:text-neutral-200">
              {byName.get(name)!.label}
            </span>
            <Button type="button" size="sm" onClick={() => move(i, i - 1)} disabled={i === 0} aria-label={`Move ${byName.get(name)!.label} up`}>
              ↑
            </Button>
            <Button type="button" size="sm" onClick={() => move(i, i + 1)} disabled={i === chosen.length - 1} aria-label={`Move ${byName.get(name)!.label} down`}>
              ↓
            </Button>
            {/* The last one cannot be removed: a device with no codecs answers
                every call with 488 and reads as a network fault, so the server
                refuses it too. Better to disable the control than to explain
                the refusal afterwards. */}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => commit(chosen.filter((n) => n !== name))}
              disabled={chosen.length === 1}
              aria-label={`Remove ${byName.get(name)!.label}`}
            >
              ✕
            </Button>
          </li>
        ))}
      </ol>

      {rest.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {rest.map((c) => (
            <Button key={c.name} type="button" size="sm" onClick={() => commit([...chosen, c.name])} title={c.hint}>
              + {c.label}
            </Button>
          ))}
        </div>
      )}

      <p className="text-xs text-slate-500 dark:text-neutral-400">{byName.get(chosen[0])?.hint}</p>
    </div>
  );
}

function DeviceModal({
  device,
  params,
  sites,
  e911,
  onLocate,
  onCreated,
  onPlaced,
  onClose,
}: {
  device: Device | null;
  params: any;
  sites: Site[];
  /** This device's 911 row, when it is an existing one. */
  e911?: E911Row | null;
  /** Opens its 911 address form; absent when the person looking may not set it. */
  onLocate?: () => void;
  /** Called with a device just added, so the page can ask about its 911 address. */
  onCreated?: (device: NewDevice) => void;
  /** Called with what has to be asked about 911 once the device is on its site. */
  onPlaced: (checks: SiteCheck[], warning?: string) => void;
  onClose: () => void;
}) {
  const { user, canEdit } = useAuth();
  const [form, setForm] = useState<any>(
    device ?? {
      label: '',
      kind: 'desk_phone',
      user_id: '',
      vendor: '',
      model: '',
      phone_model_id: '',
      mac_address: '',
      serial_number: '',
      // Filled in from the server's default below: TLS when the switch can
      // serve it. Empty until then, which sends nothing and lets the server
      // decide -- never a hard-coded UDP that would override an encrypted
      // default.
      transport: '',
      // Opus first, matching the server's DEFAULT_DEVICE_CODECS. A picker that
      // opened on a different order from the one the server would write is a
      // picker that changes the device by being looked at.
      codecs: 'opus,ulaw,alaw',
      max_contacts: 1,
      status: 'active',
    },
  );
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));
  // Beside the form rather than in it: PATCH /devices does not know of sites.
  const [site, setSite] = useState(String(device?.site_id ?? ''));

  // The transport a new device is issued unless somebody picks another.
  const catalogue = useQuery({
    queryKey: ['codec-catalogue'],
    queryFn: () =>
      api<{ data: unknown[]; default: string; default_transport?: string }>('/devices/codecs', { envelope: true }),
  });
  const defaultTransport = catalogue.data?.default_transport;
  useEffect(() => {
    if (!device && defaultTransport) {
      setForm((f: any) => (f.transport ? f : { ...f, transport: defaultTransport }));
    }
  }, [device, defaultTransport]);

  // The people offered here are the account's *endpoint users* -- the ones
  // with phone service -- rather than everybody with a login. The server
  // refuses a handset assigned to somebody without service either way; this
  // keeps the picker from offering names that can only end in that refusal.
  const { data: members = [] } = useQuery({
    queryKey: ['endpoint-users', params],
    queryFn: () => api<any[]>(`/endpoint-users${qs(params)}`),
    enabled: canEdit,
  });
  // Both statuses: the membership can be active while the login behind it is
  // disabled, and a disabled login has no service -- the server refuses the
  // assignment either way, so offering the name only produces a refusal.
  const users = members
    .filter((m: any) => m.status === 'active' && m.account_status === 'active')
    .map((m: any) => ({ id: m.user_id, name: m.display_name || m.name, tenant_id: m.tenant_id }));
  const { data: extensions = [] } = useQuery({
    queryKey: ['extensions', params],
    queryFn: () => api<any[]>(`/extensions${qs(params)}`),
    enabled: canEdit,
  });
  const { data: phoneModels = [] } = useQuery({
    queryKey: ['phone-models'],
    queryFn: () => api<any[]>('/provisioning/models'),
    enabled: canEdit,
  });

  // Shown rather than chosen, and worked out the same way the server does it:
  // the lowest-numbered active line the person holds. Numeric compare, because
  // extension numbers are text and '1002' sorts before '900'.
  const lineFor = (userId: any) =>
    extensions
      .filter((e: any) => String(e.user_id) === String(userId) && e.status === 'active')
      .sort((a: any, b: any) => Number(a.number) - Number(b.number))[0]?.number ?? null;
  const ringsAs = form.user_id ? lineFor(form.user_id) : null;

  // Whether this handset's template is one the vendor's cloud has to be told
  // about by MAC *and* serial. The server decides and says so on each model;
  // this only reads the answer.
  const chosenModel = phoneModels.find((m: any) => String(m.id) === String(form.phone_model_id));
  const needsSerial = Boolean(chosenModel?.needs_serial);
  const serialVendor = chosenModel?.vendor ?? 'This vendor';
  // Not refused without it, but the phone then has to be set up by hand.
  const serialHelps = Boolean(chosenModel?.zero_touch_serial);
  const exactModels: string[] = chosenModel?.exact_models ?? [];

  /**
   * The makes this account can actually auto-provision, from the templates it
   * can see -- not a list written here.
   *
   * A hard-coded list of vendors is a list that is wrong the day somebody adds
   * a template for a make it does not mention: the phone is provisionable and
   * the form says otherwise, which is a fault nobody would think to look for
   * on this screen.
   */
  const vendors = [...new Set(phoneModels.map((m: any) => m.vendor))].sort() as string[];
  const modelsFor = (vendor: string) =>
    phoneModels.filter((m: any) => m.vendor === vendor);

  /**
   * Whether this is a phone the portal has no template for.
   *
   * Kept as state rather than derived, because the two states it distinguishes
   * look identical on the row: "a make we support, model not listed" and "a
   * make we do not support" both end up with no template and free text. Only
   * the person filling the form knows which they meant.
   */
  const [manualMake, setManualMake] = useState(() => {
    if (!device) return false;
    // An existing device is on the manual path if its make is not one any
    // template covers. A make we know, with no template chosen, is the other
    // case -- model not listed -- and that keeps its dropdown.
    return !device.phone_model_id && !phoneModels.some((m: any) => m.vendor === device.vendor);
  });

  /**
   * "Not listed", chosen, as distinct from "not chosen yet".
   *
   * These were the same state and that was a real fault rather than an
   * untidiness. Picking a make left the model dropdown sitting on *Other --
   * not listed*, because that was what an empty phone_model_id rendered as.
   * It looks like an answer, it is not one, and what it silently means is no
   * template: the phone provisions from nothing, and the serial number box --
   * which only appears for a model the vendor's cloud registers by MAC and
   * serial both -- never appears, because no model was ever chosen.
   *
   * So a make with no model yet shows a placeholder that is visibly unanswered,
   * and "not listed" is something somebody has to actually pick.
   */
  const [modelOther, setModelOther] = useState(() =>
    Boolean(device && !device.phone_model_id && device.model));
  const modelUnlisted = !manualMake && modelOther;

  // A plain user gets the rename and nothing else. Declared here rather than
  // below because the save closure reads it.
  const readOnly = !canEdit;

  const save = useAction({
    request: (body: any) => {
      const payload = {
        ...body,
        user_id: body.user_id === '' ? null : Number(body.user_id),
        phone_model_id: body.phone_model_id === '' ? null : Number(body.phone_model_id),
        // Not chosen yet (the default had not arrived): leave it to the server.
        transport: body.transport || undefined,
        // The name is the make. There is no longer a box for it: a phone does
        // not need a name invented for it at the moment somebody is holding
        // the box, and the row already carries who holds it and what line it
        // rings, which is what actually tells two of them apart.
        //
        // A name already on the device is left alone unless it was this one --
        // that is, unless it still reads as the make it no longer is. Renaming
        // somebody's "Reception handset" because the make was corrected would
        // be a change nobody asked for, made invisibly by a form that no
        // longer shows the field.
        //
        // `readOnly` is exempt without qualification. That form is a rename
        // box and nothing else, and the rule above would have swallowed the
        // rename whenever the old name happened to match the make -- which is
        // every device this page named, so the button would have appeared to
        // do nothing on exactly the phones people want to rename most.
        label: readOnly
          ? body.label
          : !device || !device.label || device.label === device.vendor
            ? (body.vendor || '').trim() || 'Phone'
            : body.label,
      };
      // Which site it is on is saved by its own request, after the device is:
      // there is a device to put somewhere only then, and a refusal of one is
      // not a refusal of the other.
      const place = async (saved: any, id: number) => {
        if (readOnly || !sites.length || body.kind === 'test_phone' || site === String(device?.site_id ?? '')) return saved;
        try {
          const placed = await put(`/organisation/devices/${id}${qs(params)}`, { site_id: site ? Number(site) : null });
          return { ...saved, site_checks: (placed as any).site_checks };
        } catch (err) {
          return { ...saved, site_error: toastMessage(err) };
        }
      };
      // The envelope on an edit, because a transport change comes back with
      // what the phone was told -- see transport_notice in routes/devices.js.
      return device
        ? api<any>(`/devices/${device.id}`, { method: 'PATCH', body: payload, envelope: true }).then((r) => place(r, device.id))
        : // The envelope here too: what is wrong with 911 on the new phone is beside `data`.
          api<any>(`/devices${qs(params)}`, { method: 'POST', body: payload, envelope: true }).then((r) => place({ ...r.data, e911: r.e911 }, r.data.id));
    },
    invalidate: [['devices'], ['extensions'], ['provisioning-status'], ['e911'], ['e911-coverage'], ['sites'], ['directory']],
    success: (data: any) =>
      [!device ? 'Device added' : data?.transport_notice?.message ? `Device saved. ${data.transport_notice.message}` : 'Device saved', data?.site_error ? `It was not put on the site: ${data.site_error}` : '']
        .filter(Boolean)
        .join('. ')
        .replace(/\.\. /, '. '),
    tone: (data: any) => (data?.site_error || (data?.transport_notice && !data.transport_notice.sent) ? 'warning' : 'good'),
    onDone: (data: any) => {
      onClose();
      // A new phone on a site with an address is asked about once, with that
      // address offered; any other is asked for one.
      if (data?.site_checks?.length) onPlaced(data.site_checks, device ? '' : data.e911?.notice_warning);
      else if (!device && data?.id) onCreated?.(data as NewDevice);
    },
  });

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={device ? `Edit ${device.label}` : 'Add a device'}
      description={
        device
          ? undefined
          : 'A new device gets its own SIP credentials — the person it belongs to can register it straight away'
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(form)}>
            {save.isPending ? 'Saving…' : 'Save device'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        {device && (
          <div className="rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-sm font-medium text-slate-800 dark:text-neutral-200">911 address</p>
                <p className="text-xs text-slate-500 dark:text-neutral-400">
                  {e911?.formatted || 'None yet — a 911 call from this device would carry no address.'}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <E911Badge row={e911} />
                {onLocate && (
                  <Button size="sm" onClick={onLocate}>
                    {e911?.location_id ? 'Change' : 'Set address'}
                  </Button>
                )}
              </div>
            </div>
            {canEdit && e911?.site_check && (
              <p className="mt-2 text-xs font-medium text-amber-800 dark:text-amber-300">
                {e911.site_check.reason} Say whether that is right on the <Link to="/emergency" className="underline underline-offset-2">Emergency (E911)</Link> page.
              </p>
            )}
            <p className="mt-2 text-[11px] text-slate-500 dark:text-neutral-400">
              Kept for this device alone, and saved on its own form. Opening it closes this dialog, so save any
              change to the device first.
            </p>
          </div>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          {/* A plain user's one affordance. They cannot change anything else
              here, so without this the dialog has nothing in it at all. */}
          {readOnly && (
            <Field label="Name" className="sm:col-span-2" error={fieldError(save.error, 'label')}>
              <Input value={form.label} onChange={(e) => set({ label: e.target.value })} placeholder="Dana's desk phone" />
            </Field>
          )}

          {!readOnly && (
            <>
              <Field label="Type">
                <Select value={form.kind} onChange={(e) => set({ kind: e.target.value })}>
                  {Object.entries(KINDS).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Status">
                <Select value={form.status} onChange={(e) => set({ status: e.target.value })}>
                  <option value="active">Active</option>
                  {(CAN_STAY.includes(form.kind) || isEmergencyOnly(form)) && (
                    <option value="emergency_only">Emergency calls only</option>
                  )}
                  <option value="disabled">Disabled</option>
                </Select>
              </Field>
              {CAN_STAY.includes(form.kind) && form.status !== 'active' && (
                <p
                  className={cx(
                    'rounded-lg border px-3 py-2 text-xs leading-relaxed sm:col-span-2',
                    isEmergencyOnly(form)
                      ? 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200'
                      : 'border-red-200 bg-red-50 text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200',
                  )}
                >
                  {isEmergencyOnly(form)
                    ? `It can call 911, 933, 988 and 711 and nothing else, and rings only when it is called back after an emergency call.${
                        device && isEmergencyOnly(device) && WENT_OFF[device.disabled_by]
                          ? ` It is like this ${WENT_OFF[device.disabled_by]} To use it before then, assign it to somebody whose line is in service.`
                          : ''
                      }`
                    : 'Switched off completely, this phone will not reach 911. If it stays where somebody could pick it up, choose “Emergency calls only” instead.'}
                </p>
              )}

              {/* One field, not two. This used to sit beside a "Rings as"
                  picker, and nothing made the pair agree -- so a handset could
                  be Dana's here and ring somebody else's line in the building.
                  The line now follows the person, both when the device is
                  assigned and when their extensions change underneath it. */}
              <Field
                label="Assigned to"
                className="sm:col-span-2"
                hint={
                  form.user_id
                    ? ringsAs
                      ? `Rings as extension ${ringsAs}`
                      : 'They have no line, so this cannot be saved — switch Service on for them under People first'
                    : 'Leave blank for a shared handset nobody owns — it takes no calls'
                }
              >
                {/* Somebody with no line is shown and not selectable, rather
                    than dropped from the list. The server refuses the
                    assignment -- a handset for them would register and ring
                    nothing -- and a name that has quietly vanished from a
                    picker sends people looking for a bug. This says which
                    colleague it is and what is missing. */}
                <Select value={form.user_id ?? ''} onChange={(e) => set({ user_id: e.target.value })}>
                  <option value="">Nobody — shared device</option>
                  {users
                    .filter((u: any) => u.tenant_id)
                    .map((u: any) => {
                      const line = lineFor(u.id);
                      return (
                        <option key={u.id} value={u.id} disabled={!line}>
                          {u.name}
                          {line ? ` — ${line}` : ' — no line yet'}
                        </option>
                      );
                    })}
                </Select>
              </Field>

              {sites.length > 0 && form.kind !== 'test_phone' && (
                <Field
                  label="Site"
                  className="sm:col-span-2"
                  hint="Where it stands. Its 911 address is not changed by this: you are asked about it once this is saved."
                >
                  <Select value={site} onChange={(e) => setSite(e.target.value)}>
                    <option value="">None</option>
                    {sites.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}

              {/* Make and model, from the templates this account can use.
                  Choosing them is the whole of setting a phone up to
                  provision itself -- there is no separate template picker,
                  because a template that does not match the handset in
                  somebody's hands is not a choice anybody wants to be offered.

                  "Other" on either is the honest escape hatch: a make nobody
                  has written a template for, or a model that is not on the
                  list. Both end in the same place -- no template, so the phone
                  is set up by hand -- and both keep the free text, because
                  knowing it is a Cisco is still worth something on the row. */}
              <Field
                label="Make"
                hint={
                  manualMake
                    ? 'Not one of the makes with a template, so this phone is set up by hand.'
                    : 'Makes with a provisioning template. Add one under Phone provisioning.'
                }
              >
                <Select
                  value={manualMake ? '__other' : form.vendor || ''}
                  onChange={(e) => {
                    if (e.target.value === '__other') {
                      setManualMake(true);
                      setModelOther(false);
                      set({ vendor: '', model: '', phone_model_id: '' });
                      return;
                    }
                    setManualMake(false);
                    // A new make means the model question is unanswered again,
                    // not answered "not listed".
                    setModelOther(false);
                    // The model belongs to the make, so changing one clears
                    // the other. A Fanvil left holding a Yealink template
                    // renders a file the phone cannot use, and nothing about
                    // the row would say so.
                    set({ vendor: e.target.value, model: '', phone_model_id: '' });
                  }}
                >
                  <option value="">Choose a make…</option>
                  {vendors.map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                  <option value="__other">Other — set up by hand</option>
                </Select>
              </Field>

              <Field
                label="Model"
                hint={
                  manualMake || modelUnlisted
                    ? 'No template for this one, so its SIP details have to be typed into the phone.'
                    : form.vendor && !form.phone_model_id
                      ? 'Pick one, or this phone has no file to provision from.'
                      : undefined
                }
              >
                {manualMake ? (
                  <Input
                    value={form.model ?? ''}
                    onChange={(e) => set({ model: e.target.value })}
                    placeholder="SPA504G"
                  />
                ) : (
                  <Select
                    value={
                      form.phone_model_id ? String(form.phone_model_id) : modelOther ? '__other' : ''
                    }
                    disabled={!form.vendor}
                    onChange={(e) => {
                      if (e.target.value === '__other') {
                        setModelOther(true);
                        set({ phone_model_id: '', model: '' });
                        return;
                      }
                      setModelOther(false);
                      const picked = phoneModels.find((m: any) => String(m.id) === e.target.value);
                      // `model` is free text describing the hardware and is
                      // what the row falls back to; keeping it in step means a
                      // device never reads as one model while provisioning as
                      // another.
                      set({ phone_model_id: e.target.value, model: picked?.model ?? '' });
                    }}
                  >
                    {/* Unanswered, and visibly so. This slot used to render as
                        "Other -- not listed", which reads as a decision and
                        quietly means the phone has no template to provision
                        from. */}
                    {!form.phone_model_id && !modelOther && (
                      <option value="">{form.vendor ? 'Choose a model…' : 'Choose a make first'}</option>
                    )}
                    {modelsFor(form.vendor).map((m: any) => (
                      <option key={m.id} value={m.id}>
                        {m.model}
                      </option>
                    ))}
                    {form.vendor && <option value="__other">Other — not listed</option>}
                  </Select>
                )}
              </Field>

              {manualMake && (
                <Field label="Make (as it is written on the phone)" className="sm:col-span-2">
                  <Input
                    value={form.vendor ?? ''}
                    onChange={(e) => set({ vendor: e.target.value })}
                    placeholder="Cisco"
                  />
                </Field>
              )}

              {/* A make we know whose model is not in the list. The dropdown
                  has said so, and there is still a model on the sticker worth
                  recording -- without this the row reads "Yealink" and nothing
                  else, which is no use to whoever picks the phone up next. */}
              {modelUnlisted && (
                <Field label="Model (as it is written on the phone)" className="sm:col-span-2">
                  <Input
                    value={form.model ?? ''}
                    onChange={(e) => set({ model: e.target.value })}
                    placeholder="T33G"
                  />
                </Field>
              )}
              {/* One template, and the keys are different settings on each. */}
              {exactModels.length > 0 && (
                <Field
                  label="Which one"
                  hint="Its keys are set differently on each model. The phone says which it is when it fetches, so this is only needed before that."
                >
                  <Select
                    value={exactModels.includes(form.model) ? form.model : ''}
                    onChange={(e) => set({ model: e.target.value || chosenModel.model })}
                  >
                    <option value="">Not sure</option>
                    {exactModels.map((name) => (
                      <option key={name}>{name}</option>
                    ))}
                  </Select>
                </Field>
              )}
              <Field label="MAC address" hint="The phone asks for a file named after this — it is on the label underneath">
                <Input value={form.mac_address} onChange={(e) => set({ mac_address: e.target.value })} placeholder="001565abcdef" />
              </Field>
              {/* Always asked, whatever the phone is.

                  It used to appear only for models the portal registers with a
                  vendor cloud, since that record takes two identifiers and this
                  is the second. But the moment to ask is this one -- somebody
                  has the box in front of them -- and a week from now the
                  sticker is on a desk in another state. A make that needs no
                  serial today needs one the day it gets a redirection service,
                  and a phone nothing can auto-provision is the case where a
                  written-down serial is worth the most, because identifying it
                  is all anybody will have.

                  Which models *require* it still comes from the server with the
                  model list, so the field and the refusal behind it cannot come
                  to different conclusions. */}
              <Field
                label="Serial number"
                hint={
                  needsSerial
                    ? `${serialVendor} registers a phone by MAC and serial number both. It is on the same `
                      + "sticker underneath, and in the handset's own status menu, where it is called the "
                      + 'Machine ID.'
                    : serialHelps
                      ? `Needed for a new phone to set itself up: ${serialVendor} takes it by MAC and serial number both. `
                        + 'On the same sticker underneath as the MAC.'
                    : 'On the same sticker underneath as the MAC, and in the handset’s own status menu.'
                }
              >
                <Input
                  value={form.serial_number ?? ''}
                  onChange={(e) => set({ serial_number: e.target.value })}
                  placeholder="1234567890123"
                />
              </Field>
              <Field
                label="Transport"
                hint={
                  form.transport === 'transport-udp-alt'
                    ? 'Plain UDP on a port other than 5060, so a router’s SIP ALG leaves it alone. Re-read the phone after changing this.'
                    : undefined
                }
              >
                <Select value={form.transport} onChange={(e) => set({ transport: e.target.value })}>
                  {!form.transport && <option value="">Default for this switch</option>}
                  <option value="transport-udp">UDP</option>
                  <option value="transport-udp-alt">UDP, alternate port (router SIP ALG)</option>
                  <option value="transport-tcp">TCP</option>
                  <option value="transport-tls">TLS</option>
                  <option value="transport-wss">WSS (browser)</option>
                </Select>
              </Field>
              <Field
                label="Codecs"
                className="sm:col-span-2"
                hint="In preference order — the switch answers with the first one both ends offer. This is written into the endpoint and into this phone's provisioning file, so the two cannot disagree."
              >
                <CodecPicker
                  value={form.codecs ?? 'opus,ulaw,alaw'}
                  onChange={(codecs) => set({ codecs })}
                />
              </Field>
            </>
          )}
        </div>
        {readOnly && (
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            You can rename your own device. Ask an account administrator to move it to a different line.
          </p>
        )}
      </div>
    </Modal>
  );
}

function CredentialsModal({ device, onClose }: { device: Device; onClose: () => void }) {
  const { canEdit } = useAuth();
  const { data, isLoading } = useQuery({
    queryKey: ['device-credentials', device.id],
    queryFn: () => api<any>(`/devices/${device.id}/credentials`),
  });

  // The server's answer, not this page's guess. It knows whether the template
  // is actually usable -- a phone pointed at an empty or disabled one still
  // has to be configured by hand, and withholding its password would take away
  // the only thing that could get it working.
  const auto = Boolean(data?.password_withheld);

  const rotate = useAction({
    request: () => post(`/devices/${device.id}/regenerate-secret`),
    invalidate: [['device-credentials', device.id] as any],
    success: auto
      ? 'New password generated — this device will pick it up when it next fetches its configuration'
      : 'New password generated — reprovision this device',
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={`${auto ? 'SIP details' : 'SIP setup'} — ${device.label}`}
      description={
        auto
          ? 'What this endpoint is called and where it registers'
          : 'Enter these on the handset or in the softphone'
      }
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          {canEdit && (
            <Button
              variant="ghost"
              disabled={rotate.isPending}
              onClick={() =>
                confirm(
                  // Still offered for a phone that provisions itself: cutting
                  // off a stolen handset is exactly the case that must not be
                  // blocked. What differs is what happens next.
                  auto
                    ? 'Generate a new password? This device stops registering until it fetches its ' +
                        'configuration again.'
                    : 'Generate a new password? This device will stop registering until it is reprovisioned.',
                ) && rotate.mutate(undefined)
              }
            >
              Rotate password
            </Button>
          )}
        </>
      }
    >
      {isLoading || !data ? (
        <LoadingBlock />
      ) : (
        <div className="space-y-4">
          <ErrorNote error={rotate.error} />
          <dl className="space-y-1.5 text-sm">
            {[
              // Named the way handsets name it, because the field this goes in
              // is not called "SIP username" on any phone -- and the one it
              // gets put in by mistake is the one holding the extension.
              ['SIP username (User ID and Auth ID)', data.sip_username],
              // The password is absent from the response for anything that
              // configures itself, so there is nothing here to hide -- the row
              // is simply not built. Why is said below, where there is room
              // for it.
              ...(auto ? [] : [['Password', data.sip_password] as [string, string]]),
              // Said separately, because they are separate and printing them
              // as one produced instructions that could not work: the server
              // is what the handset connects to, the domain is who the
              // account is. They are the same string only when DNS exists for
              // the account's own name.
              ['Server (register to this)', data.server || '— not configured'],
              ...(data.domain && data.domain !== data.server
                ? [['SIP domain', data.domain] as [string, string]]
                : []),
              ['Extension', data.extension || '—'],
              ['Transport', data.transport.toUpperCase()],
              ['Port', String(data.port)],
              // What the switch will actually answer with, in order. Worth
              // printing beside the rest: a call that negotiated something
              // nobody expected is otherwise diagnosed from the handset.
              ...(data.codecs ? [['Codecs', data.codecs] as [string, string]] : []),
              // The phone's own web interface, which is a different thing from
              // everything above it and is shown even when the SIP password is
              // withheld. Those are opposite cases: a SIP password is hidden
              // from a self-provisioning phone because nobody should need to
              // read it, and this one is shown because the file *sets* it, so
              // this is the only place anybody can find out what it now is.
              ...(data.web_password
                ? [["Phone's web password (user: admin)", data.web_password] as [string, string]]
                : []),
            ].map(([k, v]) => (
              <div key={k} className="flex justify-between gap-3">
                <dt className="text-slate-500 dark:text-neutral-400">{k}</dt>
                <dd className="tnum text-right break-all text-slate-800 dark:text-neutral-200">{v}</dd>
              </div>
            ))}
          </dl>
          {/*
            Said here rather than in a log, because this is the screen somebody
            is copying from. A handset given a server it cannot parse fails
            with "Unable to create proxy address" and nothing reaches the
            switch, so there is no other place this could surface.
          */}
          {data.server_problem && (
            <p className="rounded-lg bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
              {data.server_problem}
            </p>
          )}
          {/*
            The two username fields note only matters to somebody typing into a
            handset. For a phone that provisions itself the useful thing is
            where its password actually comes from, because that is where to
            look when it will not register.
          */}
          {auto ? (
            <p className="rounded-lg bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:bg-neutral-900 dark:text-neutral-400">
              No password is shown, because nothing here has to type one. {data.password_reason}
            </p>
          ) : (
            <p className="rounded-lg bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:bg-neutral-900 dark:text-neutral-400">
              Most phones have two username fields — <em>SIP User ID</em> and <em>Authenticate ID</em> on
              Grandstream, <em>User Name</em> and <em>Register Name</em> on Yealink. Put the SIP username in
              both. The extension is what people dial to reach this phone, not something the handset sends.
            </p>
          )}
          {/*
            What the web password is and, honestly, when it is true. The file
            sets it; the handset applies it the next time it fetches. Saying
            "this is the password" before that has happened would be a screen
            confidently naming a password the phone has never been told.
          */}
          {data.web_password && (
            <p className="rounded-lg bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:bg-neutral-900 dark:text-neutral-400">
              The <strong>web password</strong> is for the phone&rsquo;s own browser interface, generated
              for this handset alone — no two phones here share one. It is written into the config file,
              so it becomes the phone&rsquo;s password the next time it fetches, not before: a handset that
              has not provisioned since this was issued still has whatever it had. If it will not accept it,
              that phone has not fetched yet — <em>Save &amp; restart phone</em> under Keys, or reboot it.
            </p>
          )}
          <p className="rounded-lg bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:bg-neutral-900 dark:text-neutral-400">
            {auto ? 'This credential belongs' : 'These credentials belong'} to this device alone. Rotating
            {auto ? ' it' : ' them'} cuts off a lost or stolen handset without touching the other devices on
            the same line.
          </p>
        </div>
      )}
    </Modal>
  );
}

/**
 * The programmable keys beside a handset's screen.
 *
 * The whole layout is saved at once rather than a key at a time, because
 * moving one key is a change to two of them -- and a per-key save would put
 * both on the same position for a moment, which the database refuses.
 *
 * A button carries what somebody put on it, and a button nobody touched
 * carries nothing. The account's park orbit used to fill every free position,
 * so a phone with three keys set arrived with eight more it was never given.
 * Park keys are still a kind like any other -- placed, not assumed.
 */
/**
 * The programmable keys beside a handset's screen.
 *
 * Twenty rows on one grid, and the grid is the whole design. The tracks are
 * declared once and shared by the header and every row, so a step a key does
 * not need renders as an *aligned empty cell* rather than as a missing box
 * that shunts the next control to a new x-offset. That was the actual fault
 * in the version this replaces: the widths were set on the controls, where
 * `sm:w-auto` from one class string beat `sm:w-64` from another, so every
 * declared width was dead and each select sized itself to its longest option.
 * The wrap point then moved with the customer's data -- one tenant with a
 * long extension name got a different layout from everybody else.
 *
 * The other half is what is *not* printed twenty times. A kind's explanation
 * belongs to the kind, not to the key, so it is written once in a fixed slot
 * under the header and follows the row being edited. Twenty copies of it,
 * three of them identical because three keys watch three colleagues, was the
 * bulk of what made this screen unreadable.
 *
 * The whole layout is still saved at once rather than a key at a time,
 * because moving one key is a change to two of them -- and a per-key save
 * would put both on the same position for a moment, which the unique index
 * refuses.
 */

/**
 * The tracks, declared once.
 *
 * Two columns on a phone -- the number, and everything else stacked under one
 * another. Four from `sm:` up, where `sm:contents` dissolves the stacking
 * wrapper so its children become cells of this grid rather than a flex column
 * inside one cell. `minmax(0, …)` on both flexible tracks is what stops a
 * `<select>` being sized by its longest `<option>`.
 */
const KEY_GRID =
  'grid grid-cols-[2rem_minmax(0,1fr)] gap-x-2 gap-y-1.5 ' +
  'sm:grid-cols-[2.25rem_minmax(0,1fr)_minmax(0,1.15fr)_7rem] sm:items-center sm:gap-y-0';

export function KeysModal({ device, onClose }: { device: Device; onClose: () => void }) {
  const { data, isLoading } = useQuery({
    queryKey: ['device-keys', device.id],
    queryFn: () => api<any>(`/devices/${device.id}/keys`, { envelope: true }),
  });

  const [rows, setRows] = useState<Record<number, any> | null>(null);
  // Which row the caret is in, so the slot under the header can explain that
  // key rather than every key explaining itself in place.
  const [focused, setFocused] = useState<number | null>(null);

  const buttons: any[] = data?.buttons ?? [];
  const kinds: any[] = data?.kinds ?? [];
  const targets: Record<string, any[]> = data?.targets ?? {};

  // Null for every make but Grandstream, whose keys are different settings on
  // each model: nothing is sent until it is known which one this is.
  const grandstream: {
    model: string | null;
    count: number | null;
    waiting: number[];
    places: Record<string, string>;
  } | null = data?.grandstream ?? null;

  const spec = (kind: string) => kinds.find((k) => k.kind === kind);

  /**
   * How many ways a kind can be pointed at something: each target type it
   * accepts, plus typed digits where it takes them. One way means there is
   * nothing to ask -- the next box is the thing itself. More than one means a
   * question has to be answered before anything else can be shown.
   */
  const ways = (s: any) => (s?.targets?.length ?? 0) + (s?.free ? 1 : 0);

  /**
   * Which way a key is pointed right now, or '' while that is still to be
   * chosen. 'typed' is this screen's name for "digits somebody types" -- the
   * API knows it only as a key with a value and no target, so it never leaves
   * here.
   */
  const modeOf = (row: any, s: any): string => {
    if (!s) return '';
    if (row?.typed) return 'typed';
    if (row?.target_type && s.targets.some((t: any) => t.value === row.target_type)) return row.target_type;
    if (s.free && row?.value && !row?.target_id) return 'typed';
    if (ways(s) === 1) return s.targets[0]?.value ?? 'typed';
    return '';
  };

  /** What is on a button right now: an unsaved edit, or what came back. */
  const at = (position: number) => rows?.[position] ?? buttons.find((b) => b.position === position);

  const set = (position: number, patchObj: any) => {
    // The slot under the header follows the key being worked on, whether it
    // was focused or changed: a <select> altered by keyboard need not have
    // raised a focus event this screen saw.
    setFocused(position);
    const prev = at(position) ?? {};
    // Anything but a relabel changes what the key does, so what the server
    // said about it is no longer true of it. Better to say nothing until it
    // is saved than to show "Dials 1001" under a key now pointed at 1002.
    const onlyLabel = Object.keys(patchObj).every((k) => k === 'label_set');
    // `label` is the server's *resolved* name for the key. Left in place
    // across a change of target it would keep offering the old person's name
    // as this key's default, so it goes with the rest of what is no longer
    // true of the row.
    const base = onlyLabel
      ? prev
      : { ...prev, dial: '', watch: null, missing: null, note: null, target_name: '', label: '' };
    setRows({ ...(rows ?? {}), [position]: { ...base, position, ...patchObj } });
  };

  const layout = () =>
    put(`/devices/${device.id}/keys`, {
      keys: buttons
        .map((b) => at(b.position))
        // Only what somebody set. An empty button is not a key, and twenty
        // blank rows per phone is not a key layout.
        .filter((b: any) => b?.kind)
        .map((b: any) => ({
          position: b.position,
          kind: b.kind,
          target_type: b.typed ? '' : b.target_type || '',
          target_id: b.typed ? null : (b.target_id ?? null),
          value: b.value ?? '',
          label: b.label_set ?? '',
        })),
    });

  const save = useAction({
    request: layout,
    success: 'Keys saved',
    onDone: onClose,
  });

  /**
   * Save, and then send the phone to fetch what was just saved.
   *
   * Saving and restarting are one button rather than two because they are one
   * intention, and separating them makes the wrong order easy: a Restart
   * pressed beside unsaved edits reboots the handset onto the configuration it
   * already had, which reads as the change having failed. So the save happens
   * first and the restart only if it succeeded -- `put` throws on a bad
   * response, and nothing after it runs.
   *
   * The layout is saved even when the restart is refused. A phone that is not
   * registered cannot be told anything (409), and losing somebody's key layout
   * because the handset was unplugged would be a considerably worse answer
   * than keeping it and saying the phone could not be reached.
   */
  const saveAndRestart = useAction({
    request: async () => {
      await layout();
      try {
        return { ...(await post(`/provisioning/devices/${device.id}/reboot`, {})), saved: true };
      } catch (err: any) {
        return { saved: true, sent: false, message: toastMessage(err) };
      }
    },
    success: (d: any) => (d.sent ? `Keys saved. ${d.message}` : `Keys saved, but ${d.message}`),
    // Not every 200 is good news: the layout is stored either way, and a
    // restart that never left the switch must not be reported in green.
    tone: (d: any) => (d.sent ? 'good' : 'critical'),
    invalidate: [['device-keys', device.id]],
    onDone: onClose,
  });

  const census = buttons.reduce(
    (acc, b) => {
      const row = at(b.position);
      if (b.source === 'line') return acc;
      if (!row?.kind) return { ...acc, empty: acc.empty + 1 };
      return {
        ...acc,
        set: acc.set + 1,
        broken: acc.broken + (row.missing ? 1 : 0),
        unfinished: acc.unfinished + (!row.missing && row.note ? 1 : 0),
      };
    },
    { set: 0, empty: 0, broken: 0, unfinished: 0 },
  );

  // What the slot under the header says: the kind being edited, explained
  // once, with what it will actually dial. Falls back to how the screen works
  // when nothing has the caret.
  const focusedRow = focused == null ? null : at(focused);
  const focusedSpec = focusedRow ? spec(focusedRow.kind) : null;
  const hint = focusedSpec ? (
    <>
      <span className="font-medium text-slate-600 dark:text-neutral-300">{focusedSpec.label}. </span>
      {focusedSpec.blurb}
      {focusedRow?.dial ? (
        <span className="text-slate-400 dark:text-neutral-500">
          {' '}
          Dials <span className="tnum">{focusedRow.dial}</span>
          {focusedRow.watch ? ' and lights' : ''}
          {focusedSpec.yealink_only ? ' · Yealink handsets only' : ''}.
        </span>
      ) : null}
      {focused != null && grandstream?.model
        ? grandstream.places[focused]
          ? ` ${grandstream.places[focused]} on the phone’s own page.`
          : ` A ${grandstream.model} has no key ${focused}.`
        : null}
    </>
  ) : (
    <>
      Button 1 is this phone&rsquo;s own line and cannot be used. A button left empty stays empty on
      the phone. Most handsets have 8 to 16 keys; anything past that is saved and simply has no
      button.
    </>
  );

  return (
    <Modal
      open
      onClose={onClose}
      size="wider"
      title={`Keys on ${device.label || device.sip_username}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          {/*
            A key layout is one of the changes a phone does not show until it
            has read its file again, and on most firmware not until it has
            restarted -- the keys are drawn at boot. Saving alone therefore
            leaves the portal and the handset disagreeing, with nothing on
            either saying so, so the restart is offered right here rather than
            on another screen somebody has to know to visit.
          */}
          <Button
            disabled={save.isPending || saveAndRestart.isPending}
            onClick={() => saveAndRestart.mutate(undefined)}
            title={
              'Saves, then tells the phone to restart and fetch its configuration. It will be gone '
              + 'for a minute, and any call on it is dropped.'
            }
          >
            Save &amp; restart phone
          </Button>
          <Button
            variant="primary"
            disabled={save.isPending || saveAndRestart.isPending}
            onClick={() => save.mutate(undefined)}
          >
            Save
          </Button>
        </>
      }
    >
      {isLoading ? (
        <LoadingBlock />
      ) : (
        <>
          {/*
            Pinned, and offset against the body's own `px-5 py-4` so the first
            row sits flush under it rather than beginning underneath it.
          */}
          <div className="sticky -top-4 z-10 -mx-5 -mt-4 border-b border-slate-200 bg-white px-5 pt-4 pb-2 dark:border-neutral-800 dark:bg-neutral-900">
            <ErrorNote error={save.error} />

            <p className="text-xs text-slate-500 dark:text-neutral-400">
              <span className="tnum font-medium text-slate-700 dark:text-neutral-200">{census.set}</span> set
              {census.empty ? <> · <span className="tnum">{census.empty}</span> empty</> : null}
              {census.broken ? (
                <> · <span className="tnum font-medium text-rose-600 dark:text-rose-400">{census.broken}</span>
                  <span className="text-rose-600 dark:text-rose-400"> won&rsquo;t work</span></>
              ) : null}
              {census.unfinished ? (
                <> · <span className="tnum font-medium text-amber-700 dark:text-amber-500">{census.unfinished}</span>
                  <span className="text-amber-700 dark:text-amber-500"> needs setting up</span></>
              ) : null}
            </p>

            {/*
              One fixed slot rather than a paragraph under every key. Fixed
              height, because a slot that grew with the sentence would move
              all twenty rows every time the caret changed row.
            */}
            <p className="mt-1 line-clamp-2 h-8 text-xs leading-4 text-slate-500 dark:text-neutral-400">
              {hint}
            </p>

            {grandstream && !grandstream.model ? (
              <p className="mt-1 text-xs text-amber-700 dark:text-amber-500">
                Which Grandstream this is isn&rsquo;t known, so no keys are sent to it. Edit the phone
                and choose which one it is, or let it fetch its settings once.
              </p>
            ) : grandstream?.waiting.length ? (
              <p className="mt-1 text-xs text-amber-700 dark:text-amber-500">
                {grandstream.waiting.length === 1 ? 'Key' : 'Keys'} {grandstream.waiting.join(', ')}{' '}
                {grandstream.waiting.length === 1 ? 'was' : 'were'} chosen before keys could be sent to a
                Grandstream, and {grandstream.waiting.length === 1 ? 'is' : 'are'} not on the phone. Save to
                send {grandstream.waiting.length === 1 ? 'it' : 'them'}, over anything set there by hand.
              </p>
            ) : null}

            <div
              className={cx(
                KEY_GRID,
                'mt-2 hidden text-[11px] font-medium tracking-wide text-slate-400 uppercase sm:grid dark:text-neutral-500',
              )}
            >
              <span className="text-right">#</span>
              <span>What it does</span>
              <span>Points at</span>
              <span>Label</span>
            </div>
          </div>

          <ul className="divide-y divide-slate-100 dark:divide-neutral-800/70">
            {buttons.map((b) => {
              const row = at(b.position);
              const reserved = b.source === 'line';
              const kind: string = row?.kind ?? '';
              const s = spec(kind);
              const mode = modeOf(row, s);
              const asking = !!s && ways(s) > 1;
              const picking = !!mode && mode !== 'typed';
              const typing = mode === 'typed';
              // The night callout is the account's business, not a saved property
              // of this key: a night key chosen a moment ago has no `note` back
              // from the server yet, and it is exactly then that somebody needs
              // telling that closing changes nothing until a destination is set.
              const night = kind === 'night_mode' && data?.night;
              const trouble = !reserved && (row?.missing || row?.note || night);

              // What the phone will put on this button if the label is left
              // blank, and it has to be the *same* rule the server uses --
              // resolveKey's `key.label || row?.name || spec.label`. A second
              // rule here would drift, and the screen would then be confidently
              // wrong about what is on a desk.
              //
              // `target_name` is what the server sent back for a saved key;
              // the lookup is for one chosen a moment ago, where a non-label
              // edit has deliberately cleared it.
              const picked =
                row?.target_name
                || (targets[mode] ?? []).find((t: any) => t.id === row?.target_id)?.name
                || '';
              const defaultLabel = picked || s?.label || '';

              return (
                <li
                  key={b.position}
                  onFocusCapture={() => setFocused(b.position)}
                  className={cx(KEY_GRID, 'py-1.5', reserved && 'text-slate-400 dark:text-neutral-500')}
                >
                  <span
                    className={cx(
                      'tnum self-center text-right text-xs',
                      kind ? 'font-medium text-slate-500 dark:text-neutral-400' : 'text-slate-400 dark:text-neutral-500',
                    )}
                  >
                    {b.position}
                  </span>

                  {reserved ? (
                    <span className="col-start-2 text-sm text-slate-500 sm:col-span-3 dark:text-neutral-400">
                      This phone&rsquo;s own line. A key written over it takes the line away.
                    </span>
                  ) : (
                    // Stacked under the number on a phone; four cells of the
                    // shared grid from sm: up.
                    <div className="col-start-2 flex flex-col gap-1.5 sm:contents">
                      <Select
                        aria-label={`Button ${b.position}`}
                        value={kind}
                        onChange={(e) => {
                          const next = spec(e.target.value);
                          set(b.position, {
                            kind: e.target.value,
                            // A kind with one way of pointing needs no
                            // question, so it is answered here. One with
                            // several waits for an answer.
                            target_type: ways(next) === 1 ? (next.targets[0]?.value ?? '') : '',
                            target_id: null,
                            typed: false,
                            value: '',
                          });
                        }}
                      >
                        <option value="">Empty</option>
                        {kinds.map((k) => (
                          <option key={k.kind} value={k.kind}>
                            {k.label}
                          </option>
                        ))}
                      </Select>

                      {/* Points at. An aligned empty cell where a kind needs
                          nothing, so the columns hold their x-position. */}
                      {asking || picking || typing ? (
                        <div className="flex min-w-0 flex-col gap-1.5 sm:flex-row sm:gap-2">
                          {asking && (
                            <Select
                              aria-label="Pointing at"
                              className="min-w-0 flex-1"
                              value={mode}
                              onChange={(e) =>
                                set(b.position, {
                                  typed: e.target.value === 'typed',
                                  target_type: e.target.value === 'typed' ? '' : e.target.value,
                                  target_id: null,
                                  value: '',
                                })
                              }
                            >
                              <option value="">Pointing at…</option>
                              {s.targets.map((t: any) => (
                                <option key={t.value} value={t.value}>
                                  {t.label}
                                </option>
                              ))}
                              {s.free && <option value="typed">A number you type</option>}
                            </Select>
                          )}
                          {picking && (
                            <Select
                              aria-label="Which one"
                              className="min-w-0 flex-1"
                              value={row?.target_id ?? ''}
                              onChange={(e) => set(b.position, { target_id: Number(e.target.value) || null })}
                            >
                              <option value="">Choose…</option>
                              {(targets[mode] ?? []).map((t: any) => (
                                <option key={t.id} value={t.id}>
                                  {t.number} — {t.name}
                                </option>
                              ))}
                            </Select>
                          )}
                          {typing && (
                            <Input
                              aria-label="Digits to dial"
                              className="min-w-0 flex-1 tnum"
                              value={row?.value ?? ''}
                              placeholder={kind === 'access_code' ? '*725551234' : '+12125550100'}
                              onChange={(e) => set(b.position, { value: e.target.value })}
                            />
                          )}
                        </div>
                      ) : (
                        <span className="hidden sm:block" />
                      )}

                      {/* A label is for a key that does something.

                          The placeholder is the name the phone will actually
                          show when this is left blank -- the thing chosen in
                          the dropdown beside it, or the kind's own name where
                          a kind points at nothing. It used to read "Label",
                          which said only that a label was possible and left
                          the button looking nameless when it never was.

                          Shown rather than typed in, deliberately. The server
                          resolves a blank label at render time
                          (`key.label || row?.name || spec.label` in
                          resolveKey), so an empty box follows the person:
                          rename Dana to Dana Whitfield and every key watching
                          her says so at the next fetch. Filling the box would
                          freeze today's name into the row and quietly go
                          stale, on a button nobody would think to revisit. */}
                      {kind ? (
                        <Input
                          aria-label="Label on the phone"
                          placeholder={defaultLabel || 'Label'}
                          value={row?.label_set ?? ''}
                          onChange={(e) => set(b.position, { label_set: e.target.value })}
                        />
                      ) : (
                        <span className="hidden sm:block" />
                      )}
                    </div>
                  )}

                  {/*
                    What is wrong with it, or what it still needs, on the
                    screen where it can be fixed -- and only on the rows that
                    have something to say. A key pointing at something deleted
                    renders as a button that does nothing, which from the desk
                    reads as a broken phone; a night key with no after-hours
                    destination is wired correctly and changes nothing.
                  */}
                  {trouble ? (
                    <div className="col-start-2 sm:col-span-3 sm:col-start-2">
                      {row?.missing ? (
                        <p className="text-xs text-rose-600 dark:text-rose-400">{row.missing}</p>
                      ) : night ? (
                        <NightProfile night={data.night} deviceId={device.id} />
                      ) : (
                        <p className="text-xs text-amber-700 dark:text-amber-500">{row.note}</p>
                      )}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Modal>
  );
}

/**
 * What the night key on this phone will actually do — and a way to give it
 * something to do, where it has none.
 *
 * A night key is the one kind that can be perfectly wired and still change
 * nothing. Pressing it sets the account closed and the lamp lights, so from
 * the desk it looks like it worked; but with no after-hours destination
 * chosen, every call carries on to wherever it normally goes. Somebody locks
 * up, presses the key, sees the light, and leaves an empty office ringing.
 *
 * So the profile is named here rather than left to be discovered, and where
 * there is none the destination can be set from this screen instead of
 * sending somebody off to Settings to find a form they have not seen.
 */
function NightProfile({ night, deviceId }: { night: any; deviceId: number }) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ after_hours_type: '', after_hours_id: null as number | null });

  // The same list, and the same endpoints, as the after-hours field in
  // Settings. Two pickers that disagreed about what a night destination can be
  // would be two answers to one question.
  const source = {
    extension: '/extensions',
    ring_group: '/routing/ring-groups',
    queue: '/queues',
    ivr: '/routing/ivrs',
    voicemail: '/voicemail/boxes',
    ai_receptionist: '/routing/ai-receptionists',
  }[form.after_hours_type];

  const { data: options = [] } = useQuery({
    queryKey: ['night-targets', form.after_hours_type, night.tenant_id],
    queryFn: () => api<any[]>(`${source}${qs({ tenantId: night.tenant_id } as any)}`),
    enabled: !!source,
  });

  const save = useAction({
    request: () => patch(`/tenants/${night.tenant_id}`, form),
    invalidate: [['device-keys', deviceId], ['tenant', night.tenant_id]],
    success: 'Night mode destination saved',
    onDone: () => setOpen(false),
  });

  if (night.profile) {
    return <p className="text-xs text-slate-400">While closed, callers go to {night.profile}</p>;
  }

  return (
    <div className="space-y-2 rounded-md border border-amber-200 bg-amber-50/60 p-2 dark:border-amber-900/50 dark:bg-amber-950/20">
      <p className="text-xs text-amber-800 dark:text-amber-300">{night.note}</p>
      {open ? (
        <>
          <div className="grid gap-2 sm:grid-cols-2">
            <Select
              aria-label="Where calls go"
              value={form.after_hours_type}
              onChange={(e) => setForm({ after_hours_type: e.target.value, after_hours_id: null })}
            >
              <option value="">Choose a destination…</option>
              <option value="voicemail">A mailbox</option>
              <option value="ivr">A menu</option>
              <option value="extension">A person</option>
              <option value="ring_group">A hunt group</option>
              <option value="queue">An advanced hunt group</option>
              <option value="ai_receptionist">An AI receptionist</option>
              <option value="hangup">Say goodbye and hang up</option>
            </Select>
            {!!source && (
              <Select
                aria-label="Which one"
                value={form.after_hours_id ?? ''}
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    after_hours_id: e.target.value ? Number(e.target.value) : null,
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
          <ErrorNote error={save.error} />
          <div className="flex gap-2">
            <Button
              variant="primary"
              disabled={save.isPending || !form.after_hours_type || (!!source && !form.after_hours_id)}
              onClick={() => save.mutate(undefined)}
            >
              {save.isPending ? 'Saving…' : 'Set it up'}
            </Button>
            <Button onClick={() => setOpen(false)}>Cancel</Button>
          </div>
        </>
      ) : (
        <Button onClick={() => setOpen(true)}>Set up night mode</Button>
      )}
    </div>
  );
}
