import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { patch } from '../lib/hooks';
import { Field, Select } from './ui';
import { phone as formatPhone } from '../lib/format';

/**
 * The outside number that reaches this thing, asked where the thing is made.
 *
 * A ring group, a menu, a queue and a receptionist all do different jobs, and
 * every one of them can be the number on a business card. Choosing that used to
 * mean building the thing here, going to the Phone numbers page, finding the
 * number, and remembering which of four menus you had just made -- and nothing
 * on this side ever said whether a menu could be reached from outside at all.
 *
 * So it is a field on the form that creates it. There is deliberately no second
 * copy of it on the Phone numbers page: two doors onto one setting is how that
 * screen came to be able to point a number at a menu this one showed as
 * unreachable, with neither saying the other had a view.
 *
 * Only numbers the account already holds and is not using are offered. Buying
 * is a different act with its own screen and its own confirmation -- a picker
 * that ordered a number because the list looked empty would be the one place in
 * the portal that spends money without saying so.
 */
export function PhoneNumberField({
  didType,
  params,
  current = [],
  value,
  onChange,
}: {
  /** What a DID's destination_type calls this kind, from the list endpoint. */
  didType: string | null;
  params: any;
  /** Numbers already pointing here, from the row. */
  current?: { id: number; e164: string }[];
  value: number | '';
  onChange: (v: number | '') => void;
}) {
  const { data: spares = [] } = useQuery({
    queryKey: ['dids', 'unrouted', params],
    queryFn: () => api<any[]>(`/dids${qs({ ...params, unrouted: 'true' })}`),
    enabled: Boolean(didType),
  });

  if (!didType) return null;

  // The ones already here first, then what is spare. A number on this row is
  // not in `spares` -- it is routed, which is the whole point of that filter --
  // so without this the select could not show what it is already set to.
  const options = [...current, ...spares.filter((d: any) => !current.some((c) => c.id === d.id))];

  // Anything beyond the first is shown but not editable here: a select cannot
  // express "these three ring this menu", and silently dropping two of them on
  // save would be worse than saying so.
  const extras = current.filter((n) => n.id !== value);

  return (
    <Field
      label="Phone number"
      hint={
        options.length
          ? 'The outside number that reaches this. Optional — it can be dialled internally either way.'
          : 'No spare numbers on this account. Buy one or free one up under Phone numbers.'
      }
      className="sm:col-span-2"
    >
      <Select
        value={value === '' ? '' : String(value)}
        onChange={(e) => onChange(e.target.value ? Number(e.target.value) : '')}
        disabled={!options.length}
      >
        <option value="">No outside number</option>
        {options.map((d: any) => (
          <option key={d.id} value={d.id}>
            {formatPhone(d.e164)}
            {d.label ? ` — ${d.label}` : ''}
          </option>
        ))}
      </Select>
      {extras.length > 0 && (
        <p className="mt-1 text-xs text-slate-500 dark:text-neutral-400">
          Also ringing here: {extras.map((n) => formatPhone(n.e164)).join(', ')}. Change those from
          the row they are on.
        </p>
      )}
    </Field>
  );
}

/**
 * Points the chosen number at the row, and lets go of the one it replaced.
 *
 * Run after the row is saved, because a new one has no id until then. The write
 * is a PATCH on the *number*: that is where the destination lives, and it is
 * the path that checks the target still exists and records who pointed what
 * where. This is a second door to it, not a second implementation.
 *
 * A number let go of becomes unrouted rather than deleted -- the account pays
 * for it either way, and one taken off a menu is usually about to go on
 * something else.
 */
export async function applyNumberChange({
  didType,
  rowId,
  before,
  after,
}: {
  didType: string | null;
  rowId: number;
  before: number | '';
  after: number | '';
}) {
  if (!didType || before === after) return;
  if (before !== '') {
    await patch(`/dids/${before}`, { destination_type: 'unrouted', destination_id: null });
  }
  if (after !== '') {
    await patch(`/dids/${after}`, { destination_type: didType, destination_id: rowId });
  }
}
