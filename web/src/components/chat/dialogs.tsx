import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import type { ChatMe, ChatPerson, Conversation, Member, Notify } from '../../lib/chat';
import { del, patch, post, useAction } from '../../lib/hooks';
import { PresenceOf } from '../presence';
import { Badge, Button, cx, EmptyState, ErrorNote, Field, Input, LoadingBlock, Modal, Select } from '../ui';
import { FilesIn } from './files';

const LIST = [['chat', 'list'], ['chat', 'me']];

/** Everybody on the account, to tick. Whoever cannot be written to is there and says why, or they would be looked for. */
function Choose({ people, chosen, setChosen, without = [] }: { people: ChatPerson[] | undefined; chosen: number[]; setChosen: (ids: number[]) => void; without?: number[] }) {
  const [q, setQ] = useState('');
  const shown = useMemo(() => {
    const wanted = q.trim().toLowerCase();
    return (people ?? []).filter((p) => !without.includes(p.id) && (!wanted || [p.name, p.job_title, p.extension].some((v) => v.toLowerCase().includes(wanted))));
  }, [people, q, without.join()]);
  if (!people) return <LoadingBlock label="Loading people" />;
  return (
    <div className="space-y-2">
      <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name, title or extension" aria-label="Find a person" />
      {chosen.length > 0 && (
        <p className="text-xs text-slate-600 dark:text-neutral-300">Chosen: {people.filter((p) => chosen.includes(p.id)).map((p) => p.name).join(', ')}</p>
      )}
      <ul className="max-h-64 overflow-y-auto rounded-lg border border-slate-200 dark:border-neutral-800">
        {shown.map((p) => (
          <li key={p.id} className="border-b border-slate-100 last:border-0 dark:border-neutral-800">
            <label className={cx('flex items-center gap-3 px-3 py-2 text-sm [@media(pointer:coarse)]:py-3', p.can_chat ? 'cursor-pointer hover:bg-slate-50 dark:hover:bg-neutral-800/60' : 'text-slate-500 dark:text-neutral-400')}>
              <input
                type="checkbox"
                disabled={!p.can_chat}
                checked={chosen.includes(p.id)}
                onChange={(e) => setChosen(e.target.checked ? [...chosen, p.id] : chosen.filter((x) => x !== p.id))}
              />
              <span className="min-w-0 flex-1 truncate">
                {p.name}
                {p.job_title && <span className="ml-2 text-xs text-slate-500 dark:text-neutral-400">{p.job_title}</span>}
              </span>
              {p.can_chat && <PresenceOf id={p.id} as="brief" className="shrink-0" />}
              <span className="shrink-0 text-xs text-slate-500 dark:text-neutral-400">{p.can_chat ? p.extension && `ext. ${p.extension}` : 'Uses the phone app only'}</span>
            </label>
          </li>
        ))}
        {!shown.length && <li className="px-3 py-4 text-center text-sm text-slate-500 dark:text-neutral-400">Nobody by that name</li>}
      </ul>
    </div>
  );
}

export function NewMessage({ me, people, onClose }: { me: ChatMe; people: ChatPerson[] | undefined; onClose: () => void }) {
  const navigate = useNavigate();
  const [chosen, setChosen] = useState<number[]>([]);
  const [name, setName] = useState('');
  const start = useAction({
    request: () => post('/chat/conversations', chosen.length === 1 ? { kind: 'dm', user_ids: chosen } : { kind: 'group', user_ids: chosen, name }),
    invalidate: LIST,
    onDone: (c: Conversation) => (onClose(), navigate(`/chat/${c.id}`)),
  });
  return (
    <Modal open onClose={onClose} title="New message" description="One person, or several for a group">
      <div className="space-y-4">
        <ErrorNote error={start.error} />
        <Choose people={people} chosen={chosen} setChosen={setChosen} without={[me.user_id]} />
        {chosen.length > 1 && (
          <Field label="Name of the group" hint="Not needed. Without one it is called by who is in it. Names are not encrypted where they are kept, as messages are: put nothing confidential in one.">
            <Input value={name} maxLength={me.limits.name} onChange={(e) => setName(e.target.value)} />
          </Field>
        )}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!chosen.length || start.isPending} onClick={() => start.mutate(undefined)}>
            {chosen.length > 1 ? 'Start the group' : 'Write to them'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export function NewChannel({ me, people, onClose }: { me: ChatMe; people: ChatPerson[] | undefined; onClose: () => void }) {
  const navigate = useNavigate();
  const [form, setForm] = useState({ name: '', topic: '', is_private: false });
  const [chosen, setChosen] = useState<number[]>([]);
  const make = useAction({
    request: () => post('/chat/conversations', { kind: 'channel', ...form, user_ids: chosen }),
    invalidate: [...LIST, ['chat', 'channels']],
    onDone: (c: Conversation) => (onClose(), navigate(`/chat/${c.id}`)),
  });
  return (
    <Modal open onClose={onClose} title="New channel" description="A conversation about one thing, for as many people as you like">
      <div className="space-y-4">
        <ErrorNote error={make.error} />
        <Field label="Name" hint="Names and topics are not encrypted where they are kept, as messages are. Put nothing confidential in them.">
          <Input value={form.name} maxLength={me.limits.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </Field>
        <Field label="Topic">
          <Input value={form.topic} maxLength={me.limits.topic} onChange={(e) => setForm({ ...form, topic: e.target.value })} />
        </Field>
        <fieldset className="space-y-1.5 text-sm text-slate-700 dark:text-neutral-300">
          <legend className="mb-1.5 text-xs font-medium">Who can read it</legend>
          {([[false, 'Open: anybody on the account can find it and join'], [true, 'Private: only the people who are added']] as const).map(([value, said]) => (
            <label key={said} className="flex items-center gap-2 [@media(pointer:coarse)]:py-1.5">
              <input type="radio" name="private" checked={form.is_private === value} onChange={() => setForm({ ...form, is_private: value })} />
              {said}
            </label>
          ))}
          <p className="text-xs text-slate-500 dark:text-neutral-400">This cannot be changed afterwards. Either way, whoever is added later sees everything written before.</p>
        </fieldset>
        <Choose people={people} chosen={chosen} setChosen={setChosen} without={[me.user_id]} />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!form.name.trim() || make.isPending} onClick={() => make.mutate(undefined)}>Make the channel</Button>
        </div>
      </div>
    </Modal>
  );
}

export function OpenChannels({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const { data, error } = useQuery({
    queryKey: ['chat', 'channels'],
    queryFn: () => api<{ id: number; name: string; topic: string; member_count: number; joined: boolean }[]>('/chat/channels'),
    staleTime: 0,
  });
  const join = useAction({
    request: (id: number) => post(`/chat/conversations/${id}/join`),
    invalidate: LIST,
    onDone: (c: Conversation) => (onClose(), navigate(`/chat/${c.id}`)),
  });
  return (
    <Modal open onClose={onClose} title="Open channels" description="Anybody on the account can join these">
      <ErrorNote error={error || join.error} />
      {!data ? !error && <LoadingBlock /> : !data.length ? <EmptyState title="There are none yet" /> : (
        <ul className="divide-y divide-slate-100 dark:divide-neutral-800">
          {data.map((c) => (
            <li key={c.id} className="flex items-center gap-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-slate-900 dark:text-neutral-100">#{c.name}</p>
                <p className="truncate text-xs text-slate-500 dark:text-neutral-400">{c.member_count} {c.member_count === 1 ? 'person' : 'people'}{c.topic && ` · ${c.topic}`}</p>
              </div>
              {c.joined
                ? <Button size="sm" onClick={() => (onClose(), navigate(`/chat/${c.id}`))}>Open</Button>
                : <Button size="sm" variant="primary" disabled={join.isPending} onClick={() => join.mutate(c.id)}>Join</Button>}
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

const NOTIFY: [Notify, string][] = [['all', 'Tell me of new messages'], ['mentions', 'Only when I am called by name'], ['none', 'Not at all, and do not count them']];
const NOTIFY_CHANNEL: [Notify, string][] = [['all', 'Count new messages, and tell me when I am called by name'], ['none', 'Not at all, and do not count them']];

/** About one conversation: who is in it, what it is called, and what this person wants to hear of it. */
export function ConversationDetails({
  c, me, members, people, onClose, onGone,
}: { c: Conversation; me: ChatMe; members: Member[] | undefined; people: ChatPerson[]; onClose: () => void; onGone: () => void }) {
  const [form, setForm] = useState({ name: c.name, topic: c.topic });
  const [adding, setAdding] = useState(false);
  const [chosen, setChosen] = useState<number[]>([]);
  const [leaving, setLeaving] = useState(false);
  const channel = c.kind === 'channel';
  const word = channel ? 'channel' : 'group';
  const at = `/chat/conversations/${c.id}`;
  const invalidate = [...LIST, ['chat', 'members', c.id], ['chat', 'channels']];
  const save = useAction({ request: (body: object) => patch(at, body), invalidate, success: 'Saved' });
  const mine = useAction({ request: (body: { notify?: Notify; hidden?: boolean }) => patch(`${at}/me`, body), invalidate: LIST, onDone: (d: Conversation) => d.hidden && (onClose(), onGone()) });
  const add = useAction({ request: () => post(`${at}/members`, { user_ids: chosen }), invalidate, onDone: () => (setAdding(false), setChosen([])) });
  const remove = useAction({ request: (id: number) => del(`${at}/members/${id}`), invalidate });
  const leave = useAction({ request: () => post(`${at}/leave`), invalidate, onDone: () => (onClose(), onGone()) });
  const choices = channel ? NOTIFY_CHANNEL : NOTIFY;
  return (
    <Modal open onClose={onClose} title={`${channel ? '#' : ''}${c.title}`} description={channel ? (c.is_private ? 'Private channel' : 'Open channel: anybody on the account can join') : c.kind === 'group' ? 'Group' : 'Between the two of you'}>
      <div className="space-y-5">
        <ErrorNote error={save.error || mine.error || add.error || remove.error || leave.error} />
        <p className="text-xs text-slate-600 dark:text-neutral-300">
          Only the people here can read it and open the files in it. Support cannot, and an administrator who is not in it cannot open it. For a court, an
          audit or somebody’s request for their data, an administrator can have a copy made of what is written on the account, and keep it from being
          deleted. A copy needs a reason, and the other administrators see that it was made. Whoever can give somebody here a new password could sign in
          as them; that person is told by email. Whoever can set up single sign-on for the account could too; that person is not told, but when it is anybody other than the account’s administrators, the administrators are emailed who it was. Messages are {me.retention_days ? `deleted after ${me.retention_days} days` : 'kept until somebody deletes them'}.
        </p>
        <Field label="Notices">
          <Select value={choices.some(([v]) => v === c.notify) ? c.notify : 'all'} disabled={mine.isPending} onChange={(e) => mine.mutate({ notify: e.target.value as Notify })}>
            {choices.map(([value, said]) => <option key={value} value={value}>{said}</option>)}
          </Select>
        </Field>

        {c.kind !== 'dm' && c.runs && !c.archived && (
          <div className="space-y-3">
            <Field label={`Name of the ${word}`} hint="Names and topics are not encrypted where they are kept. Put nothing confidential in them.">
              <Input value={form.name} maxLength={me.limits.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </Field>
            <Field label="Topic">
              <Input value={form.topic} maxLength={me.limits.topic} onChange={(e) => setForm({ ...form, topic: e.target.value })} />
            </Field>
            <Button
              size="sm"
              disabled={save.isPending || (form.name.trim() === c.name && form.topic.trim() === c.topic) || (channel && !form.name.trim())}
              onClick={() => save.mutate(form)}
            >
              Save
            </Button>
          </div>
        )}

        <div>
          <p className="mb-1.5 text-xs font-medium text-slate-700 dark:text-neutral-300">People ({members?.length ?? c.member_count})</p>
          <ul className="max-h-60 overflow-y-auto rounded-lg border border-slate-200 dark:border-neutral-800">
            {members?.map((m) => (
              <li key={m.id} className="flex items-center gap-2 border-b border-slate-100 px-3 py-1.5 text-sm text-slate-800 last:border-0 dark:border-neutral-800 dark:text-neutral-200">
                <span className="min-w-0 flex-1 truncate">{m.name}{m.id === me.user_id && ' (you)'}</span>
                <PresenceOf id={m.id} as="brief" className="shrink-0" />
                {m.role === 'manager' && <Badge>Runs it</Badge>}
                {!m.can_chat && <Badge tone="warning" title="They have no web page to sign in to at the moment">Cannot sign in here</Badge>}
                {c.runs && c.kind !== 'dm' && m.id !== me.user_id && (
                  <Button size="sm" variant="ghost" aria-label={`Remove ${m.name}`} disabled={remove.isPending} onClick={() => remove.mutate(m.id)}>Remove</Button>
                )}
              </li>
            ))}
          </ul>
          {c.kind !== 'dm' && c.runs && !c.archived && (adding ? (
            <div className="mt-3 space-y-2">
              <Choose people={people} chosen={chosen} setChosen={setChosen} without={(members ?? []).map((m) => m.id)} />
              <p className="text-xs text-slate-600 dark:text-neutral-300">
                {channel ? 'They will see everything written here before.' : 'They will see what is written from now on, and nothing from before.'}
              </p>
              <div className="flex gap-2">
                <Button size="sm" variant="primary" disabled={!chosen.length || add.isPending} onClick={() => add.mutate(undefined)}>Add them</Button>
                <Button size="sm" onClick={() => setAdding(false)}>Cancel</Button>
              </div>
            </div>
          ) : (
            <Button size="sm" className="mt-2" onClick={() => setAdding(true)}>Add people</Button>
          ))}
        </div>

        <FilesIn conversation={c.id} />

        <div className="flex flex-wrap gap-2 border-t border-slate-200 pt-4 dark:border-neutral-800">
          {!channel && <Button size="sm" disabled={mine.isPending} onClick={() => mine.mutate({ hidden: true })}>Take it off my list</Button>}
          {channel && c.runs && (
            <Button size="sm" disabled={save.isPending} onClick={() => save.mutate({ archived: !c.archived })}>{c.archived ? 'Open it again' : 'Archive it'}</Button>
          )}
          {c.kind !== 'dm' && (leaving ? (
            <span className="flex flex-wrap items-center gap-2 text-sm text-slate-700 dark:text-neutral-300">
              {channel && !c.is_private ? 'You can join again.' : `Somebody in the ${word} has to add you again.`}
              <Button size="sm" variant="danger" disabled={leave.isPending} onClick={() => leave.mutate(undefined)}>Leave it</Button>
              <Button size="sm" onClick={() => setLeaving(false)}>Stay</Button>
            </span>
          ) : <Button size="sm" onClick={() => setLeaving(true)}>Leave</Button>)}
        </div>
        {!channel && <p className="text-xs text-slate-500 dark:text-neutral-400">Taken off your list, it comes back when somebody writes in it.</p>}
      </div>
    </Modal>
  );
}
