import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, setToken } from '../lib/api';
import { useAuth, type User } from '../lib/auth';
import { patch, useAction } from '../lib/hooks';
import { phone } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, ErrorNote, Field, Input, LoadingBlock, PageHeader, Select, Toggle,
} from '../components/ui';
import { SignInBrand } from '../components/Brand';
import { CallWith } from '../components/PhoneNumber';
import { RingNoticeCard } from '../components/RingNotice';
import { TeamsPresenceCard } from '../components/teams-app';
import { CalendarsCard } from '../components/calendars';
import { CallingBrowsersCard } from '../components/calling-browsers';
import { useSoftphoneStatus } from '../components/softphone';
import { Forwarding } from './Profile';
import { PasswordCard, SecondFactorCard, TimeZoneCard } from './Settings';

/**
 * The web page of somebody who only has a phone.
 *
 * An ordinary person on an account signs in to the apps and not to the
 * portal, unless an administrator of the account has given them this: their
 * line, their phones, and from the menu their voicemail, calls and
 * recordings. It asks /api/my, which answers about the caller and nobody
 * else; the pages an administrator uses for the same things ask for lists of
 * the whole account, and the server refuses those here.
 */

type Line = {
  id: number;
  number: string;
  display_name: string;
  dnd: boolean;
  voicemail_enabled: boolean;
  vm_to_email: boolean;
  outbound_cid: string;
  shows: string;
  mailbox_id: number | null;
  numbers: string[];
  [key: string]: unknown;
};

type My = {
  person: { id: number; name: string; email: string };
  account: { name: string };
  lines: Line[];
  caller_ids: { e164: string; label: string }[];
  phones: {
    id: number;
    kind: string;
    what: string;
    label: string;
    line: string | null;
    emergency: { address: string; dispatchable: boolean; needs: 'address' | 'registration' | null };
  }[];
  browser_phone_cost: string;
};

export function MyPhone() {
  const { data: my, error, isLoading } = useQuery({ queryKey: ['my'], queryFn: () => api<My>('/my') });
  if (isLoading) return <LoadingBlock />;
  if (!my) return <ErrorNote error={error} />;

  return (
    <>
      <PageHeader title="My phone" subtitle={`${my.person.name}, ${my.account.name}`} />
      <div className="space-y-6">
        {my.lines.length === 0 && (
          <Card>
            <CardHeader
              title="You have no line yet"
              subtitle="Once an administrator of your account gives you an extension, its settings are here."
            />
          </Card>
        )}
        {my.lines.map((line) => (
          // Keyed by what the server holds, so the form starts again from it
          // when that changes and never shows a setting that is not in force.
          <div key={line.id} className="space-y-6">
            <LineCard key={JSON.stringify([line.dnd, line.voicemail_enabled, line.vm_to_email, line.outbound_cid])} line={line} my={my} />
            <Forwarding person={{ line, own: true }} canEdit />
          </div>
        ))}
        <Phones my={my} />
      </div>
    </>
  );
}

function LineCard({ line, my }: { line: Line; my: My }) {
  const [form, setForm] = useState({
    dnd: line.dnd,
    voicemail_enabled: line.voicemail_enabled,
    vm_to_email: line.vm_to_email,
    outbound_cid: line.outbound_cid,
  });
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));
  const save = useAction({
    request: () => patch(`/extensions/${line.id}`, form),
    invalidate: [['my'], ['voicemail-boxes']],
    success: 'Saved',
  });
  const changed = (Object.keys(form) as (keyof typeof form)[]).some((k) => form[k] !== line[k]);
  // A number the account has given up since it was chosen: shown, so that
  // saving something else does not quietly change it.
  const gone = form.outbound_cid && !my.caller_ids.some((n) => n.e164 === form.outbound_cid);

  return (
    <Card>
      <CardHeader
        title={`Extension ${line.number}`}
        subtitle={
          line.numbers.length
            ? `People outside reach you on ${line.numbers.map(phone).join(' and ')}`
            : 'No outside number rings straight through to you'
        }
      />
      <div className="space-y-4 p-5">
        <ErrorNote error={save.error} />
        <Toggle checked={form.dnd} onChange={(v) => set({ dnd: v })} label="Do not disturb: your phones do not ring" />
        <Toggle
          checked={form.voicemail_enabled}
          onChange={(v) => set({ voicemail_enabled: v })}
          label="Take messages when you do not answer"
        />
        <Toggle
          checked={form.vm_to_email}
          disabled={!form.voicemail_enabled}
          onChange={(v) => set({ vm_to_email: v })}
          label="Email you new messages"
        />
        <Field
          label="Number people see when you call"
          hint={
            line.shows
              ? `Now ${phone(line.shows)}. 911 calls always carry the number set for the phone you call from.`
              : 'Your account has no number to show yet.'
          }
        >
          <Select value={form.outbound_cid} onChange={(e) => set({ outbound_cid: e.target.value })}>
            <option value="">The usual number for where you work</option>
            {gone && <option value={form.outbound_cid}>{phone(form.outbound_cid)} — no longer the account’s</option>}
            {my.caller_ids.map((n) => (
              <option key={n.e164} value={n.e164}>
                {phone(n.e164)}
                {n.label ? ` — ${n.label}` : ''}
              </option>
            ))}
          </Select>
        </Field>
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" disabled={!changed || save.isPending} onClick={() => save.mutate(undefined)}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
          {line.mailbox_id && (
            <Link to="/voicemail" className="text-sm text-brand-600 hover:underline dark:text-brand-400">
              Greeting, PIN and messages
            </Link>
          )}
        </div>
      </div>
    </Card>
  );
}

function Phones({ my }: { my: My }) {
  const { data: softphone } = useSoftphoneStatus(true);
  const mayUse = Boolean(softphone?.allowed || softphone?.device);
  return (
    <Card>
      <CardHeader
        title="Your phones"
        subtitle="Each one has its own 911 address: where help is sent when you call 911 from it. Tell your administrator if one is wrong."
      />
      <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
        {my.phones.map((d) => (
          <li key={d.id} className="flex flex-wrap items-start justify-between gap-2 px-5 py-3">
            <div className="min-w-0">
              <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">
                {d.label || d.what}
                <span className="ml-2 text-xs font-normal text-slate-500 dark:text-neutral-400">
                  {d.what}
                  {d.line ? `, extension ${d.line}` : ''}
                </span>
              </p>
              <p className="text-xs text-slate-500 dark:text-neutral-400">{d.emergency.address || 'No 911 address'}</p>
            </div>
            <Badge tone={d.emergency.dispatchable ? 'good' : 'warning'}>
              {d.emergency.dispatchable
                ? '911 address registered'
                : d.emergency.needs === 'registration'
                  ? '911 address not registered'
                  : 'No usable 911 address'}
            </Badge>
          </li>
        ))}
        {my.phones.length === 0 && (
          <li className="px-5 py-3 text-sm text-slate-500 dark:text-neutral-400">No phone is set up for you yet.</li>
        )}
      </ul>
      <div className="space-y-3 border-t border-slate-100 px-5 py-4 text-sm text-slate-600 dark:border-neutral-800 dark:text-neutral-300">
        <CallWith />
        <p>
        {mayUse ? (
          <>
            You can also call from this browser, on the{' '}
            <Link to="/phone" className="text-brand-600 hover:underline dark:text-brand-400">Browser phone</Link>{' '}
            page. It asks where you are for 911 before the first call.{' '}
          </>
        ) : (
          <>An administrator of your account can switch on a phone in this browser for you. </>
        )}
        {my.browser_phone_cost}
        </p>
      </div>
    </Card>
  );
}

/** Signing in: the password, the second factor, where one is signed in, and the zone times are shown in. */
export function MySettings() {
  return (
    <>
      <PageHeader title="Password and sign-in" subtitle="For this page and for your phone apps" />
      <div className="grid items-start gap-6 lg:grid-cols-2">
        <PasswordCard note="It is the password of your phone apps too. They sign out when you change it, and ask for the new one." />
        <SecondFactorCard />
        <TimeZoneCard />
        <RingNoticeCard />
        <TeamsPresenceCard />
        <CalendarsCard />
        <CallingBrowsersCard />
      </div>
    </>
  );
}

/**
 * The first time on the web, or the first after an administrator's reset.
 *
 * The password they came in with was made for a telephone: somebody else
 * chose it and may still have it. The server answers nothing else until it
 * has been replaced, so this is the whole page rather than a notice on one.
 */
export function ChoosePassword() {
  const { user, logout, refreshUser } = useAuth();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const mismatch = again.length > 0 && again !== next;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ token: string }>('/auth/change-password', {
        method: 'POST',
        body: { current_password: current, new_password: next },
      });
      // Every session from before the change is over, this one among them.
      setToken(res.token);
      refreshUser((await api<{ user: User }>('/auth/me')).user);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-100 px-4 py-10 dark:bg-neutral-950">
      <Card className="w-full max-w-md p-7">
        <div className="mb-6">
          <SignInBrand own={user?.brand && !user.brand.platform ? user.brand : undefined} />
        </div>
        <h1 className="text-lg font-semibold text-slate-900 dark:text-neutral-50">Choose a password of your own</h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-neutral-300">
          The one you have was given to you for your phone. This page has your voicemail and calls on it, so it needs one
          only you know.
        </p>
        <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
          Your desktop and mobile apps use the same password. They sign out when you change it: sign in to them again with
          the new one, so that calls keep ringing there. Desk phones are not affected.
        </p>
        <form onSubmit={submit} className="mt-5 space-y-4">
          <Field label="The password you just used">
            <Input type="password" autoComplete="current-password" required value={current} onChange={(e) => setCurrent(e.target.value)} />
          </Field>
          <Field label="New password" hint="At least 12 characters. Three or four unrelated words do well.">
            <Input type="password" autoComplete="new-password" required value={next} onChange={(e) => setNext(e.target.value)} />
          </Field>
          <Field label="Again, to be sure" error={mismatch ? 'The two do not match' : undefined}>
            <Input type="password" autoComplete="new-password" required value={again} onChange={(e) => setAgain(e.target.value)} />
          </Field>
          <ErrorNote error={error} />
          <Button type="submit" variant="primary" className="w-full" disabled={busy || !current || next.length < 12 || again !== next}>
            {busy ? 'Changing…' : 'Change password and continue'}
          </Button>
          <button
            type="button"
            onClick={() => logout()}
            className="w-full text-center text-sm text-brand-600 hover:underline dark:text-brand-400"
          >
            Not now, sign out
          </button>
        </form>
      </Card>
    </div>
  );
}
