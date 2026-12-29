import { Trouble, post, reach } from '../http.js';
import { FORM, NONE, READ, answered, asker, givesKeys, holds, json, listIn, peopleKept, same } from '../rest.js';

/**
 * Zoho CRM, as far as this portal uses it: finding a contact or a lead by
 * telephone number, putting a call or a note beside them, and the list of the
 * people things can belong to there.
 *
 * Written from Zoho's own description, version 8 (zoho.com/crm/developer:
 * OAuth and its data centres, search, insert records, notes, COQL, users,
 * organization). What a person who connects it approves is SCOPES.
 *
 * A customer of theirs lives in one of Zoho's data centres, each with addresses
 * of its own. Zoho names it on the way back, beside addresses of it. Those are
 * not used: only the name is, and only if it is one of PLACES, so that no
 * address anybody writes there can send the client secret or a key anywhere
 * but to Zoho. China is not among them, because an approval that starts at
 * zoho.com does not reach it.
 */

const crm = (name) => `ZohoCRM.${name}`;
export const SCOPES = [
  ...['contacts.READ', 'contacts.CREATE', 'leads.READ', 'calls.READ', 'calls.CREATE', 'notes.READ', 'notes.CREATE'].map((m) => crm(`modules.${m}`)),
  crm('users.READ'), crm('org.READ'), crm('coql.READ'), 'ZohoSearch.securesearch.READ',
];

const zoho = (end) => ({ accounts: `https://accounts.zoho.${end}`, api: `https://www.zohoapis.${end}`, crm: `https://crm.zoho.${end}` });
const PLACES = new Map([
  ['us', zoho('com')], ['eu', zoho('eu')], ['in', zoho('in')], ['au', zoho('com.au')], ['jp', zoho('jp')], ['sa', zoho('sa')], ['uk', zoho('uk')], ['ae', zoho('ae')], ['sg', zoho('sg')],
  ['ca', { accounts: 'https://accounts.zohocloud.ca', api: 'https://www.zohoapis.ca', crm: 'https://crm.zohocloud.ca' }],
]);
const at = (place) => {
  const known = PLACES.get(place);
  if (!known) throw new Trouble('refused', { reason: 'refused', said: 'Not one of the data centres of Zoho we know' });
  return known;
};
/** Which data centre Zoho says the customer is in, by its name for it. */
function placeIn({ location, 'accounts-server': server } = {}) {
  if (location) return String(location);
  return [...PLACES].find(([, p]) => p.accounts === server)?.[0] ?? 'us';
}

async function tokenRequest(place, form) {
  const { status, text } = await post(reach(`${at(place).accounts}/oauth/v2/token`), new URLSearchParams(form).toString(), FORM, { read: READ });
  const said = json(text);
  // Zoho says no with a 200 as well.
  if (status === 200 && givesKeys(said)) return said;
  // Only this says that the customer's approval is over. "Access Denied" is
  // too many keys in ten minutes, and "invalid_client" is a secret of ours.
  const over = status < 500 && form.grant_type === 'refresh_token' && said.error === 'invalid_code';
  throw new Trouble(over ? 'signed_out' : 'later', { reason: over ? 'signed_out' : '', said: answered('Zoho CRM', status, said.error) });
}
const keysIn = (said) => ({ access: said.access_token, refresh: said.refresh_token ?? '', until: Date.now() + (Number(said.expires_in) || 3600) * 1000 });
const signed = (key) => ({ authorization: `Zoho-oauthtoken ${key}` });

/** What it says of a record is one step further in than what it says of a request. */
const saidOf = (said) => (Array.isArray(said.data) ? said.data[0] : said) ?? {};
const forbidden = (said) => ['OAUTH_SCOPE_MISMATCH', 'NO_PERMISSION'].includes(saidOf(said).code);
const ask = asker({
  name: 'Zoho CRM',
  base: (c) => `${at(c.place).api}/crm/v8`,
  signed,
  said: (said) => [saidOf(said).code, saidOf(said).details?.api_name],
  // The day's allowance and too many at once look the same.
  pause: (status, _said, headers) => (status === 429 ? Number(headers['retry-after']) || 60 : 0),
  // A 401 like that of a key that has run out, and a new one would not help.
  means: (_status, said) => (forbidden(said) ? { meaning: 'refused', reason: 'no_permission' } : null),
});

/** Makes one record and answers its id. An answer of 200 can still say no. */
async function make(c, module, record, o) {
  const said = await ask(c, 'POST', `/${module}`, { data: [record] }, o);
  const { code, details } = saidOf(said);
  if (code === 'SUCCESS' && /^\d+$/.test(details?.id)) return details.id;
  throw Object.assign(new Trouble(code ? 'refused' : 'later', { reason: forbidden(said) ? 'no_permission' : 'refused', said: answered('Zoho CRM', 200, code, details?.api_name) }), { answer: said });
}

/** What a search or a list found. Of nothing, Zoho says so with a 204 and no words. */
const rowsIn = (said, rows = said.data) => (said === NONE ? [] : listIn('Zoho CRM', rows));

/** Somebody is a contact or a lead, and the call has to say which. */
const personIn = (c, module, r) => ({
  id: `${module}/${r.id}`,
  name: String(r.Full_Name || [r.First_Name, r.Last_Name].filter(Boolean).join(' ')),
  company: String((module === 'Leads' ? r.Company : r.Account_Name?.name) ?? ''),
  link: `${at(c.place).crm}/crm/org${c.external_id}/tab/${module}/${r.id}`,
});
/** Every number of theirs, one that the customer added as well. An assistant's is somebody else's. */
const hasNumber = (r, number) => Object.entries(r).some(([field, value]) => /phone|mobile/i.test(field) && !/^Asst/.test(field) && typeof value === 'string' && same(value, number));
/** How a number may be written there, for the search that goes by what is written. Ten conditions are the most. */
const forms = (n) => (n.length === 10
  ? [n, `+1${n}`, `(${n.slice(0, 3)}) ${n.slice(3, 6)}-${n.slice(6)}`, `${n.slice(0, 3)}-${n.slice(3, 6)}-${n.slice(6)}`, `+1 ${n.slice(0, 3)}-${n.slice(3, 6)}-${n.slice(6)}`]
  : [`+${n}`, n, `00${n}`]);
const criteria = (n) => forms(n).flatMap((f) => ['Phone', 'Mobile'].map((field) => `(${field}:equals:${f.replace(/[(),]/g, '\\$&')})`)).join('or');

const iso = (ms) => `${new Date(ms).toISOString().slice(0, 19)}+00:00`;
/** Minutes and seconds, which is how Zoho shows it. Its description says hours and minutes. */
const lasted = (seconds) => [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, '0')).join(':');

function callOf(entry) {
  const [module, id] = entry.people[0]?.split('/') ?? [];
  const talked = Math.max(1, entry.answered ? entry.seconds : 0);
  return {
    Subject: entry.title.slice(0, 255),
    Call_Type: !entry.inbound ? 'Outbound' : entry.answered ? 'Inbound' : 'Missed',
    Call_Start_Time: iso(Date.parse(entry.at)),
    // Zoho takes no call of no length, so how long it really was is in the words as well.
    ...((entry.answered || !entry.inbound) && { Call_Duration: lasted(talked) }),
    ...(!entry.inbound && { Outbound_Call_Status: 'Completed' }),
    Description: [entry.talked && `Talked for ${entry.talked}.`, ...entry.lines].filter(Boolean).join('\n'),
    ...(module === 'Contacts' && { Who_Id: { id } }),
    ...(module === 'Leads' && { What_Id: { id }, $se_module: 'Leads' }),
    ...(entry.owner && { Owner: { id: entry.owner } }),
  };
}

export default {
  id: 'zoho',
  name: 'Zoho CRM',
  /** Zoho counts requests at one time and a day, not a second. A free one allows five at a time. */
  gapMs: 300,
  max: 1,
  help: 'https://api-console.zoho.com/',
  crm: true,
  /** A call has one contact or one lead. */
  onePerson: true,
  /** A note cannot be without somebody it is about. */
  besideSomebody: ['notes'],
  /** Every approval has keys of its own, also of two accounts for one Zoho. */
  ownApproval: true,

  /** Always there: Zoho sends whoever signs in on to their own data centre. */
  authorizeUrl({ clientId, redirectUri, state }) {
    const query = new URLSearchParams({ response_type: 'code', client_id: clientId, scope: SCOPES.join(','), redirect_uri: redirectUri, access_type: 'offline', prompt: 'consent', state });
    return reach(`${at('us').accounts}/oauth/v2/auth?${query}`);
  },

  /** `query` is what Zoho wrote on the way back. */
  async redeem({ clientId, clientSecret, redirectUri, code, query }) {
    const place = placeIn(query);
    const said = await tokenRequest(place, { grant_type: 'authorization_code', client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, code });
    if (!said.refresh_token) throw new Error('Zoho CRM gave no refresh token');
    const { status, text } = await post(reach(`${at(place).api}/crm/v8/org`), '', signed(said.access_token), { read: READ, method: 'GET' });
    const [org] = (status === 200 && json(text).org) || [];
    if (!/^\d+$/.test(org?.zgid)) throw new Error(`${answered('Zoho CRM', status, json(text).code)}, and not whose it is`);
    return {
      externalId: String(org.zgid), externalName: `Organization ${org.zgid}`, name: String(org.company_name || `organization ${org.zgid}`).slice(0, 120), place, credential: JSON.stringify(keysIn(said)),
    };
  },

  renew: async ({ clientId, clientSecret, refresh, place }) =>
    keysIn(await tokenRequest(place, { grant_type: 'refresh_token', client_id: clientId, client_secret: clientSecret, refresh_token: refresh })),

  /** Gives the approval back. */
  revoke: async (credential, { place }) => post(reach(`${at(place).accounts}/oauth/v2/token/revoke?${new URLSearchParams({ token: JSON.parse(credential).refresh })}`), '', {}),

  /** The smallest thing that shows that we are let in and may read the people. */
  test: async (c, o) => listIn('Zoho CRM', (await ask(c, 'GET', '/users?type=ActiveUsers&page=1&per_page=1', null, o)).users),

  /**
   * The contacts and then the leads with this number, five at most:
   * [{ id, name, company, link }]. Asked for as a telephone number first, and
   * if that finds nobody as it may be written there. Either finds more than
   * the number, so what comes back is looked at.
   */
  async find(c, number, o) {
    const among = async (module, query) => {
      const said = await ask(c, 'GET', `/${module}/search?${new URLSearchParams(query)}`, null, o);
      return rowsIn(said).filter((r) => /^\d+$/.test(r.id) && hasNumber(r, number)).map((r) => personIn(c, module, r));
    };
    for (const query of [{ phone: number }, { criteria: criteria(number) }]) {
      // Some companies have switched leads off, or taken a field out that the second question names.
      const unless = (err) => {
        if (err.meaning === 'refused') return [];
        throw err;
      };
      const contacts = among('Contacts', query);
      const found = (await Promise.all([query.phone ? contacts : contacts.catch(unless), among('Leads', query).catch(unless)])).flat();
      if (found.length) return found.slice(0, 5);
    }
    return [];
  },

  async addContact(c, { name, number }, o) {
    const id = await make(c, 'Contacts', { Last_Name: name.slice(0, 80), Phone: number }, o);
    return personIn(c, 'Contacts', { id, Last_Name: name });
  },

  /** Whether an entry with this reference is there already: a call by its moment, a note by whom it is about. */
  async has(c, what, { at: when, ref, who }, o) {
    if (what === 'calls') {
      const near = await ask(c, 'POST', '/coql', { select_query: `select id from Calls where Call_Start_Time between '${iso(when - 1000)}' and '${iso(when + 1000)}' limit 100` }, o);
      const ids = rowsIn(near).map((r) => String(r.id));
      if (!ids.length) return false;
      const said = await ask(c, 'GET', `/Calls?${new URLSearchParams({ ids: ids.join(','), fields: 'Description' })}`, null, o);
      return rowsIn(said).some((r) => holds(r.Description, ref));
    }
    for (const { id } of await who()) {
      const said = await ask(c, 'GET', `/${id}/Notes?${new URLSearchParams({ fields: 'Note_Content', sort_by: 'id', sort_order: 'desc', per_page: '200' })}`, null, o);
      if (rowsIn(said).some((r) => holds(r.Note_Content, ref))) return true;
    }
    return false;
  },

  /** `entry` is a whole call or a note, as crm.js writes it. */
  async add(c, what, entry, o) {
    if (what === 'notes') {
      const [module, id] = entry.people[0].split('/');
      return make(c, 'Notes', { Note_Title: entry.title, Note_Content: [entry.when, ...entry.lines].join('\n'), Parent_Id: { module: { api_name: module }, id }, ...(entry.owner && { Owner: { id: entry.owner } }) }, o);
    }
    const call = callOf(entry);
    try {
      return await make(c, 'Calls', call, o);
    } catch (err) {
      // Turned down for how the length is written: better the shortest one than no call. The words have it right.
      if (err.meaning !== 'refused' || saidOf(err.answer ?? {}).details?.api_name !== 'Call_Duration') throw err;
      return make(c, 'Calls', { ...call, Call_Duration: '00:01' }, o);
    }
  },

  /** Whom an entry can belong to there: [{ id, name, email }]. */
  owners: peopleKept(async (c, o) => {
    const list = [];
    for (let page = 1; page <= 25; page += 1) {
      const said = await ask(c, 'GET', `/users?type=ActiveUsers&page=${page}&per_page=200`, null, o);
      for (const u of rowsIn(said, said.users)) if (/^\d+$/.test(u.id)) list.push({ id: String(u.id), name: String(u.full_name ?? ''), email: String(u.email ?? '') });
      if (!said.info?.more_records) break;
    }
    return list;
  }),
};
