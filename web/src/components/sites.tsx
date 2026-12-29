import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { del, post, put, useAction } from '../lib/hooks';
import { fieldError } from '../lib/errors';
import { phone } from '../lib/format';
import { may } from '../lib/may';
import { Badge, Button, Card, CardHeader, ErrorNote, Field, Input, LoadingBlock, Modal, Select, cx } from './ui';

/**
 * An account's sites: which people and phones are at each, the number its
 * lines show, and the address that is offered for the phones put there.
 *
 * Offered, and nothing more. The rule is one 911 address for each phone, given
 * to that phone by a person, so putting a phone on a site changes no address.
 * It asks: SiteCheckList below, one phone at a time, with no button that
 * answers for several. It is asked where a phone is put on a site and again on
 * the Emergency page, until somebody has answered.
 */

export type Site = {
  id: number;
  name: string;
  address: string;
  main_number: string;
  notes?: string;
  people: number;
  phones: number;
  caller_id?: string;
  street?: string;
  unit?: string;
  city?: string;
  state?: string;
  postal_code?: string;
  country?: string;
};

/** One phone somebody has to answer about, from the server (services/site-address.js). */
export type SiteCheck = {
  device_id: number;
  label: string;
  number: string | null;
  user_name: string | null;
  /** Its own 911 address today, in one line, or ''. */
  address: string;
  site_id: number;
  site: string;
  /** The site's address in one line, or '' when it has none to offer. */
  offers: string;
  may_keep: boolean;
  reason: string;
};

type Params = Record<string, any>;

/** Everything that shows a site, a caller ID or a 911 address. */
const TOUCHED = [['directory'], ['sites'], ['devices'], ['extensions'], ['caller-id'], ['e911'], ['e911-coverage'], ['platform-providers']];

export const useSites = (params: Params, enabled = true) =>
  useQuery({ queryKey: ['sites', params], queryFn: () => api<Site[]>(`/organisation/sites${qs(params)}`), enabled: enabled && may('GET /api/organisation/sites') });

// ------------------------------------------------------------ the 911 question ---

type Answer = 'here' | 'keep';
/** Read-only staff see which phones are waiting, and are not asked about them. */
export const mayAnswerForSites = () => may('POST /api/e911/:deviceId/site-address');
type Said = { check: SiteCheck; answer: Answer; error: unknown };

/**
 * The phones to answer about, each with its own buttons.
 *
 * What was said stays on the page after the phone has left the list, because
 * one answer can end with the address saved and the carrier refusing it, and a
 * row that disappears at that moment looks like one that was dealt with.
 */
export function SiteCheckList({ checks, onOther }: { checks: SiteCheck[]; onOther?: (deviceId: number) => void }) {
  const [said, setSaid] = useState<Record<number, Said>>({});
  const listed = new Set(checks.map((c) => c.device_id));
  const rows = [...checks, ...Object.values(said).map((s) => s.check).filter((c) => !listed.has(c.device_id))];
  return (
    <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
      {rows.map((c) => (
        <CheckRow
          key={c.device_id}
          check={c}
          said={said[c.device_id]}
          onSaid={(s) => setSaid((all) => ({ ...all, [c.device_id]: s }))}
          onOther={onOther}
        />
      ))}
    </ul>
  );
}

function CheckRow({ check: c, said, onSaid, onOther }: { check: SiteCheck; said?: Said; onSaid: (s: Said) => void; onOther?: (deviceId: number) => void }) {
  const qc = useQueryClient();
  const answer = useAction<Answer>({
    // The address goes with the answer: "yes" is about the one on the screen,
    // and the server refuses it if the site's has been changed since.
    request: async (a) => {
      try {
        await post(`/e911/${c.device_id}/site-address`, { answer: a, address: a === 'here' ? c.offers : '' });
        onSaid({ check: c, answer: a, error: null });
      } catch (error) {
        onSaid({ check: c, answer: a, error });
        throw error;
      } finally {
        // Refused or not: the address can have been saved and then refused.
        for (const queryKey of TOUCHED) qc.invalidateQueries({ queryKey });
      }
    },
  });
  // The same question as the one answered. A site that has moved since is another.
  const settled = said && !said.error && said.check.reason === c.reason && said.check.offers === c.offers;
  return (
    <li className="space-y-2 py-3 text-sm first:pt-0 last:pb-0" data-device={c.device_id}>
      <div>
        <span className="font-medium text-slate-800 dark:text-neutral-100">{c.label}</span>
        <span className="text-slate-500 dark:text-neutral-400">
          {c.number ? ` · ext ${c.number}` : ''}
          {c.user_name ? ` · ${c.user_name}` : ''}
        </span>
      </div>
      {settled ? (
        <p className="font-medium text-emerald-700 dark:text-emerald-400">
          {said.answer === 'here' ? `Registered for 911 at ${c.offers}.` : `Kept: its 911 address is still ${c.address}.`}
        </p>
      ) : (
        <>
          <p className="text-slate-600 dark:text-neutral-300">{c.reason}</p>
          {c.offers && mayAnswerForSites() && (
            <p className="text-slate-800 dark:text-neutral-200">
              Is this phone at <span className="font-medium">{c.offers}</span>?
            </p>
          )}
          {Boolean(said?.error) && <ErrorNote error={said?.error} />}
          <div className="flex flex-wrap gap-2">
            {c.offers && (
              <Button needs="POST /api/e911/:deviceId/site-address" size="sm" variant="primary" disabled={answer.isPending} onClick={() => answer.mutate('here')}>
                {answer.isPending && answer.variables === 'here' ? 'Registering…' : 'Yes, register it there'}
              </Button>
            )}
            {c.may_keep && (
              <Button needs="POST /api/e911/:deviceId/site-address" size="sm" disabled={answer.isPending} onClick={() => answer.mutate('keep')}>
                Keep the address it has
              </Button>
            )}
            {onOther && (
              <Button needs="PUT /api/e911/:deviceId" size="sm" variant="ghost" disabled={answer.isPending} onClick={() => onOther(c.device_id)}>
                Type another address
              </Button>
            )}
          </div>
        </>
      )}
    </li>
  );
}

/** Asked straight after phones were put on a site. */
export function SiteChecksModal({
  checks,
  warning,
  onOther,
  onClose,
}: {
  checks: SiteCheck[];
  /** That nobody would be told of a 911 call, when a phone was just added to an account like that. */
  warning?: string;
  onOther?: (deviceId: number) => void;
  onClose: () => void;
}) {
  const one = checks.length === 1;
  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={one ? `Is ${checks[0].label} at ${checks[0].site}?` : `911 addresses of ${checks.length} phones`}
      description={`The site is saved. ${one ? 'Its 911 address has' : 'Their 911 addresses have'} not been changed.`}
      footer={<Button onClick={onClose}>Close</Button>}
    >
      <div className="space-y-4">
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          Responders go to the 911 address each phone has of its own, whatever site it is on. Until you answer,{' '}
          {one ? 'this phone keeps' : 'these phones keep'} what {one ? 'it has' : 'they have'} and{' '}
          {one ? 'is' : 'are'} listed on the Emergency (E911) page.
        </p>
        <SiteCheckList checks={checks} onOther={onOther} />
        {warning && (
          <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
            {warning}{' '}
            <Link to="/emergency" className="font-medium underline underline-offset-2">
              Say who is told
            </Link>
          </p>
        )}
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------ the sites ---

export function SitesCard({ sites, params }: { sites: Site[]; params: Params }) {
  const [editing, setEditing] = useState<Site | 'new' | null>(null);
  const [placing, setPlacing] = useState<Site | null>(null);
  const [checks, setChecks] = useState<SiteCheck[] | null>(null);
  // A line whose phones are on two sites, or a site whose number has left the
  // account: the calls go out showing something else, and nothing says so.
  const { data: shown } = useQuery({
    queryKey: ['caller-id', params],
    queryFn: () => api<{ lines: { extension_id: number; number: string; display_name: string; warning: string | null }[] }>(`/caller-id${qs(params)}`),
    enabled: sites.some((s) => s.caller_id) && may('GET /api/caller-id'),
  });
  const wrong = (shown?.lines ?? []).filter((l) => l.warning);
  const remove = useAction({
    request: (s: Site) => del(`/organisation/sites/${s.id}${qs(params)}`),
    invalidate: TOUCHED,
    success: 'Removed; the people and phones on it are now on none',
  });
  return (
    <Card>
      <CardHeader
        title="Sites"
        subtitle="Your offices: the number each shows when it calls out, and the address offered for the phones there. A phone’s 911 address stays its own."
        action={
          <Button needs="POST /api/organisation/sites" size="sm" variant="primary" className="shrink-0 whitespace-nowrap" onClick={() => setEditing('new')}>
            Add a site
          </Button>
        }
      />
      <ErrorNote error={remove.error} />
      {sites.length ? (
        <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
          {sites.map((s) => (
            <li key={s.id} className="space-y-1 px-5 py-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-slate-800 dark:text-neutral-100">{s.name}</span>
                <Badge>
                  {s.people} {s.people === 1 ? 'person' : 'people'} · {s.phones} phone{s.phones === 1 ? '' : 's'}
                </Badge>
              </div>
              <p className="text-xs text-slate-500 dark:text-neutral-400">
                {s.address || 'No address'}
                {' · '}
                {s.caller_id ? <span className="tnum">calls show {phone(s.caller_id)}</span> : 'calls show the account’s number'}
              </p>
              <div className="flex flex-wrap gap-1.5 pt-1">
                <Button needs={['PUT /api/organisation/people', 'PUT /api/organisation/devices']} size="sm" onClick={() => setPlacing(s)}>
                  People and phones
                </Button>
                <Button needs="PUT /api/organisation/sites/:id" size="sm" variant="ghost" onClick={() => setEditing(s)}>
                  Edit
                </Button>
                <Button
                  needs="DELETE /api/organisation/sites/:id"
                  size="sm"
                  variant="ghost"
                  disabled={remove.isPending}
                  onClick={() =>
                    confirm(
                      `Remove ${s.name}? Its people and phones are then on no site${s.caller_id ? ', and their calls stop showing its number' : ''}. No phone’s 911 address changes, and any question still open about one is dropped: check the phones that were moved here.`,
                    ) && remove.mutate(s)
                  }
                >
                  Remove
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-5 py-6 text-sm text-slate-500 dark:text-neutral-400">
          None yet. Add one for each office if you have more than one.
        </p>
      )}
      {wrong.length > 0 && (
        <div className="border-t border-amber-200 bg-amber-50 px-5 py-3 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          <p className="font-medium">Calls from {wrong.length === 1 ? 'this line do' : 'these lines do'} not show the number that was chosen</p>
          <ul className="mt-1 max-h-40 list-disc space-y-0.5 overflow-y-auto pl-4">
            {wrong.map((l) => (
              <li key={l.extension_id}>
                {l.number} {l.display_name}: {l.warning}.
              </li>
            ))}
          </ul>
        </div>
      )}
      {editing && <SiteModal site={editing === 'new' ? null : editing} params={params} onClose={() => setEditing(null)} />}
      {placing && (
        <MembersModal
          site={placing}
          params={params}
          onClose={(asked) => {
            setPlacing(null);
            if (asked?.length) setChecks(asked);
          }}
        />
      )}
      {checks && <SiteChecksModal checks={checks} onClose={() => setChecks(null)} />}
    </Card>
  );
}

const PARTS = ['street', 'unit', 'city', 'state', 'postal_code', 'country'] as const;

function SiteModal({ site, params, onClose }: { site: Site | null; params: Params; onClose: () => void }) {
  const [form, setForm] = useState({
    name: site?.name ?? '',
    main_number: site?.main_number ?? '',
    caller_id: site?.caller_id ?? '',
    notes: site?.notes ?? '',
    street: site?.street ?? '',
    unit: site?.unit ?? '',
    city: site?.city ?? '',
    state: site?.state ?? '',
    postal_code: site?.postal_code ?? '',
    country: site?.country || 'US',
  });
  const set = (p: Partial<typeof form>) => setForm((f) => ({ ...f, ...p }));
  const { data: numbers = [] } = useQuery({
    queryKey: ['caller-id-numbers', params],
    queryFn: () => api<any[]>(`/caller-id/numbers${qs(params)}`),
    enabled: may('GET /api/caller-id/numbers'),
  });
  const nameless = Boolean(form.caller_id) && numbers.some((n) => n.e164 === form.caller_id && !n.live);
  const gone = form.caller_id && !numbers.some((n) => n.e164 === form.caller_id);
  // Written before a site's address was kept in parts: shown, and kept as it
  // is until the parts are filled in.
  const words = site?.address && !site.street ? site.address : '';
  const moves = Boolean(site?.phones) && PARTS.some((p) => (site?.[p] ?? '') !== form[p] && !(p === 'country' && !site?.country));
  const save = useAction({
    request: () => {
      const body = { ...form, address: words || site?.address || '' };
      return site ? put(`/organisation/sites/${site.id}${qs(params)}`, body) : post(`/organisation/sites${qs(params)}`, body);
    },
    invalidate: TOUCHED,
    success: site ? 'Site saved' : 'Site added. Choose the people and phones there next.',
    onDone: onClose,
  });
  const err = (f: string) => fieldError(save.error, f);
  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={site ? `Edit ${site.name}` : 'Add a site'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!form.name.trim() || save.isPending} onClick={() => save.mutate(undefined)}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" error={err('name')}>
            <Input value={form.name} maxLength={80} onChange={(e) => set({ name: e.target.value })} placeholder="Akron" />
          </Field>
          <Field label="Main number" hint="For people to read in the directory" error={err('main_number')}>
            <Input value={form.main_number} onChange={(e) => set({ main_number: e.target.value })} />
          </Field>
          <Field
            label="Number its calls show"
            className="sm:col-span-2"
            error={err('caller_id')}
            hint="For lines here that have no caller ID of their own. A line’s own number still wins, and a 911 call always sends the number of the phone it is made from."
          >
            <Select value={form.caller_id} onChange={(e) => set({ caller_id: e.target.value })}>
              <option value="">The account’s number, as now</option>
              {gone && <option value={form.caller_id}>{phone(form.caller_id)} — no longer on this account</option>}
              {numbers.map((n) => (
                <option key={n.id} value={n.e164}>
                  {phone(n.e164)}
                  {n.live ? ` — ${n.live}` : ''}
                  {n.label ? ` (${n.label})` : ''}
                </option>
              ))}
            </Select>
            {nameless && (
              <span className="mt-1 block text-xs text-amber-700 dark:text-amber-400">
                No caller name is published for this number, so calls that show it do not carry your company’s name. Phone numbers is where one is published.
              </span>
            )}
          </Field>
        </div>
        <div>
          <p className="text-sm font-medium text-slate-800 dark:text-neutral-200">Address</p>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">
            Offered as the 911 address of each phone you put here. It is not put on any phone until you say that phone is
            there.
          </p>
          {words && (
            <p className="mt-2 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600 dark:bg-neutral-950 dark:text-neutral-300">
              Written now: {words}. Fill in the boxes below so it can be offered for the phones here.
            </p>
          )}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Street address" className="sm:col-span-2" error={err('street')}>
            <Input value={form.street} onChange={(e) => set({ street: e.target.value })} placeholder="1400 Carnegie Ave" />
          </Field>
          <Field
            label="Floor, suite or room"
            className="sm:col-span-2"
            error={err('unit')}
            hint="Only if the whole site has the same one. A phone on another floor needs its own, typed on that phone."
          >
            <Input value={form.unit} onChange={(e) => set({ unit: e.target.value })} />
          </Field>
          <Field label="City" error={err('city')}>
            <Input value={form.city} onChange={(e) => set({ city: e.target.value })} />
          </Field>
          <Field label="State" error={err('state')}>
            <Input value={form.state} onChange={(e) => set({ state: e.target.value })} placeholder="OH" />
          </Field>
          <Field label="ZIP / postal code" error={err('postal_code')}>
            <Input value={form.postal_code} onChange={(e) => set({ postal_code: e.target.value })} />
          </Field>
          <Field label="Country" error={err('country')}>
            <Input value={form.country} maxLength={2} onChange={(e) => set({ country: e.target.value.toUpperCase() })} />
          </Field>
          {moves && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 sm:col-span-2 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
              The phones here keep the 911 addresses they have. Any that then differs from this one is listed on the
              Emergency (E911) page for somebody to answer.
            </p>
          )}
          <Field label="Notes" className="sm:col-span-2" hint="Seen by administrators only" error={err('notes')}>
            <Input value={form.notes} onChange={(e) => set({ notes: e.target.value })} />
          </Field>
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------- who is on a site ---

type Member = { id: number; site_id: number | null; name: string; about: string; find: string; stays?: boolean; user_id?: number | null };

/** Phones that stay where they are put, and so are asked about for 911. Apps go about with their holder. */
const STAYS = ['desk_phone', 'ata', 'fax_ata', 'conference'];

/**
 * The people and the phones on one site, ticked.
 *
 * Both in one dialog, because they are placed on the same day and mean
 * different things: the person's site decides which number their calls show,
 * and the phone's is where the handset stands.
 */
function MembersModal({ site, params, onClose }: { site: Site; params: Params; onClose: (checks?: SiteCheck[]) => void }) {
  const directory = useQuery({
    queryKey: ['directory', params],
    queryFn: () => api<{ people: any[]; sites: Site[] }>(`/organisation/directory${qs(params)}`),
  });
  const devices = useQuery({ queryKey: ['devices', params], queryFn: () => api<any[]>(`/devices${qs(params)}`) });
  const names = new Map((directory.data?.sites ?? []).map((s) => [s.id, s.name]));
  const people: Member[] = (directory.data?.people ?? []).map((p) => ({
    id: p.id,
    site_id: p.site_id,
    name: p.name,
    about: [p.extensions.length ? `ext ${p.extensions.join(', ')}` : '', p.department, p.job_title].filter(Boolean).join(' · '),
    find: [p.name, p.email, p.job_title, p.department, ...p.extensions].join(' '),
  }));
  const phones: Member[] = (devices.data ?? [])
    .filter((d) => d.kind !== 'test_phone')
    .map((d) => ({
      id: d.id,
      site_id: d.site_id ?? null,
      name: d.label,
      about: [d.user_name || 'Shared', d.extension_number ? `ext ${d.extension_number}` : '', d.phone_model_name, STAYS.includes(d.kind) ? '' : 'goes about with its holder'].filter(Boolean).join(' · '),
      find: [d.label, d.user_name, d.user_email, d.extension_number, d.phone_model_name, d.mac_address].join(' '),
      stays: STAYS.includes(d.kind),
      user_id: d.user_id,
    }));
  const [tab, setTab] = useState<'people' | 'phones'>('people');
  const [search, setSearch] = useState('');
  /** Only what was changed, so a list that is refreshed underneath keeps its own. */
  const [ticks, setTicks] = useState<{ people: Record<number, boolean>; phones: Record<number, boolean> }>({ people: {}, phones: {} });
  const on = (kind: 'people' | 'phones', m: Member) => ticks[kind][m.id] ?? m.site_id === site.id;
  const tick = (kind: 'people' | 'phones', ids: number[], value: boolean) =>
    setTicks((t) => ({ ...t, [kind]: { ...t[kind], ...Object.fromEntries(ids.map((id) => [id, value])) } }));
  const changes = (kind: 'people' | 'phones', all: Member[]) => ({
    add: all.filter((m) => on(kind, m) && m.site_id !== site.id).map((m) => m.id),
    drop: all.filter((m) => !on(kind, m) && m.site_id === site.id).map((m) => m.id),
  });
  const p = changes('people', people);
  const d = changes('phones', phones);
  const total = p.add.length + p.drop.length + d.add.length + d.drop.length;

  const save = useAction<void, SiteCheck[]>({
    request: async () => {
      const send = async (path: string, field: string, ids: number[], to: number | null) => {
        const out: any[] = [];
        // As many as one request takes.
        for (let i = 0; i < ids.length; i += 500) out.push(await put(`/organisation/${path}${qs(params)}`, { [field]: ids.slice(i, i + 500), site_id: to }));
        return out;
      };
      await send('people', 'user_ids', p.drop, null);
      await send('people', 'user_ids', p.add, site.id);
      await send('devices', 'device_ids', d.drop, null);
      return (await send('devices', 'device_ids', d.add, site.id)).flatMap((r) => r.site_checks ?? []);
    },
    invalidate: TOUCHED,
    success: 'Saved',
    onDone: (checks) => onClose(checks),
  });

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (tab === 'people' ? people : phones).filter((m) => !q || m.find.toLowerCase().includes(q));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, search, directory.data, devices.data]);
  const loading = directory.isPending || devices.isPending;
  // The desk phones of the people ticked: usually exactly the phones there.
  const here = new Set(people.filter((m) => on('people', m)).map((m) => m.id));
  const theirs = phones.filter((m) => m.stays && m.user_id && here.has(m.user_id) && !on('phones', m)).map((m) => m.id);

  return (
    <Modal
      open
      onClose={() => onClose()}
      wide
      title={`People and phones at ${site.name}`}
      footer={
        <>
          <span className="mr-auto self-center text-xs text-slate-500 dark:text-neutral-400" role="status">
            {total ? `${total} change${total === 1 ? '' : 's'} not saved` : 'No changes'}
          </span>
          <Button onClick={() => onClose()}>Cancel</Button>
          <Button variant="primary" disabled={!total || save.isPending} onClick={() => save.mutate()}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <ErrorNote error={save.error || directory.error || devices.error} />
        <div className="flex gap-2" role="tablist">
          {(['people', 'phones'] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              onClick={() => setTab(t)}
              className={cx(
                'rounded-lg px-3 py-1.5 text-sm font-medium [@media(pointer:coarse)]:min-h-11',
                tab === t
                  ? 'bg-slate-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
                  : 'text-slate-600 hover:bg-slate-100 dark:text-neutral-300 dark:hover:bg-neutral-800',
              )}
            >
              {t === 'people' ? 'People' : 'Phones'} ({(t === 'people' ? people : phones).filter((m) => on(t, m)).length})
            </button>
          ))}
        </div>
        <p className="text-xs text-slate-500 dark:text-neutral-400">
          {tab === 'people'
            ? `Whose calls show ${site.caller_id ? phone(site.caller_id) : 'this site’s number, once it has one'}, unless their line has a number of its own.`
            : 'Where the handsets stand. Moving one here changes no 911 address: you are asked about each phone afterwards. A line nobody holds shows the number of the site its phone is on.'}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={tab === 'people' ? 'Name, title or extension' : 'Phone, person, extension or MAC'} aria-label="Search" className="sm:max-w-xs" />
          <Button size="sm" disabled={!shown.some((m) => !on(tab, m))} onClick={() => tick(tab, shown.map((m) => m.id), true)}>
            Tick all{search.trim() ? ' found' : ''}
          </Button>
          {tab === 'phones' && theirs.length > 0 && (
            <Button size="sm" onClick={() => tick('phones', theirs, true)}>
              Tick the {theirs.length === 1 ? 'desk phone' : `${theirs.length} desk phones`} of the people here
            </Button>
          )}
        </div>
        {loading ? (
          <LoadingBlock />
        ) : shown.length ? (
          <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-neutral-800 dark:border-neutral-800">
            {shown.map((m) => (
              <li key={m.id}>
                <label className="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm hover:bg-slate-50 dark:hover:bg-neutral-800/50">
                  <input type="checkbox" className="h-4 w-4 shrink-0" checked={on(tab, m)} onChange={(e) => tick(tab, [m.id], e.target.checked)} />
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium text-slate-800 dark:text-neutral-100">{m.name}</span>
                    <span className="block text-xs text-slate-500 dark:text-neutral-400">{m.about}</span>
                  </span>
                  {m.site_id !== null && m.site_id !== site.id && (
                    <span className={cx('shrink-0 text-xs', on(tab, m) ? 'font-medium text-amber-700 dark:text-amber-400' : 'text-slate-500 dark:text-neutral-400')}>
                      {on(tab, m) ? 'moves from' : 'at'} {names.get(m.site_id) ?? 'another site'}
                    </span>
                  )}
                </label>
              </li>
            ))}
          </ul>
        ) : (
          <p className="py-6 text-center text-sm text-slate-500 dark:text-neutral-400">{search.trim() ? 'Nothing matches that search.' : `No ${tab} on this account yet.`}</p>
        )}
      </div>
    </Modal>
  );
}
