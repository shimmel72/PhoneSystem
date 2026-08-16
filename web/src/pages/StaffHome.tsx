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
};

export function StaffHome() {
  const { user, canPrice } = useAuth();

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

  const open = quotes.filter((q) => ['draft', 'sent'].includes(q.status)).length;
  const owing = tenants.filter((t) => (t.balance_due_cents ?? 0) > 0).length;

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
        <div className="mx-auto grid max-w-4xl gap-4 sm:grid-cols-2">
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
                    <span className="tnum text-2xl font-semibold text-slate-900 dark:text-neutral-50">
                      {t.stat}
                    </span>
                    <span className="text-xs text-slate-500 dark:text-neutral-400">{t.statLabel}</span>
                  </p>
                )}
              </Card>
            </Link>
          ))}
        </div>
      )}
    </>
  );
}
