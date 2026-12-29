import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError, qs } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { NOT_911 } from '../../lib/chat';
import { fileSize } from '../../lib/chat-text';
import { put, useAction } from '../../lib/hooks';
import { may } from '../../lib/may';
import { Button, Card, CardHeader, ErrorNote, Field, Modal, Select, Toggle, useToast } from '../ui';
import { ChatRecords } from './records';

type ChatSettings = { allowed: boolean; enabled: boolean; on: boolean; edit_minutes: number; user_delete: boolean; who_creates: 'everyone' | 'admins'; bytes: number; phone_notices: boolean; files: boolean; file_bytes: number; storage_mb: number; retention_days: number };

const KEEP: [number, string][] = [[0, 'Until somebody deletes them'], [30, 'For 30 days'], [90, 'For 90 days'], [180, 'For 180 days'], [365, 'For a year'], [1095, 'For 3 years'], [2190, 'For 6 years'], [2555, 'For 7 years']];
const EDIT: [number, string][] = [[0, 'Never'], [5, 'For 5 minutes'], [60, 'For an hour'], [1440, 'For a day'], [10_080, 'For a week'], [525_600, 'For a year']];
/** How much the platform gives for files. */
const ROOM: [number, string][] = [[1024, '1 GB'], [5120, '5 GB'], [10_240, '10 GB'], [25_600, '25 GB'], [51_200, '50 GB'], [102_400, '100 GB']];

function useChatSettings(tenantId: number) {
  const { isCustomer } = useAuth();
  const scoped = isCustomer ? '' : qs({ tenantId });
  return { scoped, key: ['chat', 'settings', tenantId], ...useQuery({ queryKey: ['chat', 'settings', tenantId], queryFn: () => api<ChatSettings>(`/chat/settings${scoped}`) }) };
}

/** Whether an account may have chat at all: the platform's to say, on its own page and on the account's settings. */
export function ChatAllowed({ tenantId }: { tenantId: number }) {
  const { data, scoped, key, error } = useChatSettings(tenantId);
  const save = useAction({
    request: (allowed: boolean) => put(`/chat/platform${scoped}`, { allowed }),
    invalidate: [key],
    success: (d: ChatSettings) => (d.allowed ? 'Available. An administrator of the account turns it on under Settings, Calls' : 'Not available any more. What was written is kept'),
  });
  const room = useAction({ request: (storage_mb: number) => put(`/chat/platform${scoped}`, { storage_mb }), invalidate: [key], success: 'Saved' });
  if (error) return <ErrorNote error={error} />;
  return (
    <div className="space-y-1.5">
      <ErrorNote error={save.error || room.error} />
      <Toggle
        needs="PUT /api/chat/platform"
        label="Team chat may be used on this account"
        checked={Boolean(data?.allowed)}
        disabled={!data || save.isPending}
        onChange={(v) => save.mutate(v)}
      />
      {data?.allowed && (
        <Field label="Room for files" hint={`${fileSize(data.file_bytes)} of it used. When it is full, messages without a file still work.`} className="max-w-xs" needs="PUT /api/chat/platform">
          <Select value={data.storage_mb} disabled={room.isPending} onChange={(e) => room.mutate(Number(e.target.value))}>
            {!ROOM.some(([n]) => n === data.storage_mb) && <option value={data.storage_mb}>{fileSize(data.storage_mb * 1024 * 1024)}</option>}
            {ROOM.map(([n, said]) => <option key={n} value={n}>{said}</option>)}
          </Select>
        </Field>
      )}
      <p className="text-xs text-slate-500 dark:text-neutral-400">
        {data?.allowed ? (data.enabled ? 'The account has it turned on.' : 'The account has not turned it on.') : 'Nothing on the account mentions it until it is available.'}{' '}
        Neither you nor a reseller can open a conversation here. Setting somebody a new password and signing in as them would show what they can
        read: they are told by email, and it is in the activity log. So would setting up single sign-on for the account and signing in through it
        as somebody without an authenticator: that person is not told, but every other administrator of the account is emailed at once that you
        set it up or changed it. So they are when you make somebody an administrator there, and when an administrator asks for a copy of chat.
        How long it is kept, legal holds and copies of it are the account’s own to
        set, under Settings, Calls. You can place a hold there too.
      </p>
    </div>
  );
}

/** The account's own settings for chat. Drawn for a customer only once it is available to them. */
export function ChatSettingsCard({ tenantId, className }: { tenantId: number; className?: string }) {
  const { user, isPlatform, isSuper } = useAuth();
  const mine = user?.role === 'customer_admin';
  const { data, error, key } = useChatSettings(tenantId);
  const [asking, setAsking] = useState(false);
  const save = useAction({
    request: (body: Partial<ChatSettings>) => put('/chat/settings', body),
    invalidate: [key, ['chat', 'me'], ['chat', 'list'], ['presence'], ['presence-settings', tenantId]],
    success: (d: ChatSettings, body) => (body.enabled === undefined ? 'Saved' : d.enabled ? 'Chat is on. It is in the menu' : 'Chat is off. What was written is kept'),
    onDone: () => setAsking(false),
  });
  if (!isPlatform && !data?.allowed && !(mine && data?.bytes)) return null;
  return (
    <Card className={className}>
      <CardHeader title="Team chat" subtitle="People on the account write to each other, one to one, in groups and in channels" />
      <div className="space-y-4 p-5 text-sm text-slate-700 dark:text-neutral-300">
        <ErrorNote error={error || save.error} />
        {isPlatform && <ChatAllowed tenantId={tenantId} />}
        {data?.allowed && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 dark:border-neutral-800 dark:bg-neutral-900">
              <p className="min-w-0 flex-1 basis-64">
                It is <strong>{data.enabled ? 'on' : 'off'}</strong>. For everybody on the account who can sign in to this portal.
                Somebody who has the phone app and nothing else needs a web page of their own first (Settings, Calls).
              </p>
              {mine && !asking && (
                <Button variant={data.enabled ? 'secondary' : 'primary'} disabled={save.isPending} onClick={() => (data.enabled ? setAsking(true) : save.mutate({ enabled: true }))}>
                  {data.enabled ? 'Turn it off' : 'Turn on chat'}
                </Button>
              )}
              {asking && (
                <span className="flex flex-wrap items-center gap-2">
                  It closes for everybody at once.
                  <Button size="sm" variant="danger" disabled={save.isPending} onClick={() => save.mutate({ enabled: false })}>Turn it off</Button>
                  <Button size="sm" onClick={() => setAsking(false)}>Leave it on</Button>
                </span>
              )}
            </div>
            <p className="font-medium">{NOT_911}</p>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="People may change what they wrote">
                <Select value={data.edit_minutes} disabled={!mine || save.isPending} onChange={(e) => save.mutate({ edit_minutes: Number(e.target.value) })}>
                  {!EDIT.some(([n]) => n === data.edit_minutes) && <option value={data.edit_minutes}>For {data.edit_minutes} minutes</option>}
                  {EDIT.map(([n, said]) => <option key={n} value={n}>{said}</option>)}
                </Select>
              </Field>
              <Field label="Who may start a channel">
                <Select value={data.who_creates} disabled={!mine || save.isPending} onChange={(e) => save.mutate({ who_creates: e.target.value as ChatSettings['who_creates'] })}>
                  <option value="everyone">Everybody</option>
                  <option value="admins">Administrators only</option>
                </Select>
              </Field>
            </div>
            <KeepFor data={data} mine={mine} saved={key} />
            <Toggle label="People may delete their own messages" checked={data.user_delete} disabled={!mine || save.isPending} onChange={(v) => save.mutate({ user_delete: v })} />
            <div className="space-y-1">
              <Toggle label="People may send files" checked={data.files} disabled={!mine || save.isPending} onChange={(v) => save.mutate({ files: v })} />
              <p className="text-xs text-slate-500 dark:text-neutral-400">
                Up to 25 MB each. {fileSize(data.file_bytes)} of {fileSize(data.storage_mb * 1024 * 1024)} used. Programs are refused, and nothing else is checked: there is no
                virus scan. Turned off, the files that are here can still be opened.
              </p>
            </div>
            <div className="space-y-1">
              <Toggle label="The phone app says when there is a message" checked={data.phone_notices} disabled={!mine || save.isPending} onChange={(v) => save.mutate({ phone_notices: v })} />
              <p className="text-xs text-slate-500 dark:text-neutral-400">
                Who wrote, or in which channel somebody was called by name, and never what was written. That much passes through Apple or Google. Only to
                somebody who is not at the portal, and not while they are on do not disturb. The app has to be recent enough to know of chat.
              </p>
            </div>
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              A conversation is read by the people in it. {mine ? 'You do not see one you are not in, except in a copy you ask for below, and your phone company has no page that opens one.' : 'It cannot be opened from here.'}{' '}
              Whoever can give somebody a new password, here or at your phone company, could sign in as them and read what they can; that person is
              told by email, and it is in the activity log. Whoever can set up single sign-on for the account, here or at your phone company, could sign in
              through it as anybody without an authenticator. That person is not told; when it is set up, changed or switched off, every other
              administrator is emailed at once who it was, and so they are when somebody is made an administrator here. Messages and files are encrypted where they are kept. The messages take {fileSize(data.bytes)} at the moment. The names
              and topics of groups and channels are not encrypted.
            </p>
          </>
        )}
        {/* Also where chat was taken away again: what was written is still there. */}
        {data && (data.allowed || data.bytes > 0) && (mine || (isSuper && may('GET /api/chat/records'))) && <ChatRecords tenantId={tenantId} />}
      </div>
    </Card>
  );
}

/** How long messages are kept. Fewer days delete, so what would go is said first. */
function KeepFor({ data, mine, saved }: { data: ChatSettings; mine: boolean; saved: unknown[] }) {
  const toast = useToast();
  const [asked, setAsked] = useState<{ days: number; why: string } | null>(null);
  const save = useAction({
    request: async ({ days, agreed }: { days: number; agreed?: boolean }) => {
      try {
        return await put('/chat/settings', { retention_days: days, ...(agreed ? { delete_older: true } : {}) });
      } catch (err) {
        if (!(err instanceof ApiError) || err.status !== 409 || agreed) throw err;
        setAsked({ days, why: err.message });
        return null;
      }
    },
    invalidate: [saved, ['chat', 'me']],
    onDone: (d: ChatSettings | null) => {
      if (!d) return;
      toast(d.retention_days ? `Kept for ${d.retention_days} days` : 'Kept until somebody deletes them', 'good');
      setAsked(null);
    },
  });
  return (
    <div className="space-y-1">
      <Field label="Messages and files are kept" className="sm:max-w-[calc(50%-0.5rem)]">
        <Select value={data.retention_days} disabled={!mine || save.isPending} onChange={(e) => save.mutate({ days: Number(e.target.value) })}>
          {!KEEP.some(([n]) => n === data.retention_days) && <option value={data.retention_days}>For {data.retention_days} days</option>}
          {KEEP.map(([n, said]) => <option key={n} value={n}>{said}</option>)}
        </Select>
      </Field>
      <p className="text-xs text-slate-500 dark:text-neutral-400">
        {data.retention_days ? 'Older ones are deleted for good, for everybody, with their files. A legal hold keeps what it covers.' : 'Nothing is deleted by age.'}
      </p>
      {asked && (
        <Modal open onClose={() => setAsked(null)} title="Delete what is older?">
          <div className="space-y-4 text-sm text-slate-700 dark:text-neutral-300">
            <ErrorNote error={save.error} />
            <p>{asked.why}</p>
            <p>It begins a day from now, and goes on each day after that. Until then you can choose a longer time and nothing is lost. Afterwards nobody can bring them back.</p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button onClick={() => setAsked(null)}>Keep them</Button>
              <Button variant="danger" disabled={save.isPending} onClick={() => save.mutate({ days: asked.days, agreed: true })}>Delete after {asked.days} days</Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
