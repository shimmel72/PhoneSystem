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
import { DEFAULT_DEVICE_CODECS } from '../lib/sip.js';
import { starterFor, templateStanding as templateStanding_, describeDrift } from '../lib/template-standing.js';
import { rebootEvent, tellPhoneMessage } from '../lib/reboot-event.js';
import {
  VARIABLES,
  deviceVariables,
  provisioningWays,
  render,
  renderForDevice,
  renderForTenant,
  unknownPlaceholders,
  fileName,
} from '../services/provisioning.js';
import {
  gdmsPasswordDigest, redirectDriverOverride, redirectFailure, vendorUrlProblem } from '../services/redirect-provider.js';
// Minting a phone's provisioning credentials lives beside the automatic
// registration that also needs it, so both cannot disagree about what the
// phone was told. See services/device-redirect.js.
import {
  PLATFORM_VENDORS, REDIRECT_VENDORS, credentialsForPhone, driverForAccount, ensureTenantCredentials,
  leftForAPerson, makerDetails, makerName, makerNeeds, modelNeedsSerial, polyProfileReady, speaksTo,
  markRedirectRemoved, reconcileVendorDevices, vendorDevicesFor, vendorOfDevice,
  registerWithAccountCredentials, releaseTenantCredentials, removeAtVendor,
} from '../services/device-redirect.js';
import { withRedirectLock } from '../lib/redirect-lock.js';
import { dialectOf, withoutPasswords } from '../services/virtual-phone.js';
import { isTestPhone } from '../lib/ring-set.js';
import { phonebookStatus } from '../services/phonebook.js';
import { grandstreamModelsFor } from '../lib/phone-keys.js';
import { timeFanvil, timeFanvilLegacy, timeGrandstream, timePolycom, timeYealink } from '../lib/phone-time.js';
import { takenBackBy } from '../services/transport-move.js';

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
  const resellerId = scope.unbounded
    ? null
    : scope.byReseller
      ? scope.resellerId
      : (db.prepare('SELECT reseller_id FROM tenants WHERE id = ?').get(scope.tenantId)?.reseller_id ?? null);

  // The platform operator sees every reseller's as well: they support the
  // platform, and a template they cannot see is one they cannot be asked
  // about.
  const where = scope.unbounded
    ? { sql: '1=1', params: [] }
    : { sql: '(reseller_id IS NULL OR reseller_id = ?)', params: [resellerId] };

  return db
    .prepare(
      `SELECT m.*, r.name AS reseller_name,
              (SELECT count(*) FROM devices d WHERE d.phone_model_id = m.id AND d.kind != 'test_phone') AS devices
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
    const gdms = Boolean(
      db.prepare(`SELECT 1 FROM redirect_accounts WHERE vendor = 'grandstream' AND access_key_id != ''`).get(),
    );
    res.json({
      // `needs_serial` travels with each model because the Add device form has
      // to know before a device exists, and because it is one rule -- the form
      // asking for a serial and the server refusing without one must not be
      // able to disagree about which models they apply to.
      data: visibleModels(req.scope).map((m) => ({
        ...m,
        needs_serial: modelNeedsSerial(m),
        // Not refused without one, because a Grandstream can be set up by
        // hand. But GDMS will not take the phone, so the form says so.
        zero_touch_serial: gdms && /^grandstream\b/i.test(String(m.vendor).trim()),
        // The phones one template serves whose keys are different settings.
        exact_models: grandstreamModelsFor(m),
        // Whether this is still the template this release ships, and whether
        // there is one to go back to. A starter that was edited is never
        // upgraded again -- deliberately, it is the operator's -- so every fix
        // since the edit is missing from it and nothing said so. See
        // shippedTemplate below.
        ...templateStanding(m),
      })),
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
    if (!sets.length) throw new HttpError(400, 'Nothing to change');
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
    // Phones moved to encryption that this template cannot keep there. They are
    // put back by themselves; whoever saved it is told, once.
    const back = takenBackBy(model.id);
    res.json({ data: { ...loadModel(model.id), ...(back ? { encryption_put_back: back } : {}) } });
  }),
);

router.delete(
  '/models/:id',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const model = mineOrFail(req);
    const inUse = db
      .prepare("SELECT count(*) AS n FROM devices WHERE phone_model_id = ? AND kind != 'test_phone'")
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
    // A URL that exists is a URL phones may fetch from, whenever they boot.
    // There is no longer a switch for this -- see POST /server/token.
    always: Boolean(token),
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
 * Issues the account's provisioning URL, once.
 *
 * ---------------------------------------------------------------------------
 * Why this no longer rotates, and why there is no way to switch it off
 *
 * The URL is written into a vendor's cloud. RPS and FDPS hold the address the
 * phone is redirected to on its first boot, and the config file it then
 * collects writes that same address into the handset. Changing the token here
 * invalidates both copies at once, in every handset on the account, at sites
 * nobody here can reach -- and nothing reports it, because nothing has failed
 * yet. It surfaces weeks later as a phone that was factory reset and came up
 * blank, by which time the rotation is nobody's first suspicion.
 *
 * Rotating was the revocation, and losing it is the real cost of this: a URL
 * written down somewhere it should not be can no longer be invalidated in one
 * click. What stands in its place is the credential -- the account's, and each
 * phone's own -- which is what the endpoint actually checks and what can still
 * be reissued per handset without touching anybody else.
 *
 * So this is idempotent: an account that has a URL gets the one it has back.
 * ---------------------------------------------------------------------------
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

    if (tenant.provisioning_token) {
      // Not an error. Somebody pressing this twice, or a client retrying,
      // wants the URL -- and the one thing that must not happen is that they
      // get a different one.
      return res.json({ data: serverInfo(tenant) });
    }

    const token = randomBytes(16).toString('hex');
    // Always-available in the same statement that creates the URL, because
    // the two are no longer separable: a phone the vendor cloud redirects here
    // boots at a moment nobody chose, and a window it arrives outside of is a
    // handset that comes up blank at a customer site.
    db.prepare(
      'UPDATE tenants SET provisioning_token = ?, provisioning_always = 1 WHERE id = ?',
    ).run(token, tenant.id);
    audit(req, {
      action: 'provisioning.enabled',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      // Never the token. It is the credential.
      detail: { had_one: false },
    });
    res.json({ data: serverInfo(db.prepare('SELECT * FROM tenants WHERE id=?').get(tenant.id)) });
  }),
);

/**
 * Kept only to answer the question, because the answer is not "not found".
 *
 * A DELETE that 404s reads as a wrong path and invites somebody to go looking
 * for the right one. This one says the URL is permanent and why, which is the
 * thing worth knowing.
 */
const permanent = (what) =>
  wrap(async (req, res) => {
    req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    throw new HttpError(
      409,
      `${what} The provisioning URL is written into the vendor's cloud on every phone registered `
        + 'through RPS or FDPS, and into the handsets themselves, so changing it here would strand '
        + 'the fleet at sites nobody can reach — silently, until a phone is next reset. Reissue a '
        + "phone's provisioning credentials instead; that is what the endpoint checks.",
    );
  });

router.delete('/server/token', permanent('The provisioning URL cannot be switched off.'));
router.patch(
  '/server',
  permanent('Phones on this account always fetch at any time, and that cannot be turned off.'),
);

// --------------------------------------------------- the company directory --

/**
 * Whether this account's desk phones are given the company directory.
 *
 * Off until somebody here turns it on, and turning it on sends nothing to any
 * phone: each one finds out when it next reads its settings. What a phone is
 * told, and why Polycom is asked about by itself, is in services/phonebook.js.
 */
router.get(
  '/phonebook',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    res.json({ data: phonebookStatus(tenant) });
  }),
);

router.put(
  '/phonebook',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const body = parse(z.object({ on: z.boolean().optional(), polycom: z.boolean().optional() }), req.body ?? {});
    const was = phonebookStatus(tenant);
    if (body.on && !was.on && was.problem) throw new HttpError(409, was.problem);
    // Never turned on stays that: only a phone that may have been told
    // something needs a file that takes it back.
    const phonebook = body.on === undefined ? tenant.phonebook : body.on ? 1 : tenant.phonebook ? 2 : 0;
    const polycom = body.polycom === undefined ? tenant.phonebook_poly : Number(body.polycom);
    db.prepare('UPDATE tenants SET phonebook = ?, phonebook_poly = ? WHERE id = ?').run(phonebook, polycom, tenant.id);
    const now = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id);
    audit(req, {
      action: 'provisioning.directory_changed', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id,
      detail: { on: phonebook === 1, polycom: polycom === 1 },
    });
    res.json({ data: phonebookStatus(now) });
  }),
);

// ----------------------------------------------------------------- devices --

/**
 * A device's file as this portal shows it: whole, except a test phone's.
 *
 * A person needs a real phone's password to set one up by hand. Nobody needs a
 * test phone's: only this portal plugs one in, and typed into another program
 * it is a phone nobody has counted.
 */
function shownFile(device, result) {
  if (!isTestPhone(device)) return result.body;
  const dialect = dialectOf(result.body);
  // Written in some way this does not know, so there is no telling where the
  // passwords in it are.
  if (!dialect) return '(Not shown: this file is not in a form whose passwords could be found and hidden.)';
  return withoutPasswords(dialect, result.body, { also: [decrypt(device.sip_password)] });
}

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
        body: shownFile(device, result),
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
      .send(shownFile(device, result));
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
 * The account's own provisioning credential -- the one the vendor holds.
 *
 * Worth being able to see, because it is the credential that is actually in
 * play for every zero-touch phone. Both Yealink clouds keep it on the RPS
 * server entry, which is one per URL and so one per account, and this is what
 * was put there. When a phone is refused its file, the question is whether
 * what the vendor is sending matches this -- and without somewhere to read it,
 * that question cannot be answered from either end.
 *
 * Also the credential to type in by hand when a handset is being configured
 * from its own web page rather than shipped.
 *
 * Reading it does not create it. It used to: opening this screen called
 * ensureTenantCredentials, so looking at the account changed how the account
 * was served -- and since the endpoint then required the account credential of
 * every handset on it, a question turned into an outage. A credential is
 * minted by registering a phone with a vendor, or by asking for one here.
 */
router.get(
  '/account-credentials',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const creds = tenant.provisioning_user
      ? { user: tenant.provisioning_user, password: decrypt(tenant.provisioning_password) }
      : null;
    audit(req, {
      action: 'provisioning.account_credentials_read',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
    });
    res.json({ data: creds });
  }),
);

/**
 * Makes one, for an account that has none.
 *
 * Separate from the read above, and a POST, because this is a change: from
 * here on the vendor's cloud has a password to hand out and phones can present
 * it. Idempotent -- an account that already has one gets the one it has, since
 * the vendor is already holding it and a second would not reach any handset.
 */
router.post(
  '/account-credentials',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const existed = Boolean(tenant.provisioning_user);
    const creds = ensureTenantCredentials(tenant);
    if (!existed) {
      audit(req, {
        action: 'provisioning.account_credentials_created',
        entity: 'tenant',
        entityId: tenant.id,
        tenantId: tenant.id,
      });
    }
    res.json({ data: creds });
  }),
);

/**
 * Takes it away again.
 *
 * The way back, which there was not one of. Nothing anywhere cleared this
 * column -- not the device-level clear, not rotating the token, not deleting
 * the URL -- so an account that had one had it forever, and while the endpoint
 * treated it as a gate that was an account with no way to provision a handset
 * by hand again.
 *
 * What it costs, stated accurately, because the overstated version of this is
 * worse than no warning at all -- it stops people using the one action that
 * fixes a bad credential.
 *
 * Phones already in service are *not* disturbed. The account credential is
 * only ever the first one: a cloud hands it over at zero-touch, the phone
 * fetches its file with it, and that file writes the handset's own credential
 * into the phone. From the second fetch onwards the account credential is not
 * what it presents -- see provisioningCredential().
 *
 * What is affected is a **factory reset**, which sends the phone back to the
 * cloud. Until a handset is registered again the cloud is still holding the old
 * password, so a reset before that comes up blank. Hence the count in the
 * response: it is a list of phones to re-register, not phones about to break.
 */
router.delete(
  '/account-credentials',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const affected = db
      .prepare(
        `SELECT COUNT(*) AS n FROM devices
          WHERE tenant_id = ? AND status IN ('active', 'emergency_only') AND redirect_status = 'registered'`,
      )
      .get(tenant.id).n;
    db.prepare(
      `UPDATE tenants SET provisioning_user = '', provisioning_password = '', provisioning_sent_at = NULL
        WHERE id = ?`,
    ).run(tenant.id);
    audit(req, {
      action: 'provisioning.account_credentials_cleared',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { registered_devices: affected },
    });
    res.json({
      data: { user: '', password: '' },
      registered_devices: affected,
      note: affected
        ? `${affected} handset(s) are registered with a vendor's cloud, which is still holding the `
          + 'old password. They keep working as they are — a phone that has provisioned once uses '
          + 'its own credential, not this one. Register them again so a factory reset later is sent '
          + 'something that works.'
        : '',
    });
  }),
);

// ---------------------------------------------------- vendor redirection --

/**
 * The redirection account that speaks for a device's reseller.
 *
 * Resolved through the device's account, because a customer login carries no
 * reseller and the reseller is the one that holds the vendor account under
 * which its stock was registered. Falls back to the platform's own row -- on a
 * fresh install the operator ships the hardware -- and then to nothing, which
 * means this vendor is not set up and the phone has to be pointed here by hand.
 */
function redirectAccountFor(tenant, vendor) {
  const row = db
    .prepare(
      `SELECT * FROM redirect_accounts
        WHERE vendor = ? AND (reseller_id = ? OR reseller_id IS NULL)
        ORDER BY reseller_id IS NULL   -- the reseller's own wins over the platform's
        LIMIT 1`,
    )
    .get(vendor, tenant.reseller_id ?? -1);
  return row ?? null;
}

/** A live driver for that account, credentials decrypted, or null. */
function driverForDevice(tenant, vendor) {
  const test = redirectDriverOverride();
  if (test) return { driver: test, account: { vendor, id: null } };
  const account = redirectAccountFor(tenant, vendor);
  if (!account) return { driver: null, account: null };
  return { driver: driverForAccount(account), account };
}

/** The vendor a device's phone model implies -- lower-cased, first word. */
const vendorOf = vendorOfDevice;

/**
 * The two makes whose account is the platform's own are set up by a full
 * administrator and nobody else. See PLATFORM_VENDORS.
 */
function assertMaySetUp(req, vendor) {
  if (PLATFORM_VENDORS.has(vendor) && !req.scope.isSuper) {
    throw new HttpError(
      403,
      `The ${makerName(vendor)} account is the platform's, one for every customer. Ask a full administrator to set it up.`,
    );
  }
}

/** The make a request names, by the one name it is stored under. */
const askedVendor = (value, fallback) => {
  const vendor = String(value || fallback).toLowerCase();
  return vendor === 'poly' ? 'polycom' : vendor;
};

/**
 * The redirection account for the caller's book, for the setup screen.
 *
 * Reseller-scoped: it is the reseller's Yealink account, and the platform
 * operator manages the platform default. A customer never sees this -- it is
 * the reseller's relationship with the hardware vendor, not theirs.
 */
router.get(
  '/redirect-account',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const vendor = askedVendor(req.query.vendor, 'yealink');
    assertMaySetUp(req, vendor);
    const resellerId = req.scope.isSuper ? null : req.scope.resellerId;
    const row = db
      .prepare(
        `SELECT * FROM redirect_accounts WHERE vendor = ? AND ${resellerId === null ? 'reseller_id IS NULL' : 'reseller_id = ?'}`,
      )
      .get(...(resellerId === null ? [vendor] : [vendor, resellerId]));
    res.json({
      data: row
        ? {
            vendor: row.vendor,
            configured: Boolean(row.access_key_id && row.access_key),
            access_key_id: row.access_key_id,
            base_url: row.base_url,
            ...(PLATFORM_VENDORS.has(vendor)
              ? { login_name: row.login_name, has_login_secret: Boolean(row.login_secret) }
              : {}),
            status: row.status,
            last_error: row.last_error,
            last_tested_at: row.last_tested_at,
          }
        : { vendor, configured: false, access_key_id: '', base_url: '', status: 'unchecked' },
    });
  }),
);

const redirectAccountSchema = z.object({
  // The makes with a redirection service the portal can talk to. Taken from
  // REDIRECT_VENDORS rather than written out again: a vendor listed in one
  // place and not the other is a screen offering to register phones with a
  // cloud whose credentials cannot be saved.
  vendor: z.preprocess((v) => (v === 'poly' ? 'polycom' : v), z.enum([...REDIRECT_VENDORS]).optional()),
  access_key_id: z.string().optional(),
  access_key: z.string().optional(),
  base_url: z.string().optional(),
  // Poly's company ID, or the GDMS user name and its password. The password is
  // turned into what Grandstream's API takes before it is stored, and dropped.
  login_name: z.string().max(200).optional(),
  login_password: z.string().max(200).optional(),
});

/** Saves the vendor account's API credentials. The secret is encrypted. */
router.put(
  '/redirect-account',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const body = parse(redirectAccountSchema, req.body);
    const vendor = body.vendor || 'yealink';
    assertMaySetUp(req, vendor);
    const resellerId = req.scope.isSuper ? null : req.scope.resellerId;

    const existing = db
      .prepare(
        `SELECT * FROM redirect_accounts WHERE vendor = ? AND ${resellerId === null ? 'reseller_id IS NULL' : 'reseller_id = ?'}`,
      )
      .get(...(resellerId === null ? [vendor] : [vendor, resellerId]));

    // The portal sends requests to this address from inside its own network,
    // so it has to be the vendor's. See vendorUrlProblem.
    const wrongAddress = vendorUrlProblem(vendor, body.base_url);
    if (wrongAddress) throw new HttpError(422, wrongAddress, { base_url: wrongAddress });

    // A blank secret on save means "leave the one you have" -- the field comes
    // back masked, so echoing it would overwrite a real key with the mask.
    const secret =
      body.access_key !== undefined && body.access_key !== ''
        ? encrypt(body.access_key)
        : existing?.access_key ?? '';

    // Spaces come along with a pasted ID, and a maker refuses the whole of it.
    const loginName = PLATFORM_VENDORS.has(vendor) ? (body.login_name ?? existing?.login_name ?? '').trim() : '';
    const loginSecret = vendor === 'grandstream'
      ? (body.login_password ? encrypt(gdmsPasswordDigest(body.login_password)) : existing?.login_secret ?? '')
      : '';
    if (PLATFORM_VENDORS.has(vendor)) {
      // All of it or none: with half of it saved every phone would be tried
      // and refused, for something this form can say now.
      const has = {
        access_key_id: (body.access_key_id ?? existing?.access_key_id ?? '').trim(),
        access_key: secret,
        login_name: loginName,
        ...(vendor === 'grandstream' ? { login_password: loginSecret } : {}),
      };
      const missing = Object.keys(has).filter((key) => !has[key]);
      if (missing.length && missing.length < Object.keys(has).length) {
        const words = 'Fill this in too, or leave every field empty';
        throw new HttpError(
          422,
          `${makerName(vendor)} needs all ${Object.keys(has).length} of these to sign in.`,
          Object.fromEntries(missing.map((key) => [key, words])),
        );
      }
    }

    if (existing) {
      db.prepare(
        `UPDATE redirect_accounts
            SET access_key_id = ?, access_key = ?, base_url = ?, login_name = ?, login_secret = ?,
                status = 'unchecked', last_error = ''
          WHERE id = ?`,
      ).run(
        body.access_key_id ?? existing.access_key_id, secret, body.base_url ?? existing.base_url,
        loginName, loginSecret, existing.id,
      );
    } else {
      db.prepare(
        `INSERT INTO redirect_accounts (reseller_id, vendor, access_key_id, access_key, base_url, login_name, login_secret)
         VALUES (?,?,?,?,?,?,?)`,
      ).run(resellerId, vendor, body.access_key_id ?? '', secret, body.base_url ?? '', loginName, loginSecret);
    }
    audit(req, {
      action: 'redirect_account.saved',
      entity: 'redirect_account',
      entityId: vendor,
      // Never the key.
      detail: { vendor, reseller_id: resellerId, base_url: body.base_url ?? existing?.base_url ?? '' },
    });
    res.json({ ok: true });
  }),
);

/**
 * Makes one real call to the vendor, and reports what it said.
 *
 * The whole point of it: this integration cannot be exercised from the
 * portal's own tests, and a key issued for the wrong region fails exactly like
 * a wrong key. So the operator gets to find out against the live service --
 * with the vendor's own words -- rather than at a customer site.
 */
router.post(
  '/redirect-account/test',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const vendor = askedVendor(req.body?.vendor, 'yealink');
    assertMaySetUp(req, vendor);
    const resellerId = req.scope.isSuper ? null : req.scope.resellerId;
    const row = db
      .prepare(
        `SELECT * FROM redirect_accounts WHERE vendor = ? AND ${resellerId === null ? 'reseller_id IS NULL' : 'reseller_id = ?'}`,
      )
      .get(...(resellerId === null ? [vendor] : [vendor, resellerId]));
    if (!row || !row.access_key_id) throw new HttpError(422, 'Enter and save the API key first');

    const driver =
      redirectDriverOverride() ||
      driverForAccount(row);
    if (!driver) throw new HttpError(422, `The portal cannot talk to ${vendor}'s redirection service`);

    try {
      const result = await driver.test();
      db.prepare(`UPDATE redirect_accounts SET status='ok', last_error='', last_tested_at=datetime('now') WHERE id=?`)
        .run(row.id);
      res.json({ data: { ok: true, detail: result.detail ?? 'Connected' } });
    } catch (err) {
      db.prepare(`UPDATE redirect_accounts SET status='error', last_error=?, last_tested_at=datetime('now') WHERE id=?`)
        .run(String(err.message).slice(0, 500), row.id);
      // 200 with ok:false, not an error status: "the vendor refused these
      // credentials" is the answer the operator asked for, not a failure of
      // the request to test them.
      res.json({ data: { ok: false, detail: err.message } });
    }
  }),
);

/**
 * The ZTP profile that sends one customer's Poly phones here.
 *
 * Poly's API cannot make one: its guide says so in as many words. A person
 * makes it in the ZTP console, with this account's address and provisioning
 * login in it, and then says so here. Until they have, no Poly phone on the
 * account is registered -- Poly might well accept one against a profile that
 * does not exist, and the phone would come up blank.
 *
 * What it needs is read here, without the password: that has its own route,
 * /account-credentials, which writes down who read it.
 */
const polyProfileFacts = (tenant) => {
  const { url } = serverInfo(tenant);
  const at = url ? new URL(url) : null;
  return {
    // Named for the login, so a profile made with an old one is not mistaken
    // for the current one.
    suggested_name: tenant.provisioning_user,
    name: tenant.poly_profile,
    login: tenant.provisioning_user,
    server_type: at ? at.protocol.replace(':', '').toUpperCase() : '',
    server_address: at ? `${at.host}${at.pathname}` : '',
    ready: polyProfileReady(tenant),
    // Said to exist once, for a login the account no longer has.
    out_of_date: Boolean(tenant.poly_profile) && !polyProfileReady(tenant),
  };
};

router.get(
  '/poly-profile',
  wrap(async (req, res) => {
    assertMaySetUp(req, 'polycom');
    res.json({ data: polyProfileFacts(req.scope.resolveTenant(req)) });
  }),
);

router.put(
  '/poly-profile',
  wrap(async (req, res) => {
    assertMaySetUp(req, 'polycom');
    const tenant = req.scope.resolveTenant(req);
    const body = parse(
      z.object({
        name: z.string().trim().max(120),
        // The login the profile was made with, as the page showed it.
        login: z.string().optional(),
      }),
      req.body,
    );
    if (body.name) {
      if (!tenant.provisioning_token) throw new HttpError(422, 'Turn the provisioning URL on for this account first.');
      if (!tenant.provisioning_user) {
        throw new HttpError(422, 'Make this account\'s provisioning login first: the profile has to hold it.');
      }
      // Replaces one too long for a maker to store, which is a new login too.
      const creds = ensureTenantCredentials(tenant);
      if (body.login !== undefined && body.login !== creds.user) {
        throw new HttpError(409, 'This account\'s provisioning login has changed since the page was opened. Put the new one in the profile first.');
      }
      db.prepare('UPDATE tenants SET poly_profile = ?, poly_profile_login = ? WHERE id = ?')
        .run(body.name, creds.user, tenant.id);
    } else {
      db.prepare(`UPDATE tenants SET poly_profile = '', poly_profile_login = '' WHERE id = ?`).run(tenant.id);
    }
    audit(req, {
      action: 'provisioning.poly_profile_saved',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { profile: body.name },
    });
    res.json({ data: polyProfileFacts(db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant.id)) });
  }),
);

/**
 * What a vendor's cloud actually holds, beside what this portal believes.
 *
 * ---------------------------------------------------------------------------
 * Why this is a reconciliation and not a list
 *
 * Every other screen here reports the portal's own opinion of a handset:
 * `redirect_status` says registered because a call to the vendor once returned
 * success. That is a record of something that happened, not a fact about the
 * present, and the two drift in both directions:
 *
 *   *The vendor holds a MAC this portal does not.* A phone deleted here while
 *   the vendor was unreachable, hardware moved between platforms, a MAC
 *   corrected on the row. The vendor goes on pointing that handset at this
 *   server for ever and nothing here lists it, so it accumulates silently and
 *   is only ever found when somebody plugs the phone in.
 *
 *   *This portal says registered and the vendor has never heard of it.* The
 *   row is simply wrong -- a record deleted in the vendor's console by hand,
 *   an account migrated, a registration that reported success against a
 *   different account. Every screen here says the phone is fine. It will come
 *   up blank.
 *
 * Neither is visible from either side alone, which is the whole reason this
 * exists. Listing what the vendor holds would show the first and not the
 * second; the portal already shows the second's *claim* and cannot check it.
 *
 * Platform admin only. It is one call per vendor account across every
 * reseller on the deployment, and it reads MACs and customer names belonging
 * to all of them at once -- so it is not a reseller's screen even though a
 * reseller owns one of the accounts it reads.
 * ---------------------------------------------------------------------------
 */
router.get(
  '/vendor-console',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const vendor = askedVendor(req.query.vendor, 'fanvil');
    if (!REDIRECT_VENDORS.has(vendor)) {
      throw new HttpError(422, `${makerName(vendor)} has no redirection service the portal can read`);
    }

    // Every account for this make, across the platform. A reseller with its
    // own account holds its own stock, so a console that read only the
    // platform row would report every one of that reseller's phones as an
    // orphan.
    const accounts = db
      .prepare(
        `SELECT r.*, s.name AS reseller_name FROM redirect_accounts r
           LEFT JOIN resellers s ON s.id = r.reseller_id
          WHERE r.vendor = ? ORDER BY r.reseller_id IS NOT NULL, r.reseller_id`,
      )
      .all(vendor);

    // What this portal thinks, for every handset of this make. Read once and
    // keyed by MAC, because the join happens in both directions.
    const portalRows = db
      .prepare(
        `SELECT d.id, d.label, d.mac_address, d.serial_number, d.vendor AS device_vendor,
                d.redirect_status, d.redirect_error, d.redirect_at,
                d.provisioned_at, d.provisioned_ip, d.provisioned_agent,
                d.refused_at, d.refused_reason, d.status,
                m.vendor AS model_vendor, m.model AS model_name,
                t.name AS tenant_name, s.name AS reseller_name, t.reseller_id
           FROM devices d
           JOIN tenants t ON t.id = d.tenant_id
           LEFT JOIN resellers s ON s.id = t.reseller_id
           LEFT JOIN phone_models m ON m.id = d.phone_model_id
          WHERE d.kind NOT IN ('mobile', 'test_phone') AND d.mac_address != ''
            AND lower(coalesce(m.vendor, d.vendor)) LIKE ?`,
      )
      // Poly's newer templates say Poly and its older ones Polycom.
      .all(vendor === 'polycom' ? 'poly%' : `${vendor}%`);

    const vendorDevices = [];
    const problems = [];
    // Two different questions, and the console answers differently to each.
    //
    //   readable   an answer was obtained, so "not at the vendor" may be
    //              claimed. True for the one-at-a-time fallback as well: it
    //              asks about every MAC this portal knows.
    //   enumerated everything the account holds came back, so an orphan could
    //              have been seen. False for the fallback, which can only
    //              report on MACs it was given.
    let readable = 0;
    let enumerated = accounts.length > 0;

    if (!accounts.length) {
      problems.push(
        `No ${makerName(vendor)} account is set up anywhere on this platform, so there is nothing to compare `
        + 'against. Add the credentials under Phone provisioning.',
      );
    }

    for (const account of accounts) {
      const owner = account.reseller_name ?? 'the platform';
      if (!account.access_key_id) {
        problems.push(`${owner}: no ${makerName(vendor)} credentials stored, so its phones cannot be checked.`);
        continue;
      }
      const driver =
        redirectDriverOverride() ||
        driverForAccount(account);
      // Never throws. One reseller's expired key must not blank the console
      // for every other account on the platform -- which is exactly the
      // failure that would stop somebody opening it at all.
      const asked = await vendorDevicesFor({
        driver,
        owner,
        // Only needed for the one-at-a-time fallback, and only this account's
        // resellers' handsets are worth asking about.
        macs: portalRows
          .filter((r) => account.reseller_id === null || r.reseller_id === account.reseller_id)
          .map((r) => r.mac_address),
        claimed: portalRows.filter((r) => r.redirect_status === 'registered').map((r) => r.mac_address),
      });
      vendorDevices.push(...asked.devices);
      if (asked.error) problems.push(`${owner}: ${asked.error}`);
      if (asked.readable) readable += 1;
      // An account that could not be enumerated cannot contribute orphans, so
      // the screen must not report "none found" as though it had looked.
      if (!asked.enumerated) enumerated = false;
    }

    // "Missing at the vendor" is a claim about absence, and absence can only be
    // claimed from a complete answer -- one unreadable account means a MAC we
    // did not find might simply be in the account we could not ask.
    //
    // It survives the one-at-a-time fallback, which asks about every MAC this
    // portal knows and so settles that question exactly. What it does not
    // survive is an account nothing at all could be read from.
    const complete = accounts.length > 0 && readable === accounts.length;
    const rows = reconcileVendorDevices({ vendorDevices, portalDevices: portalRows, complete });

    audit(req, {
      action: 'provisioning.vendor_console_read',
      entity: 'redirect_account',
      entityId: vendor,
      detail: { vendor, accounts: accounts.length, rows: rows.length },
    });

    res.json({
      data: rows,
      vendor,
      accounts: accounts.map((a) => ({
        owner: a.reseller_name ?? 'the platform',
        configured: Boolean(a.access_key_id),
        base_url: a.base_url,
        status: a.status,
        last_tested_at: a.last_tested_at,
      })),
      // False when an account could not be read, which is what tells the
      // screen to say "could not be checked" rather than report zero phones
      // missing -- a number nobody actually established.
      complete,
      // False when some account could only be asked about the MACs we named,
      // so the screen says orphans were not looked for rather than reporting
      // none found.
      enumerated,
      counts: {
        linked: rows.filter((r) => r.state === 'linked').length,
        vendor_only: enumerated ? rows.filter((r) => r.state === 'vendor_only').length : null,
        portal_only: rows.filter((r) => r.state === 'portal_only').length,
        // Removed here on purpose and still held there. A claim about what was
        // seen, like `linked`, so it stands whether or not every account read.
        removed_here: rows.filter((r) => r.state === 'removed_here').length,
        // How many rows the incomplete answer means we cannot speak for.
        unchecked: complete
          ? 0
          : portalRows.filter((r) => r.redirect_status === 'registered').length,
      },
      // Named rather than swallowed. A console that quietly drew nothing
      // because a key expired is the thing this screen exists to prevent.
      problems,
    });
  }),
);

/**
 * Runs a handler for one phone's registration once nothing else is part-way
 * through with its MAC, and holds everything else off until it has finished.
 *
 * Register and Deregister each ask the vendor and then write down the answer.
 * Overlapping -- with each other, with the sync an edit triggers, with the
 * sweep -- is how the row and the vendor come to disagree. See
 * lib/redirect-lock.js.
 *
 * The phone is read again once its turn comes, because that is the point of
 * waiting: what was true when the button was pressed may not be now. A MAC
 * that changed in the meantime is not what this turn was taken for, so the
 * caller is told rather than carrying on about a different handset.
 */
function inTurnForDevice(req, handler) {
  const asked = loadDevice(req);
  requireCustomerAdmin(req);
  if (isTestPhone(asked)) throw new HttpError(422, 'This is a test phone. It exists only here, so its maker is never told about it.');
  return withRedirectLock(asked.mac_address, () => {
    const device = loadDevice(req);
    if (device.mac_address !== asked.mac_address) {
      throw new HttpError(409, `${device.label} was changed while this was waiting its turn. Check the phone and try again.`);
    }
    return handler(device);
  });
}

/**
 * Registers this handset's MAC with its vendor, pointing it here.
 *
 * The single action that turns a phone in a box into a phone that provisions
 * itself: it gives the device credentials (so the URL is safe to leave
 * reachable), tells the vendor's cloud to send this MAC to this account's URL,
 * and records how it went -- because the failure, a MAC the vendor does not
 * recognise, is otherwise found only when the customer plugs the phone in.
 */
router.post(
  '/devices/:id/redirect',
  wrap((req, res) => inTurnForDevice(req, async (device) => {
    const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(device.tenant_id);

    if (!device.mac_address) {
      throw new HttpError(422, `${device.label} has no MAC address, so there is nothing to register.`);
    }
    if (!tenant.provisioning_token) {
      throw new HttpError(422, 'Turn the provisioning URL on for this account first.');
    }
    // It has to be buildable, or the vendor points a phone at a URL that
    // answers 404 -- said now rather than discovered at the customer site.
    const check = renderForDevice(device.id);
    if (check.problems.length) throw new HttpError(422, check.problems[0], { problems: check.problems });

    const vendor = vendorOf(device);
    if (!speaksTo(vendor, tenant)) {
      throw new HttpError(
        422,
        `Automatic registration is not available for ${makerName(vendor) || 'this make'}. Register the MAC in the ` +
          "vendor's console by hand, pointing it at this account's provisioning URL.",
      );
    }
    const { driver } = driverForDevice(tenant, vendor);
    if (!driver) {
      throw new HttpError(
        422,
        `No ${makerName(vendor)} redirection account is set up. Add its API key under Phone provisioning first.`,
      );
    }

    const missing = makerNeeds(device, tenant, vendor);
    if (missing) throw new HttpError(422, missing);

    const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
    if (!base) throw new HttpError(422, "This portal's public address is not configured (PUBLIC_BASE_URL), so there is no address to send the phone to.");
    const url = `${base}/prov/${tenant.provisioning_token}/`;
    // The account's credential, not this handset's -- both Yealink clouds keep
    // it on the RPS server entry, which is one per URL. See
    // ensureTenantCredentials. The handset still gets its own as well.
    const creds = ensureTenantCredentials(tenant);
    const deviceCreds = credentialsForPhone(device, vendor);
    const model = db.prepare('SELECT model FROM phone_models WHERE id=?').get(device.phone_model_id)?.model;

    try {
      const sent = await registerWithAccountCredentials(driver, tenant.id, creds, {
        mac: device.mac_address,
        url,
        model,
        serial: device.serial_number || '',
        // Pressing Register on a phone that is already registered is a
        // deliberate "make the vendor's record match this one" -- which is
        // most of why somebody presses it. See YmcsRedirect.register.
        replace: device.redirect_status === 'registered',
        ...makerDetails(device, tenant, vendor),
      });
      // Also what ends a removal: the row leaves `removed` here, on a person's
      // say-so, and the automatic paths pick it up from then on as usual.
      db.prepare(`UPDATE devices SET redirect_status='registered', redirect_error='', redirect_at=datetime('now') WHERE id=?`)
        .run(device.id);
      audit(req, {
        action: 'provisioning.redirect_registered',
        entity: 'device',
        entityId: device.id,
        tenantId: device.tenant_id,
        detail: { vendor, mac: device.mac_address },
      });
      // What the vendor ended up holding, which is the account's own even if
      // that changed while this was being sent.
      res.json({ data: publicState(device.id), vendor, credential_user: sent.creds.user });
    } catch (err) {
      db.prepare(`UPDATE devices SET redirect_status='failed', redirect_error=? WHERE id=?`)
        .run(String(err.message).slice(0, 500), device.id);
      // Nothing at the vendor holds what this call just invented, and an
      // account credential left behind would change how every handset on the
      // account is served -- for a Register that failed. See
      // ensureDeviceCredentials. Unless another registration has sent the
      // account's in the meantime: see releaseTenantCredentials.
      releaseTenantCredentials(creds, tenant.id);
      unmintCredentials(deviceCreds, 'devices', device.id);
      audit(req, {
        action: 'provisioning.redirect_failed',
        entity: 'device',
        entityId: device.id,
        tenantId: device.tenant_id,
        detail: { vendor, error: err.message },
      });
      throw new HttpError(
        err.status || 502,
        `${makerName(vendor)} would not register ${device.label}: ${redirectFailure(err.message, { serial: device.serial_number })}`,
      );
    }
  })),
);

/**
 * Removes the MAC from the vendor, so it stops being pointed here -- and
 * leaves it removed.
 *
 * The second half is the part that was missing. This used to put the row back
 * to '', the state of a phone nobody has registered yet, and the sweep exists
 * to register exactly those: so the removal lasted until its next pass, a
 * quarter of an hour at most, with nothing anywhere saying it had been undone.
 *
 * The row now says `removed`, which nothing automatic acts on -- not the
 * sweep, not the sync an edit triggers. It stays that way until a person asks
 * for registration again: Register on this phone, or the bulk register.
 *
 * Only once the vendor has agreed, though. A vendor that refuses, or cannot be
 * asked, leaves the row as it was with the reason on it and answers 502: the
 * handset is still being sent here, and a row saying `removed` would be the
 * portal claiming otherwise.
 */
router.delete(
  '/devices/:id/redirect',
  wrap((req, res) => inTurnForDevice(req, async (device) => {
    const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(device.tenant_id);
    const vendor = vendorOf(device);
    const { driver } = driverForDevice(tenant, vendor);
    if (driver && device.mac_address) {
      // The vendor's failure used to be swallowed here: the row was cleared,
      // "removed" was written to the log and the caller was told it had
      // worked, while the vendor went on sending the handset to this
      // account. Whoever asked for a phone to stop being pointed here has
      // to be told when it still is.
      const why = await removeAtVendor(driver, device.mac_address, makerDetails(device, tenant, vendor));
      if (why) {
        db.prepare('UPDATE devices SET redirect_error = ? WHERE id = ?')
          .run(`Could not be removed at ${makerName(vendor)}: ${why}`.slice(0, 500), device.id);
        audit(req, {
          action: 'provisioning.redirect_remove_failed',
          entity: 'device',
          entityId: device.id,
          tenantId: device.tenant_id,
          detail: { vendor, error: why },
        });
        throw new HttpError(
          502,
          `${makerName(vendor)} was not told to stop sending ${device.label} here, so it still will: ${why}`,
        );
      }
    }
    // `removed`, not ''. See the comment above this route. With no driver the
    // vendor was never asked, and the row says so.
    const marked = markRedirectRemoved(device.id, {
      vendorAsked: Boolean(driver && device.mac_address),
      mac: device.mac_address,
      vendor,
    });
    if (!marked) {
      // The phone was edited while the vendor was being asked. What was asked
      // about is no longer what the row describes, so nothing is recorded.
      throw new HttpError(
        409,
        `${device.label} was changed while ${makerName(vendor) || 'the vendor'} was being asked, so nothing was `
          + 'marked. Check the phone and deregister it again.',
      );
    }
    audit(req, {
      action: 'provisioning.redirect_removed',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: { vendor },
    });
    res.json({ data: publicState(device.id) });
  })),
);

/**
 * Registers every phone on the account that can be, in one go.
 *
 * The reason an account has more than a handful of phones is the reason this
 * exists -- and it reports per phone rather than a single count, so the three
 * that failed are named with why, not lost behind "17 of 20 registered".
 *
 * "Every phone" includes one whose redirect was removed on purpose. This is a
 * person asking for registration, which is what ends a removal; it is the
 * automatic paths that leave such a phone alone.
 */
router.post(
  '/redirect/bulk',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    if (!tenant.provisioning_token) throw new HttpError(422, 'Turn the provisioning URL on for this account first.');
    const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
    if (!base) throw new HttpError(422, "This portal's public address is not configured (PUBLIC_BASE_URL).");
    const url = `${base}/prov/${tenant.provisioning_token}/`;

    const rows = db
      .prepare(`SELECT * FROM devices WHERE tenant_id = ? AND status IN ('active', 'emergency_only') AND mac_address != '' AND kind != 'test_phone'`)
      .all(tenant.id);

    // One credential for the whole account, taken once outside the loop --
    // which is the point of it. Per handset, the last phone registered would
    // set the shared server entry's password and the rest would be refused.
    const minted = ensureTenantCredentials(tenant);
    // What is sent, which follows the account if its credential is replaced
    // part-way through. See registerWithAccountCredentials.
    let creds = minted;

    const registered = [];
    const failed = [];
    const leftAlone = [];
    const registerOne = async (device) => {
      const vendor = vendorOf(device);
      const covered = speaksTo(vendor, tenant);
      const { driver } = covered ? driverForDevice(tenant, vendor) : { driver: null };
      // A Poly or a Grandstream that already works here is not one of the
      // phones "register them all" is about: its own button does it, one phone
      // at a time. See leftForAPerson.
      if (covered && PLATFORM_VENDORS.has(vendor) && device.provisioned_at && device.redirect_status !== 'registered') {
        leftAlone.push({ device_id: device.id, label: device.label });
        return;
      }
      const check = renderForDevice(device.id);
      if (!driver || check.problems.length) {
        // Only counts as a failure worth naming when this is a phone somebody
        // meant to register -- a make with no driver and no template is just
        // not part of this.
        if (covered) {
          failed.push({ device_id: device.id, label: device.label, error: check.problems[0] || `no ${vendor} account` });
        }
        return;
      }
      const missing = makerNeeds(device, tenant, vendor);
      if (missing) {
        // On its row as well, where the answer sends people to look.
        db.prepare('UPDATE devices SET redirect_error = ? WHERE id = ?').run(missing, device.id);
        failed.push({ device_id: device.id, label: device.label, error: missing });
        return;
      }
      const deviceCreds = credentialsForPhone(device, vendor);
      const model = db.prepare('SELECT model FROM phone_models WHERE id=?').get(device.phone_model_id)?.model;
      try {
        const sent = await registerWithAccountCredentials(driver, tenant.id, creds, {
          mac: device.mac_address,
          url,
          model,
          serial: device.serial_number || '',
          replace: device.redirect_status === 'registered',
          ...makerDetails(device, tenant, vendor),
        });
        creds = sent.creds;
        db.prepare(`UPDATE devices SET redirect_status='registered', redirect_error='', redirect_at=datetime('now') WHERE id=?`)
          .run(device.id);
        registered.push({ device_id: device.id, label: device.label });
      } catch (err) {
        db.prepare(`UPDATE devices SET redirect_status='failed', redirect_error=? WHERE id=?`)
          .run(String(err.message).slice(0, 500), device.id);
        unmintCredentials(deviceCreds, 'devices', device.id);
        failed.push({
          device_id: device.id,
          label: device.label,
          error: redirectFailure(err.message, { serial: device.serial_number }),
        });
      }
    };
    for (const row of rows) {
      // Each phone in its own turn, like a single Register -- see
      // inTurnForDevice -- and read again when the turn comes. One that was
      // deleted, switched off or given a different MAC while the phones before
      // it were being done is no longer one of the phones this was asked for.
      await withRedirectLock(row.mac_address, async () => {
        const device = db
          .prepare(`SELECT * FROM devices WHERE id = ? AND tenant_id = ? AND status IN ('active', 'emergency_only') AND mac_address = ?`)
          .get(row.id, tenant.id, row.mac_address);
        if (device) await registerOne(device);
      });
    }
    // The account's is hoisted out of the loop and so cannot be undone inside
    // it. If nothing registered at all, nothing here is holding it -- and
    // keeping it would leave a whole account behind a password the vendor was
    // never given, off the back of a bulk register that achieved nothing.
    // Kept all the same if some other registration has sent it meanwhile.
    if (!registered.length) releaseTenantCredentials(minted, tenant.id);
    audit(req, {
      action: 'provisioning.redirect_bulk',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { registered: registered.length, failed: failed.length },
    });
    res.json({ data: { registered, failed, ...(leftAlone.length ? { left_alone: leftAlone } : {}) } });
  }),
);

/**
 * Tells a phone that is registered right now to go and re-read its file --
 * and, on the route below it, to restart on the way.
 *
 * The closest thing to pushing a configuration at a handset that exists, and
 * it is worth being exact about what it does: the NOTIFY carries no settings.
 * It tells the phone something changed, and the phone then fetches from
 * wherever it was already told to look. So it does nothing for a handset that
 * has never been provisioned -- that one does not know where to look, and is
 * not registered to be told.
 *
 * The half both buttons share: a phone that can be told, and a file waiting
 * for it when it asks.
 *
 * `restart` is the only difference. Everything before it -- the registration,
 * the window, the audit trail -- is the same question in both cases, and it is
 * the *window* that makes sharing this worth doing rather than writing the
 * route twice: telling a handset to go and re-read and then refusing it the
 * file is worse than not telling it at all, and on a reboot it is worse again,
 * because the phone has dropped its calls to do it.
 */
async function tellPhoneToFetch(req, { restart }) {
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

  // No window is opened here any more, and none is needed.
  //
  // This used to open one -- thirty minutes for a restart, ten for a re-read
  // -- because telling a handset to go and read and then refusing it the file
  // is worse than not telling it at all, and on a restart it is worse again:
  // the phone dropped its calls to do it. Sizing that window was guesswork
  // about how long a T58W takes to get through POST, network, DHCP and an
  // Android boot, and a phone that came back late found the window shut and
  // returned holding exactly the configuration the restart was meant to
  // replace.
  //
  // An account with a provisioning URL now serves its phones whenever they
  // ask, so there is no clock to lose a race against.
  const vendor = db
    .prepare('SELECT vendor FROM phone_models WHERE id = ?')
    .get(device.phone_model_id)?.vendor;
  const event = restart ? rebootEvent(vendor) : 'check-sync';
  const result = await asterisk().notifyEndpoint(device.sip_username, event);
  audit(req, {
    action: restart ? 'provisioning.reboot_sent' : 'provisioning.push_sent',
    entity: 'device',
    entityId: device.id,
    tenantId: device.tenant_id,
    detail: {
      event,
      success: result.success,
      message: result.message,
      // The portal changing something on the switch is worth being able to
      // find later, and it happens without anybody asking for it.
      ...(result.note ? { loaded_module: 'res_pjsip_notify.so' } : {}),
    },
  });

  return {
    sent: result.success,
    simulated: Boolean(result.simulated),
    event,
    message: tellPhoneMessage({ label: device.label, vendor, restart, result }),
  };
}

router.post(
  '/devices/:id/push',
  wrap(async (req, res) => {
    res.json({ data: await tellPhoneToFetch(req, { restart: false }) });
  }),
);

/**
 * Restart the handset, so it comes back holding what was just saved.
 *
 * The button somebody wants after changing a line key: the edit is in the
 * portal, and the phone will not show it until it reads the file again. A
 * re-read is the gentler instruction and is right for most changes, but it
 * leaves a whole class of settings applied-but-not-visible -- key layouts
 * among them, on firmware that only redraws the keys at boot.
 *
 * Kept as its own route rather than a flag on the one above so that the audit
 * trail says which was done. "Somebody restarted this phone at 14:52" is the
 * answer to a support call; "somebody pushed configuration" is not, and the
 * two are not equally excusable when the phone was on a call at the time.
 */
router.post(
  '/devices/:id/reboot',
  wrap(async (req, res) => {
    res.json({ data: await tellPhoneToFetch(req, { restart: true }) });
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

    // Which vendors this account can auto-register with, so the screen offers
    // the button only where it would work. Keyed by vendor, since a mixed
    // fleet may have some makes covered and others not.
    const redirect = {};
    for (const vendor of REDIRECT_VENDORS) {
      redirect[vendor] = PLATFORM_VENDORS.has(vendor)
        ? speaksTo(vendor, tenant)
        : Boolean(redirectDriverOverride() || redirectAccountFor(tenant, vendor));
    }
    // A phone's make is its template's first word, and Poly's are of two kinds.
    redirect.poly = redirect.polycom;
    // The phones the portal leaves to a person, so a row does not say "queued"
    // about one nothing is going to register.
    const waiting = new Map(
      files.map((f) => {
        const vendor = vendorOf(f.device);
        return [f.device.id, speaksTo(vendor, tenant)
          ? leftForAPerson(f.device, vendor, redirectAccountFor(tenant, vendor)) || makerNeeds(f.device, tenant, vendor)
          : ''];
      }),
    );

    res.json({
      data: {
        ready: files.map((f) => ({
          device_id: f.device.id,
          label: f.device.label,
          mac: f.device.mac_address,
          filename: f.filename,
          model: `${f.model.vendor} ${f.model.model}`,
          vendor: String(f.model.vendor).trim().toLowerCase().split(/\s+/)[0],
          registered: Boolean(live.get(f.device.sip_username)?.registered),
          // Why nothing registers this one by itself, or ''.
          redirect_waits: waiting.get(f.device.id) ?? '',
          ...publicState(f.device.id),
        })),
        blocked: skipped,
        counts: { ready: files.length, blocked: skipped.length },
        server: serverInfo(tenant),
        // Which makes can be pointed here automatically, for the buttons.
        redirect,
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

/**
 * Undoes a provisioning credential that this request minted and then could not
 * use, because the vendor refused the registration it was minted for.
 *
 * Only what this call created -- `minted` says so. One that already existed is
 * the one the cloud is holding, and clearing it would break every phone that
 * is working.
 */
function unmintCredentials(creds, table, id) {
  if (!creds?.minted) return;
  db.prepare(`UPDATE ${table} SET provisioning_user = '', provisioning_password = '' WHERE id = ?`).run(id);
}

/** What the screens show about one handset's provisioning state. */
function publicState(id) {
  const d = db
    .prepare(
      `SELECT d.id, d.label, d.mac_address, d.provisioning_until, d.provisioned_at,
              d.provisioned_ip, d.provisioned_agent, d.provisioning_user,
              d.redirect_status, d.redirect_error, d.redirect_at,
              d.refused_at, d.refused_reason,
              t.provisioning_always, t.provisioning_token, t.provisioning_user AS account_user
         FROM devices d JOIN tenants t ON t.id = d.tenant_id
        WHERE d.id = ?`,
    )
    .get(id);
  // Asked of the same function the endpoint asks, rather than worked out
  // again here. This screen once described a handset from the device row
  // alone and so reported "open, no credentials needed" about a phone the
  // endpoint was answering 401 -- which left the one screen that could have
  // explained the failure quietly agreeing that nothing was wrong.
  const ways = provisioningWays(d, {
    provisioning_always: d.provisioning_always,
    // The account having a URL is now itself the answer to "may this phone
    // fetch", so it has to be selected and passed -- a partial tenant missing
    // it would put this screen back to describing a handset differently from
    // the endpoint that serves it, which is the bug this call exists to avoid.
    provisioning_token: d.provisioning_token,
    provisioning_user: d.account_user,
  });
  return {
    device_id: d.id,
    label: d.label,
    // A credentialed phone may fetch whenever it boots -- that is the shipped,
    // zero-touch case, and its password is the gate rather than a window.
    //
    // The account's credential is deliberately not part of this. It is a key
    // held by the vendor's cloud, not an open door: a handset that has not
    // been told it still needs a window, so counting it here would put the
    // Open button into the state it is supposed to describe and leave Close
    // doing nothing visible.
    open: ways.own || ways.window,
    always: Boolean(d.provisioning_token),
    open_until: d.provisioning_until,
    provisioned_at: d.provisioned_at,
    provisioned_ip: d.provisioned_ip,
    provisioned_agent: d.provisioned_agent,
    has_credentials: ways.own,
    // The account's credential, which the vendor's cloud holds. Reported
    // separately because it is not this handset's: it is a way in for a phone
    // that has been told it, and no reason to stop offering a window to one
    // that has not.
    has_account_credential: ways.account,
    // Whether the vendor's redirection service has been told where to send
    // this MAC. This is the half that makes a phone find its way here without
    // anybody touching it.
    //
    // '' never attempted, pending, registered, failed, blocked -- or removed,
    // which is somebody having taken it away on purpose. That one is not
    // waiting for anything: it stays until a person registers the phone again,
    // and a screen should not draw it as queued.
    redirect_status: d.redirect_status || '',
    redirect_error: d.redirect_error || '',
    redirect_at: d.redirect_at,
    // The phone asked and was turned away. Usually not a fault -- the window
    // shuts on the first fetch -- but it is the difference between a handset
    // that cannot reach the portal and one the portal is refusing, which look
    // identical from a desk.
    refused_at: d.refused_at,
    refused_reason: d.refused_reason || '',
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
/**
 * What this release ships for a model, if it ships one at all.
 *
 * Matched on vendor and model name, whoever owns the row. This used to
 * require a platform-owned row, which made a reseller's copy of a starter
 * -- the only kind a reseller can edit -- "custom": no Restore button, a
 * refusal from the route below, and an upgrade that never looked. A copy
 * made before a placeholder existed was frozen for good. Ownership decides
 * who may act on a row; it does not change what the text descends from.
 */
function shippedTemplate(m) {
  return starterFor(m);
}

/**
 * Where a starter template stands against the one this release ships. One
 * judgement shared with the upgrade at start-up and the phone doctor -- see
 * lib/template-standing.js, which also says, for an edited row, which
 * shipped version it is closest to and what differs.
 */
function templateStanding(m) {
  const { drift, ...rest } = templateStanding_(m);
  return { ...rest, ...(drift ? { drift: { ...drift, summary: describeDrift(drift) } } : {}) };
}

/**
 * Puts a starter back to the template this release ships.
 *
 * The only way out of `edited`. refreshStarterPhoneModels() will not touch a
 * row it does not recognise -- an upgrade that overwrote somebody's edits
 * would be an upgrade that undoes decisions -- so without this, a template
 * edited once is frozen for good, and every parameter added since is simply
 * absent from the files it renders. That is not hypothetical: it is how a
 * fleet came to be provisioned with no codec block and no admin password,
 * with the portal reporting the phones as healthy.
 *
 * Deliberately a separate route rather than a flag on PATCH. It discards work
 * somebody did on purpose, and it should read that way at the call site.
 */
router.post(
  '/models/:id/restore',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const model = mineOrFail(req);
    const starter = shippedTemplate(model);
    if (!starter) {
      throw new HttpError(
        422,
        'This template is not one the platform ships, so there is nothing to restore it to.',
      );
    }
    if (templateStanding(model).standing === 'current') {
      throw new HttpError(422, 'This is already the template this release ships.');
    }

    db.prepare('UPDATE phone_models SET template = ?, notes = ? WHERE id = ?')
      .run(starter.template, starter.notes, model.id);

    // The old text goes in the audit log, because this is the one action here
    // that throws work away and "restore the previous one" has to be possible
    // from somewhere.
    audit(req, {
      action: 'phone_model.template_restored',
      entity: 'phone_model',
      entityId: model.id,
      detail: { vendor: model.vendor, model: model.model, replaced: model.template },
    });

    // Phones do not re-read because a template changed, so say what is
    // outstanding rather than leaving somebody to wonder.
    const affected = db
      .prepare(
        `SELECT count(*) AS n FROM devices
          WHERE phone_model_id = ? AND status IN ('active', 'emergency_only') AND provisioned_at IS NOT NULL AND kind != 'test_phone'`,
      )
      .get(model.id).n;

    res.json({ data: loadModel(model.id), provisioned_devices: affected });
  }),
);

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
    codecs: DEFAULT_DEVICE_CODECS,
    tenant_name: 'Sample Company',
    timezone: 'America/New_York',
    time_yealink: timeYealink('America/New_York'),
    time_fanvil: timeFanvil('America/New_York', 'pool.ntp.org'),
    time_fanvil_legacy: timeFanvilLegacy('America/New_York', 'pool.ntp.org'),
    time_polycom: timePolycom('America/New_York'),
    time_grandstream: timeGrandstream('America/New_York'),
    voicemail_number: '*97',
    ntp_server: 'pool.ntp.org',
    admin_password: '',
  };
}
