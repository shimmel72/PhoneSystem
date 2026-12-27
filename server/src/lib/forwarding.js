import { db } from '../db/index.js';
import { HttpError } from './http.js';
import { holderOf } from './numbering.js';
import { EMERGENCY_NUMBERS } from './service-numbers.js';
import { internationalAllowed, premiumAllowed, NANP_ALLOWED, PREMIUM_AREA_CODES } from './dial-permissions.js';

/**
 * Where a line may forward to, and the rules a destination is checked by when
 * it is saved.
 *
 * Five per-line settings, all off (empty) by default, and none of them
 * changes anything for a line that does not use them:
 *
 *   forward_busy         every phone on the line is busy
 *   forward_noanswer     the phones rang out (the line's ring time)
 *   forward_unavailable  no phone on the line is registered, or it has none
 *   followme_to          find-me: after the phones ring out, ring this too,
 *                        for followme_seconds, before voicemail
 *   simring_to           ring this at the same time as the line's phones
 *
 * With `forward_confirm` the last two, when they are outside numbers, have to
 * be accepted with a key before the caller is put through.
 *
 * A destination is either a number on the account (another extension, a ring
 * group, a queue, a menu) or an outside number. An outside number is dialled
 * the way any outside call from that line is -- the line's caller ID, the
 * account's outbound ceiling and its international and premium-rate
 * permissions -- through the fwdout-<account> context (see
 * services/forward-dialplan.js), so forwarding is not a way round any of them.
 *
 * Emergency and N11 numbers are refused as destinations: a forwarded caller
 * reaching 911 would present the account's number to a dispatcher about an
 * emergency that is not the account's. And the account's own numbers are
 * refused as outside destinations: the call would leave by the carrier and
 * come straight back in, ringing the same line again.
 */

export const FORWARD_FIELDS = ['forward_busy', 'forward_noanswer', 'forward_unavailable', 'followme_to', 'simring_to'];

/** Whether a line uses any of the conditional forwarding settings. */
export const usesForwarding = (ext) => FORWARD_FIELDS.some((f) => String(ext?.[f] ?? '').trim() !== '');

/** Whether it rings an outside number itself, rather than sending the caller to one. */
export const ringsOutside = (ext) => ['followme_to', 'simring_to'].some((f) => String(ext?.[f] ?? '').trim().startsWith('+'));

const N11 = /^[2-9]11$/;
const FORWARDABLE = new Set(['extensions', 'ring_groups', 'queues', 'ivrs']);

/**
 * A typed destination, checked and normalised: `{ kind, value }` where kind
 * is 'internal' (a number on the account) or 'external' (+E.164), or null for
 * an empty value (the setting is off). Throws HttpError 422 with what to do.
 */
export function checkForwardTarget(tenantId, raw, { label = 'That destination', internalExtensionsOnly = false } = {}) {
  const typed = String(raw ?? '').trim();
  if (!typed) return null;
  if (typed.length > 32) throw new HttpError(422, `${label} is too long. Enter an extension or a phone number.`);
  const digits = typed.replace(/[\s().-]/g, '');
  if (!/^\+?\d+$/.test(digits)) {
    throw new HttpError(422, `${label} has to be an extension or a phone number, digits only (a + in front is fine).`);
  }
  const bare = digits.replace(/^\+/, '');
  if (EMERGENCY_NUMBERS.has(bare) || N11.test(bare) || /^1?911$/.test(bare)) {
    throw new HttpError(422, `${label} cannot be ${bare}. Emergency and three-digit service numbers are dialled directly, never forwarded to.`);
  }

  // A number on the account: an extension, a ring group, a queue or a menu.
  if (!digits.startsWith('+') && digits.length <= 6) {
    const holder = holderOf(tenantId, digits);
    if (!holder) {
      throw new HttpError(422, `${label}: ${digits} is not a number on this account. Enter one of its extensions, or a full phone number with the area code.`);
    }
    if (internalExtensionsOnly && holder.table !== 'extensions') {
      throw new HttpError(422, `${label} has to be a person's extension or an outside number here, because its phones ring alongside this line's.`);
    }
    // Somewhere that answers a caller: a line, a group, a queue or a menu.
    // Not a paging group, which would broadcast the caller over speakers,
    // nor a receptionist (it has its own number for that).
    if (!FORWARDABLE.has(holder.table)) {
      throw new HttpError(422, `${label}: ${digits} is ${holder.description}, which a forwarded caller cannot be sent to. Use an extension, a ring group, a queue or a menu.`);
    }
    if (holder.table === 'extensions') {
      const line = db
        .prepare('SELECT e.status, u.status AS holder_status FROM extensions e LEFT JOIN users u ON u.id = e.user_id WHERE e.id = ?')
        .get(holder.id);
      if (line?.status !== 'active' || (line.holder_status && line.holder_status !== 'active')) {
        throw new HttpError(422, `${label}: extension ${digits} is out of service, so a forwarded caller would reach nobody.`);
      }
    }
    return { kind: 'internal', value: digits };
  }

  // An outside number, as +E.164.
  let e164;
  if (digits.startsWith('+')) e164 = digits;
  else if (bare.startsWith('011')) e164 = `+${bare.slice(3)}`;
  else if (bare.length === 11 && bare.startsWith('1')) e164 = `+${bare}`;
  else if (bare.length === 10) e164 = `+1${bare}`;
  else throw new HttpError(422, `${label}: ${typed} is not a full phone number. Enter all ten digits, with the area code.`);
  if (!/^\+[1-9]\d{6,14}$/.test(e164)) throw new HttpError(422, `${label}: ${typed} is not a phone number.`);

  const refusal = externalRefusal(db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId), e164);
  if (refusal) throw new HttpError(422, `${label}: ${refusal}`);
  const own = db.prepare("SELECT 1 FROM dids WHERE tenant_id = ? AND e164 = ? AND status != 'released'").get(tenantId, e164);
  if (own) {
    throw new HttpError(422, `${label}: ${e164} is one of this account's own numbers. Forward to the extension it rings instead, or the call goes out and straight back in.`);
  }
  return { kind: 'external', value: e164 };
}

/**
 * Why an account may not dial this outside number now, or ''. Asked when a
 * destination is saved and again whenever the configuration is written: a
 * permission switched off later must not leave a forward that the outbound
 * path refuses with a recording -- which, behind a forwarded leg, answers the
 * caller with it.
 */
export function externalRefusal(tenant, e164) {
  if (!/^\+[1-9]\d{6,14}$/.test(String(e164 ?? ''))) return `${e164} is not a phone number.`;
  if (e164.startsWith('+1') && PREMIUM_AREA_CODES.includes(e164.slice(2, 5)) && !premiumAllowed(tenant)) {
    return 'premium-rate numbers are not enabled on this account.';
  }
  const domestic = e164.startsWith('+1') && NANP_ALLOWED.includes(e164.slice(2, 5));
  if (!domestic && !internationalAllowed(tenant) && !(e164.startsWith('+1') && PREMIUM_AREA_CODES.includes(e164.slice(2, 5)))) {
    return `calls to ${e164} are international on this platform, and international calling is not enabled on this account.`;
  }
  return '';
}

/**
 * Whether a saved internal destination still answers: the number is still
 * on the account, as something a caller can be sent to, and a line is in
 * service. Asked when the configuration is written, so a line deleted since
 * leaves a forward that is skipped rather than one that drops the caller.
 */
export function internalStillThere(tenantId, number) {
  const holder = holderOf(tenantId, number);
  if (!holder || !FORWARDABLE.has(holder.table)) return null;
  if (holder.table === 'extensions') {
    const line = db
      .prepare('SELECT e.status, e.dnd, u.status AS holder_status FROM extensions e LEFT JOIN users u ON u.id = e.user_id WHERE e.id = ?')
      .get(holder.id);
    if (line?.status !== 'active' || (line.holder_status && line.holder_status !== 'active')) return null;
    return { ...holder, dnd: Boolean(line.dnd) };
  }
  return holder;
}

/** How a stored destination reads in a sentence. */
export const describeTarget = (value) => (String(value ?? '').startsWith('+') ? value : value ? `extension ${value}` : 'nowhere');
