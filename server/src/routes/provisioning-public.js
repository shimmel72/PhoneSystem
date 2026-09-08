import { Router } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { db } from '../db/index.js';
import { decrypt } from '../lib/secrets.js';
import { renderForDevice } from '../services/provisioning.js';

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
 * The last two are not alternatives, and reading them as alternatives is the
 * bug this endpoint has already shipped once. A handset that has been issued
 * its own password is held to it and the window cannot let it in. A handset
 * that has not is served by the window -- and stays served by the window even
 * once the *account* has a credential, because the account's belongs to the
 * vendor's cloud and no phone here was ever told it.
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
 * A stored credential, or null when this key cannot read it.
 *
 * decrypt() throws on a row the current key cannot authenticate, and that is
 * right everywhere else -- a config file generated with a blank password is a
 * phone that registers as nobody, which is worse than a loud failure.
 *
 * Here it is wrong twice over. This is the one route with no session and no
 * error handler above it, so the throw escaped as a 500 whose body named
 * SECRET_KEY to whatever asked; and because both credentials are read before
 * either is compared, one unreadable row also destroyed the account
 * credential's chance to match. An unreadable secret is simply a secret this
 * request cannot have presented, so it is a mismatch -- recorded as one, on
 * the phone's own row, where somebody will see it.
 */
function readSecret(stored) {
  try {
    return decrypt(stored);
  } catch (err) {
    console.error('[provisioning] could not read a stored credential:', err.message);
    return null;
  }
}

/**
 * The scheme the phone actually used.
 *
 * Just Express's own answer: middleware/forwarded-scheme.js has already
 * reconciled X-Forwarded-Proto with Cloudflare's CF-Visitor, ahead of every
 * route, so `req.secure` is trustworthy by the time anything here runs. It is
 * read through a named function rather than inline because what this endpoint
 * is deciding -- whether it may put a SIP password on the wire -- deserves to
 * be findable by name.
 */
function requestScheme(req) {
  return req.secure || req.protocol === 'https' ? 'https' : req.protocol;
}

/** The headers as they arrived, before anything reconciled them. */
const arrived = (req) =>
  req.rawForwarded ?? {
    'x-forwarded-proto': req.get('x-forwarded-proto') || null,
    'cf-visitor': req.get('cf-visitor') || null,
  };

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

  const raw = arrived(req);
  const forwarded = raw['x-forwarded-proto'] || '(absent)';
  const visitor = raw['cf-visitor'] || '(absent)';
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

  /*
   * Written down *after* answering, which is the only place it can go.
   *
   * This was the one refusal on this endpoint that left no trace: no audit
   * row, nothing on the handset's row. A phone knocking every boot over plain
   * HTTP and being turned away looked identical to one that had never asked --
   * the provisioning screen said "never fetched" and there was nowhere to find
   * out otherwise. That is the exact silence the rest of this file exists to
   * remove, sitting in the gate at the front of it. The 403 body has always
   * explained the problem; only the phone ever reads it.
   *
   * The lookup cannot move above the refusal, and it is worth saying why: the
   * response has to be byte-identical whether or not the token is real, or a
   * plaintext request becomes a way to ask "is this token one of yours?" --
   * there is a test for exactly that. So the answer goes out first, and what
   * the portal learns from the request is worked out afterwards, where nothing
   * outside can observe it.
   */
  noteHttpRefusal(req);
  return false;
}

/**
 * Attaches a plaintext refusal to whatever it can be attached to.
 *
 * Best effort by design: an unknown token or a MAC this account does not own
 * still records, just without a device to hang it on. Never throws -- this
 * runs after the response and must not turn a refusal into a crash.
 */
function noteHttpRefusal(req) {
  try {
    const { token = '', file = '' } = req.params ?? {};
    const tenant = /^[0-9a-f]{32}$/i.test(token)
      ? db
        .prepare(`SELECT id FROM tenants WHERE provisioning_token = ? AND provisioning_token != ''`)
        .get(token)
      : null;
    const mac = macIn(file);
    const device = tenant && mac
      ? db.prepare('SELECT id FROM devices WHERE tenant_id = ? AND mac_address = ?').get(tenant.id, mac)
      : null;

    record({
      req,
      action: 'provisioning.refused_plaintext',
      tenantId: tenant?.id ?? null,
      deviceId: device?.id ?? null,
      detail: {
        file,
        protocol: req.protocol,
        forwarded: arrived(req)['x-forwarded-proto'] ?? '(absent)',
      },
    });
    if (device) {
      noteRefusal(device.id, `asked over ${req.protocol}, which cannot carry a SIP password`);
    }
  } catch (err) {
    console.error('[provisioning] could not note a plaintext refusal', err.message);
  }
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

/**
 * A Yealink boot file: the list of configuration files to go and read.
 *
 * V81 and later ask for `<mac>.boot` before anything else and then fetch only
 * what it references, so this is the document that decides whether a handset
 * provisions at all. The header line is not decoration -- Yealink requires it
 * verbatim as the first line and ignores a file without it.
 *
 * `overwrite_mode` is deliberately not set. At 1 the phone resets every
 * parameter the file does not mention back to factory default, and these
 * templates deliberately leave things alone: the DECT pairing on a T58W, the
 * Wi-Fi credentials, the admin password. Turning those off across a fleet, to
 * make one setting stick, is not a trade this should make on somebody's behalf.
 */
function bootFile(configName, label) {
  return [
    // Verbatim, and first. Yealink checks for exactly this.
    '#!version:1.0.0.1',
    `## ${label} -- generated by Skyway.`,
    '## The phone reads this first and then fetches whatever is included below.',
    `include:config <${configName}>`,
    '',
  ].join('\n');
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
 * Notes on the handset that it asked and was turned away.
 *
 * The audit log already has every refusal, and that is the wrong place for
 * this one fact: the question it answers -- "is the phone even reaching us?"
 * -- is asked while looking at the phone's row, and a handset knocking every
 * boot and being refused looked exactly like one that had never tried.
 *
 * Most often it is not a fault at all: the window closes on the first
 * successful fetch, so the next boot is refused by design. Saying so beats
 * leaving somebody to conclude the phone is dead.
 */
function noteRefusal(deviceId, reason) {
  try {
    db.prepare(`UPDATE devices SET refused_at = datetime('now'), refused_reason = ? WHERE id = ?`)
      .run(String(reason).slice(0, 200), deviceId);
  } catch (err) {
    console.error('[provisioning] could not note refusal', err.message);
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
  const raw = arrived(req);
  const forwarded = raw['x-forwarded-proto'];
  const visitor = raw['cf-visitor'];
  const scheme = requestScheme(req);
  res.type('application/json').send(
    JSON.stringify(
      {
        would_serve: scheme === 'https' || String(process.env.PROVISIONING_ALLOW_HTTP || '').toLowerCase() === 'true',
        scheme_seen: scheme,
        express_protocol: req.protocol,
        // As they arrived, before the scheme was reconciled -- so a header
        // this deployment is quietly rewriting is visible rather than hidden
        // behind the correction that compensates for it.
        headers: { 'x-forwarded-proto': forwarded, 'cf-visitor': visitor },
        scheme_taken_from: req.schemeFixedFromVisitor
          ? 'cf-visitor (X-Forwarded-Proto disagreed -- a hop is rewriting it)'
          : forwarded
            ? 'x-forwarded-proto'
            : 'the connection itself',
        trust_proxy: Boolean(req.app.get('trust proxy')),
        client_ip: req.ip,
        // The thing to fix, when there is one.
        advice:
          scheme === 'https'
            ? req.schemeFixedFromVisitor
              ? 'This request counts as encrypted -- established from CF-Visitor, because a hop ' +
                'between the edge and the portal set X-Forwarded-Proto to http. Phones can ' +
                'provision over this path. Worth fixing at that hop anyway: in nginx, ' +
                'proxy_set_header X-Forwarded-Proto $http_x_forwarded_proto;'
              : 'This request counts as encrypted. Phones can provision over this path.'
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

  // Two ways a phone is allowed to be served. They are not alternatives, and
  // treating them as alternatives is what this used to get wrong.
  //
  // *A credential* -- the shipped, zero-touch case. The phone was registered
  // with the vendor's redirection service and given an HTTP password, so it
  // may fetch whenever it boots, which is the point: a phone posted to a
  // customer boots for the first time at a moment nobody here chose.
  //
  // *A window* -- the installer-at-a-desk case. Nothing authenticates the
  // request, so time is the gate: served only inside a window somebody
  // opened, which closes on the first fetch.
  //
  // The credential is checked first, and a request that carries a good one is
  // served whatever the window says. What it must not do is *replace* the
  // window for a handset that has no credential of its own -- see below.
  const header = String(req.get('authorization') ?? '');
  const [scheme, encoded] = header.split(' ');
  const [user, password] = (scheme?.toLowerCase() === 'basic'
    ? Buffer.from(encoded ?? '', 'base64').toString('utf8')
    : ':'
  ).split(/:(.*)/s);

  // Either the handset's own credential, or the account's.
  //
  // The account's is what the vendor's cloud sends, and it has to be: both
  // Yealink clouds keep credentials on the RPS server entry, which is one
  // per URL and therefore one per account. There is nowhere in their model
  // for a per-phone password, so requiring one here would refuse every
  // handset on an account but the first -- redirected correctly, and blank.
  //
  // The per-device credential is still checked first and still issued,
  // because it is the stronger of the two: it is what the portal hands to an
  // installer for one phone, and it names the handset in the audit trail.
  // What the account credential can reach is bounded by the same rules as
  // before it -- this account's active devices, by MAC, at a URL that
  // already carries this account's token. It is not a way into anybody
  // else's configuration.
  //
  // A stored password this key cannot read is a mismatch, not an exception.
  // readSecret returns null rather than throwing, and a null never matches:
  // letting decrypt() throw from inside this expression took the endpoint
  // down with a 500 that named SECRET_KEY to the handset, recorded nothing
  // against the phone, and -- because both halves are evaluated eagerly --
  // did it even when the *other* credential would have been accepted.
  const matches = (u, p) => Boolean(u) && Boolean(p) && sameSecret(user, u) && sameSecret(password, p);
  const ok =
    matches(device.provisioning_user, readSecret(device.provisioning_password)) ||
    matches(tenant.provisioning_user, readSecret(tenant.provisioning_password));

  // Whose credential it is decides what a failure means.
  //
  // *The handset's own* is a gate. Once a phone has been issued a password it
  // is what lets that phone in, and a leftover window must not: that is the
  // shipped zero-touch case and the whole reason the credential exists.
  //
  // *The account's* is only ever a key. It is minted as a side effect of
  // registering any one handset with a vendor's cloud -- and of merely
  // reading it -- so it appears for every phone on the account at once,
  // including the ones no cloud has ever heard of and that nothing here can
  // hand it to. Treating it as a gate refused every window-provisioned phone
  // on the account the moment the first Fanvil or Yealink was registered,
  // with nobody having touched a phone. Worse, the window and
  // provisioning_always lived in the branch it made unreachable, so an
  // always-available account was refused too and pressing Open did nothing.
  if (!ok && device.provisioning_user) {
    record({
      req,
      action: 'provisioning.refused_credentials',
      tenantId: tenant.id,
      deviceId: device.id,
      detail: { file },
    });
    // Which of the two it is, because the remedies are different and because
    // the phone can be locked out for good by the second one.
    //
    // A handset asking with no credential at all is being held to a password
    // it was never given, and there are only two ways it could ever have
    // received one: the vendor's cloud, or the config file it is being refused.
    // If the registration failed -- which is exactly when this happens -- both
    // doors are shut and nothing on the row opens either, because a device
    // with its own credential does not get an Open button. That is a phone
    // that can never provision again, at a site nobody here can reach, and the
    // message has to say how to end it rather than restate the symptom.
    noteRefusal(
      device.id,
      header
        ? 'this phone sent a provisioning password that is not the one on its record -- if it was '
          + 'set up before the password was last changed, clear it to let the phone fetch again'
        : 'this phone sent no provisioning password and is being asked for one it has never been '
          + 'given -- clear the password beside it, and it can fetch and pick up the current one',
    );
    return res
      .status(401)
      .set('www-authenticate', 'Basic realm="provisioning", charset="UTF-8"')
      .type('text/plain')
      .send('Unauthorized\n');
  }
  // There is no window check left, and there is nothing here that could fail
  // one.
  //
  // A tenant is only reached at all by resolving the token in the URL above,
  // so every account that gets this far has a provisioning URL -- and an
  // account with a URL serves its phones whenever they ask. The switch that
  // made this conditional is gone: a phone the vendor's cloud redirects here
  // boots at a moment nobody chose, and a window it happened to arrive outside
  // of was a handset that came up blank at a customer site, refused by a clock
  // nobody had thought about since the day it was installed.
  //
  // What is left standing between this URL and a stranger is the credential
  // checked above -- the handset's own, or the account's -- which is the thing
  // that can still be reissued for one phone without touching anybody else.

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
    noteRefusal(device.id, result.problems[0]);
    return refuse(res);
  }

  // A Yealink asks for its *boot* file first, and downloads only the
  // configuration files that boot file names.
  //
  // This is the whole of a failure that looked like nothing at all: the file
  // name is matched on the twelve hex digits in it, so `<mac>.boot` found the
  // right handset and was answered with the *configuration*. The phone read
  // that as a boot file, found no `include` statements in it, and therefore
  // downloaded no configuration -- having reached the portal, been answered
  // 200, and applied nothing. Reported as "reached out on a factory reset but
  // it never grabbed the file", and from this side it looked like a healthy
  // serve.
  //
  // So a request for a boot file gets a boot file, pointing at the name this
  // device's template actually generates.
  if (/\.boot$/i.test(file)) {
    record({
      req,
      action: 'provisioning.boot_served',
      tenantId: tenant.id,
      deviceId: device.id,
      detail: { file, includes: result.filename },
    });
    // Deliberately not recorded as a fetch, and deliberately does not close
    // the window. The phone has been told where its configuration is and has
    // not yet asked for it -- so "last fetched" would be a lie, and a window
    // consumed here would refuse the request that matters, which is the next
    // one. A boot file served with the config never collected is a real state
    // and worth being able to see.
    return res
      .type('text/plain')
      .set('cache-control', 'no-store, no-cache, must-revalidate, private')
      .send(bootFile(result.filename, device.label));
  }

  // Served under whatever name was asked for rather than the name the template
  // would generate: some phones ask for a general file first and their own
  // second, and answering a request with a different file name is how a
  // provisioning server ends up serving one handset's config to another.
  // The window is no longer touched. It used to be closed here, on the first
  // successful fetch, which was what made a URL handing out SIP passwords safe
  // to leave reachable -- one phone, one file, one chance. Nothing is gated on
  // it now, so clearing it would only make the Open button's own display lie
  // about a handset that had just been served.
  db.prepare(
    `UPDATE devices
        SET provisioned_at = datetime('now'), provisioned_ip = ?, provisioned_agent = ?,
            refused_at = NULL, refused_reason = ''
      WHERE id = ?`,
  ).run(
    req.ip || '',
    String(req.get('user-agent') ?? '').slice(0, 200),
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
