import { Router } from 'express';
import { db } from '../db/index.js';
import { wrap } from '../lib/http.js';
import { verifyTelnyxSignature } from '../lib/telnyx-signature.js';
import { applyStatus, recordEvent, fromTelnyxStatus, isFinal } from '../services/porting.js';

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
