import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { fieldError } from '../lib/errors';
import { useAuth } from '../lib/auth';
import { may } from '../lib/may';
import { post, put, useAction } from '../lib/hooks';
import { Badge, Button, ErrorNote, Field, Input, Modal, Select, StatusDot } from './ui';

/**
 * A device's 911 address, wherever a device is shown.
 *
 * A 911 address belongs to a device -- the thing that is somewhere -- and to
 * nothing else: not to the person who holds it, not to the line it rings as,
 * not to a phone number. So every screen that shows a device can set its
 * address, and each does it with this form and the same four requests the
 * Emergency page has always made: save (PUT /e911/:deviceId), check the
 * address (validate), register it with the carrier (register), and read back
 * what the carrier holds (carrier). One form, so two screens cannot come to
 * save an address differently.
 *
 * The rows come from GET /e911 -- one per device, with the address hidden
 * from a plain user for a colleague's device.
 */

/** One device's row from GET /e911. */
export type E911Row = {
  device_id: number;
  label: string;
  kind: string;
  user_id: number | null;
  user_name: string | null;
  email: string | null;
  extension_number: string | null;
  is_mine: boolean;
  location_id: number | null;
  caller_name: string | null;
  street: string | null;
  unit: string | null;
  city: string | null;
  state: string | null;
  postal_code: string | null;
  country: string | null;
  status: string | null;
  updated_at: string | null;
  callback_number: string | null;
  /**
   * The callback number when nobody types one: a number that rings this
   * phone's own line where the account has one, and otherwise the best it
   * has. Chosen by the server (emergencyCallback), with where it rings and
   * what is wrong with that, if anything.
   */
  direct_number?: string | null;
  direct_rings?: string | null;
  direct_warning?: string | null;
  /** 'typed' when a person typed callback_number for this phone; anything else is the portal's choice. */
  callback_source?: string | null;
  /** What the carrier was given when the phone was registered, and still holds. */
  registered_callback?: string | null;
  /** The number a 911 call from this phone calls back to today, and what ringing it reaches. */
  calls_back?: string | null;
  calls_back_rings?: string | null;
  calls_back_answers?: boolean | null;
  /** 'answered', 'message' (only a voicemail box), 'nobody', or 'unknown' for a number that is not the account's. */
  calls_back_reach?: string | null;
  calls_back_source?: string | null;
  callback_warning?: string | null;
  /** What is wrong between what the carrier holds and what would be sent now, in words. */
  callback_gap?: string | null;
  /**
   * The carrier holds a number that is not the account's, on a registration
   * from before the portal recorded who chose it: a person may have typed it
   * on purpose, and it should not be replaced without somebody looking.
   */
  may_be_typed?: boolean | null;
  /** 'emergency_only' for a phone that can call 911, 933, 988 and 711 and nothing else. */
  device_status?: string;
  /** The name a 911 call from this phone carries, and a note when it is worth a second look. */
  sent_name?: string | null;
  name_note?: string | null;
  provider: string | null;
  provider_endpoint_id: string | null;
  provider_error: string | null;
  dispatchable: boolean;
  formatted: string;
  /**
   * Whether the person looking may register this device with the carrier:
   * an administrator, or the person a mobile app or softphone is assigned to.
   * Absent from a server that has not been updated yet.
   */
  may_register?: boolean;
  /**
   * The site the phone is on, with its address when that is complete: what the
   * form below can be filled in from. A 911 call never looks at it.
   */
  site?: { id: number; name: string; address?: Record<'street' | 'unit' | 'city' | 'state' | 'postal_code' | 'country' | 'formatted', string> };
  /** Set while nobody has said whether the phone is at its site's address. */
  site_check?: { site: string; offers: string; may_keep: boolean; reason: string } | null;
};

export const DEVICE_KINDS: Record<string, string> = {
  desk_phone: 'Desk phone',
  softphone: 'Softphone',
  mobile: 'Mobile app',
  webrtc: 'Browser phone',
  ata: 'ATA / analogue',
  conference: 'Conference phone',
  test_phone: 'Test phone',
};

type Tone = 'good' | 'warning' | 'critical' | 'neutral';

/**
 * Where a device's 911 address stands, in the fewest words: registered and
 * live, saved and not registered, or no address -- by the same rules the
 * server counts a device as covered (isDispatchable in services/e911.js),
 * read from the row's own `dispatchable` rather than worked out again here.
 */
export function e911Summary(row: E911Row | null | undefined): { tone: Tone; label: string; hint: string } {
  if (!row) return { tone: 'neutral', label: '—', hint: '' };
  if (row.dispatchable) {
    return row.provider_error
      ? { tone: 'warning', label: 'registered, not yet activated', hint: row.provider_error }
      : { tone: 'good', label: 'registered and live', hint: row.formatted ? `A 911 call from it carries ${row.formatted}` : 'A 911 call from it carries its address' };
  }
  if (!row.location_id) {
    return { tone: 'critical', label: 'no address', hint: 'A 911 call from this device would carry no address. Set one.' };
  }
  if (row.status === 'rejected') {
    return { tone: 'critical', label: 'rejected by the carrier', hint: row.provider_error || 'Correct the address and register again.' };
  }
  if (row.status === 'pending') {
    return { tone: 'warning', label: 'carrier validating', hint: 'The carrier is still validating this address. Register again to finish.' };
  }
  return {
    tone: 'warning',
    label: 'saved, not registered',
    hint: 'Saved here, but the carrier has not been told — a 911 call would carry no address until it is registered.',
  };
}

/** The summary as a badge, with its explanation on hover. */
export function E911Badge({ row }: { row: E911Row | null | undefined }) {
  const s = e911Summary(row);
  if (!row) return <span className="text-xs text-slate-400 dark:text-neutral-500">—</span>;
  return (
    <span title={s.hint}>
      <Badge tone={s.tone}>
        <StatusDot tone={s.tone} />
        {s.label}
      </Badge>
    </span>
  );
}

/**
 * What an account still has wrong with 911, in red, on the pages where phones
 * are added and looked at: phones in service whose 911 call carries no
 * address, and an on-site alert that reaches nobody. Shows nothing when there
 * is nothing wrong, and nothing to somebody who could not put it right.
 *
 * Both used to be on the Emergency page and nowhere else, which is a page
 * nobody opens until they need it.
 */
export function E911Gaps({ params }: { params: Record<string, any> }) {
  const { user } = useAuth();
  const plain = user?.role === 'customer_user';
  const { data } = useQuery({
    queryKey: ['e911-coverage', params],
    queryFn: () =>
      api<{ gaps: { label: string; device_status?: string }[]; notify_problem?: string; account_cancelled?: boolean; site_checks?: { label: string; may_keep: boolean }[] }>(
        `/e911/coverage${qs(params)}`,
      ),
    enabled: !plain && may('GET /api/e911/coverage'),
  });
  if (plain || !data || data.account_cancelled) return null;
  // One kept for emergency calls is counted: calling 911 is all it is there for.
  const phones = data.gaps.filter((g) => g.device_status === 'active' || g.device_status === 'emergency_only');
  // Ones that carry an address, and are on a site that is somewhere else. The
  // others are in the count above.
  const elsewhere = (data.site_checks ?? []).filter((c) => c.may_keep);
  if (!phones.length && !data.notify_problem && !elsewhere.length) return null;
  const named = phones.slice(0, 3).map((g) => g.label).join(', ');
  return (
    <div
      role="status"
      className="mb-6 flex flex-col gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="min-w-0 space-y-1">
        {phones.length > 0 && (
          <p>
            <span className="font-medium">
              {phones.length} {phones.length === 1 ? 'phone has' : 'phones have'} no registered 911 address
            </span>{' '}
            ({named}
            {phones.length > 3 ? ` and ${phones.length - 3} more` : ''}). A 911 call from {phones.length === 1 ? 'it' : 'any of them'} would
            connect, and the dispatcher would not be told where it came from.
          </p>
        )}
        {elsewhere.length > 0 && (
          <p>
            <span className="font-medium">
              {elsewhere.length} {elsewhere.length === 1 ? 'phone was' : 'phones were'} put on a site that is not at{' '}
              {elsewhere.length === 1 ? 'its' : 'their'} 911 address
            </span>{' '}
            ({elsewhere.slice(0, 3).map((c) => c.label).join(', ')}
            {elsewhere.length > 3 ? ` and ${elsewhere.length - 3} more` : ''}). Responders would be sent to the address{' '}
            {elsewhere.length === 1 ? 'it has' : 'each has'}.
          </p>
        )}
        {data.notify_problem && (
          <p>
            <span className="font-medium">Nobody on site would be told of a 911 call:</span> {data.notify_problem}.
          </p>
        )}
      </div>
      <Link to="/emergency" className="shrink-0 font-medium underline underline-offset-2">
        Put it right
      </Link>
    </div>
  );
}

export function LocationModal({ target, onClose }: { target: E911Row; onClose: () => void }) {
  const { isSuper, isCustomer, canEdit } = useAuth();
  // Registering commits something to the carrier under the account's name, so
  // it is an administrator's action even though editing the address is not --
  // except a mobile app or softphone, which its holder may register, since it
  // moves with them. The server says which (may_register) and decides.
  const canRegister = target.may_register ?? canEdit;
  const [form, setForm] = useState<any>({
    street: target.street ?? '',
    unit: target.unit ?? '',
    city: target.city ?? '',
    state: target.state ?? '',
    postal_code: target.postal_code ?? '',
    country: target.country ?? 'US',
    caller_name: target.caller_name ?? '',
    // Only a number a person typed for this phone is put in the field. The
    // one the portal chooses is shown beside it and never posted back: filled
    // in here, as it used to be, it came back looking typed, and was then
    // sent to the carrier at every registration whatever it had come to ring.
    callback_number: target.callback_source === 'typed' ? (target.callback_number ?? '') : '',
    status: target.status ?? 'unverified',
  });
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));
  // What is sent: the form, saying whether the number in it was typed. An
  // empty field says nothing was, and the portal chooses when it registers.
  const payload = () => ({
    ...form,
    callback_number: form.callback_number.trim(),
    callback_typed: Boolean(form.callback_number.trim()),
  });
  // What the carrier holds for a registered phone: the number it was given
  // then, which is the one on file for a phone registered before that was kept.
  const carrierHolds = target.provider_endpoint_id ? target.registered_callback || target.callback_number || '' : '';
  // Only fills the boxes in: the person reads it and saves it like any other.
  const site = target.site?.address;
  const offered = site && site.formatted !== target.formatted ? site : null;
  const [checked, setChecked] = useState<{ valid: boolean; errors: string[] } | null>(null);
  const [held, setHeld] = useState<any>(null);

  // The last of these is the red banner staff see on every page while 911
  // addresses registered under a simulated carrier have still to be sent
  // (SimulatedBanner). It names the accounts left to do, and each address
  // registered here takes one off -- so it is asked for again, rather than
  // left showing the list as it stood when the page was opened. The key is a
  // prefix of the banner's own, and for anybody but staff that query is never
  // enabled, so this does nothing for them.
  const invalidate = [['e911'], ['e911-coverage'], ['platform-providers']];

  const save = useAction({
    request: (body: any) => put(`/e911/${target.device_id}`, body),
    invalidate,
    success: 'Emergency location saved',
    onDone: onClose,
  });

  // Checking with the carrier before saving is what turns "the ZIP is wrong"
  // into something the person filling this in can act on.
  const check = useAction({
    request: (body: any) => post(`/e911/${target.device_id}/validate`, body),
    success: undefined,
    onDone: (result: any) => setChecked(result),
  });

  // What the carrier holds right now, read back by the ids the portal
  // stored. The portal's row says what it was told; this says whether it is
  // still true -- dynamic emergency addresses are not shown where the
  // carrier's own portal lists E911 on numbers.
  const carrier = useAction({
    request: () => api<any>(`/e911/${target.device_id}/carrier`),
    success: undefined,
    onDone: (result: any) => setHeld(result),
  });

  // The step that makes the address real. Saving records it here; this sends
  // it to the carrier and stores the ids a 911 call needs.
  const register = useAction({
    request: (body: any) => put(`/e911/${target.device_id}`, body).then(() => post(`/e911/${target.device_id}/register`)),
    invalidate,
    success: 'Registered with the carrier',
    onDone: onClose,
  });

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={`Emergency location — ${target.label}`}
      description={`Where responders are sent if 911 is dialled from this ${(DEVICE_KINDS[target.kind] ?? 'device').toLowerCase()}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button disabled={check.isPending} onClick={() => check.mutate(payload())}>
            {check.isPending ? 'Checking…' : 'Check address'}
          </Button>
          {Boolean(target.provider_endpoint_id) && (
            <Button disabled={carrier.isPending} onClick={() => carrier.mutate(undefined)}>
              {carrier.isPending ? 'Asking the carrier…' : 'Check with carrier'}
            </Button>
          )}
          <Button disabled={save.isPending} onClick={() => save.mutate(payload())}>
            {save.isPending ? 'Saving…' : 'Save only'}
          </Button>
          {canRegister && (
            <Button variant="primary" disabled={register.isPending} onClick={() => register.mutate(payload())}>
              {register.isPending ? 'Registering…' : 'Save & register with carrier'}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error || check.error || register.error || carrier.error} />

        {held && (
          <div
            className={
              held.ok
                ? 'rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-xs leading-relaxed text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300'
                : 'rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-xs leading-relaxed text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300'
            }
          >
            <div className="font-medium">{held.verdict}</div>
            <div className="tnum mt-1 opacity-80">
              Address: {held.address.found ? `${held.address.status || 'found'}${held.address.formatted ? `, ${held.address.formatted}` : ''}` : 'not found'}
              {' · '}
              Endpoint: {held.endpoint.found ? `${held.endpoint.status || 'found'}${held.endpoint.callback_number ? `, calls back ${held.endpoint.callback_number}` : ''}${held.endpoint.caller_name ? `, as ${held.endpoint.caller_name}` : ''}` : 'not found'}
            </div>
            {held.expected && (
              <div className="tnum mt-1 opacity-80">
                Sent if registered now: {held.expected.callback_number || 'no number'}, as {held.expected.caller_name}
              </div>
            )}
          </div>
        )}

        {checked && (
          <div
            className={
              checked.valid
                ? 'rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300'
                : 'rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300'
            }
          >
            {checked.valid ? (
              <p>The carrier recognises this address.</p>
            ) : (
              <>
                <p className="font-medium">The carrier would not accept this address</p>
                <ul className="mt-1 list-disc pl-4 text-xs">
                  {checked.errors.map((e) => (
                    <li key={e}>{e}</li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}

        {target.location_id && !target.provider_endpoint_id && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
            <p className="font-medium">This address is not with the carrier yet</p>
            <p className="mt-0.5 text-xs">
              It is recorded here, but a 911 call from this device would carry no location until it is
              registered.
            </p>
          </div>
        )}

        {target.callback_gap && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
            <p className="font-medium">What the carrier holds for this phone is not what would be sent now</p>
            <p className="mt-0.5 text-xs">{target.callback_gap}</p>
            {target.may_be_typed && carrierHolds && form.callback_number.trim() !== carrierHolds && (
              <div className="mt-2">
                <Button size="sm" onClick={() => set({ callback_number: carrierHolds })}>
                  Keep {carrierHolds}
                </Button>
                <span className="ml-2 text-xs">puts it in the callback number below as typed. Then save.</span>
              </div>
            )}
          </div>
        )}

        {offered && (
          <div className="flex flex-col gap-2 rounded-lg border border-slate-200 px-3 py-2.5 text-sm text-slate-700 sm:flex-row sm:items-center sm:justify-between dark:border-neutral-800 dark:text-neutral-300">
            <p>
              On the site {target.site?.name}: {offered.formatted}
            </p>
            <Button
              size="sm"
              className="shrink-0"
              onClick={() =>
                set({ street: offered.street, unit: offered.unit, city: offered.city, state: offered.state, postal_code: offered.postal_code, country: offered.country })
              }
            >
              Fill in this address
            </Button>
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Street address" className="sm:col-span-2" error={fieldError(save.error, 'street')}>
            <Input value={form.street} onChange={(e) => set({ street: e.target.value })} placeholder="1400 Carnegie Ave" />
          </Field>
          <Field
            label="Floor, suite or room"
            className="sm:col-span-2"
            hint="How responders find them inside the building — required by RAY BAUM'S Act where it applies"
          >
            <Input value={form.unit} onChange={(e) => set({ unit: e.target.value })} placeholder="Suite 200" />
          </Field>
          <Field label="City" error={fieldError(save.error, 'city')}>
            <Input value={form.city} onChange={(e) => set({ city: e.target.value })} />
          </Field>
          <Field label="State" error={fieldError(save.error, 'state')}>
            <Input value={form.state} onChange={(e) => set({ state: e.target.value })} placeholder="OH" />
          </Field>
          <Field label="ZIP / postal code" error={fieldError(save.error, 'postal_code')}>
            <Input value={form.postal_code} onChange={(e) => set({ postal_code: e.target.value })} />
          </Field>
          <Field label="Country">
            <Input value={form.country} onChange={(e) => set({ country: e.target.value.toUpperCase() })} maxLength={2} />
          </Field>
          <Field
            label="Callback number"
            className="sm:col-span-2"
            hint={
              form.callback_number.trim()
                ? `Typed for this phone: it is sent as it is, and kept every time the phone is registered. Type it with its country code, like +15125550199; ten digits are read as a US or Canadian number. Clear it to let the portal choose${target.direct_number ? ` (${target.direct_number}, which ${target.direct_rings})` : ''}.`
                : target.direct_number
                  ? `What a dispatcher rings if the call drops. Leave blank and the portal sends ${target.direct_number}, which ${target.direct_rings}. Type a number only to send a different one — it must reach this person, not an internal extension.`
                  : 'What a dispatcher rings if the call drops. This account has no number the portal can send: type one that reaches this person, or give the account a number.'
            }
            error={fieldError(save.error, 'callback_number')}
          >
            <Input
              value={form.callback_number}
              onChange={(e) => set({ callback_number: e.target.value })}
              placeholder={target.direct_number || '+12165550123'}
            />
          </Field>
          {(carrierHolds || (!form.callback_number.trim() && target.direct_warning)) && (
            <div className="space-y-1 text-xs sm:col-span-2">
              {carrierHolds && (
                <p className="tnum text-slate-600 dark:text-neutral-300">
                  The carrier holds {carrierHolds} for this phone
                  {target.calls_back_rings ? `, which ${target.calls_back_rings}` : ''}. It keeps that number until the
                  phone is registered again.
                </p>
              )}
              {!form.callback_number.trim() && target.direct_warning && (
                <p className="font-medium text-amber-800 dark:text-amber-300">{target.direct_warning}</p>
              )}
            </div>
          )}
          <Field
            label="Name sent to the dispatcher"
            className="sm:col-span-2"
            hint={
              form.caller_name.trim()
                ? 'Typed for this phone: it is sent as it is, whoever the phone is given to later. Clear it to send the company name and the name of the person the phone belongs to.'
                : `Leave blank to send the company name and the name of the person the phone belongs to${target.sent_name ? ` — ${target.sent_name}` : ''}`
            }
          >
            <Input value={form.caller_name} onChange={(e) => set({ caller_name: e.target.value })} />
          </Field>
          {target.name_note && (
            <p className="text-xs font-medium text-amber-800 dark:text-amber-300 sm:col-span-2">{target.name_note}</p>
          )}
          {!isCustomer && (
            <Field
              label="Validation status"
              hint="Set by the operator once the carrier has accepted the address"
            >
              <Select value={form.status} onChange={(e) => set({ status: e.target.value })}>
                <option value="unverified">Unverified</option>
                <option value="pending">Carrier validating</option>
                <option value="verified">Verified</option>
                <option value="rejected">Rejected by carrier</option>
              </Select>
            </Field>
          )}
        </div>

        <p className="rounded-lg bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:bg-neutral-900 dark:text-neutral-400">
          Changing the address marks it unverified until the carrier validates it again. The previous
          address is kept in the activity log — after an incident, what the system held at the time of the
          call is the question that gets asked.
          {isSuper && ' Registering the address with the upstream carrier is a separate step; this records it.'}
        </p>
      </div>
    </Modal>
  );
}
