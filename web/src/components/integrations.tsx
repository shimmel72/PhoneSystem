import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { may } from '../lib/may';
import { del, post, put, useAction } from '../lib/hooks';
import { Badge, Button, Card, CardHeader, ErrorNote, Field, Input, Select, Toggle } from './ui';

/**
 * API keys and webhooks for this account (Settings → Integrations).
 *
 * A key is shown once, when it is made, and acts as the administrator who
 * made it. A webhook's signing secret is likewise shown once. Neither can be
 * read back afterwards -- only replaced.
 */

type Key = {
  id: number;
  name: string;
  prefix: string;
  access: 'read' | 'write';
  acts_as: string;
  expires_at: string | null;
  expired?: boolean;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
};
type Hook = {
  id: number;
  url: string;
  events: string[];
  include_words: boolean;
  enabled: boolean;
  failures: number;
  disabled_reason: string;
};
type Happening = { key: string; label: string; hint: string; usual: boolean };
type Data = {
  available: boolean;
  checked?: boolean;
  can_make_keys: boolean;
  can_include_words: boolean;
  keys: Key[];
  webhooks: Hook[];
  events: Happening[];
  areas: { path: string; write: boolean }[];
};
type Delivery = { id: number; event: string; status: string; attempts: number; response_code: number | null; error: string; created_at: string };

const when = (s: string | null) => (s ? new Date(`${s.replace(' ', 'T')}Z`).toLocaleString() : 'never');

/** Something shown once, with a copy button and a plain warning. */
function ShownOnce({ label, value, onClose }: { label: string; value: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 dark:border-amber-700 dark:bg-amber-950/40">
      <p className="text-sm font-medium text-amber-900 dark:text-amber-200">
        {label} Copy it now: it is not shown again.
      </p>
      <code className="block break-all rounded bg-white px-2 py-1.5 text-xs text-slate-800 dark:bg-neutral-900 dark:text-neutral-100">{value}</code>
      <div className="flex gap-2">
        <Button
          size="sm"
          onClick={() => {
            navigator.clipboard?.writeText(value).then(() => setCopied(true), () => setCopied(false));
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
        <Button size="sm" variant="ghost" onClick={onClose}>
          I have saved it
        </Button>
      </div>
    </div>
  );
}

export function IntegrationsCard({ params }: { params: Record<string, any> }) {
  const key = ['integrations', params];
  const { data, error } = useQuery({ queryKey: key, queryFn: () => api<Data>(`/integrations${qs(params)}`) });
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;
  if (data.checked === false) {
    return (
      <Card className="lg:col-span-2">
        <CardHeader title="API keys and webhooks" />
        <p className="p-5 text-sm text-slate-600 dark:text-neutral-400">Available once your account has been checked.</p>
      </Card>
    );
  }
  if (!data.available) {
    return (
      <Card className="lg:col-span-2">
        <CardHeader title="API keys and webhooks" />
        <p className="p-5 text-sm text-slate-600 dark:text-neutral-400">
          Not available on an account that holds health information: call details would leave the platform.
        </p>
      </Card>
    );
  }
  return (
    <>
      <KeysCard data={data} params={params} queryKey={key} />
      <WebhooksCard data={data} params={params} queryKey={key} />
    </>
  );
}

function KeysCard({ data, params, queryKey }: { data: Data; params: Record<string, any>; queryKey: any[] }) {
  const [form, setForm] = useState({ name: '', access: 'read', expires_days: '' });
  const [made, setMade] = useState<string | null>(null);
  const create = useAction({
    request: () =>
      post(`/integrations/keys${qs(params)}`, {
        name: form.name,
        access: form.access,
        expires_days: form.expires_days ? Number(form.expires_days) : null,
      }),
    invalidate: [queryKey],
    success: 'API key made',
    onDone: (d: any) => {
      setMade(d.key);
      setForm({ name: '', access: 'read', expires_days: '' });
    },
  });
  const revoke = useAction({
    request: (id: number) => del(`/integrations/keys/${id}${qs(params)}`),
    invalidate: [queryKey],
    success: 'Key revoked: it stops working at once',
  });
  const live = data.keys.filter((k) => !k.revoked_at);

  return (
    <Card className="lg:col-span-2">
      <CardHeader
        title="API keys"
        subtitle="For your own scripts and systems. A key acts as the administrator who made it, and can only reach the areas listed below."
      />
      <div className="space-y-4 p-5">
        <p className="text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
          Send it as <code className="rounded bg-slate-100 px-1 dark:bg-neutral-800">Authorization: Bearer psk_…</code>. Reaches:{' '}
          {data.areas.map((a) => `${a.path}${a.write ? '' : ' (read only)'}`).join(', ')}. Never: signing in, passwords, billing, buying numbers,
          phone passwords, or these settings. A read-and-change key can change anything an administrator can in those areas, including where calls forward.
        </p>
        {made && <ShownOnce label="Your new API key." value={made} onClose={() => setMade(null)} />}
        {live.length > 0 && (
          <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-neutral-800 dark:border-neutral-800">
            {live.map((k) => (
              <li key={k.id} className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
                <span className="font-medium text-slate-800 dark:text-neutral-100">{k.name}</span>
                <code className="text-xs text-slate-500 dark:text-neutral-400">{k.prefix}…</code>
                <Badge tone={k.access === 'write' ? 'warning' : 'neutral'}>{k.access === 'write' ? 'Read and change' : 'Read only'}</Badge>
                {k.expired && <Badge tone="critical">Expired</Badge>}
                <span className="text-xs text-slate-500 dark:text-neutral-400">
                  as {k.acts_as} · last used {when(k.last_used_at)}
                  {k.expires_at ? ` · ends ${when(k.expires_at)}` : ''}
                </span>
                <Button needs="DELETE /api/integrations/keys/:id" size="sm" variant="danger" className="ml-auto" disabled={revoke.isPending} onClick={() => confirm(`Revoke "${k.name}"? Anything using it stops working at once.`) && revoke.mutate(k.id)}>
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
        {data.can_make_keys ? (
          <div className="grid gap-3 sm:grid-cols-[2fr_1fr_1fr_auto] sm:items-end">
            <Field label="Name">
              <Input value={form.name} placeholder="Nightly report" onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </Field>
            <Field label="Access">
              <Select value={form.access} onChange={(e) => setForm({ ...form, access: e.target.value })}>
                <option value="read">Read only</option>
                <option value="write">Read and change</option>
              </Select>
            </Field>
            <Field label="Ends after">
              <Select value={form.expires_days} onChange={(e) => setForm({ ...form, expires_days: e.target.value })}>
                <option value="">Never</option>
                <option value="30">30 days</option>
                <option value="90">90 days</option>
                <option value="365">1 year</option>
              </Select>
            </Field>
            <Button needs="POST /api/integrations/keys" variant="primary" disabled={!form.name.trim() || create.isPending} onClick={() => create.mutate(undefined)}>
              Make key
            </Button>
          </div>
        ) : may('DELETE /api/integrations/keys/:id') && (
          <p className="text-xs text-slate-500 dark:text-neutral-400">Keys are made by the account's own administrators. You can revoke them here.</p>
        )}
        {create.error && <ErrorNote error={create.error} />}
      </div>
    </Card>
  );
}

/** What a webhook is told of. The same to add one and to change one. */
function Events({ all, events, words, mayWords, onChange }: {
  all: Happening[]; events: string[]; words: boolean; mayWords: boolean; onChange: (events: string[], words: boolean) => void;
}) {
  const texts = events.some((e) => e.startsWith('text.'));
  return (
    <fieldset className="space-y-3">
      <legend className="mb-2 text-xs font-medium text-slate-600 dark:text-neutral-300">What it is told of</legend>
      <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
        {all.map((e) => (
          <div key={e.key}>
            <Toggle
              checked={events.includes(e.key)}
              label={e.label}
              // In the order of the list, whatever they were ticked in.
              onChange={(v) => onChange(all.map((x) => x.key).filter((k) => (k === e.key ? v : events.includes(k))), words)}
            />
            <p className="mt-0.5 pl-[2.875rem] text-xs text-slate-500 dark:text-neutral-400">{e.hint}</p>
          </div>
        ))}
      </div>
      {texts && mayWords && (
        <div>
          <Toggle checked={words} label="Include the words of texts" onChange={(v) => onChange(events, v)} />
          <p className="mt-0.5 pl-[2.875rem] text-xs text-slate-500 dark:text-neutral-400">
            Copies what people wrote to your own system. It cannot be deleted there from here.
          </p>
        </div>
      )}
    </fieldset>
  );
}

function WebhooksCard({ data, params, queryKey }: { data: Data; params: Record<string, any>; queryKey: any[] }) {
  const [url, setUrl] = useState('');
  const [events, setEvents] = useState<string[]>(data.events.filter((e) => e.usual).map((e) => e.key));
  const [words, setWords] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const create = useAction({
    request: () => post(`/integrations/webhooks${qs(params)}`, { url, events, ...(words ? { include_words: true } : {}) }),
    invalidate: [queryKey],
    success: 'Webhook added',
    onDone: (d: any) => {
      setSecret(d.secret);
      setUrl('');
    },
  });

  return (
    <Card className="lg:col-span-2">
      <CardHeader
        title="Webhooks"
        subtitle="Have your own system told of calls, voicemail, texts, faxes and recordings as they happen. Each message is signed so you can tell it came from here."
      />
      <div className="space-y-4 p-5">
        {secret && <ShownOnce label="The signing secret for this webhook." value={secret} onClose={() => setSecret(null)} />}
        {data.webhooks.map((h) => (
          <HookRow key={h.id} hook={h} all={data.events} mayWords={data.can_include_words} params={params} queryKey={queryKey} open={open === h.id} onOpen={() => setOpen(open === h.id ? null : h.id)} onSecret={setSecret} />
        ))}
        {may('POST /api/integrations/webhooks') && <div className="space-y-3 rounded-lg border border-dashed border-slate-300 p-3 dark:border-neutral-700">
          <Field label="Address (https)" hint="Your system's address. It must be on the public internet.">
            <Input value={url} placeholder="https://example.com/phone-events" onChange={(e) => setUrl(e.target.value)} />
          </Field>
          <Events all={data.events} events={events} words={words} mayWords={data.can_include_words} onChange={(e, w) => { setEvents(e); setWords(w && e.some((x) => x.startsWith('text.'))); }} />
          <Button needs="POST /api/integrations/webhooks" variant="primary" disabled={!url.trim() || !events.length || create.isPending} onClick={() => create.mutate(undefined)}>
            Add webhook
          </Button>
          {create.error && <ErrorNote error={create.error} />}
        </div>}
      </div>
    </Card>
  );
}

function HookRow({
  hook,
  all,
  mayWords,
  params,
  queryKey,
  open,
  onOpen,
  onSecret,
}: {
  hook: Hook;
  all: Happening[];
  mayWords: boolean;
  params: Record<string, any>;
  queryKey: any[];
  open: boolean;
  onOpen: () => void;
  onSecret: (s: string) => void;
}) {
  const base = `/integrations/webhooks/${hook.id}`;
  // One that carries the words of texts is the account's own to change.
  const theirs = hook.include_words && !mayWords;
  const deliveries = useQuery({
    queryKey: ['webhook-deliveries', hook.id, params],
    queryFn: () => api<Delivery[]>(`${base}/deliveries${qs(params)}`),
    enabled: open,
  });
  const toggle = useAction({
    request: (enabled: boolean) => put(`${base}${qs(params)}`, { enabled }),
    invalidate: [queryKey],
    success: (_d, v) => (v ? 'Webhook on' : 'Webhook off'),
  });
  const [editing, setEditing] = useState<{ events: string[]; words: boolean } | null>(null);
  const save = useAction({
    request: () => put(`${base}${qs(params)}`, { events: editing?.events, include_words: editing?.words }),
    invalidate: [queryKey],
    success: 'Saved. It is told of these from now on.',
    onDone: () => setEditing(null),
  });
  const test = useAction({
    request: () => post(`${base}/test${qs(params)}`),
    invalidate: [['webhook-deliveries', hook.id, params]],
    success: (d: any) => (d.status === 'delivered' ? 'Test delivered' : `Test not delivered: ${d.error || d.status}`),
    tone: (d: any) => (d.status === 'delivered' ? 'good' : 'critical'),
  });
  const rotate = useAction({
    request: () => post(`${base}/secret${qs(params)}`),
    invalidate: [queryKey],
    success: 'New signing secret made; the old one no longer signs',
    onDone: (d: any) => onSecret(d.secret),
  });
  const remove = useAction({
    request: () => del(`${base}${qs(params)}`),
    invalidate: [queryKey],
    success: 'Webhook removed',
  });

  return (
    <div className="rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
      <div className="flex flex-wrap items-center gap-2">
        <code className="break-all text-sm text-slate-800 dark:text-neutral-100">{hook.url ?? 'Address hidden from your role'}</code>
        <Badge tone={hook.enabled ? 'good' : 'neutral'}>{hook.enabled ? 'On' : 'Off'}</Badge>
        {hook.failures > 0 && <Badge tone="warning">{hook.failures} failed in a row</Badge>}
      </div>
      <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">{hook.events.join(', ')}{hook.include_words ? ', with the words of texts' : ''}</p>
      {theirs && may('PUT /api/integrations/webhooks/:id') && (
        <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">
          It carries what people wrote, so only the account's own administrators can change it. You can switch it off or remove it.
        </p>
      )}
      {hook.disabled_reason && <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">{hook.disabled_reason}</p>}
      <div className="mt-2 flex flex-wrap gap-2">
        <Button needs="POST /api/integrations/webhooks/:id/test" size="sm" disabled={test.isPending} onClick={() => test.mutate(undefined)}>
          Send a test
        </Button>
        <Button needs="PUT /api/integrations/webhooks/:id" size="sm" onClick={() => toggle.mutate(!hook.enabled)}>
          {hook.enabled ? 'Switch off' : 'Switch on'}
        </Button>
        {!theirs && <Button needs="PUT /api/integrations/webhooks/:id" size="sm" onClick={() => setEditing(editing ? null : { events: hook.events, words: hook.include_words })}>
          {editing ? 'Cancel' : 'Change events'}
        </Button>}
        <Button needs="GET /api/integrations/webhooks/:id/deliveries" size="sm" onClick={onOpen}>
          {open ? 'Hide deliveries' : 'Recent deliveries'}
        </Button>
        {!theirs && <Button needs="POST /api/integrations/webhooks/:id/secret" size="sm" variant="ghost" onClick={() => confirm('Make a new signing secret? The old one stops signing at once.') && rotate.mutate(undefined)}>
          New secret
        </Button>}
        <Button needs="DELETE /api/integrations/webhooks/:id" size="sm" variant="danger" onClick={() => confirm(`Remove the webhook to ${hook.url}?`) && remove.mutate(undefined)}>
          Remove
        </Button>
      </div>
      {editing && (
        <div className="mt-3 space-y-3 border-t border-slate-100 pt-3 dark:border-neutral-800">
          <Events all={all} events={editing.events} words={editing.words} mayWords={mayWords} onChange={(events, words) => setEditing({ events, words: words && events.some((x) => x.startsWith('text.')) })} />
          <Button variant="primary" size="sm" disabled={!editing.events.length || save.isPending} onClick={() => save.mutate(undefined)}>
            Save events
          </Button>
          {save.error && <ErrorNote error={save.error} />}
        </div>
      )}
      {open && (
        <div className="mt-3 text-xs">
          {deliveries.data?.length ? (
            <table className="w-full">
              <tbody>
                {deliveries.data.map((d) => (
                  <tr key={d.id} className="border-t border-slate-100 dark:border-neutral-800">
                    <td className="py-1 pr-2 text-slate-500 dark:text-neutral-400">{when(d.created_at)}</td>
                    <td className="py-1 pr-2 text-slate-700 dark:text-neutral-300">{d.event}</td>
                    <td className="py-1 pr-2">
                      <Badge tone={d.status === 'delivered' ? 'good' : d.status === 'failed' ? 'critical' : 'warning'}>{d.status}</Badge>
                    </td>
                    <td className="py-1 text-slate-500 dark:text-neutral-400">
                      {d.attempts} tr{d.attempts === 1 ? 'y' : 'ies'}
                      {d.error ? ` · ${d.error}` : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="text-slate-500 dark:text-neutral-400">Nothing sent yet.</p>
          )}
        </div>
      )}
    </div>
  );
}
