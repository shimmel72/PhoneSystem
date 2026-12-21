import { Router } from 'express';
import { z } from 'zod';
import { requireCapability, requireRole } from '../middleware/auth.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { statementWithLines } from '../services/reseller-payouts.js';
import {
  recordSigned, signedAgreements, statementCsv, statementPdf, wholesaleCsv, wholesalePdf, wholesaleStatement,
} from '../services/reseller-programme.js';

/**
 * The reseller programme's records: agreements signed, payout statements to
 * download, and the monthly wholesale statement.
 *
 * Who sees what follows the payouts page: a reseller's own people with
 * pricing access see their own; the platform operator sees everyone's and is
 * the only one who records a signed agreement.
 */
export const router = Router();

/** A reseller the caller may look at, or 404 -- never "forbidden", which would say it exists. */
function ownReseller(req, id) {
  try {
    return req.scope.assertReseller(id);
  } catch {
    throw new HttpError(404, 'Reseller not found');
  }
}

router.get(
  '/:resellerId/agreements',
  requireCapability('pricing'),
  wrap(async (req, res) => {
    const r = ownReseller(req, req.params.resellerId);
    res.json({ data: signedAgreements(r.id) });
  }),
);

router.post(
  '/:resellerId/agreements',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const r = ownReseller(req, req.params.resellerId);
    const body = parse(
      z.object({
        agreement: z.string().min(1).max(80),
        version: z.string().trim().min(1, 'Which version they signed').max(60),
        signed_on: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, 'The date it was signed')
          .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v, 'Not a real date'),
        signed_by: z.string().trim().min(2, 'Who signed it for them').max(120),
        signed_title: z.string().max(120).optional(),
        notes: z.string().max(1000).optional(),
      }),
      req.body ?? {},
      { verbatim: ['notes'] },
    );
    const row = recordSigned(r.id, body, req.user.email);
    audit(req, { action: 'reseller.agreement_recorded', entity: 'reseller', entityId: r.id, detail: { agreement: row.agreement, version: row.version, signed_on: row.signed_on, signed_by: row.signed_by } });
    res.status(201).json({ data: row });
  }),
);

/** One payout statement, as CSV or PDF. */
router.get(
  '/statements/:id.:format(csv|pdf)',
  requireCapability('pricing'),
  wrap(async (req, res) => {
    let s;
    try {
      s = statementWithLines(req.params.id);
      req.scope.assertReseller(s.reseller_id);
    } catch {
      throw new HttpError(404, 'Statement not found');
    }
    audit(req, { action: 'payout.statement_downloaded', entity: 'reseller_statement', entityId: s.id, detail: { format: req.params.format } });
    if (req.params.format === 'csv') {
      return res
        .type('text/csv; charset=utf-8')
        .set('content-disposition', `attachment; filename="${s.number}.csv"`)
        .send(statementCsv(s.id));
    }
    res
      .type('application/pdf')
      .set('content-disposition', `attachment; filename="${s.number}.pdf"`)
      .send(await statementPdf(s.id));
  }),
);

/** What a wholesale reseller owes for a month, as data, CSV or PDF. */
router.get(
  '/:resellerId/wholesale',
  requireCapability('pricing'),
  wrap(async (req, res) => {
    const r = ownReseller(req, req.params.resellerId);
    const statement = wholesaleStatement(r.id, String(req.query.period ?? ''));
    const format = String(req.query.format ?? '');
    if (format === 'csv' || format === 'pdf') {
      audit(req, { action: 'reseller.wholesale_statement_downloaded', entity: 'reseller', entityId: r.id, detail: { period: statement.period, format } });
    }
    const name = `wholesale-${r.id}-${statement.period}`;
    if (format === 'csv') {
      return res.type('text/csv; charset=utf-8').set('content-disposition', `attachment; filename="${name}.csv"`).send(wholesaleCsv(statement));
    }
    if (format === 'pdf') {
      return res.type('application/pdf').set('content-disposition', `attachment; filename="${name}.pdf"`).send(await wholesalePdf(statement));
    }
    res.json({ data: statement });
  }),
);
