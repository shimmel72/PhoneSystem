import { useMemo, useState } from 'react';
import { qs } from '../lib/api';
import { fieldErrors, del, post, put, useAction } from '../lib/hooks';
import { Button, Card, CardHeader, ErrorNote, Field, Input, Modal } from './ui';
import { PhoneNumber } from './PhoneNumber';

/**
 * The contacts an account shares: suppliers, the other branch, the front desk.
 *
 * Everybody on the account reads them. An administrator adds and changes them
 * here, one at a time or as a list copied out of a spreadsheet.
 */

export type SharedContact = { id: number; name: string; number: string };
type Props = { contacts: SharedContact[]; search: string; canEdit: boolean; params: Record<string, any>; queryKey: any[] };

export function SharedContactsCard({ contacts, search, canEdit, params, queryKey }: Props) {
  const [editing, setEditing] = useState<SharedContact | 'new' | null>(null);
  const [pasting, setPasting] = useState(false);
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    const digits = q.replace(/\D/g, '');
    return contacts.filter((c) => !q || c.name.toLowerCase().includes(q) || (digits && c.number.includes(digits)));
  }, [contacts, search]);
  const remove = useAction({
    request: (c: SharedContact) => del(`/organisation/contacts/${c.id}${qs(params)}`),
    invalidate: [queryKey],
    success: (_d, c) => `${c.name} removed`,
  });
  // Somebody who cannot add one has no use for an empty box.
  if (!contacts.length && !canEdit) return null;

  return (
    <Card>
      <CardHeader
        title="Shared contacts"
        subtitle="People and businesses outside the account that everybody here can look up"
        action={
          canEdit && (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => setPasting(true)}>
                Paste a list
              </Button>
              <Button size="sm" variant="primary" onClick={() => setEditing('new')}>
                Add a contact
              </Button>
            </div>
          )
        }
      />
      <ErrorNote error={remove.error} />
      {shown.length ? (
        <ul className="max-h-[28rem] divide-y divide-slate-100 overflow-y-auto dark:divide-neutral-800">
          {shown.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-2.5 text-sm">
              <span className="min-w-[12rem] font-medium text-slate-800 dark:text-neutral-100">{c.name}</span>
              <span className="text-slate-700 dark:text-neutral-300"><PhoneNumber value={c.number} name={c.name}>{shownNumber(c.number)}</PhoneNumber></span>
              {canEdit && (
                <span className="ml-auto flex gap-1">
                  <Button size="sm" variant="ghost" onClick={() => setEditing(c)}>
                    Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={remove.isPending}
                    onClick={() => confirm(`Remove ${c.name} from the shared contacts?`) && remove.mutate(c)}
                  >
                    Remove
                  </Button>
                </span>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-5 py-6 text-sm text-slate-500 dark:text-neutral-400">
          {contacts.length ? 'No shared contact matches that search.' : 'None yet. Add a supplier, another branch, or your own front desk.'}
        </p>
      )}
      {editing && <ContactModal contact={editing === 'new' ? null : editing} params={params} queryKey={queryKey} onClose={() => setEditing(null)} />}
      {pasting && <PasteModal params={params} queryKey={queryKey} onClose={() => setPasting(false)} />}
    </Card>
  );
}

/** A ten-digit number the way people write one; anything else as it is dialled. */
function shownNumber(number: string) {
  const m = /^1?(\d{3})(\d{3})(\d{4})$/.exec(number);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : number;
}

function ContactModal({ contact, params, queryKey, onClose }: { contact: SharedContact | null; params: Record<string, any>; queryKey: any[]; onClose: () => void }) {
  const [form, setForm] = useState({ name: contact?.name ?? '', number: contact?.number ?? '' });
  const save = useAction({
    request: () => (contact ? put(`/organisation/contacts/${contact.id}${qs(params)}`, form) : post(`/organisation/contacts${qs(params)}`, form)),
    invalidate: [queryKey],
    success: contact ? 'Saved' : 'Added',
    onDone: onClose,
  });
  const errors = fieldErrors(save.error);
  return (
    <Modal open onClose={onClose} title={contact ? contact.name : 'Add a shared contact'}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (form.name.trim() && form.number.trim() && !save.isPending) save.mutate(undefined);
        }}
      >
        <Field label="Name" error={errors.name}>
          <Input autoFocus value={form.name} maxLength={64} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </Field>
        <Field label="Number" hint="As you would dial it, or with + and the country code" error={errors.number}>
          <Input value={form.number} inputMode="tel" maxLength={40} onChange={(e) => setForm({ ...form, number: e.target.value })} />
        </Field>
        <ErrorNote error={save.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!form.name.trim() || !form.number.trim() || save.isPending}>
            {contact ? 'Save' : 'Add'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function PasteModal({ params, queryKey, onClose }: { params: Record<string, any>; queryKey: any[]; onClose: () => void }) {
  const [text, setText] = useState('');
  const add = useAction<void, { added: number; already_there: number }>({
    request: () => post(`/organisation/contacts/import${qs(params)}`, { text }) as Promise<any>,
    invalidate: [queryKey],
    success: (d) => `${d.added} added${d.already_there ? `, ${d.already_there} already there` : ''}`,
    onDone: onClose,
  });
  return (
    <Modal open onClose={onClose} title="Paste a list of contacts">
      <div className="space-y-4">
        <Field label="One to a line: a name, a comma and a number" hint="Two columns copied from a spreadsheet work as they are. If any line is wrong, nothing is added and you are told which.">
          <textarea
            rows={8}
            value={text}
            placeholder={'Main Street Supply, 216 555 0142\nColumbus branch, 614 555 0100'}
            onChange={(e) => setText(e.target.value)}
            className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
          />
        </Field>
        <ErrorNote error={add.error} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!text.trim() || add.isPending} onClick={() => add.mutate(undefined)}>
            Add them
          </Button>
        </div>
      </div>
    </Modal>
  );
}
