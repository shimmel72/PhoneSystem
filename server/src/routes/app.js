import { Router } from 'express';

import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import { HttpError, wrap } from '../lib/http.js';
import { decrypt } from '../lib/secrets.js';
import { registrarHost, websocketUri } from '../lib/sip.js';
import { isPhoneAccount } from '../middleware/auth.js';

export const router = Router();

/**
 * What the mobile softphone needs that the portal does not.
 *
 * A desk phone gets its settings from a provisioning file it fetches by MAC
 * address. An app has no MAC and no provisioning URL -- it has a person typing
 * an email address -- so the equivalent step has to happen over the API, after
 * the sign-in that /auth/app/login already provides.
 *
 * That is the whole of this file: one endpoint that turns "I am signed in" into
 * "here is the line I am allowed to register as".
 */

/**
 * A phone account, holding a token issued by the app door.
 *
 * Both halves matter. The account kind stops a portal login from registering as
 * a handset; the audience stops a portal *token* from being replayed here,
 * which is the more interesting case -- an administrator's session is
 * legitimate and should still not be able to ask for somebody's SIP password.
 */
function requireAppSession(req, _res, next) {
  if (!isPhoneAccount(req.user)) {
    return next(new HttpError(403, 'This is a portal login, not a phone account.'));
  }
  if (req.tokenAudience !== 'app') {
    return next(new HttpError(403, 'This session was not issued to the app.'));
  }
  next();
}

/**
 * ICE servers for the app's WebRTC stack.
 *
 * STUN alone is not enough and the omission is worth being loud about: mobile
 * networks sit behind carrier-grade NAT, so without a TURN relay a meaningful
 * share of calls connect and then carry no audio in one or both directions.
 * That reads as a codec or firewall fault and is neither.
 *
 * TURN_URL / TURN_USERNAME / TURN_PASSWORD configure it. Long-term credentials
 * are what coturn's `lt-cred-mech` expects.
 */
function iceServers() {
  const { host } = registrarHost();
  const servers = [];

  const stun = process.env.STUN_URL || (host ? `stun:${host}:3478` : '');
  if (stun) servers.push({ urls: stun });

  if (process.env.TURN_URL) {
    servers.push({
      urls: process.env.TURN_URL,
      username: process.env.TURN_USERNAME || '',
      credential: process.env.TURN_PASSWORD || '',
    });
  }
  return servers;
}

/**
 * The line this person registers as.
 *
 * A user may hold several devices -- a desk phone and a softphone are two
 * lines, one person -- so the app cannot simply take the first. It wants one
 * provisioned for WebSocket, because that is the only transport it can speak,
 * and a desk phone's TLS line would hand it a URI it cannot open.
 *
 * Ordered so an explicitly mobile line wins over a generic softphone, and a
 * disabled device is never offered at all.
 */
function lineFor(userId) {
  return db
    .prepare(
      `SELECT d.*, e.number AS extension_number, t.id AS tenant_id, t.name AS tenant_name
         FROM devices d
         LEFT JOIN extensions e ON e.id = d.extension_id
         JOIN tenants t ON t.id = d.tenant_id
        WHERE d.user_id = ?
          AND d.status = 'active'
          AND d.transport = 'transport-wss'
        ORDER BY CASE d.kind WHEN 'mobile' THEN 0 WHEN 'softphone' THEN 1 ELSE 2 END,
                 d.id
        LIMIT 1`,
    )
    .get(userId);
}

/**
 * GET /api/app/sip-credentials
 *
 * Everything the softphone needs to register, in one call. The SIP password is
 * decrypted here for the same reason sync-asterisk.mjs decrypts it when writing
 * pjsip.d: the credential is stored encrypted at rest, and both the switch and
 * the phone need the plaintext to complete a digest exchange.
 */
router.get(
  '/sip-credentials',
  requireAppSession,
  wrap(async (req, res) => {
    const { host } = registrarHost();
    // Told apart deliberately. "Not configured" is an operator's problem and
    // "no line" is an administrator's, and a single message for both sends
    // whoever reads it to the wrong place.
    if (!host) {
      throw new HttpError(503, 'This switch has no registrar hostname configured.');
    }

    const ws = websocketUri();
    const line = lineFor(req.user.id);
    if (!line) {
      throw new HttpError(
        404,
        'No mobile line is assigned to this account. An administrator adds one as a ' +
          'device of kind "mobile" on the WebSocket transport.',
      );
    }

    audit(req, { action: 'app.sip_credentials', entity: 'device', entityId: line.id });

    res.json({
      data: {
        domain: host,
        username: line.sip_username,
        password: decrypt(line.sip_password),
        uri: `sip:${line.sip_username}@${host}`,
        ws_uri: ws,
        display_name: line.label || req.user.name || line.sip_username,
        // Short enough that a phone coming back onto the network re-registers
        // promptly, long enough not to be a wakeup every minute.
        register_expires: 300,
        ice_servers: iceServers(),
        // Not a preference the app may override: the endpoint is generated
        // with webrtc=yes, so the switch will not complete a call without it.
        srtp: true,
        outbound_proxy: null,
        extension: line.extension_number ?? null,
        tenant: { id: line.tenant_id, name: line.tenant_name },
      },
    });
  }),
);
