import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireCustomerAdmin } from './extensions.js';
import {
  KIND, NOTICE_VERSION, browserPhoneOf, browserPhoneConfig, claimForBrowser, eligibility, ensureBrowserPhone,
  noticeAccepted, switchOffBrowserPhones, switchSocketProblems,
} from '../lib/softphone.js';
import { websocketUri } from '../lib/sip.js';
import { switchCodecProblems } from '../lib/switch-codecs.js';
import { deviceEmergency } from '../services/e911.js';
import { personalPortalOn, personalPortalSql } from '../lib/personal-portal.js';

/**
 * The browser phone (lib/softphone.js).
 *
 *   GET  /softphone               the signed-in person's own browser phone
 *   POST /softphone/start         make it, or switch it back on, and connect
 *   POST /softphone/notice        accept the 911 notice before first use
 *   POST /softphone/browser       this is the browser it is connected in, or no longer is
 *   GET  /softphone/settings      an administrator's view: the account switch and each person
 *   PUT  /softphone/settings      switch it on or off for the account
 *   PUT  /softphone/people/:id    switch it on or off for one person
 *
 * The first four are about the person asking and nobody else: there is no
 * way to name another person's browser phone here, so one person can never be
 * handed another's credential.
 */
export const router = Router();

/** What the page shows about a browser phone, without its credential. */
function summary(device) {
  if (!device) return null;
  return {
    id: device.id,
    label: device.label,
    status: device.status,
    disabled_by: device.disabled_by,
    sip_username: device.sip_username,
    notice_accepted: noticeAccepted(device),
    emergency: deviceEmergency(device),
  };
}

router.get(
  '/',
  wrap(async (req, res) => {
    const ok = eligibility(req.user, req.user.tenant_id);
    const tenant = req.user.tenant_id
      ? db.prepare('SELECT softphone_enabled FROM tenants WHERE id = ?').get(req.user.tenant_id)
      : null;
    const person = db.prepare('SELECT softphone_enabled FROM users WHERE id = ?').get(req.user.id);
    const device = !req.user.is_staff && req.user.tenant_id ? browserPhoneOf(req.user.id, req.user.tenant_id) : null;
    res.json({
      data: {
        account_enabled: Boolean(tenant?.softphone_enabled),
        person_enabled: Boolean(person?.softphone_enabled),
        allowed: ok.allowed,
        reason: ok.reason,
        device: summary(device),
        // The credential only for a phone that is on and may be used. A
        // switched-off phone's password is no use to anybody and is not sent.
        config: ok.allowed && device?.status === 'active' ? browserPhoneConfig(req.user, device) : null,
      },
    });
  }),
);

router.post(
  '/start',
  wrap(async (req, res) => {
    const { device, created } = ensureBrowserPhone(req.user);
    if (created) {
      audit(req, {
        action: 'softphone.device_created',
        entity: 'device',
        entityId: device.id,
        tenantId: device.tenant_id,
        detail: { label: device.label, sip_username: device.sip_username },
      });
    }
    res.status(created ? 201 : 200).json({ data: { device: summary(device), config: browserPhoneConfig(req.user, device) } });
  }),
);

router.post(
  '/notice',
  wrap(async (req, res) => {
    const body = parse(z.object({ version: z.string().trim().max(40) }), req.body ?? {});
    if (body.version !== NOTICE_VERSION) {
      throw new HttpError(409, 'The 911 notice has changed since this page loaded. Reload the page and read it again.');
    }
    const device = req.user.tenant_id ? browserPhoneOf(req.user.id, req.user.tenant_id) : null;
    if (!device) throw new HttpError(404, 'You have no browser phone yet. Press Set up first.');
    db.prepare(`UPDATE devices SET webrtc_notice_at = datetime('now'), webrtc_notice_version = ? WHERE id = ?`).run(
      NOTICE_VERSION,
      device.id,
    );
    audit(req, {
      action: 'softphone.notice_accepted',
      entity: 'device',
      entityId: device.id,
      tenantId: device.tenant_id,
      detail: { version: NOTICE_VERSION },
    });
    res.json({ data: summary(db.prepare('SELECT * FROM devices WHERE id = ?').get(device.id)) });
  }),
);

router.post(
  '/browser',
  wrap(async (req, res) => {
    const body = parse(
      z.object({ browser: z.string().regex(/^[A-Za-z0-9-]{16,40}$/, 'That is not a browser this page made a name for.'), connected: z.boolean() }),
      req.body ?? {},
    );
    const device = !req.user.is_staff && req.user.tenant_id ? browserPhoneOf(req.user.id, req.user.tenant_id) : null;
    if (!device) throw new HttpError(404, 'You have no browser phone yet. Press Set up first.');
    if (body.connected && !eligibility(req.user, req.user.tenant_id).allowed) {
      throw new HttpError(403, 'The browser phone is switched off for you.');
    }
    if (claimForBrowser(device, body.browser, body.connected)) {
      audit(req, {
        action: body.connected ? 'softphone.connected' : 'softphone.disconnected',
        entity: 'device',
        entityId: device.id,
        tenantId: device.tenant_id,
        detail: { label: device.label },
      });
    }
    res.json({ data: { connected_here: body.connected } });
  }),
);

/** The account, for an administrator, with every person who could hold a browser phone. */
function settingsFor(tenantId) {
  const tenant = db.prepare('SELECT id, softphone_enabled FROM tenants WHERE id = ?').get(tenantId);
  const people = db
    .prepare(
      `SELECT u.id, u.name, u.email, u.softphone_enabled,
              (SELECT e.number FROM extensions e
                WHERE e.user_id = u.id AND e.tenant_id = u.tenant_id AND e.status = 'active'
                ORDER BY CAST(e.number AS INTEGER), e.id LIMIT 1) AS extension
         FROM users u JOIN tenants t ON t.id = u.tenant_id
        WHERE u.tenant_id = ? AND u.status = 'active'
          -- People who can sign in to the web: a phone account cannot, unless
          -- it has a web page of its own, so a browser phone switched on for
          -- it could never be used.
          AND (coalesce(u.account_kind, 'portal') != 'phone' OR ${personalPortalSql('u', 't')})
        ORDER BY u.name COLLATE NOCASE, u.id`,
    )
    .all(tenantId)
    .map((u) => {
      const device = browserPhoneOf(u.id, tenantId);
      return {
        id: u.id,
        name: u.name,
        email: u.email,
        extension: u.extension ?? null,
        enabled: Boolean(u.softphone_enabled),
        device: device
          ? {
              id: device.id,
              status: device.status,
              dispatchable: deviceEmergency(device).dispatchable,
              notice_accepted: noticeAccepted(device),
            }
          : null,
      };
    });
  return {
    enabled: Boolean(tenant.softphone_enabled),
    people,
    // Said to the administrator before anybody presses Connect: the switch
    // side is the platform operator's to set up, once, for every account.
    switch_problems: [
      ...(websocketUri() ? [] : ['No SIP server address is set on this platform (SIP_REGISTRAR_HOST), so a browser phone has nowhere to connect.']),
      ...switchSocketProblems(),
      ...switchCodecProblems(),
    ],
  };
}

router.get(
  '/settings',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    res.json({ data: settingsFor(tenant.id) });
  }),
);

router.put(
  '/settings',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const body = parse(z.object({ enabled: z.boolean() }), req.body ?? {});
    const was = Boolean(db.prepare('SELECT softphone_enabled FROM tenants WHERE id = ?').get(tenant.id).softphone_enabled);
    db.prepare('UPDATE tenants SET softphone_enabled = ? WHERE id = ?').run(body.enabled ? 1 : 0, tenant.id);
    // Off means off now, not at the next sign-in: every browser phone on the
    // account leaves the switch, so none can register or be rung.
    const switchedOff = body.enabled ? 0 : switchOffBrowserPhones(tenant.id);
    if (was !== body.enabled) {
      audit(req, {
        action: body.enabled ? 'softphone.enabled' : 'softphone.disabled',
        entity: 'tenant',
        entityId: tenant.id,
        tenantId: tenant.id,
        detail: { switched_off_phones: switchedOff },
      });
    }
    res.json({ data: settingsFor(tenant.id) });
  }),
);

router.put(
  '/people/:userId',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    requireCustomerAdmin(req);
    const body = parse(z.object({ enabled: z.boolean() }), req.body ?? {});
    const person = db
      .prepare('SELECT id, name, tenant_id, role, softphone_enabled, account_kind FROM users WHERE id = ? AND tenant_id = ?')
      .get(Number(req.params.userId), tenant.id);
    if (!person) throw new HttpError(404, 'That person is not on this account');
    if (body.enabled && person.account_kind === 'phone' && !personalPortalOn(person)) {
      throw new HttpError(422, `${person.name} has a phone account, which signs in to the desktop and mobile apps rather than the portal, so a browser phone would never be used. Their apps are their phone. Switch on their own web page first, under Settings → Calls, to give them one.`);
    }
    db.prepare('UPDATE users SET softphone_enabled = ? WHERE id = ?').run(body.enabled ? 1 : 0, person.id);
    const switchedOff = body.enabled ? 0 : switchOffBrowserPhones(tenant.id, person.id);
    if (Boolean(person.softphone_enabled) !== body.enabled) {
      audit(req, {
        action: body.enabled ? 'softphone.person_enabled' : 'softphone.person_disabled',
        entity: 'user',
        entityId: person.id,
        tenantId: tenant.id,
        detail: { name: person.name, switched_off_phones: switchedOff },
      });
    }
    res.json({ data: settingsFor(tenant.id) });
  }),
);

export { KIND };
