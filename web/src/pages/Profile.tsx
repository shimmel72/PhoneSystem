import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { may, onlyWhatMay } from '../lib/may';
import { del, patch, post, useAction } from '../lib/hooks';
import { phonesNote } from '../lib/phones-note';
import { E911Badge, LocationModal, type E911Row } from '../components/e911';
import { money, phone, relative } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, cx, ErrorNote, Field, Input, LoadingBlock, PageHeader,
  generatePin, Select, StatusDot, statusTone, Toggle,
} from '../components/ui';

/**
 * One person, everything about them, in one place.
 *
 * Before this, setting somebody up meant six screens -- the user here, the
 * extension there, voicemail on its own page, recording policy on the
 * account, devices on another tab -- and no way to see from any of them
 * whether the rest were done.
 *
 * The page has two shapes because a person has two states. Without service
 * there is genuinely nothing to show beyond who they are and where they are:
 * no mailbox exists, no device exists, and inventing tabs for them would be
 * offering settings that write to nothing. With service, everything hangs off
 * their line.
 */

type Tab = 'general' | 'forwarding' | 'voicemail' | 'recordings' | 'devices';

const TABS: { id: Tab; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'forwarding', label: 'Forwarding' },
  { id: 'voicemail', label: 'Voicemail' },
  { id: 'recordings', label: 'Recordings' },
  { id: 'devices', label: 'Devices' },
];

export function Profile() {
  const { id } = useParams();
  const { canEdit, user } = useAuth();
  const [tab, setTab] = useState<Tab>('general');

  const { data, isLoading } = useQuery({
    queryKey: ['person', id],
    queryFn: () => api<any>(`/people/${id}`),
  });

  if (isLoading) return <LoadingBlock label="Loading profile" />;
  if (!data) return <PageHeader title="Not found" subtitle="No such person on this account" />;

  return (
    <>
      <PageHeader
        title={data.name}
        subtitle={
          data.has_service
            ? `Extension ${data.line.number}${data.numbers[0] ? ` · ${phone(data.numbers[0].e164)}` : ''}${
                data.plan ? '' : ' · no subscription — out of service'
              }`
            : 'No phone service — this person cannot make or take calls yet'
        }
        actions={
          <Link to="/users">
            <Button>Back to users</Button>
          </Link>
        }
      />

      {!data.has_service ? (
        <WithoutService person={data} />
      ) : (
        <>
          <div className="mb-4 flex flex-wrap gap-1 rounded-lg border border-slate-200 bg-white p-1 dark:border-neutral-800 dark:bg-neutral-900">
            {TABS.filter((t) => t.id !== 'devices' || may('GET /api/e911')).map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={cx(
                  'rounded-md px-3 py-1.5 text-sm font-medium transition',
                  tab === t.id
                    ? 'bg-brand-600 text-white'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-neutral-400 dark:hover:bg-neutral-800',
                )}
              >
                {t.label}
              </button>
            ))}
          </div>

          {tab === 'general' && <General person={data} canEdit={canEdit} />}
          {tab === 'forwarding' && (
            // A person sets their own forwarding; an administrator anybody's.
            <Forwarding person={data} canEdit={canEdit || (user?.role === 'customer_user' && user?.id === data.id)} />
          )}
          {tab === 'voicemail' && <Voicemail person={data} canEdit={canEdit} />}
          {tab === 'recordings' && <Recordings person={data} canEdit={canEdit} />}
          {tab === 'devices' && <Devices person={data} canEdit={canEdit} />}
        </>
      )}
    </>
  );
}

/**
 * Somebody with no line.
 *
 * Deliberately short. There is no mailbox to configure, no device to show and
 * no recording policy to set, and a page of empty tabs would suggest
 * otherwise -- so it says what is true and offers the one action that changes
 * it.
 */
function WithoutService({ person }: { person: any }) {
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader title="Person" subtitle="What we know about them" />
        <dl className="space-y-3 p-5 text-sm">
          {[
            ['Name', person.name],
            ['Email', person.email],
            // No "Location" row: a person has no 911 address. Each device has
            // its own, and somebody without service has no device.
            ['Account', person.account?.name],
          ].map(([k, v]) => (
            <div key={k} className="flex justify-between gap-4 border-b border-slate-100 pb-2 dark:border-neutral-800">
              <dt className="text-slate-500 dark:text-neutral-400">{k}</dt>
              <dd className="text-right font-medium text-slate-900 dark:text-neutral-100">{v}</dd>
            </div>
          ))}
        </dl>
      </Card>
      <Card>
        <CardHeader title="No phone service" subtitle="What that means" />
        <div className="space-y-3 p-5 text-sm text-slate-600 dark:text-neutral-400">
          <p>
            They have a login and can sign in, but no extension — so nobody can call them, they
            cannot dial out, and there is no mailbox, no handset and no recording policy to set.
          </p>
          <p>
            Turn on <strong>Service</strong> against their name on the Users list to give them an
            extension and, if you have a spare one, a direct number.
          </p>
        </div>
      </Card>
    </div>
  );
}

/**
 * The subscription, on its own.
 *
 * Service is a line, a number and a plan, and switching it off deletes the
 * line -- right for somebody who has left, wrong for somebody who is staying
 * and stops being paid for. So the plan is its own control here: remove it
 * and the line goes out of service but stays theirs, with its number, its
 * handset and its voicemail; add one and the line comes back. The account's
 * limit applies on the way in, and is said before the button is pressed.
 */
function Subscription({ person, canEdit }: { person: any; canEdit: boolean }) {
  const [planId, setPlanId] = useState('');
  const { data: plans = [] } = useQuery({
    queryKey: ['plans'],
    queryFn: () => api<any[]>('/billing/plans'),
    enabled: canEdit,
  });
  const refresh = [['person'], ['users'], ['extensions'], ['tenants'], ['customers'], ['billing'], ['dashboard'], ['devices'], ['e911'], ['e911-coverage']];
  const add = useAction({
    // The envelope: which of the two happened, and what became of the phones, are beside `data`.
    request: () => api<any>(`/people/${person.id}/subscription`, { method: 'POST', envelope: true, body: { plan_id: Number(planId) } }),
    invalidate: refresh,
    success: (res: any) =>
      res?.state === 'plan_changed' ? 'Plan changed' : `Subscription added — the line is in service. ${phonesNote(res?.phones)}`.trim(),
    onDone: () => setPlanId(''),
  });
  const remove = useAction({
    request: () => del(`/people/${person.id}/subscription`),
    invalidate: refresh,
    success: (res: any) => `Subscription removed — the line is out of service. ${phonesNote(res?.phones)}`.trim(),
    tone: (res: any) => (res?.phones?.emergency_only?.length ? 'warning' : 'good'),
  });

  const held = person.account?.subscriptions_held ?? null;
  const cap = person.account?.max_subscriptions ?? null;
  const atLimit = !person.plan && cap != null && held != null && held >= cap;

  if (person.plan) {
    return (
      <Field
        label="Subscription"
        hint={
          canEdit
            ? 'Removing it takes the line out of service and stops the billing. The line, its number and its handsets stay, so it can be put back.'
            : undefined
        }
      >
        <div className="flex items-center gap-2">
          <Input value={`${person.plan.name} — ${money(person.plan.monthly_price_cents)}/mo`} disabled />
          {canEdit && (
            <Button
              variant="ghost"
              size="sm"
              disabled={remove.isPending}
              onClick={() =>
                confirm(
                  `Remove ${person.name}'s subscription?\n\nTheir line goes out of service: callers hear not-in-service, their apps stop working, and a desk phone on the line can call 911 and nothing else. The line, its number and their voicemail are kept, and adding a subscription puts it all back.`,
                ) && remove.mutate(undefined)
              }
            >
              {remove.isPending ? 'Removing…' : 'Remove'}
            </Button>
          )}
        </div>
      </Field>
    );
  }

  return (
    <Field
      label="Subscription"
      hint={
        !canEdit
          ? 'None — the line is out of service'
          : atLimit
            ? `This account is at its limit of ${cap} subscription${cap === 1 ? '' : 's'}. Raise the limit on the account, or remove somebody else's first.`
            : cap != null
              ? `${held} of ${cap} in use. Adding one puts the line in service.`
              : 'Adding one puts the line in service and bills it monthly.'
      }
      error={add.error ? String((add.error as Error).message) : undefined}
    >
      <div className="flex items-center gap-2">
        <Select value={planId} onChange={(e) => setPlanId(e.target.value)} disabled={!canEdit || !plans.length || atLimit}>
          <option value="">{plans.length ? 'Choose a plan…' : 'No plans are set up yet'}</option>
          {plans.map((p: any) => (
            <option key={p.id} value={p.id}>
              {p.name} — {money(p.monthly_price_cents)}/mo
            </option>
          ))}
        </Select>
        {canEdit && (
          <Button variant="primary" size="sm" disabled={!planId || add.isPending || atLimit} onClick={() => add.mutate(undefined)}>
            {add.isPending ? 'Adding…' : 'Add'}
          </Button>
        )}
      </div>
    </Field>
  );
}

function General({ person, canEdit }: { person: any; canEdit: boolean }) {
  const { isPlatform } = useAuth();
  const line = person.line;
  const [form, setForm] = useState<any>({
    display_name: line.display_name ?? '',
    ring_timeout: line.ring_timeout ?? 20,
    timezone: line.timezone ?? '',
    outbound_cid: line.outbound_cid ?? '',
    status: line.status ?? 'active',
  });
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  const { data: numbers = [] } = useQuery({
    queryKey: ['caller-id-numbers', person.tenant_id],
    queryFn: () => api<any[]>(`/caller-id/numbers?tenantId=${person.tenant_id}`),
    enabled: may('GET /api/caller-id/numbers'),
  });
  // What the line shows as things are, which is not only what is chosen here:
  // its own number, else its site's, else the account's.
  const { data: shown } = useQuery({
    queryKey: ['caller-id', { tenantId: person.tenant_id }],
    queryFn: () => api<{ lines: { extension_id: number; presents: string; source: string; site: string | null; warning: string | null }[] }>(`/caller-id?tenantId=${person.tenant_id}`),
    enabled: may('GET /api/caller-id'),
  });
  const now = shown?.lines.find((l) => l.extension_id === line.id);

  /**
   * The numbers this account holds and has not pointed anywhere.
   *
   * Scoped to the person's own account, always. A number belongs to one
   * company from the moment it is ordered for them, and offering another
   * company's here would be offering to route their calls into this one.
   */
  // Support points a number the account has; giving it one it has not is a sale.
  const stock = may('PATCH /api/dids/:id#tenant_id');
  const { data: spare = [] } = useQuery({
    queryKey: ['dids', 'unrouted', person.tenant_id, stock],
    // withStock: their account's unrouted numbers, plus inventory that
    // belongs to no account yet. A number bought for this customer but not
    // yet filed to them was visible on the Phone numbers page and offered
    // nowhere -- seen and unusable, which is worse than hidden.
    queryFn: () => api<any[]>(`/dids?tenantId=${person.tenant_id}${stock ? '&withStock=true' : ''}&unrouted=true`),
    enabled: canEdit,
  });

  /**
   * Point a number at this line, or send it back to the account's bank.
   *
   * Both directions are the same edit -- a DID's destination -- so they are
   * one action rather than an assign endpoint and a release endpoint that
   * could disagree. Releasing sets `unrouted` rather than clearing the
   * account: the number stays this customer's, which is what "back in the
   * bank" means and is the whole point of the distinction.
   */
  const route = useAction({
    request: ({ id, to }: { id: number; to: number | null }) =>
      patch(`/dids/${id}`, {
        destination_type: to === null ? 'unrouted' : 'extension',
        destination_id: to,
        // Giving a spare number to somebody in this account claims it for
        // that account -- one act, because that is how it is meant: nobody
        // hands a number to a person and separately decides whose company it
        // is. Only on the way in; releasing sets `unrouted` and deliberately
        // leaves the account alone, so it goes back to their bank rather
        // than to the reseller's.
        ...(to === null || !stock ? {} : { tenant_id: person.tenant_id }),
      }),
    invalidate: [['person'], ['dids'], ['caller-id-numbers'], ['caller-id']],
    success: 'Numbers updated',
  });
  const save = useAction({
    request: () =>
      api<any>(`/extensions/${line.id}`, { method: 'PATCH', envelope: true, body: {
        display_name: form.display_name,
        ring_timeout: Number(form.ring_timeout),
        timezone: form.timezone,
        outbound_cid: form.outbound_cid,
        status: form.status,
      } }),
    invalidate: [['person'], ['extensions'], ['caller-id'], ['users'], ['devices'], ['e911'], ['e911-coverage']],
    success: (d: any) => `Saved. ${phonesNote(d?.phones)}`.trim(),
    tone: (d: any) => (d?.phones?.emergency_only?.length ? 'warning' : 'good'),
  });

  return (
    <Card>
      <CardHeader title="General" subtitle="Who they are and how their calls behave" />
      <div className="space-y-4 p-5">
        <ErrorNote error={save.error} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name">
            <Input value={form.display_name} disabled={!canEdit} onChange={(e) => set({ display_name: e.target.value })} />
          </Field>
          <Field label="Email" hint="Their sign-in and where voicemail is sent">
            <Input value={person.email} disabled />
          </Field>
          <Field label="Extension" hint="The handset signs in as this and it cannot be changed here">
            <Input value={line.number} disabled />
          </Field>
          {/*
            A line's status had no control anywhere in the portal, which was
            survivable while a disabled line rang anyway. It does not ring any
            more -- it answers not-in-service -- so the toggle that produces
            that state has to be the same one that undoes it. Without this,
            the only way back from a disabled line was a hand-written request.
          */}
          <Field
            label="Line"
            hint={
              !person.plan
                ? 'Out of service: no subscription. Add one below to put the line back in service.'
                : form.status === 'active'
                  ? 'Out of service, callers hear not-in-service, apps on it stop working, and a desk phone on it can call 911 and nothing else'
                  : 'This line answers not-in-service. A desk phone on it can call 911 and nothing else'
            }
          >
            <Select
              value={form.status ?? 'active'}
              onChange={(e) => set({ status: e.target.value })}
              disabled={!canEdit || !person.plan}
            >
              <option value="active">In service</option>
              <option value="disabled">Out of service</option>
            </Select>
          </Field>
          <Subscription person={person} canEdit={canEdit || (isPlatform && may('POST /api/people/:id/subscription'))} />
          {/*
            Assigned here rather than only on the Phone numbers page.
            Giving somebody a number is part of setting them up, and sending
            people to a different screen to finish it is how a person ends up
            with an extension nobody outside can reach.

            Release is spelled out per number rather than folded into a
            swap-on-select: a select that quietly unroutes whatever was there
            is the same click whether you meant to swap or to look, and the
            number it drops rings nowhere from that moment.
          */}
          <Field label="Direct numbers" className="sm:col-span-2"
            hint="Numbers this account holds. Releasing one returns it to their bank — it stays theirs.">
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {person.numbers.length ? (
                  person.numbers.map((n: any) => (
                    <span key={n.id} className="inline-flex items-center gap-1">
                      <Badge tone="info">{phone(n.e164)}</Badge>
                      {canEdit && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={route.isPending}
                          onClick={() =>
                            confirm(`Release ${phone(n.e164)}? It goes back to this account's spare numbers and stops ringing here.`) &&
                            route.mutate({ id: n.id, to: null })
                          }
                        >
                          Release
                        </Button>
                      )}
                    </span>
                  ))
                ) : (
                  <span className="text-xs text-slate-400 dark:text-neutral-500">
                    Internal only — no outside number reaches them
                  </span>
                )}
              </div>
              {canEdit && (
                <div className="flex items-center gap-2">
                  <Select
                    value=""
                    disabled={route.isPending || !spare.length}
                    onChange={(e) => e.target.value && route.mutate({ id: Number(e.target.value), to: line.id })}
                    className="w-56"
                  >
                    <option value="">
                      {spare.length
                        ? person.numbers.length ? 'Add or swap a number…' : 'Give them a number…'
                        : 'No spare numbers on this account'}
                    </option>
                    {spare.map((n: any) => (
                      <option key={n.id} value={n.id}>
                        {phone(n.e164)}{n.label ? ` — ${n.label}` : ''}
                      </option>
                    ))}
                  </Select>
                  {!spare.length && may('POST /api/dids/order') && (
                    <Link to="/numbers" className="text-xs text-brand-600 hover:underline dark:text-brand-400">
                      Order one
                    </Link>
                  )}
                </div>
              )}
              <ErrorNote error={route.error} />
            </div>
          </Field>
          {/* No Location here. A 911 address is kept per device -- see the
              Devices tab -- because a line rings several phones in several
              places, and the one that dials 911 is the one that is somewhere. */}
          <Field label="Time zone" hint="Blank follows the account">
            <Input value={form.timezone} disabled={!canEdit} onChange={(e) => set({ timezone: e.target.value })}
              placeholder={person.account?.timezone ?? 'America/New_York'} />
          </Field>
          <Field
            label="Caller ID"
            hint={[
              'What the person they call sees. Only numbers this account holds.',
              now?.presents
                ? `Now ${phone(now.presents)}, ${now.source === 'extension' ? 'this line’s own' : now.source === 'site' ? `from the site ${now.site}` : 'the account’s'}.`
                : '',
              now?.warning ? `${now.warning}.` : '',
            ].filter(Boolean).join(' ')}
          >
            <Select value={form.outbound_cid} disabled={!canEdit} onChange={(e) => set({ outbound_cid: e.target.value })}>
              <option value="">Use the site’s number, or the account’s</option>
              {numbers.map((n: any) => (
                <option key={n.id} value={n.e164}>
                  {phone(n.e164)}{n.live ? ` — ${n.live}` : ''}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label="Ring before voicemail"
            hint={`${form.ring_timeout || 0} seconds — about ${Math.max(1, Math.round((form.ring_timeout || 0) / 5))} rings`}
          >
            <Input type="number" min={5} max={120} value={form.ring_timeout} disabled={!canEdit}
              onChange={(e) => set({ ring_timeout: e.target.value })} />
          </Field>
        </div>
        {canEdit && (
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
            Save
          </Button>
        )}
      </div>
    </Card>
  );
}

/** A full phone number as somebody types one, rather than an extension. */
const isOutside = (typed: unknown) => String(typed ?? '').replace(/\D/g, '').length > 6;

/**
 * Where calls go when this line does not answer them, and what else rings.
 * Each is an extension on the account or a full outside number; empty is off.
 * The server checks every one when it is saved and says why one cannot be
 * used.
 */
export function Forwarding({ person, canEdit }: { person: any; canEdit: boolean }) {
  const line = person.line;
  const [form, setForm] = useState<any>({
    call_forward: line.call_forward ?? '',
    forward_busy: line.forward_busy ?? '',
    forward_noanswer: line.forward_noanswer ?? '',
    forward_unavailable: line.forward_unavailable ?? '',
    followme_to: line.followme_to ?? '',
    followme_seconds: line.followme_seconds ?? 20,
    simring_to: line.simring_to ?? '',
  });
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));
  // Off on a line that rang a mobile before this could be asked; on for a number
  // being set up now, until somebody says otherwise.
  const [confirm, setConfirm] = useState<boolean | null>(null);
  const rings = (row: any) => [row.simring_to, row.followme_to].some((v) => isOutside(v));
  const asks = confirm ?? (rings(line) ? !!line.forward_confirm : true);
  const save = useAction({
    request: () => patch(`/extensions/${line.id}`, {
      ...form,
      followme_seconds: Number(form.followme_seconds) || 20,
      ...(rings(form) ? { forward_confirm: asks } : {}),
    }),
    // The person's page here, and their own (pages/MyPhone.tsx).
    invalidate: [['person'], ['extensions'], ['users'], ['my']],
    success: 'Forwarding saved',
  });
  const field = (key: string, label: string, hint: string) => (
    <Field label={label} hint={hint}>
      <Input
        value={form[key]}
        disabled={!canEdit}
        onChange={(e) => set({ [key]: e.target.value })}
        placeholder="Off — or an extension, or e.g. +12165550143"
      />
    </Field>
  );
  return (
    <Card>
      <CardHeader
        title="Forwarding"
        subtitle={`What happens to calls for ${line.number} that are not answered on its phones. Outside numbers are dialled with this line's caller ID and count as outside calls.`}
      />
      <div className="space-y-4 p-5">
        <ErrorNote error={save.error} />
        <div className="grid gap-4 sm:grid-cols-2">
          {field('call_forward', 'Forward every call', 'Rings this number first, then the phones if it is not answered')}
          {field('simring_to', 'Ring at the same time', 'A mobile, or a colleague, rung together with these phones')}
          {field('forward_busy', 'When every phone is busy', 'Sent there instead of voicemail')}
          {field('forward_noanswer', 'When nobody answers', `After the ring time${person.own ? '' : ' on the General tab'} (${line.ring_timeout ?? 20} seconds)`)}
          {field('forward_unavailable', 'When no phone is connected', 'No phone on this line is switched on and registered')}
          {field('followme_to', 'Find me: then try', 'Rung after the phones ring out, before voicemail')}
          <Field label="Find me: ring for" hint="Seconds">
            <Input type="number" min={5} max={120} value={form.followme_seconds} disabled={!canEdit}
              onChange={(e) => set({ followme_seconds: e.target.value })} />
          </Field>
        </div>
        {rings(form) && (
          <div className="space-y-2 rounded-lg border border-slate-200 p-4 dark:border-neutral-800">
            <Toggle checked={asks} disabled={!canEdit} onChange={setConfirm} label="Ask the person who answers to press 1" />
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              {asks
                ? 'For “Ring at the same time” and “Find me”, when they are outside numbers. The caller hears ringing until 1 is pressed. Without it the call goes on to the other phones, or to voicemail here.'
                : 'Without this, a mobile that is off or busy answers with its own voicemail, and the caller is left talking to that. Switch it on to have whoever answers press 1 first.'}
            </p>
          </div>
        )}
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          911 and other emergency numbers cannot be forwarded to.
        </p>
        {canEdit && (
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
            Save
          </Button>
        )}
      </div>
    </Card>
  );
}

function Voicemail({ person, canEdit }: { person: any; canEdit: boolean }) {
  const box = person.mailbox;
  const line = person.line;
  const [form, setForm] = useState<any>({
    enabled: !!line.voicemail_enabled,
    pin: '',
    email: box?.email ?? '',
    attach_audio: !!box?.attach_audio,
    retention_days: box?.retention_days ?? -1,
    transcribe: !!box?.transcribe,
    sms_notify: box?.sms_notify ?? '',
  });
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  // Whether this platform can text at all. A field collecting a mobile number
  // that nothing will ever send to is worse than no field: it reads as a
  // feature, saves cleanly, and is silent forever -- which is exactly what
  // sms_notify was before it was wired up.
  const { data: summary } = useQuery({
    queryKey: ['voicemail-can-transcribe'],
    queryFn: () => api<any>('/voicemail/summary'),
    enabled: may('GET /api/voicemail/summary'),
    staleTime: 5 * 60_000,
  });
  const smsLive = !!summary?.can_sms;

  // The current PIN, once somebody has asked for it. Not fetched with the
  // page: reading one is audited, and a profile view is not a request to read
  // somebody's credential.
  const [shown, setShown] = useState<string | null>(null);
  const reveal = useAction({
    request: () => (shown ? Promise.resolve({ pin: null }) : api<any>(`/voicemail/boxes/${box.id}/pin`)),
    onDone: (d: any) => setShown(d?.pin ?? null),
  });

  const save = useAction({
    request: async () => {
      // Voicemail on or off is the line's. Everything else here, the PIN
      // included, is the mailbox's.
      //
      // The PIN used to go to the extension, and this page then read it back
      // from the mailbox -- two different stores. What the extension holds is
      // a seed, used once when a mailbox is created and ignored ever after,
      // so a PIN set here saved cleanly, showed as somebody else's number,
      // and never reached the phone. The mailbox is what voicemail.conf and
      // the spool are built from, so the mailbox is where it goes.
      await patch(`/extensions/${line.id}`, { voicemail_enabled: form.enabled });
      // Support has nothing below the switch: the rest decides where somebody's
      // messages go.
      if (!box || !may('PUT /api/voicemail/boxes/:id#email')) return null;
      // The envelope, not the row: a PIN that saved but could not be written
      // to the spool comes back as `warning`, and unwrapping to `data` throws
      // away the one sentence that explains why the phone still wants the old
      // number.
      return api<any>(`/voicemail/boxes/${box.id}`, {
        method: 'PUT',
        envelope: true,
        body: {
          ...(form.pin ? { pin: form.pin } : {}),
          email: form.email,
          attach_audio: form.attach_audio,
          retention_days: Number(form.retention_days),
          transcribe: form.transcribe,
          sms_notify: form.sms_notify,
        },
      });
    },
    invalidate: [['person'], ['voicemail-boxes'], ['extensions']],
    // A PIN saved into a spool the portal cannot write is saved and not in
    // effect, and this is the screen where somebody would find that out.
    success: (d: any) => d?.warning ?? 'Saved',
    onDone: () => {
      // Emptied once it is in. Left filled, the box reads as an unsaved
      // change and invites somebody to press Save again.
      set({ pin: '' });
      setShown(null);
    },
  });

  return (
    <Card>
      <CardHeader
        title="Voicemail"
        subtitle={box ? `Mailbox ${box.mailbox} — messages are on the Voicemail page` : 'No mailbox yet'}
      />
      <div className="space-y-4 p-5">
        <ErrorNote error={save.error} />
        <Toggle checked={form.enabled} disabled={!canEdit} onChange={(v) => set({ enabled: v })}
          label="Take messages when they do not answer" />
        {may('PUT /api/voicemail/boxes/:id#email') && <>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Voicemail PIN"
            hint={
              form.pin
                ? 'Saving replaces the current PIN. Tell them — it is not emailed again.'
                : 'Leave blank to keep the current one. 4-10 digits, and not one anybody guesses first.'
            }
          >
            <div className="flex gap-1.5">
              <Input
                value={form.pin}
                onChange={(e) => set({ pin: e.target.value.replace(/\D/g, '').slice(0, 8) })}
                inputMode="numeric"
                className="font-mono"
                placeholder={shown ?? '••••'}
              />
              {/* Digits only, and its own generator: the password generator's
                  alphabet is letters, which a handset keypad cannot enter. */}
              <Button type="button" onClick={() => set({ pin: generatePin() })}>
                Generate
              </Button>
              {/* Reading the current one is a deliberate, audited act on the
                  server, so it is a button rather than a value on the page. */}
              <Button type="button" disabled={reveal.isPending} onClick={() => reveal.mutate(undefined)}>
                {shown ? 'Hide' : 'Show'}
              </Button>
            </div>
          </Field>
          <Field
            label="Greeting"
            hint="Record or upload one on the Voicemail page, or from the handset by dialling *97"
          >
            <Input value={box?.greeting_path ? 'Recorded' : 'Default system greeting'} disabled />
          </Field>
          <Field label="Send messages to" hint="Where voicemail-to-email goes">
            <Input type="email" value={form.email} onChange={(e) => set({ email: e.target.value })} />
          </Field>
          <Field
            label="Text a notification to"
            hint={
              smsLive
                ? 'A mobile number. Who rang and how long, not the recording. Charged per message.'
                : 'No SMS provider is configured on this platform, so nothing would be sent'
            }
          >
            <Input
              value={form.sms_notify}
              disabled={!smsLive}
              onChange={(e) => set({ sms_notify: e.target.value })}
              placeholder="+12125550143"
            />
          </Field>
          <Field
            label="Delete messages after"
            hint={
              Number(form.retention_days) === -1
                ? 'Whatever the account is set to, so changing it there changes this'
                : Number(form.retention_days) > 0
                  ? 'Deleted from the mailbox on schedule'
                  : 'Kept until somebody deletes them'
            }
          >
            <Select value={String(form.retention_days)} onChange={(e) => set({ retention_days: e.target.value })}>
              <option value="-1">
                Follow the account{person.account?.voicemail_retention_days
                  ? ` (${person.account.voicemail_retention_days} days)`
                  : ''}
              </option>
              <option value="0">Never</option>
              <option value="30">30 days</option>
              <option value="60">60 days</option>
              <option value="90">90 days</option>
              <option value="365">A year</option>
            </Select>
          </Field>
        </div>
        <Toggle checked={form.attach_audio} onChange={(v) => set({ attach_audio: v })}
          label="Attach the recording to the email" />
        {/* Transcription is charged per message by the carrier, so it is off
            until somebody turns it on rather than a default that quietly
            appears on the bill. */}
        <Toggle checked={form.transcribe} onChange={(v) => set({ transcribe: v })}
          label="Transcribe messages to text (charged per message by the carrier)" />
        {summary?.can_transcribe && summary.transcribe_note && (
          <p className="text-xs text-slate-500 dark:text-neutral-400">{summary.transcribe_note}</p>
        )}
        </>}
        {canEdit && (
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
            Save
          </Button>
        )}
      </div>
    </Card>
  );
}

function Recordings({ person, canEdit }: { person: any; canEdit: boolean }) {
  // Whether a customer's calls are recorded is theirs to say: Support reads it.
  const mayChange = canEdit && may('PATCH /api/extensions/:id#call_recording');
  const line = person.line;
  const [form, setForm] = useState<any>({
    call_recording: line.call_recording ?? 'inherit',
    recording_retention_days: line.recording_retention_days ?? -1,
    recording_notify_email: line.recording_notify_email ?? '',
    recording_notify_sms: line.recording_notify_sms ?? '',
  });
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));

  const save = useAction({
    request: () =>
      patch(`/extensions/${line.id}`, {
        call_recording: form.call_recording,
        recording_retention_days: Number(form.recording_retention_days),
        recording_notify_email: form.recording_notify_email,
        recording_notify_sms: form.recording_notify_sms,
      }),
    invalidate: [['person'], ['extensions']],
    success: 'Saved',
  });

  return (
    <Card>
      <CardHeader title="Call recording" subtitle="What is kept of this person's calls, and for how long" />
      <div className="space-y-4 p-5">
        <ErrorNote error={save.error} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Record their calls"
            hint={
              form.call_recording === 'inherit'
                ? `Follows the account, which is currently "${person.account_recording}"`
                : form.call_recording === 'off'
                  ? 'Excluded even if the account records everything'
                  : 'Overrides the account for this person'
            }
          >
            <Select value={form.call_recording} disabled={!mayChange} onChange={(e) => set({ call_recording: e.target.value })}>
              <option value="inherit">Follow the account</option>
              <option value="all">All the time</option>
              <option value="on_demand">On demand — they press the feature code</option>
              <option value="inbound">Inbound only</option>
              <option value="outbound">Outbound only</option>
              <option value="off">Never</option>
            </Select>
          </Field>
          <Field
            label="Delete recordings after"
            hint={
              Number(form.recording_retention_days) === -1
                ? 'Whatever the account is set to'
                : Number(form.recording_retention_days) > 0
                  ? 'Removed on schedule'
                  : 'Kept until somebody removes them'
            }
          >
            <Select
              value={String(form.recording_retention_days)}
              disabled={!mayChange}
              onChange={(e) => set({ recording_retention_days: e.target.value })}
            >
              <option value="-1">Follow the account</option>
              <option value="0">Never</option>
              <option value="30">30 days</option>
              <option value="90">90 days</option>
              <option value="180">180 days</option>
              <option value="365">A year</option>
            </Select>
          </Field>
          <Field label="Email a notification to" hint="When one of their calls is recorded">
            <Input type="email" value={form.recording_notify_email} disabled={!mayChange}
              onChange={(e) => set({ recording_notify_email: e.target.value })} />
          </Field>
          <Field label="Text a notification to" hint="A mobile number. Leave blank for none.">
            <Input value={form.recording_notify_sms} disabled={!mayChange}
              onChange={(e) => set({ recording_notify_sms: e.target.value })} placeholder="+12125550143" />
          </Field>
        </div>
        {mayChange && (
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
            Save
          </Button>
        )}
      </div>
    </Card>
  );
}

function Devices({ person, canEdit }: { person: any; canEdit: boolean }) {
  // What their plan allows against what they hold. A plan that permits two
  // lines and a person holding two is not a fault, and it is the reason the
  // Add button is not offered -- said rather than left to a failed save.
  //
  // The mobile app's installs are included with service and never count:
  // a person with a desk phone on a one-line plan who signs in on their
  // phone is not over any limit.
  const allowance = person.device_allowance;
  const counted = person.devices_counted ?? person.devices.filter((d: any) => d.counts_against_plan !== false).length;
  const installs = person.devices.length - counted;
  const room = allowance === null || counted < allowance;

  /**
   * Each device's 911 address, from the Emergency page's own list.
   *
   * Shown per device and set per device, because that is where an address
   * is kept: this person has none of their own, and their desk phone and the
   * app on their phone are rarely in the same place.
   */
  const { data: e911Rows = [] } = useQuery({
    queryKey: ['e911', person.tenant_id],
    queryFn: () => api<E911Row[]>(`/e911?tenantId=${person.tenant_id}`),
  });
  const e911ByDevice = new Map(e911Rows.map((r) => [r.device_id, r]));
  const [locating, setLocating] = useState<E911Row | null>(null);
  const register = useAction({
    request: (deviceId: number) => post(`/e911/${deviceId}/register`),
    invalidate: [['e911'], ['e911-coverage'], ['platform-providers']],
    success: 'Registered with the carrier',
  });

  return (
    <Card>
      <CardHeader
        title="Devices"
        subtitle={
          (allowance === null
            ? `${counted} registered to this person`
            : `${counted} of ${allowance} allowed by ${person.plan?.name ?? 'their plan'}`) +
          (installs ? ` · ${installs} mobile app install${installs === 1 ? '' : 's'}, included with service` : '')
        }
        action={
          canEdit && (
            <Link to="/devices">
              <Button size="sm" disabled={!room}>
                {room ? 'Add a device' : 'Plan limit reached'}
              </Button>
            </Link>
          )
        }
      />
      {person.devices.length ? (
        <div className="divide-y divide-slate-100 dark:divide-neutral-800">
          {person.devices.map((d: any) => (
            <div key={d.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
              <div>
                <p className="text-sm font-medium text-slate-900 dark:text-neutral-100">
                  {d.label}
                  {d.counts_against_plan === false && (
                    <Badge tone="info" className="ml-2">mobile app · included</Badge>
                  )}
                </p>
                <p className="text-xs text-slate-500 dark:text-neutral-400">
                  <code>{d.sip_username}</code>
                  {d.vendor || d.model ? ` · ${[d.vendor, d.model].filter(Boolean).join(' ')}` : ''}
                  {d.mac_address ? ` · ${d.mac_address}` : ''}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-xs text-slate-500 dark:text-neutral-400">
                  {d.last_seen_at ? `seen ${relative(d.last_seen_at)}` : 'never seen'}
                </span>
                <Badge tone={d.status === 'emergency_only' ? 'warning' : statusTone(d.status)}>
                  <StatusDot tone={d.status === 'emergency_only' ? 'warning' : statusTone(d.status)} />
                  {d.status === 'emergency_only' ? 'emergency calls only' : d.status}
                </Badge>
              </div>
              <DeviceAddress
                row={e911ByDevice.get(d.id)}
                canEdit={canEdit}
                registering={register.isPending && register.variables === d.id}
                onEdit={setLocating}
                onRegister={(row) => register.mutate(row.device_id)}
              />
            </div>
          ))}
        </div>
      ) : (
        <p className="px-5 py-8 text-center text-sm text-slate-500 dark:text-neutral-400">
          No handset on this line — it will ring nowhere until one is added.
        </p>
      )}
      {register.error ? (
        <div className="px-5 pb-4">
          <ErrorNote error={register.error} />
        </div>
      ) : null}
      {locating && <LocationModal target={locating} onClose={() => setLocating(null)} />}
    </Card>
  );
}

/**
 * One device's 911 address on this tab: what it is, where it stands with the
 * carrier, and the two things to do about it.
 *
 * Edit opens the same form the Emergency page uses. Register is offered when
 * there is an address to register and the server says this viewer may -- an
 * administrator, or the person a mobile app or softphone is assigned to,
 * since that device moves with them. A desk phone stays where it is
 * installed, so registering it stays an administrator's job.
 */
function DeviceAddress({
  row,
  canEdit,
  registering,
  onEdit,
  onRegister,
}: {
  row: E911Row | undefined;
  canEdit: boolean;
  registering: boolean;
  onEdit: (row: E911Row) => void;
  onRegister: (row: E911Row) => void;
}) {
  if (!row) return null;
  const mayEdit = canEdit || row.is_mine;
  const mayRegister = Boolean(row.location_id) && (row.may_register ?? canEdit) && may('POST /api/e911/:deviceId/register');
  return (
    <div className="flex w-full flex-wrap items-center justify-between gap-2 rounded-md bg-slate-50 px-3 py-2 dark:bg-neutral-800/50">
      <div className="min-w-0">
        <p className="text-xs font-medium text-slate-700 dark:text-neutral-300">911 address</p>
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          {row.formatted || 'None — a 911 call from this device would carry no address'}
        </p>
      </div>
      <div className="flex items-center gap-2">
        <E911Badge row={row} />
        {mayEdit && (
          <Button size="sm" onClick={() => onEdit(row)}>
            {row.location_id ? 'Edit' : 'Set address'}
          </Button>
        )}
        {mayRegister && (
          <Button
            size="sm"
            variant={row.dispatchable ? undefined : 'primary'}
            disabled={registering}
            onClick={() => onRegister(row)}
          >
            {registering ? 'Registering…' : row.dispatchable ? 'Register again' : 'Register'}
          </Button>
        )}
      </div>
    </div>
  );
}
