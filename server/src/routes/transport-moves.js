import { Router } from 'express';
import { z } from 'zod';
import { HttpError, parse, wrap } from '../lib/http.js';
import { LIMITS, overview, putBack, startMoves, stopMoves } from '../services/transport-move.js';

export const router = Router();

/**
 * Moving an account's phones to an encrypted connection, at
 * /api/provisioning/transport-moves. What is done and in what order is in
 * services/transport-move.js; what is here is who may ask: whoever may change
 * the account's devices, which is its administrators and the staff above them.
 */
router.use((req, _res, next) => {
  if (req.user.role === 'customer_user') return next(new HttpError(403, 'Only account administrators can change how phones connect'));
  return next();
});

router.get('/', wrap(async (req, res) => res.json({ data: await overview(req.scope.resolveTenant(req)) })));

router.post(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    const { device_ids: ids } = parse(z.object({ device_ids: z.array(z.coerce.number().int().positive()).min(1).max(500) }), req.body);
    const started = await startMoves(req, tenant, [...new Set(ids)]);
    res.status(202).json({ data: { started, at_once: LIMITS.at_once } });
  }),
);

router.post('/stop', wrap(async (req, res) => res.json({ data: { stopped: stopMoves(req, req.scope.resolveTenant(req)) } })));

router.post(
  '/:id/put-back',
  wrap(async (req, res) => {
    putBack(req, req.scope.resolveTenant(req), Number(req.params.id));
    res.json({ data: { ok: true } });
  }),
);
