import { Router } from 'express';
import { db } from '../db/index.js';
import { decideFetch, decidePhonebook, macIn, mayCarryPassword } from '../services/provisioning-access.js';
import { noteFetched } from '../lib/transport-stage.js';
import { PROGRAM, redeemSetupCode } from '../lib/setup-code.js';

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
 *
 * The rules themselves are in services/provisioning-access.js, because a
 * rehearsal asks them too: services/virtual-phone.js reports what a phone
 * would be given without anything being recorded as a visit. What is left here
 * is what only a real request has: the scheme it arrived on, the answer it is
 * sent, and the marks it leaves behind.
 */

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
  if (mayCarryPassword(requestScheme(req))) return true;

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
        would_serve: mayCarryPassword(scheme),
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

/**
 * The address inside a softphone's set-up picture (lib/setup-code.js).
 *
 * Here rather than under /api because it is the same kind of thing as the
 * rest of this file: a phone with no session fetching a file with its password
 * in it, through the same throttle and the same rule about encryption. "app"
 * can never be an account's token, which is 32 hex characters.
 *
 * Answered only to the program it is for. A phone's ordinary camera opens the
 * address in a browser, and a chat fetches it to draw a preview; either would
 * use the code up and one of them would show the password on the screen. They
 * get a page that says what to do, the same page for a good code and a bad
 * one, and the code is still good afterwards.
 */
router.get('/app/:code', (req, res) => {
  res.set('cache-control', 'no-store, no-cache, must-revalidate, private');
  if (!assertEncrypted(req, res)) return undefined;
  const agent = String(req.get('user-agent') ?? '');
  // The app names itself; newer ones also say what they came for; and a
  // Linphone that asks while it is still starting gives its name as "Unknown".
  const asked = Boolean(req.get('x-linphone-provisioning')) || /linphone/i.test(agent) || agent === 'Unknown';
  if (!asked || req.method !== 'GET') {
    return res.status(200).type('text/html').send(
      '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
        '<meta name="robots" content="noindex"><title>Set up your softphone</title>' +
        '<body style="font:17px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem">' +
        `<h1 style="font-size:1.4rem">Open this in ${PROGRAM}</h1>` +
        `<p>This code sets up the ${PROGRAM} app, and a web browser cannot use it. Install ${PROGRAM}, open it, ` +
        'choose <b>Scan QR code</b> on its first screen, and point it at the picture again. On a computer, choose ' +
        '<b>Provisioning link</b> instead and paste this address.</p>' +
        '<p>The code has not been used up by opening this page.</p></body></html>\n',
    );
  }

  const answer = redeemSetupCode(req.params.code, { ip: req.ip, agent });
  if (!answer) {
    // No word on which: used, too old, or never made.
    return res.status(404).type('text/plain').send('This code does not work any more. Make a new one in the portal.\n');
  }
  record({
    req,
    action: 'device.setup_code_used',
    tenantId: answer.device.tenant_id,
    deviceId: answer.device.id,
    detail: { label: answer.device.label },
  });
  return res.type('application/xml').send(answer.body);
});

/**
 * The company directory, read by a phone that has it in its settings.
 *
 * Its own address and not a file name beside the settings, because any name
 * with a phone's MAC in it has always been answered with that phone's settings.
 * GET, and POST as well: Snom's own page says its phones ask with a POST, and
 * the release that changed that is newer than most of the phones.
 */
const phonebook = (req, res) => {
  if (!assertEncrypted(req, res)) return undefined;
  const { token, mac, key } = req.params;
  const answer = decidePhonebook({ token, mac, key, query: req.query, visitor: true });
  if (answer.read) noteRead(answer.read);
  return send(res, answer);
};
router.get('/:token/:mac/:key/phonebook.xml', phonebook);
router.post('/:token/:mac/:key/phonebook.xml', phonebook);

/** That a phone read the list, for the screen that says how many have. */
function noteRead(deviceId) {
  try {
    db.prepare(`UPDATE devices SET phonebook_at = datetime('now') WHERE id = ?`).run(deviceId);
  } catch (err) {
    console.error('[provisioning] could not note a directory read', err.message);
  }
}

function send(res, answer) {
  res.status(answer.status);
  for (const [name, value] of answer.headers) {
    // Through Express's own type(), which adds the charset a phone has always
    // been sent.
    if (name === 'content-type') res.type(value);
    else res.set(name, value);
  }
  return res.send(answer.body);
}

router.get('/:token/:file', (req, res) => {
  if (!assertEncrypted(req, res)) return;

  const { token, file } = req.params;
  const agent = String(req.get('user-agent') ?? '').slice(0, 200);
  const answer = decideFetch({ token, file, authorization: req.get('authorization'), visitor: true, agent });

  // What the visit leaves behind, before the answer goes out.
  //
  // A configuration served is the one thing that counts as a fetch, and it
  // clears whatever refusal was on the row. The window is no longer touched.
  // It used to be closed here, on the first successful fetch, which was what
  // made a URL handing out SIP passwords safe to leave reachable -- one phone,
  // one file, one chance. Nothing is gated on it now, so clearing it would only
  // make the Open button's own display lie about a handset that had just been
  // served.
  if (answer.fetched) {
    db.prepare(
      `UPDATE devices
          SET provisioned_at = datetime('now'), provisioned_ip = ?, provisioned_agent = ?,
              refused_at = NULL, refused_reason = ''
        WHERE id = ?`,
    ).run(
      req.ip || '',
      agent,
      answer.fetched,
    );
    noteFetched(answer.fetched, answer.result?.stage);
  }
  if (answer.audit) record({ req, ...answer.audit });
  if (answer.refusal) noteRefusal(answer.refusal.deviceId, answer.refusal.reason);
  if (answer.read) noteRead(answer.read);
  return send(res, answer);
});
