import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth, ROLE_LABEL, type Role } from '../lib/auth';
import { useTenant, useTenantScope } from '../lib/tenant';
import { del, patch, post, put, useAction } from '../lib/hooks';
import { money, relative } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, Column, cx, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal,
  PageHeader, Select, StatusDot, statusTone, Toggle,
} from '../components/ui';
import { BLANK, ExtensionForm, LinesTable, type Extension } from '../components/lines';

type UserExtension = {
  id: number;
  number: string;
  display_name: string;
  status: string;
  dnd: number;
  call_forward: string;
};

type PortalUser = {
  id: number;
  email: string;
  name: string;
  role: Role;
  can_price?: number;
  account_kind?: 'portal' | 'phone';
  status: string;
  tenant_id: number | null;
  tenant_name: string | null;
  reseller_name: string | null;
  last_login_at: string | null;
  plan_id: number | null;
  plan_name: string | null;
  monthly_price_cents: number | null;
  extensions: UserExtension[];
};

type Plan = { id: number; name: string; monthly_price_cents: number; max_extensions: number };

type EndpointUser = {
  id: number;
  user_id: number;
  name: string;
  email: string;
  role: Role;
  account_kind: 'portal' | 'phone';
  display_name: string | null;
  status: string;
  // A phone account belongs to this company and cannot be taken off it; an
  // administrator listed here is a guest, and can be.
  inherent: boolean;
  plan_name: string | null;
  extensions: UserExtension[];
};

type Candidate = {
  id: number;
  name: string;
  email: string;
  role: Role;
  tenant_name: string | null;
};

type Mailbox = {
  id: number;
  mailbox: string;
  user_id: number | null;
  extension_number: string | null;
  email: string;
  attach_audio: 0 | 1;
  delete_after_email: 0 | 1;
  max_seconds: number;
  has_pin: boolean;
};

const RANK: Record<string, number> = {
  customer_user: 1,
  customer_admin: 2,
  // Level with reseller_admin, so neither can create the other.
  reseller_tech: 3,
  reseller_admin: 3,
  super_admin: 4,
};

export function Users() {
  const { user, isSuper, isCustomer, canEdit, isResellerAdmin } = useAuth();
  const { current } = useTenant();
  const [editing, setEditing] = useState<PortalUser | null>(null);
  const [creating, setCreating] = useState(false);
  const [resetting, setResetting] = useState<PortalUser | null>(null);
  // Lines used to be a tab of their own, which split one job across two
  // screens: you made a person here, then went elsewhere to give them a
  // number, and nothing on either screen said the first half was unfinished.
  const [editingLine, setEditingLine] = useState<Extension | null>(null);
  const [addingLine, setAddingLine] = useState(false);

  // Scoped to the account being viewed, like every other tenant page. Without
  // this an admin saw every login they administer at once -- the whole book
  // for a reseller, the whole platform for the operator.
  const { params, ready } = useTenantScope();
  const { data: users = [], isLoading } = useQuery({
    queryKey: ['users', params],
    queryFn: () => api<PortalUser[]>(`/users${qs(params)}`),
    enabled: ready,
  });
  // Locations hang off devices, so a person's status is the state of all the
  // devices they hold -- one unregistered handset is still a gap.
  const { data: e911 = [] } = useQuery({
    queryKey: ['e911', params],
    queryFn: () => api<{ user_id: number | null; dispatchable: boolean; status: string | null }[]>(
      `/e911${qs(params)}`,
    ),
    enabled: ready,
  });

  const remove = useAction({
    request: (u: PortalUser) => del(`/users/${u.id}`),
    invalidate: [['users']],
    success: 'User removed',
  });

  // The account's lines, including the ones that ring a group or open a menu
  // rather than belonging to a person. Those have to live somewhere, and with
  // the Extensions tab gone this is where.
  const linesKey = ['extensions', params];
  const { data: lines = [] } = useQuery({
    queryKey: linesKey,
    queryFn: () => api<Extension[]>(`/extensions${qs(params)}`),
    enabled: ready && (isCustomer || !!current),
  });
  const removeLine = useAction({
    request: (e: Extension) => del(`/extensions/${e.id}`),
    invalidate: [linesKey, ['users'], ['dashboard']],
    success: 'Line deleted',
  });
  const heldByPerson = lines.filter((l) => l.assigned_type === 'user');
  const otherLines = lines.filter((l) => l.assigned_type !== 'user');

  // Turning service on asks two questions -- which extension, which number --
  // so it opens a small dialog rather than doing something irreversible from
  // a tick. Turning it off is one confirm, because there is nothing to ask.
  const [granting, setGranting] = useState<PortalUser | null>(null);
  const dropService = useAction({
    request: (u: PortalUser) => del(`/people/${u.id}/service`),
    invalidate: [['users'], linesKey, ['endpoint-users']],
    success: (res: any) =>
      res?.lines_released
        ? `Service removed — the line is now shared and keeps its number`
        : 'Service removed',
  });

  // Making and changing logins belongs to administrators. A technician can
  // see who is who -- they provision for these people -- and the buttons are
  // not offered, rather than offered and refused by the server.
  const mayManage = isSuper || isResellerAdmin || isCustomer;
  // Split by whether they have a line, not by what kind of login they hold.
  // "Has a phone" is the question somebody actually has when they open this
  // screen -- who is set up and who is still waiting -- and the login kind is
  // an implementation detail of the door they sign in at.
  const withService = users.filter((u: PortalUser) => u.extensions.length > 0);
  const withoutService = users.filter((u: PortalUser) => u.extensions.length === 0);
  const [tab, setTab] = useState<'with' | 'without'>('with');
  const manageable = (u: PortalUser) => canEdit && mayManage && RANK[u.role] <= RANK[user!.role];

  const columns: Column<PortalUser>[] = [
    {
      key: 'name',
      header: 'User',
      render: (u) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">
            {/* The name is the way in to everything about this person. */}
            {u.tenant_id ? (
              <Link to={`/users/${u.id}`} className="hover:text-indigo-600 hover:underline dark:hover:text-indigo-400">
                {u.name}
              </Link>
            ) : (
              u.name
            )}
            {u.id === user?.id && <span className="ml-2 text-xs text-slate-400">you</span>}
          </p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">{u.email}</p>
        </div>
      ),
    },
    {
      key: 'service',
      header: 'Service',
      // The one thing that decides what the rest of this person's record even
      // is. A tick here gives them a line; everything on their profile beyond
      // a name and an address follows from having one.
      render: (u) =>
        u.tenant_id ? (
          <Toggle
            checked={u.extensions.length > 0}
            disabled={!canEdit || !mayManage}
            label=""
            onChange={(on) => (on ? setGranting(u) : confirm(`Remove service for ${u.name}?`) && dropService.mutate(u))}
          />
        ) : (
          <span className="text-xs text-slate-400 dark:text-neutral-500">n/a</span>
        ),
    },
    {
      key: 'role',
      header: 'Access',
      render: (u) => (
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={u.role.startsWith('super') ? 'info' : 'neutral'}>{ROLE_LABEL[u.role]}</Badge>
          {/* Said on the row rather than only inside the edit dialog: who can
              see margin is worth being able to scan down a list. */}
          {u.role === 'reseller_tech' && u.can_price ? <Badge tone="warning">pricing</Badge> : null}
        </div>
      ),
    },
    {
      key: 'extensions',
      header: 'Extensions',
      render: (u) =>
        u.extensions.length ? (
          <div className="flex flex-wrap gap-1">
            {u.extensions.map((e) => (
              <span
                key={e.id}
                title={`${e.display_name}${e.dnd ? ' — do not disturb' : ''}${e.call_forward ? ` — forwards to ${e.call_forward}` : ''}`}
                className="tnum inline-flex items-center gap-1 rounded-md bg-slate-100 px-1.5 py-0.5 text-xs dark:bg-neutral-800"
              >
                {e.number}
                {e.dnd ? <span className="text-amber-600 dark:text-amber-400">DND</span> : null}
                {e.call_forward ? <span className="text-indigo-600 dark:text-indigo-400">↪</span> : null}
              </span>
            ))}
          </div>
        ) : (
          <span className="text-xs text-slate-400 dark:text-neutral-500">no line</span>
        ),
    },
    {
      key: 'plan',
      header: 'Subscription',
      // The plan is per person now, so this column is what the account is
      // actually billed for -- one row per payer.
      render: (u) =>
        u.plan_name ? (
          <div>
            <p className="text-xs font-medium text-slate-800 dark:text-neutral-200">{u.plan_name}</p>
            <p className="tnum text-xs text-slate-500 dark:text-neutral-400">
              {money(u.monthly_price_cents)}/mo · unlimited calling
            </p>
          </div>
        ) : (
          <span className="text-xs text-slate-400 dark:text-neutral-500">
            {u.tenant_id ? 'no plan' : 'not billed'}
          </span>
        ),
    },
    ...(!isCustomer
      ? [{ key: 'scope', header: 'Scope', render: (u: PortalUser) => <span className="text-xs">{u.tenant_name ?? u.reseller_name ?? 'Platform'}</span> } as Column<PortalUser>]
      : []),
    {
      key: 'e911',
      header: 'E911',
      // Surfaced next to the person because that is who has to be located,
      // and because "nobody registered an address" is invisible until an
      // emergency call is placed.
      render: (u) => {
        if (!u.tenant_id) return <span className="text-xs text-slate-400 dark:text-neutral-500">n/a</span>;
        const theirs = e911.filter((l) => l.user_id === u.id);
        if (!theirs.length) {
          return <span className="text-xs text-slate-400 dark:text-neutral-500">no devices</span>;
        }
        const covered = theirs.filter((l) => l.dispatchable).length;
        if (covered < theirs.length) {
          return (
            <Link to="/emergency" title={`${theirs.length - covered} device(s) would send no address`}>
              <Badge tone="critical">
                <StatusDot tone="critical" />
                {covered}/{theirs.length} located
              </Badge>
            </Link>
          );
        }
        const allVerified = theirs.every((l) => l.status === 'verified');
        return (
          <Link to="/emergency" title="Every device this person holds has a dispatchable address">
            <Badge tone={allVerified ? 'good' : 'warning'}>
              <StatusDot tone={allVerified ? 'good' : 'warning'} />
              {allVerified ? 'registered' : 'unverified'}
            </Badge>
          </Link>
        );
      },
    },
    {
      key: 'status', header: 'Status',
      render: (u) => (
        <Badge tone={statusTone(u.status)}>
          <StatusDot tone={statusTone(u.status)} />
          {u.status}
        </Badge>
      ),
    },
    { key: 'seen', header: 'Last sign-in', render: (u) => <span className="text-xs">{relative(u.last_login_at)}</span> },
    {
      key: 'act', header: '', align: 'right',
      render: (u) =>
        manageable(u) && (
          <div className="flex justify-end gap-1.5">
            <Button size="sm" onClick={() => setEditing(u)}>Edit</Button>
            <Button size="sm" onClick={() => setResetting(u)}>Reset password</Button>
            {u.id !== user?.id && (
              <Button size="sm" variant="ghost" onClick={() => confirm(`Remove ${u.email}?`) && remove.mutate(u)}>
                Delete
              </Button>
            )}
          </div>
        ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Users"
        subtitle={
          current
            ? `People and lines on ${current.name}`
            : isCustomer
              ? 'People on your account, the lines they answer and the numbers that reach them'
              : 'Your staff logins and your customers’ administrators'
        }
        actions={
          <>
            {canEdit && mayManage && (
              <Button variant="primary" onClick={() => setCreating(true)}>
                Invite user
              </Button>
            )}
          </>
        }
      />

      {/* Two populations, shown as two, because they are told apart at the
          login screen and running them together is what made the difference
          invisible. A portal login administers the service; a phone account
          holds a line and signs in to the desktop app. */}
      {isLoading ? (
        <LoadingBlock />
      ) : (
        <div className="space-y-6">
          <Card>
            <div className="flex flex-wrap gap-1 border-b border-slate-200 p-2 dark:border-neutral-800">
              {([
                ['with', `With service (${withService.length})`],
                ['without', `Without service (${withoutService.length})`],
              ] as const).map(([id, label]) => (
                <button
                  key={id}
                  onClick={() => setTab(id)}
                  className={cx(
                    'rounded-md px-3 py-1.5 text-sm font-medium transition',
                    tab === id
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-600 hover:bg-slate-100 dark:text-neutral-400 dark:hover:bg-neutral-800',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            <DataTable
              columns={columns}
              rows={tab === 'with' ? withService : withoutService}
              rowKey={(u) => u.id}
              empty={
                tab === 'with'
                  ? 'Nobody here has a phone yet — tick Service on somebody in the other tab'
                  : 'Everybody on this account has service'
              }
              paginate="users-list"
            />
          </Card>

          {/* Who may be given a line here. Rendered only with a company in
              scope, because membership is of a company -- a platform-wide
              list of them would be a list of nothing in particular. */}
          {ready && (isCustomer || current) && (
            <EndpointUsers params={params} canManage={canEdit && mayManage} />
          )}

          {/* The lines themselves, split in two because they read
              differently. One list is people's phones; the other is the
              account's plumbing -- a number that rings the front desk group,
              one that opens the menu. Shown together they were one long list
              where the row worth noticing, a line pointing at something
              deleted, was lost among the ordinary ones. */}
          {ready && (isCustomer || current) && (
            <>
              <Card>
                <CardHeader
                  title="Lines"
                  subtitle="Extensions that ring a person's handsets"
                  action={
                    canEdit && (
                      <Button size="sm" onClick={() => setAddingLine(true)}>
                        Add line
                      </Button>
                    )
                  }
                />
                <LinesTable
                  rows={heldByPerson}
                  canEdit={canEdit}
                  onEdit={setEditingLine}
                  onDelete={(e) => removeLine.mutate(e)}
                  empty="Nobody here holds a line yet"
                  paginate="lines-people"
                />
              </Card>

              {otherLines.length > 0 && (
                <Card>
                  <CardHeader
                    title="Lines that are not a person"
                    subtitle="Numbers that ring a group, open a menu, or drop into a mailbox"
                  />
                  <LinesTable
                    rows={otherLines}
                    canEdit={canEdit}
                    onEdit={setEditingLine}
                    onDelete={(e) => removeLine.mutate(e)}
                    empty="None"
                    paginate="lines-other"
                  />
                </Card>
              )}
            </>
          )}
        </div>
      )}

      {(creating || editing) && (
        <UserModal
          target={editing}
          scoped={current}
          params={params}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      )}
      {resetting && <ResetModal target={resetting} onClose={() => setResetting(null)} />}
      {granting && (
        <GrantService target={granting} params={params} onClose={() => setGranting(null)} />
      )}

      {addingLine && (
        <ExtensionForm
          title="Add line"
          initial={BLANK}
          invalidate={linesKey}
          params={params}
          onClose={() => setAddingLine(false)}
          submit={(body) => post(`/extensions${qs(params)}`, { ...body, ...params })}
        />
      )}
      {editingLine && (
        <ExtensionForm
          title={`Extension ${editingLine.number}`}
          initial={{
            ...editingLine,
            voicemail_enabled: !!editingLine.voicemail_enabled,
            vm_to_email: !!editingLine.vm_to_email,
            dnd: !!editingLine.dnd,
          }}
          invalidate={linesKey}
          editing
          params={params}
          onClose={() => setEditingLine(null)}
          submit={(body) => patch(`/extensions/${editingLine.id}`, body)}
        />
      )}
    </>
  );
}

/**
 * The accounts this company may hand a line to.
 *
 * The point of the screen is the one row it makes possible: an administrator
 * who needs a desk phone. They do not get a second account for it -- their
 * existing login is listed here, under this company, and from that moment an
 * extension can be assigned to them. Take the listing away and they are an
 * administrator again with no lines; the login is untouched either way.
 *
 * A phone account appears here on its own, because holding a line is what a
 * phone account is for, and is marked as belonging here rather than visiting.
 */
function EndpointUsers({ params, canManage }: { params: any; canManage: boolean }) {
  const [adding, setAdding] = useState(false);
  const key = ['endpoint-users', params];

  const { data: rows = [], isLoading } = useQuery({
    queryKey: key,
    queryFn: () => api<EndpointUser[]>(`/endpoint-users${qs(params)}`),
  });

  const remove = useAction({
    request: (r: EndpointUser) => del(`/endpoint-users/${r.user_id}${qs(params)}`),
    invalidate: [key, ['users'], ['extensions']],
    // What actually happened, not a bare success: taking somebody off the
    // phone system releases the lines they held, and four phones quietly
    // becoming unassigned deserves to be said out loud.
    success: (res: any) =>
      res?.extensions_released
        ? `Removed — ${res.extensions_released} line(s) released`
        : 'Removed from the phone system',
  });

  const columns: Column<EndpointUser>[] = [
    {
      key: 'who',
      header: 'Person',
      render: (r) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">
            {r.display_name ?? r.name}
          </p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">{r.email}</p>
        </div>
      ),
    },
    {
      key: 'kind',
      header: 'Account',
      render: (r) => (
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone="neutral">{ROLE_LABEL[r.role]}</Badge>
          {r.inherent ? (
            <span title="A phone account of this company — it is always an endpoint user here">
              <Badge>on this system</Badge>
            </span>
          ) : (
            <span title="A portal login added to this company's phone system, keeping the one account they already had">
              <Badge tone="info">added</Badge>
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'lines',
      header: 'Lines',
      render: (r) =>
        r.extensions.length ? (
          <div className="flex flex-wrap gap-1">
            {r.extensions.map((e) => (
              <span
                key={e.id}
                title={e.display_name}
                className="tnum rounded-md bg-slate-100 px-1.5 py-0.5 text-xs dark:bg-neutral-800"
              >
                {e.number}
              </span>
            ))}
          </div>
        ) : (
          <span className="text-xs text-slate-400 dark:text-neutral-500">no line yet</span>
        ),
    },
    {
      key: 'act',
      header: '',
      align: 'right',
      render: (r) =>
        canManage &&
        !r.inherent && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              confirm(
                r.extensions.length
                  ? `Take ${r.name} off this phone system? Their ${r.extensions.length} line(s) will be released.`
                  : `Take ${r.name} off this phone system?`,
              ) && remove.mutate(r)
            }
          >
            Remove
          </Button>
        ),
    },
  ];

  return (
    <>
      <Card>
        <CardHeader
          title="Endpoint users"
          subtitle="Who can be given an extension here. An administrator who needs a phone is added to this list — they keep the one account they already have."
          action={
            canManage && (
              <Button size="sm" onClick={() => setAdding(true)}>
                Add someone
              </Button>
            )
          }
        />
        {isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable
            columns={columns}
            rows={rows}
            rowKey={(r) => r.id}
            empty="Nobody can hold a line here yet"
            paginate="endpoint-users"
          />
        )}
      </Card>
      {adding && <AddEndpointUser params={params} onClose={() => setAdding(false)} />}
    </>
  );
}

function AddEndpointUser({ params, onClose }: { params: any; onClose: () => void }) {
  const [userId, setUserId] = useState('');

  const { data: candidates = [], isLoading } = useQuery({
    queryKey: ['endpoint-user-candidates', params],
    queryFn: () => api<Candidate[]>(`/endpoint-users/candidates${qs(params)}`),
  });

  const save = useAction({
    request: () => post(`/endpoint-users${qs(params)}`, { user_id: Number(userId), ...params }),
    invalidate: [['endpoint-users'], ['endpoint-user-candidates'], ['users']],
    success: 'Added to the phone system',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title="Add someone to this phone system"
      description="They keep the account they already have. This only makes them eligible for an extension here."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!userId || save.isPending} onClick={() => save.mutate(undefined)}>
            Add
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        {isLoading ? (
          <LoadingBlock />
        ) : candidates.length ? (
          <Field label="Account" hint="Only accounts you administer, and only ones not already listed here">
            <Select value={userId} onChange={(e) => setUserId(e.target.value)}>
              <option value="">Choose an account...</option>
              {candidates.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} — {c.email} ({ROLE_LABEL[c.role]})
                </option>
              ))}
            </Select>
          </Field>
        ) : (
          <p className="text-sm text-slate-500 dark:text-neutral-400">
            Everybody you administer is already on this phone system.
          </p>
        )}
      </div>
    </Modal>
  );
}

/**
 * The two questions turning service on actually asks.
 *
 * A tick that silently picked an extension would be a tick that puts a number
 * on the switch nobody chose. Both answers are optional in the API -- being
 * listed as somebody who may hold a line is useful on its own -- but the
 * extension is what makes the tick mean anything on screen, so it is asked
 * for here rather than assumed.
 */
function GrantService({
  target, params, onClose,
}: {
  target: PortalUser;
  params: any;
  onClose: () => void;
}) {
  const [extension, setExtension] = useState('');
  const [didId, setDidId] = useState('');

  const { data: dids = [] } = useQuery({
    queryKey: ['dids-free', params],
    queryFn: () => api<any[]>(`/dids${qs(params)}`),
  });
  const spare = dids.filter((d) => d.destination_type === 'unrouted' || !d.destination_id);

  const save = useAction({
    request: () =>
      post(`/people/${target.id}/service`, {
        extension: extension || undefined,
        did_id: didId ? Number(didId) : undefined,
      }),
    invalidate: [['users'], ['extensions'], ['dids-free'], ['endpoint-users'], ['dashboard']],
    success: 'Service enabled',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={`Give ${target.name} service`}
      description="An extension makes their phone ring. A direct number lets the outside world reach it."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!extension || save.isPending} onClick={() => save.mutate(undefined)}>
            {save.isPending ? 'Setting up…' : 'Enable service'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <Field label="Extension number" hint="2-6 digits. Their handset signs in as this.">
          <Input value={extension} onChange={(e) => setExtension(e.target.value)} placeholder="1001" />
        </Field>
        <Field
          label="Direct number"
          hint={spare.length ? 'One of this account’s unrouted numbers' : 'No unrouted numbers on this account'}
        >
          <Select value={didId} disabled={!spare.length} onChange={(e) => setDidId(e.target.value)}>
            <option value="">No direct number</option>
            {spare.map((d) => (
              <option key={d.id} value={d.id}>
                {d.e164}
                {d.label ? ` (${d.label})` : ''}
              </option>
            ))}
          </Select>
        </Field>
      </div>
    </Modal>
  );
}

function UserModal({
  target, scoped, params, onClose,
}: {
  target: PortalUser | null;
  /** The account chosen in the top bar. A customer has exactly one. */
  scoped: { id: number; name: string } | null;
  params: any;
  onClose: () => void;
}) {
  const { user, isCustomer } = useAuth();
  const [form, setForm] = useState<any>(
    target ?? {
      name: '',
      email: '',
      password: '',
      role: isCustomer ? 'customer_user' : 'customer_admin',
      can_price: 0,
      plan_id: '',
      status: 'active',
      // Optional, and the reason this screen is worth having: a person with
      // no line is not on the phone system, and filling these in here is the
      // difference between one job and three screens.
      extension: '',
      did_id: '',
    },
  );
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  const { data: plans = [] } = useQuery({ queryKey: ['plans'], queryFn: () => api<Plan[]>('/billing/plans') });

  // Numbers this account holds that are not already pointed somewhere. Only
  // offered while creating, because moving an existing person's number is a
  // routing change and belongs on the number.
  const { data: dids = [] } = useQuery({
    queryKey: ['dids-free', params],
    queryFn: () => api<any[]>(`/dids${qs(params)}`),
    enabled: !target && !!scoped,
  });
  const spare = dids.filter((d) => d.destination_type === 'unrouted' || !d.destination_id);

  // The mailboxes on the lines this person holds. Usually one; somebody with
  // a desk line and a direct line has two, and each has its own settings.
  const { data: allBoxes = [] } = useQuery({
    queryKey: ['voicemail-boxes', target?.tenant_id],
    queryFn: () => api<Mailbox[]>(`/voicemail/boxes${qs(target?.tenant_id ? { tenantId: target.tenant_id } : {})}`),
    enabled: Boolean(target),
  });
  const boxes = allBoxes.filter((b) => b.user_id === target?.id);
  // Edits are collected per mailbox and saved with the rest of the form, so
  // one Save means one save.
  const [vm, setVm] = useState<Record<number, any>>({});
  const setBox = (id: number, patchObj: any) =>
    setVm((v) => ({ ...v, [id]: { ...(v[id] ?? {}), ...patchObj } }));

  // A plain user is not allowed to change a subscription, so their own edit
  // form must not send one -- see the reassignment rule on extensions.
  const canSubscribe = user!.role !== 'customer_user';

  const save = useAction({
    request: async (body: any) => {
      const saved = target
        ? await patch(`/users/${target.id}`, {
            name: body.name,
            email: body.email,
            role: body.role,
            can_price: body.can_price ?? 0,
            status: body.status,
            ...(canSubscribe ? { plan_id: body.plan_id === '' ? null : Number(body.plan_id) } : {}),
          })
        : await post('/users', {
            ...body,
            // The account comes from the selector at the top of the page
            // rather than a second dropdown asking the same question. A
            // reseller working inside Acme who is asked again which company
            // this is can answer differently, and then the person exists on
            // an account nobody was looking at.
            tenant_id: body.role.startsWith('customer') ? (scoped?.id ?? undefined) : undefined,
            plan_id: body.plan_id === '' ? undefined : Number(body.plan_id),
            extension: undefined,
            did_id: undefined,
          });

      // Giving them a phone is its own act, on the list, once they exist.
      // Mailbox changes go after the user, so a failure here does not leave
      // the person half-created.
      for (const [id, changes] of Object.entries(vm)) {
        if (Object.keys(changes).length) await put(`/voicemail/boxes/${id}`, changes);
      }
      return saved;
    },
    invalidate: [['users'], ['voicemail-boxes'], ['voicemail'], ['extensions'], ['dids-free'], ['endpoint-users']],
    success: target ? 'User updated' : 'User invited',
    onDone: onClose,
  });

  // You can only hand out access you already have.
  const roles = (
    ['customer_user', 'customer_admin', 'reseller_tech', 'reseller_admin', 'super_admin'] as Role[]
  ).filter((r) => RANK[r] <= RANK[user!.role]);

  return (
    <Modal
      open
      onClose={onClose}
      title={target ? `Edit ${target.name}` : 'Invite a user'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(form)}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <Field label="Full name">
          <Input value={form.name} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label="Email">
          <Input type="email" value={form.email} onChange={(e) => set({ email: e.target.value })} />
        </Field>
        {!target && (
          <Field label="Temporary password" hint="At least 8 characters -- they should change it after signing in">
            <Input value={form.password} onChange={(e) => set({ password: e.target.value })} />
          </Field>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Access level">
            <Select value={form.role} onChange={(e) => set({ role: e.target.value })}>
              {roles.map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABEL[r]}
                </option>
              ))}
            </Select>
          </Field>
          {target && (
            <Field label="Status">
              <Select value={form.status} onChange={(e) => set({ status: e.target.value })}>
                <option value="active">Active</option>
                <option value="disabled">Disabled</option>
              </Select>
            </Field>
          )}
          {/* Only on the role it means anything for. A technician does the
              same work on the same customers; what they do not get is quotes,
              margin, and what a plan costs -- unless their administrator says
              otherwise, because in a small shop it is the same person. */}
          {form.role === 'reseller_tech' && (
            <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 sm:col-span-2 dark:border-neutral-800 dark:bg-neutral-900">
              <Toggle
                checked={!!form.can_price}
                onChange={(v) => set({ can_price: v ? 1 : 0 })}
                label="Also allow quoting and pricing"
              />
              <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">
                Off by default. Without it they can provision customers, numbers and devices, but cannot
                see margin or what a plan costs, and cannot send quotes.
              </p>
            </div>
          )}

          {/* The account is the one selected at the top of the page, said
              rather than asked. Asking again is how somebody working inside
              Acme creates a person on a different company: two controls for
              one fact, and the one further from your attention wins. */}
          {!target && !isCustomer && form.role.startsWith('customer') && (
            <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 sm:col-span-2 dark:border-neutral-800 dark:bg-neutral-900">
              <p className="text-xs text-slate-500 dark:text-neutral-400">Customer account</p>
              <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">
                {scoped?.name ?? 'No account selected'}
              </p>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">
                {scoped
                  ? 'Taken from the account selector at the top of the page — switch it there to add somebody elsewhere.'
                  : 'Choose one at the top of the page first.'}
              </p>
            </div>
          )}
          {canSubscribe && form.role.startsWith('customer') && (
            <Field
              label="Subscription"
              className="sm:col-span-2"
              hint="Billed monthly to the account. Every plan includes unlimited calling."
            >
              <Select value={form.plan_id ?? ''} onChange={(e) => set({ plan_id: e.target.value })}>
                <option value="">
                  {target ? 'No plan — not billed' : 'Use the account’s default plan'}
                </option>
                {plans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} — {money(p.monthly_price_cents)}/mo, up to {p.max_extensions} lines
                  </option>
                ))}
              </Select>
            </Field>
          )}
        </div>

        {/* Put them on the phone system while you are here.
            Both optional, and both the reason this page exists rather than
            three: a person with no line is not on the phone system at all,
            and a line with no number cannot be reached from outside. */}
        {/* Creating somebody is three fields: who they are, how they sign in,
            and a password. Everything else -- extension, number, voicemail,
            recording, devices -- follows from giving them service, which is a
            tick on the list and is a decision about the phone system rather
            than about the person. Asking all of it here made a form nobody
            could fill in without knowing the answers to questions they had
            not been asked yet. */}
        {target && boxes.length > 0 && (
          <div className="space-y-4 border-t border-slate-200 pt-4 dark:border-neutral-800">
            <div>
              <p className="text-sm font-medium text-slate-800 dark:text-neutral-200">Voicemail</p>
              <p className="text-xs text-slate-500 dark:text-neutral-400">
                {boxes.length === 1
                  ? `Mailbox ${boxes[0].mailbox}. Messages themselves are on the Voicemail page.`
                  : `${boxes.length} mailboxes on the lines they hold. Messages are on the Voicemail page.`}
              </p>
            </div>
            {boxes.map((box) => (
              <MailboxFields
                key={box.id}
                box={box}
                showHeading={boxes.length > 1}
                values={vm[box.id] ?? {}}
                onChange={(p) => setBox(box.id, p)}
                canRoute={isCustomer}
              />
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}

/**
 * One mailbox's settings, inline in the user form.
 *
 * `canRoute` gates the two fields that send messages *out* of the system.
 * A provider sets a mailbox up; where its messages go is the account's own
 * decision, and the API refuses it either way.
 */
function MailboxFields({
  box, values, onChange, canRoute, showHeading,
}: {
  box: Mailbox;
  values: any;
  onChange: (p: any) => void;
  canRoute: boolean;
  showHeading: boolean;
}) {
  const value = (key: string, fallback: any) => (values[key] !== undefined ? values[key] : fallback);

  return (
    <div className="space-y-3 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
      {showHeading && (
        <p className="tnum text-xs font-semibold text-slate-700 dark:text-neutral-300">
          Mailbox {box.mailbox}
          {box.extension_number && ` · extension ${box.extension_number}`}
        </p>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Voicemail PIN"
          hint={box.has_pin ? 'Leave blank to keep the current PIN' : 'Not set yet'}
        >
          <Input
            value={value('pin', '')}
            onChange={(e) => onChange({ pin: e.target.value })}
            placeholder={box.has_pin ? '••••' : '4-10 digits'}
            inputMode="numeric"
          />
        </Field>
        <Field label="Longest message">
          <Select
            value={String(value('max_seconds', box.max_seconds))}
            onChange={(e) => onChange({ max_seconds: Number(e.target.value) })}
          >
            <option value="60">1 minute</option>
            <option value="120">2 minutes</option>
            <option value="300">5 minutes</option>
            <option value="600">10 minutes</option>
          </Select>
        </Field>
        <Field
          label="Email messages to"
          className="sm:col-span-2"
          hint={
            canRoute
              ? 'Leave blank to send nothing. An emailed message leaves this system entirely.'
              : 'Only the account can change where its voicemail is sent'
          }
        >
          <Input
            type="email"
            value={value('email', box.email)}
            onChange={(e) => onChange({ email: e.target.value })}
            disabled={!canRoute}
            placeholder="not emailed"
          />
        </Field>
      </div>
      <Toggle
        checked={Boolean(value('attach_audio', box.attach_audio))}
        onChange={(v) => onChange({ attach_audio: v })}
        label="Attach the recording to the email"
      />
      <Toggle
        checked={Boolean(value('delete_after_email', box.delete_after_email))}
        onChange={(v) => onChange({ delete_after_email: v })}
        label="Delete from the mailbox once emailed"
        disabled={!canRoute}
      />
      {Boolean(value('delete_after_email', box.delete_after_email)) && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
          The email becomes the only copy. If it bounces or is filtered the message is gone, and it
          will not appear on the Voicemail page or light the lamp on the handset.
        </p>
      )}
    </div>
  );
}

function ResetModal({ target, onClose }: { target: PortalUser; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const save = useAction({
    request: () => post(`/users/${target.id}/reset-password`, { password }),
    success: 'Password reset',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={`Reset password for ${target.name}`}
      description="Share the new password over a channel other than email where you can."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={save.isPending || password.length < 8} onClick={() => save.mutate(undefined)}>
            Reset password
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <Field label="New password" hint="At least 8 characters">
          <Input value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}
