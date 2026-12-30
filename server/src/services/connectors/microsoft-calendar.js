import { reach } from './http.js';
import { GRAPH, LOGIN } from './microsoft-graph.js';
import { busyWithin, keysFrom, moment, withKey } from './calendar-keys.js';

/**
 * A person's own Outlook calendar in Microsoft 365, for "In a meeting"
 * (../calendars.js). Not the organization's grant that Teams presence uses
 * (microsoft.js): each person signs in and allows it for themselves.
 *
 * Asked, as delegated permissions: Calendars.ReadBasic and offline_access,
 * and User.Read, because getSchedule has to be told the person's own address
 * and nothing smaller reads it. Work and school accounts only: Microsoft does
 * not offer getSchedule for personal ones.
 *
 * getSchedule may say what a meeting is called and where. That is read here
 * and dropped at once: only the start and end of what is busy goes on, and
 * tentative, free, out of office and working elsewhere are left out.
 */

const AUTHORITY = `${LOGIN}/organizations/oauth2/v2.0`;
export const SCOPES = 'offline_access User.Read Calendars.ReadBasic';
const WHO = 'Microsoft';
const ADDRESS = /^[^\s@<>"]{1,100}@[a-z0-9.-]{1,100}$/i;

/** UTC as Microsoft writes it, without the zone, which is said beside it. */
const utc = (ms) => new Date(ms).toISOString().replace('Z', '');

export default {
  id: 'microsoft_calendar',
  name: 'Outlook calendar (Microsoft 365)',
  help: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
  clientIdProblem: (id) => (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id ?? '')) ? '' : 'The Application (client) ID from the overview of the registration in Microsoft Entra, such as 00001111-aaaa-2222-bbbb-3333cccc4444'),

  authorizeUrl({ clientId, redirectUri, state, challenge }) {
    return reach(`${AUTHORITY}/authorize?${new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', response_mode: 'query', scope: SCOPES, state,
      code_challenge: challenge, code_challenge_method: 'S256',
    })}`);
  },

  /** The code for keys, and whose calendar it is: the one thing shown of it. */
  async redeem({ clientId, clientSecret, redirectUri, code, verifier }) {
    const keys = await keysFrom(WHO, `${AUTHORITY}/token`, { client_id: clientId, client_secret: clientSecret, code, code_verifier: verifier, redirect_uri: redirectUri, grant_type: 'authorization_code', scope: SCOPES });
    if (!keys.refresh) throw new Error('Microsoft gave no key to renew with');
    if (keys.scope && !/\bCalendars\.ReadBasic\b/i.test(keys.scope)) throw new Error('Microsoft did not grant the calendar');
    const me = await withKey(WHO, 'GET', `${GRAPH}/me?$select=mail,userPrincipalName`, keys.access);
    const address = [me?.mail, me?.userPrincipalName].find((a) => typeof a === 'string' && ADDRESS.test(a));
    if (!address) throw new Error('Microsoft did not say whose calendar it is');
    return { keys: { ...keys, address: address.toLowerCase() }, name: address.toLowerCase() };
  },

  /** Microsoft gives a new key to renew with each time, and the old one stops working before long: kept. */
  renew: ({ clientId, clientSecret }, keys) =>
    keysFrom(WHO, `${AUTHORITY}/token`, { client_id: clientId, client_secret: clientSecret, refresh_token: keys.refresh, grant_type: 'refresh_token', scope: SCOPES }, keys),

  async busy(access, keys, from, to) {
    const said = await withKey(WHO, 'POST', `${GRAPH}/me/calendar/getSchedule`, access, {
      schedules: [keys.address],
      startTime: { dateTime: utc(from), timeZone: 'UTC' },
      endTime: { dateTime: utc(to), timeZone: 'UTC' },
      availabilityViewInterval: 60,
    });
    const mine = Array.isArray(said?.value) ? said.value.find((s) => String(s?.scheduleId ?? '').toLowerCase() === keys.address) : null;
    if (!mine || mine.error) throw Object.assign(new Error('Microsoft said nothing of the calendar'), { meaning: 'later' });
    const items = Array.isArray(mine.scheduleItems) ? mine.scheduleItems : [];
    // Start and end of what is busy, and not one word more.
    const blocks = items.filter((i) => i?.status === 'busy').map((i) => ({ start: moment(i.start?.dateTime, true), end: moment(i.end?.dateTime, true) }));
    return busyWithin(blocks, from, to);
  },

  /** Microsoft has no address that gives a person's key back; it is forgotten here, and they remove the app under their account's apps. */
  revoke: async () => {},
};
