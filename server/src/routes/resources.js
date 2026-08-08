import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireCustomerAdmin } from './extensions.js';
import {
  FAX_MODES, KINDS, allocateNumbers, createBulk, gapsFor, listResources,
} from '../services/resources.js';

export const router = Router();

/**
 * Resources: what is on the account besides people.
 *
 * Fax adapters, forward-only numbers, mailboxes a department shares, fax
 * lines with no hardware. They are managed together because they fail
 * together: nobody holds them, so nobody notices when one stops working, and
 * they arrive in tens rather than one at a time.
 *
 * Creating them is an administrator's action throughout. A plain user has no
 * business adding a fax line to the account, and none of these is anybody's
 * personal setting -- which is exactly why they need a screen of their own
 * rather than living on somebody's profile.
 */

router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const data = listResources(tenant.id);
    const kind = req.query.kind;
    if (kind) {
      if (!KINDS.includes(kind)) throw new HttpError(422, `Unknown resource kind: ${kind}`);
      data.resources = data.resources.filter((r) => r.kind === kind);
    }
    // Narrowing to what still needs work, which is the reason to open this
    // screen on any account that has been running a while.
    if (req.query.incomplete === 'true') data.resources = data.resources.filter((r) => r.gaps.length);
    res.json({ data });
  }),
);

/** The vocabulary, so the page never carries a second copy of it. */
router.get(
  '/options',
  wrap(async (_req, res) => {
    res.json({
      data: {
        kinds: [
          {
            value: 'fax_ata',
            label: 'Fax adapter',
            hint: 'A fax machine plugged into an ATA. Takes an extension and a SIP credential.',
            needs_number: true,
          },
          {
            value: 'web_fax',
            label: 'Web fax',
            hint: 'No hardware. The switch receives the fax and emails it. Needs a DID and a delivery address.',
            needs_number: false,
          },
          {
            value: 'virtual',
            label: 'Virtual extension',
            hint: 'A number with no handset -- forwards elsewhere or takes messages.',
            needs_number: true,
          },
          {
            value: 'mailbox',
            label: 'Shared mailbox',
            hint: 'A mailbox no one person holds: a department, or a number that takes messages out of hours.',
            needs_number: true,
          },
        ],
        fax_modes: FAX_MODES,
      },
    });
  }),
);

/**
 * Checks a block is free before anybody commits to it.
 *
 * Separate from creating so the form can say "8000-8039 are free" while
 * somebody is still typing, rather than failing at the end of a run of forty.
 */
router.get(
  '/next-numbers',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const from = Number(req.query.from) || 8000;
    const count = Math.min(Number(req.query.count) || 1, 200);
    try {
      res.json({ data: { numbers: allocateNumbers(tenant.id, { from, count }), from, count } });
    } catch (err) {
      // A range that will not fit is a normal answer to this question, not an
      // error the page should blow up on.
      res.json({ data: { numbers: [], from, count, problem: err.message } });
    }
  }),
);

const bulkSchema = z.object({
  kind: z.enum(KINDS),
  count: z.coerce.number().int().min(1).max(200),
  start_number: z.coerce.number().int().min(10).optional(),
  prefix: z.string().max(60).optional(),
  deliver_to: z.string().email().or(z.literal('')).optional(),
  fax_mode: z.enum(['t38', 'passthrough']).optional(),
  email: z.string().email().or(z.literal('')).optional(),
  tenant_id: z.coerce.number().optional(),
});

router.post(
  '/bulk',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const body = parse(bulkSchema, req.body);

    if (body.kind !== 'web_fax' && !body.start_number) {
      throw new HttpError(422, 'A starting extension number is required for this kind');
    }
    if (body.kind === 'web_fax' && !body.deliver_to) {
      // Refused rather than created empty: a web fax with nowhere to deliver
      // answers the call, receives the whole fax, and discards it -- which
      // looks exactly like working until somebody asks where the faxes went.
      throw new HttpError(422, 'A delivery email address is required for a web fax');
    }

    const made = createBulk(tenant, {
      kind: body.kind,
      count: body.count,
      startNumber: body.start_number,
      prefix: body.prefix,
      deliverTo: body.deliver_to,
      faxMode: body.fax_mode,
      email: body.email,
    });

    audit(req, {
      action: 'resource.bulk_created',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: {
        kind: body.kind,
        count: made.length,
        // The block that was consumed, which is the part somebody needs when
        // they come to plan the next one.
        numbers: made.map((m) => m.number ?? m.mailbox).filter(Boolean).join(', '),
      },
    });

    res.status(201).json({ data: { created: made, count: made.length } });
  }),
);

// -------------------------------------------------------------- fax lines ---

const faxSchema = z.object({
  name: z.string().max(120).optional(),
  did_id: z.coerce.number().nullable().optional(),
  deliver_to: z.string().email().or(z.literal('')).optional(),
  header: z.string().max(120).optional(),
  status: z.enum(['active', 'disabled']).optional(),
});

router.patch(
  '/fax/:id',
  wrap(async (req, res) => {
    const line = loadFaxLine(req);
    requireCustomerAdmin(req);
    const body = parse(faxSchema, req.body);

    if (body.did_id) {
      // Only a number this account holds, and only one not already answering
      // somewhere else -- a DID pointed at both a fax line and an IVR is a
      // coin toss at call time.
      const did = db
        .prepare(`SELECT * FROM dids WHERE id = ? AND tenant_id = ? AND status = 'active'`)
        .get(body.did_id, line.tenant_id);
      if (!did) throw new HttpError(422, 'That number is not an active number on this account');
      const clash = db
        .prepare(`SELECT id, name FROM fax_lines WHERE did_id = ? AND id <> ?`)
        .get(body.did_id, line.id);
      if (clash) throw new HttpError(409, `${did.e164} already answers on fax line "${clash.name}"`);
    }

    const fields = ['name', 'did_id', 'deliver_to', 'header', 'status'];
    const sets = [];
    const params = [];
    for (const key of fields) {
      if (body[key] === undefined) continue;
      sets.push(`${key} = ?`);
      params.push(body[key]);
    }
    if (!sets.length) throw new HttpError(400, 'No updatable fields were provided');
    params.push(line.id);
    db.prepare(`UPDATE fax_lines SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...params);

    // Pointing a DID at a fax line is what makes it reachable, so the routing
    // on the number is set to match rather than left saying something else.
    if (body.did_id) {
      db.prepare(`UPDATE dids SET destination_type = 'fax', destination_id = ? WHERE id = ?`)
        .run(line.id, body.did_id);
    }

    audit(req, {
      action: 'resource.fax_updated',
      entity: 'fax_line',
      entityId: line.id,
      tenantId: line.tenant_id,
      detail: body,
    });
    res.json({ data: withGaps(line.id) });
  }),
);

router.delete(
  '/fax/:id',
  wrap(async (req, res) => {
    const line = loadFaxLine(req);
    requireCustomerAdmin(req);
    // The extension and its adapter go with it: an ATA left registered to a
    // line nothing points at is a credential nobody is watching.
    if (line.extension_id) {
      db.prepare('DELETE FROM devices WHERE extension_id = ?').run(line.extension_id);
      db.prepare('DELETE FROM extensions WHERE id = ?').run(line.extension_id);
    }
    if (line.did_id) {
      db.prepare(`UPDATE dids SET destination_type = 'unrouted', destination_id = NULL WHERE id = ?`)
        .run(line.did_id);
    }
    db.prepare('DELETE FROM fax_lines WHERE id = ?').run(line.id);
    audit(req, {
      action: 'resource.fax_deleted',
      entity: 'fax_line',
      entityId: line.id,
      tenantId: line.tenant_id,
      detail: { name: line.name, mode: line.mode },
    });
    res.json({ ok: true });
  }),
);

function loadFaxLine(req) {
  const line = db.prepare('SELECT * FROM fax_lines WHERE id = ?').get(Number(req.params.id));
  if (!line) throw new HttpError(404, 'Fax line not found');
  req.scope.assertTenant(line.tenant_id);
  return line;
}

function withGaps(id) {
  const line = db.prepare('SELECT * FROM fax_lines WHERE id = ?').get(id);
  const found = listResources(line.tenant_id).resources.find((r) => r.ref === `fax:${line.id}`);
  return found ?? { ...line, gaps: gapsFor({ kind: line.mode === 'ata' ? 'fax_ata' : 'web_fax', ...line }) };
}
