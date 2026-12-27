import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/index.js';
import { requireCapability, requireRole } from '../middleware/auth.js';
import { throttle } from '../middleware/throttle.js';
import { HttpError, wrap, parse, signInPassword } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { statementWithLines } from '../services/reseller-payouts.js';
import {
  accountNumber, cancelHeldDetails, detailsInForce, heldDetails, savePayoutDetails, shownDetails,
} from '../services/reseller-payout-details.js';
import { noticeOfChange, noticesFor, runResellerNotices, statementAddresses } from '../services/reseller-notices.js';
import { openTaxForm, removeTaxForm, storeTaxForm, taxFormsFor } from '../services/reseller-tax-forms.js';
import {
  recordSigned, resellerExport, signedAgreements, statementCsv, statementPdf, wholesaleCsv, wholesalePdf, wholesaleStatement,
} from '../services/reseller-programme.js';

/**
 * The reseller programme's records: agreements signed, payout statements to
 * download, the monthly wholesale statement, and where each reseller's money
 * is sent.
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

const signedOn = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'The date it was signed')
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v, 'Not a real date');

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
        signed_on: signedOn,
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

// ------------------------------------------- where the money goes, and tax ---

/**
 * Bank details and tax numbers: the operator's, and the reseller's own
 * administrators'. Not a technician's, whatever pricing access they were
 * given -- that is for quoting, and this is where the money is sent.
 */
const ownersOnly = requireCapability('manage_staff');

/**
 * For the routes that show a whole account or tax number. A signed-in screen
 * left open, or a stolen session, is not enough to read one: the password is
 * asked for each time, and a wrong one is written down. The limit is room to
 * pay everybody at the end of a month, and none to guess with.
 * 422 rather than 401, which the portal takes for a session that ended.
 */
const askedAgain = throttle({ name: 'password-again', limit: 60, windowMs: 60 * 60_000, keyBy: (req) => `staff-${req.user.id}` });
function passwordAgain(req, action, entityId) {
  const { password } = parse(z.object({ password: z.string().min(1, 'Your password') }), req.body ?? {}, signInPassword);
  if (bcrypt.compareSync(password, req.user.password_hash)) return;
  audit(req, { action, entity: 'reseller', entityId, detail: { refused: 'wrong password' } });
  throw new HttpError(422, 'That password is not right.', { password: 'That password is not right' });
}

/** Everything the page shows about where one reseller is paid. */
function moneyOf(r) {
  const held = heldDetails(r.id);
  return {
    details: shownDetails(detailsInForce(r.id)),
    held: held ? { ...shownDetails(held), told: noticesFor('payout_details', held.id) } : null,
    tax_forms: taxFormsFor(r.id),
    statement_emails: { on: Boolean(r.statement_emails_since), since: r.statement_emails_since ?? null, to: statementAddresses(r.id, r.support_email) },
    house: Boolean(r.house),
  };
}

router.get(
  '/:resellerId/money',
  ownersOnly,
  wrap(async (req, res) => {
    res.set('cache-control', 'private, no-store').json({ data: moneyOf(ownReseller(req, req.params.resellerId)) });
  }),
);

/**
 * Changes where payouts are sent. Audited with the last four digits, and
 * everybody who heard about payouts before the change is emailed, now.
 */
router.put(
  '/:resellerId/payout-details',
  ownersOnly,
  wrap(async (req, res) => {
    const r = ownReseller(req, req.params.resellerId);
    if (r.house) throw new HttpError(409, `${r.name} is your own direct sales, so nothing is paid out to it`);
    const body = parse(
      z.object({
        method: z.enum(['ach', 'wire', 'check']),
        account_name: z.string().trim().min(2, 'The name on the account, or the payee').max(120),
        bank_name: z.string().max(120).optional(),
        account_type: z.enum(['checking', 'savings', '']).optional(),
        routing_number: z.string().max(30).optional(),
        account_number: z.string().max(50).optional(),
        mail_to: z.string().max(300).optional(),
        contact_email: z.string().trim().email('An email address that hears about payouts').max(200),
      }),
      req.body ?? {},
      { verbatim: ['mail_to'] },
    );
    const change = savePayoutDetails(r.id, body, { by: req.user.email, byPlatform: req.scope.isSuper });
    noticeOfChange(change);
    audit(req, {
      action: 'payout.details_changed',
      entity: 'reseller',
      entityId: r.id,
      detail: {
        method: change.row.method, account_name: change.row.account_name, last4: change.row.account_last4, contact_email: change.row.contact_email,
        was: change.replaces ? { method: change.replaces.method, last4: change.replaces.account_last4, contact_email: change.replaces.contact_email } : null,
        hold_until: change.row.hold_until,
      },
    });
    // Whatever the mail server says, the change is saved and on hold, and the
    // page shows who has not been told.
    await runResellerNotices().catch((err) => console.error(`[payouts] could not send the notice of a change: ${err.message}`));
    res.json({ data: moneyOf(r) });
  }),
);

router.delete(
  '/:resellerId/payout-details/held',
  ownersOnly,
  wrap(async (req, res) => {
    const r = ownReseller(req, req.params.resellerId);
    const row = cancelHeldDetails(r.id, req.user.email);
    audit(req, { action: 'payout.details_change_cancelled', entity: 'reseller', entityId: r.id, detail: { method: row.method, last4: row.account_last4, set_by: row.set_by } });
    res.json({ data: moneyOf(r) });
  }),
);

/** The whole account number, to pay into. */
router.post(
  '/:resellerId/payout-details/:detailsId/reveal',
  requireRole('super_admin'),
  askedAgain,
  wrap(async (req, res) => {
    const r = ownReseller(req, req.params.resellerId);
    passwordAgain(req, 'payout.account_number_refused', r.id);
    const { row, account_number } = accountNumber(r.id, req.params.detailsId);
    audit(req, { action: 'payout.account_number_shown', entity: 'reseller', entityId: r.id, detail: { method: row.method, last4: row.account_last4 } });
    res.set('cache-control', 'private, no-store').json({ data: { account_number } });
  }),
);

/** A W-9, or a W-8: the numbers off it and the signed form itself. */
router.post(
  '/:resellerId/tax-form',
  ownersOnly,
  wrap(async (req, res) => {
    const r = ownReseller(req, req.params.resellerId);
    const body = parse(
      z.object({
        kind: z.enum(['w9', 'w8']),
        legal_name: z.string().trim().min(2, 'The name on the form').max(160),
        id_type: z.enum(['ein', 'ssn', '']).optional(),
        tax_id: z.string().max(40).optional(),
        signed_on: signedOn,
        document: z.string().min(1, 'Choose the file to upload'),
        filename: z.string().max(200).optional(),
      }),
      req.body ?? {},
    );
    const buffer = Buffer.from(body.document.replace(/^data:[^,]*,/, ''), 'base64');
    const form = storeTaxForm(r.id, { ...body, buffer, by: req.user.email });
    audit(req, { action: 'reseller.tax_form_uploaded', entity: 'reseller', entityId: r.id, detail: { kind: form.kind, legal_name: form.legal_name, id_type: form.id_type, last4: form.tax_id_last4, signed_on: form.signed_on, bytes: form.bytes } });
    res.status(201).json({ data: form });
  }),
);

/**
 * The form itself, with the whole tax number. A POST because it carries a
 * password, and the file inside the answer because a download link could not.
 */
router.post(
  '/:resellerId/tax-form/:formId/open',
  requireRole('super_admin'),
  askedAgain,
  wrap(async (req, res) => {
    const r = ownReseller(req, req.params.resellerId);
    passwordAgain(req, 'reseller.tax_form_refused', r.id);
    const form = openTaxForm(r.id, req.params.formId);
    audit(req, { action: 'reseller.tax_form_opened', entity: 'reseller', entityId: r.id, detail: { kind: form.kind, last4: form.tax_id_last4, filename: form.filename } });
    res.set('cache-control', 'private, no-store').json({
      data: { tax_id: form.tax_id, filename: form.filename, content_type: form.content_type, document: form.buffer.toString('base64') },
    });
  }),
);

router.delete(
  '/:resellerId/tax-form/:formId',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const r = ownReseller(req, req.params.resellerId);
    const form = removeTaxForm(r.id, req.params.formId);
    audit(req, { action: 'reseller.tax_form_removed', entity: 'reseller', entityId: r.id, detail: { kind: form.kind, last4: form.tax_id_last4, filename: form.filename, signed_on: form.signed_on } });
    res.json({ data: moneyOf(r) });
  }),
);

/** Whether this reseller is emailed each statement, from the ones issued after it is turned on. */
router.put(
  '/:resellerId/statement-emails',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const r = ownReseller(req, req.params.resellerId);
    const { on } = parse(z.object({ on: z.boolean() }), req.body ?? {});
    if (Boolean(r.statement_emails_since) !== on) {
      db.prepare(`UPDATE resellers SET statement_emails_since = ${on ? "datetime('now')" : 'NULL'} WHERE id = ?`).run(r.id);
      audit(req, { action: on ? 'payout.statement_emails_on' : 'payout.statement_emails_off', entity: 'reseller', entityId: r.id });
    }
    res.json({ data: moneyOf(ownReseller(req, r.id)) });
  }),
);

/** The reseller's own records, as a zip of spreadsheets. */
router.get(
  '/:resellerId/export.zip',
  ownersOnly,
  wrap(async (req, res) => {
    const r = ownReseller(req, req.params.resellerId);
    const file = resellerExport(r.id);
    audit(req, { action: 'reseller.exported', entity: 'reseller', entityId: r.id, detail: { bytes: file.data.length } });
    res
      .type('application/zip')
      .set('content-disposition', `attachment; filename="${file.name}"`)
      .set('cache-control', 'no-store')
      .send(file.data);
  }),
);
