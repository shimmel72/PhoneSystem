import { Trouble, post, reach } from '../http.js';
import { keyFor } from '../tokens.js';

/**
 * HubSpot, as far as this portal uses it: finding a contact by telephone
 * number, putting a call or a note beside them, and the list of the people
 * things can belong to there.
 *
 * Written from HubSpot's own description, version 2026-09 (developers.hubspot.com:
 * manage OAuth tokens, calls, notes, search the CRM, owners). What a person who
 * connects it approves is SCOPES. HubSpot has no smaller right to write a call
 * than the one to write contacts.
 */

export const SCOPES = ['oauth', 'crm.objects.contacts.read', 'crm.objects.contacts.write', 'crm.objects.owners.read'];
const API = 'https://api.hubapi.com';
const TOKENS = 'https://api.hubspot.com/oauth/2026-09/token';
const READ = 1024 * 1024;
/** One request, unless whoever asks has less time. */
const WITHIN_MS = 10_000;
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

/** What HubSpot calls the way from one of our entries to a contact. */
const TO_CONTACT = { calls: 194, notes: 202 };
const WORDS_OF = { calls: 'hs_call_body', notes: 'hs_note_body' };

const json = (text) => {
  try {
    return JSON.parse(text) ?? {};
  } catch {
    return {};
  }
};
/** Only HubSpot's own word for what is wrong, and only if it looks like one. */
const word = (value) => (/^[A-Za-z_]{1,40}$/.test(value) ? value : '');

async function tokenRequest(form) {
  const { status, text } = await post(reach(TOKENS), new URLSearchParams(form).toString(), FORM, { read: READ });
  const said = json(text);
  if (status === 200 && said.access_token) return said;
  const why = `HubSpot answered ${status} ${[said.error, said.status].map(word).join(' ')}`.trim();
  // Only this says that the customer's approval is over. A wrong secret of ours,
  // a limit and a fault at HubSpot all look like a refusal, and are not theirs.
  const over = status < 500 && (said.error === 'invalid_grant' || said.status === 'BAD_REFRESH_TOKEN');
  throw new Trouble(over ? 'signed_out' : 'later', { reason: over ? 'signed_out' : '', said: why });
}
const keysIn = (said) => ({ access: said.access_token, refresh: said.refresh_token ?? '', until: Date.now() + (Number(said.expires_in) || 1800) * 1000 });

/**
 * One request to HubSpot's API. `by` is when whoever asks has to be done.
 * Answers what came back, or throws what it means for the queue.
 */
async function ask(id, method, path, body, { by = Date.now() + WITHIN_MS } = {}) {
  let key = '';
  for (const again of [false, true]) {
    key = await keyFor(id, key);
    const within = Math.min(WITHIN_MS, by - Date.now());
    if (within <= 0) throw new Trouble('later');
    let answer;
    try {
      answer = await post(reach(`${API}${path}`), body ? JSON.stringify(body) : '', { authorization: `Bearer ${key}` }, { read: READ, method, within });
    } catch (err) {
      throw new Trouble('later', { said: err.message });
    }
    const { status, headers, text } = answer;
    if (status >= 200 && status < 300) return json(text);
    // A key can be turned down before its time. A new one shows whether it was the key.
    if (status === 401 && !again) continue;
    const said = json(text);
    const why = `HubSpot answered ${status} ${[said.category, said.policyName].map(word).join(' ')}`.trim();
    if ([423, 429, 477].includes(status)) {
      const seconds = Number(headers['retry-after']) || (said.policyName === 'DAILY' ? 3600 : 10);
      throw new Trouble('wait', { seconds, said: why });
    }
    if (status === 401 || status >= 500 || status === 408) throw new Trouble('later', { said: why });
    throw Object.assign(new Trouble('refused', { reason: status === 403 ? 'no_permission' : 'refused', said: why }), { status });
  }
  throw new Trouble('later');
}

const digits = (n) => String(n ?? '').replace(/\D/g, '');
/** The same number, however it was typed there. */
const same = (theirs, ours) => {
  const d = digits(theirs).replace(/^(?:00|011)(?=\d{8,})/, '');
  return ours.length === 10 ? d.length >= 10 && d.length <= 11 && d.replace(/^1(?=\d{10}$)/, '') === ours : d === ours;
};

const owners = new Map(); // connection -> { at, list }
const OWNERS_MS = 3_600_000;

export default {
  id: 'hubspot',
  name: 'HubSpot',
  /** Three an account and second. HubSpot allows five searches, and other apps of theirs want some. */
  gapMs: 350,
  max: 1,
  help: 'https://developers.hubspot.com/docs/apps/developer-platform/build-apps/create-an-app',
  /** A CRM: it is told of whole calls, beside the person they were with (crm.js). */
  crm: true,

  authorizeUrl({ clientId, redirectUri, state }) {
    const query = new URLSearchParams({ client_id: clientId, scope: SCOPES.join(' '), redirect_uri: redirectUri, state });
    return reach(`https://app.hubspot.com/oauth/authorize?${query}`);
  },

  async redeem({ clientId, clientSecret, redirectUri, code }) {
    const said = await tokenRequest({ grant_type: 'authorization_code', client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, code });
    if (!said.refresh_token) throw new Error('HubSpot gave no refresh token');
    // Whose it is. Asked with the key itself, so that it is HubSpot's word and not an address's.
    const { status, text } = await post(
      reach(`${TOKENS}/introspect`),
      new URLSearchParams({ client_id: clientId, client_secret: clientSecret, token: said.access_token, token_type_hint: 'access_token' }).toString(),
      FORM,
      { read: READ },
    );
    const about = status === 200 ? json(text) : {};
    const hub = String(said.hub_id ?? about.hub_id ?? '');
    if (!/^\d+$/.test(hub)) throw new Error('HubSpot did not say which account it is');
    return { externalId: hub, externalName: `Account ${hub}`, name: String(about.hub_domain || `account ${hub}`).slice(0, 120), credential: JSON.stringify(keysIn(said)) };
  },

  renew: async ({ clientId, clientSecret, refresh }) =>
    keysIn(await tokenRequest({ grant_type: 'refresh_token', client_id: clientId, client_secret: clientSecret, refresh_token: refresh })),

  /** Gives the approval back. Our app stays in their list of apps until they take it out there. */
  revoke: (credential) => post(reach(`${API}/oauth/v1/refresh-tokens/${encodeURIComponent(JSON.parse(credential).refresh)}`), '', {}, { method: 'DELETE' }),

  /** The smallest thing that shows that we are let in and may read the people. */
  test: (c, o) => ask(c.id, 'GET', '/crm/owners/2026-09?limit=1', null, o),

  /**
   * The contacts with this number, five at most: [{ id, name, company, link }].
   * `number` is ten digits for +1 and otherwise all of them. HubSpot's search
   * finds a number wherever it is part of one, so what comes back is looked at.
   */
  async find(c, number, o) {
    const query = number.length === 10
      ? { query: number }
      : { filterGroups: ['phone', 'mobilephone'].map((propertyName) => ({ filters: [{ propertyName, operator: 'EQ', value: `+${number}` }] })) };
    const said = await ask(c.id, 'POST', '/crm/objects/2026-09/contacts/search', { ...query, properties: ['firstname', 'lastname', 'company', 'phone', 'mobilephone'], limit: 20 }, o);
    return (said.results ?? [])
      .filter(({ id, properties: p }) => /^\d+$/.test(id) && p && (same(p.phone, number) || same(p.mobilephone, number)))
      .slice(0, 5)
      .map(({ id, properties: p }) => ({
        id,
        name: [p.firstname, p.lastname].filter(Boolean).join(' '),
        company: p.company ?? '',
        link: `https://app.hubspot.com/contacts/${c.external_id}/record/0-1/${id}`,
      }));
  },

  async addContact(c, { name, number }, o) {
    const said = await ask(c.id, 'POST', '/crm/objects/2026-09/contacts', { properties: { firstname: name, phone: number } }, o);
    return { id: String(said.id), name, company: '', link: `https://app.hubspot.com/contacts/${c.external_id}/record/0-1/${said.id}` };
  },

  /** Whether an entry with this reference is there already, made at that moment. */
  async has(c, what, { at, ref }, o) {
    const property = WORDS_OF[what];
    const near = { propertyName: 'hs_timestamp', operator: 'BETWEEN', value: String(at - 1000), highValue: String(at + 1000) };
    const said = await ask(c.id, 'POST', `/crm/objects/2026-09/${what}/search`, { filterGroups: [{ filters: [near] }], properties: [property, 'hs_timestamp'], limit: 200 }, o);
    const exact = new RegExp(`${ref.replace(/[.]/g, '\\.')}(?![\\w.-]*\\w)`);
    return (said.results ?? []).some((r) => exact.test(r.properties?.[property] ?? ''));
  },

  /** `entry` is a whole call or a note, as crm.js writes it. */
  add(c, what, entry, o) {
    const properties = what === 'calls'
      ? {
          hs_timestamp: entry.at,
          hs_call_title: entry.title,
          hs_call_body: entry.body,
          hs_call_direction: entry.inbound ? 'INBOUND' : 'OUTBOUND',
          hs_call_status: entry.answered ? 'COMPLETED' : 'NO_ANSWER',
          hs_call_duration: String(entry.seconds * 1000),
          ...(entry.from && { hs_call_from_number: entry.from }),
          ...(entry.to && { hs_call_to_number: entry.to }),
        }
      : { hs_timestamp: entry.at, hs_note_body: entry.body };
    if (entry.owner) properties.hubspot_owner_id = entry.owner;
    const associations = entry.people.map((id) => ({ to: { id }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: TO_CONTACT[what] }] }));
    return ask(c.id, 'POST', `/crm/objects/2026-09/${what}`, { properties, associations }, o);
  },

  /** Whom an entry can belong to there: [{ id, name, email }]. Kept an hour. */
  async owners(c, { fresh = false, ...o } = {}) {
    const had = owners.get(c.id);
    if (had && !fresh && Date.now() - had.at < OWNERS_MS) return had.list;
    const list = [];
    let after = '';
    for (let page = 0; page < 50; page += 1) {
      const said = await ask(c.id, 'GET', `/crm/owners/2026-09?limit=100${after && `&after=${encodeURIComponent(after)}`}`, null, o);
      for (const p of said.results ?? []) {
        if (!p.archived) list.push({ id: String(p.id), name: [p.firstName, p.lastName].filter(Boolean).join(' '), email: String(p.email ?? '') });
      }
      after = said.paging?.next?.after ?? '';
      if (!after) break;
    }
    if (owners.size > 500) owners.clear();
    owners.set(c.id, { at: Date.now(), list });
    return list;
  },
};
