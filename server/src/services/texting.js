import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import https from 'node:https';
import net from 'node:net';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { sendSms, toE164, segments, internationalSmsAllowed } from './sms.js';
import { smsProvider } from './sms-provider.js';
import { storageRoot } from './recording.js';
import { sealIfWanted, readMedia, removeMedia } from '../lib/media-vault.js';
import { mediaToken } from '../lib/media-token.js';
import { privateAddress, publicLookup } from '../lib/public-address.js';

/**
 * Business texting: an account's people texting customers from the
 * account's own numbers, and the replies coming back.
 *
 * Built on the outbox every other text already goes through (services/sms.js):
 * a business text is an sms_messages row with purpose 'texting', so the
 * platform's daily ceiling, the North-America-only rule and the delivery
 * receipts all apply to it without being written twice.
 *
 * What this file adds is the part that is particular to a business texting
 * the public, and most of it is about saying no clearly:
 *
 *   - Texting is off for an account until the platform turns it on. Every
 *     text is billed, and a business texting the public is something a
 *     carrier can suspend the platform's whole messaging account over.
 *   - A local number may send only once the account's 10DLC brand and the
 *     number's campaign are approved, and a toll-free number only once it is
 *     verified. US carriers accept a send from an unregistered number and then
 *     drop it, so refusing here -- with the reason -- is the only way the
 *     person sending finds out.
 *   - Somebody who texted STOP is not texted again until they text START.
 *   - Each account has a daily limit of its own, below the platform's.
 */

export const PURPOSE = 'texting';

/** The North American toll-free area codes. */
const TOLL_FREE_CODES = ['800', '833', '844', '855', '866', '877', '888'];
export const isTollFree = (e164) => TOLL_FREE_CODES.some((c) => String(e164 ?? '').startsWith(`+1${c}`));

/** The four words a registration is described in, everywhere. */
export const STATES = ['not_started', 'pending', 'approved', 'rejected'];

/** Pictures a person may attach, and how big. See docs/texting.md. */
export const MEDIA_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif' };
export const MAX_MEDIA_BYTES = 1024 * 1024;
/** What an inbound attachment may be, to be kept. Anything else stays a link. */
const MAX_INBOUND_MEDIA_BYTES = 5 * 1024 * 1024;
export const MAX_TEXT = 1600;

// ------------------------------------------------------------------ carrier ---

/**
 * Which carrier texts go out through, said so a person can tell a real send
 * from a pretend one. The simulated carrier writes texts to the log and sends
 * nothing; every screen that sends says so while it is in use.
 */
export function carrier() {
  const driver = smsProvider();
  return {
    name: driver.name,
    configured: driver.configured,
    simulated: driver.name === 'simulated',
    describe: driver.describe,
  };
}

// ----------------------------------------------------------------- the gate ---

export const textingOn = (tenant) => Boolean(tenant && Number(tenant.texting_enabled));

export function brandFor(tenantId) {
  return db.prepare('SELECT * FROM sms_brands WHERE tenant_id = ?').get(Number(tenantId)) ?? null;
}

export function campaignFor(did) {
  if (!did?.sms_campaign_id) return null;
  return (
    db
      .prepare('SELECT * FROM sms_campaigns WHERE id = ? AND tenant_id = ?')
      .get(Number(did.sms_campaign_id), Number(did.tenant_id)) ?? null
  );
}

const no = (reason, extra = {}) => ({ ok: false, reason, ...extra });

/**
 * Whether texts may leave from this number, and if not, why -- in words a
 * person can act on. The one rule every sender passes, the portal and the
 * app alike.
 */
export function sendability(did) {
  if (!did || did.status !== 'active') return no('This number is not active on the account.');
  const kind = isTollFree(did.e164) ? 'toll_free' : 'local';
  if (!Number(did.sms_enabled)) {
    return no('Texting is not turned on for this number. An account administrator can turn it on on the Texting page.', { kind });
  }

  if (kind === 'toll_free') {
    switch (did.tollfree_status) {
      case 'approved':
        return { ok: true, kind };
      case 'pending':
        return no(
          'This toll-free number is still being verified for texting. Carriers block texts from toll-free numbers until they are verified, so nothing is sent until then.',
          { kind },
        );
      case 'rejected':
        return no(
          `Toll-free verification for this number was rejected${did.tollfree_reason ? `: ${did.tollfree_reason}` : ''}. Your provider has to correct it and submit it again.`,
          { kind },
        );
      default:
        return no(
          'This toll-free number has not been verified for texting. Carriers block texts from unverified toll-free numbers. Ask your provider to submit its verification.',
          { kind },
        );
    }
  }

  const brand = brandFor(did.tenant_id);
  if (!brand || brand.status !== 'approved') {
    return no(registrationReason('brand', brand), { kind });
  }
  const campaign = campaignFor(did);
  if (!campaign) {
    return no(
      'This number is not assigned to a 10DLC campaign. US carriers block business texts from local numbers that are not registered, so nothing is sent until it is assigned to an approved campaign.',
      { kind },
    );
  }
  if (campaign.status !== 'approved') return no(registrationReason('campaign', campaign), { kind });
  if (did.sms_assignment_status === 'failed') {
    return no(
      'The carrier could not attach this number to its 10DLC campaign. Your provider has to assign it again.',
      { kind },
    );
  }
  // A campaign registered through Telnyx is only half the job: the carrier
  // also has to be told which numbers send under it, and until it confirms
  // that, texts from the number are filtered as unregistered -- silently.
  // A campaign recorded by hand was attached by whoever recorded it, so
  // there is nothing here to wait for.
  if (campaign.mode === 'telnyx' && did.sms_assignment_status !== 'assigned') {
    return no(
      did.sms_assignment_status === 'pending'
        ? 'The carrier is still attaching this number to its 10DLC campaign. Texts are filtered until it is attached, so nothing is sent until then.'
        : 'This number has not been attached to its 10DLC campaign at the carrier yet. Your provider has to attach it before it can text.',
      { kind },
    );
  }
  return { ok: true, kind };
}

function registrationReason(what, row) {
  const name = what === 'brand' ? "The account's 10DLC brand registration" : "This number's 10DLC campaign";
  switch (row?.status) {
    case 'pending':
      return `${name} is still waiting for approval. US carriers block business texts from local numbers until it is approved.`;
    case 'rejected':
      return `${name} was rejected${row.reason ? `: ${row.reason}` : ''}. It has to be corrected and submitted again before this number can text.`;
    default:
      return `${name} has not been submitted yet. US carriers block business texts from unregistered local numbers, so nothing is sent until it is approved.`;
  }
}

// ------------------------------------------------------------------ access ---

/** Whether this person may read and send on this number. */
export function mayUseNumber(user, did) {
  if (!user || !did || user.is_staff) return false;
  if (Number(user.tenant_id) !== Number(did.tenant_id)) return false;
  if (user.role === 'customer_admin') return true;
  const granted = db
    .prepare('SELECT 1 FROM sms_number_people WHERE did_id = ? AND user_id = ?')
    .get(did.id, user.id);
  if (granted) return true;
  // A number that rings straight through to the person's own line is
  // theirs to text from too: it is the number their customers already have.
  if (did.destination_type === 'extension' && did.destination_id) {
    const ext = db.prepare('SELECT user_id FROM extensions WHERE id = ? AND tenant_id = ?').get(did.destination_id, did.tenant_id);
    if (ext && Number(ext.user_id) === Number(user.id)) return true;
  }
  return false;
}

/** The account's number, checked against the account and the person. */
export function numberForUser(user, didId) {
  const did = db.prepare('SELECT * FROM dids WHERE id = ? AND tenant_id = ?').get(Number(didId), Number(user.tenant_id));
  if (!did || !Number(did.sms_enabled) || !mayUseNumber(user, did)) {
    throw new HttpError(404, 'That number is not one you can text from');
  }
  return did;
}

export function assertTextingOn(tenant) {
  if (!textingOn(tenant)) {
    throw new HttpError(
      403,
      'Texting is not turned on for this account. Your provider turns it on once the account is set up for it.',
    );
  }
}

/** The numbers this person may text from, each with whether it can send now. */
export function numbersFor(user) {
  const rows = db
    .prepare(
      `SELECT * FROM dids WHERE tenant_id = ? AND sms_enabled = 1 AND status = 'active' ORDER BY e164`,
    )
    .all(Number(user.tenant_id))
    .filter((d) => mayUseNumber(user, d));
  const unread = db.prepare(
    `SELECT count(*) AS n FROM sms_messages
      WHERE did_id = ? AND tenant_id = ? AND purpose = 'texting' AND direction = 'in' AND read_at IS NULL`,
  );
  return rows.map((d) => {
    const can = sendability(d);
    return {
      id: d.id,
      e164: d.e164,
      label: d.label,
      kind: can.kind ?? (isTollFree(d.e164) ? 'toll_free' : 'local'),
      can_send: can.ok,
      reason: can.ok ? '' : can.reason,
      unread: unread.get(d.id, d.tenant_id).n,
    };
  });
}

// ------------------------------------------------------------ opting out ---

export const optOutOf = (tenantId, number) =>
  db.prepare('SELECT * FROM sms_opt_outs WHERE tenant_id = ? AND number = ?').get(Number(tenantId), String(number)) ?? null;

/**
 * How the account knows, strongest first: they texted it, an administrator
 * was asked, or the carrier refused a message. A weaker one never replaces a
 * stronger, because only the weakest can be undone by staff
 * (services/messaging-carrier.js).
 */
export function recordOptOut(tenantId, number, { keyword = '', source = 'text', didId = null } = {}) {
  db.prepare(
    `INSERT INTO sms_opt_outs (tenant_id, number, keyword, source, did_id) VALUES (?,?,?,?,?)
     ON CONFLICT (tenant_id, number) DO UPDATE SET keyword = excluded.keyword, source = excluded.source,
       did_id = excluded.did_id, opted_out_at = datetime('now')
     WHERE excluded.source = 'text' OR (excluded.source = 'admin' AND sms_opt_outs.source != 'text')
        OR sms_opt_outs.source = 'carrier'`,
  ).run(Number(tenantId), String(number), keyword, source, didId);
}

/**
 * Whether a refusal means the person opted out.
 *
 * Telnyx uses 40300 for three things, and documents the words of each:
 *
 *   "Blocked due to STOP message" / "Messages cannot be sent from ... to ...
 *   due to an existing block rule"                       -- they opted out;
 *   "The from number ... is not assigned to a messaging profile"
 *                                                        -- our set-up;
 *   "Destination number unreachable"                     -- their network.
 *
 * Only the first is somebody's wish. Read as one, the second put every
 * person an account texted on its opt-out list, for a fault of ours.
 */
export const refusedForStop = (err) =>
  (err?.providerErrors ?? []).some(
    (e) => e.code === '40300' && /\bSTOP message\b|\bexisting block rule\b/i.test(`${e.title} ${e.detail}`),
  );

const refusedForProfile = (err) =>
  (err?.providerErrors ?? []).some(
    (e) => e.code === '40300' && /not assigned to a messaging profile/i.test(`${e.title} ${e.detail}`),
  );

export const clearOptOut = (tenantId, number) =>
  db.prepare('DELETE FROM sms_opt_outs WHERE tenant_id = ? AND number = ?').run(Number(tenantId), String(number)).changes;

/**
 * The carrier keywords, matched the way the carriers match them: the whole
 * message, any case, punctuation ignored. "Stop by the shop tomorrow" is a
 * text, not an opt-out.
 */
const STOP_WORDS = new Set(['STOP', 'STOPALL', 'STOP ALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'REVOKE', 'OPT OUT', 'OPTOUT']);
const START_WORDS = new Set(['START', 'UNSTOP']);
const HELP_WORDS = new Set(['HELP', 'INFO']);

export function keywordOf(text) {
  const word = String(text ?? '')
    .toUpperCase()
    .replace(/[^A-Z ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (STOP_WORDS.has(word)) return 'stop';
  if (START_WORDS.has(word)) return 'start';
  if (HELP_WORDS.has(word)) return 'help';
  return null;
}

// ------------------------------------------------------------------ limits ---

export function sentTodayBy(tenantId) {
  return db
    .prepare(
      `SELECT count(*) AS n FROM sms_messages
        WHERE tenant_id = ? AND purpose = 'texting' AND direction = 'out'
          AND status NOT IN ('failed', 'unconfigured')
          AND created_at >= datetime('now','-1 day')`,
    )
    .get(Number(tenantId)).n;
}

export const dailyLimit = (tenant) => Math.max(0, Number(tenant?.texting_daily_limit ?? 200));

// ------------------------------------------------------------------- media ---

/**
 * Where pictures are kept: TEXTING_MEDIA_DIR, or a `texting` folder beside
 * the recordings, or -- where the recordings are in Asterisk's own directory,
 * which the portal's service may only read -- one beside the database.
 *
 * The first of those that is there or can be made. On a server set up as the
 * deployment guide says, only the last can be, and every picture anybody
 * sent was lost for want of a place to put it.
 */
export function textingRoot() {
  if (process.env.TEXTING_MEDIA_DIR) return path.resolve(process.env.TEXTING_MEDIA_DIR);
  const beside = path.resolve(storageRoot(), '..', 'texting');
  try {
    fs.mkdirSync(beside, { recursive: true });
    return beside;
  } catch {
    return path.join(path.dirname(path.resolve(db.name)), 'texting');
  }
}

export function resolveMedia(relative) {
  const root = textingRoot();
  const full = path.resolve(root, String(relative ?? ''));
  return relative && full.startsWith(root + path.sep) ? full : null;
}

function storeMedia(tenantId, messageId, buffer, contentType, remoteUrl = '') {
  const ext = MEDIA_TYPES[contentType] ?? '.bin';
  const relative = path.join(String(Number(tenantId) || 0), `${messageId}-${crypto.randomBytes(6).toString('hex')}${ext}`);
  const full = path.join(textingRoot(), relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, buffer, { mode: 0o600 });
  sealIfWanted(tenantId, full);
  return db
    .prepare(
      `INSERT INTO sms_media (message_id, tenant_id, path, content_type, bytes, remote_url, status)
       VALUES (?,?,?,?,?,?, 'stored') RETURNING *`,
    )
    .get(messageId, tenantId, relative, contentType, buffer.length, remoteUrl);
}

/**
 * A picture somebody attached, checked before anything is stored or sent.
 * The type is read from the file's first bytes rather than believed from the
 * form: a "picture" that is really something else is not passed on to the
 * public under the account's name.
 */
export function checkAttachment(media) {
  if (!media) return null;
  const raw = Buffer.from(String(media.data ?? '').replace(/^data:[^,]*,/, ''), 'base64');
  if (!raw.length) throw new HttpError(422, 'The picture is empty');
  if (raw.length > MAX_MEDIA_BYTES) {
    throw new HttpError(422, 'Pictures can be up to 1 MB. Carriers deliver ones under about 600 KB most reliably.');
  }
  const sniffed = sniff(raw);
  if (!sniffed) throw new HttpError(422, 'Only JPEG, PNG and GIF pictures can be sent');
  return { buffer: raw, contentType: sniffed };
}

function sniff(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1'))) return 'image/gif';
  return null;
}

/** The link the carrier fetches an outbound picture from. */
function carrierUrlFor(mediaId) {
  const base = String(process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  if (!base) return null;
  // Held by nobody (viewer 0), good for this one picture, for an hour --
  // the carrier fetches when it gets round to sending.
  const token = mediaToken('sms', mediaId, 0, 60 * 60);
  return `${base}/api/texting-media/${mediaId}?token=${encodeURIComponent(token)}`;
}

export function mediaOf(messageIds) {
  if (!messageIds.length) return new Map();
  const rows = db
    .prepare(
      `SELECT id, message_id, content_type, bytes, status, remote_url FROM sms_media
        WHERE message_id IN (${messageIds.map(() => '?').join(',')}) ORDER BY id`,
    )
    .all(...messageIds);
  const byMessage = new Map();
  for (const r of rows) {
    const list = byMessage.get(r.message_id) ?? [];
    list.push({ id: r.id, content_type: r.content_type, bytes: r.bytes, stored: r.status === 'stored' });
    byMessage.set(r.message_id, list);
  }
  return byMessage;
}

/**
 * A picture this person may see, or null: texting on for their account, the
 * picture and its message still the account's, and the number one they may
 * use. The account is checked on the rows, not only on the number, because
 * a number can move to another account and its old conversations must not
 * go with it.
 */
export function pictureFor(user, mediaId) {
  if (!user || user.is_staff) return null;
  const media = db.prepare('SELECT * FROM sms_media WHERE id = ? AND tenant_id = ?').get(Number(mediaId), Number(user.tenant_id));
  const message = media && db.prepare('SELECT did_id, tenant_id FROM sms_messages WHERE id = ?').get(media.message_id);
  if (!message || Number(message.tenant_id) !== Number(user.tenant_id)) return null;
  const did = db.prepare('SELECT * FROM dids WHERE id = ? AND tenant_id = ?').get(message.did_id, Number(user.tenant_id));
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(user.tenant_id));
  if (!did || !textingOn(tenant) || !mayUseNumber(user, did)) return null;
  return media;
}

/** One stored attachment's bytes, or null. */
export function readStoredMedia(media) {
  const full = resolveMedia(media?.path);
  if (!full || media.status !== 'stored') return null;
  try {
    return readMedia(full);
  } catch {
    return null;
  }
}

// ----------------------------------------------------------------- sending ---

/**
 * Sends one business text, or says exactly why not.
 *
 * Returns the outbox row (with `simulated` when nothing really left). The
 * checks run in the order a person would want to hear them: is texting on at
 * all, may *you* use this number, may this number send, may this person be
 * texted, and is there allowance left today.
 */
export async function sendText({ tenant, did, user, to, text = '', media = null }) {
  assertTextingOn(tenant);
  if (!mayUseNumber(user, did)) throw new HttpError(403, 'You cannot text from that number');

  const parsed = toE164(to);
  if (!parsed.ok) throw new HttpError(422, parsed.reason);
  if (!parsed.nanp && !internationalSmsAllowed()) {
    throw new HttpError(422, 'Texts can be sent to US and Canadian numbers only.');
  }
  if (parsed.number === did.e164) throw new HttpError(422, 'That is the number you are texting from');

  const body = String(text ?? '').trim();
  if (!body && !media) throw new HttpError(422, 'Write a message or attach a picture');
  if (body.length > MAX_TEXT) throw new HttpError(422, `A text can be up to ${MAX_TEXT} characters`);
  const attachment = checkAttachment(media);

  const can = sendability(did);
  if (!can.ok) throw new HttpError(422, can.reason);

  const out = optOutOf(did.tenant_id, parsed.number);
  if (out) {
    throw new HttpError(
      422,
      `${parsed.number} replied STOP on ${out.opted_out_at.slice(0, 10)}, so they cannot be texted from this account. They can text START to any of its numbers to receive texts again.`,
    );
  }

  const limit = dailyLimit(tenant);
  if (sentTodayBy(tenant.id) >= limit) {
    throw new HttpError(
      429,
      `This account has sent its ${limit} texts for the last 24 hours, which is its daily limit. Ask your provider if you need more.`,
    );
  }

  const driver = carrier();
  if (attachment && !driver.simulated && !process.env.PUBLIC_BASE_URL) {
    throw new HttpError(
      503,
      'Pictures cannot be sent from this platform yet: the carrier fetches them from the portal, so PUBLIC_BASE_URL has to be set. Send the text without the picture.',
    );
  }

  let row;
  try {
    row = await sendSms({
      tenantId: tenant.id,
      to: parsed.number,
      text: body,
      purpose: PURPOSE,
      from: did.e164,
      conversation: { didId: did.id, userId: user?.id ?? null, mediaCount: attachment ? 1 : 0 },
      mediaFor: attachment
        ? (r) => {
            const stored = storeMedia(tenant.id, r.id, attachment.buffer, attachment.contentType);
            const url = carrierUrlFor(stored.id);
            return url ? [url] : [];
          }
        : null,
    });
  } catch (err) {
    // The carrier's own record of a STOP is the one that counts. A send it
    // refused for that reason means a STOP we did not see -- sent to another
    // number on the same messaging profile, or before texting was turned on
    // here -- so it is written down and the person told plainly.
    if (refusedForStop(err)) {
      recordOptOut(did.tenant_id, parsed.number, { keyword: 'STOP', source: 'carrier', didId: did.id });
      systemAudit(did.tenant_id, 'texting.opted_out', did, { number: parsed.number, by: 'carrier' });
      throw new HttpError(
        422,
        `${parsed.number} has replied STOP to this account, so the carrier will not deliver texts to them until they text START.`,
      );
    }
    if (refusedForProfile(err)) {
      db.prepare(`UPDATE dids SET messaging_profile_id = '', messaging_profile_checked_at = datetime('now') WHERE id = ?`).run(did.id);
      throw new HttpError(
        409,
        `${did.e164} is not finished being set up for texting: it is on no messaging profile at the carrier, so the text was not sent. Ask your provider to choose one for it, under Texting, Numbers.`,
      );
    }
    throw err;
  }
  if (row.status === 'failed') {
    throw new HttpError(503, `The text was not sent: ${row.error || 'the carrier refused it'}`);
  }
  return { ...row, simulated: driver.simulated };
}

// ----------------------------------------------------------------- inbound ---

/**
 * A text somebody sent to one of the account's numbers.
 *
 * Called from the carrier webhook after its signature and freshness have been
 * checked. Nothing in the body is believed about *whose* it is: the number it
 * was sent to is looked up in our own table, and a text to a number that is
 * not an account's texting number, or on an account with texting off, is
 * dropped rather than stored.
 *
 * Returns what happened, for the log and the tests.
 */
export function receiveText(record) {
  const toNumber = Array.isArray(record?.to) ? record.to[0]?.phone_number : record?.to;
  const fromRaw = record?.from?.phone_number ?? record?.from;
  const to = toE164(toNumber);
  const from = toE164(fromRaw);
  if (!to.ok || !from.ok) return { stored: false, why: 'unreadable numbers' };

  const did = db.prepare(`SELECT * FROM dids WHERE e164 = ? AND tenant_id IS NOT NULL AND status = 'active'`).get(to.number);
  if (!did) return { stored: false, why: 'not one of our numbers' };
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(did.tenant_id);
  const text = String(record?.text ?? '').slice(0, 10_000);
  const keyword = keywordOf(text);

  // STOP and START are the customer's word on the whole account, and count
  // whether or not this number -- or the account -- has texting on: a STOP
  // sent to a number that was switched off afterwards, or before texting was
  // turned on, must still stop the account texting them from any number.
  // (Replays never reach here: the webhook drops an event id seen before.)
  if (keyword === 'stop') {
    recordOptOut(did.tenant_id, from.number, { keyword: text.trim().toUpperCase().slice(0, 20), source: 'text', didId: did.id });
    systemAudit(did.tenant_id, 'texting.opted_out', did, { number: from.number });
  } else if (keyword === 'start') {
    if (clearOptOut(did.tenant_id, from.number)) {
      systemAudit(did.tenant_id, 'texting.opted_in', did, { number: from.number });
    }
  }

  if (!textingOn(tenant)) return { stored: false, why: 'texting is off for the account', keyword };
  if (!Number(did.sms_enabled)) return { stored: false, why: 'texting is off for the number', keyword };

  const media = (Array.isArray(record?.media) ? record.media : []).slice(0, 10);
  const providerId = String(record?.id ?? '');

  const inserted = db
    .prepare(
      `INSERT INTO sms_messages (tenant_id, purpose, to_number, from_number, body, segments, provider,
                                 provider_id, status, direction, did_id, peer_number, media_count, sent_at)
       VALUES (?, 'texting', ?, ?, ?, ?, ?, ?, 'received', 'in', ?, ?, ?, datetime('now'))
       ON CONFLICT DO NOTHING RETURNING *`,
    )
    .get(did.tenant_id, did.e164, from.number, text, segments(text), smsProvider().name, providerId, did.id, from.number, media.length);
  if (!inserted) return { stored: false, why: 'already received' };

  if (keyword === 'help') {
    // The carrier answers STOP and START on its own; HELP it leaves to the
    // business, and a registered campaign promised an answer.
    sendHelpReply(tenant, did, from.number).catch((err) =>
      console.warn(`[texting] could not answer HELP from ${from.number}: ${err.message}`),
    );
  }

  if (media.length) {
    fetchInboundMedia(inserted, media).catch((err) =>
      console.warn(`[texting] could not keep the attachments on message ${inserted.id}: ${err.message}`),
    );
  }
  return { stored: true, message: inserted, keyword };
}

/** The account's answer to HELP: its campaign's, or a plain one. */
export function helpText(tenant, did) {
  const campaign = campaignFor(did);
  if (campaign?.help_message?.trim()) return campaign.help_message.trim();
  return `${tenant.name}: this number sends account messages. Reply STOP to stop receiving texts. Msg & data rates may apply.`;
}

async function sendHelpReply(tenant, did, to) {
  const can = sendability(did);
  if (!can.ok) return;
  if (sentTodayBy(tenant.id) >= dailyLimit(tenant)) return;
  // Once a day per person per number. Every reply is billed and counts
  // toward the account's limit, and a stranger texting HELP in a loop must
  // not be able to spend the business's texts for the day. An outbound
  // texting row with no person behind it is only ever this reply.
  const answered = db
    .prepare(
      `SELECT 1 FROM sms_messages
        WHERE did_id = ? AND tenant_id = ? AND peer_number = ? AND purpose = 'texting' AND direction = 'out'
          AND user_id IS NULL AND created_at >= datetime('now','-1 day') LIMIT 1`,
    )
    .get(did.id, tenant.id, to);
  if (answered) return;
  systemAudit(tenant.id, 'texting.help_answered', did, { number: to });
  await sendSms({
    tenantId: tenant.id,
    to,
    text: helpText(tenant, did),
    purpose: PURPOSE,
    from: did.e164,
    conversation: { didId: did.id, userId: null, mediaCount: 0 },
  });
}

/**
 * Keeps an inbound picture, rather than a link to the carrier's copy that
 * stops working. Bounded in size and in time, https only; anything that
 * cannot be fetched stays a link and says so.
 */
async function fetchInboundMedia(message, media) {
  for (const m of media) {
    const url = String(m?.url ?? '');
    const declared = String(m?.content_type ?? '').toLowerCase();
    const record = (status) =>
      db.prepare(
        `INSERT INTO sms_media (message_id, tenant_id, content_type, bytes, remote_url, status) VALUES (?,?,?,?,?,?)`,
      ).run(message.id, message.tenant_id, declared.slice(0, 100), Number(m?.size) || 0, url.slice(0, 2000), status);
    if (!/^https:\/\//i.test(url)) {
      record('failed');
      continue;
    }
    try {
      const buf = await fetchPicture(url);
      const type = sniff(buf);
      if (!type) {
        record('remote');
        continue;
      }
      storeMedia(message.tenant_id, message.id, buf, type, url.slice(0, 2000));
    } catch (err) {
      console.warn(`[texting] attachment on message ${message.id} not kept: ${err.message}`);
      record('remote');
    }
  }
}

/**
 * The bytes at a carrier's picture link: https only, no redirects, a public
 * address only (checked on the address actually connected to, not only on
 * the name), at most MAX_INBOUND_MEDIA_BYTES and fifteen seconds. The link
 * comes from a signed carrier payload, but the server should never be
 * something a link can point at its own network.
 */
function fetchPicture(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (u.protocol !== 'https:') return reject(new Error('not https'));
    if (net.isIP(u.hostname.replace(/^\[|\]$/g, '')) && privateAddress(u.hostname)) {
      return reject(new Error('not a public address'));
    }
    let settled = false;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(v);
    };
    const req = https.get(u, { lookup: publicLookup }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        req.destroy();
        return done(reject, new Error(`HTTP ${res.statusCode}`));
      }
      if (Number(res.headers['content-length']) > MAX_INBOUND_MEDIA_BYTES) {
        req.destroy();
        return done(reject, new Error('too large to keep'));
      }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_INBOUND_MEDIA_BYTES) {
          req.destroy();
          done(reject, new Error('too large to keep'));
        } else chunks.push(c);
      });
      res.on('end', () => done(resolve, Buffer.concat(chunks)));
      res.on('error', (err) => done(reject, err));
    });
    const timer = setTimeout(() => {
      req.destroy();
      done(reject, new Error('no answer within 15 seconds'));
    }, 15_000);
    req.on('socket', (socket) => {
      socket.once('connect', () => {
        if (privateAddress(socket.remoteAddress)) {
          req.destroy();
          done(reject, new Error('not a public address'));
        }
      });
    });
    req.on('error', (err) => done(reject, new Error(err.code === 'EPRIVATEADDRESS' ? 'not a public address' : err.code || err.message)));
  });
}

function systemAudit(tenantId, action, did, detail) {
  try {
    db.prepare(
      `INSERT INTO audit_log (actor_id, actor_email, actor_role, reseller_id, tenant_id, action, entity, entity_id, detail, ip)
       VALUES (NULL, 'carrier', 'system', NULL, ?, ?, 'did', ?, ?, '')`,
    ).run(Number(tenantId), action, String(did.id), JSON.stringify({ ...detail, number_on_account: did.e164 }));
  } catch (err) {
    console.error(`[texting] could not record ${action}: ${err.message}`);
  }
}

// ------------------------------------------------------------ conversations ---

/** One number's conversations, newest first. */
export function conversationsOf(did, { limit = 200 } = {}) {
  const rows = db
    .prepare(
      `SELECT peer_number, max(id) AS last_id, count(*) AS messages,
              sum(CASE WHEN direction = 'in' AND read_at IS NULL THEN 1 ELSE 0 END) AS unread
         FROM sms_messages
        WHERE did_id = ? AND tenant_id = ? AND purpose = 'texting' AND peer_number != ''
        GROUP BY peer_number ORDER BY last_id DESC LIMIT ?`,
    )
    .all(did.id, did.tenant_id, Math.min(500, Math.max(1, Number(limit) || 200)));
  const last = db.prepare('SELECT body, direction, status, created_at, media_count FROM sms_messages WHERE id = ?');
  return rows.map((r) => {
    const m = last.get(r.last_id);
    return {
      peer: r.peer_number,
      messages: r.messages,
      unread: r.unread,
      opted_out: Boolean(optOutOf(did.tenant_id, r.peer_number)),
      last: { body: m.body, direction: m.direction, status: m.status, at: m.created_at, media_count: m.media_count },
    };
  });
}

/** One conversation, oldest first, and marks what was read. */
export function threadOf(did, peer, { before = null, limit = 100, markRead = true } = {}) {
  const parsed = toE164(peer);
  if (!parsed.ok) throw new HttpError(422, parsed.reason);
  const rows = db
    .prepare(
      `SELECT id, direction, body, status, error, segments, media_count, user_id, created_at, sent_at, settled_at, read_at
         FROM sms_messages
        WHERE did_id = ? AND tenant_id = ? AND purpose = 'texting' AND peer_number = ? ${before ? 'AND id < ?' : ''}
        ORDER BY id DESC LIMIT ?`,
    )
    .all(...[did.id, did.tenant_id, parsed.number, ...(before ? [Number(before)] : []), Math.min(500, Math.max(1, Number(limit) || 100))])
    .reverse();
  if (markRead) {
    db.prepare(
      `UPDATE sms_messages SET read_at = datetime('now')
        WHERE did_id = ? AND tenant_id = ? AND peer_number = ? AND direction = 'in' AND read_at IS NULL`,
    ).run(did.id, did.tenant_id, parsed.number);
  }
  const media = mediaOf(rows.map((r) => r.id));
  const names = new Map();
  const nameOf = db.prepare('SELECT name FROM users WHERE id = ?');
  return {
    peer: parsed.number,
    opted_out: optOutOf(did.tenant_id, parsed.number),
    messages: rows.map((r) => {
      if (r.user_id && !names.has(r.user_id)) names.set(r.user_id, nameOf.get(r.user_id)?.name ?? '');
      return { ...r, sent_by: r.user_id ? names.get(r.user_id) : '', media: media.get(r.id) ?? [] };
    }),
  };
}

// --------------------------------------------------------------- retention ---

/**
 * Deletes conversations older than each account keeps them, with their
 * pictures. Leader-gated with the other retention sweeps (src/index.js).
 */
export function pruneTexting() {
  const tenants = db
    .prepare(`SELECT DISTINCT m.tenant_id AS id, coalesce(t.texting_retention_days, 365) AS days
                FROM sms_messages m LEFT JOIN tenants t ON t.id = m.tenant_id
               WHERE m.purpose = 'texting'`)
    .all();
  let removed = 0;
  for (const t of tenants) {
    const days = Math.max(30, Math.floor(Number(t.days) || 365));
    const old = db
      .prepare(
        `SELECT id FROM sms_messages WHERE purpose = 'texting' AND tenant_id IS ? AND created_at <= datetime('now', ?)`,
      )
      .all(t.id, `-${days} days`)
      .map((r) => r.id);
    for (let i = 0; i < old.length; i += 500) {
      const chunk = old.slice(i, i + 500);
      const marks = chunk.map(() => '?').join(',');
      for (const m of db.prepare(`SELECT path FROM sms_media WHERE message_id IN (${marks}) AND path != ''`).all(...chunk)) {
        const full = resolveMedia(m.path);
        if (full) {
          try {
            removeMedia(full);
          } catch (err) {
            console.warn(`[texting] could not delete ${m.path}: ${err.message}`);
          }
        }
      }
      db.prepare(`DELETE FROM sms_media WHERE message_id IN (${marks})`).run(...chunk);
      removed += db.prepare(`DELETE FROM sms_messages WHERE id IN (${marks})`).run(...chunk).changes;
    }
  }
  // Replay protection only has to outlast the signature's five minutes.
  db.prepare(`DELETE FROM webhook_seen WHERE seen_at <= datetime('now','-2 days')`).run();
  return removed;
}

/** Records a carrier delivery's id; false when it was already seen. */
export function firstSighting(source, eventId) {
  if (!eventId) return true;
  return (
    db.prepare('INSERT INTO webhook_seen (source, event_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(source, String(eventId))
      .changes === 1
  );
}
