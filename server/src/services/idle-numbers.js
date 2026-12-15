import { db } from '../db/index.js';
import { checkDidDestination, didDestinationLabel } from '../lib/did-destination.js';

/**
 * Numbers that are being paid for and carrying nothing.
 *
 * Every row in `dids` is a number rented from a carrier, billed monthly,
 * whether or not a call has ever arrived on it. Nothing in the portal has ever
 * said which of them are earning that money -- and the ways a number goes
 * quiet are all silent by construction:
 *
 *   - a close leaves behind whatever the carrier refused to release. The
 *     account disappears from every screen and the number does not.
 *   - a number is bought for a customer who then does not sign.
 *   - an extension, menu or mailbox is deleted and the number pointing at it
 *     keeps pointing at an id that is not there any more.
 *   - a line's holder is switched off, so the number reaches a recording.
 *   - an account is cancelled and its numbers stay on its rows.
 *
 * None of those produce an error anywhere. Each produces an invoice.
 *
 * This is deliberately a *report* and not a sweep. Every one of these has a
 * legitimate version -- stock held for next month's customer, a number parked
 * during a migration -- so what it does is put them in one list with what they
 * cost, and leave the deciding to a person. Nothing here writes.
 */

/**
 * Why one number is idle, or null if it is doing its job.
 *
 * Ordered most-specific first: a disabled number on a cancelled account is
 * reported as switched off, because that is the fact somebody acts on.
 */
function idleReason(d) {
  if (d.status !== 'active') {
    return {
      reason: 'disabled',
      label: 'Switched off',
      detail: 'The number is disabled here and still rented from the carrier.',
    };
  }

  if (!d.tenant_id) {
    return {
      reason: 'stock',
      label: 'In stock',
      detail: 'Owned and not given to any account.',
    };
  }

  if (d.tenant_status === 'cancelled') {
    return {
      reason: 'account_cancelled',
      label: 'Account cancelled',
      // Cancelled is the one account state with no dialplan behind it, so
      // whatever this number points at is not rendered and cannot answer.
      // Cancelling leaves the number on the account on purpose -- the
      // customer may port it away, and a release cannot be undone -- so this
      // is where somebody decides, and the 911 registrations the carrier
      // still holds for the account are said beside it for the same reason.
      detail:
        `${d.tenant_name} is cancelled${d.tenant_cancelled_on ? ` (from ${d.tenant_cancelled_on})` : ''}, so nothing ` +
        'this number points at is in service. It stays with the account until you release or port it.' +
        (d.e911_registered
          ? ` The carrier still holds ${d.e911_registered} 911 registration(s) for the account, listed on its Emergency page; they stay until somebody removes them at the carrier.`
          : ''),
    };
  }

  if (d.destination_type === 'unrouted') {
    return {
      reason: 'unrouted',
      label: 'Not routed',
      detail: `Held by ${d.tenant_name} and pointed at nothing.`,
    };
  }

  // The same check the number's own editor makes when a destination is
  // chosen, so "this number is fine" here and "you may save this" there cannot
  // drift apart. A route is not validated again after it is saved, and
  // everything it points at can be deleted or disabled afterwards.
  const problem = checkDidDestination(d.tenant_id, {
    type: d.destination_type,
    id: d.destination_id,
  });
  if (problem) {
    return {
      reason: 'dead_end',
      label: 'Rings nothing',
      detail: problem,
    };
  }

  return null;
}

/**
 * The idle numbers within one scope, and what they cost.
 *
 * `where` and `params` are the caller's scoping -- the route passes the same
 * reseller filter the numbers list uses, so nobody sees another reseller's
 * inventory here that they could not see there.
 */
export function idleNumbers({ where = '1=1', params = [] } = {}) {
  const rows = db
    .prepare(
      `SELECT d.*, t.name AS tenant_name, t.status AS tenant_status, t.cancelled_on AS tenant_cancelled_on,
              r.name AS reseller_name,
              -- Only asked about a cancelled account, where it is said.
              CASE WHEN t.status = 'cancelled' THEN
                (SELECT count(*) FROM e911_locations l
                  WHERE l.tenant_id = t.id AND (l.provider_address_id != '' OR l.provider_endpoint_id != ''))
                -- And those left at the carrier by phones already deleted,
                -- which the account's Emergency page lists the same way.
                + (SELECT count(*) FROM e911_carrier_leftovers lo
                    WHERE lo.tenant_id = t.id AND (lo.provider_address_id != '' OR lo.provider_endpoint_id != ''))
              ELSE 0 END AS e911_registered
         FROM dids d
         LEFT JOIN tenants t   ON t.id = d.tenant_id
         LEFT JOIN resellers r ON r.id = d.reseller_id
        WHERE ${where}
        ORDER BY d.e164`,
    )
    .all(...params);

  const numbers = [];
  for (const d of rows) {
    const idle = idleReason(d);
    if (!idle) continue;
    numbers.push({
      id: d.id,
      e164: d.e164,
      label: d.label,
      tenant_id: d.tenant_id,
      tenant_name: d.tenant_name ?? null,
      reseller_name: d.reseller_name ?? null,
      monthly_price_cents: d.monthly_price_cents,
      created_at: d.created_at,
      // What it points at, in the same words the numbers list uses --
      // including "Missing destination", which is the whole explanation for
      // most dead ends.
      destination: d.destination_type === 'unrouted' ? null : didDestinationLabel(d),
      // For a cancelled account: how many 911 registrations the carrier
      // still holds for it. 0 everywhere else.
      e911_registered: idle.reason === 'account_cancelled' ? d.e911_registered : 0,
      ...idle,
    });
  }

  // Grouped for the screen, and summed because the number that makes anybody
  // act is the monthly total rather than the count.
  const groups = [];
  for (const n of numbers) {
    let g = groups.find((x) => x.reason === n.reason);
    if (!g) groups.push((g = { reason: n.reason, label: n.label, count: 0, monthly_cents: 0, numbers: [] }));
    g.count += 1;
    g.monthly_cents += n.monthly_price_cents;
    g.numbers.push(n);
  }

  return {
    numbers,
    groups,
    count: numbers.length,
    monthly_cents: numbers.reduce((sum, n) => sum + n.monthly_price_cents, 0),
    // What the same scope holds in total, so the report can say "9 of 140"
    // rather than a count with nothing to weigh it against.
    total_numbers: rows.length,
    total_monthly_cents: rows.reduce((sum, d) => sum + d.monthly_price_cents, 0),
  };
}
