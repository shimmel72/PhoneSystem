/**
 * What a sound or a hold-music name stored on a queue, a menu or an account
 * turns into on the switch.
 *
 * Kept apart from the generators so the queue file, the dialplan and the
 * portal's own checks all read a name the same way.
 */

/** A stock Asterisk sound or class name: letters, digits, `_`, `-` and `/`. */
const STOCK = /^[A-Za-z0-9_][A-Za-z0-9_/-]{0,120}$/;

/** The hold-music class to name on the switch for a stored value. */
export function mohClassFor(_tenantId, value) {
  const v = String(value ?? '').trim();
  if (!v || !STOCK.test(v) || v.includes('/')) return 'default';
  return v;
}

/** The sound to play for a stored prompt value, or '' when there is none to play. */
export function promptPathFor(_tenantId, value) {
  const v = String(value ?? '').trim();
  return STOCK.test(v) && !v.includes('..') ? v : '';
}
