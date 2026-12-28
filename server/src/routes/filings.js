import { Router } from 'express';
import { z } from 'zod';
import { requireRole } from '../middleware/auth.js';
import { HttpError, parse, wrap } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import {
  USER_MINUTES, addFiling, addOutage, byState, changeFiling, changeOutage, inService, listFilings, listOutages, listSubscriberCounts,
  markFiled, outagesCsv, removeFiling, removeOutage, subscribersAsOf, subscribersCsv,
} from '../services/filings.js';

/**
 * The operator's filing dates, outage log and lines by state
 * (services/filings.js). The operator's alone: it reads every account.
 */
export const router = Router();
router.use(requireRole('super_admin'));

const real = (v) => {
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a date').refine(real, 'That is not a date');
const link = z.string().trim().max(500).refine((v) => !v || /^https:\/\/[^\s"'<>]+$/i.test(v), 'A web address starts with https://');
const every = z.coerce.number().int().refine((n) => [0, 1, 3, 6, 12, 24].includes(n), 'Choose how often');
const by = (req) => ({ by: req.user.email });

router.get(
  '/',
  wrap(async (_req, res) => {
    const rows = subscribersAsOf(null);
    res.json({
      data: {
        filings: listFilings(),
        outages: listOutages(),
        user_minutes: USER_MINUTES,
        in_service: inService(),
        states: byState(rows),
        counts: listSubscriberCounts(),
      },
    });
  }),
);

// ---------------------------------------------------------------- dates ---

router.post(
  '/dates',
  wrap(async (req, res) => {
    const body = parse(
      z.object({ name: z.string().trim().min(1, 'Required').max(120), note: z.string().trim().max(500).optional(), link: link.optional(), due_on: day, every_months: every }),
      req.body ?? {},
    );
    const row = addFiling(body, by(req));
    audit(req, { action: 'filing.added', entity: 'filing', entityId: row.id, detail: { name: row.name, due_on: row.due_on, every_months: row.every_months } });
    res.status(201).json({ data: row });
  }),
);

router.patch(
  '/dates/:id',
  wrap(async (req, res) => {
    const body = parse(
      z.object({
        name: z.string().trim().min(1, 'Required').max(120).optional(),
        note: z.string().trim().max(500).optional(),
        link: link.optional(),
        due_on: day.optional(),
        every_months: every.optional(),
        status: z.enum(['confirmed', 'not_ours', 'suggested']).optional(),
      }),
      req.body ?? {},
    );
    const row = changeFiling(req.params.id, body, by(req));
    audit(req, { action: `filing.${row.status}`, entity: 'filing', entityId: row.id, detail: { name: row.name, due_on: row.due_on, every_months: row.every_months } });
    res.json({ data: row });
  }),
);

router.post(
  '/dates/:id/filed',
  wrap(async (req, res) => {
    const body = parse(z.object({ filed_on: day, reference: z.string().trim().max(200).optional(), next_due_on: day.nullable().optional() }), req.body ?? {});
    const row = markFiled(req.params.id, body, by(req));
    audit(req, { action: 'filing.filed', entity: 'filing', entityId: row.id, detail: { name: row.name, filed_on: body.filed_on, reference: body.reference ?? '', next_due_on: row.due_on } });
    res.json({ data: row });
  }),
);

router.delete(
  '/dates/:id',
  wrap(async (req, res) => {
    const row = removeFiling(req.params.id);
    audit(req, { action: 'filing.removed', entity: 'filing', entityId: row.id, detail: { name: row.name } });
    res.json({ data: { ok: true } });
  }),
);

// -------------------------------------------------------------- outages ---

// The page sends UTC. Stored the way every other time here is.
const at = z.string().refine((v) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/.test(v) && !Number.isNaN(Date.parse(v)), 'Enter a date and time')
  .transform((v) => new Date(v).toISOString().replace('T', ' ').slice(0, 19));
const count = z.coerce.number().int().min(0).max(10_000_000);
const outage = {
  started_at: at,
  discovered_at: at.nullable().optional(),
  ended_at: at.nullable().optional(),
  what: z.string().trim().min(1, 'Required').max(2000),
  cause: z.string().trim().max(2000).optional(),
  lines: count.optional(),
  numbers: count.optional(),
  complete_loss: z.boolean().optional(),
  affected_911: z.enum(['yes', 'no', 'unknown']).optional(),
  told: z.string().trim().max(2000).optional(),
};

router.post(
  '/outages',
  wrap(async (req, res) => {
    const row = addOutage(parse(z.object(outage), req.body ?? {}), by(req));
    audit(req, { action: 'outage.added', entity: 'outage', entityId: row.id, detail: row });
    res.status(201).json({ data: row });
  }),
);

router.patch(
  '/outages/:id',
  wrap(async (req, res) => {
    const { before, after } = changeOutage(req.params.id, parse(z.object(outage).partial(), req.body ?? {}), by(req));
    // Both sides whole: this is a record somebody may be asked about, and
    // what it said before it was corrected is part of it.
    audit(req, { action: 'outage.changed', entity: 'outage', entityId: after.id, detail: { before, after } });
    res.json({ data: after });
  }),
);

router.delete(
  '/outages/:id',
  wrap(async (req, res) => {
    const row = removeOutage(req.params.id);
    audit(req, { action: 'outage.removed', entity: 'outage', entityId: row.id, detail: row });
    res.json({ data: { ok: true } });
  }),
);

const csv = (res, name, text) => res.type('text/csv; charset=utf-8').set('content-disposition', `attachment; filename="${name}"`).send(text);

router.get(
  '/outages.csv',
  wrap(async (req, res) => {
    const rows = listOutages();
    audit(req, { action: 'outage.exported', entity: 'outage', detail: { rows: rows.length } });
    csv(res, 'outages.csv', outagesCsv(rows));
  }),
);

router.get(
  '/subscribers.csv',
  wrap(async (req, res) => {
    const asOf = String(req.query.as_of ?? '');
    if (asOf && !day.safeParse(asOf).success) throw new HttpError(422, 'That is not a date');
    const rows = subscribersAsOf(asOf || null);
    audit(req, { action: 'subscribers.exported', entity: 'platform', detail: { as_of: asOf || 'now', rows: rows.length } });
    csv(res, `subscribers-by-state-${asOf || new Date().toISOString().slice(0, 10)}.csv`, subscribersCsv(rows));
  }),
);
