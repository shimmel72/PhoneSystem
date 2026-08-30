import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { moneyShort, number } from '../lib/format';
import { Card, LoadingBlock, PageHeader } from '../components/ui';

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

type Tile = {
  to: string;
  title: string;
  blurb: string;
  stat?: string;
  statLabel?: string;
  icon: string;
  needs?: 'pricing';
};

const ICONS: Record<string, string> = {
  accounts: 'M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2M9 11a4 4 0 100-8 4 4 0 000 8zM23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75',
  quotes: 'M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8zM14 2v6h6M9 13h6M9 17h4',
  pricing: 'M20.59 13.41l-7.17 7.17a2 2 0 01-2.83 0L2 12V2h10l8.59 8.59a2 2 0 010 2.82zM7 7h.01',
  reports: 'M3 3v18h18M7 15l4-4 3 3 5-6',
  resellers: 'M3 21h18M5 21V5a2 2 0 012-2h10a2 2 0 012 2v16M9 7h2M13 7h2M9 11h2M13 11h2M9 15h2M13 15h2',
  trunks: 'M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71',
  rates: 'M20.59 13.41l-7.17 7.17a2 2 0 01-2.83 0L2 12V2h10l8.59 8.59a2 2 0 010 2.82zM7 7h.01',
  tax: 'M19 5L5 19M6.5 9a2.5 2.5 0 100-5 2.5 2.5 0 000 5zM17.5 20a2.5 2.5 0 100-5 2.5 2.5 0 000 5z',
  security: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM12 8v4M12 16h.01',
  provisioning: 'M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3',
};

export function StaffHome() {
  const { user, canPrice, isSuper } = useAuth();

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
  const trunksQ = useQuery({ queryKey: ['trunks'], queryFn: () => api<any[]>('/platform/trunks') });
  const ratesQ = useQuery({
    queryKey: ['rate-decks'],
    queryFn: () => api<{ data: any }>('/platform/rate-decks', { envelope: true }),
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
      statLabel: resellers.length === 1 ? 'reseller' : 'resellers',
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
      statLabel: trunks.some((t: any) => t.registered === null)
        ? 'switch not answering'
        : trunks.length === 1
          ? 'trunk registered'
          : 'trunks registered',
      icon: 'trunks',
    },
    {
      to: '/rates',
      title: 'Wholesale rates',
      blurb: 'What it costs you to carry a call',
      stat: settled(ratesQ, number(ratePrefixes)),
      statLabel: ratePrefixes === 1 ? 'prefix' : 'prefixes',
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
      statLabel: platformPlans.length === 1 ? 'plan published' : 'plans published',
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
          user?.reseller?.name
            ? `${user.reseller.name} — your customers and your business`
            : 'The platform, your customers and your business'
        }
      />

      {isLoading ? (
        <LoadingBlock />
      ) : (
        <div className="mx-auto max-w-4xl space-y-8">
          <Grid tiles={tiles} />
          {/* Running the platform, kept apart from selling on it. */}
          {isSuper && platform.length > 0 && (
            <div>
              <p className="mb-3 text-[11px] font-semibold tracking-wider text-slate-400 uppercase dark:text-neutral-500">
                Platform
              </p>
              <Grid tiles={platform} />
            </div>
          )}
        </div>
      )}
    </>
  );
}

/** One row of tiles. Extracted so the two groups cannot drift apart. */
function Grid({ tiles }: { tiles: Tile[] }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {tiles.map((t) => (
        <Link key={t.to} to={t.to} className="group">
          <Card className="h-full p-6 transition group-hover:border-indigo-300 group-hover:shadow-sm dark:group-hover:border-indigo-800">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.6}
              strokeLinecap="round"
              strokeLinejoin="round"
              className="mb-3 h-7 w-7 text-indigo-600 dark:text-indigo-400"
            >
              <path d={ICONS[t.icon]} />
            </svg>
            <p className="text-base font-semibold text-slate-900 dark:text-neutral-100">{t.title}</p>
            <p className="mt-0.5 text-sm text-slate-500 dark:text-neutral-400">{t.blurb}</p>
            {t.stat !== undefined && (
              <p className="mt-4 flex items-baseline gap-1.5">
                <span className="tnum text-2xl font-semibold text-slate-900 dark:text-neutral-50">{t.stat}</span>
                <span className="text-xs text-slate-500 dark:text-neutral-400">{t.statLabel}</span>
              </p>
            )}
          </Card>
        </Link>
      ))}
    </div>
  );
}
