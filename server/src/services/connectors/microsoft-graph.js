import { EventEmitter } from 'node:events';
import { db } from '../../db/index.js';
import { decrypt } from '../../lib/secrets.js';
import { Trouble, post, reach } from './http.js';
import { FORM, READ, json, word } from './rest.js';

/**
 * How this portal asks Microsoft, for the presence of a customer's people in
 * Teams (microsoft.js): with the platform's own registration, a key for one
 * customer's organization at a time, and no key of the customer's at all.
 *
 * Written from Microsoft's own pages: "Microsoft identity platform and the
 * OAuth 2.0 client credentials flow" (the key, and admin consent), "presence:
 * setPresence" and "presence: clearPresence", "List users", and "Microsoft
 * Graph service-specific throttling limits".
 *
 * A key lasts about an hour and is kept in memory only. Nothing of a customer
 * is stored but which organization it is, which Microsoft's token endpoint said at sign-in.
 */

export const LOGIN = 'https://login.microsoftonline.com';
export const GRAPH = 'https://graph.microsoft.com/v1.0';
export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WITHIN_MS = 8_000;

/** Says 'gone' with an organization whose connection was taken away here, so that nothing more is shown for it. */
export const microsoftEvents = new EventEmitter();

/** The platform's registration, while it is switched on: { clientId, clientSecret }, or null. */
export function operatorApp() {
  const row = db.prepare("SELECT client_id, client_secret FROM connector_apps WHERE provider = 'microsoft' AND tenant_id IS NULL AND enabled = 1").get();
  if (!row?.client_id || !row.client_secret) return null;
  try {
    return { clientId: row.client_id, clientSecret: decrypt(row.client_secret) };
  } catch {
    return null;
  }
}

const keys = new Map(); // organization -> { access, until, of }

/** Forgets the key for one organization, which was refused or is no longer wanted. */
export const forget = (tenant) => keys.delete(String(tenant).toLowerCase());

/**
 * The answers Microsoft gives when the organization has not granted, or no
 * longer grants, this portal what it asks: an administrator there has to
 * grant it again. Anything else is ours, or a moment's.
 */
const NOT_GRANTED = new Set([65001, 700016, 7000229, 90002, 500011, 50020, 53003, 700024]);

const asking = new Map(); // organization and registration -> the request for a key under way

/**
 * A key for the organization. Whoever needs one while it is being asked for
 * waits for that answer: everybody on a call at once would otherwise ask
 * Microsoft for a key each.
 */
function keyFor(app, tenant, by) {
  const org = String(tenant).toLowerCase();
  const had = keys.get(org);
  if (had && had.of === app.clientId && had.until > Date.now() + 60_000) return Promise.resolve(had.access);
  const one = `${org} ${app.clientId}`;
  if (!asking.has(one)) asking.set(one, askForKey(app, org, by).finally(() => asking.delete(one)));
  return asking.get(one);
}

async function askForKey(app, org, by) {
  const within = Math.min(WITHIN_MS, by - Date.now());
  if (within <= 0) throw new Trouble('later', { said: 'No time left' });
  let answer;
  try {
    answer = await post(
      reach(`${LOGIN}/${encodeURIComponent(org)}/oauth2/v2.0/token`),
      new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }).toString(),
      FORM,
      { read: READ, within },
    );
  } catch (err) {
    throw new Trouble('later', { said: `Microsoft's sign-in did not answer: ${err.message}` });
  }
  const said = json(answer.text);
  if (answer.status === 200 && typeof said.access_token === 'string' && /^[\x21-\x7e]+$/.test(said.access_token)) {
    keys.set(org, { access: said.access_token, of: app.clientId, until: Date.now() + Math.min(Number(said.expires_in) || 3599, 86_400) * 1000 });
    return said.access_token;
  }
  const why = `Microsoft's sign-in answered ${answer.status} ${word(said.error)}`.trim();
  if (answer.status === 429 || answer.status === 503) throw new Trouble('wait', { seconds: Number(answer.headers['retry-after']) || 60, said: why });
  const codes = Array.isArray(said.error_codes) ? said.error_codes.map(Number) : [];
  // A secret that is wrong or has run out is the platform's, not the customer's to mend.
  if (said.error === 'invalid_client' && !codes.some((n) => NOT_GRANTED.has(n))) throw new Trouble('later', { reason: 'our_secret', said: why });
  if (answer.status >= 400 && answer.status < 500 && (codes.some((n) => NOT_GRANTED.has(n)) || ['unauthorized_client', 'invalid_grant', 'invalid_request'].includes(said.error))) {
    throw new Trouble('signed_out', { reason: 'signed_out', said: why });
  }
  throw new Trouble('later', { said: why });
}

/**
 * One request to Microsoft Graph for one organization. Answers what it said,
 * or throws a Trouble: wait (with seconds, as Microsoft asked), signed_out
 * (the organization does not let us in any more), refused (with `status`) or
 * later. `by` is when whoever asks has to be done.
 */
export async function graph(tenant, method, path, body = null, { by = Date.now() + WITHIN_MS, app = operatorApp() } = {}) {
  if (!app) throw new Trouble('later', { said: 'The platform has no Microsoft registration switched on' });
  if (!GUID.test(String(tenant))) throw new Trouble('refused', { said: 'Not an organization' });
  for (const again of [false, true]) {
    const key = await keyFor(app, tenant, by);
    const within = Math.min(WITHIN_MS, by - Date.now());
    if (within <= 0) throw new Trouble('later', { said: 'No time left' });
    let answer;
    try {
      answer = await post(reach(`${GRAPH}${path}`), body ? JSON.stringify(body) : '', { authorization: `Bearer ${key}` }, { read: READ, method, within });
    } catch (err) {
      throw new Trouble('later', { said: `Microsoft Graph did not answer: ${err.message}` });
    }
    const { status, headers, text } = answer;
    if (status >= 200 && status < 300) return json(text);
    const said = json(text);
    const why = `Microsoft Graph answered ${status} ${word(said.error?.code)}`.trim();
    // A key can be turned down before its time. A new one shows whether it was the key.
    if (status === 401 && !again) {
      forget(tenant);
      continue;
    }
    if (status === 429 || status === 503 || status === 504) throw new Trouble('wait', { seconds: Number(headers['retry-after']) || 30, said: why });
    // The permission was taken back there.
    if (status === 401 || (status === 403 && /Authorization_RequestDenied|Forbidden|AccessDenied/i.test(String(said.error?.code ?? '')))) {
      throw Object.assign(new Trouble('signed_out', { reason: 'no_permission', said: why }), { status });
    }
    if (status >= 500 || status === 408) throw new Trouble('later', { said: why });
    throw Object.assign(new Trouble('refused', { reason: status === 404 ? 'not_found' : 'refused', said: why }), { status });
  }
  throw new Trouble('later');
}

/** The next page Microsoft named, as a path below GRAPH, or '' when it is not one of Graph's own. */
export function nextPage(link) {
  const at = String(link ?? '');
  return at.startsWith(`${GRAPH}/`) ? at.slice(GRAPH.length) : '';
}
