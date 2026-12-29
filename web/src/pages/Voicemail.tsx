import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, apiPage, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { may } from '../lib/may';
import { useTenant, useTenantScope } from '../lib/tenant';
import { del, post, useAction, usePaging } from '../lib/hooks';
import { dateTime, duration, number, phone, relative } from '../lib/format';
import { StatTile } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, Column, DataTable, ErrorNote, Field, Input, LoadingBlock,
  Modal, PageHeader, Select, useToast,
} from '../components/ui';
import { PhoneNumber } from '../components/PhoneNumber';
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
  const { user, canEdit, isCustomer, isPlatform } = useAuth();
  // Support staff set a mailbox up, and are not shown what is in it.
  const reads = may('GET /api/voicemail');
  const { current } = useTenant();
  const { params, ready } = useTenantScope();
  const [filters, setFilters] = useState({ q: '', boxId: '', unheard: '' });
  const [playing, setPlaying] = useState<Message | null>(null);
  const [editing, setEditing] = useState<Box | null>(null);
  const [greeting, setGreeting] = useState<Box | null>(null);
  const [removing, setRemoving] = useState<Box | null>(null);
  // Every mailbox, because this is where each one is managed: a list of
  // only the ones holding messages hid the ones somebody came to set up or
  // take away.
  const [showAllBoxes, setShowAllBoxes] = useState(true);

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
    enabled: ready && reads,
  });
  const messages = listed?.data ?? [];
  const { data: summary } = useQuery({
    queryKey: ['voicemail-summary', query],
    queryFn: () => api<any>(`/voicemail/summary${qs(query)}`),
    enabled: ready && reads,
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
              {m.caller_id_name || <PhoneNumber value={m.caller_id_num} />}
            </p>
            <p className="tnum text-xs text-slate-500 dark:text-neutral-400">
              {m.caller_id_name ? <PhoneNumber value={m.caller_id_num} name={m.caller_id_name} /> : ''}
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
        {reads && <StatTile
          label="New messages"
          value={number(summary?.unheard)}
          tone={summary?.unheard ? 'warning' : undefined}
          sub={summary?.unheard ? 'Waiting to be listened to' : 'Nothing new'}
        />}
        {reads && <StatTile
          label="Messages held"
          value={number(summary?.stored)}
          sub={`${duration(summary?.seconds)} of audio`}
        />}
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

      {reads && <Card className="mb-6">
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
      </Card>}

      {/* One's own mailbox, without the table of everybody's. */}
      {isPlainUser &&
        boxes.map((b) => (
          <Card key={b.id} className="mb-6">
            <CardHeader
              title={`Mailbox ${b.mailbox}`}
              subtitle={b.email ? `Messages are emailed to ${b.email}` : 'Messages are not emailed'}
            />
            <div className="flex flex-wrap items-center gap-2 p-5">
              <Button onClick={() => setGreeting(b)}>What callers hear</Button>
              <Button onClick={() => setEditing(b)}>PIN and email</Button>
              <LockNote box={b} />
            </div>
          </Card>
        ))}

      {!isPlainUser && boxes.length > 0 && (
        <Card className="mb-6">
          <CardHeader
            title="Mailboxes"
            subtitle="One per line with voicemail on, plus any shared ones. Each one’s settings and greetings are here, and a mailbox that is no longer wanted can be deleted."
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
                    <LockNote box={b} />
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
                // Every mailbox is managed from here, whoever's it is. A
                // person's used to be sent to Users for its settings, which
                // made this page a list of mailboxes that could not be
                // changed from the page about mailboxes.
                render: (b: Box) => (
                  <div className="flex items-center justify-end gap-2">
                    {/* A greeting is not a provisioning setting -- it is what
                        this mailbox says to the world, and it belongs to
                        whoever holds it. So it is here, on the page a person
                        opens to deal with their voicemail, rather than inside
                        the form where somebody's plan and lines are edited. */}
                    {/* Who the server lets record it: the account, the
                        platform, or anybody building the phone system where
                        the mailbox is not a person's own. */}
                    {(isCustomer || isPlatform || b.extension_id === null) && (
                      <Button needs="POST /api/voicemail/boxes/:id/greetings/:kind" size="sm" variant="ghost" onClick={() => setGreeting(b)}>
                        {b.greetings?.some((g) => g.present) ? 'Greeting' : 'Add greeting'}
                      </Button>
                    )}
                    {canEdit && (
                      <Button size="sm" onClick={() => setEditing(b)}>
                        Settings
                      </Button>
                    )}
                    {canEdit && (
                      <Button needs="DELETE /api/voicemail/boxes/:id" size="sm" variant="ghost" onClick={() => setRemoving(b)}>
                        Delete
                      </Button>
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
      <p className="mt-2 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
        Ten wrong PINs in an hour lock a mailbox to callers for 15 minutes, and longer each time it happens
        again, up to four hours. Somebody guessing from another phone does not lock *97 on the person’s own
        phone, and this page and the mobile app are never locked.
      </p>

      {playing && <PlayerModal message={playing} onClose={() => setPlaying(null)} />}
      {editing && <BoxModal box={editing} onClose={() => setEditing(null)} />}
      {greeting && <GreetingModal box={greeting} onClose={() => setGreeting(null)} />}
      {removing && <RemoveMailboxModal box={removing} onClose={() => setRemoving(null)} />}
    </>
  );
}

/**
 * A mailbox whose telephone way in is shut after too many wrong PINs, and the
 * button that opens it again. Nothing at all on the ones that are not, which
 * is nearly all of them.
 */
function LockNote({ box }: { box: Box }) {
  const unlock = useAction({
    request: () => post(`/voicemail/boxes/${box.id}/unlock`),
    invalidate: [['voicemail-boxes']],
    success: `Mailbox ${box.mailbox} can be called into again`,
  });
  const locks = box.locks ?? [];
  if (!locks.length) return null;
  return (
    <div className="mt-1 max-w-xs space-y-1 text-xs whitespace-normal">
      {locks.map((l) => (
        <p key={l.door} className="text-red-700 dark:text-red-400">
          Too many wrong PINs: {l.door === 'own' ? '*97 on its own phone is' : 'calling in from other phones is'} locked
          until {dateTime(l.until)}.
        </p>
      ))}
      <Button needs="POST /api/voicemail/boxes/:id/unlock" size="sm" disabled={unlock.isPending} onClick={() => unlock.mutate(undefined)}>
        Let in again
      </Button>
    </div>
  );
}

type Removal = {
  kind: 'line' | 'ring_group' | 'menu' | 'general';
  owner: { number: string; name: string; voicemail_on?: boolean } | null;
  numbers: string[];
  used_by: string[];
  messages: { total: number; unheard: number };
  greetings: number;
  removable: boolean;
  refusal: { message: string } | null;
};

/**
 * Deleting a mailbox, having been told what that is.
 *
 * "Delete" means different things for different mailboxes -- a line's takes
 * that line's voicemail with it, a ring group's cannot go while the group
 * exists -- so the dialog asks the server what this one is and says it, in
 * the same words the delete will act on.
 */
function RemoveMailboxModal({ box, onClose }: { box: Box; onClose: () => void }) {
  const { data, isLoading, error } = useQuery({
    queryKey: ['voicemail-box-removal', box.id],
    queryFn: () => api<Removal>(`/voicemail/boxes/${box.id}/removal`),
    // Asked each time: what the mailbox holds changes while the page is open.
    staleTime: 0,
    gcTime: 0,
  });
  const remove = useAction<void, any>({
    request: () => del(`/voicemail/boxes/${box.id}`),
    invalidate: [['voicemail-boxes'], ['voicemail'], ['voicemail-summary'], ['extensions'], ['users'], ['dids']],
    success: (res) => {
      const freed = res?.numbers_released?.length ?? 0;
      return `Mailbox ${box.mailbox} deleted${freed ? ` — ${freed} phone number${freed === 1 ? ' is' : 's are'} now unassigned` : ''}`;
    },
    onDone: onClose,
  });

  const who = box.user_name ?? data?.owner?.name ?? box.name ?? '';
  const blocked = Boolean(data?.refusal);
  return (
    <Modal
      open
      onClose={onClose}
      title={`Delete mailbox ${box.mailbox}`}
      description={who || undefined}
      footer={
        <>
          <Button onClick={onClose}>{blocked ? 'Close' : 'Cancel'}</Button>
          {!blocked && (
            <Button variant="danger" disabled={!data || remove.isPending} onClick={() => remove.mutate(undefined)}>
              {remove.isPending ? 'Deleting…' : 'Delete mailbox'}
            </Button>
          )}
        </>
      }
    >
      {isLoading ? (
        <LoadingBlock />
      ) : error || !data ? (
        <ErrorNote error={error ?? new Error('This mailbox could not be looked up')} />
      ) : blocked ? (
        <p className="text-sm leading-relaxed text-slate-700 dark:text-neutral-200">{data.refusal!.message}</p>
      ) : (
        <div className="space-y-3 text-sm leading-relaxed text-slate-700 dark:text-neutral-200">
          <p>This cannot be undone. Deleting it removes:</p>
          <ul className="list-disc space-y-1.5 pl-5">
            <li>
              {data.messages.total
                ? `${data.messages.total} message${data.messages.total === 1 ? '' : 's'}`
                : 'No messages — it is empty'}
              {data.messages.unheard ? (
                <strong className="text-red-700 dark:text-red-400">
                  {' '}
                  — {data.messages.unheard} of them not listened to yet
                </strong>
              ) : null}
            </li>
            <li>
              {data.greetings
                ? `${data.greetings} recorded greeting${data.greetings === 1 ? '' : 's'}`
                : 'No recorded greetings'}
              , and its PIN
            </li>
            {data.kind === 'line' && data.owner && (
              <li>
                <strong>Voicemail on extension {data.owner.number}.</strong> Callers who are not answered will no
                longer be offered a mailbox. Turning voicemail back on for the line later makes a new, empty one.
              </li>
            )}
          </ul>
          {data.numbers.length > 0 && (
            <p>
              {data.numbers.length === 1 ? 'One phone number rings' : `${data.numbers.length} phone numbers ring`}{' '}
              straight into this mailbox ({data.numbers.map((n) => phone(n)).join(', ')}).{' '}
              {data.numbers.length === 1 ? 'It' : 'They'} will be left unassigned, under Phone numbers, until pointed
              somewhere else.
            </p>
          )}
          {data.used_by.length > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
              <p className="font-medium">Something still sends callers here:</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-5">
                {data.used_by.map((u) => (
                  <li key={u}>{u}</li>
                ))}
              </ul>
              <p className="mt-1.5 text-xs">Point {data.used_by.length === 1 ? 'it' : 'each'} somewhere else afterwards, or those callers reach nothing.</p>
            </div>
          )}
        </div>
      )}
      <ErrorNote error={remove.error} />
    </Modal>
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

