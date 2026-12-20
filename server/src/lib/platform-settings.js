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
  // When set (an ISO time), accounts created at or after it cannot dial
  // internationally until their know-your-customer record is verified.
  // Accounts that existed before it was turned on are never held.
  kyc_hold_international_since: '',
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
