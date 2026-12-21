import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { reconcileForCarrierEvent } from './number-sync.js';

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
 * How far along a port is. Forward moves are always allowed, backward ones
 * never -- rather than an explicit adjacency list, which turned out to encode
 * an ordering the carrier does not promise.
 *
 * The carrier can confirm an FOC date without ever reporting in-process, and
 * a lost webhook can make the next one we see skip a step. Refusing those
 * would leave us showing "submitted" for numbers that have already moved,
 * which is the failure that actually hurts: reality is the carrier's to
 * report, not ours to insist on.
 *
 * What the ordering still buys is refusing to go *backwards*, and refusing to
 * move anything out of a terminal state.
 */
const RANK = { draft: 0, submitted: 1, pending: 2, foc: 3, completed: 4 };

/** Not points on the line: a port can drop out to one of these at any time. */
const OFF_RAMPS = new Set(['rejected', 'cancel_pending', 'cancelled']);

export function isFinal(status) {
  return FINAL.has(status);
}

export function canTransition(from, to) {
  if (from === to) return true;
  // Nothing leaves a terminal state, except a rejection being corrected and
  // started again.
  if (FINAL.has(from)) return from === 'rejected' && to === 'draft';
  // A cancellation request can still end up ported, rejected, or cancelled.
  if (from === 'cancel_pending') return ['cancelled', 'completed', 'rejected'].includes(to);
  if (OFF_RAMPS.has(to)) return true;
  // A draft was never filed with anybody, so nothing can report it as
  // ported. It has to be submitted first -- that is our own action, not the
  // carrier's, and skipping it would mint DIDs for a port nobody ever made.
  if (from === 'draft') return to === 'submitted';
  if (RANK[to] === undefined || RANK[from] === undefined) return false;
  return RANK[to] > RANK[from];
}

/**
 * Telnyx's status vocabulary, mapped onto ours. Ours were named after the
 * industry flow precisely so this table would be boring.
 */
const FROM_TELNYX = {
  draft: 'draft',
  'in-process': 'pending',
  submitted: 'submitted',
  exception: 'rejected',
  'foc-date-confirmed': 'foc',
  'cancel-pending': 'cancel_pending',
  ported: 'completed',
  cancelled: 'cancelled',
};

export function fromTelnyxStatus(status) {
  return FROM_TELNYX[status] ?? null;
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

  // The customer's administrators are told each time the order moves on, when
  // the operator has switched that on. Loaded when needed, not at the top:
  // the notice reaches into branding and billing, which must not become
  // something every importer of this module loads.
  if (status !== order.status) {
    import('./port-notices.js')
      .then((m) => m.noticeOfPortStatus(order, status))
      .catch((err) => console.error(`[porting] notice for order ${order.id} failed: ${err.message}`));
  }

  // A landed port is numbers arriving at the carrier, so ask the carrier what
  // it now owns.
  //
  // Not how the order's own numbers get here -- `activateNumbers` above has
  // already made a DID for each, with the customer and label the order
  // carries, which is better than anything a reconcile could work out. Those
  // are known by the time this runs and are left alone.
  //
  // What it catches is the two lists disagreeing: a partial port, or a carrier
  // that moved a number the order never listed. That number is live on the
  // trunk with no row in the portal, so inbound calls on it land nowhere
  // anybody can explain, and it stayed that way until the next sweep.
  //
  // Here rather than in the webhook handler because a completion is not only
  // ever learned from a webhook -- the portal polls the provider too, and a
  // reconcile hung off one path covers whichever path happened to be the one
  // that noticed. After the transaction commits, and deliberately not awaited:
  // this is called from request handlers, and walking the carrier's inventory
  // is not something a person clicking a button should wait for.
  if (status === 'completed') {
    reconcileForCarrierEvent({ resellerId: order.reseller_id }).catch((err) => {
      console.error(`[porting] reconcile after order ${order.id} completed failed: ${err.message}`);
    });
  }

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
                       monthly_price_cents, cnam_enabled, status)
     VALUES (?,?,?,?,'unrouted',NULL,?,0,'active')`,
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

  /**
   * Numbers ending 00 are treated as not portable, so the screens have a
   * "this one cannot move" case that is reachable on demand rather than by
   * luck.
   */
  async checkPortability(numbers) {
    return numbers.map((e164) => {
      const portable = !/00$/.test(e164);
      return {
        e164,
        portable,
        note: portable ? 'confirmed' : 'Number is not portable from the current carrier',
      };
    });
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

  async loaTemplate(order) {
    // Enough of a document to prove the plumbing: the route streams whatever
    // the driver returns, so swapping in Telnyx's real PDF changes nothing
    // downstream.
    const body = Buffer.from(
      [
        'LETTER OF AUTHORIZATION (simulated)',
        '',
        `Order:            ${order.reference}`,
        `Losing carrier:   ${order.losing_carrier}`,
        `Account number:   ${order.account_number}`,
        `Authorised by:    ${order.authorized_name}`,
        `Business name:    ${order.business_name}`,
        `Service address:  ${[order.service_street, order.service_city, order.service_state, order.service_postal].filter(Boolean).join(', ')}`,
        '',
        'Signature: ______________________   Date: ____________',
      ].join('\n'),
      'utf8',
    );
    return { contentType: 'text/plain; charset=utf-8', body };
  }

  async cancel() {
    return { status: 'cancel_pending', message: 'Cancellation requested with the simulated carrier' };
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
 * Telnyx porting.
 *
 * Their flow, and the reason the steps are separate here:
 *
 *   1. portability check   -- can these numbers move at all
 *   2. create order        -- POST /porting_orders with the numbers
 *   3. attach documents    -- the LOA and a bill copy, uploaded to
 *                             /documents first and referenced by id
 *   4. confirm             -- the order is only really submitted once
 *                             confirmed; before that it sits in draft on
 *                             their side too
 *
 * Status afterwards arrives by webhook (porting_order.status_changed). The
 * status() poll below exists for reconciliation -- webhooks get lost, and a
 * port that silently stopped moving is the failure customers notice.
 *
 * Docs: developers.telnyx.com/docs/numbers/porting/getting-started
 */
class TelnyxPorting {
  get name() {
    return 'telnyx';
  }

  constructor({ apiKey } = {}) {
    this.apiKey = apiKey;
  }

  async #call(method, path, body) {
    if (!this.apiKey) {
      throw new HttpError(503, 'Porting is not available: this platform has no carrier API key configured (TELNYX_API_KEY)');
    }
    const res = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail =
        payload?.errors?.map((e) => e.detail || e.title).filter(Boolean).join('; ') ||
        `Telnyx returned ${res.status}`;
      throw new HttpError(res.status === 422 ? 422 : 502, detail);
    }
    return payload.data;
  }

  /**
   * Can these numbers move? Asked before an order exists, because finding out
   * a number is not portable after the customer has signed an LOA is a bad
   * way to find out.
   */
  async checkPortability(numbers) {
    const data = await this.#call('POST', '/portability_checks', {
      phone_numbers: numbers.map(stripPlus),
    });
    return (data ?? []).map((r) => ({
      e164: normalizeE164(r.phone_number),
      portable: r.portable === true || r.portability_status === 'confirmed',
      note: r.not_portable_reason || r.portability_status || '',
    }));
  }

  async submit(order, numbers) {
    const gaps = missingForSubmission(order, numbers);
    if (gaps.length) throw new HttpError(422, `Not ready to submit: ${gaps.join(', ')}`);

    const created = await this.#call('POST', '/porting_orders', {
      phone_numbers: numbers.map((n) => ({ phone_number: stripPlus(n.e164) })),
      customer_reference: order.reference,
    });

    // Telnyx returns one order per losing carrier when a batch spans several.
    // We model one order per losing carrier already, so more than one back
    // means our grouping was wrong and pretending otherwise would leave
    // numbers on an order nobody is tracking.
    const orders = Array.isArray(created) ? created : [created];
    if (orders.length > 1) {
      throw new HttpError(
        422,
        `Telnyx split these numbers across ${orders.length} orders -- they are not all with the same losing carrier. Raise one port per carrier.`,
      );
    }
    const remote = orders[0];

    await this.#call('PATCH', `/porting_orders/${remote.id}`, {
      end_user: {
        admin: {
          entity_name: order.business_name || order.losing_carrier,
          auth_person_name: order.authorized_name,
          account_number: order.account_number,
          ...(order.account_pin ? { pin_passcode: order.account_pin } : {}),
        },
        location: {
          street_address: order.service_street,
          locality: order.service_city,
          administrative_area: order.service_state,
          postal_code: order.service_postal,
          country_code: 'US',
        },
      },
      ...(order.requested_date
        ? { activation_settings: { foc_datetime_requested: `${order.requested_date}T00:00:00Z` } }
        : {}),
      ...(order.loa_document_id || order.invoice_document_id
        ? {
            documents: {
              ...(order.loa_document_id ? { loa: order.loa_document_id } : {}),
              ...(order.invoice_document_id ? { invoice: order.invoice_document_id } : {}),
            },
          }
        : {}),
    });

    // Nothing is actually with the losing carrier until this.
    const confirmed = await this.#call('POST', `/porting_orders/${remote.id}/actions/confirm`, {});

    return {
      provider_order_id: remote.id,
      status: fromTelnyxStatus(confirmed?.status?.value ?? confirmed?.status) ?? 'submitted',
      message: 'Submitted to Telnyx and confirmed',
    };
  }

  async status(order) {
    if (!order.provider_order_id) return { status: order.status };
    const remote = await this.#call('GET', `/porting_orders/${order.provider_order_id}`);
    const status = fromTelnyxStatus(remote?.status?.value ?? remote?.status);
    if (!status) return { status: order.status };

    return {
      status,
      focDate: (remote?.activation_settings?.foc_datetime_actual ?? '').slice(0, 10) || undefined,
      error: remote?.status?.details?.map((d) => d.description).join('; ') || undefined,
      message: `Telnyx reports ${remote?.status?.value ?? status}`,
    };
  }

  /**
   * A pre-filled LOA for the customer to sign. Generated by Telnyx from the
   * order, so the details on the form are the ones the losing carrier will
   * be matching against -- rather than a template we fill in separately and
   * get subtly wrong.
   */
  async loaTemplate(order) {
    if (!order.provider_order_id) {
      throw new HttpError(409, 'Submit the order to Telnyx before downloading its LOA');
    }
    const res = await fetch(
      `${API_BASE}/porting_orders/${order.provider_order_id}/loa_template`,
      { headers: { authorization: `Bearer ${this.apiKey}` } },
    );
    if (!res.ok) throw new HttpError(502, `Telnyx returned ${res.status} for the LOA template`);
    return { contentType: res.headers.get('content-type') ?? 'application/pdf', body: Buffer.from(await res.arrayBuffer()) };
  }

  async cancel(order) {
    if (!order.provider_order_id) return { status: 'cancelled' };
    const data = await this.#call('POST', `/porting_orders/${order.provider_order_id}/actions/cancel`, {});
    return {
      status: fromTelnyxStatus(data?.status?.value ?? data?.status) ?? 'cancel_pending',
      message: 'Cancellation requested with Telnyx',
    };
  }
}

const API_BASE = process.env.TELNYX_API_URL || 'https://api.telnyx.com/v2';

const stripPlus = (n) => String(n).replace(/^\+/, '');
const normalizeE164 = (n) => (String(n).startsWith('+') ? String(n) : `+${n}`);

/** Small stable hash, so simulated outcomes do not move between polls. */
function hashRef(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}

let driver;
export function porting() {
  if (!driver) {
    // PORTING_PROVIDER matches E911_PROVIDER and CNAM_PROVIDER; PORTING_DRIVER
    // is what this one was originally called and is still honoured, because
    // silently ignoring somebody's existing configuration would leave them
    // simulated while every screen says otherwise.
    const kind = (
      process.env.PORTING_PROVIDER ||
      process.env.PORTING_DRIVER ||
      'simulated'
    ).toLowerCase();
    driver =
      kind === 'telnyx'
        ? new TelnyxPorting({ apiKey: process.env.TELNYX_API_KEY })
        : new SimulatedPorting();
  }
  return driver;
}
