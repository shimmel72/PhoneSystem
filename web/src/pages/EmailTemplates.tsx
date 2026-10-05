import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { Badge, Button, ErrorNote, LoadingBlock, PageHeader, Select } from '../components/ui';

/**
 * Every email the portal sends, rendered with sample data.
 *
 * For checking the look of them before a customer does. The templates are
 * composed from plain data on the server, so this page can show each one
 * exactly as it will arrive -- in the platform's own brand, or in a
 * reseller's, which is the question the code cannot answer for you.
 * Nothing on this page sends anything. The operator's alone: the set
 * includes the alerts the platform sends about resellers.
 */

type Sample = {
  slug: string;
  title: string;
  audience: string;
  when: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  attachments: string[];
};

type Reseller = { id: number; name: string; brand_name: string };

export function EmailTemplates() {
  const [slug, setSlug] = useState<string | null>(null);
  const [resellerId, setResellerId] = useState<string>('');
  const [view, setView] = useState<'html' | 'text'>('html');

  const resellers = useQuery({
    queryKey: ['resellers'],
    queryFn: () => api<Reseller[]>('/resellers'),
  });
  const samples = useQuery({
    queryKey: ['email-templates', resellerId],
    queryFn: () =>
      api<{ templates: Sample[]; reseller: { id: number; name: string; wholesale: boolean } | null }>(
        `/platform/email-templates${resellerId ? `?reseller=${resellerId}` : ''}`,
      ),
  });

  useEffect(() => {
    if (slug === null && samples.data?.templates.length) setSlug(samples.data.templates[0].slug);
  }, [samples.data, slug]);

  const current = samples.data?.templates.find((t) => t.slug === slug) ?? null;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Email templates"
        subtitle="Every message the portal sends, rendered with sample data, in the brand it goes out in"
        actions={
          <label className="flex items-center gap-2 text-sm text-slate-600 dark:text-neutral-300">
            Show as
            <Select value={resellerId} onChange={(e) => setResellerId(e.target.value)}>
              <option value="">Skyway (the platform)</option>
              {(resellers.data ?? []).map((r) => (
                <option key={r.id} value={String(r.id)}>
                  {r.brand_name || r.name}
                </option>
              ))}
            </Select>
          </label>
        }
      />

      <ErrorNote error={samples.error || resellers.error} />

      {samples.data?.reseller && !samples.data.reseller.wholesale && (
        <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-300">
          {samples.data.reseller.name} is on revenue share, so the platform is its customers&rsquo; provider and
          their email carries the Skyway template. Only a wholesale reseller&rsquo;s customers see the
          reseller&rsquo;s own brand.
        </p>
      )}

      <div className="grid gap-4 lg:grid-cols-[18rem_1fr]">
        <aside className="space-y-2">
          {samples.isLoading && <LoadingBlock />}
          {(samples.data?.templates ?? []).map((t) => (
            <button
              key={t.slug}
              type="button"
              onClick={() => setSlug(t.slug)}
              className={
                'block w-full rounded-lg border px-3 py-2.5 text-left ' +
                (t.slug === slug
                  ? 'border-brand-300 bg-brand-50 dark:border-brand-700 dark:bg-brand-950/40'
                  : 'border-slate-200 hover:bg-slate-50 dark:border-neutral-800 dark:hover:bg-neutral-900')
              }
            >
              <div className="text-sm font-medium">{t.title}</div>
              <div className="mt-1 text-xs leading-relaxed text-slate-500">{t.when}</div>
            </button>
          ))}
        </aside>

        <section className="min-w-0 rounded-lg border border-slate-200 bg-white dark:border-neutral-800 dark:bg-neutral-950">
          {current === null || samples.isLoading ? (
            <div className="p-6">
              <LoadingBlock />
            </div>
          ) : (
            <>
              <div className="space-y-1 border-b border-slate-200 px-5 py-4 text-sm dark:border-neutral-800">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{current.subject}</span>
                  <div className="ml-auto flex gap-1">
                    <Button size="sm" variant={view === 'html' ? 'primary' : 'secondary'} onClick={() => setView('html')}>
                      As received
                    </Button>
                    <Button size="sm" variant={view === 'text' ? 'primary' : 'secondary'} onClick={() => setView('text')}>
                      Plain text
                    </Button>
                  </div>
                </div>
                <div className="text-xs text-slate-500">
                  <span className="font-medium text-slate-600 dark:text-neutral-300">To:</span> {current.audience}
                  {current.to ? <span className="text-slate-400"> ({current.to})</span> : null}
                </div>
                {current.attachments.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1 text-xs text-slate-500">
                    <span className="font-medium text-slate-600 dark:text-neutral-300">Attached:</span>
                    {current.attachments.map((a) => (
                      <Badge key={a} tone="neutral">{a}</Badge>
                    ))}
                  </div>
                )}
              </div>
              {view === 'html' ? (
                // sandbox with no permissions: the sample is the server's own
                // HTML, but a frame that can run nothing is the right default
                // for anything shown as a document.
                <iframe
                  title={current.title}
                  srcDoc={current.html}
                  sandbox=""
                  className="h-[46rem] w-full rounded-b-lg bg-[#f7f7f6]"
                />
              ) : (
                <pre className="overflow-x-auto whitespace-pre-wrap p-5 font-mono text-[13px] leading-relaxed text-slate-800 dark:text-neutral-200">
                  {current.text}
                </pre>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
