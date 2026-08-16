import { Router } from 'express';
import { db } from '../db/index.js';
import { wrap } from '../lib/http.js';
import { verifyTelnyxSignature } from '../lib/telnyx-signature.js';
import { applyStatus, recordEvent, fromTelnyxStatus, isFinal } from '../services/porting.js';
import { reconcileForCarrierEvent } from '../services/number-sync.js';

export const router = Router();

/**
 * Carrier webhooks.
 *
 * Unauthenticated by definition, so the Ed25519 signature is the only thing
 * between a stranger and "your port completed". Every handler below runs
 * *after* that check and never before.
 *
 * Two rules that matter more here than anywhere else in this codebase:
 *
 *   Always answer 200 once the signature is good. A carrier that gets a 500
 *   retries, and a handler that throws on an event it does not understand
 *   turns one unknown event type into a retry storm.
 *
 *   Never trust the body to say who it is about. The provider order id is
 *   looked up in our own table; an event naming an order we do not have is
 *   recorded and ignored, not created.
 */

router.post(
  '/telnyx',
  wrap(async (req, res) => {
    const check = verifyTelnyxSignature({
      // express.raw put the untouched bytes here. Re-serialising the parsed
      // JSON would change them and fail every signature.
      rawBody: req.body,
      signature: req.get('telnyx-signature-ed25519'),
      timestamp: req.get('telnyx-timestamp'),
    });

    if (!check.ok) {
      // Deliberately terse: an attacker probing this endpoint learns nothing
      // about why their signature was wrong. The reason goes to our log.
      console.warn(`[webhook] rejected Telnyx delivery: ${check.reason}`);
      return res.status(401).json({ error: 'Invalid signature' });
    }

    let payload;
    try {
      payload = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : req.body);
    } catch {
      return res.status(400).json({ error: 'Malformed body' });
    }

    const event = payload?.data?.event_type ?? payload?.event_type;
    const record = payload?.data?.payload ?? {};

    try {
      switch (event) {
        case 'porting_order.status_changed':
          handlePortStatus(record);
          break;
        case 'porting_order.deleted':
          handlePortDeleted(record);
          break;
        case 'portout.status_changed':
        case 'portout.new_request':
          handlePortOut(record);
          break;
        default:
          if (NUMBER_EVENT.test(event ?? '')) {
            handleNumberEvent(event, record);
            break;
          }
          // Not an error. Carriers add event types, and a 500 here would have
          // them retrying something we will never understand.
          console.log(`[webhook] ignoring Telnyx event ${event}`);
      }
    } catch (err) {
      // The signature was valid, so this delivery is genuine and should not
      // be retried at us -- log it and move on rather than 500.
      console.error(`[webhook] handler failed for ${event}: ${err.message}`);
    }

    res.json({ ok: true });
  }),
);

/**
 * Anything the carrier says about numbers or number orders.
 *
 * Matched as a family rather than listed exactly, and the asymmetry is the
 * reason: an allowlist of event names goes stale the day Telnyx adds one, and
 * the two mistakes cost very different amounts. Reconciling on an event we did
 * not need is one listing call against the carrier. Missing one leaves the
 * Phone numbers page wrong until the sweep comes round, which is the failure
 * this endpoint exists to remove.
 */
const NUMBER_EVENT = /^(phone_number|number_order)/;

/**
 * A number changed at the carrier, so ask the carrier what it now owns.
 *
 * Nothing in the body is believed. The payload says something moved; the
 * numbers that get imported are the ones `listOwned()` reports, so a delivery
 * naming a number that is not ours imports nothing. A signature proves the
 * sender is Telnyx, not that every field is one we should write down.
 *
 * Deliberately not awaited. The reconcile pages the carrier's inventory, which
 * on a large account is several seconds, and Telnyx times a delivery out and
 * retries it -- so awaiting would turn one slow carrier response into repeated
 * deliveries, each starting another reconcile. The 200 says "signature good,
 * received", which is all the carrier is waiting to hear. If the reconcile
 * then fails, the five-minute sweep is what notices.
 */
function handleNumberEvent(event, record) {
  // Which account this concerns is looked up in our own DIDs, never taken
  // from the body -- the same rule the port-out handler follows. A number we
  // have never seen has no reseller yet, which is exactly the case a purchase
  // made in the carrier's console produces, so it reconciles everybody.
  const numbers = numbersIn(record);
  const owner = numbers.length
    ? db
        .prepare(
          `SELECT reseller_id FROM dids
            WHERE e164 IN (${numbers.map(() => '?').join(',')}) AND reseller_id IS NOT NULL
            LIMIT 1`,
        )
        .get(...numbers)
    : null;

  console.log(
    `[webhook] ${event}: reconciling ${owner ? `reseller ${owner.reseller_id}` : 'every reseller'} with the carrier`,
  );

  reconcileForCarrierEvent({ resellerId: owner?.reseller_id ?? null }).catch((err) => {
    // Swallowed on purpose: the delivery was genuine and answering 500 would
    // have Telnyx retry a reconcile that failed for reasons retrying will not
    // fix. The sweep picks it up.
    console.error(`[webhook] reconcile after ${event} failed: ${err.message}`);
  });
}

/** Whatever the event calls its numbers, in the +E.164 form the DIDs table uses. */
function numbersIn(record) {
  const raw = [
    record?.phone_number,
    ...(Array.isArray(record?.phone_numbers) ? record.phone_numbers : []),
  ];
  return raw
    .map((n) => (typeof n === 'string' ? n : n?.phone_number))
    .filter(Boolean)
    .map((n) => (String(n).startsWith('+') ? String(n) : `+${n}`));
}

/** A port-in moved. Advances our order, or records that we could not. */
function handlePortStatus(record) {
  const providerId = record?.id;
  if (!providerId) return;

  const order = db.prepare('SELECT * FROM port_orders WHERE provider_order_id = ?').get(providerId);
  if (!order) {
    console.warn(`[webhook] Telnyx port ${providerId} is not an order we hold`);
    return;
  }

  const status = fromTelnyxStatus(record?.status?.value ?? record?.status);
  if (!status) {
    recordEvent(order.id, order.status, `Carrier reported an unmapped status: ${record?.status?.value}`, 'webhook');
    return;
  }
  if (status === order.status || isFinal(order.status)) return;

  const focDate = (record?.activation_settings?.foc_datetime_actual ?? '').slice(0, 10) || undefined;
  const error = Array.isArray(record?.status?.details)
    ? record.status.details.map((d) => d.description).filter(Boolean).join('; ')
    : undefined;

  try {
    applyStatus(order, status, {
      source: 'webhook',
      message: `Telnyx reports ${record?.status?.value ?? status}`,
      focDate,
      error,
    });

    // A completed port is numbers arriving at the carrier, so it is a number
    // event as much as a porting one.
    //
    // Not the main path for them: `applyStatus` has already turned every
    // number on the order into a DID, with the customer and label the order
    // carries -- which is strictly better than anything a reconcile could
    // work out, so those numbers are already known here and the reconcile
    // leaves them alone.
    //
    // What this catches is the two lists disagreeing. A partial port, or a
    // carrier that moved a number the order never listed, ends with the
    // carrier owning something we have no row for. That number is live on the
    // trunk and invisible in the portal, and inbound calls on it land nowhere
    // anybody can explain. Reconciling here is what closes that gap in
    // seconds rather than at the next sweep.
    if (status === 'completed') {
      reconcileForCarrierEvent({ resellerId: order.reseller_id }).catch((err) => {
        console.error(`[webhook] reconcile after port ${providerId} completed failed: ${err.message}`);
      });
    }
  } catch (err) {
    // An illegal transition means the carrier and we disagree about where
    // this order is. That is worth recording loudly rather than forcing.
    recordEvent(
      order.id,
      order.status,
      `Carrier reported ${status}, which does not follow ${order.status}: ${err.message}`,
      'webhook',
    );
  }
}

function handlePortDeleted(record) {
  const order = db.prepare('SELECT * FROM port_orders WHERE provider_order_id = ?').get(record?.id);
  if (!order || isFinal(order.status)) return;
  try {
    applyStatus(order, 'cancelled', { source: 'webhook', message: 'Carrier deleted the order' });
  } catch {
    recordEvent(order.id, order.status, 'Carrier deleted the order', 'webhook');
  }
}

/**
 * Somebody is taking numbers away from us.
 *
 * We do not approve these -- the winning carrier and Telnyx do, and the FCC
 * expects a losing carrier not to obstruct a port. What we must do is know:
 * so the account can be told, and so billing stops on the right day rather
 * than the day somebody notices.
 */
function handlePortOut(record) {
  const providerId = record?.id;
  if (!providerId) return;

  const numbers = (record?.phone_numbers ?? []).map((n) =>
    typeof n === 'string' ? n : n.phone_number,
  );
  // Which of our accounts owns these numbers? The webhook does not say, and
  // it is not the webhook's business to -- we look it up in our own DIDs.
  const owner = numbers.length
    ? db
        .prepare(
          `SELECT tenant_id, reseller_id FROM dids
            WHERE e164 IN (${numbers.map(() => '?').join(',')}) AND tenant_id IS NOT NULL
            LIMIT 1`,
        )
        .get(...numbers.map((n) => (String(n).startsWith('+') ? n : `+${n}`)))
    : null;

  db.prepare(
    `INSERT INTO port_out_requests (reseller_id, tenant_id, provider_order_id, carrier_name,
                                    status, foc_date, numbers, subscriber, updated_at)
     VALUES (?,?,?,?,?,?,?,?, datetime('now'))
     ON CONFLICT(provider_order_id) DO UPDATE SET
       status = excluded.status,
       foc_date = excluded.foc_date,
       carrier_name = excluded.carrier_name,
       updated_at = datetime('now')`,
  ).run(
    owner?.reseller_id ?? null,
    owner?.tenant_id ?? null,
    providerId,
    record?.carrier_name ?? '',
    record?.status ?? 'pending',
    (record?.requested_foc_date ?? '').slice(0, 10) || null,
    JSON.stringify(numbers),
    record?.subscriber?.name ?? '',
  );

  console.log(
    `[webhook] port-out ${providerId}: ${numbers.length} number(s) leaving for ${record?.carrier_name ?? 'another carrier'}`,
  );
}
