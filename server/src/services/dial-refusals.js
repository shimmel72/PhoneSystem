import { db } from '../db/index.js';

/**
 * A call the switch refused because of where it was going, written in the
 * account's activity log.
 *
 * The dialplan raises a DialRefused event as it plays the refusal (see
 * refusalLines in services/asterisk.js). Two people need it to be somewhere
 * other than the switch's own log: whoever is asked "why can I not ring
 * Toronto?", and whoever is looking at an account that has been trying
 * Jamaica all night.
 *
 * A stolen password tries hundreds of numbers a minute, so the same phone
 * trying the same number is written once in ten minutes, and an account no
 * more than sixty times in an hour. The call records hold every attempt; this
 * says why.
 */

const WHY = {
  restricted: 'Outgoing calls on this account are on hold.',
  intl: 'International calling is not switched on for this account.',
  premium: 'Premium-rate calling is not switched on for this account.',
  spend: 'Calls to outside numbers are stopped: the account passed its daily limit on them, and nobody has let it go on yet. 911, 933, 988, 711 and toll-free numbers still connect.',
  emergency_only: 'This phone makes emergency calls only. Its line or its person was switched off, or somebody chose it on the Devices page. Switch it on there, or move it to somebody whose line is in service.',
  malformed: 'What was sent is not a phone number.',
  redirect: 'A phone answered a call by sending it somewhere that is not a phone number. No keypad can do that: treat the password of that phone as stolen and change it.',
};
const BLOCKED = 'International and premium calling is blocked until somebody lifts the daily-limit block.';

/** The reason, in words for a person. */
export const whyRefused = (tenant, reason) =>
  tenant.toll_blocked_at && ['intl', 'premium'].includes(reason) ? BLOCKED : WHY[reason];

const REPEAT_MS = 10 * 60_000;
const HOUR_MS = 60 * 60_000;
const HOURLY = 60;
const recent = new Map();

/** Never throws: it is called on the switch's event loop. */
export function recordDialRefusal(e, now = Date.now()) {
  try {
    const tenant = db
      .prepare('SELECT id, reseller_id, toll_blocked_at FROM tenants WHERE id = ?')
      .get(Number(e.Tenant) || 0);
    const reason = String(e.Reason ?? '');
    if (!tenant || !Object.hasOwn(WHY, reason)) return { recorded: false };

    const dialled = String(e.Dialled ?? '').slice(0, 64);
    const endpoint = String(e.Endpoint ?? '').slice(0, 80);
    const seen = (recent.get(tenant.id) ?? []).filter((r) => now - r.at < HOUR_MS);
    recent.set(tenant.id, seen);
    const key = `${endpoint}|${dialled}`;
    if (seen.length >= HOURLY || seen.some((r) => r.key === key && now - r.at < REPEAT_MS)) return { recorded: false };
    seen.push({ key, at: now });

    db.prepare(
      `INSERT INTO audit_log (actor_email, actor_role, tenant_id, reseller_id, action, entity, entity_id, detail)
       VALUES ('system', 'system', ?, ?, 'call.refused', 'tenant', ?, ?)`,
    ).run(tenant.id, tenant.reseller_id, String(tenant.id), JSON.stringify({
      dialled,
      why: whyRefused(tenant, reason),
      phone: endpoint,
      caller_id: String(e.CallerID ?? '').slice(0, 64),
    }));
    return { recorded: true };
  } catch (err) {
    return { recorded: false, error: String(err?.message ?? err) };
  }
}
