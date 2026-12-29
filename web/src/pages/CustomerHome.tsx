import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { may } from '../lib/may';
import { useTenant, useTenantScope } from '../lib/tenant';
import { number } from '../lib/format';
import { LoadingBlock, PageHeader } from '../components/ui';
import { TileGrid, type Tile } from '../components/Tiles';
import { SetupChecklist } from '../components/onboarding';
import { E911Gaps } from '../components/e911';

/**
 * Where everybody who is inside a phone system lands after signing in.
 *
 * Staff standing in their own console have had a page like this since it was
 * built; a customer got the dashboard instead — thirty days of call volume,
 * a missed-call rate, a chart of minutes. That is a good screen and it is the
 * wrong first one, because it answers *how is it going* and the question
 * somebody has at the moment they sign in is *what did I come here to do*.
 * Nobody signs into a phone system to look at a chart. They came to add a
 * person, point a number somewhere else, or find out who rang.
 *
 * The dashboard is still there, on /dashboard, and it is the first tile.
 *
 * Each tile carries one live number, and the number is the one that would
 * send somebody into that screen: unheard voicemail, phones that are not
 * registered, calls missed today. A grid of identical cards is a menu; the
 * numbers are what make it worth reading on the way past.
 */
export function CustomerHome() {
  const { user } = useAuth();
  const plain = user?.role === 'customer_user';
  // Staff who have entered a customer see this page too, and a couple of the
  // destinations are not the same route on their side of the platform.
  const staffHere = Boolean(user?.is_staff);

  /**
   * Scoped, like every other page on this side of the portal.
   *
   * This one was not, and that is the whole of a bug that made the first
   * screen after signing in look broken. A staff member who has entered an
   * account sees this page -- that is what Home decides -- but the request
   * went out with no account on it, so the server answered the question it
   * was actually asked: who *are* you. A platform login gets the platform
   * shape back, `scope` is not 'customer', the guard below correctly refuses
   * to render somebody else's numbers, and every tile shows an em dash.
   *
   * Nothing was wrong with the switch, the account or the data. The page was
   * asking about the wrong account and then honestly declining to show the
   * answer.
   */
  const { current } = useTenant();
  const { params, ready } = useTenantScope();

  const { data: d, isPending } = useQuery({
    queryKey: ['dashboard', params],
    queryFn: () => api<any>(`/dashboard${qs(params)}`),
    enabled: ready,
  });
  // The one number the dashboard does not carry and the one most likely to be
  // why somebody opened the portal at all.
  const vm = useQuery({
    queryKey: ['voicemail-summary', params],
    queryFn: () => api<{ data: any }>(`/voicemail/summary${qs(params)}`, { envelope: true }),
    enabled: ready && may('GET /api/voicemail/summary'),
  });

  // Only a customer's dashboard is read here.
  //
  // /dashboard answers three shapes -- platform, reseller, customer -- and
  // this page reads `counts`, `today` and `open_invoices`, which only the
  // customer one has. Rendering a reseller's payload through it produced a
  // confident zero on every tile: numbers that were not theirs, for an account
  // they could not see, with no error anywhere. That should be impossible now
  // that nobody is put inside an account they did not choose, and it is
  // checked here as well because a silent wrong number is the one kind of
  // failure worth refusing to guess at twice.
  const own = d?.scope === 'customer' ? d : null;
  const counts = own?.counts ?? {};
  const today = own?.today ?? {};
  const unheard = vm.data?.data?.unheard ?? 0;
  const owing = (own?.open_invoices ?? []).length;

  // A tile whose query has not answered says so rather than showing a zero.
  // "0 phones registered" on a working switch sends somebody hunting a fault
  // that is not there — the same trap the staff page documents.
  const settled = (q: { isSuccess: boolean }, value: string) => (q.isSuccess ? value : '—');
  const dashQ = { isSuccess: Boolean(own) };

  /**
   * What a plain user sees.
   *
   * Their own voicemail, their own call history, and their settings. Not a
   * shorter version of an administrator's page: a customer_user cannot add a
   * person or move a number, and the API refuses both, so a tile for either
   * is a tile that leads to a refusal.
   */
  const mine: Tile[] = [
    {
      to: '/voicemail',
      title: 'Voicemail',
      blurb: 'Messages waiting for you',
      stat: settled(vm, number(unheard)),
      statLabel: unheard === 1 ? 'unheard message' : 'unheard messages',
      icon: 'voicemail',
    },
    {
      to: '/calls',
      title: 'Call history',
      blurb: 'Who rang, when, and how long you spoke',
      stat: settled(dashQ, number(today.calls ?? 0)),
      statLabel: 'today',
      icon: 'history',
    },
    {
      to: '/devices',
      title: 'My phones',
      blurb: 'Desk phones and apps signed in as you',
      icon: 'devices',
    },
    {
      to: '/settings',
      title: 'Settings',
      blurb: 'Your password, your second factor and your timezone',
      icon: 'settings',
    },
  ];

  /** Running the phone system, which is a customer administrator's job. */
  const running: Tile[] = [
    {
      to: '/dashboard',
      title: 'Dashboard',
      blurb: 'Call volume, minutes and what was missed',
      stat: settled(dashQ, number(today.missed ?? 0)),
      statLabel: (today.missed ?? 0) === 1 ? 'missed today' : 'missed today',
      icon: 'dashboard',
    },
    {
      to: '/users',
      title: 'People',
      blurb: 'Add somebody, give them a line and a number',
      stat: settled(dashQ, number(counts.extensions ?? 0)),
      statLabel: (counts.extensions ?? 0) === 1 ? 'extension' : 'extensions',
      icon: 'people',
    },
    {
      to: '/numbers',
      title: 'Phone numbers',
      blurb: 'What you own, and where each one rings',
      stat: settled(dashQ, number(counts.dids ?? 0)),
      statLabel: (counts.dids ?? 0) === 1 ? 'number' : 'numbers',
      icon: 'numbers',
    },
    {
      to: '/routing',
      title: 'Call routing',
      blurb: 'Menus, ring groups and opening hours',
      stat: settled(dashQ, number((counts.ivrs ?? 0) + (counts.ring_groups ?? 0))),
      statLabel: 'menus and groups',
      icon: 'routing',
    },
    {
      to: '/devices',
      title: 'Phones',
      blurb: 'Handsets and apps, and whether the switch can see them',
      // Registered against total, because either number alone is misleading:
      // "12 phones" says nothing about whether any of them can ring.
      stat: settled(dashQ, `${number(counts.registered ?? 0)} of ${number(counts.total_endpoints ?? 0)}`),
      statLabel: 'registered',
      icon: 'devices',
    },
    {
      to: '/voicemail',
      title: 'Voicemail',
      blurb: 'Every mailbox on the account',
      stat: settled(vm, number(unheard)),
      statLabel: unheard === 1 ? 'unheard message' : 'unheard messages',
      icon: 'voicemail',
    },
    {
      to: '/calls',
      title: 'Call history',
      blurb: 'Every call in and out, and what it cost',
      stat: settled(dashQ, number(today.calls ?? 0)),
      statLabel: today.calls === 1 ? 'call today' : 'calls today',
      icon: 'history',
    },
    {
      to: '/recordings',
      title: 'Recordings',
      blurb: 'What was kept, and for how long',
      icon: 'recordings',
    },
    // Billing is the one destination here that is not the same route for
    // everybody looking at this page. /billing is a customer's self-service
    // view and is not registered for staff at all, so a staff member who had
    // entered a customer would have got a tile that bounced them back to the
    // page they clicked it from. They get the invoices screen instead, which
    // is where the same question is answered on their side.
    staffHere
      ? {
        to: '/invoices',
        title: 'Invoices',
        blurb: 'What this account has been billed, and what is outstanding',
        stat: settled(dashQ, number(owing)),
        statLabel: owing === 1 ? 'open invoice' : 'open invoices',
        icon: 'billing',
      }
      : {
        to: '/billing',
        title: 'Billing',
        blurb: 'Your plan, your invoices and what is outstanding',
        stat: settled(dashQ, number(owing)),
        statLabel: owing === 1 ? 'open invoice' : 'open invoices',
        icon: 'billing',
      },
  ];

  const tiles = plain ? mine : running;

  return (
    <>
      <PageHeader
        title={`Welcome back, ${user?.name?.split(' ')[0] ?? ''}`.trim()}
        // Whose phone system this is, and for a staff member that is the
        // account they entered rather than one on their own login -- they
        // have no tenant of their own, so this said "Your phone system" while
        // showing somebody else's numbers.
        subtitle={current?.name ?? user?.tenant?.name ?? 'Your phone system'}
      />
      {/* `isPending`, and the readiness of the account selection with it. A
          query held back by `enabled` reports isPending, so this covers both
          the fetch and the moment before it -- and it is the moment before it
          that used to fall through to a grid of em dashes. */}
      {!ready || isPending ? (
        <LoadingBlock />
      ) : (
        <>
          {own?.tenant?.spend_blocked_at && <CallsOutStopped support={own.tenant.support_email || own.tenant.support_phone || ''} />}
          {/* For whoever sets the account up; a plain user has nothing to do with it. */}
          {!plain && (
            <div className="mx-auto max-w-4xl">
              <E911Gaps params={params} />
            </div>
          )}
          {!plain && <SetupChecklist params={params} />}
          <div className="mx-auto max-w-4xl">
            <TileGrid tiles={tiles} />
          </div>
        </>
      )}
    </>
  );
}

/** The account passed its daily limit on outside calls, and its provider has blocking on. Everybody on it sees this. */
function CallsOutStopped({ support }: { support: string }) {
  return (
    <div className="mx-auto max-w-4xl">
      <div
        role="status"
        className="mb-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200"
      >
        <span className="font-medium">Calls to outside numbers are stopped.</span> This account passed its daily limit.
        911, 933, 988, 711, toll-free numbers and your own extensions still work, and people can still call you. A call you
        send on to an outside number does not go there: the caller reaches the extension’s own phones or its voicemail, or is
        turned away. Your provider can let the other calls go on{support ? `: ${support}` : '.'}
      </div>
    </div>
  );
}
