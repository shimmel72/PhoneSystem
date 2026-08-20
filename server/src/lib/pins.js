/**
 * Voicemail PINs, and which ones are not worth having.
 *
 * A mailbox is reachable from any phone in the world and app_voicemail has no
 * lockout: a caller can sit there trying PINs at whatever rate the switch will
 * answer, indefinitely, and nothing in Asterisk stops them or says it is
 * happening. So the strength of the PIN is the whole control, and a four-digit
 * space of ten thousand is small enough that the only thing making it work is
 * that most of that space is never tried.
 *
 * What is tried is this list. Refusing it is worth far more than adding
 * digits, because an attacker guessing by hand starts here and stops long
 * before ten thousand.
 */

/** The ones a person picks when they are not really picking. */
const OBVIOUS = new Set([
  '0000', '1111', '2222', '3333', '4444', '5555', '6666', '7777', '8888', '9999',
  '1234', '4321', '2580', '1212', '0852', '1004', '2000', '1122', '1313', '6969',
  '4444', '1379', '0123', '9876', '1230', '1998', '1999', '2001', '2020', '2024',
]);

/**
 * Why this PIN should not be used, or null.
 *
 * `mailbox` is passed so the commonest choice of all can be refused: the
 * extension number itself, which is written on the phone.
 */
export function weakPin(pin, { mailbox = '' } = {}) {
  const digits = String(pin ?? '');
  if (!/^\d{4,10}$/.test(digits)) return 'A voicemail PIN is 4 to 10 digits.';

  if (OBVIOUS.has(digits)) return 'That is one of the first PINs anybody tries. Pick another.';
  if (/^(\d)\1+$/.test(digits)) return 'A PIN of one repeated digit is guessed immediately.';

  // Runs in either direction, of any length: 3456, 87654.
  const step = (by) => digits.split('').every((d, i, all) => i === 0 || Number(d) === Number(all[i - 1]) + by);
  if (step(1) || step(-1)) return 'A run of consecutive digits is guessed immediately.';

  // The number on the front of the phone.
  if (mailbox && digits === String(mailbox)) return 'That is the extension number, which is written on the phone.';

  return null;
}

/** Digits for a new mailbox. Six, not four -- a hundred times the guessing. */
export const PIN_DIGITS = 6;
