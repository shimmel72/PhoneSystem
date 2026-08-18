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
 * The scheme the phone actually used, as far as it can be established.
 *
 * Three sources, because the ordinary one is not reliable on the deployment
 * this has to work on.
 *
 * `req.protocol` reads X-Forwarded-Proto (trust proxy is on), which is right
 * when the last hop sets it from the visitor. It is wrong the moment anything
 * in the chain sets it from *its own* connection instead: an nginx that used
 * to terminate TLS, sitting between cloudflared and the portal, reports the
 * loopback hop as `http` and overwrites what Cloudflare said. cloudflared has
 * also been seen to send `http` for a request the visitor made over TLS. The
 * symptom is a 403 on a URL that plainly began with https://, which sends
 * somebody hunting a certificate problem that does not exist.
 *
 * `CF-Visitor` is Cloudflare's own statement of the scheme the *visitor* used,
 * added at the edge. Nothing between the edge and here has a reason to rewrite
 * it, which is exactly what makes it worth more than the header everything
 * rewrites by convention.
 *
 * Only ever used to *grant*, never to refuse: a request that already looks
 * encrypted stays encrypted whatever these headers say. And it is only
 * believed behind a proxy the deployment has chosen to trust -- the same
 * condition Express puts on X-Forwarded-Proto, so this adds no new trust, only
 * a second place to read the same fact.
 */
function requestScheme(req) {
  if (req.secure || req.protocol === 'https') return 'https';
  if (req.app.get('trust proxy')) {
    try {
      const visitor = JSON.parse(String(req.get('cf-visitor') || '{}'));
      if (String(visitor.scheme).toLowerCase() === 'https') return 'https';
    } catch {
      // Not JSON: some other proxy's header, or nothing. Fall through -- a
      // malformed hint is not evidence of anything.
    }
  }
  return req.protocol;
}

/**
 * Whether the request arrived encrypted.
 *
 * Plain HTTP is refused rather than warned about: this response body is a
 * password, and a phone provisioning over port 80 puts every credential on the
 * account onto the wire in front of whatever is between it and here.
 *
 * The refusal names the two headers, because the failure it most often
 * describes is not a phone using http -- it is a middle hop rewriting the
 * scheme, and nothing else on the box says so.
 */
function assertEncrypted(req, res) {
  if (requestScheme(req) === 'https') return true;
  if (String(process.env.PROVISIONING_ALLOW_HTTP || '').toLowerCase() === 'true') return true;

  const forwarded = req.get('x-forwarded-proto') || '(absent)';
  const visitor = req.get('cf-visitor') || '(absent)';
  res.status(403).type('text/plain').send(
    'Provisioning requires HTTPS. This response contains a SIP password.\n\n' +
      `This request arrived as ${req.protocol}. X-Forwarded-Proto: ${forwarded}. CF-Visitor: ${visitor}.\n\n` +
      'If you fetched an https:// URL and see http above, something between the edge and the portal\n' +
      'is rewriting the scheme -- most often an nginx in front of the app setting X-Forwarded-Proto\n' +
      'from its own loopback hop. Fix it there with:\n' +
      '    proxy_set_header X-Forwarded-Proto $http_x_forwarded_proto;\n' +
      'rather than setting PROVISIONING_ALLOW_HTTP, which would also admit genuinely plaintext\n' +
      'requests and is refused in production.\n',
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

/**
 * What the portal sees of a request that reached it, and nothing else.
 *
 * The one question this endpoint's 403 raises -- "the phone used https, so why
 * was it refused?" -- is about headers, and there is no other way to see them
 * as the portal sees them. Answering it needed a packet capture or a log the
 * portal does not keep.
 *
 * Deliberately carries no secret and takes no token: it reports the request
 * that was just made and nothing about the deployment. Reachable without a
 * session because the thing being debugged is a phone, which has none.
 */
router.get('/_check', (req, res) => {
  const forwarded = req.get('x-forwarded-proto') || null;
  const visitor = req.get('cf-visitor') || null;
  const scheme = requestScheme(req);
  res.type('application/json').send(
    JSON.stringify(
      {
        would_serve: scheme === 'https' || String(process.env.PROVISIONING_ALLOW_HTTP || '').toLowerCase() === 'true',
        scheme_seen: scheme,
        express_protocol: req.protocol,
        headers: { 'x-forwarded-proto': forwarded, 'cf-visitor': visitor },
        trust_proxy: Boolean(req.app.get('trust proxy')),
        client_ip: req.ip,
        // The thing to fix, when there is one.
        advice:
          scheme === 'https'
            ? 'This request counts as encrypted. Phones can provision over this path.'
            : forwarded === 'http'
              ? 'A hop between the edge and the portal set X-Forwarded-Proto to http. If you fetched ' +
                'an https URL, fix it there -- in nginx: proxy_set_header X-Forwarded-Proto ' +
                '$http_x_forwarded_proto;'
              : 'No proxy header said this was https. If you fetched an http:// URL, that is correct.',
      },
      null,
      2,
    ) + '\n',
  );
});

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
