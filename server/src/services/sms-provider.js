import { HttpError } from '../lib/http.js';
import { telnyxRequest } from './telnyx.js';
import { db } from '../db/index.js';

/**
 * Sending a text message.
 *
 * Built for voicemail notification and deliberately not shaped only for it: a
 * text is a text, and a platform that grows an SMS feature per caller ends up
 * with three ways to send one and three sets of retry behaviour.
 *
 * What makes this awkward and worth being careful about is the *from* number.
 * An SMS has to leave from a number the carrier will let you send from, and on
 * a multi-tenant platform there are three plausible answers -- the account's
 * own DID, a number the reseller sends everything from, or one the platform
 * owns. Getting it wrong is not an error message: US carriers filter or drop
 * traffic from a number that is not registered for messaging, so the send
 * reports success and nothing arrives.
 *
 * So the number is resolved per account, in that order, and the reason it
 * failed is reported rather than swallowed -- "there is no number to send
 * from" is a configuration answer somebody can act on, and it is invisible
 * everywhere else.
 */

class SimulatedSms {
  get name() {
    return 'simulated';
  }
  get configured() {
    return true;
  }
  get describe() {
    return 'written to the log, nothing is sent';
  }

  async send({ to, from, text, mediaUrls = [] }) {
    const pictures = mediaUrls.length ? ` [${mediaUrls.length} attachment(s)]` : '';
    console.log(`[sms] (simulated) ${from} -> ${to}: ${String(text ?? '').replace(/\n/g, ' / ')}${pictures}`);
    return { id: `sim-${Date.now()}`, detail: 'simulated' };
  }
}

class TelnyxSms {
  get name() {
    return 'telnyx';
  }

  constructor({ apiKey, profileId } = {}) {
    this.apiKey = apiKey;
    this.profileId = profileId;
  }

  get configured() {
    return Boolean(this.apiKey);
  }
  get describe() {
    return this.profileId ? `Telnyx, messaging profile ${this.profileId}` : 'Telnyx';
  }

  async send({ to, from, text, mediaUrls = [] }) {
    const body = { to, text };
    // A picture message. Telnyx fetches each URL itself, so they have to be
    // reachable from the internet (services/texting.js signs them).
    if (mediaUrls.length) body.media_urls = mediaUrls;
    // One of the two, never neither. `from` is a number on the account;
    // `messaging_profile_id` lets Telnyx choose a number from the profile's
    // pool, which is what an account with no number of its own needs.
    if (from) body.from = from;
    else if (this.profileId) body.messaging_profile_id = this.profileId;
    else {
      throw new HttpError(
        422,
        'No number to send the text from, and no TELNYX_MESSAGING_PROFILE_ID to pick one',
      );
    }

    const sent = await telnyxRequest({
      apiKey: this.apiKey,
      method: 'POST',
      path: '/messages',
      body,
      what: 'SMS',
    });
    return { id: sent?.id ?? '', detail: sent?.to?.[0]?.status ?? 'accepted' };
  }
}

const notConfigured = () => ({
  name: 'none',
  configured: false,
  describe: 'not configured',
  async send() {
    throw new HttpError(503, 'No SMS provider is configured on this platform');
  },
});

let driver;

/**
 * Which driver, and what happens when nobody said.
 *
 * Telnyx is the platform's messaging carrier, so an unset `SMS_PROVIDER` on a
 * deployment that already has a Telnyx key means Telnyx -- there is no second
 * carrier to be ambiguous about, and defaulting to `simulated` there produces
 * the worst outcome available: every text written to a log file, nothing sent,
 * and no error anywhere. Somebody waiting for a second-factor code would sit
 * there while the code they needed scrolled past in journalctl.
 *
 * The default is only ever taken when the variable is *absent*. `simulated`
 * and `off` are explicit choices and are honoured as written -- which is what
 * keeps a test rig and a demo from texting anybody.
 */
export function smsProvider() {
  if (driver) return driver;
  const set = String(process.env.SMS_PROVIDER ?? '').trim().toLowerCase();
  const kind = set || (process.env.TELNYX_API_KEY ? 'telnyx' : 'simulated');
  if (kind === 'simulated') return (driver = new SimulatedSms());
  if (kind === 'telnyx') {
    return (driver = new TelnyxSms({
      apiKey: process.env.TELNYX_API_KEY,
      profileId: (process.env.TELNYX_MESSAGING_PROFILE_ID || '').trim(),
    }));
  }
  return (driver = notConfigured());
}

/** Test seam: forget the cached driver so the environment can be changed. */
export function resetSmsProvider() {
  driver = undefined;
}

export const smsAvailable = () => smsProvider().configured;

/**
 * Which number this account's texts go out from.
 *
 * The account's own first, because a customer receiving a text about their
 * phone system should see a number they recognise -- and because on a US
 * long code the sending number is what carriers filter on, so a shared one
 * carrying every account's traffic is the one that gets blocked.
 *
 * `sms_enabled` on a DID is not the same as owning it: a number has to be
 * registered for messaging with the carrier, and one that is not will accept
 * the send and deliver nothing. Only numbers marked for it are used.
 *
 * Null is a real answer and the caller has to handle it -- it means the
 * platform's messaging profile picks a number, or that there is nothing to
 * send from at all.
 */
export function senderFor(tenantId) {
  // An account that uses business texting turns numbers on for texting
  // before the carriers have approved them, and a voicemail notice sent from
  // one of those would be filtered -- so there, only a number cleared to send
  // is used (the same rule as services/texting.js, sendability). That holds
  // after the platform turns texting off again, too: the numbers turned on
  // while it was on are still not cleared, so an account that has ever had
  // texting keeps the stricter rule (texting_used is set when it is turned
  // on and never cleared). Every other account is read exactly as it always
  // was.
  const texting = db
    .prepare('SELECT texting_enabled OR texting_used AS strict FROM tenants WHERE id = ?')
    .get(Number(tenantId));
  const own = db
    .prepare(
      texting?.strict
        ? `SELECT d.e164 FROM dids d
             LEFT JOIN sms_campaigns c ON c.id = d.sms_campaign_id AND c.tenant_id = d.tenant_id
             LEFT JOIN sms_brands b ON b.tenant_id = d.tenant_id
            WHERE d.tenant_id = ? AND d.status = 'active' AND d.sms_enabled = 1
              AND CASE WHEN substr(d.e164, 1, 5) IN ('+1800','+1833','+1844','+1855','+1866','+1877','+1888')
                       THEN d.tollfree_status = 'approved'
                       ELSE c.status = 'approved' AND b.status = 'approved'
                            AND CASE WHEN c.mode = 'telnyx' THEN d.sms_assignment_status = 'assigned'
                                     ELSE d.sms_assignment_status != 'failed' END END
            ORDER BY d.id LIMIT 1`
        : `SELECT e164 FROM dids
            WHERE tenant_id = ? AND status = 'active' AND sms_enabled = 1
            ORDER BY id LIMIT 1`,
    )
    .get(Number(tenantId));
  if (own) return own.e164;

  const platform = (process.env.SMS_FROM_NUMBER || '').trim();
  return platform || null;
}
