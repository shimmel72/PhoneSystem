import { useEffect } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { money, number } from '../lib/format';
import { useReseller } from '../lib/reseller';
import { Button, Card, LoadingBlock, PageHeader } from '../components/ui';

/**
 * One reseller, and the way into their business.
 *
 * Customers belong to a reseller, not to the platform: the operator does not
 * have customers, their resellers do. So the platform operator reaches an
 * account by going through whoever sells to it, and "customers" and "pricing"
 * are questions you can only ask once you have said whose. Offering them at
 * the top level asked the operator to think of every account on the platform
 * as one undifferentiated list, which is not how any of it is sold, supported
 * or billed.
 *
 * A reseller admin never sees this page. They are the reseller, so the
 * question is already answered and their customers are on their own grid.
 */
export function ResellerHome() {
  const { id } = useParams();
  const resellerId = Number(id);
  const viewing = useReseller();

  // Asked for by id rather than found in the list: once inside a reseller
  // the list is narrowed to that one, and opening a different reseller's
  // page from a bookmark would otherwise say "not found".
  const { data: reseller, isLoading } = useQuery({
    queryKey: ['reseller', resellerId],
    queryFn: () => api<any>(`/resellers/${resellerId}`),
    enabled: Number.isInteger(resellerId) && resellerId > 0,
  });

  // Opening this page is entering the reseller. From here on, every list in
  // the console is theirs until Leave -- see lib/reseller.tsx.
  useEffect(() => {
    if (reseller?.id) viewing.enter({ id: reseller.id, name: reseller.name });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reseller?.id]);
  const { data: tenants = [] } = useQuery({
    queryKey: ['tenants'],
    queryFn: () => api<any[]>('/tenants'),
  });
  const { data: plans = [] } = useQuery({ queryKey: ['plans'], queryFn: () => api<any[]>('/billing/plans') });
  const { data: quotes = [] } = useQuery({ queryKey: ['quotes'], queryFn: () => api<any[]>('/quotes') });

  const theirs = tenants.filter((t) => t.reseller_id === resellerId);
  const theirPlans = plans.filter((p) => p.reseller_id === resellerId);
  const mrr = theirs.reduce((s, t) => s + (t.mrr_cents ?? 0), 0);
  const theirQuotes = quotes.filter((q) => q.reseller_id === resellerId);
  const openQuotes = theirQuotes.filter((q) => ['draft', 'sent'].includes(q.status)).length;

  if (isLoading) return <LoadingBlock label="Loading reseller" />;
  if (!reseller) return <PageHeader title="Not found" subtitle="No such reseller" />;

  const tiles = [
    {
      to: `/customers?reseller=${resellerId}`,
      title: 'Customer accounts',
      blurb: 'Who they sell to, and the way into a phone system',
      stat: number(theirs.length),
      statLabel: theirs.length === 1 ? 'account' : 'accounts',
      icon: 'M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2M9 11a4 4 0 100-8 4 4 0 000 8zM23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75',
    },
    {
      to: `/plans?reseller=${resellerId}`,
      title: 'Pricing',
      blurb: 'The plans they sell and what they cost',
      stat: theirPlans.length ? number(theirPlans.length) : '—',
      statLabel: theirPlans.length
        ? theirPlans.length === 1
          ? 'own plan'
          : 'own plans'
        : 'sells platform plans only',
      icon: 'M20.59 13.41l-7.17 7.17a2 2 0 01-2.83 0L2 12V2h10l8.59 8.59a2 2 0 010 2.82zM7 7h.01',
    },
    {
      to: `/quotes?reseller=${resellerId}`,
      title: 'Quotes',
      blurb: 'What they have out, and what came back',
      stat: number(openQuotes),
      statLabel: openQuotes === 1 ? 'open quote' : 'open quotes',
      icon: 'M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8zM14 2v6h6M9 13h6M9 17h4',
    },
  ];

  return (
    <>
      <PageHeader
        title={reseller.name}
        subtitle={`${reseller.brand_name || reseller.name} — ${money(mrr)} monthly recurring across ${
          theirs.length
        } ${theirs.length === 1 ? 'account' : 'accounts'}`}
        actions={
          <Link to="/resellers" onClick={() => viewing.leave()}>
            <Button>All resellers</Button>
          </Link>
        }
      />

      <div className="mx-auto grid max-w-4xl gap-4 sm:grid-cols-2">
        {tiles.map((t) => (
          <Link key={t.to} to={t.to} className="group">
            <Card className="h-full p-6 transition group-hover:border-brand-300 group-hover:shadow-sm dark:group-hover:border-brand-800">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.6}
                strokeLinecap="round"
                strokeLinejoin="round"
                className="mb-3 h-7 w-7 text-brand-600 dark:text-brand-400"
              >
                <path d={t.icon} />
              </svg>
              <p className="text-base font-semibold text-slate-900 dark:text-neutral-100">{t.title}</p>
              <p className="mt-0.5 text-sm text-slate-500 dark:text-neutral-400">{t.blurb}</p>
              <p className="mt-4 flex items-baseline gap-1.5">
                <span className="tnum text-2xl font-semibold text-slate-900 dark:text-neutral-50">{t.stat}</span>
                <span className="text-xs text-slate-500 dark:text-neutral-400">{t.statLabel}</span>
              </p>
            </Card>
          </Link>
        ))}
      </div>
    </>
  );
}
