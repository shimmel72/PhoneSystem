import { db } from '../db/index.js';

/**
 * Deciding whether an inbound call is spam.
 *
 * Three signals, and only one of them is evidence rather than opinion.
 *
 * *STIR/SHAKEN.* Every US carrier now signs the calls it originates, and the
 * terminating carrier verifies the signature. The result arrives on the INVITE
 * and it says one of three things: the caller ID was verified (attestation A),
 * the originating carrier knows the customer but not that they own this number
 * (B), or the call merely entered their network somewhere and nobody is
 * vouching for the number at all (C). A *failed* verification is different in
 * kind from all three -- somebody signed the call and the signature did not
 * check out. That is the strongest sign here of a false number, and it is not
 * proof: a phone company whose certificate has lapsed gives it to every call
 * its genuine customers make.
 *
 * *A known-bad list.* The platform's, and the account's own on top of it.
 * Opinion, but useful opinion, and the account can always overrule it.
 *
 * *The carrier's own verdict*, where one is sent. Some send a header, most do
 * not, so this is read and never depended on.
 *
 * What is deliberately *not* here is any behavioural scoring -- call
 * frequency, time of day, how many extensions a number has tried. Those catch
 * real spam and they also catch a supplier's dispatcher ringing round on a
 * busy morning, and a filter that a business cannot predict is one they switch
 * off after it eats a customer. The three above are all explainable to the
 * person whose call was refused.
 */

export const SPAM_LEVELS = ['fraud', 'spam', 'possible'];
export const SPAM_ACTIONS = ['ring', 'voicemail', 'reject'];

/**
 * The headers a verification result can arrive in.
 *
 * `verstat` on the P-Asserted-Identity is what the standard says, and no two
 * carriers agree on where else to put it -- so the dialplan reads several and
 * uses whichever answers. Configurable because a carrier not on this list is
 * a config change rather than a code change.
 */
export const verstatHeaders = () => {
  const extra = String(process.env.SPAM_VERSTAT_HEADERS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([...extra, 'X-Verstat', 'X-Telnyx-Verstat', 'Verstat'])];
};

/** Where a carrier's own spam verdict arrives, if it sends one at all. */
export const spamHeaders = () => {
  const extra = String(process.env.SPAM_CARRIER_HEADERS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([...extra, 'X-Spam', 'X-Spam-Flag', 'X-Telnyx-Spam'])];
};

/**
 * The account's settings, with the defaults filled in for one that has none.
 *
 * verification_acts is 0 on an account whose settings were last saved before
 * the switch could read a verification result at all: it only labels there,
 * whatever the actions say. See renderSpam().
 */
export function spamSettingsFor(tenantId) {
  return (
    db.prepare('SELECT * FROM spam_settings WHERE tenant_id = ?').get(tenantId) ?? {
      tenant_id: tenantId,
      enabled: 0,
      // Not 'reject': a genuine caller whose phone company has a certificate
      // fault fails verification too. Refusing them is a choice to be made.
      fraud_action: 'ring',
      fraud_action_id: null,
      // Not 'voicemail', though that is what most accounts end up choosing.
      // A default that needs a second decision cannot be a default: enabling
      // the filter would be refused until somebody picked a mailbox for a
      // level they had not yet looked at.
      spam_action: 'ring',
      spam_action_id: null,
      possible_action: 'ring',
      possible_action_id: null,
      fraud_label: 'FRAUD',
      spam_label: 'SPAM',
      possible_label: 'MAYBE SPAM',
      verification_acts: 0,
    }
  );
}

/**
 * A caller's name without the label the filter put in front of it for the
 * phones (renderSpam). The switch writes the name down with the label on it,
 * and what goes to somebody else is to be the name that was sent.
 */
export function withoutLabel(tenantId, name) {
  const s = spamSettingsFor(tenantId);
  if (!s.enabled) return name;
  const apart = '[^\\p{L}\\p{N}]';
  for (const level of SPAM_LEVELS) {
    const words = (s[`${level}_label`] || level.toUpperCase()).match(/[\p{L}\p{N}]+/gu);
    const put = words && new RegExp(`^${apart}*${words.join(`${apart}+`)}(?:${apart}+|$)`, 'u').exec(name);
    if (put) return name.slice(put[0].length);
  }
  return name;
}

/**
 * Which numbers this account treats as bad, and at what level.
 *
 * The account's own row beats the platform's, in both directions: a number the
 * platform lists can be marked clean here, and a number nobody else minds can
 * be marked spam. Resolved once, at render time, so the dialplan carries one
 * answer per number rather than two rows to reconcile per call.
 */
export function spamListFor(tenantId) {
  const rows = db
    .prepare(
      `SELECT e164, level, tenant_id FROM spam_numbers
        WHERE tenant_id IS NULL OR tenant_id = ?
        ORDER BY tenant_id IS NULL DESC, e164`,
    )
    .all(tenantId);

  // Platform rows first, then the account's over the top of them.
  const byNumber = new Map();
  for (const r of rows) byNumber.set(r.e164, r.level);

  return [...byNumber.entries()]
    .filter(([, level]) => level === 'spam' || level === 'fraud')
    .map(([e164, level]) => ({ e164, level }));
}
