import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { put, useAction } from '../lib/hooks';
import { Button, ErrorNote, Input, Select } from './ui';

/**
 * Giving the people who only have a phone a web page of their own.
 *
 * For the whole account, and for one person either way: somebody can have it
 * on an account where nobody else does, or be left out of one where everybody
 * has. Off everywhere until an administrator says otherwise.
 */

type Setting = 'account' | 'on' | 'off';
type Settings = {
  enabled: boolean;
  people: { id: number; name: string; email: string; extension: string | null; setting: Setting; on: boolean; used: boolean }[];
};

/** More than this and the list is something to search rather than read. */
const LONG = 12;

export function PersonalPortalCard({ tenant, canEdit }: { tenant: { id: number }; canEdit: boolean }) {
  const { isCustomer } = useAuth();
  const scoped = isCustomer ? {} : { tenantId: tenant.id };
  const key = ['personal-portal', tenant.id];
  const [q, setQ] = useState('');
  const { data, error } = useQuery({ queryKey: key, queryFn: () => api<Settings>(`/users/personal-portal${qs(scoped)}`) });
  // The browser phone's list is of people with somewhere to run one, so it
  // changes with this.
  const invalidate = [key, ['softphone-settings', tenant.id]];
  const account = useAction({
    request: (on: boolean) => put(`/users/personal-portal${qs(scoped)}`, { enabled: on }),
    invalidate,
    success: (d: Settings) =>
      d.enabled
        ? 'On. They sign in here with the email and password of their phone app'
        : 'Off. Anybody signed in to it has been signed out; their apps are not affected',
  });
  const person = useAction({
    request: ({ id, setting }: { id: number; setting: Setting }) =>
      put(`/users/personal-portal/${id}${qs(scoped)}`, { setting }),
    invalidate,
    success: 'Saved',
  });
  if (error) return <div className="p-5"><ErrorNote error={error} /></div>;
  if (!data) return <div className="p-5 text-sm text-slate-500">Loading…</div>;

  const wanted = q.trim().toLowerCase();
  const people = data.people.filter((p) => !wanted || [p.name, p.email, p.extension ?? ''].some((v) => v.toLowerCase().includes(wanted)));

  return (
    <div className="space-y-4 p-5">
      <ErrorNote error={account.error || person.error} />
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 dark:border-neutral-800 dark:bg-neutral-900">
        <p className="min-w-0 flex-1 basis-64 text-sm text-slate-700 dark:text-neutral-300">
          It is <strong>{data.enabled ? 'on' : 'off'}</strong> for everybody on this account without a setting of their own
          below. They open <span className="font-mono text-xs break-all">{window.location.origin}</span> and sign in with the
          email and password of their phone app. The first time, they choose a new password, and their apps ask for it too.
        </p>
        {canEdit && (
          <Button disabled={account.isPending} onClick={() => account.mutate(!data.enabled)}>
            {data.enabled ? 'Turn it off' : 'Turn it on'}
          </Button>
        )}
      </div>
      <p className="text-xs text-slate-500 dark:text-neutral-400">
        They reach their own line’s forwarding and voicemail, their own calls and recordings, the company directory, texting
        if they were given a number, and a browser phone if you switch one on for them below. Not other people’s, and not
        billing or how calls are routed. It costs nothing.
      </p>
      {data.people.length === 0 ? (
        <p className="text-sm text-slate-500 dark:text-neutral-400">Nobody on this account only has a phone.</p>
      ) : (
        <>
          {data.people.length > LONG && (
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a person" aria-label="Find a person" />
          )}
          <ul className="max-h-96 divide-y divide-slate-100 overflow-y-auto dark:divide-neutral-800">
            {people.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">
                    {p.name}
                    {p.extension && <span className="ml-2 text-xs text-slate-500 dark:text-neutral-400">ext. {p.extension}</span>}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-neutral-400">
                    {p.on ? (p.used ? 'Has signed in and chosen a password.' : 'Has not signed in here yet.') : 'Phone apps only.'}
                  </p>
                </div>
                <div className="w-52">
                  <Select
                    aria-label={`Web page for ${p.name}`}
                    value={p.setting}
                    disabled={!canEdit || person.isPending}
                    onChange={(e) => person.mutate({ id: p.id, setting: e.target.value as Setting })}
                  >
                    <option value="account">As the account ({data.enabled ? 'on' : 'off'})</option>
                    <option value="on">On</option>
                    <option value="off">Off</option>
                  </Select>
                </div>
              </li>
            ))}
            {people.length === 0 && <li className="py-2.5 text-sm text-slate-500 dark:text-neutral-400">Nobody by that name.</li>}
          </ul>
        </>
      )}
    </div>
  );
}
