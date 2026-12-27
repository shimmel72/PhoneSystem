/** A phone, as an answer names one whose service changed with a login or a line. */
type Phone = { id: number; label: string; line: string | null };

/** What switching a login or a line did to the phones on it. Absent from an answer that changed none. */
export type PhonesChanged = {
  emergency_only: Phone[];
  switched_off: Phone[];
  back: Phone[];
  pins_to_set: string[];
};

const named = (phones: Phone[]) => {
  const all = phones.slice(0, 3).map((p) => p.label);
  if (phones.length > 3) all.push(`${phones.length - 3} more`);
  return all.length > 1 ? `${all.slice(0, -1).join(', ')} and ${all[all.length - 1]}` : all[0];
};

/**
 * The same in a sentence or two, for the message after saving, and nothing
 * when no phone changed. Said there because it is the only moment somebody is
 * looking: a phone on a wall that has stopped making ordinary calls is
 * otherwise found out about by whoever picks it up next.
 */
export function phonesNote(phones?: PhonesChanged | null): string {
  if (!phones) return '';
  const { emergency_only: kept, switched_off: off, back, pins_to_set: pins } = phones;
  return [
    kept.length &&
      `${named(kept)} now ${kept.length === 1 ? 'makes' : 'make'} emergency calls only. If people still use ${kept.length === 1 ? 'it' : 'one of them'}, move it to somebody else on the Devices page.`,
    off.length && `${named(off)} ${off.length === 1 ? 'was' : 'were'} switched off.`,
    back.length && `${named(back)} ${back.length === 1 ? 'is' : 'are'} in service again.`,
    pins.length && `Choose a new voicemail PIN for mailbox ${pins.join(', ')}: the old one is too easy to guess to be given back.`,
  ]
    .filter(Boolean)
    .join(' ');
}
