import { db } from '../db/index.js';

/**
 * A ceiling on how many outbound calls one account can have up at once.
 *
 * This is a **fraud ceiling, not a capacity limit**, and the distinction
 * decides every number below.
 *
 * Outbound minutes are bought by the minute. Reserving outbound concurrency
 * therefore costs nothing -- headroom for fifty simultaneous calls is free
 * until somebody makes them -- which is the exact opposite of inbound
 * channels, where capacity is prepaid. So there is no commercial reason to
 * set this tightly, and one very good reason not to: a limit that bites in
 * normal use is a busy signal, and a busy signal is the worst thing a phone
 * system can do to a customer.
 *
 * What it is for is the other end of the distribution. A compromised
 * extension dialling premium-rate numbers is how a small carrier wakes up to
 * a five-figure bill, and the portal had no ceiling at all: `max_channels`
 * sat in the tenants table with a default of 20, and the generated pjsip
 * config carried the line
 *
 *   ; max_channels=20 is enforced by the dialplan, not PJSIP
 *
 * while nothing anywhere enforced it. A control that asserts itself in a
 * comment and does not exist is worse than no control, because it is the one
 * you stop thinking about.
 *
 * Hence the rule:
 *
 *   The ceiling is never below what the account plausibly needs.
 *
 * It is computed from seats, multiplied by a generous factor, floored at a
 * number no small account will reach, and -- this is the important part -- an
 * explicitly configured `max_channels` can only ever raise it, never lower it
 * below the derived need. That looks like ignoring the operator, and is
 * deliberate: `max_channels` defaults to 20 for every account ever created
 * here, so honouring it literally would cap a hundred-seat account at 20 when
 * it needs about 21 at peak, and the failure would arrive as busy signals at
 * the customer's busiest hour with a column nobody remembers setting as the
 * cause. If you want to sell a small plan, sell fewer seats.
 *
 * Fraud is one to two orders of magnitude above normal traffic, so a ceiling
 * at three times the staffed requirement still bounds the damage to something
 * survivable while leaving normal use untouched.
 */

/** Peak simultaneous calls per seat. The usual mixed-office planning figure. */
const CONCURRENCY_PER_SEAT = Number(process.env.CONCURRENCY_PER_SEAT || 0.15);

/**
 * How much room above the staffed requirement the ceiling leaves.
 *
 * Three, because the cost of being too generous is bounded (fraud gets three
 * times as far before it stops) and the cost of being too tight is unbounded
 * (a customer who cannot make calls leaves). When one side of a trade-off is
 * recoverable and the other is not, err toward the recoverable one.
 */
const MULTIPLE = Math.max(1, Number(process.env.OUTBOUND_CEILING_MULTIPLE || 3));

/**
 * No account is ever capped below this, however few seats it has.
 *
 * A two-seat office still has an owner who conferences, a phone that forwards
 * and a fax that dials -- and the arithmetic below would give it 4. Ten is
 * far more than it will use and still small enough to bound fraud.
 */
const FLOOR = Math.max(1, Number(process.env.OUTBOUND_CEILING_FLOOR || 10));

/** Seats that could actually place a call. */
export const activeSeats = (tenantId) =>
  db
    .prepare(`SELECT count(*) AS n FROM extensions WHERE tenant_id = ? AND status = 'active'`)
    .get(Number(tenantId)).n;

/**
 * What this many seats needs at peak, with burst headroom.
 *
 * Square-root staffing -- offered load plus 1.5 times its square root -- the
 * same stand-in for Erlang-B used to size inbound channels, and for the same
 * reason: traffic arrives in bursts and a figure set at the mean is wrong
 * every busy hour.
 */
export function staffedNeed(seats) {
  const load = seats * CONCURRENCY_PER_SEAT;
  return load + 1.5 * Math.sqrt(load);
}

/**
 * The ceiling for one account, and why it is that number.
 *
 * The reason travels with it because this is a control that refuses calls.
 * When somebody eventually asks why a call was rejected, "42, from 26 seats
 * at 3x" is an answer; a bare number is a mystery that gets the whole feature
 * disabled.
 */
export function outboundCeiling(tenant) {
  const seats = activeSeats(tenant.id);
  const need = staffedNeed(seats);
  const derived = Math.max(FLOOR, Math.ceil(need * MULTIPLE));
  const configured = Number(tenant.max_channels) || 0;
  const ceiling = Math.max(derived, configured);

  return {
    ceiling,
    seats,
    need: Number(need.toFixed(1)),
    derived,
    configured,
    // Said plainly so the operator can tell "I set this" from "this was
    // worked out for me", which are different things to trust.
    reason:
      configured > derived
        ? `${configured} configured on the account, above the ${derived} its ${seats} seat(s) imply`
        : `${derived} = ${MULTIPLE}x the ${need.toFixed(1)} calls ${seats} seat(s) need at peak` +
          (derived === FLOOR ? `, floored at ${FLOOR}` : ''),
  };
}
