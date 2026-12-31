import { db } from '../../db/index.js';
import { HttpError } from '../../lib/http.js';
import { unchecked } from '../../lib/integration-access.js';
import { carriesPhi } from '../../lib/phi.js';
import { decrypt, encrypt } from '../../lib/secrets.js';
import { noticeOfConnectionStopped } from '../account-notices.js';
import { CRM_NOTICES, UNKNOWN } from './crm.js';
import google from './google.js';
import microsoftCalendar from './microsoft-calendar.js';
import hubspot from './providers/hubspot.js';
import microsoft from './providers/microsoft.js';
import salesforce from './providers/salesforce.js';
import slack from './providers/slack.js';
import zendesk from './providers/zendesk.js';
import zoho from './providers/zoho.js';

/**
 * Connected services: an account's calls, told to a service it uses itself.
 *
 * A service is a file in providers/. The platform's owner registers this
 * portal there once and saves what it is given (connector_apps); until then
 * nothing about it is shown to anybody else. An account's administrator then
 * connects their own place there (connections), and what happens on the
 * account is sent to it from a queue (jobs.js, notices.js).
 */

export const PROVIDERS = { slack, hubspot, zoho, zendesk, salesforce, microsoft };

/**
 * A person's own calendar (../calendars.js). Registered by the owner like the
 * others, but connected by each person for themselves, so in none of the lists
 * above: nothing that goes through an account's connections ever meets one.
 */
export const CALENDARS = { google_calendar: google, microsoft_calendar: microsoftCalendar };
const serviceOf = (id) => PROVIDERS[id] ?? CALENDARS[id];

/** One the owner can register: a connected service or a calendar. */
export function appNamed(id) {
  if (!Object.hasOwn(PROVIDERS, id) && !Object.hasOwn(CALENDARS, id)) throw new HttpError(404, 'There is no such service');
  return serviceOf(id);
}

/** What can be told, as the page lists it. */
export const NOTICES = [
  { key: 'missed', label: 'Missed calls', hint: 'Somebody outside rang, nobody answered and no message was left. Up to two minutes after the call.' },
  { key: 'voicemail', label: 'Voicemail', hint: 'Who left a message, in which mailbox and how long it is. Not the message.' },
  { key: 'text', label: 'Texts', hint: 'Who sent a text to one of your numbers. Not the words.' },
  { key: 'fax', label: 'Faxes', hint: 'Who sent it and how many pages. Not the fax.' },
];
export const KINDS = NOTICES.map((n) => n.key);
/** The same for a CRM, which is told of whole calls; and none for a service that is told of nothing. */
export const noticesOf = (provider) => PROVIDERS[provider]?.notices ?? (PROVIDERS[provider]?.crm ? CRM_NOTICES : NOTICES);
export const kindsOf = (provider) => noticesOf(provider).map((n) => n.key);

export function providerNamed(id) {
  if (!Object.hasOwn(PROVIDERS, id)) throw new HttpError(404, 'There is no such service');
  return PROVIDERS[id];
}

// ------------------------------------------------------- the owner's side ---

const base = () => String(process.env.PUBLIC_BASE_URL ?? '').replace(/\/+$/, '');
export const redirectAddress = () => (base() ? `${base()}/api/connectors/callback` : '');
export const portalAddress = base;

const appRow = (id) => db.prepare('SELECT * FROM connector_apps WHERE provider = ? AND tenant_id IS NULL').get(id);

/** Whether customers are offered it: registered, and switched on. */
export function offered(id) {
  const app = appRow(id);
  return Boolean(app?.enabled && app.client_id && app.client_secret);
}

/** What signs this portal in at the service. For the moment it is needed, and never for an answer. */
export function appFor(id) {
  if (!offered(id)) throw new HttpError(409, `${serviceOf(id).name} is not available here at the moment.`);
  const app = appRow(id);
  return { clientId: app.client_id, clientSecret: decrypt(app.client_secret) };
}

/** As the owner's page shows it. The secret is never in it, only that there is one. */
export function shownApp(id) {
  const app = appRow(id);
  const count = db
    .prepare(`SELECT COUNT(DISTINCT tenant_id) AS accounts, COUNT(DISTINCT CASE WHEN status != 'ok' THEN tenant_id END) AS stopped FROM ${CALENDARS[id] ? 'calendar_connections' : 'connections'} WHERE provider = ?`)
    .get(id);
  return {
    provider: id,
    name: serviceOf(id).name,
    enabled: Boolean(app?.enabled),
    client_id: app?.client_id ?? '',
    has_secret: Boolean(app?.client_secret),
    offered: offered(id),
    redirect_address: redirectAddress(),
    help: serviceOf(id).help,
    ...(CALENDARS[id] && { calendar: true }),
    ...count,
  };
}

/** Saves what the owner typed. An empty secret keeps the one there is, but not for another client ID. */
export function saveApp(id, { enabled, client_id: clientId, client_secret: secret = '' }, by) {
  const was = appRow(id);
  const same = was && was.client_id === clientId;
  const kept = secret ? encrypt(secret) : same ? was.client_secret : '';
  if (enabled && !clientId) throw new HttpError(422, 'Validation failed', { client_id: 'The client ID, from the page of your app' });
  const wrongId = clientId && serviceOf(id).clientIdProblem?.(clientId);
  if (wrongId) throw new HttpError(422, 'Validation failed', { client_id: wrongId });
  if (enabled && !kept) {
    throw new HttpError(422, 'Validation failed', { client_secret: was?.client_secret ? 'The secret of this other app' : 'The client secret, from the page of your app' });
  }
  if (was) {
    db.prepare("UPDATE connector_apps SET client_id = ?, client_secret = ?, enabled = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
      .run(clientId, kept, enabled ? 1 : 0, by, was.id);
  } else {
    db.prepare('INSERT INTO connector_apps (provider, client_id, client_secret, enabled, updated_by) VALUES (?, ?, ?, ?, ?)')
      .run(id, clientId, kept, enabled ? 1 : 0, by);
  }
  return shownApp(id);
}

// ----------------------------------------------------- an account's side ---

/** What it is told of, and for which lines: null is all of them. For a CRM, how as well. */
export function settingsOf(c) {
  const { events = [], lines = null, crm = {}, presence = false } = JSON.parse(c.settings || '{}');
  return {
    // Whether "In a call" is shown in Teams (microsoft.js). Off until somebody ticks it.
    ...(PROVIDERS[c.provider]?.presence && { presence: presence === true }),
    events: kindsOf(c.provider).filter((k) => events.includes(k)),
    lines: lines && { dids: lines.dids ?? [], extensions: lines.extensions ?? [] },
    ...(PROVIDERS[c.provider]?.crm && {
      crm: { unknown: UNKNOWN.includes(crm.unknown) ? crm.unknown : 'skip', recording_link: Boolean(crm.recording_link), words: Boolean(crm.words) },
    }),
  };
}

const waitingFor = (id) => db.prepare("SELECT COUNT(*) AS n FROM connector_jobs WHERE connection_id = ? AND status IN ('pending', 'sending')").get(id).n;

/** As the account's page shows it. What opens it is not in it. */
export function shownConnection(c) {
  return {
    id: c.id,
    provider: c.provider,
    service: PROVIDERS[c.provider]?.name ?? c.provider,
    name: c.name,
    company: c.external_name,
    // To connect it again without typing it.
    ...(PROVIDERS[c.provider]?.placeOf && { place: c.place }),
    ...settingsOf(c),
    // Where they are not the ones every service is offered.
    ...(PROVIDERS[c.provider]?.crm && { notices: CRM_NOTICES }),
    // Switched off by the owner of the platform: kept, and nothing is sent.
    status: c.status === 'ok' && !offered(c.provider) ? 'off' : c.status,
    status_reason: c.status_reason,
    status_at: c.status_at,
    waiting: waitingFor(c.id),
    not_answering: c.failures > 0,
    dropped: c.dropped,
    last_ok_at: c.last_ok_at,
    connected_by: c.connected_by,
    created_at: c.created_at,
  };
}

export const connectionsOf = (tenantId) =>
  db.prepare('SELECT * FROM connections WHERE tenant_id = ? ORDER BY id').all(tenantId).map(shownConnection);

export function connectionOf(tenantId, id) {
  const c = db.prepare('SELECT * FROM connections WHERE id = ? AND tenant_id = ?').get(Number(id), tenantId);
  if (!c) throw new HttpError(404, 'That connection is not there any more');
  return c;
}

export function assertRoom(tenantId, provider) {
  const { max, name, crm } = PROVIDERS[provider];
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM connections WHERE tenant_id = ? AND provider = ?').get(tenantId, provider);
  if (n >= max && crm) throw new HttpError(409, `Another ${name} account is connected. Disconnect it first.`);
  if (n >= max) throw new HttpError(409, `An account can have ${max} ${name} channels. Disconnect one you no longer use first.`);
}

/** Everything but texts, or what the service itself says, until somebody chooses otherwise. */
const atFirst = (provider) => JSON.stringify({ events: PROVIDERS[provider].atFirst ?? kindsOf(provider).filter((k) => k !== 'text'), lines: null });

/**
 * A place that was just connected. The same one again takes the place of what
 * was there and keeps its settings: that is how one that stopped is mended.
 */
export function connect(o) {
  const { old, ...made } = connected(o);
  // The approval it had before, where the new one is not the same again.
  if (old && PROVIDERS[o.provider].ownApproval) giveBack(old);
  return made;
}

function connected({ tenantId, provider, externalId = '', externalName = '', name, credential, place = '', by }) {
  return db.transaction(() => {
    const was = externalId && db.prepare('SELECT * FROM connections WHERE tenant_id = ? AND provider = ? AND external_id = ?').get(tenantId, provider, externalId);
    if (was) {
      // Whoever is renewing the old key at this moment does not write over it (tokens.js).
      db.prepare("UPDATE connections SET credential = ?, name = ?, external_name = ?, place = ?, connected_by = ?, lease_until = 0, lease_by = '' WHERE id = ?")
        .run(encrypt(credential), name, externalName, place, by, was.id);
      if (was.status === 'stopped') workingAgain(was.id);
      else goOn(was.id);
      return { connection: connectionOf(tenantId, was.id), again: true, old: was };
    }
    // Whose presence is written is decided by the organization, so it can be only one account's.
    if (PROVIDERS[provider].oneAccount && externalId && db.prepare('SELECT 1 FROM connections WHERE provider = ? AND external_id = ? AND tenant_id != ?').get(provider, externalId, tenantId)) {
      throw Object.assign(new HttpError(409, `That ${PROVIDERS[provider].name} organization is connected to another account here.`), { taken: true });
    }
    assertRoom(tenantId, provider);
    const id = db
      .prepare('INSERT INTO connections (tenant_id, provider, external_id, external_name, name, credential, place, settings, connected_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(tenantId, provider, externalId, externalName, name, encrypt(credential), place, atFirst(provider), by).lastInsertRowid;
    return { connection: connectionOf(tenantId, id), again: false };
  })();
}

/** From now on, and nothing of what happened while it was stopped. */
export function workingAgain(id) {
  db.prepare(
    `UPDATE connections SET status = 'ok', status_reason = '', status_at = datetime('now'), told_since = datetime('now'),
       failures = 0, blocked_until = 0, dropped = 0 WHERE id = ?`,
  ).run(id);
}

/** From where it was: what waited is sent now. */
export function goOn(id) {
  db.prepare("UPDATE connections SET status = 'ok', status_reason = '', status_at = datetime('now'), failures = 0, blocked_until = 0 WHERE id = ? AND status != 'stopped'").run(id);
}

/** Gives up what is waiting, with the reason. */
export function dropWaiting(id, status, reason) {
  db.prepare(
    "UPDATE connector_jobs SET status = ?, reason = ?, data = '', finished_at = datetime('now') WHERE connection_id = ? AND status IN ('pending', 'sending') AND kind != 'test'",
  ).run(status, reason, id);
}

/** The service will not take anything more. The account's administrators are told, once. */
export function stopConnection(id, reason) {
  const { changes } = db
    .prepare("UPDATE connections SET status = 'stopped', status_reason = ?, status_at = datetime('now') WHERE id = ? AND status = 'ok'")
    .run(reason, id);
  dropWaiting(id, 'failed', 'stopped');
  if (!changes) return;
  tellAdministrators(id);
}

function tellAdministrators(id) {
  const c = db.prepare('SELECT * FROM connections WHERE id = ?').get(id);
  const { name: service, crm = false } = PROVIDERS[c.provider];
  noticeOfConnectionStopped({
    tenantId: c.tenant_id, service, name: c.name, link: base() ? `${base()}/settings?tab=integrations` : '', ...(crm && { crm: c.status === 'reconnect' ? 'again' : 'stopped' }),
  });
}

/** How long what happens waits for somebody to approve us again. */
export const WAITS_HOURS = 72;

/**
 * The service does not know us any more, so somebody of the account has to
 * approve this portal there again. They are told, once, and nothing is lost
 * for three days.
 */
export function askAgain(id) {
  const { changes } = db.prepare("UPDATE connections SET status = 'reconnect', status_reason = 'signed_out', status_at = datetime('now') WHERE id = ? AND status = 'ok'").run(id);
  if (changes) tellAdministrators(id);
}

/** Nobody did. They were told when it began. */
export function giveUpWaiting() {
  const late = db.prepare(`SELECT id FROM connections WHERE status = 'reconnect' AND status_at < datetime('now', '-${WAITS_HOURS} hours')`).all();
  for (const { id } of late) {
    db.prepare("UPDATE connections SET status = 'stopped', status_at = datetime('now') WHERE id = ?").run(id);
    dropWaiting(id, 'failed', 'stopped');
  }
}

/** Takes it away here with everything that waits, and gives an approval back to the service that gave it. */
export function disconnect(c) {
  db.prepare('DELETE FROM connections WHERE id = ?').run(c.id);
  letGo(c);
}

/** Gives back an approval nothing here uses. */
export function letGo(c) {
  const { ownApproval } = PROVIDERS[c.provider] ?? {};
  // Another account here may be connected to the same place, by the same approval
  // where the service gives one for all.
  if (ownApproval || !db.prepare('SELECT 1 FROM connections WHERE provider = ? AND external_id = ?').get(c.provider, c.external_id)) giveBack(c);
}

/**
 * An attempt to connect that ends here unconnected. Where what the service gave
 * was fetched already and nobody said yes to it, it is given back.
 */
export function notConnected(login) {
  let made;
  try {
    ({ made } = JSON.parse(decrypt(login.answer)));
  } catch {
    return;
  }
  if (typeof made?.credential !== 'string') return;
  letGo({ provider: login.provider, tenant_id: login.tenant_id, external_id: String(made.externalId ?? ''), credential: encrypt(made.credential), place: made.place ?? '' });
}

/** Tells the service that an approval is not used any more, and does not wait for it. */
export function giveBack({ provider, tenant_id: tenantId, credential, place }) {
  const { revoke } = PROVIDERS[provider] ?? {};
  if (!revoke) return;
  const failed = (err) => console.error(`[connectors] ${provider} was not told that account ${tenantId} disconnected: ${err.name}`);
  try {
    revoke(decrypt(credential), { place, app: () => appFor(provider) }).catch(failed);
  } catch (err) {
    failed(err);
  }
}

/**
 * Why nothing of this account may leave, or ''. Asked before each thing that is
 * sent and not only on connecting: an account can start to hold health
 * information, or be closed, at any time.
 */
export function whyNothingLeaves(tenantId) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant || !['active', 'trial'].includes(tenant.status)) return 'closed';
  if (carriesPhi(tenantId)) return 'health';
  return unchecked(tenant) ? 'unchecked' : '';
}
