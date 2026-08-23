import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/index.js';
import { requireRole } from '../middleware/auth.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { numberProvider } from '../services/number-provider.js';
import { slugify } from '../lib/slug.js';
import { assertPlanUsable } from '../lib/plans.js';
import { ensureTenantTrunk } from '../services/trunk-provider.js';
import { applyTenantTax } from '../services/tenant-tax.js';
import { checkDestination } from '../lib/destinations.js';

export const router = Router();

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
                (SELECT coalesce(sum(p2.monthly_price_cents),0) FROM users u
                   JOIN plans p2 ON p2.id = u.plan_id
                  WHERE u.tenant_id = t.id AND u.status='active')            AS mrr_cents,
                (SELECT coalesce(sum(i.total_cents),0) FROM invoices i
                   WHERE i.tenant_id = t.id AND i.status IN ('open','overdue')) AS balance_due_cents
           FROM tenants t
           JOIN resellers r ON r.id = t.reseller_id
           LEFT JOIN plans p ON p.id = t.plan_id
          WHERE ${sql} ${search ? 'AND (t.name LIKE ? OR t.slug LIKE ?)' : ''}
          ORDER BY t.name`,
      )
      .all(...params, ...(search ? [search, search] : []));
    res.json({ data: rows });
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
    res.json({ data: detail });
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
  slug: z.string().optional(),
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
  timezone: z.string().optional(),
  status: z.enum(['active', 'suspended', 'trial']).optional(),
  // Kari's Law: who on site is alerted when 911 is dialled. An account
  // administrator owns this, not the reseller -- they are the ones on site.
  emergency_notify: z.string().optional(),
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
  max_channels: z.coerce.number().min(1).max(1000).optional(),
  // The Telnyx connection this account's numbers terminate on. Set by the
  // reseller or the platform; not by the customer, who does not administer
  // the carrier account it belongs to.
  telnyx_connection_id: z.string().regex(/^\d{0,20}$/, 'A Telnyx connection ID is digits only').optional(),
  admin_email: z.string().email().or(z.literal('')).optional(),
  admin_name: z.string().optional(),
  admin_password: z.string().min(8).or(z.literal('')).optional(),
});

router.post(
  '/',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const body = parse(tenantSchema, req.body);

    // Resellers always create inside their own book; only super admin picks.
    const resellerId = req.scope.isSuper ? body.reseller_id : req.scope.resellerId;
    if (!resellerId) throw new HttpError(400, 'reseller_id is required');
    req.scope.assertReseller(resellerId);

    const slug = slugify(body.slug || body.name);
    if (db.prepare('SELECT 1 FROM tenants WHERE slug = ?').get(slug)) {
      throw new HttpError(409, `The slug "${slug}" is already in use`);
    }
    if (body.plan_id) assertPlanUsable(body.plan_id, resellerId);

    const create = db.transaction(() => {
      const info = db
        .prepare(
          `INSERT INTO tenants (reseller_id, plan_id, name, slug, sip_domain, billing_email,
                                phone, address, billing_state, timezone, status, max_channels)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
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
        );
      const id = info.lastInsertRowid;
      if (body.admin_email) {
        // The first login starts on the account's default plan -- otherwise a
        // brand new account has nobody subscribed and nothing to invoice.
        db.prepare(
          `INSERT INTO users (email, name, password_hash, role, reseller_id, tenant_id, plan_id)
           VALUES (?,?,?,'customer_admin',?,?,?)`,
        ).run(
          body.admin_email,
          body.admin_name || `${body.name} Admin`,
          bcrypt.hashSync(body.admin_password || 'changeme123', 10),
          resellerId,
          id,
          body.plan_id ?? null,
        );
      }
      return id;
    });

    const id = create();
    audit(req, { action: 'tenant.created', entity: 'tenant', entityId: id, tenantId: id, detail: { name: body.name } });

    // The account's own carrier trunk, created with the account.
    //
    // Outside the transaction on purpose: it talks to the carrier over the
    // network, and holding a write transaction open across an HTTP call to a
    // third party is how a slow API turns into a locked database. A carrier
    // that cannot be reached leaves the customer created and the trunk to be
    // finished -- losing the account record over it would be worse.
    const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(id);
    const trunk = await ensureTenantTrunk({
      db,
      tenant,
      provider: process.env.TRUNK_PROVIDER || process.env.NUMBER_PROVIDER || 'simulated',
    }).catch((err) => ({ trunk: null, state: 'failed', warning: err.message }));

    if (trunk.trunk) {
      audit(req, {
        action: 'tenant.trunk_created',
        entity: 'trunk',
        entityId: trunk.trunk.id,
        tenantId: id,
        // The connection id, never the credential that came with it.
        detail: { name: trunk.trunk.name, carrier: trunk.state, connection_id: trunk.trunk.provider_connection_id || null },
      });
    }

    if (trunk.connection) {
      audit(req, {
        action: 'tenant.connection_created',
        entity: 'tenant',
        entityId: id,
        tenantId: id,
        detail: { connection_id: trunk.connection, from: 'trunk' },
      });
    }

    res.status(201).json({
      // Re-read: the trunk may have just written the carrier connection onto
      // the account, and returning the row from before that shows an empty
      // connection field on a customer that has one.
      data: db.prepare('SELECT * FROM tenants WHERE id=?').get(id),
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
    res.json({ data: db.prepare('SELECT * FROM tenants WHERE id=?').get(tenant.id), created: result.created });
  }),
);

router.patch(
  '/:id',
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.id);
    const body = parse(tenantSchema.partial(), req.body);

    // Customers may correct their own contact details; commercial fields
    // (plan, status, channel cap, which reseller owns them) stay upstream.
    const allowed = req.scope.isCustomer
      // How long voicemail is kept is the account's own decision, made once
      // by an administrator rather than mailbox by mailbox -- so it sits with
      // the other things a customer may set about themselves.
      ? ['billing_email', 'phone', 'address', 'timezone', 'emergency_notify',
         'voicemail_retention_days', 'operator_type', 'operator_id',
         // Their own routing, so their own loop cap.
         'max_hops', 'hop_limit_type', 'hop_limit_id']
      // billing_state is not in the customer's list. It decides what tax they
      // are charged, which is not a field the party being charged sets.
      : ['name', 'billing_email', 'phone', 'address', 'billing_state', 'timezone', 'status',
         'max_channels', 'plan_id', 'emergency_notify', 'telnyx_connection_id',
         'voicemail_retention_days', 'operator_type', 'operator_id',
         'max_hops', 'hop_limit_type', 'hop_limit_id'];
    if (req.scope.isCustomer && req.user.role !== 'customer_admin') {
      throw new HttpError(403, 'Only account administrators can change company settings');
    }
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
    ]) {
      if (body[typeField] === undefined && body[idField] === undefined) continue;
      const type = body[typeField] ?? tenant[typeField];
      const id = body[idField] !== undefined ? body[idField] : tenant[idField];
      // Empty and hangup name no row, so there is nothing to check.
      if (!type || type === 'hangup') continue;
      const why = checkDestination(tenant.id, { type, id });
      if (why) throw new HttpError(422, `${what}: ${why}`);
    }

    const sets = [];
    const params = [];
    for (const key of allowed) {
      if (body[key] === undefined) continue;
      sets.push(`${key} = ?`);
      params.push(key === 'billing_state' ? String(body[key]).toUpperCase() : body[key]);
    }
    if (!sets.length) throw new HttpError(400, 'No updatable fields were provided');
    params.push(tenant.id);
    db.prepare(`UPDATE tenants SET ${sets.join(', ')} WHERE id = ?`).run(...params);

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

    audit(req, { action: 'tenant.updated', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: body });
    res.json({ data: db.prepare('SELECT * FROM tenants WHERE id=?').get(tenant.id), tax });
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
    const result = await ensureTenantTrunk({
      db,
      tenant,
      provider: process.env.TRUNK_PROVIDER || process.env.NUMBER_PROVIDER || 'simulated',
    });
    if (result.state !== 'existing') {
      audit(req, {
        action: 'tenant.trunk_created',
        entity: 'trunk',
        entityId: result.trunk.id,
        tenantId: tenant.id,
        // The connection id, never the credential that came with it.
        detail: {
          name: result.trunk.name,
          carrier: result.state,
          connection_id: result.trunk.provider_connection_id || null,
        },
      });
    }
    if (result.connection) {
      audit(req, {
        action: 'tenant.connection_created',
        entity: 'tenant',
        entityId: tenant.id,
        tenantId: tenant.id,
        detail: { connection_id: result.connection, from: 'trunk' },
      });
    }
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

    res.json({
      data: {
        tenant: { id: tenant.id, name: tenant.name, slug: tenant.slug },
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
        else connectionsKept.push({ connection_id: id, error: 'the carrier did not confirm the deletion' });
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

    db.transaction(() => {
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
      db.prepare('DELETE FROM tenants WHERE id = ?').run(tenant.id);
    })();

    const numbers = ours;

    audit(req, {
      action: 'tenant.deleted',
      entity: 'tenant',
      entityId: tenant.id,
      detail: {
        name: tenant.name,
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
    });
  }),
);
