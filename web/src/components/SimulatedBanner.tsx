import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { may } from '../lib/may';
import { Button, cx } from './ui';

/**
 * Carrier features this production server is only pretending to perform.
 *
 * Every carrier integration starts on a simulated driver, and a simulated one
 * looks finished from every screen: the 911 address shows as registered, the
 * number as ordered, the port as complete. Nothing in the portal said which
 * were real, so a server could take customers with E911 registering nothing.
 * This says it, at the top of every page, until it is fixed.
 *
 * And it goes on saying it after the setting is corrected, for as long as
 * there are 911 addresses that were registered while E911 was simulated:
 * going live does not send those, and a banner that disappeared with the
 * setting would be an all-clear for phones nothing had changed for.
 *
 * Platform staff only. How the operator has configured their carrier is not a
 * reseller's business or a customer's, so nobody else's browser asks -- the
 * query is not enabled for them -- and the route refuses them if one does.
 */

type Provider = {
  key: string;
  name: string;
  setting: string;
  /** True for E911: the one where simulated can cost more than money. */
  serious: boolean;
  /** How it came to be simulated: which line of server/.env, saying what. */
  because: string;
  /** What simulated means for a customer. */
  meaning: string;
  /** What to set. */
  fix: string;
  /** What changing the setting does not do. Absent from an older server. */
  afterwards?: string;
};

/**
 * 911 addresses registered while E911 was simulated, on a server where it is
 * live now. The carrier was never sent them and the portal shows each as
 * registered.
 */
type Unsent = {
  addresses: number;
  /** How many, on which accounts, and why it matters. */
  detail: string;
  /** What to do about each. */
  fix: string;
};

type Report = {
  /** Empty in demo mode, off a production server, and once all are live. */
  simulated: Provider[];
  /** Absent from a server that predates it. */
  e911_unsent?: Unsent;
};

/**
 * Where "hide" is remembered. sessionStorage, deliberately: it ends with the
 * tab, so the banner is back the next time the portal is opened and keeps
 * coming back until the setting is changed. A dismissal that outlived the
 * session would be a way to stop being told.
 */
const HIDDEN_KEY = 'phonesystem.simulated.hidden';

/**
 * What was hidden, and by whom. A provider that becomes simulated later is
 * news, and a second person signing in on the same tab has not seen any of
 * it -- so the dismissal only holds for the same person and the same list.
 */
const signature = (userId: number, simulated: Provider[], unsent: number) =>
  // Whether there are unsent addresses, not how many: the count falls as
  // they are registered again, and each one fixed must not bring the banner
  // back.
  `${userId}:${simulated.map((p) => p.key).join(',')}${unsent > 0 ? ':e911-unsent' : ''}`;

function readHidden(): string {
  try {
    return sessionStorage.getItem(HIDDEN_KEY) ?? '';
  } catch {
    // Storage blocked: nothing was hidden, so the banner shows.
    return '';
  }
}

export function SimulatedBanner() {
  const { user, isPlatform } = useAuth();
  const isStaff = isPlatform && may('GET /api/platform/providers');
  const [hidden, setHidden] = useState(readHidden);

  const { data } = useQuery({
    queryKey: ['platform-providers', user?.id],
    queryFn: () => api<Report>('/platform/providers'),
    // Never asked for a reseller or a customer.
    enabled: isStaff,
    // The list of simulated providers changes only when the server is
    // restarted with different settings, so it is not asked for on every
    // page. The count of 911 addresses never sent is different: it falls each
    // time one is registered again, and this banner is the worklist for doing
    // that. So the Emergency page marks this query stale when it saves or
    // registers an address (see its `invalidate` list) -- without that the
    // banner went on naming accounts that had already been done until the
    // page was reloaded.
    staleTime: 5 * 60_000,
  });

  // A failed request draws nothing: a portal whose API predates this route
  // answers 404, and a banner about configuration must not become an error
  // on every page.
  const simulated = data?.simulated ?? [];
  const unsent = data?.e911_unsent && data.e911_unsent.addresses > 0 ? data.e911_unsent : null;
  if (!user || !isStaff || (simulated.length === 0 && !unsent)) return null;

  const mine = signature(user.id, simulated, unsent?.addresses ?? 0);
  if (hidden === mine) return null;

  const e911 = simulated.find((p) => p.serious);
  const rest = simulated.filter((p) => !p.serious);

  const hide = () => {
    setHidden(mine);
    try {
      sessionStorage.setItem(HIDDEN_KEY, mine);
    } catch {
      // Hidden for this page view at least.
    }
  };

  return (
    <div
      role="alert"
      className={cx(
        'border-b px-4 py-3 text-sm sm:px-6 lg:px-8',
        // Red when E911 is among them, or when its addresses were never
        // sent; amber otherwise: the others are wrong, and that is dangerous.
        e911 || unsent
          ? 'border-red-200 bg-red-50 text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-200'
          : 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200',
      )}
    >
      <div className="mx-auto flex max-w-7xl items-start gap-3">
        <div className="min-w-0 flex-1 space-y-2">
          {e911 && (
            <div>
              <p className="text-base font-semibold">E911 is simulated on this production server</p>
              <p className="mt-0.5">{e911.meaning}</p>
              <p className="mt-0.5">
                <span className="font-medium">{e911.because}.</span> {e911.fix}
              </p>
              {e911.afterwards && <p className="mt-0.5">{e911.afterwards}</p>}
            </div>
          )}

          {unsent && (
            <div>
              <p className="text-base font-semibold">
                911 addresses on this server were never sent to the carrier
              </p>
              <p className="mt-0.5">{unsent.detail}</p>
              <p className="mt-0.5">{unsent.fix}</p>
            </div>
          )}

          {rest.length > 0 && (
            // Closed until somebody opens it. With several of these simulated
            // the list -- what each means and what to set -- took most of the
            // screen on every page, above whatever the person had come to do.
            // The line that stays says which they are, by name, so nothing is
            // unannounced; the E911 part above is never folded away.
            <details>
              <summary className="cursor-pointer font-semibold">
                {e911 ? 'Also simulated:' : 'Simulated on this production server:'}{' '}
                <span className="font-normal">{rest.map((p) => p.name).join(', ')}</span>
                <span className="font-normal opacity-80"> — show what to set</span>
              </summary>
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {rest.map((p) => (
                  <li key={p.key}>
                    <span className="font-medium">{p.name}.</span> {p.meaning}{' '}
                    <span className="opacity-90">
                      {p.fix}
                      {p.afterwards ? ` ${p.afterwards}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}

          <p className="text-xs opacity-80">
            Only platform staff see this. To confirm a change took, run{' '}
            <code className="font-mono">sudo node scripts/asterisk-doctor.mjs</code> on the server.
          </p>
        </div>

        <Button
          size="sm"
          className="shrink-0 whitespace-nowrap"
          onClick={hide}
          title="It comes back the next time the portal is opened, until the settings are changed"
        >
          Hide for now
        </Button>
      </div>
    </div>
  );
}
