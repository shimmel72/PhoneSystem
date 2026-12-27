/**
 * The short numbers that belong to the public rather than to an account.
 *
 * An account's numbering space was treated as entirely its own: anything of
 * two to six digits could be an extension, a ring group, a queue or a menu.
 * Some of those numbers are not the account's to give out. 911 was always
 * handled; 988 (the Suicide & Crisis Lifeline, which every interconnected
 * VoIP provider has had to connect since July 2022) and 711 (the relay
 * service a deaf or hard-of-hearing caller reaches the telephone network
 * through) were not -- a person who dialled either got nothing, because the
 * dialplan had no entry for them and the call was never offered to the
 * carrier. Worse, an account could number a desk 988, and then that rang.
 *
 * One table, read by three things that have to agree: the dialplan generator
 * (what each number does), the numbering check (nothing new may take one) and
 * the doctor (what already has). It has no database in it on purpose, so all
 * three can import it without opening one.
 *
 * `handling` is what the generated dialplan does with the number:
 *
 *   first    answered before anything of the account's, on every account,
 *            whatever its permissions, ceiling or billing state. Something
 *            the account numbered the same stops being diallable.
 *   through  sent to the carrier as dialled, under the account's ordinary
 *            outbound rules -- free community and utility services.
 *   refused  answered with the not-in-service recording. 411 is paid
 *            directory assistance and 611 is a telephone company's own repair
 *            line; neither is offered, and silence would read as a fault.
 *
 * For `through` and `refused`, something the account already had on the
 * number keeps it. Nobody's safety depends on 311, and an extension that has
 * been 311 for years should not stop ringing because of an update.
 */
export const SERVICE_NUMBERS = Object.freeze([
  { number: '911', name: '911 emergency calling', handling: 'first' },
  { number: '933', name: "the carrier's 911 address read-back test", handling: 'first' },
  { number: '9911', name: '911 dialled with a 9 in front, which is answered as 911', handling: 'first' },
  { number: '988', name: 'the 988 Suicide & Crisis Lifeline', handling: 'first' },
  { number: '711', name: 'the 711 Telecommunications Relay Service', handling: 'first' },
  { number: '211', name: '211 community services', handling: 'through' },
  { number: '311', name: '311 local government services', handling: 'through' },
  { number: '511', name: '511 traffic and travel information', handling: 'through' },
  { number: '811', name: '811 call-before-you-dig', handling: 'through' },
  { number: '411', name: '411 directory assistance', handling: 'refused' },
  { number: '611', name: "611, a telephone company's own repair line", handling: 'refused' },
]);

const BY_NUMBER = new Map(SERVICE_NUMBERS.map((s) => [s.number, s]));

/** The service a number belongs to, or null when it is an ordinary one. */
export const serviceNumber = (number) => BY_NUMBER.get(String(number ?? '').trim()) ?? null;

/** Why a service number cannot be given out, as the sentence somebody reads on the form. */
export const serviceNumberRefusal = (number) => {
  const service = serviceNumber(number);
  if (!service) return null;
  return (
    `${service.number} cannot be used here: it is ${service.name}, and a number people dial ` +
    'for a public service cannot also ring something on the account. Pick another number.'
  );
};

/**
 * The numbers nobody may have placed for them, and that nothing may be
 * forwarded to: whoever is calling has to be the person at the phone. 112 and
 * 999 are here because phones and people from abroad treat them as 911.
 */
export const EMERGENCY_NUMBERS = Object.freeze(new Set(['911', '933', '988', '711', '112', '999']));

const EMERGENCY_FORM = new RegExp(`^9?(?:011|00)?1?(${[...EMERGENCY_NUMBERS].join('|')})$`);

/**
 * The emergency number somebody typed, however it is written -- 911, 9911,
 * 1911, +1911, 9-1-1#, 011911, *67911 -- or null.
 *
 * Wider than what the switch answers as one, on purpose: this is asked by
 * something that is about to place a call for a person, where refusing one
 * call too many costs them pressing the keys on their own phone. It is not
 * asked by the dialplan, which has to go on ringing extension 1911.
 */
export const emergencyNumberIn = (typed) => EMERGENCY_FORM.exec(withoutHideCode(typed).replace(/\D/g, ''))?.[1] ?? null;

/** What was typed after *67, which hides the caller's number and changes nothing about which number is called. */
export const withoutHideCode = (typed) => String(typed ?? '').replace(/^\s*\*[^\d*#+]*6[^\d*#+]*7/, '');
