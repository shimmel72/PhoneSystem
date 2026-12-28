import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { post, useAction } from '../lib/hooks';
import { relative } from '../lib/format';
import { Badge, Button, Card, CardHeader, ErrorNote, Modal, type Tone } from './ui';

/**
 * Moving an account's phones to an encrypted connection, some at a time.
 *
 * The switch and the phone are asked at every step by the portal
 * (services/transport-move.js); this shows where each one is, and has the
 * three things a person can do about it: start, stop, and put one back.
 */

type Phone = {
  device_id: number; label: string; extension: string; phone: string;
  status: '' | 'waiting' | 'preparing' | 'sent' | 'checking' | 'moved' | 'put_back';
  note: string; since: string | null; asked_by: string; settling: boolean; silent: boolean; can_move: boolean; reason: string | null;
};
type Overview = {
  ready: { ok: boolean; reason: string };
  limits: { at_once: number; minutes: number; hours: number };
  encrypted: number; total: number; phones: Phone[];
};

const BASE = '/provisioning/transport-moves';

const STEPS: Record<Exclude<Phone['status'], ''>, { word: string; tone: Tone; says: string }> = {
  waiting: { word: 'Waiting', tone: 'neutral', says: 'Its turn has not come yet, or it is on a call.' },
  preparing: { word: 'Preparing', tone: 'info', says: 'The switch is being set to take its calls either way. The phone has not been told anything yet.' },
  sent: { word: 'Restarting', tone: 'info', says: 'It was told to restart and use the encrypted connection.' },
  checking: { word: 'Needs a call', tone: 'warning', says: 'It is on the encrypted connection.' },
  moved: { word: 'Encrypted', tone: 'good', says: '' },
  put_back: { word: 'Put back', tone: 'critical', says: 'It is set to its old connection.' },
};

const isMoving = (p: Phone) => ['waiting', 'preparing', 'sent', 'checking'].includes(p.status);

function Row({ phone: p, children }: { phone: Phone; children?: ReactNode }) {
  // Back on its old connection by itself, whenever that happened. Nobody has told it to restart.
  const trying = p.status === 'sent' && p.note !== '';
  const step = trying ? { word: 'Trying again', tone: 'warning' as Tone, says: '' } : p.status ? STEPS[p.status] : null;
  const said = [step?.says, p.status === 'put_back' && p.settling && 'It reads that within a quarter of an hour. Its calls go through until then.', p.note, p.status === 'put_back' ? p.reason : null].filter(Boolean).join(' ');
  return (
    <li className="flex flex-wrap items-start gap-x-3 gap-y-2 px-5 py-3">
      <div className="min-w-0 flex-1 basis-56">
        <p className="text-sm font-medium break-words text-slate-900 dark:text-neutral-100">
          {p.label || 'Phone with no name'}
          {p.extension && <span className="font-normal text-slate-500 dark:text-neutral-400"> · line {p.extension}</span>}
          {p.phone && <span className="font-normal text-slate-500 dark:text-neutral-400"> · {p.phone}</span>}
        </p>
        {said && <p className="mt-0.5 text-xs leading-relaxed text-slate-600 dark:text-neutral-400">{said}</p>}
        {p.silent && (
          <p className="mt-1 text-xs font-medium text-red-700 dark:text-red-400">
            It is not signed in now, so it cannot call, 911 included. If that lasts more than a few minutes, go and look at it.
          </p>
        )}
      </div>
      {step && (
        <span className="flex items-center gap-2">
          <Badge tone={step.tone}>{step.word}</Badge>
          {p.since && <span className="text-xs text-slate-500 dark:text-neutral-400">{relative(p.since)}</span>}
        </span>
      )}
      {children}
    </li>
  );
}

const Heading = ({ children }: { children: ReactNode }) => (
  <h3 className="border-t border-slate-200 bg-slate-50 px-5 py-2 text-xs font-medium text-slate-600 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
    {children}
  </h3>
);

export function TransportMoveCard({ params }: { params: Record<string, string | number | undefined> }) {
  const [picked, setPicked] = useState<number[]>([]);
  const [asking, setAsking] = useState(false);
  const key = ['transport-moves', params];
  const { data, error } = useQuery({
    queryKey: key,
    queryFn: () => api<Overview>(`${BASE}${qs(params)}`),
    // Followed while something is happening; otherwise there is nothing to see.
    refetchInterval: (q) => (q.state.data?.phones.some(isMoving) ? 5000 : false),
  });
  const again = [['transport-moves'], ['devices']];
  const start = useAction({
    request: (ids: number[]) => post(`${BASE}${qs(params)}`, { device_ids: ids }),
    invalidate: again,
    success: (r: any) => (r.started === 1 ? 'The phone is on the list' : `${r.started} phones are on the list`),
    onDone: () => {
      setAsking(false);
      setPicked([]);
    },
  });
  const stop = useAction({ request: () => post(`${BASE}/stop${qs(params)}`), invalidate: again, success: 'No more phones will be started' });
  const back = useAction({ request: (id: number) => post(`${BASE}/${id}/put-back${qs(params)}`), invalidate: again, success: 'It is being put back on its old connection' });

  if (error) return <Card className="mb-6 p-5"><ErrorNote error={error} /></Card>;
  if (!data?.total) return null;

  const moving = data.phones.filter((p) => isMoving(p));
  const failed = data.phones.filter((p) => p.status === 'put_back');
  const done = data.phones.filter((p) => p.status === 'moved');
  const can = data.phones.filter((p) => p.can_move && !p.status);
  const cannot = data.phones.filter((p) => !p.can_move && !p.status);
  const choosable = [...can, ...failed.filter((p) => p.can_move)];
  const chosen = picked.filter((id) => choosable.some((p) => p.device_id === id));
  const toggle = (id: number) => setPicked((was) => (was.includes(id) ? was.filter((x) => x !== id) : [...was, id]));
  const reasons = [...new Set(cannot.map((p) => p.reason ?? ''))].map((reason) => ({ reason, phones: cannot.filter((p) => (p.reason ?? '') === reason) }));

  const box = (p: Phone) => (
    <input
      type="checkbox"
      className="mt-1 h-4 w-4 accent-brand-600"
      aria-label={`Move ${p.label}`}
      checked={chosen.includes(p.device_id)}
      disabled={!data.ready.ok}
      onChange={() => toggle(p.device_id)}
    />
  );

  return (
    <Card className="mb-6">
      <CardHeader
        title="Encrypted connections"
        subtitle={`${data.encrypted} of ${data.total} phones here connect to the switch with encryption. A phone without it sends its calls so that anybody on the way can listen.`}
        action={
          moving.some((p) => ['waiting', 'preparing'].includes(p.status)) ? (
            <Button size="sm" disabled={stop.isPending} onClick={() => stop.mutate(undefined)}>Start no more</Button>
          ) : undefined
        }
      />
      {!data.ready.ok && data.phones.some((p) => p.status !== 'moved') && (
        <p className="m-5 rounded-lg bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:bg-amber-950 dark:text-amber-200">
          Phones cannot be moved now. {data.ready.reason}
        </p>
      )}

      {moving.length > 0 && (
        <>
          <Heading>Being moved</Heading>
          <ul className="divide-y divide-slate-200 dark:divide-neutral-800">
            {moving.map((p) => (
              <Row key={p.device_id} phone={p}>
                <Button size="sm" disabled={back.isPending} onClick={() => back.mutate(p.device_id)}>
                  {['waiting', 'preparing'].includes(p.status) ? 'Take off the list' : 'Put back'}
                </Button>
              </Row>
            ))}
          </ul>
        </>
      )}

      {failed.length > 0 && (
        <>
          <Heading>Not moved</Heading>
          <ul className="divide-y divide-slate-200 dark:divide-neutral-800">
            {failed.map((p) => <Row key={p.device_id} phone={p}>{p.can_move && box(p)}</Row>)}
          </ul>
        </>
      )}

      {can.length > 0 && (
        <>
          <Heading>Can be moved</Heading>
          <ul className="divide-y divide-slate-200 dark:divide-neutral-800">
            {can.map((p) => <Row key={p.device_id} phone={p}>{box(p)}</Row>)}
          </ul>
        </>
      )}

      {choosable.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-t border-slate-200 px-5 py-3 dark:border-neutral-800">
          <Button size="sm" variant="primary" disabled={!data.ready.ok || !chosen.length} onClick={() => setAsking(true)}>
            {chosen.length ? `Move ${chosen.length} phone${chosen.length === 1 ? '' : 's'}` : 'Move the chosen phones'}
          </Button>
          <Button
            size="sm"
            disabled={!data.ready.ok}
            onClick={() => setPicked(chosen.length === choosable.length ? [] : choosable.map((p) => p.device_id))}
          >
            {chosen.length === choosable.length ? 'Choose none' : 'Choose all'}
          </Button>
        </div>
      )}

      {cannot.length > 0 && (
        <>
          <Heading>Cannot be moved from here</Heading>
          <ul className="max-h-[24rem] divide-y divide-slate-200 overflow-y-auto dark:divide-neutral-800">
            {reasons.map(({ reason, phones }) => (
              <li key={reason} className="px-5 py-3 text-xs leading-relaxed">
                <p className="text-slate-600 dark:text-neutral-400">{reason}</p>
                <p className="mt-1 break-words text-slate-900 dark:text-neutral-100">
                  {phones.slice(0, 12).map((p) => p.label || 'a phone with no name').join(', ')}
                  {phones.length > 12 && ` and ${phones.length - 12} more`}
                </p>
              </li>
            ))}
          </ul>
        </>
      )}

      {done.length > 0 && (
        <>
          <Heading>Moved. Each keeps its old connection in reserve, and is on it by itself if the encrypted one stops working.</Heading>
          <ul className="max-h-[24rem] divide-y divide-slate-200 overflow-y-auto dark:divide-neutral-800">
            {done.map((p) => (
              <Row key={p.device_id} phone={p}>
                <Button size="sm" disabled={back.isPending} onClick={() => back.mutate(p.device_id)}>Put back</Button>
              </Row>
            ))}
          </ul>
        </>
      )}

      <Modal
        open={asking}
        onClose={() => setAsking(false)}
        title={`Move ${chosen.length} phone${chosen.length === 1 ? '' : 's'} to an encrypted connection`}
        footer={
          <>
            <Button onClick={() => setAsking(false)}>Cancel</Button>
            <Button variant="primary" disabled={start.isPending} onClick={() => start.mutate(chosen)}>
              {start.isPending ? 'Starting…' : 'Start'}
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-sm leading-relaxed text-slate-700 dark:text-neutral-300">
          <p className="font-medium text-slate-900 dark:text-neutral-100">
            Each phone restarts once. For a minute or two while it does, it cannot make or take a call, 911 included.
          </p>
          <ul className="list-disc space-y-1.5 pl-5">
            <li>One phone of each model goes first. The rest wait until somebody has made a call from it, to its voicemail for example, and the switch has heard that the call was encrypted.</li>
            <li>After that, at most {data.limits.at_once} phones restart at a time.</li>
            <li>A phone on a call is left alone until it has hung up. After a 911 call from the account, every phone is left alone for an hour.</li>
            <li>Each phone keeps its old connection in reserve, and uses it by itself if the new one does not work, now or later. One that is not on the new connection for {data.limits.minutes} minutes is put back, and the phones still waiting are not started.</li>
          </ul>
          <ErrorNote error={start.error} />
        </div>
      </Modal>
    </Card>
  );
}
