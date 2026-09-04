import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, apiPage, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenant, useTenantScope } from '../lib/tenant';
import { del, fieldErrors, post, put, useAction, usePaging } from '../lib/hooks';
import { dateTime, duration, number, phone, relative } from '../lib/format';
import { decodeToWav, record, toBase64 } from '../lib/record-wav';
import { StatTile } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, Column, DataTable, ErrorNote, Field, Input, LoadingBlock,
  Modal, PageHeader, Select, Toggle, useToast,
} from '../components/ui';

type Message = {
  id: number;
  tenant_id: number;
  box_id: number;
  mailbox: string;
  box_name: string;
  extension_number: string | null;
  display_name: string | null;
  user_id: number | null;
  user_name: string | null;
  caller_id_num: string;
  caller_id_name: string;
  duration: number;
  format: string;
  bytes: number;
  status: 'stored' | 'missing' | 'deleted';
  received_at: string;
  listened_at: string | null;
  unheard: boolean;
  /** INBOX | Old | Urgent — the folder in the spool, which the handset reads too. */
  folder: string;
  /** Who passed it on, when it did not come from the caller direct. */
  forwarded_by: string;
  is_mine: boolean;
  playable: boolean;
  denial_reason: string | null;
  // Whether the person it was left for was actually told. A separate axis
  // from `status`: a message can be recorded perfectly and never reach them.
  delivered_to: string;
  delivery_status: '' | 'pending' | 'sent' | 'filed' | 'skipped' | 'failed';
  delivery_error: string;
  delivery_attempts: number;
  // Same treatment for the transcript: recorded rather than inferred from an
  // empty string, because "no text" has four causes and they need four
  // different answers.
  transcript: string;
  transcript_status: '' | 'pending' | 'done' | 'failed' | 'skipped';
  transcript_error: string;
  transcript_attempts: number;
};

type Box = {
  id: number;
  mailbox: string;
  name: string;
  email: string;
  extension_id: number | null;
  extension_number: string | null;
  user_id: number | null;
  user_name: string | null;
  attach_audio: 0 | 1;
  delete_after_email: 0 | 1;
  say_caller_id: 0 | 1;
  transcribe: 0 | 1;
  max_messages: number;
  max_seconds: number;
  has_pin: boolean;
  is_mine: boolean;
  shared: boolean;
  unheard: number;
  heard: number;
  total: number;
  seconds: number;
  greetings: Greeting[];
};

type Greeting = {
  kind: 'unavail' | 'temp' | 'name';
  present: boolean;
  bytes: number;
  recorded_at: string | null;
  until: string | null;
};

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
          sub="From your own handset — *98 for any mailbox"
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

function PlayerModal({ message, onClose }: { message: Message; onClose: () => void }) {
  const { isCustomer } = useAuth();
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [forwarding, setForwarding] = useState(false);
  const audioRef = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    let cancelled = false;
    post(`/voicemail/${message.id}/playback-token`)
      .then((res: any) => {
        if (!cancelled) setSrc(`/api/voicemail/${message.id}/audio?token=${encodeURIComponent(res.token)}`);
      })
      .catch((err) => !cancelled && setError(err));
    return () => {
      cancelled = true;
    };
  }, [message.id]);

  const invalidate = [['voicemail'], ['voicemail-summary'], ['voicemail-boxes']];

  const markUnread = useAction({
    request: () => post(`/voicemail/${message.id}/unread`),
    invalidate,
    success: 'Marked as new again',
    onDone: onClose,
  });

  const remove = useAction({
    request: () => del(`/voicemail/${message.id}`),
    invalidate,
    success: 'Message deleted',
    onDone: onClose,
  });

  const file = useAction({
    request: (folder: string) => post(`/voicemail/${message.id}/folder/${folder}`),
    invalidate,
    success: (_d: any, folder: string) =>
      folder === 'Old' ? 'Saved' : 'Back in the inbox',
    // Closed rather than left open showing the old folder. The button would
    // otherwise still read "Save" on a message that is now saved, because the
    // modal holds the row as it was when it opened.
    onDone: onClose,
  });

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={message.caller_id_name || phone(message.caller_id_num) || 'Unknown caller'}
      description={`${dateTime(message.received_at)} · ${duration(message.duration)} · mailbox ${message.mailbox}`}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button disabled={markUnread.isPending} onClick={() => markUnread.mutate(undefined)}>
            Mark as new
          </Button>
          {isCustomer && message.status === 'stored' && (
            <>
              <Button disabled={file.isPending} onClick={() => file.mutate(message.folder === 'Old' ? 'INBOX' : 'Old')}>
                {message.folder === 'Old' ? 'Back to inbox' : 'Save'}
              </Button>
              <Button onClick={() => setForwarding(true)}>Forward</Button>
            </>
          )}
          {/* A reseller may be allowed to listen and still not to destroy:
              hearing and deleting are different permissions. */}
          {isCustomer && (
            <Button variant="danger" disabled={remove.isPending} onClick={() => remove.mutate(undefined)}>
              {remove.isPending ? 'Deleting...' : 'Delete'}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={error || markUnread.error || remove.error} />
        {src ? (
          <div className="space-y-2">
            <audio ref={audioRef} src={src} controls autoPlay preload="metadata" className="w-full" />
            {/* The same URL and the same token as the player. A download is a
                playback somebody keeps, so it goes through the one route
                whose permission check is already right. */}
            <a
              href={`${src}&download=1`}
              className="text-xs text-brand-600 hover:underline dark:text-brand-400"
            >
              Download this message
            </a>
          </div>
        ) : (
          <LoadingBlock label="Preparing playback" />
        )}
        <Transcript message={message} invalidate={invalidate} />
        {forwarding && (
          <ForwardModal message={message} invalidate={invalidate} onClose={() => setForwarding(false)} />
        )}

        <dl className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-3">
          <div>
            <dt className="text-slate-500 dark:text-neutral-400">Caller</dt>
            <dd className="tnum text-slate-800 dark:text-neutral-200">
              {phone(message.caller_id_num) || 'withheld'}
            </dd>
          </div>
          <div>
            <dt className="text-slate-500 dark:text-neutral-400">Left for</dt>
            <dd className="text-slate-800 dark:text-neutral-200">
              {message.user_name ?? message.box_name ?? message.mailbox}
            </dd>
          </div>
          <div>
            <dt className="text-slate-500 dark:text-neutral-400">Listened</dt>
            <dd className="text-slate-800 dark:text-neutral-200">
              {message.listened_at ? relative(message.listened_at) : 'not yet'}
            </dd>
          </div>
        </dl>
      </div>
    </Modal>
  );
}

function BoxModal({ box, onClose }: { box: Box; onClose: () => void }) {
  const [form, setForm] = useState({
    name: box.name ?? '',
    email: box.email ?? '',
    attach_audio: Boolean(box.attach_audio),
    delete_after_email: Boolean(box.delete_after_email),
    say_caller_id: Boolean(box.say_caller_id),
    transcribe: Boolean(box.transcribe),
    max_seconds: box.max_seconds,
  });
  const { data: summary } = useQuery({
    queryKey: ['voicemail-can-transcribe'],
    queryFn: () => api<any>('/voicemail/summary'),
    staleTime: 5 * 60_000,
  });
  const [pin, setPin] = useState('');
  const [revealed, setRevealed] = useState<string | null>(null);
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));

  const save = useAction({
    request: (body: any) => put(`/voicemail/boxes/${box.id}`, body),
    invalidate: [['voicemail-boxes'], ['voicemail']],
    success: 'Mailbox updated',
    onDone: onClose,
  });

  // Reading a PIN is a deliberate, audited act -- it opens the mailbox from
  // any phone in the world, so it is not a column in a list.
  const reveal = useAction({
    request: () => api<any>(`/voicemail/boxes/${box.id}/pin`),
    onDone: (d: any) => setRevealed(d.pin),
  });

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={`Mailbox ${box.mailbox}`}
      description={box.user_name ? `${box.user_name}'s messages` : 'Shared mailbox'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={save.isPending}
            onClick={() => save.mutate(pin ? { ...form, pin } : form)}
          >
            {save.isPending ? 'Saving...' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error || reveal.error} />

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Mailbox name" hint="Read out to callers by the standard greeting">
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} />
          </Field>
          <Field
            label="PIN"
            hint="4-10 digits. Opens the mailbox from any phone, so treat it like a password."
            error={fieldErrors(save.error).pin}
          >
            <div className="flex gap-2">
              <Input
                value={pin}
                onChange={(e) => setPin(e.target.value)}
                placeholder={revealed ?? (box.has_pin ? 'unchanged' : 'not set')}
                inputMode="numeric"
              />
              <Button size="sm" disabled={reveal.isPending} onClick={() => reveal.mutate(undefined)}>
                Show
              </Button>
            </div>
          </Field>
        </div>

        <div className="space-y-3 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
          <p className="text-sm font-medium text-slate-800 dark:text-neutral-200">Voicemail to email</p>
          <Field label="Send messages to">
            <Input
              value={form.email}
              onChange={(e) => set({ email: e.target.value })}
              placeholder="Leave blank to send nothing"
              type="email"
            />
          </Field>
          <Toggle
            checked={form.attach_audio}
            onChange={(v) => set({ attach_audio: v })}
            label="Attach the recording to the email"
          />
          <Toggle
            checked={form.delete_after_email}
            onChange={(v) => set({ delete_after_email: v })}
            label="Delete from the mailbox once emailed"
          />
          {form.delete_after_email && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
              The email becomes the only copy. If it bounces or is filtered, the message is gone — and
              it will not appear on this page or light the lamp on the handset.
            </p>
          )}
          {form.email && form.attach_audio && (
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              An attached message leaves this system entirely. Anyone with access to that inbox can hear
              it, and nothing here can recall it.
            </p>
          )}
        </div>

        {/* Only where the platform can actually do it. A switch that sits on
            doing nothing is worse than no switch. */}
        {summary?.can_transcribe && (
          <div className="space-y-3 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
            <p className="text-sm font-medium text-slate-800 dark:text-neutral-200">Transcription</p>
            <Toggle
              checked={form.transcribe}
              onChange={(v) => set({ transcribe: v })}
              label="Read every new message out into text"
            />
            {form.transcribe && (
              <p className="text-xs text-slate-500 dark:text-neutral-400">
                The text appears here and in the notification email. Each message is sent to a
                transcription service and is charged for, so this is off until somebody turns it on. Any
                single message can be read out on demand without this.
              </p>
            )}
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Longest message" hint="Callers are cut off after this">
            <Select
              value={String(form.max_seconds)}
              onChange={(e) => set({ max_seconds: Number(e.target.value) })}
            >
              <option value="60">1 minute</option>
              <option value="120">2 minutes</option>
              <option value="300">5 minutes</option>
              <option value="600">10 minutes</option>
            </Select>
          </Field>
          <div className="flex items-end">
            <Toggle
              checked={form.say_caller_id}
              onChange={(v) => set({ say_caller_id: v })}
              label="Read the caller's number before each message"
            />
          </div>
        </div>
      </div>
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

// ---------------------------------------------------------------- greetings ---

const GREETING_LABEL = {
  unavail: {
    title: 'Greeting',
    hint: 'What every caller hears before the beep. Without one they get the standard “the person at extension … is unavailable”.',
  },
  temp: {
    title: 'Temporary greeting',
    hint: 'Overrides the greeting above while it is set — on holiday, off sick, closed for the afternoon. Give it an end date and it comes down by itself.',
  },
  name: {
    title: 'Your name',
    hint: 'Two or three words, just the name. Played instead of reading the extension digits out, and it is what a caller hears in the dial-by-name directory.',
  },
} as const;

/**
 * A greeting kind the server knows about and this page does not.
 *
 * Not hypothetical: `name` was added to the server's list and this map was
 * not, so every mailbox's greetings panel crashed on `label.title` — the whole
 * section, for every kind, because one of the three had no entry. Falling back
 * to the kind's own name keeps the panel working while making the omission
 * obvious to whoever added it.
 */
const labelFor = (kind: string) =>
  (GREETING_LABEL as Record<string, { title: string; hint: string }>)[kind] ?? {
    title: kind,
    hint: '',
  };

/**
 * Recording what callers hear.
 *
 * Read from the spool rather than from the row, because the file is what a
 * caller actually hears and the two can disagree: somebody records a greeting
 * from their handset, or a backup is restored that predates one.
 */
function GreetingModal({ box, onClose }: { box: Box; onClose: () => void }) {
  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={`What callers hear — mailbox ${box.mailbox}`}
      description={box.user_name ? `${box.user_name}'s line` : box.name || 'Shared mailbox'}
      footer={<Button onClick={onClose}>Done</Button>}
    >
      <Greetings box={box} />
    </Modal>
  );
}

function Greetings({ box }: { box: Box }) {
  const { data, isLoading } = useQuery({
    queryKey: ['voicemail-greetings', box.id],
    // The envelope, not just `data`: `can_convert` sits beside it and says
    // whether an uploaded MP3 could be read at all on this server.
    queryFn: () => api<any>(`/voicemail/boxes/${box.id}/greetings`, { envelope: true }),
  });
  const greetings: Greeting[] = data?.data ?? [];

  return (
    <div className="space-y-3">
      {isLoading ? (
        <LoadingBlock />
      ) : (
        greetings.map((g) => <GreetingRow key={g.kind} box={box} greeting={g} />)
      )}
      {/* Said once, and only when it matters. A WAV needs nothing installed;
          an MP3 needs a decoder on the switch, and finding that out after
          recording something is the wrong moment. */}
      <p className="text-xs text-slate-500 dark:text-neutral-400">
        Record here, or upload a WAV, MP3, M4A or MP4 — the file is converted in your browser to the
        format the phone system plays.
        {!data?.can_convert &&
          ' A format your browser cannot open would need ffmpeg on the phone server, which is not installed.'}
      </p>
    </div>
  );
}

function GreetingRow({ box, greeting }: { box: Box; greeting: Greeting }) {
  const toast = useToast();
  const [recorder, setRecorder] = useState<any>(null);
  const [elapsed, setElapsed] = useState(0);
  const [until, setUntil] = useState(greeting.until ? greeting.until.slice(0, 10) : '');
  const [src, setSrc] = useState<string | null>(null);
  const [converting, setConverting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const invalidate = [['voicemail-greetings', box.id], ['voicemail-boxes']];
  const label = labelFor(greeting.kind);

  // A running count, because a recorder with no elapsed time is one people
  // stop too early and one they forget is running.
  useEffect(() => {
    if (!recorder) return;
    const t = setInterval(() => setElapsed((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [recorder]);

  const upload = useAction({
    request: (body: any) => post(`/voicemail/boxes/${box.id}/greetings/${greeting.kind}`, body),
    invalidate,
    success: 'Callers will hear this now',
    onDone: () => setSrc(null),
  });

  const remove = useAction({
    request: () => del(`/voicemail/boxes/${box.id}/greetings/${greeting.kind}`),
    invalidate,
    success: greeting.kind === 'temp' ? 'Back to the normal greeting' : 'Back to the standard greeting',
    onDone: () => setSrc(null),
  });

  const send = async (blob: Blob, filename: string) => {
    const audio = await toBase64(blob);
    upload.mutate({
      audio,
      filename,
      until: greeting.kind === 'temp' && until ? new Date(`${until}T23:59:59Z`).toISOString() : null,
    });
  };

  /**
   * An uploaded file, converted here before it is sent.
   *
   * The browser has decoders for every format it can play, so an MP3 or an M4A
   * becomes the 8 kHz mono WAV Asterisk reads without anything being installed
   * on the phone system. What reaches the server is then the same thing the
   * recorder produces.
   *
   * If the browser cannot decode it the original goes up unchanged, so a
   * server that does have ffmpeg still gets its turn — better than refusing
   * something that would have worked.
   */
  const upload_ = async (file: File) => {
    // decodeAudioData needs the whole file in memory, and somebody will
    // eventually pick a video by mistake. Refused with the reason rather than
    // by locking the tab up.
    if (file.size > 60 * 1024 * 1024) {
      toast('That file is too large to be a greeting — pick the audio, not a video', 'critical');
      return;
    }
    setConverting(true);
    try {
      const wav = await decodeToWav(file);
      await send(wav ?? file, wav ? file.name.replace(/\.[^.]*$/, '') + '.wav' : file.name);
    } finally {
      setConverting(false);
    }
  };

  const start = async () => {
    try {
      setElapsed(0);
      setRecorder(await record());
    } catch {
      // Refused, or no microphone. Naming both is the difference between
      // somebody fixing it and somebody assuming the feature is broken.
      toast('No microphone — check the browser has permission for this site', 'critical');
    }
  };

  const finish = async () => {
    const blob = await recorder.stop();
    setRecorder(null);
    if (elapsed < 1) {
      toast('That was too short to be a greeting', 'critical');
      return;
    }
    await send(blob, 'greeting.wav');
  };

  // Hearing it before deciding it is right. A greeting nobody plays back is
  // one that goes live with a cough at the start of it.
  const listen = async () => {
    const res: any = await post(`/voicemail/boxes/${box.id}/greetings/${greeting.kind}/playback-token`);
    setSrc(`/api/voicemail/boxes/${box.id}/greetings/${greeting.kind}/audio?token=${encodeURIComponent(res.token)}`);
  };

  return (
    <div className="rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-sm text-slate-800 dark:text-neutral-200">
            {label.title}{' '}
            {greeting.present ? (
              <Badge tone="good">recorded</Badge>
            ) : (
              <span className="text-xs text-slate-400">not set</span>
            )}
          </p>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">{label.hint}</p>
          {greeting.present && greeting.recorded_at && (
            <p className="mt-1 text-xs text-slate-400">
              Recorded {relative(greeting.recorded_at)}
              {greeting.until ? ` · comes down ${dateTime(greeting.until)}` : ''}
            </p>
          )}
        </div>

        <div className="flex shrink-0 gap-1">
          {recorder ? (
            <>
              <Button size="sm" variant="primary" onClick={finish}>
                Stop ({elapsed}s)
              </Button>
              <Button size="sm" onClick={() => { recorder.cancel(); setRecorder(null); }}>
                Cancel
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" disabled={upload.isPending || converting} onClick={start}>
                {upload.isPending ? 'Saving…' : 'Record'}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={upload.isPending || converting}
                onClick={() => fileRef.current?.click()}
              >
                {converting ? 'Converting…' : 'Upload'}
              </Button>
              {greeting.present && (
                <>
                  <Button size="sm" variant="ghost" onClick={listen}>
                    Listen
                  </Button>
                  <Button size="sm" variant="ghost" disabled={remove.isPending} onClick={() => remove.mutate(undefined)}>
                    Remove
                  </Button>
                </>
              )}
            </>
          )}
        </div>
      </div>

      {greeting.kind === 'temp' && (
        <div className="mt-3 max-w-xs">
          <Field
            label="Take it down on"
            hint="Leave blank to keep it until you remove it yourself"
          >
            <Input type="date" value={until} onChange={(e) => setUntil(e.target.value)} />
          </Field>
        </div>
      )}

      {src && <audio className="mt-3 w-full" src={src} controls autoPlay />}
      <ErrorNote error={upload.error || remove.error} />

      <input
        ref={fileRef}
        type="file"
        accept="audio/*,video/mp4,.wav,.mp3,.m4a,.mp4,.aac,.ogg,.flac"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          // Cleared before the await, or picking the same file twice in a row
          // fires no change event the second time and the button looks dead.
          e.target.value = '';
          if (file) upload_(file);
        }}
      />
    </div>
  );
}

// -------------------------------------------------------------- transcript ---

/**
 * What the caller said, as best a machine could make out.
 *
 * Every state is shown, including the ones where there is no text, because
 * "no transcript" has four separate causes and they need four different
 * responses: this mailbox does not ask for one, the platform has no provider,
 * the recording was silence, the service refused it. A blank space is the
 * answer to none of them, and is how "transcription does not work" becomes a
 * support ticket nobody can act on.
 */
function Transcript({ message: opened, invalidate }: { message: Message; invalidate: any[][] }) {
  const toast = useToast();
  // The modal is handed the row as it was when it opened, and invalidating the
  // list behind it does not change that object. Without keeping the answer
  // here, pressing "read it out" says "Transcribed" in a toast and leaves the
  // panel saying there is no transcript -- which reads as the feature being
  // broken at the exact moment it worked.
  const [fresh, setFresh] = useState<Partial<Message> | null>(null);
  const message = { ...opened, ...fresh } as Message;

  const { data: summary } = useQuery({
    queryKey: ['voicemail-can-transcribe'],
    queryFn: () => api<any>('/voicemail/summary'),
    staleTime: 5 * 60_000,
  });

  const ask = useAction({
    request: () => post(`/voicemail/${message.id}/transcribe`),
    invalidate,
    onDone: (d: any) => {
      setFresh(d);
      // A 200 is not a transcript. The request succeeding while the provider
      // refused the audio is exactly the case a green toast would lie about.
      const got = d.transcript_status === 'done';
      toast(got ? 'Transcribed' : d.transcript_error || 'It could not be read out', got ? 'good' : 'critical');
    },
  });

  const note: Record<string, string> = {
    pending: message.transcript_attempts ? 'Reading it out — retrying' : 'Reading it out…',
    failed: message.transcript_error || 'It could not be read out',
    skipped: message.transcript_error || 'Not transcribed',
  };

  return (
    <div className="rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
      <div className="flex items-start justify-between gap-2">
        <p className="text-xs font-medium text-slate-700 dark:text-neutral-300">Transcript</p>
        {summary?.can_transcribe && message.status === 'stored' && message.transcript_status !== 'pending' && (
          <Button size="sm" variant="ghost" disabled={ask.isPending} onClick={() => ask.mutate(undefined)}>
            {ask.isPending ? 'Reading…' : message.transcript ? 'Try again' : 'Read it out'}
          </Button>
        )}
      </div>

      {message.transcript ? (
        <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-slate-800 dark:text-neutral-200">
          {message.transcript}
        </p>
      ) : (
        <p className="mt-2 text-xs text-slate-500 dark:text-neutral-400">
          {note[message.transcript_status] ??
            (summary?.can_transcribe
              ? 'Not transcribed. This mailbox does not transcribe automatically — read it out above, or turn it on in the mailbox settings.'
              : 'No transcription provider is configured on this platform.')}
        </p>
      )}

      {/* A machine transcript of a phone call is a rough one, and somebody
          acting on a wrong number or a wrong amount because it read cleanly is
          the harm worth spending a line to avoid. */}
      {message.transcript && (
        <p className="mt-2 text-xs text-slate-400">
          Machine-written from a phone recording, so names and numbers are often wrong. Play the message
          before acting on anything that matters.
        </p>
      )}
      <ErrorNote error={ask.error} />
    </div>
  );
}

/**
 * Passing a message on: to a colleague's mailbox, or out to an address.
 *
 * A copy either way — forwarding must not take the message out of your own
 * inbox, which is a thing people only notice when they go looking for it
 * again.
 *
 * The warning on the email half is not decoration. A voicemail is somebody
 * speaking in confidence to one person; sending it to an address outside the
 * system puts a copy somewhere nothing here can reach, and the audit log
 * records it by name for that reason.
 */
function ForwardModal({
  message, invalidate, onClose,
}: { message: Message; invalidate: any[][]; onClose: () => void }) {
  const toast = useToast();
  const [to, setTo] = useState<{ box_id: string; email: string }>({ box_id: '', email: '' });

  const { data: boxes = [] } = useQuery({
    queryKey: ['voicemail-boxes-forward', message.tenant_id],
    queryFn: () => api<Box[]>('/voicemail/boxes'),
  });

  const send = useAction({
    request: () =>
      post(`/voicemail/${message.id}/forward`, {
        ...(to.box_id ? { box_id: Number(to.box_id) } : {}),
        ...(to.email ? { email: to.email } : {}),
      }),
    invalidate,
    onDone: (d: any) => {
      // Two halves, and either can fail on its own. A single green toast for
      // a request where the mailbox copy landed and the email bounced would
      // be the wrong half of the truth.
      const said = [
        d.mailbox ? `Copied to mailbox ${d.mailbox}` : '',
        d.email ? (d.delivered ? `Emailed to ${d.email}` : d.error || `Could not email ${d.email}`) : '',
      ].filter(Boolean);
      toast(said.join(' · '), d.email && !d.delivered ? 'critical' : 'good');
      onClose();
    },
  });

  const ready = to.box_id || to.email;

  return (
    <Modal
      open
      onClose={onClose}
      title="Forward this message"
      description={`From ${message.caller_id_name || phone(message.caller_id_num) || 'an unknown caller'}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={send.isPending || !ready} onClick={() => send.mutate(undefined)}>
            {send.isPending ? 'Sending...' : 'Forward'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={send.error} />
        <Field label="To a mailbox on this account" hint="They get a copy; yours stays where it is">
          <Select value={to.box_id} onChange={(e) => setTo((t) => ({ ...t, box_id: e.target.value }))}>
            <option value="">Nobody</option>
            {boxes
              .filter((b) => b.id !== message.box_id)
              .map((b) => (
                <option key={b.id} value={b.id}>
                  {b.mailbox} — {b.user_name ?? b.name ?? 'shared'}
                </option>
              ))}
          </Select>
        </Field>

        <Field label="Or to an email address" hint="Leave blank to send only to the mailbox above">
          <Input
            type="email"
            value={to.email}
            onChange={(e) => setTo((t) => ({ ...t, email: e.target.value }))}
            placeholder="someone@example.com"
          />
        </Field>

        {to.email && (
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
            The recording leaves this system. Anyone with access to that inbox can hear it, nothing here
            can recall it, and the activity log will record that you sent it there.
          </p>
        )}
      </div>
    </Modal>
  );
}
