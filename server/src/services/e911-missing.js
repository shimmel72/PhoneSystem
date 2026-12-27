import { db } from '../db/index.js';
import { mailer } from './mailer.js';
import { alertRecipients } from './ceiling-alerts.js';
import { brandForTenant } from './branding.js';
import { e911MissingEmail } from './email-templates.js';
import { coverage, isDispatchable, locationFor } from './e911.js';
import { noticeState } from '../lib/emergency-notify.js';
import { isTestPhone } from '../lib/ring-set.js';
import { canCall911 } from '../lib/emergency-only.js';

/**
 * Telling people that a phone has no 911 address, and that nobody on site
 * would be told of a 911 call.
 *
 * A new phone goes straight into service, and a 911 call from it connects --
 * with no address. Only the Emergency page said so, to whoever thought to open
 * it. So it is said where the phone is made, on every page that lists it, and
 * by email to the people who can put it right: the account's administrators
 * and the reseller that sells to it.
 *
 * It informs and never refuses. A phone held back until somebody types an
 * address is somebody with no phone, which is worse than a 911 call that has
 * to be asked where it is.
 *
 * The emails:
 *
 *   - a phone found with no address is told about once it has gone a quarter
 *     of an hour without one, so an address set straight after the phone was
 *     added sends nothing, and an import of two hundred phones is one email;
 *   - an account hears of new ones at most every four hours, and of what is
 *     still missing once a week;
 *   - when every phone has its address and the alert has somewhere to go, it
 *     stops by itself, and what was told is forgotten, so the same phone
 *     losing its address next year is told about again.
 *
 * The first look after an update finds every phone that never had one, and
 * by the same rules that is one email for each account.
 */

const SETTLE_MINUTES = 15;
const NEW_EVERY_HOURS = 4;
const WEEK_DAYS = 7;
/** After an email that could not be sent, how long before it is tried again. */
const RETRY_MINUTES = 60;

/** The phones in service whose 911 call would carry no address, on every account that has service. */
function missingNow() {
  return db
    .prepare(
      `SELECT d.id AS device_id, d.tenant_id, l.street, l.city, l.state, l.postal_code, l.status,
              l.provider_endpoint_id, l.sip_from_id, l.device_id AS located
         FROM devices d JOIN tenants t ON t.id = d.tenant_id
         LEFT JOIN e911_locations l ON l.device_id = d.id
        WHERE d.status IN ('active', 'emergency_only') AND d.kind != 'test_phone' AND t.status != 'cancelled'`,
    )
    .all()
    .filter((r) => !isDispatchable(r.located ? r : null));
}

/** What a phone just made has to say about 911, for the answer that made it. Null when there is nothing. */
export function newPhoneWarning(deviceId) {
  const device = db.prepare('SELECT id, tenant_id, label, kind, status FROM devices WHERE id = ?').get(Number(deviceId));
  if (!device || isTestPhone(device)) return null;
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(device.tenant_id);
  const registered = isDispatchable(locationFor(device.id));
  const notice = noticeState(tenant);
  if (registered && !notice.problem) return null;
  return {
    registered,
    warning: registered ? '' : `${device.label} has no registered 911 address. A 911 call from it would connect, and carry no address.`,
    notice_warning: notice.problem ? `Nobody on site would be told of a 911 call: ${notice.problem}.` : '',
    link: '/emergency',
  };
}

/** Brings the list of phones without an address up to date with what is true now. */
function lookAgain() {
  const missing = missingNow();
  db.transaction(() => {
    const still = new Set(missing.map((m) => m.device_id));
    for (const { device_id } of db.prepare('SELECT device_id FROM e911_missing').all()) {
      if (!still.has(device_id)) db.prepare('DELETE FROM e911_missing WHERE device_id = ?').run(device_id);
    }
    const add = db.prepare('INSERT INTO e911_missing (device_id, tenant_id) VALUES (?, ?) ON CONFLICT(device_id) DO UPDATE SET tenant_id = excluded.tenant_id');
    for (const m of missing) add.run(m.device_id, m.tenant_id);
  })();
}

/** The accounts with something to be told now, and why. */
function due() {
  const accounts = db
    .prepare(
      `SELECT t.*, m.sent_at IS NOT NULL AS told_before,
              coalesce(m.sent_at <= datetime('now', '-${WEEK_DAYS} days'), 0) AS week_over,
              coalesce(m.sent_at <= datetime('now', '-${NEW_EVERY_HOURS} hours'), 1) AS may_say_new,
              coalesce(m.tried_at <= datetime('now', '-${RETRY_MINUTES} minutes'), 1) AS may_try,
              m.notice_since, m.notice_told_at,
              coalesce(m.notice_since <= datetime('now', '-${SETTLE_MINUTES} minutes'), 0) AS notice_settled,
              (SELECT count(*) FROM e911_missing x WHERE x.tenant_id = t.id) AS missing,
              (SELECT count(*) FROM e911_missing x WHERE x.tenant_id = t.id AND x.told_at IS NULL
                  AND x.since <= datetime('now', '-${SETTLE_MINUTES} minutes')) AS fresh
         FROM tenants t LEFT JOIN e911_missing_mail m ON m.tenant_id = t.id
        WHERE t.status != 'cancelled'
          AND EXISTS (SELECT 1 FROM devices d WHERE d.tenant_id = t.id AND d.status IN ('active', 'emergency_only') AND d.kind != 'test_phone')`,
    )
    .all();
  const out = [];
  for (const t of accounts) {
    const problem = noticeState(t).problem;
    // The alert has its own clock, kept here because a setting has no row of
    // its own to keep one on.
    if (problem && !t.notice_since) {
      db.prepare(
        `INSERT INTO e911_missing_mail (tenant_id, notice_since) VALUES (?, datetime('now'))
         ON CONFLICT(tenant_id) DO UPDATE SET notice_since = excluded.notice_since`,
      ).run(t.id);
    } else if (!problem && t.notice_since) {
      db.prepare("UPDATE e911_missing_mail SET notice_since = NULL, notice_told_at = NULL WHERE tenant_id = ?").run(t.id);
    }
    if (!t.missing && !problem) {
      // All put right: the next gap is a new one.
      if (t.told_before) db.prepare('DELETE FROM e911_missing_mail WHERE tenant_id = ?').run(t.id);
      continue;
    }
    if (!t.may_try) continue;
    const news = t.fresh > 0 || (problem && t.notice_settled && !t.notice_told_at);
    const weekly = Boolean(t.told_before && t.week_over);
    if ((news && t.may_say_new) || weekly) out.push({ tenant: t, problem, fresh: t.fresh, weekly: weekly && !news });
  }
  return out;
}

const addresses = (list) => {
  const seen = new Map();
  for (const a of list.map((x) => String(x ?? '').trim()).filter(Boolean)) if (!seen.has(a.toLowerCase())) seen.set(a.toLowerCase(), a);
  return [...seen.values()];
};

/**
 * Who hears: the account's administrators, each in a message of their own, and
 * whoever sells to the account -- the reseller's support address, or the
 * platform's when it has none.
 */
function readers(tenantId) {
  const admins = addresses(
    db.prepare("SELECT email FROM users WHERE tenant_id = ? AND role = 'customer_admin' AND status = 'active' ORDER BY id").all(tenantId).map((u) => u.email),
  );
  const known = new Set(admins.map((a) => a.toLowerCase()));
  const provider = addresses(alertRecipients(tenantId).to).slice(0, 1).filter((a) => !known.has(a.toLowerCase()));
  return { admins, provider };
}

async function tell({ tenant, problem, fresh, weekly }, driver) {
  const report = coverage(tenant.id);
  const phones = report.gaps
    .filter((g) => canCall911(g.device_status))
    .map((g) => ({ label: g.label, who: g.user_name ?? '', extension: g.number ?? '', reason: g.reason }));
  const { admins, provider } = readers(tenant.id);
  const { brand } = brandForTenant(tenant.id);
  const words = { account: tenant.name, tenantId: tenant.id, phones, total: report.devices.filter((d) => canCall911(d.device_status)).length, fresh, weekly, problem };
  const before = db.prepare('SELECT error FROM e911_missing_mail WHERE tenant_id = ?').get(tenant.id)?.error ?? '';
  const failed = [];
  let sent = 0;
  for (const [list, audience] of [[admins, 'account'], [provider, 'provider']]) {
    for (const to of list) {
      try {
        await driver.send(e911MissingEmail({ to, audience, ...words, ...(audience === 'account' ? { brand } : {}) }));
        sent++;
      } catch (err) {
        failed.push(String(err?.message ?? err).slice(0, 200));
      }
    }
  }
  const error = !admins.length && !provider.length ? 'Nobody to email: no administrator, and no support address for the reseller' : (failed[0] ?? '');
  db.transaction(() => {
    db.prepare(
      `INSERT INTO e911_missing_mail (tenant_id, tried_at, error) VALUES (?, datetime('now'), ?)
       ON CONFLICT(tenant_id) DO UPDATE SET tried_at = excluded.tried_at, error = excluded.error`,
    ).run(tenant.id, error);
    if (!sent) return;
    db.prepare(
      `UPDATE e911_missing_mail SET sent_at = datetime('now'), notice_told_at = CASE WHEN ? THEN datetime('now') ELSE notice_told_at END
        WHERE tenant_id = ?`,
    ).run(problem ? 1 : 0, tenant.id);
    // Every phone in the message, those younger than a quarter of an hour too.
    db.prepare("UPDATE e911_missing SET told_at = datetime('now') WHERE tenant_id = ? AND told_at IS NULL").run(tenant.id);
  })();
  // The same trouble again an hour later is not news to whoever reads the log.
  return { sent, error: error === before ? '' : error };
}

let running = false;

/** One look at every account, and the emails that are due. Returns how many accounts were told. */
export async function tellOfMissingAddresses() {
  // A slow mail server must not have the next look start beside this one and
  // tell the same account twice.
  if (running) return { told: 0, errors: [] };
  running = true;
  try {
    lookAgain();
    const list = due();
    if (!list.length) return { told: 0, errors: [] };
    const driver = mailer();
    // Nothing is marked as told: it goes out when there is mail to send it by.
    if (!driver.configured) return { told: 0, errors: [] };
    let told = 0;
    const errors = [];
    for (const one of list) {
      try {
        const { sent, error } = await tell(one, driver);
        if (sent) told++;
        if (error) errors.push(`${one.tenant.name}: ${error}`);
      } catch (err) {
        errors.push(`${one.tenant.name}: ${err.message}`);
      }
    }
    return { told, errors };
  } finally {
    running = false;
  }
}
