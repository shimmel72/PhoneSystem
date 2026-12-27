import { db } from '../db/index.js';
import { smsProvider } from './sms-provider.js';
import { sendSms, toE164, internationalSmsAllowed, platformSender } from './sms.js';
import { optOutOf, recordOptOut, refusedForStop, sendability } from './texting.js';

/**
 * The 911 notice by text message, beside the email or the extension.
 *
 * The on-site notice had one way out, and so did the message to the people
 * who run the platform when it failed: both were email. A mail server that was
 * down took the notice, and the news that there had been no notice, with it.
 *
 * So an account may name mobile numbers as well, and the platform's own alert
 * mobile (ALERT_SMS, the one the watchdog already texts) hears what the
 * operator's email says. Three rules:
 *
 *   - the switch knows nothing of this. It raises the event it always raised,
 *     and the portal sends the texts from that. No line of the emergency block
 *     is different for an account that uses it;
 *   - a text never waits for the email, and never holds it up. They leave
 *     together, and each writes down its own result;
 *   - a text is only sent from a number that carriers will deliver from. US
 *     carriers accept a text from an unregistered number and then drop it, so
 *     sending one would put "sent" on the record of a notice nobody got.
 *
 * It is beside the first way and never instead of it: the account's alert
 * target is still what the law's notice is judged by, everywhere that asks
 * (noticeState in lib/emergency-notify.js).
 */

/** How many numbers an account may name. Every one is a text, and a charge, for each 911 call and 933 test. */
export const MAX_RECIPIENTS = 5;

/**
 * And how many texts an account's 933 tests may send in an hour. A test is
 * somebody setting this up, and a phone dialling 933 over and over must not
 * use up the platform's daily texts. A real 911 call is never counted.
 */
const TEST_TEXTS_PER_HOUR = 30;

/** Plain ASCII, so the message is billed and split as one and arrives whole on any handset. */
const plain = (value, max) =>
  String(value ?? '')
    .normalize('NFKD')
    .replace(/[^\x20-\x7e]+/g, (s) => (/\s/.test(s) ? ' ' : ''))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** A mobile number as it is stored, or why it cannot be one. */
export function mobileOf(raw) {
  const parsed = toE164(raw);
  if (parsed.ok && !parsed.nanp && !internationalSmsAllowed()) {
    return { ok: false, reason: 'Texts can be sent to US and Canadian numbers only' };
  }
  return parsed;
}

/** What is wrong with the texting service itself, or ''. */
const serviceProblem = (driver) => (driver.configured ? '' : 'Texting is switched off on this platform');

/**
 * What an account's 911 texts would leave from, and whether they would arrive.
 *
 * Only a number approved for texting (sendability, the rule every business
 * text passes), then the platform's own. Not senderFor(): for an account that
 * never used business texting that answers any number marked for texting,
 * approved or not, which is right for a voicemail notice nobody's life hangs
 * on and wrong here.
 */
export function noticeSender(tenantId) {
  const driver = smsProvider();
  const no = serviceProblem(driver);
  if (no) return { ok: false, from: '', simulated: false, reason: `${no}, so no text would be sent.` };
  // Said as it is: the carrier in use here writes texts to a log.
  const simulated = driver.name === 'simulated';
  const own = db
    .prepare("SELECT * FROM dids WHERE tenant_id = ? AND status = 'active' AND sms_enabled = 1 ORDER BY id")
    .all(Number(tenantId));
  let why = '';
  for (const did of own) {
    const can = sendability(did);
    if (can.ok) return { ok: true, from: did.e164, did_id: did.id, simulated, reason: '' };
    why ||= `${did.e164}: ${can.reason}`;
  }
  const platform = platformSender();
  if (platform || driver.profileId) return { ok: true, from: platform ?? '', simulated, reason: '' };
  return {
    ok: false,
    from: '',
    simulated,
    reason: `There is no number approved for texting to send from, so a text would not arrive. ${why || 'Turn on texting for one of your numbers, or ask your provider.'}`,
  };
}

/** The mobiles an account named, first to last, and what would stop a text to each. */
export function recipientsOf(tenantId) {
  return db
    .prepare('SELECT id, number, name FROM emergency_text_recipients WHERE tenant_id = ? ORDER BY id')
    .all(Number(tenantId))
    .map((r) => ({
      ...r,
      problem: optOutOf(tenantId, r.number)
        ? 'This number replied STOP to this account, so it cannot be texted. It has to text START to one of the account\'s numbers.'
        : '',
    }));
}

/** Replaces the account's list with this one. The numbers have been through mobileOf. */
export function setRecipients(tenantId, list) {
  db.transaction(() => {
    db.prepare('DELETE FROM emergency_text_recipients WHERE tenant_id = ?').run(Number(tenantId));
    const add = db.prepare('INSERT INTO emergency_text_recipients (tenant_id, number, name) VALUES (?, ?, ?)');
    for (const r of list) add.run(Number(tenantId), r.number, r.name);
  })();
  return recipientsOf(tenantId);
}

/** The phone and where it is, in the words of a text. */
function where(call) {
  const phone = [
    call.extension ? `ext ${plain(call.extension, 10)}` : '',
    call.device ? plain(call.device, 50) : '',
  ].filter(Boolean);
  return phone.length > 1 ? `${phone[0]} (${phone[1]})` : phone[0] || 'an unknown phone';
}

/** What the people on site are texted: the phone, the address and the time, and nothing about the caller. */
export function onSiteText(call) {
  const address = call.registered
    ? `Address sent: ${plain(call.location, 120)}.`
    : 'NO ADDRESS WAS SENT with the call.';
  return call.test
    ? `TEST ONLY, not an emergency. 933 was dialled at ${plain(call.account, 50)} from ${where(call)}, ${plain(call.when, 50)}. ${address}`
    : `911 WAS DIALLED at ${plain(call.account, 50)} from ${where(call)}, ${plain(call.when, 50)}. ${address} Go to that phone and meet the responders.`;
}

/** Sends one text now, and says how that went. Never throws. */
async function sendOne({ tenantId, to, from, text, urgent, didId = null }) {
  try {
    const row = await sendSms({ tenantId, to, text, from, urgent, purpose: '911-notice' });
    if (row.status === 'failed') return { status: 'failed', error: row.error || 'The text was refused.', smsId: row.id };
    return { status: smsProvider().name === 'simulated' ? 'simulated' : 'sent', error: '', smsId: row.id };
  } catch (err) {
    if (didId && refusedForStop(err)) recordOptOut(tenantId, to, { keyword: 'STOP', source: 'carrier', didId });
    return { status: 'failed', error: plain(err?.message ?? err, 300) || 'The text was refused.', smsId: null };
  }
}

/**
 * Texts everybody the account named, all at once, and writes down what became
 * of each. Never throws, and nothing waits for it.
 *
 * `call` is the row, `said` the call in the notice's own words (describe in
 * emergency-notice.js).
 */
export async function textOnSite(tenant, call, said) {
  try {
    const people = recipientsOf(tenant.id);
    if (!people.length) return [];
    const test = call.kind === '933';
    const sender = noticeSender(tenant.id);
    const text = onSiteText(said);
    let left = Infinity;
    if (test) {
      const sent = db
        .prepare(
          `SELECT count(*) AS n FROM emergency_notice_texts x JOIN emergency_calls c ON c.id = x.call_id
            WHERE x.tenant_id = ? AND c.kind = '933' AND x.status != 'skipped' AND x.at >= datetime('now', '-1 hour')`,
        )
        .get(tenant.id).n;
      left = TEST_TEXTS_PER_HOUR - sent;
    }
    // Every row before any text: a send that never comes back still leaves
    // a line saying who was to be told.
    const rows = people.map((p, i) => {
      const stop = !sender.ok
        ? sender.reason
        : p.problem || (i >= left ? `This account's 933 tests have sent ${TEST_TEXTS_PER_HOUR} texts in the last hour, so this test sent none. A 911 call is always texted.` : '');
      const { lastInsertRowid: id } = db
        .prepare('INSERT INTO emergency_notice_texts (call_id, tenant_id, number, name, status, error) VALUES (?,?,?,?,?,?)')
        .run(call.id, tenant.id, p.number, p.name, stop ? 'skipped' : 'sending', stop);
      return { id, to: p.number, stop };
    });
    return await Promise.all(
      rows.map(async (r) => {
        if (r.stop) return { status: 'skipped', error: r.stop };
        const out = await sendOne({
          tenantId: tenant.id, to: r.to, from: sender.from, didId: sender.did_id, text, urgent: !test,
        });
        db.prepare('UPDATE emergency_notice_texts SET status = ?, error = ?, sms_id = ? WHERE id = ?').run(
          out.status, out.error.slice(0, 300), out.smsId, r.id,
        );
        if (out.status === 'failed') console.error(`[e911] a 911 notice could not be texted for ${tenant.name}: ${out.error}`);
        return out;
      }),
    );
  } catch (err) {
    console.error(`[e911] could not text a 911 notice: ${String(err?.message ?? err)}`);
    return [];
  }
}

/**
 * The texts that went with a call, for the Emergency page.
 *
 * What the carrier said afterwards is on the outbox row, and outranks "sent":
 * a text a carrier took and then did not deliver told nobody.
 */
export function textsOf(callIds) {
  const out = new Map(callIds.map((id) => [id, []]));
  if (!callIds.length) return out;
  const rows = db
    .prepare(
      `SELECT x.call_id, x.number, x.name, x.status, x.error, s.status AS carrier, s.error AS carrier_error
         FROM emergency_notice_texts x LEFT JOIN sms_messages s ON s.id = x.sms_id
        WHERE x.call_id IN (${callIds.map(() => '?').join(',')}) ORDER BY x.id`,
    )
    .all(...callIds);
  for (const { call_id, carrier, carrier_error, ...r } of rows) {
    const later = r.status === 'sent' && (carrier === 'delivered' || carrier === 'failed');
    out.get(call_id).push(later ? { ...r, status: carrier, error: carrier === 'failed' ? carrier_error || 'The carrier did not deliver it.' : '' } : r);
  }
  return out;
}

/** One sentence for the operator's email about the texts so far, or ''. */
export function textsSoFar(callId) {
  const all = textsOf([callId]).get(callId);
  if (!all.length) return '';
  const took = all.filter((t) => t.status === 'sent' || t.status === 'delivered').length;
  return took
    ? ` The carrier has taken a text of the notice for ${took} of the ${all.length} mobile number${all.length === 1 ? '' : 's'} the account named as well.`
    : ` The account names ${all.length === 1 ? 'a mobile number' : `${all.length} mobile numbers`} for texts as well, and none is known to have been sent: ${all.find((t) => t.error)?.error || 'no answer yet'}`;
}

// ------------------------------------------------------------ the operator ---

/**
 * The platform's own alert mobile, and whether a text to it would arrive. The
 * same setting, and the same rule for whether texting is live, that the
 * watchdog uses (scripts/lib/watchdog.mjs).
 */
export function operatorMobile() {
  const set = String(process.env.ALERT_SMS ?? '').trim();
  if (!set) return { to: '', live: false, why: 'no alert mobile is set (ALERT_SMS)' };
  const parsed = mobileOf(set);
  if (!parsed.ok) return { to: '', live: false, why: 'ALERT_SMS is not a number a text can be sent to' };
  const driver = smsProvider();
  const no = serviceProblem(driver);
  if (no) return { to: parsed.number, live: false, why: no.charAt(0).toLowerCase() + no.slice(1) };
  if (driver.name === 'simulated') return { to: parsed.number, live: false, why: 'texts are written to a log on this platform and not sent' };
  if (!platformSender() && !driver.profileId) {
    return { to: parsed.number, live: false, why: 'there is no number to send a text from (SMS_FROM_NUMBER)' };
  }
  return { to: parsed.number, live: true, why: '' };
}

/** Texts the operator's mobile. Answers '' when the carrier took it, or what stopped it. Never throws. */
export async function textOperator(text, { urgent = false } = {}) {
  const mobile = operatorMobile();
  if (!mobile.live) return mobile.why;
  const out = await sendOne({ tenantId: null, to: mobile.to, from: platformSender() ?? '', text: plain(text, 320), urgent });
  return out.status === 'failed' ? out.error : '';
}
