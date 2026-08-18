import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { db } from '../db/index.js';
import { encrypt, decrypt } from '../lib/secrets.js';
import { randomText } from '../lib/slug.js';
import { asterisk } from '../services/asterisk.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireRole } from '../middleware/auth.js';
import { requireCustomerAdmin } from './extensions.js';
import { tar } from '../lib/tar.js';
import {
  VARIABLES,
  asMoment,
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

// ------------------------------------------------------ the server itself --

/**
 * The URL the phones fetch from, and whether it is currently answering.
 *
 * PUBLIC_BASE_URL rather than the request's own host: this address is typed
 * into a handset or handed to a DHCP server, and one derived from whichever
 * hostname an administrator happened to use to reach the portal is one that
 * works until somebody visits by a different name.
 */
function serverInfo(tenant) {
  const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  const token = tenant.provisioning_token || '';
  return {
    enabled: Boolean(token),
    always: tenant.provisioning_always === 1,
    url: token && base ? `${base}/prov/${token}/` : '',
    // Named rather than left as an empty field: without it the screen shows a
    // blank where the address should be and nothing says which setting is
    // missing.
    problem: !base
      ? 'PUBLIC_BASE_URL is not set in server/.env, so the portal does not know its own address. ' +
        'Set it to the https:// address phones can reach.'
      : base.startsWith('http://')
        ? 'PUBLIC_BASE_URL is http://, and a config file carries a SIP password in the clear. ' +
          'Phones will be refused unless PROVISIONING_ALLOW_HTTP=true, which is for a lab only.'
        : null,
    window_minutes: Number(process.env.PROVISIONING_WINDOW_MINUTES || 60),
  };
}

router.get(
  '/server',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    res.json({ data: serverInfo(tenant) });
  }),
);

/**
 * Turns the account's provisioning URL on, or issues a new one.
 *
 * Rotating is the revocation: the old URL stops resolving the moment this
 * returns, so a token that has been written down somewhere it should not be
 * is dealt with in one click. It also means every phone still pointed at the
 * old address stops being able to re-fetch, which is why the screen says so.
 */
router.post(
  '/server/token',
  wrap(async (req, res) => {
    // An account administrator's to turn on, not only a reseller's. It exposes
    // that account's own SIP passwords and nobody else's, and the same person
    // can already read every one of them on the device screen -- while the
    // people actually plugging phones in are usually theirs, not the
    // reseller's.
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const token = randomBytes(16).toString('hex');
    db.prepare('UPDATE tenants SET provisioning_token = ? WHERE id = ?').run(token, tenant.id);
    audit(req, {
      action: tenant.provisioning_token ? 'provisioning.token_rotated' : 'provisioning.enabled',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      // Never the token. It is the credential.
      detail: { had_one: Boolean(tenant.provisioning_token) },
    });
    res.json({ data: serverInfo(db.prepare('SELECT * FROM tenants WHERE id=?').get(tenant.id)) });
  }),
);

/** Switches the URL off entirely. Phones keep the config they already have. */
router.delete(
  '/server/token',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    db.prepare(`UPDATE tenants SET provisioning_token = '', provisioning_always = 0 WHERE id = ?`).run(tenant.id);
    audit(req, {
      action: 'provisioning.disabled',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
    });
    res.json({ data: serverInfo(db.prepare('SELECT * FROM tenants WHERE id=?').get(tenant.id)) });
  }),
);

/**
 * Whether phones may fetch at any time, or only inside an opened window.
 *
 * Always-available is what a deployment using DHCP option 66 wants: a phone
 * re-reads its file on every boot, and a window that has closed makes a
 * factory-reset handset come up blank until somebody opens it again. It is
 * also a URL that hands out SIP passwords continuously, so it is a decision
 * with a switch rather than a default.
 */
router.patch(
  '/server',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const body = parse(z.object({ always: z.boolean() }), req.body);
    if (body.always && !tenant.provisioning_token) {
      throw new HttpError(422, 'Turn the provisioning URL on first');
    }
    db.prepare('UPDATE tenants SET provisioning_always = ? WHERE id = ?').run(body.always ? 1 : 0, tenant.id);
    audit(req, {
      action: 'provisioning.mode_changed',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { always: body.always },
    });
    res.json({ data: serverInfo(db.prepare('SELECT * FROM tenants WHERE id=?').get(tenant.id)) });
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
 * Opens this handset for provisioning, for the next few minutes.
 *
 * The window is the thing that makes a URL handing out SIP passwords safe to
 * have at all. An installer standing at a desk needs the phone to be able to
 * fetch now; nothing needs it to be able to fetch next March. It closes on the
 * first successful fetch, so the ordinary case is one phone, one file, one
 * chance.
 */
router.post(
  '/devices/:id/open',
  wrap(async (req, res) => {
    const device = loadDevice(req);
    requireCustomerAdmin(req);
    const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(device.tenant_id);
    if (!tenant.provisioning_token) {
      throw new HttpError(422, 'This account has no provisioning URL yet. Turn one on first.');
    }
    const body = parse(
      z.object({ minutes: z.coerce.number().int().min(1).max(1440).optional() }),
      req.body ?? {},
    );
    const minutes = body.minutes ?? Number(process.env.PROVISIONING_WINDOW_MINUTES || 60);

    // Everything it would refuse for, said now rather than after the phone has
    // been plugged in and come up blank.
    const check = renderForDevice(device.id);
    if (check.problems.length) throw new HttpError(422, check.problems[0], { problems: check.problems });

    db.prepare(
      `UPDATE devices SET provisioning_until = datetime('now', ?) WHERE id = ?`,
    ).run(`+${minutes} minutes`, device.id);

    audit(req, {
      action: 'provisioning.window_opened',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: { minutes, file: check.filename },
    });
    res.json({ data: publicState(device.id), minutes, filename: check.filename });
  }),
);

/** Closes it again, before it expires. */
router.post(
  '/devices/:id/close',
  wrap(async (req, res) => {
    const device = loadDevice(req);
    requireCustomerAdmin(req);
    db.prepare('UPDATE devices SET provisioning_until = NULL WHERE id = ?').run(device.id);
    audit(req, {
      action: 'provisioning.window_closed_by_hand',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
    });
    res.json({ data: publicState(device.id) });
  }),
);

/**
 * HTTP credentials for this handset's own fetch, made or cleared.
 *
 * For accounts that keep the URL permanently available. The phone is given
 * these once -- in its provisioning URL, or by the redirection service that
 * points it here -- and thereafter no request without them is answered.
 */
router.post(
  '/devices/:id/credentials',
  wrap(async (req, res) => {
    const device = loadDevice(req);
    requireCustomerAdmin(req);
    const clear = req.body?.clear === true;

    if (clear) {
      db.prepare(`UPDATE devices SET provisioning_user = '', provisioning_password = '' WHERE id = ?`)
        .run(device.id);
      audit(req, {
        action: 'provisioning.credentials_cleared',
        entity: 'device',
        entityId: device.id,
        tenantId: device.tenant_id,
      });
      return res.json({ data: { user: '', password: '' } });
    }

    const user = device.sip_username;
    const password = randomText(24);
    db.prepare('UPDATE devices SET provisioning_user = ?, provisioning_password = ? WHERE id = ?')
      .run(user, encrypt(password), device.id);
    audit(req, {
      action: 'provisioning.credentials_set',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
    });
    res.json({ data: { user, password } });
  }),
);

/**
 * Tells a phone that is registered right now to go and re-read its file.
 *
 * The closest thing to pushing a configuration at a handset that exists, and
 * it is worth being exact about what it does: the NOTIFY carries no settings.
 * It tells the phone something changed, and the phone then fetches from
 * wherever it was already told to look. So it does nothing for a handset that
 * has never been provisioned -- that one does not know where to look, and is
 * not registered to be told.
 */
router.post(
  '/devices/:id/push',
  wrap(async (req, res) => {
    const device = loadDevice(req);
    requireCustomerAdmin(req);

    const registrations = await asterisk()
      .listRegistrations([device.tenant_id])
      .catch(() => []);
    const live = registrations.find((r) => r.endpoint === device.sip_username);
    if (!live?.registered) {
      throw new HttpError(
        409,
        `${device.label} is not registered, so there is nothing to tell. A phone can only be sent ` +
          'for its configuration if it is already on the switch and already knows the provisioning ' +
          'URL — for a new handset, open it for provisioning and let the phone fetch on boot.',
      );
    }

    // Opened first: being told to re-read and then being refused the file is
    // worse than not being told at all, and it is the mistake this button
    // would otherwise make every time on a window-based account.
    const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(device.tenant_id);
    if (tenant.provisioning_token && tenant.provisioning_always !== 1) {
      db.prepare(`UPDATE devices SET provisioning_until = datetime('now', '+10 minutes') WHERE id = ?`)
        .run(device.id);
    }

    const result = await asterisk().notifyEndpoint(device.sip_username, 'check-sync');
    audit(req, {
      action: 'provisioning.push_sent',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: { success: result.success, message: result.message },
    });

    res.json({
      data: {
        sent: result.success,
        simulated: Boolean(result.simulated),
        // What was sent, not what the phone did with it. A handset with
        // check-sync switched off answers 200 and ignores it, which looks
        // identical from here.
        message: result.success
          ? `Told ${device.label} to check for a new configuration. Whether it reboots depends on ` +
            'the phone: check-sync has to be enabled on it, and most reboot only when something changed.'
          : result.message,
      },
    });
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

    // Which phones are actually registered, so the screen can say which ones
    // can be told to re-read their file and which have to be reached some
    // other way. Never fatal: a switch that cannot be asked leaves the
    // buttons disabled rather than taking the page down with it.
    const live = new Map(
      (await asterisk().listRegistrations([tenant.id]).catch(() => []))
        .map((r) => [r.endpoint, r]),
    );

    res.json({
      data: {
        ready: files.map((f) => ({
          device_id: f.device.id,
          label: f.device.label,
          mac: f.device.mac_address,
          filename: f.filename,
          model: `${f.model.vendor} ${f.model.model}`,
          registered: Boolean(live.get(f.device.sip_username)?.registered),
          ...publicState(f.device.id),
        })),
        blocked: skipped,
        counts: { ready: files.length, blocked: skipped.length },
        server: serverInfo(tenant),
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

/** What the screens show about one handset's provisioning state. */
function publicState(id) {
  const d = db
    .prepare(
      `SELECT d.id, d.label, d.mac_address, d.provisioning_until, d.provisioned_at,
              d.provisioned_ip, d.provisioned_agent, d.provisioning_user,
              t.provisioning_always
         FROM devices d JOIN tenants t ON t.id = d.tenant_id
        WHERE d.id = ?`,
    )
    .get(id);
  const until = asMoment(d.provisioning_until);
  return {
    device_id: d.id,
    label: d.label,
    // Three states, and the middle one is the one somebody is waiting on.
    open: d.provisioning_always === 1 || (until !== null && until > Date.now()),
    always: d.provisioning_always === 1,
    open_until: d.provisioning_until,
    provisioned_at: d.provisioned_at,
    provisioned_ip: d.provisioned_ip,
    provisioned_agent: d.provisioned_agent,
    has_credentials: Boolean(d.provisioning_user),
  };
}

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
