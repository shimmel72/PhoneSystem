import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireRole } from '../middleware/auth.js';
import { requireCustomerAdmin } from './extensions.js';
import { tar } from '../lib/tar.js';
import {
  VARIABLES,
  deviceVariables,
  render,
  renderForDevice,
  renderForTenant,
  unknownPlaceholders,
  fileName,
} from '../services/provisioning.js';

export const router = Router();

/**
 * Phone provisioning: the makes and models this platform can configure, and
 * the files it builds for them.
 *
 * Who owns a template. A model with no reseller is the platform's, offered to
 * everybody and editable only by the operator -- one Yealink T54W template
 * that every reseller inherits, because it is the same handset. A reseller may
 * add their own for hardware they sell that the platform has never seen, and
 * those are theirs alone: another reseller inheriting a template they cannot
 * edit and did not write is support they cannot give.
 *
 * Customers read the list and pick from it. They do not write templates --
 * a config file is what a phone believes about the network, and an account
 * administrator editing one is a support call nobody can answer.
 */

// ------------------------------------------------------------------ models --

/**
 * Models the caller may use: the platform's, plus their own reseller's.
 *
 * A customer's reseller is the one that sells to them, which is why this
 * resolves through the tenant rather than reading a reseller id off the user
 * -- customer logins do not carry one.
 */
function visibleModels(scope) {
  const resellerId = scope.isSuper
    ? null
    : scope.isReseller
      ? scope.resellerId
      : (db.prepare('SELECT reseller_id FROM tenants WHERE id = ?').get(scope.tenantId)?.reseller_id ?? null);

  // The platform operator sees every reseller's as well: they support the
  // platform, and a template they cannot see is one they cannot be asked
  // about.
  const where = scope.isSuper
    ? { sql: '1=1', params: [] }
    : { sql: '(reseller_id IS NULL OR reseller_id = ?)', params: [resellerId] };

  return db
    .prepare(
      `SELECT m.*, r.name AS reseller_name,
              (SELECT count(*) FROM devices d WHERE d.phone_model_id = m.id) AS devices
         FROM phone_models m
         LEFT JOIN resellers r ON r.id = m.reseller_id
        WHERE ${where.sql}
        ORDER BY m.vendor, m.model`,
    )
    .all(...where.params);
}

router.get(
  '/models',
  wrap(async (req, res) => {
    res.json({
      data: visibleModels(req.scope),
      // The template editor needs to know what it may refer to, and a list
      // that lives only in the source is one that goes stale on the screen.
      variables: VARIABLES.map(([name, description]) => ({ name, description })),
    });
  }),
);

const modelSchema = z.object({
  vendor: z.string().min(2, 'Which make of phone is this?'),
  model: z.string().min(1, 'Which model?'),
  file_pattern: z.string().min(1, 'The phone has to ask for something').optional(),
  format: z.enum(['text', 'xml']).optional(),
  template: z.string().optional(),
  notes: z.string().optional(),
  status: z.enum(['active', 'disabled']).optional(),
  // Only the platform operator may set this, and only to null (their own) or
  // a reseller they are giving it to.
  reseller_id: z.coerce.number().int().positive().nullable().optional(),
});

/**
 * A template that names a variable which does not exist is refused here.
 *
 * Not at generation time, which is far too late: `{{sip_pasword}}` renders as
 * those literal characters, the phone takes them as its password, and the
 * result is a handset that will not register holding a config file that looks
 * entirely correct. The moment to say so is while somebody is looking at the
 * template they just typed.
 */
function assertTemplateResolves(body) {
  const bad = [
    ...unknownPlaceholders(body.template ?? ''),
    ...unknownPlaceholders(String(body.file_pattern ?? '').replace(/\{([a-z0-9_]+)\}/gi, '{{$1}}')),
  ];
  if (bad.length) {
    throw new HttpError(
      422,
      `Nothing is called ${bad.map((b) => `{{${b}}}`).join(', ')}. A phone would be given those ` +
        'characters exactly as written.',
      { template: `Unknown: ${bad.join(', ')}` },
    );
  }
}

/** Which reseller a new or edited model belongs to, and whether the caller may. */
function ownerFor(scope, body, existing) {
  if (scope.isSuper) {
    // Absent means "leave it alone" on an edit, and "the platform's" on a
    // create -- not "move it to the platform", which would quietly take a
    // reseller's template away from them on any save that omitted the field.
    if (body.reseller_id === undefined) return existing ? existing.reseller_id : null;
    if (body.reseller_id) scope.assertReseller(body.reseller_id);
    return body.reseller_id ?? null;
  }
  // A reseller's models are their own. They may not create a platform-wide
  // one, and they may not edit one: it is offered to every other reseller on
  // the platform, none of whom asked for the change.
  if (existing && existing.reseller_id !== scope.resellerId) {
    throw new HttpError(403, 'That model belongs to the platform. Copy it to make one of your own.');
  }
  return scope.resellerId;
}

router.post(
  '/models',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const body = parse(modelSchema, req.body);
    assertTemplateResolves(body);
    const resellerId = ownerFor(req.scope, body, null);

    const taken = db
      .prepare(
        `SELECT id FROM phone_models
          WHERE COALESCE(reseller_id,0) = ? AND vendor = ? AND model = ?`,
      )
      .get(resellerId ?? 0, body.vendor, body.model);
    if (taken) {
      throw new HttpError(409, `${body.vendor} ${body.model} is already here`, {
        model: 'Already added',
      });
    }

    const info = db
      .prepare(
        `INSERT INTO phone_models (reseller_id, vendor, model, file_pattern, format, template,
                                   notes, status)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        resellerId,
        body.vendor.trim(),
        body.model.trim(),
        body.file_pattern?.trim() || '{mac}.cfg',
        body.format ?? 'text',
        body.template ?? '',
        body.notes ?? '',
        body.status ?? 'active',
      );

    audit(req, {
      action: 'phone_model.created',
      entity: 'phone_model',
      entityId: info.lastInsertRowid,
      detail: { vendor: body.vendor, model: body.model, reseller_id: resellerId },
    });
    res.status(201).json({ data: loadModel(info.lastInsertRowid) });
  }),
);

router.patch(
  '/models/:id',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const model = mineOrFail(req);
    const body = parse(modelSchema.partial(), req.body);
    assertTemplateResolves({ ...model, ...body });
    ownerFor(req.scope, body, model);

    const allowed = ['vendor', 'model', 'file_pattern', 'format', 'template', 'notes', 'status'];
    const sets = [];
    const params = [];
    for (const key of allowed) {
      if (body[key] === undefined) continue;
      sets.push(`${key} = ?`);
      params.push(typeof body[key] === 'string' ? body[key].trim() : body[key]);
    }
    if (req.scope.isSuper && body.reseller_id !== undefined) {
      sets.push('reseller_id = ?');
      params.push(body.reseller_id ?? null);
    }
    if (!sets.length) throw new HttpError(400, 'No updatable fields were provided');
    params.push(model.id);
    db.prepare(`UPDATE phone_models SET ${sets.join(', ')} WHERE id = ?`).run(...params);

    audit(req, {
      action: 'phone_model.updated',
      entity: 'phone_model',
      entityId: model.id,
      // The template itself is not worth copying into the audit log on every
      // save; what changed about it is.
      detail: { vendor: model.vendor, model: model.model, fields: Object.keys(body) },
    });
    res.json({ data: loadModel(model.id) });
  }),
);

router.delete(
  '/models/:id',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const model = mineOrFail(req);
    const inUse = db
      .prepare('SELECT count(*) AS n FROM devices WHERE phone_model_id = ?')
      .get(model.id).n;
    if (inUse) {
      // Deleting would set those devices' model to NULL and leave a fleet that
      // can no longer be regenerated, discovered the next time one is
      // factory-reset. Disabling says the same thing and is reversible.
      throw new HttpError(
        409,
        `${inUse} device(s) are set to this model. Change them first, or disable this template ` +
          'instead of deleting it.',
      );
    }
    db.prepare('DELETE FROM phone_models WHERE id = ?').run(model.id);
    audit(req, {
      action: 'phone_model.deleted',
      entity: 'phone_model',
      entityId: model.id,
      detail: { vendor: model.vendor, model: model.model },
    });
    res.json({ ok: true });
  }),
);

/**
 * A copy of a platform template, owned by the reseller.
 *
 * The alternative for a reseller who needs one line changed is to retype the
 * whole file, and a template retyped from a screen is one that differs from
 * the original in ways nobody can see.
 */
router.post(
  '/models/:id/copy',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const source = visibleModels(req.scope).find((m) => m.id === Number(req.params.id));
    if (!source) throw new HttpError(404, 'Phone model not found');
    const resellerId = req.scope.isSuper ? null : req.scope.resellerId;
    if (source.reseller_id === resellerId) {
      throw new HttpError(409, 'That one is already yours');
    }

    // Named so the two are distinguishable in a list where both appear.
    let model = `${source.model} (copy)`;
    for (let i = 2; db.prepare(
      `SELECT 1 FROM phone_models WHERE COALESCE(reseller_id,0)=? AND vendor=? AND model=?`,
    ).get(resellerId ?? 0, source.vendor, model); i++) {
      model = `${source.model} (copy ${i})`;
    }

    const info = db
      .prepare(
        `INSERT INTO phone_models (reseller_id, vendor, model, file_pattern, format, template, notes, status)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        resellerId,
        source.vendor,
        model,
        source.file_pattern,
        source.format,
        source.template,
        source.notes,
        'active',
      );
    audit(req, {
      action: 'phone_model.copied',
      entity: 'phone_model',
      entityId: info.lastInsertRowid,
      detail: { from: source.id, vendor: source.vendor, model },
    });
    res.status(201).json({ data: loadModel(info.lastInsertRowid) });
  }),
);

// ----------------------------------------------------------------- devices --

/**
 * What would be provisioned for one device, and what stops it.
 *
 * The file holds this device's SIP password, so reading it is the same act as
 * reading the credentials panel and is audited the same way.
 */
router.get(
  '/devices/:id',
  wrap(async (req, res) => {
    const device = loadDevice(req);
    const result = renderForDevice(device.id);
    if (result.problems.length) {
      return res.status(422).json({
        error: result.problems[0],
        problems: result.problems,
        data: null,
      });
    }

    audit(req, {
      action: 'device.config_viewed',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: { model: `${result.model.vendor} ${result.model.model}`, file: result.filename },
    });

    res.json({
      data: {
        filename: result.filename,
        body: result.body,
        format: result.model.format,
        model: { id: result.model.id, vendor: result.model.vendor, model: result.model.model },
        unknown: result.unknown,
        warning: result.warning,
      },
    });
  }),
);

/** The same file, as a download the phone can be served verbatim. */
router.get(
  '/devices/:id/file',
  wrap(async (req, res) => {
    const device = loadDevice(req);
    const result = renderForDevice(device.id);
    if (result.problems.length) throw new HttpError(422, result.problems[0], { problems: result.problems });

    audit(req, {
      action: 'device.config_downloaded',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: { file: result.filename },
    });

    res
      .type(result.contentType)
      .set('content-disposition', `attachment; filename="${result.filename}"`)
      .send(result.body);
  }),
);

/**
 * Every provisionable phone on an account, as one archive.
 *
 * `tar xf` into the provisioning server's directory and the fleet is done.
 * What could not be built is not silently missing: it is listed in a
 * README.txt inside the archive, and in the header below, because a bundle
 * containing eleven of a customer's twelve phones is worse than one that says
 * which phone is absent and why.
 */
router.get(
  '/bundle',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const { files, skipped } = renderForTenant(tenant.id);
    if (!files.length) {
      throw new HttpError(
        422,
        skipped.length
          ? `None of ${tenant.name}'s ${skipped.length} device(s) can be provisioned yet. ${skipped[0].problems[0]}`
          : `${tenant.name} has no active devices to provision.`,
      );
    }

    const entries = files.map((f) => ({ name: f.filename, body: f.body }));
    if (skipped.length) {
      entries.push({
        name: 'README.txt',
        body:
          `${skipped.length} of ${tenant.name}'s devices are not in this archive:\n\n` +
          skipped.map((s) => `  ${s.label || `device ${s.device_id}`}\n    ${s.problems.join('\n    ')}`).join('\n\n') +
          '\n',
      });
    }

    audit(req, {
      action: 'provisioning.bundle_downloaded',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { files: files.length, skipped: skipped.length },
    });

    const name = `${tenant.slug}-provisioning.tar`;
    res
      .type('application/x-tar')
      .set('content-disposition', `attachment; filename="${name}"`)
      // Counts rather than names: a header is read by a browser and a proxy
      // before anybody sees it, and this one carries no credential.
      .set('x-provisioning-skipped', String(skipped.length))
      .send(tar(entries));
  }),
);

/**
 * The account's provisioning state, for the tab and the dashboard tile.
 *
 * Deliberately per device rather than a single count: "9 of 14 phones ready"
 * is a number somebody can act on, and the five it does not cover each say
 * what they are waiting for.
 */
router.get(
  '/status',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const { files, skipped } = renderForTenant(tenant.id);
    res.json({
      data: {
        ready: files.map((f) => ({
          device_id: f.device.id,
          label: f.device.label,
          mac: f.device.mac_address,
          filename: f.filename,
          model: `${f.model.vendor} ${f.model.model}`,
        })),
        blocked: skipped,
        counts: { ready: files.length, blocked: skipped.length },
      },
    });
  }),
);

/**
 * What a template would produce, without saving it.
 *
 * The editor's whole point: a template is only correct against a real device,
 * and the alternative is saving it, provisioning a phone, factory-resetting
 * the phone and reading its screen.
 */
router.post(
  '/preview',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const body = parse(
      z.object({
        template: z.string(),
        format: z.enum(['text', 'xml']).optional(),
        file_pattern: z.string().optional(),
        device_id: z.coerce.number().int().positive().optional(),
      }),
      req.body,
    );

    // Against a real device when one is named, and against an obviously fake
    // one otherwise -- clearly fake, so a preview can never be mistaken for a
    // file to hand to a phone.
    let vars;
    let label = 'a sample device';
    if (body.device_id) {
      const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(body.device_id);
      if (!device) throw new HttpError(404, 'Device not found');
      req.scope.assertTenant(device.tenant_id);
      vars = deviceVariables(device.id).vars;
      label = device.label;
    } else {
      vars = sampleVariables();
    }

    const result = render(body.template, vars, { format: body.format ?? 'text' });
    res.json({
      data: {
        against: label,
        sample: !body.device_id,
        filename: fileName(body.file_pattern ?? '{mac}.cfg', vars),
        body: result.text,
        unknown: result.unknown,
      },
    });
  }),
);

// ------------------------------------------------------------------ helpers --

function loadModel(id) {
  return db
    .prepare(
      `SELECT m.*, r.name AS reseller_name FROM phone_models m
         LEFT JOIN resellers r ON r.id = m.reseller_id
        WHERE m.id = ?`,
    )
    .get(id);
}

/** A model the caller may edit: their own, or anybody's if they run the platform. */
function mineOrFail(req) {
  const model = db.prepare('SELECT * FROM phone_models WHERE id = ?').get(Number(req.params.id));
  if (!model) throw new HttpError(404, 'Phone model not found');
  if (req.scope.isSuper) return model;
  if (model.reseller_id === req.scope.resellerId) return model;
  // Same answer whether it is the platform's or another reseller's: which
  // templates a competitor has is their business.
  throw new HttpError(404, 'Phone model not found');
}

/**
 * A device the caller may read the config of.
 *
 * The same rule as the credentials panel, because it is the same secret: an
 * administrator may read any device on their account, and a plain user only
 * their own.
 */
function loadDevice(req) {
  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(req.params.id));
  if (!device) throw new HttpError(404, 'Device not found');
  req.scope.assertTenant(device.tenant_id);
  if (req.user.role === 'customer_user' && device.user_id !== req.user.id) {
    throw new HttpError(403, 'That device belongs to someone else');
  }
  return device;
}

/** Obviously not a real handset, so a preview cannot be mistaken for a file. */
function sampleVariables() {
  return {
    mac: '001565000000',
    mac_upper: '001565000000'.toUpperCase(),
    mac_colons: '00:15:65:00:00:00',
    sip_username: 'example-ab12cd',
    sip_password: 'SAMPLE-NOT-A-REAL-PASSWORD',
    extension: '1001',
    display_name: 'Sample User',
    label: 'Sample desk phone',
    server: 'sip.example.com',
    port: '5060',
    transport: 'udp',
    transport_yealink: '0',
    domain: 'sample.sip.example.com',
    codecs: 'ulaw,alaw,opus',
    tenant_name: 'Sample Company',
    timezone: 'America/New_York',
    voicemail_number: '*97',
    ntp_server: 'pool.ntp.org',
    admin_password: '',
  };
}
