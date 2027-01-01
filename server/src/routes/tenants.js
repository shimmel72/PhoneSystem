import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/index.js';
import { outboundCeiling } from '../lib/outbound-ceiling.js';
import { requireRole, requireCapability } from '../middleware/auth.js';
import { HttpError, wrap, parse, optionalId, signInPassword } from '../lib/http.js';
import { newPassword, refusePersonalPassword } from '../lib/password-rules.js';
import { tenantForPlainUser, withoutPolyProfile, withoutSpendLimit } from '../lib/own-lines.js';
import { audit } from '../lib/audit.js';
import { subscriptionsHeld } from '../lib/service.js';
import { numberProvider } from '../services/number-provider.js';
import { uniqueSlug } from '../lib/slug.js';
import { assertPlanUsable } from '../lib/plans.js';
import { giveAccountTrunk } from '../services/account-trunk.js';
import { countiesOf } from '../services/tax-surcharges.js';
import { applyTenantTax } from '../services/tenant-tax.js';
import {
  CATEGORIES as EXEMPT_CATEGORIES, currentCertificate, describeExemption, saveExemption, storeCertificate,
} from '../services/tax-exemptions.js';
import { noteServiceStarted, localDate } from '../services/billing.js';
import {
  carrierRegistrations, closureSummary, keptRecords, purgeAfter, contractRenewsOn, retentionYears,
} from '../services/account-closure.js';
import { contractFields } from '../services/contracts.js';
import { releaseLeftovers } from '../services/e911-leftovers.js';
import { documentsOfAccount, removeDocument } from '../services/port-documents.js';
import { removeAccountFiles } from '../services/chat-files.js';
import { forgetCalendarsOf } from '../services/calendars.js';
import { openHolds } from '../services/chat-retention.js';
import { checkDestination, describeDestination } from '../lib/destinations.js';
import { createDefaultOrbit } from '../lib/parking.js';
import { asterisk, NOTIFY_TARGET } from '../services/asterisk.js';
import { knownZone } from '../lib/phone-time.js';
import { portalBrand } from '../services/branding.js';
import { noticeOfBillingEmailChange, noticeOfAddressChange } from '../services/account-notices.js';

/**
 * A county as an account may carry it: one the state has a surcharge row
 * for, or none. Anything else is a typo that would silently bill no county
 * line at all.
 */
function checkedCounty(state, county) {
  const name = String(county ?? '').trim();
  if (!name) return '';
  if (!countiesOf(state).some((c) => c.name === name)) {
    throw new HttpError(422, `${name} is not a county ${state || 'this state'} has surcharges for`);
  }
  return name;
}

export const router = Router();

/**
 * An account row as its own people see it.
 *
 * Why an account was cancelled, and who recorded it, are the provider's
 * notes, written for whoever closes the file -- not something to show the
 * customer the note is about. So are why its calling was restricted and who
 * restricted it; that it is restricted, and since when, they see. Everything
 * else on the row reads as before.
 *
 * Whoever it is shown to, only the operator is given the name of its Poly
 * profile.
 */
function asSeenBy(req, account) {
  const row = withoutPolyProfile(req, account);
  if (!row || !req.scope.isCustomer) return row;
  const {
    cancel_reason: _reason, cancelled_by: _by, restricted_reason: _why, restricted_by: _who, ...rest
  } = withoutSpendLimit(row);
  // A plain user does not read the account's bill or its keys: lib/own-lines.js.
  return tenantForPlainUser(req, rest);
}

/** A calendar date, as YYYY-MM-DD, that is a real day. */
const calendarDate = () =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'A date, as YYYY-MM-DD')
    .refine(
      (v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v,
      'That is not a date',
    );

/**
 * Customer accounts. Super admin sees all, reseller sees their book of
 * business, a customer sees only itself.
 */
router.get(
  '/',
  wrap(async (req, res) => {
    const { sql, params } = req.scope.tenantFilter('t.id');
    const search = req.query.q ? `%${req.query.q}%` : null;
    const rows = db
      .prepare(
        `SELECT t.*, r.name AS reseller_name, r.brand_color, p.name AS default_plan_name,
                (SELECT count(*) FROM extensions e WHERE e.tenant_id = t.id) AS extension_count,
                (SELECT count(*) FROM dids d WHERE d.tenant_id = t.id)       AS did_count,
                (SELECT count(*) FROM users u WHERE u.tenant_id = t.id)      AS user_count,
                (SELECT count(*) FROM users u
                   WHERE u.tenant_id = t.id AND u.plan_id IS NOT NULL AND u.status='active') AS subscribed_users,
                -- Against the limit: everybody holding a plan, enabled or not.
                (SELECT count(*) FROM users u
                   WHERE u.tenant_id = t.id AND u.plan_id IS NOT NULL) AS subscriptions_held,
                -- Seats and numbers: what the account is billed each month.
                (SELECT coalesce(sum(p2.monthly_price_cents),0) FROM users u
                   JOIN plans p2 ON p2.id = u.plan_id
                  WHERE u.tenant_id = t.id AND u.status='active')
                + (SELECT coalesce(sum(d.monthly_price_cents),0) FROM dids d
                    WHERE d.tenant_id = t.id AND d.status='active')          AS mrr_cents,
                (SELECT coalesce(sum(i.total_cents),0) FROM invoices i
                   WHERE i.tenant_id = t.id AND i.status IN ('open','overdue')) AS balance_due_cents,
                -- What the mail server said when it refused the account's
                -- billing address, while that is still the address and
                -- nothing sent to it since has been accepted; NULL otherwise.
                (SELECT b.detail FROM mail_bounces b
                  WHERE b.cleared_at IS NULL
                    AND b.address = lower(coalesce(nullif(t.billing_email, ''),
                          (SELECT u3.email FROM users u3
                            WHERE u3.tenant_id = t.id AND u3.role = 'customer_admin' AND u3.status = 'active'
                            ORDER BY u3.id LIMIT 1)))
                  ORDER BY b.id DESC LIMIT 1) AS billing_bounce,
                (SELECT b.kind FROM mail_bounces b
                  WHERE b.cleared_at IS NULL
                    AND b.address = lower(coalesce(nullif(t.billing_email, ''),
                          (SELECT u3.email FROM users u3
                            WHERE u3.tenant_id = t.id AND u3.role = 'customer_admin' AND u3.status = 'active'
                            ORDER BY u3.id LIMIT 1)))
                  ORDER BY b.id DESC LIMIT 1) AS billing_bounce_kind
           FROM tenants t
           JOIN resellers r ON r.id = t.reseller_id
           LEFT JOIN plans p ON p.id = t.plan_id
          WHERE ${sql} ${search ? 'AND (t.name LIKE ? OR t.slug LIKE ?)' : ''}
          ORDER BY t.name`,
      )
      .all(...params, ...(search ? [search, search] : []));
    res.json({ data: rows.map((r) => asSeenBy(req, { ...r, ...contractFields(r) })) });
  }),
);

router.get(
  '/:id',
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    const detail = db
      .prepare(
        `SELECT t.*, r.name AS reseller_name, r.brand_name, r.brand_color, r.support_email,
                r.support_phone,
                p.name AS default_plan_name, p.monthly_price_cents AS default_plan_price_cents,
                p.max_extensions
           FROM tenants t
           JOIN resellers r ON r.id = t.reseller_id
           LEFT JOIN plans p ON p.id = t.plan_id
          WHERE t.id = ?`,
      )
      .get(tenant.id);
    // What the outbound ceiling actually is, and why.
    //
    // Derived rather than stored, so it moves with the seat count on its own
    // -- an account that doubles in size does not need somebody to remember a
    // column. Carried on the read so the number a call is refused against is
    // visible before anybody is refused, rather than being reconstructed from
    // the dialplan after a complaint.
    res.json({
      data: asSeenBy(req, {
        provider_name: portalBrand({ tenant_id: tenant.id }).name,
        ...detail,
        outbound_ceiling: outboundCeiling(detail),
        subscriptions_held: subscriptionsHeld(db, tenant.id),
        // Worked out from the start and the term each time; see
        // contractRenewsOn for why it is not a stored column.
        contract_renews_on: contractRenewsOn(detail),
        // Where that leaves it: in term, out of term, and until when.
        ...contractFields(detail),
        // The first day a cancelled account's records may be purged.
        purge_after: detail.status === 'cancelled' ? purgeAfter(detail) : null,
      }),
    });
  }),
);

/**
 * A Telnyx connection belongs to one customer account and no other.
 *
 * Calls for a number arrive on the connection it is attached to, so two
 * accounts sharing one means one customer's inbound calls landing in the
 * other's context -- their IVR, their extensions, their recordings. That is a
 * tenancy breach that no amount of care elsewhere in the portal prevents,
 * because it happens at the carrier before a call ever reaches Asterisk.
 *
 * Checked across every account on the platform, not just the reseller's book:
 * a Telnyx connection is global to the carrier account, so two resellers can
 * collide with each other as easily as one reseller can collide with itself.
 * The message deliberately does not name the other account -- a reseller
 * finding out which of a competitor's customers holds an ID is its own leak.
 */
function assertConnectionFree(connectionId, tenantId) {
  if (!connectionId) return; // clearing it is always allowed
  const held = db
    .prepare('SELECT id FROM tenants WHERE telnyx_connection_id = ? AND id != ?')
    .get(connectionId, tenantId ?? 0);
  if (held) {
    throw new HttpError(409, 'That Telnyx connection is already assigned to another account', {
      telnyx_connection_id: 'Already assigned to another account',
    });
  }
}

/**
 * The account's connection, made if it does not have one.
 *
 * Idempotent on purpose, and that is the whole point of it being here rather
 * than inline at each call site: creating a connection is a real object at the
 * carrier, and a second one for an account that already has one is not a
 * duplicate row to clean up -- it is a second place their calls could arrive,
 * with numbers split between the two and half of them ringing nowhere.
 *
 * Named after the account so somebody reading the Telnyx console can tell
 * whose it is without cross-referencing ids.
 */
export async function ensureConnection(tenantId) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) throw new HttpError(404, 'Account not found');
  if (tenant.telnyx_connection_id) {
    return { id: tenant.telnyx_connection_id, created: false };
  }

  // The account's own trunk already has a connection at the carrier, and that
  // is the one its calls arrive on. Creating another here would put the
  // numbers on one connection and the switch's registration on the other.
  //
  // This is the path every account created before the trunk started recording
  // its connection on the account takes -- including any whose first number is
  // ordered between the upgrade and the next restart.
  const fromTrunk = db
    .prepare(
      `SELECT provider_connection_id AS id FROM trunks
        WHERE owner_type='tenant' AND owner_id=? AND provider_connection_id != ''
          AND provider_state IN ('created','adopted')
        ORDER BY id LIMIT 1`,
    )
    .get(tenant.id);
  if (fromTrunk?.id) {
    // Held by somebody else means the trunk and the accounts disagree about
    // whose connection this is, and nothing good comes of guessing: creating a
    // third connection here would attach the numbers to one the switch does
    // not register to, so they would be bought and ring nowhere. Said before
    // any money is spent rather than after.
    const held = db
      .prepare('SELECT name FROM tenants WHERE telnyx_connection_id = ? AND id != ?')
      .get(fromTrunk.id, tenant.id);
    if (held) {
      throw new HttpError(
        409,
        `This account's trunk uses carrier connection ${fromTrunk.id}, which is already recorded ` +
          'against a different account. Sort that out at the carrier before buying numbers for ' +
          'this one -- they would arrive on a connection this account does not answer.',
      );
    }
    db.prepare('UPDATE tenants SET telnyx_connection_id = ? WHERE id = ?').run(fromTrunk.id, tenant.id);
    return { id: fromTrunk.id, created: false, adopted: 'trunk' };
  }

  const provider = numberProvider();
  const made = await provider.createConnection({
    name: `${tenant.name} (${tenant.slug})`,
    host: process.env.TELNYX_INBOUND_HOST || '',
    port: Number(process.env.TELNYX_INBOUND_PORT || 5060),
  });

  // The carrier made it; the exclusivity rule still applies. If another
  // account somehow holds this id, saying so beats writing a second account
  // onto the same connection.
  assertConnectionFree(made.id, tenant.id);
  db.prepare('UPDATE tenants SET telnyx_connection_id = ? WHERE id = ?').run(made.id, tenant.id);
  return { id: made.id, created: true, host: made.host, port: made.port };
}

const tenantSchema = z.object({
  name: z.string().min(2, 'Company name is required'),
  // No slug: it is made from the company name. See uniqueSlug.
  reseller_id: z.coerce.number().optional(),
  // The account's default plan for new users -- not a subscription itself.
  plan_id: optionalId(),
  billing_email: z.string().email().or(z.literal('')).optional(),
  phone: z.string().optional(),
  address: z.string().optional(),
  // Where the service is billed, as a two-letter state. This is what decides
  // the tax -- both on the monthly invoice and on top of the wholesale rate
  // the account's calls are costed at. Empty means nobody has said, which is
  // costed as no tax and reported rather than guessed at.
  billing_state: z.string().length(2).or(z.literal('')).optional(),
  // Where in the state: the county and the city, which decide the county and
  // city surcharges in a state billed line by line. Empty county means "work
  // it out from the address", which is done only when the ZIP code lies in
  // one county.
  billing_county: z.string().trim().max(60).optional(),
  billing_city: z.string().trim().max(60).optional(),
  // The day the account's service began, which is the day of the month it
  // is billed on. Set by itself when service is first assigned; here so
  // whoever bills the account can correct it or move the billing day.
  // Empty clears it, and the account gets a new day when it next has
  // service to bill.
  service_start: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'A date, as YYYY-MM-DD')
    .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v, 'That is not a date')
    .or(z.literal(''))
    .nullable()
    .optional(),
  // A zone the server knows. It is turned into the settings a desk phone
  // reads (lib/phone-time.js), and one nobody has heard of would be read as
  // the default without anybody being told.
  timezone: z.string().refine(knownZone, 'That is not a timezone this server recognises').optional(),
  // 'cancelled' is accepted so a form that sends a cancelled account's whole
  // record back can still save its other fields. It is never *set* here:
  // cancelling has its own route, which records the date and the reason.
  status: z.enum(['active', 'suspended', 'trial', 'cancelled']).optional(),
  // The contract the account was sold on. Empty clears a date; a blank term
  // is "not recorded", and 0 is month to month.
  contract_start: calendarDate().or(z.literal('')).nullable().optional(),
  contract_term_months: z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? null : v),
    z.coerce.number().int().min(0, 'A term is 0 (month to month) or more months').max(120, 'A term is at most 120 months').nullable(),
  ).optional(),
  // The months it renews for by itself when the term is up, because the
  // signed contract says so. Empty, the default: it does not.
  contract_renew_months: z.preprocess(
    (v) => (v === '' || v === null || v === undefined || v === 0 || v === '0' ? null : v),
    z.coerce.number().int().min(1, 'It renews for 1 month or more').max(120, 'It renews for at most 120 months').nullable(),
  ).optional(),
  // When a trial ends. Shown beside the account; nothing happens by itself
  // on the day.
  trial_ends: calendarDate().or(z.literal('')).nullable().optional(),
  // Kari's Law: who on site is alerted when 911 is dialled. An account
  // administrator owns this, not the reseller -- they are the ones on site.
  // One place: an email address, or an extension to ring with the spoken
  // alert -- what the portal's notice and notify-911.sh on the switch can
  // both deliver to. Checked here so a typo is a message now rather than a
  // 911 call nobody was told about.
  //
  // Held to the plain characters an address is made of rather than "anything
  // with an @ in it": this is put on a command line on the switch (see
  // notifyTarget in lib/emergency-notify.js), and `a$(id)@x.co` has an @ in it.
  emergency_notify: z
    .string()
    .trim()
    .max(120)
    .refine((v) => v === '' || NOTIFY_TARGET.test(v), 'Enter an email address, or an extension number to ring')
    .optional(),
  // Whether this account's calls may carry protected health information.
  //
  // Not a customer-settable field, and that is the point: it changes what the
  // people at the account receive -- voicemail stops arriving with the
  // recording attached, texts stop entirely -- so it belongs with whoever
  // signed the Business Associate Agreement, which is the operator or the
  // reseller. See lib/phi.js and docs/hipaa.md.
  phi_mode: z.coerce.boolean().optional(),
  // The account's default. 0 keeps messages until the mailbox is full; a
  // mailbox set to -1 follows whatever this says.
  voicemail_retention_days: z.coerce.number().int().min(0).max(3650).optional(),
  // Who a caller reaches by pressing 0 rather than leaving a message. The
  // same shape as a DID destination, so it resolves the same way and cannot
  // drift from how every other destination on the platform is named. Empty
  // turns the escape off.
  operator_type: z.enum(['', 'extension', 'ring_group', 'queue', 'ivr']).optional(),
  operator_id: optionalId(),
  // How many times one call may be handed on before it is cut off.
  //
  // Capped at 50 rather than left open: a number large enough to be
  // meaningless is the same as no cap, and "0 disables it" already covers the
  // account that wants none. The floor of 2 is because 1 would cut off a DID
  // landing on a menu -- the first hop -- and produce a phone system where
  // nothing works at all.
  max_hops: z.coerce
    .number()
    .int()
    .min(0)
    .max(50)
    // 0 is off. 1 would cut off a DID landing on a menu -- the first hop --
    // and produce a phone system where every inbound call fails, which is a
    // far worse outcome than the loop this is meant to stop.
    .refine((n) => n === 0 || n >= 2, 'Set 0 to switch the limit off, or 2 or more')
    .optional(),
  hop_limit_type: z.enum(['', 'hangup', 'extension', 'ring_group', 'queue', 'ivr', 'voicemail']).optional(),
  hop_limit_id: optionalId(),
  // Where calls go while the office is closed. Empty carries on to wherever
  // the number normally goes, so switching hours on before choosing this
  // changes nothing.
  //
  // night_mode is deliberately absent: the open/closed override has its own
  // endpoint because it has to reach the switch over AMI to take effect on
  // the next call. Allowing it here would let somebody set it in a way the
  // switch never hears about, which is the exact failure that endpoint
  // reports on.
  after_hours_type: z
    .enum(['', 'hangup', 'extension', 'ring_group', 'queue', 'ivr', 'voicemail', 'ai_receptionist'])
    .optional(),
  after_hours_id: optionalId(),
  max_channels: z.coerce.number().min(1).max(1000).optional(),
  // How many people on the account may hold a subscription. Blank, null and
  // absent all mean no limit -- the same "not chosen" rule as optionalId,
  // because a form's empty box arrives as '' and coercion would read it as 0,
  // which is a limit nobody can add under.
  max_subscriptions: z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? null : v),
    z.coerce.number().int().min(0).max(100000).nullable(),
  ).optional(),
  // Off by default and upstream-only. Switching either on is a decision to
  // carry a cost the platform has not priced -- see lib/dial-permissions.js.
  international_enabled: z.coerce.boolean().optional(),
  premium_enabled: z.coerce.boolean().optional(),
  // The Telnyx connection this account's numbers terminate on. Set by the
  // reseller or the platform; not by the customer, who does not administer
  // the carrier account it belongs to.
  telnyx_connection_id: z.string().regex(/^\d{0,20}$/, 'A Telnyx connection ID is digits only').optional(),
  admin_email: z.string().email().or(z.literal('')).optional(),
  admin_name: z.string().optional(),
  admin_password: newPassword().or(z.literal('')).optional(),
});

router.post(
  '/',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const body = parse(tenantSchema, req.body, signInPassword);
    // A login is made with the password somebody typed, or not at all. It
    // used to fall back to "changeme123" -- the same for every account, short,
    // and never told to anybody -- which is a door anyone who read this code
    // could walk through. The reseller form had the same fallback removed.
    if (body.admin_email && !body.admin_password) {
      throw new HttpError(422, 'Validation failed', { admin_password: 'Give the first login a password of at least 12 characters' });
    }
    if (body.admin_email) refusePersonalPassword(body.admin_password, [body.admin_name, body.admin_email, body.name], 'admin_password');
    if (body.status === 'cancelled') {
      throw new HttpError(422, 'A new account cannot start out cancelled. Create it as active, trial or suspended.');
    }

    // Resellers always create inside their own book; only super admin picks.
    const resellerId = req.scope.isSuper ? (body.reseller_id ?? req.scope.resellerId) : req.scope.resellerId;
    if (!resellerId) throw new HttpError(400, 'Choose the reseller this account belongs to');
    req.scope.assertReseller(resellerId);

    // Generated, never asked for. It names the SIP domain and the endpoints
    // on the switch, and the only thing anyone needs from it is that it is
    // distinct -- a second Acme becomes acme-2 rather than a question.
    const slug = uniqueSlug(body.name, (s) => db.prepare('SELECT 1 FROM tenants WHERE slug = ?').get(s));
    if (body.plan_id) assertPlanUsable(body.plan_id, resellerId);

    const create = db.transaction(() => {
      const info = db
        .prepare(
          `INSERT INTO tenants (reseller_id, plan_id, name, slug, sip_domain, billing_email,
                                phone, address, billing_state, timezone, status, max_channels,
                                max_subscriptions)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          resellerId,
          body.plan_id ?? null,
          body.name,
          slug,
          `${slug}.${process.env.SIP_ROOT_DOMAIN || 'sip.example.com'}`,
          body.billing_email ?? '',
          body.phone ?? '',
          body.address ?? '',
          (body.billing_state ?? '').toUpperCase(),
          body.timezone ?? 'America/New_York',
          body.status ?? 'active',
          body.max_channels ?? 20,
          body.max_subscriptions ?? null,
        );
      const id = info.lastInsertRowid;
      if (body.billing_county || body.billing_city) {
        db.prepare('UPDATE tenants SET billing_county = ?, billing_city = ? WHERE id = ?').run(
          checkedCounty((body.billing_state ?? '').toUpperCase(), body.billing_county ?? ''),
          body.billing_city ?? '',
          id,
        );
      }
      if (body.admin_email) {
        // The first login starts on the account's default plan -- otherwise a
        // brand new account has nobody subscribed and nothing to invoice.
        db.prepare(
          `INSERT INTO users (email, name, password_hash, role, reseller_id, tenant_id, plan_id)
           VALUES (?,?,?,'customer_admin',?,?,?)`,
        ).run(
          body.admin_email,
          body.admin_name || `${body.name} Admin`,
          bcrypt.hashSync(body.admin_password, 10),
          resellerId,
          id,
          body.plan_id ?? null,
        );
      }
      // Somewhere to put a call down, from the first day. A brand new account
      // has no extensions, so the range is always free here -- the check
      // inside is for the accounts that came before this did.
      createDefaultOrbit(id);
      return id;
    });

    const id = create();
    // An account made with its first login on a plan is in service from today.
    noteServiceStarted(id);
    audit(req, { action: 'tenant.created', entity: 'tenant', entityId: id, tenantId: id, detail: { name: body.name } });

    // The account's own carrier trunk, created with the account.
    //
    // Outside the transaction on purpose: it talks to the carrier over the
    // network, and holding a write transaction open across an HTTP call to a
    // third party is how a slow API turns into a locked database. A carrier
    // that cannot be reached leaves the customer created and the trunk to be
    // finished -- losing the account record over it would be worse.
    const trunk = await giveAccountTrunk(req, id);

    res.status(201).json({
      // Re-read: the trunk may have just written the carrier connection onto
      // the account, and returning the row from before that shows an empty
      // connection field on a customer that has one.
      data: asSeenBy(req, db.prepare('SELECT * FROM tenants WHERE id=?').get(id)),
      trunk: trunk.trunk
        ? {
            id: trunk.trunk.id,
            name: trunk.trunk.name,
            state: trunk.state,
            connection: trunk.connection,
            warning: trunk.warning,
          }
        : { state: trunk.state, warning: trunk.warning },
      // What this account's calls will be costed at: the one wholesale deck,
      // plus the tax for the state it is billed in. Returned rather than left
      // to be discovered, because "no billing state" is a silent 0% and the
      // person creating the account is the only one who can fix it.
      tax: trunk.tax ?? null,
    });
  }),
);

/**
 * Generate this account's connection now, rather than at first purchase.
 *
 * Returns the existing one untouched if there is one, so pressing it twice
 * costs nothing and cannot split an account across two connections.
 */
router.post(
  '/:id/telnyx-connection',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    const result = await ensureConnection(tenant.id);
    if (result.created) {
      audit(req, {
        action: 'tenant.connection_created',
        entity: 'tenant',
        entityId: tenant.id,
        tenantId: tenant.id,
        detail: { connection_id: result.id, host: result.host, port: result.port },
      });
    }
    res.json({ data: asSeenBy(req, db.prepare('SELECT * FROM tenants WHERE id=?').get(tenant.id)), created: result.created });
  }),
);

router.patch(
  '/:id',
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    const body = parse(tenantSchema.partial(), req.body, signInPassword);

    // Customers may correct their own contact details; commercial fields
    // (plan, status, channel cap, which reseller owns them) stay upstream.
    const allowed = req.scope.isCustomer
      // How long voicemail is kept is the account's own decision, made once
      // by an administrator rather than mailbox by mailbox -- so it sits with
      // the other things a customer may set about themselves.
      ? ['billing_email', 'phone', 'address', 'timezone', 'emergency_notify',
         'voicemail_retention_days', 'operator_type', 'operator_id',
         // Their own routing, so their own loop cap.
         'max_hops', 'hop_limit_type', 'hop_limit_id',
         'after_hours_type', 'after_hours_id']
      // billing_state is not in the customer's list. It decides what tax they
      // are charged, which is not a field the party being charged sets.
      // international_enabled and premium_enabled are deliberately absent from
      // the customer list above. What an account may dial decides what it can
      // cost, and a permission the party being billed can grant themselves is
      // not a control.
      // max_subscriptions is upstream-only for the same reason as the rest of
      // the commercial fields: it is what the account bought, and the party
      // that bought it does not get to raise it.
      : ['name', 'billing_email', 'phone', 'address', 'billing_state', 'billing_county', 'billing_city', 'service_start', 'timezone', 'status',
         'max_channels', 'max_subscriptions', 'plan_id', 'emergency_notify', 'phi_mode',
         'telnyx_connection_id',
         'international_enabled', 'premium_enabled',
         'voicemail_retention_days', 'operator_type', 'operator_id',
         'max_hops', 'hop_limit_type', 'hop_limit_id',
         'after_hours_type', 'after_hours_id',
         // The contract is what was sold, so it is upstream's to record; the
         // account's own administrator reads it and cannot change it.
         'contract_start', 'contract_term_months', 'contract_renew_months', 'trial_ends'];
    if (req.scope.isCustomer && req.user.role !== 'customer_admin') {
      throw new HttpError(403, 'Only account administrators can change company settings');
    }

    // Cancelled comes and goes through its own two routes, which record the
    // date, the reason and who. A cancelled account's record sent back as it
    // is (the Customers form sends the whole row) is not a change of status.
    // Setting another status on a cancelled account reactivates it -- it
    // always could, and it is recorded as a reactivation.
    if (body.status === 'cancelled') {
      if (tenant.status === 'cancelled') delete body.status;
      else {
        throw new HttpError(
          422,
          'Use "Cancel account" to cancel an account. It records the date and the reason, and keeps its invoices and call records.',
        );
      }
    }
    const reactivating = !req.scope.isCustomer && tenant.status === 'cancelled' && body.status !== undefined;
    if (body.contract_start === '') body.contract_start = null;
    if (body.trial_ends === '') body.trial_ends = null;
    if (body.plan_id !== undefined && body.plan_id !== null) {
      assertPlanUsable(body.plan_id, tenant.reseller_id);
    }
    if (body.telnyx_connection_id !== undefined && !req.scope.isCustomer) {
      assertConnectionFree(body.telnyx_connection_id, tenant.id);
    }

    // The two settings on this row that name somewhere a call goes.
    //
    // Neither was checked against the account, which is the same silent
    // failure the routing screens exist to prevent: an id from another
    // account -- or one whose row has since been deleted -- saves cleanly,
    // and the first person to find out is a caller hearing the
    // not-in-service prompt after pressing 0.
    //
    // Merged with the row because a patch that sets only the id has to be
    // checked against the type it is keeping, and the other way round.
    for (const [typeField, idField, what] of [
      ['operator_type', 'operator_id', 'Pressing 0 for an operator'],
      ['hop_limit_type', 'hop_limit_id', 'Where a call that hits the loop limit goes'],
      ['after_hours_type', 'after_hours_id', 'Where calls go after hours'],
    ]) {
      if (body[typeField] === undefined && body[idField] === undefined) continue;
      const type = body[typeField] ?? tenant[typeField];
      const id = body[idField] !== undefined ? body[idField] : tenant[idField];
      // Empty and hangup name no row, so there is nothing to check.
      if (!type || type === 'hangup') continue;
      const why = checkDestination(tenant.id, { type, id });
      if (why) throw new HttpError(422, `${what}: ${why}`);
    }

    // A county belongs to a state. One that is not in the state the account
    // is (now) billed in is refused, and moving the account to another state
    // drops the county it had rather than carrying Jefferson County into
    // Pennsylvania.
    if (!req.scope.isCustomer) {
      const state = String(body.billing_state ?? tenant.billing_state ?? '').toUpperCase();
      if (body.billing_county !== undefined) body.billing_county = checkedCounty(state, body.billing_county);
      else if (body.billing_state !== undefined && state !== String(tenant.billing_state ?? '').toUpperCase()) body.billing_county = '';
    }

    if (body.service_start === '') body.service_start = null;

    const sets = [];
    const params = [];
    for (const key of allowed) {
      if (body[key] === undefined) continue;
      sets.push(`${key} = ?`);
      params.push(
        key === 'billing_state'
          ? String(body[key]).toUpperCase()
          // better-sqlite3 refuses a JavaScript boolean outright, so a coerced
          // flag has to arrive as a number or the whole save throws.
          : typeof body[key] === 'boolean'
            ? Number(body[key])
            : body[key],
      );
    }
    if (!sets.length) throw new HttpError(400, 'Nothing to change');
    if (reactivating) sets.push(...REOPENED);
    params.push(tenant.id);
    db.prepare(`UPDATE tenants SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    if (reactivating) {
      audit(req, {
        action: 'tenant.reactivated',
        entity: 'tenant',
        entityId: tenant.id,
        tenantId: tenant.id,
        detail: { name: tenant.name, status: body.status, was_cancelled_on: tenant.cancelled_on, reason: tenant.cancel_reason },
      });
    }

    // Moving the billing state re-resolves what the account's calls are costed
    // at. Forced, because the point of changing it is to change the answer --
    // and it is the one edit that must not leave the snapshot behind, since
    // nothing else on the account would show the two disagreeing.
    //
    // Calls already costed keep their price. Re-costing history is the re-rate
    // button, which is a separate decision with its own audit entry.
    let tax = null;
    if (body.billing_state !== undefined && !req.scope.isCustomer) {
      tax = applyTenantTax({
        db,
        tenant: db.prepare('SELECT * FROM tenants WHERE id=?').get(tenant.id),
        force: true,
      });
      audit(req, {
        action: 'tenant.tax_resolved',
        entity: 'tenant',
        entityId: tenant.id,
        tenantId: tenant.id,
        detail: { state: tax.state, source: tax.source, tax_pct: tax.tax_pct, known: tax.known },
      });
    }

    // Turning PHI handling on or off is its own entry, not a field buried in
    // a tenant.updated detail blob. It changes what an account's people
    // receive and what this platform is answerable for, and "when did this
    // account become a HIPAA account, and who said so" is a question somebody
    // will eventually have to answer from the log.
    if (body.phi_mode !== undefined && Number(body.phi_mode) !== Number(tenant.phi_mode)) {
      audit(req, {
        action: body.phi_mode ? 'tenant.phi_mode_on' : 'tenant.phi_mode_off',
        entity: 'tenant',
        entityId: tenant.id,
        tenantId: tenant.id,
      });
    }

    audit(req, { action: 'tenant.updated', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: body });
    // The billing contact is an address of record: invoices and anything
    // about the account's money go there. Both the old and the new address
    // are told, so a change made by somebody who should not have made it is
    // seen by the person it was taken from.
    if (
      body.billing_email !== undefined &&
      String(body.billing_email).toLowerCase() !== String(tenant.billing_email ?? '').toLowerCase()
    ) {
      noticeOfBillingEmailChange({ tenantId: tenant.id, before: tenant.billing_email, after: body.billing_email, actor: req.user });
    }
    // The postal address is an address of record too. Compared with spacing
    // evened out, because the settings form sends the whole record back and
    // a save that only touched the timezone must not tell anybody anything.
    const flat = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');
    if (body.address !== undefined && flat(body.address) !== flat(tenant.address)) {
      noticeOfAddressChange({ tenantId: tenant.id, actor: req.user });
    }
    res.json({ data: asSeenBy(req, db.prepare('SELECT * FROM tenants WHERE id=?').get(tenant.id)), tax });
  }),
);

/** What reactivating clears: the cancellation's own record, which lives on in the audit log. */
const REOPENED = ["cancelled_on = NULL", "cancel_reason = ''", 'cancelled_at = NULL', "cancelled_by = ''"];

const cancelSchema = z.object({
  // Today, where the account is, when left out. A past date is allowed --
  // the customer gave notice last week -- and decides which periods may
  // still be billed and when the records may be purged.
  effective_date: calendarDate().or(z.literal('')).optional(),
  reason: z
    .string()
    .trim()
    .min(2, 'Say why the account is closing, for whoever reads this later')
    .max(300, 'Keep the reason under 300 characters'),
});

/** The day an account was opened, where the account is. */
function openedOn(tenant) {
  const at = Date.parse(`${String(tenant.created_at ?? '').replace(' ', 'T')}Z`);
  return Number.isFinite(at) ? localDate(tenant.timezone, new Date(at)) : null;
}

/**
 * Cancel an account: its service stops and its records stay.
 *
 * The same people who may delete an account may cancel one: a reseller for
 * its own customers, and the platform. What it does is one column, read by
 * everything else -- the switch is given no endpoints, dialplan, trunk,
 * mailboxes or numbers for it at the next sync, its people cannot sign in on
 * the web or the apps, its phones are refused their settings, and no new
 * invoice is made for a period after the effective date. Invoices already
 * issued stay, and stay payable.
 *
 * Deliberately not done: anything at the carrier. Its numbers stay on its
 * rows (and show on the idle numbers report as "Account cancelled") because
 * the customer may want to port them away and a released number cannot be
 * got back. Its 911 registrations stay because removing one is a decision
 * about a real address. The answer lists both so somebody decides.
 *
 * Effective today or earlier, never later. Nothing in the portal cuts a
 * customer off on its own at a future date; whoever closes the account
 * presses this on the day.
 */
router.post(
  '/:id/cancel',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    const body = parse(cancelSchema, req.body ?? {});
    if (tenant.status === 'cancelled') {
      throw new HttpError(
        409,
        `${tenant.name} is already cancelled${tenant.cancelled_on ? `, from ${tenant.cancelled_on}` : ''}. Reactivate it first to change that.`,
      );
    }

    const today = localDate(tenant.timezone);
    const effective = body.effective_date || today;
    if (effective > today) {
      throw new HttpError(
        422,
        `An account is cancelled on the day its service stops, and ${effective} has not come yet. ` +
          'Come back and cancel it on that day -- nothing here cuts a customer off on its own.',
        { effective_date: 'Today or earlier' },
      );
    }
    const opened = openedOn(tenant);
    if (opened && effective < opened) {
      throw new HttpError(422, `${tenant.name} was opened on ${opened}, so it cannot be cancelled from before that.`, {
        effective_date: `${opened} or later`,
      });
    }

    db.prepare(
      `UPDATE tenants SET status = 'cancelled', cancelled_on = ?, cancel_reason = ?, cancelled_at = datetime('now'),
                          cancelled_by = ?
        WHERE id = ?`,
    ).run(effective, body.reason, String(req.user.email ?? ''), tenant.id);

    const after = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id);
    const closure = closureSummary(after);
    audit(req, {
      action: 'tenant.cancelled',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: {
        name: tenant.name,
        effective_date: effective,
        reason: body.reason,
        previous_status: tenant.status,
        numbers_kept: closure.numbers_kept.map((n) => n.e164),
        e911_registered: closure.e911_registered.length,
        outstanding_cents: closure.outstanding_cents,
      },
    });

    res.json({
      data: asSeenBy(req, after),
      closure: {
        ...closure,
        effective_date: effective,
        // In words, for the screen and for anybody reading the answer by
        // hand. Each one is true of the account as it stands now.
        what_happens: [
          'Its phones stop registering and its numbers stop reaching anything as soon as the switch takes the change, within a minute.',
          'Its people can no longer sign in to the portal or the apps.',
          `No new invoice is made for it from ${effective}. Invoices already issued stay, and can still be paid.`,
          closure.numbers_kept.length
            ? `Its ${closure.numbers_kept.length} number(s) stay with the account until you release or port them, and are still billed by the carrier until then.`
            : 'It holds no numbers.',
          closure.e911_registered.length
            ? `${closure.e911_registered.length} 911 registration(s) are still held by the carrier, and stay until you remove them there. Its Emergency page lists each one.`
            : 'The carrier holds no 911 registration for it.',
          `Its invoices, payments and call records are kept, and it can be purged after ${closure.purge_after} (${retentionYears()} years).`,
        ],
      },
    });
  }),
);

/**
 * Put a cancelled account back in service, as active.
 *
 * Everything returns because nothing was taken away: the next sync renders
 * its phones, numbers and mailboxes again, its people can sign in, and the
 * billing run picks it up on its next period. Its numbers and 911
 * registrations are as they were left -- if somebody released or removed one
 * in the meantime, it stays gone.
 */
router.post(
  '/:id/reactivate',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    if (tenant.status !== 'cancelled') {
      throw new HttpError(409, `${tenant.name} is ${tenant.status}, not cancelled, so there is nothing to reactivate.`);
    }
    db.prepare(`UPDATE tenants SET status = 'active', ${REOPENED.join(', ')} WHERE id = ?`).run(tenant.id);
    audit(req, {
      action: 'tenant.reactivated',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { name: tenant.name, status: 'active', was_cancelled_on: tenant.cancelled_on, reason: tenant.cancel_reason },
    });
    const after = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id);
    const closure = closureSummary(after);
    res.json({
      data: asSeenBy(req, after),
      closure: { numbers_kept: closure.numbers_kept, e911_registered: closure.e911_registered },
    });
  }),
);

/**
 * Give an existing account its own carrier trunk.
 *
 * New accounts get one when they are created. Every account made before that
 * has none, and there is no safe way to fix that in a migration: creating a
 * connection at the carrier for every customer on the platform at once, from
 * a database upgrade, is not something to do without somebody deciding to.
 * So it is a button, per account, and idempotent -- pressing it twice cannot
 * split a customer across two connections.
 */
router.post(
  '/:id/trunk',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    const result = await giveAccountTrunk(req, tenant.id);
    if (!result.trunk) throw new HttpError(502, `The trunk could not be made: ${result.warning}`);
    res.json({
      data: { id: result.trunk.id, name: result.trunk.name },
      state: result.state,
      connection: result.connection ?? null,
      tax: result.tax ?? null,
      warning: result.warning,
    });
  }),
);

/**
 * What closing an account would destroy, and what would survive it.
 *
 * Asked before the delete rather than discovered after it. "Everything under
 * them" is a phrase that covers two very different piles: the phone system,
 * which is meant to go, and the record of what they were billed and who they
 * called, which somebody may be required to keep. Both are in that pile and
 * only one of them is obvious, so the screen has to name the counts before
 * anybody types a confirmation.
 *
 * The numbers are the sharpest edge of it. They are given back to the
 * carrier, which is what stops the bill -- and cannot be undone anywhere,
 * because a released number returns to Telnyx's pool and can be bought by
 * somebody else within minutes. So they are listed in full rather than
 * counted: a count is a number you skim, and this is the one part of the
 * page that no amount of restoring a backup will put right.
 */
const COUNTS = [
  ['users', 'People with a login'],
  ['extensions', 'Extensions'],
  ['devices', 'Handsets and softphones'],
  ['voicemail_boxes', 'Voicemail boxes'],
  ['ring_groups', 'Ring groups'],
  ['queues', 'Call queues'],
  ['ivrs', 'IVR menus'],
  ['fax_lines', 'Fax lines'],
  ['cdrs', 'Call records'],
  ['invoices', 'Invoices'],
  ['recordings', 'Call recordings'],
  ['e911_locations', 'Emergency locations'],
];

router.get(
  '/:id/deletion',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    const table = (name) => {
      try {
        return db.prepare(`SELECT count(*) AS n FROM ${name} WHERE tenant_id = ?`).get(tenant.id).n;
      } catch {
        // A table this version does not have. Counting zero of something that
        // does not exist is honest; failing the whole preview is not.
        return 0;
      }
    };

    const destroys = COUNTS.map(([name, label]) => ({ name, label, count: table(name) })).filter((r) => r.count > 0);
    const numbers = db
      .prepare('SELECT id, e164 FROM dids WHERE tenant_id = ?')
      .all(tenant.id);
    const trunks = db
      .prepare("SELECT name, provider, provider_connection_id FROM trunks WHERE owner_type='tenant' AND owner_id=?")
      .all(tenant.id);

    // Whether it may be deleted at all, and if not, why -- asked before
    // anybody types the name, so the screen can offer Cancel instead.
    const refusal = deletionRefusal(req, tenant);
    res.json({
      data: {
        tenant: { id: tenant.id, name: tenant.name, slug: tenant.slug, status: tenant.status },
        // The records that must be kept, if it has any.
        records_kept: keptRecords(tenant.id),
        deletable: !refusal,
        refusal: refusal?.message ?? null,
        // For a cancelled account: the first day it may be purged.
        purge_after: tenant.status === 'cancelled' ? purgeAfter(tenant) : null,
        destroys,
        // Given back to the carrier when the account closes: billing stops,
        // and the number is gone for good.
        numbers_released: numbers,
        // The account's own connection at the carrier, removed once its
        // numbers are off it.
        connection_id: tenant.telnyx_connection_id || null,
        provider: numberProvider().name,
        trunks: trunks.map((t) => ({ name: t.name, provider: t.provider, connection_id: t.provider_connection_id })),
      },
    });
  }),
);

/**
 * Why this account may not be deleted by this person today, or null.
 *
 * An account with no invoice, payment, call record or acceptance -- one
 * opened by mistake, or never used -- is deleted exactly as it always was.
 * One with any of them is a customer whose records have to be kept: it is
 * cancelled instead, and only once the retention period has passed since it
 * was cancelled (and since its newest record -- see purgeAfter) may the
 * platform's own super administrator purge it. Not a
 * reseller, and not the operator's other staff: purging destroys tax records,
 * and the platform is the one answerable for them.
 */
function deletionRefusal(req, tenant) {
  // Before anything else, and whoever asks: somebody was told to keep it.
  const held = db.prepare("SELECT count(*) AS n FROM recordings WHERE tenant_id = ? AND legal_hold = 1 AND status IN ('stored', 'archived')").get(tenant.id).n;
  if (held || openHolds(tenant.id)) {
    const what = [held && `${held} call ${held === 1 ? 'recording' : 'recordings'}`, openHolds(tenant.id) && 'team chat'].filter(Boolean).join(' and ');
    return new HttpError(409, `${tenant.name} has ${what} under legal hold. Release the hold first, if it is over.`);
  }
  const kept = keptRecords(tenant.id);
  if (!kept.length) return null;
  const what = kept.map((k) => `${k.count} ${k.label.toLowerCase()}`).join(', ');
  if (tenant.status !== 'cancelled') {
    return new HttpError(
      409,
      `${tenant.name} has ${what}, which have to be kept. Cancel the account instead: its service stops ` +
        'and its records stay.',
    );
  }
  const until = purgeAfter(tenant);
  if (!(req.user.is_staff && req.user.role === 'super_admin')) {
    return new HttpError(
      403,
      `${tenant.name} is cancelled and its records are being kept. Only the platform's super administrator ` +
        `can purge it, from ${until}.`,
    );
  }
  if (localDate('UTC') < until) {
    return new HttpError(
      409,
      `${tenant.name}'s records (${what}) are kept for ${retentionYears()} years from the day it was cancelled ` +
        `or its newest record, whichever is later, so it can be purged from ${until}, not before.`,
    );
  }
  return null;
}

const deleteSchema = z.object({
  // The account's own name, typed. Not a checkbox: this destroys call records
  // and invoices as well as the phone system, it cannot be undone, and the
  // row it is fired from sits next to Edit.
  confirm: z.string().min(1, 'Type the account name to confirm'),
});

router.delete(
  '/:id',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    const { confirm } = parse(deleteSchema, req.body ?? {});
    if (confirm.trim() !== tenant.name) {
      throw new HttpError(422, `Type "${tenant.name}" exactly to confirm closing this account`);
    }
    // Before anything at the carrier is touched: a refusal must leave the
    // account exactly as it was.
    const refusal = deletionRefusal(req, tenant);
    if (refusal) throw refusal;
    const purging = keptRecords(tenant.id).length > 0;

    // The account's own trunk goes with it.
    //
    // trunks.owner_id is polymorphic, so no foreign key can do this and the
    // row would otherwise outlive the account -- rendering into trunks.conf
    // with context=tenant-<id> for a context that no longer exists, which is
    // an inbound call on a live carrier connection arriving nowhere.
    const trunks = db
      .prepare("SELECT * FROM trunks WHERE owner_type='tenant' AND owner_id=?")
      .all(tenant.id);

    /**
     * The carrier side, torn down before the row goes.
     *
     * Closing an account gives its numbers back to Telnyx and removes its
     * connection. That is what stops the bill -- a number the portal has
     * forgotten is still a number being invoiced every month, and a
     * connection left behind is a live route into a switch that no longer has
     * a context to answer with.
     *
     * It is also the one thing here that cannot be undone anywhere. A
     * released number returns to Telnyx's pool and can be bought by somebody
     * else within minutes; there is no version of "restore the account" that
     * gets it back. Hence the typed confirmation above, and hence the dialog
     * listing the numbers by hand before asking.
     *
     * Order is fixed and the carrier enforces it: numbers off first, then the
     * connection. Telnyx refuses to delete a connection while numbers are
     * still attached, which turns a wrong order into an error rather than a
     * connection deleted out from under a live number.
     *
     * "Off" is two different operations and the difference is the whole of
     * this. *Released* gives the number back and stops the bill. *Detached*
     * keeps it and stops only the routing. Every number here wants releasing
     * -- but a carrier will refuse to release one that is mid-port or inside a
     * bundle, and that refusal used to end the close with the connection left
     * behind forever, because a refused number is still attached and Telnyx
     * will not remove a connection under it.
     *
     * So anything that survives the release pass is detached instead. The
     * number stays owned and stays on the bill -- it has to, the carrier will
     * not let go of it -- but it stops holding the connection hostage, and the
     * account's route into the switch closes on time. What is left is one
     * number somebody has to deal with rather than a live connection nobody
     * knows about.
     *
     * The list comes from the carrier, not from our rows. A number bought in
     * the Telnyx console and attached by hand is on that connection and in no
     * table here, and it is the carrier's view that decides what is stranded
     * when the connection goes.
     */
    const provider = numberProvider();
    const ours = db.prepare('SELECT id, e164 FROM dids WHERE tenant_id = ?').all(tenant.id);

    // Every connection this account owns, not just the one on the account row.
    //
    // The trunk creates a connection and the account adopts its id -- normally
    // the same one, so this is a single entry. They differ when adoption was
    // refused, and then the trunk's is a second live connection that the close
    // used to walk straight past: numbers gone, account gone, and a working
    // route into the switch still standing at the carrier.
    //
    // An id another account holds is skipped rather than deleted. That is the
    // disagreement adoption refused over, and deleting it would take out a
    // connection somebody else's calls are arriving on.
    const connectionIds = [];
    const considered = [
      tenant.telnyx_connection_id || '',
      ...db
        .prepare(
          `SELECT provider_connection_id AS id FROM trunks
            WHERE owner_type='tenant' AND owner_id=? AND provider_connection_id != ''
              AND provider_state IN ('created','adopted')`,
        )
        .all(tenant.id)
        .map((r) => r.id),
    ];
    const heldElsewhere = [];
    for (const id of considered) {
      if (!id || connectionIds.includes(id)) continue;
      const held = db
        .prepare('SELECT name FROM tenants WHERE telnyx_connection_id = ? AND id != ?')
        .get(id, tenant.id);
      if (held) heldElsewhere.push({ connection_id: id, account: held.name });
      else connectionIds.push(id);
    }
    // Kept for the audit and the response: the account row's own connection is
    // the one every existing reader means by "the connection".
    const connectionId = tenant.telnyx_connection_id || '';

    const onConnection = [];
    for (const id of connectionIds) {
      onConnection.push(...(await provider.numbersOnConnection(id).catch(() => [])));
    }
    // Ours plus anything else the carrier says is on those connections, by
    // number so the two views cannot double up.
    const toRelease = new Map();
    for (const n of ours) toRelease.set(n.e164, { e164: n.e164 });
    for (const n of onConnection) toRelease.set(n.e164, { e164: n.e164, id: n.id });

    const released = [];
    const failed = [];
    for (const n of toRelease.values()) {
      try {
        await provider.release(n);
        released.push(n.e164);
      } catch (err) {
        // Recorded, not fatal. Stopping here would leave the account half
        // closed -- some numbers gone at the carrier, the portal untouched --
        // which is the worst of both and impossible to resume from.
        failed.push({ e164: n.e164, error: String(err.message ?? err).slice(0, 200) });
      }
    }

    // Whatever the carrier still shows on a connection, taken off it. Asked
    // again rather than assumed from the failures above: a release can report
    // success and leave the number attached, and it is the carrier's answer
    // that decides whether the delete will be refused.
    const detached = [];
    const stuck = [];
    for (const id of connectionIds) {
      const remaining = await provider.numbersOnConnection(id).catch(() => []);
      for (const n of remaining) {
        try {
          await provider.detach({ e164: n.e164, id: n.id });
          detached.push(n.e164);
        } catch (err) {
          stuck.push({ e164: n.e164, error: String(err.message ?? err).slice(0, 200) });
        }
      }
    }

    let connectionDeleted = false;
    let connectionError = null;
    const connectionsRemoved = [];
    const connectionsKept = [];
    for (const id of connectionIds) {
      // Null means the carrier could not be asked, which is not the same as
      // empty -- try the delete and let it refuse rather than declining to
      // attempt it on a guess.
      const left = await provider.numbersOnConnection(id).catch(() => null);
      if (left?.length) {
        connectionsKept.push({
          connection_id: id,
          error: `${left.length} number(s) are still attached at the carrier: ${left
            .map((n) => n.e164)
            .join(', ')}`,
        });
        continue;
      }
      try {
        const gone = await provider.deleteConnection(id);
        // Already absent counts. Somebody removing it in the console first is
        // the outcome this wanted, not a failure to report.
        if (gone?.deleted || gone?.absent) connectionsRemoved.push(id);
        else connectionsKept.push({ connection_id: id, error: 'The carrier did not confirm the deletion' });
      } catch (err) {
        connectionsKept.push({ connection_id: id, error: String(err.message ?? err).slice(0, 200) });
      }
    }
    if (connectionId) {
      connectionDeleted = connectionsRemoved.includes(connectionId);
      connectionError = connectionDeleted
        ? null
        : (connectionsKept.find((c) => c.connection_id === connectionId)?.error ?? null);
    }

    /**
     * 911 registrations the carrier still holds for the account.
     *
     * The ones its deleted phones left behind (e911_carrier_leftovers) were
     * waiting to be removed, and the account's Emergency page -- the only
     * place they could be seen or retried -- goes with it. So they are asked
     * for once more here, never in the way of the delete, and their rows go
     * with the account: each holds a phone's label and an address that may be
     * somebody's home, and nothing could ever show or retry one again. What
     * the carrier still holds afterwards -- of those, and of the phones'
     * own registrations, which closing has always left alone -- is given in
     * the answer and the audit log by the carrier's ids only, for removing in
     * the carrier's portal.
     */
    try {
      const waiting = db
        .prepare('SELECT id FROM e911_carrier_leftovers WHERE tenant_id = ?')
        .all(tenant.id)
        .map((r) => r.id);
      if (waiting.length) await releaseLeftovers(waiting, { req });
    } catch (err) {
      console.error(`[e911] could not ask the carrier to remove the 911 registrations ${tenant.name}'s deleted phones left: ${err.message}`);
    }
    const e911LeftAtCarrier = carrierRegistrations(tenant.id).map((r) => ({
      device_id: r.device_id ?? null,
      provider: r.provider || '',
      endpoint_id: r.provider_endpoint_id || null,
      address_id: r.provider_address_id || null,
      ...(r.left_at_carrier ? { device_deleted_earlier: true } : {}),
    }));

    /**
     * People's own calendars, for "In a meeting", would go with the account
     * and the key to each would stay good at Google. So each person's is let
     * go first, as deleting their login on the Users page does: forgotten here,
     * and Google asked to forget the key (Microsoft has no way to be asked).
     * Everybody's at once, each request with its own deadline; one that fails
     * or is not answered is only logged, and the delete goes on. The account's
     * own connections (Slack, the CRMs, Teams) go with the row as before.
     */
    let calendarsLetGo = 0;
    try {
      const people = db.prepare('SELECT user_id, count(*) AS n FROM calendar_connections WHERE tenant_id = ? GROUP BY user_id').all(tenant.id);
      calendarsLetGo = people.reduce((sum, p) => sum + p.n, 0);
      await Promise.allSettled(people.map((p) => forgetCalendarsOf(p.user_id)));
    } catch (err) {
      console.error(`[calendars] could not let ${tenant.name}'s calendars go before it was deleted: ${err.message}`);
    }

    const portPapers = documentsOfAccount(tenant.id);
    db.transaction(() => {
      db.prepare('DELETE FROM e911_carrier_leftovers WHERE tenant_id = ?').run(tenant.id);
      // Anything the carrier would not let go of stays a row somebody can see
      // and act on: back in the reseller's stock, unrouted, rather than
      // deleted along with the account and paid for forever in silence.
      db.prepare(
        `UPDATE dids SET destination_type = 'unrouted', destination_id = NULL, label = ''
          WHERE tenant_id = ?`,
      ).run(tenant.id);
      if (released.length) {
        const drop = db.prepare('DELETE FROM dids WHERE e164 = ?');
        for (const e164 of released) drop.run(e164);
      }
      db.prepare("DELETE FROM trunks WHERE owner_type='tenant' AND owner_id=?").run(tenant.id);
      // Single sign-on in flight and assertions already used have no foreign
      // key to the account, so they would outlive it.
      for (const table of ['sso_logins', 'sso_exchanges', 'saml_used', 'sso_people']) db.prepare(`DELETE FROM ${table} WHERE tenant_id = ?`).run(tenant.id);
      db.prepare('DELETE FROM tenants WHERE id = ?').run(tenant.id);
    })();
    // The customer's bill and signature. Its port orders stay as the
    // reseller's record of what was filed; these are not part of that. After
    // the delete, because a file cannot be rolled back.
    for (const paper of portPapers) removeDocument(paper.order_id, paper.id);
    removeAccountFiles(tenant.id);

    const numbers = ours;

    audit(req, {
      // A purge is a delete of an account whose records were being kept, and
      // it is named as one: "who destroyed these invoices, and when" is the
      // question this entry will be read to answer.
      action: purging ? 'tenant.purged' : 'tenant.deleted',
      entity: 'tenant',
      entityId: tenant.id,
      detail: {
        name: tenant.name,
        ...(purging ? { cancelled_on: tenant.cancelled_on, cancel_reason: tenant.cancel_reason } : {}),
        trunks_removed: trunks.map((t) => t.name),
        numbers_released: released,
        numbers_kept: failed,
        numbers_detached: detached,
        numbers_stuck: stuck,
        connection_id: connectionId || null,
        connection_deleted: connectionDeleted,
        connections_removed: connectionsRemoved,
        connections_kept: connectionsKept,
        connections_held_elsewhere: heldElsewhere,
        provider: provider.name,
        ...(e911LeftAtCarrier.length ? { e911_left_at_carrier: e911LeftAtCarrier } : {}),
        ...(calendarsLetGo ? { calendars_let_go: calendarsLetGo } : {}),
      },
    });
    res.json({
      ok: true,
      // Given back to the carrier, for good.
      numbers_released: released,
      // Anything it refused, with the reason. These are still in inventory.
      numbers_kept: failed,
      // Kept by the carrier but taken off the connection, so the connection
      // could still go. Owned, still billed, routing nowhere -- someone has to
      // decide what happens to these.
      numbers_detached: detached,
      // Would not even come off the connection. Each one is a connection that
      // could not be deleted.
      numbers_stuck: stuck,
      connection_deleted: connectionDeleted,
      connection_error: connectionError,
      // Every connection this account owned, and what became of each. The
      // account row's id is usually the only one; a second appears when the
      // trunk's connection was never adopted onto the account.
      connections_removed: connectionsRemoved,
      connections_kept: connectionsKept,
      // Recorded against a different account, so deliberately not touched --
      // deleting one would take out somebody else's inbound calls.
      connections_held_elsewhere: heldElsewhere,
      // 911 registrations the carrier still holds for the account's phones,
      // by the carrier's ids, to remove in its portal. Also in the audit log.
      e911_left_at_carrier: e911LeftAtCarrier,
    });
  }),
);

// ============================================================ night mode ===
//
// When the office is open, where calls go when it is not, and the button that
// overrides both.
//
// Split from the account PATCH above rather than folded into it because the
// three are edited at completely different moments: the schedule once when the
// account is set up, the holidays each December, and the override at 4pm on a
// Friday by somebody who is already putting their coat on.

const hoursSchema = z.object({
  days: z
    .array(
      z.object({
        weekday: z.coerce.number().int().min(0).max(6),
        // Stored as typed, in the account's own timezone -- the conversion
        // happens in Asterisk, which takes a timezone of its own. Storing UTC
        // would be wrong twice a year.
        open_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM'),
        close_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM'),
        closed: z.coerce.boolean().optional(),
      }),
    )
    .max(7),
});

const holidaySchema = z.object({
  name: z.string().min(1, 'Name it, so the person editing this next year knows what it is').max(60),
  // YYYY-MM-DD for a one-off, MM-DD for one that recurs every year.
  on_date: z.string().regex(/^(\d{4}-)?(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, 'Use MM-DD or YYYY-MM-DD'),
  recurring: z.coerce.boolean().optional(),
  closed: z.coerce.boolean().optional(),
  open_time: z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d)?$/, 'Use HH:MM').optional(),
  close_time: z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d)?$/, 'Use HH:MM').optional(),
  dest_type: z.enum(['', 'extension', 'ring_group', 'queue', 'ivr', 'voicemail', 'ai_receptionist']).optional(),
  dest_id: optionalId(),
});

router.get(
  '/:id/hours',
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    res.json({
      data: {
        night_mode: tenant.night_mode ?? 'auto',
        after_hours_type: tenant.after_hours_type ?? '',
        after_hours_id: tenant.after_hours_id ?? null,
        timezone: tenant.timezone,
        days: db
          .prepare('SELECT * FROM business_hours WHERE tenant_id = ? ORDER BY weekday')
          .all(tenant.id),
        holidays: db
          .prepare('SELECT * FROM holidays WHERE tenant_id = ? ORDER BY on_date')
          .all(tenant.id)
          .map((h) => ({
            ...h,
            dest_label: h.dest_type
              ? describeDestination(tenant.id, { type: h.dest_type, id: h.dest_id })
              : null,
          })),
      },
    });
  }),
);

/**
 * The weekly schedule, replaced whole.
 *
 * Whole rather than row by row because a week is one thing somebody edits on
 * one screen, and a partial save is a schedule that is half old and half new
 * with nothing saying which half. A day the caller leaves out is a day with no
 * row, which reads as closed -- so an account that submits Monday to Friday is
 * closed at weekends, which is what leaving them out means.
 */
router.put(
  '/:id/hours',
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    requireHoursAdmin(req);
    const { days } = parse(hoursSchema, req.body ?? {});

    for (const d of days) {
      if (d.closed) continue;
      if (d.open_time >= d.close_time) {
        throw new HttpError(
          422,
          `${DAY_NAMES[d.weekday]}: closing at ${d.close_time} is not after opening at ${d.open_time}. ` +
            'An overnight shift needs two accounts of the day, which this does not model -- ' +
            'set the day closed and route those hours with a number of its own.',
        );
      }
    }

    db.transaction(() => {
      db.prepare('DELETE FROM business_hours WHERE tenant_id = ?').run(tenant.id);
      const add = db.prepare(
        `INSERT INTO business_hours (tenant_id, weekday, open_time, close_time, closed)
         VALUES (?,?,?,?,?)`,
      );
      for (const d of days) add.run(tenant.id, d.weekday, d.open_time, d.close_time, d.closed ? 1 : 0);
    })();

    audit(req, {
      action: 'tenant.hours_set',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { days: days.length },
    });
    res.json({ data: db.prepare('SELECT * FROM business_hours WHERE tenant_id = ? ORDER BY weekday').all(tenant.id) });
  }),
);

router.post(
  '/:id/holidays',
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    requireHoursAdmin(req);
    const body = parse(holidaySchema, req.body);
    assertHolidayShape(tenant.id, body);

    const info = db
      .prepare(
        `INSERT INTO holidays (tenant_id, name, on_date, recurring, closed, open_time, close_time,
                               dest_type, dest_id)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        tenant.id,
        body.name,
        body.on_date,
        body.recurring ? 1 : 0,
        body.closed === false ? 0 : 1,
        body.open_time ?? '',
        body.close_time ?? '',
        body.dest_type ?? '',
        body.dest_id ?? null,
      );

    audit(req, {
      action: 'tenant.holiday_added',
      entity: 'holiday',
      entityId: info.lastInsertRowid,
      tenantId: tenant.id,
      detail: { name: body.name, on_date: body.on_date },
    });
    res.status(201).json({ data: db.prepare('SELECT * FROM holidays WHERE id = ?').get(info.lastInsertRowid) });
  }),
);

router.delete(
  '/:id/holidays/:holidayId',
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    requireHoursAdmin(req);
    const row = db
      .prepare('SELECT * FROM holidays WHERE id = ? AND tenant_id = ?')
      .get(Number(req.params.holidayId), tenant.id);
    if (!row) throw new HttpError(404, 'Holiday not found');

    db.prepare('DELETE FROM holidays WHERE id = ?').run(row.id);
    audit(req, {
      action: 'tenant.holiday_removed',
      entity: 'holiday',
      entityId: row.id,
      tenantId: tenant.id,
      detail: { name: row.name, on_date: row.on_date },
    });
    res.json({ ok: true });
  }),
);

/**
 * Open or close the office now, whatever the schedule says.
 *
 * Written to Asterisk's database over AMI rather than into the generated
 * config, so it takes effect on the next call. The row is updated too, because
 * the portal has to be able to show which state the account is in -- but the
 * row is the record and the switch is the authority, which is why a failure to
 * reach the switch is reported rather than swallowed. An override the portal
 * shows and the switch never heard about is the worst of both.
 */
router.post(
  '/:id/night-mode',
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    requireHoursAdmin(req);
    const { mode } = parse(z.object({ mode: z.enum(['auto', 'open', 'closed']) }), req.body ?? {});

    let pushed = { success: false, message: '' };
    try {
      pushed = await asterisk().setNightMode(tenant.id, mode);
    } catch (err) {
      pushed = { success: false, message: String(err.message ?? err).slice(0, 200) };
    }

    db.prepare('UPDATE tenants SET night_mode = ? WHERE id = ?').run(mode, tenant.id);
    audit(req, {
      action: 'tenant.night_mode',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { mode, pushed: pushed.success, message: pushed.message },
    });

    res.json({
      data: { night_mode: mode },
      // Said rather than assumed. The button has done its job only if the
      // switch heard it; otherwise the schedule is still in charge and
      // somebody needs to know that before they walk out.
      pushed: pushed.success,
      push_error: pushed.success ? null : pushed.message || 'the switch could not be reached',
    });
  }),
);

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Editing the hours is an administrator's job, like every other routing change. */
function requireHoursAdmin(req) {
  if (req.scope.isCustomer && req.user.role !== 'customer_admin') {
    throw new HttpError(403, 'Only account administrators can change opening hours');
  }
}

function assertHolidayShape(tenantId, body) {
  // A half day needs both ends of it. One without the other is a holiday that
  // opens at nine and never closes, or closes at five having never opened.
  if (body.closed === false) {
    if (!body.open_time || !body.close_time) {
      throw new HttpError(422, 'A holiday that is not a full closure needs both an opening and a closing time');
    }
    if (body.open_time >= body.close_time) {
      throw new HttpError(422, `Closing at ${body.close_time} is not after opening at ${body.open_time}`);
    }
  }
  if (body.dest_type) {
    const why = checkDestination(tenantId, { type: body.dest_type, id: body.dest_id });
    if (why) throw new HttpError(422, `Where callers go on ${body.name}: ${why}`);
  }
}

// ---------------------------------------------------------- tax exemption ---
//
// An account that does not pay some of its taxes, and the certificate that
// says so (services/tax-exemptions.js).
//
// Set by whoever sets the account's billing state -- the platform, and the
// reseller for its own customers -- with pricing access, because it decides
// what the account is charged. Never by the account: the party being taxed
// does not decide its own tax. Read by the same people and by the account's
// own administrators, who are owed the sight of what their bill rests on;
// not by the account's other users, for whom a certificate full of the
// company's tax numbers is none of their business.

const mayChangeExemption = [requireRole('reseller_admin'), requireCapability('pricing')];

/** The account, if this caller may see its exemption: never a plain user of it. */
function exemptionAccount(req) {
  const tenant = req.scope.assertTenant(req.params.id);
  if (req.scope.isCustomer && req.user.role !== 'customer_admin') {
    throw new HttpError(403, 'Only account administrators can see the account’s tax exemption');
  }
  return tenant;
}

router.get(
  '/:id/tax-exemption',
  wrap(async (req, res) => {
    const tenant = exemptionAccount(req);
    const data = describeExemption(tenant);
    // The provider's own note, who last changed it and the warnings worded
    // for the provider ("ask the customer for...") stay with the provider.
    if (req.scope.isCustomer) {
      const { note: _note, updated_by: _by, warnings: _warnings, ...rest } = data;
      return res.json({ data: rest });
    }
    res.json({ data });
  }),
);

const exemptionSchema = z.object({
  exempt_sales: z.boolean().optional(),
  exempt_e911: z.boolean().optional(),
  exempt_usf: z.boolean().optional(),
  certificate_number: z.string().trim().max(80, 'Keep the certificate number under 80 characters').optional(),
  issuing_state: z.string().trim().regex(/^([A-Za-z]{2})?$/, 'Choose the state that issued it').optional(),
  expires_on: calendarDate().or(z.literal('')).nullable().optional(),
  note: z.string().max(500, 'Keep the note under 500 characters').optional(),
});

router.put(
  '/:id/tax-exemption',
  ...mayChangeExemption,
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    const body = parse(exemptionSchema, req.body ?? {});
    const before = describeExemption(tenant);
    saveExemption(tenant.id, body, { by: req.user.email });
    const after = describeExemption(tenant);
    audit(req, {
      action: 'tenant.tax_exemption_saved',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: {
        exempt: EXEMPT_CATEGORIES.filter((c) => after[c.column]).map((c) => c.key),
        was_exempt: EXEMPT_CATEGORIES.filter((c) => before[c.column]).map((c) => c.key),
        certificate_number: after.certificate_number,
        issuing_state: after.issuing_state,
        expires_on: after.expires_on,
        was_expires_on: before.expires_on,
      },
    });
    res.json({ data: after });
  }),
);

const certificateSchema = z.object({
  // The file, base64, as a fax is sent: one request rather than a second
  // upload endpoint with its own way of being authorised.
  document: z.string().min(1, 'Choose the certificate file'),
  filename: z.string().max(200).optional(),
});

router.post(
  '/:id/tax-exemption/certificate',
  ...mayChangeExemption,
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    const body = parse(certificateSchema, req.body ?? {});
    const buffer = Buffer.from(body.document.replace(/^data:[^,]*,/, ''), 'base64');
    const stored = storeCertificate(tenant.id, { buffer, filename: body.filename ?? '', by: req.user.email });
    audit(req, {
      action: 'tenant.tax_certificate_uploaded',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { certificate_id: stored.id, filename: stored.filename, bytes: stored.size_bytes, sha256: stored.sha256 },
    });
    res.status(201).json({ data: describeExemption(tenant) });
  }),
);

/**
 * The certificate itself, as a download. Always as an attachment with its
 * stored type and nosniff, so a file is saved rather than rendered as a page
 * in the portal's own origin.
 */
router.get(
  '/:id/tax-exemption/certificate',
  wrap(async (req, res) => {
    const tenant = exemptionAccount(req);
    const file = currentCertificate(tenant.id);
    if (!file) throw new HttpError(404, 'No certificate has been uploaded for this account');
    audit(req, {
      action: 'tenant.tax_certificate_opened',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { certificate_id: file.id, filename: file.filename },
    });
    res
      .type(file.content_type)
      .set('content-disposition', `attachment; filename="${file.filename.replace(/"/g, '')}"`)
      .set('x-content-type-options', 'nosniff')
      .set('cache-control', 'private, no-store')
      .send(file.content);
  }),
);
