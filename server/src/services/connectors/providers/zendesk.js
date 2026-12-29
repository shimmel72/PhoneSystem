import { Trouble, post, reach } from '../http.js';
import { READ, answered, asker, digits, givesKeys, html, json, listIn, madeIn, peopleKept, same } from '../rest.js';

/**
 * Zendesk, as far as this portal uses it: finding a customer by telephone
 * number, making a ticket of a call, and the list of the agents a ticket can
 * be assigned to.
 *
 * Written from Zendesk's own description (developer.zendesk.com: OAuth tokens
 * for grant types, users, search, tickets, rate limits). What a person who
 * connects it approves is SCOPES.
 *
 * A call is a ticket with an internal note and not one of Zendesk's own "call"
 * objects: those need an app uploaded in every customer's Zendesk and a further
 * paid plan, and show nothing on a ticket by themselves. The note is internal
 * because a public one is sent to the customer by email.
 *
 * Every customer of theirs has a Zendesk at a name of its own. Only that name is
 * kept (connections.place), and where a request goes is made of it here: nothing
 * somebody typed can send the client secret or a key anywhere but Zendesk.
 */

export const SCOPES = ['users:read', 'users:write', 'tickets:read', 'tickets:write'];
const PLACE = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** The longest Zendesk gives: two days for a key and ninety for the one that fetches the next. */
const KEY_SECONDS = 172_800;
const REFRESH_SECONDS = 7_776_000;
const DAY_MS = 86_400_000;

const at = (place) => {
  if (!PLACE.test(place)) throw new Trouble('refused', { reason: 'refused', said: 'Not the name of a Zendesk' });
  return `https://${place}.zendesk.com`;
};

async function tokenRequest(place, body) {
  const { status, text } = await post(
    reach(`${at(place)}/oauth/tokens`),
    JSON.stringify({ ...body, scope: SCOPES.join(' '), expires_in: KEY_SECONDS, refresh_token_expires_in: REFRESH_SECONDS }),
    { accept: 'application/json' },
    { read: READ },
  );
  const said = json(text);
  if (status >= 200 && status < 300 && givesKeys(said)) return said;
  // Only this says that the customer's approval is over.
  const over = status < 500 && said.error === 'invalid_grant';
  throw new Trouble(over ? 'signed_out' : 'later', { reason: over ? 'signed_out' : '', said: answered('Zendesk', status, said.error) });
}
const keysIn = (said) => ({ access: said.access_token, refresh: said.refresh_token ?? '', until: Date.now() + (Number(said.expires_in) || 7200) * 1000 });
const renew = async ({ clientId, clientSecret, refresh, place }) =>
  keysIn(await tokenRequest(place, { grant_type: 'refresh_token', client_id: clientId, client_secret: clientSecret, refresh_token: refresh }));

const ask = asker({
  name: 'Zendesk',
  base: (c) => at(c.place),
  said: (said) => [typeof said.error === 'string' ? said.error : said.error?.title],
  pause: (status, _said, headers) => (status === 429 ? Number(headers['retry-after']) || 60 : 0),
  // Somebody else changed the same thing in the same moment.
  means: (status) => (status === 409 ? { meaning: 'later' } : null),
});

/** Zendesk fills in {{…}} wherever it finds it, and a caller chooses their own name. */
const plain = (words) => String(words).replace(/\{(?=[{%])/g, '{ ');
const TAGS = { answered: 'answered_call', outbound: 'outgoing_call', missed: 'missed_call', voicemail: 'voicemail', text: 'text_message' };
const personIn = (c, u) => ({ id: String(u.id), name: String(u.name ?? ''), company: '', link: `${at(c.place)}/agent/users/${u.id}` });
/** A light agent and a chat contributor are not given tickets. */
const cannotBeAssigned = [1, 3];

export default {
  id: 'zendesk',
  name: 'Zendesk',
  /** The smallest plan allows 200 requests a minute, for all of a customer's apps together. */
  gapMs: 700,
  max: 1,
  help: 'https://developer.zendesk.com/documentation/marketplace/building-a-marketplace-app/set-up-a-global-oauth-client/',
  crm: true,
  /** A ticket has one requester. */
  onePerson: true,
  /** Each of these becomes a ticket, so at first only what somebody has to do something about. */
  atFirst: ['missed', 'voicemail'],
  /** Every approval has keys of its own, also of two accounts for one Zendesk. */
  ownApproval: true,
  /** A key that fetches the next one is forgotten after ninety days without use. */
  keepAliveMs: 5 * DAY_MS,

  /** The name in front of .zendesk.com, from that name or the whole address of a page there. '' for anything else. */
  placeOf(typed) {
    const [, name = ''] = /^(?:https:\/\/)?([a-z0-9-]+)(?:\.zendesk\.com(?:\/.*)?)?$/.exec(String(typed ?? '').trim().toLowerCase()) ?? [];
    return PLACE.test(name) && name !== 'www' ? name : '';
  },
  placeProblem: 'The name in front of .zendesk.com, as in the address bar when you are signed in there',

  authorizeUrl({ clientId, redirectUri, state, place }) {
    const query = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: SCOPES.join(' '), state });
    return reach(`${at(place)}/oauth/authorizations/new?${query}`);
  },

  /** Zendesk's code is good for two minutes. */
  async redeem({ clientId, clientSecret, redirectUri, code, place }) {
    const said = await tokenRequest(place, { grant_type: 'authorization_code', client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, code });
    if (!said.refresh_token) throw new Error('Zendesk gave no refresh token');
    // Whoever is a customer there can sign in as well, and could write nothing.
    const { status, text } = await post(reach(`${at(place)}/api/v2/users/me`), '', { authorization: `Bearer ${said.access_token}` }, { read: READ, method: 'GET' });
    const me = status === 200 ? json(text).user : null;
    if (!['agent', 'admin'].includes(me?.role)) throw new Error('Whoever approved it is no agent of that Zendesk');
    return { externalId: place, externalName: '', name: `${place}.zendesk.com`, place, credential: JSON.stringify(keysIn(said)) };
  },

  renew,

  /** Gives the approval back, for which it needs a key that is good. */
  async revoke(credential, { place, app }) {
    let keys = JSON.parse(credential);
    if (keys.until < Date.now()) keys = await renew({ ...app(), refresh: keys.refresh, place });
    await post(reach(`${at(place)}/api/v2/oauth/tokens/current`), '', { authorization: `Bearer ${keys.access}` }, { method: 'DELETE' });
  },

  /** The smallest thing that shows that we are let in. */
  test: async (c, o) => madeIn('Zendesk', (await ask(c, 'GET', '/api/v2/users/me', null, o)).user?.id),

  /**
   * The customers with this number, five at most: [{ id, name, company, link }].
   * The star finds the number whatever is written before it and however it is
   * written, so what comes back is looked at. A second number of somebody's is
   * not on them but in the list beside it.
   */
  async find(c, number, o) {
    const query = new URLSearchParams({ query: `role:end-user phone:*${number}`, include: 'identities', per_page: '50' });
    const said = await ask(c, 'GET', `/api/v2/users/search?${query}`, null, o);
    const more = (u) => (said.identities ?? []).some((i) => i.user_id === u.id && i.type === 'phone_number' && same(i.value, number));
    return listIn('Zendesk', said.users)
      .filter((u) => /^\d+$/.test(u.id) && u.active !== false && (!u.role || u.role === 'end-user') && (same(u.phone, number) || more(u)))
      .slice(0, 5)
      .map((u) => personIn(c, u));
  },

  async addContact(c, { name, number }, o) {
    const said = await ask(c, 'POST', '/api/v2/users', { user: { name: plain(name), phone: number, role: 'end-user', skip_verify_email: true } }, o);
    madeIn('Zendesk', said.user?.id);
    return personIn(c, said.user);
  },

  /** Whether a ticket with this reference is there already. */
  async has(c, _what, { ref }, o) {
    const said = await ask(c, 'GET', `/api/v2/tickets?${new URLSearchParams({ external_id: ref })}`, null, o);
    return listIn('Zendesk', said.tickets).some((t) => t.external_id === ref);
  },

  /** `entry` is a whole call or a text, as crm.js writes it. */
  async add(c, _what, entry, o) {
    const lines = [`${entry.when}${entry.talked && `, ${entry.talked}`}.`, ...entry.lines];
    const said = await ask(c, 'POST', '/api/v2/tickets', {
      ticket: {
        subject: plain(entry.title),
        comment: { html_body: html(lines.map(plain)), public: false },
        external_id: entry.ref,
        tags: ['phone', TAGS[entry.kind]],
        ...(entry.people.length && { requester_id: Number(entry.people[0]) }),
        ...(entry.owner && { assignee_id: Number(entry.owner) }),
      },
    }, o);
    return madeIn('Zendesk', said.ticket?.id);
  },

  /** Whom a ticket can be assigned to: [{ id, name, email }]. */
  owners: peopleKept(async (c, o) => {
    const list = [];
    let after = '';
    for (let page = 0; page < 50; page += 1) {
      const query = new URLSearchParams([['role[]', 'agent'], ['role[]', 'admin'], ['page[size]', '100'], ...(after ? [['page[after]', after]] : [])]);
      const said = await ask(c, 'GET', `/api/v2/users?${query}`, null, o);
      for (const u of listIn('Zendesk', said.users)) {
        if (u.active !== false && !u.suspended && !cannotBeAssigned.includes(u.role_type)) list.push({ id: digits(u.id), name: String(u.name ?? ''), email: String(u.email ?? '') });
      }
      after = said.meta?.has_more ? String(said.meta.after_cursor ?? '') : '';
      if (!after) break;
    }
    return list;
  }),
};
