import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { telnyxRequest } from './telnyx.js';
import { isTollFree } from './texting.js';
import { toE164 } from './sms.js';
import { brandForTenant } from './branding.js';

/**
 * 10DLC brand and campaign registration, and toll-free verification.
 *
 * US carriers deliver application texts from a local number only when the
 * business (the brand) and what it sends (the campaign) are registered with
 * The Campaign Registry, and the number is attached to the campaign. A
 * toll-free number has no campaign; it is verified on its own.
 *
 * Two ways in, because a platform may not want the portal spending money at
 * the registry on its behalf:
 *
 *   telnyx  -- the portal submits through the Telnyx 10DLC API and reads the
 *              verdict back (on request, on Telnyx's webhook, and on a slow
 *              sweep).
 *   manual  -- the operator registers in the Telnyx portal and types the ids
 *              and the outcome here.
 *
 * Either way the result is the same four words (texting.js STATES), and the
 * carrier's own word is kept beside it so nobody has to guess what "pending"
 * was hiding.
 */

const apiKey = () => process.env.TELNYX_API_KEY || '';
export const telnyxReady = () => Boolean(apiKey());

const call = (method, path, body) =>
  telnyxRequest({ apiKey: apiKey(), method, path, body, what: '10DLC registration' });

// ----------------------------------------------------------------- verdicts ---

/**
 * A brand, in our words. The registry answers twice -- whether the
 * registration went through, and whether it could verify the business -- and
 * a brand it could not verify is as good as rejected: campaigns under it are
 * refused.
 *
 * A sole proprietor is verified another way: by typing back a code texted to
 * their mobile. Until they have, the registry has nothing against them -- it
 * is waiting -- so that is pending, not rejected. `was` is where the brand
 * stands here: one already in use is not taken out of use because the
 * registry words an old verification differently.
 */
export function brandVerdict(b, { entityType = '', was = '' } = {}) {
  const status = String(b?.status ?? '').toUpperCase();
  const identity = String(b?.identityStatus ?? '').toUpperCase();
  const reason = reasonsOf(b?.failureReasons);
  if (status === 'REGISTRATION_FAILED') return { status: 'rejected', reason: reason || 'The registry refused the brand registration.' };
  if (status === 'REGISTRATION_PENDING' || !status) return { status: 'pending', reason: '' };
  if (String(b?.entityType || entityType).toUpperCase() === 'SOLE_PROPRIETOR') {
    if (['VERIFIED', 'VETTED_VERIFIED'].includes(identity)) return { status: 'approved', reason: '' };
    if (was === 'approved' && identity !== 'UNVERIFIED') return { status: 'approved', reason: '' };
    return { status: 'pending', reason: '' };
  }
  if (identity === 'UNVERIFIED') {
    return {
      status: 'rejected',
      reason:
        reason ||
        'The registry could not verify the business. The legal name, EIN and address must match the IRS records exactly.',
    };
  }
  return { status: 'approved', reason: '' };
}

/**
 * A campaign, in our words. Accepted by the registry is not yet sendable:
 * the mobile carriers review it after, and only once it is provisioned with
 * them does a text get through.
 */
export function campaignVerdict(c) {
  const s = String(c?.campaignStatus ?? '').toUpperCase();
  const reason = reasonsOf(c?.failureReasons);
  if (String(c?.status ?? '').toUpperCase() === 'EXPIRED' || s === 'TCR_EXPIRED') {
    return { status: 'rejected', reason: 'The campaign has expired and has to be renewed.' };
  }
  switch (s) {
    case 'MNO_PROVISIONED':
      return { status: 'approved', reason: '' };
    case 'TCR_FAILED':
    case 'TELNYX_FAILED':
    case 'MNO_REJECTED':
    case 'MNO_PROVISIONING_FAILED':
      return { status: 'rejected', reason: reason || `Refused (${s}).` };
    case 'TCR_SUSPENDED':
      return { status: 'rejected', reason: reason || 'The registry suspended the campaign.' };
    default:
      // TCR_PENDING, TCR_ACCEPTED, TELNYX_ACCEPTED, MNO_PENDING, MNO_ACCEPTED,
      // and anything newer: still on its way.
      return { status: 'pending', reason: '' };
  }
}

export function assignmentVerdict(a) {
  const s = String(a?.assignmentStatus ?? '').toUpperCase();
  if (s === 'ASSIGNED') return 'assigned';
  if (s.startsWith('FAILED')) return 'failed';
  if (s.startsWith('PENDING')) return 'pending';
  return '';
}

export function tollFreeVerdict(v) {
  const s = String(v?.verificationStatus ?? '').trim().toLowerCase();
  // The schema says Verified; the guide's own example answers Approved.
  if (s === 'verified' || s === 'approved') return { status: 'approved', reason: '' };
  if (s === 'rejected') return { status: 'rejected', reason: String(v?.reason ?? '').slice(0, 500) || 'Rejected by the carrier.' };
  // Sent back with a question. It is still open, and nothing moves until
  // somebody here answers it, so what was asked is kept.
  if (s === 'waiting for customer') return { status: 'pending', reason: String(v?.reason ?? '').slice(0, 500) };
  return { status: 'pending', reason: '' };
}

function reasonsOf(raw) {
  if (!raw) return '';
  if (Array.isArray(raw)) return raw.map((r) => (typeof r === 'string' ? r : r?.description ?? r?.message ?? '')).filter(Boolean).join('; ').slice(0, 500);
  return String(raw).slice(0, 500);
}

// ------------------------------------------------------------------- brand ---

export function ensureBrand(tenantId) {
  db.prepare('INSERT INTO sms_brands (tenant_id) VALUES (?) ON CONFLICT (tenant_id) DO NOTHING').run(Number(tenantId));
  return db.prepare('SELECT * FROM sms_brands WHERE tenant_id = ?').get(Number(tenantId));
}

/** What the registry needs before a brand can be submitted, as a list of what is missing. */
export function brandGaps(b) {
  const gaps = [];
  const need = (field, label) => !String(b?.[field] ?? '').trim() && gaps.push(label);
  need('display_name', 'the brand name');
  need('email', 'a contact email');
  need('phone', 'a contact phone number');
  need('street', 'the street address');
  need('city', 'the city');
  need('state', 'the state');
  need('postal_code', 'the ZIP code');
  need('vertical', 'the industry');
  if (b?.entity_type === 'SOLE_PROPRIETOR') {
    need('first_name', 'the first name');
    need('last_name', 'the last name');
    need('mobile_phone', 'a mobile number for the one-time check');
  } else {
    need('company_name', 'the legal company name');
    need('ein', 'the EIN');
    if (b?.entity_type === 'PUBLIC_PROFIT') {
      need('stock_symbol', 'the stock symbol');
      need('stock_exchange', 'the stock exchange');
    }
  }
  return gaps;
}

/**
 * Whether what stands between a sole proprietor and an approved brand is the
 * code. Includes one marked rejected here before that was understood.
 */
export const awaitingCode = (b) =>
  b?.entity_type === 'SOLE_PROPRIETOR' && b.mode === 'telnyx' && Boolean(b.provider_id) &&
  (b.status === 'pending' || (b.status === 'rejected' && /UNVERIFIED/.test(b.provider_status)));

/** Details can be corrected while only the code is missing: a wrong mobile number is why it never came. */
export const brandLocked = (b) =>
  b?.status === 'approved' || (b?.status === 'pending' && !(awaitingCode(b) && !/REGISTRATION_PENDING/.test(b.provider_status)));

function brandForCode(tenantId) {
  const b = ensureBrand(tenantId);
  if (b.entity_type !== 'SOLE_PROPRIETOR') throw new HttpError(409, 'Only a sole proprietor is checked with a code. This business is checked against its EIN.');
  if (b.status === 'approved') throw new HttpError(409, 'This brand is already approved, so no code is needed.');
  if (!awaitingCode(b)) throw new HttpError(409, 'The brand has to be submitted to the registry before the code can be sent.');
  if (!telnyxReady()) throw new HttpError(503, 'This platform has no Telnyx API key, so the code cannot be sent from here. Use the Telnyx portal.');
  return b;
}

/** Has the registry text a sole proprietor their one-time code. Again, if it is asked again. */
export async function sendBrandCode(tenantId) {
  const b = brandForCode(tenantId);
  const { brand } = brandForTenant(tenantId);
  await call('POST', `/10dlc/brand/${encodeURIComponent(b.provider_id)}/smsOtp`, {
    // The registry puts the code where @OTP_PIN@ is, and refuses the text without it.
    pinSms: `Your ${brand.name} business texting code is @OTP_PIN@. It works for 24 hours.`,
    successSms: `Thank you. Your business is now registered for texting with ${brand.name}.`,
  });
  return db
    .prepare(
      `UPDATE sms_brands SET status = 'pending', reason = '', code_sent_at = datetime('now'), updated_at = datetime('now')
        WHERE id = ? RETURNING *`,
    )
    .get(b.id);
}

/** Hands the code back, then reads where that leaves the brand. */
export async function confirmBrandCode(tenantId, code) {
  const b = brandForCode(tenantId);
  try {
    await call('PUT', `/10dlc/brand/${encodeURIComponent(b.provider_id)}/smsOtp`, { otpPin: code });
  } catch (err) {
    if (![400, 422].includes(err.providerStatus)) throw err;
    throw new HttpError(422, `The registry did not accept that code (${err.message}). Check it, or have a new one sent.`);
  }
  return refreshBrand(tenantId);
}

export async function submitBrand(tenantId) {
  const b = ensureBrand(tenantId);
  if (b.status === 'approved') throw new HttpError(409, 'The brand is already approved');
  if (b.provider_id && brandLocked(b)) throw new HttpError(409, 'The brand is already submitted and waiting for the registry');
  const gaps = brandGaps(b);
  if (gaps.length) throw new HttpError(422, `Fill in ${gaps.join(', ')} before submitting the brand.`);
  if (!telnyxReady()) {
    throw new HttpError(503, 'This platform has no Telnyx API key, so the brand cannot be submitted from here. Use manual mode.');
  }

  const sole = b.entity_type === 'SOLE_PROPRIETOR';
  const body = {
    entityType: b.entity_type,
    displayName: b.display_name,
    country: b.country || 'US',
    email: b.email,
    phone: b.phone,
    street: b.street,
    city: b.city,
    state: b.state,
    postalCode: b.postal_code,
    vertical: b.vertical,
    ...(b.website ? { website: b.website } : {}),
    ...(sole
      ? { firstName: b.first_name, lastName: b.last_name }
      : { companyName: b.company_name, ein: b.ein }),
    ...(b.entity_type === 'PUBLIC_PROFIT'
      ? { stockSymbol: b.stock_symbol, stockExchange: b.stock_exchange, businessContactEmail: b.email }
      : {}),
    ...(webhookUrl() ? { webhookURL: webhookUrl() } : {}),
  };
  // A brand the registry already has -- one that was rejected and has been
  // corrected -- is updated where it is, not registered a second time: each
  // registration is billed, and a second brand for the same business is one
  // more thing for the registry to refuse.
  //
  // Except for a sole proprietor's mobile number, which the registry takes
  // only when a brand is made. The code goes to that number, so one with a
  // wrong number can never be finished and has to be registered again.
  const at = `/10dlc/brand/${encodeURIComponent(b.provider_id)}`;
  const theirs = b.provider_id && sole ? toE164((await call('GET', at))?.mobilePhone) : null;
  const wrongMobile = Boolean(theirs?.ok) && theirs.number !== b.mobile_phone;
  const res = b.provider_id && !wrongMobile
    ? await call('PUT', at, body)
    : await call('POST', '/10dlc/brand', sole ? { ...body, mobilePhone: b.mobile_phone } : body);
  const verdict = brandVerdict(res, { entityType: b.entity_type, was: b.status });
  return db
    .prepare(
      `UPDATE sms_brands SET mode = 'telnyx', provider_id = ?, provider_status = ?, status = ?, reason = ?,
              submitted_at = datetime('now'), checked_at = datetime('now'), updated_at = datetime('now'),
              decided_at = CASE WHEN ? IN ('approved','rejected') THEN datetime('now') ELSE NULL END
        WHERE id = ? RETURNING *`,
    )
    .get(String(res?.brandId || b.provider_id || ''), providerWord(res?.status, res?.identityStatus), verdict.status, verdict.reason, verdict.status, b.id);
}

export async function refreshBrand(tenantId) {
  const b = ensureBrand(tenantId);
  if (b.mode !== 'telnyx' || !b.provider_id) return b;
  if (!telnyxReady()) throw new HttpError(503, 'This platform has no Telnyx API key, so it cannot ask the registry.');
  const res = await call('GET', `/10dlc/brand/${encodeURIComponent(b.provider_id)}`);
  return applyBrand(b, res);
}

function applyBrand(b, res) {
  const verdict = brandVerdict(res, { entityType: b.entity_type, was: b.status });
  noteChange(b.tenant_id, 'sms_brand', b.id, b.status, verdict, 'texting.brand_status');
  return db
    .prepare(
      `UPDATE sms_brands SET provider_status = ?, status = ?, reason = ?, checked_at = datetime('now'),
              updated_at = CASE WHEN status != ? THEN datetime('now') ELSE updated_at END,
              decided_at = CASE WHEN ? IN ('approved','rejected') AND status != ? THEN datetime('now') ELSE decided_at END
        WHERE id = ? RETURNING *`,
    )
    .get(providerWord(res?.status, res?.identityStatus), verdict.status, verdict.reason, verdict.status, verdict.status, verdict.status, b.id);
}

/** The operator's own record of a registration done elsewhere. */
export function setBrandManually(tenantId, { provider_id = '', status, reason = '' }) {
  const b = ensureBrand(tenantId);
  return db
    .prepare(
      `UPDATE sms_brands SET mode = 'manual', provider_id = ?, provider_status = '', status = ?, reason = ?,
              submitted_at = coalesce(submitted_at, CASE WHEN ? != 'not_started' THEN datetime('now') END),
              decided_at = CASE WHEN ? IN ('approved','rejected') THEN datetime('now') ELSE NULL END,
              updated_at = datetime('now')
        WHERE id = ? RETURNING *`,
    )
    .get(provider_id, status, status === 'rejected' ? reason : '', status, status, b.id);
}

// ---------------------------------------------------------------- campaign ---

export function campaignGaps(c) {
  const gaps = [];
  const need = (field, label) => !String(c?.[field] ?? '').trim() && gaps.push(label);
  need('use_case', 'the use case');
  need('description', 'a description of what is sent');
  need('message_flow', 'how people agree to receive texts');
  need('sample1', 'a first sample message');
  need('sample2', 'a second sample message');
  need('help_message', 'the reply to HELP');
  need('opt_out_message', 'the reply to STOP');
  return gaps;
}

export async function submitCampaign(campaign) {
  if (campaign.status === 'approved') throw new HttpError(409, 'The campaign is already approved');
  if (campaign.status === 'pending' && campaign.provider_id) throw new HttpError(409, 'The campaign is already submitted');
  const brand = ensureBrand(campaign.tenant_id);
  if (brand.status !== 'approved' || !brand.provider_id) {
    throw new HttpError(409, 'The brand has to be approved, with its registry id, before a campaign can be submitted.');
  }
  const gaps = campaignGaps(campaign);
  if (gaps.length) throw new HttpError(422, `Fill in ${gaps.join(', ')} before submitting the campaign.`);
  if (!telnyxReady()) {
    throw new HttpError(503, 'This platform has no Telnyx API key, so the campaign cannot be submitted from here. Use manual mode.');
  }
  const res = await call('POST', '/10dlc/campaignBuilder', {
    brandId: brand.provider_id,
    usecase: campaign.use_case,
    description: campaign.description,
    messageFlow: campaign.message_flow,
    sample1: campaign.sample1,
    sample2: campaign.sample2,
    helpMessage: campaign.help_message,
    optoutMessage: campaign.opt_out_message,
    helpKeywords: 'HELP,INFO',
    optoutKeywords: 'STOP,STOPALL,UNSUBSCRIBE,CANCEL,END,QUIT,REVOKE,OPTOUT',
    optinKeywords: 'START,UNSTOP',
    subscriberOptin: true,
    subscriberOptout: true,
    subscriberHelp: true,
    embeddedLink: Boolean(campaign.embedded_link),
    embeddedPhone: Boolean(campaign.embedded_phone),
    ageGated: Boolean(campaign.age_gated),
    directLending: Boolean(campaign.direct_lending),
    numberPool: false,
    autoRenewal: true,
    termsAndConditions: true,
    ...(webhookUrl() ? { webhookURL: webhookUrl() } : {}),
  });
  const verdict = campaignVerdict(res);
  return db
    .prepare(
      `UPDATE sms_campaigns SET mode = 'telnyx', provider_id = ?, provider_status = ?, status = ?, reason = ?,
              submitted_at = datetime('now'), checked_at = datetime('now'), updated_at = datetime('now'),
              decided_at = CASE WHEN ? IN ('approved','rejected') THEN datetime('now') ELSE NULL END
        WHERE id = ? RETURNING *`,
    )
    .get(String(res?.campaignId ?? ''), String(res?.campaignStatus ?? ''), verdict.status, verdict.reason, verdict.status, campaign.id);
}

export async function refreshCampaign(campaign) {
  if (campaign.mode !== 'telnyx' || !campaign.provider_id) return campaign;
  if (!telnyxReady()) throw new HttpError(503, 'This platform has no Telnyx API key, so it cannot ask the registry.');
  const res = await call('GET', `/10dlc/campaign/${encodeURIComponent(campaign.provider_id)}`);
  const verdict = campaignVerdict(res);
  noteChange(campaign.tenant_id, 'sms_campaign', campaign.id, campaign.status, verdict, 'texting.campaign_status');
  return db
    .prepare(
      `UPDATE sms_campaigns SET provider_status = ?, status = ?, reason = ?, checked_at = datetime('now'),
              updated_at = CASE WHEN status != ? THEN datetime('now') ELSE updated_at END,
              decided_at = CASE WHEN ? IN ('approved','rejected') AND status != ? THEN datetime('now') ELSE decided_at END
        WHERE id = ? RETURNING *`,
    )
    .get(String(res?.campaignStatus ?? ''), verdict.status, verdict.reason, verdict.status, verdict.status, verdict.status, campaign.id);
}

export function setCampaignManually(campaign, { provider_id = '', status, reason = '' }) {
  return db
    .prepare(
      `UPDATE sms_campaigns SET mode = 'manual', provider_id = ?, provider_status = '', status = ?, reason = ?,
              submitted_at = coalesce(submitted_at, CASE WHEN ? != 'not_started' THEN datetime('now') END),
              decided_at = CASE WHEN ? IN ('approved','rejected') THEN datetime('now') ELSE NULL END,
              updated_at = datetime('now')
        WHERE id = ? RETURNING *`,
    )
    .get(provider_id, status, status === 'rejected' ? reason : '', status, status, campaign.id);
}

// ----------------------------------------------------------------- numbers ---

/**
 * Attaches a local number to its campaign at the carrier. In manual mode the
 * operator does that in the Telnyx portal, and nothing is asked of Telnyx.
 */
export async function assignNumber(did) {
  const campaign = did.sms_campaign_id
    ? db.prepare('SELECT * FROM sms_campaigns WHERE id = ? AND tenant_id = ?').get(did.sms_campaign_id, did.tenant_id)
    : null;
  if (!campaign) throw new HttpError(422, 'Choose the campaign this number sends under first');
  if (isTollFree(did.e164)) throw new HttpError(422, 'A toll-free number is verified on its own, not assigned to a campaign');
  if (campaign.mode !== 'telnyx' || !campaign.provider_id) {
    throw new HttpError(409, 'This campaign is recorded manually. Attach the number to it in the Telnyx portal.');
  }
  if (!telnyxReady()) throw new HttpError(503, 'This platform has no Telnyx API key.');
  const res = await call('POST', '/10dlc/phone_number_campaigns', { phoneNumber: did.e164, campaignId: campaign.provider_id });
  const state = assignmentVerdict(res) || 'pending';
  db.prepare('UPDATE dids SET sms_assignment_status = ? WHERE id = ?').run(state, did.id);
  return state;
}

export async function refreshAssignment(did) {
  if (!telnyxReady() || isTollFree(did.e164)) return did.sms_assignment_status;
  const res = await call('GET', `/10dlc/phone_number_campaigns/${encodeURIComponent(did.e164)}`);
  const state = assignmentVerdict(res);
  noteChange(did.tenant_id, 'did', did.id, did.sms_assignment_status, { status: state }, 'texting.assignment_status', { number: did.e164 });
  db.prepare('UPDATE dids SET sms_assignment_status = ? WHERE id = ?').run(state, did.id);
  return state;
}

export async function refreshTollFree(did) {
  if (!isTollFree(did.e164)) throw new HttpError(422, 'That is not a toll-free number');
  if (!did.tollfree_request_id) throw new HttpError(422, 'Enter the verification request id first');
  if (!telnyxReady()) throw new HttpError(503, 'This platform has no Telnyx API key, so it cannot ask Telnyx.');
  let res;
  try {
    res = await call('GET', `/messaging_tollfree/verification/requests/${encodeURIComponent(did.tollfree_request_id)}`);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    // 424 as in tollfree-verification.js: a web server in front replaces a 502 with its own page.
    throw new HttpError(424, `${err?.name === 'TimeoutError' ? 'Telnyx did not answer in time.' : 'Could not reach Telnyx.'} Nothing was changed. Try again in a minute.`);
  }
  return applyTollFree(did, res);
}

/** Whether an answer about a verification request is for this number at all. */
export const coversNumber = (request, e164) => Array.isArray(request?.phoneNumbers) && request.phoneNumbers.some((p) => p?.phoneNumber === e164);

/**
 * Refuses an answer that does not say where this number's request stands.
 *
 * An approved number is one texts go out from. Read as "not approved", an
 * empty answer or somebody else's would stop a customer's texts until the next
 * good one, so neither is written down.
 */
export function assertAboutTollFree(did, res) {
  const nothing = 'Nothing was changed. Try again in a while.';
  if (typeof res?.verificationStatus !== 'string' || !res.verificationStatus.trim()) {
    throw new HttpError(424, `Telnyx did not say where the request for ${did.e164} stands. ${nothing}`);
  }
  // Either of the two ids it gives a request; the recorded one was typed by a person.
  const ids = [res.id, res.verificationRequestId].filter((v) => v !== undefined && v !== null).map((v) => String(v).toLowerCase());
  const other = ids.length > 0 && !ids.includes(String(did.tollfree_request_id).toLowerCase());
  const elsewhere = res.phoneNumbers !== undefined && res.phoneNumbers !== null && !coversNumber(res, did.e164);
  if (other || elsewhere) throw new HttpError(424, `Telnyx answered about another request than the one for ${did.e164}. ${nothing}`);
}

/**
 * Writes down where a verification request stands, as Telnyx just said it.
 *
 * Only while the number is still recorded under that request: it can have
 * been given to another account while Telnyx was being asked, and the old
 * account's approval is not the new one's.
 */
export function applyTollFree(did, res) {
  assertAboutTollFree(did, res);
  const verdict = tollFreeVerdict(res);
  const row = db
    .prepare(
      `UPDATE dids SET tollfree_status = ?, tollfree_reason = ?, tollfree_provider_status = ?, tollfree_mode = 'telnyx',
              tollfree_checked_at = datetime('now')
        WHERE id = ? AND tenant_id = ? AND tollfree_request_id = ? RETURNING *`,
    )
    .get(verdict.status, verdict.reason, String(res?.verificationStatus ?? '').slice(0, 60), did.id, did.tenant_id, did.tollfree_request_id);
  if (!row) return db.prepare('SELECT * FROM dids WHERE id = ?').get(did.id);
  noteChange(did.tenant_id, 'did', did.id, did.tollfree_status, verdict, 'texting.tollfree_status', { number: did.e164 });
  return row;
}

// ------------------------------------------------------- carrier's notices ---

/**
 * Telnyx's 10DLC notices. Nothing in them is believed but the id: the brand,
 * campaign or number is looked up in our own tables, and its state is read
 * back from Telnyx rather than taken from the notice.
 */
export function handleRegistrationEvent(event, record) {
  if (!telnyxReady()) return;
  const later = (p, what) => p.catch((err) => console.warn(`[10dlc] could not refresh ${what}: ${err.message}`));
  if (event.startsWith('10dlc.brand')) {
    const b = record?.brandId && db.prepare(`SELECT * FROM sms_brands WHERE provider_id = ? AND mode = 'telnyx'`).get(String(record.brandId));
    if (b) later(refreshBrand(b.tenant_id), `brand ${b.id}`);
  } else if (event.startsWith('10dlc.campaign')) {
    const c = record?.campaignId && db.prepare(`SELECT * FROM sms_campaigns WHERE provider_id = ? AND mode = 'telnyx'`).get(String(record.campaignId));
    if (c) later(refreshCampaign(c), `campaign ${c.id}`);
  } else if (event.startsWith('10dlc.phone_number')) {
    const d = record?.phoneNumber && db.prepare('SELECT * FROM dids WHERE e164 = ? AND tenant_id IS NOT NULL').get(String(record.phoneNumber));
    if (d) later(refreshAssignment(d), `number ${d.e164}`);
  } else if (TOLLFREE_EVENT.test(event)) {
    // One request can cover several numbers.
    const rows = record?.id
      ? db.prepare(`SELECT * FROM dids WHERE tollfree_request_id = ? AND tenant_id IS NOT NULL`).all(String(record.id))
      : [];
    for (const d of rows) later(refreshTollFree(d), `toll-free ${d.e164}`);
  }
}

/** Telnyx's notice that a toll-free verification moved (toll_free_verification.status_update in its guide). */
export const TOLLFREE_EVENT = /^toll_?free_verification\./;

/** Slow catch-up for registrations still waiting, in case a notice was missed. */
export async function sweepRegistrations() {
  if (!telnyxReady()) return 0;
  let checked = 0;
  const stale = `(checked_at IS NULL OR checked_at <= datetime('now','-6 hours'))`;
  for (const b of db.prepare(`SELECT * FROM sms_brands WHERE mode = 'telnyx' AND status = 'pending' AND provider_id != '' AND ${stale}`).all()) {
    await refreshBrand(b.tenant_id).catch((err) => console.warn(`[10dlc] brand ${b.id}: ${err.message}`));
    checked++;
  }
  for (const c of db.prepare(`SELECT * FROM sms_campaigns WHERE mode = 'telnyx' AND status = 'pending' AND provider_id != '' AND ${stale}`).all()) {
    await refreshCampaign(c).catch((err) => console.warn(`[10dlc] campaign ${c.id}: ${err.message}`));
    checked++;
  }
  // A number the carrier is still attaching to its campaign cannot send
  // until it is attached (sendability), so a missed notice must not leave it
  // waiting for ever.
  for (const d of db.prepare(`SELECT * FROM dids WHERE sms_assignment_status = 'pending' AND tenant_id IS NOT NULL`).all()) {
    await refreshAssignment(d).catch((err) => console.warn(`[10dlc] assignment ${d.e164}: ${err.message}`));
    checked++;
  }
  for (const d of db
    .prepare(
      `SELECT * FROM dids WHERE tollfree_mode = 'telnyx' AND tollfree_status = 'pending' AND tollfree_request_id != ''
          AND (tollfree_checked_at IS NULL OR tollfree_checked_at <= datetime('now','-6 hours'))`,
    )
    .all()) {
    await refreshTollFree(d).catch((err) => console.warn(`[10dlc] toll-free ${d.e164}: ${err.message}`));
    checked++;
  }
  return checked;
}

/**
 * An activity-log line when the registry moves something on its own -- a
 * notice, the catch-up sweep, a check somebody pressed for -- so the history
 * of a registration can be read without asking Telnyx. Only a change is
 * written, not every check that found the same answer.
 */
function noteChange(tenantId, entity, entityId, before, verdict, action, extra = {}) {
  if (!verdict || String(before ?? '') === String(verdict.status ?? '')) return;
  try {
    db.prepare(
      `INSERT INTO audit_log (actor_id, actor_email, actor_role, reseller_id, tenant_id, action, entity, entity_id, detail, ip)
       VALUES (NULL, 'registry', 'system', NULL, ?, ?, ?, ?, ?, '')`,
    ).run(Number(tenantId), action, entity, String(entityId), JSON.stringify({ from: before ?? '', to: verdict.status, reason: verdict.reason ?? '', ...extra }));
  } catch (err) {
    console.error(`[10dlc] could not record ${action}: ${err.message}`);
  }
}

function providerWord(status, identity) {
  return [status, identity].filter(Boolean).join(' / ');
}

/** Where Telnyx should send registration notices: the same signed endpoint. */
function webhookUrl() {
  const base = String(process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  return base ? `${base}/api/webhooks/telnyx` : '';
}
