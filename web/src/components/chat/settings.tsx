import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { NOT_911 } from '../../lib/chat';
import { put, useAction } from '../../lib/hooks';
import { Button, Card, CardHeader, ErrorNote, Field, Select, Toggle } from '../ui';

type ChatSettings = { allowed: boolean; enabled: boolean; on: boolean; edit_minutes: number; user_delete: boolean; who_creates: 'everyone' | 'admins'; bytes: number };

const EDIT: [number, string][] = [[0, 'Never'], [5, 'For 5 minutes'], [60, 'For an hour'], [1440, 'For a day'], [10_080, 'For a week'], [525_600, 'For a year']];
const kept = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024).toLocaleString('en-US')} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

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
  if (error) return <ErrorNote error={error} />;
  return (
    <div className="space-y-1.5">
      <ErrorNote error={save.error} />
      <Toggle
        needs="PUT /api/chat/platform"
        label="Team chat may be used on this account"
        checked={Boolean(data?.allowed)}
        disabled={!data || save.isPending}
        onChange={(v) => save.mutate(v)}
      />
      <p className="text-xs text-slate-500 dark:text-neutral-400">
        {data?.allowed ? (data.enabled ? 'The account has it turned on.' : 'The account has not turned it on.') : 'Nothing on the account mentions it until it is available.'}{' '}
        Neither you nor a reseller can read what is written. It is kept until somebody deletes it: there is no legal hold, no
        automatic deletion and no export yet, so do not offer it to an account whose rules need one.
      </p>
    </div>
  );
}

/** The account's own settings for chat. Drawn for a customer only once it is available to them. */
export function ChatSettingsCard({ tenantId, className }: { tenantId: number; className?: string }) {
  const { user, isPlatform } = useAuth();
  const mine = user?.role === 'customer_admin';
  const { data, error, key } = useChatSettings(tenantId);
  const [asking, setAsking] = useState(false);
  const save = useAction({
    request: (body: Partial<ChatSettings>) => put('/chat/settings', body),
    invalidate: [key, ['chat', 'me'], ['chat', 'list']],
    success: (d: ChatSettings, body) => (body.enabled === undefined ? 'Saved' : d.enabled ? 'Chat is on. It is in the menu' : 'Chat is off. What was written is kept'),
    onDone: () => setAsking(false),
  });
  if (!isPlatform && !data?.allowed) return null;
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
            <Toggle label="People may delete their own messages" checked={data.user_delete} disabled={!mine || save.isPending} onChange={(v) => save.mutate({ user_delete: v })} />
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              A conversation is read by the people in it and by nobody else. {mine ? 'You do not see one you are not in, and your phone company has no page that opens one.' : 'It cannot be opened from here.'}{' '}
              Messages are encrypted where they are kept, and are kept until somebody deletes them: {kept(data.bytes)} at the moment. The names
              and topics of channels are not encrypted.
            </p>
          </>
        )}
      </div>
    </Card>
  );
}
