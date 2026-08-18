import { Router } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { db } from '../db/index.js';
import { decrypt } from '../lib/secrets.js';
import { asMoment, renderForDevice } from '../services/provisioning.js';

export const router = Router();

/**
 * Where the phones themselves fetch their configuration.
 *
 * The one route in the portal a handset talks to, and the only one that hands
 * out a SIP password to a request carrying no session -- because a phone
 * booting for the first time has nothing to authenticate with. That shapes
 * everything here.
 *
 * A phone cannot be pushed to. Provisioning is always a fetch: the handset
 * boots, asks for a file named after its own MAC address, and configures
 * itself from the answer. Everything that looks like pushing -- a redirection
 * service, DHCP option 66, a SIP NOTIFY telling a registered phone to check
 * for changes -- ends at this endpoint. So this is the part that has to be
 * right.
 *
 * Four things stand between the URL and a stranger reading a customer's
 * credentials, and each of them exists because the one above it can fail:
 *
 *   1. *The token.* 32 hex characters, per account, rotatable. Not guessable,
 *      and revoking one customer's does not disturb any other account's
 *      phones.
 *   2. *The MAC has to be one this account owns.* The file name is not a path
 *      into anything -- it is matched against the handsets on that account,
 *      and anything else is a 404 that says nothing about why.
 *   3. *The window.* By default a handset is served only while somebody has
 *      opened it for provisioning, and the window closes on the first
 *      successful fetch. A URL that hands out credentials forever is a
 *      standing risk; one that does so for the ten minutes an installer is
 *      standing at the desk is an event.
 *   4. *Optional credentials.* For deployments that keep the URL permanently
 *      available -- phones re-fetch on every boot -- each handset can carry an
 *      HTTP user and password of its own.
 *
 * Basic authentication rather than Digest, deliberately. Digest's advantage is
 * that the password does not cross the wire; the response body here contains
 * the handset's SIP password in the clear, because that is what a config file
 * is, so a transport that cannot be trusted with the credential cannot be
 * trusted with the answer either. TLS is the control that matters, and it is
 * required below. Basic is understood by every phone that provisions at all.
 */

/** Constant-time compare of two secrets, safe on different lengths. */
function sameSecret(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Whether the request arrived encrypted.
 *
 * `trust proxy` is on, so a terminating nginx or Cloudflare tunnel reports the
 * original scheme in X-Forwarded-Proto and req.protocol reflects it. Plain
 * HTTP is refused rather than warned about: this response body is a password,
 * and a phone provisioning over port 80 puts every credential on the account
 * onto the wire in front of whatever is between it and here.
 */
function assertEncrypted(req, res) {
  if (req.secure || req.protocol === 'https') return true;
  if (String(process.env.PROVISIONING_ALLOW_HTTP || '').toLowerCase() === 'true') return true;
  res.status(403).type('text/plain').send(
    'Provisioning requires HTTPS. This response contains a SIP password.\n' +
      'Set PROVISIONING_ALLOW_HTTP=true only on a lab network you control.\n',
  );
  return false;
}

/**
 * The 12 hex digits in a requested file name.
 *
 * Every vendor buries the MAC in a different shape -- `<mac>.cfg`,
 * `cfg<mac>.xml`, `<mac>-phone.cfg`, `y000000000000.cfg` -- so the name is not
 * parsed against a pattern. The MAC is simply the twelve-hex-digit run in it,
 * which is unambiguous in practice and does not need the portal to know the
 * vendor's naming before it can find the handset.
 */
function macIn(name) {
  const runs = String(name).toLowerCase().match(/[0-9a-f]{12}/g) ?? [];
  return runs.length === 1 ? runs[0] : null;
}

/** Never says which of the several reasons applied. */
const refuse = (res) => res.status(404).type('text/plain').send('Not found\n');

/**
 * Every refused fetch is recorded, because the interesting ones are refusals.
 *
 * A phone whose window has closed and a stranger walking the URL space look
 * identical from one request; a hundred of them from one address does not.
 * Written straight to audit_log rather than through lib/audit.js, which wants
 * a signed-in user -- there is nobody here by definition.
 */
function record({ req, action, tenantId = null, deviceId = null, detail = {} }) {
  try {
    db.prepare(
      `INSERT INTO audit_log (actor_id, actor_email, actor_role, reseller_id, tenant_id,
                              action, entity, entity_id, detail, ip)
       VALUES (NULL, 'phone', 'device', NULL, ?, ?, 'device', ?, ?, ?)`,
    ).run(
      tenantId,
      action,
      String(deviceId ?? ''),
      JSON.stringify({ ...detail, agent: String(req.get('user-agent') ?? '').slice(0, 120) }),
      req.ip || '',
    );
  } catch (err) {
    console.error('[provisioning] could not record', action, err.message);
  }
}

router.get('/:token/:file', (req, res) => {
  if (!assertEncrypted(req, res)) return;

  const { token, file } = req.params;
  // Length-checked first so a short guess never reaches the database, and the
  // lookup is by an indexed exact match -- there is nothing to walk.
  if (!/^[0-9a-f]{32}$/i.test(token)) return refuse(res);
  const tenant = db
    .prepare(`SELECT * FROM tenants WHERE provisioning_token = ? AND provisioning_token != ''`)
    .get(token);
  if (!tenant) {
    record({ req, action: 'provisioning.unknown_token', detail: { file } });
    return refuse(res);
  }
  if (tenant.status === 'cancelled') return refuse(res);

  const mac = macIn(file);
  if (!mac) {
    record({ req, action: 'provisioning.no_mac', tenantId: tenant.id, detail: { file } });
    return refuse(res);
  }

  const device = db
    .prepare(`SELECT * FROM devices WHERE tenant_id = ? AND mac_address = ?`)
    .get(tenant.id, mac);
  if (!device || device.status !== 'active') {
    record({ req, action: 'provisioning.unknown_device', tenantId: tenant.id, detail: { file, mac } });
    return refuse(res);
  }

  // Two ways a phone is allowed to be served, and which one applies depends on
  // whether this handset carries credentials of its own.
  //
  // *With credentials* -- the shipped, zero-touch case. The phone was
  // registered with the vendor's redirection service and given an HTTP
  // password nobody else has, so it may fetch whenever it boots, which is the
  // point: a phone posted to a customer boots for the first time at a moment
  // nobody here chose. The credential is the gate, so there is no window.
  //
  // *Without credentials* -- the installer-at-a-desk case. Nothing
  // authenticates the request, so time is the gate: served only inside a
  // window somebody opened, which closes on the first fetch.
  const hasCredentials = Boolean(device.provisioning_user);
  if (hasCredentials) {
    const header = String(req.get('authorization') ?? '');
    const [scheme, encoded] = header.split(' ');
    const [user, password] = (scheme?.toLowerCase() === 'basic'
      ? Buffer.from(encoded ?? '', 'base64').toString('utf8')
      : ':'
    ).split(/:(.*)/s);

    const ok =
      sameSecret(user, device.provisioning_user) &&
      sameSecret(password, decrypt(device.provisioning_password));
    if (!ok) {
      record({
        req,
        action: 'provisioning.refused_credentials',
        tenantId: tenant.id,
        deviceId: device.id,
        detail: { file },
      });
      return res
        .status(401)
        .set('www-authenticate', 'Basic realm="provisioning", charset="UTF-8"')
        .type('text/plain')
        .send('Unauthorized\n');
    }
  } else {
    const openUntil = asMoment(device.provisioning_until);
    const open = tenant.provisioning_always === 1 || (openUntil !== null && openUntil > Date.now());
    if (!open) {
      record({
        req,
        action: 'provisioning.window_closed',
        tenantId: tenant.id,
        deviceId: device.id,
        detail: { file, closed_at: device.provisioning_until },
      });
      return refuse(res);
    }
  }

  const result = renderForDevice(device.id);
  if (result.problems.length) {
    // The phone is asking and the portal cannot answer. 404 to the handset,
    // which has nothing useful to do with a reason -- but recorded in full,
    // because this is somebody standing at a desk wondering why the phone came
    // up blank.
    record({
      req,
      action: 'provisioning.not_ready',
      tenantId: tenant.id,
      deviceId: device.id,
      detail: { file, problems: result.problems },
    });
    return refuse(res);
  }

  // Served under whatever name was asked for rather than the name the template
  // would generate: some phones ask for a general file first and their own
  // second, and answering a request with a different file name is how a
  // provisioning server ends up serving one handset's config to another.
  db.prepare(
    `UPDATE devices
        SET provisioned_at = datetime('now'), provisioned_ip = ?, provisioned_agent = ?,
            provisioning_until = CASE WHEN ? THEN provisioning_until ELSE NULL END
      WHERE id = ?`,
  ).run(
    req.ip || '',
    String(req.get('user-agent') ?? '').slice(0, 200),
    // A window closes on the first successful fetch. Left alone only for an
    // always-available account. A credentialed phone is served by its password
    // rather than by a window regardless, so clearing any leftover one here
    // costs it nothing and avoids a stale window outliving the credential.
    tenant.provisioning_always === 1 ? 1 : 0,
    device.id,
  );
  record({
    req,
    action: 'provisioning.served',
    tenantId: tenant.id,
    deviceId: device.id,
    detail: { file, model: `${result.model.vendor} ${result.model.model}` },
  });

  res
    .type(result.contentType)
    // A config file is a credential. Nothing between here and the phone should
    // keep a copy, and nothing should be handed a stale one later.
    .set('cache-control', 'no-store, no-cache, must-revalidate, private')
    .set('pragma', 'no-cache')
    .send(result.body);
});
