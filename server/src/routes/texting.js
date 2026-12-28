import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireCustomerAdmin } from './extensions.js';
import { verifyMediaToken } from '../lib/media-token.js';
import { throttle } from '../middleware/throttle.js';
import {
  STATES, carrier, textingOn, assertTextingOn, numbersFor, numberForUser, sendText, conversationsOf, threadOf,
  sendability, isTollFree, brandFor, sentTodayBy, dailyLimit, recordOptOut, optOutOf, readStoredMedia, pictureFor,
} from '../services/texting.js';
import { toE164 } from '../services/sms.js';
import {
  ensureBrand, brandGaps, campaignGaps, submitBrand, refreshBrand, setBrandManually, submitCampaign, refreshCampaign,
  setCampaignManually, assignNumber, refreshAssignment, refreshTollFree, telnyxReady, awaitingCode, brandLocked, sendBrandCode, confirmBrandCode,
} from '../services/tendlc.js';
import {
  VOLUMES, TOLLFREE_USE_CASES, REGISTRATION_TYPES, stateName, tollFreeForm, saveTollFreeForm, requestsAtTelnyx, useRequest,
  sendVerification, deleteRequest,
} from '../services/tollfree-verification.js';
import { messagingProfiles, checkMessagingProfile, setMessagingProfile, undoCarrierOptOut } from '../services/messaging-carrier.js';

export const router = Router();

/**
 * Business texting (services/texting.js) and its 10DLC registration
 * (services/tendlc.js).
 *
 * Three audiences, kept apart:
 *
 *   the people texting      -- their numbers, conversations, and sending;
 *   the account's admins    -- which numbers text, who may use them, the
 *                              business details the registry needs, how long
 *                              conversations are kept;
 *   the platform            -- whether the account may text at all, its daily
 *                              limit, and the registration itself, which costs
 *                              money at the registry and is the platform's to
 *                              submit (or to record when done by hand).
 *
 * Staff can see an account's set-up but never its conversations: what a
 * business texts its customers is the business's.
 */

const ENTITY_TYPES = ['PRIVATE_PROFIT', 'PUBLIC_PROFIT', 'NON_PROFIT', 'GOVERNMENT', 'SOLE_PROPRIETOR'];
const VERTICALS = [
  'AGRICULTURE', 'COMMUNICATION', 'CONSTRUCTION', 'EDUCATION', 'ENERGY', 'ENTERTAINMENT', 'FINANCIAL', 'GAMBLING',
  'GOVERNMENT', 'HEALTHCARE', 'HOSPITALITY', 'HUMAN_RESOURCES', 'INSURANCE', 'LEGAL', 'MANUFACTURING', 'NGO',
  'POLITICAL', 'POSTAL', 'PROFESSIONAL', 'REAL_ESTATE', 'RETAIL', 'TECHNOLOGY', 'TRANSPORTATION',
];
const USE_CASES = [
  'CUSTOMER_CARE', 'ACCOUNT_NOTIFICATION', 'DELIVERY_NOTIFICATION', 'MIXED', 'LOW_VOLUME', 'MARKETING', '2FA',
  'SECURITY_ALERT', 'POLLING_VOTING', 'CHARITY', 'POLITICAL', 'SOLE_PROPRIETOR', 'EMERGENCY',
];

/** The person sending: account people only. */
function texter(req) {
  if (req.user.is_staff || !req.user.tenant_id) {
    throw new HttpError(403, 'Conversations belong to the account. Staff can see its texting set-up, not its messages.');
  }
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(req.user.tenant_id);
  return tenant;
}

function platformOnly(req) {
  if (!req.scope.isSuper) throw new HttpError(403, 'Only the platform can do this');
}

const tenantRow = (id) => db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(id));

// ----------------------------------------------------------- the people texting

router.get(
  '/',
  wrap(async (req, res) => {
    const tenant = req.user.is_staff ? null : tenantRow(req.user.tenant_id);
    const on = textingOn(tenant);
    res.json({
      data: {
        enabled: on,
        carrier: pick(carrier()),
        numbers: on ? numbersFor(req.user) : [],
        daily_limit: on ? dailyLimit(tenant) : 0,
        sent_today: on ? sentTodayBy(tenant.id) : 0,
        can_set_up: req.user.role === 'customer_admin',
      },
    });
  }),
);

const pick = (c) => ({ simulated: c.simulated, configured: c.configured, describe: c.describe });

router.get(
  '/numbers/:id/conversations',
  wrap(async (req, res) => {
    assertTextingOn(texter(req));
    const did = numberForUser(req.user, req.params.id);
    res.json({ data: conversationsOf(did) });
  }),
);

router.get(
  '/numbers/:id/conversations/:peer',
  wrap(async (req, res) => {
    assertTextingOn(texter(req));
    const did = numberForUser(req.user, req.params.id);
    const thread = threadOf(did, req.params.peer, { before: req.query.before ?? null });
    const can = sendability(did);
    res.json({ data: { ...thread, can_send: can.ok, reason: can.ok ? '' : can.reason } });
  }),
);

const sendSchema = z.object({
  to: z.string().min(1).max(40),
  text: z.string().max(5000).optional().default(''),
  media: z.object({ data: z.string().max(1_500_000) }).nullable().optional(),
});

router.post(
  '/numbers/:id/messages',
  throttle({ name: 'texting-send', limit: 60, windowMs: 60_000 }),
  wrap(async (req, res) => {
    const tenant = texter(req);
    assertTextingOn(tenant);
    const did = numberForUser(req.user, req.params.id);
    const body = parse(sendSchema, req.body);
    const row = await sendText({ tenant, did, user: req.user, to: body.to, text: body.text, media: body.media ?? null });
    audit(req, {
      action: 'texting.sent',
      entity: 'sms_message',
      entityId: row.id,
      tenantId: tenant.id,
      detail: { from: did.e164, to: row.to_number, segments: row.segments, pictures: row.media_count, simulated: row.simulated },
    });
    res.status(201).json({ data: { id: row.id, status: row.status, to: row.to_number, simulated: row.simulated } });
  }),
);

/** A picture on a message, for somebody who may read that conversation. */
router.get(
  '/media/:id',
  wrap(async (req, res) => {
    const media = pictureFor(req.user, req.params.id);
    if (!media) throw new HttpError(404, 'Not found');
    sendMedia(res, media);
  }),
);

function sendMedia(res, media) {
  const bytes = readStoredMedia(media);
  if (!bytes) throw new HttpError(404, 'That picture is not kept here');
  res.set('content-type', media.content_type || 'application/octet-stream');
  res.set('cache-control', 'private, max-age=300');
  res.set('x-content-type-options', 'nosniff');
  res.send(bytes);
}

/**
 * The carrier's copy of an outbound picture. Unauthenticated by nature -- a
 * carrier has no session -- so it carries a token signed for this one
 * attachment, held by nobody, and is good for an outbound picture only.
 */
export const mediaRouter = Router();
mediaRouter.get(
  '/:id',
  throttle({ name: 'texting-media', limit: 120, windowMs: 60_000 }),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const claims = verifyMediaToken('sms', req.query.token, id);
    if (!claims || claims.userId !== 0 || claims.staff) throw new HttpError(401, 'That link is invalid or has expired');
    const media = db.prepare('SELECT * FROM sms_media WHERE id = ?').get(id);
    const message = media && db.prepare('SELECT direction FROM sms_messages WHERE id = ?').get(media.message_id);
    if (!media || message?.direction !== 'out') throw new HttpError(404, 'Not found');
    sendMedia(res, media);
  }),
);

// ------------------------------------------------------------- setting it up

/** Everything about the account's texting, for its admins and for staff. */
function setupOf(tenant, req) {
  const brand = brandFor(tenant.id);
  const campaigns = db.prepare('SELECT * FROM sms_campaigns WHERE tenant_id = ? ORDER BY id').all(tenant.id);
  const people = db
    .prepare(`SELECT id, name, email, role FROM users WHERE tenant_id = ? AND status = 'active' ORDER BY name`)
    .all(tenant.id);
  const access = db.prepare('SELECT user_id FROM sms_number_people WHERE did_id = ?');
  const numbers = db
    .prepare(`SELECT * FROM dids WHERE tenant_id = ? AND status = 'active' ORDER BY e164`)
    .all(tenant.id)
    .map((d) => {
      const can = sendability(d);
      return {
        id: d.id,
        e164: d.e164,
        label: d.label,
        kind: isTollFree(d.e164) ? 'toll_free' : 'local',
        texting: Boolean(d.sms_enabled),
        campaign_id: d.sms_campaign_id ?? null,
        assignment: d.sms_assignment_status,
        messaging_profile: { id: d.messaging_profile_id, checked_at: d.messaging_profile_checked_at },
        tollfree: { status: d.tollfree_status, reason: d.tollfree_reason, request_id: d.tollfree_request_id, mode: d.tollfree_mode, checked_at: d.tollfree_checked_at, provider_status: d.tollfree_provider_status },
        people: access.all(d.id).map((r) => r.user_id),
        can_send: can.ok,
        reason: can.ok ? '' : can.reason,
      };
    });
  return {
    tenant_id: tenant.id,
    enabled: textingOn(tenant),
    daily_limit: dailyLimit(tenant),
    sent_today: sentTodayBy(tenant.id),
    retention_days: Number(tenant.texting_retention_days ?? 365),
    carrier: pick(carrier()),
    telnyx_ready: telnyxReady(),
    is_platform: Boolean(req.scope.isSuper),
    brand: brand ?? { ...ensureBlankBrand(), status: 'not_started' },
    brand_gaps: brandGaps(brand ?? {}),
    brand_awaiting_code: awaitingCode(brand),
    brand_locked: brandLocked(brand),
    campaigns: campaigns.map((c) => ({ ...c, gaps: campaignGaps(c), numbers: numbers.filter((n) => n.campaign_id === c.id).length })),
    numbers,
    people,
    opt_outs: db.prepare('SELECT count(*) AS n FROM sms_opt_outs WHERE tenant_id = ?').get(tenant.id).n,
    choices: { entity_types: ENTITY_TYPES, verticals: VERTICALS, use_cases: USE_CASES, states: STATES },
  };
}

function ensureBlankBrand() {
  return {
    mode: 'telnyx', reason: '', provider_id: '', provider_status: '', entity_type: 'PRIVATE_PROFIT', display_name: '',
    company_name: '', ein: '', first_name: '', last_name: '', mobile_phone: '', stock_symbol: '', stock_exchange: '',
    vertical: '', website: '', email: '', phone: '', street: '', city: '', state: '', postal_code: '', country: 'US',
  };
}

/** The account an admin (or staff inside it) is setting up. */
function setupTenant(req) {
  const tenant = req.scope.resolveTenant(req);
  requireCustomerAdmin(req);
  return tenant;
}

router.get(
  '/setup',
  wrap(async (req, res) => {
    const tenant = setupTenant(req);
    res.json({ data: setupOf(tenant, req) });
  }),
);

router.put(
  '/setup',
  wrap(async (req, res) => {
    const tenant = setupTenant(req);
    const body = parse(z.object({ retention_days: z.coerce.number().int().min(30).max(3650) }), req.body);
    db.prepare('UPDATE tenants SET texting_retention_days = ? WHERE id = ?').run(body.retention_days, tenant.id);
    audit(req, { action: 'texting.retention_changed', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: body });
    res.json({ data: setupOf(tenantRow(tenant.id), req) });
  }),
);

const text = (max) => z.string().trim().max(max).optional();
const brandSchema = z.object({
  entity_type: z.enum(ENTITY_TYPES).optional(),
  display_name: text(100),
  company_name: text(100),
  ein: z.string().trim().regex(/^(\d{2}-?\d{7})?$/, 'An EIN is nine digits, like 12-3456789').optional(),
  first_name: text(50),
  last_name: text(50),
  mobile_phone: text(20),
  stock_symbol: text(10),
  stock_exchange: text(20),
  vertical: z.enum(['', ...VERTICALS]).optional(),
  website: z.string().trim().max(100).regex(/^(https?:\/\/\S+)?$/, 'A website starts with https://').optional(),
  email: z.string().trim().email().or(z.literal('')).optional(),
  phone: text(20),
  street: text(100),
  city: text(100),
  state: z.string().trim().regex(/^([A-Z]{2})?$/, 'Use the two-letter state code').optional(),
  postal_code: z.string().trim().regex(/^(\d{5}(-\d{4})?)?$/, 'A ZIP code is five digits').optional(),
});

router.put(
  '/brand',
  wrap(async (req, res) => {
    const tenant = setupTenant(req);
    const body = parse(brandSchema, req.body);
    const brand = ensureBrand(tenant.id);
    if (brandLocked(brand)) {
      throw new HttpError(409, `The brand is ${brand.status === 'pending' ? 'waiting for the registry' : 'approved'}, so its details cannot be changed here.`);
    }
    for (const phoneField of ['phone', 'mobile_phone']) {
      if (body[phoneField]) {
        const p = toE164(body[phoneField]);
        if (!p.ok) throw new HttpError(422, 'Validation failed', { [phoneField]: p.reason });
        body[phoneField] = p.number;
      }
    }
    const fields = Object.keys(body);
    if (fields.length) {
      db.prepare(`UPDATE sms_brands SET ${fields.map((f) => `${f} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`)
        .run(...fields.map((f) => body[f]), brand.id);
    }
    // Corrected into another kind of business, no code will come: it has to be
    // submitted again, as what it now is.
    if (awaitingCode(brand) && body.entity_type && body.entity_type !== brand.entity_type) {
      db.prepare("UPDATE sms_brands SET status = 'not_started', reason = '' WHERE id = ?").run(brand.id);
    }
    // EIN is a business identifier, not a secret, but it has no place in a log line.
    audit(req, { action: 'texting.brand_edited', entity: 'sms_brand', entityId: brand.id, tenantId: tenant.id, detail: { fields } });
    res.json({ data: setupOf(tenant, req) });
  }),
);

/**
 * The code a sole proprietor is texted to prove who they are. Theirs to ask
 * for and theirs to type in: it goes to their own mobile, not to the platform.
 */
router.post(
  '/brand/code',
  throttle({ name: 'texting-brand-code', limit: 5, windowMs: 15 * 60_000 }),
  wrap(async (req, res) => {
    const tenant = setupTenant(req);
    const brand = await sendBrandCode(tenant.id);
    audit(req, { action: 'texting.brand_code_sent', entity: 'sms_brand', entityId: brand.id, tenantId: tenant.id, detail: { to: brand.mobile_phone } });
    res.json({ data: setupOf(tenant, req) });
  }),
);

router.post(
  '/brand/code/confirm',
  throttle({ name: 'texting-brand-code-confirm', limit: 10, windowMs: 15 * 60_000 }),
  wrap(async (req, res) => {
    const tenant = setupTenant(req);
    const body = parse(
      z.object({ code: z.string().trim().regex(/^[A-Za-z0-9]{4,12}$/, 'Type the code from the text message, without spaces') }),
      req.body,
    );
    const brand = await confirmBrandCode(tenant.id, body.code);
    audit(req, { action: 'texting.brand_code_confirmed', entity: 'sms_brand', entityId: brand.id, tenantId: tenant.id, detail: { status: brand.status } });
    res.json({ data: setupOf(tenant, req) });
  }),
);

const campaignSchema = z.object({
  name: text(60),
  use_case: z.enum(USE_CASES).optional(),
  description: text(1000),
  message_flow: text(2000),
  sample1: text(1000),
  sample2: text(1000),
  help_message: text(320),
  opt_out_message: text(320),
  embedded_link: z.coerce.boolean().optional(),
  embedded_phone: z.coerce.boolean().optional(),
  age_gated: z.coerce.boolean().optional(),
  direct_lending: z.coerce.boolean().optional(),
});

function campaignOf(tenant, id) {
  const c = db.prepare('SELECT * FROM sms_campaigns WHERE id = ? AND tenant_id = ?').get(Number(id), tenant.id);
  if (!c) throw new HttpError(404, 'Campaign not found');
  return c;
}

function writeCampaign(id, body) {
  const fields = Object.keys(body);
  if (!fields.length) return;
  const val = (f) => (typeof body[f] === 'boolean' ? (body[f] ? 1 : 0) : body[f]);
  db.prepare(`UPDATE sms_campaigns SET ${fields.map((f) => `${f} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`)
    .run(...fields.map(val), id);
}

router.post(
  '/campaigns',
  wrap(async (req, res) => {
    const tenant = setupTenant(req);
    const body = parse(campaignSchema, req.body);
    const count = db.prepare('SELECT count(*) AS n FROM sms_campaigns WHERE tenant_id = ?').get(tenant.id).n;
    if (count >= 20) throw new HttpError(422, 'An account can have up to 20 campaigns');
    const row = db.prepare('INSERT INTO sms_campaigns (tenant_id) VALUES (?) RETURNING id').get(tenant.id);
    writeCampaign(row.id, { name: body.name || `Campaign ${count + 1}`, ...body });
    audit(req, { action: 'texting.campaign_created', entity: 'sms_campaign', entityId: row.id, tenantId: tenant.id, detail: { use_case: body.use_case } });
    res.status(201).json({ data: setupOf(tenant, req) });
  }),
);

router.put(
  '/campaigns/:id',
  wrap(async (req, res) => {
    const tenant = setupTenant(req);
    const c = campaignOf(tenant, req.params.id);
    const body = parse(campaignSchema, req.body);
    const onlyName = Object.keys(body).every((k) => k === 'name');
    if (!onlyName && (c.status === 'pending' || c.status === 'approved')) {
      throw new HttpError(409, `This campaign is ${c.status === 'pending' ? 'waiting for approval' : 'approved'}, so only its name can be changed here.`);
    }
    writeCampaign(c.id, body);
    audit(req, { action: 'texting.campaign_edited', entity: 'sms_campaign', entityId: c.id, tenantId: tenant.id, detail: { fields: Object.keys(body) } });
    res.json({ data: setupOf(tenant, req) });
  }),
);

router.delete(
  '/campaigns/:id',
  wrap(async (req, res) => {
    const tenant = setupTenant(req);
    const c = campaignOf(tenant, req.params.id);
    if (c.status !== 'not_started' && c.status !== 'rejected') {
      throw new HttpError(409, 'A campaign that was submitted is ended at the registry, not deleted here. Ask your provider.');
    }
    db.prepare('UPDATE dids SET sms_campaign_id = NULL, sms_assignment_status = \'\' WHERE sms_campaign_id = ? AND tenant_id = ?').run(c.id, tenant.id);
    db.prepare('DELETE FROM sms_campaigns WHERE id = ?').run(c.id);
    audit(req, { action: 'texting.campaign_deleted', entity: 'sms_campaign', entityId: c.id, tenantId: tenant.id, detail: { name: c.name } });
    res.json({ data: setupOf(tenant, req) });
  }),
);

const numberSchema = z.object({
  texting: z.coerce.boolean().optional(),
  campaign_id: z.preprocess((v) => (v === '' || v === undefined ? undefined : v), z.coerce.number().int().positive().nullable().optional()),
  people: z.array(z.coerce.number().int().positive()).max(500).optional(),
});

router.put(
  '/numbers/:id',
  wrap(async (req, res) => {
    const tenant = setupTenant(req);
    const did = db.prepare(`SELECT * FROM dids WHERE id = ? AND tenant_id = ? AND status = 'active'`).get(Number(req.params.id), tenant.id);
    if (!did) throw new HttpError(404, 'Number not found');
    const body = parse(numberSchema, req.body);
    // Either way: before texting, `sms_enabled` was the operator's alone and
    // chose which number sends voicemail notices, so while texting is off
    // this screen leaves it exactly where the operator put it.
    if (body.texting !== undefined && !textingOn(tenant)) {
      throw new HttpError(403, 'Texting is not turned on for this account yet. Your provider turns it on.');
    }
    if (body.campaign_id) {
      campaignOf(tenant, body.campaign_id);
      if (isTollFree(did.e164)) throw new HttpError(422, 'A toll-free number is verified on its own and is not assigned to a 10DLC campaign');
    }
    if (body.people) {
      const ok = new Set(db.prepare('SELECT id FROM users WHERE tenant_id = ?').all(tenant.id).map((r) => r.id));
      if (body.people.some((id) => !ok.has(id))) throw new HttpError(422, 'Somebody in that list is not on this account');
    }
    db.transaction(() => {
      if (body.texting !== undefined) db.prepare('UPDATE dids SET sms_enabled = ? WHERE id = ?').run(body.texting ? 1 : 0, did.id);
      if (body.campaign_id !== undefined && (body.campaign_id ?? null) !== (did.sms_campaign_id ?? null)) {
        // A new campaign is a new assignment at the carrier, not the old one's.
        db.prepare("UPDATE dids SET sms_campaign_id = ?, sms_assignment_status = '' WHERE id = ?").run(body.campaign_id ?? null, did.id);
      }
      if (body.people) {
        db.prepare('DELETE FROM sms_number_people WHERE did_id = ?').run(did.id);
        const add = db.prepare('INSERT INTO sms_number_people (did_id, user_id) VALUES (?, ?)');
        for (const id of new Set(body.people)) add.run(did.id, id);
      }
    })();
    audit(req, { action: 'texting.number_changed', entity: 'did', entityId: did.id, tenantId: tenant.id, detail: { number: did.e164, ...body } });
    res.json({ data: setupOf(tenant, req) });
  }),
);

// A toll-free number's verification form. The account's own administrator can
// fill it in -- it is about their business and their texts -- and the platform
// sends it, as with the brand.

/** One line of an answer. The boxes are tall, and people press Enter in them. */
const line = (max = 500) => z.string().max(max * 2).transform((v) => v.replace(/\s+/g, ' ').trim()).pipe(z.string().max(max, `At most ${max} characters`));
/** A page anybody can open: the carriers' reviewers have no way into a private one. */
const webPage = line()
  .refine((v) => {
    if (v === '') return true;
    if (!/^https?:\/\//i.test(v) || !URL.canParse(v)) return false;
    const { hostname } = new URL(v);
    return hostname.includes('.') && !/^[\d.]+$/.test(hostname);
  }, 'A web address anybody can open, starting with https://');

const tollFreeSchema = z.object({
  entity_type: z.enum(ENTITY_TYPES).optional(),
  business_name: line().optional(),
  doing_business_as: line().optional(),
  registration_number: line(60).optional(),
  registration_type: z.enum(['', ...REGISTRATION_TYPES]).optional(),
  registration_country: line(2).transform((v) => v.toUpperCase()).pipe(z.string().regex(/^([A-Z]{2})?$/, 'Use the two-letter country code, like US')).optional(),
  website: webPage.optional(),
  street: line().optional(),
  street2: line().optional(),
  city: line().optional(),
  state: line().transform(stateName).pipe(z.string().regex(/^(.{3,})?$/, 'Use the full name of the state, like Ohio')).optional(),
  postal_code: line(20).optional(),
  contact_first_name: line().optional(),
  contact_last_name: line().optional(),
  contact_email: z.string().trim().max(254).email('That is not an email address').or(z.literal('')).optional(),
  contact_phone: line(40).optional(),
  volume: z.enum(['', ...VOLUMES]).optional(),
  use_case: z.enum(['', ...TOLLFREE_USE_CASES]).optional(),
  use_case_summary: line().optional(),
  sample_messages: line().optional(),
  opt_in: line().optional(),
  opt_in_links: z.array(webPage).max(10, 'At most ten links').transform((v) => v.filter(Boolean)).optional(),
  opt_in_reply: line().optional(),
  opt_in_keywords: line().optional(),
  help_reply: line().optional(),
  privacy_url: webPage.optional(),
  terms_url: webPage.optional(),
  age_gated: z.boolean().optional(),
  more: line().optional(),
  provider_name: line().optional(),
});

/** One of the account's own numbers. A number that has moved away is not. */
function numberOf(tenant, id) {
  const did = db.prepare('SELECT * FROM dids WHERE id = ? AND tenant_id = ?').get(Number(id), tenant.id);
  if (!did) throw new HttpError(404, 'Number not found');
  return did;
}

router.get(
  '/numbers/:id/tollfree-form',
  wrap(async (req, res) => {
    const tenant = setupTenant(req);
    res.json({ data: tollFreeForm(numberOf(tenant, req.params.id), { platform: req.scope.isSuper }) });
  }),
);

router.put(
  '/numbers/:id/tollfree-form',
  wrap(async (req, res) => {
    const tenant = setupTenant(req);
    const did = numberOf(tenant, req.params.id);
    const { revision, values } = parse(z.object({ revision: z.number().int().min(0).optional(), values: tollFreeSchema }), req.body);
    if (values.contact_phone) {
      const p = toE164(values.contact_phone);
      if (!p.ok) throw new HttpError(422, 'Validation failed', { contact_phone: p.reason });
      values.contact_phone = p.number;
    }
    if (values.registration_type === 'EIN' && values.registration_number && !/^\d{2}-?\d{7}$/.test(values.registration_number)) {
      throw new HttpError(422, 'Validation failed', { registration_number: 'An EIN is nine digits, like 12-3456789' });
    }
    saveTollFreeForm(did, values, { revision, platform: req.scope.isSuper });
    // The answers are in the form, and have no place in a log line.
    audit(req, { action: 'texting.tollfree_edited', entity: 'did', entityId: did.id, tenantId: tenant.id, detail: { number: did.e164, fields: Object.keys(values) } });
    res.json({ data: tollFreeForm(did, { platform: req.scope.isSuper }) });
  }),
);

router.get(
  '/opt-outs',
  wrap(async (req, res) => {
    const tenant = setupTenant(req);
    res.json({
      data: db
        .prepare('SELECT number, keyword, source, opted_out_at FROM sms_opt_outs WHERE tenant_id = ? ORDER BY opted_out_at DESC LIMIT 1000')
        .all(tenant.id),
    });
  }),
);

/**
 * Somebody who asked, some other way, not to be texted. Only ever added
 * here: taking a person off the list is theirs to do, by texting START. (A
 * block nobody asked for is undone by the platform, below.)
 */
router.post(
  '/opt-outs',
  wrap(async (req, res) => {
    const tenant = setupTenant(req);
    const body = parse(z.object({ number: z.string().min(1).max(40) }), req.body);
    const p = toE164(body.number);
    if (!p.ok) throw new HttpError(422, p.reason);
    if (!optOutOf(tenant.id, p.number) || optOutOf(tenant.id, p.number).source === 'carrier') recordOptOut(tenant.id, p.number, { keyword: '', source: 'admin' });
    audit(req, { action: 'texting.opted_out', entity: 'tenant', entityId: tenant.id, tenantId: tenant.id, detail: { number: p.number, by: 'administrator' } });
    res.status(201).json({ data: { number: p.number } });
  }),
);

// ------------------------------------------------------------- the platform

router.put(
  '/platform',
  wrap(async (req, res) => {
    platformOnly(req);
    const tenant = req.scope.resolveTenant(req);
    const body = parse(
      z.object({ enabled: z.coerce.boolean().optional(), daily_limit: z.coerce.number().int().min(0).max(100000).optional() }),
      req.body,
    );
    if (body.enabled !== undefined) db.prepare('UPDATE tenants SET texting_enabled = ?, texting_used = MAX(texting_used, ?) WHERE id = ?').run(body.enabled ? 1 : 0, body.enabled ? 1 : 0, tenant.id);
    if (body.daily_limit !== undefined) db.prepare('UPDATE tenants SET texting_daily_limit = ? WHERE id = ?').run(body.daily_limit, tenant.id);
    audit(req, {
      action: body.enabled === undefined ? 'texting.limit_changed' : body.enabled ? 'texting.enabled' : 'texting.disabled',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: body,
    });
    res.json({ data: setupOf(tenantRow(tenant.id), req) });
  }),
);

/** Takes off somebody who was put on the list by a carrier refusal that was not a STOP. */
router.post(
  '/platform/opt-outs/undo',
  wrap(async (req, res) => {
    platformOnly(req);
    const tenant = req.scope.resolveTenant(req);
    const body = parse(z.object({ number: z.string().min(1).max(40) }), req.body);
    const p = toE164(body.number);
    if (!p.ok) throw new HttpError(422, p.reason);
    const was = await undoCarrierOptOut(tenant.id, p.number);
    audit(req, {
      action: 'texting.opt_out_undone',
      entity: 'tenant',
      entityId: tenant.id,
      tenantId: tenant.id,
      detail: { number: p.number, recorded_at: was.opted_out_at, why: 'The carrier holds no STOP from this number' },
    });
    res.json({ data: { number: p.number } });
  }),
);

/** The messaging profiles on the platform's carrier account, to choose one for a number. */
router.get(
  '/platform/messaging-profiles',
  wrap(async (req, res) => {
    platformOnly(req);
    res.json({ data: await messagingProfiles() });
  }),
);

/** What Telnyx already holds for a toll-free number, for one that was sent from its own portal. */
router.get(
  '/platform/numbers/:id/tollfree-requests',
  wrap(async (req, res) => {
    platformOnly(req);
    const tenant = req.scope.resolveTenant(req);
    res.json({ data: await requestsAtTelnyx(numberOf(tenant, req.params.id)) });
  }),
);

const manualSchema = z.object({
  provider_id: z.string().trim().max(100).optional().default(''),
  status: z.enum(STATES),
  reason: z.string().trim().max(500).optional().default(''),
});

router.post(
  '/platform/brand/:action',
  wrap(async (req, res) => {
    platformOnly(req);
    const tenant = req.scope.resolveTenant(req);
    let brand;
    if (req.params.action === 'submit') brand = await submitBrand(tenant.id);
    else if (req.params.action === 'refresh') brand = await refreshBrand(tenant.id);
    else if (req.params.action === 'manual') {
      const body = parse(manualSchema, req.body);
      if (body.status === 'rejected' && !body.reason) throw new HttpError(422, 'Say why it was rejected');
      brand = setBrandManually(tenant.id, body);
    } else throw new HttpError(404, 'Not found');
    audit(req, {
      action: `texting.brand_${req.params.action === 'manual' ? 'recorded' : req.params.action === 'submit' ? 'submitted' : 'checked'}`,
      entity: 'sms_brand',
      entityId: brand.id,
      tenantId: tenant.id,
      detail: { status: brand.status, provider_id: brand.provider_id, mode: brand.mode },
    });
    res.json({ data: setupOf(tenant, req) });
  }),
);

router.post(
  '/platform/campaigns/:id/:action',
  wrap(async (req, res) => {
    platformOnly(req);
    const tenant = req.scope.resolveTenant(req);
    let c = campaignOf(tenant, req.params.id);
    if (req.params.action === 'submit') c = await submitCampaign(c);
    else if (req.params.action === 'refresh') c = await refreshCampaign(c);
    else if (req.params.action === 'manual') {
      const body = parse(manualSchema, req.body);
      if (body.status === 'rejected' && !body.reason) throw new HttpError(422, 'Say why it was rejected');
      c = setCampaignManually(c, body);
    } else throw new HttpError(404, 'Not found');
    audit(req, {
      action: `texting.campaign_${req.params.action === 'manual' ? 'recorded' : req.params.action === 'submit' ? 'submitted' : 'checked'}`,
      entity: 'sms_campaign',
      entityId: c.id,
      tenantId: tenant.id,
      detail: { status: c.status, provider_id: c.provider_id, mode: c.mode },
    });
    res.json({ data: setupOf(tenant, req) });
  }),
);

router.post(
  '/platform/numbers/:id/:action',
  wrap(async (req, res) => {
    platformOnly(req);
    const tenant = req.scope.resolveTenant(req);
    let did = db.prepare('SELECT * FROM dids WHERE id = ? AND tenant_id = ?').get(Number(req.params.id), tenant.id);
    if (!did) throw new HttpError(404, 'Number not found');
    let detail = {};
    switch (req.params.action) {
      case 'assign':
        detail = { assignment: await assignNumber(did) };
        break;
      case 'assignment':
        detail = { assignment: await refreshAssignment(did) };
        break;
      case 'tollfree': {
        if (!isTollFree(did.e164)) throw new HttpError(422, 'That is not a toll-free number');
        const body = parse(
          z.object({
            request_id: z.string().trim().max(100).optional(),
            status: z.enum(STATES).optional(),
            reason: z.string().trim().max(500).optional().default(''),
          }),
          req.body,
        );
        if (body.status === 'rejected' && !body.reason) throw new HttpError(422, 'Say why it was rejected');
        db.prepare(
          `UPDATE dids SET tollfree_request_id = coalesce(?, tollfree_request_id),
                  tollfree_status = coalesce(?, tollfree_status),
                  tollfree_reason = CASE WHEN ? IS NOT NULL THEN ? ELSE tollfree_reason END,
                  tollfree_mode = CASE WHEN ? IS NOT NULL THEN 'manual' ELSE tollfree_mode END,
                  tollfree_provider_status = CASE WHEN ? IS NOT NULL THEN '' ELSE tollfree_provider_status END
            WHERE id = ?`,
        ).run(body.request_id ?? null, body.status ?? null, body.status ?? null, body.status === 'rejected' ? body.reason : '', body.status ?? null, body.status ?? null, did.id);
        detail = body;
        break;
      }
      case 'profile': {
        const body = parse(z.object({ profile_id: z.string().trim().min(1, 'Choose a messaging profile').max(100) }), req.body);
        const set = await setMessagingProfile(did, body.profile_id);
        did = set.did;
        detail = { profile_id: did.messaging_profile_id, profile: set.name };
        break;
      }
      case 'profile-refresh':
        did = await checkMessagingProfile(did);
        detail = { profile_id: did.messaging_profile_id };
        break;
      case 'tollfree-refresh':
        did = await refreshTollFree(did);
        detail = { status: did.tollfree_status };
        break;
      case 'tollfree-send': {
        const body = parse(
          z.object({
            revision: z.number().int().positive(),
            checked: z.literal(true, { error: 'Say that you have checked every field' }),
            verify_token: z.string().trim().max(500).optional(),
          }),
          req.body,
        );
        const sent = await sendVerification(did, { revision: body.revision, verifyToken: body.verify_token });
        did = sent.did;
        detail = { request_id: did.tollfree_request_id, corrected: sent.corrected };
        break;
      }
      case 'tollfree-use': {
        const body = parse(z.object({ request_id: z.string().trim().min(1).max(100), copy: z.boolean().optional().default(false) }), req.body);
        did = await useRequest(did, body.request_id, { copy: body.copy });
        detail = { request_id: did.tollfree_request_id, status: did.tollfree_status, copied: body.copy };
        break;
      }
      case 'tollfree-delete':
        detail = { request_id: did.tollfree_request_id };
        did = await deleteRequest(did);
        break;
      default:
        throw new HttpError(404, 'Not found');
    }
    audit(req, { action: `texting.number_${req.params.action.replace('-', '_')}`, entity: 'did', entityId: did.id, tenantId: tenant.id, detail: { number: did.e164, ...detail } });
    res.json({ data: setupOf(tenantRow(tenant.id), req) });
  }),
);
