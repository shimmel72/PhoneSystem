import crypto from 'node:crypto';
import { weakPin } from './pins.js';

export function slugify(value) {
  return String(value)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

// Ambiguous characters left out -- no 0/O, no 1/l/I -- because these get read
// down a phone line and typed into a handset's web interface.
const ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/**
 * Random text from a cryptographic source.
 *
 * crypto.randomInt, not Math.random. Math.random is V8's xorshift128+: fast,
 * uniform, and completely predictable once you have seen a few outputs, because
 * the generator's internal state can be recovered from them.
 *
 * That mattered here more than it usually does. These are SIP passwords on a
 * switch whose 5060 is reachable from the internet and is being scanned
 * continuously, and any customer administrator can read the credentials of
 * their own devices through the portal. A few of their own passwords is
 * enough to recover the state of the shared generator and predict the next
 * ones issued -- which are other tenants'. On a multi-tenant platform that is
 * one customer able to derive another customer's SIP credentials, and from
 * there place calls billed to them.
 *
 * randomInt does rejection sampling internally, so there is no modulo bias
 * across an alphabet whose length does not divide 2^32.
 */
export function randomText(length, alphabet = ALPHABET) {
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[crypto.randomInt(alphabet.length)];
  return out;
}

/** A device's SIP password. 24 characters of the alphabet above. */
export function sipSecret() {
  return randomText(24);
}

/**
 * A numeric PIN.
 *
 * Four digits is ten thousand guesses and no more, whoever generates it -- the
 * protection is the lockout on the far side, not the number. What this does
 * guarantee is that knowing one mailbox's PIN tells you nothing about the
 * next, which a predictable generator does not.
 *
 * And it never hands back one of the PINs that gets guessed. A uniform draw
 * produces 1234 as readily as anything else, and a mailbox seeded with it is
 * open to the first person who tries -- the portal would then refuse the same
 * number if a human typed it, which is a strange place to be strict. Re-drawn
 * rather than adjusted, so the result stays uniform over what is left.
 */
export function randomPin(digits = 4) {
  for (let i = 0; i < 20; i++) {
    const pin = randomText(digits, '0123456789');
    if (!weakPin(pin)) return pin;
  }
  // Twenty consecutive weak draws is not something that happens; if it did,
  // a PIN is still better than none.
  return randomText(digits, '0123456789');
}
