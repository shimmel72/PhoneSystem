import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { requireRole } from '../middleware/auth.js';
import { throttle } from '../middleware/throttle.js';
import crypto from 'node:crypto';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { platformSetting, setPlatformSetting } from '../lib/platform-settings.js';
import { requireCustomerAdmin } from './extensions.js';
import { coverage } from '../services/e911.js';
import { noticeState } from '../lib/emergency-notify.js';
import { accountTrunk } from '../services/account-trunk.js';
import { COLUMNS, apply, preview, templateCsv } from '../services/bulk-import.js';
import { canCall911 } from '../lib/emergency-only.js';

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
 *
 * `staff` is who is reading. The carrier trunk is theirs to make and not the
 * customer's, so the two are sent to different places about it.
 */
export function setupChecklist(tenantId, { staff = false } = {}) {
  const count = (sql) => db.prepare(sql).get(tenantId).n;
  const numbers = count("SELECT count(*) AS n FROM dids WHERE tenant_id = ? AND status = 'active'");
  const people = count("SELECT count(*) AS n FROM extensions WHERE tenant_id = ? AND status = 'active' AND user_id IS NOT NULL");
  const devices = count("SELECT count(*) AS n FROM devices WHERE tenant_id = ? AND status IN ('active', 'emergency_only') AND kind != 'test_phone'");
  const mailboxes = count("SELECT count(*) AS n FROM voicemail_boxes WHERE tenant_id = ? AND status = 'active'");
  const routed = count(
    "SELECT count(*) AS n FROM dids WHERE tenant_id = ? AND status = 'active' AND destination_type != 'unrouted' AND destination_id IS NOT NULL",
  );
  const tests = count("SELECT count(*) AS n FROM e911_tests WHERE tenant_id = ? AND result = 'passed'");
  let e911 = { total: 0, covered: 0 };
  try {
    const c = coverage(tenantId);
    const live = c.devices.filter((d) => canCall911(d.device_status));
    e911 = { total: live.length, covered: live.filter((d) => d.dispatchable).length };
  } catch {}

  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  const trunk = trunkItem(tenant, { staff });
  const alert = noticeState(tenant);
  const hours = count('SELECT count(*) AS n FROM business_hours WHERE tenant_id = ?') + count('SELECT count(*) AS n FROM schedules WHERE tenant_id = ?');

  const items = [
    trunk,
    { key: 'numbers', label: 'Phone numbers', done: numbers > 0, detail: numbers ? `${numbers} on the account` : 'Order or port in the numbers people will call', link: '/numbers' },
    ...portItem(tenantId),
    { key: 'users', label: 'People and their lines', done: people > 0, detail: people ? `${people} with a line` : 'Add the people who answer the phone, or import them from a spreadsheet', link: '/users' },
    { key: 'devices', label: 'Phones', done: devices > 0, detail: devices ? `${devices} phone(s)` : 'Add each desk phone or softphone', link: '/devices' },
    {
      key: 'e911',
      label: '911 address on every phone',
      done: e911.total > 0 && e911.covered === e911.total,
      detail: e911.total ? `${e911.covered} of ${e911.total} phones registered` : 'Each phone needs the address it is used at',
      link: '/emergency',
    },
    {
      key: 'e911_contact',
      label: 'Who is told when somebody dials 911',
      done: Boolean(alert.target) && !alert.problem,
      detail: !alert.target
        ? 'Name somebody on site to be told, by email or on an extension'
        : alert.problem
          ? `That alert reaches nobody: ${alert.problem}`
          : `Alerts go to ${alert.target}`,
      link: '/emergency',
    },
    { key: 'voicemail', label: 'Voicemail', done: mailboxes > 0, detail: mailboxes ? `${mailboxes} mailbox(es)` : 'Set up mailboxes and greetings', link: '/voicemail' },
    { key: 'routing', label: 'Where calls go', done: routed > 0, detail: routed ? `${routed} number(s) routed` : 'Point each number at a person, a group or a menu', link: '/numbers' },
    {
      key: 'hours',
      label: 'Opening hours',
      done: hours > 0,
      detail: hours ? 'Set' : 'Until they are set, calls are answered the same way day and night',
      link: '/opening-hours',
    },
    { key: 'test933', label: '933 test call', done: tests > 0, detail: tests ? 'Passed' : 'Dial 933 from a phone: it reads back the 911 address and number', link: '/emergency' },
  ];
  return { items, done: items.filter((i) => i.done).length, total: items.length };
}

/**
 * Whether the account has a way out to the telephone network at all.
 *
 * Accounts are given one as they are opened. One that predates that, or was
 * opened while the carrier could not be reached, looks complete on every
 * other line here and cannot place a call.
 */
function trunkItem(tenant, { staff }) {
  const trunk = accountTrunk(tenant.id);
  const problem = !trunk
    ? 'This account has no carrier trunk, so it cannot make or receive outside calls'
    : trunk.status === 'disabled'
      ? 'The carrier trunk is switched off, so outside calls do not go through'
      : trunk.provider_state === 'failed' && !trunk.username
        ? 'The carrier trunk was recorded, but the carrier did not make its end of it'
        : '';
  return {
    key: 'trunk',
    label: 'Connection to the telephone network',
    done: !problem,
    detail: problem
      ? `${problem}. ${staff ? (trunk ? 'Platform staff put it right under SIP trunks' : 'Open the account under Accounts, choose Edit, and press Provision') : 'Your provider sets this up: contact them'}`
      : trunk.provider_state === 'simulated'
        ? 'A simulated carrier trunk: it behaves like one and carries no real calls'
        : 'The account has its own carrier trunk',
    link: staff ? (trunk ? '/trunks' : '/customers') : '/support',
  };
}

/** Numbers on their way from another carrier: only for an account that has some. */
function portItem(tenantId) {
  const moving = db
    .prepare(
      `SELECT reference, status, substr(coalesce(foc_date, ''), 1, 10) AS date FROM port_orders
        WHERE tenant_id = ? AND status NOT IN ('completed', 'rejected', 'cancelled', 'cancel_pending') ORDER BY id`,
    )
    .all(tenantId);
  if (!moving.length) return [];
  const undated = moving.filter((o) => !o.date);
  return [
    {
      key: 'port_date',
      label: 'Date your numbers move to us',
      done: !undated.length,
      detail: undated.length
        ? `${undated.length} transfer(s) with no date agreed yet (${undated.map((o) => o.reference).join(', ')}). Keep the old service on until they have moved`
        : `Moving on ${[...new Set(moving.map((o) => o.date))].sort().join(', ')}. Keep the old service on until then`,
      link: '/porting/status',
    },
  ];
}

router.get(
  '/checklist',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    res.json({ data: setupChecklist(tenant.id, { staff: Boolean(req.user.is_staff) }) });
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

// Under the 1 MB limit every JSON body here has, so a file that is too big
// is told so in these words rather than by the body parser.
const importSchema = z.object({ csv: z.string().min(1, 'Choose a file').max(900_000, 'That file is over 900 KB. Split it into smaller files.') });

/** At most this many checks and imports an hour per person: each reads the whole account. */
const importLimit = throttle({ name: 'import', limit: Number(process.env.IMPORT_RATE_LIMIT || 60), windowMs: 60 * 60_000, keyBy: (req) => `u:${req.user?.id}` });

/** Who may import: an account's administrators, and staff over it. */
function importer(req) {
  const tenant = req.scope.resolveTenant(req);
  requireCustomerAdmin(req);
  // A sign-up not yet checked by staff is not given a way to make logins --
  // and with them, welcome emails to anybody -- in bulk.
  if (tenant.calling_restricted && tenant.restricted_by === 'signup') {
    throw new HttpError(403, 'The import opens once your account has been checked. Add people one at a time until then.');
  }
  return tenant;
}

/**
 * Imports in progress, one per account at a time. Held in this process:
 * an import is a few minutes of requests to this same server, and if the
 * server restarts mid-way the file can simply be run again -- what was
 * done is skipped.
 */
const jobs = new Map();
const running = new Map();

router.post(
  '/import/preview',
  importLimit,
  wrap(async (req, res) => {
    const tenant = importer(req);
    const { csv } = parse(importSchema, req.body ?? {}, { verbatim: ['csv'] });
    res.json({ data: preview(tenant, csv) });
  }),
);

/**
 * Starts an import and answers at once: a large file takes longer than a
 * web server in front of the portal waits for one answer. The page asks
 * /import/jobs/:id until it is done. A second import on the same account
 * while one is running is refused, so pressing the button twice cannot run
 * the file twice side by side.
 */
router.post(
  '/import/apply',
  importLimit,
  wrap(async (req, res) => {
    const tenant = importer(req);
    const { csv } = parse(importSchema, req.body ?? {}, { verbatim: ['csv'] });
    if (running.has(tenant.id)) {
      throw new HttpError(409, 'An import is already running for this account. Wait for it to finish.');
    }
    preview(tenant, csv); // a file that cannot be read is refused now, not later
    const id = crypto.randomBytes(12).toString('hex');
    const job = { id, tenant_id: tenant.id, owner: `${req.user.is_staff ? 'staff' : 'user'}:${req.user.id}`, status: 'running', done_rows: 0, total_rows: 0, result: null, error: '' };
    jobs.set(id, job);
    running.set(tenant.id, id);
    const options = {
      origin: `http://127.0.0.1:${req.socket.localPort}`,
      authorization: req.headers.authorization,
      resellerHeader: req.headers['x-reseller'],
      onProgress: (done, total) => {
        job.done_rows = done;
        job.total_rows = total;
      },
    };
    apply(tenant, csv, options)
      .then((result) => {
        job.status = 'done';
        job.result = result;
        job.done_rows = job.total_rows;
        audit(req, {
          action: 'import.applied',
          entity: 'tenant',
          entityId: tenant.id,
          tenantId: tenant.id,
          detail: { done: result.done, already: result.already, failed: result.failed, skipped: result.skipped },
        });
      })
      .catch((err) => {
        job.status = 'failed';
        job.error = String(err.message ?? err).slice(0, 300);
      })
      .finally(() => {
        running.delete(tenant.id);
        // Kept long enough to be read, then forgotten.
        setTimeout(() => jobs.delete(id), 60 * 60_000).unref?.();
      });
    res.status(202).json({ data: { job: id, status: 'running' } });
  }),
);

router.get(
  '/import/jobs/:id',
  wrap(async (req, res) => {
    const job = jobs.get(String(req.params.id));
    if (!job || job.owner !== `${req.user.is_staff ? 'staff' : 'user'}:${req.user.id}`) throw new HttpError(404, 'No such import');
    res.json({ data: { status: job.status, done_rows: job.done_rows, total_rows: job.total_rows, result: job.result, error: job.error } });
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
