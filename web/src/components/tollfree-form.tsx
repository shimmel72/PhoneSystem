import { useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { post, put, useAction } from '../lib/hooks';
import { phone as fmtPhone, dateTime } from '../lib/format';
import { Button, ErrorNote, Field, Input, LoadingBlock, Modal, Select, Toggle } from './ui';

/**
 * The form a toll-free number is verified with, for texting.
 *
 * The account's administrator can fill it in; the platform looks it over and
 * sends it to Telnyx. What the account has said about itself elsewhere is
 * filled in to start with, and each such answer says where it came from,
 * because a person has to check it before it is sent.
 */

type Values = Record<string, string | string[] | boolean>;
type Form = {
  did_id: number;
  e164: string;
  status: 'not_started' | 'pending' | 'approved' | 'rejected';
  reason: string;
  provider_status: string;
  request_id: string;
  locked: string;
  saved: boolean;
  revision: number;
  values: Values;
  filled: Record<string, string>;
  gaps: string[];
  warnings: string[];
  sent_at: string | null;
  changed: string[];
  choices: { volumes: string[]; use_cases: string[]; registration_types: string[]; states: string[] };
};
type Held = { id: string; status: string; reason: string; business_name: string; numbers: number; created_at: string | null };

const KINDS: [string, string][] = [
  ['PRIVATE_PROFIT', 'Private company'],
  ['PUBLIC_PROFIT', 'Company on a stock exchange'],
  ['NON_PROFIT', 'Non-profit'],
  ['GOVERNMENT', 'Government'],
  ['SOLE_PROPRIETOR', 'Sole proprietor (no EIN)'],
];

type Ask = { key: string; label: string; hint?: string; long?: boolean; placeholder?: string; company?: boolean };
const BUSINESS: Ask[] = [
  { key: 'business_name', label: 'Legal business name', hint: 'Exactly as registered, with Inc. or LLC. A sole proprietor gives their own name.' },
  { key: 'doing_business_as', label: 'Name customers know' },
  { key: 'registration_number', label: 'Registration number', placeholder: '12-3456789', company: true, hint: 'In the United States, the EIN' },
];
const ADDRESS: Ask[] = [
  { key: 'website', label: 'Website', placeholder: 'https://', hint: 'It has to be working and show the business’s name' },
  { key: 'street', label: 'Street address' },
  { key: 'street2', label: 'Suite or floor (optional)' },
  { key: 'city', label: 'City' },
  { key: 'state', label: 'State, in full', placeholder: 'Ohio' },
  { key: 'postal_code', label: 'ZIP code' },
];
const CONTACT: Ask[] = [
  { key: 'contact_first_name', label: 'First name' },
  { key: 'contact_last_name', label: 'Last name' },
  { key: 'contact_email', label: 'Email', hint: 'Best at the website’s own domain' },
  { key: 'contact_phone', label: 'Phone' },
];
const TEXTS: Ask[] = [
  { key: 'use_case_summary', label: 'What is sent, and to whom', long: true, placeholder: 'Appointment reminders to patients who asked for them' },
  { key: 'sample_messages', label: 'Two or three sample texts', long: true, placeholder: 'Acme: your appointment is on Tuesday at 10am. Reply STOP to opt out.', hint: 'Real wording, naming the business and saying how to stop' },
  { key: 'opt_in', label: 'How people agree to receive texts', long: true, placeholder: 'Patients tick a box on the sign-up form at acme.com/join that says…' },
];
const REPLIES: Ask[] = [
  { key: 'opt_in_reply', label: 'Reply when somebody agrees (optional)', long: true },
  { key: 'help_reply', label: 'Reply to HELP (optional)', long: true },
  { key: 'opt_in_keywords', label: 'Words people text to agree (optional)', placeholder: 'START, YES' },
  { key: 'privacy_url', label: 'Privacy policy (optional)', placeholder: 'https://' },
  { key: 'terms_url', label: 'Terms (optional)', placeholder: 'https://' },
  { key: 'more', label: 'Anything else the carriers should know (optional)', long: true },
];
const LABELS = Object.fromEntries([...BUSINESS, ...ADDRESS, ...CONTACT, ...TEXTS, ...REPLIES].map((a) => [a.key, a.label.replace(/ \(optional\)$/, '')]));
Object.assign(LABELS, {
  entity_type: 'Kind of organisation', registration_type: 'Kind of registration number', registration_country: 'Country of registration', volume: 'Texts a month',
  use_case: 'Use case', opt_in_links: 'Links that show how people agree', age_gated: 'Age-restricted content', provider_name: 'Applying on the business’s behalf',
  verify_token: 'Campaign Verify token',
});

const boxClass =
  'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 disabled:bg-slate-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:disabled:bg-neutral-900';

export function TollFreeModal({
  didId, platform, telnyxReady, q, keyOf, onClose,
}: { didId: number; platform: boolean; telnyxReady: boolean; q: (p: string) => string; keyOf: unknown[]; onClose: () => void }) {
  const formKey = ['texting', 'tollfree-form', didId];
  const { data, isLoading, error } = useQuery({
    queryKey: formKey,
    queryFn: () => api<Form>(q(`/numbers/${didId}/tollfree-form`)),
    // Somebody is typing in it: a refresh behind their back would undo that.
    refetchOnWindowFocus: false,
    // Read afresh each time it is opened. Its status moves while it is closed,
    // and one remembered as "with the carriers" could not be corrected.
    gcTime: 0,
  });
  const [edited, setEdited] = useState<Values>({});
  const [checked, setChecked] = useState(false);
  const [token, setToken] = useState('');
  const [looking, setLooking] = useState(false);

  const all = [keyOf, formKey];
  const values: Values = { ...data?.values, ...edited };
  // What was typed stays on the screen until it is saved, whatever is read
  // again meanwhile.
  const saveForm = async () => {
    const saved = (await put(q(`/numbers/${didId}/tollfree-form`), { revision: data?.revision, values })) as Form;
    setEdited({});
    return saved;
  };
  const save = useAction({ request: saveForm, invalidate: all, success: 'Form saved' });
  const send = useAction({
    request: async () => {
      // Everything on the screen is what gets sent, suggestions included, so
      // it is saved as it stands first.
      const now = Object.keys(edited).length || !data?.saved || Object.keys(data.filled).length ? await saveForm() : data;
      return post(q(`/platform/numbers/${didId}/tollfree-send`), { revision: now.revision, checked, ...(token ? { verify_token: token } : {}) });
    },
    success: 'Sent to Telnyx',
    onDone: onClose,
  });
  const act = useAction({
    request: (action: string) => post(q(`/platform/numbers/${didId}/${action}`)),
    invalidate: all,
    success: (_d, action) => (action === 'tollfree-delete' ? 'Request deleted at Telnyx' : 'Status checked'),
  });
  // Saving can have worked where sending did not, so what is shown is read again either way.
  const qc = useQueryClient();
  const readAgain = () => all.forEach((key) => qc.invalidateQueries({ queryKey: key }));
  const busy = save.isPending || send.isPending || act.isPending;

  const change = (key: string, v: string | string[] | boolean) => {
    setEdited((e) => ({ ...e, [key]: v }));
    setChecked(false);
  };
  const locked = Boolean(data?.locked);
  const problem = save.error ?? send.error;
  const wrong = (problem instanceof ApiError && problem.details) || {};
  const errorAt = (key: string) => wrong[`values.${key}`] ?? wrong[key];

  const box = (a: Ask) => {
    const common = { value: String(values[a.key] ?? ''), placeholder: a.placeholder, disabled: locked, 'aria-invalid': errorAt(a.key) ? true : undefined };
    const from = data?.filled[a.key] && edited[a.key] === undefined ? `From ${data.filled[a.key]}` : '';
    return (
      <Field key={a.key} label={a.label} error={errorAt(a.key)} hint={from || a.hint} className={a.long ? 'sm:col-span-2' : undefined}>
        {a.long
          ? <textarea rows={2} maxLength={500} className={boxClass} {...common} onChange={(e) => change(a.key, e.target.value)} />
          : <Input maxLength={500} list={a.key === 'state' ? 'tollfree-states' : undefined} {...common} onChange={(e) => change(a.key, e.target.value)} />}
      </Field>
    );
  };
  const choice = (key: string, options: [string, string][], blank = 'Choose…') => (
    <Field label={LABELS[key]} error={errorAt(key)} hint={data?.filled[key] && edited[key] === undefined ? `From ${data.filled[key]}` : undefined}>
      <Select value={String(values[key] ?? '')} disabled={locked} onChange={(e) => change(key, e.target.value)}>
        <option value="">{blank}</option>
        {options.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
      </Select>
    </Field>
  );
  const same = (list: string[] = []) => list.map((v) => [v, v] as [string, string]);
  const company = values.entity_type !== 'SOLE_PROPRIETOR';
  const again = Boolean(data?.request_id);

  return (
    <>
    <Modal open wide onClose={() => (looking ? setLooking(false) : onClose())} title={data ? `Toll-free verification for ${fmtPhone(data.e164)}` : 'Toll-free verification'}
      description="Carriers block texts from a toll-free number until they have read this form and approved it. It usually takes one to two weeks.">
      {isLoading && <LoadingBlock label="Loading the form" />}
      <ErrorNote error={error} />
      {data && (
        <form className="space-y-6" onSubmit={(e) => { e.preventDefault(); save.mutate(undefined); }}>
          <div className="space-y-2 text-sm text-slate-700 empty:hidden dark:text-neutral-300">
            {!data.locked && Object.keys(data.filled).length > 0 && (
              <p>Some answers are filled in from what the account has said elsewhere, and each says where it is from. Check every one before saving.</p>
            )}
            {data.status === 'rejected' && (
              <p role="alert" className="text-red-700 dark:text-red-300">Rejected: {data.reason || 'no reason was given'}. Correct what it names, and it can be sent again.</p>
            )}
            {data.status === 'pending' && data.reason && (
              <p role="alert" className="text-amber-800 dark:text-amber-300">Sent back with a question: {data.reason}</p>
            )}
            {data.locked && <p>{data.locked}</p>}
            {(data.provider_status || data.sent_at) && (
              <p className="text-xs text-slate-500 dark:text-neutral-400">
                {data.sent_at ? `Sent ${dateTime(data.sent_at)}. ` : ''}
                {data.provider_status ? `Telnyx says: ${data.provider_status}. ` : ''}
                {data.request_id ? `Request ${data.request_id}.` : ''}
              </p>
            )}
            {!data.locked && data.sent_at && data.changed.length > 0 && (
              <p className="text-xs text-slate-500 dark:text-neutral-400">Changed since it was sent: {data.changed.map((k) => LABELS[k] ?? k).join(', ')}.</p>
            )}
          </div>

          <Part title="The business">
            {choice('entity_type', KINDS)}
            {BUSINESS.filter((a) => !a.company || company).map(box)}
            {company && choice('registration_type', same(data.choices.registration_types))}
            {company && box({ key: 'registration_country', label: LABELS.registration_country, placeholder: 'US' })}
            {ADDRESS.map(box)}
            <datalist id="tollfree-states">{data.choices.states.map((s) => <option key={s} value={s} />)}</datalist>
          </Part>
          <Part title="Who the carriers can ask">{CONTACT.map(box)}</Part>
          <Part title="What is sent">
            {choice('use_case', same(data.choices.use_cases))}
            {choice('volume', same(data.choices.volumes))}
            {TEXTS.map(box)}
            <Field className="sm:col-span-2" label="Links that show how people agree, one to a line" error={errorAt('opt_in_links') ?? Object.entries(wrong).find(([k]) => k.includes('opt_in_links'))?.[1]}
              hint="At least one: the sign-up page, or a picture of the paper form. Anybody must be able to open it.">
              <textarea rows={2} className={boxClass} disabled={locked} placeholder="https://"
                value={(values.opt_in_links as string[] | undefined ?? []).join('\n')}
                onChange={(e) => change('opt_in_links', e.target.value.split('\n'))} />
            </Field>
            <Toggle checked={Boolean(values.age_gated)} disabled={locked} label="The texts are for adults only" onChange={(v) => change('age_gated', v)} />
          </Part>
          <Part title="Replies and policies">{REPLIES.map(box)}</Part>
          {platform && (
            <Part title="Platform">
              {box({ key: 'provider_name', label: LABELS.provider_name, hint: 'The provider applying for the business. Only the platform sees this.' })}
              {values.use_case === 'Political' && (
                <Field label={LABELS.verify_token} error={errorAt('verify_token')} hint="Political texting needs one. It is sent and not kept.">
                  <Input value={token} autoComplete="off" onChange={(e) => setToken(e.target.value)} />
                </Field>
              )}
            </Part>
          )}

          {!locked && data.warnings.length > 0 && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
              <p className="font-medium">Worth changing before it is sent</p>
              <ul className="mt-1 list-disc space-y-1 pl-5">{data.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
            </div>
          )}
          {!locked && data.gaps.length > 0 && <p className="text-xs text-slate-500 dark:text-neutral-400">Still needed: {data.gaps.join(', ')}.</p>}
          <ErrorNote error={problem ?? act.error} />

          {!locked && platform && (
            <label className="flex items-start gap-2 text-sm text-slate-700 dark:text-neutral-300">
              <input type="checkbox" className="mt-0.5" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
              I have checked every field with the customer. What is on this form is sent to Telnyx and the carriers as it stands.
            </label>
          )}
          {!locked && !platform && <p className="text-sm text-slate-600 dark:text-neutral-400">Save the form when it is right. Your provider sends it.</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>Close</Button>
            {platform && (
              <Button type="button" variant="ghost" disabled={!telnyxReady || busy} onClick={() => setLooking(true)}>Look for it at Telnyx</Button>
            )}
            {platform && again && (
              <Button type="button" disabled={!telnyxReady || busy} onClick={() => act.mutate('tollfree-refresh')}>Check status now</Button>
            )}
            {platform && again && data.status === 'rejected' && (
              <Button type="button" variant="ghost" disabled={!telnyxReady || busy}
                onClick={() => window.confirm('Delete the rejected request at Telnyx? The form is kept here, and can be sent as a new request.') && act.mutate('tollfree-delete')}>
                Delete at Telnyx
              </Button>
            )}
            {!locked && <Button type="submit" variant={platform ? 'secondary' : 'primary'} disabled={busy}>Save</Button>}
            {!locked && platform && (
              <Button type="button" variant="primary" disabled={!telnyxReady || !checked || busy}
                title={telnyxReady ? undefined : 'No Telnyx API key on this platform: use “Record verification”'}
                onClick={() => send.mutate(undefined, { onSettled: readAgain })}>
                {send.isPending ? 'Sending…' : again ? 'Save and send the correction' : 'Save and send to Telnyx'}
              </Button>
            )}
          </div>
        </form>
      )}
    </Modal>
    {looking && <AtTelnyx didId={didId} q={q} invalidate={all} onClose={() => setLooking(false)} />}
    </>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset>
      <legend className="mb-2 text-sm font-semibold text-slate-900 dark:text-neutral-100">{title}</legend>
      <div className="grid gap-3 sm:grid-cols-2">{children}</div>
    </fieldset>
  );
}

/** Requests for this number made in the Telnyx portal, or sent from here without an answer. */
function AtTelnyx({ didId, q, invalidate, onClose }: { didId: number; q: (p: string) => string; invalidate: unknown[][]; onClose: () => void }) {
  const [copy, setCopy] = useState(false);
  const found = useQuery({
    queryKey: ['texting', 'tollfree-requests', didId],
    queryFn: () => api<Held[]>(q(`/platform/numbers/${didId}/tollfree-requests`)),
    gcTime: 0,
  });
  const use = useAction({
    request: (id: string) => post(q(`/platform/numbers/${didId}/tollfree-use`), { request_id: id, copy }),
    invalidate,
    success: 'The request is followed from here now',
    onDone: onClose,
  });
  return (
    <Modal open onClose={onClose} title="Requests at Telnyx for this number">
      <div className="space-y-3 text-sm text-slate-700 dark:text-neutral-300">
        {found.isLoading && <LoadingBlock label="Asking Telnyx" />}
        <ErrorNote error={found.error} />
        {found.data?.length === 0 && <p>Telnyx holds none, so the form can be sent as a new request.</p>}
        {(found.data ?? []).map((r) => (
          <div key={r.id} className="space-y-1 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
            <p className="font-medium text-slate-900 dark:text-neutral-100">{r.business_name || 'No business name'}: {r.status || 'no status'}</p>
            {r.reason && <p>{r.reason}</p>}
            <p className="break-all text-xs text-slate-500 dark:text-neutral-400">
              {r.created_at ? `Made ${dateTime(r.created_at)}. ` : ''}Covers {r.numbers} number{r.numbers === 1 ? '' : 's'}. {r.id}
            </p>
            <Button size="sm" disabled={use.isPending} onClick={() => use.mutate(r.id)}>Use this one</Button>
          </div>
        ))}
        {Boolean(found.data?.length) && (
          <>
            <Toggle checked={copy} label="Also fill the form here with what that request says" onChange={setCopy} />
            <p className="text-xs text-slate-500 dark:text-neutral-400">
              Check that it is this customer’s business. A number that belonged to somebody else before can still have their request.
            </p>
          </>
        )}
        <ErrorNote error={use.error} />
      </div>
    </Modal>
  );
}
