import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { decrypt } from '../lib/secrets.js';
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

/** The states an order rests in: nothing is waiting on anybody. */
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

/**
 * Whether the carrier has nothing more to say about an order.
 *
 * Not the same as final. A rejection is where an order rests until somebody
 * acts, but the carrier can lift one itself -- a detail put right on their
 * side, a losing carrier that answered late -- and Telnyx then reports the
 * order as submitted again. Treating that as over left the portal saying
 * "rejected" about numbers that had moved, with nothing routing them.
 */
export const isClosed = (status) => status === 'completed' || status === 'cancelled';

export function canTransition(from, to) {
  if (from === to) return true;
  if (isClosed(from)) return false;
  // A rejection can be corrected and started again, by us or by the carrier.
  if (from === 'rejected') return to in RANK || OFF_RAMPS.has(to);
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
 * Telnyx's status vocabulary, mapped onto ours.
 *
 * Two of theirs read the wrong way round. `in-process` is the first thing an
 * order becomes once confirmed: Telnyx has it and is looking it over.
 * `submitted` comes after, when it has gone to the losing carrier. Matched
 * up by name, every order Telnyx accepted began at our "pending", could not
 * be recorded as submitted, and then looked as if it had gone backwards.
 */
const FROM_TELNYX = {
  draft: 'draft',
  'in-process': 'submitted',
  submitted: 'pending',
  exception: 'rejected',
  'foc-date-confirmed': 'foc',
  'activation-in-progress': 'foc',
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

    // Off a rejection, the numbers are being asked for again.
    if (order.status === 'rejected' && status !== 'cancelled') {
      db.prepare(`UPDATE port_numbers SET status='pending' WHERE order_id = ? AND status='rejected'`).run(order.id);
    }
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
 * Brings an order up to date with what the carrier says about it.
 *
 * Returns the updated order, or null when there was nothing to record. Both
 * the poll and the webhook come through here, so they cannot disagree about
 * what an answer means.
 */
export function followCarrier(order, { status, message = '', focDate, error }, source = 'provider') {
  if (!status) return null;
  let at = order;

  if (at.status === 'draft') {
    // Ours to finish: it was never sent, or it came back and is being put
    // right here. The carrier still calling it a draft, or still refusing
    // it, is not news.
    if (!at.provider_order_id || status === 'draft' || status === 'rejected') return null;
    // Anything else means it did go -- the answer to the submission was lost.
    if (!OFF_RAMPS.has(status)) {
      at = applyStatus(at, 'submitted', { message: 'The carrier has this order', source });
    }
  }

  if (status === at.status) {
    // The date can move after it is agreed, and it is the one thing on the
    // page everybody is planning around.
    if (status === 'foc' && focDate && focDate !== at.foc_date) {
      db.prepare(`UPDATE port_orders SET foc_date = ?, updated_at = datetime('now') WHERE id = ?`).run(focDate, at.id);
      recordEvent(at.id, status, `The carrier moved the date to ${focDate}`, source);
      return db.prepare('SELECT * FROM port_orders WHERE id = ?').get(at.id);
    }
    return at === order ? null : at;
  }
  // An older report arriving late is not a step backwards.
  if (RANK[status] !== undefined && RANK[at.status] !== undefined && RANK[status] < RANK[at.status]) return null;
  if (!canTransition(at.status, status)) {
    // The carrier and the portal disagree about where this order is. Worth
    // recording for whoever reads its history, rather than forcing.
    recordEvent(at.id, at.status, `Carrier reported ${status}, which does not follow ${at.status}`, source);
    return null;
  }
  return applyStatus(at, status, { message, source, focDate, error });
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

  /** Nothing to set up first: the simulated LOA is written from the order itself. */
  async prepare() {
    return {};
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
 *   2. create order        -- POST /porting_orders with the numbers; it is a
 *                             draft on their side, filed with nobody
 *   3. details, documents  -- who holds the numbers today, then the LOA and a
 *                             bill copy, uploaded to /documents first and
 *                             referenced by id
 *   4. confirm             -- the order is only really submitted once
 *                             confirmed
 *
 * Their order's id is handed to `keep` the moment it exists, not when the
 * last step succeeds. Any step can be refused -- a missing bill, a date that
 * is not on offer -- and an id thrown away with the refusal left a draft at
 * Telnyx nobody could find, and a second one after the next try. A retry
 * picks the same order up where it stopped.
 *
 * Status afterwards arrives by webhook (porting_order.status_changed). The
 * status() poll below exists for reconciliation -- webhooks get lost, and a
 * port that silently stopped moving is the failure customers notice.
 *
 * Checked against Telnyx's published OpenAPI document; see
 * test/telnyx-contract.test.js.
 */
class TelnyxPorting {
  get name() {
    return 'telnyx';
  }

  constructor({ apiKey } = {}) {
    this.apiKey = apiKey;
  }

  async #fetch(method, path, body) {
    if (!this.apiKey) {
      throw new HttpError(503, 'Porting is not available: this platform has no carrier API key configured (TELNYX_API_KEY)');
    }
    try {
      return await fetch(`${API_BASE}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      const why = err?.cause?.code || err?.name || 'no response';
      throw new HttpError(424, `Could not reach Telnyx (${why}). Nothing is lost; try again in a moment.`);
    }
  }

  async #call(method, path, body) {
    const res = await this.#fetch(method, path, body);
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail =
        payload?.errors?.map((e) => e.detail || e.title).filter(Boolean).join('; ') ||
        `Telnyx returned ${res.status}`;
      const err = new HttpError(res.status === 422 ? 422 : 424, detail);
      err.providerStatus = res.status;
      throw err;
    }
    return payload.data;
  }

  /**
   * Can these numbers move? Asked before an order exists, because finding out
   * a number is not portable after the customer has signed an LOA is a bad
   * way to find out.
   */
  async checkPortability(numbers) {
    const data = await this.#call('POST', '/portability_checks', { phone_numbers: numbers.map(normalizeE164) });
    return (data ?? []).map((r) => ({
      e164: normalizeE164(r.phone_number),
      portable: r.portable === true,
      note: r.not_portable_reason || '',
    }));
  }

  /** Their order, or null when they no longer hold one: an unfinished draft is deleted after thirty days. */
  async #read(id) {
    try {
      return await this.#call('GET', `/porting_orders/${id}`);
    } catch (err) {
      if (err.providerStatus === 404) return null;
      throw err;
    }
  }

  /**
   * Finds the order at Telnyx that goes with ours, or makes it.
   *
   * Looked for by our reference before one is created, because a request can
   * reach Telnyx and its answer not reach us. Only a draft holding exactly
   * these numbers is taken for ours.
   */
  async #order(order, numbers, keep) {
    const wanted = numbers.map((n) => normalizeE164(n.e164)).sort();

    // One filed with the simulated carrier, before this platform went live, is
    // nothing Telnyx has heard of.
    if (order.provider_order_id && !order.provider_order_id.startsWith('SIM-')) {
      const held = await this.#read(order.provider_order_id);
      const over = statusOf(held) === 'cancelled';
      if (held && !over && (statusOf(held) !== 'draft' || sameNumbers(held, wanted))) return held;
      // A draft with a different list of numbers. Theirs cannot be edited to
      // match, and a draft is filed with nobody, so it is replaced.
      if (held && !over) await this.#discard(held.id);
      keep('');
    } else {
      const query = new URLSearchParams({ 'filter[customer_reference]': order.reference, include_phone_numbers: 'true' });
      const found = (await this.#call('GET', `/porting_orders?${query}`)) ?? [];
      const ours = found.find(
        (o) =>
          o.customer_reference === order.reference && statusOf(o) === 'draft' && o.phone_numbers && sameNumbers(o, wanted),
      );
      if (ours) {
        keep(ours.id);
        return ours;
      }
    }

    const created = [].concat(
      await this.#call('POST', '/porting_orders', { phone_numbers: wanted, customer_reference: order.reference }),
    );
    if (created.length === 1) {
      keep(created[0].id);
      return created[0];
    }

    // Telnyx answers with one order per losing carrier when a batch spans
    // several. One of ours is one of theirs, so what they made is taken back
    // and the numbers are left with whoever has to sort them.
    const left = [];
    for (const o of created) await this.#discard(o.id).catch(() => left.push(o.id));
    const groups = created.map((o) => numbersOf(o).join(', ')).filter(Boolean);
    throw new HttpError(
      422,
      `These numbers cannot move on one order: Telnyx splits them into ${created.length}, usually because they are with different carriers. ` +
        `Raise one port for each group${groups.length ? `: ${groups.join(' / ')}` : ''}.` +
        (left.length ? ` ${left.length} unused draft${left.length === 1 ? '' : 's'} could not be removed at Telnyx (${left.join(', ')}); a draft files nothing and Telnyx deletes it after 30 days.` : ''),
    );
  }

  async #discard(id) {
    try {
      await this.#call('DELETE', `/porting_orders/${id}`);
    } catch (err) {
      if (err.providerStatus !== 404) throw err;
    }
  }

  /** Who holds the numbers today, as the losing carrier will check it. */
  #details(order) {
    const pin = decrypt(order.account_pin);
    return {
      end_user: {
        admin: {
          entity_name: order.business_name || order.authorized_name,
          auth_person_name: order.authorized_name,
          account_number: order.account_number,
          ...(pin ? { pin_passcode: pin } : {}),
        },
        location: {
          street_address: order.service_street,
          locality: order.service_city,
          administrative_area: order.service_state,
          postal_code: order.service_postal,
          country_code: 'US',
        },
      },
    };
  }

  /**
   * The moment to ask for on the date somebody chose.
   *
   * A port moves inside a window, and Telnyx publishes the ones on offer for
   * the order. Midnight UTC is the evening before in the United States and in
   * no window at all. When Telnyx will not say, midday is asked for, which is
   * the right day in every state.
   */
  async #cutover(order, id) {
    const midday = `${order.requested_date}T17:00:00Z`;
    const noon = Date.parse(midday);
    let windows;
    try {
      windows = (await this.#call('GET', `/porting_orders/${id}/allowed_foc_windows`)) ?? [];
    } catch {
      return midday;
    }
    if (!windows.length) return midday;
    const open = windows.find((w) => Date.parse(w.started_at) <= noon && noon <= Date.parse(w.ended_at ?? w.started_at));
    if (open) return midday;
    const starting = windows.find((w) => easternDate(w.started_at) === order.requested_date);
    if (starting) return starting.started_at;
    const offered = [...new Set(windows.map((w) => easternDate(w.started_at)))].sort().slice(0, 8);
    throw new HttpError(
      422,
      `Telnyx cannot move these numbers on ${order.requested_date}. Choose one of the dates it offers (${offered.join(', ')}), or leave the date empty for the earliest.`,
      { requested_date: `Offered: ${offered.join(', ')}` },
    );
  }

  /**
   * Makes the order at Telnyx without filing it, so its Letter of
   * Authorization can be downloaded and signed. Files nothing: it is a draft
   * there as it is here.
   */
  async prepare(order, numbers, { keep = () => {} } = {}) {
    const gaps = missingForSubmission(order, numbers);
    if (gaps.length) throw new HttpError(422, `Not ready yet: ${gaps.join(', ')}`);
    const remote = await this.#order(order, numbers, keep);
    if (editableAtCarrier(remote)) await this.#call('PATCH', `/porting_orders/${remote.id}`, this.#details(order));
    return { provider_order_id: remote.id };
  }

  async submit(order, numbers, { keep = () => {}, documents = [], sent = () => {} } = {}) {
    const gaps = missingForSubmission(order, numbers);
    if (gaps.length) throw new HttpError(422, `Not ready to submit: ${gaps.join(', ')}`);

    let remote = await this.#order(order, numbers, keep);
    if (!editableAtCarrier(remote)) {
      // It went the last time, and only the answer was lost.
      return { provider_order_id: remote.id, ...reportOf(remote), message: 'Telnyx already had this order' };
    }
    if (statusOf(remote) === 'exception' && !sameNumbers(remote, numbers.map((n) => normalizeE164(n.e164)).sort())) {
      throw new HttpError(
        409,
        `Telnyx is holding this order for ${numbersOf(remote).join(', ')}, and the list cannot change once it has been filed. Put the numbers back as they were, or cancel this port and raise a new one.`,
      );
    }

    const papers = {};
    for (const kind of ['loa', 'invoice']) {
      const known = order[`${kind}_document_id`];
      const file = documents.find((d) => d.kind === kind);
      // Already attached to this order, by an attempt that stopped later on.
      if (known && remote.documents?.[kind] === known) continue;
      if (file) {
        const upload = await this.#call('POST', '/documents', {
          file: file.read().toString('base64'),
          filename: file.filename,
          customer_reference: order.reference,
        });
        papers[kind] = upload.id;
      } else if (known) {
        papers[kind] = known;
      }
    }

    const patched = await this.#call('PATCH', `/porting_orders/${remote.id}`, {
      ...this.#details(order),
      ...(Object.keys(papers).length ? { documents: papers } : {}),
      ...(order.requested_date
        ? { activation_settings: { foc_datetime_requested: await this.#cutover(order, remote.id) } }
        : {}),
    });
    for (const [kind, id] of Object.entries(papers)) sent(kind, id);
    remote = patched?.status ? patched : remote;

    // Nothing is actually with the losing carrier until this. An order that
    // came back can have gone again on the correction alone.
    if (editableAtCarrier(remote)) {
      const confirmed = await this.#call('POST', `/porting_orders/${remote.id}/actions/confirm`);
      remote = confirmed?.status ? confirmed : { ...remote, status: { value: 'in-process' } };
    }
    return { provider_order_id: remote.id, ...reportOf(remote), message: 'Submitted to Telnyx and confirmed' };
  }

  async status(order) {
    if (!order.provider_order_id) return { status: order.status };
    const remote = await this.#read(order.provider_order_id);
    if (!remote) {
      if (order.status === 'draft') return { status: 'draft' };
      throw new HttpError(424, 'Telnyx no longer has this order. Check it in the Telnyx portal.');
    }
    const report = reportOf(remote);
    if (!report.status) return { status: order.status };
    return { ...report, message: `Telnyx reports ${statusOf(remote)}` };
  }

  /**
   * A pre-filled LOA for the customer to sign. Generated by Telnyx from the
   * order, so the details on the form are the ones the losing carrier will
   * be matching against -- rather than a template we fill in separately and
   * get subtly wrong.
   */
  async loaTemplate(order) {
    if (!order.provider_order_id) {
      throw new HttpError(409, 'The Letter of Authorization is made from the order at Telnyx, and this one has not been set up there yet. Your provider can do that from the port request.');
    }
    const res = await this.#fetch('GET', `/porting_orders/${order.provider_order_id}/loa_template`);
    if (!res.ok) throw new HttpError(424, `Telnyx returned ${res.status} for the LOA template`);
    return { contentType: res.headers.get('content-type') ?? 'application/pdf', body: Buffer.from(await res.arrayBuffer()) };
  }

  async cancel(order) {
    if (!order.provider_order_id) return { status: 'cancelled' };
    const remote = await this.#read(order.provider_order_id);
    if (!remote) return { status: 'cancelled', message: 'Telnyx no longer holds this order' };
    if (statusOf(remote) === 'draft') {
      // A draft there was filed with nobody, so there is nothing to withdraw.
      await this.#discard(remote.id);
      return { status: 'cancelled', message: 'Cancelled before it was filed' };
    }
    const data = await this.#call('POST', `/porting_orders/${remote.id}/actions/cancel`);
    const status = fromTelnyxStatus(statusOf(data));
    return {
      status: status === 'cancelled' ? 'cancelled' : 'cancel_pending',
      message: 'Cancellation requested with Telnyx',
    };
  }
}

const API_BASE = process.env.TELNYX_API_URL || 'https://api.telnyx.com/v2';

/** Telnyx's status word for one of its orders. */
const statusOf = (remote) => remote?.status?.value ?? remote?.status ?? '';

/** Whether Telnyx still lets an order be changed: before it is filed, or after it came back. */
const editableAtCarrier = (remote) => ['draft', 'exception'].includes(statusOf(remote));

const numbersOf = (remote) => (remote?.phone_numbers ?? []).map((n) => normalizeE164(n.phone_number)).sort();
/** Whether an order of theirs is for exactly these numbers. One answered without its list is taken at its word. */
const sameNumbers = (remote, wanted) => {
  if (!Array.isArray(remote?.phone_numbers)) return true;
  const held = numbersOf(remote);
  return held.length === wanted.length && held.every((n, i) => n === wanted[i]);
};

/** What one of Telnyx's orders says, in our words. The webhook and the poll both read it here. */
export function reportOf(remote) {
  const details = remote?.status?.details;
  return {
    status: fromTelnyxStatus(statusOf(remote)),
    focDate: String(remote?.activation_settings?.foc_datetime_actual ?? '').slice(0, 10) || undefined,
    error: (Array.isArray(details) ? details.map((d) => d.description).filter(Boolean).join('; ') : '') || undefined,
  };
}

/** The date an instant falls on in New York, as YYYY-MM-DD: US porting windows are set in local time. */
const easternDate = (iso) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));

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
