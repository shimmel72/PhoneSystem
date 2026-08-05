import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { requireRole } from '../middleware/auth.js';
import { wrap, parse, HttpError } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { asterisk, renderPjsipConf, renderDialplan } from '../services/asterisk.js';

export const router = Router();

/** PBX health. Everyone sees it; only the counts are scope-filtered. */
router.get(
  '/status',
  wrap(async (req, res) => {
    const pbx = asterisk();
    const status = await pbx.status();
    const ids = req.scope.isSuper ? null : req.scope.tenantIds();
    const channels = await pbx.listChannels(ids);
    res.json({
      data: {
        ...status,
        // Super admin sees the whole switch; others see their slice.
        active_channels: req.scope.isSuper ? status.active_channels : channels.length,
        scoped_channels: channels.length,
      },
    });
  }),
);

router.get(
  '/channels',
  wrap(async (req, res) => {
    const ids = req.scope.isSuper && !req.query.tenantId ? null : req.scope.tenantIds();
    let channels = await asterisk().listChannels(ids);
    if (req.query.tenantId) {
      const tenant = req.scope.assertTenant(req.query.tenantId);
      channels = channels.filter((c) => c.tenant_id === tenant.id);
    }
    res.json({ data: channels });
  }),
);

router.get(
  '/registrations',
  wrap(async (req, res) => {
    const ids = req.scope.isSuper && !req.query.tenantId ? null : req.scope.tenantIds();
    let regs = await asterisk().listRegistrations(ids);
    if (req.query.tenantId) {
      const tenant = req.scope.assertTenant(req.query.tenantId);
      regs = regs.filter((r) => r.tenant_id === tenant.id);
    }
    res.json({ data: regs });
  }),
);

/** Click-to-call. */
router.post(
  '/originate',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const body = parse(
      z.object({ from: z.string().min(2), to: z.string().min(2), tenant_id: z.coerce.number().optional() }),
      req.body,
    );
    const ext = db
      .prepare('SELECT * FROM extensions WHERE tenant_id=? AND number=?')
      .get(tenant.id, body.from);
    if (!ext) throw new HttpError(404, `Extension ${body.from} is not on this account`);

    const result = await asterisk().originate({ tenantId: tenant.id, from: body.from, to: body.to });
    audit(req, {
      action: 'call.originated',
      entity: 'extension',
      entityId: ext.id,
      tenantId: tenant.id,
      detail: body,
    });
    res.json({ data: result });
  }),
);

router.post(
  '/channels/:uniqueid/hangup',
  wrap(async (req, res) => {
    const channels = await asterisk().listChannels(req.scope.isSuper ? null : req.scope.tenantIds());
    const target = channels.find((c) => c.uniqueid === req.params.uniqueid);
    if (!target) throw new HttpError(404, 'Channel not found or not yours');
    const result = await asterisk().hangup(req.params.uniqueid);
    audit(req, { action: 'call.hangup', entity: 'channel', entityId: req.params.uniqueid, tenantId: target.tenant_id });
    res.json({ data: result });
  }),
);

router.post(
  '/reload',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const result = await asterisk().reload();
    audit(req, { action: 'asterisk.reload', entity: 'system' });
    res.json({ data: result });
  }),
);

/**
 * Generated Asterisk config. Useful for file-based deployments and for
 * showing a customer exactly what their settings produce.
 */
router.get(
  '/config/:kind',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    if (req.params.kind === 'pjsip') {
      // SIP secrets live in this output, so admins only.
      if (req.user.role === 'customer_user') throw new HttpError(403, 'Administrator access required');
      return res.type('text/plain').send(renderPjsipConf(tenant.id));
    }
    if (req.params.kind === 'dialplan') return res.type('text/plain').send(renderDialplan(tenant.id));
    throw new HttpError(404, 'Unknown config type -- try pjsip or dialplan');
  }),
);

/** Audit trail, scoped: platform-wide, reseller book, or one tenant. */
router.get(
  '/audit',
  wrap(async (req, res) => {
    const s = req.scope;
    let where = '1=1';
    const params = [];
    if (s.isReseller) {
      where = '(a.reseller_id = ? OR a.tenant_id IN (SELECT id FROM tenants WHERE reseller_id = ?))';
      params.push(s.resellerId, s.resellerId);
    } else if (s.isCustomer) {
      where = 'a.tenant_id = ?';
      params.push(s.tenantId);
    }
    if (req.query.tenantId) {
      s.assertTenant(req.query.tenantId);
      where += ' AND a.tenant_id = ?';
      params.push(Number(req.query.tenantId));
    }
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const rows = db
      .prepare(
        `SELECT a.*, t.name AS tenant_name FROM audit_log a
           LEFT JOIN tenants t ON t.id = a.tenant_id
          WHERE ${where} ORDER BY a.id DESC LIMIT ?`,
      )
      .all(...params, limit);
    res.json({ data: rows });
  }),
);
