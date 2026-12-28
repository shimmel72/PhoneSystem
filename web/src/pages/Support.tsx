import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { may } from '../lib/may';
import { patch, post, useAction } from '../lib/hooks';
import { dateTime } from '../lib/format';
import { Markdown } from '../lib/markdown';
import { CallTraceCard } from '../components/call-trace';
import { Badge, Button, Card, CardHeader, EmptyState, ErrorNote, Field, Input, Modal, PageHeader, Select } from '../components/ui';
import { NumbersInText } from '../components/PhoneNumber';

/**
 * Getting help, and giving it.
 *
 * A customer writes in from here, with the page they came from attached,
 * and reads the help articles. Staff see the queue for the accounts they
 * look after, answer (the answer is emailed to whoever asked) and close.
 */

type Request = {
  id: number;
  subject: string;
  status: string;
  page: string;
  tenant_name: string;
  user_name: string;
  user_email: string;
  created_at: string;
  updated_at: string;
  messages?: { id: number; author: string; author_name: string; author_email: string; body: string; created_at: string }[];
};

const tone = (status: string) => (status === 'open' ? 'warning' : status === 'answered' ? 'info' : 'neutral');

export function Support() {
  const { isCustomer, isPlatform } = useAuth();
  const [search, setSearch] = useSearchParams();
  const from = search.get('from') ?? '';
  const [status, setStatus] = useState('');
  const [openId, setOpenId] = useState<number | null>(Number(search.get('request')) || null);
  const [article, setArticle] = useState<string | null>(null);

  const requests = useQuery({
    queryKey: ['support-requests', status],
    queryFn: () => api<Request[]>(`/support/requests${qs({ status })}`),
  });
  const articles = useQuery({
    queryKey: ['help-articles'],
    queryFn: () => api<{ slug: string; title: string; summary: string }[]>('/support/articles'),
  });

  return (
    <div className="space-y-4">
      <PageHeader
        title={isCustomer ? 'Get help' : 'Support queue'}
        subtitle={
          isCustomer
            ? 'Ask your provider for help, and read how things work'
            : 'Requests from the accounts you look after. Replies are emailed to whoever asked.'
        }
      />

      {isCustomer && <NewRequest from={from} onSent={(id) => { setOpenId(id); setSearch({}); }} />}

      <Card>
        <CardHeader
          title={isCustomer ? 'Your requests' : 'Requests'}
          action={
            <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status" className="w-36 shrink-0 py-1.5 text-xs">
              <option value="">All</option>
              <option value="open">Open</option>
              <option value="answered">Answered</option>
              <option value="closed">Closed</option>
            </Select>
          }
        />
        <ErrorNote error={requests.error} />
        {requests.data && requests.data.length === 0 ? (
          <EmptyState title="No requests" />
        ) : (
          <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
            {(requests.data ?? []).map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  onClick={() => setOpenId(r.id)}
                  className="flex w-full items-center gap-3 px-5 py-3 text-left hover:bg-slate-50 dark:hover:bg-neutral-800/60"
                >
                  <Badge tone={tone(r.status)}>{r.status}</Badge>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">
                      #{r.id} {r.subject}
                    </p>
                    <p className="truncate text-xs text-slate-500 dark:text-neutral-400">
                      {isCustomer ? '' : `${r.tenant_name} · ${r.user_name || r.user_email} · `}updated {dateTime(r.updated_at)}
                    </p>
                  </div>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {isPlatform && may('GET /api/platform/call-traces') && <CallTraceCard />}

      <Card>
        <CardHeader title="Help articles" />
        <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
          {(articles.data ?? []).map((a) => (
            <li key={a.slug}>
              <button
                type="button"
                onClick={() => setArticle(a.slug)}
                className="block w-full px-5 py-3 text-left hover:bg-slate-50 dark:hover:bg-neutral-800/60"
              >
                <p className="text-sm font-medium">{a.title}</p>
                <p className="text-xs text-slate-500 dark:text-neutral-400">{a.summary}</p>
              </button>
            </li>
          ))}
        </ul>
      </Card>

      {openId && <Thread id={openId} onClose={() => setOpenId(null)} />}
      {article && <Article slug={article} onClose={() => setArticle(null)} />}
    </div>
  );
}

function NewRequest({ from, onSent }: { from: string; onSent: (id: number) => void }) {
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const send = useAction({
    request: () => post('/support/requests', { subject, body, page: from }),
    invalidate: [['support-requests']],
    success: 'Sent. The reply will arrive by email and here.',
    onDone: (d: any) => {
      setSubject('');
      setBody('');
      onSent(d.id);
    },
  });
  return (
    <Card>
      <CardHeader
        title="Ask for help"
        subtitle={from ? `The page you came from (${from}) and your account are sent with it.` : 'Your account is sent with it.'}
      />
      <div className="space-y-3 p-5">
        <ErrorNote error={send.error} />
        <Field label="What is it about?">
          <Input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="The front desk phone does not ring" />
        </Field>
        <Field label="What happened?">
          <textarea
            className="h-28 w-full rounded-lg border border-slate-300 bg-white p-2 text-sm dark:border-neutral-700 dark:bg-neutral-900"
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
        </Field>
        <Button variant="primary" disabled={send.isPending || !subject || !body} onClick={() => send.mutate(undefined)}>
          {send.isPending ? 'Sending…' : 'Send'}
        </Button>
      </div>
    </Card>
  );
}

function Thread({ id, onClose }: { id: number; onClose: () => void }) {
  const { isCustomer } = useAuth();
  const { data, error } = useQuery({
    queryKey: ['support-request', id],
    queryFn: () => api<Request>(`/support/requests/${id}`),
  });
  const [reply, setReply] = useState('');
  const send = useAction({
    request: () => post(`/support/requests/${id}/messages`, { body: reply }),
    invalidate: [['support-request', id], ['support-requests']],
    success: isCustomer ? 'Added' : 'Reply sent',
    onDone: () => setReply(''),
  });
  const setStatus = useAction({
    request: (status: string) => patch(`/support/requests/${id}`, { status }),
    invalidate: [['support-request', id], ['support-requests']],
    success: 'Updated',
  });
  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={data ? `#${data.id} ${data.subject}` : 'Support request'}
      description={data ? `${data.tenant_name}${data.page ? ` · from ${data.page}` : ''}` : undefined}
      footer={
        <>
          {!isCustomer && data && data.status !== 'closed' && (
            <Button needs="PATCH /api/support/requests/:id" onClick={() => setStatus.mutate('closed')}>Close request</Button>
          )}
          {!isCustomer && data && data.status === 'closed' && (
            <Button needs="PATCH /api/support/requests/:id" onClick={() => setStatus.mutate('open')}>Reopen</Button>
          )}
          <Button onClick={onClose}>Done</Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={error || send.error || setStatus.error} />
        {(data?.messages ?? []).map((m) => (
          <div
            key={m.id}
            className={
              'rounded-lg border px-4 py-3 text-sm ' +
              (m.author === 'staff'
                ? 'border-brand-200 bg-brand-50 dark:border-brand-900 dark:bg-brand-950/40'
                : 'border-slate-200 dark:border-neutral-800')
            }
          >
            <p className="mb-1 text-xs text-slate-500 dark:text-neutral-400">
              {m.author_name || m.author_email} · {m.author === 'staff' ? 'support' : 'customer'} · {dateTime(m.created_at)}
            </p>
            <p className="whitespace-pre-wrap"><NumbersInText text={m.body} /></p>
          </div>
        ))}
        <Field label={isCustomer ? 'Add to it' : 'Reply (emailed to the customer)'}>
          <textarea
            className="h-24 w-full rounded-lg border border-slate-300 bg-white p-2 text-sm dark:border-neutral-700 dark:bg-neutral-900"
            value={reply}
            onChange={(e) => setReply(e.target.value)}
          />
        </Field>
        <Button variant="primary" disabled={!reply.trim() || send.isPending} onClick={() => send.mutate(undefined)}>
          {isCustomer ? 'Add' : 'Send reply'}
        </Button>
      </div>
    </Modal>
  );
}

function Article({ slug, onClose }: { slug: string; onClose: () => void }) {
  const { data, error } = useQuery({
    queryKey: ['help-article', slug],
    queryFn: () => api<{ markdown: string }>(`/support/articles/${slug}`),
  });
  return (
    <Modal open wide onClose={onClose} title="Help" footer={<Button onClick={onClose}>Close</Button>}>
      <ErrorNote error={error} />
      {data && <Markdown source={data.markdown} />}
    </Modal>
  );
}
