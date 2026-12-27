/**
 * A desk phone kept for emergency calls.
 *
 * When a person or a line is switched off, the phone on the desk or the wall
 * is still there, and somebody standing next to it can still need 911. So it
 * is neither left as it was, able to ring anybody on the account's bill, nor
 * taken off the switch. It has this status in between: signed in, and able to
 * dial 911, 933, 988 and 711 and nothing else (renderEmergencyOnly in
 * services/asterisk.js). lib/leaver.js is what puts phones into it and takes
 * them out.
 *
 * In a file of its own because the switch's generator, the 911 code and the
 * routes all ask, and none of them should have to import another to do it.
 */
export const EMERGENCY_ONLY = 'emergency_only';

/**
 * The kinds that stay in one place with a handset somebody can pick up. An app
 * or a browser phone goes with the person, and is switched off with them; a
 * paging speaker has nothing to dial with.
 */
export const EMERGENCY_KINDS = Object.freeze(['desk_phone', 'ata', 'fax_ata', 'conference']);

/** Whether a phone can place a 911 call as things stand: in service, or kept for just that. */
export const canCall911 = (status) => status === 'active' || status === EMERGENCY_ONLY;
