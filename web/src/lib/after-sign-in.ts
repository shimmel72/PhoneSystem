/**
 * Where somebody goes once they have signed in, when a link to one recording
 * brought them here signed out. Anything else goes to the front page, as it
 * always has: what one person was looking at is not where the next one on the
 * same computer should begin.
 */
let wanted = '/';

export function cameFor(address: string) {
  wanted = /^\/recordings\?id=\d{1,12}$/.test(address) ? address : '/';
}

export const afterSignIn = () => wanted;
