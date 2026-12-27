import { db } from '../db/index.js';
import { localDate } from './billing.js';
import { sendQuietly } from './account-notices.js';
import { brandForTenant } from './branding.js';
import { callsStoppedEmail, spendAlertEmail } from './email-templates.js';
import { configurationTouched } from './auto-apply.js';
import { dayWindow, num, onOff, platformLimits, tellProvider } from './toll-guard.js';
import { paidCosts } from './rating.js';
import { platformSetting } from '../lib/platform-settings.js';
import { TOLL_FREE_AREA_CODES } from '../lib/dial-permissions.js';

/**
 * A daily limit on everything an account dials outside.
 *
 * The limit in services/toll-guard.js counts international and premium calls.
 * A stolen password can also run up a bill inside the country -- thousands of
 * minutes to conference and chat lines that share the takings, or a night of
 * calls to one expensive rural exchange -- and that total was in nobody's
 * sight. This is the same idea over every outside call, in minutes and in what
 * the calls cost the platform at its own rate deck.
 *
 * Warning by email is ON by default and blocking is OFF. Until somebody chooses
 * a figure, the one used is worked out from the call records (startingFigure),
 * and a figure nobody has chosen only ever warns: however blocking is set, an
 * account is stopped at a number a person typed or not at all.
 *
 * A block stops calls to outside numbers, and nothing else. 911, 933, 988, 711,
 * the free community lines, toll-free numbers, extensions, voicemail and calls
 * coming in go on as they were -- unless a call that comes in is sent on
 * outside, which is a call to an outside number like any other. It is one check in the account's own outbound
 * context, past which every road outside goes, and the never-checked numbers
 * have entries of their own there that do not reach it.
 *
 * Counted from call records, so when a call ends: it stops the next one, not
 * the one in progress.
 */

const DAYS = 60;
/** The starting figure is this many times the busiest day any account has had. */
const TIMES_BUSIEST = 3;
/** And never less than this, so a platform with two quiet accounts is not warned about the third. */
const LEAST_CENTS = 5000;
const LEAST_MINUTES = 1000;

const TOLL_FREE = new Set(TOLL_FREE_AREA_CODES);

/**
 * Whether a number is one this limit is about: outside, and not free to ring.
 * Seven digits at least, which leaves out extensions and every three-digit
 * service, 911 among them, with a +1 in front or without.
 */
export function countsAsOutside(dialled) {
  const raw = String(dialled ?? '').split(';')[0].trim();
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 7 || /[a-z]/i.test(raw)) return false;
  const abroad = (raw.startsWith('+') && !digits.startsWith('1')) || (!raw.startsWith('+') && digits.startsWith('011'));
  if (abroad) return true;
  const national = digits.length > 10 && digits.startsWith('1') ? digits.slice(1) : digits;
  return !(national.length >= 10 && TOLL_FREE.has(national.slice(0, 3)));
}

/** Calls that got through and are paid for. */
const CALLS = `
  FROM cdrs
 WHERE tenant_id = @id AND calldate >= @from AND calldate < @to AND billsec > 0
   AND (direction = 'outbound' OR sent_out != '')`;

const round = (n, to) => Math.round(n * to) / to;

/**
 * The day's outside calling on an account, in its own day. `sent_on` is how
 * many of the calls were somebody ringing in and being sent on to an outside
 * number by a menu, a group or a receptionist: those are paid for as well.
 */
export function totalToday(tenant, now = new Date()) {
  const day = localDate(tenant?.timezone, now);
  const [from, to] = dayWindow(day, tenant?.timezone);
  const out = { day, calls: 0, sent_on: 0, seconds: 0, cost_cents: 0 };
  const cost = paidCosts(tenant);
  for (const r of db.prepare(`SELECT calldate, direction, dst, billsec, cost_cents, sent_out, sent_out_cents ${CALLS}`).iterate({ id: Number(tenant.id), from, to })) {
    const outbound = r.direction === 'outbound';
    if (!countsAsOutside(outbound ? r.dst : r.sent_out)) continue;
    out.calls += 1;
    if (!outbound) out.sent_on += 1;
    out.seconds += Number(r.billsec) || 0;
    out.cost_cents += outbound ? cost(r.dst, r.billsec, r.cost_cents, r.calldate) : r.sent_out_cents;
  }
  out.cost_cents = round(out.cost_cents, 100);
  out.minutes = round(out.seconds / 60, 10);
  return out;
}

// ------------------------------------------------------ the starting figure ---

let remembered = null;
const REMEMBER_MS = 6 * 60 * 60_000;

/**
 * A figure to start from: three times the busiest day any account has had in
 * the last 60, in minutes and in money, with who and when so that a person can
 * judge it.
 *
 * Today is left out, and so is a day that was over the limit when it happened:
 * a night of fraud must not raise the figure that is there to notice the next
 * one. Worked out at most every six hours. A database that cannot answer gives the
 * least figures rather than an error, because this is read as a call ends.
 */
export function startingFigure(now = new Date()) {
  if (remembered && Math.abs(now - remembered.at) < REMEMBER_MS) return remembered.figure;
  const busiest = { minutes: null, cost: null };
  try {
    const over = new Set(db.prepare("SELECT tenant_id, day FROM toll_alerts WHERE level = 'total-limit'").all().map((r) => `${r.tenant_id} ${r.day}`));
    for (const tenant of db.prepare('SELECT id, name, timezone FROM tenants').all()) {
      const today = localDate(tenant.timezone, now);
      const [until] = dayWindow(today, tenant.timezone);
      const start = Date.parse(`${until.replace(' ', 'T')}Z`);
      const from = new Date(start - DAYS * 86_400_000).toISOString().replace('T', ' ').slice(0, 19);
      // The account's own days, near enough: an hour out for part of the
      // window when the clocks have changed since, which moves nothing here.
      const shift = `-${(start % 86_400_000) / 60_000} minutes`;
      const days = new Map();
      const rows = db.prepare(
        `SELECT calldate, date(calldate, @shift) AS day, CASE WHEN direction = 'outbound' THEN dst ELSE sent_out END AS number, billsec,
                CASE WHEN direction = 'outbound' THEN cost_cents ELSE sent_out_cents END AS cents ${CALLS}`,
      );
      const cost = paidCosts(tenant);
      for (const r of rows.iterate({ id: tenant.id, from, to: until, shift })) {
        if (!countsAsOutside(r.number) || over.has(`${tenant.id} ${r.day}`)) continue;
        const d = days.get(r.day) ?? { minutes: 0, cents: 0 };
        d.minutes += r.billsec / 60;
        d.cents += cost(r.number, r.billsec, r.cents, r.calldate);
        days.set(r.day, d);
      }
      for (const [day, d] of days) {
        if (d.minutes > (busiest.minutes?.minutes ?? 0)) busiest.minutes = { tenant_id: tenant.id, name: tenant.name, day, minutes: round(d.minutes, 10) };
        if (d.cents > (busiest.cost?.cost_cents ?? 0)) busiest.cost = { tenant_id: tenant.id, name: tenant.name, day, cost_cents: round(d.cents, 100) };
      }
    }
  } catch (err) {
    console.warn(`[calling] the busiest day could not be worked out: ${err.message}`);
  }
  // Up to a round figure: whole tens of dollars, whole hundreds of minutes.
  const figure = {
    limit_cents: Math.max(LEAST_CENTS, Math.ceil(((busiest.cost?.cost_cents ?? 0) * TIMES_BUSIEST) / 1000) * 1000),
    limit_minutes: Math.max(LEAST_MINUTES, Math.ceil(((busiest.minutes?.minutes ?? 0) * TIMES_BUSIEST) / 100) * 100),
    days: DAYS,
    times: TIMES_BUSIEST,
    busiest,
  };
  remembered = { at: now, figure };
  return figure;
}

/** For a test, and after a figure is saved: work it out afresh next time. */
export const forgetStartingFigure = () => {
  remembered = null;
};

// ------------------------------------------------------------- settings ---

/**
 * What applies to an account with no figures of its own. A value in
 * server/.env comes first, then what the platform operator saved in the
 * portal, then the starting figure. `chosen` says which of the two figures a
 * person picked, because only those can stop anybody.
 */
export function platformTotal(env = process.env) {
  const dollars = num(env.SPEND_DAILY_LIMIT_DOLLARS) ?? num(platformSetting('spend_limit_dollars'));
  const minutes = num(env.SPEND_DAILY_LIMIT_MINUTES) ?? num(platformSetting('spend_limit_minutes'));
  const start = dollars === null || minutes === null ? startingFigure() : null;
  return {
    limit_cents: dollars === null ? start.limit_cents : Math.round(dollars * 100),
    limit_minutes: minutes === null ? start.limit_minutes : Math.round(minutes),
    alert_percent: platformLimits(env).alert_percent,
    auto_block: onOff(env.SPEND_AUTO_BLOCK) ?? onOff(platformSetting('spend_auto_block')) ?? false,
    chosen: { cents: dollars !== null, minutes: minutes !== null },
  };
}

const own = (v) => (v === null || v === undefined ? null : Number(v));

/** The figures one account is held to. 0 means none of that kind. */
export function totalLimitsFor(tenant, env = process.env) {
  const base = platformTotal(env);
  const cents = own(tenant?.spend_limit_cents);
  const minutes = own(tenant?.spend_limit_minutes);
  const block = own(tenant?.spend_auto_block);
  const limits = {
    limit_cents: cents ?? base.limit_cents,
    limit_minutes: minutes ?? base.limit_minutes,
    alert_percent: base.alert_percent,
    auto_block: block === null ? base.auto_block : Boolean(block),
    chosen: { cents: cents !== null || base.chosen.cents, minutes: minutes !== null || base.chosen.minutes },
  };
  // Whether anything can stop this account as it is set now.
  limits.blocks = limits.auto_block && ((limits.chosen.cents && limits.limit_cents > 0) || (limits.chosen.minutes && limits.limit_minutes > 0));
  return limits;
}

/** How far through a limit the day is, 0 and up. `chosenOnly` leaves out a figure nobody picked. */
function shareOf(usage, limits, chosenOnly = false) {
  const share = [0];
  if (limits.limit_cents > 0 && (limits.chosen.cents || !chosenOnly)) share.push(usage.cost_cents / limits.limit_cents);
  if (limits.limit_minutes > 0 && (limits.chosen.minutes || !chosenOnly)) share.push(usage.minutes / limits.limit_minutes);
  return Math.max(...share);
}

// ------------------------------------------------------------- the check ---

/**
 * After a call: is the account past the warning or the limit today? One email
 * for each a day, and a block where that is on. Never throws, and answers what
 * it did.
 */
export async function checkTotalUsage(tenantId, { now = new Date(), env = process.env } = {}) {
  try {
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(tenantId));
    if (!tenant) return { checked: false };
    const usage = totalToday(tenant, now);
    if (!usage.calls) return { checked: true, usage };
    const limits = totalLimitsFor(tenant, env);
    const share = shareOf(usage, limits);
    const level = share >= 1 ? 'total-limit' : share * 100 >= limits.alert_percent ? 'total-threshold' : null;
    const done = { checked: true, usage, limits, level, blocked: false, alerted: false };
    if (!level) return done;

    // Not on a day somebody let it go on: they looked, and decided.
    if (limits.blocks && shareOf(usage, limits, true) >= 1 && !tenant.spend_blocked_at && tenant.spend_unblocked_on !== usage.day) {
      done.blocked = db.transaction(() => {
        const changed = db
          .prepare("UPDATE tenants SET spend_blocked_at = datetime('now'), spend_blocked_reason = ? WHERE id = ? AND spend_blocked_at IS NULL")
          .run(`Past the daily limit on ${usage.day}: ${usage.minutes} minutes, $${(usage.cost_cents / 100).toFixed(2)} of calls to outside numbers.`, tenant.id).changes;
        if (changed) {
          db.prepare(
            `INSERT INTO audit_log (actor_email, actor_role, tenant_id, reseller_id, action, entity, entity_id, detail)
             VALUES ('system', 'system', ?, ?, 'outside_calls.blocked', 'tenant', ?, ?)`,
          ).run(tenant.id, tenant.reseller_id, String(tenant.id), JSON.stringify({ day: usage.day, minutes: usage.minutes, limit_minutes: limits.limit_minutes }));
        }
        return Boolean(changed);
      })();
      // The check is in the switch's files: now, not at the next minute's sync.
      if (done.blocked) {
        configurationTouched();
        tellCustomer(tenant);
      }
    }

    // Claimed before sending, so two calls ending together send one email.
    const claimed = db.prepare('INSERT OR IGNORE INTO toll_alerts (tenant_id, day, level) VALUES (?,?,?)').run(tenant.id, usage.day, level).changes;
    if (!claimed && !done.blocked) return done;
    const sent = await tellProvider(tenant, usage.day, level, spendAlertEmail({
      name: tenant.name, tenantId: tenant.id, usage, limits, over: level === 'total-limit', blocked: done.blocked || Boolean(tenant.spend_blocked_at),
    }));
    return { ...done, ...sent };
  } catch (err) {
    console.error(`[calling] the day's total for account ${tenantId} could not be checked: ${err.message}`);
    return { checked: false, error: String(err?.message ?? err) };
  }
}

/**
 * The account's own administrators, when its calls out are stopped: somebody
 * there is about to find that no outside number connects, and has to know that
 * 911 does and who to ring. Not told what the calls cost the platform.
 */
function tellCustomer(tenant) {
  try {
    const { brand } = brandForTenant(tenant.id);
    const support = db.prepare('SELECT support_email FROM resellers WHERE id = ?').get(tenant.reseller_id)?.support_email ?? '';
    const admins = db.prepare("SELECT email, name FROM users WHERE tenant_id = ? AND role = 'customer_admin' AND status = 'active' ORDER BY id").all(tenant.id);
    for (const one of admins) {
      sendQuietly(callsStoppedEmail({ to: one.email, name: one.name, account: tenant.name, support, brand }), `calls stopped on tenant ${tenant.id}`);
    }
  } catch (err) {
    console.error(`[calling] account ${tenant.id} was not told that its calls out are stopped: ${err.message}`);
  }
}

const pending = new Map();

/** Checks an account a moment after a call of its ends, once however many end together. */
export function scheduleTotalCheck(tenantId, delayMs = 1500) {
  const id = Number(tenantId);
  if (!Number.isInteger(id) || id <= 0 || pending.has(id)) return;
  const timer = setTimeout(() => {
    pending.delete(id);
    void checkTotalUsage(id);
  }, delayMs);
  timer.unref?.();
  pending.set(id, timer);
}

/** The limit as the API answers it for one account. */
export function totalStatus(tenant, now = new Date()) {
  const block = own(tenant.spend_auto_block);
  return {
    usage: totalToday(tenant, now),
    limits: totalLimitsFor(tenant),
    own: {
      limit_cents: own(tenant.spend_limit_cents),
      limit_minutes: own(tenant.spend_limit_minutes),
      auto_block: block === null ? null : Boolean(block),
    },
    blocked: tenant.spend_blocked_at ? { at: tenant.spend_blocked_at, reason: tenant.spend_blocked_reason ?? '' } : null,
    platform: platformTotal(),
  };
}
