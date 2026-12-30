import { post, reach } from './http.js';
import { WITHIN_MS, busyWithin, keysFrom, moment, withKey } from './calendar-keys.js';

/**
 * A person's own Google Calendar, for "In a meeting" (../calendars.js).
 *
 * Asked only for free and busy: the scope calendar.freebusy, which cannot read
 * what a meeting is called, where it is, or who else is in it, and so none of
 * that can reach this portal at all. Only the person's primary calendar.
 *
 * What Google says of free and busy has no word for tentative, and an entry
 * the person marked as free is not in it. Whole days are left out
 * (calendar-keys.js), so a day off is not a meeting.
 *
 * The platform's owner registers one Google app for everybody (Settings →
 * System); an account on Google Workspace can use its own instead, of type
 * Internal, which Google does not have to check (Settings → Integrations).
 */

const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const REVOKE = 'https://oauth2.googleapis.com/revoke';
const FREEBUSY = 'https://www.googleapis.com/calendar/v3/freeBusy';
export const SCOPE = 'https://www.googleapis.com/auth/calendar.freebusy';
const WHO = 'Google';

export default {
  id: 'google_calendar',
  name: 'Google Calendar',
  help: 'https://console.cloud.google.com/apis/credentials',
  /** Google gives every OAuth client an ID that ends so. */
  clientIdProblem: (id) => (/^[\w-]{5,100}\.apps\.googleusercontent\.com$/.test(String(id ?? '')) ? '' : 'The client ID from Google, which ends in .apps.googleusercontent.com'),
  /** An account on Google Workspace may use its own app, which nobody at Google has to check. */
  ownApp: true,

  authorizeUrl({ clientId, redirectUri, state, challenge }) {
    return reach(`${AUTH}?${new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPE, state,
      // A key to renew with, given again each time it is connected.
      access_type: 'offline', prompt: 'consent',
      code_challenge: challenge, code_challenge_method: 'S256',
    })}`);
  },

  /** The code for keys. Google does not say whose calendar it is with this scope, so it has no name here. */
  async redeem({ clientId, clientSecret, redirectUri, code, verifier }) {
    const keys = await keysFrom(WHO, TOKEN, { client_id: clientId, client_secret: clientSecret, code, code_verifier: verifier, redirect_uri: redirectUri, grant_type: 'authorization_code' });
    if (!keys.refresh) throw new Error('Google gave no key to renew with');
    if (keys.scope && !keys.scope.split(' ').includes(SCOPE)) throw new Error('Google did not grant free and busy');
    return { keys, name: '' };
  },

  renew: ({ clientId, clientSecret }, keys) =>
    keysFrom(WHO, TOKEN, { client_id: clientId, client_secret: clientSecret, refresh_token: keys.refresh, grant_type: 'refresh_token' }, keys),

  /** When the person is busy between the two moments: [{ start, end }] in milliseconds. */
  async busy(access, _keys, from, to) {
    const said = await withKey(WHO, 'POST', FREEBUSY, access, { timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), items: [{ id: 'primary' }] });
    const primary = said?.calendars?.primary;
    if (!primary || (Array.isArray(primary.errors) && primary.errors.length)) throw Object.assign(new Error('Google said nothing of the calendar'), { meaning: 'later' });
    const blocks = Array.isArray(primary.busy) ? primary.busy : [];
    return busyWithin(blocks.map((b) => ({ start: moment(b?.start), end: moment(b?.end) })), from, to);
  },

  /** Given back, so that Google forgets it too. */
  async revoke(_app, keys) {
    await post(reach(REVOKE), new URLSearchParams({ token: keys.refresh }).toString(), { 'content-type': 'application/x-www-form-urlencoded' }, { within: WITHIN_MS });
  },
};
