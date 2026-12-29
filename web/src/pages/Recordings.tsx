import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { api, apiPage, getToken, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenant, useTenantScope } from '../lib/tenant';
import { del, post, put, useAction, usePaging } from '../lib/hooks';
import { dateTime, duration, money, number, phone } from '../lib/format';
import { StatTile } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, Column, cx, DataTable, ErrorNote, Field, Input, LoadingBlock,
  Modal, PageHeader, Select, Toggle,
} from '../components/ui';
import { CallFrom, CallTo } from '../components/PhoneNumber';

type Recording = {
  id: number;
  tenant_id: number;
  tenant_name: string;
  user_id: number | null;
  user_name: string | null;
  extension_number: string;
  display_name: string | null;
  direction: string;
  src: string;
  dst: string;
  started_at: string;
  duration: number;
  format: string;
  bytes: number;
  sha256: string;
  status: 'stored' | 'deleted' | 'missing';
  consent: string;
  trigger_type: 'automatic' | 'on_demand';
  started_by: string;
  legal_hold: 0 | 1;
  hold_reason: string;
  expires_at: string | null;
  deleted_at: string | null;
  deleted_by: string;
  is_mine: boolean;
  playable: boolean;
  denial_reason: string | null;
};

type Person = {
  user_id: number | null;
  name: string;
  email: string | null;
  recordings: number;
  value: string;
};

type Settings = {
  mode: string;
  consent_mode: string;
  announcement: 0 | 1;
  announcement_sound: string;
  beep: 0 | 1;
  on_demand: 'off' | 'on';
  on_demand_code: string;
  retention_days: number;
  allow_provider_playback: 0 | 1;
  pause_allowed?: 0 | 1;
  pause_code?: string;
  pause_resume_minutes?: number;
  transcription_allowed?: 0 | 1;
  transcribe_note?: string;
  consent: {
    recording: boolean;
    announcing: boolean;
    device_states: string[];
    all_party_states: { state: string; statute: string }[];
    warnings: string[];
  };
};

const MODE_LABEL: Record<string, string> = {
  off: 'Not recording',
  inbound: 'Inbound calls',
  outbound: 'Outbound calls',
  all: 'Every call',
};

const RETENTION_CHOICES: [number, string][] = [
  [7, '7 days'],
  [30, '30 days'],
  [60, '60 days'],
  [90, '90 days'],
  [365, '1 year'],
  [2555, '7 years'],
  [0, 'Indefinitely'],
];

const megabytes = (bytes: number) =>
  bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;

const daysUntil = (iso: string | null) => {
  if (!iso) return null;
  return Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000);
};

/**
 * Call recordings: what was recorded, who may hear it, and when it goes away.
 *
 * The page leads with consent and retention rather than with the list,
 * because those are the two things that decide whether holding this audio is
 * defensible — and neither is visible from a table of filenames.
 */
export function Recordings() {
  const { user, canEdit, isCustomer } = useAuth();
  const { current } = useTenant();
  const { params, ready } = useTenantScope();
  const [filters, setFilters] = useState({
    q: '', direction: '', status: '', from: '', to: '', userId: '',
  });
  const [playing, setPlaying] = useState<Recording | null>(null);
  const [showSettings, setShowSettings] = useState(false);

  // One recording by its address, as a webhook gives it: /recordings?id=12.
  const [search, setSearch] = useSearchParams();
  const linked = Number(search.get('id')) || null;
  const { data: one, error: notThere } = useQuery({
    queryKey: ['recording', linked],
    queryFn: () => api<Recording>(`/recordings/${linked}`),
    enabled: linked !== null,
    retry: false,
  });
  const shown = playing ?? (linked && one?.playable ? one : null);
  const close = () => {
    setPlaying(null);
    if (linked) setSearch({}, { replace: true });
  };

  const isPlainUser = user?.role === 'customer_user';
  const query = { ...params, ...filters };

  // Back to the first page whenever the filters change, or narrowing one
  // while deep in the list asks for rows that no longer exist.
  const paging = usePaging('recordings', query);
  // isPending, not isLoading. `isLoading` is `isPending && isFetching`, so a
  // query held back by `enabled` reports false -- and with `data` defaulted to
  // an empty list, the page then states as fact that there is nothing here.
  // "You have no users" when you have two is worse than a spinner.
  const { data: listed, isPending: isLoading } = useQuery({
    queryKey: ['recordings', query, paging.offset, paging.limit],
    queryFn: () => apiPage<Recording>(`/recordings${qs({ ...query, limit: paging.limit, offset: paging.offset })}`),
    enabled: ready,
  });
  const rows = listed?.data ?? [];
  const { data: summary } = useQuery({
    queryKey: ['recordings-summary', query],
    queryFn: () => api<any>(`/recordings/summary${qs(query)}`),
    enabled: ready,
  });
  const { data: settings } = useQuery({
    queryKey: ['recording-settings', params],
    queryFn: () => api<Settings>(`/recordings/settings${qs(params)}`),
    enabled: ready && !isPlainUser,
  });
  // Only the people who actually hold recordings, not every login on the
  // account. A plain user gets back only themselves, so the picker is hidden
  // for them rather than offering a choice of one.
  const { data: people = [] } = useQuery({
    queryKey: ['recording-people', params, filters.direction, filters.status, filters.from, filters.to, filters.q],
    queryFn: () => api<Person[]>(`/recordings/people${qs({ ...params, ...filters, userId: '' })}`),
    enabled: ready && !isPlainUser,
  });

  // api() unwraps the { data } envelope, so the list's own `total` does not
  // survive the call. The summary runs the same filter, so its count is the
  // filtered total -- which is what the pager needs.
  // From the list rather than the summary: the two count different things
  // once a filter is on, and the footer has to match what it is paging.
  const total: number = listed?.total ?? 0;

  const columns: Column<Recording>[] = [
    {
      key: 'when',
      header: 'When',
      render: (r) => (
        <div>
          <p className="text-xs text-slate-700 dark:text-neutral-300">{dateTime(r.started_at)}</p>
          <p className="tnum text-xs text-slate-400 dark:text-neutral-500">{duration(r.duration)}</p>
        </div>
      ),
    },
    {
      key: 'call',
      header: 'Call',
      render: (r) => (
        <div>
          <p className="tnum text-sm text-slate-900 dark:text-neutral-100">
            <CallFrom call={r} /> <span className="text-slate-400">→</span> <CallTo call={r} />
          </p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {r.direction}
            {r.extension_number && ` · ext ${r.extension_number}`}
            {r.user_name && ` · ${r.user_name}`}
            {r.is_mine && <span className="ml-1 text-slate-400">(yours)</span>}
          </p>
        </div>
      ),
    },
    {
      key: 'consent',
      header: 'Notice given',
      // What the parties actually heard on this call, stored at the time --
      // not what the setting says today.
      render: (r) => (
        <div className="flex items-center gap-1.5">
          {r.consent === 'none' ? (
            <span title="Recorded with no announcement and no beep">
              <Badge tone="warning">none</Badge>
            </span>
          ) : (
            <Badge tone="neutral">{r.consent.replace('+', ' + ')}</Badge>
          )}
          {/* Somebody decided to make this recording part-way through a call,
              rather than the account's policy making it. Worth showing: it is
              the one a person is asked about afterwards, and who started it
              is a fact only this kind has. */}
          {r.trigger_type === 'on_demand' && (
            <span
              title={
                r.started_by === 'handset'
                  ? 'Started during the call, by feature code on a handset'
                  : r.started_by
                    ? `Started during the call by ${r.started_by}`
                    : 'Started during the call'
              }
            >
              <Badge tone="info">on demand</Badge>
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'state',
      header: 'Held',
      render: (r) => {
        if (r.status === 'deleted') {
          return (
            <span title={`Deleted ${dateTime(r.deleted_at)} by ${r.deleted_by || 'retention'}`}>
              <Badge tone="neutral">deleted</Badge>
            </span>
          );
        }
        if (r.status === 'missing') {
          return (
            <span title="The row is here and the audio file is not">
              <Badge tone="critical">file missing</Badge>
            </span>
          );
        }
        if (r.legal_hold) {
          return (
            <span title={r.hold_reason}>
              <Badge tone="info">legal hold</Badge>
            </span>
          );
        }
        const days = daysUntil(r.expires_at);
        if (days === null) return <span className="text-xs text-slate-500">kept indefinitely</span>;
        return (
          <span className={days <= 7 ? 'text-xs font-medium text-amber-600 dark:text-amber-400' : 'text-xs text-slate-500 dark:text-neutral-400'}>
            {days <= 0 ? 'due for deletion' : `${days}d left`}
          </span>
        );
      },
    },
    {
      key: 'act',
      header: '',
      align: 'right',
      render: (r) => (
        <div className="flex justify-end gap-2">
          {r.playable ? (
            <Button size="sm" onClick={() => setPlaying(r)}>
              Play
            </Button>
          ) : (
            <span
              className="text-xs text-slate-400 dark:text-neutral-500"
              title={r.denial_reason ?? ''}
            >
              {r.status === 'stored' ? 'no access' : r.status}
            </span>
          )}
        </div>
      ),
    },
  ];

  const warnings = settings?.consent.warnings ?? [];

  return (
    <>
      <PageHeader
        title="Call recordings"
        subtitle={
          isPlainUser
            ? 'Recordings of your own calls'
            : `What is recorded at ${current?.name ?? 'this account'}, and how long it is kept`
        }
        actions={
          !isPlainUser &&
          canEdit && (
            <Button variant="primary" onClick={() => setShowSettings(true)}>
              Recording settings
            </Button>
          )
        }
      />

      {linked && (notThere || (one && !one.playable)) && (
        <p role="status" className="mb-4 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">
          {one?.denial_reason ?? 'The recording this link is about is not here: it was deleted, or it is not yours to hear.'}
        </p>
      )}

      {!isPlainUser && summary && (
        <div className="mb-6 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
          <StatTile
            label="Recordings held"
            value={number(summary.stored)}
            sub={`${megabytes(summary.bytes)} · ${duration(summary.seconds)} of audio`}
          />
          <StatTile
            label="Recording"
            value={MODE_LABEL[settings?.mode ?? 'off'] ?? '—'}
            tone={settings?.mode === 'off' ? undefined : 'good'}
            sub={
              settings?.announcement || settings?.beep
                ? 'Callers are told'
                : settings?.mode === 'off'
                  ? 'Individual extensions may still record'
                  : 'No announcement is played'
            }
          />
          <StatTile
            label="Expiring this week"
            value={number(summary.expiring_within_7_days)}
            tone={summary.expiring_within_7_days ? 'warning' : undefined}
            sub={
              settings?.retention_days
                ? `Retention is ${settings.retention_days} days`
                : 'Kept indefinitely'
            }
          />
          <StatTile
            label="Under legal hold"
            value={number(summary.on_hold)}
            sub={summary.on_hold ? 'Exempt from retention deletion' : 'Nothing is being preserved'}
          />
        </div>
      )}

      {warnings.length > 0 && (
        <Card className="mb-6 border-amber-300 dark:border-amber-800">
          <CardHeader
            title="Consent"
            subtitle="Recording law follows where the parties are, not where the platform is"
          />
          <div className="px-5 py-4">
            <ul className="space-y-2 text-sm text-amber-900 dark:text-amber-300">
              {warnings.map((w) => (
                <li key={w} className="flex gap-2">
                  <span aria-hidden>•</span>
                  <span>{w}</span>
                </li>
              ))}
            </ul>
            {settings && settings.consent.all_party_states.length > 0 && (
              <ul className="mt-3 space-y-0.5 text-xs text-slate-500 dark:text-neutral-400">
                {settings.consent.all_party_states.map((s) => (
                  <li key={s.state}>{s.statute}</li>
                ))}
              </ul>
            )}
            <p className="mt-3 text-xs text-slate-500 dark:text-neutral-400">
              This is a prompt to take advice, not advice. The states listed are worked out from the
              emergency locations registered against this account's devices.
            </p>
          </div>
        </Card>
      )}

      {/* Two views of the same table. The archive is not a different kind of
          recording -- it is the same rows, older, and stored somewhere that
          costs money -- so it is a filter with a price attached rather than a
          separate page that would drift out of step with this one. */}
      {!isPlainUser && (
        <div className="mb-4 flex flex-wrap gap-1 rounded-lg border border-slate-200 bg-white p-1 dark:border-neutral-800 dark:bg-neutral-900">
          {[
            { id: '', label: 'All recordings' },
            { id: 'archived', label: 'Archive' },
          ].map((t) => (
            <button
              key={t.id}
              onClick={() => setFilters((f) => ({ ...f, status: t.id }))}
              className={cx(
                'rounded-md px-3 py-1.5 text-sm font-medium transition',
                filters.status === t.id
                  ? 'bg-brand-600 text-white'
                  : 'text-slate-600 hover:bg-slate-100 dark:text-neutral-400 dark:hover:bg-neutral-800',
              )}
            >
              {t.label}
            </button>
          ))}
        </div>
      )}

      {filters.status === 'archived' && !isPlainUser && (
        <ArchiveCard params={params} canEdit={canEdit} isCustomer={isCustomer} />
      )}

      <Card className="mb-6">
        <div
          className={cx(
            'grid gap-3 border-b border-slate-200 p-4 sm:grid-cols-2 dark:border-neutral-800',
            isPlainUser ? 'lg:grid-cols-5' : 'lg:grid-cols-6',
          )}
        >
          <Field label="Search number">
            <Input
              value={filters.q}
              onChange={(e) => setFilters((f) => ({ ...f, q: e.target.value }))}
              placeholder="1001 or 216555"
            />
          </Field>
          {!isPlainUser && (
            <Field label="User">
              <Select
                value={filters.userId}
                onChange={(e) => setFilters((f) => ({ ...f, userId: e.target.value }))}
              >
                <option value="">Everyone</option>
                {people.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.name} ({p.recordings})
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Field label="Direction">
            <Select
              value={filters.direction}
              onChange={(e) => setFilters((f) => ({ ...f, direction: e.target.value }))}
            >
              <option value="">All</option>
              <option value="inbound">Inbound</option>
              <option value="outbound">Outbound</option>
              <option value="internal">Internal</option>
            </Select>
          </Field>
          <Field label="State">
            <Select value={filters.status} onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))}>
              <option value="">All</option>
              <option value="stored">Held</option>
              <option value="archived">Archived</option>
              <option value="deleted">Deleted</option>
              <option value="missing">File missing</option>
            </Select>
          </Field>
          <Field label="From">
            <Input type="date" value={filters.from} onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))} />
          </Field>
          <Field label="To">
            <Input type="date" value={filters.to} onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))} />
          </Field>
        </div>

        {isLoading ? (
          <LoadingBlock />
        ) : (
          <DataTable
            columns={columns}
            rows={rows}
            rowKey={(r) => r.id}
            dense
            empty={
              settings?.mode === 'off'
                ? 'Nothing recorded — this account is not recording calls'
                : 'No recordings match these filters'
            }
            paginate={{ ...paging, total }}
          />
        )}
      </Card>

      <p className="mt-4 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
        Every play and every download is written to the activity log with who did it — that log is the
        answer to "who has listened to this call". Deleting a recording removes the audio and keeps the
        row, so the record that a call was recorded and then destroyed survives the recording itself.
        {isCustomer &&
          (isPlainUser
            ? ' Only you and your account administrators can hear these.'
            : ' Your provider cannot listen to these unless you grant it in the settings above.')}
      </p>

      {shown && <PlayerModal key={shown.id} recording={shown} onClose={close} />}
      {showSettings && settings && (
        <SettingsModal settings={settings} onClose={() => setShowSettings(false)} />
      )}
    </>
  );
}

type Pause = { from: number | null; to: number | null; resumed: boolean; by: string; resumed_by: string };

/** As the player shows it. */
const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

/** "From 3:12 to 4:05, by line 1002 (phone key)", with what is not known left out. */
function pauseSentence(p: Pause) {
  const by = p.by ? `, by ${p.by}` : '';
  if (p.from === null) {
    return `Paused${by}. The portal could not hear the call end, so where in the recording is not known; the time of day is in the activity log.`;
  }
  const again = p.resumed && p.resumed_by && p.resumed_by !== p.by ? `; started again ${p.resumed_by === 'by itself' ? '' : 'by '}${p.resumed_by}` : '';
  return `From ${clock(p.from)} to ${p.to === null ? 'the end of the call' : clock(p.to)}${by}${again}`;
}

/**
 * Playback.
 *
 * The audio URL carries a token rather than a session, because an <audio>
 * element cannot send an Authorization header. The token is minted per open,
 * lasts two minutes and opens exactly this one recording — so the URL landing
 * in a log or a history entry is worth as little as possible.
 */
function PlayerModal({ recording, onClose }: { recording: Recording; onClose: () => void }) {
  const { canEdit } = useAuth();
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const audioRef = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    let cancelled = false;
    post(`/recordings/${recording.id}/playback-token`)
      .then((res: any) => {
        if (!cancelled) setSrc(`/api/recordings/${recording.id}/audio?token=${encodeURIComponent(res.token)}`);
      })
      .catch((err) => !cancelled && setError(err));
    return () => {
      cancelled = true;
    };
  }, [recording.id]);

  const invalidate = [['recordings'], ['recordings-summary']];

  const hold = useAction({
    request: (body: any) => put(`/recordings/${recording.id}/hold`, body),
    invalidate,
    success: (_d, vars: any) => (vars.legal_hold ? 'Recording placed under legal hold' : 'Legal hold released'),
  });

  const remove = useAction({
    request: () => del(`/recordings/${recording.id}`),
    invalidate,
    success: 'Recording deleted',
    onDone: onClose,
  });

  const [reason, setReason] = useState(recording.hold_reason ?? '');

  // The transcript, if one has been made: the list rows do not carry it, so
  // it is read from the recording itself. Empty for anybody who may not play
  // the recording -- the server leaves it out.
  const detail = useQuery({ queryKey: ['recording', recording.id], queryFn: () => api<any>(`/recordings/${recording.id}`) });
  const transcribe = useAction({
    request: () => post(`/recordings/${recording.id}/transcribe`),
    invalidate: [['recording', recording.id]],
    success: 'Transcript made',
  });

  // Downloading needs the same short-lived credential; the browser navigates
  // to it, so it cannot carry a header either.
  const download = async () => {
    try {
      const res = await fetch(`/api/recordings/${recording.id}/download`, {
        headers: { authorization: `Bearer ${getToken()}` },
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? 'Download failed');
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = `recording-${recording.id}.${recording.format}`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err);
    }
  };

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={`${phone(recording.src)} → ${phone(recording.dst)}`}
      description={`${dateTime(recording.started_at)} · ${duration(recording.duration)} · ${recording.direction}`}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button onClick={download}>Download</Button>
          {canEdit && !recording.legal_hold && (
            <Button
              variant={confirmDelete ? 'danger' : 'secondary'}
              disabled={remove.isPending}
              onClick={() => (confirmDelete ? remove.mutate(undefined) : setConfirmDelete(true))}
            >
              {remove.isPending ? 'Deleting…' : confirmDelete ? 'Delete permanently' : 'Delete'}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={error || hold.error || remove.error} />

        {src ? (
          <audio ref={audioRef} src={src} controls preload="metadata" className="w-full" />
        ) : (
          <LoadingBlock label="Preparing playback" />
        )}

        {detail.data?.pauses?.length > 0 && (
          <div className="rounded-lg border border-slate-200 p-3 text-sm dark:border-neutral-800">
            <p className="mb-1 font-medium text-slate-800 dark:text-neutral-200">Paused during the call</p>
            <ul className="space-y-1 text-slate-700 dark:text-neutral-300">
              {detail.data.pauses.map((p: Pause, i: number) => (
                <li key={i} className="tnum break-words">
                  {pauseSentence(p)}
                </li>
              ))}
            </ul>
            <p className="mt-2 text-xs text-slate-500 dark:text-neutral-400">
              Silence was recorded then, on purpose. The times are right to within a few seconds.
            </p>
          </div>
        )}

        {recording.playable !== false && (
          <div className="rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
            <p className="mb-2 text-sm font-medium text-slate-800 dark:text-neutral-200">Transcript</p>
            {detail.data?.transcript ? (
              <>
                <p className="whitespace-pre-wrap text-sm text-slate-700 dark:text-neutral-300">{detail.data.transcript}</p>
                <p className="mt-2 text-xs text-slate-500 dark:text-neutral-400">
                  Made by {detail.data.transcribed_by || 'the platform'} · machine transcription, check anything that matters against the audio
                </p>
              </>
            ) : (
              <>
                <p className="mb-2 text-xs text-slate-500 dark:text-neutral-400">
                  Sends this recording to the platform's transcription service and keeps the text here. Only where your
                  account has turned transcripts on.
                </p>
                <Button size="sm" disabled={transcribe.isPending} onClick={() => transcribe.mutate(undefined)}>
                  {transcribe.isPending ? 'Transcribing…' : 'Make a transcript'}
                </Button>
                {transcribe.error && <ErrorNote error={transcribe.error} />}
              </>
            )}
            {detail.data?.transcribe_note && (
              <p className="mt-2 text-xs text-slate-500 dark:text-neutral-400">{detail.data.transcribe_note}</p>
            )}
          </div>
        )}

        {confirmDelete && (
          <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
            The audio is deleted permanently. The record that this call was recorded, and that you
            deleted it, stays in the activity log.
          </p>
        )}

        <dl className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-3">
          <div>
            <dt className="text-slate-500 dark:text-neutral-400">Extension</dt>
            <dd className="tnum text-slate-800 dark:text-neutral-200">
              {recording.extension_number || '—'}
              {recording.user_name && ` · ${recording.user_name}`}
            </dd>
          </div>
          <div>
            <dt className="text-slate-500 dark:text-neutral-400">Notice given</dt>
            <dd className="text-slate-800 dark:text-neutral-200">
              {recording.consent === 'none' ? 'none' : recording.consent.replace('+', ' + ')}
            </dd>
          </div>
          <div>
            <dt className="text-slate-500 dark:text-neutral-400">Deleted after</dt>
            <dd className="text-slate-800 dark:text-neutral-200">
              {recording.legal_hold
                ? 'held indefinitely'
                : recording.expires_at
                  ? dateTime(recording.expires_at)
                  : 'kept indefinitely'}
            </dd>
          </div>
          <div className="col-span-2 sm:col-span-3">
            <dt className="text-slate-500 dark:text-neutral-400">SHA-256</dt>
            {/* Kept so a copy that has left here can be shown to be unedited. */}
            <dd className="break-all font-mono text-[11px] text-slate-600 dark:text-neutral-400">
              {recording.sha256 || '—'}
            </dd>
          </div>
        </dl>

        {canEdit && (
          <div className="rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
            <p className="mb-2 text-sm font-medium text-slate-800 dark:text-neutral-200">Legal hold</p>
            {recording.legal_hold ? (
              <>
                <p className="mb-2 text-xs text-slate-600 dark:text-neutral-400">
                  Preserved: {recording.hold_reason}
                </p>
                <Button size="sm" disabled={hold.isPending} onClick={() => hold.mutate({ legal_hold: false })}>
                  Release hold
                </Button>
              </>
            ) : (
              <div className="flex gap-2">
                <Input
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="Why this must be preserved"
                />
                <Button
                  size="sm"
                  disabled={hold.isPending || !reason.trim()}
                  onClick={() => hold.mutate({ legal_hold: true, reason })}
                >
                  Place hold
                </Button>
              </div>
            )}
            <p className="mt-2 text-xs text-slate-500 dark:text-neutral-400">
              A held recording is exempt from retention and cannot be deleted until the hold is released.
            </p>
          </div>
        )}
      </div>
    </Modal>
  );
}

/** Free on every phone: nothing the switch listens for during a call begins with it. */
const SUGGESTED_PAUSE_KEY = '*7';

function SettingsModal({ settings, onClose }: { settings: Settings; onClose: () => void }) {
  const { isCustomer } = useAuth();
  const { params } = useTenantScope();
  const [form, setForm] = useState({
    mode: settings.mode,
    consent_mode: settings.consent_mode,
    announcement: Boolean(settings.announcement),
    beep: Boolean(settings.beep),
    on_demand: settings.on_demand ?? 'on',
    on_demand_code: settings.on_demand_code ?? '*3',
    retention_days: settings.retention_days,
    allow_provider_playback: Boolean(settings.allow_provider_playback),
    pause_allowed: Boolean(settings.pause_allowed),
    pause_code: settings.pause_code ?? '',
    pause_resume_minutes: settings.pause_resume_minutes ?? 0,
    transcription_allowed: Boolean(settings.transcription_allowed),
  });
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));

  const save = useAction({
    request: (body: any) => put(`/recordings/settings${qs(params)}`, body),
    invalidate: [['recording-settings'], ['recordings'], ['recordings-summary'], ['extensions']],
    success: (d: any) =>
      d.recordings_requeued
        ? `Saved — retention re-applied to ${d.recordings_requeued} existing recordings`
        : 'Recording settings saved',
    onDone: onClose,
  });

  const sweep = useAction({
    request: () => post(`/recordings/sweep${qs(params)}`),
    invalidate: [['recordings'], ['recordings-summary']],
    success: (d: any) => `Deleted ${d.removed} expired recording(s); ${d.held} skipped for legal hold`,
  });

  const recordingSomething = form.mode !== 'off';
  const silent = recordingSomething && !form.announcement && !form.beep;

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title="Recording settings"
      description="What is recorded, what callers are told, and how long it is kept"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button disabled={sweep.isPending} onClick={() => sweep.mutate(undefined)}>
            {sweep.isPending ? 'Running…' : 'Run retention now'}
          </Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(form)}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error || sweep.error} />

        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Record"
            hint="The account default. An extension set to something other than 'follow the account' overrides this."
          >
            <Select value={form.mode} onChange={(e) => set({ mode: e.target.value })}>
              <option value="off">Nothing</option>
              <option value="inbound">Inbound calls</option>
              <option value="outbound">Outbound calls</option>
              <option value="all">Every call</option>
            </Select>
          </Field>
          <Field
            label="Keep recordings for"
            hint="Deleted automatically once past this age, unless under legal hold"
          >
            <Select
              value={String(form.retention_days)}
              onChange={(e) => set({ retention_days: Number(e.target.value) })}
            >
              {/* A stored value outside this list -- set through the API --
                  gets its own option, so the control never quietly shows a
                  different retention from the one in force. */}
              {!RETENTION_CHOICES.some(([d]) => d === form.retention_days) && (
                <option value={String(form.retention_days)}>
                  {form.retention_days} {form.retention_days === 1 ? 'day' : 'days'}
                </option>
              )}
              {RETENTION_CHOICES.map(([days, label]) => (
                <option key={days} value={String(days)}>
                  {label}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <div className="space-y-3 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
          <p className="text-sm font-medium text-slate-800 dark:text-neutral-200">Telling people</p>
          <Toggle
            checked={form.announcement}
            onChange={(v) => set({ announcement: v })}
            label="Play an announcement before the call connects"
          />
          <Toggle
            checked={form.beep}
            onChange={(v) => set({ beep: v })}
            label="Sound a periodic beep while recording"
          />
          <Field
            label="Consent standard"
            hint="All-party is lawful everywhere; one-party is not enough in around a dozen states"
          >
            <Select value={form.consent_mode} onChange={(e) => set({ consent_mode: e.target.value })}>
              <option value="all_party">Every party must be told</option>
              <option value="one_party">One party is enough</option>
            </Select>
          </Field>

          {silent && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
              Calls will be recorded with nothing told to either party. Federal law allows this where one
              party consents, but around a dozen states require every party to agree — and an interstate
              call is judged by the stricter end.
              {settings.consent.all_party_states.length > 0 && (
                <>
                  {' '}
                  This account has devices registered in{' '}
                  {settings.consent.all_party_states.map((s) => s.state).join(', ')}.
                </>
              )}
            </p>
          )}
        </div>

        <div className="space-y-3 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
          <p className="text-sm font-medium text-slate-800 dark:text-neutral-200">
            Recording a call as it happens
          </p>
          <Toggle
            checked={form.on_demand === 'on'}
            onChange={(v) => set({ on_demand: v ? 'on' : 'off' })}
            label="Let people start recording a call part-way through"
          />
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            For the call that turned difficult, or the one where somebody started reading out an account
            number — the calls a standing policy cannot anticipate. Both parties hear a tone when it
            starts and another when it stops, and that is not optional: everything said before the key
            press is neither recorded nor announced, so the recording has to announce itself.
          </p>
          {form.on_demand === 'on' && (
            <>
              <Field
                label="Feature code"
                hint="Dialled during the call to start recording, and again to stop. Also a button on the live calls page."
              >
                <Input
                  value={form.on_demand_code}
                  onChange={(e) => set({ on_demand_code: e.target.value })}
                  placeholder="*3"
                  className="max-w-[10rem] tnum"
                />
              </Field>
              <p className="text-xs text-slate-500 dark:text-neutral-400">
                Never offered to the outside party, and never on a call already being recorded — the
                code toggles, so somebody who could start a recording there could also stop one. An
                extension set to <strong>never record</strong> is excluded from this as well.
              </p>
            </>
          )}
        </div>

        <div className="space-y-3 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
          <p className="text-sm font-medium text-slate-800 dark:text-neutral-200">Pausing</p>
          <Toggle
            checked={form.pause_allowed}
            // Switched on for the first time, it comes with a key: the button
            // on Live calls is no use to somebody holding a phone.
            onChange={(v) => set({ pause_allowed: v, ...(v && !settings.pause_allowed && !form.pause_code ? { pause_code: SUGGESTED_PAUSE_KEY } : {}) })}
            label="Let people pause a recording during a call"
          />
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            For a card number or anything else that should not be kept. Pause and Resume appear on Live calls for a call
            being recorded; silence is recorded while paused, so the file still runs the length of the call. Every pause
            is in the activity log, and shown on the recording. Leave it off if you record calls because a regulator
            requires every second.
          </p>
          {form.pause_allowed && (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field
                  label="Key to press on the phone"
                  hint="Pressed during the call to pause, and again to start recording again. Empty for no key."
                >
                  <Input
                    value={form.pause_code}
                    onChange={(e) => set({ pause_code: e.target.value })}
                    placeholder={`None (${SUGGESTED_PAUSE_KEY} is free)`}
                    className="tnum sm:max-w-[12rem]"
                  />
                </Field>
                <Field
                  label="Start recording again by itself"
                  hint="In case somebody forgets. It may start while a card number is still being read out."
                >
                  <Select
                    value={String(form.pause_resume_minutes)}
                    onChange={(e) => set({ pause_resume_minutes: Number(e.target.value) })}
                  >
                    {[...new Set([0, 1, 2, 3, 5, 10, 15, 30, form.pause_resume_minutes])].sort((a, b) => a - b).map((m) => (
                      <option key={m} value={String(m)}>
                        {m === 0 ? 'Never' : `After ${m} ${m === 1 ? 'minute' : 'minutes'}`}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
              {form.pause_code.trim() && (
                <p className="text-xs text-slate-500 dark:text-neutral-400">
                  Whoever pressed it hears a falling tone when the recording is paused, a rising tone when it is recording
                  again, and an error tone when nothing was changed: wait for the falling tone before the card number is
                  read out. The other person is not told and never has the key. Some conference services use codes like *6
                  and *7 themselves; those keys no longer reach them from your phones. It works on calls started a minute
                  or so after you save. It does nothing, and no tone is heard, on a call picked up from a parking slot
                  or in a conference room: for a parked call, use Pause recording on Live calls.
                </p>
              )}
            </>
          )}
        </div>

        <div className="rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
          <p className="mb-2 text-sm font-medium text-slate-800 dark:text-neutral-200">Transcripts</p>
          <Toggle
            checked={form.transcription_allowed}
            onChange={(v) => set({ transcription_allowed: v })}
            label="Let people make a transcript of a recording"
          />
          <p className="mt-2 text-xs text-slate-500 dark:text-neutral-400">
            Off by default. A transcript is made only when somebody who may play the recording asks for one, by sending
            the audio to the platform's transcription service. Not available on an account holding health information
            unless the platform has an agreement with that service.
          </p>
          {settings.transcribe_note && (
            <p className="mt-2 text-xs text-slate-500 dark:text-neutral-400">{settings.transcribe_note}</p>
          )}
        </div>

        <div className="rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
          <p className="mb-2 text-sm font-medium text-slate-800 dark:text-neutral-200">
            Provider access
          </p>
          {isCustomer ? (
            <>
              <Toggle
                checked={form.allow_provider_playback}
                onChange={(v) => set({ allow_provider_playback: v })}
                label="Let our provider listen to these recordings"
              />
              <p className="mt-2 text-xs text-slate-500 dark:text-neutral-400">
                Off by default. These recordings contain your own customers, who agreed to be recorded by
                you and not by your supplier. Turn it on only while somebody is helping you with a specific
                problem. Whoever listens is named in the activity log either way.
              </p>
            </>
          ) : (
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              {settings.allow_provider_playback
                ? 'This account has granted you access to its call audio. Every recording you play is logged against your name.'
                : 'This account has not granted access to its call audio, so you can see that recordings exist but not hear them. Only the account itself can change this.'}
            </p>
          )}
        </div>
      </div>
    </Modal>
  );
}


/**
 * The archive: what is in it, what it costs, and how long it is kept.
 *
 * The cost is shown here rather than first appearing on an invoice. Usage
 * billing a customer cannot check before the bill arrives is an argument
 * waiting to happen, and the argument is always about a number they had no way
 * to see.
 */
function ArchiveCard({
  params, canEdit, isCustomer,
}: { params: any; canEdit: boolean; isCustomer: boolean }) {
  const key = ['archive-usage', params];
  const { data, isLoading } = useQuery({
    queryKey: key,
    queryFn: () => api<any>(`/recordings/archive/usage${qs(params)}`),
  });

  const [form, setForm] = useState<any>(null);

  const save = useAction({
    request: (body: any) => put(`/recordings/archive/settings${qs(params)}`, body),
    invalidate: [key, ['recordings'], ['recordings-summary']],
    success: 'Archive settings saved',
    onDone: () => setForm(null),
  });

  if (isLoading || !data) return null;
  const f = form ?? data;
  const set = (p: any) => setForm({ ...f, ...p });

  return (
    <Card className="mb-4">
      <CardHeader
        title="Recording archive"
        subtitle="Recordings past their retention date, kept instead of deleted"
      />
      <div className="space-y-4 p-5">
        <ErrorNote error={save.error} />

        <div className="grid gap-4 sm:grid-cols-4">
          {[
            ['Recordings held', number(data.files)],
            ['Storage used', `${data.gb.toFixed(2)} GB`],
            [
              'Monthly cost',
              data.priced ? money(data.monthly_cents) : 'not priced',
              data.priced ? undefined : 'Ask your provider what the archive costs before relying on it',
            ],
            [
              'Kept for',
              data.retention_days ? `${data.retention_days} days` : 'indefinitely',
              data.retention_days ? undefined : 'Nothing is ever removed from the archive on a schedule',
            ],
          ].map(([label, value, note]: any) => (
            <div key={label}>
              <p className="text-xs text-slate-500 dark:text-neutral-400">{label}</p>
              <p className="mt-0.5 text-lg font-semibold tabular-nums text-slate-900 dark:text-neutral-100">
                {value}
              </p>
              {note && <p className="mt-0.5 text-xs text-amber-600 dark:text-amber-400">{note}</p>}
            </div>
          ))}
        </div>

        <div className="border-t border-slate-200 pt-4 dark:border-neutral-800">
          <label className="flex cursor-pointer items-start gap-2.5">
            <input
              type="checkbox"
              checked={!!f.enabled}
              disabled={!canEdit}
              onChange={(e) => set({ archive_enabled: e.target.checked, enabled: e.target.checked })}
              className="mt-0.5 h-4 w-4 rounded border-slate-300 text-brand-600"
            />
            <span>
              <span className="text-sm font-medium text-slate-900 dark:text-neutral-100">
                Keep recordings past their retention date
              </span>
              <span className="mt-0.5 block text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
                Off, a recording that reaches its retention date is deleted, as it is today. On, it moves to
                long-term storage instead — still playable, still searchable, and charged monthly for what it
                takes up.
              </span>
            </span>
          </label>

          {!!f.enabled && (
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <Field
                label="Remove from the archive after"
                hint="0 keeps everything forever, which is a real answer for a regulator and an expensive one"
              >
                <Select
                  value={String(f.retention_days ?? 0)}
                  disabled={!canEdit}
                  onChange={(e) =>
                    set({ archive_retention_days: Number(e.target.value), retention_days: Number(e.target.value) })
                  }
                >
                  <option value="0">Never</option>
                  <option value="365">A year</option>
                  <option value="730">Two years</option>
                  <option value="1095">Three years</option>
                  <option value="2555">Seven years</option>
                </Select>
              </Field>

              {/* The price is what the account is charged, so the account does
                  not set it. Switching the archive on is theirs; what it costs
                  is their provider's. */}
              {!isCustomer && (
                <Field label="Price per GB per month" hint="What this account is charged. 0 means nobody has priced it.">
                  <Input
                    type="number"
                    value={f.price_cents_per_gb ?? 0}
                    onChange={(e) =>
                      set({
                        archive_price_cents_per_gb: Number(e.target.value),
                        price_cents_per_gb: Number(e.target.value),
                      })
                    }
                  />
                </Field>
              )}
            </div>
          )}

          {canEdit && form && (
            <Button
              className="mt-3"
              variant="primary"
              disabled={save.isPending}
              onClick={() =>
                save.mutate({
                  archive_enabled: f.enabled,
                  archive_retention_days: f.retention_days,
                  ...(isCustomer ? {} : { archive_price_cents_per_gb: f.price_cents_per_gb }),
                })
              }
            >
              {save.isPending ? 'Saving…' : 'Save archive settings'}
            </Button>
          )}
        </div>

        <p className="text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
          Archived audio plays from this page like anything else. Restoring one moves it back to the live
          store and clears its retention date, so it will not be swept straight back.
        </p>
      </div>
    </Card>
  );
}
