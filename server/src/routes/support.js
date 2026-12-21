import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import { leaderOnly } from '../lib/cluster.js';
import { z } from 'zod';
import { db } from '../db/index.js';
import { requireRole } from '../middleware/auth.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { platformSetting, setPlatformSetting } from '../lib/platform-settings.js';
import {
  addMessage, createRequest, forCustomer, listArticles, publicStatus, readArticle, recordStatusSample, requestWithMessages,
  statusPageOn, uptime,
} from '../services/support.js';

/**
 * Support requests and help articles (signed in), and the public status
 * page (`publicRouter`, no session, and a 404 until the operator turns it
 * on).
 */
export const router = Router();
export const publicRouter = Router();

const SERVER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const statusOpts = () => ({ env: process.env, serverDir: SERVER_DIR });

const isStaff = (req) => !req.scope.isCustomer;

/** A request the caller may see: their account's (only their own, for a plain user), or any in a staff member's scope. */
function visible(req, id) {
  const request = requestWithMessages(id);
  const denied = new HttpError(404, 'Support request not found');
  if (req.scope.isCustomer) {
    if (request.tenant_id !== req.scope.tenantId) throw denied;
    if (req.user.role === 'customer_user' && request.user_id !== req.user.id) throw denied;
    return request;
  }
  try {
    req.scope.assertTenant(request.tenant_id);
  } catch {
    throw denied;
  }
  return request;
}

router.get(
  '/requests',
  wrap(async (req, res) => {
    const status = String(req.query.status ?? '');
    const where = [];
    const params = [];
    if (req.scope.isCustomer) {
      where.push('s.tenant_id = ?');
      params.push(req.scope.tenantId);
      if (req.user.role === 'customer_user') {
        where.push('s.user_id = ?');
        params.push(req.user.id);
      }
    } else {
      const f = req.scope.tenantFilter('s.tenant_id');
      where.push(f.sql);
      params.push(...f.params);
    }
    if (['open', 'answered', 'closed'].includes(status)) {
      where.push('s.status = ?');
      params.push(status);
    }
    const rows = db
      .prepare(
        `SELECT s.*, t.name AS tenant_name FROM support_requests s LEFT JOIN tenants t ON t.id = s.tenant_id
          ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY CASE s.status WHEN 'open' THEN 0 WHEN 'answered' THEN 1 ELSE 2 END, s.updated_at DESC LIMIT 500`,
      )
      .all(...params);
    res.json({ data: rows });
  }),
);

router.post(
  '/requests',
  wrap(async (req, res) => {
    if (!req.scope.isCustomer) {
      throw new HttpError(403, 'Support requests are opened by customers. Answer them from the queue.');
    }
    const tenant = req.scope.resolveTenant(req);
    const body = parse(
      z.object({
        subject: z.string().trim().min(3, 'Say in a few words what it is about').max(160),
        body: z.string().trim().min(5, 'Describe what happened').max(10_000),
        page: z.string().max(300).optional(),
      }),
      req.body ?? {},
      { verbatim: ['body'] },
    );
    const request = createRequest({ tenant, user: req.user, subject: body.subject, body: body.body, page: body.page });
    audit(req, { action: 'support.requested', entity: 'support_request', entityId: request.id, tenantId: tenant.id, detail: { subject: body.subject, page: body.page ?? '' } });
    res.status(201).json({ data: request });
  }),
);

router.get(
  '/requests/:id',
  wrap(async (req, res) => {
    const request = visible(req, req.params.id);
    res.json({ data: req.scope.isCustomer ? forCustomer(request) : request });
  }),
);

router.post(
  '/requests/:id/messages',
  wrap(async (req, res) => {
    const request = visible(req, req.params.id);
    const body = parse(z.object({ body: z.string().trim().min(1, 'Write a reply').max(10_000) }), req.body ?? {}, { verbatim: ['body'] });
    const author = isStaff(req) ? 'staff' : 'customer';
    const updated = addMessage({ request, author, user: req.user, body: body.body });
    audit(req, { action: author === 'staff' ? 'support.answered' : 'support.followed_up', entity: 'support_request', entityId: request.id, tenantId: request.tenant_id });
    res.status(201).json({ data: updated });
  }),
);

router.patch(
  '/requests/:id',
  requireRole('reseller_tech'),
  wrap(async (req, res) => {
    const request = visible(req, req.params.id);
    const { status } = parse(z.object({ status: z.enum(['open', 'answered', 'closed']) }), req.body ?? {});
    db.prepare("UPDATE support_requests SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, request.id);
    audit(req, { action: 'support.status_changed', entity: 'support_request', entityId: request.id, tenantId: request.tenant_id, detail: { from: request.status, to: status } });
    res.json({ data: requestWithMessages(request.id) });
  }),
);


router.get(
  '/articles',
  wrap(async (_req, res) => res.json({ data: listArticles() })),
);

router.get(
  '/articles/:slug',
  wrap(async (req, res) => {
    const article = readArticle(req.params.slug);
    if (!article) throw new HttpError(404, 'No such help article');
    res.json({ data: article });
  }),
);

// --------------------------------------------------- operator settings ---

const settingsState = () => ({
  support_email: platformSetting('support_email'),
  status_page_enabled: statusPageOn(),
});

router.get(
  '/settings',
  requireRole('super_admin'),
  wrap(async (_req, res) => res.json({ data: settingsState() })),
);

router.put(
  '/settings',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const body = parse(
      z.object({
        support_email: z.string().max(300).optional(),
        status_page_enabled: z.boolean().optional(),
      }),
      req.body ?? {},
    );
    if (body.support_email !== undefined) {
      const list = body.support_email.split(',').map((s) => s.trim()).filter(Boolean);
      if (list.some((a) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a))) {
        throw new HttpError(422, 'Validation failed', { support_email: 'One or more addresses, separated by commas' });
      }
      setPlatformSetting('support_email', list.join(', '), req.user.email);
    }
    if (body.status_page_enabled !== undefined) {
      setPlatformSetting('status_page_enabled', body.status_page_enabled ? '1' : '', req.user.email);
      if (body.status_page_enabled) recordStatusSample(statusOpts());
    }
    audit(req, { action: 'support.settings_updated', entity: 'platform', detail: body });
    res.json({ data: settingsState() });
  }),
);

// ----------------------------------------------------------- status page ---

publicRouter.get(
  '/',
  wrap(async (_req, res) => {
    if (!statusPageOn()) throw new HttpError(404, 'There is no public status page here.');
    recordStatusSample(statusOpts());
    res.set('Cache-Control', 'no-cache');
    res.json({ data: { ...publicStatus(statusOpts()), uptime: uptime() } });
  }),
);

/** Called on a timer from index.js, so the uptime record does not depend on anybody looking. */
export function startStatusRecorder() {
  // On the leader only: two nodes would each write the same five minutes.
  const record = leaderOnly('status-samples', async () => recordStatusSample(statusOpts()));
  const timer = setInterval(() => {
    record().catch((err) => console.error(`[status] ${err.message}`));
  }, 5 * 60_000);
  timer.unref?.();
  return timer;
}
