import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, download } from '../lib/api';
import { dateTime } from '../lib/format';
import { Badge, Button, ErrorNote, LoadingBlock, Modal, PageHeader, useToast } from '../components/ui';
import { Markdown } from '../lib/markdown';
import { post, useAction } from '../lib/hooks';
import type { LegalDocument } from '../components/Acknowledgement';

/**
 * The agreements, for the platform operator.
 *
 * The documents in docs/legal, read from the server's own checkout so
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

/** The 911 notice is not one of the agreements on disk; it has its own entry. */
const NOTICE_SLUG = '911-notice';

type TermsState = {
  published: { version: string; content_hash: string; published_at: string; published_by: string } | null;
  draft: {
    title: string;
    content_hash: string;
    placeholders: string[];
    /** Older servers do not send it. */
    still_draft?: boolean;
    updated_at: string;
    same_as_published: boolean;
  } | null;
};

/**
 * Publishing the Customer Service Agreement, which is what makes customers
 * be asked to accept it.
 *
 * Until a version is published nobody is asked to accept any terms at all:
 * the file is a draft with blanks in it, and no customer may be shown that.
 * The server refuses to publish while a [bracketed placeholder] or the
 * opening "Draft" note is left, and
 * records who published, when, and the hash of the exact text.
 */
function PublishTerms() {
  const [confirming, setConfirming] = useState(false);
  const terms = useQuery({ queryKey: ['legal-terms'], queryFn: () => api<TermsState>('/legal/terms') });
  const publish = useAction({
    request: () => post('/legal/terms/publish', { content_hash: terms.data?.draft?.content_hash }),
    invalidate: [['legal-terms'], ['legal-accounts']],
    success: (d: any) => `Published version ${d?.version}. Account administrators are asked to accept it at their next sign-in.`,
    onDone: () => setConfirming(false),
  });

  if (terms.isLoading) return <LoadingBlock />;
  if (!terms.data) return <ErrorNote error={terms.error} />;
  const { published, draft } = terms.data;
  const blanks = draft?.placeholders ?? [];

  return (
    <div className="mb-5 space-y-2 rounded-lg border border-slate-200 px-4 py-3 text-sm print:hidden dark:border-neutral-800">
      <p className="font-medium text-slate-900 dark:text-neutral-100">Asking customers to accept these terms</p>
      {published ? (
        <p className="text-slate-600 dark:text-neutral-300">
          Version <span className="tnum font-medium">{published.version}</span> was published by {published.published_by || 'the operator'} on{' '}
          {dateTime(published.published_at)}. Every account administrator is asked to accept it for their account, and
          customers accepting a quote are shown it.
        </p>
      ) : (
        <p className="text-slate-600 dark:text-neutral-300">
          <span className="font-medium">Not published.</span> Nobody is asked to accept any terms until a version is
          published here. The 911 notice is asked about regardless.
        </p>
      )}
      {draft && draft.same_as_published && (
        <p className="text-xs text-slate-500 dark:text-neutral-400">The text on the server is the published version.</p>
      )}
      {draft && !draft.same_as_published && (
        blanks.length ? (
          <p className="text-xs text-amber-800 dark:text-amber-300">
            The text on the server still has {blanks.length} bracketed placeholder{blanks.length === 1 ? '' : 's'} (
            {blanks.slice(0, 4).join(', ')}
            {blanks.length > 4 ? ', …' : ''}), so it cannot be published. Have a telecommunications lawyer finish and
            approve it, commit the finished text to docs/legal/customer-service-agreement.md on the main branch of
            the repository (not on this server), run update.sh, and publish it then.
          </p>
        ) : draft.still_draft ? (
          <p className="text-xs text-amber-800 dark:text-amber-300">
            The text on the server still opens with its “Draft … not reviewed by a lawyer” note, so it cannot be
            published. Once a lawyer has approved it, take that note out of
            docs/legal/customer-service-agreement.md on the main branch of the repository (not on this server), run
            update.sh, and publish it then.
          </p>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <Button needs="POST /api/legal/terms/publish" variant="primary" onClick={() => setConfirming(true)}>
              Publish this version
            </Button>
            <span className="text-xs text-slate-500 dark:text-neutral-400">
              {published ? 'The text on the server differs from the published version.' : 'Only once a lawyer has approved it.'}
            </span>
          </div>
        )
      )}
      <ErrorNote error={publish.error} />
      {confirming && draft && (
        <Modal
          open
          onClose={() => setConfirming(false)}
          title="Publish the Customer Service Agreement?"
          description="Customers will be asked to accept exactly this text"
          footer={
            <>
              <Button onClick={() => setConfirming(false)}>Cancel</Button>
              <Button variant="primary" disabled={publish.isPending} onClick={() => publish.mutate(undefined)}>
                {publish.isPending ? 'Publishing…' : 'Publish'}
              </Button>
            </>
          }
        >
          <p className="text-sm text-slate-600 dark:text-neutral-300">
            Every account administrator will be asked to accept this text at their next sign-in, before they can use the
            portal, and quotes will show it. A published version cannot be withdrawn; a corrected one can be published
            over it, and everyone is asked again. Your name, the time and a fingerprint of the exact text
            ({draft.content_hash.slice(0, 12)}…) are recorded.
          </p>
        </Modal>
      )}
    </div>
  );
}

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
    enabled: slug !== null && slug !== NOTICE_SLUG,
  });
  const notice = useQuery({
    queryKey: ['legal-notice'],
    queryFn: () => api<LegalDocument>('/legal/notice'),
    enabled: slug === NOTICE_SLUG,
  });

  useEffect(() => {
    if (slug === null && list.data?.length) setSlug(list.data[0].slug);
  }, [list.data, slug]);

  const save = async () => {
    if (!slug || slug === NOTICE_SLUG) return;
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
          {/* Not an agreement: the notice every customer is shown and asked
              to acknowledge, in the portal and on every quote. */}
          {list.data && (
            <button
              type="button"
              onClick={() => setSlug(NOTICE_SLUG)}
              className={
                'block w-full rounded-lg border px-3 py-2.5 text-left ' +
                (slug === NOTICE_SLUG
                  ? 'border-brand-300 bg-brand-50 dark:border-brand-700 dark:bg-brand-950/40'
                  : 'border-slate-200 hover:bg-slate-50 dark:border-neutral-800 dark:hover:bg-neutral-900')
              }
            >
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium">911 limitations notice</span>
                <Badge tone="critical" className="ml-auto">Every customer</Badge>
              </div>
              <div className="mt-1 text-xs leading-relaxed text-slate-500">
                How 911 on this service differs from a landline. Every person on a customer account acknowledges it at
                sign-in, and every quote shows it. Required by the FCC; not a draft.
              </div>
            </button>
          )}
        </aside>

        <section className="min-w-0 rounded-lg border border-slate-200 bg-white p-6 print:border-0 print:p-0 dark:border-neutral-800 dark:bg-neutral-950">
          {slug === NOTICE_SLUG ? (
            notice.isLoading ? (
              <LoadingBlock />
            ) : notice.data ? (
              <>
                <div className="mb-4 rounded-lg border border-slate-200 px-4 py-3 text-xs leading-relaxed text-slate-600 print:hidden dark:border-neutral-800 dark:text-neutral-300">
                  Version <span className="tnum font-medium">{notice.data.version}</span>, dated {notice.data.dated}. It lives
                  in the repository as docs/legal/911-notice.md. Changing the version line there asks every customer to
                  acknowledge it again after the next update; the acknowledgements are on Customer accounts, with a CSV.
                </div>
                <Markdown source={notice.data.markdown} />
              </>
            ) : (
              <ErrorNote error={notice.error} />
            )
          ) : slug === null || doc.isLoading ? (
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
              {slug === 'customer-service-agreement' && <PublishTerms />}
              <Markdown source={doc.data.markdown} />
            </>
          ) : null}
        </section>
      </div>
    </div>
  );
}
