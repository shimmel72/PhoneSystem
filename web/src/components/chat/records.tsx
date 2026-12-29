import { useState, type FormEvent, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, download, qs } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { fileSize } from '../../lib/chat-text';
import { dateTime, number } from '../../lib/format';
import { del, fieldErrors, post, useAction } from '../../lib/hooks';
import { Badge, Button, cx, ErrorNote, Field, Input, LoadingBlock, Modal, Select } from '../ui';

type Hold = {
  id: number; what: string; reason: string; by_platform: boolean; placed_by: string; placed_at: string;
  released_at: string | null; released_by: string; can_release: boolean;
};
type Copy = {
  id: number; status: 'building' | 'ready' | 'failed' | 'gone'; why: string; reason: string; scope: 'account' | 'people' | 'conversation'; ref_ids: number[];
  from: string; to: string; asked_by: string; mine: boolean; messages: number; files: number; parts: { bytes: number; sha256: string }[]; created_at: string; until: string | null;
};
type Person = { id: number; name: string; email: string; gone: boolean };
type Records = { holds: Hold[]; people: Person[]; conversations: { id: number; title: string }[]; exports: Copy[] };

const quiet = 'text-xs text-slate-500 dark:text-neutral-400';
const called = (p: Person) => `${p.name}${p.gone ? ' (no login any more)' : p.email ? `, ${p.email}` : ''}`;

/** Keeping, copying and erasing what is written, for whoever answers for the account. Nothing here shows a word of it. */
export function ChatRecords({ tenantId }: { tenantId: number }) {
  const { isCustomer } = useAuth();
  const scoped = isCustomer ? '' : qs({ tenantId });
  const key = ['chat', 'records', tenantId];
  const { data, error } = useQuery({
    queryKey: key,
    queryFn: () => api<Records>(`/chat/records${scoped}`),
    refetchInterval: (q) => (q.state.data?.exports.some((e) => e.status === 'building') ? 3000 : false),
  });
  const [open, setOpen] = useState<'hold' | 'copy' | 'erase' | null>(null);
  const [releasing, setReleasing] = useState(0);
  const release = useAction({ request: (id: number) => post(`/chat/holds/${id}/release${scoped}`), invalidate: [key], success: 'Released. For a day more it is kept', onDone: () => setReleasing(0) });
  const drop = useAction({ request: (id: number) => del(`/chat/exports/${id}`), invalidate: [key], success: 'Deleted' });
  const fetchPart = useAction({ request: ({ id, n }: { id: number; n: number }) => download(`/chat/exports/${id}/parts/${n}`, `chat-${id}-${n}.zip`) });
  if (error) return <ErrorNote error={error} />;
  if (!data) return <LoadingBlock />;
  const asks = { tenantId, scoped, data, saved: key, onClose: () => setOpen(null) };
  return (
    <div className="space-y-5 border-t border-slate-200 pt-5 dark:border-neutral-800">
      <ErrorNote error={release.error || drop.error || fetchPart.error} />
      <Part
        title="Legal holds"
        said="While there is one, nothing it covers is deleted by age, and what a message said before it was changed or deleted is kept for a copy. The people in a conversation are not told."
        action={<Button size="sm" needs="POST /api/chat/holds" onClick={() => setOpen('hold')}>Place a hold</Button>}
      >
        {data.holds.map((h) => (
          <Row key={h.id}>
            <div className="min-w-0 flex-1 basis-56">
              <p className="break-words font-medium text-slate-900 dark:text-neutral-100">{h.what} {h.released_at && <Badge>Released</Badge>}</p>
              <p className={cx(quiet, 'break-words')}>
                {h.reason && <>{h.reason}. </>}Placed {dateTime(h.placed_at)} by {h.placed_by || (h.by_platform ? 'the phone company' : 'the account')}
                {h.released_at && `, released ${dateTime(h.released_at)}${h.released_by && ` by ${h.released_by}`}`}
              </p>
            </div>
            {h.can_release && (releasing === h.id
              ? (
                <span className="flex flex-wrap gap-2">
                  <Button size="sm" variant="danger" disabled={release.isPending} onClick={() => release.mutate(h.id)}>Release it</Button>
                  <Button size="sm" onClick={() => setReleasing(0)}>Leave it</Button>
                </span>
              )
              : <Button size="sm" needs="POST /api/chat/holds/:id/release" onClick={() => setReleasing(h.id)}>Release</Button>)}
          </Row>
        ))}
        {!data.holds.length && <p className={quiet}>There are none.</p>}
      </Part>
      {isCustomer && (
        <Part
          title="Copies"
          said="For a court, an audit, or somebody who asks for what is kept about them. It has conversations you are not in, so it needs your password and a reason, every administrator sees it here, and the others are emailed at once that you asked for one."
          action={<Button size="sm" onClick={() => setOpen('copy')}>Make a copy</Button>}
        >
          {data.exports.map((e) => (
            <Row key={e.id}>
              <div className="min-w-0 flex-1 basis-56">
                <p className="break-words font-medium text-slate-900 dark:text-neutral-100">
                  {whatOf(e, data)} <Badge tone={e.status === 'ready' ? 'good' : e.status === 'failed' ? 'critical' : 'neutral'}>{{ building: 'Being made', ready: 'Ready', failed: 'Not made', gone: 'Deleted' }[e.status]}</Badge>
                </p>
                <p className={cx(quiet, 'break-words')}>
                  {e.reason}. Asked for {dateTime(e.created_at)} by {e.asked_by}
                  {(e.status === 'ready' || (e.status === 'gone' && e.messages > 0)) && `. ${number(e.messages)} messages, ${number(e.files)} files`}
                  {e.status === 'ready' && e.until && `. Here until ${dateTime(e.until)}`}
                  {e.why && `. ${e.why}`}
                </p>
                {e.status === 'ready' && !e.mine && <p className={quiet}>Only whoever asked for it can download it.</p>}
              </div>
              <span className="flex flex-wrap gap-2">
                {e.mine && e.parts.map((p, i) => (
                  <Button key={p.sha256} size="sm" variant="primary" disabled={fetchPart.isPending} title={`SHA-256 ${p.sha256}`} onClick={() => fetchPart.mutate({ id: e.id, n: i + 1 })}>
                    Download{e.parts.length > 1 && ` ${i + 1} of ${e.parts.length}`} ({fileSize(p.bytes)})
                  </Button>
                ))}
                {(e.status === 'ready' || e.status === 'building') && <Button size="sm" disabled={drop.isPending} onClick={() => drop.mutate(e.id)}>Delete</Button>}
              </span>
            </Row>
          ))}
          {!data.exports.length && <p className={quiet}>None was ever made.</p>}
        </Part>
      )}
      <Part
        title="Erase what one person wrote"
        said="Their messages and files, for everybody. What others wrote stays, also where it says their name, and so does whatever a legal hold covers."
        action={<Button size="sm" needs="POST /api/chat/records/people/:id/erase" disabled={!data.people.length} onClick={() => setOpen('erase')}>Choose somebody</Button>}
      />
      {open === 'hold' && <PlaceHold {...asks} />}
      {open === 'copy' && <MakeCopy {...asks} />}
      {open === 'erase' && <Erase {...asks} />}
    </div>
  );
}

const Row = ({ children }: { children: ReactNode }) => <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 px-3 py-2.5 dark:border-neutral-800">{children}</div>;

function Part({ title, said, action, children }: { title: string; said: string; action: ReactNode; children?: ReactNode }) {
  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <h3 className="font-medium text-slate-900 dark:text-neutral-100">{title}</h3>
          <p className={quiet}>{said}</p>
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

function whatOf(e: Copy, { people, conversations }: Records) {
  const names = (list: { id: number; said: string }[], other: string) => e.ref_ids.map((id) => list.find((x) => x.id === id)?.said ?? other).join(', ');
  const what = e.scope === 'account' ? 'Everything on the account'
    : e.scope === 'people' ? names(people.map((p) => ({ id: p.id, said: p.name })), 'Somebody') : names(conversations.map((c) => ({ id: c.id, said: c.title })), 'One conversation');
  return `${what}${e.from ? `, from ${e.from}` : ''}${e.to ? `, to ${e.to}` : ''}`;
}

type Asks = { tenantId: number; scoped: string; data: Records; saved: unknown[]; onClose: () => void };

const People = ({ people }: { people: Person[] }) => <>{people.map((p) => <option key={p.id} value={p.id}>{called(p)}</option>)}</>;

function PlaceHold({ scoped, data, saved, onClose }: Asks) {
  const [form, setForm] = useState({ scope: 'account', ref: '', reason: '' });
  const place = useAction({
    request: () => post(`/chat/holds${scoped}`, { scope: form.scope, reason: form.reason, ...(form.scope === 'account' ? {} : { ref_id: Number(form.ref) }) }),
    invalidate: [saved], success: 'Kept from now on', onDone: onClose,
  });
  return (
    <Modal open onClose={onClose} title="Place a legal hold" description="From now on. What was changed or deleted before it cannot be brought back">
      <form className="space-y-4" onSubmit={(e: FormEvent) => (e.preventDefault(), place.mutate(undefined))}>
        <ErrorNote error={place.error} />
        <Field label="What is kept">
          <Select value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value, ref: '' })}>
            <option value="account">Everything on the account</option>
            <option value="person" disabled={!data.people.length}>What one person wrote or could read</option>
            {data.conversations.length > 0 && <option value="conversation">One conversation</option>}
          </Select>
        </Field>
        {form.scope !== 'account' && (
          <Field label={form.scope === 'person' ? 'Who' : 'Which'} hint={form.scope === 'conversation' ? 'The open channels, and the conversations you are in. For another one, hold what somebody in it could read.' : undefined}>
            <Select required value={form.ref} onChange={(e) => setForm({ ...form, ref: e.target.value })}>
              <option value="">Choose</option>
              {form.scope === 'person' ? <People people={data.people} /> : data.conversations.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
            </Select>
          </Field>
        )}
        <Field label="Reason" hint={scoped ? 'For the platform. The administrators of the account see that you placed a hold, and not why. If you were told not to tell them, ask your lawyer before you place it.' : 'The case, or who asked for it. The administrators of the account see it.'}>
          <Input required maxLength={500} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
        </Field>
        <Buttons onClose={onClose} busy={place.isPending} off={!form.reason.trim() || (form.scope !== 'account' && !form.ref)} said="Place the hold" />
      </form>
    </Modal>
  );
}

function MakeCopy({ data, saved, onClose }: Asks) {
  const [form, setForm] = useState({ scope: 'people', from: '', to: '', reason: '', password: '' });
  const [chosen, setChosen] = useState<number[]>([]);
  const make = useAction({
    request: () => post('/chat/exports', { ...form, ref_ids: form.scope === 'account' ? [] : chosen }),
    invalidate: [saved], success: 'It is being made. It will be here when it is ready', onDone: onClose,
  });
  const wrong = fieldErrors(make.error);
  const list = form.scope === 'people' ? data.people.map((p) => ({ id: p.id, said: called(p) })) : data.conversations.map((c) => ({ id: c.id, said: c.title }));
  return (
    <Modal open onClose={onClose} title="Make a copy of messages" description="A zip file with the messages as spreadsheets, and the files. It is here for a week, for you alone">
      <form className="space-y-4" onSubmit={(e: FormEvent) => (e.preventDefault(), make.mutate(undefined))}>
        <ErrorNote error={make.error} />
        <Field label="What goes in it">
          <Select value={form.scope} onChange={(e) => (setForm({ ...form, scope: e.target.value }), setChosen([]))}>
            <option value="people">What some people wrote or could read</option>
            {data.conversations.length > 0 && <option value="conversation">Some conversations</option>}
            <option value="account">Everything on the account</option>
          </Select>
        </Field>
        {form.scope !== 'account' && (
          <fieldset className="space-y-1.5">
            <legend className="mb-1.5 text-xs font-medium text-slate-700 dark:text-neutral-300">{form.scope === 'people' ? 'Who' : 'Which'}</legend>
            <ul className="max-h-48 overflow-y-auto rounded-lg border border-slate-200 text-sm dark:border-neutral-800">
              {list.map((x) => (
                <li key={x.id} className="border-b border-slate-100 last:border-0 dark:border-neutral-800">
                  <label className="flex cursor-pointer items-center gap-3 px-3 py-2 [@media(pointer:coarse)]:py-3">
                    <input type="checkbox" checked={chosen.includes(x.id)} onChange={(e) => setChosen(e.target.checked ? [...chosen, x.id] : chosen.filter((id) => id !== x.id))} />
                    <span className="min-w-0 flex-1 break-words">{x.said}</span>
                  </label>
                </li>
              ))}
              {!list.length && <li className={cx(quiet, 'px-3 py-3')}>Nobody has written anything yet.</li>}
            </ul>
            {form.scope === 'conversation' && <p className={quiet}>The open channels, and the conversations you are in. For another one, choose the people in it.</p>}
          </fieldset>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="From" hint="Empty for the beginning"><Input type="date" value={form.from} max={form.to || undefined} onChange={(e) => setForm({ ...form, from: e.target.value })} /></Field>
          <Field label="To" hint="Days are UTC"><Input type="date" value={form.to} min={form.from || undefined} onChange={(e) => setForm({ ...form, to: e.target.value })} /></Field>
        </div>
        <Field label="Reason" hint="It is in the copy, in the activity log, and on this page for the other administrators.">
          <Input required maxLength={500} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
        </Field>
        <Field label="Your password" error={wrong.password}>
          <Input required type="password" autoComplete="current-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
        </Field>
        <Buttons onClose={onClose} busy={make.isPending} off={!form.reason.trim() || !form.password || (form.scope !== 'account' && !chosen.length)} said="Make the copy" />
      </form>
    </Modal>
  );
}

function Erase({ scoped, data, saved, onClose }: Asks) {
  const [form, setForm] = useState({ id: '', confirm: '', password: '' });
  const { data: much, error } = useQuery({
    queryKey: [...saved, 'person', form.id],
    queryFn: () => api<{ name: string; messages: number; held: number }>(`/chat/records/people/${form.id}${scoped}`),
    enabled: Boolean(form.id), staleTime: 0,
  });
  const erase = useAction({
    request: () => post(`/chat/records/people/${form.id}/erase${scoped}`, { confirm: form.confirm, password: form.password }),
    invalidate: [saved, ['chat', 'settings']],
    success: (d: { messages: number; files: number; held: number }) => `Erased: ${number(d.messages)} messages, ${number(d.files)} files${d.held ? `. ${number(d.held)} are under a legal hold and stay` : ''}`,
    onDone: onClose,
  });
  const wrong = fieldErrors(erase.error);
  return (
    <Modal open onClose={onClose} title="Erase what one person wrote" description="For good, in every conversation, for everybody in it">
      <form className="space-y-4" onSubmit={(e: FormEvent) => (e.preventDefault(), erase.mutate(undefined))}>
        <ErrorNote error={error || erase.error} />
        <Field label="Who">
          <Select value={form.id} onChange={(e) => setForm({ ...form, id: e.target.value, confirm: '' })}>
            <option value="">Choose</option>
            <People people={data.people} />
          </Select>
        </Field>
        {much && (
          <>
            <p className="text-sm text-slate-700 dark:text-neutral-300">
              {number(much.messages - much.held)} {much.messages - much.held === 1 ? 'message' : 'messages'} will be emptied, with the files on them, and their name taken off.
              {much.held > 0 && ` ${number(much.held)} more are under a legal hold and stay as they are until it is released.`} A copy that was made before keeps them until it is deleted, and so do backups.
            </p>
            <Field label={`Type ${much.name} to confirm`} error={wrong.confirm}><Input required autoComplete="off" value={form.confirm} onChange={(e) => setForm({ ...form, confirm: e.target.value })} /></Field>
            <Field label="Your password" error={wrong.password}>
              <Input required type="password" autoComplete="current-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
            </Field>
          </>
        )}
        <Buttons danger onClose={onClose} busy={erase.isPending} off={!much || form.confirm.trim() !== much.name.trim() || !form.password} said="Erase it" />
      </form>
    </Modal>
  );
}

const Buttons = ({ onClose, busy, off, said, danger }: { onClose: () => void; busy: boolean; off: boolean; said: string; danger?: boolean }) => (
  <div className="flex justify-end gap-2">
    <Button type="button" onClick={onClose}>Cancel</Button>
    <Button type="submit" variant={danger ? 'danger' : 'primary'} disabled={busy || off}>{said}</Button>
  </div>
);
