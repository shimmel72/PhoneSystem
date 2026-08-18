import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, download, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTenant, useTenantScope } from '../lib/tenant';
import { del, fieldErrors, patch, post, useAction } from '../lib/hooks';
import { StatTile } from '../components/charts';
import {
  Badge, Button, Card, CardHeader, Column, DataTable, EmptyState, ErrorNote, Field, Input,
  LoadingBlock, Modal, PageHeader, Select, cx,
} from '../components/ui';

/**
 * Phone provisioning.
 *
 * A phone that supports it boots, asks a server for a file named after its own
 * MAC address, and configures itself from what comes back. Two halves, and
 * this screen is both of them: the makes and models the platform knows how to
 * write a file for, and the phones on this account that a file can be built
 * for right now.
 *
 * The second half is the one that earns the screen. "Which of these twelve
 * handsets can I actually provision, and what is the other three waiting for"
 * is otherwise a question you answer by opening twelve device records.
 */

type Model = {
  id: number;
  reseller_id: number | null;
  reseller_name: string | null;
  vendor: string;
  model: string;
  file_pattern: string;
  format: 'text' | 'xml';
  template: string;
  notes: string;
  status: string;
  devices?: number;
};

type Variable = { name: string; description: string };

type Ready = { device_id: number; label: string; mac: string; filename: string; model: string };
type Blocked = { device_id: number; label: string; problems: string[] };

export function Provisioning() {
  const { canEdit, isSuper, isCustomer } = useAuth();
  const { entered, current } = useTenant();
  const { params, ready } = useTenantScope();
  const [editing, setEditing] = useState<Model | null>(null);
  const [creating, setCreating] = useState(false);
  const [viewing, setViewing] = useState<Ready | null>(null);
  const [error, setError] = useState<unknown>(null);

  const { data: catalogue, isLoading } = useQuery({
    queryKey: ['phone-models'],
    queryFn: () => api<any>('/provisioning/models', { envelope: true }),
  });
  const models: Model[] = catalogue?.data ?? [];
  const variables: Variable[] = catalogue?.variables ?? [];

  // Only inside a customer: the per-phone half needs to know whose phones.
  const { data: status } = useQuery({
    queryKey: ['provisioning-status', params],
    queryFn: () => api<any>(`/provisioning/status${qs(params)}`),
    enabled: ready && entered,
  });
  const readyPhones: Ready[] = status?.ready ?? [];
  const blocked: Blocked[] = status?.blocked ?? [];

  // Editing a template is the reseller's or the platform's; a customer picks
  // from what they are offered.
  const mayEdit = canEdit && !isCustomer;
  const mine = (m: Model) => isSuper || m.reseller_id !== null;

  const remove = useAction({
    request: (m: Model) => del(`/provisioning/models/${m.id}`),
    invalidate: [['phone-models']],
    success: 'Phone model removed',
  });
  const copy = useAction({
    request: (m: Model) => post(`/provisioning/models/${m.id}/copy`),
    invalidate: [['phone-models']],
    success: 'Copied — this one is yours to edit',
  });

  const bundle = useAction({
    request: () => download(`/provisioning/bundle${qs(params)}`, 'provisioning.tar'),
    success: 'Archive downloaded — tar xf it into your provisioning directory',
  });

  const modelColumns: Column<Model>[] = [
    {
      key: 'model',
      header: 'Phone',
      render: (m) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">
            {m.vendor} {m.model}
          </p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">
            {m.reseller_name ? `${m.reseller_name}'s own` : 'Platform template'}
            {m.status !== 'active' && ' · disabled'}
          </p>
        </div>
      ),
    },
    {
      key: 'file',
      header: 'Phone asks for',
      render: (m) => <span className="tnum text-xs">{m.file_pattern}</span>,
    },
    { key: 'format', header: 'Format', render: (m) => <Badge tone="neutral">{m.format}</Badge> },
    {
      key: 'devices',
      header: 'In use',
      align: 'right',
      render: (m) => <span className="tnum text-xs">{m.devices ?? 0}</span>,
    },
    {
      key: 'act',
      header: '',
      align: 'right',
      render: (m) =>
        mayEdit && (
          <div className="flex justify-end gap-1.5">
            <Button size="sm" onClick={() => setEditing(m)}>
              {mine(m) ? 'Edit' : 'View'}
            </Button>
            {!mine(m) && (
              <Button size="sm" onClick={() => copy.mutate(m)}>
                Copy
              </Button>
            )}
            {mine(m) && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => confirm(`Remove the ${m.vendor} ${m.model} template?`) && remove.mutate(m)}
              >
                Delete
              </Button>
            )}
          </div>
        ),
    },
  ];

  const phoneColumns: Column<Ready>[] = [
    {
      key: 'label',
      header: 'Phone',
      render: (p) => (
        <div>
          <p className="font-medium text-slate-900 dark:text-neutral-100">{p.label}</p>
          <p className="text-xs text-slate-500 dark:text-neutral-400">{p.model}</p>
        </div>
      ),
    },
    { key: 'mac', header: 'MAC', render: (p) => <span className="tnum text-xs">{p.mac}</span> },
    {
      key: 'file',
      header: 'Serves as',
      render: (p) => <span className="tnum text-xs">{p.filename}</span>,
    },
    {
      key: 'act',
      header: '',
      align: 'right',
      render: (p) => (
        <div className="flex justify-end gap-1.5">
          <Button size="sm" onClick={() => setViewing(p)}>
            View file
          </Button>
          <Button
            size="sm"
            onClick={() =>
              download(`/provisioning/devices/${p.device_id}/file`, p.filename).catch(setError)
            }
          >
            Download
          </Button>
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Phone provisioning"
        subtitle={
          entered
            ? `Config files for ${current?.name ?? 'this account'}'s handsets, and the makes and models they are built from`
            : 'The makes and models this platform can write a config file for'
        }
        actions={
          <div className="flex gap-2">
            {entered && (
              <Button disabled={bundle.isPending || !readyPhones.length} onClick={() => bundle.mutate(undefined)}>
                {bundle.isPending ? 'Building…' : 'Download all'}
              </Button>
            )}
            {mayEdit && (
              <Button variant="primary" onClick={() => setCreating(true)}>
                Add a phone model
              </Button>
            )}
          </div>
        }
      />

      <ErrorNote error={error ?? bundle.error ?? copy.error ?? remove.error} />

      <div className="mb-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatTile label="Phone models" value={String(models.length)} sub="Makes and models with a template" />
        {entered ? (
          <>
            <StatTile
              label="Phones ready"
              value={String(readyPhones.length)}
              tone={readyPhones.length ? 'good' : undefined}
              sub="A file can be built for these now"
            />
            <StatTile
              label="Waiting on something"
              value={String(blocked.length)}
              tone={blocked.length ? 'warning' : undefined}
              sub="Usually a missing MAC or model"
            />
            <StatTile
              label="Vendors"
              value={String(new Set(models.map((m) => m.vendor)).size)}
              sub="Yealink, Grandstream, Polycom…"
            />
          </>
        ) : (
          <>
            <StatTile
              label="Vendors"
              value={String(new Set(models.map((m) => m.vendor)).size)}
              sub="Makes covered by a template"
            />
            <StatTile
              label="Yours"
              value={String(models.filter((m) => m.reseller_id !== null).length)}
              sub="Templates you added or copied"
            />
            <StatTile
              label="Phones using them"
              value={String(models.reduce((n, m) => n + (m.devices ?? 0), 0))}
              sub="Across every account"
            />
          </>
        )}
      </div>

      {entered && (
        <div className="mb-6 grid gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader
              title="Phones ready to provision"
              subtitle="Serve each file from your provisioning server under the name shown"
            />
            <DataTable
              columns={phoneColumns}
              rows={readyPhones}
              rowKey={(p) => p.device_id}
              dense
              empty="No phone here has both a model and a MAC address yet"
            />
          </Card>

          <Card>
            <CardHeader
              title="Not ready yet"
              subtitle="What each one is waiting for — none of this is visible on the device list"
            />
            {blocked.length ? (
              // Grouped by reason rather than listed per phone. An account
              // where twenty handsets are all missing a template produced
              // twenty identical paragraphs, and the one phone with a
              // different problem was invisible in the middle of them.
              <ul className="max-h-[28rem] divide-y divide-slate-200 overflow-y-auto dark:divide-neutral-800">
                {groupByReason(blocked).map((group) => (
                  <li key={group.reason} className="px-5 py-3">
                    <p className="text-xs leading-relaxed text-amber-700 dark:text-amber-400">{group.reason}</p>
                    <p className="mt-1.5 text-xs text-slate-600 dark:text-neutral-400">
                      <span className="font-medium text-slate-900 dark:text-neutral-100">
                        {group.labels.length} phone{group.labels.length === 1 ? '' : 's'}:
                      </span>{' '}
                      {group.labels.slice(0, 8).join(', ')}
                      {group.labels.length > 8 && ` and ${group.labels.length - 8} more`}
                    </p>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="px-5 py-6">
                <p className="text-sm text-slate-500 dark:text-neutral-400">
                  Every active phone on this account can be provisioned.
                </p>
              </div>
            )}
          </Card>
        </div>
      )}

      <Card>
        <CardHeader
          title="Phone models"
          subtitle="One template per make and model — the file name the phone asks for, and what goes in it"
        />
        {isLoading ? (
          <LoadingBlock />
        ) : models.length ? (
          <DataTable columns={modelColumns} rows={models} rowKey={(m) => m.id} paginate="phone-models" />
        ) : (
          <EmptyState
            title="No phone models yet"
            hint="Add the make and model of a handset, and the config file it expects, and every phone of that model can be provisioned from it."
            action={mayEdit && <Button variant="primary" onClick={() => setCreating(true)}>Add a phone model</Button>}
          />
        )}
      </Card>

      {(creating || editing) && (
        <ModelModal
          model={editing}
          variables={variables}
          readOnly={!!editing && !mine(editing)}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      )}
      {viewing && <FileModal phone={viewing} onClose={() => setViewing(null)} />}
    </>
  );
}

/** Phones waiting on the same thing, said once. */
function groupByReason(blocked: Blocked[]) {
  const groups = new Map<string, string[]>();
  for (const b of blocked) {
    const reason = b.problems.join(' ');
    groups.set(reason, [...(groups.get(reason) ?? []), b.label]);
  }
  return [...groups]
    .map(([reason, labels]) => ({ reason, labels }))
    .sort((a, b) => b.labels.length - a.labels.length);
}

const textareaClass =
  'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs shadow-sm ' +
  'focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 focus:outline-none ' +
  'dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100';

function ModelModal({
  model,
  variables,
  readOnly,
  onClose,
}: {
  model: Model | null;
  variables: Variable[];
  readOnly: boolean;
  onClose: () => void;
}) {
  const [form, setForm] = useState<any>(
    model ?? {
      vendor: '',
      model: '',
      file_pattern: '{mac}.cfg',
      format: 'text',
      template: '',
      notes: '',
      status: 'active',
    },
  );
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));
  const [preview, setPreview] = useState<any>(null);

  const save = useAction({
    request: (body: any) =>
      model ? patch(`/provisioning/models/${model.id}`, body) : post('/provisioning/models', body),
    invalidate: [['phone-models']],
    success: model ? 'Template saved' : 'Phone model added',
    onDone: onClose,
  });

  const tryIt = useAction({
    request: () =>
      post('/provisioning/preview', {
        template: form.template,
        format: form.format,
        file_pattern: form.file_pattern,
      }),
    onDone: setPreview,
  });

  // Named here as well as refused by the server, because the server only sees
  // it on save and this is the thing somebody is looking at while typing.
  const known = new Set(variables.map((v) => v.name));
  const unknown = [
    ...new Set(
      [...String(form.template ?? '').matchAll(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi)]
        .map((m) => m[1])
        .filter((n) => !known.has(n.toLowerCase())),
    ),
  ];

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={model ? `${model.vendor} ${model.model}` : 'Add a phone model'}
      description={
        readOnly
          ? 'A platform template. Copy it from the list to make one you can edit.'
          : 'The file this make and model asks for when it boots, and what goes in it'
      }
      footer={
        <>
          <Button onClick={onClose}>{readOnly ? 'Close' : 'Cancel'}</Button>
          {!readOnly && (
            <>
              <Button disabled={tryIt.isPending} onClick={() => tryIt.mutate(undefined)}>
                {tryIt.isPending ? 'Rendering…' : 'Preview'}
              </Button>
              <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(form)}>
                {save.isPending ? 'Saving…' : 'Save'}
              </Button>
            </>
          )}
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={save.error ?? tryIt.error} />

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Make" error={fieldErrors(save.error).vendor}>
            <Input
              value={form.vendor}
              disabled={readOnly}
              onChange={(e) => set({ vendor: e.target.value })}
              placeholder="Yealink"
            />
          </Field>
          <Field label="Model" error={fieldErrors(save.error).model}>
            <Input
              value={form.model}
              disabled={readOnly}
              onChange={(e) => set({ model: e.target.value })}
              placeholder="T54W"
            />
          </Field>
          <Field
            label="File the phone asks for"
            hint="{mac} becomes the handset's own MAC — Yealink {mac}.cfg, Grandstream cfg{mac}.xml, Polycom {mac}-phone.cfg"
          >
            <Input
              value={form.file_pattern}
              disabled={readOnly}
              onChange={(e) => set({ file_pattern: e.target.value })}
            />
          </Field>
          <Field label="Format" hint="Decides how a value with an & or a < in it is escaped">
            <Select value={form.format} disabled={readOnly} onChange={(e) => set({ format: e.target.value })}>
              <option value="text">Plain text (key = value)</option>
              <option value="xml">XML</option>
            </Select>
          </Field>
        </div>

        <Field
          label="Template"
          error={fieldErrors(save.error).template}
          hint="Anything in {{double braces}} is replaced per phone. Everything else is copied through."
        >
          <textarea
            rows={14}
            spellCheck={false}
            value={form.template}
            disabled={readOnly}
            onChange={(e) => set({ template: e.target.value })}
            className={textareaClass}
          />
        </Field>

        {/* A placeholder that names nothing renders as those characters, and
            the phone stores them as its password. Said while somebody is
            typing, not when a handset fails to register three days later. */}
        {!!unknown.length && (
          <p className="rounded-lg bg-red-50 px-3 py-2.5 text-xs leading-relaxed text-red-700 dark:bg-red-950/40 dark:text-red-300">
            Nothing is called {unknown.map((u) => `{{${u}}}`).join(', ')}. A phone would be given those
            characters exactly as written.
          </p>
        )}

        <details className="rounded-lg border border-slate-200 px-3 py-2 dark:border-neutral-800">
          <summary className="cursor-pointer text-xs font-medium text-slate-700 dark:text-neutral-300">
            What you can put in the template ({variables.length})
          </summary>
          <dl className="mt-2 space-y-1">
            {variables.map((v) => (
              <div key={v.name} className="flex gap-3 text-xs">
                <dt className="tnum w-44 shrink-0 font-mono text-indigo-700 dark:text-indigo-400">
                  {`{{${v.name}}}`}
                </dt>
                <dd className="text-slate-600 dark:text-neutral-400">{v.description}</dd>
              </div>
            ))}
          </dl>
        </details>

        <Field label="Notes" hint="Firmware this was written for, where the provisioning URL lives on the phone">
          <textarea
            rows={2}
            value={form.notes}
            disabled={readOnly}
            onChange={(e) => set({ notes: e.target.value })}
            className={cx(textareaClass, 'font-sans')}
          />
        </Field>

        {!readOnly && (
          <Field label="Status">
            <Select value={form.status} onChange={(e) => set({ status: e.target.value })}>
              <option value="active">Active</option>
              <option value="disabled">Disabled — cannot be used for new files</option>
            </Select>
          </Field>
        )}

        {preview && (
          <div>
            <p className="mb-1.5 text-xs font-medium text-slate-700 dark:text-neutral-300">
              Rendered against a sample phone, saved as{' '}
              <span className="tnum font-mono">{preview.filename}</span>
            </p>
            <pre className="max-h-64 overflow-auto rounded-lg bg-slate-900 px-3 py-2.5 font-mono text-[11px] leading-relaxed text-slate-100">
              {preview.body}
            </pre>
            <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">
              The password here is a placeholder, not a real credential.
            </p>
          </div>
        )}
      </div>
    </Modal>
  );
}

/** The exact bytes a phone would be served. */
function FileModal({ phone, onClose }: { phone: Ready; onClose: () => void }) {
  const { data, isLoading, error } = useQuery({
    queryKey: ['provisioning-file', phone.device_id],
    queryFn: () => api<any>(`/provisioning/devices/${phone.device_id}`),
  });

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={phone.label}
      description={`${phone.model} · served as ${phone.filename}`}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button
            variant="primary"
            onClick={() => download(`/provisioning/devices/${phone.device_id}/file`, phone.filename)}
          >
            Download
          </Button>
        </>
      }
    >
      {isLoading ? (
        <LoadingBlock />
      ) : (
        <div className="space-y-3">
          <ErrorNote error={error} />
          {!!data?.unknown?.length && (
            <p className="rounded-lg bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
              This template refers to {data.unknown.map((u: string) => `{{${u}}}`).join(', ')}, which is
              nothing — those characters are in the file below exactly as written.
            </p>
          )}
          {data?.warning && (
            <p className="rounded-lg bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
              {data.warning}
            </p>
          )}
          <pre className="max-h-[45vh] overflow-auto rounded-lg bg-slate-900 px-3 py-2.5 font-mono text-[11px] leading-relaxed text-slate-100">
            {data?.body}
          </pre>
          {/* The file is the credential. Anybody who can fetch it can register
              as this phone, which is the whole reason provisioning servers are
              worth locking down. */}
          <p className="rounded-lg bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600 dark:bg-neutral-900 dark:text-neutral-400">
            This file contains the handset's SIP password in the clear — a phone has to be able to read
            it. Serve it over HTTPS, from a directory that is not browsable, and delete it once the
            phone has taken it if your provisioning server can.
          </p>
        </div>
      )}
    </Modal>
  );
}
