import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, getToken, qs } from '../lib/api';
import { useTenantScope } from '../lib/tenant';
import { del, post, put, useAction } from '../lib/hooks';
import { decodeToWav, toBase64 } from '../lib/record-wav';
import { duration } from '../lib/format';
import { Badge, Button, ErrorNote, Field, Input, Select } from './ui';

export type MediaRow = {
  id: number;
  kind: 'prompt' | 'moh';
  name: string;
  original_name: string;
  seconds: number;
  present: boolean;
  used_by: { type: string; id: number; label: string }[];
  created_at: string;
};

export type MediaProblem = { field: string; label: string; value: string; problem: string };

const KIND_LABEL = { prompt: 'Prompt', moh: 'Hold music' } as const;

/** The account's uploads, shared by every picker on a page. */
export function useMedia(params?: Record<string, any>) {
  const scope = useTenantScope();
  const p = params ?? scope.params;
  return useQuery({
    queryKey: ['media', p],
    queryFn: () => api<{ data: MediaRow[]; limits: any }>(`/media${qs(p)}`, { envelope: true }),
    enabled: params ? true : scope.ready,
  });
}

/**
 * Choosing a prompt or hold music by what was uploaded, rather than typing a
 * name that may not exist. A sound or class already on the switch is kept
 * as an option, and "Another sound on the switch" still lets one be typed.
 */
export function MediaPicker({
  kind, value, onChange, noneLabel, params,
}: {
  kind: 'prompt' | 'moh';
  value: string;
  onChange: (v: string) => void;
  noneLabel?: string;
  params?: Record<string, any>;
}) {
  const { data } = useMedia(params);
  const rows = (data?.data ?? []).filter((m) => m.kind === kind);
  const v = value ?? '';
  const uploaded = v.startsWith(`${kind}:`);
  const known = rows.some((m) => `${kind}:${m.name}` === v);
  const [typing, setTyping] = useState(Boolean(v) && !uploaded && !(kind === 'moh' && v === 'default'));
  const none = kind === 'moh' ? 'default' : '';

  return (
    <div className="space-y-2">
      <Select
        aria-label={kind === 'moh' ? 'Music' : 'Recording'}
        value={typing ? '__other' : v || none}
        onChange={(e) => {
          if (e.target.value === '__other') return setTyping(true);
          setTyping(false);
          onChange(e.target.value);
        }}
      >
        <option value={none}>{noneLabel ?? (kind === 'moh' ? 'The switch’s default music' : 'None')}</option>
        {rows.map((m) => (
          <option key={m.id} value={`${kind}:${m.name}`}>
            {m.name}
            {m.present ? '' : ' — file missing'}
          </option>
        ))}
        {uploaded && !known && <option value={v}>{v.slice(kind.length + 1)} — not uploaded</option>}
        <option value="__other">Another sound on the switch…</option>
      </Select>
      {typing && (
        <Input
          value={uploaded ? '' : v}
          onChange={(e) => onChange(e.target.value)}
          placeholder={kind === 'moh' ? 'class name, e.g. default' : 'sound name without extension, e.g. custom/welcome'}
        />
      )}
    </div>
  );
}

/** What a queue, a menu or the account names that is no longer there. */
export function MediaProblems({ problems }: { problems?: MediaProblem[] }) {
  if (!problems?.length) return null;
  return (
    <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
      <p className="font-medium">Broken sound file{problems.length > 1 ? 's' : ''}</p>
      <ul className="mt-1 list-disc pl-5">
        {problems.map((p) => (
          <li key={p.field}>
            {p.label}: {p.problem} Callers hear the {p.field === 'music_class' || p.field === 'moh_class' ? 'default music' : 'rest of the call without it'} until it is fixed.
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Plays an upload through the portal's own authenticated route. */
function PlayButton({ id }: { id: number }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState('');
  const load = async () => {
    setError('');
    const res = await fetch(`/api/media/${id}/audio`, { headers: { authorization: `Bearer ${getToken()}` } });
    if (!res.ok) return setError('The file is missing on the server.');
    setUrl(URL.createObjectURL(await res.blob()));
  };
  if (url) return <audio src={url} controls autoPlay className="h-8 max-w-56" />;
  return (
    <span className="inline-flex items-center gap-2">
      <Button size="sm" onClick={load}>
        Play
      </Button>
      {error && <span className="text-xs text-red-600 dark:text-red-400">{error}</span>}
    </span>
  );
}

/**
 * The account's hold music and prompts: upload, listen, delete, and the two
 * account-wide choices (music for calls put on hold, an after-hours
 * announcement).
 */
export function MediaLibrary({ params, canEdit }: { params: Record<string, any>; canEdit: boolean }) {
  const { data, isPending } = useMedia(params);
  const rows = data?.data ?? [];
  const limits = data?.limits;
  const [kind, setKind] = useState<'prompt' | 'moh'>('prompt');
  const [name, setName] = useState('');
  const [replace, setReplace] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const settings = useQuery({
    queryKey: ['media-settings', params],
    queryFn: () => api<{ moh_class: string; after_hours_prompt: string; media_problems: MediaProblem[] }>(`/media/settings${qs(params)}`),
  });

  const upload = useAction({
    request: async () => {
      const file = fileRef.current?.files?.[0];
      if (!file) throw new Error('Choose a file to upload.');
      // Converted in the browser where it can be, so an MP3 or M4A works
      // whether or not the server has a converter; the server converts again
      // either way and refuses anything that is not audio.
      const wav = await decodeToWav(file).catch(() => null);
      const data = await toBase64(wav ?? file);
      return post(`/media${qs(params)}`, { kind, name: name || file.name.replace(/\.[^.]+$/, ''), filename: wav ? 'upload.wav' : file.name, data, replace });
    },
    invalidate: [['media'], ['media-settings']],
    success: (d: any) => `Uploaded "${d.name}"`,
    onDone: () => {
      setName('');
      if (fileRef.current) fileRef.current.value = '';
    },
  });
  const remove = useAction({
    request: (id: number) => del(`/media/${id}${qs(params)}`),
    invalidate: [['media'], ['media-settings'], ['queue'], ['queues']],
    success: (d: any) =>
      d?.now_broken?.length ? `Deleted. Now broken: ${d.now_broken.map((u: any) => u.label).join(', ')}` : 'Deleted',
    tone: (d: any) => (d?.now_broken?.length ? 'warning' : 'good'),
  });
  const saveSettings = useAction({
    request: (body: any) => put(`/media/settings${qs(params)}`, body),
    invalidate: [['media-settings'], ['media']],
    success: 'Saved',
  });

  return (
    <div className="space-y-5 p-5">
      <ErrorNote error={upload.error || remove.error || saveSettings.error} />
      {settings.data && (
        <div className="space-y-3">
          <MediaProblems problems={settings.data.media_problems} />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Music when a call is put on hold" hint="Played by every phone on the account">
              <MediaPicker kind="moh" params={params} value={settings.data.moh_class || 'default'}
                onChange={(v) => canEdit && saveSettings.mutate({ moh_class: v === 'default' ? '' : v })} />
            </Field>
            <Field label="Announcement after hours" hint="Played once before after-hours routing, if any is set">
              <MediaPicker kind="prompt" params={params} value={settings.data.after_hours_prompt}
                onChange={(v) => canEdit && saveSettings.mutate({ after_hours_prompt: v })} />
            </Field>
          </div>
        </div>
      )}

      {canEdit && (
        <div className="flex flex-wrap items-end gap-3 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
          <Field label="What it is" className="w-40">
            <Select value={kind} onChange={(e) => setKind(e.target.value as any)}>
              <option value="prompt">Prompt</option>
              <option value="moh">Hold music</option>
            </Select>
          </Field>
          <Field label="Name" className="min-w-40 flex-1" hint="Letters, numbers and hyphens">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. main-greeting" />
          </Field>
          <Field label="File" className="min-w-56 flex-1"
            hint={`WAV, MP3 or M4A, up to ${limits ? Math.round(limits.max_upload_bytes / 1024 / 1024) : 12} MB; prompts up to 5 minutes, music up to 20`}>
            <input ref={fileRef} type="file" accept="audio/*,.wav,.mp3,.m4a,.ogg,.flac"
              className="block w-full text-sm text-slate-700 file:mr-3 file:rounded-md file:border-0 file:bg-slate-100 file:px-3 file:py-1.5 file:text-sm dark:text-neutral-300 dark:file:bg-neutral-800 dark:file:text-neutral-200" />
          </Field>
          <label className="flex items-center gap-2 pb-2 text-sm text-slate-700 dark:text-neutral-300">
            <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
            Replace one with this name
          </label>
          <Button variant="primary" disabled={upload.isPending} onClick={() => upload.mutate(undefined)}>
            {upload.isPending ? 'Uploading…' : 'Upload'}
          </Button>
        </div>
      )}

      {isPending ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-slate-500 dark:text-neutral-400">Nothing uploaded yet. Queues and menus use the switch&apos;s own sounds until you add some.</p>
      ) : (
        <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-neutral-800 dark:border-neutral-800">
          {rows.map((m) => (
            <li key={m.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-slate-800 dark:text-neutral-200">
                  {m.name} <Badge tone="neutral">{KIND_LABEL[m.kind]}</Badge>{' '}
                  {!m.present && <Badge tone="critical">file missing</Badge>}
                </p>
                <p className="text-xs text-slate-500 dark:text-neutral-400">
                  {duration(m.seconds)}
                  {m.original_name ? ` · from ${m.original_name}` : ''}
                  {m.used_by.length ? ` · used by ${m.used_by.map((u) => u.label).join(', ')}` : ' · not used yet'}
                </p>
              </div>
              {m.present && <PlayButton id={m.id} />}
              {canEdit && (
                <Button needs="DELETE /api/media/:id" size="sm" disabled={remove.isPending} onClick={() => remove.mutate(m.id)}>
                  Delete
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
