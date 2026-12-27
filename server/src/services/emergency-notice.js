import { db } from '../db/index.js';
import { mailer, sqlTime } from './mailer.js';
import { brandForTenant } from './branding.js';
import { alertRecipients } from './ceiling-alerts.js';
import { emergencyNoticeEmail, emergencyNoticeGapEmail, emergencyCallFailedEmail } from './email-templates.js';
import { noticeState } from '../lib/emergency-notify.js';
import { textOnSite, textOperator, textsOf, textsSoFar } from './notice-text.js';
import { EMERGENCY_ENDPOINT } from '../lib/emergency-route.js';
import { emergencyIdentity, emergencyCallback, callbackE164, locationFor, isDispatchable, UNREGISTERED } from './e911.js';

/**
 * Telling somebody on site that 911 was dialled, and keeping the evidence.
 *
 * Kari's Law (47 CFR 9.16(b)(2)) requires it, and until now the whole of it
 * was a shell script on the switch that emailed through a local `sendmail`
 * no deployment step installs. On most installs the notice went nowhere; the
 * only trace was a syslog line; an account with no alert target was skipped
 * without a word; and nothing in the portal recorded that a 911 call had
 * happened at all, let alone whether anybody was told.
 *
 * So the portal does it. The emergency block of the dialplan raises an event
 * as the call is placed (onSiteNotice in services/asterisk.js) and this is
 * what answers it:
 *
 *   - the call is written down first, before anything is attempted, so a
 *     delivery that throws still leaves a row saying 911 was dialled;
 *   - the notice goes to the account's alert target -- by email through the
 *     portal's own mail transport, or by ringing the alert extension -- and,
 *     at the same moment, by text to the mobiles it named (notice-text.js);
 *   - what happened to it is written on the row, in words;
 *   - and when there was nowhere to send it, or sending failed, the people
 *     who run the platform are told, by email and by text to ALERT_SMS,
 *     because the account's own people are by definition the ones who were
 *     not reached.
 *
 * The script is still run by the switch, as the way out that does not depend
 * on this process being up. Two paths can mean two emails about one call,
 * which is the right trade for an emergency, and each says which path sent it
 * so the reader is not left counting calls.
 *
 * 933 -- the carrier's read-back test -- goes through every step of this and
 * is marked TEST at every one, so an administrator can prove the notice
 * arrives without dialling 911 to find out.
 *
 * None of that says the call itself connected, and for a while the page read
 * as though it did: the notice is sent as the call is placed, so "notice
 * sent" was on the row of a call the switch then failed to connect. That is
 * a second question with its own answer on the row -- see
 * recordEmergencyCallFailure -- and nothing here answers it from the notice.
 */

/** How long after telling the operator about an account before telling them again. */
const COOLDOWN_MINUTES = Math.max(1, Number(process.env.E911_ALERT_COOLDOWN_MIN || 60));

/**
 * One line of plain text out of whatever arrived.
 *
 * The values on the event were typed by the account's own people -- a caller
 * name, an address -- and the dialplan filters them before they travel. This
 * is the same care at the point of use: nothing that reaches a subject line
 * or a table cell from here carries a line break or a control character,
 * whatever the switch sent.
 */
const clean = (value, max = 160) =>
  String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/**
 * When it happened, in the account's own timezone, to the second.
 *
 * To the second because this is read beside a dispatcher's log afterwards.
 * Spelled out as components for the reason receivedIn() gives: dateStyle and
 * timeZoneName cannot be combined.
 */
export function whenIn(at, timezone) {
  const instant = new Date(`${String(at).replace(' ', 'T')}Z`);
  if (Number.isNaN(instant.valueOf())) return String(at ?? '');
  try {
    return instant
      .toLocaleString('en-US', {
        timeZone: timezone || 'America/New_York',
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        second: '2-digit',
        timeZoneName: 'short',
      })
      // Some versions of the runtime put a narrow no-break space before
      // AM and PM. An ordinary one reads the same everywhere, including in
      // the plain-text half of an email.
      .replace(/\u202f/g, ' ');
  } catch {
    // A zone nobody has heard of is a setting somebody typed. UTC, said
    // plainly, beats a notice that was never composed.
    return instant.toUTCString();
  }
}

/**
 * The phone that placed the call.
 *
 * By its id in the portal, which the location table writes beside the
 * extension and the event carries as digits. Not by its endpoint name, which
 * is what this used to match on and never could: the filter every value on
 * the event goes through took hyphens out (see lib/dialplan-filter.js), every
 * SIP username has one, and `acme-1001` arrived as `acme1001`. Nothing
 * matched, so every notice went out without the person's name or the phone's.
 *
 * The name is still tried when there is no id, because a switch can be
 * running a dialplan written before the id was added -- the file is only
 * replaced when a new one passes every check, and a refused one leaves the
 * old copy in place, with the old filter in it. First as it arrived, then with
 * the hyphens that filter took out ignored, and that only when exactly one phone on the account fits:
 * a guess between two phones would put the wrong person's name on a 911
 * notice.
 *
 * Exported for the one other event that names a phone the same way: a 988 or
 * 711 call that did not connect (serviceCallFailure in services/asterisk.js)
 * carries only the endpoint name, through the same filter.
 */
export function deviceFor(tenantId, { deviceId, endpoint }) {
  const phone = (where, value) =>
    db
      .prepare(
        `SELECT d.id, d.label, d.status, d.sip_username, d.extension_id, e.number, e.display_name,
                u.name AS holder, lu.name AS line_holder
           FROM devices d
           LEFT JOIN extensions e ON e.id = d.extension_id
           LEFT JOIN users u      ON u.id = d.user_id
           LEFT JOIN users lu     ON lu.id = e.user_id
          WHERE d.tenant_id = ? AND ${where}
          LIMIT 2`,
      )
      .all(tenantId, value);

  const digits = String(deviceId ?? '').trim();
  if (/^\d{1,15}$/.test(digits)) {
    const [byId] = phone('d.id = ?', Number(digits));
    if (byId) return byId;
  }
  if (!endpoint) return null;
  const [byName] = phone('d.sip_username = ?', endpoint);
  if (byName) return byName;
  const alike = phone(`replace(d.sip_username, '-', '') = ?`, endpoint.replaceAll('-', ''));
  return alike.length === 1 ? alike[0] : null;
}

/**
 * A name or an address reduced to what is left of it after the trip from the
 * dialplan to the portal, so the two ends of that trip can be compared.
 *
 * Two things happen to the text on the way. Writing it into the dialplan
 * turns quotes, semicolons, parentheses and line breaks into spaces
 * (sanitize() in services/asterisk.js). Then the event's filter keeps
 * letters, digits, spaces and `. # / @ + _ -` and drops everything else --
 * commas, apostrophes and every accented letter among them, and in a dialplan
 * from before the filter was put right, every hyphen, which is why they are
 * left out of the comparison. Done to both the text on file and the text that arrived, what is left is the same
 * when the one is the other as the switch would have sent it.
 *
 * An underscore is read as a space on both sides, though the filter keeps
 * it: sanitize() breaks one program name at its underscore, and a company
 * with that name in it should not lose its hyphens over that.
 *
 * It errs one way only. Text that fails to match leaves the notice with what
 * the switch reported, which is what it always had.
 */
const asSent = (text) =>
  String(text ?? '')
    .replace(/[";()_\s]+/g, ' ')
    .replace(/[^A-Za-z0-9 .#/@+]/g, '')
    .replace(/ +/g, ' ')
    .trim();

/**
 * The name sent to 911 and the registered address, as the notice shows them.
 *
 * The event carries both, and neither as it was registered: the filter every
 * value on the event goes through takes out commas, apostrophes and accents,
 * and an older dialplan's takes out hyphens, so "37-11 30th Ave, Suite 2-B"
 * can arrive as "3711 30th Ave Suite 2B". That is the house number, in the one
 * message whose reader has to find the door. The call itself is not affected
 * -- the carrier is sent ids, not this text -- but the people on site were.
 *
 * So where the phone is known, the text comes from the portal's own record
 * of it, worked out by the function the dialplan's location table was written
 * from (emergencyIdentity).
 *
 * Only when it is the same text, though. The record can have moved on since
 * the switch was last given a dialplan: saving a new address clears the
 * carrier's registration at once, while the switch goes on sending the old
 * one until its next sync. Printing what is on file then would show an
 * address the call did not carry, or hide that it carried none. So each is
 * compared with what the event said, both reduced to what survives the trip
 * (asSent), and the record is used only when they match. When they do not,
 * the event's text stands, as it always did -- short of its punctuation, and
 * true.
 *
 * A call the switch sent with no address stays UNREGISTERED whatever is on
 * file now. An unknown phone, and a record that cannot be read, leave the
 * event's text as well: nothing here may cost the notice.
 */
function asRegistered(tenant, device, event) {
  const heard = {
    name: clean(event.name, 160),
    location: clean(event.location, 240) || UNREGISTERED,
  };
  if (!device) return heard;
  try {
    const onFile = emergencyIdentity(tenant, device);
    const same = (ours, theirs) => asSent(ours) === asSent(theirs);
    return {
      name: same(onFile.name, event.name) ? clean(onFile.name, 160) || heard.name : heard.name,
      location:
        heard.location !== UNREGISTERED && onFile.dispatchable && same(onFile.address, event.location)
          ? clean(onFile.address, 240) || heard.location
          : heard.location,
    };
  } catch (err) {
    console.error(`[e911] could not read the registered name and address for a 911 notice: ${String(err?.message ?? err)}`);
    return heard;
  }
}

/**
 * The number a dispatcher would ring back for a call from this phone, as far
 * as the portal can know it.
 *
 * The switch does not report it, so it is read from the portal's own record
 * at the moment the call is announced. A phone that dialled as registered is
 * rung back on the number the carrier was given with its endpoint -- that,
 * and not what the portal would choose today, is what the carrier's 933
 * recording reads out. Any other call is rung back on the number it
 * presented, which is the one the location table was written with
 * (emergencyCallback). `plain` asks for that second number whatever the phone
 * is: it is what a call offered again as an unregistered caller presents.
 *
 * Empty when it cannot be said -- the switch sent the call as registered and
 * the portal's record of that registration has since gone -- and when
 * anything goes wrong: this is a note on the record and must not cost it.
 * And it is the record as it stands now, so a switch still running an older
 * dialplan may have presented something else.
 */
function callbackOf(tenant, device, { registered = false, plain = false } = {}) {
  try {
    if (!device) return emergencyCallback(tenant, null).dialplan;
    const location = locationFor(device.id);
    if (registered && !plain) {
      return isDispatchable(location) ? callbackE164(location.registered_callback || location.callback_number) : '';
    }
    return emergencyCallback(tenant, device, { location }).dialplan;
  } catch (err) {
    console.error(`[e911] could not work out the callback number of an emergency call: ${String(err?.message ?? err)}`);
    return '';
  }
}

/** What the notice and the page say about one call, from its row. */
function describe(tenant, call) {
  return {
    test: call.kind === '933',
    account: tenant.name,
    who: call.caller_name,
    extension: call.extension,
    device: call.device_label,
    callerId: call.caller_id,
    location: call.location,
    registered: call.location !== UNREGISTERED,
    when: whenIn(call.at, tenant.timezone),
  };
}

/** The on-site notice for one call, in the account's brand. */
export function composeNotice(tenant, call) {
  const { brand } = brandForTenant(tenant.id);
  return emergencyNoticeEmail({ ...describe(tenant, call), brand });
}

/**
 * Sends the notice to wherever the account said, and says how that went.
 *
 * Returns what was attempted and the result in words; never throws. `status`
 * is one of:
 *
 *   sent        a mail server accepted the notice
 *   filed       the file mail driver wrote it to disk -- a demo, not a delivery
 *   ringing     the switch accepted the call to the alert extension; whether
 *               it is answered arrives later (recordAlertOutcome)
 *   no_target   the account has nowhere to send it
 *   failed      there was somewhere to send it and it could not be sent
 *
 * `early` on the result says the row was already marked as a ringing
 * extension alert before the switch was asked -- so by the time this returns,
 * the alert's own outcome may be on the row and must not be written over.
 */
async function deliver(tenant, call, ring) {
  const state = noticeState(tenant);
  const sentence = (text) => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

  if (state.kind === 'none') {
    return { target: '', path: 'none', status: 'no_target', error: sentence(state.problem) };
  }

  if (state.kind === 'email') {
    const out = { target: state.target, path: 'email' };
    const driver = mailer();
    if (!driver.configured) {
      return { ...out, status: 'failed', error: 'No mail transport is configured on the portal, so the notice could not be emailed.' };
    }
    try {
      await driver.send({ to: state.target, ...composeNotice(tenant, call) });
      return { ...out, status: driver.name === 'file' ? 'filed' : 'sent', error: '' };
    } catch (err) {
      return { ...out, status: 'failed', error: clean(err?.message ?? err, 300) || 'The mail transport refused the notice.' };
    }
  }

  const out = { target: state.target, path: 'extension' };
  if (state.problem) return { ...out, status: 'failed', error: sentence(state.problem) };
  if (!ring) {
    return { ...out, status: 'failed', error: 'The portal has no connection to a switch that could ring the alert extension.' };
  }
  // Written on the row before the switch is asked, not after it answers.
  // When no phone on the alert line can be reached the alert's own call ends
  // at once, and its "nothing rang" event arrives on the heels of the
  // switch's "queued" -- often in the same read of the socket, which the
  // manager interface handles in one go, before the line after the `await`
  // below has run. recordAlertOutcome looks for a row that is an extension
  // alert and is ringing; finding neither, it dropped the event, and the row
  // was then marked "ringing" for good with the operator never told.
  db.prepare(
    `UPDATE emergency_calls SET notify_target = ?, notify_path = 'extension', notify_status = 'ringing', notify_error = ''
      WHERE id = ?`,
  ).run(state.target, call.id);
  out.early = true;
  try {
    const res = await ring({ tenantId: tenant.id, kind: call.kind, from: call.extension, uniqueid: call.uniqueid });
    if (res?.success) return { ...out, status: 'ringing', error: '' };
    return { ...out, status: 'failed', error: clean(res?.message, 300) || 'The switch refused the call to the alert extension.' };
  } catch (err) {
    return { ...out, status: 'failed', error: clean(err?.message ?? err, 300) || 'The switch could not be asked to ring the alert extension.' };
  }
}

/**
 * Tells the people who run the platform that an account's on-site notice did
 * not happen.
 *
 * To the reseller and the platform alert address -- the same people the
 * outbound ceiling tells (alertRecipients), and for the same reason reversed:
 * the account's own people are the ones the notice failed to reach.
 *
 * At most one email per account per cooldown, counted separately for real
 * calls and for tests. An administrator dialling 933 six times while they
 * set this up produces one message, not six; and that message does not use
 * up the one a real 911 call an hour later is owed. Only an email that was
 * actually accepted starts the cooldown -- a failed attempt is recorded on
 * the row and the next call tries again.
 */
async function alertOperator(tenant, call, outcome) {
  return tellOperator(tenant, call, {
    stamp: 'operator_alerted_at',
    error: 'operator_alert_error',
    textStamp: 'operator_texted_at',
    textError: 'operator_text_error',
    cooldown: true,
    about: 'has no working on-site 911 notice',
    compose: () =>
      emergencyNoticeGapEmail({
        ...describe(tenant, call),
        tenantId: tenant.id,
        target: outcome.target,
        path: outcome.path,
        reason: `${outcome.error}${textsSoFar(call.id)}`,
        fix: noticeState(tenant).fix,
        cooldownMinutes: COOLDOWN_MINUTES,
      }),
  });
}

/**
 * Tells the people who run the platform that the call itself did not connect.
 *
 * The same road as the message above, to the same people, and counted on its
 * own: a row has one pair of columns for the notice and another for the call,
 * so a message about a notice that went nowhere does not use up the one a
 * failed call is owed, or the other way about.
 *
 * A 911 call that did not connect is emailed every time, with no cooldown at
 * all. Somebody is in an emergency and reached nobody; a second one twenty
 * minutes later is not a repeat of the first. A failed 933 test is held to
 * one message per account per cooldown, as tests are above: whoever is
 * dialling 933 over and over is watching the page, and the first message has
 * already said that 911 does not work there.
 *
 * `retried` is the call the carrier refused as registered and the switch
 * offered again as an unregistered caller (recordEmergencyCallRetry): the
 * same message under a subject that does not say the call failed, because
 * nobody knows that it did. Counted with the failures -- for a real call that
 * means every time, and if the last attempt fails as well the message saying
 * so follows this one.
 */
async function alertOperatorOfFailedCall(tenant, call, failure, { retried = false } = {}) {
  const what = call.kind === '933' ? '933 test' : '911 call';
  return tellOperator(tenant, call, {
    stamp: 'call_alerted_at',
    error: 'call_alert_error',
    textStamp: 'call_texted_at',
    textError: 'call_text_error',
    cooldown: call.kind === '933',
    about: retried
      ? `had a ${what} the carrier refused as registered`
      : `had a ${what} that did not connect`,
    compose: () =>
      emergencyCallFailedEmail({
        ...describe(tenant, call),
        tenantId: tenant.id,
        retried,
        reason: failure.reason,
        fix: failure.fix,
        cooldownMinutes: COOLDOWN_MINUTES,
      }),
  });
}

/** Whether a message of this kind, about this account and the same sort of call, went out less than a cooldown ago. */
function saidLately(stamp, tenant, call) {
  const recent = db
    .prepare(
      `SELECT max(${stamp}) AS last FROM emergency_calls
        WHERE tenant_id = ? AND kind = ? AND ${stamp} IS NOT NULL AND recorded_late_at IS NULL`,
    )
    .get(tenant.id, call.kind);
  if (!recent?.last) return false;
  return Boolean(
    db.prepare(`SELECT (datetime(?, ?) > datetime('now')) AS quiet`).get(recent.last, `+${COOLDOWN_MINUTES} minutes`)?.quiet,
  );
}

/**
 * One message to the people who run the platform about one row, by email and
 * by text, and the record of each on that row.
 *
 * `stamp` and `error` are the row's two columns for the email, `textStamp` and
 * `textError` the two for the text -- fixed names from the two callers above,
 * never anything that arrived on an event. With `cooldown`, nothing is sent
 * while an earlier message of the same kind by the same way, for the same
 * account and the same sort of call (real or test), is younger than the
 * cooldown. A late notice about an old call (late-emergency.js) does not
 * count: the one owed for a call happening now is not to be held back by it.
 *
 * About a real call the text leaves with the email and does not wait to hear
 * how it went: a mail server that hangs takes half a minute to say so. About
 * a 933 test it is sent only when the email could not be, because a test is
 * not worth waking anybody for twice.
 */
async function tellOperator(tenant, call, { textStamp, textError, ...email }) {
  const text = async (emailed) => {
    try {
      if (email.cooldown && saidLately(textStamp, tenant, call)) return false;
      const said = describe(tenant, call);
      const error = await textOperator(
        `${said.test ? 'TEST ONLY: ' : ''}${tenant.name} ${email.about}. ${said.test ? '933' : '911'} was dialled from ` +
          `${said.extension ? `ext ${said.extension}` : said.device || 'an unknown phone'}, ${said.when}. See Emergency (E911) in the portal, account ${tenant.id}.`,
        { urgent: !said.test },
      );
      if (!error) {
        db.prepare(`UPDATE emergency_calls SET ${textStamp} = datetime('now'), ${textError} = '' WHERE id = ?`).run(call.id);
        return true;
      }
      const mailed = await emailed;
      // A platform with no alert mobile, and an email that went, is a
      // platform working as it was set up. When the email did not go either,
      // the row says why nobody at all was told.
      if (mailed.error) {
        db.prepare(`UPDATE emergency_calls SET ${textError} = ? WHERE id = ?`).run(error.slice(0, 300), call.id);
        console.error(`[e911] and could not text the operator about it either: ${error}`);
      }
      return false;
    } catch (err) {
      console.error(`[e911] could not text the operator: ${String(err?.message ?? err)}`);
      return false;
    }
  };

  const emailed = emailOperator(tenant, call, email);
  if (call.kind !== '933') {
    const [result, texted] = await Promise.all([emailed, text(emailed)]);
    return { ...result, texted };
  }
  const result = await emailed;
  return { ...result, texted: result.error ? await text(result) : false };
}

/** The email half of tellOperator. */
async function emailOperator(tenant, call, { stamp, error: errorColumn, cooldown, about, compose }) {
  if (cooldown && saidLately(stamp, tenant, call)) return { alerted: false, reason: 'within the cooldown' };

  const fail = (error) => {
    db.prepare(`UPDATE emergency_calls SET ${errorColumn} = ? WHERE id = ?`).run(error.slice(0, 300), call.id);
    console.error(`[e911] could not tell the operator that ${tenant.name} ${about}: ${error}`);
    return { alerted: false, error };
  };

  const { to } = alertRecipients(tenant.id);
  if (!to.length) {
    return fail('The reseller has no support email and the platform has no alert address (ALERT_EMAIL), so the operator was not emailed.');
  }
  const driver = mailer();
  if (!driver.configured) return fail('No mail transport is configured, so the operator was not emailed.');
  try {
    await driver.send({ to: to.join(', '), ...compose() });
  } catch (err) {
    return fail(clean(err?.message ?? err, 300) || 'The mail transport refused the message.');
  }
  db.prepare(`UPDATE emergency_calls SET ${stamp} = datetime('now'), ${errorColumn} = '' WHERE id = ?`).run(call.id);
  return { alerted: true, to };
}

/**
 * 911 (or 933) was dialled: record it, send the notice, and say how it went.
 *
 * `event` is what the dialplan raised -- the account, 911 or 933, the
 * endpoint that dialled and that phone's id in the portal, its extension,
 * the caller name and location the emergency block computed, and the call's
 * unique id. The name and the location arrive without their punctuation, and
 * are shown from the portal's own record where that is the same text -- see
 * asRegistered. `ring` places the call
 * to an alert extension; the switch driver supplies it, and without one an
 * extension target is recorded as a failure rather than quietly skipped.
 *
 * Never throws. It is called from the manager interface's event loop, where
 * an exception takes down the handling of every other event -- and a notice
 * that failed must not cost the portal its registrations and call records
 * as well.
 */
export async function recordEmergencyCall(event, { ring = null } = {}) {
  let call = null;
  try {
    const tenantId = Number(event?.tenantId);
    if (!Number.isInteger(tenantId) || tenantId <= 0) return { recorded: false, reason: 'no account on the event' };
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
    if (!tenant) return { recorded: false, reason: 'no such account' };

    // Anything that is not the test number is the real thing. Reading a
    // garbled field as "only a test" is the one mistake not to make here.
    const kind = String(event.kind ?? '').trim() === '933' ? '933' : '911';
    const uniqueid = clean(event.uniqueid, 64).replace(/[^A-Za-z0-9._-]/g, '');
    // One call, one notice. The same event arriving twice -- two portal
    // nodes on one switch, a replay after a reconnect -- must not email the
    // front desk twice about one emergency.
    if (uniqueid) {
      const seen = db
        .prepare('SELECT id FROM emergency_calls WHERE tenant_id = ? AND uniqueid = ? AND kind = ?')
        .get(tenantId, uniqueid, kind);
      if (seen) return { recorded: false, reason: 'already recorded', id: seen.id };
    }

    const named = clean(event.endpoint, 80);
    const device = deviceFor(tenantId, { deviceId: event.deviceId, endpoint: named });
    // The phone's real name where the phone is known: the one an older dialplan
    // reports has lost its hyphens, and is no use for finding it in a log.
    const endpoint = clean(device?.sip_username, 80) || named;
    const extension = clean(device?.number || String(event.extension ?? '').replace(/\D/g, ''), 10);
    // The name and the address in full where the portal's record of the phone
    // is what the switch sent; the event's own text everywhere else.
    const sent = asRegistered(tenant, device, event);

    const info = db
      .prepare(
        `INSERT INTO emergency_calls
           (tenant_id, kind, uniqueid, endpoint, device_id, device_label, extension, caller_name, caller_id, location,
            callback_number, at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        tenantId,
        kind,
        uniqueid,
        endpoint,
        device?.id ?? null,
        clean(device?.label, 80),
        extension,
        clean(device?.holder || device?.display_name, 120),
        sent.name,
        sent.location,
        clean(callbackOf(tenant, device, { registered: sent.location !== UNREGISTERED }), 20),
        sqlTime(),
      );
    call = db.prepare('SELECT * FROM emergency_calls WHERE id = ?').get(info.lastInsertRowid);

    // The email or the extension first, and the texts on its heels: a mail
    // server that takes half a minute to refuse does not hold them up, and
    // nothing here waits for them until the notice itself has been dealt with.
    const first = deliver(tenant, call, ring);
    const texts = textOnSite(tenant, call, describe(tenant, call));
    const { early, ...attempt } = await first;
    let outcome = attempt;
    if (early) {
      // The row has said "ringing" since before the switch was asked, and
      // the alert's own call may have reported back in the meantime. So a
      // refusal is only written over "ringing", and anything else found on
      // the row is what happened: a result that arrived first stands, and
      // recordAlertOutcome has already told the operator if it was a failure.
      const wrote =
        attempt.status === 'failed' &&
        db
          .prepare(`UPDATE emergency_calls SET notify_status = 'failed', notify_error = ? WHERE id = ? AND notify_status = 'ringing'`)
          .run(attempt.error.slice(0, 300), call.id).changes > 0;
      const now = db.prepare('SELECT notify_status, notify_error FROM emergency_calls WHERE id = ?').get(call.id);
      if (!wrote && now && now.notify_status !== 'ringing') {
        outcome = { ...attempt, status: now.notify_status, error: now.notify_error, reported: true };
      }
    } else {
      db.prepare(
        'UPDATE emergency_calls SET notify_target = ?, notify_path = ?, notify_status = ?, notify_error = ? WHERE id = ?',
      ).run(outcome.target, outcome.path, outcome.status, outcome.error.slice(0, 300), call.id);
    }

    // In the portal's own log as well, every time: the one place somebody
    // looks when the page is not where they are.
    const said = `[e911] ${kind === '933' ? '933 test call' : '911 CALL'} on ${tenant.name} (account ${tenantId}) from ` +
      `${extension ? `extension ${extension}` : endpoint || 'an unknown phone'} -- on-site notice: ${outcome.status}` +
      `${outcome.target ? ` (${outcome.target})` : ''}${outcome.error ? ` -- ${outcome.error}` : ''}`;
    if (outcome.status === 'failed' || outcome.status === 'no_target') console.error(said);
    else console.warn(said);

    // Not when the alert's own call reported the failure: the operator is
    // being told from there, and a second message started now would be sent
    // before the first has been counted against the cooldown.
    const operator =
      (outcome.status === 'failed' || outcome.status === 'no_target') && !outcome.reported
        ? await alertOperator(tenant, call, outcome)
        : { alerted: false };
    return { recorded: true, id: call.id, kind, ...outcome, operator, texts: await texts };
  } catch (err) {
    // Losing the notice is bad; losing the connection to the switch is worse.
    const error = String(err?.message ?? err);
    console.error(`[e911] could not handle an emergency call event: ${error}`);
    if (call) {
      try {
        db.prepare(
          `UPDATE emergency_calls SET notify_status = 'failed', notify_error = ? WHERE id = ? AND notify_status = ''`,
        ).run(error.slice(0, 300), call.id);
      } catch {
        // The row says what it can.
      }
    }
    return { recorded: Boolean(call), error };
  }
}

/**
 * What became of the call to the alert extension.
 *
 * Raised by the alert's own dialplan (renderEmergencyAlert), whichever of the
 * portal and the switch's script placed it: ANSWER when somebody picked up,
 * otherwise how the ringing ended. So the row can say a person heard it,
 * which "the switch was asked to ring" cannot.
 *
 * Answered is final and wins from any state -- the portal's own attempt may
 * have been refused while the script's rang and was picked up. Anything else
 * is only written over "ringing", so a stray late result cannot turn an
 * answered alert into a failed one. A phone that rang out is recorded and
 * left at that; a line where nothing rang at all is a notice that did not
 * happen, and the operator is told.
 *
 * Never throws, for the reason recordEmergencyCall does not.
 */
export async function recordAlertOutcome(event) {
  try {
    const tenantId = Number(event?.tenantId);
    const uniqueid = clean(event?.uniqueid, 64).replace(/[^A-Za-z0-9._-]/g, '');
    if (!Number.isInteger(tenantId) || tenantId <= 0 || !uniqueid) return { recorded: false, reason: 'not a call this can place' };
    const kind = String(event.kind ?? '').trim() === '933' ? '933' : '911';
    const call = db
      .prepare(
        `SELECT * FROM emergency_calls
          WHERE tenant_id = ? AND uniqueid = ? AND kind = ? AND notify_path = 'extension'
          ORDER BY id DESC LIMIT 1`,
      )
      .get(tenantId, uniqueid, kind);
    if (!call) return { recorded: false, reason: 'no such call' };

    const result = clean(event.result, 24).toUpperCase().replace(/[^A-Z]/g, '');
    const set = (status, error) =>
      db.prepare('UPDATE emergency_calls SET notify_status = ?, notify_error = ? WHERE id = ?').run(status, error, call.id);

    if (result === 'ANSWER') {
      if (call.notify_status !== 'answered') set('answered', '');
      return { recorded: true, status: 'answered' };
    }
    if (call.notify_status !== 'ringing') return { recorded: false, reason: `already ${call.notify_status}` };

    if (['NOANSWER', 'BUSY', 'CANCEL'].includes(result)) {
      set('unanswered', `Extension ${call.notify_target} rang and nobody picked up.`);
      return { recorded: true, status: 'unanswered' };
    }
    const error = `Nothing rang on extension ${call.notify_target}: no phone on it could be reached${result ? ` (${result})` : ''}.`;
    set('failed', error);
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
    const operator = tenant
      ? await alertOperator(tenant, call, { target: call.notify_target, path: 'extension', status: 'failed', error })
      : { alerted: false };
    return { recorded: true, status: 'failed', operator };
  } catch (err) {
    console.error(`[e911] could not record how an alert call ended: ${String(err?.message ?? err)}`);
    return { recorded: false, error: String(err?.message ?? err) };
  }
}

/**
 * What one way a Dial() can end means for an emergency call, in the words the
 * page and the email use.
 *
 * Asterisk reports a status and a cause, and the status alone hides the one
 * distinction that matters: CHANUNAVAIL is given both to a road that does not
 * exist on the switch (cause 3 -- no INVITE was ever sent) and to a carrier
 * that answered and refused (1 for its 404, 21 for a 401 or 403). They are
 * different faults with different people to ring, so the cause decides.
 */
function howItFailed(status, cause, by) {
  const dedicated = by === EMERGENCY_ENDPOINT;
  switch (cause) {
    case '3':
      return dedicated
        ? `the switch has no emergency trunk it can use: ${EMERGENCY_ENDPOINT} is not installed on it, or the carrier is not answering it. The call never left the switch`
        : `the switch could not use the account's own carrier trunk${by ? ` (${by})` : ''}: it is not loaded on the switch, or the carrier is not answering it. The call never left the switch`;
    case '1':
      return "the carrier answered 404 -- this phone's number or address is not enabled for emergency calls there";
    case '21':
      return 'the carrier refused the call (401 or 403) -- it did not accept the SIP username and password the switch sent, or the connection is not allowed to place calls';
    case '127':
      return 'the carrier rejected the call as the switch sent it (a 4xx reply other than 404, 401 or 403) -- something in the request itself was not acceptable to it';
    case '18':
      return 'the carrier did not reply to the switch at all';
    case '34':
      return 'the carrier could not be reached (a network or DNS fault), or it answered that it is unavailable (503)';
    case '27':
      return "the carrier's gateway answered 502";
    case '38':
      return 'the carrier answered with a fault of its own (500)';
    case '17':
      return 'the carrier answered busy';
    default:
  }
  if (status === 'CONGESTION') return 'the carrier could not be reached, or had no circuit for the call';
  if (status === 'BUSY') return 'the carrier answered busy';
  if (status === 'NOANSWER') return 'the carrier took the call and nobody answered it';
  if (status === 'CHANUNAVAIL') return 'the carrier could not be reached, or refused the call';
  return 'the call failed';
}

// What a value from the manager interface is cut down to before it is put in
// a sentence: capital letters for a status, digits for a cause, the
// characters of an endpoint name.
const word = (value) => (typeof value === 'string' || typeof value === 'number' ? String(value) : '');
const statusOf = (value) => word(value).toUpperCase().replace(/[^A-Z]/g, '').slice(0, 20);
const causeOf = (value) => word(value).replace(/\D/g, '').slice(0, 3);
const nameOf = (value) => word(value).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
const said = (status, cause) => `(${status || 'no status'}${cause ? `, cause ${cause}` : ''})`;

/**
 * What the last resort presents, in the words the page and the email use --
 * see asUnregistered in services/asterisk.js. It is the phone's callback
 * number, chosen by the same rule as the rest of its 911 call
 * (emergencyCallback), which is not always the line's own number: it can be
 * the main menu's.
 */
const AS_UNREGISTERED = "presenting the phone's callback number and no registered address";

/** The statuses after which the emergency block tries its second road -- see afterEmergencyDial. */
const TRIED_AGAIN = new Set(['CHANUNAVAIL', 'CONGESTION']);

/**
 * Why an emergency call did not connect, from what the switch reported.
 *
 * `status` and `cause` are the last attempt's and `by` the endpoint it was
 * offered to. On an account with two roads, `first`, `firstStatus` and
 * `firstCause` are the emergency endpoint's, and the last attempt is the
 * account's own trunk when the first ended in a way that is tried again.
 * When the trunk was tried twice -- `plain` is '1' -- the last attempt is the
 * call as an unregistered caller, and `trunkStatus` and `trunkCause` are what
 * the trunk answered to the call as the phone is registered.
 *
 * Everything arrived over the manager interface, so each value is cut down
 * to what it can be -- capital letters for a status, digits for a cause, the
 * characters of an endpoint name -- before it is put in a sentence.
 *
 * Returns the sentence for the row (`reason`), what to do (`fix`), and the
 * cleaned status and cause.
 */
export function callFailure(event) {
  const status = statusOf(event?.status);
  const cause = causeOf(event?.cause);
  const by = nameOf(event?.by);
  const first = nameOf(event?.first);
  const firstStatus = statusOf(event?.firstStatus);
  const firstCause = causeOf(event?.firstCause);
  // Only the one value the switch writes for it counts: anything else on the
  // event, or nothing, is a call that was not offered a third time.
  const plain = word(event?.plain).trim() === '1';
  const trunkStatus = statusOf(event?.trunkStatus);
  const trunkCause = causeOf(event?.trunkCause);

  let reason;
  if (first && firstStatus && TRIED_AGAIN.has(firstStatus) && plain && trunkStatus) {
    reason =
      `Tried by two roads, and then again as an unregistered caller. First ${first}: ` +
      `${howItFailed(firstStatus, firstCause, first)} ${said(firstStatus, firstCause)}. ` +
      `Then the account's own carrier trunk${by ? ` (${by})` : ''}, as the phone is registered: ` +
      `${howItFailed(trunkStatus, trunkCause, by)} ${said(trunkStatus, trunkCause)}. ` +
      `Then the same trunk again, ${AS_UNREGISTERED}: ${howItFailed(status, cause, by)} ${said(status, cause)}.`;
  } else if (first && firstStatus && TRIED_AGAIN.has(firstStatus)) {
    reason =
      `Tried by two roads. First ${first}: ${howItFailed(firstStatus, firstCause, first)} ${said(firstStatus, firstCause)}. ` +
      `Then the account's own carrier trunk${by ? ` (${by})` : ''}: ${howItFailed(status, cause, by)} ${said(status, cause)}.`;
  } else if (first && firstStatus) {
    reason =
      `By ${first}: ${howItFailed(firstStatus, firstCause, first)} ${said(firstStatus, firstCause)}. ` +
      "The account's own trunk was not tried, because the carrier had been reached.";
  } else {
    const sentence = howItFailed(status, cause, by);
    reason =
      `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)} ${said(status, cause)}.` +
      (cause === '3' && (!by || by === EMERGENCY_ENDPOINT)
        ? ' This account has no carrier trunk of its own for the switch to try instead.'
        : '');
  }

  const fix =
    'On the server, run: sudo node scripts/asterisk-doctor.mjs -- its "Emergency calling" line says which road ' +
    "is missing and what to do. A 911 call leaves by the account's own carrier trunk, so the account needs one " +
    'under Trunks, registered. When the carrier is the one refusing, check with it that the phone\'s number and ' +
    'address are enabled for emergency calls. Then dial 933 (never 911) from the same phone: a pass is the ' +
    'carrier reading back the callback number and the right address AND saying emergency routing is active. ' +
    'See "Emergency calls: the road to the carrier" in docs/deploy-centos10.md.';
  return { reason: reason.slice(0, 900), fix, status, cause };
}

/**
 * What it means that the carrier refused a call as the phone is registered,
 * and that the switch then offered it again as an unregistered caller.
 *
 * `status` and `cause` are what the trunk answered to the call as registered,
 * and `by` is the trunk. Cut down to what they can be, as in callFailure.
 *
 * The sentence says what is known and stops there. The switch says this
 * before the last attempt and says nothing after one that connects, so the
 * row cannot say the call connected -- only that nothing reported that it
 * did not.
 */
export function callRetry(event) {
  const status = statusOf(event?.status);
  const cause = causeOf(event?.cause);
  const by = nameOf(event?.by);
  const reason =
    `The carrier refused this call as the phone is registered${by ? ` (by ${by})` : ''}: ` +
    `${howItFailed(status, cause, by)} ${said(status, cause)}. ` +
    `The switch offered it again by the same trunk, ${AS_UNREGISTERED}. Nothing has reported that attempt failing. ` +
    'A call that connects that way is answered by a national centre that is not given the address and has to ask ' +
    'the caller where they are, and the carrier charges for it as an unregistered call.';
  const fix =
    "Open the account's Emergency (E911) page, open this phone and use Save & register so the carrier issues its " +
    'registration again, then dial 933 (never 911) from the same phone: a pass is the carrier reading back the ' +
    'callback number and the right address AND saying emergency routing is active. If the carrier still refuses ' +
    'the phone as registered, capture the 933 call (sudo asterisk -rvvv, then: pjsip set logger on) and send the ' +
    'INVITE and its reply to the carrier\'s support. See "Emergency calls: the road to the carrier" in ' +
    'docs/deploy-centos10.md.';
  return { reason: reason.slice(0, 900), fix, status, cause };
}

/**
 * The row a report about a call belongs on: the one written when the call
 * was announced, found by the account, the call's id and whether it was a
 * test -- or a new one, when there is none.
 *
 * The row is normally written a moment earlier, when the call is announced.
 * But a portal that was restarting then and is back now has missed that event
 * and not this one, and a report about a 911 call is the last thing to drop
 * for want of a row to put it on. Such a row says that the portal sent no
 * notice, because it did not.
 *
 * Only ever looked for under the account the event names, so an id that
 * belongs to another account's call cannot find it.
 */
function rowOfCall(tenantId, kind, uniqueid, event) {
  const found = uniqueid
    ? db
        .prepare('SELECT * FROM emergency_calls WHERE tenant_id = ? AND uniqueid = ? AND kind = ? ORDER BY id DESC LIMIT 1')
        .get(tenantId, uniqueid, kind)
    : null;
  if (found) return found;

  const named = clean(event.endpoint, 80);
  const device = deviceFor(tenantId, { deviceId: event.deviceId, endpoint: named });
  const info = db
    .prepare(
      `INSERT INTO emergency_calls
         (tenant_id, kind, uniqueid, endpoint, device_id, device_label, extension, caller_name, location, at,
          notify_path, notify_status, notify_error)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      tenantId,
      kind,
      uniqueid,
      clean(device?.sip_username, 80) || named,
      device?.id ?? null,
      clean(device?.label, 80),
      clean(device?.number, 10),
      clean(device?.holder || device?.display_name, 120),
      '',
      sqlTime(),
      'none',
      'failed',
      'The portal was not told when this call was placed, so it sent no on-site notice for it.',
    );
  return db.prepare('SELECT * FROM emergency_calls WHERE id = ?').get(info.lastInsertRowid);
}

/**
 * The switch could not connect a 911 call, or a 933 test.
 *
 * Raised by the emergency block after its last attempt (emergencyCallFailed
 * in services/asterisk.js), and only when no attempt connected. What it does:
 *
 *   - writes the outcome on the call's row, found by the account, the call's
 *     id and whether it was a test -- the three things the event that
 *     announced the call was recorded under;
 *   - says so in the portal's log as an error;
 *   - emails the people who run the platform (alertOperatorOfFailedCall).
 *
 * A call with no row is given one, and the account is the one the event
 * names and no other -- see rowOfCall.
 *
 * A row that already says the call was refused as registered and offered
 * again (recordEmergencyCallRetry) is overwritten: this is the later and the
 * worse news about the same call.
 *
 * The same event twice -- two portals on one switch, a replay -- records and
 * emails once.
 *
 * Never throws, for the reason recordEmergencyCall does not.
 */
export async function recordEmergencyCallFailure(event) {
  try {
    const tenantId = Number(event?.tenantId);
    if (!Number.isInteger(tenantId) || tenantId <= 0) return { recorded: false, reason: 'no account on the event' };
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
    if (!tenant) return { recorded: false, reason: 'no such account' };

    // As above: anything that is not the test number is the real thing.
    const kind = String(event.kind ?? '').trim() === '933' ? '933' : '911';
    const uniqueid = clean(event.uniqueid, 64).replace(/[^A-Za-z0-9._-]/g, '');
    const failure = callFailure(event);

    const call = rowOfCall(tenantId, kind, uniqueid, event);
    if (call.call_outcome === 'failed') return { recorded: false, reason: 'already recorded', id: call.id };

    db.prepare(
      `UPDATE emergency_calls SET call_outcome = 'failed', call_status = ?, call_cause = ?, call_reason = ? WHERE id = ?`,
    ).run(failure.status, failure.cause, failure.reason, call.id);

    console.error(
      `[e911] ${kind === '933' ? 'THE 933 TEST CALL' : 'THE 911 CALL'} DID NOT CONNECT on ${tenant.name} (account ${tenantId}) from ` +
        `${call.extension ? `extension ${call.extension}` : call.endpoint || 'an unknown phone'} -- ${failure.reason}`,
    );

    const operator = await alertOperatorOfFailedCall(tenant, call, failure);
    return { recorded: true, id: call.id, kind, reason: failure.reason, operator };
  } catch (err) {
    console.error(`[e911] could not record that an emergency call did not connect: ${String(err?.message ?? err)}`);
    return { recorded: false, error: String(err?.message ?? err) };
  }
}

/**
 * The carrier refused a 911 call, or a 933 test, as the phone is registered,
 * and the switch is offering it again as an unregistered caller.
 *
 * Raised by the emergency block before its last attempt (asUnregistered in
 * services/asterisk.js). Before, because a call that connects ends the
 * dialplan where it stands and there is no line after it to report from. So
 * what is written on the row is what is known at that moment -- refused as
 * registered, offered again -- under an outcome of its own, 'retried', which
 * the page shows as a fault and never as a connected call.
 *
 * If the last attempt fails too, the failure follows within the second and
 * replaces this (recordEmergencyCallFailure). If it arrived first -- two
 * portals, events out of order -- the failure stands and this is dropped.
 *
 * The people who run the platform are emailed, on the terms a failed call is
 * (alertOperatorOfFailedCall): a phone that is registered and is refused as
 * registered is a fault in what the carrier holds or in what the switch
 * sends, the caller reached a centre that does not know where they are, and
 * the carrier bills the call as unregistered.
 *
 * The row is found, or made, exactly as a failure's is, under the account
 * the event names and no other. Never throws.
 */
export async function recordEmergencyCallRetry(event) {
  try {
    const tenantId = Number(event?.tenantId);
    if (!Number.isInteger(tenantId) || tenantId <= 0) return { recorded: false, reason: 'no account on the event' };
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
    if (!tenant) return { recorded: false, reason: 'no such account' };

    const kind = String(event.kind ?? '').trim() === '933' ? '933' : '911';
    const uniqueid = clean(event.uniqueid, 64).replace(/[^A-Za-z0-9._-]/g, '');
    const retry = callRetry(event);

    const call = rowOfCall(tenantId, kind, uniqueid, event);
    if (call.call_outcome === 'failed' || call.call_outcome === 'retried') {
      return { recorded: false, reason: 'already recorded', id: call.id };
    }

    db.prepare(
      `UPDATE emergency_calls SET call_outcome = 'retried', call_status = ?, call_cause = ?, call_reason = ? WHERE id = ?`,
    ).run(retry.status, retry.cause, retry.reason, call.id);
    // The attempt being made now presents the phone's plain number and not
    // the carrier's id for its address, so that is the number a dispatcher
    // who answers it would ring back. Written only when there is one to
    // write: the row keeps what it had otherwise. On its own, so that a
    // fault in a note cannot be what keeps the operator from being told.
    try {
      const plain = call.device_id
        ? callbackOf(tenant, deviceFor(tenantId, { deviceId: call.device_id }), { plain: true })
        : '';
      if (plain) db.prepare('UPDATE emergency_calls SET callback_number = ? WHERE id = ?').run(clean(plain, 20), call.id);
    } catch (err) {
      console.error(`[e911] could not note the callback number of a call offered again: ${String(err?.message ?? err)}`);
    }

    console.error(
      `[e911] ${kind === '933' ? 'THE 933 TEST CALL' : 'THE 911 CALL'} WAS REFUSED AS REGISTERED on ${tenant.name} (account ${tenantId}) from ` +
        `${call.extension ? `extension ${call.extension}` : call.endpoint || 'an unknown phone'} -- ${retry.reason}`,
    );

    const operator = await alertOperatorOfFailedCall(tenant, call, retry, { retried: true });
    return { recorded: true, id: call.id, kind, reason: retry.reason, operator };
  } catch (err) {
    console.error(`[e911] could not record that an emergency call was refused as registered: ${String(err?.message ?? err)}`);
    return { recorded: false, error: String(err?.message ?? err) };
  }
}

/**
 * The most recent emergency calls on an account, newest first, for the
 * Emergency page: the evidence that the notice works, or the record that it
 * did not -- and, beside it, whether the switch reported that the call itself
 * failed to connect. `call_outcome` is 'failed' for that, 'retried' for a
 * call the carrier refused as registered and the switch offered again as an
 * unregistered caller with no failure reported since, and empty for
 * everything else, which is "not known" and not "connected": the switch
 * reports a call that failed, and nothing reports one that succeeded.
 */
export function recentEmergencyCalls(tenantId, { limit = 20 } = {}) {
  const tenant = db.prepare('SELECT timezone FROM tenants WHERE id = ?').get(Number(tenantId));
  const rows = db
    .prepare(
      `SELECT id, kind, at, extension, device_label, caller_name, caller_id, location, callback_number,
              notify_target, notify_path, notify_status, notify_error,
              operator_alerted_at, operator_alert_error,
              call_outcome, call_status, call_cause, call_reason, call_alerted_at, call_alert_error,
              recorded_late_at, operator_texted_at, operator_text_error, call_texted_at, call_text_error
         FROM emergency_calls
        WHERE tenant_id = ?
        ORDER BY at DESC, id DESC LIMIT ?`,
    )
    .all(Number(tenantId), Math.min(100, Math.max(1, Math.floor(Number(limit)) || 20)));
  const texts = textsOf(rows.map((r) => r.id));
  return rows.map((r) => ({
    ...r,
    test: r.kind === '933',
    // Worded here as well as given raw: the page shows the viewer's own
    // clock, and the account's is the one the emailed notice carried.
    at_local: whenIn(r.at, tenant?.timezone),
    texts: texts.get(r.id),
  }));
}
