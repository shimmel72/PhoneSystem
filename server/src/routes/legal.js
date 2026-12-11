import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { requireRole } from '../middleware/auth.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { csvRow } from '../lib/csv.js';
import {
  NOTICE, TERMS, acceptForUser, acceptanceRows, accountsReport, currentNotice, pendingFor, publishTerms,
  publishedTerms, termsDraft,
} from '../services/legal.js';

/**
 * The 911 notice and the service terms: what a person still has to read, the
 * record of who accepted what, and publishing the terms.
 *
 * Nothing in this file, or anywhere else, refuses a request because somebody
 * has not accepted something. The portal asks; the server only records. See
 * services/legal.js for why.
 */
export const router = Router();

const ackSchema = z.object({
  document: z.enum([NOTICE, TERMS]),
  version: z.string().min(1).max(64),
  content_hash: z.string().regex(/^[0-9a-f]{64}$/, 'Reload the page and try again'),
});

/**
 * What the signed-in person has to read before the portal lets them in.
 * Always empty for staff and resellers.
 */
router.get(
  '/pending',
  wrap(async (req, res) => {
    res.json({ data: { documents: pendingFor(req.user) } });
  }),
);

/** The 911 notice as it stands, for anybody signed in to read again. */
router.get(
  '/notice',
  wrap(async (req, res) => {
    const notice = currentNotice();
    if (!notice) throw new HttpError(404, 'The 911 notice cannot be shown on this server right now');
    res.json({ data: notice });
  }),
);

router.post(
  '/accept',
  wrap(async (req, res) => {
    const body = parse(
      z.object({
        acknowledged: z.array(ackSchema).min(1, 'Tick the box under each document to accept it').max(4),
        name: z.string().max(120).optional(),
      }),
      req.body,
    );
    const result = acceptForUser(req.user, {
      acknowledged: body.acknowledged,
      name: body.name ?? '',
      // Evidence, like the quote page's. `trust proxy` is on, so this is the
      // client's address rather than the proxy's.
      ip: req.ip ?? '',
      userAgent: req.get('user-agent') ?? '',
    });
    audit(req, {
      action: 'legal.accepted',
      entity: 'tenant',
      entityId: req.user.tenant_id,
      tenantId: req.user.tenant_id,
      detail: { accepted: result.accepted },
    });
    res.json({ data: result });
  }),
);

/**
 * The accounts a staff login looks after: every one for the operator, a
 * reseller's own for a reseller. Customers are refused -- this is a list of
 * accounts, and a customer has one.
 */
function accountsInScope(req) {
  const { sql, params } = req.scope.tenantFilter('t.id');
  return db
    .prepare(
      `SELECT t.id, t.name, t.status, r.name AS reseller_name
         FROM tenants t JOIN resellers r ON r.id = t.reseller_id
        WHERE ${sql}
        ORDER BY t.name`,
    )
    .all(...params);
}

router.get(
  '/accounts',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    res.json({ data: accountsReport(accountsInScope(req)) });
  }),
);

const yes = (v) => (v ? 'yes' : 'no');
const how = (source) => (source === 'portal' ? 'portal' : source ? 'quote' : '');

/** The same list, one line per account, to keep or to hand to somebody who asks. */
router.get(
  '/accounts.csv',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const report = accountsReport(accountsInScope(req));
    const lines = [
      csvRow([
        'Account', 'Reseller', 'Account status',
        '911 notice version', '911 notice accepted', 'Accepted at (UTC)', 'Accepted by', 'Email', 'Name typed', 'How',
        'People who have read it', 'People with a portal login',
        'Service terms version', 'Terms accepted', 'Terms accepted at (UTC)', 'Terms accepted by', 'Terms email',
        'Terms name typed',
      ]),
      ...report.accounts.map((a) =>
        csvRow([
          a.tenant_name, a.reseller_name, a.status,
          report.notice?.version ?? 'not available', yes(a.notice), a.notice?.accepted_at ?? '', a.notice?.name ?? '',
          a.notice?.email ?? '', a.notice?.typed_name ?? '', how(a.notice?.source),
          a.people.read, a.people.total,
          report.terms?.version ?? 'not published', report.terms ? yes(a.terms) : '', a.terms?.accepted_at ?? '',
          a.terms?.name ?? '', a.terms?.email ?? '', a.terms?.typed_name ?? '',
        ]),
      ),
    ];
    audit(req, { action: 'legal.report_downloaded', entity: 'platform', entityId: 'accounts', detail: { accounts: report.accounts.length } });
    res
      .type('text/csv; charset=utf-8')
      .set('content-disposition', `attachment; filename="911-acknowledgements-${new Date().toISOString().slice(0, 10)}.csv"`)
      .send(`${lines.join('\r\n')}\r\n`);
  }),
);

/**
 * Every acceptance, one per line: the evidence the rule asks to be kept.
 * Rows outlive the accounts and people they name, so the operator's copy
 * includes accounts that have since been closed.
 */
router.get(
  '/acceptances.csv',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const s = req.scope;
    const scope = s.unbounded
      ? { sql: '1=1', params: [] }
      : {
          sql: '(tenant_id IN (SELECT id FROM tenants WHERE reseller_id = ?) OR (tenant_id IS NULL AND reseller_id = ?))',
          params: [s.resellerId, s.resellerId],
        };
    const rows = acceptanceRows(scope);
    const lines = [
      csvRow([
        'Accepted at (UTC)', 'Document', 'Version', 'Text sha256', 'Account', 'Account id', 'Person', 'Email', 'Role',
        'Name typed', 'How', 'Quote id', 'Copied from', 'IP address', 'Browser',
      ]),
      ...rows.map((r) =>
        csvRow([
          r.accepted_at, r.document, r.version, r.content_hash, r.tenant_name, r.tenant_id ?? '', r.user_name,
          r.user_email, r.user_role, r.typed_name, r.source, r.quote_id ?? '', r.carried_from ?? '', r.ip, r.user_agent,
        ]),
      ),
    ];
    audit(req, { action: 'legal.acceptances_downloaded', entity: 'platform', entityId: 'acceptances', detail: { rows: rows.length } });
    res
      .type('text/csv; charset=utf-8')
      .set('content-disposition', `attachment; filename="acceptances-${new Date().toISOString().slice(0, 10)}.csv"`)
      .send(`${lines.join('\r\n')}\r\n`);
  }),
);

/**
 * The terms: what is published, and whether the draft on the server could
 * be. The operator's alone, like the Agreements page it is shown on.
 */
router.get(
  '/terms',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const published = publishedTerms();
    const draft = termsDraft();
    res.json({
      data: {
        published: published
          ? {
              version: published.version,
              content_hash: published.content_hash,
              published_at: published.published_at,
              published_by: published.published_by_name || published.published_by_email,
            }
          : null,
        draft: draft
          ? { ...draft, same_as_published: published?.content_hash === draft.content_hash }
          : null,
      },
    });
  }),
);

router.post(
  '/terms/publish',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const body = parse(z.object({ content_hash: z.string().regex(/^[0-9a-f]{64}$/, 'Reload the page and try again') }), req.body);
    const published = publishTerms({ expected: body.content_hash, by: req.user });
    audit(req, {
      action: 'legal.terms_published',
      entity: 'platform',
      entityId: 'terms',
      detail: { version: published.version, content_hash: published.content_hash },
    });
    res.status(201).json({
      data: {
        version: published.version,
        content_hash: published.content_hash,
        published_at: published.published_at,
        published_by: published.published_by_name || published.published_by_email,
      },
    });
  }),
);
