import { db } from '../db/index.js';
import { mailer } from './mailer.js';
import { brandForTenant } from './branding.js';
import { alertRecipients } from './ceiling-alerts.js';
import { lateEmergencyEmail } from './email-templates.js';
import { deviceFor, whenIn } from './emergency-notice.js';
import { emergencyIdentity } from './e911.js';
import { noticeState } from '../lib/emergency-notify.js';
import { switchTimeToUtc } from '../lib/switch-time.js';

/**
 * A 911 call the portal was never told about, found afterwards.
 *
 * The notice for a 911 call starts with one event, sent once to whoever is
 * connected to the switch (see emergency-notice.js). A call placed while the
 * portal was restarting, updating or cut off raised it to nobody: the call
 * went out, and the portal never listed it and never told anyone. The switch
 * keeps a record of every call, though, and the portal reads those back when
 * it reconnects. This picks the 911 and 933 calls out of them, lists any that
 * has no row yet with the time it was really placed, and sends one late
 * notice about the real ones.
 *
 * Late has to be unmistakable, because the notice for a call happening now
 * asks somebody to run to the door. So the alert extension is not rung, the
 * subject starts with LATE NOTICE, and the row and the page say so too.
 */

/** Records of 911 and 933 calls with no row, waiting for the rest of their call. */
const waiting = new Map();

const plain = (value, max) =>
  String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** A call's id with what a dialplan from before the filter was put right took out of it. */
const bare = (id) => String(id).replace(/[-_]/g, '');

/**
 * Whether a call is listed already. By its id, ignoring hyphens: an older
 * dialplan lost them on the way here, and a switch with a name puts one in
 * every id. A row with no id at all is matched on when it was placed.
 */
const LISTED = `SELECT 1 FROM emergency_calls
   WHERE tenant_id = ? AND kind = ?
     AND (replace(replace(uniqueid, '-', ''), '_', '') = ?
          OR (uniqueid = '' AND abs(strftime('%s', at) - strftime('%s', ?)) <= 30))`;

/**
 * Looks at one call record, live or read back. Answers whether it belongs to
 * an emergency call nobody has listed; recordLateEmergencies does the rest.
 *
 * Only a call that dialled 911 or 933 inside an account's own calling rules:
 * that is the entry that places emergency calls. A caller who presses 911 in
 * a menu, or a test phone that is refused, is somewhere else.
 */
export function noteEmergencyRecord(e) {
  const kind = String(e?.Destination ?? '');
  if (kind !== '911' && kind !== '933') return false;
  const tenantId = Number(/^tenant-(\d+)$/.exec(e.DestinationContext || e.Context || '')?.[1]);
  const uniqueid = String(e.UniqueID || e.Uniqueid || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64);
  if (!tenantId || !uniqueid) return false;
  const at = switchTimeToUtc(e.StartTime);
  if (db.prepare(LISTED).get(tenantId, kind, bare(uniqueid), at)) return false;
  const key = `${tenantId}|${kind}|${uniqueid}`;
  const call = waiting.get(key) ?? { tenantId, kind, uniqueid, at, records: [] };
  if (at < call.at) call.at = at;
  call.records.push(e);
  waiting.set(key, call);
  return true;
}

/** What the switch's record says became of the call. Its several roads are several records. */
function howItWent(records) {
  const answered = records.filter((e) => e.Disposition === 'ANSWERED' && e.DestinationChannel);
  if (!answered.length) return "The switch's record of this call does not show anybody answering it.";
  const seconds = Math.max(...answered.map((e) => Number(e.BillableSeconds) || 0));
  const lasted = seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`;
  return `The switch's record of this call says it was answered${seconds ? ` and lasted ${lasted}` : ''}.`;
}

/** Lists one call. Answers its row, or nothing when it is listed already. */
function list({ tenantId, kind, uniqueid, at, records }) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant) return null;
  const endpoint = plain(/^PJSIP\/(.+)-[0-9a-f]{8}$/i.exec(String(records[0].Channel ?? ''))?.[1], 80);
  const device = endpoint ? deviceFor(tenantId, { endpoint }) : null;
  // The name the call carried is in its record. The address is not, so what
  // is on file now stands in for it, and everything that shows it says so.
  const name = kind === '911' ? plain(/^"(.*)"/.exec(String(records[0].CallerID ?? ''))?.[1], 160) : '';
  const onFile = device ? emergencyIdentity(tenant, device) : null;
  const info = db
    .prepare(
      `INSERT INTO emergency_calls
         (tenant_id, kind, uniqueid, endpoint, device_id, device_label, extension, caller_name, caller_id, location,
          at, notify_path, notify_status, notify_error, call_reason, recorded_late_at)
       SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now') WHERE NOT EXISTS (${LISTED})`,
    )
    .run(
      tenantId, kind, uniqueid, endpoint, device?.id ?? null, plain(device?.label, 80), plain(device?.number, 10),
      plain(device?.holder || device?.display_name, 120), name,
      onFile?.dispatchable ? plain(onFile.address, 240) : '',
      at, 'none', 'failed',
      'The portal was not listening to the phone switch when this call was placed, so it sent no notice at the time.',
      howItWent(records),
      tenantId, kind, bare(uniqueid), at,
    );
  if (!info.changes) return null;
  console.error(
    `[e911] ${kind === '933' ? '933 test call' : '911 CALL'} on ${tenant.name} (account ${tenantId}) from ` +
      `${device?.number ? `extension ${device.number}` : endpoint || 'an unknown phone'} at ${at} UTC was found late, ` +
      "in the switch's own records",
  );
  return { id: Number(info.lastInsertRowid), tenantId, kind };
}

/** One attempt to send one message. Answers the problem, or an empty string. */
async function send(to, compose) {
  const driver = mailer();
  if (!driver.configured) return 'No mail transport is configured on the portal.';
  try {
    await driver.send({ to, ...compose() });
    return '';
  } catch (err) {
    return plain(err?.message ?? err, 300) || 'The mail transport refused the message.';
  }
}

/**
 * Sends the late notice for the 911 calls that have not had one.
 *
 * One message for each account however many calls there were, so a week
 * without the portal is not a week of alarms in one minute. To the account's
 * alert address when it is an email, and always to the people who run the
 * platform, because it was their portal that was not there. A 933 test is
 * listed and nobody is told: it was a test.
 *
 * What could not be sent is tried again the next time the portal connects to
 * the switch, for a day; the row says why it was not. `late_notified_at` is
 * taken before sending, so two portals on one database send one between them.
 */
async function tell() {
  const due = db
    .prepare(
      `SELECT * FROM emergency_calls
        WHERE kind = '911' AND recorded_late_at > datetime('now', '-1 day') AND late_notified_at IS NULL
        ORDER BY at, id`,
    )
    .all()
    .filter(
      (c) =>
        db
          .prepare("UPDATE emergency_calls SET late_notified_at = datetime('now') WHERE id = ? AND late_notified_at IS NULL")
          .run(c.id).changes,
    );
  for (const [tenantId, calls] of Map.groupBy(due, (c) => c.tenant_id)) {
    const change = (sql, rows, ...values) => {
      for (const c of rows) db.prepare(`UPDATE emergency_calls SET ${sql} WHERE id = ?`).run(...values, c.id);
    };
    try {
      const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
      if (!tenant) continue;
      const said = (rows) => ({
        account: tenant.name,
        calls: rows.map((c) => ({
          when: whenIn(c.at, tenant.timezone),
          who: c.caller_name,
          extension: c.extension,
          device: c.device_label || c.endpoint,
          location: c.location,
          outcome: c.call_reason,
        })),
      });
      let problem = '';

      const target = noticeState(tenant);
      const untold = calls.filter((c) => c.notify_status === 'failed');
      if (target.kind === 'email' && untold.length) {
        problem = await send(target.target, () => lateEmergencyEmail({ ...said(untold), brand: brandForTenant(tenant.id).brand }));
        change(
          "notify_path = 'email', notify_target = ?, notify_status = ?, notify_error = ?", untold,
          target.target, problem ? 'failed' : mailer().name === 'file' ? 'filed' : 'late',
          problem ? `The late notice could not be emailed: ${problem}`.slice(0, 300) : '',
        );
      }

      const unreported = calls.filter((c) => !c.operator_alerted_at);
      const { to } = alertRecipients(tenant.id);
      if (unreported.length) {
        const failed = to.length
          ? await send(to.join(', '), () => lateEmergencyEmail({ ...said(unreported), tenantId: tenant.id, operator: true }))
          : 'The reseller has no support email and the platform has no alert address (ALERT_EMAIL), so the operator was not emailed.';
        if (failed) change('operator_alert_error = ?', unreported, failed.slice(0, 300));
        else change("operator_alerted_at = datetime('now'), operator_alert_error = ''", unreported);
        problem ||= failed;
      }
      if (problem) {
        console.error(`[e911] a late 911 notice for ${tenant.name} could not be sent: ${problem}`);
        change('late_notified_at = NULL', calls);
      }
    } catch (err) {
      change('late_notified_at = NULL', calls);
      throw err;
    }
  }
}

// One at a time: two at once would each send a notice for the same call.
let running = Promise.resolve();

/** Lists every call waiting, and sends what is owed. Never throws. */
export function recordLateEmergencies() {
  running = running.then(async () => {
    const calls = [...waiting.values()];
    waiting.clear();
    const listed = [];
    for (const call of calls) {
      try {
        const row = list(call);
        if (row) listed.push(row);
      } catch (err) {
        console.error(`[e911] could not list a 911 call found late: ${String(err?.message ?? err)}`);
      }
    }
    try {
      await tell();
    } catch (err) {
      console.error(`[e911] could not send a late 911 notice: ${String(err?.message ?? err)}`);
    }
    return listed;
  });
  return running;
}
