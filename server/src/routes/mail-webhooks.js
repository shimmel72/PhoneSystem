import express, { Router } from 'express';
import { wrap } from '../lib/http.js';
import { platformSetting, setPlatformSetting } from '../lib/platform-settings.js';
import { confirmSubscription, verifySnsMessage } from '../lib/sns-message.js';
import { verifyTelnyxSignature } from '../lib/telnyx-signature.js';
import { countHit, throttle } from '../middleware/throttle.js';
import { markDelivered, recordBounce } from '../services/mail-bounces.js';
import { firstSighting } from '../services/texting.js';

/**
 * Mail that came back after it was sent, as Amazon and Telnyx say it.
 *
 * Open to the internet, so nothing here is believed until its signature has
 * been checked, and a refusal says only that it was refused. What a genuine
 * one can do is small on purpose: write down that an address bounced or
 * complained, or that it took a message. No mail is held back by it, no
 * account is changed, and an address in it is only ever compared.
 *
 * The body is read as bytes, because a signature is over the bytes.
 */
export const router = Router();

router.use(throttle({ name: 'mail-webhook', limit: 600 }), express.raw({ type: '*/*', limit: '128kb' }));

const refuse = (res, who, reason) => {
  // Once a minute for each reason: whoever is knocking does not get to fill the log.
  if (countHit({ name: 'mail-webhook-log', limit: 1 }, `${who}:${reason}`).allowed) console.warn(`[mail] refused a notice that says it is from ${who}: ${reason}`);
  return res.status(401).json({ error: 'Not accepted' });
};

const bodyOf = (req) => {
  try {
    return JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '');
  } catch {
    return null;
  }
};

const stamp = (key) => setPlatformSetting(key, new Date().toISOString().slice(0, 19).replace('T', ' '), 'system');
const list = (v) => (Array.isArray(v) ? v : []);

/**
 * Amazon SES's words for why, on the bounces it calls permanent.
 * https://docs.aws.amazon.com/ses/latest/dg/notification-contents.html
 */
const AMAZON_WHY = {
  Suppressed: 'Amazon did not send it: the address is on its list of addresses that bounce',
  OnAccountSuppressionList: 'Amazon did not send it: the address is on the suppression list of the mail account',
  OnTenantSuppressionList: 'Amazon did not send it: the address is on the suppression list of the mail account',
  UnsubscribedRecipient: 'Amazon did not send it: the person unsubscribed',
  EmailValidationSuppressed: 'Amazon did not send it: the address did not pass its check',
};

export function handleAmazonNotice(notice) {
  // `notificationType` when the identity sends it, `eventType` from a
  // configuration set. The same contents either way.
  switch (notice?.notificationType ?? notice?.eventType) {
    case 'Bounce': {
      // Transient is a full mailbox or an out-of-office reply, and
      // Undetermined is one Amazon could not read.
      if (notice.bounce?.bounceType !== 'Permanent') return 0;
      const why = AMAZON_WHY[notice.bounce.bounceSubType];
      return list(notice.bounce.bouncedRecipients)
        .map((r) => recordBounce({ address: r?.emailAddress, source: 'amazon', detail: why ?? String(r?.diagnosticCode ?? r?.status ?? '').replace(/^smtp;\s*/i, '') }))
        .filter(Boolean).length;
    }
    case 'Complaint': {
      const c = notice.complaint ?? {};
      // Somebody saying it was NOT spam arrives the same way.
      if (c.complaintFeedbackType === 'not-spam') return 0;
      const listed = /SuppressionList$/.test(c.complaintSubType ?? '');
      return list(c.complainedRecipients)
        .map((r) => recordBounce({
          address: r?.emailAddress, kind: 'complaint', source: 'amazon',
          detail: listed ? AMAZON_WHY.OnAccountSuppressionList : 'The person marked an email from here as spam',
        }))
        .filter(Boolean).length;
    }
    case 'Delivery':
      return list(notice.delivery?.recipients).reduce((n, address) => n + markDelivered(address, notice.delivery.timestamp), 0);
    default:
      return 0;
  }
}

router.post(
  '/amazon',
  wrap(async (req, res) => {
    const topic = platformSetting('amazon_mail_topic');
    if (!topic) return refuse(res, 'Amazon', 'no topic is set in Settings');
    const message = bodyOf(req);
    const check = await verifySnsMessage(message, {
      topic,
      // Counted for everybody together. Amazon uses one certificate for months.
      mayFetch: () => countHit({ name: 'sns-certificate', limit: 10 }, 'all').allowed,
    });
    if (!check.ok) {
      if (!check.temporary) return refuse(res, 'Amazon', check.reason);
      console.warn(`[mail] could not check an Amazon notice, and asked for it again: ${check.reason}`);
      return res.status(503).json({ error: 'Try again' });
    }

    if (message.Type === 'SubscriptionConfirmation') {
      try {
        await confirmSubscription({ topic, token: message.Token });
      } catch (err) {
        console.warn(`[mail] could not confirm the Amazon topic, and asked for it again: ${err.message}`);
        return res.status(503).json({ error: 'Try again' });
      }
      stamp('amazon_mail_confirmed_at');
      console.log(`[mail] Amazon will now say here which mail came back (${topic})`);
      return res.json({ ok: true });
    }
    if (message.Type === 'UnsubscribeConfirmation') {
      setPlatformSetting('amazon_mail_confirmed_at', '', 'system');
      console.warn('[mail] Amazon will no longer say which mail came back: the subscription was removed there');
      return res.json({ ok: true });
    }
    // Sent again whenever the answer was slow, and it would verify again too.
    if (!firstSighting('amazon-mail', message.MessageId)) return res.json({ ok: true });
    stamp('amazon_mail_last_at');
    // Amazon sends a line of plain text to a new topic to try it.
    let notice = null;
    try {
      notice = JSON.parse(message.Message);
    } catch {}
    try {
      const n = handleAmazonNotice(notice);
      if (n) console.log(`[mail] Amazon: ${notice.notificationType ?? notice.eventType}, ${n} address(es)`);
    } catch (err) {
      // Genuine, so asking for it again would only fail again.
      console.error(`[mail] an Amazon notice could not be read: ${err.message}`);
    }
    return res.json({ ok: true });
  }),
);

/** Telnyx names one recipient a notice, under whichever of these it was. A bcc arrives hidden, and is left. */
function telnyxRecipient(payload) {
  const one = payload?.to ?? payload?.cc ?? payload?.bcc;
  const address = typeof one === 'string' ? one : one?.email;
  return typeof address === 'string' && address.includes('@') && !address.endsWith('@bcc.invalid') ? address : null;
}

/**
 * Telnyx publishes four different things as email.bounced, and
 * error_evidence.code tells them apart: 30001 is refused for good, 30004 is on
 * its suppression list, 30005 is given up on after retrying. 30002 is a
 * refusal the other server called temporary, and the rest are Telnyx's own
 * trouble. https://developers.telnyx.com/docs/messaging/email/webhooks-events
 */
const TELNYX_PERMANENT = {
  30001: null,
  30004: 'Telnyx did not send it: the address is on its suppression list',
  30005: 'Telnyx gave up after three days of trying',
};

export function handleTelnyxNotice(data) {
  const payload = data?.payload ?? {};
  const address = telnyxRecipient(payload);
  if (!address) return 0;
  switch (data.event_type) {
    case 'email.bounced':
    case 'email.failed': {
      const evidence = payload.error_evidence ?? list(payload.errors)[0] ?? {};
      if (!Object.hasOwn(TELNYX_PERMANENT, evidence.code)) return 0;
      const said = evidence.message ?? evidence.detail ?? '';
      const why = TELNYX_PERMANENT[evidence.code];
      return Number(recordBounce({ address, source: 'telnyx', detail: [why, said].filter(Boolean).join(': ') }));
    }
    case 'email.complained':
      return Number(recordBounce({ address, kind: 'complaint', source: 'telnyx', detail: 'The person marked an email from here as spam' }));
    case 'email.delivered':
      return markDelivered(address, payload.occurred_at ?? data.occurred_at);
    default:
      return 0;
  }
}

router.post(
  '/telnyx',
  wrap(async (req, res) => {
    const check = verifyTelnyxSignature({
      rawBody: req.body, signature: req.get('telnyx-signature-ed25519'), timestamp: req.get('telnyx-timestamp'),
    });
    if (!check.ok) return refuse(res, 'Telnyx', check.reason);
    const data = bodyOf(req)?.data;
    if (!data) return res.status(400).json({ error: 'Not accepted' });
    if (!firstSighting('telnyx-mail', data.id)) return res.json({ ok: true });
    stamp('telnyx_mail_last_at');
    try {
      const n = handleTelnyxNotice(data);
      if (n) console.log(`[mail] Telnyx: ${data.event_type}, ${n} address(es)`);
    } catch (err) {
      console.error(`[mail] a Telnyx notice could not be read: ${err.message}`);
    }
    return res.json({ ok: true });
  }),
);
