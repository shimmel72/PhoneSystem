import { db } from '../db/index.js';

/**
 * Accounts whose calls may carry protected health information.
 *
 * Selling phone service to a medical practice makes this platform a Business
 * Associate under HIPAA, and -- because it stores voicemail, recordings and
 * faxes rather than only carrying them -- the "conduit exception" does not
 * apply. docs/hipaa.md has the full argument, including the large part of it
 * that is contracts rather than code.
 *
 * What this file is for is narrower and worth stating exactly: **three
 * features of this platform are, for such an account, disclosures.** They are
 * not bugs and they work as designed:
 *
 *   voicemail-to-SMS puts the caller's number and a slice of the transcript
 *   into a text message, which is carried and stored by networks nobody here
 *   has an agreement with and lands on a lock screen anybody can read;
 *
 *   voicemail-to-email attaches the recording and sends it to whatever address
 *   is on file, which is often a personal inbox;
 *
 *   transcription and the AI receptionist hand the audio of a patient call to
 *   a third party by design.
 *
 * So the flag turns them off, and off means refused at the point of sending
 * rather than hidden in the interface. A control that only removes a button is
 * a control that an API call, an old client or a scheduled job walks straight
 * past.
 *
 * Nothing here is a claim of compliance. Compliance is a property of an
 * organisation and no software has ever had it.
 */

/** Whether this account's calls are treated as carrying PHI. */
export function carriesPhi(tenantId) {
  if (!tenantId) return false;
  const row = db.prepare('SELECT phi_mode FROM tenants WHERE id = ?').get(tenantId);
  return Boolean(row?.phi_mode);
}

/**
 * The providers this deployment has a signed Business Associate Agreement
 * with, as an operator's assertion.
 *
 * §164.308(b)(2) requires one with every subcontractor that touches PHI, and
 * no code can discover whether a piece of paper was signed. So it is declared,
 * deliberately, in one place -- and the default is empty, which means a
 * PHI account cannot use a third-party speech service until somebody has
 * actually done the paperwork and said so.
 *
 * A BAA is also not the whole question. A vendor that signs one and keeps your
 * audio for thirty days of abuse monitoring has your patients' messages in
 * their logs; ask for the retention term in writing. This flag cannot check
 * that either, which is why docs/hipaa.md says it out loud.
 */
export const baaProviders = () =>
  new Set(
    String(process.env.BAA_PROVIDERS || '')
      .split(',')
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean),
  );

export const baaWith = (provider) => baaProviders().has(String(provider ?? '').toLowerCase());

/**
 * Why something was refused, in words the person reading it can act on.
 *
 * These land in the delivery column on the voicemail screen and in the audit
 * log, so they are addressed to whoever is looking at the account rather than
 * to whoever wrote the code -- and they say which setting produced the
 * refusal, because a refusal nobody can trace is indistinguishable from a
 * feature that is broken.
 */
export const PHI_REFUSALS = {
  sms:
    'Not sent: this account is marked as carrying protected health information, and a text ' +
    'message would put the caller and what they said onto a network nobody here has an ' +
    'agreement with, and onto a lock screen. The message is in the portal.',
  transcription:
    'Not transcribed: this account is marked as carrying protected health information, and ' +
    'transcription sends the recording to a third party. Record a Business Associate Agreement ' +
    'with that provider in BAA_PROVIDERS, or leave transcription off for this account.',
  ai: (provider) =>
    `An AI receptionist sends the caller's speech to ${provider}, and this account is marked as ` +
    'carrying protected health information. Add that provider to BAA_PROVIDERS once a Business ' +
    'Associate Agreement is signed with them, or route these calls to a person.',
};

/**
 * Whether a third-party speech service may be used for this account.
 *
 * Two questions, and both have to pass: is this account PHI at all, and has
 * anybody signed anything with the provider that would hear the call.
 */
export function speechAllowed(tenantId, provider) {
  if (!carriesPhi(tenantId)) return { allowed: true, reason: '' };
  if (baaWith(provider)) return { allowed: true, reason: '' };
  return { allowed: false, reason: provider };
}
