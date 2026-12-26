import { db } from '../db/index.js';
import { dialRefusal, internationalAllowed, NANP_ALLOWED, tollBlocked } from '../lib/dial-permissions.js';
import { placeOfAreaCode } from '../lib/npa-states.js';
import { internationalHeld } from './trust.js';

/**
 * Accounts that have been ringing places they are not allowed to ring.
 *
 * Until December 2026 an account's international and premium switches were
 * drawn on the screen and stopped nothing: the checks were skipped, so a
 * customer in Buffalo with international calling off has been ringing Toronto
 * every day. Now the switches work, and the first anybody would know of it is
 * that customer's call failing. The call records already say who it will be.
 *
 * Read only: turning international on is a decision about what an account may
 * cost, so it is put to a person. Calls and faxes that went through in the last
 * DAYS days are asked about, against the account as it is set now, so the
 * list empties itself as each account is dealt with or its old calls age out.
 * Accounts on hold are left out: they were stopped from calling on purpose.
 *
 * Runs on a database from before the update too, which is when it is most use.
 */
const DAYS = 60;

const NANP = new Set(NANP_ALLOWED);

/** Where a refused number is, in few enough words to list several. */
function placeOf(dialled) {
  const digits = String(dialled).split(';')[0].replace(/\D/g, '');
  const plus = String(dialled).trim().startsWith('+');
  const abroad = !plus && digits.startsWith('011') ? digits.slice(3) : plus && !digits.startsWith('1') ? digits : '';
  if (abroad) return `numbers starting +${abroad.slice(0, 3)}`;
  const area = digits.length === 10 ? digits.slice(0, 3) : digits.slice(1, 4);
  if (NANP.has(area)) return 'numbers with digits left over';
  const name = placeOfAreaCode(area);
  return `area code ${area}${name ? ` (${name})` : ''}`;
}

/** What to do about it, for the reason this account is refused. */
function adviceFor(tenant, reason) {
  if (tollBlocked(tenant)) return 'is blocked by its daily limit: unblock it on the account, under international calling';
  if (reason === 'premium') return 'premium-rate calling is off';
  return internationalHeld(tenant) && tenant.international_enabled
    ? 'international calling is held until the business is verified'
    : 'international calling is off';
}

/**
 * [{ id, name, reasons: [{ reason, why, calls, last, places: [{ place, calls }] }] }],
 * the account with most such calls first.
 */
export function newlyRefused({ days = DAYS } = {}) {
  const since = `-${Math.max(1, Math.round(Number(days)) || DAYS)} days`;
  const calls = db.prepare(
    `SELECT dst AS number, COUNT(*) AS n, MAX(calldate) AS last FROM cdrs
      WHERE tenant_id = ? AND calldate >= datetime('now', ?) AND direction != 'inbound'
        AND disposition = 'ANSWERED' AND billsec > 0 AND length(dst) >= 10
      GROUP BY dst`,
  );
  const faxed = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fax_messages'").get();
  const faxes = faxed && db.prepare(
    `SELECT to_number AS number, COUNT(*) AS n, MAX(created_at) AS last FROM fax_messages
      WHERE tenant_id = ? AND created_at >= datetime('now', ?) AND direction = 'outbound' AND status = 'delivered'
      GROUP BY to_number`,
  );
  const out = [];
  for (const tenant of db.prepare('SELECT * FROM tenants ORDER BY id').all()) {
    if (Number(tenant.calling_restricted)) continue;
    if (internationalAllowed(tenant) && Number(tenant.premium_enabled)) continue;
    const found = new Map();
    for (const row of [...calls.all(tenant.id, since), ...(faxes?.all(tenant.id, since) ?? [])]) {
      // A person dials digits; anything with a letter in it is a name in the dialplan.
      if (!/^\+?[\d().\s-]{10,}(;.*)?$/.test(row.number)) continue;
      const reason = dialRefusal(tenant, row.number);
      if (!reason) continue;
      const entry = found.get(reason) ?? { reason, why: adviceFor(tenant, reason), calls: 0, last: '', places: new Map() };
      entry.calls += row.n;
      if (row.last > entry.last) entry.last = row.last;
      const place = placeOf(row.number);
      entry.places.set(place, (entry.places.get(place) ?? 0) + row.n);
      found.set(reason, entry);
    }
    if (!found.size) continue;
    out.push({
      id: tenant.id,
      name: tenant.name,
      reasons: [...found.values()].map((e) => ({
        ...e,
        places: [...e.places].map(([place, n]) => ({ place, calls: n })).sort((a, b) => b.calls - a.calls),
      })),
    });
  }
  const total = (a) => a.reasons.reduce((n, r) => n + r.calls, 0);
  return out.sort((a, b) => total(b) - total(a));
}

/** One line for each account and reason. */
export const sayRefused = (accounts) =>
  accounts.flatMap((a) => a.reasons.map((r) => {
    const places = r.places.slice(0, 6).map((p) => `${p.place} x${p.calls}`).join(', ');
    const more = r.places.length > 6 ? `, and ${r.places.length - 6} more` : '';
    // A name is the reseller's own text, on its way to a terminal.
    const name = String(a.name).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
    return `${name} (account ${a.id}): ${r.calls} call(s), the last on ${r.last.slice(0, 10)}, to ${places}${more} - ${r.why}`;
  }));

export const REFUSED_ADVICE =
  'If an account should reach these places, turn it on: Customers -> the account -> Edit -> Where this account may call. ' +
  'To let every account ring an area code, such as Canada\'s, add it to NANP_ALLOWED in server/src/lib/dial-permissions.js. ' +
  'Otherwise leave it, and tell the customer: the caller hears that the call cannot be completed.';
