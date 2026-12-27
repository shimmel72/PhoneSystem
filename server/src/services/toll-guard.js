import { db } from '../db/index.js';
import { mailer } from './mailer.js';
import { localDate } from './billing.js';
import { alertRecipients } from './ceiling-alerts.js';
import { tollAlertEmail } from './email-templates.js';
import { configurationTouched } from './auto-apply.js';
import { NANP_ALLOWED, PREMIUM_AREA_CODES, TOLL_FREE_AREA_CODES } from '../lib/dial-permissions.js';
import { switchTimeToUtc } from '../lib/switch-time.js';
import { paidCosts } from './rating.js';
import { platformSetting } from '../lib/platform-settings.js';

/**
 * A daily limit on an account's international and premium calling.
 *
 * The outbound ceiling caps how many calls run at once, and an hourly email
 * says when it is hit. Neither notices the shape toll fraud usually takes: a
 * compromised phone or password dialling expensive destinations a few at a
 * time, all night, under the ceiling. What does notice it is the day's total.
 *
 * Every finished outbound call to an international or premium number adds to
 * the account's total for the day (its own day, in its own time zone). At a
 * threshold of the daily limit -- 80% by default -- the reseller's support
 * address and the platform's alert address are emailed; past the limit they
 * are emailed again. Both ON by default, once each per account per day.
 *
 * Blocking is OFF by default. Where it is turned on -- for the platform
 * (TOLL_AUTO_BLOCK=on) or for one account -- an account past its limit has its
 * international and premium calling switched off until a person at the
 * reseller or the platform unblocks it. Only those two gates move: domestic
 * calling and 911/933/988/711 are never touched by any of this, because the
 * dialplan checks emergency and service numbers before it looks at either
 * gate, and the gates are all this changes. An account that has not hit its
 * limit renders exactly the configuration it did before.
 *
 * Counted from call records, so a call is counted when it ends. That is the
 * honest limit of this: it stops the next call, not the one in progress.
 */

// ------------------------------------------------------------- settings ---

/** A number of nought or more, or null for a blank or a typo. */
export const num = (v) => {
  const n = Number(String(v ?? '').trim());
  return String(v ?? '').trim() !== '' && Number.isFinite(n) && n >= 0 ? n : null;
};

/** On, off, or null for a blank or a typo. */
export const onOff = (v) => {
  const said = String(v ?? '').trim();
  if (/^(on|true|yes|1)$/i.test(said)) return true;
  return /^(off|false|no|0)$/i.test(said) ? false : null;
};

/**
 * The platform's defaults: what server/.env says, then what the platform
 * operator saved in the portal, then a safe figure. The file wins, so an
 * installation that set these there goes on as it was.
 */
export function platformLimits(env = process.env) {
  const dollars = num(env.TOLL_DAILY_LIMIT_DOLLARS) ?? num(platformSetting('toll_limit_dollars'));
  const minutes = num(env.TOLL_DAILY_LIMIT_MINUTES) ?? num(platformSetting('toll_limit_minutes'));
  const pct = num(env.TOLL_ALERT_PERCENT);
  return {
    limit_cents: Math.round((dollars ?? 50) * 100),
    limit_minutes: Math.round(minutes ?? 120),
    alert_percent: pct !== null && pct >= 1 && pct <= 100 ? Math.round(pct) : 80,
    auto_block: onOff(env.TOLL_AUTO_BLOCK) ?? onOff(platformSetting('toll_auto_block')) ?? false,
  };
}

/**
 * What applies to this account: its own settings where it has them, the
 * platform's otherwise. A limit of 0 means no limit of that kind.
 */
export function limitsFor(tenant, env = process.env) {
  const base = platformLimits(env);
  const own = (v) => (v === null || v === undefined ? null : Number(v));
  return {
    limit_cents: own(tenant?.toll_limit_cents) ?? base.limit_cents,
    limit_minutes: own(tenant?.toll_limit_minutes) ?? base.limit_minutes,
    alert_percent: base.alert_percent,
    // The account's own choice wins either way; unset follows the platform.
    auto_block: tenant?.toll_auto_block === null || tenant?.toll_auto_block === undefined
      ? base.auto_block
      : Boolean(Number(tenant.toll_auto_block)),
  };
}

// -------------------------------------------------------- what is counted ---

const ALLOWED = new Set(NANP_ALLOWED);
const PREMIUM = new Set(PREMIUM_AREA_CODES);
// Toll-free is free to the caller and domestic by any reading, whatever the
// dial permissions make of it; it is never counted towards this limit.
const TOLL_FREE = new Set(TOLL_FREE_AREA_CODES);

/**
 * 'international', 'premium', or null for anything else -- a domestic number,
 * an extension, a service code, an emergency number. The same lines the
 * dialplan draws: a NANP area code outside the allow-list (the Caribbean,
 * Canada's high-cost ranges) is international, 900/976 are premium.
 */
export function tollKind(dialled) {
  const raw = String(dialled ?? '').trim();
  let digits = raw.replace(/[^\d]/g, '');
  if (!digits) return null;
  if (raw.startsWith('+') && !digits.startsWith('1')) return 'international';
  if (!raw.startsWith('+') && digits.startsWith('011')) return 'international';
  if (digits.length === 10) digits = `1${digits}`;
  // Digits after the last one a number needs are ignored by the telephone
  // network, so a call with one on the end is still that call and still counts.
  if (digits.length < 11 || !digits.startsWith('1')) return null;
  const area = digits.slice(1, 4);
  if (PREMIUM.has(area)) return 'premium';
  if (TOLL_FREE.has(area)) return null;
  return ALLOWED.has(area) ? null : 'international';
}

/** The UTC stamps an account's local day starts and ends at. */
export function dayWindow(day, timezone) {
  const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  try {
    return [switchTimeToUtc(`${day} 00:00:00`, { zone: timezone || 'UTC' }), switchTimeToUtc(`${next} 00:00:00`, { zone: timezone || 'UTC' })];
  } catch {
    return [`${day} 00:00:00`, `${next} 00:00:00`];
  }
}

/**
 * The day's international and premium calling on an account, in its own day.
 * Only the rows that could be such a call are read: outbound, in the day's
 * window, to a number long enough or with a prefix that could leave the
 * country.
 *
 * A call the switch refused, or that the carrier could not place, is filed as
 * FAILED with no seconds. It is not a call anybody made: an account whose
 * international calling is off was shown "3 international calls today" and its
 * provider was emailed the same. Those are counted apart, as `failed`.
 */
export function usageToday(tenant, now = new Date()) {
  const day = localDate(tenant?.timezone, now);
  const [from, to] = dayWindow(day, tenant?.timezone);
  const rows = db
    .prepare(
      `SELECT calldate, dst, billsec, cost_cents, disposition FROM cdrs
        WHERE tenant_id = ? AND calldate >= ? AND calldate < ? AND direction = 'outbound'
          AND (dst LIKE '+%' OR dst LIKE '011%' OR length(dst) >= 10)`,
    )
    .all(Number(tenant.id), from, to);
  const out = { day, calls: 0, failed: 0, seconds: 0, cost_cents: 0 };
  const cost = paidCosts(tenant);
  for (const r of rows) {
    if (!tollKind(r.dst)) continue;
    if (r.disposition === 'FAILED' && !(Number(r.billsec) > 0)) {
      out.failed += 1;
      continue;
    }
    out.calls += 1;
    out.seconds += Number(r.billsec) || 0;
    out.cost_cents += cost(r.dst, r.billsec, r.cost_cents, r.calldate);
  }
  out.cost_cents = Math.round(out.cost_cents * 100) / 100;
  out.minutes = Math.round((out.seconds / 60) * 10) / 10;
  return out;
}

const pending = new Map();

/**
 * Checks an account a moment after its call record is filed, once however
 * many arrive together. Called from the switch's event handler, so nothing is
 * done there: a burst of calls -- which is what fraud looks like -- becomes
 * one check, run on its own turn.
 */
export function scheduleTollCheck(tenantId, delayMs = 1500) {
  const id = Number(tenantId);
  if (!Number.isInteger(id) || id <= 0 || pending.has(id)) return;
  const timer = setTimeout(() => {
    pending.delete(id);
    void checkTollUsage(id);
  }, delayMs);
  timer.unref?.();
  pending.set(id, timer);
}

/** How far through each limit the day is, 0..; null for a limit that is off. */
function shareOf(usage, limits) {
  const money = limits.limit_cents > 0 ? usage.cost_cents / limits.limit_cents : null;
  const time = limits.limit_minutes > 0 ? usage.minutes / limits.limit_minutes : null;
  const shares = [money, time].filter((v) => v !== null);
  return shares.length ? Math.max(...shares) : 0;
}

// ------------------------------------------------------------- the check ---

/**
 * After a call: is the account past the threshold or the limit today?
 * Emails once per level per day, and blocks where blocking is on. Never
 * throws -- it runs on the switch's event loop -- and answers what it did.
 */
export async function checkTollUsage(tenantId, { now = new Date(), env = process.env } = {}) {
  try {
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(tenantId));
    if (!tenant) return { checked: false };
    const limits = limitsFor(tenant, env);
    const usage = usageToday(tenant, now);
    if (!usage.calls) return { checked: true, usage, limits };
    const share = shareOf(usage, limits);
    const over = share >= 1;
    const level = over ? 'limit' : share * 100 >= limits.alert_percent ? 'threshold' : null;
    const done = { checked: true, usage, limits, level, blocked: false, alerted: false };
    if (!level) return done;

    // Not on a day somebody unblocked it: they looked, and decided.
    if (over && limits.auto_block && !tenant.toll_blocked_at && tenant.toll_unblocked_on !== usage.day) {
      const changed = db
        .prepare(
          `UPDATE tenants SET toll_blocked_at = datetime('now'), toll_blocked_reason = ?
            WHERE id = ? AND toll_blocked_at IS NULL`,
        )
        .run(
          `Past the daily limit on ${usage.day}: ${usage.minutes} minutes, $${(usage.cost_cents / 100).toFixed(2)} of international and premium calling.`,
          tenant.id,
        ).changes;
      if (changed) {
        done.blocked = true;
        // The account reads its own log, so without what the calls cost.
        db.prepare(
          `INSERT INTO audit_log (actor_email, actor_role, tenant_id, reseller_id, action, entity, entity_id, detail)
           VALUES ('system', 'system', ?, ?, 'international.blocked', 'tenant', ?, ?)`,
        ).run(tenant.id, tenant.reseller_id, String(tenant.id), JSON.stringify({ day: usage.day, minutes: usage.minutes, limit_minutes: limits.limit_minutes }));
        // The gate is in the rendered dialplan: push it now rather than at the
        // next minute's sync.
        configurationTouched();
      }
    }

    // Once per level per day, claimed before sending so two calls ending
    // together send one email.
    const claimed = db
      .prepare('INSERT OR IGNORE INTO toll_alerts (tenant_id, day, level) VALUES (?,?,?)')
      .run(tenant.id, usage.day, level).changes;
    if (!claimed && !done.blocked) return done;
    const sent = await tellProvider(tenant, usage.day, level, tollAlertEmail({
      name: tenant.name, tenantId: tenant.id, usage, limits, level, blocked: done.blocked || Boolean(tenant.toll_blocked_at),
    }));
    return { ...done, ...sent };
  } catch (err) {
    return { checked: false, error: String(err?.message ?? err) };
  }
}

/**
 * Emails the reseller's support address and the platform's alert address, and
 * writes on the claim in toll_alerts whether it went. Also what the limit on
 * every outside call uses (services/spend-guard.js).
 */
export async function tellProvider(tenant, day, level, message) {
  const { to } = alertRecipients(tenant.id);
  const driver = mailer();
  let alerted = false;
  let error = '';
  if (!to.length) error = 'No reseller support address and no ALERT_EMAIL, so nobody was emailed.';
  else if (!driver.configured) error = 'No mail transport is configured, so nobody was emailed.';
  else {
    try {
      await driver.send({ to: to.join(', '), ...message });
      alerted = true;
    } catch (err) {
      error = String(err?.message ?? err).slice(0, 300);
    }
  }
  db.prepare(`UPDATE toll_alerts SET sent_at = CASE WHEN ? THEN datetime('now') ELSE sent_at END, error = ?
               WHERE tenant_id = ? AND day = ? AND level = ?`)
    .run(alerted ? 1 : 0, error, tenant.id, day, level);
  return { alerted, error };
}

/** The account's guard as the API answers it. */
export function tollStatus(tenant, now = new Date()) {
  const limits = limitsFor(tenant);
  const usage = usageToday(tenant, now);
  return {
    usage,
    limits,
    own: {
      limit_cents: tenant.toll_limit_cents ?? null,
      limit_minutes: tenant.toll_limit_minutes ?? null,
      auto_block: tenant.toll_auto_block === null || tenant.toll_auto_block === undefined ? null : Boolean(tenant.toll_auto_block),
    },
    blocked: tenant.toll_blocked_at
      ? { at: tenant.toll_blocked_at, reason: tenant.toll_blocked_reason ?? '' }
      : null,
  };
}
