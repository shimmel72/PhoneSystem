import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import { encrypt, decrypt } from '../lib/secrets.js';
import { HttpError } from '../lib/http.js';
import { randomPin } from '../lib/slug.js';
import { PIN_DIGITS } from '../lib/pins.js';
import { ensureEndpointUser } from '../lib/endpoint-users.js';
import { assertSubscriptionAvailable, assertTenantServed } from '../lib/service.js';
import { assertPlanUsable } from '../lib/plans.js';
import { assertNotServiceNumber, assertNumberFree } from '../lib/numbering.js';
import { switchOffBrowserPhones } from '../lib/softphone.js';
import { spendResetToken } from '../lib/setup-token.js';
import { linesChanged, linesSwitchedOff, restorePerson, suspendPerson } from '../lib/leaver.js';
import { ScimError, bareName, readActive, readText, single } from '../lib/scim-filter.js';
import { sendWelcome } from './user-welcome.js';
import { noteServiceStarted } from './billing.js';
import { ensureBoxForExtension } from './voicemail.js';
import { configurationTouched } from './auto-apply.js';
import { mailer } from './mailer.js';
import { phoneReadyEmail } from './email-templates.js';
import { brandForTenant } from './branding.js';
import { noticeOfChange, noticeOfDirectoryWaiting, noticeOfNewAdministrator } from './account-notices.js';
import { forgetCalendarsOf } from './calendars.js';
import { lookAtPerson } from './connectors/microsoft.js';

/**
 * The staff directory: an account's own Microsoft Entra ID or Okta adding its
 * people, changing their names and addresses, and switching them off when
 * they leave, over SCIM 2.0 (routes/scim.js).
 *
 * It is off for every account until that account's administrator sets it up,
 * and what it may do is narrower than what an administrator may:
 *
 *   - It deletes nobody. Its DELETE switches the login off, through the same
 *     path as switching somebody off in the portal (lib/leaver.js): sessions
 *     end, the mailbox PIN is changed, apps and softphones stop, and a desk
 *     phone keeps reaching 911 and nothing else. The line, its number, the
 *     messages, recordings and 911 addresses all stay. What the person
 *     connected of their own goes: their calendar is given back to Google or
 *     Microsoft, and "In a call" in Teams is taken away at once.
 *   - It makes nobody an administrator, and changes nobody's role. A login it
 *     makes is an ordinary person's, and an administrator's address is never
 *     changed by it -- whoever has the address has the login, so changing it
 *     would be the same as making them one.
 *   - It never switches off the account's last administrator, nor the one the
 *     administrator named as the directory's to keep. Their phones go as any
 *     leaver's do; the login waits, and the administrators are told.
 *   - It cannot empty an account. Past a few people an hour, the people it
 *     asks to switch off wait for an administrator to say so, and the
 *     administrators are told at once. A directory gone wrong is the case
 *     this is for: one sending "everybody left" would otherwise take every
 *     login on the account with it in a minute.
 *   - It adds nothing to a bill unless an administrator chose that, with a
 *     plan, the price they agreed to and the most seats it may start. Every
 *     other case waits for an administrator on the waiting list.
 *   - Its token reaches its own account and nothing else: every statement here
 *     names the account the token belongs to.
 *
 * Everything it does is in the activity log as the directory, with the token's
 * name. Request bodies are never kept: `scim_log` holds a sentence of ours.
 */

// ---------------------------------------------------------------- limits ---

export const LIMITS = { people: 5000, groups: 500, members: 5000, tokens: 5 };

/** Switched off by the directory within an hour before the rest wait: at least 3, at most 10, else a third of the account. */
export function leaversAllowed(activeAtStart) {
  return Math.max(3, Math.min(10, Math.ceil(activeAtStart / 3)));
}

/** Why somebody waits for an administrator, in the words the page and the log use. */
export const WAITING = {
  service_limit: 'The directory may start no more seats.',
  account_limit: 'The account has as many subscriptions as it may have.',
  no_number: 'No spare phone number on the account.',
  no_extension: 'No free extension in the range the directory may use.',
  no_plan: 'The plan chosen for the directory can no longer be sold to this account.',
  price_changed: 'The plan now costs more than the price agreed for the directory.',
  back: 'Back after leaving; starting service again costs money.',
  last_admin: 'The directory asked to switch off the only administrator, or the one it may never switch off.',
  admin_back: 'The directory sent an administrator back. Their login stays off until another administrator switches it on.',
  many_leaving: 'The directory asked to switch off more people within an hour than it may by itself.',
};

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const EMAIL = /^[^\s@<>"]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,}$/;
const domainOf = (email) => String(email ?? '').toLowerCase().split('@')[1] ?? '';

// -------------------------------------------------------------- settings ---

export const settingsFor = (tenantId) => db.prepare('SELECT * FROM scim_settings WHERE tenant_id = ?').get(Number(tenantId)) ?? null;

// ---------------------------------------------------------------- tokens ---

export const TOKEN_RE = /^scim_([a-z0-9]{8})_([A-Za-z0-9_-]{43})$/;

/** A new token. The whole of it is in the answer and nowhere else. */
export function createToken({ tenantId, name, by }) {
  const live = db
    .prepare("SELECT count(*) AS n FROM scim_tokens WHERE tenant_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > datetime('now'))")
    .get(Number(tenantId)).n;
  if (live >= LIMITS.tokens) {
    throw new HttpError(409, `An account can have ${LIMITS.tokens} directory tokens at once. Revoke one you no longer use first.`);
  }
  let prefix;
  do prefix = crypto.randomBytes(8).toString('hex').slice(0, 8);
  while (db.prepare('SELECT 1 FROM scim_tokens WHERE prefix = ?').get(prefix));
  const token = `scim_${prefix}_${crypto.randomBytes(32).toString('base64url')}`;
  const id = db
    .prepare('INSERT INTO scim_tokens (tenant_id, name, prefix, token_hash, created_by) VALUES (?, ?, ?, ?, ?)')
    .run(Number(tenantId), name, prefix, sha(token), by).lastInsertRowid;
  return { ...shownToken(db.prepare('SELECT * FROM scim_tokens WHERE id = ?').get(id)), token };
}

export const shownToken = (t) => ({
  id: t.id,
  name: t.name,
  prefix: `scim_${t.prefix}`,
  last_used_at: t.last_used_at,
  revoked_at: t.revoked_at,
  created_by: t.created_by,
  created_at: t.created_at,
});

export const tokensFor = (tenantId) =>
  db.prepare('SELECT * FROM scim_tokens WHERE tenant_id = ? ORDER BY revoked_at IS NOT NULL, id DESC').all(Number(tenantId)).map(shownToken);

export function revokeToken(tenantId, id, by) {
  const t = db.prepare('SELECT * FROM scim_tokens WHERE id = ? AND tenant_id = ?').get(Number(id), Number(tenantId));
  if (!t) throw new HttpError(404, 'That token is not on this account');
  if (!t.revoked_at) db.prepare("UPDATE scim_tokens SET revoked_at = datetime('now'), revoked_by = ? WHERE id = ?").run(by, t.id);
  return t;
}

/** The visible part of what was sent, for counting failures by, or ''. */
export const prefixOf = (token) => /^scim_([a-z0-9]{8})_/.exec(String(token ?? ''))?.[1] ?? '';

/**
 * The account a token speaks for, or a ScimError 401 -- the same one for a
 * token that is malformed, unknown, revoked or expired, a directory that is
 * switched off, an account that is cancelled or not yet checked, or a server
 * where the operator has closed it: the caller learns nothing about which.
 */
export function tokenHolder(token, { ip = '', open = () => true } = {}) {
  const refused = new ScimError(401, '', 'The directory token is not valid.');
  const m = TOKEN_RE.exec(String(token ?? ''));
  if (!m) throw refused;
  const t = db.prepare('SELECT * FROM scim_tokens WHERE prefix = ?').get(m[1]);
  if (!t || !crypto.timingSafeEqual(Buffer.from(t.token_hash), Buffer.from(sha(token)))) throw refused;
  if (t.revoked_at || (t.expires_at && Date.parse(`${t.expires_at.replace(' ', 'T')}Z`) <= Date.now())) throw refused;
  const settings = settingsFor(t.tenant_id);
  if (!settings?.enabled) throw refused;
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(t.tenant_id);
  if (!tenant || tenant.status === 'cancelled' || (tenant.calling_restricted && tenant.restricted_by === 'signup')) throw refused;
  if (!open(tenant)) throw refused;
  // Once a minute at most: a sync of thousands should not write on every request.
  if (!t.last_used_at || Date.parse(`${t.last_used_at.replace(' ', 'T')}Z`) < Date.now() - 60_000) {
    db.prepare("UPDATE scim_tokens SET last_used_at = datetime('now'), last_used_ip = ? WHERE id = ?").run(String(ip).slice(0, 64), t.id);
    db.prepare("UPDATE scim_settings SET last_contact_at = datetime('now') WHERE tenant_id = ?").run(t.tenant_id);
  }
  return { tenant, settings, token: { id: t.id, name: t.name, prefix: `scim_${t.prefix}` } };
}

/**
 * Who the activity log says did it: the directory, by its token's name. Never
 * a person, and never on another account.
 */
export function directoryActor(tenant, token, ip = '') {
  return {
    user: { id: null, name: 'Staff directory', email: `directory (${token.name})`, role: 'directory', tenant_id: tenant.id, is_staff: false },
    ip,
    directory: true,
  };
}

// ------------------------------------------------------------------- log ---

/** One line of what the directory asked and was told. Our sentence, never what it sent. */
export function note(tenantId, method, target, status, text = '') {
  try {
    db.prepare('INSERT INTO scim_log (tenant_id, method, target, status, note) VALUES (?, ?, ?, ?, ?)')
      .run(Number(tenantId), String(method).slice(0, 10), String(target).slice(0, 200), Number(status) || 0, String(text).slice(0, 500));
  } catch (err) {
    console.error(`[directory] could not note a request for tenant ${tenantId}: ${err.message}`);
  }
}

export const logFor = (tenantId, limit = 100) =>
  db.prepare('SELECT id, at, method, target, status, note FROM scim_log WHERE tenant_id = ? ORDER BY id DESC LIMIT ?').all(Number(tenantId), Math.min(500, Number(limit) || 100));

/** Thirty days and two thousand lines an account, whichever is fewer. Hourly. */
export function trimLog() {
  db.prepare("DELETE FROM scim_log WHERE at < datetime('now', '-30 days')").run();
  for (const { tenant_id: t } of db.prepare('SELECT tenant_id FROM scim_log GROUP BY tenant_id HAVING count(*) > 2000').all()) {
    db.prepare('DELETE FROM scim_log WHERE tenant_id = ? AND id <= (SELECT id FROM scim_log WHERE tenant_id = ? ORDER BY id DESC LIMIT 1 OFFSET 2000)').run(t, t);
  }
}

// ---------------------------------------------------------------- people ---

const newId = () => crypto.randomUUID();
const readJson = (stored) => {
  if (!stored) return {};
  try {
    return JSON.parse(decrypt(stored)) ?? {};
  } catch {
    return {};
  }
};
const sealJson = (value) => (value && Object.keys(value).length ? encrypt(JSON.stringify(value)) : '');

/**
 * The account's logins that the directory has not seen yet, listed so that
 * it can match them by address instead of making a second one. A login it
 * has seen before and removed is not listed again: the directory said it is
 * gone, and only it can bring it back.
 */
export function ensureListed(tenantId) {
  const missing = db
    .prepare('SELECT id, email FROM users u WHERE tenant_id = ? AND NOT EXISTS (SELECT 1 FROM scim_people p WHERE p.user_id = u.id) ORDER BY id')
    .all(Number(tenantId));
  if (!missing.length) return;
  const add = db.prepare("INSERT OR IGNORE INTO scim_people (tenant_id, user_id, public_id, user_name, state) VALUES (?, ?, ?, ?, 'listed')");
  db.transaction(() => {
    for (const u of missing) add.run(Number(tenantId), u.id, newId(), u.email);
  })();
}

const PERSON_SQL = `SELECT p.*, u.email, u.name, u.status AS user_status, u.role, u.job_title, u.plan_id, u.can_monitor,
                           u.department_id, d.name AS department_name
                      FROM scim_people p
                      LEFT JOIN users u ON u.id = p.user_id AND u.tenant_id = p.tenant_id
                      LEFT JOIN departments d ON d.id = u.department_id AND d.tenant_id = u.tenant_id`;

/** Every person the directory may see on this account, in a stable order. */
export function peopleOf(tenantId) {
  ensureListed(tenantId);
  return db.prepare(`${PERSON_SQL} WHERE p.tenant_id = ? AND p.state != 'removed' AND p.user_id IS NOT NULL ORDER BY p.id`).all(Number(tenantId));
}

/** One, by its SCIM id, on this account only. Anything else is the same 404. */
export function personById(tenantId, publicId) {
  ensureListed(tenantId);
  const row = db
    .prepare(`${PERSON_SQL} WHERE p.tenant_id = ? AND p.public_id = ? AND p.state != 'removed' AND p.user_id IS NOT NULL`)
    .get(Number(tenantId), String(publicId));
  if (!row) throw new ScimError(404, '', 'No such person.');
  return row;
}

/** A person row as the directory reads it back. */
export function personResource(row, base) {
  const a = readJson(row.attributes);
  const enterprise = {
    ...(row.department_name || a.department ? { department: row.department_name || a.department } : {}),
    ...(a.employeeNumber ? { employeeNumber: a.employeeNumber } : {}),
  };
  const name = {
    ...(a.formatted ? { formatted: a.formatted } : {}),
    ...(a.givenName ? { givenName: a.givenName } : {}),
    ...(a.familyName ? { familyName: a.familyName } : {}),
  };
  return {
    schemas: [
      'urn:ietf:params:scim:schemas:core:2.0:User',
      ...(Object.keys(enterprise).length ? ['urn:ietf:params:scim:schemas:extension:enterprise:2.0:User'] : []),
    ],
    id: row.public_id,
    ...(row.external_id ? { externalId: row.external_id } : {}),
    userName: row.user_name,
    displayName: row.name,
    ...(Object.keys(name).length ? { name } : {}),
    emails: [{ value: row.email, type: 'work', primary: true }],
    ...(row.job_title ? { title: row.job_title } : {}),
    ...(a.preferredLanguage ? { preferredLanguage: a.preferredLanguage } : {}),
    ...(a.locale ? { locale: a.locale } : {}),
    ...(a.timezone ? { timezone: a.timezone } : {}),
    active: row.user_status === 'active',
    ...(Object.keys(enterprise).length ? { 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User': enterprise } : {}),
    meta: {
      resourceType: 'User',
      created: isoOf(row.created_at),
      lastModified: isoOf(row.updated_at),
      location: `${base}/Users/${row.public_id}`,
      version: `W/"${row.version}"`,
    },
  };
}

const isoOf = (sqlTime) => (sqlTime ? `${String(sqlTime).replace(' ', 'T')}Z` : undefined);

/** Whether a person row meets every condition of a filter (lib/scim-filter.js). */
export function personMatches(row, conditions) {
  return conditions.every(({ path, where, value }) => {
    const text = (v) => String(v ?? '').toLowerCase();
    switch (path) {
      case 'username': return text(row.user_name) === text(value);
      case 'externalid': return row.external_id !== '' && row.external_id === String(value ?? '');
      case 'id': return row.public_id === String(value ?? '');
      case 'active': return (row.user_status === 'active') === (value === true || text(value) === 'true');
      case 'displayname': return text(row.name) === text(value);
      case 'emails.value':
        // The one address held is the work one and the primary one.
        if (where && !((where.attr === 'type' && text(where.value) === 'work') || (where.attr === 'primary' && where.value === true))) return false;
        return text(row.email) === text(value);
      default: return false;
    }
  });
}

/** The person as it stands, in the shape a PUT or PATCH is applied to. `active` is undefined until something sets it. */
function draftOf(row) {
  const a = readJson(row?.attributes);
  return {
    userName: row?.user_name ?? '',
    externalId: row?.external_id ?? '',
    active: undefined,
    displayName: row?.name ?? '',
    name: { givenName: a.givenName ?? '', familyName: a.familyName ?? '', formatted: a.formatted ?? '' },
    emails: row?.email ? [{ value: row.email, type: 'work', primary: true }] : [],
    title: row?.job_title ?? '',
    department: row?.department_name ?? a.department ?? '',
    employeeNumber: a.employeeNumber ?? '',
    preferredLanguage: a.preferredLanguage ?? '',
    locale: a.locale ?? '',
    timezone: a.timezone ?? '',
  };
}

/** A whole person as sent by POST or PUT, over a draft. An omitted `active` means unchanged. */
function fromBody(draft, body, ignored) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ScimError(400, 'invalidSyntax', 'The body must be a JSON object.');
  const ent = body['urn:ietf:params:scim:schemas:extension:enterprise:2.0:User'] ?? {};
  const known = new Set(['schemas', 'id', 'meta', 'externalid', 'username', 'active', 'displayname', 'name', 'emails', 'title',
    'preferredlanguage', 'locale', 'timezone', 'password', 'groups', 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:user']);
  for (const key of Object.keys(body)) if (!known.has(key.toLowerCase())) ignored.add(key);
  const get = (key) => Object.entries(body).find(([k]) => k.toLowerCase() === key)?.[1];
  const out = { ...draft, name: { ...draft.name } };
  out.userName = readText(get('username'), 'userName', 200);
  out.externalId = readText(get('externalid'), 'externalId', 200);
  if (get('active') !== undefined) out.active = readActive(get('active'));
  out.displayName = readText(get('displayname'), 'displayName', 100);
  const name = get('name');
  out.name = name && typeof name === 'object'
    ? { givenName: readText(name.givenName, 'name.givenName', 100), familyName: readText(name.familyName, 'name.familyName', 100), formatted: readText(name.formatted, 'name.formatted', 200) }
    : { givenName: '', familyName: '', formatted: '' };
  const emails = get('emails');
  out.emails = Array.isArray(emails) ? emails.map(readEmail) : [];
  out.title = readText(get('title'), 'title', 100);
  out.preferredLanguage = readText(get('preferredlanguage'), 'preferredLanguage', 35);
  out.locale = readText(get('locale'), 'locale', 35);
  out.timezone = readText(get('timezone'), 'timezone', 64);
  out.department = readText(ent.department, 'department', 100);
  out.employeeNumber = readText(ent.employeeNumber, 'employeeNumber', 64);
  return out;
}

function readEmail(e) {
  if (typeof e === 'string') return { value: readText(e, 'emails', 254), type: '', primary: false };
  if (!e || typeof e !== 'object') throw new ScimError(400, 'invalidValue', 'Each email must be an object with a value.');
  return { value: readText(e.value, 'emails.value', 254), type: String(e.type ?? '').toLowerCase().slice(0, 20), primary: e.primary === true || String(e.primary).toLowerCase() === 'true' };
}

const TEXT_PATHS = {
  externalid: ['externalId', 200], displayname: ['displayName', 100], title: ['title', 100], department: ['department', 100],
  employeenumber: ['employeeNumber', 64], preferredlanguage: ['preferredLanguage', 35], locale: ['locale', 35], timezone: ['timezone', 64],
};
const NAME_PATHS = { 'name.givenname': 'givenName', 'name.familyname': 'familyName', 'name.formatted': 'formatted' };

/** The operations of a PATCH, applied to a draft. All of them, or a ScimError and none. */
function applyUserOps(draft, ops, ignored) {
  const out = { ...draft, name: { ...draft.name }, emails: draft.emails.map((e) => ({ ...e })) };
  for (const { op, path, where, value } of ops) {
    if (path === 'active') {
      if (op === 'remove') throw new ScimError(400, 'mutability', 'active cannot be removed.');
      out.active = readActive(value);
    } else if (path === 'username') {
      if (op === 'remove') throw new ScimError(400, 'mutability', 'userName cannot be removed.');
      out.userName = readText(value, 'userName', 200);
    } else if (TEXT_PATHS[path]) {
      const [key, max] = TEXT_PATHS[path];
      out[key] = op === 'remove' ? '' : readText(value, key, max);
    } else if (NAME_PATHS[path]) {
      out.name[NAME_PATHS[path]] = op === 'remove' ? '' : readText(value, path, 100);
    } else if (path === 'name') {
      if (op === 'remove') out.name = { givenName: '', familyName: '', formatted: '' };
      else if (value && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) {
          const key = NAME_PATHS[`name.${k.toLowerCase()}`];
          if (key) out.name[key] = readText(v, `name.${k}`, 100);
        }
      } else throw new ScimError(400, 'invalidValue', 'name must be an object.');
    } else if (path === 'emails' && !where) {
      if (op === 'remove') out.emails = [];
      else {
        const list = (Array.isArray(value) ? value : [value]).map(readEmail);
        out.emails = op === 'replace' ? list : [...list, ...out.emails.filter((e) => !list.some((n) => n.value.toLowerCase() === e.value.toLowerCase()))];
      }
    } else if ((path === 'emails.value' || path === 'emails') && where) {
      const hits = (e) => (where.attr === 'type' ? e.type === String(where.value ?? '').toLowerCase() : where.attr === 'primary' ? e.primary === (where.value === true) : false);
      if (!['type', 'primary'].includes(where.attr)) throw new ScimError(400, 'invalidPath', 'Emails are chosen by type or primary.');
      if (op === 'remove') out.emails = out.emails.filter((e) => !hits(e));
      else {
        const v = readText(path === 'emails' && value && typeof value === 'object' && !Array.isArray(value) ? value.value : single(value), 'emails.value', 254);
        const at = out.emails.find(hits);
        if (at) at.value = v;
        else out.emails.unshift({ value: v, type: where.attr === 'type' ? String(where.value).toLowerCase() : 'work', primary: where.attr === 'primary' });
      }
    } else if (path === 'password') {
      // Okta sends one even where none is wanted. Dropped before anything is written or logged.
    } else {
      ignored.add(path);
    }
  }
  return out;
}

/** The address a person signs in with: work, else primary, else the first, else the userName if it is one. */
function emailOf(draft) {
  const list = draft.emails.filter((e) => e.value);
  const pick = list.find((e) => e.type === 'work') ?? list.find((e) => e.primary) ?? list[0];
  const email = String(pick?.value ?? (EMAIL.test(draft.userName) ? draft.userName : '')).trim();
  if (!EMAIL.test(email) || email.length > 254) {
    throw new ScimError(400, 'invalidValue', 'A person needs a work email address: it is what they sign in with.');
  }
  return email;
}

/** The name a person is shown by, at least two characters as the portal asks. */
function nameOf(draft, email) {
  const n = draft.name;
  const name = draft.displayName || n.formatted || [n.givenName, n.familyName].filter(Boolean).join(' ') || email.split('@')[0];
  return (name.length >= 2 ? name : `${name}${email.split('@')[0]}`).slice(0, 100);
}

/** Whether this address is in a domain the account's other logins already use. */
function ownDomain(tenantId, email, userId = null) {
  const at = `%@${domainOf(email).replace(/[%_\\]/g, '\\$&')}`;
  return Boolean(
    db.prepare("SELECT 1 FROM users WHERE tenant_id = ? AND id IS NOT ? AND lower(email) LIKE ? ESCAPE '\\'").get(Number(tenantId), userId, at),
  );
}

/** Whether this login is one the directory may never switch off, and why, or ''. */
function kept(settings, user) {
  if (!user || user.status !== 'active') return '';
  if (settings?.protected_user_id && Number(settings.protected_user_id) === Number(user.id)) return 'protected';
  if (user.role !== 'customer_admin') return '';
  const others = db
    .prepare("SELECT count(*) AS n FROM users WHERE tenant_id = ? AND id != ? AND role = 'customer_admin' AND status = 'active'")
    .get(user.tenant_id, user.id).n;
  return others ? '' : 'last';
}

const userOf = (id) => (id ? db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id)) : null);
const personRow = (id) => db.prepare(`${PERSON_SQL} WHERE p.id = ?`).get(Number(id));

/**
 * What every change made here goes through: the context of one request from
 * the directory -- its account, its settings, who the log says it was.
 */
export function contextFor({ tenant, settings, token, ip = '' }) {
  return { tenant, settings, token, req: directoryActor(tenant, token, ip), ignored: new Set() };
}

// ------------------------------------------------------- making a person ---

/**
 * POST /Users: a new login, an existing one on this account that the
 * directory had removed and now sends again, or a refusal.
 */
export async function createPerson(ctx, body) {
  const { tenant, settings } = ctx;
  const draft = fromBody(draftOf(null), body, ctx.ignored);
  if (!draft.userName) throw new ScimError(400, 'invalidValue', 'userName is required.');
  const email = emailOf(draft);
  const people = db.prepare("SELECT count(*) AS n FROM scim_people WHERE tenant_id = ? AND state != 'removed'").get(tenant.id).n;
  if (people >= LIMITS.people) {
    throw new ScimError(409, '', `This account has ${LIMITS.people.toLocaleString('en-US')} people from the directory, the most it can have.`);
  }
  ensureListed(tenant.id);
  if (db.prepare("SELECT 1 FROM scim_people WHERE tenant_id = ? AND state != 'removed' AND lower(user_name) = lower(?)").get(tenant.id, draft.userName)) {
    throw new ScimError(409, 'uniqueness', 'A person with this userName is already here.');
  }
  const existing = db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(email);
  if (existing && Number(existing.tenant_id) !== Number(tenant.id)) {
    // Never where it is used: that would tell a token about another account.
    throw new ScimError(409, 'uniqueness', 'This address cannot be used here.');
  }
  if (existing && db.prepare("SELECT 1 FROM scim_people WHERE user_id = ? AND state != 'removed'").get(existing.id)) {
    throw new ScimError(409, 'uniqueness', 'A person with this address is already here.');
  }
  if (db.prepare('SELECT 1 FROM staff WHERE lower(email) = lower(?)').get(email)) {
    throw new ScimError(409, 'uniqueness', 'This address cannot be used here.');
  }
  try {
    assertTenantServed(tenant, 'add a login');
  } catch {
    throw new ScimError(403, '', 'This account cannot have new people added.');
  }

  const active = draft.active ?? true;
  const name = nameOf(draft, email);
  const departmentId = departmentFor(tenant.id, draft.department);
  let userId;
  let back = false;
  let offBy = '';
  if (existing) {
    // Removed by the directory before, and sent again: the old login, under a
    // new SCIM id, treated as somebody coming back (RFC 7644 section 3.6).
    userId = existing.id;
    back = true;
    // Who switched the login off goes with it: a login switched off in the
    // portal is not switched on again by a delete and a create.
    offBy = db.prepare("SELECT off_by FROM scim_people WHERE user_id = ? AND state = 'removed' ORDER BY id DESC LIMIT 1").get(userId)?.off_by ?? '';
    // Whatever the old, removed entry was waiting for is no longer asked.
    db.prepare("UPDATE scim_people SET pending = '', pending_at = NULL WHERE user_id = ? AND state = 'removed'").run(userId);
  } else {
    // A password nobody knows. They choose their own from the welcome email.
    const hash = await bcrypt.hash(crypto.randomBytes(24).toString('base64url'), 10);
    try {
      userId = db
        .prepare(
          `INSERT INTO users (email, name, password_hash, role, reseller_id, tenant_id, plan_id, status, can_price, account_kind, job_title, department_id)
           VALUES (?, ?, ?, 'customer_user', ?, ?, NULL, ?, 0, 'phone', ?, ?)`,
        )
        .run(email, name, hash, tenant.reseller_id, tenant.id, active ? 'active' : 'disabled', draft.title, departmentId).lastInsertRowid;
    } catch (err) {
      if (/UNIQUE/i.test(err.message)) throw new ScimError(409, 'uniqueness', 'This address cannot be used here.');
      throw err;
    }
    // Somebody who will hold a handset, listed on the phone system as anybody
    // added on the Users page as an ordinary person is.
    ensureEndpointUser(userId, tenant.id);
  }
  let personId;
  try {
    personId = db
      .prepare(
        `INSERT INTO scim_people (tenant_id, user_id, public_id, external_id, user_name, attributes, state, wanted_active, off_by)
         VALUES (?, ?, ?, ?, ?, ?, 'managed', ?, ?)`,
      )
      .run(tenant.id, userId, newId(), draft.externalId, draft.userName, sealJson(keptAttributes(draft)), active ? 1 : 0, offBy).lastInsertRowid;
  } catch (err) {
    if (!existing) db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    if (/UNIQUE/i.test(err.message)) throw new ScimError(409, 'uniqueness', 'A person with this userName is already here.');
    throw err;
  }

  let welcome = { status: 'skipped' };
  if (!existing) {
    const allowed = ownDomain(tenant.id, email, userId);
    if (active && settings.send_welcome && allowed) {
      welcome = await sendWelcome(userId, { tenant: { id: tenant.id, name: tenant.name }, invitedBy: 'your staff directory' });
    } else {
      // Otherwise a token could be used to send our mail to strangers.
      const why = !active ? 'Made switched off, so not emailed.' : !allowed ? 'Not emailed: the address is in a domain no other login on the account uses.' : 'Not emailed: welcome emails are off for the directory.';
      db.prepare("UPDATE users SET welcome_status = 'skipped', welcome_error = ?, welcome_at = datetime('now') WHERE id = ?").run(why, userId);
      welcome = { status: 'skipped', error: why };
    }
  }
  audit(ctx.req, {
    action: back ? 'directory.person_back' : 'directory.person_created',
    entity: 'user',
    entityId: userId,
    tenantId: tenant.id,
    detail: { person: email, active, ...(existing ? {} : { welcome: welcome.status }) },
  });

  if (back) {
    // Coming back: the same as being switched on again.
    db.prepare("UPDATE users SET name = ?, job_title = ?, department_id = COALESCE(?, department_id) WHERE id = ?").run(name, draft.title, departmentId, userId);
    await setActive(ctx, personRow(personId), active, { wasOff: true });
  } else if (active) {
    await offerService(ctx, personRow(personId));
  }
  return personRow(personId);
}

/**
 * A login for somebody the account's own identity provider vouched for at
 * their first single sign-on (routes/sso.js), where the account's
 * administrator switched that on. Narrower than anything else that makes a
 * login: an ordinary person's phone account, with no line, no number, no plan
 * and nothing on a bill; never an administrator; no email sent.
 *
 * Answers the new login, or { refused } with a word for the activity log --
 * never for the person, who is told only that there is no login for them, so
 * the sign-in page cannot be used to learn where an address is used. Every
 * check is made again inside one transaction with the insert, so two sign-ins
 * at once cannot pass the daily limit together.
 */
export async function createAtSignIn({ tenantId, email, limit }) {
  const address = String(email ?? '').trim().toLowerCase();
  if (!EMAIL.test(address) || address.length > 254) return { refused: 'address' };
  const local = address.split('@')[0];
  const name = (local.length >= 2 ? local : `${local}${local}`).slice(0, 100);
  // A password nobody knows. They choose their own through the link the
  // sign-in page offers, or never need one where their own portal is on.
  const hash = await bcrypt.hash(crypto.randomBytes(24).toString('base64url'), 10);
  return db.transaction(() => {
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(tenantId));
    if (!tenant || !['active', 'trial'].includes(tenant.status)) return { refused: 'account_closed' };
    // A self-service sign-up nobody has checked yet makes no logins by any door.
    if (tenant.calling_restricted && tenant.restricted_by === 'signup') return { refused: 'account_unchecked' };
    if (db.prepare('SELECT 1 FROM users WHERE lower(email) = ?').get(address)) return { refused: 'address_in_use' };
    if (db.prepare('SELECT 1 FROM staff WHERE lower(email) = ?').get(address)) return { refused: 'address_in_use' };
    // Somebody the staff directory knows, or knew, is the directory's to add:
    // a person it removed must not come back through this door.
    if (db.prepare('SELECT 1 FROM scim_people WHERE tenant_id = ? AND lower(user_name) = ?').get(tenant.id, address)) {
      return { refused: 'directory' };
    }
    const made = db
      .prepare("SELECT count(*) AS n FROM sso_people WHERE tenant_id = ? AND created_at > datetime('now', '-1 day')")
      .get(tenant.id).n;
    if (made >= Math.max(1, Number(limit) || 0)) return { refused: 'daily_limit' };
    let userId;
    try {
      userId = db
        .prepare(
          `INSERT INTO users (email, name, password_hash, role, reseller_id, tenant_id, plan_id, status, can_price, account_kind,
                              welcome_status, welcome_error, welcome_at)
           VALUES (?, ?, ?, 'customer_user', ?, ?, NULL, 'active', 0, 'phone', 'skipped', ?, datetime('now'))`,
        )
        .run(address, name, hash, tenant.reseller_id, tenant.id, 'Made at first sign-in through single sign-on, so not emailed.').lastInsertRowid;
    } catch (err) {
      if (/UNIQUE/i.test(err.message)) return { refused: 'address_in_use' };
      throw err;
    }
    // Listed under the company, as anybody added on the Users page as an
    // ordinary person is, so an administrator can give them a line.
    ensureEndpointUser(userId, tenant.id);
    db.prepare('INSERT INTO sso_people (user_id, tenant_id) VALUES (?, ?)').run(userId, tenant.id);
    return { user: db.prepare('SELECT * FROM users WHERE id = ? AND tenant_id = ?').get(userId, tenant.id) };
  })();
}

/** Only what is read back and nowhere else kept. Never a password. */
function keptAttributes(d) {
  const a = {
    givenName: d.name.givenName, familyName: d.name.familyName, formatted: d.name.formatted, department: d.department,
    employeeNumber: d.employeeNumber, preferredLanguage: d.preferredLanguage, locale: d.locale, timezone: d.timezone,
  };
  return Object.fromEntries(Object.entries(a).filter(([, v]) => v));
}

/** A department of exactly that name on the account, or null. Nobody's department is made up from a directory. */
function departmentFor(tenantId, name) {
  if (!name) return null;
  return db.prepare('SELECT id FROM departments WHERE tenant_id = ? AND name = ?').get(Number(tenantId), name)?.id ?? null;
}

// ---------------------------------------------------- changing a person ---

/** PUT /Users/:id: replaces what is kept. An omitted `active` changes nothing. */
export function replacePerson(ctx, row, body) {
  return writePerson(ctx, row, fromBody(draftOf(row), body, ctx.ignored));
}

/** PATCH /Users/:id, in any of the dialects. */
export function patchPerson(ctx, row, ops) {
  return writePerson(ctx, row, applyUserOps(draftOf(row), ops, ctx.ignored));
}

async function writePerson(ctx, row, draft) {
  const { tenant } = ctx;
  if (!draft.userName) throw new ScimError(400, 'invalidValue', 'userName is required.');
  const user = userOf(row.user_id);
  // Before anything else is written: a request that would switch off the
  // last administrator changes nothing else either.
  if (draft.active === false && user.status === 'active') {
    const why = kept(ctx.settings, user);
    if (why) {
      await lastAdministrator(ctx, row, user, why);
      throw new ScimError(409, '', 'This is the only administrator of the account, or the one your directory may never switch off. Make somebody else an administrator first.');
    }
  }
  if (draft.userName.toLowerCase() !== row.user_name.toLowerCase() &&
      db.prepare("SELECT 1 FROM scim_people WHERE tenant_id = ? AND id != ? AND state != 'removed' AND lower(user_name) = lower(?)").get(tenant.id, row.id, draft.userName)) {
    throw new ScimError(409, 'uniqueness', 'A person with this userName is already here.');
  }
  let email = user.email;
  const wanted = draft.emails.length || EMAIL.test(draft.userName) ? emailOf(draft) : user.email;
  if (wanted.toLowerCase() !== user.email.toLowerCase()) {
    if (user.role === 'customer_admin') {
      // Whoever holds an administrator's address can take the login: a
      // directory changing it would be a directory making an administrator.
      ctx.ignored.add('emails (an administrator’s address is changed in the portal)');
    } else if (!ownDomain(tenant.id, wanted, user.id)) {
      ctx.ignored.add('emails (an address in a domain no other login on the account uses)');
    } else {
      const other = db.prepare('SELECT tenant_id FROM users WHERE lower(email) = lower(?) AND id != ?').get(wanted, user.id) ||
        db.prepare('SELECT 1 FROM staff WHERE lower(email) = lower(?)').get(wanted);
      if (other) throw new ScimError(409, 'uniqueness', 'This address cannot be used here.');
      email = wanted;
    }
  }
  const name = nameOf(draft, email);
  const departmentId = departmentFor(tenant.id, draft.department);
  db.transaction(() => {
    db.prepare('UPDATE users SET name = ?, email = ?, job_title = ?, department_id = COALESCE(?, department_id) WHERE id = ? AND tenant_id = ?')
      .run(name, email, draft.title, departmentId, user.id, tenant.id);
    if (email !== user.email) db.prepare('UPDATE extensions SET email = ? WHERE user_id = ? AND tenant_id = ?').run(email, user.id, tenant.id);
    db.prepare(
      `UPDATE scim_people SET user_name = ?, external_id = ?, attributes = ?, state = 'managed', version = version + 1, updated_at = datetime('now')
        WHERE id = ? AND tenant_id = ?`,
    ).run(draft.userName, draft.externalId, sealJson(keptAttributes(draft)), row.id, tenant.id);
  })();
  const changed = ['name', 'email', 'job_title'].filter((k) => String({ name, email, job_title: draft.title }[k] ?? '') !== String(user[k] ?? ''));
  if (changed.length) {
    audit(ctx.req, { action: 'directory.person_updated', entity: 'user', entityId: user.id, tenantId: tenant.id, detail: { person: email, changed } });
  }
  if (email !== user.email) {
    // As the portal does when an address moves: an old reset link stops, and both addresses are told.
    spendResetToken('user', user.id);
    noticeOfChange({ kind: 'user', id: user.id, change: 'email', actor: ctx.req.user, recipients: [user.email, email] });
  }
  if (draft.active !== undefined) {
    await setActive(ctx, personRow(row.id), draft.active, { wasOff: !row.wanted_active });
  }
  return personRow(row.id);
}

// ------------------------------------------------------ on, off, removed ---

/**
 * What the directory said about whether somebody may work here.
 *
 * Off: through lib/leaver.js, as in the portal, and their seat put aside so
 * that it stops being billed and is not started again by the directory alone.
 * On: only when the directory itself had said off before (`wasOff`) -- a
 * routine update that repeats "active" does not switch back on somebody an
 * administrator switched off in the portal. And a login that is off comes back
 * only if the directory is what switched it off (`off_by`): a login switched
 * off in the portal, perhaps because its owner left or it was taken over, is
 * not handed back by an off-then-on, or a delete-then-create, that Entra and
 * Okta send when somebody is unassigned and assigned again. An administrator
 * is never switched back on by the directory alone: another administrator is
 * asked, on the waiting list.
 */
async function setActive(ctx, row, active, { wasOff = false } = {}) {
  const { tenant } = ctx;
  db.prepare('UPDATE scim_people SET wanted_active = ? WHERE id = ?').run(active ? 1 : 0, row.id);
  const user = userOf(row.user_id);
  if (!user) return;
  if (!active) {
    if (user.status !== 'active') {
      // Already off. A login that was waiting to be switched on stays off.
      if (['back', 'admin_back'].includes(row.pending)) clearPending(row.id);
      // Switched off in the portal first, the calendar was kept for a return.
      // Now their organization says they have gone, so it is let go as it is
      // for anybody the directory switches off.
      await letCalendarsGo(ctx, user);
      return;
    }
    const why = kept(ctx.settings, user);
    if (why) return lastAdministrator(ctx, row, user, why);
    if (tooManyLeaving(tenant.id)) return holdLeaver(ctx, row, user);
    await switchOff(ctx, row, user, { counted: true });
    return;
  }
  if (!wasOff) return;
  if (['many_leaving', 'last_admin'].includes(row.pending)) clearPending(row.id);
  if (user.status !== 'active') {
    if (row.off_by !== 'directory') {
      ctx.ignored.add('active (the login was switched off in the portal, and is switched on there)');
      return;
    }
    if (user.role === 'customer_admin') {
      if (row.pending === 'admin_back') return;
      wait(ctx, row, 'admin_back');
      noticeOfDirectoryWaiting({ tenantId: tenant.id, kind: 'admin_back', people: [user.name] });
      audit(ctx.req, { action: 'directory.admin_back_held', entity: 'user', entityId: user.id, tenantId: tenant.id, detail: { person: user.email } });
      return;
    }
  }
  await switchOn(ctx, personRow(row.id), user);
}

/** Switches the login off, as the portal does, and puts the seat aside. */
export async function switchOff(ctx, row, user, { counted = false, why = 'directory' } = {}) {
  const { tenant } = ctx;
  db.prepare("UPDATE users SET status = 'disabled' WHERE id = ? AND tenant_id = ?").run(user.id, tenant.id);
  // A phone account has no portal, and a login switched off keeps no browser phone.
  switchOffBrowserPhones(tenant.id, user.id);
  const phones = await suspendPerson(ctx.req, { ...user, status: 'disabled' });
  // Their own calendar and "In a call" in Teams end with their sessions. Both
  // are theirs at Google or Microsoft, and the directory switching them off is
  // their organization saying they have gone, so the key to their calendar is
  // given back rather than kept here for a return; back, they connect it again.
  // Teams is told at once, not at the next look.
  const calendars = db.prepare('SELECT count(*) AS n FROM calendar_connections WHERE user_id = ?').get(user.id).n;
  await forgetCalendarsOf(user.id);
  lookAtPerson(user.id);
  const aside = putServiceAside(ctx, personRow(row.id), userOf(user.id));
  db.prepare(`UPDATE scim_people SET pending = '', pending_at = NULL, off_by = 'directory', ${counted ? "off_at = datetime('now')," : ''} version = version + 1, updated_at = datetime('now') WHERE id = ?`).run(row.id);
  audit(ctx.req, {
    action: 'directory.person_switched_off',
    entity: 'user',
    entityId: user.id,
    tenantId: tenant.id,
    detail: {
      person: user.email, by: why, ...(aside.plan_id ? { subscription_put_aside: true } : {}), ...(aside.lines?.length ? { lines_out_of_service: aside.lines.map((l) => l.number) } : {}),
      ...(calendars ? { calendars_let_go: calendars } : {}),
    },
  });
  return phones;
}

/**
 * The calendar of somebody already switched off, given back once the
 * directory says they are off or gone. Nothing else of theirs changes.
 */
async function letCalendarsGo(ctx, user) {
  const calendars = db.prepare('SELECT count(*) AS n FROM calendar_connections WHERE user_id = ?').get(user.id).n;
  if (!calendars) return;
  await forgetCalendarsOf(user.id);
  audit(ctx.req, { action: 'directory.calendars_let_go', entity: 'user', entityId: user.id, tenantId: ctx.tenant.id, detail: { person: user.email, calendars_let_go: calendars } });
}

/**
 * The seat and the lines, out of service and remembered: billing stops, with
 * the proration there always is, and the phones on the lines make emergency
 * calls only (lib/leaver.js). Nothing is deleted, so coming back restores it.
 */
function putServiceAside(ctx, row, user) {
  const held = readJson(row.held);
  const lines = db.prepare("SELECT id, number FROM extensions WHERE user_id = ? AND tenant_id = ? AND status = 'active'").all(user.id, ctx.tenant.id);
  if (!user.plan_id && !lines.length) return {};
  db.transaction(() => {
    if (user.plan_id) {
      held.plan_id = user.plan_id;
      db.prepare('UPDATE users SET plan_id = NULL WHERE id = ?').run(user.id);
    }
    held.lines = [...new Set([...(held.lines ?? []), ...lines.map((l) => l.id)])];
    if (lines.length) db.prepare(`UPDATE extensions SET status = 'disabled' WHERE id IN (${lines.map(() => '?').join(',')})`).run(...lines.map((l) => l.id));
    db.prepare('UPDATE scim_people SET held = ? WHERE id = ?').run(sealJson(held), row.id);
  })();
  if (lines.length) linesSwitchedOff(ctx.req, { tenantId: ctx.tenant.id, lines, entity: 'user', entityId: user.id });
  return { plan_id: held.plan_id, lines };
}

/** Back. The login at once; the seat only where the directory may start one, else it waits. */
async function switchOn(ctx, row, user) {
  const { tenant } = ctx;
  if (user.status !== 'active') {
    db.prepare("UPDATE users SET status = 'active' WHERE id = ? AND tenant_id = ?").run(user.id, tenant.id);
    db.prepare("UPDATE scim_people SET off_by = '' WHERE id = ?").run(row.id);
    await restorePerson(ctx.req, { ...user, status: 'active' });
    if (user.role === 'customer_admin') {
      noticeOfNewAdministrator({ tenantId: tenant.id, actor: ctx.req.user, login: { id: user.id, name: user.name, email: user.email }, how: 'restored' });
    }
    audit(ctx.req, { action: 'directory.person_switched_on', entity: 'user', entityId: user.id, tenantId: tenant.id, detail: { person: user.email } });
  }
  const fresh = personRow(row.id);
  const held = readJson(fresh.held);
  if (!held.plan_id && !held.lines?.length) return offerService(ctx, fresh);
  const reason = held.plan_id ? roomFor(ctx, fresh, { planId: held.plan_id, needLine: false, back: true }) : null;
  if (reason) return wait(ctx, fresh, reason === 'not_offered' ? 'back' : reason);
  restoreService(ctx, fresh, userOf(user.id), held);
}

/** Puts back the seat and the lines that were put aside. */
function restoreService(ctx, row, user, held, by = 'directory') {
  const { tenant } = ctx;
  db.transaction(() => {
    if (held.plan_id) db.prepare('UPDATE users SET plan_id = ? WHERE id = ? AND tenant_id = ?').run(held.plan_id, user.id, tenant.id);
    const ids = (held.lines ?? []).map(Number);
    if (ids.length) {
      db.prepare(`UPDATE extensions SET status = 'active' WHERE tenant_id = ? AND user_id = ? AND status = 'disabled' AND id IN (${ids.map(() => '?').join(',')})`)
        .run(tenant.id, user.id, ...ids);
    }
    db.prepare("UPDATE scim_people SET held = '', pending = '', pending_at = NULL, version = version + 1, updated_at = datetime('now') WHERE id = ?").run(row.id);
  })();
  if (held.plan_id) noteServiceStarted(tenant.id);
  linesChanged(ctx.req, { tenantId: tenant.id, entity: 'user', entityId: user.id });
  configurationTouched();
  audit(ctx.req, { action: 'directory.service_back', entity: 'user', entityId: user.id, tenantId: tenant.id, detail: { person: user.email, by } });
}

/** DELETE /Users/:id: switched off as above, then no longer the directory's. */
export async function removePerson(ctx, row) {
  const { tenant } = ctx;
  const user = userOf(row.user_id);
  if (user?.status === 'active') {
    const why = kept(ctx.settings, user);
    if (why) {
      await lastAdministrator(ctx, row, user, why);
      throw new ScimError(409, '', 'This is the only administrator of the account, or the one your directory may never switch off. Make somebody else an administrator first.');
    }
  }
  db.prepare('UPDATE scim_people SET wanted_active = 0 WHERE id = ?').run(row.id);
  if (user?.status === 'active') {
    if (tooManyLeaving(tenant.id)) holdLeaver(ctx, row, user);
    else await switchOff(ctx, personRow(row.id), user, { counted: true });
  } else if (user) {
    // Already off, and now gone from the directory: a question whether to
    // switch them on, or give them service, no longer stands (as for an off),
    // and a calendar kept for their return is let go.
    if (['back', 'admin_back'].includes(row.pending)) clearPending(row.id);
    await letCalendarsGo(ctx, user);
  }
  db.transaction(() => {
    db.prepare('DELETE FROM scim_group_members WHERE person_id = ?').run(row.id);
    db.prepare(
      `UPDATE scim_people SET state = 'removed', external_id = '', attributes = '', removed_at = datetime('now'),
              version = version + 1, updated_at = datetime('now') WHERE id = ? AND tenant_id = ?`,
    ).run(row.id, tenant.id);
  })();
  audit(ctx.req, { action: 'directory.person_removed', entity: 'user', entityId: row.user_id, tenantId: tenant.id, detail: { person: user?.email ?? row.user_name } });
}

// --------------------------------------------- the ones who wait instead ---

function wait(ctx, row, reason) {
  if (row.pending === reason) return;
  db.prepare("UPDATE scim_people SET pending = ?, pending_at = datetime('now'), version = version + 1, updated_at = datetime('now') WHERE id = ?").run(reason, row.id);
  note(ctx.tenant.id, 'WAIT', row.user_name, 202, WAITING[reason] ?? reason);
}

function clearPending(personId) {
  db.prepare("UPDATE scim_people SET pending = '', pending_at = NULL WHERE id = ?").run(personId);
}

/** How many people the directory switched off in the last hour, against how many it may. */
function tooManyLeaving(tenantId) {
  const gone = db.prepare("SELECT count(*) AS n FROM scim_people WHERE tenant_id = ? AND off_at > datetime('now', '-1 hour')").get(Number(tenantId)).n;
  const on = db.prepare("SELECT count(*) AS n FROM users WHERE tenant_id = ? AND status = 'active'").get(Number(tenantId)).n;
  return gone >= leaversAllowed(on + gone);
}

/**
 * One more than the directory may switch off within the hour: nothing changes
 * for them, they wait for an administrator, and the administrators are told
 * at once -- once an hour, with everybody who is waiting.
 */
function holdLeaver(ctx, row, user) {
  const { tenant } = ctx;
  const toldLately = db
    .prepare("SELECT 1 FROM scim_people WHERE tenant_id = ? AND pending = 'many_leaving' AND pending_at > datetime('now', '-1 hour')")
    .get(tenant.id);
  wait(ctx, row, 'many_leaving');
  audit(ctx.req, { action: 'directory.leaver_held', entity: 'user', entityId: user.id, tenantId: tenant.id, detail: { person: user.email } });
  if (!toldLately) {
    const names = db
      .prepare(`SELECT u.name FROM scim_people p JOIN users u ON u.id = p.user_id WHERE p.tenant_id = ? AND p.pending = 'many_leaving' ORDER BY p.pending_at, p.id`)
      .all(tenant.id)
      .map((r) => r.name);
    noticeOfDirectoryWaiting({ tenantId: tenant.id, kind: 'many_leaving', people: names });
  }
}

/**
 * The directory asked to switch off the account's last administrator, or the
 * one it may never switch off. Their phones go as any leaver's do -- a phone
 * on a desk keeps 911 -- and their login stays, sessions and all, so that
 * somebody can still run the account. The administrators and the billing
 * address are told, once a day at most.
 */
async function lastAdministrator(ctx, row, user, why) {
  const { tenant } = ctx;
  db.prepare('UPDATE scim_people SET wanted_active = 0 WHERE id = ?').run(row.id);
  putServiceAside(ctx, personRow(row.id), user);
  const fresh = personRow(row.id);
  const tellNow = fresh.pending !== 'last_admin' || !fresh.pending_at || Date.parse(`${fresh.pending_at.replace(' ', 'T')}Z`) < Date.now() - 86_400_000;
  if (tellNow) {
    db.prepare("UPDATE scim_people SET pending = 'last_admin', pending_at = datetime('now') WHERE id = ?").run(row.id);
    note(tenant.id, 'WAIT', row.user_name, 409, WAITING.last_admin);
    noticeOfDirectoryWaiting({ tenantId: tenant.id, kind: 'last_admin', people: [user.name] });
    audit(ctx.req, { action: 'directory.last_admin_kept', entity: 'user', entityId: user.id, tenantId: tenant.id, detail: { person: user.email, because: why } });
  }
}

// --------------------------------------------------------- phone service ---

/**
 * Why the directory may not start a seat for this person now, or null when it
 * may. 'not_offered' means it was never asked to: the administrator chose a
 * login only, or a group decides and they are in none.
 */
function roomFor(ctx, row, { planId = null, needLine = true, back = false } = {}) {
  const { tenant } = ctx;
  const s = settingsFor(tenant.id);
  if (!s?.auto_service) return back ? 'back' : 'not_offered';
  const deciding = db.prepare('SELECT id FROM scim_groups WHERE tenant_id = ? AND gives_service = 1').all(tenant.id).map((g) => g.id);
  if (deciding.length && !db.prepare(`SELECT 1 FROM scim_group_members WHERE person_id = ? AND group_id IN (${deciding.map(() => '?').join(',')})`).get(row.id, ...deciding)) {
    return back ? 'back' : 'not_offered';
  }
  const plan = planId ?? s.service_plan_id;
  if (!plan) return 'no_plan';
  let row2;
  try {
    row2 = assertPlanUsable(plan, tenant.reseller_id);
  } catch {
    return 'no_plan';
  }
  if (Number(row2.monthly_price_cents) > Number(s.service_price_cents)) return 'price_changed';
  const started = db
    .prepare('SELECT count(*) AS n FROM scim_people p JOIN users u ON u.id = p.user_id WHERE p.tenant_id = ? AND p.serviced = 1 AND p.id != ? AND u.plan_id IS NOT NULL')
    .get(tenant.id, row.id).n;
  if (started >= Number(s.service_max_seats)) return 'service_limit';
  const fresh = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id);
  try {
    assertTenantServed(fresh);
    assertSubscriptionAvailable(db, fresh);
  } catch {
    return 'account_limit';
  }
  if (needLine) {
    if (!freeExtension(tenant.id, s)) return 'no_extension';
    if (!spareNumber(tenant.id)) return 'no_number';
  }
  return null;
}

/** The first free extension in the range the administrator gave, or null. */
function freeExtension(tenantId, s) {
  const from = String(s.ext_from ?? '');
  const to = String(s.ext_to ?? '');
  if (!/^\d{2,6}$/.test(from) || !/^\d{2,6}$/.test(to) || from.length !== to.length || Number(to) < Number(from)) return null;
  for (let n = Number(from); n <= Number(to) && n - Number(from) < 10_000; n++) {
    const number = String(n).padStart(from.length, '0');
    if (db.prepare('SELECT 1 FROM extensions WHERE tenant_id = ? AND number = ?').get(Number(tenantId), number)) continue;
    try {
      assertNotServiceNumber(number);
      assertNumberFree(tenantId, number);
      return number;
    } catch {
      // Taken by something else, or one of the public's own numbers.
    }
  }
  return null;
}

const digits = (v) => String(v ?? '').replace(/\D/g, '').slice(-10);

/**
 * A spare number already on this account, or null. Never one the account shows
 * as its caller ID or that a dispatcher would ring back: pointing that at a new
 * starter would send somebody else's calls, and a 911 call-back, to them. And
 * never one ordered or taken from the reseller's stock.
 */
function spareNumber(tenantId) {
  const t = Number(tenantId);
  const used = new Set(
    [
      ...db.prepare('SELECT default_outbound_cid AS n FROM tenants WHERE id = ?').all(t),
      ...db.prepare('SELECT outbound_cid AS n FROM extensions WHERE tenant_id = ?').all(t),
      ...db.prepare('SELECT main_number AS n FROM sites WHERE tenant_id = ?').all(t),
      ...safeAll("SELECT caller_id AS n FROM sites WHERE tenant_id = ?", t),
      ...safeAll('SELECT callback_number AS n FROM e911_locations WHERE tenant_id = ?', t),
      ...safeAll('SELECT registered_callback AS n FROM e911_locations WHERE tenant_id = ?', t),
    ].map((r) => digits(r.n)).filter(Boolean),
  );
  return db
    .prepare("SELECT * FROM dids WHERE tenant_id = ? AND status = 'active' AND (destination_type = 'unrouted' OR destination_id IS NULL) ORDER BY e164")
    .all(t)
    .find((d) => !used.has(digits(d.e164))) ?? null;
}

const safeAll = (sql, ...args) => {
  try {
    return db.prepare(sql).all(...args);
  } catch {
    return [];
  }
};

/** A new person, or one added to a group that gives service: a seat if the directory may start one, else the waiting list. */
async function offerService(ctx, row) {
  const user = userOf(row.user_id);
  if (!user || user.status !== 'active' || row.pending) return;
  if (db.prepare('SELECT 1 FROM extensions WHERE user_id = ? AND tenant_id = ?').get(user.id, ctx.tenant.id)) return;
  const reason = roomFor(ctx, row);
  if (reason === 'not_offered') return;
  if (reason) return wait(ctx, row, reason);
  await startService(ctx, row, user);
}

/**
 * A line, its mailbox, a spare number on the account pointed at it, and the
 * plan the administrator chose. No phone: a phone is added on the Devices
 * page, where its 911 address is asked for. `by` is 'directory' or an
 * administrator giving it from the waiting list.
 */
export async function startService(ctx, row, user, { planId = null, by = 'directory' } = {}) {
  const { tenant } = ctx;
  const s = settingsFor(tenant.id);
  if (!(planId ?? s?.service_plan_id)) throw new HttpError(422, 'Choose the plan people from the directory are given first, under Staff directory.');
  const plan = assertPlanUsable(planId ?? s?.service_plan_id, tenant.reseller_id);
  const fresh = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id);
  assertTenantServed(fresh, 'give people service');
  if (!user.plan_id) assertSubscriptionAvailable(db, fresh);
  const number = freeExtension(tenant.id, s ?? {});
  if (!number) throw new HttpError(422, `No extension from ${s?.ext_from || '?'} to ${s?.ext_to || '?'} is free. Widen the range under Staff directory, or give ${user.name} service on the Users page.`);
  const did = spareNumber(tenant.id);
  if (!did) throw new HttpError(422, 'This account has no spare phone number. Add one under Phone numbers first.');
  const pin = randomPin(PIN_DIGITS);
  const ext = db.transaction(() => {
    db.prepare('INSERT INTO endpoint_users (tenant_id, user_id) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM endpoint_users WHERE tenant_id = ? AND user_id = ?)')
      .run(tenant.id, user.id, tenant.id, user.id);
    const id = db
      .prepare(
        `INSERT INTO extensions (tenant_id, user_id, number, display_name, email, voicemail_pin, assigned_type)
         VALUES (?, ?, ?, ?, ?, ?, 'user')`,
      )
      .run(tenant.id, user.id, number, user.name, user.email, encrypt(pin)).lastInsertRowid;
    db.prepare("UPDATE dids SET destination_type = 'extension', destination_id = ?, tenant_id = ? WHERE id = ? AND tenant_id = ?").run(id, tenant.id, did.id, tenant.id);
    db.prepare('UPDATE users SET plan_id = ? WHERE id = ? AND tenant_id = ?').run(plan.id, user.id, tenant.id);
    db.prepare("UPDATE scim_people SET serviced = 1, pending = '', pending_at = NULL, version = version + 1, updated_at = datetime('now') WHERE id = ?").run(row.id);
    return db.prepare('SELECT * FROM extensions WHERE id = ?').get(id);
  })();
  ensureBoxForExtension(ext);
  noteServiceStarted(tenant.id);
  configurationTouched();
  audit(ctx.req, {
    action: 'directory.service_started',
    entity: 'user',
    entityId: user.id,
    tenantId: tenant.id,
    detail: { person: user.email, extension: ext.number, number: did.e164, plan: plan.name, by },
  });
  // Told how to use it, as the portal tells them -- only at an address in the
  // account's own domains, for the reason the welcome email is.
  if (ownDomain(tenant.id, user.email, user.id)) {
    try {
      await mailer().send(phoneReadyEmail(user, ext, pin, did.e164, { ...brandForTenant(tenant.id) }));
    } catch (err) {
      console.error(`[directory] could not email service details to a person on tenant ${tenant.id}: ${err.message}`);
    }
  }
  return ext;
}

// ------------------------------------------------- what an administrator does ---

/**
 * An administrator's answer to somebody on the waiting list (routes/
 * staff-directory.js): give them service, leave them without it, agree to a
 * new price, switch off those the directory asked to, or keep them on.
 */
export async function answerWaiting(ctx, personId, answer) {
  const { tenant } = ctx;
  const row = db.prepare(`${PERSON_SQL} WHERE p.id = ? AND p.tenant_id = ?`).get(Number(personId), tenant.id);
  if (!row || !row.pending || !row.user_id) throw new HttpError(404, 'Nobody by that id is waiting.');
  const user = userOf(row.user_id);
  const held = readJson(row.held);
  switch (answer) {
    case 'give_service': {
      if (['many_leaving', 'last_admin', 'admin_back'].includes(row.pending)) throw new HttpError(422, 'That is not a question about service.');
      if (user.status !== 'active') throw new HttpError(422, `${user.name}'s login is switched off, so service cannot be started for them.`);
      if (held.plan_id || held.lines?.length) {
        const plan = held.plan_id ?? settingsFor(tenant.id)?.service_plan_id;
        if (plan && !user.plan_id) {
          assertPlanUsable(plan, tenant.reseller_id);
          assertSubscriptionAvailable(db, db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id));
        }
        restoreService(ctx, row, user, { ...held, plan_id: plan }, 'administrator');
      } else {
        await startService(ctx, row, user, { by: 'administrator' });
      }
      break;
    }
    case 'leave':
      if (['many_leaving', 'last_admin'].includes(row.pending)) throw new HttpError(422, 'Choose whether to switch them off instead.');
      clearPending(row.id);
      audit(ctx.req, { action: 'directory.left_without_service', entity: 'user', entityId: user.id, tenantId: tenant.id, detail: { person: user.email, was: row.pending } });
      break;
    case 'agree_price': {
      if (row.pending !== 'price_changed') throw new HttpError(422, 'Only a changed price is agreed to.');
      const s = settingsFor(tenant.id);
      const plan = assertPlanUsable(s.service_plan_id, tenant.reseller_id);
      db.prepare("UPDATE scim_settings SET service_price_cents = ?, service_allowed_by = ?, service_allowed_at = datetime('now') WHERE tenant_id = ?")
        .run(plan.monthly_price_cents, ctx.req.user.email, tenant.id);
      clearPending(row.id);
      audit(ctx.req, { action: 'directory.price_agreed', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: { plan: plan.name, monthly_price_cents: plan.monthly_price_cents } });
      ctx.settings = settingsFor(tenant.id);
      await offerService(ctx, personRow(row.id));
      break;
    }
    case 'switch_off':
      if (row.pending !== 'many_leaving') throw new HttpError(422, 'Only people the directory asked to switch off are switched off from here.');
      clearPending(row.id);
      if (user.status === 'active') {
        const why = kept(settingsFor(tenant.id), user);
        if (why) throw new HttpError(409, `${user.name} is the only administrator, or the one the directory may never switch off. Make somebody else an administrator first.`);
        await switchOff(ctx, personRow(row.id), user, { why: 'administrator' });
      } else if (!row.wanted_active) {
        // Switched off on the Users page while held, which kept the calendar
        // for a return. The directory had already said off, and it does not
        // say so again, so the calendar is let go now, as setActive would.
        await letCalendarsGo(ctx, user);
      }
      break;
    case 'switch_on':
      // An administrator the directory sent back, switched on by another administrator.
      if (row.pending !== 'admin_back') throw new HttpError(422, 'Only an administrator the directory sent back is switched on from here.');
      // Only while what the question was about still holds: the directory
      // still wants them on, and the login is off because the directory
      // switched it off. Otherwise the question is stale -- they were deleted,
      // or switched on or off on the Users page since -- and answering it would
      // switch on a login an administrator switched off. It is taken off the
      // list, and nothing else is done.
      if (!row.wanted_active || row.state === 'removed') {
        clearPending(row.id);
        throw new HttpError(422, 'The directory no longer asks for this login to be switched on, so nothing was changed.');
      }
      if (user.status === 'active' || row.off_by !== 'directory') {
        clearPending(row.id);
        throw new HttpError(422, 'This login was switched on or off on the Users page since, so nothing was changed. Use the Users page to switch it on.');
      }
      clearPending(row.id);
      await switchOn(ctx, personRow(row.id), user);
      break;
    case 'keep_on':
      if (row.pending !== 'many_leaving') throw new HttpError(422, 'Only people the directory asked to switch off are kept from here.');
      clearPending(row.id);
      audit(ctx.req, { action: 'directory.leaver_kept', entity: 'user', entityId: user.id, tenantId: tenant.id, detail: { person: user.email } });
      break;
    default:
      throw new HttpError(422, 'Choose give_service, leave, agree_price, switch_off, switch_on or keep_on.');
  }
  return db.prepare(`${PERSON_SQL} WHERE p.id = ?`).get(row.id);
}

/** Everybody waiting, for the page. */
export function waitingOn(tenantId) {
  return db
    .prepare(`${PERSON_SQL} WHERE p.tenant_id = ? AND p.pending != '' AND p.user_id IS NOT NULL ORDER BY p.pending_at, p.id`)
    .all(Number(tenantId))
    .map((r) => ({
      id: r.id,
      user_id: r.user_id,
      name: r.name,
      email: r.email,
      reason: r.pending,
      sentence: WAITING[r.pending] ?? r.pending,
      since: r.pending_at,
      active: r.user_status === 'active',
      removed: r.state === 'removed',
    }));
}

/** Stops the directory managing somebody: it keeps the login, and the directory sees them as one it has not met. */
export function unmanage(ctx, userId) {
  const row = db.prepare("SELECT * FROM scim_people WHERE tenant_id = ? AND user_id = ? AND state != 'removed'").get(ctx.tenant.id, Number(userId));
  if (!row) throw new HttpError(404, 'The directory does not manage that person.');
  db.transaction(() => {
    db.prepare('DELETE FROM scim_group_members WHERE person_id = ?').run(row.id);
    db.prepare("UPDATE scim_people SET state = 'removed', user_id = NULL, external_id = '', attributes = '', pending = '', removed_at = datetime('now') WHERE id = ?").run(row.id);
  })();
  return row;
}

// ---------------------------------------------------------------- groups ---

const GROUP_SQL = 'SELECT * FROM scim_groups';

export function groupsOf(tenantId) {
  return db.prepare(`${GROUP_SQL} WHERE tenant_id = ? ORDER BY id`).all(Number(tenantId));
}

export function groupById(tenantId, publicId) {
  const g = db.prepare(`${GROUP_SQL} WHERE tenant_id = ? AND public_id = ?`).get(Number(tenantId), String(publicId));
  if (!g) throw new ScimError(404, '', 'No such group.');
  return g;
}

const membersOf = (groupId) =>
  db
    .prepare("SELECT p.id, p.public_id, u.name FROM scim_group_members m JOIN scim_people p ON p.id = m.person_id LEFT JOIN users u ON u.id = p.user_id WHERE m.group_id = ? AND p.state != 'removed' ORDER BY p.id")
    .all(groupId);

export function groupResource(g, base, { members = true } = {}) {
  return {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
    id: g.public_id,
    ...(g.external_id ? { externalId: g.external_id } : {}),
    displayName: g.display_name,
    ...(members ? { members: membersOf(g.id).map((m) => ({ value: m.public_id, display: m.name ?? undefined, $ref: `${base}/Users/${m.public_id}` })) } : {}),
    meta: {
      resourceType: 'Group',
      created: isoOf(g.created_at),
      lastModified: isoOf(g.updated_at),
      location: `${base}/Groups/${g.public_id}`,
      version: `W/"${g.version}"`,
    },
  };
}

export function groupMatches(g, conditions) {
  return conditions.every(({ path, value }) => {
    const text = (v) => String(v ?? '').toLowerCase();
    switch (path) {
      case 'displayname': return text(g.display_name) === text(value);
      case 'externalid': return g.external_id !== '' && g.external_id === String(value ?? '');
      case 'id': return g.public_id === String(value ?? '');
      case 'members.value': return membersOf(g.id).some((m) => m.public_id === String(value ?? ''));
      default: return false;
    }
  });
}

/** People of this account by SCIM id. Ids that are not of this account are left out, and said once in the log. */
function peopleByIds(ctx, values) {
  const ids = [...new Set(values.map((v) => String(single(v && typeof v === 'object' && !Array.isArray(v) ? v.value : v) ?? '')))].filter(Boolean);
  const found = [];
  for (const id of ids) {
    const p = db.prepare("SELECT id FROM scim_people WHERE tenant_id = ? AND public_id = ? AND state != 'removed' AND user_id IS NOT NULL").get(ctx.tenant.id, id);
    if (p) found.push(p.id);
    else ctx.ignored.add(`members (an id that is not a person here)`);
  }
  return found;
}

const asList = (value) => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);

export async function createGroup(ctx, body) {
  const { tenant } = ctx;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ScimError(400, 'invalidSyntax', 'The body must be a JSON object.');
  const name = readText(body.displayName, 'displayName', 200);
  if (!name) throw new ScimError(400, 'invalidValue', 'displayName is required.');
  if (db.prepare('SELECT count(*) AS n FROM scim_groups WHERE tenant_id = ?').get(tenant.id).n >= LIMITS.groups) {
    throw new ScimError(409, '', `This account has ${LIMITS.groups} groups from the directory, the most it can have.`);
  }
  if (db.prepare('SELECT 1 FROM scim_groups WHERE tenant_id = ? AND lower(display_name) = lower(?)').get(tenant.id, name)) {
    throw new ScimError(409, 'uniqueness', 'A group with this displayName is already here.');
  }
  const members = peopleByIds(ctx, asList(body.members));
  if (members.length > LIMITS.members) throw new ScimError(400, 'tooMany', `A group can have at most ${LIMITS.members} members.`);
  const id = db.transaction(() => {
    const gid = db.prepare('INSERT INTO scim_groups (tenant_id, public_id, external_id, display_name) VALUES (?, ?, ?, ?)')
      .run(tenant.id, newId(), readText(body.externalId, 'externalId', 200), name).lastInsertRowid;
    const add = db.prepare('INSERT OR IGNORE INTO scim_group_members (group_id, person_id) VALUES (?, ?)');
    for (const m of members) add.run(gid, m);
    return gid;
  })();
  audit(ctx.req, { action: 'directory.group_created', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: { group: name, members: members.length } });
  return db.prepare(`${GROUP_SQL} WHERE id = ?`).get(id);
}

/** PUT or PATCH of a group: its name, and who is in it. What a group gives follows the people who join or leave. */
export async function writeGroup(ctx, g, { ops = null, body = null }) {
  const { tenant } = ctx;
  let name = g.display_name;
  let externalId = g.external_id;
  const before = new Set(membersOf(g.id).map((m) => m.id));
  let after = new Set(before);
  if (body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ScimError(400, 'invalidSyntax', 'The body must be a JSON object.');
    name = readText(body.displayName, 'displayName', 200);
    externalId = readText(body.externalId, 'externalId', 200);
    after = new Set(peopleByIds(ctx, asList(body.members)));
  } else {
    for (const { op, path, where, value } of ops) {
      if (path === 'displayname') {
        if (op === 'remove') throw new ScimError(400, 'mutability', 'displayName cannot be removed.');
        name = readText(value, 'displayName', 200);
      } else if (path === 'externalid') {
        externalId = op === 'remove' ? '' : readText(value, 'externalId', 200);
      } else if (path === 'members' || path === 'members.value') {
        if (where) {
          if (op !== 'remove' || where.attr !== 'value') throw new ScimError(400, 'invalidPath', 'Members are chosen by value, to be removed.');
          for (const id of peopleByIds(ctx, [where.value])) after.delete(id);
        } else if (op === 'remove') {
          const list = asList(value);
          if (!list.length) after.clear();
          else for (const id of peopleByIds(ctx, list)) after.delete(id);
        } else {
          const ids = peopleByIds(ctx, asList(value));
          if (op === 'replace') after = new Set(ids);
          else for (const id of ids) after.add(id);
        }
      } else {
        ctx.ignored.add(path);
      }
    }
  }
  if (!name) throw new ScimError(400, 'invalidValue', 'displayName is required.');
  if (after.size > LIMITS.members) throw new ScimError(400, 'tooMany', `A group can have at most ${LIMITS.members} members.`);
  if (name.toLowerCase() !== g.display_name.toLowerCase() &&
      db.prepare('SELECT 1 FROM scim_groups WHERE tenant_id = ? AND id != ? AND lower(display_name) = lower(?)').get(tenant.id, g.id, name)) {
    throw new ScimError(409, 'uniqueness', 'A group with this displayName is already here.');
  }
  const joined = [...after].filter((id) => !before.has(id));
  const left = [...before].filter((id) => !after.has(id));
  db.transaction(() => {
    db.prepare("UPDATE scim_groups SET display_name = ?, external_id = ?, version = version + 1, updated_at = datetime('now') WHERE id = ? AND tenant_id = ?")
      .run(name, externalId, g.id, tenant.id);
    const add = db.prepare('INSERT OR IGNORE INTO scim_group_members (group_id, person_id) VALUES (?, ?)');
    const drop = db.prepare('DELETE FROM scim_group_members WHERE group_id = ? AND person_id = ?');
    for (const id of joined) add.run(g.id, id);
    for (const id of left) drop.run(g.id, id);
  })();
  if (joined.length || left.length || name !== g.display_name) {
    audit(ctx.req, { action: 'directory.group_updated', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: { group: name, joined: joined.length, left: left.length } });
  }
  await groupsChanged(ctx, [...joined, ...left]);
  return db.prepare(`${GROUP_SQL} WHERE id = ?`).get(g.id);
}

export async function removeGroup(ctx, g) {
  const people = membersOf(g.id).map((m) => m.id);
  db.prepare('DELETE FROM scim_groups WHERE id = ? AND tenant_id = ?').run(g.id, ctx.tenant.id);
  audit(ctx.req, { action: 'directory.group_removed', entity: 'tenant', entityId: ctx.tenant.id, tenantId: ctx.tenant.id, detail: { group: g.display_name } });
  await groupsChanged(ctx, people);
}

/**
 * What groups give, for these people: supervisor where a group gives it (and
 * taken away where the last such group they were in no longer does), and
 * service offered to those now in a group that gives it. Never a role.
 */
export async function groupsChanged(ctx, personIds) {
  const { tenant } = ctx;
  for (const pid of new Set(personIds)) {
    const row = personRow(pid);
    if (!row || row.state === 'removed' || !row.user_id || Number(row.tenant_id) !== Number(tenant.id)) continue;
    const groups = db.prepare('SELECT g.* FROM scim_group_members m JOIN scim_groups g ON g.id = m.group_id WHERE m.person_id = ?').all(pid);
    const monitor = groups.some((g) => g.gives_monitor);
    // Given by a group, and taken away again only where a group gave it: a
    // supervisor made in the portal stays one whatever groups they are in.
    const set = monitor && !row.can_monitor ? 1 : !monitor && row.can_monitor && row.gave_monitor ? 0 : null;
    if (set !== null) {
      db.prepare('UPDATE users SET can_monitor = ? WHERE id = ? AND tenant_id = ?').run(set, row.user_id, tenant.id);
      db.prepare('UPDATE scim_people SET gave_monitor = ? WHERE id = ?').run(set, pid);
      audit(ctx.req, { action: 'directory.supervisor_set', entity: 'user', entityId: row.user_id, tenantId: tenant.id, detail: { person: row.email, supervisor: Boolean(set) } });
    }
    if (groups.some((g) => g.gives_service)) await offerService(ctx, row);
  }
}

// ------------------------------------------------------------- the sweep ---

/**
 * Hourly: the log trimmed, and a last administrator the directory asked to
 * switch off is switched off once the account has another one -- unless they
 * are the one it may never switch off, who waits for another to be chosen.
 */
export async function runDirectorySweep() {
  trimLog();
  const waiting = db
    .prepare(`SELECT p.*, s.enabled FROM scim_people p JOIN scim_settings s ON s.tenant_id = p.tenant_id WHERE p.pending = 'last_admin' AND p.state != 'removed' AND p.user_id IS NOT NULL`)
    .all();
  for (const p of waiting) {
    try {
      await settleLastAdmin(p);
    } catch (err) {
      console.error(`[directory] tenant ${p.tenant_id}: ${err.message}`);
    }
  }
}

/** One waiting administrator, looked at again. */
export async function settleLastAdmin(p) {
  if (!p.enabled || p.wanted_active) return;
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(p.tenant_id);
  const settings = settingsFor(p.tenant_id);
  const user = userOf(p.user_id);
  if (!tenant || !user || Number(user.tenant_id) !== Number(tenant.id)) return;
  const ctx = contextFor({ tenant, settings, token: { name: 'carried out later' } });
  if (user.status !== 'active') {
    // Switched off on the Users page while held, which kept the calendar for
    // a return. The directory had already said off, and it does not say so
    // again, so the calendar is let go now, as setActive would.
    clearPending(p.id);
    return letCalendarsGo(ctx, user);
  }
  if (kept(settings, user)) return;
  await switchOff(ctx, personRow(p.id), user, { why: 'directory, once another administrator existed' });
}

/** For the page: how many people the directory manages, and when it last spoke. */
export function summaryOf(tenantId) {
  const t = Number(tenantId);
  const count = (sql) => db.prepare(sql).get(t).n;
  return {
    managed: count("SELECT count(*) AS n FROM scim_people WHERE tenant_id = ? AND state = 'managed'"),
    listed: count("SELECT count(*) AS n FROM scim_people WHERE tenant_id = ? AND state = 'listed'"),
    removed: count("SELECT count(*) AS n FROM scim_people WHERE tenant_id = ? AND state = 'removed' AND user_id IS NOT NULL"),
    groups: count('SELECT count(*) AS n FROM scim_groups WHERE tenant_id = ?'),
    waiting: count("SELECT count(*) AS n FROM scim_people WHERE tenant_id = ? AND pending != '' AND user_id IS NOT NULL"),
    started_seats: count("SELECT count(*) AS n FROM scim_people p JOIN users u ON u.id = p.user_id WHERE p.tenant_id = ? AND p.serviced = 1 AND u.plan_id IS NOT NULL"),
  };
}

/** Who the directory manages, by login id, for the Users page's mark. */
export function managedLogins(tenantId) {
  return db
    .prepare("SELECT user_id, state, created_at, updated_at FROM scim_people WHERE tenant_id = ? AND user_id IS NOT NULL AND state IN ('managed', 'removed') ORDER BY id")
    .all(Number(tenantId));
}

export { bareName };
