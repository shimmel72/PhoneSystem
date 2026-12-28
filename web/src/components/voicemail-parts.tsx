import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, apiPage, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { may, onlyWhatMay } from '../lib/may';
import { del, fieldErrors, post, put, useAction } from '../lib/hooks';
import { dateTime, duration, phone, relative } from '../lib/format';
import { decodeToWav, record, toBase64 } from '../lib/record-wav';
import {
  Badge, Button, Card, CardHeader, ErrorNote, Field, Input, LoadingBlock, Modal, Select, Toggle, useToast,
} from './ui';
import { numberToCall } from '../lib/dial';
import { PhoneNumber } from './PhoneNumber';

/**
 * The parts of voicemail that more than one screen needs.
 *
 * These lived inside the Voicemail page as private functions, which was right
 * for as long as that page was the only place a mailbox was dealt with. A ring
 * group has a mailbox of its own now -- numbered like the group, holding its
 * greetings -- and its form wants the same player, the same greeting recorder
 * and the same settings fields, in tabs of its own. Moved rather than copied:
 * a second recorder that drifted from the first is how one screen would end
 * up levelling a greeting and the other not.
 */

export type Message = {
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

export type Box = {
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
  /** Ways in by telephone that are shut after too many wrong PINs, and until when. Usually none. */
  locks?: { door: 'own' | 'phone'; until: string }[];
};

export type Greeting = {
  kind: 'unavail' | 'temp' | 'name' | 'busy';
  present: boolean;
  bytes: number;
  recorded_at: string | null;
  until: string | null;
};


export function PlayerModal({ message, onClose }: { message: Message; onClose: () => void }) {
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
              {remove.isPending ? 'Deleting…' : 'Delete'}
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
              {message.caller_id_num ? <PhoneNumber value={message.caller_id_num} name={message.caller_id_name} /> : 'withheld'}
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


/** How many of the newest messages stand beside the browser phone. */
const RECENT = 6;

/**
 * The newest messages left for the person looking, beside their phone: play
 * one, call back. Only their own, for an administrator too, whose Voicemail
 * page is the whole account's.
 *
 * A withheld number has nothing to call back, and 911 is never a button.
 */
export function MyMessages({ canCall, onCall }: { canCall: boolean; onCall: (number: string) => void }) {
  const [playing, setPlaying] = useState<Message | null>(null);
  const { data, error, isPending } = useQuery({
    queryKey: ['voicemail', 'mine', RECENT],
    queryFn: () => apiPage<Message>(`/voicemail${qs({ mine: 'true', limit: RECENT })}`),
  });
  const messages = data?.data ?? [];
  return (
    <Card>
      <CardHeader
        title="Your voicemail"
        subtitle={data && data.total > RECENT ? `The newest ${RECENT} of ${data.total}` : 'Messages left for you'}
        action={
          <Link to="/voicemail" className="text-sm text-brand-600 hover:underline dark:text-brand-400">
            All voicemail
          </Link>
        }
      />
      {error ? (
        <div className="p-5"><ErrorNote error={error} /></div>
      ) : isPending ? (
        <LoadingBlock />
      ) : messages.length === 0 ? (
        <p className="px-5 py-4 text-sm text-slate-500 dark:text-neutral-400">No messages.</p>
      ) : (
        <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
          {messages.map((m) => {
            const number = numberToCall(m.caller_id_num);
            return (
              <li key={m.id} className="flex flex-wrap items-center justify-between gap-2 px-5 py-3">
                <div className="min-w-0">
                  <p className={m.unheard ? 'text-sm font-semibold text-slate-900 dark:text-neutral-50' : 'text-sm text-slate-800 dark:text-neutral-200'}>
                    {m.caller_id_name || phone(m.caller_id_num) || 'Unknown caller'}
                    {m.unheard && <span className="ml-2"><Badge tone="info">new</Badge></span>}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-neutral-400">
                    {m.caller_id_name && m.caller_id_num ? `${phone(m.caller_id_num)}, ` : ''}
                    {relative(m.received_at)}, {duration(m.duration)}
                  </p>
                </div>
                <div className="flex gap-2">
                  {m.playable && <Button size="sm" onClick={() => setPlaying(m)}>Play</Button>}
                  {number && (
                    <Button size="sm" disabled={!canCall} onClick={() => onCall(number)}>Call back</Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {playing && <PlayerModal message={playing} onClose={() => setPlaying(null)} />}
    </Card>
  );
}

/**
 * A mailbox's settings, held apart from any one dialog.
 *
 * The Voicemail page edits a mailbox in a modal of its own. A ring group's
 * form edits its mailbox in a tab, with the group's Save button. Same
 * fields, same request, one implementation: the state lives here and the
 * two screens decide where to put the buttons.
 */
export function useMailboxSettings(box: Box, { onDone }: { onDone?: () => void } = {}) {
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
    enabled: may('GET /api/voicemail/summary'),
    staleTime: 5 * 60_000,
  });
  const [pin, setPin] = useState('');
  const [revealed, setRevealed] = useState<string | null>(null);
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));

  const save = useAction({
    request: (body: any) => put(`/voicemail/boxes/${box.id}`, onlyWhatMay('PUT /api/voicemail/boxes/:id', body)),
    // Both places a mailbox is shown, so neither is left showing the old
    // name after the other saved it.
    invalidate: [['voicemail-boxes'], ['voicemail'], ['ring-group-mailbox', box.id]],
    success: 'Mailbox updated',
    onDone,
  });

  // Reading a PIN is a deliberate, audited act -- it opens the mailbox from
  // any phone in the world, so it is not a column in a list.
  const reveal = useAction({
    request: () => api<any>(`/voicemail/boxes/${box.id}/pin`),
    onDone: (d: any) => setRevealed(d.pin),
  });

  return {
    form, set, pin, setPin, revealed, reveal, save, summary,
    submit: () => save.mutate(pin ? { ...form, pin } : form),
  };
}

export function MailboxSettingsFields({
  box, s,
}: { box: Box; s: ReturnType<typeof useMailboxSettings> }) {
  const { form, set, pin, setPin, revealed, reveal, save, summary } = s;
  return (
      <div className="space-y-4">
    <ErrorNote error={save.error || reveal.error} />

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Mailbox name" hint="Read out to callers by the standard greeting">
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} />
          </Field>
          <Field
            needs="PUT /api/voicemail/boxes/:id#pin"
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
              <Button needs="GET /api/voicemail/boxes/:id/pin" size="sm" disabled={reveal.isPending} onClick={() => reveal.mutate(undefined)}>
                Show
              </Button>
            </div>
          </Field>
        </div>

        {may('PUT /api/voicemail/boxes/:id#email') && <div className="space-y-3 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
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
        </div>}

        {/* Only where the platform can actually do it. A switch that sits on
            doing nothing is worse than no switch. */}
        {summary?.can_transcribe && may('PUT /api/voicemail/boxes/:id#transcribe') && (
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
            {summary.transcribe_note && (
              <p className="text-xs text-slate-500 dark:text-neutral-400">{summary.transcribe_note}</p>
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
  );
}

export function BoxModal({ box, onClose }: { box: Box; onClose: () => void }) {
  const s = useMailboxSettings(box, { onDone: onClose });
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
          <Button variant="primary" disabled={s.save.isPending} onClick={s.submit}>
            {s.save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      <MailboxSettingsFields box={box} s={s} />
    </Modal>
  );
}

// ---------------------------------------------------------------- greetings ---

export const GREETING_LABEL = {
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
  busy: {
    title: 'Busy greeting',
    hint: 'What a caller hears when everybody was on a call. Only a ring group\u2019s mailbox ever plays it.',
  },
} as const;

/**
 * The same four slots, described for a ring group.
 *
 * A group's mailbox is a person's mailbox with a different job, and the words
 * on a person's are wrong for it: its "name" recording is the announcement
 * every caller hears the moment the group answers, and "your name" would send
 * somebody to record two words where they needed a sentence. The recordings
 * are the same files, made the same way, and any handset can re-record them
 * through the ordinary voicemail menu -- which is what the hints say.
 */
export const GROUP_GREETING_LABEL: Record<string, { title: string; hint: string }> = {
  name: {
    title: 'Announcement',
    hint: 'What every caller hears the moment they reach the group, before the phones ring. With menu keys set, they can press one while it plays. From a handset: voicemail, this mailbox, then 0 and 3.',
  },
  unavail: {
    title: 'Nobody answered',
    hint: 'Played before the beep when the group rang out. Without one they get the standard \u201cthe person at extension \u2026 is unavailable\u201d. From a handset: 0, then 1.',
  },
  busy: {
    title: 'Everybody busy',
    hint: 'Played before the beep when every member was on a call, or the group was full. Falls back to the greeting above if it is not recorded. From a handset: 0, then 2.',
  },
  temp: {
    title: 'Temporary greeting',
    hint: 'Overrides \u201cnobody answered\u201d while it is set \u2014 a closure, a holiday. Give it an end date and it comes down by itself. From a handset: 0, then 4.',
  },
};

/**
 * A greeting kind the server knows about and this page does not.
 *
 * Not hypothetical: `name` was added to the server's list and this map was
 * not, so every mailbox's greetings panel crashed on `label.title` — the whole
 * section, for every kind, because one of the three had no entry. Falling back
 * to the kind's own name keeps the panel working while making the omission
 * obvious to whoever added it.
 */
export const labelFor = (
  kind: string,
  labels: Record<string, { title: string; hint: string }> = GREETING_LABEL,
) => labels[kind] ?? { title: kind, hint: '' };

/**
 * Recording what callers hear.
 *
 * Read from the spool rather than from the row, because the file is what a
 * caller actually hears and the two can disagree: somebody records a greeting
 * from their handset, or a backup is restored that predates one.
 */
export function GreetingModal({ box, onClose }: { box: Box; onClose: () => void }) {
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

export function Greetings({
  box, labels = GREETING_LABEL,
}: { box: Box; labels?: Record<string, { title: string; hint: string }> }) {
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
        greetings.map((g) => <GreetingRow key={g.kind} box={box} greeting={g} labels={labels} />)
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

export function GreetingRow({
  box, greeting, labels = GREETING_LABEL,
}: { box: Box; greeting: Greeting; labels?: Record<string, { title: string; hint: string }> }) {
  const toast = useToast();
  const [recorder, setRecorder] = useState<any>(null);
  const [elapsed, setElapsed] = useState(0);
  const [until, setUntil] = useState(greeting.until ? greeting.until.slice(0, 10) : '');
  const [src, setSrc] = useState<string | null>(null);
  const [converting, setConverting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const invalidate = [['voicemail-greetings', box.id], ['voicemail-boxes']];
  const label = labelFor(greeting.kind, labels);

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
                  <Button needs="POST /api/voicemail/boxes/:id/greetings/:kind/playback-token" size="sm" variant="ghost" onClick={listen}>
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
export function Transcript({ message: opened, invalidate }: { message: Message; invalidate: any[][] }) {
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
    enabled: may('GET /api/voicemail/summary'),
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
    // Made, and not given to somebody who may not hear the message.
    done: message.playable ? 'No words could be made out' : `There is one, for whoever may play this message. ${message.denial_reason ?? ''}`,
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
      {summary?.can_transcribe && message.playable && summary.transcribe_note && (
        <p className="mt-2 text-xs text-slate-500 dark:text-neutral-400">{summary.transcribe_note}</p>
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
export function ForwardModal({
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
            {send.isPending ? 'Sending…' : 'Forward'}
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
