import { db } from '../db/index.js';
import { mailer, sqlTime } from './mailer.js';
import { brandForTenant } from './branding.js';
import { alertRecipients } from './ceiling-alerts.js';
import { emergencyNoticeEmail, emergencyNoticeGapEmail } from './email-templates.js';
import { noticeState } from '../lib/emergency-notify.js';
import { emergencyIdentity, UNREGISTERED } from './e911.js';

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
 *     portal's own mail transport, or by ringing the alert extension;
 *   - what happened to it is written on the row, in words;
 *   - and when there was nowhere to send it, or sending failed, the people
 *     who run the platform are emailed, because the account's own people
 *     are by definition the ones who were not reached.
 *
 * The script is still run by the switch, as the way out that does not depend
 * on this process being up. Two paths can mean two emails about one call,
 * which is the right trade for an emergency, and each says which path sent it
 * so the reader is not left counting calls.
 *
 * 933 -- the carrier's read-back test -- goes through every step of this and
 * is marked TEST at every one, so an administrator can prove the notice
 * arrives without dialling 911 to find out.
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
 * the event goes through takes hyphens out (see onSiteNotice in
 * services/asterisk.js), every SIP username has one, and `acme-1001` arrives
 * as `acme1001`. Nothing matched, so every notice went out without the
 * person's name or the phone's.
 *
 * The name is still tried when there is no id, because a switch can be
 * running a dialplan written before the id was added -- the file is only
 * replaced when a new one passes every check, and a refused one leaves the
 * old copy in place. First as it arrived, then with the hyphens the filter
 * took out ignored, and that only when exactly one phone on the account fits:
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
        `SELECT d.id, d.label, d.sip_username, e.number, e.display_name, u.name AS holder
           FROM devices d
           LEFT JOIN extensions e ON e.id = d.extension_id
           LEFT JOIN users u      ON u.id = d.user_id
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
 * letters, digits, spaces and `. # / @ + _` and drops everything else --
 * hyphens, commas, apostrophes and every accented letter among them. Done to
 * both the text on file and the text that arrived, what is left is the same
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
 * value on the event goes through takes out hyphens, commas and apostrophes
 * (see onSiteNotice in services/asterisk.js), so "37-11 30th Ave, Suite 2-B"
 * arrives as "3711 30th Ave Suite 2B". That is the house number, in the one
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
  const recent = db
    .prepare(
      `SELECT max(operator_alerted_at) AS last FROM emergency_calls
        WHERE tenant_id = ? AND kind = ? AND operator_alerted_at IS NOT NULL`,
    )
    .get(tenant.id, call.kind);
  if (recent?.last) {
    const quiet = db
      .prepare(`SELECT (datetime(?, ?) > datetime('now')) AS quiet`)
      .get(recent.last, `+${COOLDOWN_MINUTES} minutes`);
    if (quiet?.quiet) return { alerted: false, reason: 'within the cooldown' };
  }

  const fail = (error) => {
    db.prepare('UPDATE emergency_calls SET operator_alert_error = ? WHERE id = ?').run(error.slice(0, 300), call.id);
    console.error(`[e911] could not tell the operator that ${tenant.name} has no working on-site 911 notice: ${error}`);
    return { alerted: false, error };
  };

  const { to } = alertRecipients(tenant.id);
  if (!to.length) {
    return fail('The reseller has no support email and the platform has no alert address (ALERT_EMAIL), so the operator was not emailed.');
  }
  const driver = mailer();
  if (!driver.configured) return fail('No mail transport is configured, so the operator was not emailed.');
  try {
    await driver.send({
      to: to.join(', '),
      ...emergencyNoticeGapEmail({
        ...describe(tenant, call),
        tenantId: tenant.id,
        target: outcome.target,
        path: outcome.path,
        reason: outcome.error,
        fix: noticeState(tenant).fix,
        cooldownMinutes: COOLDOWN_MINUTES,
      }),
    });
  } catch (err) {
    return fail(clean(err?.message ?? err, 300) || 'The mail transport refused the message.');
  }
  db.prepare(`UPDATE emergency_calls SET operator_alerted_at = datetime('now'), operator_alert_error = '' WHERE id = ?`).run(call.id);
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
    // The phone's real name where the phone is known: the one the switch
    // reported has lost its hyphens, and is no use for finding it in a log.
    const endpoint = clean(device?.sip_username, 80) || named;
    const extension = clean(device?.number || String(event.extension ?? '').replace(/\D/g, ''), 10);
    // The name and the address in full where the portal's record of the phone
    // is what the switch sent; the event's own text everywhere else.
    const sent = asRegistered(tenant, device, event);

    const info = db
      .prepare(
        `INSERT INTO emergency_calls
           (tenant_id, kind, uniqueid, endpoint, device_id, device_label, extension, caller_name, caller_id, location, at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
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
        sqlTime(),
      );
    call = db.prepare('SELECT * FROM emergency_calls WHERE id = ?').get(info.lastInsertRowid);

    const { early, ...attempt } = await deliver(tenant, call, ring);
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
    return { recorded: true, id: call.id, kind, ...outcome, operator };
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
 * The most recent emergency calls on an account, newest first, for the
 * Emergency page: the evidence that the notice works, or the record that it
 * did not.
 */
export function recentEmergencyCalls(tenantId, { limit = 20 } = {}) {
  const tenant = db.prepare('SELECT timezone FROM tenants WHERE id = ?').get(Number(tenantId));
  return db
    .prepare(
      `SELECT id, kind, at, extension, device_label, caller_name, caller_id, location,
              notify_target, notify_path, notify_status, notify_error,
              operator_alerted_at, operator_alert_error
         FROM emergency_calls
        WHERE tenant_id = ?
        ORDER BY id DESC LIMIT ?`,
    )
    .all(Number(tenantId), Math.min(100, Math.max(1, Math.floor(Number(limit)) || 20)))
    .map((r) => ({
      ...r,
      test: r.kind === '933',
      // Worded here as well as given raw: the page shows the viewer's own
      // clock, and the account's is the one the emailed notice carried.
      at_local: whenIn(r.at, tenant?.timezone),
    }));
}
