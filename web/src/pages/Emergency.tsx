import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { fieldError } from '../lib/errors';
import { useAuth } from '../lib/auth';
import { useTenant, useTenantScope } from '../lib/tenant';
import { patch, post, put, useAction } from '../lib/hooks';
import { relative } from '../lib/format';
import { StatTile } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, Column, DataTable, ErrorNote, Field, Input, LoadingBlock,
  Modal, PageHeader, Select, StatusDot,
} from '../components/ui';

type Location = {
  device_id: number;
  label: string;
  kind: string;
  user_id: number | null;
  user_name: string | null;
  email: string | null;
  extension_number: string | null;
  is_mine: boolean;
  location_id: number | null;
  caller_name: string | null;
  street: string | null;
  unit: string | null;
  city: string | null;
  state: string | null;
  postal_code: string | null;
  country: string | null;
  status: string | null;
  updated_at: string | null;
  callback_number: string | null;
  /** The line's own direct number, or the account's first: what the callback defaults to. */
  direct_number?: string | null;
  provider: string | null;
  provider_endpoint_id: string | null;
  provider_error: string | null;
  dispatchable: boolean;
  formatted: string;
};

type Coverage = {
  tenant_id: number;
  emergency_notify: string;
  /** Why the on-site alert would reach nobody, when it would not. Empty when it has somewhere to go. */
  notify_problem?: string;
  total: number;
  covered: number;
  awaiting_carrier: number;
  devices: { device_id: number; label: string; number: string | null; reason: string | null; dispatchable: boolean }[];
  gaps: { device_id: number; label: string; number: string | null; reason: string }[];
};

/**
 * One 911 call, or one 933 test: what became of the on-site notice for it,
 * and -- a separate question -- whether the switch reported that the call
 * itself failed to connect.
 */
type EmergencyCall = {
  id: number;
  kind: string;
  test: boolean;
  at: string;
  /** The time in the account's own timezone, as the emailed notice carried it. */
  at_local: string;
  extension: string;
  device_label: string;
  caller_name: string;
  caller_id: string;
  location: string;
  notify_target: string;
  notify_path: string;
  notify_status: string;
  notify_error: string;
  operator_alerted_at: string | null;
  operator_alert_error: string;
  /**
   * 'failed' when the switch said no attempt connected the call. 'retried'
   * when the carrier refused it as the phone is registered and the switch
   * offered it again as an unregistered caller, with no failure reported
   * since. Empty for everything else, which is "not known" and never
   * "connected": the switch reports a call that failed, and nothing reports
   * one that got through. Absent from a server that has not been updated yet.
   */
  call_outcome?: string;
  /** Why, in plain words. */
  call_reason?: string;
  call_alerted_at?: string | null;
};

/**
 * What happened to the notice, in the words the page uses. "Filed" and
 * "ringing" are not successes: the first is a mail driver that writes to disk
 * and sends nothing, the second a phone nobody is yet known to have picked
 * up -- it becomes "answered" or "rang, not answered" when the switch says.
 */
const NOTICE: Record<string, { label: string; tone: 'good' | 'warning' | 'critical' }> = {
  sent: { label: 'emailed', tone: 'good' },
  answered: { label: 'answered', tone: 'good' },
  filed: { label: 'written to disk, not sent', tone: 'warning' },
  ringing: { label: 'switch asked to ring it', tone: 'warning' },
  unanswered: { label: 'rang, not answered', tone: 'warning' },
  no_target: { label: 'nobody told', tone: 'critical' },
  failed: { label: 'not delivered', tone: 'critical' },
};

const KINDS: Record<string, string> = {
  desk_phone: 'Desk phone',
  softphone: 'Softphone',
  mobile: 'Mobile app',
  ata: 'ATA / analogue',
  conference: 'Conference phone',
};

const STATUS_TONE: Record<string, 'good' | 'warning' | 'critical'> = {
  verified: 'good',
  unverified: 'warning',
  pending: 'warning',
  rejected: 'critical',
};

/**
 * Emergency calling: where each person is, and which lines would reach 911
 * with nothing useful attached.
 */
export function Emergency() {
  const { user } = useAuth();
  const { current } = useTenant();
  const { params, ready } = useTenantScope();
  const [editing, setEditing] = useState<Location | null>(null);

  const isPlainUser = user?.role === 'customer_user';

  // isPending, not isLoading. `isLoading` is `isPending && isFetching`, so a
  // query held back by `enabled` reports false -- and with `data` defaulted to
  // an empty list, the page then states as fact that there is nothing here.
  // "You have no users" when you have two is worse than a spinner.
  const { data: locations = [], isPending: isLoading } = useQuery({
    queryKey: ['e911', params],
    queryFn: () => api<Location[]>(`/e911${qs(params)}`),
    enabled: ready,
  });
  const { data: coverage } = useQuery({
    queryKey: ['e911-coverage', params],
    queryFn: () => api<Coverage>(`/e911/coverage${qs(params)}`),
    enabled: ready,
  });

  // The record of 911 calls and 933 tests: who dialled, and whether anybody
  // on site was told. For administrators and staff -- the server refuses a
  // plain user, so the question is not asked for one.
  const { data: calls = [] } = useQuery({
    queryKey: ['e911-calls', params],
    queryFn: () => api<EmergencyCall[]>(`/e911/calls${qs(params)}`),
    enabled: ready && !isPlainUser,
  });

  const callColumns: Column<EmergencyCall>[] = [
    {
      key: 'when',
      header: 'When',
      render: (c) => (
        <div>
          <p className="text-sm text-slate-800 dark:text-neutral-200">{c.at_local}</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">{relative(c.at)}</p>
        </div>
      ),
    },
    {
      key: 'kind',
      header: 'Call',
      render: (c) =>
        c.test ? <Badge tone="neutral">933 test</Badge> : <Badge tone="critical">911</Badge>,
    },
    {
      key: 'from',
      header: 'Dialled from',
      render: (c) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">
            {c.caller_name || (c.extension ? `Extension ${c.extension}` : 'Unknown phone')}
          </p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {[c.caller_name && c.extension ? `ext ${c.extension}` : '', c.device_label].filter(Boolean).join(' · ')}
          </p>
        </div>
      ),
    },
    {
      key: 'location',
      header: 'Location sent',
      render: (c) =>
        c.location && c.location !== 'UNREGISTERED' ? (
          <span className="text-xs text-slate-700 dark:text-neutral-300">{c.location}</span>
        ) : (
          <span className="text-xs font-medium text-red-600 dark:text-red-400">none registered</span>
        ),
    },
    {
      // Beside the notice and not folded into it. The notice goes out as the
      // call is placed, so "emailed" or "answered" in the next column says
      // nothing about whether the call itself got through -- and for a while
      // that column was the only thing here, on calls that had all failed.
      key: 'call',
      header: 'The call itself',
      render: (c) =>
        c.call_outcome === 'failed' ? (
          <div>
            <p className="text-sm font-bold tracking-wide text-red-700 dark:text-red-400">
              THE CALL DID NOT CONNECT
            </p>
            {c.call_reason && <p className="mt-1 text-xs text-red-600 dark:text-red-400">{c.call_reason}</p>}
            <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">
              {c.call_alerted_at
                ? 'Your provider was told.'
                : c.test
                  ? 'A real 911 call from this phone would fail the same way. Tell your provider.'
                  : 'Tell your provider now.'}
            </p>
          </div>
        ) : c.call_outcome === 'retried' ? (
          // Not a failure and not a success. The switch says this before its
          // last attempt and nothing after one that connects, so what is
          // known is the refusal -- and that is a fault whatever came next.
          <div>
            <p className="text-sm font-bold tracking-wide text-red-700 dark:text-red-400">
              REFUSED AS REGISTERED — OFFERED AGAIN WITHOUT THE ADDRESS
            </p>
            {c.call_reason && <p className="mt-1 text-xs text-red-600 dark:text-red-400">{c.call_reason}</p>}
            <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">
              {c.test ? 'This test is a fail, whatever the carrier then read back. ' : ''}
              {c.call_alerted_at ? 'Your provider was told.' : 'Tell your provider.'}
            </p>
          </div>
        ) : (
          <div>
            <p className="text-xs font-medium text-slate-600 dark:text-neutral-300">not known</p>
            <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">
              {c.test
                ? 'No failure was reported. What the carrier said on the call is the result.'
                : 'No failure was reported.'}
            </p>
          </div>
        ),
    },
    {
      key: 'notice',
      header: 'On-site notice',
      render: (c) => {
        const said = NOTICE[c.notify_status] ?? { label: c.notify_status || 'not recorded', tone: 'warning' as const };
        return (
          <div>
            <Badge tone={said.tone}>
              <StatusDot tone={said.tone} />
              {said.label}
            </Badge>
            {c.notify_target && (
              <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">
                {c.notify_path === 'extension' ? `extension ${c.notify_target}` : c.notify_target}
              </p>
            )}
            {c.notify_error && <p className="mt-1 text-xs text-red-600 dark:text-red-400">{c.notify_error}</p>}
            {c.operator_alerted_at && (
              <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">Your provider was told.</p>
            )}
          </div>
        );
      },
    },
  ];

  const columns: Column<Location>[] = [
    {
      key: 'device',
      header: 'Device',
      render: (l) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">
            {l.label}
            {l.is_mine && <span className="ml-2 text-xs text-slate-400">yours</span>}
          </p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {KINDS[l.kind] ?? l.kind}
            {l.extension_number && ` · ext ${l.extension_number}`}
          </p>
        </div>
      ),
    },
    {
      key: 'holder',
      header: 'Held by',
      render: (l) =>
        l.user_name ? (
          <span className="text-sm text-slate-800 dark:text-neutral-200">{l.user_name}</span>
        ) : (
          <Badge tone="neutral">shared</Badge>
        ),
    },
    {
      key: 'address',
      header: 'Registered location',
      render: (l) =>
        l.formatted ? (
          <span className="text-xs text-slate-700 dark:text-neutral-300">{l.formatted}</span>
        ) : l.location_id ? (
          // Set for somebody else, and not ours to read.
          <span className="text-xs text-slate-400 dark:text-neutral-500">registered — not visible to you</span>
        ) : (
          <span className="text-xs font-medium text-red-600 dark:text-red-400">none registered</span>
        ),
    },
    {
      key: 'status',
      header: 'With the carrier',
      // The distinction that matters: an address recorded here that the
      // carrier has never seen will not reach a PSAP.
      render: (l) => {
        if (!l.location_id) {
          return (
            <Badge tone="critical">
              <StatusDot tone="critical" />
              missing
            </Badge>
          );
        }
        if (l.status === 'rejected') {
          return (
            <span title={l.provider_error ?? ''}>
              <Badge tone="critical">
                <StatusDot tone="critical" />
                rejected
              </Badge>
            </span>
          );
        }
        if (l.status === 'pending') {
          return (
            <span title="The carrier is still validating this address. Register again to finish.">
              <Badge tone="warning">
                <StatusDot tone="warning" />
                carrier validating
              </Badge>
            </span>
          );
        }
        if (!l.provider_endpoint_id) {
          return (
            <span title="Typed in here, but the carrier has not been told — a 911 call would carry no address">
              <Badge tone="warning">
                <StatusDot tone="warning" />
                not registered
              </Badge>
            </span>
          );
        }
        return (
          <Badge tone="good">
            <StatusDot tone="good" />
            registered
          </Badge>
        );
      },
    },
    { key: 'seen', header: 'Updated', render: (l) => <span className="text-xs">{relative(l.updated_at)}</span> },
    {
      key: 'act',
      header: '',
      align: 'right',
      render: (l) =>
        (!isPlainUser || l.is_mine) && (
          <Button size="sm" onClick={() => setEditing(l)}>
            {l.location_id ? 'Edit' : 'Register'}
          </Button>
        ),
    },
  ];

  const rows = isPlainUser ? locations.filter((l) => l.is_mine) : locations;
  const missing = coverage ? coverage.total - coverage.covered : 0;

  // Who on site is told when 911 is dialled. Set here, where the gap is
  // reported, rather than only under Settings: the person reading "not set"
  // on this page is the person who should be able to fix it on this page.
  const [notify, setNotify] = useState<string | null>(null);
  const notifyValue = notify ?? coverage?.emergency_notify ?? '';
  const saveNotify = useAction({
    request: () => patch(`/tenants/${coverage?.tenant_id}`, { emergency_notify: notifyValue.trim() }),
    invalidate: [['e911-coverage'], ['tenant'], ['tenants']],
    success: (d: any) => (d?.emergency_notify ? `911 alerts will go to ${d.emergency_notify}` : 'On-site alert switched off'),
    onDone: () => setNotify(null),
  });

  return (
    <>
      <PageHeader
        title="Emergency calling (E911)"
        subtitle={
          isPlainUser
            ? 'Where emergency services will be sent if you dial 911 from each of your devices'
            : `Dispatchable location for every device at ${current?.name ?? 'this account'}`
        }
      />

      {!isPlainUser && coverage && (
        <>
          <div className="mb-6 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-3">
            <StatTile
              label="Devices covered"
              value={`${coverage.covered}/${coverage.total}`}
              tone={missing ? 'warning' : 'good'}
              sub={missing ? `${missing} would send no usable location` : 'Every device has a dispatchable address'}
            />
            <StatTile
              label="Awaiting the carrier"
              value={String(coverage.awaiting_carrier)}
              tone={coverage.awaiting_carrier ? 'warning' : undefined}
              sub={
                coverage.awaiting_carrier
                  ? 'Address on file, never sent — would reach 911 with nothing'
                  : 'Every address on file is live with the carrier'
              }
            />
            <StatTile
              label="On-site alert"
              value={!coverage.emergency_notify ? 'Not set' : coverage.notify_problem ? 'Not working' : 'Configured'}
              tone={coverage.emergency_notify && !coverage.notify_problem ? 'good' : 'warning'}
              sub={coverage.emergency_notify || "Kari's Law requires someone on site to be told"}
            />
          </div>

          <Card className="mb-6">
            <CardHeader
              title="On-site notification"
              subtitle="Who is told the moment 911 is dialled from this account, so somebody can meet the responders. Required by Kari's Law."
            />
            <div className="space-y-3 px-5 py-4">
              <ErrorNote error={saveNotify.error} />
              <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                <Field
                  label="Send the alert to"
                  className="flex-1"
                  hint="An email address, or an extension with a phone on it to ring with a spoken alert. Leave blank to switch it off."
                  error={fieldError(saveNotify.error, 'emergency_notify')}
                >
                  <Input
                    value={notifyValue}
                    onChange={(e) => setNotify(e.target.value)}
                    placeholder="frontdesk@yourcompany.com or 100"
                  />
                </Field>
                <Button
                  variant="primary"
                  disabled={saveNotify.isPending || notify === null || notify.trim() === (coverage.emergency_notify ?? '')}
                  onClick={() => saveNotify.mutate(undefined)}
                >
                  {saveNotify.isPending ? 'Saving…' : 'Save'}
                </Button>
              </div>
              {coverage.emergency_notify && coverage.notify_problem && (
                <p className="text-sm text-amber-800 dark:text-amber-300">
                  This would reach nobody: {coverage.notify_problem}.
                </p>
              )}
              <p className="text-xs text-slate-500 dark:text-neutral-400">
                The alert says who dialled, from which extension and phone, the registered address and the time. It
                goes out as the call is placed, before it connects, and never holds the call up. An email address
                gets an email; an extension rings showing “911 CALL” and the extension that dialled, and whoever
                answers hears a beep, “nine one one”, and that extension read out.
              </p>
              <p className="text-xs text-slate-500 dark:text-neutral-400">
                To check it without calling 911, dial <span className="tnum font-medium">933</span> from any phone
                on the account. The same alert goes out marked as a test, and every 911 call and every test is
                listed below with what became of its alert.
              </p>
              <p className="text-xs text-slate-500 dark:text-neutral-400">
                The alert arriving does not mean the call connected. A 933 test has passed only when the carrier’s
                recording reads back your callback number and the right address{' '}
                <span className="font-medium">and</span> says that emergency routing is active. If it says the phone
                is unregistered or that routing is inactive, that is a fail even when the address is right — and so
                is a call that ends at once or shows “not found”. Tell your provider; do not rely on 911 from that
                phone until a test passes.
              </p>
            </div>
          </Card>

          <Card className="mb-6">
            <CardHeader
              title="911 calls and tests"
              subtitle="Every time 911 or the 933 test number was dialled from this account, whether the phone system reported that the call failed to connect, and whether somebody on site was told"
            />
            {/* The newest call is the state of things now: when it failed, say
                so above the table, where it cannot be scrolled past. An older
                failure followed by a call with none reported is history, and
                stays in its row. */}
            {calls[0]?.call_outcome === 'failed' && (
              <div className="border-b border-red-200 bg-red-50 px-5 py-4 dark:border-red-900 dark:bg-red-950/40">
                <p className="text-sm font-bold text-red-800 dark:text-red-300">
                  THE CALL DID NOT CONNECT — the last {calls[0].test ? '933 test' : '911 call'} from this account did
                  not reach the emergency service.
                </p>
                {calls[0].call_reason && (
                  <p className="mt-1 text-sm text-red-700 dark:text-red-300">{calls[0].call_reason}</p>
                )}
                <p className="mt-1 text-sm text-red-700 dark:text-red-300">
                  Until a 933 test passes, do not rely on 911 from this phone system: use a mobile phone in an
                  emergency, and tell your provider.
                </p>
              </div>
            )}
            {calls[0]?.call_outcome === 'retried' && (
              <div className="border-b border-red-200 bg-red-50 px-5 py-4 dark:border-red-900 dark:bg-red-950/40">
                <p className="text-sm font-bold text-red-800 dark:text-red-300">
                  THE CARRIER REFUSED THIS PHONE AS REGISTERED — the last {calls[0].test ? '933 test' : '911 call'} from
                  this account was offered again without its registered address.
                </p>
                {calls[0].call_reason && (
                  <p className="mt-1 text-sm text-red-700 dark:text-red-300">{calls[0].call_reason}</p>
                )}
                <p className="mt-1 text-sm text-red-700 dark:text-red-300">
                  Until a 933 test passes, a 911 call from that phone does not carry its address: say where you are
                  as soon as the call is answered, and tell your provider.
                </p>
              </div>
            )}
            <DataTable
              columns={callColumns}
              rows={calls}
              rowKey={(c) => c.id}
              dense
              empty="Nobody has dialled 911 or 933 from this account yet. Dial 933 to test the on-site alert."
            />
          </Card>

          {(missing > 0 || !coverage.emergency_notify) && (
            <Card className="mb-6 border-amber-300 dark:border-amber-800">
              <CardHeader
                title="Gaps to close"
                subtitle="A 911 call from these devices is still placed — it just carries no address"
              />
              <div className="px-5 py-4">
                {!coverage.emergency_notify && (
                  <p className="mb-3 text-sm text-amber-800 dark:text-amber-300">
                    No on-site notification is set. Fill in who to alert above, so somebody at the site is
                    told when 911 is dialled.
                  </p>
                )}
                {coverage.gaps.length > 0 && (
                  <ul className="space-y-1 text-sm">
                    {coverage.gaps.slice(0, 8).map((g) => (
                      <li key={g.device_id} className="flex gap-2">
                        <span className="tnum font-medium text-slate-800 dark:text-neutral-200">
                          {g.number ?? '—'}
                        </span>
                        <span className="text-slate-500 dark:text-neutral-400">{g.label} — {g.reason}</span>
                      </li>
                    ))}
                    {coverage.gaps.length > 8 && (
                      <li className="text-xs text-slate-500 dark:text-neutral-400">
                        and {coverage.gaps.length - 8} more
                      </li>
                    )}
                  </ul>
                )}
              </div>
            </Card>
          )}
        </>
      )}

      <Card>
        {isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable columns={columns} rows={rows} rowKey={(l) => l.device_id} empty="Nobody on this account yet" paginate="emergency" />
        )}
      </Card>

      <p className="mt-4 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
        The address registered against a device is what accompanies a 911 call placed from it, so
        responders are sent to where the caller actually is rather than to the billing address of the
        phone number. A desk phone and a home softphone on the same line are two different places, and
        each carries its own address. Under RAY BAUM'S Act the location has to be specific enough to find
        someone inside the building, which is what the floor, suite or room field is for.
      </p>

      {editing && <LocationModal target={editing} onClose={() => setEditing(null)} />}
    </>
  );
}

function LocationModal({ target, onClose }: { target: Location; onClose: () => void }) {
  const { isSuper, isCustomer, canEdit } = useAuth();
  // Registering commits something to the carrier under the account's name, so
  // it is an administrator's action even though editing the address is not.
  const canRegister = canEdit;
  const [form, setForm] = useState<any>({
    street: target.street ?? '',
    unit: target.unit ?? '',
    city: target.city ?? '',
    state: target.state ?? '',
    postal_code: target.postal_code ?? '',
    country: target.country ?? 'US',
    caller_name: target.caller_name ?? '',
    // The line's own direct number unless something else was typed: a
    // dispatcher needs a number that rings back, and the phone already has one.
    callback_number: target.callback_number || target.direct_number || '',
    status: target.status ?? 'unverified',
  });
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));
  const [checked, setChecked] = useState<{ valid: boolean; errors: string[] } | null>(null);
  const [held, setHeld] = useState<any>(null);

  // The last of these is the red banner staff see on every page while 911
  // addresses registered under a simulated carrier have still to be sent
  // (SimulatedBanner). It names the accounts left to do, and each address
  // registered here takes one off -- so it is asked for again, rather than
  // left showing the list as it stood when the page was opened. The key is a
  // prefix of the banner's own, and for anybody but staff that query is never
  // enabled, so this does nothing for them.
  const invalidate = [['e911'], ['e911-coverage'], ['platform-providers']];

  const save = useAction({
    request: (body: any) => put(`/e911/${target.device_id}`, body),
    invalidate,
    success: 'Emergency location saved',
    onDone: onClose,
  });

  // Checking with the carrier before saving is what turns "the ZIP is wrong"
  // into something the person filling this in can act on.
  const check = useAction({
    request: (body: any) => post(`/e911/${target.device_id}/validate`, body),
    success: undefined,
    onDone: (result: any) => setChecked(result),
  });

  // What the carrier holds right now, read back by the ids the portal
  // stored. The portal's row says what it was told; this says whether it is
  // still true -- dynamic emergency addresses are not shown where the
  // carrier's own portal lists E911 on numbers.
  const carrier = useAction({
    request: () => api<any>(`/e911/${target.device_id}/carrier`),
    success: undefined,
    onDone: (result: any) => setHeld(result),
  });

  // The step that makes the address real. Saving records it here; this sends
  // it to the carrier and stores the ids a 911 call needs.
  const register = useAction({
    request: (body: any) => put(`/e911/${target.device_id}`, body).then(() => post(`/e911/${target.device_id}/register`)),
    invalidate,
    success: 'Registered with the carrier',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={`Emergency location — ${target.label}`}
      description={`Where responders are sent if 911 is dialled from this ${(KINDS[target.kind] ?? 'device').toLowerCase()}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button disabled={check.isPending} onClick={() => check.mutate(form)}>
            {check.isPending ? 'Checking…' : 'Check address'}
          </Button>
          {Boolean(target.provider_endpoint_id) && (
            <Button disabled={carrier.isPending} onClick={() => carrier.mutate(undefined)}>
              {carrier.isPending ? 'Asking the carrier…' : 'Check with carrier'}
            </Button>
          )}
          <Button disabled={save.isPending} onClick={() => save.mutate(form)}>
            {save.isPending ? 'Saving…' : 'Save only'}
          </Button>
          {canRegister && (
            <Button variant="primary" disabled={register.isPending} onClick={() => register.mutate(form)}>
              {register.isPending ? 'Registering…' : 'Save & register with carrier'}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error || check.error || register.error || carrier.error} />

        {held && (
          <div
            className={
              held.ok
                ? 'rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-xs leading-relaxed text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300'
                : 'rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-xs leading-relaxed text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300'
            }
          >
            <div className="font-medium">{held.verdict}</div>
            <div className="tnum mt-1 opacity-80">
              Address: {held.address.found ? `${held.address.status || 'found'}${held.address.formatted ? `, ${held.address.formatted}` : ''}` : 'not found'}
              {' · '}
              Endpoint: {held.endpoint.found ? `${held.endpoint.status || 'found'}${held.endpoint.callback_number ? `, calls back ${held.endpoint.callback_number}` : ''}` : 'not found'}
            </div>
          </div>
        )}

        {checked && (
          <div
            className={
              checked.valid
                ? 'rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300'
                : 'rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300'
            }
          >
            {checked.valid ? (
              <p>The carrier recognises this address.</p>
            ) : (
              <>
                <p className="font-medium">The carrier would not accept this address</p>
                <ul className="mt-1 list-disc pl-4 text-xs">
                  {checked.errors.map((e) => (
                    <li key={e}>{e}</li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}

        {target.location_id && !target.provider_endpoint_id && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
            <p className="font-medium">This address is not with the carrier yet</p>
            <p className="mt-0.5 text-xs">
              It is recorded here, but a 911 call from this device would carry no location until it is
              registered.
            </p>
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Street address" className="sm:col-span-2" error={fieldError(save.error, 'street')}>
            <Input value={form.street} onChange={(e) => set({ street: e.target.value })} placeholder="1400 Carnegie Ave" />
          </Field>
          <Field
            label="Floor, suite or room"
            className="sm:col-span-2"
            hint="How responders find them inside the building — required by RAY BAUM'S Act where it applies"
          >
            <Input value={form.unit} onChange={(e) => set({ unit: e.target.value })} placeholder="Suite 200" />
          </Field>
          <Field label="City" error={fieldError(save.error, 'city')}>
            <Input value={form.city} onChange={(e) => set({ city: e.target.value })} />
          </Field>
          <Field label="State" error={fieldError(save.error, 'state')}>
            <Input value={form.state} onChange={(e) => set({ state: e.target.value })} placeholder="OH" />
          </Field>
          <Field label="ZIP / postal code" error={fieldError(save.error, 'postal_code')}>
            <Input value={form.postal_code} onChange={(e) => set({ postal_code: e.target.value })} />
          </Field>
          <Field label="Country">
            <Input value={form.country} onChange={(e) => set({ country: e.target.value.toUpperCase() })} maxLength={2} />
          </Field>
          <Field
            label="Callback number"
            hint={
              target.direct_number && !target.callback_number
                ? `What a dispatcher rings if the call drops. Filled in with this line's direct number, ${target.direct_number}`
                : 'What a dispatcher rings if the call drops — must reach this person, not an internal extension'
            }
            error={fieldError(save.error, 'callback_number')}
          >
            <Input
              value={form.callback_number}
              onChange={(e) => set({ callback_number: e.target.value })}
              placeholder="+12165550123"
            />
          </Field>
          <Field
            label="Name sent to the dispatcher"
            className="sm:col-span-2"
            hint="Leave blank to send the company name and the device holder's name"
          >
            <Input value={form.caller_name} onChange={(e) => set({ caller_name: e.target.value })} />
          </Field>
          {!isCustomer && (
            <Field
              label="Validation status"
              hint="Set by the operator once the carrier has accepted the address"
            >
              <Select value={form.status} onChange={(e) => set({ status: e.target.value })}>
                <option value="unverified">Unverified</option>
                <option value="pending">Carrier validating</option>
                <option value="verified">Verified</option>
                <option value="rejected">Rejected by carrier</option>
              </Select>
            </Field>
          )}
        </div>

        <p className="rounded-lg bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:bg-neutral-900 dark:text-neutral-400">
          Changing the address marks it unverified until the carrier validates it again. The previous
          address is kept in the activity log — after an incident, what the system held at the time of the
          call is the question that gets asked.
          {isSuper && ' Registering the address with the upstream carrier is a separate step; this records it.'}
        </p>
      </div>
    </Modal>
  );
}
