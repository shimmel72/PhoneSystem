import { useState } from 'react';
import { Outlet } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, phoneBusy } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Markdown } from '../lib/markdown';
import { SoftphoneDock } from './softphone';
import { Button, ErrorNote, Field, Input, LoadingBlock } from './ui';

/**
 * The 911 notice, and the service terms once they are published, read and
 * accepted before the portal is used.
 *
 * The law requires a provider of a phone service like this one to tell every
 * subscriber how 911 on it differs from a landline and to keep a record that
 * they acknowledged it. The server records; this is where people are asked.
 *
 * Only here. Nothing on the server refuses anything for want of an
 * acceptance -- the mobile app cannot show a new screen, and an API client or
 * a script has nobody to show one to -- so this is a page in the web portal
 * and nowhere else. Staff and resellers never see it: somebody working in a
 * customer's phone system is not that customer and cannot accept for it, and
 * the server answers an empty list for them.
 */

export type LegalDocument = {
  document: '911-notice' | 'terms';
  title: string;
  version: string;
  dated: string;
  content_hash: string;
  markdown: string;
  published_at: string | null;
};

/** What is sent back: which version of which text was on the screen. */
export const acknowledgementOf = (d: LegalDocument) => ({
  document: d.document,
  version: d.version,
  content_hash: d.content_hash,
});

/** The words beside a document's checkbox. */
export function checkboxText(d: LegalDocument, account: string) {
  return d.document === '911-notice'
    ? 'I understand that 911 on this service needs power and a working internet connection, sends the address registered for the phone rather than where it is, and may not work during an outage or while the account is suspended.'
    : `I accept these terms for ${account || 'the account'}, and I am authorised to accept them for it.`;
}

/** One document, readable in place: scrolls inside its own box, prints whole. */
export function LegalDocumentView({ doc }: { doc: LegalDocument }) {
  return (
    <div className="rounded-lg border border-slate-200 dark:border-neutral-800">
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-slate-200 px-4 py-2 dark:border-neutral-800">
        <span className="text-xs font-medium text-slate-600 dark:text-neutral-300">
          {doc.document === '911-notice' ? '911 notice' : 'Service terms'}
        </span>
        <span className="text-[11px] text-slate-400 dark:text-neutral-500">
          Version {doc.version}
          {doc.dated ? ` · ${doc.dated}` : ''}
        </span>
      </div>
      {/* Scrolled with the arrow keys as well, which takes the focus. */}
      <div tabIndex={0} role="region" aria-label={doc.title} className="max-h-[45vh] overflow-y-auto px-4 py-3 print:max-h-none">
        <Markdown source={doc.markdown} />
      </div>
    </div>
  );
}

/** A checkbox with its sentence, the way the sign-in page draws one. */
export function AcceptBox({
  checked, onChange, children,
}: { checked: boolean; onChange: (v: boolean) => void; children: React.ReactNode }) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 text-sm text-slate-700 [@media(pointer:coarse)]:py-1 dark:text-neutral-200">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 text-brand-600 dark:border-neutral-700"
      />
      <span>{children}</span>
    </label>
  );
}

/**
 * Wraps the portal. Renders it as normal unless this person has something to
 * read, in which case the page is the documents and nothing else.
 *
 * If the question cannot be asked -- the server is restarting, an older
 * server without the route -- the portal is shown. The server would not
 * refuse anything either way, and a portal that locked people out because
 * it could not reach its own server would be locking them out of their
 * phone system over a page that only asks.
 *
 * The browser phone goes on running behind it, so both of its own pages show the
 * call: one that is up can be ended there, and one that rings answered.
 *
 * Plain users are phone accounts and cannot sign in here, so in practice
 * this is an account administrator. The role check still names both, so a
 * plain user who could one day sign in is asked rather than let through.
 */
export function AcknowledgementGate() {
  const { user } = useAuth();
  const customer =
    !!user && !user.is_staff && (user.role === 'customer_admin' || user.role === 'customer_user');

  const pending = useQuery({
    queryKey: ['legal-pending', user?.id],
    queryFn: () => api<{ documents: LegalDocument[] }>('/legal/pending'),
    enabled: customer,
    retry: 1,
  });

  if (!customer) return <Outlet />;
  if (pending.isPending) {
    return (
      <>
        <div className="flex min-h-screen items-center justify-center">
          <LoadingBlock label="Loading" />
        </div>
        <SoftphoneDock />
      </>
    );
  }
  const documents = pending.data?.documents ?? [];
  // Not while the browser phone is on a 911 call, or may be rung back after one:
  // it runs in the page that these would take the place of.
  if (pending.isError || !documents.length || phoneBusy('911') || phoneBusy('callback')) return <Outlet />;
  return <><AcknowledgementStep documents={documents} /><SoftphoneDock /></>;
}

function AcknowledgementStep({ documents }: { documents: LegalDocument[] }) {
  const { user, logout } = useAuth();
  const qc = useQueryClient();
  const [ticked, setTicked] = useState<Record<string, boolean>>({});
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const account = user?.tenant?.name ?? '';
  const isAdmin = user?.role === 'customer_admin';
  const everyBox = documents.every((d) => ticked[d.document]);
  const askingTerms = documents.some((d) => d.document === 'terms');

  const accept = async () => {
    setError(null);
    setBusy(true);
    try {
      await api('/legal/accept', {
        method: 'POST',
        body: { name, acknowledged: documents.map(acknowledgementOf) },
      });
      await qc.invalidateQueries({ queryKey: ['legal-pending'] });
    } catch (err) {
      setError(err);
      // A newer version arrived while this one was being read: show it.
      if (err instanceof ApiError && err.status === 409) {
        setTicked({});
        await qc.invalidateQueries({ queryKey: ['legal-pending'] });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 px-4 py-8 dark:bg-neutral-950">
      <div className="mx-auto max-w-3xl space-y-5">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-neutral-50">
            {askingTerms ? 'Before you go on: 911 and the service terms' : 'Before you go on: how 911 works on this service'}
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-neutral-300">
            {isAdmin
              ? `Please read ${documents.length === 1 ? 'this' : 'these'} and accept for ${account || 'your account'}. ` +
                'Your name, the time and the version you read are recorded. Please also tell the people who use your phones.'
              : 'Please read this once. Your name, the time and the version you read are recorded.'}
          </p>
        </div>

        {documents.map((d) => (
          <section
            key={d.document}
            className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 sm:p-5 dark:border-neutral-800 dark:bg-neutral-900"
          >
            <h2 className="text-base font-semibold text-slate-900 dark:text-neutral-100">{d.title}</h2>
            <LegalDocumentView doc={d} />
            <AcceptBox
              checked={!!ticked[d.document]}
              onChange={(v) => setTicked((t) => ({ ...t, [d.document]: v }))}
            >
              {checkboxText(d, account)}
            </AcceptBox>
          </section>
        ))}

        <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 sm:p-5 dark:border-neutral-800 dark:bg-neutral-900">
          <Field label="Your full name" hint="Typing your name is how you sign this.">
            <Input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
          </Field>
          <ErrorNote error={error} />
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="primary" disabled={busy || !everyBox || !name.trim()} onClick={accept}>
              {busy ? 'Saving…' : 'Accept and continue'}
            </Button>
            <Button variant="ghost" onClick={() => logout()}>
              Sign out
            </Button>
            {!everyBox && (
              <span className="text-xs text-slate-500 dark:text-neutral-400">
                Tick {documents.length === 1 ? 'the box' : 'each box'} to continue.
              </span>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
