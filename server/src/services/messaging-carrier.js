import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { telnyxRequest } from './telnyx.js';
import { optOutOf, clearOptOut } from './texting.js';

/**
 * What the messaging carrier itself holds about a number: the messaging
 * profile it is on, and the people it will not deliver to.
 *
 * A number that is on no messaging profile can send nothing, and until now
 * that could only be seen, or put right, in the carrier's own portal.
 */

const apiKey = () => process.env.TELNYX_API_KEY || '';
const PAGE = 250;

async function ask(method, path, body) {
  if (!apiKey()) {
    throw new HttpError(503, 'This platform has no Telnyx API key, so it cannot ask Telnyx about its messaging settings.');
  }
  try {
    return await telnyxRequest({ apiKey: apiKey(), method, path, body, what: 'Messaging set-up' });
  } catch (err) {
    // Not as a 5xx: a web server in front of the portal commonly replaces one
    // with its own error page, and what Telnyx said is lost.
    if (err instanceof HttpError) throw err.status === 502 ? new HttpError(424, `Telnyx: ${err.message}`) : err;
    const why = err?.cause?.code || err?.message || 'no response';
    throw new HttpError(424, `Could not reach Telnyx (${why}). Try again in a minute.`);
  }
}

/** Every page of a list. The filters go in the address as Telnyx publishes them. */
async function all(path, query = {}, { most = 20 } = {}) {
  const rows = [];
  for (let page = 1; page <= most; page++) {
    const q = new URLSearchParams({ ...query, 'page[number]': String(page), 'page[size]': String(PAGE) });
    const got = await ask('GET', `${path}?${q}`);
    if (!Array.isArray(got)) throw new HttpError(424, 'Telnyx answered with something that is not a list. Try again in a minute.');
    rows.push(...got);
    if (got.length < PAGE) return rows;
  }
  throw new HttpError(409, 'Telnyx holds more records than can be checked from here. Look this one up in the Telnyx portal.');
}

// -------------------------------------------------------- messaging profiles ---

export async function messagingProfiles() {
  const rows = await all('/messaging_profiles');
  const usual = String(process.env.TELNYX_MESSAGING_PROFILE_ID ?? '').trim();
  return rows.map((p) => ({ id: p.id, name: p.name || p.id, enabled: p.enabled !== false, usual: p.id === usual }));
}

/** The number's own record at Telnyx. Their list filter matches part of a number, so the whole of it is compared. */
async function carrierNumber(e164) {
  const rows = await ask('GET', `/phone_numbers?${new URLSearchParams({ 'filter[phone_number]': e164 })}`);
  const row = (Array.isArray(rows) ? rows : []).find((r) => r.phone_number === e164);
  if (!row?.id) {
    const err = new HttpError(409, `${e164} is not on this platform's Telnyx account, so it has no messaging profile there.`);
    err.notAtCarrier = true;
    throw err;
  }
  return row;
}

const remember = (didId, profile) =>
  db
    .prepare(`UPDATE dids SET messaging_profile_id = ?, messaging_profile_checked_at = datetime('now') WHERE id = ? RETURNING *`)
    .get(String(profile ?? ''), didId);

/** Asks Telnyx which messaging profile a number is on, and writes the answer down. '' means none. */
export async function checkMessagingProfile(did) {
  const { id } = await carrierNumber(did.e164);
  const settings = await ask('GET', `/phone_numbers/${encodeURIComponent(id)}/messaging`);
  return remember(did.id, settings?.messaging_profile_id);
}

/** Puts a number on one of the platform's messaging profiles. */
export async function setMessagingProfile(did, profileId) {
  const chosen = (await messagingProfiles()).find((p) => p.id === profileId);
  if (!chosen) throw new HttpError(422, 'That is not one of the messaging profiles on this platform\'s Telnyx account');
  if (!chosen.enabled) throw new HttpError(422, `The messaging profile "${chosen.name}" is turned off at Telnyx, so a number on it could not send.`);
  const { id } = await carrierNumber(did.e164);
  const settings = await ask('PATCH', `/phone_numbers/${encodeURIComponent(id)}/messaging`, { messaging_profile_id: profileId });
  return { did: remember(did.id, settings?.messaging_profile_id ?? profileId), name: chosen.name };
}

// ------------------------------------------------- undoing a wrong opt-out ---

/** Whether an address Telnyx returned could be this person's, counting one it has partly blanked out. */
function couldBe(address, number) {
  const a = String(address ?? '').trim();
  const known = a.replace(/[^\d+].*$/, '');
  return a === known ? a === number : number.startsWith(known);
}

/**
 * Whether we ourselves have this person's own word: a STOP they texted, or an
 * administrator writing down that they asked. The conversation may have been
 * deleted by now, so the activity log is read as well as the messages.
 */
function theirOwnWord(tenantId, number) {
  const last = db
    .prepare(
      `SELECT action, detail FROM audit_log
        WHERE tenant_id = ? AND action IN ('texting.opted_out','texting.opted_in') AND instr(detail, ?) > 0
        ORDER BY id DESC LIMIT 200`,
    )
    .all(tenantId, number);
  for (const row of last) {
    let detail;
    try {
      detail = JSON.parse(row.detail);
    } catch {
      continue;
    }
    if (detail?.number !== number) continue;
    if (row.action === 'texting.opted_in') return false;
    if (detail.by !== 'carrier') return true;
  }
  return false;
}

/**
 * Takes somebody off the opt-out list who never opted out.
 *
 * Only for a block written down because the carrier refused a message -- the
 * portal used to read every such refusal as a STOP, including the one that
 * means a number is on no messaging profile. It cannot be used to get round a
 * person's wishes: a STOP or a request of theirs that we hold is never
 * undone here, and Telnyx, whose own block is what stops the message, is
 * asked first and must say it holds none. If it cannot be asked, nothing
 * changes.
 */
export async function undoCarrierOptOut(tenantId, number) {
  const kept = optOutOf(tenantId, number);
  if (!kept) throw new HttpError(404, 'That number is not on the opt-out list');
  const asked = 'Only they can take themselves off, by texting START to one of the account\'s numbers.';
  if (kept.source === 'text') throw new HttpError(409, `${number} texted ${kept.keyword || 'STOP'}. ${asked}`);
  if (kept.source !== 'carrier' || theirOwnWord(tenantId, number)) {
    throw new HttpError(409, `${number} asked this account not to text them. ${asked}`);
  }

  // Telnyx keeps a block against the messaging profile, so both are asked
  // about: each number the account has texted from, and each profile those
  // numbers are on.
  const numbers = db
    .prepare(
      `SELECT * FROM dids WHERE tenant_id = @t AND (sms_enabled = 1 OR id = @did
          OR id IN (SELECT did_id FROM sms_messages WHERE tenant_id = @t AND did_id IS NOT NULL))`,
    )
    .all({ t: tenantId, did: kept.did_id ?? 0 });
  if (!numbers.length) {
    throw new HttpError(409, 'This account has no number to ask Telnyx about, so it cannot be shown that the block is a mistake.');
  }
  const profiles = new Set();
  const usual = String(process.env.TELNYX_MESSAGING_PROFILE_ID ?? '').trim();
  if (usual) profiles.add(usual);
  for (const did of numbers) {
    // A number Telnyx does not have is on no profile there. Anything else
    // that stops the question being answered stops this.
    const now = await checkMessagingProfile(did).catch((err) => {
      if (err.notAtCarrier) return null;
      throw err;
    });
    if (now?.messaging_profile_id) profiles.add(now.messaging_profile_id);
  }
  const filters = [
    ...numbers.map((d) => ({ 'filter[from]': d.e164 })),
    ...[...profiles].map((p) => ({ 'filter[messaging_profile_id]': p })),
  ];
  for (const filter of filters) {
    const blocks = await all('/messaging_optouts', { ...filter, redaction_enabled: 'false' });
    // Either way round: the record is of a person and a number of ours, and
    // which of the two is called "from" is not worth being wrong about.
    if (blocks.some((b) => couldBe(b.to, number) || couldBe(b.from, number))) {
      throw new HttpError(409, `Telnyx holds a STOP from ${number}, so this is not a mistake. ${asked}`);
    }
  }
  // They may have texted STOP while Telnyx was being asked.
  const still = optOutOf(tenantId, number);
  if (still?.source !== 'carrier') throw new HttpError(409, `${number} has just texted STOP. ${asked}`);
  clearOptOut(tenantId, number);
  return kept;
}
