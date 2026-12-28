import fs from 'node:fs';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { telnyxRequest } from './telnyx.js';
import { brandForTenant } from './branding.js';
import { isTollFree, brandFor } from './texting.js';
import { checkMessagingProfile } from './messaging-carrier.js';
import { applyTollFree, assertAboutTollFree, coversNumber as covers, telnyxReady } from './tendlc.js';

/**
 * Toll-free verification: the form, and sending it to Telnyx.
 *
 * A toll-free number has no brand and no campaign. The carriers read one form
 * about the business and what it texts, and approve or refuse that number.
 * One form is kept per number, filled in from what the account has already
 * said about itself. What is filled in is only a suggestion: nothing is sent
 * until a person has saved the form and said that every field was checked.
 *
 * A refused form is corrected and sent again *on the same request*. Telnyx
 * asks for that, and a second request for the number would start over.
 *
 * The field names and limits are Telnyx's published schema; which fields it
 * needs for which kind of business is from its toll-free verification guide.
 */

const BASE = '/messaging_tollfree/verification/requests';
const WAIT_MS = 30_000;

export const VOLUMES = ['10', '100', '1,000', '10,000', '100,000', '250,000', '500,000', '750,000', '1,000,000', '5,000,000', '10,000,000+'];
export const TOLLFREE_USE_CASES = [
  '2FA', 'App Notifications', 'Appointments', 'Auctions', 'Auto Repair Services', 'Bank Transfers', 'Billing',
  'Booking Confirmations', 'Business Updates', 'COVID-19 Alerts', 'Career Training', 'Chatbot',
  'Conversational / Alerts', 'Courier Services & Deliveries', 'Emergency Alerts', 'Employee Alerts',
  'Events & Planning', 'Financial Services', 'Fraud Alerts', 'Fundraising', 'General Marketing',
  'General School Updates', 'HR / Staffing', 'Healthcare Alerts', 'Housing Community Updates', 'Insurance Services',
  'Job Dispatch', 'Legal Services', 'Mixed', 'Motivational Reminders', 'Notary Notifications', 'Notifications',
  'Order Notifications', 'Political', 'Public Works', 'Real Estate Services', 'Religious Services',
  'Repair and Diagnostics Alerts', 'Rewards Program', 'Surveys', 'System Alerts', 'Voting Reminders',
  'Waitlist Alerts', 'Webinar Reminders', 'Workshop Alerts',
];
export const REGISTRATION_TYPES = [
  'EIN', 'CBN', 'CRN', 'NEQ', 'Provincial Number', 'VAT', 'ACN', 'ABN', 'BRN', 'CR No.', 'SIREN', 'SIRET', 'NZBN',
  'USt-IdNr', 'CIF', 'NIF', 'CNPJ', 'UID',
];

/** Telnyx wants the state's full name, and the account's own records hold two letters. */
const STATE_NAMES = new Map([
  ...JSON.parse(fs.readFileSync(new URL('../data/tax-rates.json', import.meta.url), 'utf8')).map((s) => [s.state, s.name]),
  ['PR', 'Puerto Rico'], ['VI', 'U.S. Virgin Islands'], ['GU', 'Guam'],
]);
export const stateName = (v) => STATE_NAMES.get(String(v ?? '').trim().toUpperCase()) ?? String(v ?? '').trim();
export const STATE_CHOICES = [...STATE_NAMES.values()].sort();

/**
 * Every field of the form: its name here, Telnyx's name, and how it is
 * spoken of when it is missing. `need` is always, or 'company' for what a
 * sole proprietor is not asked. `blank` is what Telnyx is sent when an
 * answer it already has is taken away.
 */
const FIELDS = [
  ['entity_type', 'entityType', 'the kind of organisation', { need: true }],
  ['business_name', 'businessName', 'the legal business name', { need: true }],
  ['doing_business_as', 'doingBusinessAs', 'the name customers know', { need: 'company', blank: null }],
  ['registration_number', 'businessRegistrationNumber', 'the business registration number (EIN)', { need: 'company', blank: null }],
  ['registration_type', 'businessRegistrationType', 'the kind of registration number', { need: 'company', blank: null }],
  ['registration_country', 'businessRegistrationCountry', 'the country of registration', { need: 'company', blank: null }],
  ['website', 'corporateWebsite', 'the website', { need: true }],
  ['street', 'businessAddr1', 'the street address', { need: true }],
  ['street2', 'businessAddr2', '', { blank: '' }],
  ['city', 'businessCity', 'the city', { need: true }],
  ['state', 'businessState', 'the state', { need: true }],
  ['postal_code', 'businessZip', 'the ZIP code', { need: true }],
  ['contact_first_name', 'businessContactFirstName', "the contact's first name", { need: true }],
  ['contact_last_name', 'businessContactLastName', "the contact's last name", { need: true }],
  ['contact_email', 'businessContactEmail', "the contact's email", { need: true }],
  ['contact_phone', 'businessContactPhone', "the contact's phone number", { need: true }],
  ['volume', 'messageVolume', 'how many texts a month', { need: true }],
  ['use_case', 'useCase', 'the use case', { need: true }],
  ['use_case_summary', 'useCaseSummary', 'a summary of what is sent', { need: true }],
  ['sample_messages', 'productionMessageContent', 'the sample texts', { need: true }],
  ['opt_in', 'optInWorkflow', 'how people agree to receive texts', { need: true }],
  ['opt_in_links', 'optInWorkflowImageURLs', 'a link that shows how people agree', { need: true }],
  ['opt_in_reply', 'optInConfirmationResponse', '', { blank: null }],
  ['opt_in_keywords', 'optInKeywords', '', { blank: null }],
  ['help_reply', 'helpMessageResponse', '', { blank: null }],
  ['privacy_url', 'privacyPolicyURL', '', { blank: null }],
  ['terms_url', 'termsAndConditionURL', '', { blank: null }],
  ['age_gated', 'ageGatedContent', '', {}],
  ['more', 'additionalInformation', '', {}],
  // Who is applying on the business's behalf: this platform, or the reseller
  // that is the business's provider. The platform's to say, not the account's.
  ['provider_name', 'isvReseller', '', { blank: null, platform: true }],
].map(([key, theirs, words, o]) => ({ key, theirs, words, ...o }));

const isBlank = (v) => v === undefined || v === null || (Array.isArray(v) ? !v.length : String(v).trim() === '');

/** Takes the row's tenant into account: a form belongs to the account that wrote it, not to the number. */
function rowOf(did) {
  return db.prepare('SELECT * FROM sms_tollfree_forms WHERE did_id = ? AND tenant_id = ?').get(did.id, did.tenant_id) ?? null;
}
const answers = (text) => {
  try {
    return JSON.parse(text || '{}');
  } catch {
    return {};
  }
};

const USE_CASE_OF = {
  CUSTOMER_CARE: 'Conversational / Alerts', ACCOUNT_NOTIFICATION: 'Notifications', DELIVERY_NOTIFICATION: 'Courier Services & Deliveries',
  MIXED: 'Mixed', LOW_VOLUME: 'Mixed', MARKETING: 'General Marketing', '2FA': '2FA', SECURITY_ALERT: 'Fraud Alerts',
  POLLING_VOTING: 'Surveys', CHARITY: 'Fundraising', POLITICAL: 'Political', EMERGENCY: 'Emergency Alerts',
};

/** What the account has already said that answers a question on the form, and where it said it. */
function suggestions(did) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(did.tenant_id);
  const values = {};
  const from = {};
  const offer = (source, given) => {
    for (const [k, v] of Object.entries(given)) {
      if (isBlank(v) || !isBlank(values[k])) continue;
      values[k] = typeof v === 'string' ? v.trim().slice(0, 500) : v;
      from[k] = source;
    }
  };

  // Another of the account's toll-free numbers: the same business, and most
  // likely the same texts.
  const other = db
    .prepare(
      `SELECT f.details, d.e164 FROM sms_tollfree_forms f JOIN dids d ON d.id = f.did_id AND d.tenant_id = f.tenant_id
        WHERE f.tenant_id = ? AND f.did_id != ? ORDER BY f.updated_at DESC LIMIT 1`,
    )
    .get(did.tenant_id, did.id);
  if (other) offer(`the form for ${other.e164}`, answers(other.details));

  const brand = brandFor(did.tenant_id);
  if (brand) {
    const sole = brand.entity_type === 'SOLE_PROPRIETOR';
    offer('the business registration', {
      entity_type: brand.entity_type,
      business_name: sole ? [brand.first_name, brand.last_name].filter(Boolean).join(' ') : brand.company_name,
      doing_business_as: brand.display_name,
      registration_number: sole ? '' : brand.ein,
      registration_type: !sole && brand.ein ? 'EIN' : '',
      registration_country: !sole && brand.ein ? 'US' : '',
      website: brand.website,
      street: brand.street,
      city: brand.city,
      state: stateName(brand.state),
      postal_code: brand.postal_code,
      contact_first_name: brand.first_name,
      contact_last_name: brand.last_name,
      contact_email: brand.email,
      contact_phone: brand.phone,
    });
  }
  const campaign = db
    .prepare(`SELECT * FROM sms_campaigns WHERE tenant_id = ? ORDER BY status = 'approved' DESC, id LIMIT 1`)
    .get(did.tenant_id);
  if (campaign) {
    offer(`the campaign “${campaign.name}”`, {
      use_case: USE_CASE_OF[campaign.use_case] ?? '',
      use_case_summary: campaign.description,
      sample_messages: [campaign.sample1, campaign.sample2].filter(Boolean).join(' '),
      opt_in: campaign.message_flow,
      help_reply: campaign.help_message,
      age_gated: campaign.age_gated ? true : undefined,
    });
  }
  const admin = db
    .prepare(`SELECT name, email FROM users WHERE tenant_id = ? AND role = 'customer_admin' AND status = 'active' ORDER BY id LIMIT 1`)
    .get(did.tenant_id);
  const [first = '', ...rest] = String(admin?.name ?? '').trim().split(/\s+/);
  // A first name from one person and a last name from another is nobody.
  const named = values.contact_first_name || values.contact_last_name;
  offer('the account', {
    business_name: tenant?.name,
    doing_business_as: tenant?.name,
    contact_first_name: named ? '' : first,
    contact_last_name: named ? '' : rest.join(' '),
    contact_email: admin?.email,
    contact_phone: tenant?.phone,
  });
  offer('the platform', { provider_name: brandForTenant(did.tenant_id).brand.name });
  return { values, from };
}

export function formGaps(values) {
  const company = values.entity_type !== 'SOLE_PROPRIETOR';
  return FIELDS.filter((f) => (f.need === 'company' ? company : f.need) && isBlank(values[f.key])).map((f) => f.words);
}

/** What carriers commonly refuse a form for. Said, not enforced: the person sending may know better. */
export function formWarnings(v) {
  const out = [];
  const sample = String(v.sample_messages ?? '');
  if (sample && !/\bstop\b/i.test(sample)) {
    out.push('The sample texts do not say how to stop them, for example “Reply STOP to opt out”. Carriers refuse forms without it.');
  }
  const names = [v.doing_business_as, v.business_name].filter(Boolean).map((s) => String(s).toLowerCase());
  if (sample && names.length && !names.some((n) => sample.toLowerCase().includes(n))) {
    out.push('The sample texts do not name the business. Carriers look for the name customers know.');
  }
  const site = URL.canParse(v.website ?? '') ? new URL(v.website).hostname.replace(/^www\./, '') : '';
  const mail = String(v.contact_email ?? '').split('@')[1]?.toLowerCase() ?? '';
  if (site && mail && site !== mail && !mail.endsWith(`.${site}`) && !site.endsWith(`.${mail}`)) {
    out.push('The contact email is not at the website’s own domain. Carriers accept that only when the address is shown on the website.');
  }
  if (isBlank(v.privacy_url)) out.push('There is no link to a privacy policy. It is not required, and carriers look for one.');
  return out;
}

/** Why the form cannot be changed or sent just now, or ''. */
function lockOf(did) {
  if (did.tollfree_status === 'approved') {
    return 'This number is verified. Sending the form again would take the number out of service for texting while it is checked, so that is done in the Telnyx portal.';
  }
  if (did.tollfree_status === 'pending' && !/customer/i.test(did.tollfree_provider_status)) {
    return 'The form is with the carriers. It can be corrected if they send it back.';
  }
  return '';
}

/** The form as a person sees it: what they saved, and suggestions where nothing was saved yet. */
export function tollFreeForm(did, { platform = false } = {}) {
  if (!isTollFree(did.e164)) throw new HttpError(422, 'That is not a toll-free number');
  const row = rowOf(did);
  const saved = answers(row?.details);
  const offered = suggestions(did);
  const values = {};
  const filled = {};
  for (const f of FIELDS) {
    if (f.platform && !platform) continue;
    // Once somebody has saved the form, an answer they left empty is an
    // answer. Only a field they were never shown is still suggested.
    const known = row && Object.hasOwn(saved, f.key);
    const v = known ? saved[f.key] : offered.values[f.key];
    values[f.key] = v ?? (f.key === 'opt_in_links' ? [] : f.key === 'age_gated' ? false : '');
    if (!known && !isBlank(v)) filled[f.key] = offered.from[f.key];
  }
  const sent = row?.sent_at ? answers(row.sent_details) : null;
  return {
    did_id: did.id,
    e164: did.e164,
    status: did.tollfree_status,
    reason: did.tollfree_reason,
    provider_status: did.tollfree_provider_status,
    request_id: did.tollfree_request_id,
    locked: lockOf(did),
    saved: Boolean(row),
    revision: row?.revision ?? 0,
    values,
    filled,
    gaps: formGaps(values),
    warnings: formWarnings(values),
    sent_at: row?.sent_at ?? null,
    changed: sent
      ? FIELDS.filter((f) => (!f.platform || platform) && JSON.stringify(sent[f.key] ?? '') !== JSON.stringify(saved[f.key] ?? '')).map((f) => f.key)
      : [],
    choices: { volumes: VOLUMES, use_cases: TOLLFREE_USE_CASES, registration_types: REGISTRATION_TYPES, states: STATE_CHOICES },
  };
}

/** The answers an account gave, by name: all of the form but what the platform says about itself. */
export const TOLLFREE_ANSWERS = FIELDS.filter((f) => !f.platform).map((f) => f.key);

/** Every form on an account as it was saved, one row to a number, for the download of what the account holds. */
export const tollFreeAnswers = (tenantId) =>
  db
    .prepare(
      `SELECT f.details, f.updated_at, f.sent_at, d.e164, d.tollfree_status, d.tollfree_reason
         FROM sms_tollfree_forms f JOIN dids d ON d.id = f.did_id AND d.tenant_id = f.tenant_id
        WHERE f.tenant_id = ? ORDER BY d.e164`,
    )
    .all(Number(tenantId))
    .map((f) => {
      const saved = answers(f.details);
      return {
        number: f.e164, status: f.tollfree_status, reason: f.tollfree_reason, saved_at: f.updated_at, sent_at: f.sent_at,
        ...Object.fromEntries(TOLLFREE_ANSWERS.map((k) => [k, Array.isArray(saved[k]) ? saved[k].join(' ') : saved[k]])),
      };
    });

export function saveTollFreeForm(did, values, { revision, platform = false } = {}) {
  if (!isTollFree(did.e164)) throw new HttpError(422, 'That is not a toll-free number');
  const locked = lockOf(did);
  if (locked) throw new HttpError(409, locked);
  const row = rowOf(did);
  if (revision !== undefined && revision !== (row?.revision ?? 0)) throw changedSince();
  const kept = { ...answers(row?.details) };
  for (const f of FIELDS) {
    if (values[f.key] === undefined || (f.platform && !platform)) continue;
    kept[f.key] = values[f.key];
  }
  db.prepare(
    `INSERT INTO sms_tollfree_forms (did_id, tenant_id, details, revision) VALUES (?, ?, ?, 1)
     ON CONFLICT (did_id) DO UPDATE SET details = excluded.details, tenant_id = excluded.tenant_id, updated_at = datetime('now'),
       revision = CASE WHEN tenant_id = excluded.tenant_id THEN revision + 1 ELSE 1 END,
       sent_details = CASE WHEN tenant_id = excluded.tenant_id THEN sent_details ELSE '{}' END,
       sent_at = CASE WHEN tenant_id = excluded.tenant_id THEN sent_at END`,
  ).run(did.id, did.tenant_id, JSON.stringify(kept));
}

const changedSince = () =>
  new HttpError(409, 'Somebody else changed this form after you opened it. Close it, open it again and look it over.');

// ------------------------------------------------------------- at Telnyx ---

const OURS = new Map(FIELDS.map((f) => [f.theirs, f.key]));

/**
 * One request to Telnyx, with what it said in a form a person can use: which
 * answers it would not take, or that it could not be reached. Never a 502: a
 * web server in front of the portal replaces those with its own page.
 */
async function ask(method, path, body) {
  try {
    return await telnyxRequest({ apiKey: process.env.TELNYX_API_KEY || '', method, path, body, what: 'Toll-free verification', timeoutMs: WAIT_MS });
  } catch (err) {
    if (!(err instanceof HttpError)) {
      const late = err?.name === 'TimeoutError';
      const unsure = method === 'POST' ? ' It may have arrived all the same: use “Look for it at Telnyx” before sending again.' : ' Try again in a minute.';
      const out = new HttpError(424, `${late ? 'Telnyx did not answer in time.' : `Could not reach Telnyx (${err?.cause?.code || err?.message || 'no response'}).`}${unsure}`);
      throw out;
    }
    if (![400, 422].includes(err.providerStatus)) {
      if (err.status !== 502) throw err;
      const out = new HttpError(424, `Telnyx: ${err.message}`);
      out.providerStatus = err.providerStatus;
      throw out;
    }
    const details = {};
    for (const e of err.providerErrors ?? []) {
      const key = OURS.get(e.field);
      if (key) details[key] = e.detail || e.title;
    }
    // Each refusal it could place is shown at its answer. One it could not has
    // to be in the sentence, or nobody reads it.
    const loose = (err.providerErrors ?? []).filter((e) => !OURS.has(e.field));
    const said = Object.keys(details).length && !loose.length ? 'Telnyx did not accept the form' : `Telnyx did not accept that: ${err.message}`;
    const out = new HttpError(422, said, Object.keys(details).length ? details : undefined);
    out.providerStatus = err.providerStatus;
    throw out;
  }
}

function assertReady(did) {
  if (!isTollFree(did.e164)) throw new HttpError(422, 'That is not a toll-free number');
  if (!telnyxReady()) {
    throw new HttpError(503, 'This platform has no Telnyx API key, so nothing can be sent to Telnyx from here. Use “Record verification” for one done in the Telnyx portal.');
  }
}

const pathOf = (id) => `${BASE}/${encodeURIComponent(id)}`;

/** The requests Telnyx already holds for a number, whoever made them and wherever. */
export async function requestsAtTelnyx(did) {
  assertReady(did);
  const got = await ask('GET', `${BASE}?${new URLSearchParams({ page: '1', page_size: '100', phone_number: did.e164 })}`);
  // "Holds none" is what lets a new form be sent, and a number gets one. An
  // answer nobody can read has not said it.
  if (!Array.isArray(got?.records) || got.records.some((r) => !Array.isArray(r?.phoneNumbers))) {
    throw new HttpError(424, 'Telnyx did not say whether it holds a request for this number: its answer could not be read. Try again in a minute.');
  }
  // The number is compared here as well: what the filter matches is Telnyx's
  // business, and another customer's request must not be shown for this one.
  return got.records
    .filter((r) => r?.id && covers(r, did.e164))
    .map((r) => ({
      id: String(r.id),
      status: String(r.verificationStatus ?? ''),
      reason: String(r.reason ?? ''),
      business_name: String(r.businessName ?? ''),
      numbers: r.phoneNumbers.length,
      created_at: r.createdAt ?? null,
    }));
}

/** Reads the request this number is recorded under, saying plainly when Telnyx has none by that id. */
async function currentRequest(did) {
  try {
    const request = await ask('GET', pathOf(did.tollfree_request_id));
    if (!covers(request, did.e164)) {
      throw new HttpError(409, `The request recorded for this number (${did.tollfree_request_id}) is about another number at Telnyx. Use “Look for it at Telnyx”.`);
    }
    return request;
  } catch (err) {
    if (![400, 404, 422].includes(err.providerStatus)) throw err;
    throw new HttpError(409, `Telnyx has no request ${did.tollfree_request_id}. Use “Look for it at Telnyx”, or clear the id under “Record verification”.`);
  }
}

/** Uses a request that was made in the Telnyx portal, so that it is followed and corrected from here. */
export async function useRequest(did, requestId, { copy = false } = {}) {
  assertReady(did);
  const request = await ask('GET', pathOf(requestId));
  if (!covers(request, did.e164)) throw new HttpError(422, 'That request is not for this number');
  assertAboutTollFree({ ...did, tollfree_request_id: requestId }, request);
  if (copy) {
    const values = {};
    for (const f of FIELDS) {
      const v = request[f.theirs];
      // Only what its schema says it is. Anything else would be saved, and
      // the form could not be opened again.
      if (f.key === 'opt_in_links') {
        if (Array.isArray(v)) values[f.key] = v.map((u) => u?.url).filter((u) => u && typeof u === 'string');
      } else if (f.key === 'age_gated') values[f.key] = Boolean(v);
      else if (typeof v === 'string' || typeof v === 'number') values[f.key] = String(v);
    }
    saveTollFreeForm({ ...did, tollfree_status: 'not_started' }, values, { platform: true });
    // What Telnyx holds is what the form now says.
    db.prepare(`UPDATE sms_tollfree_forms SET sent_details = details, sent_at = coalesce(sent_at, datetime('now')) WHERE did_id = ?`).run(did.id);
  }
  const row = db
    .prepare(`UPDATE dids SET tollfree_request_id = ? WHERE id = ? AND tenant_id = ? RETURNING *`)
    .get(String(request.id ?? requestId), did.id, did.tenant_id);
  if (!row) throw new HttpError(409, 'This number moved to another account in the meantime. Nothing was changed.');
  return applyTollFree(row, request);
}

function requestBody(values, sentBefore, { phoneNumbers, verifyToken }) {
  const out = {};
  for (const f of FIELDS) {
    const v = values[f.key];
    if (f.key === 'opt_in_links') out[f.theirs] = v.map((url) => ({ url }));
    else if (f.key === 'age_gated') out[f.theirs] = Boolean(v);
    // Telnyx requires this one and asks for N/A where there is nothing to add.
    else if (f.key === 'more') out[f.theirs] = isBlank(v) ? 'N/A' : v;
    else if (!isBlank(v)) out[f.theirs] = v;
    // Left out of a correction, an answer stays as it was at Telnyx.
    else if (f.blank !== undefined && !isBlank(sentBefore[f.key])) out[f.theirs] = f.blank;
  }
  // Part of a registration is not one: a sole proprietor may give none at all.
  if (isBlank(values.registration_number)) {
    for (const k of ['businessRegistrationType', 'businessRegistrationCountry']) if (out[k]) delete out[k];
  }
  out.phoneNumbers = phoneNumbers;
  if (verifyToken) out.campaignVerifyAuthorizationToken = verifyToken;
  const base = String(process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  if (base) out.webhookUrl = `${base}/api/webhooks/telnyx`;
  return out;
}

const sending = new Set();

/**
 * Sends the saved form: a new request, or a correction of the one the
 * carriers sent back.
 */
export async function sendVerification(given, { revision, verifyToken = '' }) {
  assertReady(given);
  let did = given;
  const row = rowOf(did);
  if (!row) throw new HttpError(409, 'Save the form first, then send it.');
  if (row.revision !== revision) throw changedSince();
  const values = answers(row.details);
  const gaps = formGaps(values);
  if (gaps.length) throw new HttpError(422, `Fill in ${gaps.join(', ')} before sending the form.`);
  if (values.use_case === 'Political' && !verifyToken) {
    throw new HttpError(422, 'Political texting needs an authorization token from Campaign Verify. Type it in before sending.', { verify_token: 'Required for political texting' });
  }
  if (did.status !== 'active') throw new HttpError(409, 'This number is not active on the account.');

  // Two people, or two clicks: one request is made.
  if (sending.has(did.id)) throw new HttpError(409, 'This form is being sent already. Wait a moment and look at its status.');
  sending.add(did.id);
  try {
    let request = null;
    if (did.tollfree_request_id) {
      // What it stands at now, not what it stood at when it was last looked at.
      request = await currentRequest(did);
      did = applyTollFree(did, request);
    }
    const locked = lockOf(did);
    if (locked) throw new HttpError(409, locked);

    let answer;
    if (request) {
      answer = await ask('PATCH', pathOf(did.tollfree_request_id), requestBody(values, answers(row.sent_details), {
        // A request made elsewhere may cover more numbers than this one, and
        // a list with only this one would take the others off it.
        phoneNumbers: request.phoneNumbers.map((p) => ({ phoneNumber: p.phoneNumber })), verifyToken,
      }));
      // Written down as sent, a correction that never arrived would lock the
      // form and look as if the carriers had it.
      const known = [did.tollfree_request_id, request.id].map((v) => String(v ?? '').toLowerCase());
      if (!answer?.id || !known.includes(String(answer.id).toLowerCase())) {
        throw new HttpError(424, 'Telnyx did not say that it took the correction: its answer could not be read. Nothing was changed here. Use “Check status now” to see where the request stands before sending again.');
      }
    } else {
      // Telnyx refuses a number that is on no messaging profile, and says so
      // in words that do not help. It is the commonest mistake there is.
      did = await checkMessagingProfile(did);
      if (!did.messaging_profile_id) {
        throw new HttpError(409, 'This number is on no messaging profile at Telnyx, and Telnyx does not take a form for such a number. Choose one under “Messaging profile”, then send.');
      }
      const [held] = await requestsAtTelnyx(did);
      if (held) {
        throw new HttpError(409, `Telnyx already holds a verification request for this number (${held.business_name || 'no name'}, ${held.status.toLowerCase() || 'no status'}). Use “Look for it at Telnyx” instead of sending a second one.`);
      }
      answer = await ask('POST', BASE, requestBody(values, {}, { phoneNumbers: [{ phoneNumber: did.e164 }], verifyToken }));
      if (!answer?.id) throw new HttpError(424, 'Telnyx took the form and did not say under which id. Use “Look for it at Telnyx”.');
    }

    // Telnyx's guide: a correction goes straight back into the queue. Its
    // answer may still carry the old refusal, which is no longer true.
    const word = String(answer?.verificationStatus ?? '');
    const stale = /^(rejected|waiting for customer)$/i.test(word);
    const id = String(answer?.id ?? did.tollfree_request_id);
    return db.transaction(() => {
      const after = db
        .prepare(
          `UPDATE dids SET tollfree_request_id = ?, tollfree_mode = 'telnyx', tollfree_status = 'pending', tollfree_reason = '',
                  tollfree_provider_status = ?, tollfree_checked_at = datetime('now')
            WHERE id = ? AND tenant_id = ? RETURNING *`,
        )
        .get(id, stale ? '' : word, did.id, did.tenant_id);
      if (!after) throw new HttpError(409, `Telnyx took the form as request ${id}, and the number moved to another account in the meantime.`);
      db.prepare(`UPDATE sms_tollfree_forms SET sent_details = ?, sent_at = datetime('now') WHERE did_id = ? AND tenant_id = ?`)
        .run(row.details, did.id, did.tenant_id);
      return { did: after, corrected: Boolean(request) };
    })();
  } finally {
    sending.delete(given.id);
  }
}

/** Takes a refused request off Telnyx. The form is kept. */
export async function deleteRequest(did) {
  assertReady(did);
  if (!did.tollfree_request_id) throw new HttpError(409, 'There is no request at Telnyx to take away.');
  try {
    await ask('DELETE', pathOf(did.tollfree_request_id));
  } catch (err) {
    if ([400, 422].includes(err.providerStatus)) {
      throw new HttpError(409, `Telnyx only deletes a request that was rejected, and did not delete this one: ${err.message.replace(/^Telnyx did not accept that: /, '')}`);
    }
    // Already gone, which is what was asked for.
    if (err.providerStatus !== 404) throw err;
  }
  return db.transaction(() => {
    db.prepare(`UPDATE sms_tollfree_forms SET sent_details = '{}', sent_at = NULL WHERE did_id = ? AND tenant_id = ?`).run(did.id, did.tenant_id);
    return db
      .prepare(
        `UPDATE dids SET tollfree_request_id = '', tollfree_status = 'not_started', tollfree_reason = '', tollfree_mode = 'manual',
                tollfree_provider_status = '', tollfree_checked_at = NULL
          WHERE id = ? AND tollfree_request_id = ? RETURNING *`,
      )
      .get(did.id, did.tollfree_request_id) ?? did;
  })();
}
