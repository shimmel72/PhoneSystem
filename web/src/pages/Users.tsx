import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth, ROLE_LABEL, type Role } from '../lib/auth';
import { may, onlyWhatMay } from '../lib/may';
import { useTenant, useTenantScope } from '../lib/tenant';
import { ImportDialog } from '../components/onboarding';
import { ResetTwoStep } from '../components/two-step';
import { del, post, put, useAction } from '../lib/hooks';
import { phonesNote } from '../lib/phones-note';
import { money, relative } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, Column, cx, DataTable, ErrorNote, Field, Input, LoadingBlock, Modal,
  PageHeader, Select, StatusDot, statusTone, Toggle, useToast,
  PasswordField,
} from '../components/ui';
import { PhoneNumber } from '../components/PhoneNumber';
import { PresenceOf } from '../components/presence';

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
  can_monitor?: number;
  account_kind?: 'portal' | 'phone';
  status: string;
  tenant_id: number | null;
  tenant_name: string | null;
  reseller_name: string | null;
  last_login_at: string | null;
  plan_id: number | null;
  plan_name: string | null;
  monthly_price_cents: number | null;
  // Whether this person was ever told their account exists: '' (nothing
  // attempted), sent, filed, skipped or failed.
  welcome_status?: string;
  welcome_error?: string;
  welcome_at?: string | null;
  // Whether there is a second step on this login that could be lost.
  two_step?: 0 | 1;
  extensions: UserExtension[];
};

type Plan = { id: number; name: string; monthly_price_cents: number; max_extensions: number };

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
  // The platform's own people. What each may do is asked button by button.
  platform_support: 4,
  platform_billing: 4,
  platform_readonly: 4,
};

export function Users() {
  const { user, isPlatform, isCustomer, canEdit, isResellerAdmin } = useAuth();
  const { current } = useTenant();
  const [editing, setEditing] = useState<PortalUser | null>(null);
  const [creating, setCreating] = useState(false);
  const [resetting, setResetting] = useState<PortalUser | null>(null);
  const [lostPhone, setLostPhone] = useState<PortalUser | null>(null);
  // Deleting somebody destroys service for people who are not them -- whoever
  // was ringing that extension -- so it asks in a dialog that names what goes,
  // rather than a confirm() that names only the email address.
  const [deleting, setDeleting] = useState<PortalUser | null>(null);

  // Scoped to the account being viewed, like every other tenant page. Without
  // this an admin saw every login they administer at once -- the whole book
  // for a reseller, the whole platform for the operator.
  const { params, ready } = useTenantScope();
  const [importing, setImporting] = useState(false);
  // isPending, not isLoading. `isLoading` is `isPending && isFetching`, so a
  // query held back by `enabled` reports false -- and with `data` defaulted to
  // an empty list, the page then states as fact that there is nothing here.
  // "You have no users" when you have two is worse than a spinner.
  const { data: users = [], isPending: isLoading } = useQuery({
    queryKey: ['users', params],
    queryFn: () => api<PortalUser[]>(`/users${qs(params)}`),
    enabled: ready,
  });
  // 911 addresses belong to devices, so what this page shows for a person is
  // the state of all the devices they hold -- one unregistered handset is
  // still a gap -- and never an address of their own, which they do not have.
  const { data: e911 = [] } = useQuery({
    queryKey: ['e911', params],
    queryFn: () => api<{ user_id: number | null; dispatchable: boolean; status: string | null }[]>(
      `/e911${qs(params)}`,
    ),
    enabled: ready && may('GET /api/e911'),
  });

  // Who the account's staff directory (Entra, Okta) manages: marked, and
  // warned about on delete, since the directory would make them again.
  const { data: managed = [] } = useQuery({
    queryKey: ['staff-directory-people', params],
    queryFn: () => api<{ user_id: number; state: string }[]>(`/staff-directory/people${qs(params)}`),
    enabled: ready && (isCustomer ? user?.role === 'customer_admin' : !!current) && may('GET /api/staff-directory/people'),
    retry: false,
  });
  const byDirectory = new Set(managed.filter((m) => m.state === 'managed').map((m) => m.user_id));

  // Kept only as an invalidation key: releasing somebody's service changes
  // the account's extension list, and whatever is showing it should re-read.
  const linesKey = ['extensions', params];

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
  const mayManage = isPlatform || isResellerAdmin || isCustomer;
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
              <Link to={`/users/${u.id}`} className="hover:text-brand-600 hover:underline dark:hover:text-brand-400">
                {u.name}
              </Link>
            ) : (
              u.name
            )}
            {u.id === user?.id && <span className="ml-2 text-xs text-slate-400">you</span>}
          </p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">{u.email}</p>
          {u.tenant_id ? <PresenceOf id={u.id} className="max-w-60" /> : null}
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
            disabled={!canEdit || !mayManage || (u.extensions.length > 0 && !may('DELETE /api/people/:id/service'))}
            label=""
            name={`Phone service for ${u.name}`}
            onChange={(on) =>
              on
                ? setGranting(u)
                : // Names what is destroyed as well as what comes back. This
                  // used to promise a tidy release -- the line handed on to
                  // the next person -- which is no longer what happens: the
                  // line, its handsets and its voicemail go. Somebody
                  // pressing this needs to know that before, not after.
                  confirm(
                    `Switch service off for ${u.name}?\n\n` +
                      `This deletes their extension${
                        u.extensions.length
                          ? ` (${u.extensions.map((e: any) => e.number).join(', ')})`
                          : ''
                      }, ` +
                      'the handsets registered to it and any voicemail on it. ' +
                      'Their direct number goes back to this account’s spare pool and ' +
                      `their subscription${u.plan_name ? ` (${u.plan_name})` : ''} stops being billed.\n\n` +
                      'Their login stays, under “Without service”. Giving them service again ' +
                      'builds a new line rather than restoring this one.',
                  ) && dropService.mutate(u)
            }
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
          {u.role === 'customer_user' && u.can_monitor ? <Badge tone="info">supervisor</Badge> : null}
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
                <PhoneNumber value={e.number} is="extension" name={u.name} />
                {e.dnd ? <span className="text-amber-600 dark:text-amber-400">DND</span> : null}
                {e.call_forward ? <span className="text-brand-600 dark:text-brand-400">↪</span> : null}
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
      header: '911 (devices)',
      // A roll-up of the devices this person holds, never an address of their
      // own: a 911 address belongs to a device, and a person's desk phone and
      // the app on their phone are rarely in the same place. Shown beside the
      // person because "nobody set an address" is invisible until somebody
      // dials 911 -- and linked to their devices, where each one is set.
      render: (u) => {
        if (!u.tenant_id) return <span className="text-xs text-slate-400 dark:text-neutral-500">n/a</span>;
        const theirs = e911.filter((l) => l.user_id === u.id);
        if (!theirs.length) {
          return <span className="text-xs text-slate-400 dark:text-neutral-500">no devices</span>;
        }
        const covered = theirs.filter((l) => l.dispatchable).length;
        const all = covered === theirs.length;
        const allVerified = all && theirs.every((l) => l.status === 'verified');
        const tone = !all ? 'critical' : allVerified ? 'good' : 'warning';
        const words =
          theirs.length === 1
            ? covered ? '1 device located' : 'device not located'
            : `${covered} of ${theirs.length} devices located`;
        return (
          <Link
            to={`/devices?user=${u.id}`}
            title={
              all
                ? allVerified
                  ? 'Every device this person holds has a registered 911 address. Each is set on its own device.'
                  : 'Every device this person holds has a registered 911 address; the carrier has not confirmed every one yet.'
                : `${theirs.length - covered} of their devices would send no address on a 911 call. Each device has its own address — open their devices to set it.`
            }
          >
            <Badge tone={tone}>
              <StatusDot tone={tone} />
              {words}
            </Badge>
          </Link>
        );
      },
    },
    {
      key: 'status', header: 'Status',
      render: (u) => (
        <div className="flex flex-wrap items-center gap-1">
          <Badge tone={statusTone(u.status)}>
            <StatusDot tone={statusTone(u.status)} />
            {u.status}
          </Badge>
          {byDirectory.has(u.id) && (
            <span title="Added and switched off by your staff directory (Settings, Account, Staff directory)">
              <Badge tone="info">Directory</Badge>
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'seen',
      header: 'Last sign-in',
      render: (u) => (
        <div>
          <p className="text-xs">{relative(u.last_login_at)}</p>
          {/* Somebody who has never signed in and was never told they have an
              account is a different problem from somebody who was told and
              has not bothered, and the two look identical without this. */}
          {!u.last_login_at && u.welcome_status && u.welcome_status !== 'sent' && (
            <p
              className="text-xs text-amber-600 dark:text-amber-400"
              title={u.welcome_error || undefined}
            >
              {u.welcome_status === 'skipped'
                ? 'never emailed — no mail server'
                : u.welcome_status === 'filed'
                  ? 'welcome written to the outbox'
                  : 'welcome email failed'}
            </p>
          )}
        </div>
      ),
    },
    {
      key: 'act', header: '', align: 'right',
      render: (u) =>
        manageable(u) && (
          <div className="flex justify-end gap-1.5">
            <Button needs="PATCH /api/users/:id" size="sm" onClick={() => setEditing(u)}>Edit</Button>
            {NEEDS_WELCOME.has(u.welcome_status ?? '') && <ResendWelcome user={u} />}
            <Button needs="POST /api/users/:id/reset-password" size="sm" onClick={() => setResetting(u)}>Reset password</Button>
            {u.two_step && !(isCustomer && u.id === user?.id) ? (
              <Button needs="POST /api/users/:id/authenticator-reset" size="sm" onClick={() => setLostPhone(u)}>Reset two-step</Button>
            ) : null}
            {u.id !== user?.id && (
              <Button needs="DELETE /api/users/:id" size="sm" variant="ghost" onClick={() => setDeleting(u)}>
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
            {canEdit && mayManage && (current || isCustomer) && (
              <Button needs="POST /api/onboarding/import/apply" onClick={() => setImporting(true)}>Import from a spreadsheet</Button>
            )}
            {canEdit && mayManage && (
              <Button needs="POST /api/users" variant="primary" onClick={() => setCreating(true)}>
                Invite user
              </Button>
            )}
          </>
        }
      />

      {importing && <ImportDialog params={params} onClose={() => setImporting(false)} />}

      {/* Two populations, shown as two, because they are told apart at the
          login screen and running them together is what made the difference
          invisible. A portal login administers the service; a phone account
          holds a line and signs in to the apps. An administrator can hold a
          line too -- a desk phone and the apps -- by being given service,
          which lists them on the phone system; their login stays a portal one. */}
      {isLoading ? (
        <LoadingBlock />
      ) : (
        <div className="space-y-6">
          {/* The account's seats, against what it bought. Said here, where a
              seat is given out, so "at the limit" is read before the dialog
              refuses rather than after. */}
          {current && current.max_subscriptions != null && (
            <p
              className={cx(
                'text-sm',
                (current.subscriptions_held ?? 0) >= current.max_subscriptions
                  ? 'text-amber-700 dark:text-amber-400'
                  : 'text-slate-500 dark:text-neutral-400',
              )}
            >
              {current.subscriptions_held ?? 0} of {current.max_subscriptions} subscription
              {current.max_subscriptions === 1 ? '' : 's'} in use
              {(current.subscriptions_held ?? 0) >= current.max_subscriptions
                ? ' — at the limit. Ask your provider to raise it, or remove a subscription from somebody first.'
                : '.'}
            </p>
          )}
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
                      ? 'bg-brand-600 text-white'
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

      {/* Lines and endpoint users are not listed here.

          Both restated something the page already says. A "line" is the
          same row as the person holding it -- the table above -- and an
          endpoint user is bookkeeping the Service toggle now maintains by
          itself. Showing either invited somebody to set the same fact in
          two places and wonder which one won.

          Lines that ring a group, a menu or a queue live with the thing
          they ring, which is where somebody looking for them goes. */}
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
      {lostPhone && <ResetTwoStep of="users" target={lostPhone} onClose={() => setLostPhone(null)} />}
      {deleting && <DeleteModal target={deleting} byDirectory={byDirectory.has(deleting.id)} onClose={() => setDeleting(null)} />}
      {granting && (
        <GrantService target={granting} params={params} onClose={() => setGranting(null)} />
      )}

    </>
  );
}

/**
 * The states worth offering a resend for: nothing reached anybody, and could.
 *
 * Not `sent`, which would invite emailing people twice, and not `''` either --
 * that is an account created before any of this existed, and a welcome email
 * arriving months late reads as a compromise rather than a courtesy.
 */
const NEEDS_WELCOME = new Set(['skipped', 'failed']);

function ResendWelcome({ user }: { user: PortalUser }) {
  const toast = useToast();
  const again = useAction({
    request: () => post(`/users/${user.id}/welcome`),
    invalidate: [['users']],
    // The request succeeding is not the mail going out. A resend against a
    // server still refusing returns 200 with a failure recorded on the row.
    onDone: (d: any) => {
      const went = d.status === 'sent' || d.status === 'filed';
      toast(
        went ? `Emailed to ${d.email}` : d.error || 'Still could not email it',
        went ? 'good' : 'critical',
      );
    },
  });
  return (
    <Button needs="POST /api/users/:id/welcome" size="sm" variant="ghost" disabled={again.isPending} onClick={() => again.mutate(undefined)}>
      {again.isPending ? 'Emailing…' : 'Send welcome'}
    </Button>
  );
}

/** What actually happened to the welcome email, in the words of somebody who has to act on it. */
const WELCOME_NOTE: Record<string, string> = {
  sent: 'User created and emailed',
  filed: 'User created — the welcome email was written to the outbox, not sent',
  skipped: 'User created, but nobody was emailed: no mail server is configured',
  failed: 'User created, but the welcome email could not be sent',
};

/** The states where the person was actually told. */
const SENT = new Set(['sent']);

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
  // The third thing service is, and now the only place it is chosen.
  const [planId, setPlanId] = useState('');

  const { data: plans = [] } = useQuery({
    queryKey: ['plans'],
    queryFn: () => api<Plan[]>('/billing/plans'),
  });

  // Their account's numbers and any unclaimed inventory. A number bought for
  // this customer and not yet filed to them is one somebody expects to hand
  // out here, and leaving it out made "no spare numbers" the answer on an
  // account that plainly had one.
  const { data: dids = [] } = useQuery({
    queryKey: ['dids-free', params],
    queryFn: () => api<any[]>(`/dids${qs({ ...params, withStock: true })}`),
  });
  const spare = dids.filter((d) => d.destination_type === 'unrouted' || !d.destination_id);

  const save = useAction({
    request: () =>
      post(`/people/${target.id}/service`, {
        extension: extension || undefined,
        did_id: didId ? Number(didId) : undefined,
        plan_id: planId ? Number(planId) : undefined,
      }),
    invalidate: [['users'], ['extensions'], ['dids-free'], ['endpoint-users'], ['dashboard'], ['billing'], ['e911'], ['e911-coverage']],
    // The desk phone that comes with a line goes into service with no 911
    // address, so that is said along with the good news.
    success: (d: any) =>
      d?.e911 ? `Service enabled. ${[d.e911.warning, d.e911.notice_warning].filter(Boolean).join(' ')} Put it right under Emergency (E911).` : 'Service enabled',
    tone: (d: any) => (d?.e911 ? 'warning' : 'good'),
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={`Give ${target.name} service`}
      description="An extension makes their phone ring on the desk, a number is how anyone outside reaches it, and the plan is what it is sold under. Service is all three."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={!extension || !didId || !planId || save.isPending}
            onClick={() => save.mutate(undefined)}
          >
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
        {/*
          Not optional. An extension on its own is reachable from the desk
          beside them and from nowhere outside -- and every screen would say
          the line is up, so nobody finds out until a customer cannot get
          through.
        */}
        <Field
          label="Direct number"
          hint={
            spare.length
              ? 'One of this account’s spare numbers. This is what the outside world dials.'
              : 'This account has no spare numbers'
          }
        >
          <Select value={didId} disabled={!spare.length} onChange={(e) => setDidId(e.target.value)}>
            <option value="">Choose a number…</option>
            {spare.map((d) => (
              <option key={d.id} value={d.id}>
                {d.e164}
                {d.label ? ` (${d.label})` : ''}
              </option>
            ))}
          </Select>
        </Field>
        {!spare.length && (
          <p className="rounded-lg bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
            Service needs a number, and this account has none spare. Add or buy one under Phone numbers,
            then come back.
          </p>
        )}
        {/*
          The third requirement, and the only place it is asked. It used to
          sit on the login form, where it could be set for somebody with no
          line and left unset for somebody with one -- so an account could be
          billed for a seat nobody had, or run a line nothing was charged for,
          with neither screen showing the mismatch.
        */}
        <Field
          label="Subscription"
          hint={
            plans.length
              ? 'What this line is sold under, billed monthly to the account. Switching service off returns it.'
              : 'No plans are set up yet'
          }
        >
          <Select value={planId} disabled={!plans.length} onChange={(e) => setPlanId(e.target.value)}>
            <option value="">Choose a plan…</option>
            {plans.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} — {money(p.monthly_price_cents)}/mo, up to {p.max_extensions} lines
              </option>
            ))}
          </Select>
        </Field>
        {!plans.length && (
          <p className="rounded-lg bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
            {/* Named the wrong screen: plans are published under Plans, and
                Billing is where invoices are. Somebody sent to a page that
                cannot do the thing concludes the thing cannot be done. */}
            Service needs a plan, and there are none to choose. Your provider publishes them under
            Plans — until one exists, service cannot be switched on for anybody.
          </p>
        )}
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
      // Somebody on an account's phone system is a person with a phone.
      // The account's administrator is created with the account itself, so
      // this screen never needs to ask -- and a dropdown offering four
      // answers to a question with one is how a plain user ends up an
      // administrator by a mis-click.
      role: 'customer_user',
      can_price: 0,
      status: 'active',
      // Optional, and the reason this screen is worth having: a person with
      // no line is not on the phone system, and filling these in here is the
      // difference between one job and three screens.
      extension: '',
      did_id: '',
    },
  );
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  // Only the edit form offers a plan, so an invite no longer fetches them.
  const { data: plans = [] } = useQuery({
    queryKey: ['plans'],
    queryFn: () => api<Plan[]>('/billing/plans'),
    enabled: Boolean(target) && user!.role !== 'customer_user',
  });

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
    enabled: Boolean(target) && may('GET /api/voicemail/boxes'),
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
        ? // The envelope: what became of the phones is beside `data`.
          await api<any>(`/users/${target.id}`, { method: 'PATCH', envelope: true, body: onlyWhatMay('PATCH /api/users/:id', {
            // No role: nothing here changes it, and sending it back unchanged
            // is a write waiting to go wrong on stale form state.
            name: body.name,
            email: body.email,
            can_price: body.can_price ?? 0,
            status: body.status,
            // Only sent by the account's own administrator, who is the only
            // one the server lets change it.
            ...(user!.role === 'customer_admin' ? { can_monitor: body.can_monitor ? 1 : 0 } : {}),
          }) }).then((r) => ({ ...r.data, phones: r.phones }))
        : await post('/users', onlyWhatMay('POST /api/users', {
            ...body,
            // The account comes from the selector at the top of the page
            // rather than a second dropdown asking the same question. A
            // reseller working inside Acme who is asked again which company
            // this is can answer differently, and then the person exists on
            // an account nobody was looking at.
            tenant_id: body.role.startsWith('customer') ? (scoped?.id ?? undefined) : undefined,
            // No plan on create. The account's default applies until service
            // is activated and somebody chooses one deliberately -- see the
            // Subscription field, which only appears on edit.
            extension: undefined,
            did_id: undefined,
          }));

      // Giving them a phone is its own act, on the list, once they exist.
      // Mailbox changes go after the user, so a failure here does not leave
      // the person half-created.
      let pinWarning = null;
      for (const [id, changes] of Object.entries(vm)) {
        if (!Object.keys(changes).length) continue;
        // The envelope, not the row: a PIN saved into a spool the portal
        // cannot write is saved and not in effect, and `warning` is the only
        // thing that says so. Unwrapping drops it, and the screen then
        // reports a clean save of a PIN the phone will refuse.
        const box = await api<any>(`/voicemail/boxes/${id}`, {
          method: 'PUT',
          envelope: true,
          body: changes,
        });
        if (box?.warning) pinWarning = box.warning;
      }
      return { ...(saved ?? {}), pin_warning: pinWarning };
    },
    invalidate: [['users'], ['voicemail-boxes'], ['voicemail'], ['extensions'], ['dids-free'], ['endpoint-users'], ['devices'], ['e911'], ['e911-coverage']],
    // "User invited" was said whether or not anybody was told anything, which
    // was true right up until it mattered. The account is created either way;
    // what changes is whether the person knows, and that is the part the
    // administrator needs to hear now rather than from them next week.
    success: (d: any) =>
      d?.pin_warning ??
      (target ? `User updated. ${phonesNote(d?.phones)}`.trim() : WELCOME_NOTE[d?.welcome?.status] ?? `${d?.name ?? 'User'} created`),
    tone: (d: any) =>
      d?.pin_warning || d?.phones?.emergency_only?.length || d?.phones?.pins_to_set?.length ? 'warning' : target || SENT.has(d?.welcome?.status) ? 'good' : 'warning',
    onDone: onClose,
  });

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
        <Field needs={target ? 'PATCH /api/users/:id#email' : undefined} label="Email">
          <Input type="email" value={form.email} onChange={(e) => set({ email: e.target.value })} />
        </Field>
        {!target && !may('POST /api/users#password') && (
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            They are emailed a link to choose their own password. Nobody else is shown one.
          </p>
        )}
        {!target && may('POST /api/users#password') && (
          <PasswordField
            label="Temporary password"
            hint="At least 12 characters. Emailed to them with their welcome; they should change it after signing in"
            required
            value={form.password}
            onChange={(v) => set({ password: v })}
          />
        )}
        {/*
          No access level here, on either path. Everybody this screen makes is
          a person with a phone, and the account's administrator is created
          with the account -- so there is one answer and asking for it only
          offers a way to get it wrong. Promoting somebody to administrator
          will live under Resellers, where the decision belongs to whoever
          owns the account rather than to whoever is adding a starter.
          Until it does, this form leaves the role alone rather than sending
          it back unchanged.
        */}
        <div className="grid gap-4 sm:grid-cols-2">
          {target && (
            <Field
              label="Status"
              hint="Disabled means no service, not just no sign-in: their line answers not-in-service and their apps stop working. A desk phone on it can still call 911 and nothing else. Re-enabling restores everything."
            >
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
          {target && form.role === 'customer_user' && user!.role === 'customer_admin' && (
            <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 sm:col-span-2 dark:border-neutral-800 dark:bg-neutral-900">
              <Toggle
                checked={!!form.can_monitor}
                onChange={(v) => set({ can_monitor: v ? 1 : 0 })}
                label="Supervisor: may listen to, whisper to and barge into calls"
              />
              <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">
                Only works while call monitoring is switched on for the account (on any queue's wallboard). Account
                administrators can always monitor. Every time somebody does, it is written in the activity log.
              </p>
            </div>
          )}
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
          {/* The subscription is not edited here. It is part of service --
              the line, the number and the plan are one act, switched on with
              the Service toggle on the list. Two screens deciding it produced
              people paying for a seat with no line, and people holding a line
              subscribed to nothing, with neither screen showing the other's
              answer. Shown, because what somebody is being billed is worth
              seeing while you are looking at them. */}
          {canSubscribe && target && (
            <Field label="Subscription" className="sm:col-span-2">
              <p className="text-sm text-slate-700 dark:text-neutral-300">
                {target.plan_name ? (
                  <>
                    {target.plan_name}
                    <span className="text-slate-500 dark:text-neutral-400">
                      {' '}— set with their service
                    </span>
                  </>
                ) : (
                  <span className="text-slate-500 dark:text-neutral-400">
                    No plan. They are given one when service is switched on for them.
                  </span>
                )}
              </p>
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
        {target && boxes.length > 0 && may('PUT /api/voicemail/boxes/:id#email') && (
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

  // The current PIN, once somebody has asked for it. Reading one is a
  // deliberate, audited act -- it opens the mailbox from any phone -- so it
  // is behind a button rather than in the field, and the account or the
  // platform may press it; a reseller can reset it and cannot learn it.
  const [revealed, setRevealed] = useState<string | null>(null);
  const reveal = useAction({
    request: () => api<any>(`/voicemail/boxes/${box.id}/pin`),
    onDone: (d: any) => setRevealed(d?.pin ?? null),
  });

  return (
    <div className="space-y-3 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
      {showHeading && (
        <p className="tnum text-xs font-semibold text-slate-700 dark:text-neutral-300">
          Mailbox {box.mailbox}
          {box.extension_number && ` · extension ${box.extension_number}`}
        </p>
      )}
      <ErrorNote error={reveal.error} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Voicemail PIN"
          hint={
            revealed
              ? `Current PIN: ${revealed}. Type a new one to change it.`
              : box.has_pin
                ? 'Leave blank to keep the current PIN'
                : 'Not set yet'
          }
        >
          <div className="flex gap-2">
            <Input
              value={value('pin', '')}
              onChange={(e) => onChange({ pin: e.target.value })}
              placeholder={revealed ?? (box.has_pin ? '••••' : '4-10 digits')}
              inputMode="numeric"
            />
            {box.has_pin && (
              <Button
                type="button"
                size="sm"
                disabled={reveal.isPending || revealed !== null}
                onClick={() => reveal.mutate(undefined)}
              >
                Show
              </Button>
            )}
          </div>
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
          <Button variant="primary" disabled={save.isPending || password.length < 12} onClick={() => save.mutate(undefined)}>
            Reset password
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <PasswordField
          label="New password"
          hint="At least 12 characters. Read it to them before you close this — it is not shown again."
          required
          value={password}
          onChange={setPassword}
        />
      </div>
    </Modal>
  );
}

/**
 * Deleting somebody, with what that actually takes named on the screen.
 *
 * This was a `confirm("Remove dana@acme.com?")`, which asked about the one
 * thing deleting a person does *not* mostly affect. The consequences worth
 * confirming belong to other people: the extension stops existing, so whoever
 * rang that number reaches nothing, and the desk phone it was on stops
 * registering. None of that was mentioned, and none of it can be undone.
 *
 * So the dialog asks the server what would go and lists it. Same function the
 * delete itself uses -- a separate query that merely looked similar would
 * drift, and a confirmation that promises one thing and does another is worse
 * than the bare confirm it replaced.
 */
function DeleteModal({ target, byDirectory = false, onClose }: { target: PortalUser; byDirectory?: boolean; onClose: () => void }) {
  const { data, isLoading } = useQuery({
    queryKey: ['user-deletion', target.id],
    queryFn: () => api<any>(`/users/${target.id}/deletion`),
  });

  const lines: any[] = data?.lines ?? [];
  const devices: any[] = data?.devices ?? [];

  const remove = useAction({
    request: () => del(`/users/${target.id}`),
    invalidate: [['users'], ['extensions'], ['devices']],
    success: 'User removed',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={`Delete ${target.name}?`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="danger"
            disabled={remove.isPending || isLoading}
            onClick={() => remove.mutate(undefined)}
          >
            {remove.isPending
              ? 'Deleting…'
              : lines.length
                ? `Delete ${target.name} and ${lines.length === 1 ? 'their line' : `${lines.length} lines`}`
                : `Delete ${target.name}`}
          </Button>
        </>
      }
    >
      {isLoading ? (
        <LoadingBlock />
      ) : (
        <div className="space-y-3 text-sm">
          <p className="text-slate-600 dark:text-neutral-300">
            Their login <span className="font-medium">{target.email}</span> goes, and cannot be
            recovered.
          </p>

          {byDirectory && (
            <p className="rounded-lg border border-amber-200 bg-amber-50/60 p-3 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/20 dark:text-amber-200">
              Your staff directory added {target.name}. Remove them in your directory first: while it
              still has them, it adds them again at its next sync.
            </p>
          )}

          {lines.length > 0 && (
            <div className="rounded-lg border border-rose-200 bg-rose-50/60 p-3 dark:border-rose-900/50 dark:bg-rose-950/20">
              <p className="text-xs font-semibold tracking-wide text-rose-800 uppercase dark:text-rose-300">
                {lines.length === 1 ? 'This line is deleted' : `These ${lines.length} lines are deleted`}
              </p>
              <ul className="mt-1.5 space-y-0.5">
                {lines.map((l) => (
                  <li key={l.id} className="text-rose-900 dark:text-rose-200">
                    <span className="tnum font-medium">{l.number}</span>
                    <span className="text-rose-700 dark:text-rose-300"> — {l.display_name}</span>
                  </li>
                ))}
              </ul>
              {/* The part somebody has to know before pressing it, not after. */}
              <p className="mt-2 text-xs text-rose-800 dark:text-rose-300">
                Anyone dialling {lines.length === 1 ? 'that number' : 'those numbers'} will reach
                nothing, and any phone number pointed at{' '}
                {lines.length === 1 ? 'it' : 'them'} stops being routed.
              </p>
            </div>
          )}

          {devices.length > 0 && (
            <div className="rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
              <p className="text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-neutral-400">
                {devices.length === 1 ? 'This handset stops working' : 'These handsets stop working'}
              </p>
              <ul className="mt-1.5 space-y-0.5 text-slate-700 dark:text-neutral-300">
                {devices.map((d) => (
                  <li key={d.id}>{d.label}</li>
                ))}
              </ul>
              <p className="mt-2 text-xs text-slate-500 dark:text-neutral-400">
                Their SIP credentials are destroyed. A physical phone stays on the desk and needs
                adding again for whoever replaces them.
              </p>
            </div>
          )}

          {/* Said whether or not there is anything to lose, because it is the
              reason somebody might want this rather than the alternative. */}
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {lines.length > 0 ? (
              <>
                The {lines.length === 1 ? 'number' : 'numbers'} and the email address become free to
                use again. To keep {lines.length === 1 ? 'it' : 'them'} reserved for whoever takes
                over — or for somebody on leave — set the account to <em>Disabled</em> instead,
                which keeps the line and the handset.
              </>
            ) : (
              <>
                They hold no line and no handset, so nothing else on the phone system changes.
              </>
            )}
          </p>
          <ErrorNote error={remove.error} />
        </div>
      )}
    </Modal>
  );
}
