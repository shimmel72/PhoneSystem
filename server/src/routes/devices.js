import { Router } from 'express';
import { decrypt, encrypt } from '../lib/secrets.js';
import { z } from 'zod';
import { db } from '../db/index.js';
import { randomText, webSecret } from '../lib/slug.js';
import { CODECS, validateCodecs } from '../lib/codecs.js';
import { defaultTransport, sipPort, registrarHost, deviceCodecs, transportProtocol, switchHasTransport, ALT_UDP } from '../lib/sip.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireCustomerAdmin } from './extensions.js';
import { sipSecret } from '../lib/slug.js';
import { normalizeMac } from '../lib/mac.js';
import { impliedExtensionFor } from '../lib/device-lines.js';
import { selfProvisions } from '../services/provisioning.js';
import {
  BUTTON_COUNT, RESERVED_POSITIONS, buttonsFor, fullKeyPlan, isKeyKind, keysFor, kindSpec,
  keyKindCatalogue, targetsFor, TARGETS, nightProfile, savedPositions, grandstreamKeyFacts,
} from '../lib/phone-keys.js';
import { assertEndpointUser, assertHoldsLine } from '../lib/endpoint-users.js';
import { assertTenantServed } from '../lib/service.js';
import {
  REDIRECT_REMOVED, forgetDeviceRedirect, modelNeedsSerial, syncDeviceRedirect, vendorOfDevice,
} from '../services/device-redirect.js';
import { withRedirectLock } from '../lib/redirect-lock.js';
import { asterisk } from '../services/asterisk.js';
import { rebootEvent } from '../lib/reboot-event.js';
import { isTestPhone } from '../lib/ring-set.js';
import { leaveEmergencyCallAlone, removeTestPhone } from '../services/test-phones.js';
import { noteLeftAtCarrier, releaseLeftovers } from '../services/e911-leftovers.js';
import { newPhoneWarning } from '../services/e911-missing.js';
import { EMERGENCY_KINDS, EMERGENCY_ONLY } from '../lib/emergency-only.js';
import { linesChanged, whyOff, whyOffSentence } from '../lib/leaver.js';
import { dropSetupCodes, makeSetupCode, setupCodeState } from '../lib/setup-code.js';
import { isDispatchable, locationFor } from '../services/e911.js';

export const router = Router();

/**
 * Devices: the things that register.
 *
 * A device belongs to a person and rings as an extension. One user may have
 * several -- a desk phone, a softphone on their laptop, an app on their
 * phone -- and they all ring together on that user's line.
 *
 * The SIP credential lives here rather than on the extension, which is what
 * makes revoking a lost laptop a one-device job instead of re-provisioning
 * every handset on the same number.
 */

/**
 * What may be picked, and why somebody would pick it.
 *
 * Served rather than written into the web app, so the list the portal offers
 * and the list the switch and the provisioning templates understand cannot
 * drift apart -- a codec offered in a dropdown and unknown to lib/codecs.js
 * would be dropped from allow= on save, silently, and the picker would go on
 * showing it as chosen.
 *
 * Above /:id, or Express reads "codecs" as a device id.
 */
router.get(
  '/codecs',
  wrap(async (_req, res) => {
    res.json({
      data: CODECS.map(({ name, label, hint, wideband }) => ({ name, label, hint, wideband })),
      default: deviceCodecs(),
      // What a new device is issued when the form does not say: TLS once the
      // switch has a TLS transport, UDP until then. The add-device form
      // starts on this, so a phone added from the portal is encrypted by
      // default exactly when one added any other way is.
      default_transport: defaultTransport(),
    });
  }),
);

router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const rows = db
      .prepare(
        `SELECT d.id, d.tenant_id, d.user_id, d.extension_id, d.label, d.kind, d.vendor,
                d.model, d.mac_address, d.site_id, d.serial_number, d.transport, d.codecs, d.max_contacts,
                d.status, d.disabled_by,
                d.last_seen_at, d.created_at, d.sip_username, d.phone_model_id,
                d.install_id, d.app_seen_at, d.virtual_phone, d.virtual_until,
                u.name AS user_name, u.email AS user_email,
                e.number AS extension_number, e.display_name AS extension_name,
                pm.vendor || ' ' || pm.model AS phone_model_name,
                -- Whether this install can be woken for a call. An app that
                -- has signed in and never registered a push token rings only
                -- while somebody is looking at it, and that is invisible from
                -- everything else on this row.
                p.platform AS push_platform, p.status AS push_status,
                p.last_error AS push_error
           FROM devices d
           LEFT JOIN users u      ON u.id = d.user_id
           LEFT JOIN extensions e ON e.id = d.extension_id
           LEFT JOIN phone_models pm ON pm.id = d.phone_model_id
           LEFT JOIN push_tokens p   ON p.device_id = d.id
          WHERE d.tenant_id = ?
          ORDER BY u.name, d.label`,
      )
      .all(tenant.id);

    // A plain user sees the whole list -- knowing a colleague has a desk
    // phone is harmless -- but only their own devices are theirs to act on.
    res.json({
      data: rows.map((d) => ({ ...d, is_mine: d.user_id === req.user.id })),
    });
  }),
);

/**
 * SIP credentials, fetched one device at a time rather than in the list, so
 * reading a password is a deliberate act that shows up in the audit log.
 *
 * The password itself is withheld from anything that configures itself -- a
 * handset with a provisioning template, and an app install. Those get their
 * credential from a config file or from signing in, so nobody has ever needed
 * to read one here; it was a SIP password on a screen, in a support call, and
 * in whatever the person copying it pasted it into, in exchange for nothing.
 *
 * Everything else on this screen stays. It is also the page somebody opens to
 * find out what the endpoint is called and where it registers, and that
 * question is just as good for a phone that provisions itself.
 */
router.get(
  '/:id/credentials',
  wrap(async (req, res) => {
    const device = loadDevice(req);
    assertOwnsDevice(req, device);
    const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(device.tenant_id);
    const ext = device.extension_id
      ? db.prepare('SELECT number FROM extensions WHERE id=?').get(device.extension_id)
      : null;
    const auto = selfProvisions(device);

    audit(req, {
      action: 'device.credentials_viewed',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: { password_shown: !auto.yes },
    });

    // Normalised, because a phone parses this into a URI and fails at the URI
    // rather than at the field -- "Unable to create proxy address", which
    // names nothing. See parseRegistrarHost.
    const registrar = registrarHost();
    const server = registrar.host || tenant.sip_domain || '';

    res.json({
      data: {
        sip_username: device.sip_username,
        // Withheld, not blanked and not sent-then-hidden. A field a client is
        // trusted to conceal is a field that is still on the wire, in the
        // browser's memory, and in anything that logs a response body.
        ...(auto.yes
          ? { password_withheld: true, password_reason: auto.how }
          : { sip_password: decrypt(device.sip_password) }),
        // Two different things that were being printed as one.
        //
        // `domain` is the account's SIP identity, invented from its slug when
        // the account was created. `server` is the machine a handset actually
        // connects to, and nothing ever creates DNS for the invented name --
        // so printing it as the address to type in produced instructions that
        // could not work, with correct credentials, and no trace of the
        // attempt in the switch's log because it never arrived.
        //
        // SIP_REGISTRAR_HOST is the honest answer when set. Falling back to
        // the account domain keeps the old behaviour for anyone who does have
        // wildcard DNS, which is the only case where it was ever right.
        domain: tenant.sip_domain,
        server,
        // What is wrong with it, when something is -- said on the screen the
        // operator is copying from rather than left in a log they have no
        // reason to read. A blank field they paste into a handset is the
        // worst of the options here.
        // Silence here means "this address is the one to use". Anything else
        // has to say so, and the fallback is the case that most needs it: an
        // invented per-account name that nothing creates DNS for looks
        // exactly as authoritative on this screen as a configured host, and
        // a handset given it reports only that it cannot build a proxy
        // address -- which names neither the name nor where it came from.
        server_problem:
          registrar.problem ??
          (registrar.host
            ? null
            : server
              ? `SIP_REGISTRAR_HOST is not set, so this is ${tenant.name}'s own SIP domain -- a name ` +
                'the portal invented and nothing creates DNS for. Unless you have a wildcard record ' +
                'for it, a handset given this cannot reach the switch. Set SIP_REGISTRAR_HOST in ' +
                'server/.env to a hostname that resolves here.'
              : 'No registrar address is configured. Set SIP_REGISTRAR_HOST in server/.env to the ' +
                'hostname handsets should register to.'),
        extension: ext?.number ?? '',
        transport: transportProtocol(device.transport),
        port: sipPort(device.transport),
        // The handset's own web-interface password, and shown even when the
        // SIP password is withheld.
        //
        // Those are opposite cases. A SIP password is withheld from a phone
        // that provisions itself precisely because nobody should need to read
        // it -- the file carries it. This one is the opposite: the file *sets*
        // it, so this screen is the only place anybody can find out what it
        // now is. Withholding it would leave an estate of handsets nobody can
        // log into.
        //
        // Read rather than decrypted outright: a row written under a
        // different SECRET_KEY answers null instead of taking the whole
        // screen down, which would hide the SIP details this dialog is
        // actually for behind a fault in one field.
        web_password: readable(device.web_password),
      },
    });
  }),
);

/**
 * Setting up a softphone by scanning a picture (lib/setup-code.js).
 *
 * The same people as the password beside it, because it leads to that
 * password. The GET says what became of the last code, so the page can tell
 * somebody their phone has it; the code itself is only ever in the answer to
 * the POST that made it.
 *
 * `address_seen` is the 911 step. A softphone goes where the phone it is on
 * goes, and the person holding it is told so before they have it and not
 * after. It never refuses for a missing address, as nothing here does: the
 * phone would only be set up by hand instead, without the warning.
 */
router.get(
  '/:id/setup-code',
  wrap(async (req, res) => {
    const device = loadDevice(req);
    assertOwnsDevice(req, device);
    res.json({ data: setupCodeState(device) });
  }),
);

router.post(
  '/:id/setup-code',
  wrap(async (req, res) => {
    const device = loadDevice(req);
    assertOwnsDevice(req, device);
    const body = parse(z.object({ address_seen: z.boolean().optional() }), req.body);
    if (!body.address_seen) {
      throw new HttpError(422, 'Read about the 911 address of this softphone first, then make the code.');
    }
    const made = makeSetupCode(device, req.user.email);
    audit(req, {
      action: 'device.setup_code_made',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: { label: device.label, expires_at: made.expires_at, address_registered: isDispatchable(locationFor(device.id)) },
    });
    res.set('cache-control', 'no-store').status(201).json({ data: made });
  }),
);

/** Ends the code that is out, for a picture that was shown to the wrong person. */
router.delete(
  '/:id/setup-code',
  wrap(async (req, res) => {
    const device = loadDevice(req);
    assertOwnsDevice(req, device);
    if (dropSetupCodes(device.id)) {
      audit(req, {
        action: 'device.setup_code_ended',
        entity: 'device',
        entityId: device.id,
        tenantId: device.tenant_id,
        detail: { label: device.label },
      });
    }
    res.json({ data: setupCodeState(device) });
  }),
);

/**
 * A stored secret, or empty when this key cannot read it.
 *
 * decrypt() throws on a row the current key cannot authenticate, which is
 * right where a blank would be dangerous -- a config file with an empty SIP
 * password is a phone that registers as nobody. Here it is not: the web
 * password is one field on a dialog whose other fields still need to be
 * shown, and a throw would take the SIP username and registrar down with it
 * for a phone whose credentials are perfectly readable.
 */
function readable(stored) {
  if (!stored) return '';
  try {
    return decrypt(stored);
  } catch (err) {
    console.error('[devices] could not read a stored secret:', err.message);
    return '';
  }
}


/**
 * A transport the switch is known not to have is refused here, while somebody
 * is looking at the form. An endpoint naming a missing transport fails to
 * load, and its phone cannot register -- with nothing on the handset to say
 * why. Only the alternate UDP port is checked: it is the one transport a
 * working install may simply not have added yet. Unknown (the portal cannot
 * read the switch's files) is allowed, as everywhere else.
 */
function assertTransportAvailable(transport) {
  if (transport === ALT_UDP && switchHasTransport(ALT_UDP) === false) {
    throw new HttpError(
      400,
      `The switch has no alternate UDP port set up yet, so a phone given it could not register. ` +
        `Add the [${ALT_UDP}] block from deploy/asterisk/pjsip-transports.conf to ` +
        `/etc/asterisk/pjsip.d/00-transports.conf, restart Asterisk, and open UDP port ` +
        `${sipPort(ALT_UDP)} in the firewall.`,
      { field: 'transport' },
    );
  }
  return transport;
}

const deviceSchema = z.object({
  label: z.string().min(2, 'Give the device a name'),
  // 'webrtc' is read back from the edit form of a browser phone; it is never
  // made here (see the POST below and lib/softphone.js).
  kind: z.enum(['desk_phone', 'softphone', 'mobile', 'ata', 'conference', 'webrtc']).optional(),
  user_id: optionalId(),
  // No extension_id. A device rings as whatever line the person holding it
  // has, and asking for it separately made it possible -- easy, in fact -- to
  // hand somebody a handset assigned to them that rang somebody else's line,
  // or nobody's. Two fields that must agree, with nothing enforcing it, is a
  // field too many; it is derived below instead.
  vendor: z.string().optional(),
  model: z.string().optional(),
  // Which provisioning template builds this handset's config file. Free text
  // vendor/model above describes the hardware; this is what can be rendered.
  phone_model_id: optionalId(),
  mac_address: z.string().optional(),
  // The number on the sticker underneath -- Yealink's console calls it the
  // Machine ID. Required for a model the portal registers with a vendor cloud;
  // see assertSerialFor.
  serial_number: z.string().optional(),
  transport: z.enum(['transport-udp', 'transport-tcp', 'transport-tls', 'transport-wss', 'transport-udp-alt']).optional(),
  /**
   * Which codecs, in preference order.
   *
   * Checked rather than stored as typed. The value becomes an `allow=` line on
   * a PJSIP endpoint, and Asterisk drops a name it does not recognise with a
   * line in a log nobody reads -- a device whose list was all typos ends up
   * with no codecs at all, answering every INVITE with 488 while every screen
   * in the portal reports it configured. See lib/codecs.js.
   */
  codecs: z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined) return undefined;
      const checked = validateCodecs(value);
      if (!checked.ok) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: checked.message });
        return z.NEVER;
      }
      return checked.codecs;
    }),
  max_contacts: z.coerce.number().min(1).max(10).optional(),
  status: z.enum(['active', 'disabled', EMERGENCY_ONLY]).optional(),
});

/** An app goes with the person, and a speaker has nothing to dial with. */
function assertCanStay(kind) {
  if (EMERGENCY_KINDS.includes(kind)) return;
  throw new HttpError(422, 'Only a desk phone, a conference phone or an adapter can be kept for emergency calls. Switch this one off instead.');
}

router.post(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    assertTenantServed(tenant, 'add a device');
    requireCustomerAdmin(req);
    const body = parse(deviceSchema, req.body);
    if (body.kind === 'webrtc') {
      throw new HttpError(
        422,
        'A browser phone is set up by the person who uses it, from Phone in the portal, once the browser phone is switched on for them under Settings → Calls.',
      );
    }

    // In this order on purpose. The tenant check answers with the same 422
    // whether the user exists elsewhere or not at all, so an account cannot
    // probe another's ids; only once the user is known to be *here* does the
    // service question -- and its helpful "add them under Endpoint users"
    // hint -- get asked. A handset belongs to somebody with phone service,
    // the same rule a line already follows: without it the phone registers,
    // shows assigned on every screen, and rings nothing.
    if (body.user_id) {
      assertUserInTenant(body.user_id, tenant.id);
      assertEndpointUser(body.user_id, tenant.id);
      // And that they hold a line for it to ring. The comment above has said
      // this was the rule since the check was written; it was not enforced,
      // so a handset for somebody with no service was created, registered,
      // and rang nothing.
      assertHoldsLine(body.user_id, tenant.id, { doing: 'add their phone' });
    }

    // Before the insert, so a phone that cannot be registered without a serial
    // is refused while somebody still has the box in front of them -- rather
    // than created, shipped, and found unregistrable at a customer site.
    const serial = assertSerialFor(body.phone_model_id, body.serial_number);
    if (body.status === EMERGENCY_ONLY) assertCanStay(body.kind ?? 'desk_phone');

    const info = db
      .prepare(
        `INSERT INTO devices (tenant_id, user_id, extension_id, label, kind, vendor, model,
                              phone_model_id, mac_address, serial_number, sip_username, sip_password,
                              web_password, transport, codecs, max_contacts, status, disabled_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        tenant.id,
        body.user_id ?? null,
        impliedExtensionFor(body.user_id, tenant.id),
        body.label,
        body.kind ?? 'desk_phone',
        body.vendor ?? '',
        body.model ?? '',
        assertModelUsable(body.phone_model_id, tenant.id),
        normalizeMac(body.mac_address),
        serial,
        nextSipUsername(tenant.slug),
        // Encrypted on the way in, not on the next restart. migrate() sweeps
        // plaintext credentials into ciphertext, which meant a device created
        // through this route sat in the database in clear until the service
        // was next restarted -- days, on a box nobody reboots. The sweep is a
        // net for old rows, not the place a new one gets protected.
        encrypt(sipSecret()),
        // The handset's own web-interface password, generated here for the
        // same reason as the one above: at creation, once, rather than at
        // render time. A phone's config file should be the same file today as
        // it was yesterday unless somebody changed something.
        encrypt(webSecret()),
        assertTransportAvailable(body.transport ?? defaultTransport()),
        body.codecs ?? deviceCodecs(),
        body.max_contacts ?? 1,
        body.status ?? 'active',
        // Added switched off by whoever added it, which is an administrator:
        // a plain user cannot get this far.
        (body.status ?? 'active') === 'active' ? '' : 'admin',
      );

    audit(req, {
      action: 'device.created',
      entity: 'device',
      entityId: info.lastInsertRowid,
      tenantId: tenant.id,
      detail: { label: body.label, kind: body.kind ?? 'desk_phone' },
    });

    // Told to the vendor's cloud now, not when somebody remembers to press a
    // button on another screen. Never fails the creation: the device row is
    // this portal's own record, and a supplier being down must not stop it
    // being written. Whatever happened is on the row and in the response.
    const redirect = await syncDeviceRedirect(info.lastInsertRowid, { reason: 'created' });
    // Said and never refused: the phone is in service either way.
    const e911 = newPhoneWarning(info.lastInsertRowid);
    res.status(201).json({ data: publicDevice(info.lastInsertRowid), redirect, ...(e911 ? { e911 } : {}) });
  }),
);

router.patch(
  '/:id',
  wrap(async (req, res) => {
    const device = loadDevice(req);
    assertOwnsDevice(req, device);
    // Made for one model, one template and one line, and gone in a few hours.
    // Given a real MAC address or a person here, it would be half a phone that
    // disappears by itself.
    if (isTestPhone(device)) {
      throw new HttpError(422, 'A test phone cannot be changed. Remove it, and make another the way you want it under Phone provisioning, Test phones.');
    }
    const body = parse(deviceSchema.partial(), req.body);

    // A browser phone belongs to the person who set it up and is made by the
    // softphone, not by hand (lib/softphone.js). It can be renamed and
    // switched off or on here, and nothing else: handed to somebody else it
    // would give them a credential minted for another person, and moved off
    // the WebSocket transport it could not register from a browser at all.
    // Switching one back on while the softphone is off for its holder would
    // undo the administrator's decision on Settings, so that is refused too.
    if (device.kind === 'webrtc') {
      // The edit form echoes the whole record back, so only a value that
      // actually changes counts.
      const extra = Object.keys(body).filter(
        (k) => body[k] !== undefined && !['label', 'status'].includes(k) && (body[k] ?? null) !== (device[k] ?? null),
      );
      if (extra.length) {
        throw new HttpError(422, 'A browser phone can only be renamed or switched off and on here. It belongs to the person who set it up.');
      }
      if (body.status === 'active' && device.status !== 'active') {
        const holder = device.user_id
          ? db.prepare('SELECT id, tenant_id, softphone_enabled FROM users WHERE id = ?').get(device.user_id)
          : null;
        const account = db.prepare('SELECT softphone_enabled FROM tenants WHERE id = ?').get(device.tenant_id);
        if (!holder || !holder.softphone_enabled || !account?.softphone_enabled) {
          throw new HttpError(
            409,
            'The browser phone is switched off for this person or this account. Switch it on under Settings → Calls first.',
          );
        }
      }
    }

    // Reassigning a device to a different person is administrative. As with
    // extensions, only a *changed* value counts: the edit form echoes the
    // whole record back.
    const moving = body.user_id !== undefined && (body.user_id ?? null) !== (device.user_id ?? null);
    if (moving) {
      requireCustomerAdmin(req);
      if (body.user_id) {
        assertUserInTenant(body.user_id, device.tenant_id);
        // Same rule as creation: a handset goes to somebody with service.
        assertEndpointUser(body.user_id, device.tenant_id);
        assertHoldsLine(body.user_id, device.tenant_id, { doing: 'move the phone to them' });
      }
    }

    // A plain user may rename their own handset and little else.
    const allowed =
      req.user.role === 'customer_user'
        ? ['label']
        : ['label', 'kind', 'vendor', 'model', 'phone_model_id', 'mac_address', 'serial_number',
           'transport', 'codecs', 'max_contacts', 'status', 'user_id'];

    const sets = [];
    const params = [];
    for (const key of allowed) {
      if (body[key] === undefined) continue;
      sets.push(`${key} = ?`);
      params.push(
        key === 'mac_address'
          ? normalizeMac(body[key])
          : key === 'phone_model_id'
            ? assertModelUsable(body[key], device.tenant_id)
            : key === 'transport'
              ? assertTransportAvailable(body[key])
            // Trimmed on the way in, as on create. A serial pasted off a label
            // carries whitespace and the vendor compares it as a string, so an
            // untrimmed one is a device that looks right here and does not
            // match the record at the far end.
            : key === 'serial_number'
              ? String(body[key] ?? '').trim()
              : body[key],
      );
    }
    // The last fetch was by the MAC the row had until now. Kept, so that a
    // replacement is not taken for a phone that already has its settings: see
    // heldFromSweep. In a SET, the names on the right are the old values.
    if (allowed.includes('mac_address') && body.mac_address !== undefined) {
      sets.push(`provisioned_mac = CASE WHEN provisioned_at IS NOT NULL AND provisioned_mac = ''
                                        THEN coalesce(mac_address, '') ELSE provisioned_mac END`);
    }
    // Who switched it off, recorded only when this edit is what did it. The
    // edit form echoes the whole record back, so renaming an app install its
    // holder signed out of arrives carrying status 'disabled' -- and reading
    // that as an administrator's decision would lock the person out of a
    // phone nobody meant to switch off. See deviceForInstall() in
    // lib/mobile.js, which refuses to sign in on one an administrator did
    // switch off. Switching it on clears it, whoever switched it off.
    if (allowed.includes('status') && body.status !== undefined) {
      if (body.status === 'active') sets.push("disabled_by = ''");
      else if (device.status !== body.status) sets.push("disabled_by = 'admin'");
    }
    // Handing a phone to somebody else moves which line it rings, in the same
    // write. Left to a later step it would be a window -- however short -- in
    // which the handset is Dana's and still rings the person before her.
    if (moving) {
      sets.push('extension_id = ?');
      params.push(impliedExtensionFor(body.user_id, device.tenant_id));
    }
    if (!sets.length) throw new HttpError(400, 'Nothing to change');

    // What the phone will be once this is saved.
    const becomes = {
      status: allowed.includes('status') ? body.status ?? device.status : device.status,
      kind: allowed.includes('kind') ? body.kind ?? device.kind : device.kind,
      user_id: moving ? body.user_id ?? null : device.user_id,
      extension_id: moving ? impliedExtensionFor(body.user_id, device.tenant_id) : device.extension_id,
    };
    if (becomes.status === EMERGENCY_ONLY) assertCanStay(becomes.kind);
    // Its line is off, or its person is: switched on by itself it would call
    // out from a line that is out of service, which is what switching the line
    // off was meant to end. Only when this edit is what switches it on.
    if (becomes.status === 'active' && device.status !== 'active') {
      const why = whyOff(becomes);
      if (why) throw new HttpError(409, whyOffSentence(why));
    }

    // Checked against what the row will *become*, not what was sent. Setting a
    // template that needs a serial on a phone that has none has to be refused
    // even though the serial is not in this request -- and clearing the serial
    // on a phone that needs one is the same mistake from the other direction.
    // An edit that touches neither field passes untouched, so a rename never
    // trips over a serial that was missing before any of this existed.
    if (body.phone_model_id !== undefined || body.serial_number !== undefined) {
      assertSerialFor(
        body.phone_model_id !== undefined ? body.phone_model_id : device.phone_model_id,
        body.serial_number !== undefined ? body.serial_number : device.serial_number,
      );
    }

    params.push(device.id);

    // What the phone was told before, captured while the old row is still
    // readable. A MAC being corrected is the common case -- somebody typed one
    // digit wrong on the sticker -- and the wrong MAC has to stop pointing
    // here, or a handset that is not ours keeps being sent our configuration.
    const before = {
      mac: device.mac_address,
      vendor: vendorOfDevice(device),
      serial: device.serial_number,
    };

    db.prepare(`UPDATE devices SET ${sets.join(', ')} WHERE id = ?`).run(...params);

    audit(req, {
      action: 'device.updated',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: body,
    });

    // Moved to somebody whose line is in service, a phone that was kept for
    // emergency calls is an ordinary phone again.
    if (moving) linesChanged(req, { tenantId: device.tenant_id, entity: 'device', entityId: device.id });

    const after = db.prepare('SELECT * FROM devices WHERE id = ?').get(device.id);
    const macChanged = after.mac_address !== before.mac;
    const serialChanged = after.serial_number !== before.serial;
    // A rename changes nothing the cloud holds; a MAC, a model (which decides
    // the make) or the person (which decides the credentials the phone will
    // present) all do. Re-syncing on a rename would be harmless but would
    // churn a third party's API on every keystroke of an edit form.
    const touched =
      macChanged
      // The serial is half of what identifies the handset to the vendor, so
      // correcting a mistyped one has to reach them. Without this it was
      // stored here and the vendor went on holding the wrong number -- which
      // on a pre-2018 phone is the difference between provisioning and not.
      || serialChanged
      || body.phone_model_id !== undefined
      || body.vendor !== undefined
      || moving;

    let redirect;
    if (touched) {
      if (macChanged && before.mac) {
        await forgetDeviceRedirect({ tenantId: device.tenant_id, vendor: before.vendor, mac: before.mac });
        // The old MAC's outcome does not describe the new one. Cleared rather
        // than left, so a MAC removed entirely stops the row claiming to be
        // registered -- which is exactly the row somebody reads when a phone
        // will not come up.
        //
        // Except a redirect somebody removed on purpose. That is a decision
        // about this phone, not an outcome for the old MAC, and resetting it
        // to '' would hand the row straight back to the sweep. It stays
        // removed until a person registers the phone again. Whatever the row
        // said about the old MAC goes either way.
        db.prepare(
          `UPDATE devices
              SET redirect_status = CASE WHEN redirect_status = ? THEN redirect_status ELSE '' END,
                  redirect_error = ''
            WHERE id = ?`,
        ).run(REDIRECT_REMOVED, device.id);
      }
      // Not `explicit`: an edit is the portal keeping the cloud in step, not
      // somebody asking for this phone to be registered, so it does not undo
      // a removal. The response says so when that is why nothing was sent.
      redirect = await syncDeviceRedirect(device.id, {
        reason: 'changed',
        follow: macChanged && Boolean(before.mac) && device.redirect_status === 'registered',
      });
    }

    // A transport change has to reach the phone over the transport it is on
    // now. Re-read is a check-sync NOTIFY addressed to the endpoint, and the
    // switch sends it over the endpoint's configured transport -- which the
    // save is about to change, about two seconds from now (auto-apply). Once
    // it has, a check-sync to a phone still on UDP goes out over TLS to a
    // port the phone is not listening on and never arrives, so the phone
    // never fetches the file that would move it: found when no phone, of any
    // make, ever tried TLS after being set to it and "re-read". Sent here,
    // before the response and so before the switch changes, it goes the way
    // the phone can hear it. A restart rather than a re-read, so the phone
    // registers afresh on the new transport.
    let transportNotice;
    if (body.transport !== undefined && body.transport !== device.transport && device.phone_model_id) {
      const vendor = db.prepare('SELECT vendor FROM phone_models WHERE id = ?').get(device.phone_model_id)?.vendor;
      const event = rebootEvent(vendor);
      const result = await asterisk()
        .notifyEndpoint(device.sip_username, event)
        .catch((err) => ({ success: false, message: err.message }));
      transportNotice = {
        sent: Boolean(result.success),
        event,
        message: result.success
          ? `${device.label} was told to restart and fetch its new settings before the switch moved it to ` +
            `${transportProtocol(body.transport).toUpperCase()} on port ${sipPort(body.transport)}.`
          : `${device.label} could not be told to restart (${result.message}). Restart it by hand: until it ` +
            'fetches its new settings it is on the old transport, and the switch will not reach it.',
      };
      audit(req, {
        action: 'provisioning.reboot_sent',
        entity: 'device',
        entityId: device.id,
        tenantId: device.tenant_id,
        detail: { event, success: transportNotice.sent, message: result.message, reason: 'transport changed' },
      });
    }

    res.json({
      data: publicDevice(device.id),
      ...(redirect ? { redirect } : {}),
      ...(transportNotice ? { transport_notice: transportNotice } : {}),
    });
  }),
);

/**
 * Rotating a secret is how a lost or stolen handset is cut off.
 *
 * Still allowed for everything, including phones that provision themselves --
 * cutting off a stolen handset is exactly the case that must not be blocked.
 * What changes is the answer: a device that configures itself never needed the
 * new secret read out, so it is not sent back. Returning one would have put a
 * live SIP password on a screen for the sake of a field nobody types into.
 */
router.post(
  '/:id/regenerate-secret',
  wrap(async (req, res) => {
    const device = loadDevice(req);
    requireCustomerAdmin(req);
    const auto = selfProvisions(device);
    const secret = sipSecret();
    // Stored encrypted, returned in clear only where a human has to type it.
    // Same reasoning as the create route above -- the at-rest sweep is not
    // what protects a credential minted a second ago.
    db.prepare('UPDATE devices SET sip_password = ? WHERE id = ?').run(encrypt(secret), device.id);
    // A code still out would hand the new password to whoever the old one was changed against.
    dropSetupCodes(device.id);
    audit(req, {
      action: 'device.secret_rotated',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: { label: device.label, password_shown: !auto.yes },
    });
    res.json({
      data: auto.yes
        ? { password_withheld: true, password_reason: auto.how }
        : { sip_password: secret },
    });
  }),
);

router.delete(
  '/:id',
  wrap(async (req, res) => {
    const device = loadDevice(req);
    requireCustomerAdmin(req);
    // Unplugged first, and no maker or carrier was ever told of it.
    if (isTestPhone(device)) {
      await leaveEmergencyCallAlone(device);
      await removeTestPhone(device, { by: req });
      res.json({ ok: true });
      return;
    }
    // Before the row goes, while there is still something to read the MAC and
    // the make off. A handset removed here and left pointing at us would be
    // sent this account's configuration the next time it was plugged in
    // anywhere in the world.
    //
    // The same two steps in the same order as ever, held together as one turn
    // for this MAC -- see lib/redirect-lock.js. Apart, a sync or a Register
    // that was waiting on the unregister could run in the moment between it
    // finishing and the row going, and register a phone that was a line away
    // from not existing, with nothing left to say the vendor should drop it.
    let noted = [];
    await withRedirectLock(device.mac_address, async () => {
      await forgetDeviceRedirect({
        tenantId: device.tenant_id,
        vendor: vendorOfDevice(device),
        mac: device.mac_address,
      });
      // Its 911 registration at the carrier is written down with the delete,
      // in one transaction: the delete takes the device's location with it,
      // and that was the only record of what the carrier holds and bills for.
      noted = db.transaction(() => {
        const ids = noteLeftAtCarrier([device.id], { reason: 'deleted on the Devices page' });
        db.prepare('DELETE FROM devices WHERE id = ?').run(device.id);
        return ids;
      })();
    });
    // Then the carrier is asked to remove it -- after the delete, so the
    // carrier can never stop a device being deleted. What it would not remove
    // stays on the Emergency page with a button to try again.
    const carrier = noted.length ? await removeAtCarrier(req, noted) : null;
    audit(req, {
      action: 'device.deleted',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: { label: device.label, ...(carrier ? { e911_at_carrier: carrier.state } : {}) },
    });
    res.json({ ok: true, ...(carrier ? { e911_carrier: carrier } : {}) });
  }),
);

/** How long deleting a device waits for the carrier before answering without it. */
const CARRIER_WAIT_MS = 20_000;

/**
 * Asks the carrier to remove a deleted device's 911 registration, waiting a
 * bounded time. A carrier slower than that is left to finish on its own; the
 * row says how it went.
 */
async function removeAtCarrier(req, ids) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), CARRIER_WAIT_MS);
  });
  const asked = releaseLeftovers(ids, { req }).catch((err) => ({ removed: [], left: [{ error: err.message }] }));
  const outcome = await Promise.race([asked, late]);
  clearTimeout(timer);
  if (!outcome) {
    return {
      state: 'waiting',
      message:
        "The device was deleted. The carrier has not answered yet about its 911 registration; if it cannot be " +
        'removed, it is listed on the Emergency page.',
    };
  }
  if (!outcome.left.length) {
    return { state: 'removed', message: "The device's 911 registration was removed at the carrier." };
  }
  return {
    state: 'left',
    message:
      `The device was deleted, but its 911 registration is still at the carrier: ${outcome.left[0].error} ` +
      'It is listed on the Emergency page, where it can be removed once the carrier answers.',
  };
}

// ------------------------------------------------------------------ helpers --

/**
 * The programmable keys beside a handset's screen.
 *
 * Read by anybody who may see the device: a key wall is not a credential, and
 * the person at the desk is who notices a key pointing at somebody who left.
 * Each key carries what it points at and, when that no longer exists, why it
 * will sit dark -- the phone cannot tell you, because from its side an
 * extension that was deleted and a switch that publishes nothing look the
 * same.
 */
router.get(
  '/:id/keys',
  wrap(async (req, res) => {
    const device = loadDevice(req);
    // Every button, not only the ones with something on them: a list of three
    // assigned keys tells nobody which button on the desk is which.
    res.json({
      data: keysFor(device.id),
      buttons: buttonsFor(device.id),
      button_count: BUTTON_COUNT,
      reserved: RESERVED_POSITIONS,
      // What the phone will actually be given, park orbit and all, so the
      // screen can show where the orbit ends up rather than leaving somebody
      // to work out why key 6 is a slot.
      plan: fullKeyPlan(device.id),
      // Served rather than written into the web app, so the list the portal
      // offers and the list the switch understands cannot drift apart -- a
      // kind in a dropdown and unknown to key-kinds.js would save cleanly and
      // render as nothing.
      kinds: keyKindCatalogue(),
      // And what each kind may point at, on this account, right now.
      targets: Object.fromEntries(
        Object.keys(TARGETS).map((type) => [type, targetsFor(device.tenant_id, type)]),
      ),
      // What this account's night mode does today, so a night key can say so
      // -- and so the editor can offer to set one up where it does not. A
      // night key with no after-hours destination is wired correctly and
      // changes nothing: somebody locks up, presses it, sees the lamp light
      // and leaves, and the calls carry on ringing an empty office.
      night: { tenant_id: device.tenant_id, ...nightProfile(device.tenant_id) },
      // Grandstream only: which model this is, how many keys it has, what the
      // phone's own page calls each, and which were never sent.
      grandstream: grandstreamKeyFacts(device, templateOf(device)),
    });
  }),
);

const keySchema = z.object({
  keys: z.array(
    z.object({
      position: z.coerce.number().int().min(1).max(60),
      kind: z.string().refine(isKeyKind, 'Not a kind of key this platform sets'),
      // A pointer, for the kinds that take one. The number the phone dials is
      // derived from it at render time rather than stored, so renaming or
      // renumbering the thing it points at follows through to the handset
      // instead of leaving a key dialling a number nobody answers.
      target_type: z.string().max(30).optional(),
      target_id: z.coerce.number().int().positive().nullable().optional(),
      // Only for the kinds that take typed digits -- an access code, or a
      // speed dial to something off the account.
      value: z.string().regex(/^[0-9*#+]{0,32}$/, 'A key dials digits, * and #').optional(),
      label: z.string().max(40).optional(),
    }),
  ),
});

/**
 * Replaces the whole set rather than editing one at a time.
 *
 * The keys on a phone are a layout, and a layout is edited as a whole: moving
 * one key down is a change to two of them, and a per-key endpoint would have
 * the screen make that as two writes with a moment in between where both sit
 * on the same position. The unique index refuses that, so the failure would
 * be an error message about a constraint in the middle of a drag.
 */
router.put(
  '/:id/keys',
  wrap(async (req, res) => {
    const device = loadDevice(req);
    requireCustomerAdmin(req);
    const { keys } = parse(keySchema, req.body);

    const positions = new Set();
    for (const key of keys) {
      if (positions.has(key.position)) {
        throw new HttpError(422, `Two keys are on position ${key.position}`);
      }
      positions.add(key.position);

      // Button 1 is the phone's registered line. Writing over it does not
      // produce a worse key -- it produces a phone that cannot place a call,
      // and nothing on the handset says why.
      if (key.position <= RESERVED_POSITIONS) {
        throw new HttpError(
          422,
          `Button ${key.position} is the phone's own line. A key written over it takes the line away.`,
        );
      }

      const spec = kindSpec(key.kind);
      if (spec.targets.length && !spec.free && !key.target_id) {
        throw new HttpError(422, `A "${spec.label}" key has to point at something.`);
      }
      if (key.target_type && !spec.targets.includes(key.target_type)) {
        throw new HttpError(422, `A "${spec.label}" key cannot point at that.`);
      }
      // Checked against this account, not merely for existence: a key pointing
      // at another customer's ring group would save cleanly and dial a number
      // that is not theirs.
      if (key.target_id) {
        const found = targetsFor(device.tenant_id, key.target_type).some(
          (row) => Number(row.id) === Number(key.target_id),
        );
        if (!found) throw new HttpError(422, 'That is not on this account.');
      }
    }

    db.transaction(() => {
      db.prepare('DELETE FROM phone_keys WHERE device_id = ?').run(device.id);
      const insert = db.prepare(
        `INSERT INTO phone_keys (tenant_id, device_id, position, kind, value, label,
                                 target_type, target_id)
         VALUES (?,?,?,?,?,?,?,?)`,
      );
      for (const key of keys) {
        insert.run(
          device.tenant_id,
          device.id,
          key.position,
          key.kind,
          key.value ?? '',
          key.label ?? '',
          key.target_type ?? '',
          key.target_id ?? null,
        );
      }
      // Every position ever saved, not only the ones in this save: a key taken
      // off has to be written as empty, or the phone goes on having it.
      const saved = [...new Set([...savedPositions(device), ...positions])].sort((a, b) => a - b);
      db.prepare('UPDATE devices SET keys_saved = ? WHERE id = ?').run(saved.join(','), device.id);
    })();

    audit(req, {
      action: 'device.keys_set',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: { keys: keys.length },
    });

    // A phone only re-reads its file when it is told to, so the answer says
    // what is outstanding rather than leaving somebody to wonder why the
    // buttons have not changed.
    res.json({
      data: keysFor(device.id),
      plan: fullKeyPlan(device.id),
      grandstream: grandstreamKeyFacts(loadDevice(req), templateOf(device)),
      warning: device.mac_address
        ? 'Saved. The phone picks these up when it next fetches its configuration -- press ' +
          'Re-read on the Provisioning tab, or reboot it.'
        : 'Saved. This device has no MAC address, so nothing can be provisioned to it yet.',
    });
  }),
);

const templateOf = (device) =>
  device.phone_model_id ? db.prepare('SELECT model, template FROM phone_models WHERE id = ?').get(device.phone_model_id) : null;

function loadDevice(req) {
  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(req.params.id));
  if (!device) throw new HttpError(404, 'Device not found');
  req.scope.assertTenant(device.tenant_id);
  return device;
}

/**
 * A plain user may act only on their own devices. Same tenant is not enough:
 * without this, anyone with a login could read the SIP password of a
 * colleague's handset and register as them.
 */
function assertOwnsDevice(req, device) {
  if (req.user.role !== 'customer_user') return device;
  if (device.user_id === req.user.id) return device;
  throw new HttpError(403, 'That device belongs to someone else');
}

/**
 * The serial number, for a model that cannot be registered without one.
 *
 * Yealink's RPS device record takes two identifiers -- the MAC and the Machine
 * ID, which is the serial from the sticker underneath the phone -- and a
 * handset made before 2018 will not accept a redirection with only the first.
 * Asked for at the point the phone is added, because that is when somebody has
 * the box in front of them. A week later it is on a desk in another state.
 *
 * Refused rather than warned, and only for models this actually applies to: a
 * make with no redirection service, or one whose template renders nothing, is
 * set up by hand and has nowhere for a serial to go.
 *
 * `normalize` returns what to store, so a blank on a model that does not need
 * one stays blank rather than becoming the string "undefined".
 */
function assertSerialFor(phoneModelId, serial, { field = 'serial_number' } = {}) {
  const value = String(serial ?? '').trim();
  const model = phoneModelId
    ? db.prepare('SELECT * FROM phone_models WHERE id = ?').get(Number(phoneModelId))
    : null;
  if (!modelNeedsSerial(model) || value) return value;
  throw new HttpError(
    422,
    `A ${model.vendor} ${model.model} is registered with ${model.vendor} by MAC *and* serial number, `
      + 'so it needs the serial from the sticker underneath the phone. It is also in the handset\'s '
      + 'own status menu, shown there as the Machine ID.',
    { [field]: 'Required for this model' },
  );
}

function assertUserInTenant(userId, tenantId) {
  const user = db.prepare('SELECT id, tenant_id FROM users WHERE id = ?').get(Number(userId));
  if (!user || user.tenant_id !== tenantId) throw new HttpError(422, 'That user is not on this account');
  return user;
}

/** Never returns the password -- that is what /credentials is for. */
function publicDevice(id) {
  return db
    .prepare(
      `SELECT id, tenant_id, user_id, extension_id, label, kind, vendor, model, phone_model_id,
              mac_address, serial_number, sip_username, transport, codecs, max_contacts, status,
              disabled_by, created_at
         FROM devices WHERE id = ?`,
    )
    .get(id);
}

/**
 * SIP usernames are unique platform-wide, since Asterisk resolves an endpoint
 * by name with no tenant to disambiguate it.
 */
function nextSipUsername(slug) {
  for (let i = 0; i < 50; i++) {
    const candidate = `${slug}-${randomText(6).toLowerCase()}`;
    if (!db.prepare('SELECT 1 FROM devices WHERE sip_username = ?').get(candidate)) return candidate;
  }
  throw new HttpError(500, 'Could not allocate a SIP username');
}


/**
 * A provisioning template this account is allowed to use.
 *
 * Platform templates are offered to everybody; a reseller's are for their own
 * customers. Without the check an id typed into the request would set a
 * customer's phones to a competitor's template -- which is not a leak of the
 * template's contents, but it is a fleet that regenerates into somebody
 * else's file the next time anybody presses the button.
 */
function assertModelUsable(modelId, tenantId) {
  if (!modelId) return null;
  const usable = db
    .prepare(
      `SELECT m.id FROM phone_models m
         JOIN tenants t ON t.id = ?
        WHERE m.id = ? AND (m.reseller_id IS NULL OR m.reseller_id = t.reseller_id)`,
    )
    .get(tenantId, Number(modelId));
  if (!usable) throw new HttpError(422, 'That phone model is not available on this account');
  return usable.id;
}
