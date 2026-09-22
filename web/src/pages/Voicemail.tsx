import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, apiPage, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenant, useTenantScope } from '../lib/tenant';
import { post, useAction, usePaging } from '../lib/hooks';
import { dateTime, duration, number, phone, relative } from '../lib/format';
import { StatTile } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, Column, DataTable, ErrorNote, Field, Input, LoadingBlock,
  PageHeader, Select, useToast,
} from '../components/ui';
// The player, the greeting recorder and the mailbox settings live in a module
// of their own now, because a ring group's form needs the same three.
import {
  BoxModal, GreetingModal, PlayerModal, type Box, type Message,
} from '../components/voicemail-parts';

/**
 * Voicemail: the messages, and the mailboxes they land in.
 *
 * A message is somebody speaking to one person in confidence — more private
 * than a call recording, which at least announces itself. So a plain user
 * sees their own mailbox and nothing else, and the page says plainly who can
 * reach what.
 */
export function Voicemail() {
  const { user, canEdit, isCustomer } = useAuth();
  const { current } = useTenant();
  const { params, ready } = useTenantScope();
  const [filters, setFilters] = useState({ q: '', boxId: '', unheard: '' });
  const [playing, setPlaying] = useState<Message | null>(null);
  const [editing, setEditing] = useState<Box | null>(null);
  const [greeting, setGreeting] = useState<Box | null>(null);
  const [showAllBoxes, setShowAllBoxes] = useState(false);

  const isPlainUser = user?.role === 'customer_user';
  const query = { ...params, ...filters };

  const paging = usePaging('voicemail', query);
  const key = ['voicemail', query, paging.offset, paging.limit];
  // isPending, not isLoading. `isLoading` is `isPending && isFetching`, so a
  // query held back by `enabled` reports false -- and with `data` defaulted to
  // an empty list, the page then states as fact that there is nothing here.
  // "You have no users" when you have two is worse than a spinner.
  const { data: listed, isPending: isLoading } = useQuery({
    queryKey: key,
    queryFn: () => apiPage<Message>(`/voicemail${qs({ ...query, limit: paging.limit, offset: paging.offset })}`),
    enabled: ready,
  });
  const messages = listed?.data ?? [];
  const { data: summary } = useQuery({
    queryKey: ['voicemail-summary', query],
    queryFn: () => api<any>(`/voicemail/summary${qs(query)}`),
    enabled: ready,
  });
  const { data: boxes = [] } = useQuery({
    queryKey: ['voicemail-boxes', params],
    queryFn: () => api<Box[]>(`/voicemail/boxes${qs(params)}`),
    enabled: ready,
  });

  const withMessages = boxes.filter((b) => b.total > 0);

  const columns: Column<Message>[] = [
    {
      key: 'from',
      header: 'From',
      render: (m) => (
        <div className="flex items-start gap-2">
          {m.unheard && (
            <span
              className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-brand-600 dark:bg-brand-400"
              title="Not listened to yet"
            />
          )}
          <div>
            <p className={m.unheard ? 'font-semibold text-slate-900 dark:text-neutral-50' : 'text-slate-800 dark:text-neutral-200'}>
              {m.caller_id_name || phone(m.caller_id_num) || 'Unknown caller'}
            </p>
            <p className="tnum text-xs text-slate-500 dark:text-neutral-400">
              {m.caller_id_name ? phone(m.caller_id_num) : ''}
            </p>
          </div>
        </div>
      ),
    },
    ...(isPlainUser
      ? []
      : [
          {
            key: 'box',
            header: 'Mailbox',
            render: (m: Message) => (
              <div>
                <p className="tnum text-sm text-slate-800 dark:text-neutral-200">{m.mailbox}</p>
                <p className="text-xs text-slate-500 dark:text-neutral-400">
                  {m.user_name ?? m.box_name ?? <span className="text-slate-400">shared</span>}
                </p>
              </div>
            ),
          } as Column<Message>,
        ]),
    {
      key: 'when',
      header: 'Received',
      render: (m) => (
        <div>
          <p className="text-xs text-slate-700 dark:text-neutral-300">{relative(m.received_at)}</p>
          <p className="text-xs text-slate-400">{dateTime(m.received_at)}</p>
        </div>
      ),
    },
    {
      key: 'len',
      header: 'Length',
      align: 'right',
      render: (m) => <span className="tnum text-xs">{duration(m.duration)}</span>,
    },
    {
      key: 'state',
      header: '',
      render: (m) =>
        m.status === 'missing' ? (
          <span title="The row is here and the audio is not">
            <Badge tone="critical">audio missing</Badge>
          </span>
        ) : m.unheard ? (
          <Badge tone="info">new</Badge>
        ) : (
          <span className="text-xs text-slate-400" title={`Listened ${dateTime(m.listened_at)}`}>
            heard
          </span>
        ),
    },
    {
      key: 'email',
      header: 'Emailed',
      render: (m) => <DeliveryNote m={m} />,
    },
    {
      key: 'act',
      header: '',
      align: 'right',
      render: (m) => (
        <div className="flex justify-end gap-1">
          {m.playable && NEEDS_RESEND.has(m.delivery_status) && m.status === 'stored' && (
            <Redeliver id={m.id} invalidate={key} />
          )}
          {m.playable ? (
            <Button size="sm" onClick={() => setPlaying(m)}>
              Play
            </Button>
          ) : (
            <span className="text-xs text-slate-400" title={m.denial_reason ?? ''}>
              no access
            </span>
          )}
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Voicemail"
        subtitle={
          isPlainUser
            ? 'Messages left for you'
            : `Messages and mailboxes for ${current?.name ?? 'this account'}`
        }
      />

      <div className="mb-6 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <StatTile
          label="New messages"
          value={number(summary?.unheard)}
          tone={summary?.unheard ? 'warning' : undefined}
          sub={summary?.unheard ? 'Waiting to be listened to' : 'Nothing new'}
        />
        <StatTile
          label="Messages held"
          value={number(summary?.stored)}
          sub={`${duration(summary?.seconds)} of audio`}
        />
        <StatTile
          label="Mailboxes"
          value={number(boxes.length)}
          sub={`${withMessages.length} with messages`}
        />
        <StatTile
          label="Retrieval"
          value="*97"
          sub="From your handset — *98 for any mailbox; * at any greeting does the same from any phone"
        />
      </div>

      <Card className="mb-6">
        <div className="grid gap-3 border-b border-slate-200 p-4 sm:grid-cols-2 lg:grid-cols-3 dark:border-neutral-800">
          <Field label="Search caller">
            <Input
              value={filters.q}
              onChange={(e) => setFilters((f) => ({ ...f, q: e.target.value }))}
              placeholder="Name or number"
            />
          </Field>
          {!isPlainUser && (
            <Field label="Mailbox">
              <Select value={filters.boxId} onChange={(e) => setFilters((f) => ({ ...f, boxId: e.target.value }))}>
                <option value="">All mailboxes</option>
                {withMessages.map((b) => (
                  <option key={b.id} value={String(b.id)}>
                    {b.mailbox} — {b.user_name ?? b.name ?? 'shared'} ({b.total})
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Field label="Show">
            <Select value={filters.unheard} onChange={(e) => setFilters((f) => ({ ...f, unheard: e.target.value }))}>
              <option value="">Everything</option>
              <option value="true">New only</option>
            </Select>
          </Field>
        </div>

        {isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable
            columns={columns}
            rows={messages}
            rowKey={(m) => m.id}
            empty={filters.unheard ? 'No new messages' : 'No voicemail'}
            paginate={{ ...paging, total: listed?.total ?? 0 }}
          />
        )}
      </Card>

      {!isPlainUser && boxes.length > 0 && (
        <Card className="mb-6">
          <CardHeader
            title="Mailboxes"
            subtitle="One per line with voicemail on. A person’s settings live with them on Users; shared mailboxes are set here."
            action={
              // Most accounts have a mailbox per line and messages in a
              // handful, so listing every empty one buries the ones somebody
              // came to look at.
              boxes.length > withMessages.length ? (
                <Button size="sm" onClick={() => setShowAllBoxes((s) => !s)}>
                  {showAllBoxes
                    ? 'Only those with messages'
                    : `Show all ${boxes.length} mailboxes`}
                </Button>
              ) : undefined
            }
          />
          <DataTable
            rows={showAllBoxes ? boxes : withMessages}
            rowKey={(b) => b.id}
            dense
            paginate="voicemail-boxes"
            empty="No mailbox on this account has any messages"
            columns={[
              {
                key: 'mailbox',
                header: 'Mailbox',
                render: (b: Box) => (
                  <div>
                    <p className="tnum font-medium text-slate-900 dark:text-neutral-100">
                      {b.mailbox}
                      {b.is_mine && <span className="ml-2 text-xs font-normal text-slate-400">yours</span>}
                    </p>
                    <p className="text-xs text-slate-500 dark:text-neutral-400">
                      {b.user_name ?? b.name ?? '—'}
                      {b.shared && ' · shared'}
                    </p>
                  </div>
                ),
              },
              {
                key: 'msgs',
                header: 'Messages',
                render: (b: Box) => (
                  <span className="text-xs">
                    {b.unheard ? <Badge tone="info">{b.unheard} new</Badge> : null}
                    <span className="ml-2 text-slate-500 dark:text-neutral-400">{b.total} total</span>
                  </span>
                ),
              },
              {
                key: 'email',
                header: 'Emailed to',
                render: (b: Box) =>
                  b.email ? (
                    <span className="text-xs text-slate-700 dark:text-neutral-300">
                      {b.email}
                      {b.attach_audio ? '' : ' (notify only)'}
                    </span>
                  ) : (
                    <span className="text-xs text-slate-400">not emailed</span>
                  ),
              },
              {
                key: 'act',
                header: '',
                align: 'right',
                // A mailbox belonging to somebody is edited where that person
                // is edited -- on Users, alongside their plan and their lines.
                // A shared mailbox has no user page to live on, so it keeps
                // its own settings here.
                render: (b: Box) => (
                  <div className="flex items-center justify-end gap-2">
                    {/* A greeting is not a provisioning setting -- it is what
                        this mailbox says to the world, and it belongs to
                        whoever holds it. So it is here, on the page a person
                        opens to deal with their voicemail, rather than inside
                        the form where somebody's plan and lines are edited. */}
                    {isCustomer && (
                      <Button size="sm" variant="ghost" onClick={() => setGreeting(b)}>
                        {b.greetings?.some((g) => g.present) ? 'Greeting' : 'Add greeting'}
                      </Button>
                    )}
                    {b.shared
                      ? canEdit && (
                          <Button size="sm" onClick={() => setEditing(b)}>
                            Settings
                          </Button>
                        )
                      : b.user_name && (
                          <Link
                            to="/users"
                            className="text-xs text-brand-600 hover:underline dark:text-brand-400"
                            title={`Voicemail settings live with ${b.user_name} on the Users page`}
                          >
                            Settings on Users
                          </Link>
                        )}
                  </div>
                ),
              },
            ]}
          />
        </Card>
      )}

      <p className="mt-4 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
        Messages are kept for 90 days once they have been listened to. A message nobody has heard is
        never deleted on a timer, however old — coming back from three months away should not mean
        coming back to an empty mailbox. Every message played or downloaded is written to the activity
        log with who did it.
      </p>

      {playing && <PlayerModal message={playing} onClose={() => setPlaying(null)} />}
      {editing && <BoxModal box={editing} onClose={() => setEditing(null)} />}
      {greeting && <GreetingModal box={greeting} onClose={() => setGreeting(null)} />}
    </>
  );
}


/**
 * Whether the person it was left for was actually told.
 *
 * Deliberately its own column rather than a badge folded into the state one.
 * A message can be recorded perfectly and never reach anybody, and the two
 * failures have different fixes -- one is the switch, the other is the mail
 * server -- so showing them in one place is how the second gets mistaken for
 * the first.
 *
 * Empty for a mailbox with no address, which is not a failure. Nothing is
 * owed to somebody who did not ask to be emailed.
 */
function DeliveryNote({ m }: { m: Message }) {
  const note: Record<string, { text: string; className: string }> = {
    sent: { text: `to ${m.delivered_to}`, className: 'text-slate-500 dark:text-neutral-400' },
    filed: { text: 'written to the outbox', className: 'text-slate-500 dark:text-neutral-400' },
    pending: {
      text: m.delivery_attempts ? `sending — retry ${m.delivery_attempts}` : 'sending…',
      className: 'text-slate-500 dark:text-neutral-400',
    },
    skipped: { text: 'no mail server', className: 'text-amber-600 dark:text-amber-400' },
    failed: { text: 'not emailed', className: 'text-red-600 dark:text-red-400' },
  };
  const shown = note[m.delivery_status];
  if (!shown) return <span className="text-xs text-slate-400">—</span>;

  return (
    <p className={`max-w-[16rem] text-xs ${shown.className}`} title={m.delivery_error || undefined}>
      {shown.text}
      {/* The reason, where there is one. Somebody has to be able to tell a bad
          address from a mail server that happened to be down. */}
      {m.delivery_status === 'failed' && m.delivery_error ? `: ${m.delivery_error}` : ''}
    </p>
  );
}

/** The states worth offering a resend for: nothing went, and something could. */
const NEEDS_RESEND = new Set(['skipped', 'failed']);

function Redeliver({ id, invalidate }: { id: number; invalidate: any[] }) {
  const toast = useToast();
  const again = useAction({
    request: () => post(`/voicemail/${id}/redeliver`),
    invalidate: [invalidate],
    // The request succeeding is not the mail going out. A resend against a
    // server that is still refusing returns 200 with a failure on the row,
    // and toasting that green is exactly the lie this column exists to avoid.
    onDone: (d: any) => {
      const went = d.delivery_status === 'sent' || d.delivery_status === 'filed';
      toast(
        went ? `Emailed to ${d.delivered_to}` : d.delivery_error || 'Still could not email it',
        went ? 'good' : 'critical',
      );
    },
  });
  return (
    <Button size="sm" variant="ghost" disabled={again.isPending} onClick={() => again.mutate(undefined)}>
      {again.isPending ? 'Emailing…' : 'Email again'}
    </Button>
  );
}

