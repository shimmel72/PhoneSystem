import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { may } from '../lib/may';
import { useReseller } from '../lib/reseller';
import { moneyShort, number } from '../lib/format';
import { LoadingBlock, PageHeader } from '../components/ui';
import { TileGrid, type Tile } from '../components/Tiles';

/**
 * Where staff land after signing in.
 *
 * A short list of the things a reseller actually does, rather than a
 * dashboard. The dashboard is still there and still useful, but it answers
 * "how is the business doing" and this answers "what am I here to do" -- and
 * the second question is the one somebody has at the moment they sign in.
 *
 * Each tile carries one live number. A grid of four identical cards is a menu;
 * the number is what makes it worth looking at on the way past, and it is the
 * number that would send you into that screen.
 */

export function StaffHome() {
  const { user, canPrice, isPlatform: isOperator } = useAuth();
  const viewing = useReseller();
  // The operator inside a reseller is shown that reseller's home: their
  // customers, their quotes, their pricing. The platform's own tools come
  // back when they leave. Everything below that asks "is this the platform
  // operator" is really asking "is this the platform-wide view", and inside
  // a reseller it is not.
  const isSuper = isOperator && !viewing.viewing;

  const { data: tenants = [], isLoading } = useQuery({
    queryKey: ['tenants'],
    queryFn: () => api<any[]>('/tenants'),
  });
  const { data: dashboard } = useQuery({ queryKey: ['dashboard'], queryFn: () => api<any>('/dashboard') });
  const { data: quotes = [] } = useQuery({
    queryKey: ['quotes'],
    queryFn: () => api<any[]>('/quotes'),
    enabled: canPrice,
  });

  // No `enabled` gate. It was `enabled: isSuper`, and isSuper is false for
  // the first render or two while /auth/me is still in flight -- so on a cold
  // load the query sat disabled, the tile rendered "0 of 0", and nothing made
  // it try again. Opening the Trunks page fetched under the same key and
  // filled the cache, which is why coming back "fixed" it.
  //
  // The endpoints are guarded server-side and the whole group only renders for
  // the platform operator, so the gate was buying nothing and costing a wrong
  // number on every first visit.
  const resellersQ = useQuery({ queryKey: ['resellers'], queryFn: () => api<any[]>('/resellers') });
  const trunksQ = useQuery({ queryKey: ['trunks'], queryFn: () => api<any[]>('/platform/trunks'), enabled: may('GET /api/platform/trunks') });
  const ratesQ = useQuery({
    queryKey: ['rate-decks'],
    queryFn: () => api<{ data: any }>('/platform/rate-decks', { envelope: true }),
    enabled: may('GET /api/platform/rate-decks'),
  });
  const plansQ = useQuery({ queryKey: ['plans'], queryFn: () => api<any[]>('/billing/plans') });
  const resellers = resellersQ.data ?? [];
  const trunks = trunksQ.data ?? [];
  // The operator's own shelf. Every row this endpoint returns them is a
  // platform plan, but filtered explicitly rather than counting the lot: the
  // same query is shared with a reseller's view of the page, where it is not.
  const platformPlans = (plansQ.data ?? []).filter((p: any) => p.reseller_id === null);
  // Prefixes, not decks. There is one deck and there always will be, so a
  // count of it says nothing; what decides whether calls are priced at all is
  // whether anything is in it.
  const ratePrefixes = ratesQ.data?.data?.rate_count ?? 0;

  // A tile that has not been told anything yet says so. Rendering a real
  // number over an empty array states a fact the page does not have, and "0
  // trunks registered" on a working switch sends somebody hunting a fault
  // that is not there.
  const settled = (q: { isSuccess: boolean }, value: string) => (q.isSuccess ? value : '—');

  /**
   * And a request that *failed* says something different from one still in
   * flight, which is the whole point of this.
   *
   * Both used to render as a bare dash under the ordinary label, so a tile
   * reading "— resellers" meant either "still loading" or "the request was
   * refused" and there was no way to tell which from the screen. That cost a
   * round trip of guessing over a screenshot: the two have completely
   * different causes -- one is a moment, the other is a permission, a stale
   * bundle calling a route that has moved, or a server that is not answering.
   *
   * So the label carries the verdict, and the status with it. Without the
   * status this is still a guess: 403 is a permission, 404 is a route that
   * moved under a bundle nobody rebuilt, 5xx is the server, and a failure with
   * no status at all never left the browser. Those are four different jobs and
   * the label may as well say which -- the alternative is asking somebody to
   * open developer tools, which is not a thing to ask.
   *
   * The number stays a dash either way, because there is still no number.
   */
  const statusLabel = (q: { isError: boolean; error?: unknown }, text: string) => {
    if (!q.isError) return text;
    const status = (q.error as { status?: number } | undefined)?.status;
    return status ? `could not be loaded (${status})` : 'could not be loaded';
  };

  /** The server's own words, for hovering over. Absent unless it failed. */
  const statusDetail = (q: { isError: boolean; error?: unknown }) =>
    (q.isError ? (q.error as Error | undefined)?.message || undefined : undefined);

  const open = quotes.filter((q) => ['draft', 'sent'].includes(q.status)).length;
  const owing = tenants.filter((t) => (t.balance_due_cents ?? 0) > 0).length;

  // Where a handset's config file comes from. On this page rather than only
  // inside a customer because the templates belong to the reseller: they are
  // written once for a make and model and used by every account.
  const provisioning: Tile = {
    to: '/provisioning',
    title: 'Phone provisioning',
    blurb: 'Makes and models, and the config files they boot from',
    stat: number(dashboard?.totals?.phone_models ?? 0),
    statLabel: (dashboard?.totals?.phone_models ?? 0) === 1 ? 'phone model' : 'phone models',
    icon: 'provisioning',
  };

  const tiles: Tile[] = ([
    // The charts, offered from the page in front of them.
    //
    // The customer landing page has had this tile since it was built and this
    // one did not, so the two disagreed about whether the dashboard is
    // something you reach from home. It is: home is where a sign-in lands, and
    // everything worth going to should be on it -- otherwise the nav is the
    // only way to some screens and the landing page is a partial index.
    //
    // Call volume rather than revenue, and not because either is a better
    // number: the Pricing tile below already carries monthly recurring, and
    // the same figure twice in one grid of four reads as a bug rather than as
    // agreement. Traffic is also the more dashboard-shaped question -- it is
    // the one that moves daily and the one the charts are mostly about.
    {
      to: '/dashboard',
      title: 'Dashboard',
      blurb: isSuper
        ? 'Revenue, call volume and how the platform is doing'
        : 'Revenue, call volume and how your book is doing',
      stat: settled(
        { isSuccess: Boolean(dashboard) },
        number(
          (dashboard?.calls ?? []).reduce(
            (sum: number, day: { calls?: number }) => sum + (day.calls ?? 0),
            0,
          ),
        ),
      ),
      statLabel: 'calls in 30 days',
      icon: 'reports',
    },
    {
      to: '/customers',
      title: 'Customer accounts',
      blurb: 'Open a customer’s phone system, or add one',
      stat: number(tenants.length),
      statLabel: tenants.length === 1 ? 'account' : 'accounts',
      icon: 'accounts',
    },
    {
      to: '/quotes',
      title: 'Quotes',
      blurb: 'What you have out, and what came back',
      stat: number(open),
      statLabel: open === 1 ? 'open quote' : 'open quotes',
      icon: 'quotes',
      needs: 'pricing',
    },
    {
      to: '/plans',
      title: 'Pricing',
      blurb: 'The plans you sell and what they cost',
      stat: moneyShort(dashboard?.mrr_cents ?? 0),
      statLabel: 'monthly recurring',
      icon: 'pricing',
    },
  ] as Tile[])
    .filter((t) => t.needs !== 'pricing' || canPrice)
    // The platform operator has no customers -- their resellers do. So
    // "whose customers?" and "whose quotes?" are questions that cannot be
    // asked here, and both live on a reseller's page instead. A reseller
    // admin is already the answer to that question, so they keep both.
    //
    // Pricing is dropped here for a different reason, and conflating the two
    // is what lost it: this tile is a reseller's ("the plans you sell", their
    // monthly recurring), and the operator's relationship to plans is not
    // that. They publish the shelf. So they get their own tile for it in the
    // group below, beside the rest of what the platform charges for, rather
    // than -- as before -- no tile and no nav entry, reachable only by
    // entering some reseller's pricing page.
    .filter((t) => !isSuper || !['/customers', '/plans', '/quotes'].includes(t.to))
    // A reseller's, alongside the rest of selling phone service. The platform
    // operator gets it in the group below instead, where their own tools are.
    .concat(isSuper ? [] : [provisioning]);

  /**
   * The platform operator's own work, which is not a reseller's.
   *
   * Kept as a second group rather than mixed into the four above: those are
   * the business of selling phone service and every reseller has them, while
   * these are the business of running the platform the resellers sell on.
   * Merging them would put "who are my customers" and "what does a call to
   * Chile cost me" in one undifferentiated grid of nine.
   */
  const platform: Tile[] = ([
    {
      to: '/resellers',
      title: 'Resellers',
      blurb: 'Who sells on the platform, and to whom',
      stat: settled(resellersQ, number(resellers.length)),
      statLabel: statusLabel(resellersQ, resellers.length === 1 ? 'reseller' : 'resellers'),
      statTitle: statusDetail(resellersQ),
      icon: 'resellers',
    },
    {
      to: '/trunks',
      title: 'SIP trunks',
      blurb: 'Where calls leave and arrive',
      // `registered`, not `status`. The route returns both and its own
      // comment says why they are separate: status is what somebody
      // configured and defaults to 'registered' the moment a trunk is
      // created, while registered is what the switch reports right now. I
      // counted the configured one, so the tile was reading a stored guess
      // and calling it live -- which is exactly what that column was split
      // in two to stop.
      //
      // null means the switch could not be asked, which is a third answer
      // and not zero. Saying "0 of 1" because AMI was briefly unavailable
      // is the same lie in a different hat.
      stat: settled(
        trunksQ,
        trunks.some((t: any) => t.registered === null)
          ? '—'
          : `${trunks.filter((t: any) => t.registered).length} of ${trunks.length}`,
      ),
      statLabel: statusLabel(
        trunksQ,
        trunks.some((t: any) => t.registered === null)
          ? 'switch not answering'
          : trunks.length === 1
            ? 'trunk registered'
            : 'trunks registered',
      ),
      statTitle: statusDetail(trunksQ),
      icon: 'trunks',
    },
    {
      to: '/rates',
      title: 'Wholesale rates',
      blurb: 'What it costs you to carry a call',
      stat: settled(ratesQ, number(ratePrefixes)),
      statLabel: statusLabel(ratesQ, ratePrefixes === 1 ? 'prefix' : 'prefixes'),
      statTitle: statusDetail(ratesQ),
      icon: 'rates',
    },
    // The shelf every reseller sells from. Beside Wholesale rates because it
    // is the same kind of question -- what the platform charges for a thing --
    // and not in the group above, where "Pricing" means a reseller's own
    // prices for their own book.
    {
      to: '/plans',
      title: 'Subscription plans',
      blurb: 'What resellers sell, and what a seat costs them',
      stat: settled(plansQ, number(platformPlans.length)),
      statLabel: statusLabel(plansQ, platformPlans.length === 1 ? 'plan published' : 'plans published'),
      statTitle: statusDetail(plansQ),
      icon: 'pricing',
      needs: 'pricing',
    },
    { to: '/tax', title: 'Tax rates', blurb: 'What is added, and where it applies', icon: 'tax' },
    {
      to: '/security',
      title: 'Security',
      blurb: 'Who is attacking the switch, and who is banned',
      icon: 'security',
    },
    provisioning,
    {
      to: '/invoices',
      title: 'Reports',
      blurb: 'Billing, collections and call volume',
      stat: number(owing),
      statLabel: owing === 1 ? 'account owing' : 'accounts owing',
      icon: 'reports',
      needs: 'pricing',
    },
  ] as Tile[]).filter((t) => t.needs !== 'pricing' || canPrice);
  // Declared on two tiles here and never applied, so a login without the
  // pricing capability was shown both anyway and got a refusal on arrival.
  // The group above has always filtered on it; this one had not.

  return (
    <>
      <PageHeader
        title={`Welcome back, ${user?.name?.split(' ')[0] ?? ''}`.trim()}
        subtitle={
          viewing.viewing
            ? `${viewing.current?.name} — their customers and their business`
            : user?.reseller?.name
              ? `${user.reseller.name} — your customers and your business`
              : 'The platform, your customers and your business'
        }
      />

      {isLoading ? (
        <LoadingBlock />
      ) : (
        <div className="mx-auto max-w-4xl space-y-8">
          <TileGrid tiles={tiles} />
          {/* Running the platform, kept apart from selling on it. */}
          {isSuper && platform.length > 0 && (
            <div>
              <p className="mb-3 text-[11px] font-semibold tracking-wider text-slate-400 uppercase dark:text-neutral-500">
                Platform
              </p>
              <TileGrid tiles={platform} />
            </div>
          )}
        </div>
      )}
    </>
  );
}

