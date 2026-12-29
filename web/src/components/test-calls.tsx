import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { phone, relative } from '../lib/format';
import { post, put, useAction } from '../lib/hooks';
import { Badge, Button, Card, CardHeader, ErrorNote, Field, Input, Select, Toggle } from './ui';

type Last = { level: 'ok' | 'warn' | 'fail' | 'skip'; detail: string; at: string | null; stopped?: boolean } | null;
type TestCalls = {
  inside: { on: boolean; last: Last };
  outside: { did_id: number | null; per_day: number; from: string | null; why: string; last: Last };
  numbers: { id: number; e164: string; label: string; tenant_name: string; cost_cents: number | null }[];
  most_per_day: number;
  cap_per_day: number;
  remote: { addresses: string[]; user: string; server: string; port: number; transport: 'tls' | 'udp' };
};

const dollars = (cents: number) => `$${(cents / 100).toFixed(Number.isInteger(cents) ? 2 : 4)}`;

/** What the watchdog last said about one of them. */
function Result({ last, waiting }: { last: Last; waiting: string }) {
  if (!last) return <p className="text-sm text-slate-600 dark:text-neutral-400">{waiting}</p>;
  const tone = last.level === 'ok' ? 'good' : last.level === 'fail' ? 'critical' : last.level === 'warn' ? 'warning' : 'neutral';
  return (
    <div className="flex flex-wrap items-start gap-2 text-sm">
      <Badge tone={tone}>{last.level === 'ok' ? 'working' : last.level === 'skip' ? 'not known' : last.level === 'warn' ? 'stopped' : 'broken'}</Badge>
      <p className="min-w-0 flex-1 basis-60 break-words text-slate-600 dark:text-neutral-400">
        {last.detail.charAt(0).toUpperCase() + last.detail.slice(1)}.
        {last.at && <span className="text-slate-500 dark:text-neutral-500"> Checked {relative(last.at)}.</span>}
      </p>
    </div>
  );
}

/** The platform's own test calls, on the Security page beside the watchdog that makes them. Platform administrators only. */
export function TestCallsCard() {
  const key = ['test-calls'];
  const { data: d, error } = useQuery({ queryKey: key, queryFn: () => api<TestCalls>('/test-calls'), refetchInterval: 60_000 });
  const [form, setForm] = useState<{ did: string; perDay: string; agreed: boolean; addresses: string } | null>(null);
  const [password, setPassword] = useState('');
  useEffect(() => {
    if (d && !form) setForm({ did: String(d.outside.did_id ?? ''), perDay: String(d.outside.per_day), agreed: false, addresses: d.remote.addresses.join(', ') });
  }, [d, form]);

  const save = useAction({
    request: (body: Record<string, unknown>) => put('/test-calls', body),
    invalidate: [key],
    success: 'Saved. The switch has it within a minute',
    onDone: () => {
      setPassword('');
      setForm((f) => f && { ...f, agreed: false });
    },
  });
  const again = useAction({
    request: () => post('/test-calls/try-again', {}),
    invalidate: [key],
    success: 'One more is made within a few minutes',
  });
  const show = useAction({
    request: () => post('/test-calls/remote-password', {}),
    onDone: (got: { password: string }) => setPassword(got.password),
  });

  if (!d || !form) return error ? <Card className="mb-6"><div className="p-5"><ErrorNote error={error} /></div></Card> : null;
  const picked = d.numbers.find((n) => String(n.id) === form.did);
  const cost = picked?.cost_cents ?? null;
  const perDay = Number(form.perDay);
  const changed = form.did !== String(d.outside.did_id ?? '') || (form.did !== '' && perDay !== d.outside.per_day);
  const addresses = form.addresses.split(/[\s,]+/).filter(Boolean);
  const heading = 'text-sm font-semibold text-slate-900 dark:text-neutral-100';
  const says = 'text-sm text-slate-600 dark:text-neutral-300';

  return (
    <Card className="mb-6">
      <CardHeader title="Test calls" subtitle="A phone nobody holds makes a call, plays a tone, and listens for it to come back. The watchdog tells you when it does not." />
      <div className="space-y-6 p-5">
        <section className="space-y-3">
          <h3 className={heading}>On the switch</h3>
          <p className={says}>Every 15 minutes, to an echo on this server. It never reaches your carrier and costs nothing.</p>
          <Toggle needs="PUT /api/test-calls" checked={d.inside.on} disabled={save.isPending} onChange={(on) => save.mutate({ inside: on })} label={d.inside.on ? 'On' : 'Off'} />
          {d.inside.on && <Result last={d.inside.last} waiting="No result yet. The first comes a few minutes after the switch has it." />}
        </section>

        <section className="space-y-3 border-t border-slate-200 pt-5 dark:border-neutral-800">
          <h3 className={heading}>Out by the carrier and back in</h3>
          <p className={says}>
            Rings one of your own numbers from this switch. The call comes back in to the echo, so nobody’s phone rings and it
            is on no account’s history. For a second or two it can be seen among the live calls of the account whose number it is.
          </p>
          <p className={says}>
            That depends on your carrier passing on the caller ID. One that changes it delivers the call to the business whose
            number it is, and their phone rings. So if the first call does not come back, or one is answered by something other
            than the echo, no more are made until you press Try again. Pick a number of your own, or tell whoever has it.
          </p>
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
            <Field label="Number to ring" hint="Only numbers on this platform. Toll-free ones are left out: they cost you twice">
              <Select value={form.did} onChange={(e) => setForm({ ...form, did: e.target.value, agreed: false })}>
                <option value="">Off</option>
                {d.outside.did_id && !d.numbers.some((n) => n.id === d.outside.did_id) && <option value={String(d.outside.did_id)}>The number that was picked, which can no longer be used</option>}
                {d.numbers.map((n) => <option key={n.id} value={n.id}>{phone(n.e164)} · {n.tenant_name}{n.label ? ` · ${n.label}` : ''}</option>)}
              </Select>
            </Field>
            <Field label="How often">
              <Select value={form.perDay} disabled={!form.did} onChange={(e) => setForm({ ...form, perDay: e.target.value, agreed: false })}>
                {Array.from({ length: d.most_per_day }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n === 1 ? 'Once a day' : `${n} times a day`}</option>)}
              </Select>
            </Field>
          </div>
          {!d.numbers.length && <p className={says}>There is no number it could use yet: it takes an active number, not toll-free, on an account with a carrier trunk.</p>}
          {d.outside.why && <p className="text-sm text-amber-700 dark:text-amber-400">{d.outside.why}</p>}
          {picked && changed && (cost === null ? (
            <p className="text-sm text-amber-700 dark:text-amber-400">Your rates have no price for this number, so what it would cost cannot be shown. Add a rate for it first.</p>
          ) : (
            <div className="space-y-3 rounded-lg border border-slate-200 p-3 dark:border-neutral-800">
              <p className={says}>
                At your own rates each call costs <strong>{dollars(cost)}</strong>, so about <strong>{dollars(cost * perDay * 30)}</strong> a month.
                One that is not answered is tried once more, and never more than {d.cap_per_day} are made in a day. Your carrier may charge for the call coming in as well. The platform pays; the account is not billed.
              </p>
              <label className="flex items-start gap-2 text-sm text-slate-700 dark:text-neutral-300">
                <input type="checkbox" className="mt-0.5" checked={form.agreed} onChange={(e) => setForm({ ...form, agreed: e.target.checked })} />
                Make these calls at that price
              </label>
            </div>
          ))}
          <Button needs="PUT /api/test-calls"
            size="sm" variant="primary"
            disabled={save.isPending || !changed || (form.did !== '' && (cost === null || !form.agreed))}
            onClick={() => save.mutate({ outside: form.did === '' ? null : { did_id: Number(form.did), per_day: perDay, agreed_cost_cents: cost } })}
          >
            {form.did === '' && changed ? 'Turn off' : 'Save'}
          </Button>
          {d.outside.did_id && !d.outside.why && !changed && <Result last={d.outside.last} waiting="No result yet. The call is made a few minutes after the switch has it." />}
          {d.outside.did_id && !d.outside.why && !changed && d.outside.last?.stopped && (
            <Button needs="POST /api/test-calls/try-again" size="sm" disabled={again.isPending} onClick={() => again.mutate({})}>Try again</Button>
          )}
        </section>

        <section className="space-y-3 border-t border-slate-200 pt-5 dark:border-neutral-800">
          <h3 className={heading}>From another machine</h3>
          <p className={says}>
            The two above run on this server, and cannot tell you that it is gone or that nobody outside can reach it. A
            small script on any other machine can. docs/outside-probe.md has the steps; this gives it an account that
            reaches the echo and nothing else.
          </p>
          <Field label="That machine’s public IP address" hint="Only this address can use the account. Leave blank to turn it off">
            <Input value={form.addresses} placeholder="203.0.113.9" onChange={(e) => setForm({ ...form, addresses: e.target.value })} />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button needs="PUT /api/test-calls" size="sm" variant="primary" disabled={save.isPending || addresses.join() === d.remote.addresses.join()} onClick={() => save.mutate({ remote: { addresses } })}>
              {d.remote.addresses.length && !addresses.length ? 'Turn off' : 'Save'}
            </Button>
            {d.remote.addresses.length > 0 && !password && <Button needs="POST /api/test-calls/remote-password" size="sm" disabled={show.isPending} onClick={() => show.mutate({})}>Show its settings</Button>}
          </div>
          {password && d.remote.addresses.length > 0 && (
            <pre className="overflow-x-auto rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-700 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-300">
              {`PROBE_SERVER=${d.remote.server || 'the address your phones are given'}\nPROBE_TRANSPORT=${d.remote.transport}\nPROBE_PORT=${d.remote.port}\nPROBE_PASSWORD=${password}`}
            </pre>
          )}
        </section>
      </div>
    </Card>
  );
}
