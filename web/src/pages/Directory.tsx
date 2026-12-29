import { Fragment, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, download, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenantScope } from '../lib/tenant';
import { del, post, put, useAction } from '../lib/hooks';
import { phone } from '../lib/format';
import { PhoneNumber } from '../components/PhoneNumber';
import { PresenceOf } from '../components/presence';
import { usePresence } from '../lib/presence';
import { SharedContactsCard, type SharedContact } from '../components/shared-contacts';
import { SitesCard, type Site } from '../components/sites';
import { Badge, Button, Card, CardHeader, EmptyState, ErrorNote, Field, Input, LoadingBlock, Modal, PageHeader, Select } from '../components/ui';

/**
 * The company directory: everybody on the account, how to reach them, and
 * the sites and departments they are grouped by; and the contacts they share.
 *
 * Everyone on the account can read it. Administrators also keep the list of
 * sites and departments here and place people on them. None of it changes
 * where a call goes. A site can have a number its lines show, and an address
 * that is offered for the phones put there; the 911 address itself is each
 * phone's own (components/sites.tsx).
 */

type Person = {
  id: number;
  name: string;
  email: string;
  job_title: string;
  site_id: number | null;
  department_id: number | null;
  site: string | null;
  department: string | null;
  extensions: string[];
  direct_numbers: string[];
};
type Dept = { id: number; name: string; main_number: string; people: number };
type Directory = { people: Person[]; contacts?: SharedContact[]; sites: Site[]; departments: Dept[] };

export function DirectoryPage() {
  const { params, ready } = useTenantScope();
  const { canEdit } = useAuth();
  const key = ['directory', params];
  const { data, error, isPending } = useQuery({ queryKey: key, queryFn: () => api<Directory>(`/organisation/directory${qs(params)}`), enabled: ready });
  const calls = usePresence()?.calls_known;
  const [search, setSearch] = useState('');
  const [site, setSite] = useState('');
  const [dept, setDept] = useState('');
  const [editing, setEditing] = useState<Person | null>(null);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.people ?? []).filter(
      (p) =>
        (!site || String(p.site_id ?? '') === site) &&
        (!dept || String(p.department_id ?? '') === dept) &&
        (!q || [p.name, p.job_title, p.email, ...p.extensions, ...p.direct_numbers].some((v) => String(v).toLowerCase().includes(q))),
    );
  }, [data, search, site, dept]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Directory"
        subtitle="Everybody on the account and how to reach them"
        actions={
          <Button needs="GET /api/organisation/directory.csv" as="a" href={`/api/organisation/directory.csv${qs(params)}`} onClick={(e) => downloadCsv(e, params)}>
            Download spreadsheet
          </Button>
        }
      />
      {error && <ErrorNote error={error} />}
      {isPending && ready ? (
        <LoadingBlock />
      ) : data ? (
        <>
          <Card>
            <div className="grid gap-3 p-4 sm:grid-cols-3">
              <Field label="Search">
                <Input value={search} placeholder="Name, title, extension or number" onChange={(e) => setSearch(e.target.value)} />
              </Field>
              <Field label="Site">
                <Select value={site} onChange={(e) => setSite(e.target.value)}>
                  <option value="">All sites</option>
                  {data.sites.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Department">
                <Select value={dept} onChange={(e) => setDept(e.target.value)}>
                  <option value="">All departments</option>
                  {data.departments.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            {calls === false && <p className="px-4 pb-3 text-xs text-slate-600 dark:text-neutral-300">The portal cannot hear the phone system at the moment, so nobody is shown on a call.</p>}
            {shown.length ? (
              <ul className="divide-y divide-slate-100 border-t border-slate-100 dark:divide-neutral-800 dark:border-neutral-800">
                {shown.map((p) => (
                  <li key={p.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-sm">
                    <div className="min-w-[12rem]">
                      <div className="font-medium text-slate-800 dark:text-neutral-100">{p.name}</div>
                      <div className="text-xs text-slate-500 dark:text-neutral-400">{[p.job_title, p.department, p.site].filter(Boolean).join(' · ') || ' '}</div>
                      <PresenceOf id={p.id} className="max-w-56" />
                    </div>
                    <div className="text-slate-700 dark:text-neutral-300">{p.extensions.length ? <>Ext <Numbers of={p} each={p.extensions} is="extension" /></> : ''}</div>
                    <div className="text-slate-700 dark:text-neutral-300"><Numbers of={p} each={p.direct_numbers} is="outside" /></div>
                    <a className="text-brand-600 dark:text-brand-400" href={`mailto:${p.email}`}>
                      {p.email}
                    </a>
                    {canEdit && (
                      <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setEditing(p)}>
                        Edit
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState title="Nobody matches" hint="Try a different search or filter." />
            )}
          </Card>
          <SharedContactsCard contacts={data.contacts ?? []} search={search} canEdit={canEdit} params={params} queryKey={key} />
          {canEdit && (
            <div className="grid gap-6 lg:grid-cols-2">
              <SitesCard sites={data.sites} params={params} />
              <DepartmentsCard rows={data.departments} params={params} queryKey={key} />
            </div>
          )}
          {editing && <PersonModal person={editing} data={data} params={params} queryKey={key} onClose={() => setEditing(null)} />}
        </>
      ) : null}
    </div>
  );
}

/** Somebody's numbers, each to press; on their own row they are only read. */
function Numbers({ of, each, is }: { of: Person; each: string[]; is: 'outside' | 'extension' }) {
  const { user, isCustomer } = useAuth();
  const own = isCustomer && user?.id === of.id;
  return (
    <>
      {each.map((n, i) => (
        <Fragment key={n}>
          {i > 0 && ', '}
          {own ? <span className="tnum">{phone(n)}</span> : <PhoneNumber value={n} is={is} name={of.name} />}
        </Fragment>
      ))}
    </>
  );
}

/** The spreadsheet needs the session, which a plain link would not send. */
function downloadCsv(e: React.MouseEvent, params: Record<string, any>) {
  e.preventDefault();
  download(`/organisation/directory.csv${qs(params)}`, 'directory.csv').catch((err) => alert(err?.message ?? 'The download did not work'));
}

function PersonModal({ person, data, params, queryKey, onClose }: { person: Person; data: Directory; params: Record<string, any>; queryKey: any[]; onClose: () => void }) {
  const [form, setForm] = useState({ site_id: person.site_id ?? '', department_id: person.department_id ?? '', job_title: person.job_title ?? '' });
  const save = useAction({
    request: () =>
      put(`/organisation/people/${person.id}${qs(params)}`, {
        site_id: form.site_id === '' ? null : Number(form.site_id),
        department_id: form.department_id === '' ? null : Number(form.department_id),
        job_title: form.job_title,
      }),
    // Their line may show another number from here on.
    invalidate: [queryKey, ['sites'], ['extensions'], ['caller-id']],
    success: 'Saved',
    onDone: onClose,
  });
  return (
    <Modal open onClose={onClose} title={person.name}>
      <div className="space-y-4">
        <Field label="Job title">
          <Input value={form.job_title} onChange={(e) => setForm({ ...form, job_title: e.target.value })} />
        </Field>
        <Field label="Site" hint="Their calls show the site’s number, unless their line has one of its own. Their phones stay on the site each is on.">
          <Select value={form.site_id} onChange={(e) => setForm({ ...form, site_id: e.target.value })}>
            <option value="">None</option>
            {data.sites.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Department">
          <Select value={form.department_id} onChange={(e) => setForm({ ...form, department_id: e.target.value })}>
            <option value="">None</option>
            {data.departments.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </Select>
        </Field>
        {save.error && <ErrorNote error={save.error} />}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(undefined)}>
            Save
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function DepartmentsCard({ rows, params, queryKey }: { rows: Dept[]; params: Record<string, any>; queryKey: any[] }) {
  const [name, setName] = useState('');
  const add = useAction({
    request: () => post(`/organisation/departments${qs(params)}`, { name }),
    invalidate: [queryKey],
    success: 'Added',
    onDone: () => setName(''),
  });
  const remove = useAction({
    request: (id: number) => del(`/organisation/departments/${id}${qs(params)}`),
    invalidate: [queryKey],
    success: 'Removed; the people on it are now on none',
  });
  return (
    <Card>
      <CardHeader title="Departments" subtitle="Your teams, for grouping the directory." />
      <div className="space-y-3 p-5">
        {rows.map((r) => (
          <div key={r.id} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-medium text-slate-800 dark:text-neutral-100">{r.name}</span>
            <Badge>
              {r.people} {r.people === 1 ? 'person' : 'people'}
            </Badge>
            <Button needs="DELETE /api/organisation/departments/:id" size="sm" variant="ghost" className="ml-auto" onClick={() => remove.mutate(r.id)}>
              Remove
            </Button>
          </div>
        ))}
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Name" className="flex-1">
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Button variant="primary" disabled={!name.trim() || add.isPending} onClick={() => add.mutate(undefined)}>
            Add
          </Button>
        </div>
        {add.error && <ErrorNote error={add.error} />}
      </div>
    </Card>
  );
}
