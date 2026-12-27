import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, untilSignedOut } from '../lib/api';
import { dateTime, number } from '../lib/format';
import { fieldErrors, post, put, useAction } from '../lib/hooks';
import { Badge, Button, Card, ErrorNote, Field, Input, Modal, Select } from './ui';

type Shipping = {
  on: boolean; kind: 'https' | 'syslog'; url: string; header: string; format: 'ndjson' | 'json'; host: string; port: number; certificate: string;
  has_secret: boolean; started: boolean; waiting: number | null; last_ok_at: string | null; last_error: string; failing_since: string | null;
};

/** The activity log, also sent to the operator's own log system. For the platform's administrators. */
export function LogShipping() {
  const [open, setOpen] = useState(false);
  const { data, error } = useQuery({ queryKey: ['log-shipping'], queryFn: () => api<Shipping>('/platform/log-shipping', { background: true }), refetchInterval: untilSignedOut(30_000) });
  if (!data) return error ? <ErrorNote error={error} /> : null;
  const where = data.kind === 'syslog' ? `${data.host}:${data.port}` : data.url;
  return (
    <Card className="mb-4 flex flex-wrap items-center gap-3 px-5 py-3">
      <div className="min-w-0 flex-1 basis-64">
        <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
          Copy to your log system
          {!data.on ? <Badge>Off</Badge> : data.last_error ? <Badge tone="critical">Not arriving</Badge> : <Badge tone="good">On</Badge>}
        </p>
        <p className="break-words text-xs text-slate-500 dark:text-neutral-400">
          {!data.on
            ? 'Entries can also be sent, as they are written, to a log system on another machine.'
            : data.last_error
              ? `${where}: ${data.last_error}. ${number(data.waiting ?? 0)} waiting since ${dateTime(data.failing_since)}. Nothing is lost; it is tried again every few minutes.`
              : `${where}${data.last_ok_at ? `, last accepted ${dateTime(data.last_ok_at)}` : ''}${data.waiting ? `, ${number(data.waiting)} waiting` : ''}`}
        </p>
      </div>
      <Button size="sm" onClick={() => setOpen(true)}>{data.on || data.started ? 'Change' : 'Set up'}</Button>
      {open && <Form now={data} onClose={() => setOpen(false)} />}
    </Card>
  );
}

function Form({ now, onClose }: { now: Shipping; onClose: () => void }) {
  const [form, setForm] = useState({
    kind: now.kind, url: now.url, header: now.header, format: now.format, host: now.host, port: String(now.port), certificate: now.certificate,
    secret: '', from: now.on ? '' : now.started ? 'resume' : 'now',
  });
  const set = (p: Partial<typeof form>) => setForm({ ...form, ...p });
  const body = (on: boolean) => ({ ...form, on, from: form.from || undefined });
  const save = useAction({
    request: (on: boolean) => put('/platform/log-shipping', body(on)),
    invalidate: [['log-shipping'], ['audit']], success: 'Saved', onDone: onClose,
  });
  const test = useAction({ request: () => post('/platform/log-shipping/test', body(true)), success: 'Accepted. Look for log_shipping.test in your log system.' });
  const failed = save.error || test.error;
  const wrong = fieldErrors(failed);
  const busy = save.isPending || test.isPending;

  return (
    <Modal
      open
      onClose={onClose}
      title="Copy to your log system"
      description="Every entry, for every account: who, what, when and from which address. Send it only to a system you run or have a contract with."
      footer={
        <>
          <Button disabled={busy} onClick={() => test.mutate(undefined)}>Send a test</Button>
          {now.on && <Button variant="danger" disabled={busy} onClick={() => save.mutate(false)}>Turn off</Button>}
          <Button variant="primary" disabled={busy} onClick={() => save.mutate(true)}>{now.on ? 'Save' : 'Turn on'}</Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="How">
          <Select value={form.kind} onChange={(e) => set({ kind: e.target.value as Shipping['kind'] })}>
            <option value="https">HTTPS, in batches</option>
            <option value="syslog">Syslog over TLS</option>
          </Select>
        </Field>
        {form.kind === 'https' ? (
          <>
            <Field label="Address" error={wrong.url} hint="The address your log system gives you for JSON logs. It is shown here and in the activity log, so a key does not belong in it: put that in Key">
              <Input value={form.url} onChange={(e) => set({ url: e.target.value })} placeholder="https://logs.example.com/ingest" />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Header the key goes in" error={wrong.header}>
                <Input value={form.header} onChange={(e) => set({ header: e.target.value })} placeholder="Authorization" />
              </Field>
              <Field label="Format">
                <Select value={form.format} onChange={(e) => set({ format: e.target.value as Shipping['format'] })}>
                  <option value="ndjson">One JSON object per line</option>
                  <option value="json">One JSON list</option>
                </Select>
              </Field>
            </div>
            <Field
              label="Key"
              error={wrong.secret}
              hint={now.has_secret ? 'One is saved. Leave empty to keep it. It has to be typed again for another address.' : 'As the header needs it, with the word before it if there is one: Bearer abc123'}
            >
              <Input type="password" autoComplete="off" value={form.secret} onChange={(e) => set({ secret: e.target.value })} />
            </Field>
          </>
        ) : (
          <div className="grid gap-4 sm:grid-cols-[1fr_8rem]">
            <Field label="Server" error={wrong.host}>
              <Input value={form.host} onChange={(e) => set({ host: e.target.value })} placeholder="logs.example.com" />
            </Field>
            <Field label="Port" error={wrong.port}>
              <Input inputMode="numeric" value={form.port} onChange={(e) => set({ port: e.target.value })} />
            </Field>
          </div>
        )}
        <Field label="Its certificate, if it is a private one" error={wrong.certificate} hint="Leave empty for one from a public authority">
          <textarea
            className="h-20 w-full rounded-lg border border-slate-300 bg-white p-2 font-mono text-xs dark:border-neutral-700 dark:bg-neutral-900"
            value={form.certificate}
            onChange={(e) => set({ certificate: e.target.value })}
            placeholder="-----BEGIN CERTIFICATE-----"
          />
        </Field>
        <Field label="Start with">
          <Select value={form.from} onChange={(e) => set({ from: e.target.value })}>
            {now.on && <option value="">Carry on where it is</option>}
            {!now.on && now.started && <option value="resume">Where it stopped</option>}
            <option value="now">New entries from now on</option>
            <option value="beginning">The oldest entry there is</option>
          </Select>
        </Field>
        <ErrorNote error={failed} />
      </div>
    </Modal>
  );
}
