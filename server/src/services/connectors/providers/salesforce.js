import { Trouble, post, reach } from '../http.js';
import { FORM, READ, answered, asker, givesKeys, holds, json, listIn, peopleKept, same } from '../rest.js';

/**
 * Salesforce, as far as this portal uses it: finding a contact or a lead by
 * telephone number, putting a call or a text beside them as a completed task,
 * and the list of the people a task can belong to there.
 *
 * Written from Salesforce's own description, REST API version 68.0 (Winter
 * '27: parameterized search, query, sObject create, status codes), its object
 * reference (Task, TaskStatus, Organization), its OpenID Connect discovery
 * documents at login.salesforce.com and test.salesforce.com (the authorize,
 * token and revoke addresses, and S256 as the only proof key), and its Mobile
 * SDK guide (scopes, the identity URL). What a person who connects it approves
 * is SCOPES.
 *
 * Every customer of theirs has an address of their own, and Salesforce names
 * it on the way back (`instance_url`). That is the one address here that comes
 * from somebody else, so it is believed only if it is one of Salesforce's own
 * forms, and only its host name is kept: whatever else it says, nothing is
 * ever sent anywhere but to Salesforce. Where the person signs in is kept the
 * same way, so a secret of ours goes only to login.salesforce.com,
 * test.salesforce.com or the customer's own My Domain there.
 */

export const SCOPES = ['api', 'refresh_token'];
const VERSION = 'v68.0';

const PRODUCTION = 'login.salesforce.com';
const SANDBOX = 'test.salesforce.com';
/** A My Domain: acme, acme--uat.sandbox, acme-dev-ed.develop and the like, at my.salesforce.com. */
const MY_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?(?:\.(?:sandbox|develop|scratch|demo|patch|trailblaze))?\.my\.salesforce\.com$/;
/** What an organization was at before My Domain was everybody's: na12.salesforce.com. */
const OLD_INSTANCE = /^[a-z]{2,3}\d{1,4}\.salesforce\.com$/;

const where = (said) => new Trouble('refused', { reason: 'refused', said });
const signInAt = (host) => {
  if (host === PRODUCTION || host === SANDBOX || MY_DOMAIN.test(host)) return host;
  throw where('Not a place to sign in to Salesforce');
};
const instanceAt = (host) => {
  if (MY_DOMAIN.test(host) || OLD_INSTANCE.test(host)) return host;
  throw where('Not an address of Salesforce');
};
/** connections.place is "where they sign in|where their data is", two host names. */
const parts = (place) => {
  const [login = '', instance = ''] = String(place ?? '').split('|');
  return { login: signInAt(login), instance: instance && instanceAt(instance) };
};
const dataOf = (place) => {
  const { instance } = parts(place);
  if (!instance) throw where('Not an address of Salesforce');
  return instance;
};

/**
 * The host name in what Salesforce says is the customer's address, or a
 * refusal. Only `https://host` with nothing else, a path of / at most.
 */
function instanceIn(said) {
  if (typeof said !== 'string') throw where('Salesforce named no address');
  let url;
  try {
    url = new URL(said);
  } catch {
    throw where('Salesforce named no address');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !['', '/'].includes(url.pathname) || url.search || url.hash) throw where('Not an address of Salesforce');
  return instanceAt(url.hostname);
}

async function tokenRequest(login, form) {
  const { status, text } = await post(reach(`https://${signInAt(login)}/services/oauth2/token`), new URLSearchParams(form).toString(), FORM, { read: READ });
  const said = json(text);
  if (status === 200 && givesKeys(said)) return said;
  // Only these say that the customer's approval is over: taken back or run out,
  // the person who gave it switched off, or the organization gone. A wrong
  // secret of ours, a limit and a fault there are not theirs.
  const over = status < 500 && ['invalid_grant', 'inactive_user', 'inactive_org'].includes(said.error);
  throw new Trouble(over ? 'signed_out' : 'later', { reason: over ? 'signed_out' : '', said: answered('Salesforce', status, said.error) });
}
/**
 * Salesforce does not say how long a key works: that is each organization's
 * own setting, two hours unless it was changed and never less than fifteen
 * minutes. Half an hour is assumed, and one turned down sooner is replaced at
 * once by the next (rest.js), so a shorter one costs a request and no call.
 */
const KEY_MS = 30 * 60_000;
const keysIn = (said) => ({ access: said.access_token, refresh: said.refresh_token ?? '', until: Date.now() + KEY_MS });

/** What it says of a request is a list of errors with a code each. */
const errorOf = (said) => (Array.isArray(said) ? said[0] : said) ?? {};
const ID = /^[A-Za-z0-9]{18}$/;
const ask = asker({
  name: 'Salesforce',
  base: (c) => `https://${dataOf(c.place)}/services/data/${VERSION}`,
  said: (said) => [errorOf(said).errorCode],
  // The organization's requests for the last 24 hours are used up: an hour, then again.
  pause: (status, said, headers) => (status === 403 && errorOf(said).errorCode === 'REQUEST_LIMIT_EXCEEDED' ? 3600 : status === 429 ? Number(headers['retry-after']) || 60 : 0),
});

/** What was made there, by its id. Salesforce always answers with the long one. */
function madeThere(said) {
  if (said?.success === true && ID.test(said.id)) return said.id;
  throw new Trouble('later', { said: 'Salesforce answered without saying what it made' });
}
const rowsOf = (said) => listIn('Salesforce', said.records);
const query = (c, soql, o) => ask(c, 'GET', `/query?${new URLSearchParams({ q: soql })}`, null, o);
/** A value in SOQL. Ours are ids and references, but they are quoted all the same. */
const quoted = (value) => `'${String(value).replace(/[\\']/g, '\\$&').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}'`;

const NUMBERS = ['Phone', 'MobilePhone', 'HomePhone', 'OtherPhone'];
/** Every number of theirs. An assistant's is somebody else's, and a fax is no phone. */
const hasNumber = (r, number) => NUMBERS.some((field) => typeof r[field] === 'string' && same(r[field], number));
const personIn = (c, r) => ({
  id: r.Id,
  name: String(r.Name ?? ''),
  company: String((r.attributes?.type === 'Lead' ? r.Company : r.Account?.Name) ?? ''),
  // The short way to a record there, which opens it in whichever view they use.
  link: `https://${dataOf(c.place)}/${r.Id}`,
});

const DISPOSITION = { answered: 'Answered', missed: 'Missed', voicemail: 'Voicemail left' };
/** The fields of a task that are for calls, which an organization may not have. */
const CALL_FIELDS = ['CallType', 'CallDurationInSeconds', 'CallDisposition', 'CallObject'];

/** Which status is a done one there: each organization names its own, and an open task would be on somebody's list of things to do. */
const closed = new Map(); // connection -> { at, status }
async function doneStatus(c, o) {
  const had = closed.get(c.id);
  if (had && Date.now() - had.at < 3_600_000) return had.status;
  const [row] = rowsOf(await query(c, 'SELECT ApiName FROM TaskStatus WHERE IsClosed = true ORDER BY SortOrder LIMIT 1', o));
  const status = typeof row?.ApiName === 'string' && row.ApiName ? row.ApiName : 'Completed';
  if (closed.size > 500) closed.clear();
  closed.set(c.id, { at: Date.now(), status });
  return status;
}

export default {
  id: 'salesforce',
  name: 'Salesforce',
  /** Salesforce counts requests a day for each organization, not a second. */
  gapMs: 200,
  max: 1,
  help: 'https://help.salesforce.com/s/articleView?id=sf.remoteaccess_oauth_web_server_flow.htm&type=5',
  crm: true,
  /** A task is with one contact or one lead. */
  onePerson: true,
  /** A text is looked for there by whom it is with, so it is written only beside somebody. */
  besideSomebody: ['notes'],
  /** Every approval has keys of its own, also of two accounts for one organization. */
  ownApproval: true,
  /** With a proof key: the code alone, wherever it is seen on the way back, is of no use. */
  pkce: true,
  /** An organization can make an approval nobody uses run out. */
  keepAliveMs: 5 * 86_400_000,

  /**
   * Where the person signs in: production, a sandbox, or the address of the
   * organization's own My Domain, as they type it or as a page there shows it.
   * '' for anything else. A place that was kept is where it signed in.
   */
  placeOf(typed) {
    let t = String(typed ?? '').trim().toLowerCase().split('|')[0];
    if (['production', 'login', PRODUCTION].includes(t)) return PRODUCTION;
    if (['sandbox', 'test', SANDBOX].includes(t)) return SANDBOX;
    t = t.replace(/^https:\/\//, '').replace(/\/.*$/, '').replace(/\.lightning\.force\.com$/, '.my.salesforce.com');
    if (!t.includes('.')) t = `${t}.my.salesforce.com`;
    return MY_DOMAIN.test(t) ? t : '';
  },
  placeProblem: 'Production, Sandbox, or your My Domain, as in yourcompany.my.salesforce.com',
  /** What the page offers before anything is typed. */
  placeChoices: [{ value: 'production', label: 'Production' }, { value: 'sandbox', label: 'Sandbox' }],

  authorizeUrl({ clientId, redirectUri, state, place, challenge }) {
    const query = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: SCOPES.join(' '), state, code_challenge: challenge, code_challenge_method: 'S256' });
    return reach(`https://${signInAt(place)}/services/oauth2/authorize?${query}`);
  },

  /** `place` is where they signed in, as it was before they went. Nothing on the way back changes it. */
  async redeem({ clientId, clientSecret, redirectUri, code, place, verifier }) {
    const login = signInAt(place);
    const said = await tokenRequest(login, { grant_type: 'authorization_code', code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, code_verifier: verifier });
    if (!said.refresh_token) throw new Error('Salesforce gave no refresh token: the app has to be allowed to "Perform requests at any time"');
    let instance;
    try {
      instance = instanceIn(said.instance_url);
    } catch (err) {
      // Given back where it came from, which is ours to know.
      post(reach(`https://${login}/services/oauth2/revoke`), new URLSearchParams({ token: said.refresh_token }).toString(), FORM).catch(() => {});
      throw err;
    }
    // Whose it is, asked with the key of it, so that it is Salesforce's word and not an address's.
    const { status, text } = await post(
      reach(`https://${instance}/services/data/${VERSION}/query?${new URLSearchParams({ q: 'SELECT Id, Name, IsSandbox FROM Organization' })}`),
      '',
      { authorization: `Bearer ${said.access_token}` },
      { read: READ, method: 'GET' },
    );
    const [org] = (status === 200 && json(text).records) || [];
    const named = /\/id\/(00D[A-Za-z0-9]{12,15})\//.exec(String(said.id ?? ''))?.[1] ?? '';
    if (!ID.test(org?.Id) || !org.Id.startsWith('00D') || (named && named.slice(0, 15) !== org.Id.slice(0, 15))) {
      throw new Error(`${answered('Salesforce', status, errorOf(json(text)).errorCode)}, and not whose it is`);
    }
    return {
      externalId: org.Id, externalName: `Organization ${org.Id}${org.IsSandbox ? ', a sandbox' : ''}`, name: String(org.Name || `organization ${org.Id}`).slice(0, 120), place: `${login}|${instance}`, credential: JSON.stringify(keysIn(said)),
    };
  },

  renew: async ({ clientId, clientSecret, refresh, place }) =>
    keysIn(await tokenRequest(parts(place).login, { grant_type: 'refresh_token', client_id: clientId, client_secret: clientSecret, refresh_token: refresh })),

  /** Gives the approval back: with the refresh token, every key it gave goes too. */
  revoke: async (credential, { place }) => post(reach(`https://${parts(place).login}/services/oauth2/revoke`), new URLSearchParams({ token: JSON.parse(credential).refresh }).toString(), FORM),

  /** The smallest thing that shows that we are let in and may read the people. */
  test: async (c, o) => rowsOf(await query(c, 'SELECT Id FROM User WHERE IsActive = true LIMIT 1', o)),

  /**
   * The contacts and then the leads with this number, five at most:
   * [{ id, name, company, link }]. Salesforce's search finds more than the
   * number, so what comes back is looked at. A lead that became a contact is
   * that contact.
   */
  async find(c, number, o) {
    const search = new URLSearchParams([
      ['q', number], ['in', 'PHONE'], ['sobject', 'Contact'], ['sobject', 'Lead'],
      ['Contact.fields', `Id,Name,${NUMBERS.join(',')},Account.Name`], ['Contact.limit', '20'],
      ['Lead.fields', 'Id,Name,Company,Phone,MobilePhone'], ['Lead.where', 'IsConverted = false'], ['Lead.limit', '20'],
    ]);
    const found = listIn('Salesforce', (await ask(c, 'GET', `/parameterizedSearch/?${search}`, null, o)).searchRecords)
      .filter((r) => ID.test(r.Id) && ['Contact', 'Lead'].includes(r.attributes?.type) && hasNumber(r, number));
    return [...found.filter((r) => r.attributes.type === 'Contact'), ...found.filter((r) => r.attributes.type === 'Lead')].slice(0, 5).map((r) => personIn(c, r));
  },

  async addContact(c, { name, number }, o) {
    const id = madeThere(await ask(c, 'POST', '/sobjects/Contact', { LastName: name.slice(0, 80), Phone: number }, o));
    return personIn(c, { Id: id, Name: name, attributes: { type: 'Contact' } });
  },

  /** Whether a task with this reference is there already: a call by its reference, a text by whom it is with. */
  async has(c, what, { ref, who }, o) {
    if (what === 'calls') return rowsOf(await query(c, `SELECT Id FROM Task WHERE CallObject = ${quoted(ref)} LIMIT 1`, o)).length > 0;
    for (const { id } of await who()) {
      if (!ID.test(id)) continue;
      const said = await query(c, `SELECT Description FROM Task WHERE WhoId = ${quoted(id)} AND TaskSubtype = 'Task' ORDER BY CreatedDate DESC LIMIT 200`, o);
      if (rowsOf(said).some((r) => holds(r.Description, ref))) return true;
    }
    return false;
  },

  /**
   * `entry` is a whole call or a text, as crm.js writes it. Either is a task
   * that is done, on the day it happened, beside whoever it was with. A call is
   * one of their calls, with our reference where Salesforce keeps what a
   * telephone system calls it.
   */
  async add(c, what, entry, o) {
    const task = {
      Subject: entry.title.slice(0, 255),
      Status: await doneStatus(c, o),
      ActivityDate: entry.day,
      Description: [`${entry.when}${entry.talked && `, ${entry.talked}`}.`, ...entry.lines].join('\n').slice(0, 32_000),
      TaskSubtype: what === 'calls' ? 'Call' : 'Task',
      ...(entry.people.length && { WhoId: entry.people[0] }),
      ...(entry.owner && { OwnerId: entry.owner }),
    };
    if (what !== 'calls') return madeThere(await ask(c, 'POST', '/sobjects/Task', task, o));
    const call = {
      ...task,
      CallType: entry.inbound ? 'Inbound' : 'Outbound',
      CallDurationInSeconds: entry.answered ? entry.seconds : 0,
      CallDisposition: entry.kind === 'outbound' ? (entry.answered ? 'Answered' : 'No answer') : DISPOSITION[entry.kind],
      CallObject: entry.ref,
    };
    try {
      return madeThere(await ask(c, 'POST', '/sobjects/Task', call, o));
    } catch (err) {
      // An organization without Salesforce's call centre may have no fields for calls. The words have it all.
      // It names the field in `fields`, or only in its message: "No such column 'CallType' on sobject of type Task".
      const { errorCode, fields, message } = errorOf(err.answer ?? {});
      const named = [...(Array.isArray(fields) ? fields : []), ...[...String(message ?? '').matchAll(/'(\w+)'/g)].map((m) => m[1])];
      if (err.meaning !== 'refused' || !/^INVALID_FIELD/.test(errorCode ?? '') || !named.some((f) => CALL_FIELDS.includes(f))) throw err;
      return madeThere(await ask(c, 'POST', '/sobjects/Task', task, o));
    }
  },

  /** Whom a task can belong to there: [{ id, name, email }]. Kept an hour. */
  owners: peopleKept(async (c, o) => {
    const list = [];
    let after = '';
    for (let page = 0; page < 25; page += 1) {
      const said = await query(c, `SELECT Id, Name, Email FROM User WHERE IsActive = true AND UserType = 'Standard'${after && ` AND Id > ${quoted(after)}`} ORDER BY Id LIMIT 2000`, o);
      const rows = rowsOf(said).filter((u) => ID.test(u.Id));
      for (const u of rows) list.push({ id: u.Id, name: String(u.Name ?? ''), email: String(u.Email ?? '') });
      if (rows.length < 2000) break;
      after = rows.at(-1).Id;
    }
    return list;
  }),
};
