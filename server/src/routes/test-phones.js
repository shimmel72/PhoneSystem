import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import { HttpError, parse, wrap } from '../lib/http.js';
import { isTestPhone } from '../lib/ring-set.js';
import { assertTenantServed } from '../lib/service.js';
import { defaultTransport, switchHasTransport } from '../lib/sip.js';
import { allowedCall } from '../lib/test-phone-calls.js';
import { requireRole } from '../middleware/auth.js';
import { LIMITS, VIRTUAL_PHONES, findVirtualPhone, phonesFor, rehearseAll, rehearseDevice, rehearseTemplate } from '../services/virtual-phone.js';
import {
  LIVE_LIMIT, LIVE_LIMITS, TEST_PHONE_HOURS, createTestPhone, findSession, hangUp, leaveEmergencyCallAlone, liveReady, newTestSipUsername,
  onTheLine, removeTestPhone, sessionView, sessionsOf, startSession, stopSession, testPhones,
} from '../services/test-phones.js';

export const router = Router();

/**
 * Test phones: trying a make, a model and a template with no phone on the desk.
 *
 * Mounted at /api/provisioning/test-phones. The work is in two services --
 * services/virtual-phone.js reads a phone's file, services/test-phones.js
 * plugs one in -- and what is here is who may ask:
 *
 *   an account's phones, its test phones and what is plugged in: whoever may
 *   change the account's devices, which is its administrators and the staff
 *   above them. A plain user never, not even about their own phone, because a
 *   report shows the account's provisioning address;
 *
 *   a template that is not on a phone, saved or not: whoever may write
 *   templates, the same people /provisioning/preview answers.
 */

/** Everybody but a plain user. */
router.use((req, _res, next) => {
  if (req.user.role === 'customer_user') return next(new HttpError(403, 'Only account administrators can test phones'));
  return next();
});

const TRANSPORTS = ['transport-udp', 'transport-tcp', 'transport-tls'];
const phoneId = z.string().max(80).refine((v) => findVirtualPhone(v), 'There is no virtual phone of that model');

/** What a report holds that the page does not need sent for every phone. */
const phoneView = ({ id, vendor, name, starter, lines, line_keys, codecs, in_guide }) => ({ id, vendor, name, starter, lines, line_keys, codecs, in_guide });
const reportView = (report) => ({ ...report, phone: phoneView(report.phone) });

/** Errors from the phone itself are answers for whoever pressed the button. */
const said = async (fn) => {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(409, err.message);
  }
};

router.get(
  '/catalogue',
  wrap(async (_req, res) => {
    res.json({
      data: VIRTUAL_PHONES.map(phoneView),
      limits: LIMITS,
      live_limit: LIVE_LIMIT,
      live: { ...liveReady(), ...LIVE_LIMITS, hours: TEST_PHONE_HOURS },
      transports: TRANSPORTS.filter((t) => switchHasTransport(t) !== false),
      default_transport: TRANSPORTS.includes(defaultTransport()) ? defaultTransport() : 'transport-udp',
    });
  }),
);

/** An account's test phones, what is plugged in, and the lines one can be put on. */
router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    res.json({
      data: testPhones(tenant.id),
      sessions: sessionsOf(tenant.id).map(sessionView),
      lines: linesOf(tenant.id),
    });
  }),
);

/** Lines that ring phones. A test phone on any other kind of number would ring for nobody. */
const linesOf = (tenantId, id = null) =>
  db
    .prepare(
      `SELECT e.id, e.number, e.display_name, count(d.id) AS phones
         FROM extensions e LEFT JOIN devices d ON d.extension_id = e.id AND d.status = 'active' AND d.kind != 'test_phone'
        WHERE e.tenant_id = ? AND e.status = 'active' AND e.assigned_type = 'user' AND e.kind IN ('user', 'virtual')
          AND (? IS NULL OR e.id = ?)
        GROUP BY e.id ORDER BY CAST(e.number AS INTEGER)`,
    )
    .all(tenantId, id, id);

/**
 * The template a model would be given on this account: the one asked for, or
 * the reseller's own copy of the shipped one, or the shipped one.
 */
function templateFor(tenant, phone, wanted) {
  const usable = db
    .prepare("SELECT * FROM phone_models WHERE (reseller_id IS NULL OR reseller_id = ?) AND status = 'active' ORDER BY reseller_id IS NULL, id")
    .all(tenant.reseller_id);
  const template = wanted ? usable.find((m) => m.id === wanted) : usable.find((m) => `${m.vendor} ${m.model}` === phone.starter);
  if (!template) {
    throw new HttpError(422, wanted
      ? 'That template is not available on this account.'
      : `There is no active template for the ${phone.vendor} ${phone.name} on this account. Add "${phone.starter}" under Phone provisioning, or choose another template.`);
  }
  return template;
}

const createSchema = z.object({
  phone: phoneId,
  extension_id: z.coerce.number().int().positive(),
  phone_model_id: z.coerce.number().int().positive().nullable().optional(),
  transport: z.enum(TRANSPORTS).optional(),
});

router.post(
  '/',
  wrap(async (req, res) => {
    const tenant = req.scope.resolveTenant(req);
    assertTenantServed(tenant, 'add a test phone');
    const body = parse(createSchema, req.body);
    if (!tenant.provisioning_token) {
      throw new HttpError(422, 'Turn the provisioning address on for this account first, under Phone provisioning. A phone asks there for its file.');
    }
    const phone = findVirtualPhone(body.phone);
    const [line] = linesOf(tenant.id, body.extension_id);
    if (!line) throw new HttpError(422, 'Choose a line on this account that rings phones.');
    const transport = body.transport ?? (TRANSPORTS.includes(defaultTransport()) ? defaultTransport() : 'transport-udp');
    if (switchHasTransport(transport) === false) throw new HttpError(422, 'The switch is not set up for that way of connecting. Choose another.');
    const made = createTestPhone({
      tenant, phone, line, transport, templateId: templateFor(tenant, phone, body.phone_model_id ?? null).id, sipUsername: newTestSipUsername(tenant.slug),
    });
    audit(req, { action: 'test_phone.created', entity: 'device', entityId: made.id, tenantId: tenant.id, detail: { label: made.label, template: made.template_name, removed_at: made.virtual_until } });
    res.status(201).json({ data: made });
  }),
);

/** A device this person may act on. 404 across accounts, as everywhere else. */
function loadDevice(req, id) {
  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(id));
  if (!device) throw new HttpError(404, 'Device not found');
  req.scope.assertTenant(device.tenant_id);
  if (['mobile', 'webrtc', 'softphone'].includes(device.kind)) throw new HttpError(422, `${device.label} is an app. It is set up by signing in, so it has no file to test.`);
  return device;
}

router.delete(
  '/:id(\\d+)',
  wrap(async (req, res) => {
    const device = loadDevice(req, req.params.id);
    if (!isTestPhone(device)) throw new HttpError(422, `${device.label} is a real phone. Remove it on the Devices page.`);
    await leaveEmergencyCallAlone(device);
    await removeTestPhone(device, { by: req });
    res.json({ ok: true });
  }),
);

/* -------------------------------------------------------- reading a file -- */

router.post(
  '/rehearse/device/:id(\\d+)',
  wrap(async (req, res) => {
    const device = loadDevice(req, req.params.id);
    const { phone } = parse(z.object({ phone: phoneId.nullable().optional() }), req.body ?? {});
    const report = await said(() => rehearseDevice(device.id, { phone: phone ?? (device.virtual_phone || null) }));
    res.json({ data: reportView(report) });
  }),
);

const templateSchema = z.object({
  template: z.string().min(1, 'There is no template to test').max(200_000),
  format: z.enum(['text', 'xml']).optional(),
  file_pattern: z.string().max(120).optional(),
  vendor: z.string().max(120).optional(),
  model: z.string().max(200).optional(),
  phone: phoneId.nullable().optional(),
  transport: z.enum(TRANSPORTS).optional(),
});

router.post(
  '/rehearse/template',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const { phone, ...body } = parse(templateSchema, req.body);
    res.json({ data: reportView(await said(() => rehearseTemplate({ ...body, ...(phone ? { phone } : {}) }))) });
  }),
);

const RESULTS = ['problem', 'warning', 'not_known', 'pass'];

/** Every shipped template on every model it claims, one row a model. */
router.post(
  '/matrix',
  requireRole('reseller_admin'),
  wrap(async (req, res) => {
    const { transports } = parse(z.object({ transports: z.array(z.enum(TRANSPORTS)).min(1).max(3).optional() }), req.body ?? {});
    const reports = await rehearseAll({ transports: transports ?? ['transport-udp', 'transport-tls'] });
    res.json({
      data: reports.map((r) => ({
        phone: phoneView(r.phone),
        template: r.template,
        transport: r.transport,
        verdict: r.verdict,
        counts: Object.fromEntries(RESULTS.map((k) => [k, r.checks.filter((c) => c.result === k).length])),
        // Passes are counted and not listed: 156 rows of them is a page nobody reads.
        checks: r.checks.filter((c) => c.result !== 'pass').map(({ id, result, title, detail }) => ({ id, result, title, detail })),
      })),
      limits: LIMITS,
    });
  }),
);

/* ------------------------------------------------------------ plugged in -- */

/** A session this person may see. One on another account does not exist. */
function loadSession(req) {
  const session = findSession(req.params.sid);
  if (!session) throw new HttpError(404, 'That virtual phone is not plugged in any more.');
  req.scope.assertTenant(session.device.tenant_id);
  return session;
}

router.post(
  '/sessions',
  wrap(async (req, res) => {
    const body = parse(
      z.object({ device_id: z.coerce.number().int().positive(), phone: phoneId.nullable().optional(), minutes: z.coerce.number().int().min(1).max(LIVE_LIMITS.max_minutes).optional() }),
      req.body,
    );
    const device = loadDevice(req, body.device_id);
    assertTenantServed(db.prepare('SELECT * FROM tenants WHERE id = ?').get(device.tenant_id), 'plug a phone in');
    const { session, report } = await startSession({ device, phone: body.phone ?? null, minutes: body.minutes, by: req, who: req.user.email });
    res.status(201).json({ data: sessionView(session), report: reportView(report) });
  }),
);

router.get(
  '/sessions/:sid',
  wrap(async (req, res) => {
    res.json({ data: sessionView(loadSession(req)) });
  }),
);

router.post(
  '/sessions/:sid/unplug',
  wrap(async (req, res) => {
    const session = loadSession(req);
    await leaveEmergencyCallAlone(session.device);
    await stopSession(session, 'Unplugged.', req);
    res.json({ data: sessionView(session) });
  }),
);

const call = z.object({ call: z.string().max(40) });

router.post(
  '/sessions/:sid/answer',
  wrap(async (req, res) => {
    const session = loadSession(req);
    const body = parse(call, req.body);
    await leaveEmergencyCallAlone(session.device);
    await said(() => onTheLine(session).answer(body.call));
    audit(req, { action: 'test_phone.answered', entity: 'device', entityId: session.device.id, tenantId: session.device.tenant_id, detail: { label: session.device.label } });
    res.json({ data: sessionView(session) });
  }),
);

router.post(
  '/sessions/:sid/hangup',
  wrap(async (req, res) => {
    const session = loadSession(req);
    const body = parse(call, req.body);
    await leaveEmergencyCallAlone(session.device);
    await said(() => hangUp(session, body.call));
    audit(req, { action: 'test_phone.hung_up', entity: 'device', entityId: session.device.id, tenantId: session.device.tenant_id, detail: { label: session.device.label } });
    res.json({ data: sessionView(session) });
  }),
);

router.post(
  '/sessions/:sid/dial',
  wrap(async (req, res) => {
    const session = loadSession(req);
    const body = parse(z.object({ number: z.string().trim().min(1, 'Type an extension').max(32) }), req.body);
    // Before anything else, and before the phone is told: a number that is not
    // allowed never becomes a packet.
    const number = allowedCall(session.device, body.number);
    const phone = onTheLine(session);
    if (phone.snapshot().calls.some((c) => c.state !== 'ended')) throw new HttpError(409, 'The phone is on a call already. Hang up first.');
    audit(req, { action: 'test_phone.called', entity: 'device', entityId: session.device.id, tenantId: session.device.tenant_id, detail: { label: session.device.label, number } });
    // Not waited for: the call takes as long as somebody takes to answer it,
    // and the page is watching the session.
    phone.dial(number).catch((err) => phone.log('problem', err.message));
    res.json({ data: sessionView(session) });
  }),
);
