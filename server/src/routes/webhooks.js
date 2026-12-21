import { Router } from 'express';
import { db } from '../db/index.js';
import { wrap } from '../lib/http.js';
import { verifyTelnyxSignature } from '../lib/telnyx-signature.js';
import { applyStatus, recordEvent, fromTelnyxStatus, isFinal } from '../services/porting.js';
import { reconcileForCarrierEvent } from '../services/number-sync.js';
import { recordReceipt, fromTelnyxDeliveryStatus } from '../services/sms.js';
import { receiveText, firstSighting } from '../services/texting.js';
import { handleRegistrationEvent } from '../services/tendlc.js';
import { paymentProcessor, ProcessorError } from '../services/payment-processor.js';
import { handleProcessorEvent } from '../services/payments.js';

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

    // A correctly signed delivery can be sent again inside the signature's
    // five minutes, and still verify. For the events where acting twice is
    // wrong -- a text stored twice, a STOP recorded twice -- the carrier's
    // event id is written down and a second sighting is ignored. Answered
    // 200: it was handled the first time.
    if (/^(message\.received|10dlc\.)/.test(event ?? '') && !firstSighting('telnyx', payload?.data?.id)) {
      console.log(`[webhook] ignoring a repeat of Telnyx event ${payload?.data?.id}`);
      return res.json({ ok: true });
    }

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
        case 'message.sent':
        case 'message.finalized':
          handleMessageStatus(record);
          break;
        case 'message.received': {
          // Somebody texting one of an account's numbers. Stored only for a
          // number that is an account's texting number (services/texting.js).
          const got = receiveText(record);
          if (!got.stored) console.log(`[webhook] inbound text not stored: ${got.why}`);
          break;
        }
        default:
          if (/^10dlc\./.test(event ?? '')) {
            handleRegistrationEvent(event, record);
            break;
          }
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
 * The card processor's notices: a payment made on its page, a refund or a
 * dispute raised in its dashboard. With no processor connected -- which is
 * how the portal ships -- this answers 404 and nothing more.
 *
 * Signed by the processor over the bytes as sent, which is why
 * this is mounted before the JSON parser like the carrier's. Nothing in the
 * body is acted on directly: a finished payment page is read back from the
 * processor by its id, and a payment is recorded once by the processor's id
 * for it however many times the notice arrives.
 *
 * A failure to reach the processor while handling a notice answers 503, so
 * it is sent again later -- the one case where a retry is wanted, because
 * the handlers are safe to run twice and the alternative is a payment the
 * portal never hears about. Anything else that goes wrong is logged and
 * answered 200, as for the carrier.
 */
router.post(
  '/payments',
  wrap(async (req, res) => {
    const driver = paymentProcessor();
    if (!driver) return res.status(404).json({ error: 'Card payments are not set up' });

    // Which header carries the signature is the processor's business.
    const check = driver.verifyWebhook({ rawBody: req.body, headers: req.headers });
    if (!check.ok) {
      console.warn(`[webhook] rejected processor delivery: ${check.reason}`);
      return res.status(401).json({ error: 'Invalid signature' });
    }
    try {
      const outcome = await handleProcessorEvent(check.event);
      if (outcome.handled && outcome.applied) console.log(`[payments] recorded a ${outcome.type} notice`);
    } catch (err) {
      if (err instanceof ProcessorError && err.retryable) {
        console.warn('[webhook] processor unreachable while handling a notice; asking for it again');
        return res.status(503).json({ error: 'Try again' });
      }
      console.error(`[webhook] handler failed for a processor notice: ${err.message}`);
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

/**
 * What actually became of a text.
 *
 * This is the only place the truth about a message arrives. `POST /messages`
 * returning 200 means Telnyx accepted it for delivery, which is a different
 * claim from a handset having buzzed -- and the gap between the two is where
 * the expensive silent failure lives: a US long code that is not registered
 * for messaging accepts every send and delivers none of them, indefinitely,
 * with a 200 each time.
 *
 * Telnyx reports each message twice. `message.sent` says it left them;
 * `message.finalized` carries the carrier's verdict, which is the one that
 * matters. Neither is promised in order, so recordReceipt() refuses to walk a
 * delivered message backwards.
 *
 * A receipt naming a message we have no row for is ignored, not inserted --
 * the same rule the port handlers follow. The body says what happened, never
 * who it happened to.
 */
function handleMessageStatus(record) {
  // Telnyx puts the per-recipient outcome on `to[]`, because one message can
  // have several. Ours never do, but reading `record.to[0]` rather than
  // assuming a top-level status is what makes this right either way.
  const recipient = Array.isArray(record?.to) ? record.to[0] : null;
  const raw = recipient?.status ?? record?.status;
  const status = fromTelnyxDeliveryStatus(raw);
  if (!status) {
    // Not an error, and deliberately not a guess. An unrecognised status must
    // not be allowed to mark a delivered message failed.
    console.log(`[webhook] Telnyx message status '${raw}' is not one this maps; leaving the row alone`);
    return;
  }

  const errors = Array.isArray(record?.errors)
    ? record.errors.map((e) => e.detail || e.title).filter(Boolean).join('; ')
    : '';
  const row = recordReceipt({ providerId: record?.id, status, error: errors });
  if (!row) {
    console.warn(`[webhook] delivery receipt for message ${record?.id}, which is not one we sent`);
    return;
  }
  if (status === 'failed') {
    // Worth a line of its own. A failed second-factor code is somebody unable
    // to sign in, and a failed voicemail notification on a number that keeps
    // failing is a number that is not registered for messaging.
    console.warn(
      `[webhook] text to ${row.to_number} (${row.purpose || 'no purpose'}) failed: ${errors || raw}`,
    );
  }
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
    // A completed port reconciles too, but that lives in `applyStatus` rather
    // than here: the portal polls the provider as well, and a completion
    // learned that way has to close the same gap.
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
