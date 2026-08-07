import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';

/**
 * Number porting.
 *
 * Porting is a slow conversation with somebody else's company: we submit, a
 * losing carrier reviews, they either commit to a date or reject, and the
 * numbers move at a time they choose. Nothing about that is synchronous, so
 * this is built around an order that accumulates state rather than a call
 * that returns an answer.
 *
 * The provider is behind a driver, the same shape as the Asterisk one, so
 * Telnyx can be dropped in without the routes or the UI knowing. The
 * simulator advances orders on the same states a real carrier reports, which
 * means the screens can be built and demoed before any credentials exist.
 */

/** Terminal states -- nothing polls or advances from here. */
const FINAL = new Set(['completed', 'rejected', 'cancelled']);

/**
 * Legal transitions. A port that could jump from draft to completed would
 * hide exactly the failure everyone cares about, so the path is explicit.
 */
const NEXT = {
  draft: ['submitted', 'cancelled'],
  submitted: ['pending', 'rejected', 'cancelled'],
  pending: ['foc', 'rejected', 'cancelled'],
  foc: ['completed', 'rejected', 'cancelled'],
  completed: [],
  rejected: ['draft'], // corrected and resubmitted
  cancelled: [],
};

export function isFinal(status) {
  return FINAL.has(status);
}

export function canTransition(from, to) {
  return (NEXT[from] ?? []).includes(to);
}

export function assertTransition(from, to) {
  if (from === to) return;
  if (!canTransition(from, to)) {
    throw new HttpError(409, `A ${from} port cannot move to ${to}`);
  }
}

/** What still has to be filled in before a carrier would accept the order. */
export function missingForSubmission(order, numbers) {
  const gaps = [];
  if (!numbers.length) gaps.push('at least one number');
  // The losing carrier matches these against their own records, and a
  // mismatch is the single most common rejection.
  if (!order.losing_carrier) gaps.push('losing carrier');
  if (!order.account_number) gaps.push('account number with the losing carrier');
  if (!order.authorized_name) gaps.push('name of the person authorising the port');
  if (!order.service_street || !order.service_city || !order.service_state || !order.service_postal) {
    gaps.push('full service address');
  }
  return gaps;
}

export function recordEvent(orderId, status, message, source = 'portal') {
  db.prepare(
    `INSERT INTO port_events (order_id, status, source, message) VALUES (?,?,?,?)`,
  ).run(orderId, status, source, message);
}

/**
 * Moves an order to a new status, writing the event trail and, on
 * completion, creating the DIDs. Everything that changes a port's state goes
 * through here so no path can skip the history.
 */
export function applyStatus(order, status, { message = '', source = 'portal', focDate, error } = {}) {
  assertTransition(order.status, status);

  const run = db.transaction(() => {
    db.prepare(
      `UPDATE port_orders
          SET status = ?,
              foc_date = coalesce(?, foc_date),
              last_error = ?,
              completed_at = CASE WHEN ? = 'completed' THEN datetime('now') ELSE completed_at END,
              updated_at = datetime('now')
        WHERE id = ?`,
    ).run(status, focDate ?? null, error ?? '', status, order.id);

    if (status === 'completed') activateNumbers(order);
    if (status === 'rejected') {
      db.prepare(`UPDATE port_numbers SET status='rejected' WHERE order_id = ? AND status='pending'`).run(order.id);
    }
    recordEvent(order.id, status, message, source);
  });
  run();

  return db.prepare('SELECT * FROM port_orders WHERE id = ?').get(order.id);
}

/**
 * A completed port is the moment the numbers become ours to route, so each
 * one becomes a DID in the reseller's inventory -- assigned to the customer
 * if the order named one, otherwise sitting in stock.
 *
 * Unrouted on purpose: a number that starts ringing an arbitrary destination
 * the second it lands is worse than one that plays "not in service" until
 * somebody points it somewhere.
 */
function activateNumbers(order) {
  const numbers = db
    .prepare(`SELECT * FROM port_numbers WHERE order_id = ? AND status <> 'rejected'`)
    .all(order.id);

  const insert = db.prepare(
    `INSERT INTO dids (reseller_id, tenant_id, e164, label, destination_type, destination_id,
                       monthly_price_cents, cnam_enabled, e911_address, status)
     VALUES (?,?,?,?,'unrouted',NULL,?,0,'','active')`,
  );

  for (const n of numbers) {
    // A number ported in twice would collide on the DIDs unique index; the
    // order is still completing, so treat an existing DID as already done.
    const existing = db.prepare('SELECT id FROM dids WHERE e164 = ?').get(n.e164);
    const didId =
      existing?.id ??
      insert.run(order.reseller_id, order.tenant_id, n.e164, `Ported ${order.reference}`, 100)
        .lastInsertRowid;
    db.prepare(`UPDATE port_numbers SET status='ported', did_id=? WHERE id=?`).run(didId, n.id);
  }
}

// ------------------------------------------------------------------ driver --

/**
 * Simulated carrier. Orders advance on a clock rather than on a real
 * conversation, so the screens have something to show: submitted becomes
 * pending, pending gets a firm order commitment date a week or so out, and
 * the numbers land on that date.
 *
 * One order in twelve is rejected, because a porting UI that has never
 * displayed a rejection is a porting UI that will meet its first one in
 * production.
 */
class SimulatedPorting {
  get name() {
    return 'simulated';
  }

  async submit(order, numbers) {
    const gaps = missingForSubmission(order, numbers);
    if (gaps.length) throw new HttpError(422, `Not ready to submit: ${gaps.join(', ')}`);
    return {
      provider_order_id: `SIM-${order.reference}`,
      status: 'submitted',
      message: 'Submitted to the simulated carrier',
    };
  }

  /**
   * Where the order would be now, given how long ago it was submitted. The
   * simulator is deliberately a pure function of elapsed time -- no timers,
   * no background work, so a demo shows the same story whenever it is opened.
   */
  async status(order) {
    if (isFinal(order.status)) return { status: order.status };

    const submitted = db
      .prepare(`SELECT created_at FROM port_events WHERE order_id=? AND status='submitted' ORDER BY id LIMIT 1`)
      .get(order.id);
    if (!submitted) return { status: order.status };

    const hours = (Date.now() - new Date(submitted.created_at + 'Z').getTime()) / 3_600_000;
    // Stable per order rather than random, so polling twice does not tell two
    // different stories.
    const unlucky = hashRef(order.reference) % 12 === 0;

    if (hours < 1) return { status: 'submitted', message: 'Awaiting carrier review' };
    if (unlucky && hours >= 1) {
      return {
        status: 'rejected',
        error: 'Account number does not match the losing carrier’s records',
        message: 'Carrier rejected the order',
      };
    }
    if (hours < 24) return { status: 'pending', message: 'Carrier validating the account details' };

    const foc = new Date(new Date(submitted.created_at + 'Z').getTime() + 7 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    if (hours < 24 * 7) {
      return { status: 'foc', focDate: foc, message: `Carrier committed to ${foc}` };
    }
    return { status: 'completed', focDate: foc, message: 'Numbers ported' };
  }
}

/**
 * Telnyx goes here. The methods are the ones the routes already call, so
 * wiring it up is this class plus PORTING_DRIVER=telnyx -- no route, service
 * or UI change.
 *
 * Their porting API is order-shaped in the same way: create a porting order,
 * attach phone numbers, upload the LOA, activate. Their statuses
 * (draft/in-process/submitted/exception/foc-date-confirmed/ported/cancelled)
 * map onto ours, which is why ours are named after the industry flow rather
 * than invented.
 */
class TelnyxPorting {
  get name() {
    return 'telnyx';
  }

  constructor({ apiKey } = {}) {
    this.apiKey = apiKey;
  }

  async submit() {
    throw new HttpError(
      501,
      'The Telnyx porting integration is not wired up yet -- set PORTING_DRIVER=simulated to work against the simulator',
    );
  }

  async status() {
    throw new HttpError(501, 'The Telnyx porting integration is not wired up yet');
  }
}

/** Small stable hash, so simulated outcomes do not move between polls. */
function hashRef(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}

let driver;
export function porting() {
  if (!driver) {
    const kind = (process.env.PORTING_DRIVER || 'simulated').toLowerCase();
    driver =
      kind === 'telnyx'
        ? new TelnyxPorting({ apiKey: process.env.TELNYX_API_KEY })
        : new SimulatedPorting();
  }
  return driver;
}
