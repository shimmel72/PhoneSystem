import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, download } from '../lib/api';
import { dateTime } from '../lib/format';
import { Badge, Button, ErrorNote, LoadingBlock, PageHeader, useToast } from '../components/ui';
import { Markdown } from '../lib/markdown';

/**
 * The agreements, for the platform operator.
 *
 * The four documents in docs/legal, read from the server's own checkout so
 * what is shown is what is deployed: the master service agreement, the
 * customer service agreement, and the two reseller agreements. Each is
 * shown on screen, prints as a document, and downloads as the Markdown
 * file a lawyer edits. Nobody but the operator sees this page: the API
 * refuses everyone else, and the route is not mounted for them.
 */

type Agreement = {
  slug: string;
  title: string;
  audience: string;
  summary: string;
  available: boolean;
  updated_at: string | null;
  bytes: number;
};

export function Agreements() {
  const toast = useToast();
  const [slug, setSlug] = useState<string | null>(null);

  const list = useQuery({
    queryKey: ['agreements'],
    queryFn: () => api<Agreement[]>('/platform/agreements'),
  });
  const doc = useQuery({
    queryKey: ['agreement', slug],
    queryFn: () => api<Agreement & { markdown: string }>(`/platform/agreements/${slug}`),
    enabled: slug !== null,
  });

  useEffect(() => {
    if (slug === null && list.data?.length) setSlug(list.data[0].slug);
  }, [list.data, slug]);

  const save = async () => {
    if (!slug) return;
    try {
      await download(`/platform/agreements/${slug}.md`, `${slug}.md`);
    } catch (err: any) {
      toast(err?.message ?? 'Could not download the agreement', 'critical');
    }
  };

  return (
    <div className="space-y-4">
      <div className="print:hidden">
        <PageHeader
          title="Agreements"
          subtitle="The contracts this platform is sold on: read here, print, or download the file a lawyer edits"
        />
      </div>

      <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800 print:hidden dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
        These are drafts written to match how the platform works. They are not legal advice and no lawyer has
        reviewed them. Have a telecommunications attorney review each before anyone signs it, and fill in every
        bracketed item. They live in the repository under docs/legal; an edit pulled by the update script is what
        is shown here.
      </div>

      <ErrorNote error={list.error || doc.error} />

      <div className="grid gap-4 lg:grid-cols-[18rem_1fr]">
        <aside className="space-y-2 print:hidden">
          {list.isLoading && <LoadingBlock />}
          {(list.data ?? []).map((a) => (
            <button
              key={a.slug}
              type="button"
              onClick={() => setSlug(a.slug)}
              className={
                'block w-full rounded-lg border px-3 py-2.5 text-left ' +
                (a.slug === slug
                  ? 'border-brand-300 bg-brand-50 dark:border-brand-700 dark:bg-brand-950/40'
                  : 'border-slate-200 hover:bg-slate-50 dark:border-neutral-800 dark:hover:bg-neutral-900')
              }
            >
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium">{a.title}</span>
                <Badge tone={a.audience === 'Reseller' ? 'info' : 'neutral'} className="ml-auto">{a.audience}</Badge>
              </div>
              <div className="mt-1 text-xs leading-relaxed text-slate-500">{a.summary}</div>
              <div className="mt-1 text-[11px] text-slate-400">
                {a.available ? `Updated ${dateTime(a.updated_at)}` : 'Missing from this server’s checkout'}
              </div>
            </button>
          ))}
        </aside>

        <section className="min-w-0 rounded-lg border border-slate-200 bg-white p-6 print:border-0 print:p-0 dark:border-neutral-800 dark:bg-neutral-950">
          {slug === null || doc.isLoading ? (
            <LoadingBlock />
          ) : doc.data ? (
            <>
              <div className="mb-4 flex flex-wrap items-center gap-2 print:hidden">
                <span className="text-xs text-slate-500">
                  {doc.data.title} · updated {dateTime(doc.data.updated_at)}
                </span>
                <div className="ml-auto flex gap-2">
                  <Button onClick={() => window.print()}>Print</Button>
                  <Button variant="primary" onClick={save}>Download .md</Button>
                </div>
              </div>
              <Markdown source={doc.data.markdown} />
            </>
          ) : null}
        </section>
      </div>
    </div>
  );
}
