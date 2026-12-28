import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { relative } from '../lib/format';
import { put, useAction } from '../lib/hooks';
import { Badge, Card, ErrorNote, Toggle } from './ui';

/**
 * The company directory on the account's desk phones: on or off, and which
 * phones get it.
 *
 * Turning it on tells no phone anything by itself. Each finds out when it next
 * reads its settings, so the card says that and then shows, phone by phone,
 * which of them have read the list.
 */

type Phone = {
  id: number;
  label: string;
  vendor: string;
  how: 'yes' | 'polycom' | 'own' | 'not_supported' | 'no_template';
  read_at: string | null;
};
type Status = { on: boolean; polycom: boolean; entries: number; problem: string | null; phones: Phone[] };

export function PhoneDirectoryCard({ params, canChange }: { params: Record<string, any>; canChange: boolean }) {
  const key = ['provisioning-phonebook', params];
  const { data, error } = useQuery({ queryKey: key, queryFn: () => api<Status>(`/provisioning/phonebook${qs(params)}`), enabled: canChange });
  const change = useAction<{ on?: boolean; polycom?: boolean }>({
    request: (body) => put(`/provisioning/phonebook${qs(params)}`, body),
    invalidate: [['provisioning-phonebook'], ['provisioning-status']],
    success: (_d, v) =>
      v.on === undefined
        ? v.polycom
          ? 'On for Polycom. Each takes it at its next restart'
          : 'Off for Polycom. Names already on a phone stay until removed there'
        : v.on
          ? 'On. Each phone gets it when it next reads its settings'
          : 'Off. Each phone drops it when it next reads its settings',
  });
  if (!canChange) return null;
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;

  const polycoms = data.phones.filter((p) => p.how === 'polycom');
  const getting = (p: Phone) => data.on && (p.how === 'yes' || (p.how === 'polycom' && data.polycom));

  // The box scrolls, so the phones this is about come first.
  const phones = [...data.phones].sort((a, b) => Number(getting(b)) - Number(getting(a)));

  return (
    <Card className="mb-6 p-5">
      <h3 className="text-sm font-semibold text-slate-900 dark:text-neutral-100">Company directory on the phones</h3>
      <p className="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">
        The people on this account who have a line, and its shared contacts, under Directory or Contacts on each desk phone. A name and a number only.
        Shared contacts are kept on the Directory page.
      </p>

      <div className="mt-4 space-y-3">
        <Toggle needs="PUT /api/provisioning/phonebook"
          checked={data.on}
          disabled={change.isPending || (!data.on && Boolean(data.problem))}
          label={`Put the directory on desk phones (${data.entries} ${data.entries === 1 ? 'entry' : 'entries'})`}
          onChange={(on) => {
            if (
              on ||
              confirm('Stop sending the directory? Phones drop it when they next read their settings. Some makes keep the names they already have until you delete them on the phone.')
            )
              change.mutate({ on });
          }}
        />
        {data.on && polycoms.length > 0 && (
          <div>
            <Toggle needs="PUT /api/provisioning/phonebook"
              checked={data.polycom}
              disabled={change.isPending}
              label={`Polycom phones too (${polycoms.length})`}
              onChange={(polycom) => {
                if (
                  !polycom ||
                  confirm(
                    'On a Polycom the directory replaces the contacts saved on the phone. Anything somebody saved there by hand goes at the next restart, and cannot be brought back from here. Turn it on for Polycom phones?',
                  )
                )
                  change.mutate({ polycom });
              }}
            />
            <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
              A Polycom takes the list at each restart, and the list replaces the contacts saved on the phone.
            </p>
          </div>
        )}
      </div>

      {data.problem && !data.on && (
        <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">{data.problem}</p>
      )}
      <ErrorNote error={change.error} />

      {data.on && (
        <>
          <p className="mt-4 text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
            Turning this on did not restart anything. A phone finds out when it next reads its settings: at its next restart, or when you press Re-read
            beside it below. After that it looks for changes to the list by itself, some makes within hours and some each time the list is opened.
          </p>
          {data.phones.length > 0 && (
            <ul className="mt-3 max-h-72 divide-y divide-slate-100 overflow-y-auto border-t border-slate-100 text-sm dark:divide-neutral-800 dark:border-neutral-800">
              {phones.map((p) => (
                <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                  <span className="min-w-0 flex-1 truncate text-slate-800 dark:text-neutral-200">{p.label}</span>
                  {getting(p) ? (
                    p.read_at ? (
                      <Badge tone="good">Read it {relative(p.read_at)}</Badge>
                    ) : (
                      <Badge>Not read yet</Badge>
                    )
                  ) : (
                    <span className="text-xs text-slate-500 dark:text-neutral-400">{WHY[p.how]}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </Card>
  );
}

const WHY: Record<Phone['how'], string> = {
  yes: '',
  polycom: 'Polycom is off above',
  own: 'Its template sets a phone book of its own',
  not_supported: 'Not available for this template',
  no_template: 'No phone template set on it',
};
