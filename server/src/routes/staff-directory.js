import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { throttle } from '../middleware/throttle.js';
import { requireRole } from '../middleware/auth.js';
import { assertPlanUsable } from '../lib/plans.js';
import { directoryOpenFor, platformSetting, setPlatformSetting } from '../lib/platform-settings.js';
import {
  LIMITS, WAITING, answerWaiting, createToken, ensureListed, groupsChanged, groupsOf, logFor, managedLogins, revokeToken,
  settingsFor, summaryOf, tokensFor, unmanage, waitingOn,
} from '../services/directory.js';
import { noticeOfDirectoryChange } from '../services/account-notices.js';

/**
 * The staff directory's page in the portal (Settings, Account): switching it
 * on, the tokens Entra or Okta sign in with, what its groups give, the people
 * waiting for an administrator, and what it has asked lately.
 *
 * Every change is the account's own administrator's, checked here by role and
 * not with requireCustomerAdmin, which lets resellers and the platform
 * through: a token can switch off a whole company, and the charges it can
 * start are the customer's to accept. A reseller or the platform may read the
 * page for an account they look after, and switch the directory off, and
 * nothing else. API keys reach none of it (services/api-keys.js AREAS).
 *
 * Called /api/staff-directory and not /api/directory: "Directory" already
 * means the phone list in the portal and on the phones.
 */
export const router = Router();

const base = () => String(process.env.PUBLIC_BASE_URL ?? '').replace(/\/$/, '');

/** The account the page is about, for whoever may read it. */
function accountOf(req) {
  const tenant = req.scope.resolveTenant(req);
  const role = req.user.role;
  // A plain user, and anybody else's administrator, never.
  if (role === 'customer_user' || (role === 'customer_admin' && Number(req.user.tenant_id) !== Number(tenant.id))) {
    throw new HttpError(403, 'Only an administrator of the account can see its staff directory.');
  }
  return tenant;
}

/** The account, for a change: its own administrator only. */
function ownAccount(req) {
  const tenant = accountOf(req);
  if (req.user.role !== 'customer_admin' || req.user.is_staff || req.user.link || req.apiKey || Number(req.user.tenant_id) !== Number(tenant.id)) {
    throw new HttpError(403, 'Only an administrator of the account can change its staff directory. Your provider can switch it off.');
  }
  return tenant;
}

/** What an administrator's own actions go through: the same steps as the directory's, in their name. */
const contextOf = (req, tenant) => ({ tenant, settings: settingsFor(tenant.id), token: null, req, ignored: new Set() });

/** Plans the directory may give people, as the account's reseller sells them. */
function plansFor(tenant) {
  return db
    .prepare("SELECT id, name, monthly_price_cents FROM plans WHERE status = 'active' AND (reseller_id IS NULL OR reseller_id = ?) ORDER BY monthly_price_cents, name")
    .all(tenant.reseller_id);
}

const administratorsOf = (tenantId) =>
  db.prepare("SELECT id, name, email FROM users WHERE tenant_id = ? AND role = 'customer_admin' AND status = 'active' ORDER BY name").all(Number(tenantId));

function shown(tenant) {
  const s = settingsFor(tenant.id);
  const plan = s?.service_plan_id ? db.prepare('SELECT id, name, monthly_price_cents, status FROM plans WHERE id = ?').get(s.service_plan_id) : null;
  return {
    available: directoryOpenFor(tenant),
    base_url_set: Boolean(base()),
    scim_url: base() ? `${base()}/scim/v2` : '',
    set_up: Boolean(s),
    enabled: Boolean(s?.enabled),
    protected_user_id: s?.protected_user_id ?? null,
    auto_service: Boolean(s?.auto_service),
    service_plan_id: s?.service_plan_id ?? null,
    service_plan: plan,
    // The plan costs more now than when the administrator agreed: nobody is
    // given it until they agree again (the waiting list says so).
    price_changed: Boolean(plan && s?.auto_service && Number(plan.monthly_price_cents) > Number(s.service_price_cents)),
    service_max_seats: s?.service_max_seats ?? 0,
    service_price_cents: s?.service_price_cents ?? 0,
    ext_from: s?.ext_from ?? '',
    ext_to: s?.ext_to ?? '',
    service_allowed_by: s?.service_allowed_by ?? '',
    service_allowed_at: s?.service_allowed_at ?? null,
    send_welcome: s ? Boolean(s.send_welcome) : true,
    last_contact_at: s?.last_contact_at ?? null,
    updated_by: s?.updated_by ?? '',
    updated_at: s?.updated_at ?? null,
    tokens: tokensFor(tenant.id),
    summary: summaryOf(tenant.id),
    limits: LIMITS,
    plans: plansFor(tenant),
    administrators: administratorsOf(tenant.id),
  };
}

/**
 * The page as somebody of the platform's limited staff reads it: what is set,
 * without the administrators' addresses (lib/platform-policy.js).
 */
function forLimited(req, data) {
  if (!req.user.platform_role) return data;
  const { administrators: _a, service_allowed_by: _s, updated_by: _u, ...rest } = data;
  return { ...rest, tokens: rest.tokens.map(({ created_by: _c, ...t }) => t) };
}

router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = accountOf(req);
    res.json({ data: forLimited(req, { ...shown(tenant), can_change: req.user.role === 'customer_admin' && !req.user.is_staff }) });
  }),
);

const range = z.string().trim().regex(/^(\d{2,6})?$/, 'Two to six digits, or empty');
const settingsSchema = z.object({
  enabled: z.boolean(),
  auto_service: z.boolean().optional(),
  service_plan_id: z.number().int().positive().nullable().optional(),
  service_max_seats: z.number().int().min(0).max(LIMITS.people).optional(),
  ext_from: range.optional(),
  ext_to: range.optional(),
  send_welcome: z.boolean().optional(),
  protected_user_id: z.number().int().positive().nullable().optional(),
  accept_charges: z.boolean().optional(),
});

const money = (cents) => `$${(Number(cents) / 100).toFixed(2)}`;
const SAYS = ['enabled', 'auto_service', 'service_plan_id', 'service_max_seats', 'service_price_cents', 'ext_from', 'ext_to', 'send_welcome', 'protected_user_id'];

/** What changed, in words for the notice. */
function changesOf(before, after) {
  if (!before) return [];
  const rows = [];
  if (Boolean(before.auto_service) !== Boolean(after.auto_service)) rows.push(['Phone service', after.auto_service ? 'Given by the directory' : 'A login only']);
  if (Number(before.service_max_seats) !== Number(after.service_max_seats)) rows.push(['Seats it may start', String(after.service_max_seats)]);
  if (Number(before.service_plan_id ?? 0) !== Number(after.service_plan_id ?? 0) || Number(before.service_price_cents) !== Number(after.service_price_cents)) {
    rows.push(['Plan', after.service_plan_id ? `${db.prepare('SELECT name FROM plans WHERE id = ?').get(after.service_plan_id)?.name ?? '?'}, ${money(after.service_price_cents)} a month` : 'None']);
  }
  if (before.ext_from !== after.ext_from || before.ext_to !== after.ext_to) rows.push(['Extensions', after.ext_from ? `${after.ext_from} to ${after.ext_to}` : 'None']);
  if (Number(before.protected_user_id ?? 0) !== Number(after.protected_user_id ?? 0)) {
    rows.push(['Never switched off', after.protected_user_id ? db.prepare('SELECT email FROM users WHERE id = ?').get(after.protected_user_id)?.email ?? '?' : 'Only the last administrator']);
  }
  if (Boolean(before.send_welcome) !== Boolean(after.send_welcome)) rows.push(['Welcome email', after.send_welcome ? 'Sent' : 'Not sent']);
  return rows;
}

/**
 * Tells the account's other administrators, as single sign-on does: a
 * directory decides who has a login here and can switch everybody off, so
 * whoever sets it up or changes it -- an administrator, or somebody outside
 * the account -- is named to the rest at once. Answers the words for the log.
 */
function tellAccount(req, tenantId, before, after, more = []) {
  const wasOn = Boolean(before?.enabled);
  const isOn = Boolean(after?.enabled);
  const same = before && after && SAYS.every((k) => String(before[k] ?? '') === String(after[k] ?? ''));
  if (same && !more.length) return {};
  const change = isOn && !wasOn ? 'directory_on' : wasOn && !isOn ? 'directory_off' : 'directory_changed';
  if (!wasOn && !isOn && !more.length) return {};
  const told = noticeOfDirectoryChange({ tenantId, actor: req.user, change, more: [...changesOf(before, after), ...more] });
  return { administrators_emailed: told };
}

router.put(
  '/',
  wrap(async (req, res) => {
    const tenant = ownAccount(req);
    const body = parse(settingsSchema, req.body ?? {});
    const before = settingsFor(tenant.id);
    const next = {
      enabled: body.enabled ? 1 : 0,
      auto_service: (body.auto_service ?? Boolean(before?.auto_service)) ? 1 : 0,
      service_plan_id: body.service_plan_id !== undefined ? body.service_plan_id : before?.service_plan_id ?? null,
      service_max_seats: body.service_max_seats ?? before?.service_max_seats ?? 0,
      ext_from: body.ext_from ?? before?.ext_from ?? '',
      ext_to: body.ext_to ?? before?.ext_to ?? '',
      send_welcome: (body.send_welcome ?? (before ? Boolean(before.send_welcome) : true)) ? 1 : 0,
      protected_user_id: body.protected_user_id !== undefined ? body.protected_user_id : before?.protected_user_id ?? null,
      service_price_cents: before?.service_price_cents ?? 0,
      service_allowed_by: before?.service_allowed_by ?? '',
      service_allowed_at: before?.service_allowed_at ?? null,
    };
    if (next.enabled && !before?.enabled) {
      if (!directoryOpenFor(tenant)) throw new HttpError(403, 'Your provider has not made the staff directory available for this account.');
      if (!base()) throw new HttpError(422, 'PUBLIC_BASE_URL is not set on this server, so a directory would have no address to send people to. Ask your provider.');
      // As with single sign-on: an unchecked self-service sign-up does not
      // decide who has a login.
      if (tenant.calling_restricted && tenant.restricted_by === 'signup') {
        throw new HttpError(403, 'The staff directory can be set up once your account has been checked.');
      }
    }
    if (next.protected_user_id && !db.prepare("SELECT 1 FROM users WHERE id = ? AND tenant_id = ? AND role = 'customer_admin'").get(next.protected_user_id, tenant.id)) {
      throw new HttpError(422, 'Validation failed', { protected_user_id: 'Choose one of the account’s administrators' });
    }
    const fields = {};
    if ((next.ext_from === '') !== (next.ext_to === '') || (next.ext_from && (next.ext_from.length !== next.ext_to.length || Number(next.ext_to) < Number(next.ext_from)))) {
      fields.ext_to = 'From and to, with as many digits each, the second no lower than the first';
    }
    let plan = null;
    if (next.auto_service) {
      if (!next.service_plan_id) fields.service_plan_id = 'The plan people from the directory are given';
      if (!next.ext_from) fields.ext_from = 'The extensions people from the directory are given';
      if (!next.service_max_seats) fields.service_max_seats = 'How many people the directory may start service for';
    }
    if (Object.keys(fields).length) throw new HttpError(422, 'Validation failed', fields);
    if (next.service_plan_id) plan = assertPlanUsable(next.service_plan_id, tenant.reseller_id);

    // The charges are the customer's to accept. Starting service, more seats,
    // or a plan that costs more than the one agreed to: asked once, here, with
    // the most it can come to; the same or less is not asked again.
    if (next.auto_service && plan) {
      const rises =
        !before?.auto_service ||
        Number(next.service_max_seats) > Number(before.service_max_seats) ||
        Number(plan.monthly_price_cents) > Number(before.service_price_cents) ||
        Number(plan.id) !== Number(before.service_plan_id);
      if (rises && !body.accept_charges) {
        const most = Number(plan.monthly_price_cents) * Number(next.service_max_seats);
        throw new HttpError(422, `Each person the directory gives service to is billed ${money(plan.monthly_price_cents)} a month on the ${plan.name} plan, for up to ${next.service_max_seats}: at most ${money(most)} a month more. Tick to agree.`, {
          accept_charges: `Up to ${money(most)} a month`,
        });
      }
      if (rises) {
        next.service_price_cents = plan.monthly_price_cents;
        next.service_allowed_by = req.user.email;
        next.service_allowed_at = new Date().toISOString().replace('T', ' ').slice(0, 19);
      }
    }

    db.prepare(
      `INSERT INTO scim_settings (tenant_id, enabled, protected_user_id, auto_service, service_plan_id, service_max_seats, service_price_cents,
                                  ext_from, ext_to, service_allowed_by, service_allowed_at, send_welcome, updated_by, updated_at)
       VALUES (@tenant_id, @enabled, @protected_user_id, @auto_service, @service_plan_id, @service_max_seats, @service_price_cents,
               @ext_from, @ext_to, @service_allowed_by, @service_allowed_at, @send_welcome, @by, datetime('now'))
       ON CONFLICT(tenant_id) DO UPDATE SET enabled = excluded.enabled, protected_user_id = excluded.protected_user_id,
         auto_service = excluded.auto_service, service_plan_id = excluded.service_plan_id, service_max_seats = excluded.service_max_seats,
         service_price_cents = excluded.service_price_cents, ext_from = excluded.ext_from, ext_to = excluded.ext_to,
         service_allowed_by = excluded.service_allowed_by, service_allowed_at = excluded.service_allowed_at,
         send_welcome = excluded.send_welcome, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).run({ tenant_id: tenant.id, ...next, by: req.user.email });
    if (next.enabled) ensureListed(tenant.id);
    const after = settingsFor(tenant.id);
    const told = tellAccount(req, tenant.id, before, after);
    const { accept_charges, ...logged } = body;
    audit(req, { action: 'directory.configured', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: { ...logged, ...(accept_charges ? { charges_accepted: true } : {}), ...told } });
    res.json({ data: { ...shown(tenant), can_change: true } });
  }),
);

/**
 * Switched off: tokens stop working at once, and nobody is switched off or
 * deleted -- everything the directory made stays as it is. The one change a
 * reseller or the platform may make here.
 */
router.delete(
  '/',
  wrap(async (req, res) => {
    const tenant = accountOf(req);
    const before = settingsFor(tenant.id);
    if (before?.enabled) {
      db.prepare("UPDATE scim_settings SET enabled = 0, updated_by = ?, updated_at = datetime('now') WHERE tenant_id = ?").run(req.user.email, tenant.id);
    }
    const told = before?.enabled ? tellAccount(req, tenant.id, before, settingsFor(tenant.id)) : {};
    audit(req, { action: 'directory.switched_off', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: { was_on: Boolean(before?.enabled), ...told } });
    res.json({ data: forLimited(req, { ...shown(tenant), can_change: req.user.role === 'customer_admin' && !req.user.is_staff }) });
  }),
);

// ---------------------------------------------------------------- tokens ---

const tokenSchema = z.object({ name: z.string().trim().min(1, 'A name, like "Entra ID"').max(60) });
const madeTokens = throttle({ name: 'directory-token', limit: 20, windowMs: 60 * 60_000 });

router.post(
  '/tokens',
  madeTokens,
  wrap(async (req, res) => {
    const tenant = ownAccount(req);
    const { name } = parse(tokenSchema, req.body ?? {});
    const made = createToken({ tenantId: tenant.id, name, by: req.user.email });
    const told = noticeOfDirectoryChange({ tenantId: tenant.id, actor: req.user, change: 'directory_changed', more: [['Token', `${name} (${made.prefix}), made`]] });
    audit(req, { action: 'directory.token_created', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: { name, prefix: made.prefix, administrators_emailed: told } });
    // The only time the whole token is shown.
    res.status(201).json({ data: made });
  }),
);

router.delete(
  '/tokens/:id',
  wrap(async (req, res) => {
    const tenant = ownAccount(req);
    const t = revokeToken(tenant.id, req.params.id, req.user.email);
    const told = t.revoked_at ? 0 : noticeOfDirectoryChange({ tenantId: tenant.id, actor: req.user, change: 'directory_changed', more: [['Token', `${t.name} (scim_${t.prefix}), revoked`]] });
    audit(req, { action: 'directory.token_revoked', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: { name: t.name, prefix: `scim_${t.prefix}`, administrators_emailed: told } });
    res.json({ data: tokensFor(tenant.id) });
  }),
);

// ---------------------------------------------------------------- groups ---

function groupsShown(tenantId) {
  const count = db.prepare('SELECT count(*) AS n FROM scim_group_members WHERE group_id = ?');
  return groupsOf(tenantId).map((g) => ({
    id: g.id,
    display_name: g.display_name,
    external_id: g.external_id,
    gives_monitor: Boolean(g.gives_monitor),
    gives_service: Boolean(g.gives_service),
    members: count.get(g.id).n,
    updated_at: g.updated_at,
  }));
}

router.get(
  '/groups',
  wrap(async (req, res) => {
    const tenant = accountOf(req);
    res.json({ data: groupsShown(tenant.id) });
  }),
);

const groupSchema = z.object({
  gives_monitor: z.boolean().optional(),
  gives_service: z.boolean().optional(),
  password: z.string().max(200).optional(),
});
const askedAgain = throttle({ name: 'directory-password', limit: 20, windowMs: 60 * 60_000 });

/**
 * What a group gives. Never a role: a directory cannot make anybody an
 * administrator. Supervisor lets its members listen in to calls, so making a
 * group give it asks for the administrator's password again -- a page left
 * open is not enough.
 */
router.put(
  '/groups/:id',
  askedAgain,
  wrap(async (req, res) => {
    const tenant = ownAccount(req);
    const body = parse(groupSchema, req.body ?? {});
    const g = db.prepare('SELECT * FROM scim_groups WHERE id = ? AND tenant_id = ?').get(Number(req.params.id), tenant.id);
    if (!g) throw new HttpError(404, 'That group is not on this account');
    const monitor = body.gives_monitor ?? Boolean(g.gives_monitor);
    const service = body.gives_service ?? Boolean(g.gives_service);
    if (monitor && !g.gives_monitor && !bcrypt.compareSync(String(body.password ?? ''), req.user.password_hash || '')) {
      audit(req, { action: 'directory.group_refused', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: { group: g.display_name, refused: 'wrong password' } });
      throw new HttpError(422, 'Type your password again to let a group make people supervisors.', { password: 'That password is not right' });
    }
    if (monitor === Boolean(g.gives_monitor) && service === Boolean(g.gives_service)) return res.json({ data: groupsShown(tenant.id) });
    db.prepare("UPDATE scim_groups SET gives_monitor = ?, gives_service = ?, updated_at = datetime('now') WHERE id = ?").run(monitor ? 1 : 0, service ? 1 : 0, g.id);
    const members = db.prepare('SELECT person_id FROM scim_group_members WHERE group_id = ?').all(g.id).map((m) => m.person_id);
    await groupsChanged(contextOf(req, tenant), members);
    const says = [monitor ? 'makes its members supervisors' : '', service ? 'gives its members phone service' : ''].filter(Boolean).join(' and ') || 'gives nothing';
    const told = noticeOfDirectoryChange({ tenantId: tenant.id, actor: req.user, change: 'directory_changed', more: [['Group', `${g.display_name}: now ${says}`]] });
    audit(req, { action: 'directory.group_changed', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: { group: g.display_name, gives_monitor: monitor, gives_service: service, members: members.length, administrators_emailed: told } });
    res.json({ data: groupsShown(tenant.id) });
  }),
);

// --------------------------------------------------------------- waiting ---

router.get(
  '/waiting',
  wrap(async (req, res) => {
    const tenant = accountOf(req);
    res.json({ data: waitingOn(tenant.id), reasons: WAITING });
  }),
);

const answerSchema = z.object({ answer: z.enum(['give_service', 'leave', 'agree_price', 'switch_off', 'switch_on', 'keep_on']) });

router.post(
  '/waiting/:personId',
  wrap(async (req, res) => {
    const tenant = ownAccount(req);
    const { answer } = parse(answerSchema, req.body ?? {});
    await answerWaiting(contextOf(req, tenant), req.params.personId, answer);
    res.json({ data: waitingOn(tenant.id) });
  }),
);

// ------------------------------------------------------------ the people ---

/** Who the directory manages, by login id: the mark on the Users page. */
router.get(
  '/people',
  wrap(async (req, res) => {
    const tenant = accountOf(req);
    res.json({ data: managedLogins(tenant.id) });
  }),
);

/**
 * The directory stops managing somebody: the login stays as it is, and the
 * directory meets it again as a login it has not seen. For a person it
 * should never have had.
 */
router.post(
  '/people/:id/unmanage',
  wrap(async (req, res) => {
    const tenant = ownAccount(req);
    const row = unmanage(contextOf(req, tenant), req.params.id);
    const user = db.prepare('SELECT email FROM users WHERE id = ? AND tenant_id = ?').get(row.user_id, tenant.id);
    audit(req, { action: 'directory.person_unmanaged', entity: 'user', entityId: row.user_id, tenantId: tenant.id, detail: { person: user?.email ?? '' } });
    res.json({ data: managedLogins(tenant.id) });
  }),
);

router.get(
  '/log',
  wrap(async (req, res) => {
    const tenant = accountOf(req);
    res.json({ data: logFor(tenant.id, Number(req.query.limit) || 100) });
  }),
);

// -------------------------------------------------------- the operator's ---

/**
 * Which accounts may connect a directory at all: every one (the default), the
 * ones ticked here, or none. Closing it stops every token at once and switches
 * nobody off; the page says how many accounts that is before it is done.
 */
export const platformRouter = Router();

/**
 * The accounts the operator's setting reaches: those ticked, those with a
 * directory, and those that sign in with SAML, which the same setting covers
 * (routes/sso.js) -- closing it stops their company sign-in too.
 */
function platformAccounts() {
  return db
    .prepare(
      `SELECT t.id, t.name, t.directory_allowed, t.directory_allowed AS allowed, coalesce(s.enabled, 0) AS enabled,
              (o.provider = 'saml' AND o.enabled = 1) AS saml,
              (SELECT count(*) FROM scim_people p WHERE p.tenant_id = t.id AND p.state = 'managed') AS managed
         FROM tenants t LEFT JOIN scim_settings s ON s.tenant_id = t.id LEFT JOIN tenant_sso o ON o.tenant_id = t.id
        WHERE t.status != 'cancelled' AND (t.directory_allowed = 1 OR s.tenant_id IS NOT NULL OR (o.provider = 'saml' AND o.enabled = 1))
        ORDER BY t.name`,
    )
    .all();
}

function platformShown() {
  const accounts = platformAccounts().map(({ directory_allowed, ...a }) => ({ ...a, allowed: Boolean(a.allowed), enabled: Boolean(a.enabled), saml: Boolean(a.saml) }));
  return {
    access: platformSetting('directory_access') || 'all',
    accounts,
    in_use: accounts.filter((a) => a.enabled).length,
    saml_in_use: accounts.filter((a) => a.saml).length,
  };
}

/**
 * The operator closed the staff directory, SAML sign-in or both for these
 * accounts: their administrators are told, as of any change made from
 * outside the account, since nothing else would tell them why their tokens
 * or their company sign-in stopped.
 */
function tellClosed(req, open) {
  let told = 0;
  for (const a of platformAccounts()) {
    if (!open.has(a.id) || directoryOpenFor(a) || (!a.enabled && !a.saml)) continue;
    const more = [
      ...(a.enabled ? [['Staff directory', 'Its tokens no longer work. Nobody was switched off or removed.']] : []),
      ...(a.saml ? [['SAML sign-in', 'No longer offered. People sign in with their passwords; anybody who never chose one can use Forgot password.']] : []),
    ];
    told += noticeOfDirectoryChange({ tenantId: a.id, actor: req.user, change: 'directory_closed', more });
  }
  return told;
}

platformRouter.get(
  '/',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    res.json({ data: platformShown() });
  }),
);

const platformSchema = z.object({
  access: z.enum(['all', 'chosen', 'off']).optional(),
  allowed: z.array(z.object({ tenant_id: z.number().int().positive(), allowed: z.boolean() })).max(5000).optional(),
});

platformRouter.put(
  '/',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const body = parse(platformSchema, req.body ?? {});
    const was = platformSetting('directory_access') || 'all';
    const open = new Set(platformAccounts().filter((a) => directoryOpenFor(a)).map((a) => a.id));
    if (body.access && body.access !== was) setPlatformSetting('directory_access', body.access, req.user.email);
    const changed = [];
    for (const { tenant_id, allowed } of body.allowed ?? []) {
      const r = db.prepare('UPDATE tenants SET directory_allowed = ? WHERE id = ? AND directory_allowed != ?').run(allowed ? 1 : 0, tenant_id, allowed ? 1 : 0);
      if (r.changes) changed.push({ tenant_id, allowed });
    }
    const told = tellClosed(req, open);
    audit(req, { action: 'directory.platform_access', entity: 'platform', detail: { access: body.access ?? was, was, accounts_changed: changed, administrators_emailed: told } });
    res.json({ data: platformShown() });
  }),
);
