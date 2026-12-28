/**
 * What somebody typed into the browser phone, as the switch will take it, and
 * whether it is a call to 911 or to the 933 test.
 *
 * On its own, with nothing imported, so that a test can hold it against the
 * numbers in the file the switch is given: server/test/browser-dial.test.js.
 */

/**
 * Every way the switch answers as 911 or 933: as it is, with + or +1 in front,
 * and 911 with a 9 in front. 1911 is not one of them: that is an extension.
 */
const EMERGENCY = /^(?:(?:\+1?)?(?:911|933)|9911)$/;

/** What a person types, as something the switch's dialplan will take: digits, * and #, or a leading +. */
export function cleanDial(raw: string): string {
  const [, hide, plus, rest] = /^((?:\*67)*)(\+?)(.*)$/.exec(raw.replace(/[^0-9*#+]/g, '')) ?? ['', '', '', ''];
  const number = plus + rest.replaceAll('+', '');
  // *67 hides the caller's number, once however often it is typed, and in front
  // of an emergency number it is ignored: said here as the call it is, so that
  // the page treats it as one.
  return hide && !EMERGENCY.test(number) ? `*67${number}` : number;
}

/** Whether this is a call to 911, or to 933, which tests it. */
export const isEmergency = (typed: string) => EMERGENCY.test(cleanDial(typed));

/** Whether it is the second of those: nobody is to be told they are on a 911 call while they test their address. */
export const isTestCall = (typed: string) => isEmergency(typed) && cleanDial(typed).endsWith('933');

/**
 * Numbers a press on a number in the portal never calls: 911 and its kind in
 * every form anybody writes them, as server/src/lib/service-numbers.js has
 * them, and the short public numbers as they are. A record of a 911 call has
 * 911 on it, and a finger on a list of calls must not make another one. Wider
 * than isEmergency on purpose: extension 1911 is dialled on the keypad.
 */
const NEVER_PRESSED = /^(?:9?(?:011|00)?1?(?:911|933|988|711|112|999)|[2-8]11)$/;

/** A number here: area code and exchange as they are given out, so neither is ever 911. */
const NANP = /^1?[2-9](?!11)\d\d[2-9](?!11)\d{6}$/;
const ABROAD = /^[1-9]\d{7,14}$/;

/**
 * What pressing a number shown in the portal calls, or null where it is not
 * something to call: withheld, a star code, an emergency or other short
 * number. A few digits are taken for an extension. Where the page knows which
 * it is, `is` says so: the five digits that sent a text are nobody's extension,
 * and the account's own number that somebody rang is nobody to ring back.
 */
export function numberToCall(shown: string | null | undefined, is?: 'outside' | 'extension'): string | null {
  const text = String(shown ?? '').trim();
  if (!/^\+?[\d\s().\u2010-\u2015-]+$/.test(text)) return null;
  const digits = text.replace(/\D/g, '');
  if (NEVER_PRESSED.test(digits) || isEmergency(text)) return null;
  if (/^\d{2,6}$/.test(text)) return is === 'outside' ? null : digits;
  if (is === 'extension') return null;
  if (text.startsWith('+')) return (digits.startsWith('1') ? NANP : ABROAD).test(digits) && digits.length > 7 ? `+${digits}` : null;
  if (NANP.test(digits)) return digits;
  return digits.startsWith('011') && ABROAD.test(digits.slice(3)) ? digits : null;
}
