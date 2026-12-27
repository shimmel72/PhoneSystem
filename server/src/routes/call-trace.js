import { Router } from 'express';
import { z } from 'zod';
import { requireRole } from '../middleware/auth.js';
import { wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { KEEP_DAYS, MAX_SECONDS, deleteTrace, readTrace, startTrace, stopTrace, traces } from '../services/call-trace.js';

/** Call traces: the platform's super administrators and nobody else. */
export const router = Router();
router.use(requireRole('super_admin'));

router.get('/', wrap(async (_req, res) => {
  res.json({ data: { traces: traces(), max_seconds: MAX_SECONDS, keep_days: KEEP_DAYS } });
}));

const asked = z.object({
  seconds: z.coerce.number().int().min(10, 'At least 10 seconds').max(MAX_SECONDS, 'At most 3 minutes'),
  packets: z.boolean().optional(),
  match: z.string().trim().max(40)
    .regex(/^[\w.@+*#-]*$/, 'An extension, a phone number or an address, with no spaces')
    .optional(),
});

router.post('/', wrap(async (req, res) => {
  const body = parse(asked, req.body ?? {});
  const row = startTrace({ seconds: body.seconds, packets: body.packets === true, match: body.match ?? '', by: req.user.email });
  audit(req, {
    action: 'call_trace.started', entity: 'call_trace', entityId: row.id,
    detail: { seconds: row.seconds, packets: Boolean(row.packets), only: row.wanted || 'every call' },
  });
  res.status(201).json({ data: row });
}));

router.post('/:id/stop', wrap(async (req, res) => {
  const row = stopTrace(req.params.id);
  audit(req, { action: 'call_trace.stopped', entity: 'call_trace', entityId: row.id });
  res.json({ ok: true });
}));

router.get('/:id', wrap(async (req, res) => {
  const row = readTrace(req.params.id);
  // Reading who called whom is itself recorded.
  audit(req, { action: 'call_trace.read', entity: 'call_trace', entityId: row.id });
  res.set('Cache-Control', 'no-store').json({ data: row });
}));

router.delete('/:id', wrap(async (req, res) => {
  const row = deleteTrace(req.params.id);
  audit(req, { action: 'call_trace.deleted', entity: 'call_trace', entityId: row.id });
  res.json({ ok: true });
}));
