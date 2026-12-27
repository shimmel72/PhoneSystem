import { Router } from 'express';
import { z } from 'zod';
import { requireRole } from '../middleware/auth.js';
import { wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { saveShipping, shippingState, targetOf, testShipping } from '../services/log-shipping.js';

/** Where a copy of the activity log is sent. The platform's super administrators only: it is every account's. */
export const router = Router();
router.use(requireRole('super_admin'));

const schema = z.object({
  on: z.boolean().optional().default(false),
  kind: z.enum(['https', 'syslog']).default('https'),
  url: z.string().trim().max(500).default(''),
  header: z.string().trim().max(60).default('Authorization'),
  secret: z.string().trim().max(2000).default(''),
  format: z.enum(['ndjson', 'json']).default('ndjson'),
  host: z.string().trim().max(253).default(''),
  port: z.coerce.number().int().min(1).max(65535).default(6514),
  certificate: z.string().trim().max(20_000).default(''),
  from: z.enum(['now', 'beginning', 'resume']).optional(),
});

router.get('/', wrap(async (_req, res) => {
  res.json({ data: shippingState() });
}));

router.put('/', wrap(async (req, res) => {
  const body = parse(schema, req.body ?? {});
  const state = saveShipping(body, req.user.email);
  audit(req, {
    action: state.on ? 'log_shipping.turned_on' : 'log_shipping.turned_off', entity: 'log_shipping',
    detail: state.on ? { to: targetOf(state), from: body.from ?? 'unchanged' } : {},
  });
  res.json({ data: state });
}));

router.post('/test', wrap(async (req, res) => {
  const body = parse(schema, req.body ?? {});
  await testShipping(body, req.user.email);
  audit(req, { action: 'log_shipping.tested', entity: 'log_shipping', detail: { to: targetOf(body) } });
  res.json({ ok: true });
}));
