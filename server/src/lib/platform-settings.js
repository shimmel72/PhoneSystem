import { db } from '../db/index.js';

/**
 * Switches the platform operator sets from the portal.
 *
 * One row per key in `platform_settings`. A key with no row has its default,
 * and every default here is the behaviour the platform had before the
 * setting existed, so an upgrade changes nothing until somebody turns
 * something on.
 *
 * Reads never throw: a setting is consulted while configuration is being
 * generated and during sign-in, and a table missing on a database the
 * migration has not reached yet must read as "default", not as a failure.
 */

export const PLATFORM_DEFAULTS = Object.freeze({
  // '1' while accounts created at or after kyc_hold_international_since
  // cannot dial internationally until their know-your-customer record is
  // verified. The time is the first time it was turned on and is kept when
  // it is turned off, so switching it off and on again does not release an
  // account it was holding. Accounts older than that are never held.
  kyc_hold_international: '',
  kyc_hold_international_since: '',
  // '1' while seats added or removed part way through a month are charged or
  // credited by the day, for changes made at or after billing_proration_since
  // (UTC). Turning it on again starts from that moment. BILLING_PRORATION in
  // the settings file decides instead whenever it is there.
  billing_proration: '',
  billing_proration_since: '',
  // '0' while last month's calls are not compared with the carrier's records
  // by themselves on the 3rd (services/carrier-comparison.js). It only reads.
  carrier_comparison: '1',
  // '0' while nobody is emailed about an account whose calls look unusual
  // (services/unusual-calls.js). The page lists them either way.
  unusual_calls_email: '1',
  // The last day (UTC) that was looked at.
  unusual_calls_through: '',
  // The Amazon SNS topic that says which mail came back, and when Amazon was
  // told this portal wants it (routes/mail-webhooks.js). With no topic,
  // everything sent to that address is refused.
  amazon_mail_topic: '',
  amazon_mail_confirmed_at: '',
  amazon_mail_last_at: '',
  telnyx_mail_last_at: '',
  // Where a copy of the activity log is sent, the key for it (one encrypt()
  // value), the last entry that was taken, and how it is going
  // (services/log-shipping.js). Empty is off.
  log_shipping: '',
  log_shipping_secret: '',
  log_shipping_position: '',
  log_shipping_status: '',
  // The platform's daily calling limits (services/toll-guard.js for
  // international and premium, services/spend-guard.js for every outside
  // call). Blank follows the built-in figure, and blocking is off. The same
  // thing set in server/.env comes before any of these.
  toll_limit_dollars: '',
  toll_limit_minutes: '',
  toll_auto_block: '',
  spend_limit_dollars: '',
  spend_limit_minutes: '',
  spend_auto_block: '',
  // The moment from which calls are priced by the number that was rung
  // (services/rating.js). Nobody sets it: the server writes it at the first
  // start that has the rule, and nothing moves it after that.
  calls_priced_as_rung_from: '',
  // The platform's own test calls (services/test-calls.js). The one that stays
  // on the switch is on until this says 'off'; the other two are off until a
  // number, or the address of another machine, is given.
  probe_inside: '',
  probe_outside_did: '',
  probe_outside_per_day: '',
  probe_outside_asked: '',
  probe_remote_from: '',
  probe_remote_word: '',
  // Which accounts may connect a staff directory (routes/scim.js): 'all', the
  // ones the operator ticked on their page ('chosen', tenants.directory_allowed),
  // or none ('off'). Switching it off stops the tokens and switches nobody off.
  directory_access: 'all',
  // What a staff directory costs an account each month, in cents, from the
  // moment its administrator agrees to it; '' is nothing.
  directory_monthly_cents: '',
});

export function platformSetting(key) {
  try {
    const row = db.prepare('SELECT value FROM platform_settings WHERE key = ?').get(key);
    return row ? row.value : (PLATFORM_DEFAULTS[key] ?? '');
  } catch {
    return PLATFORM_DEFAULTS[key] ?? '';
  }
}

export function setPlatformSetting(key, value, by = '') {
  db.prepare(
    `INSERT INTO platform_settings (key, value, updated_at, updated_by)
     VALUES (?, ?, datetime('now'), ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at,
                                    updated_by = excluded.updated_by`,
  ).run(key, String(value ?? ''), String(by ?? ''));
}

/** Whether this account may use a staff directory at all, by the operator's setting. */
export function directoryOpenFor(tenant) {
  const access = platformSetting('directory_access');
  if (access === 'off') return false;
  if (access === 'chosen') return Boolean(tenant?.directory_allowed);
  return true;
}
