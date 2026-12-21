import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { requireRole } from '../middleware/auth.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { platformSetting, setPlatformSetting } from '../lib/platform-settings.js';
import { requireCustomerAdmin } from './extensions.js';
import { coverage } from '../services/e911.js';
import { COLUMNS, apply, preview, templateCsv } from '../services/bulk-import.js';

/**
 * Getting an account ready: what is still to do, and a spreadsheet import
 * for the people and phones. Plus the platform's switches for the customer
 * notices and self-service sign-up that go with onboarding.
 */
export const router = Router();

// ------------------------------------------------------------ checklist ---

/**
 * What a new account still has to do before its phones are really in
 * service, each with where to do it. Read from the account as it is, so an
 * item ticks itself off when the thing is done, wherever it was done.
 */
export function setupChecklist(tenantId) {
  const count = (sql) => db.prepare(sql).get(tenantId).n;
  const numbers = count("SELECT count(*) AS n FROM dids WHERE tenant_id = ? AND status = 'active'");
  const people = count("SELECT count(*) AS n FROM extensions WHERE tenant_id = ? AND status = 'active' AND user_id IS NOT NULL");
  const devices = count("SELECT count(*) AS n FROM devices WHERE tenant_id = ? AND status = 'active'");
  const mailboxes = count("SELECT count(*) AS n FROM voicemail_boxes WHERE tenant_id = ? AND status = 'active'");
  const routed = count(
    "SELECT count(*) AS n FROM dids WHERE tenant_id = ? AND status = 'active' AND destination_type != 'unrouted' AND destination_id IS NOT NULL",
  );
  const tests = count("SELECT count(*) AS n FROM e911_tests WHERE tenant_id = ? AND result = 'passed'");
  let e911 = { total: 0, covered: 0 };
  try {
    const c = coverage(tenantId);
    const live = c.devices.filter((d) => d.device_status === 'active');
    e911 = { total: live.length, covered: live.filter((d) => d.dispatchable).length };
  } catch {}

  const items = [
    { key: 'numbers', label: 'Phone numbers', done: numbers > 0, detail: numbers ? `${numbers} on the account` : 'Order or port in the numbers people will call', link: '/numbers' },
    { key: 'users', label: 'People and their lines', done: people > 0, detail: people ? `${people} with a line` : 'Add the people who answer the phone, or import them from a spreadsheet', link: '/users' },
    { key: 'devices', label: 'Phones', done: devices > 0, detail: devices ? `${devices} phone(s)` : 'Add each desk phone or softphone', link: '/devices' },
    {
      key: 'e911',
      label: '911 address on every phone',
      done: e911.total > 0 && e911.covered === e911.total,
      detail: e911.total ? `${e911.covered} of ${e911.total} phones registered` : 'Each phone needs the address it is used at',
      link: '/emergency',
    },
    { key: 'voicemail', label: 'Voicemail', done: mailboxes > 0, detail: mailboxes ? `${mailboxes} mailbox(es)` : 'Set up mailboxes and greetings', link: '/voicemail' },
    { key: 'routing', label: 'Where calls go', done: routed > 0, detail: routed ? `${routed} number(s) routed` : 'Point each number at a person, a group or a menu', link: '/numbers' },
    { key: 'test933', label: '933 test call', done: tests > 0, detail: tests ? 'Passed' : 'Dial 933 from a phone: it reads back the 911 address and number', link: '/emergency' },
  ];
  return { items, done: items.filter((i) => i.done).length, total: items.length };
}

router.get(
  '/checklist',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    res.json({ data: setupChecklist(tenant.id) });
  }),
);

// --------------------------------------------------------------- import ---

router.get(
  '/import/template.csv',
  wrap(async (_req, res) => {
    res
      .type('text/csv; charset=utf-8')
      .set('content-disposition', 'attachment; filename="people-and-phones.csv"')
      .send(templateCsv());
  }),
);

router.get(
  '/import/columns',
  wrap(async (_req, res) => res.json({ data: COLUMNS.map(([name, hint]) => ({ name, hint })) })),
);

const importSchema = z.object({ csv: z.string().min(1, 'Choose a file').max(2_000_000) });

/** Who may import: an account's administrators, and staff over it. */
function importer(req) {
  const tenant = req.scope.resolveTenant(req);
  requireCustomerAdmin(req);
  return tenant;
}

router.post(
  '/import/preview',
  wrap(async (req, res) => {
    const tenant = importer(req);
    const { csv } = parse(importSchema, req.body ?? {}, { verbatim: ['csv'] });
    res.json({ data: preview(tenant, csv) });
  }),
);

router.post(
  '/import/apply',
  wrap(async (req, res) => {
    const tenant = importer(req);
    const { csv } = parse(importSchema, req.body ?? {}, { verbatim: ['csv'] });
    // Each step is a request to this same server, made as the person
    // importing -- see services/bulk-import.js.
    const result = await apply(tenant, csv, {
      origin: `http://127.0.0.1:${req.socket.localPort}`,
      authorization: req.headers.authorization,
      resellerHeader: req.headers['x-reseller'],
    });
    audit(req, {
      action: 'import.applied',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { done: result.done, already: result.already, failed: result.failed, skipped: result.skipped },
    });
    res.json({ data: result });
  }),
);

// ---------------------------------------------------- platform options ---

const optionsState = () => ({
  port_status_emails: platformSetting('port_status_emails') === '1',
  signup_enabled: platformSetting('signup_enabled') === '1',
  signup_reseller_id: Number(platformSetting('signup_reseller_id')) || null,
});

router.get(
  '/options',
  requireRole('super_admin'),
  wrap(async (_req, res) => res.json({ data: optionsState() })),
);

router.put(
  '/options',
  requireRole('super_admin'),
  wrap(async (req, res) => {
    const body = parse(
      z.object({
        port_status_emails: z.boolean().optional(),
        signup_enabled: z.boolean().optional(),
        signup_reseller_id: z.coerce.number().int().positive().nullable().optional(),
      }),
      req.body ?? {},
    );
    if (body.signup_reseller_id) {
      if (!db.prepare('SELECT 1 FROM resellers WHERE id = ?').get(body.signup_reseller_id)) {
        throw new HttpError(422, 'Validation failed', { signup_reseller_id: 'Choose a reseller' });
      }
      setPlatformSetting('signup_reseller_id', String(body.signup_reseller_id), req.user.email);
    }
    if (body.signup_enabled && !(Number(platformSetting('signup_reseller_id')) > 0)) {
      throw new HttpError(422, 'Choose the reseller new sign-ups belong to before opening sign-up.');
    }
    if (body.port_status_emails !== undefined) {
      setPlatformSetting('port_status_emails', body.port_status_emails ? '1' : '', req.user.email);
    }
    if (body.signup_enabled !== undefined) {
      setPlatformSetting('signup_enabled', body.signup_enabled ? '1' : '', req.user.email);
    }
    audit(req, { action: 'platform.options_updated', entity: 'platform', detail: body });
    res.json({ data: optionsState() });
  }),
);
