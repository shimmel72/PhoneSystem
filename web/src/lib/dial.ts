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
