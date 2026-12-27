import { Router } from 'express';
import { z } from 'zod';
import { requireRole } from '../middleware/auth.js';
import { HttpError, parse, wrap } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { platformSetting, setPlatformSetting } from '../lib/platform-settings.js';
import {
  MONTH, comparisonCsv, comparisonReady, listComparisons, monthBefore, readComparison, startComparison,
} from '../services/carrier-comparison.js';

/**
 * Our call records against the carrier's (services/carrier-comparison.js).
 * The operator's alone: it is what the platform pays for every call.
 */
export const router = Router();
router.use(requireRole('super_admin'));

/** The months that may be compared: this one so far, and the twelve before. */
function months(now = new Date()) {
  const out = [];
  for (let k = 0; k <= 12; k += 1) {
    out.push(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - k, 1)).toISOString().slice(0, 7));
  }
  // On the 1st this month has no whole day yet.
  return now.getUTCDate() === 1 ? out.slice(1) : out;
}

router.get(
  '/',
  wrap(async (_req, res) => {
    const ready = comparisonReady();
    res.json({
      data: {
        ready: ready.ok,
        why_not: ready.why,
        automatic: platformSetting('carrier_comparison') !== '0',
        months: months(),
        suggested: monthBefore(),
        runs: listComparisons(),
      },
    });
  }),
);

router.post(
  '/',
  wrap(async (req, res) => {
    const { month } = parse(z.object({ month: z.string().regex(MONTH, 'Choose a month') }), req.body ?? {});
    if (!months().includes(month)) throw new HttpError(422, 'Choose this month or one of the twelve before it');
    const ready = comparisonReady();
    if (!ready.ok) throw new HttpError(409, ready.why);
    const run = startComparison(month, { by: req.user.email });
    if (!run.id) throw new HttpError(409, 'A comparison is already running. Wait for it to finish.');
    audit(req, { action: 'carrier_comparison.started', entity: 'carrier_comparison', entityId: run.id, detail: { month } });
    res.status(202).json({ data: { id: run.id } });
  }),
);

router.put(
  '/automatic',
  wrap(async (req, res) => {
    const { on } = parse(z.object({ on: z.boolean() }), req.body ?? {});
    setPlatformSetting('carrier_comparison', on ? '1' : '0', req.user.email);
    audit(req, { action: 'carrier_comparison.automatic', entity: 'platform', detail: { on } });
    res.json({ data: { automatic: on } });
  }),
);

const found = (id) => {
  const row = /^\d+$/.test(id) ? readComparison(id) : null;
  if (!row) throw new HttpError(404, 'That comparison is no longer kept. A newer one of the same month replaces it.');
  return row;
};

router.get('/:id', wrap(async (req, res) => { res.json({ data: found(req.params.id) }); }));

router.get(
  '/:id/calls.csv',
  wrap(async (req, res) => {
    const row = found(req.params.id);
    audit(req, { action: 'carrier_comparison.exported', entity: 'carrier_comparison', entityId: row.id, detail: { month: row.month } });
    res
      .type('text/csv; charset=utf-8')
      .set('content-disposition', `attachment; filename="call-differences-${row.month}.csv"`)
      .send(comparisonCsv(row.id));
  }),
);
