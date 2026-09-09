import { useState } from 'react';
import { Button, ErrorNote, Field, Modal, Select } from './ui';
import { patch, useAction } from '../lib/hooks';
import { phone as formatPhone } from '../lib/format';

/**
 * Points an existing number at this routing row, or takes one away.
 *
 * Deliberately only offers numbers the account already holds and is not using.
 * Buying is a different act with a different screen and its own confirmation:
 * a picker that quietly ordered a number because the list was empty would be
 * the one place in the portal that spends money without saying so.
 *
 * Both directions are here because they are the same question asked twice. A
 * number pointed at the wrong menu is fixed by pointing it at the right one,
 * and a menu being retired needs its number back before it can go.
 */
export function AssignNumberModal({
  row,
  didType,
  spares,
  invalidate,
  onClose,
}: {
  row: any;
  didType: string;
  spares: any[];
  invalidate: any[];
  onClose: () => void;
}) {
  const [pick, setPick] = useState('');
  const assigned: any[] = row.numbers ?? [];

  const attach = useAction({
    request: () =>
      patch(`/dids/${pick}`, { destination_type: didType, destination_id: row.id }),
    invalidate: [invalidate, ['dids'], ['dashboard']],
    success: 'Number assigned',
    onDone: () => setPick(''),
  });

  const detach = useAction({
    // Unrouted, not deleted: the account keeps paying for the number either
    // way, and a number taken off a menu is nearly always about to go on
    // another one.
    request: (did: any) => patch(`/dids/${did.id}`, { destination_type: 'unrouted', destination_id: null }),
    invalidate: [invalidate, ['dids'], ['dashboard']],
    success: 'Number unassigned',
  });

  return (
    <Modal
      open
      onClose={onClose}
      title={`Phone numbers for ${row.name}`}
      description="Which outside numbers ring this, and what to add"
      footer={<Button onClick={onClose}>Done</Button>}
    >
      <div className="space-y-4">
        <ErrorNote error={attach.error} />
        <ErrorNote error={detach.error} />

        <div>
          <p className="text-xs font-medium text-slate-700 dark:text-neutral-300">Ringing this now</p>
          {assigned.length ? (
            <ul className="mt-2 space-y-1.5">
              {assigned.map((n) => (
                <li
                  key={n.id}
                  className="flex items-center justify-between rounded-lg border border-slate-200 px-3 py-2 dark:border-neutral-800"
                >
                  <span className="tnum text-sm">{formatPhone(n.e164)}</span>
                  <Button size="sm" variant="ghost" onClick={() => detach.mutate(n)}>
                    Unassign
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-sm text-slate-500 dark:text-neutral-400">
              Nothing yet — callers can only reach this from inside, by dialling {row.number}.
            </p>
          )}
        </div>

        <Field
          label="Add a number"
          hint={
            spares.length
              ? 'Numbers this account holds that are not pointed at anything'
              : 'No spare numbers on this account. Buy one or free one up on the Phone numbers page.'
          }
        >
          <div className="flex gap-2">
            <Select value={pick} onChange={(e) => setPick(e.target.value)} disabled={!spares.length}>
              <option value="">Choose a number…</option>
              {spares.map((d: any) => (
                <option key={d.id} value={d.id}>
                  {formatPhone(d.e164)}
                  {d.label ? ` — ${d.label}` : ''}
                </option>
              ))}
            </Select>
            <Button
              variant="primary"
              disabled={!pick || attach.isPending}
              onClick={() => attach.mutate(undefined)}
            >
              {attach.isPending ? 'Assigning…' : 'Assign'}
            </Button>
          </div>
        </Field>
      </div>
    </Modal>
  );
}
