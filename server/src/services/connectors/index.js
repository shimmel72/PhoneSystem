import { db } from '../../db/index.js';
import { HttpError } from '../../lib/http.js';
import { unchecked } from '../../lib/integration-access.js';
import { carriesPhi } from '../../lib/phi.js';
import { decrypt, encrypt } from '../../lib/secrets.js';
import { noticeOfConnectionStopped } from '../account-notices.js';
import slack from './providers/slack.js';

/**
 * Connected services: an account's calls, told to a service it uses itself.
 *
 * A service is a file in providers/. The platform's owner registers this
 * portal there once and saves what it is given (connector_apps); until then
 * nothing about it is shown to anybody else. An account's administrator then
 * connects their own place there (connections), and what happens on the
 * account is sent to it from a queue (jobs.js, notices.js).
 */

export const PROVIDERS = { slack };

/** What can be told, as the page lists it. */
export const NOTICES = [
  { key: 'missed', label: 'Missed calls', hint: 'Somebody outside rang, nobody answered and no message was left. Up to two minutes after the call.' },
  { key: 'voicemail', label: 'Voicemail', hint: 'Who left a message, in which mailbox and how long it is. Not the message.' },
  { key: 'text', label: 'Texts', hint: 'Who sent a text to one of your numbers. Not the words.' },
  { key: 'fax', label: 'Faxes', hint: 'Who sent it and how many pages. Not the fax.' },
];
export const KINDS = NOTICES.map((n) => n.key);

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
  if (!offered(id)) throw new HttpError(409, `${PROVIDERS[id].name} is not available here at the moment.`);
  const app = appRow(id);
  return { clientId: app.client_id, clientSecret: decrypt(app.client_secret) };
}

/** As the owner's page shows it. The secret is never in it, only that there is one. */
export function shownApp(id) {
  const app = appRow(id);
  const count = db
    .prepare("SELECT COUNT(DISTINCT tenant_id) AS accounts, COUNT(DISTINCT CASE WHEN status != 'ok' THEN tenant_id END) AS stopped FROM connections WHERE provider = ?")
    .get(id);
  return {
    provider: id,
    name: PROVIDERS[id].name,
    enabled: Boolean(app?.enabled),
    client_id: app?.client_id ?? '',
    has_secret: Boolean(app?.client_secret),
    offered: offered(id),
    redirect_address: redirectAddress(),
    help: PROVIDERS[id].help,
    ...count,
  };
}

/** Saves what the owner typed. An empty secret keeps the one there is, but not for another client ID. */
export function saveApp(id, { enabled, client_id: clientId, client_secret: secret = '' }, by) {
  const was = appRow(id);
  const same = was && was.client_id === clientId;
  const kept = secret ? encrypt(secret) : same ? was.client_secret : '';
  if (enabled && !clientId) throw new HttpError(422, 'Validation failed', { client_id: 'The client ID, from the page of your app' });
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

/** What it is told of, and for which lines: null is all of them. */
export function settingsOf(c) {
  const { events = [], lines = null } = JSON.parse(c.settings || '{}');
  return { events: KINDS.filter((k) => events.includes(k)), lines: lines && { dids: lines.dids ?? [], extensions: lines.extensions ?? [] } };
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
    ...settingsOf(c),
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
  const { max, name } = PROVIDERS[provider];
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM connections WHERE tenant_id = ? AND provider = ?').get(tenantId, provider);
  if (n >= max) throw new HttpError(409, `An account can have ${max} ${name} channels. Disconnect one you no longer use first.`);
}

/** Everything but texts, until somebody chooses otherwise. */
const AT_FIRST = JSON.stringify({ events: ['missed', 'voicemail', 'fax'], lines: null });

/**
 * A place that was just connected. The same one again takes the place of what
 * was there and keeps its settings: that is how one that stopped is mended.
 */
export function connect({ tenantId, provider, externalId = '', externalName = '', name, credential, by }) {
  return db.transaction(() => {
    const was = externalId && db.prepare('SELECT * FROM connections WHERE tenant_id = ? AND provider = ? AND external_id = ?').get(tenantId, provider, externalId);
    if (was) {
      db.prepare('UPDATE connections SET credential = ?, name = ?, external_name = ?, connected_by = ? WHERE id = ?')
        .run(encrypt(credential), name, externalName, by, was.id);
      if (was.status !== 'ok') workingAgain(was.id);
      return { connection: connectionOf(tenantId, was.id), again: true };
    }
    assertRoom(tenantId, provider);
    const id = db
      .prepare('INSERT INTO connections (tenant_id, provider, external_id, external_name, name, credential, settings, connected_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(tenantId, provider, externalId, externalName, name, encrypt(credential), AT_FIRST, by).lastInsertRowid;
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
  const c = db.prepare('SELECT * FROM connections WHERE id = ?').get(id);
  noticeOfConnectionStopped({ tenantId: c.tenant_id, service: PROVIDERS[c.provider].name, name: c.name, link: base() ? `${base()}/settings?tab=integrations` : '' });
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
