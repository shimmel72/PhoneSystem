import { HttpError } from './http.js';

/**
 * Turning "block this caller" into something Asterisk can match.
 *
 * Kept out of both the route and the dialplan generator because the two need
 * the same answer for opposite reasons: the route refuses a rule that cannot
 * be matched, and the generator has to emit exactly what the route promised.
 * A pattern built twice is a pattern that differs once.
 *
 * The hard part is not the syntax, it is that carriers disagree about how a
 * calling number is presented. The same caller arrives as +13035551212,
 * 13035551212 or 3035551212 depending on the trunk and the day, so a rule that
 * matches only the form somebody typed blocks that caller on Tuesdays. Every
 * kind below expands to all three.
 */

export const BLOCK_KINDS = ['number', 'prefix', 'area_code', 'pattern', 'anonymous'];
export const BLOCK_ACTIONS = ['hangup', 'busy', 'message', 'voicemail'];

/** Digits only, so a number typed with brackets and dashes still matches. */
const digits = (v) => String(v ?? '').replace(/\D/g, '');

/**
 * Every form a North American number can arrive in.
 *
 * Ten digits is the bare number, eleven is with the country code, and the +
 * form is what a carrier sending E.164 presents. Asterisk matches the dialled
 * or calling string literally, so all three have to be listed -- there is no
 * normalisation happening anywhere above this.
 */
function nanpForms(d) {
  const bare = d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
  if (bare.length !== 10) return null;
  return [bare, `1${bare}`, `+1${bare}`];
}

/**
 * The Asterisk extension patterns one rule matches on.
 *
 * Returns a list because one rule is several patterns -- see nanpForms.
 * Throws rather than returning empty for anything unmatchable: a block rule
 * that silently matches nothing is worse than no rule, because the account
 * believes the caller is blocked.
 */
export function blockPatterns({ kind, value }) {
  if (kind === 'anonymous') return [];

  const d = digits(value);

  if (kind === 'number') {
    if (d.length < 3) throw new HttpError(422, 'A number to block needs at least 3 digits');
    const forms = nanpForms(d);
    // Not a North American number -- an international caller, or a short code.
    // Matched as typed, plus a leading +, because that is all that can be said
    // about it without guessing a country's numbering plan.
    return (forms ?? [d, `+${d}`]).map((f) => `_${f}`);
  }

  if (kind === 'prefix') {
    if (d.length < 2) throw new HttpError(422, 'A prefix needs at least 2 digits');
    // The trailing `.` is Asterisk for "one or more of anything". `!` would
    // match zero too, which makes the prefix itself a valid match -- a rule
    // for 1900 would then block a call from the literal number 1900.
    const out = [`_${d}.`, `_+${d}.`];
    // A prefix given with the country code should also catch the same caller
    // presented without it, and the other way round.
    if (d.startsWith('1') && d.length > 4) out.push(`_${d.slice(1)}.`);
    else out.push(`_1${d}.`);
    return out;
  }

  if (kind === 'area_code') {
    if (d.length !== 3) throw new HttpError(422, 'An area code is exactly 3 digits');
    // NXXXXXX rather than a dot: an area code is followed by exactly seven
    // digits, and `.` would also match a longer international number that
    // happens to start with the same three.
    return [`_${d}NXXXXXX`, `_1${d}NXXXXXX`, `_+1${d}NXXXXXX`];
  }

  if (kind === 'pattern') {
    const raw = String(value ?? '').trim();
    if (!raw) throw new HttpError(422, 'Enter a pattern');
    // Asterisk reads a leading underscore as "this is a pattern". Accepting it
    // either way and normalising here means somebody who copied one out of a
    // dialplan and somebody who typed the digits both get what they meant.
    const body = raw.startsWith('_') ? raw.slice(1) : raw;
    if (!/^[0-9+\-*#XZNxzn[\].!]+$/.test(body)) {
      throw new HttpError(
        422,
        'A pattern may contain digits, X, Z, N, [ranges], . and ! -- ' +
          `"${raw}" has something else in it`,
      );
    }
    // A bare `.` or `!` matches everything, including every legitimate
    // customer. Refused rather than saved: the account would answer no calls
    // at all and the block list is the last place anybody would look.
    if (/^[.!]$/.test(body) || /^\+?[.!]$/.test(body)) {
      throw new HttpError(422, 'That pattern matches every caller, which would block all inbound calls');
    }
    return [`_${body}`];
  }

  throw new HttpError(422, `"${kind}" is not a way to block a caller`);
}

/** How the rule reads on screen. */
export function describeBlock(rule) {
  switch (rule.kind) {
    case 'number':
      return `Calls from ${rule.value}`;
    case 'prefix':
      return `Calls starting ${rule.value}`;
    case 'area_code':
      return `Calls from area code ${rule.value}`;
    case 'pattern':
      return `Calls matching ${rule.value}`;
    case 'anonymous':
      return 'Calls with no caller ID';
    default:
      return rule.kind;
  }
}
