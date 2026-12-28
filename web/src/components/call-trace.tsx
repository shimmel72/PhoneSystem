import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { dateTime, moment } from '../lib/format';
import { del, fieldErrors, post, useAction } from '../lib/hooks';
import { Badge, Button, Card, CardHeader, ErrorNote, Field, Input, LoadingBlock, Modal, Select, Toggle, useToast } from './ui';

/**
 * What the switch did with a call, step by step, for a platform administrator
 * helping somebody whose call goes wrong. The server refuses everybody else,
 * and the card is drawn for nobody else: a trace is a list of who called whom.
 */

type Trace = {
  id: number; status: 'waiting' | 'recording' | 'done' | 'failed' | 'no_helper'; seconds: number; packets: number; wanted: string;
  asked_by: string; created_at: string; ends_at: string | null; calls: number | null; error: string;
};
const running = (t?: Trace) => t?.status === 'waiting' || t?.status === 'recording';

export function CallTraceCard() {
  const [form, setForm] = useState({ seconds: 60, match: '', packets: false });
  const set = (p: Partial<typeof form>) => setForm({ ...form, ...p });
  const [openId, setOpenId] = useState<number | null>(null);
  const { data, error } = useQuery({
    queryKey: ['call-traces'],
    queryFn: () => api<{ traces: Trace[]; keep_days: number }>('/platform/call-traces'),
    refetchInterval: (q) => (running(q.state.data?.traces[0]) ? 2000 : false),
  });
  const start = useAction({ request: () => post('/platform/call-traces', form), invalidate: [['call-traces']] });
  const stop = useAction({ request: (id: number) => post(`/platform/call-traces/${id}/stop`), invalidate: [['call-traces']] });
  const remove = useAction({ request: (id: number) => del(`/platform/call-traces/${id}`), invalidate: [['call-traces']], success: 'Deleted' });
  const traces = data?.traces ?? [];
  const now = running(traces[0]) ? traces[0] : null;
  const wrong = fieldErrors(start.error);

  return (
    <Card>
      <CardHeader title="Trace a call" subtitle="Records what the switch does while you make a call that goes wrong. Calls are not affected." />
      <div className="space-y-4 p-5">
        <ErrorNote error={error || start.error || stop.error || remove.error} />
        {now ? (
          <Running trace={now} onStop={() => stop.mutate(now.id)} stopping={stop.isPending} />
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-[10rem_1fr]">
              <Field label="Record for" error={wrong.seconds}>
                <Select value={form.seconds} onChange={(e) => set({ seconds: Number(e.target.value) })}>
                  <option value={60}>1 minute</option>
                  <option value={120}>2 minutes</option>
                  <option value={180}>3 minutes</option>
                </Select>
              </Field>
              <Field label="Only calls with" error={wrong.match} hint="The number being called, or an extension. Empty records every customer's calls.">
                <Input value={form.match} maxLength={40} onChange={(e) => set({ match: e.target.value.trim() })} placeholder="+12165550100" />
              </Field>
            </div>
            <div>
              <Toggle checked={form.packets} onChange={(v) => set({ packets: v })} label="Also record sound and key packets" />
              <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">Turn it on when there is no sound, or when a key press does nothing.</p>
            </div>
            <Button variant="primary" disabled={start.isPending} onClick={() => start.mutate(undefined)}>Start</Button>
          </>
        )}
      </div>
      {traces.some((t) => !running(t)) && (
        <ul className="divide-y divide-slate-100 border-t border-slate-200 dark:divide-neutral-800 dark:border-neutral-800">
          {traces.filter((t) => !running(t)).map((t) => (
            <li key={t.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
              <Badge tone={t.status === 'done' ? 'good' : 'warning'}>{t.status === 'done' ? 'Ready' : 'No report'}</Badge>
              <div className="min-w-0 flex-1 basis-56">
                <p className="text-sm">
                  {dateTime(t.created_at)}
                  {t.status === 'done' && ` · ${t.calls === 1 ? '1 call leg' : `${t.calls} call legs`}`}
                  {t.wanted && ` · with ${t.wanted}`}
                </p>
                <div className="break-words text-xs text-slate-500 dark:text-neutral-400">
                  {t.status === 'no_helper' ? <ByHand /> : t.error || t.asked_by}
                </div>
              </div>
              {t.status === 'done' && <Button size="sm" onClick={() => setOpenId(t.id)}>Read</Button>}
              <Button size="sm" disabled={remove.isPending} onClick={() => remove.mutate(t.id)}>Delete</Button>
            </li>
          ))}
        </ul>
      )}
      <p className="border-t border-slate-200 px-5 py-3 text-xs text-slate-500 dark:border-neutral-800 dark:text-neutral-400">
        A report has no passwords or PINs in it. It does show who called whom, so do not send it to a customer. Reports are deleted
        after {data?.keep_days ?? 7} days.
      </p>
      {openId && <Report id={openId} onClose={() => setOpenId(null)} />}
    </Card>
  );
}

/** What to do where the server has no unit to answer the button. */
const ByHand = () => (
  <>
    Nothing on the server answered. Update it once with <code className="font-mono">sudo scripts/update.sh</code>, or trace from
    the server itself: <code className="font-mono">sudo node scripts/call-trace.mjs</code>
  </>
);

function Running({ trace, onStop, stopping }: { trace: Trace; onStop: () => void; stopping: boolean }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const left = trace.ends_at ? Math.max(0, Math.round((moment(trace.ends_at).getTime() - Date.now()) / 1000)) : null;
  return (
    <div className="space-y-3">
      <p className="text-sm font-medium" role="status">
        {trace.status === 'waiting' ? 'Starting. Do not make the call yet.'
          : left ? `Recording: ${left} seconds left. Make the call now.` : 'Reading what was recorded.'}
      </p>
      {trace.status === 'recording' && left !== 0 && (
        <p className="text-sm text-slate-600 dark:text-neutral-400">Hang up when you have heard what goes wrong, then press Stop. The report takes a few seconds.</p>
      )}
      <Button disabled={stopping || left === 0} onClick={onStop}>Stop</Button>
    </div>
  );
}

function Report({ id, onClose }: { id: number; onClose: () => void }) {
  const toast = useToast();
  const { data, error } = useQuery({
    queryKey: ['call-trace', id],
    queryFn: () => api<Trace & { report: string }>(`/platform/call-traces/${id}`),
    // Each reading is in the activity log, so it is asked for once.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const save = () => {
    const url = URL.createObjectURL(new Blob([data!.report], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `call-trace-${id}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <Modal
      open
      size="wider"
      onClose={onClose}
      title="Call trace"
      description={data ? `${dateTime(data.created_at)}, by ${data.asked_by}` : undefined}
      footer={
        <>
          <Button disabled={!data} onClick={() => navigator.clipboard?.writeText(data!.report).then(() => toast('Copied', 'info'))}>Copy</Button>
          <Button disabled={!data} onClick={save}>Save as a file</Button>
          <Button onClick={onClose}>Close</Button>
        </>
      }
    >
      <ErrorNote error={error} />
      {!data && !error && <LoadingBlock />}
      {data && (
        <pre tabIndex={0} className="max-h-[60vh] overflow-auto rounded-lg bg-slate-50 p-4 font-mono text-xs leading-relaxed text-slate-800 dark:bg-neutral-950 dark:text-neutral-200">
          {data.report}
        </pre>
      )}
    </Modal>
  );
}
