import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { relative } from '../lib/format';
import { del, post, put, useAction } from '../lib/hooks';
import { Button, Card, CardHeader, ErrorNote, Field, Modal, Select, Toggle } from './ui';

/**
 * Calling from any web page, with an extension in the person's own browser
 * (server/src/lib/calling-browsers.js, docs/browser-extension.md).
 *
 * An account's administrators switch it on, and see and end every browser of
 * everybody's. Whoever has a phone then connects their own under their own
 * settings; for somebody with no page of their own an administrator makes the
 * code.
 */

type Browser = { id: number; name: string; made_by: string; last_seen_at: string; last_seen_ip: string; created_at: string; person?: string };
type Mine = { problem: string; most: number; minutes: number; has_phone: boolean; browsers: Browser[]; teams?: boolean };
type Account = { on: boolean; problem: string; minutes: number; people: { id: number; name: string }[]; browsers: Browser[]; teams?: boolean };
type Code = { code: string; minutes: number };

const TITLE = 'Calling from web pages';

function Browsers({ list, onEnd, busy, needs }: { list: Browser[]; onEnd: (b: Browser) => void; busy: boolean; needs?: string }) {
  return (
    <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
      {list.map((b) => (
        <li key={b.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
          <div className="min-w-0">
            <p className="text-sm font-medium break-words text-slate-900 dark:text-neutral-100">
              {b.person ? `${b.person}: ` : ''}{b.name}
            </p>
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              Connected {relative(b.created_at)}, last seen {relative(b.last_seen_at)}{b.last_seen_ip && ` from ${b.last_seen_ip}`}
            </p>
          </div>
          <Button size="sm" needs={needs} disabled={busy} onClick={() => onEnd(b)} aria-label={`Disconnect ${b.name}${b.person ? ` of ${b.person}` : ''}`}>
            Disconnect
          </Button>
        </li>
      ))}
    </ul>
  );
}

/** The two steps, with the code once it is made. It is on this page and nowhere else, and closing it ends nothing. */
function ConnectBrowser({ minutes, make, forWhom, teams, onClose }: { minutes: number; make: () => Promise<Code>; forWhom?: string; teams?: boolean; onClose: () => void }) {
  const [code, setCode] = useState('');
  const making = useAction({ request: make, onDone: (d: Code) => setCode(d.code) });
  const link = 'font-medium text-brand-600 hover:underline dark:text-brand-400';
  return (
    <Modal
      open
      onClose={onClose}
      title={forWhom ? `Connect a browser for ${forWhom}` : 'Connect a browser'}
      description="Chrome, Edge, or another browser made from Chromium"
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button variant="primary" disabled={making.isPending} onClick={() => making.mutate(undefined)}>{code ? 'Make a new code' : 'Make a code'}</Button>
        </>
      }
    >
      <div className="space-y-4 text-sm text-slate-700 dark:text-neutral-300">
        <ol className="list-decimal space-y-3 pl-5">
          <li>
            Install the extension, if that browser does not have it yet. <a className={link} href="/api/click/extension.zip" download>Download it</a>, unpack the file into a folder that stays where it is, open <span className="font-mono text-xs">chrome://extensions</span>, switch on <strong>Developer mode</strong>, press <strong>Load unpacked</strong> and choose that folder. If your company gives it out in another way, use that.
          </li>
          <li>Make a code here and type it into the page the extension opens. It works once, for {minutes} minutes.</li>
          {teams && <li>Or, instead of the extension, open your company’s app in Microsoft Teams and type the code into its tab.</li>}
        </ol>
        {code && (
          <div role="status" className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-3 text-center dark:border-neutral-800 dark:bg-neutral-900">
            <p className="font-mono text-2xl font-semibold tracking-widest text-slate-900 select-all dark:text-neutral-100">{code}</p>
          </div>
        )}
        <ErrorNote error={making.error} />
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          Whoever uses that browser can place calls from {forWhom ? 'their' : 'your'} phone, which rings first, and see who calls {forWhom ? 'them' : 'you'}. It can do nothing else here and never dials 911. Do not connect a browser that several people share.
        </p>
      </div>
    </Modal>
  );
}

/** Under one's own settings. Nothing is there until the account has it switched on. */
export function CallingBrowsersCard() {
  const { user } = useAuth();
  const queries = useQueryClient();
  const [adding, setAdding] = useState(false);
  const KEY = ['calling-browsers', user?.id ?? 0];
  const { data } = useQuery({ queryKey: KEY, queryFn: () => api<Mine>('/calling-browsers', { background: true }), enabled: Boolean(user && !user.is_staff), retry: false });
  const end = useAction({
    request: (b: Browser) => del(`/calling-browsers/${b.id}`),
    invalidate: [KEY],
    success: (_d: Mine, b: Browser) => `${b.name} can no longer place your calls`,
  });
  if (!data || (!data.browsers.length && (data.problem || !data.has_phone))) return null;
  return (
    <Card>
      <CardHeader title={TITLE} subtitle="Press a number on any page, and your own phone calls it" />
      <div className="space-y-3 p-5">
        {data.problem && <p className="text-sm text-slate-700 dark:text-neutral-300">{data.problem}</p>}
        <Browsers list={data.browsers} busy={end.isPending} onEnd={(b) => end.mutate(b)} />
        <ErrorNote error={end.error} />
        {!data.problem && data.browsers.length < data.most && <Button onClick={() => setAdding(true)}>Connect a browser</Button>}
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          With an extension for Chrome or Edge. A connected browser stays connected without signing in here, until you disconnect it, change your password, sign out everywhere else, or do not use it for three months.
        </p>
      </div>
      {adding && (
        <ConnectBrowser
          minutes={data.minutes}
          teams={data.teams}
          make={() => post('/calling-browsers/code')}
          onClose={() => { setAdding(false); void queries.invalidateQueries({ queryKey: KEY }); }}
        />
      )}
    </Card>
  );
}

/** For the account, beside the browser phone. */
export function CallingBrowsersSettings({ tenant, canEdit }: { tenant: { id: number }; canEdit: boolean }) {
  const { isCustomer, isSuper } = useAuth();
  // The switch is the account's own administrators', and a full platform
  // administrator's: not a reseller's staff, whom the server refuses.
  const maySwitch = canEdit && (isCustomer || isSuper);
  const queries = useQueryClient();
  const scoped = qs(isCustomer ? {} : { tenantId: tenant.id });
  const [person, setPerson] = useState('');
  const [adding, setAdding] = useState<Account['people'][number] | null>(null);
  const KEY = ['calling-browsers-account', tenant.id];
  const { data, error } = useQuery({ queryKey: KEY, queryFn: () => api<Account>(`/calling-browsers/account${scoped}`) });
  const save = useAction({
    request: (on: boolean) => put(`/calling-browsers/account${scoped}`, { on }),
    invalidate: [KEY, ['calling-browsers']],
    success: (d: Account) => (d.on ? 'People on this account can connect their browser' : 'Off, and every connected browser is disconnected'),
  });
  const end = useAction({
    request: (b: Browser) => del(`/calling-browsers/account/${b.id}${scoped}`),
    invalidate: [KEY, ['calling-browsers']],
    success: (_d: Account, b: Browser) => `${b.name} of ${b.person} is disconnected`,
  });
  if (!data) return <div className="p-5 text-sm text-slate-500">{error ? <ErrorNote error={error} /> : 'Loading…'}</div>;
  return (
    <div className="space-y-4 p-5">
      <ErrorNote error={save.error || end.error} />
      {data.problem && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-100">{data.problem}</p>}
      <Toggle
        checked={data.on}
        needs="PUT /api/calling-browsers/account"
        disabled={!maySwitch || save.isPending || Boolean(data.problem && !data.on)}
        onChange={(on) => {
          if (on || !data.browsers.length || window.confirm(`Switch it off? The connected browsers (${data.browsers.length}) are disconnected, and each needs a new code to come back.`)) save.mutate(on);
        }}
        label="People may connect their own browser"
      />
      <p className="text-sm text-slate-600 dark:text-neutral-400">
        With an extension for Chrome or Edge, a press on a telephone number on any web page rings the person’s own phone and then calls that number. The calls are ordinary calls of their line, with its limits, caller ID and price. Each person connects a browser under their own settings.
      </p>
      {data.on && isCustomer && canEdit && data.people.length > 0 && (
        <div className="flex flex-wrap items-end gap-2">
          <Field label="For somebody who has no page here">
            <Select value={person} onChange={(e) => setPerson(e.target.value)}>
              <option value="">Choose a person</option>
              {data.people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select>
          </Field>
          <Button disabled={!person} onClick={() => setAdding(data.people.find((p) => String(p.id) === person) ?? null)}>Connect a browser for them</Button>
        </div>
      )}
      <Browsers list={data.browsers} busy={end.isPending || !canEdit} needs="DELETE /api/calling-browsers/account/:id" onEnd={(b) => end.mutate(b)} />
      {adding && (
        <ConnectBrowser
          minutes={data.minutes}
          teams={data.teams}
          forWhom={adding.name}
          make={() => post('/calling-browsers/account/code', { user_id: adding.id })}
          onClose={() => { setAdding(null); void queries.invalidateQueries({ queryKey: KEY }); }}
        />
      )}
    </div>
  );
}
