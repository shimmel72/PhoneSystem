import { findMedia, mediaPath, mediaPresent, mohClassName, UNWRITABLE_CLASS } from './media.js';

/**
 * What a sound or a hold-music name stored on a queue, a menu, a park group
 * or an account turns into on the switch.
 *
 * Two shapes of stored value:
 *
 *   prompt:<name> / moh:<name>   a file this account uploaded. Resolved only
 *                                against this account's own rows and folder,
 *                                and only while the file is really there; a
 *                                name that no longer resolves gives nothing
 *                                (or the default class), so a call plays on
 *                                without it rather than failing.
 *   anything else                a sound or class that ships with the switch,
 *                                passed through as it always was.
 *
 * Kept apart from the generators so the queue file, the dialplan and the
 * portal's own checks all read a name the same way.
 */

/** A stock Asterisk sound or class name: letters, digits, `_`, `-` and `/`. */
const STOCK = /^[A-Za-z0-9_][A-Za-z0-9_/-]{0,120}$/;

/** The hold-music class to name on the switch for a stored value. */
export function mohClassFor(tenantId, value) {
  const v = String(value ?? '').trim();
  if (v.startsWith('moh:')) {
    const row = findMedia(tenantId, 'moh', v.slice(4));
    return row && mediaPresent(row) ? mohClassName(tenantId, row.name) : 'default';
  }
  // t<account>-<name> is an uploaded class's name on the switch: reached only
  // through a moh: reference of the same account, never typed in.
  if (!v || !STOCK.test(v) || v.includes('/') || /^t\d+-/.test(v)) return 'default';
  // A name that fits the pattern above and still stops the file being
  // written: see UNWRITABLE_CLASS.
  if (UNWRITABLE_CLASS.test(v)) return 'default';
  return v;
}

/** The sound to play for a stored prompt value, or '' when there is none to play. */
export function promptPathFor(tenantId, value) {
  const v = String(value ?? '').trim();
  if (v.startsWith('prompt:')) {
    const row = findMedia(tenantId, 'prompt', v.slice(7));
    // Without the extension: Playback picks the format itself.
    return row && mediaPresent(row) ? mediaPath(tenantId, 'prompt', row.name).replace(/\.wav$/, '') : '';
  }
  return STOCK.test(v) && !v.includes('..') ? v : '';
}
