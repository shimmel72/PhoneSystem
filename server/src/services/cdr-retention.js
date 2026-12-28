import { db } from '../db/index.js';
import { retentionYears } from './account-closure.js';
import { audit } from '../lib/audit.js';

/**
 * How long call records are kept.
 *
 * By default, for as long as the account's records are kept: nothing removes
 * a call record by age, and an account's records go only when a cancelled
 * account is purged after its retention period (services/account-closure.js,
 * ACCOUNT_RECORD_RETENTION_YEARS, seven years unless changed). Call records
 * are what a billing dispute, a tax question or a traceback request is
 * answered from, so keeping them is the safe default.
 *
 * CDR_RETENTION_YEARS sets an age after which a call record is deleted
 * whatever account it is on. It is never allowed below the account record
 * retention: a record younger than that is still inside the period the
 * account's records must be kept, and a shorter setting is raised to it
 * rather than obeyed. Anything that is not a whole number of years is read as
 * unset -- a typo must not start deleting call history.
 */
export function cdrRetentionYears(env = process.env) {
  const raw = String(env.CDR_RETENTION_YEARS ?? '').trim();
  if (!raw) return null;
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.max(n, retentionYears(env));
}

/** The calldate before which records are deleted, or null when nothing is. */
export function cdrCutoff(env = process.env, now = new Date()) {
  const years = cdrRetentionYears(env);
  if (!years) return null;
  const d = new Date(now);
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

let lastRunDay = '';

/**
 * Deletes call records older than the retention, a thousand at a time so the
 * database is never held for long. Once a day at most; never throws.
 */
export function pruneCallRecords({ env = process.env, now = new Date(), force = false } = {}) {
  const cutoff = cdrCutoff(env, now);
  if (!cutoff) return { removed: 0, cutoff: null };
  const today = now.toISOString().slice(0, 10);
  if (!force && lastRunDay === today) return { removed: 0, cutoff, skipped: true };
  lastRunDay = today;
  let removed = 0;
  try {
    const batch = db.prepare(
      'DELETE FROM cdrs WHERE id IN (SELECT id FROM cdrs WHERE calldate < ? ORDER BY id LIMIT 1000)',
    );
    for (;;) {
      const n = batch.run(cutoff).changes;
      removed += n;
      if (n < 1000) break;
    }
    // The same calls, where a comparison with the carrier listed them.
    db.prepare('DELETE FROM carrier_comparison_calls WHERE call_at < ?').run(cutoff);
    if (removed) {
      // In the activity log, like any other deletion, as the platform's own act.
      audit({ user: { email: 'system', role: 'system' } }, {
        action: 'cdrs.pruned',
        entity: 'cdr',
        detail: { removed, older_than: cutoff, years: cdrRetentionYears(env) },
      });
    }
    return { removed, cutoff };
  } catch (err) {
    return { removed, cutoff, error: err.message };
  }
}
