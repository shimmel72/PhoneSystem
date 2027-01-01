import { Trouble, post, reach } from './http.js';

/**
 * What the two calendar services (google.js, microsoft-calendar.js) share:
 * asking for keys, and asking with one. Each answer is read up to a size, by a
 * deadline, and its words are never logged: a calendar's answer can name
 * meetings, and only our own short reason leaves this file.
 */

const READ = 512 * 1024;
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
export const WITHIN_MS = 8_000;

const json = (text) => {
  try {
    return JSON.parse(text || '{}') ?? {};
  } catch {
    return {};
  }
};
/** A word the service uses for what went wrong, and nothing else of what it said. */
const word = (w) => (typeof w === 'string' && /^[\w.-]{1,60}$/.test(w) ? w : '');
const fine = (s) => typeof s === 'string' && /^[\x21-\x7e]{10,4096}$/.test(s);

/** Errors at a sign-in that mean the person has to connect it again. */
const SIGNED_OUT = new Set(['invalid_grant', 'interaction_required', 'consent_required', 'unauthorized_client', 'access_denied', 'invalid_scope']);

/**
 * A key from a sign-in's token address: { access, refresh, until }. `refresh`
 * is what was there before where the service did not give a new one.
 */
export async function keysFrom(who, url, form, { refresh: had = '' } = {}) {
  let answer;
  try {
    answer = await post(reach(url), new URLSearchParams(form).toString(), FORM, { read: READ, within: WITHIN_MS });
  } catch (err) {
    throw new Trouble('later', { said: `${who} did not answer: ${err.message}` });
  }
  const said = json(answer.text);
  if (answer.status === 200 && fine(said.access_token)) {
    const refresh = fine(said.refresh_token) ? said.refresh_token : had;
    // What was granted, where the service says: the person may have unticked it.
    const scope = typeof said.scope === 'string' ? said.scope.slice(0, 2000) : '';
    return { access: said.access_token, refresh, scope, until: Date.now() + Math.min(Math.max(Number(said.expires_in) || 3600, 60), 86_400) * 1000 };
  }
  const why = `${who} answered ${answer.status} ${word(said.error)}`.trim();
  if (answer.status === 429 || answer.status >= 500) throw new Trouble('wait', { seconds: Number(answer.headers['retry-after']) || 60, said: why });
  // Our own registration, which the person cannot mend by connecting again.
  if (said.error === 'invalid_client') throw new Trouble('later', { reason: 'our_secret', said: why });
  if (answer.status >= 400 && SIGNED_OUT.has(said.error)) throw new Trouble('signed_out', { reason: 'signed_out', said: why });
  throw new Trouble('later', { said: why });
}

/**
 * Google answers 403, not 429, when a quota is used up: for the platform's app
 * as a whole, for one person in it, or for the day. It says which in the
 * reasons it lists. That is a wait like 429: the person did nothing wrong,
 * connecting again would not mend it, and the next look reads it again.
 *
 * Its other reasons under the domain usageLimits are not a quota: the
 * commonest, accessNotConfigured, says the Calendar API is switched off in the
 * platform's own Google project. That is ours to mend, like a wrong secret: not
 * a wait that would hide it, and not the person's to connect again. Any other
 * 403 is a real refusal. Microsoft says it is being asked too much with 429 or
 * 503 only, so a 403 from it is always one.
 */
const QUOTA = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded', 'dailyLimitExceeded']);
const reasonsOf = (said) => {
  const e = said?.error;
  if (!e || typeof e !== 'object') return { e: null, listed: [] };
  return { e, listed: Array.isArray(e.errors) ? e.errors.filter((r) => r && typeof r === 'object') : [] };
};
const quotaUsedUp = (said) => {
  const { e, listed } = reasonsOf(said);
  if (!e) return false;
  if (e.status === 'RESOURCE_EXHAUSTED') return true;
  return listed.some((r) => QUOTA.has(r.reason));
};
/** The word of a 403 that is the platform's own project, not the person's calendar, or ''. */
const ourProject = (said) => {
  const { e, listed } = reasonsOf(said);
  if (!e) return '';
  const mine = listed.find((r) => r.domain === 'usageLimits' && !QUOTA.has(r.reason));
  if (mine) return word(mine.reason) || 'usageLimits';
  const off = Array.isArray(e.details) && e.details.some((d) => d?.reason === 'SERVICE_DISABLED');
  return off ? 'SERVICE_DISABLED' : '';
};

/** A request with a key: the answer's JSON, or a Trouble that says what it means. */
export async function withKey(who, method, url, access, body = null) {
  let answer;
  try {
    answer = await post(reach(url), body ? JSON.stringify(body) : '', { authorization: `Bearer ${access}`, accept: 'application/json' }, { read: READ, method, within: WITHIN_MS });
  } catch (err) {
    throw new Trouble('later', { said: `${who} did not answer: ${err.message}` });
  }
  const { status, headers, text } = answer;
  if (status >= 200 && status < 300) return json(text);
  const why = `${who} answered ${status}`;
  if (status === 401) throw Object.assign(new Trouble('signed_out', { reason: 'signed_out', said: why }), { status });
  if (status === 429 || status === 503 || status === 504) throw new Trouble('wait', { seconds: Number(headers['retry-after']) || 60, said: why });
  const refused = status === 403 ? json(text) : null;
  if (refused && quotaUsedUp(refused)) throw new Trouble('wait', { seconds: Number(headers['retry-after']) || 60, said: `${why} quota` });
  const ours = refused ? ourProject(refused) : '';
  if (ours) throw Object.assign(new Trouble('later', { reason: 'our_project', said: `${why} ${ours}` }), { status });
  if (status === 403) throw Object.assign(new Trouble('signed_out', { reason: 'no_permission', said: why }), { status });
  throw Object.assign(new Trouble('later', { said: why }), { status });
}

/** A string the service gave as a moment, as milliseconds, or NaN. Microsoft's have no zone: they are UTC, as asked. */
export const moment = (s, utc = false) => (typeof s === 'string' && s.length <= 40 ? Date.parse(utc && !/(Z|[+-]\d\d:?\d\d)$/.test(s) ? `${s}Z` : s) : NaN);

const DAY_MS = 86_400_000;

/**
 * Only what is wanted of the times a calendar said: within the hours asked,
 * of a sensible length, and not a whole day or more (an all-day entry, or a
 * holiday, is not a meeting). At most 200, sorted.
 */
export function busyWithin(blocks, from, to) {
  return blocks
    .filter((b) => Number.isFinite(b.start) && Number.isFinite(b.end) && b.end > b.start && b.end - b.start < DAY_MS && b.end > from && b.start < to)
    .sort((a, b) => a.start - b.start)
    .slice(0, 200);
}
