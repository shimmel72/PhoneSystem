import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenant, useTenantScope } from '../lib/tenant';
import { put, useAction } from '../lib/hooks';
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
  dispatchable: boolean;
  formatted: string;
};

type Coverage = {
  emergency_notify: string;
  total: number;
  covered: number;
  devices: { device_id: number; label: string; number: string | null; reason: string | null; dispatchable: boolean }[];
  gaps: { device_id: number; label: string; number: string | null; reason: string }[];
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

  const { data: locations = [], isLoading } = useQuery({
    queryKey: ['e911', params],
    queryFn: () => api<Location[]>(`/e911${qs(params)}`),
    enabled: ready,
  });
  const { data: coverage } = useQuery({
    queryKey: ['e911-coverage', params],
    queryFn: () => api<Coverage>(`/e911/coverage${qs(params)}`),
    enabled: ready,
  });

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
      header: 'Status',
      render: (l) =>
        l.status ? (
          <Badge tone={STATUS_TONE[l.status] ?? 'neutral'}>
            <StatusDot tone={STATUS_TONE[l.status] ?? 'neutral'} />
            {l.status}
          </Badge>
        ) : (
          <Badge tone="critical">
            <StatusDot tone="critical" />
            missing
          </Badge>
        ),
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
          <div className="mb-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            <StatTile
              label="Devices covered"
              value={`${coverage.covered}/${coverage.total}`}
              tone={missing ? 'warning' : 'good'}
              sub={missing ? `${missing} would send no usable location` : 'Every device has a dispatchable address'}
            />
            <StatTile
              label="Distinct addresses"
              value={String(new Set(locations.filter((l) => l.formatted).map((l) => l.formatted)).size)}
              sub="A desk phone and a home softphone are two places"
            />
            <StatTile
              label="On-site alert"
              value={coverage.emergency_notify ? 'Configured' : 'Not set'}
              tone={coverage.emergency_notify ? 'good' : 'warning'}
              sub={coverage.emergency_notify || "Kari's Law requires someone on site to be told"}
            />
          </div>

          {(missing > 0 || !coverage.emergency_notify) && (
            <Card className="mb-6 border-amber-300 dark:border-amber-800">
              <CardHeader
                title="Gaps to close"
                subtitle="A 911 call from these devices still connects — it just carries no address"
              />
              <div className="px-5 py-4">
                {!coverage.emergency_notify && (
                  <p className="mb-3 text-sm text-amber-800 dark:text-amber-300">
                    No on-site notification address is set. Add one in Settings so somebody at the site is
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
          <DataTable columns={columns} rows={rows} rowKey={(l) => l.device_id} empty="Nobody on this account yet" />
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
  const { isSuper, isCustomer } = useAuth();
  const [form, setForm] = useState<any>({
    street: target.street ?? '',
    unit: target.unit ?? '',
    city: target.city ?? '',
    state: target.state ?? '',
    postal_code: target.postal_code ?? '',
    country: target.country ?? 'US',
    caller_name: target.caller_name ?? '',
    status: target.status ?? 'unverified',
  });
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  const save = useAction({
    request: (body: any) => put(`/e911/${target.device_id}`, body),
    invalidate: [['e911'], ['e911-coverage']],
    success: 'Emergency location saved',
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
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(form)}>
            {save.isPending ? 'Saving...' : 'Save location'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Street address" className="sm:col-span-2" error={save.error?.details?.street}>
            <Input value={form.street} onChange={(e) => set({ street: e.target.value })} placeholder="1400 Carnegie Ave" />
          </Field>
          <Field
            label="Floor, suite or room"
            className="sm:col-span-2"
            hint="How responders find them inside the building — required by RAY BAUM'S Act where it applies"
          >
            <Input value={form.unit} onChange={(e) => set({ unit: e.target.value })} placeholder="Suite 200" />
          </Field>
          <Field label="City" error={save.error?.details?.city}>
            <Input value={form.city} onChange={(e) => set({ city: e.target.value })} />
          </Field>
          <Field label="State" error={save.error?.details?.state}>
            <Input value={form.state} onChange={(e) => set({ state: e.target.value })} placeholder="OH" />
          </Field>
          <Field label="ZIP / postal code" error={save.error?.details?.postal_code}>
            <Input value={form.postal_code} onChange={(e) => set({ postal_code: e.target.value })} />
          </Field>
          <Field label="Country">
            <Input value={form.country} onChange={(e) => set({ country: e.target.value.toUpperCase() })} maxLength={2} />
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
