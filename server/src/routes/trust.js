import { Router } from 'express';
import { z } from 'zod';
import { requireRole } from '../middleware/auth.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { giveAccountTrunk } from '../services/account-trunk.js';
import { audit } from '../lib/audit.js';
import { csvRow } from '../lib/csv.js';
import { platformSetting, setPlatformSetting } from '../lib/platform-settings.js';
import {
  ID_TYPES, TRACEBACK_COLUMNS, addDno, pendingSignups, importDno, internationalHeld, kycFor, listDno, removeDno,
  saveKyc, setKycVerified, traceback, tracebackRow,
} from '../services/trust.js';
import { listUnusual, markLooked } from '../services/unusual-calls.js';

/**
 * Traceback, the do-not-originate list, and know-your-customer records.
 *
 * Traceback and the list are the platform operator's alone: a traceback
 * searches every account's calls, and the list decides what every account
 * may present. The know-your-customer record is on each account, and the
 * reseller staff who look after the account can fill it in; only platform
 * staff can mark it verified, because the verification is the platform's
 * answer when a carrier asks who its customer is.
 */
export const router = Router();

const who = (req) => req.user?.email ?? '';

/**
 * A time as the switch stores it, from what a date-time box sends:
 * 2026-12-20T14:05 or 2026-12-20 14:05:00 both become 2026-12-20 14:05:00.
 */
function switchTime(value, label) {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?/.exec(String(value ?? ''));
  if (!m) throw new HttpError(422, `Enter the ${label} as a date and time.`);
  // An end given to the minute takes in the whole of that minute: "to 23:59"
  // means up to midnight, not up to 23:59:00.
  return `${m[1]} ${m[2]}:${m[3] ?? (label === 'end' ? '59' : '00')}`;
}

function tracebackQuery(req) {
  const q = parse(
    z.object({
      number: z.string().max(40).optional().default(''),
      called: z.string().max(40).optional().default(''),
      from: z.string().max(40),
      to: z.string().max(40),
    }),
    req.query,
  );
  const from = switchTime(q.from, 'start');
  const to = switchTime(q.to, 'end');
  if (from > to) throw new HttpError(422, 'The start is after the end. Swap them and search again.');
  return { number: q.number, called: q.called, from, to };
}

router.get(
  '/traceback',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const query = tracebackQuery(req);
    const { calls, truncated, limit } = traceback(query);
    // Looking is recorded as well as exporting: a traceback reads every
    // account's call records, and who did that, and for what number, is
    // part of the evidence trail.
    audit(req, { action: 'traceback.searched', entity: 'platform', detail: { ...query, found: calls.length, truncated } });
    res.json({ data: { query, calls, truncated, limit } });
  }),
);

router.get(
  '/traceback.csv',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const query = tracebackQuery(req);
    const result = traceback(query);
    const calls = result.calls.map(tracebackRow);
    audit(req, { action: 'traceback.exported', entity: 'platform', detail: { ...query, found: calls.length, truncated: result.truncated } });
    const lines = [
      csvRow([`Traceback search: calling ${query.number || '(any)'}, called ${query.called || '(any)'}, ${query.from} to ${query.to} UTC`]),
      csvRow([`Exported ${new Date().toISOString()} by ${who(req)}`]),
      ...(result.truncated ? [csvRow([`Only the first ${result.limit} matching calls are listed: narrow the time window to see the rest.`])] : []),
      '',
      csvRow(TRACEBACK_COLUMNS.map(([, label]) => label)),
      ...calls.map((c) => csvRow(TRACEBACK_COLUMNS.map(([key]) => c[key]))),
    ];
    const stamp = query.from.slice(0, 10);
    res
      .type('text/csv; charset=utf-8')
      .set('content-disposition', `attachment; filename="traceback-${stamp}.csv"`)
      .send(lines.join('\r\n') + '\r\n');
  }),
);

// ----------------------------------------------------- unusual calling ---

router.get(
  '/unusual-calls',
  requireRole('super_admin'),
  wrap(async (_req, res) => {
    res.json({ data: { rows: listUnusual(), email: platformSetting('unusual_calls_email') !== '0', through: platformSetting('unusual_calls_through') || null } });
  }),
);

router.put(
  '/unusual-calls/email',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const { on } = parse(z.object({ on: z.boolean() }), req.body ?? {});
    setPlatformSetting('unusual_calls_email', on ? '1' : '0', who(req));
    audit(req, { action: 'unusual_calls.email', entity: 'platform', detail: { on } });
    res.json({ data: { email: on } });
  }),
);

router.put(
  '/unusual-calls/:id',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const { note } = parse(z.object({ note: z.string().trim().min(1, 'Say what you found').max(1000) }), req.body ?? {});
    const row = markLooked(req.params.id, note, { by: who(req) });
    // Not filed under the account: its administrators read what is, and so does
    // its reseller, and neither is told that anybody looked.
    audit(req, { action: 'unusual_calls.looked_at', entity: 'unusual_calls', entityId: row.id, detail: { account: row.tenant_id, day: row.day, note } });
    res.json({ data: row });
  }),
);

// ---------------------------------------------------- do not originate ---

router.get(
  '/dno',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const search = String(req.query.search ?? '').slice(0, 40);
    res.json({ data: listDno({ search }) });
  }),
);

router.post(
  '/dno',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const body = parse(
      z.object({ number: z.string().min(1).max(40), reason: z.string().max(200).optional().default('') }),
      req.body ?? {},
    );
    const { row, added } = addDno({ number: body.number, reason: body.reason, source: 'staff', by: who(req) });
    audit(req, { action: added ? 'dno.added' : 'dno.already_listed', entity: 'dno', entityId: row.id, detail: { e164: row.e164, reason: row.reason } });
    res.status(added ? 201 : 200).json({ data: row, added });
  }),
);

router.post(
  '/dno/import',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const body = parse(
      z.object({
        text: z.string().min(1, 'Paste the numbers, one per line').max(1_000_000),
        source: z.string().max(80).optional().default('import'),
      }),
      req.body ?? {},
      { verbatim: ['text'] },
    );
    const result = importDno({ text: body.text, source: body.source || 'import', by: who(req) });
    audit(req, { action: 'dno.imported', entity: 'dno', detail: { source: body.source, added: result.added, already: result.already, invalid: result.invalid_count } });
    res.json({ data: result });
  }),
);

router.delete(
  '/dno/:id',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new HttpError(404, 'That number is not on the do-not-originate list');
    const row = removeDno(id);
    audit(req, { action: 'dno.removed', entity: 'dno', entityId: id, detail: { e164: row.e164 } });
    res.json({ data: row });
  }),
);

// ------------------------------------------------------------ settings ---

const holdState = () => {
  const on = platformSetting('kyc_hold_international') === '1';
  const since = platformSetting('kyc_hold_international_since');
  return { kyc_hold_international: on, kyc_hold_international_since: on ? since || null : null };
};

router.get(
  '/settings',
  requireRole('super_admin'),
  wrap(async (_req, res) => {
    res.json({ data: holdState() });
  }),
);

router.put(
  '/settings',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const body = parse(z.object({ kyc_hold_international: z.boolean() }), req.body ?? {});
    const before = holdState();
    if (body.kyc_hold_international !== before.kyc_hold_international) {
      // The time it was first turned on decides which accounts are new, and
      // is kept when it is turned off: switching it off and on again must
      // not quietly release an account it was holding.
      if (body.kyc_hold_international && !platformSetting('kyc_hold_international_since')) {
        setPlatformSetting('kyc_hold_international_since', new Date().toISOString().replace('T', ' ').slice(0, 19), who(req));
      }
      setPlatformSetting('kyc_hold_international', body.kyc_hold_international ? '1' : '', who(req));
      audit(req, { action: 'trust.settings_updated', entity: 'platform', detail: holdState() });
    }
    res.json({ data: holdState() });
  }),
);

router.get(
  '/signups',
  requireRole('super_admin'),
  wrap(async (_req, res) => res.json({ data: pendingSignups() })),
);

// ------------------------------------------------- know your customer ---

const kycSchema = z.object({
  business_name: z.string().max(160).optional(),
  id_type: z.enum(['', ...ID_TYPES]).optional(),
  // Typed only to set or replace it; never sent back.
  id_value: z.string().max(40).optional(),
  contact_name: z.string().max(120).optional(),
  contact_email: z.string().max(200).optional(),
  contact_phone: z.string().max(40).optional(),
  notes: z.string().max(2000).optional(),
});

const withHold = (tenant, kyc) => ({
  ...kyc,
  international_enabled: Boolean(tenant.international_enabled),
  international_held: internationalHeld(tenant),
});

router.get(
  '/kyc/:tenantId',
  requireRole('reseller_tech'),
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.tenantId);
    res.json({ data: withHold(tenant, kycFor(tenant.id)) });
  }),
);

router.put(
  '/kyc/:tenantId',
  requireRole('reseller_tech'),
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.tenantId);
    const body = parse(kycSchema, req.body ?? {}, { verbatim: ['notes'] });
    if (body.contact_email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(body.contact_email)) {
      throw new HttpError(422, 'Enter the contact email as name@example.com', { contact_email: 'Not an email address' });
    }
    const { kyc, unverified } = saveKyc(tenant.id, body, who(req));
    const { id_value, ...shown } = body;
    audit(req, {
      action: 'kyc.updated',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      // The identifier is recorded as changed, never as its value.
      detail: { ...shown, ...(id_value ? { id_value: 'changed' } : {}), ...(unverified ? { verification: 'removed because who the business is changed' } : {}) },
    });
    res.json({ data: withHold(tenant, kyc), unverified });
  }),
);

router.post(
  '/kyc/:tenantId/verify',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const tenant = req.scope.assertTenant(req.params.tenantId);
    const body = parse(z.object({ verified: z.boolean() }), req.body ?? {});
    const kyc = setKycVerified(tenant.id, body.verified, who(req));
    audit(req, { action: body.verified ? 'kyc.verified' : 'kyc.unverified', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id });
    // Approving a sign-up is what lets it call out, so it is given the trunk
    // to call out on if it has none -- one made before sign-ups got theirs on
    // their own, or while the carrier could not be reached.
    if (body.verified && tenant.calling_restricted && tenant.restricted_by === 'signup') await giveAccountTrunk(req, tenant.id);
    res.json({ data: withHold(tenant, kyc) });
  }),
);
