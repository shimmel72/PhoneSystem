import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { setPlatformSetting } from '../lib/platform-settings.js';
import { prorationMode } from './account-billing.js';
import { addMonths, cycleFor, generateInvoice, invoiceCovering, localDate, noteServiceStarted } from './billing.js';

/**
 * The portal's switch for part months, and what it would mean before anybody
 * turns it.
 *
 * What proration does to an invoice is in account-billing.js. This is only
 * who decides: the settings file if BILLING_PRORATION is in it, the switch
 * here if not. The switch counts from the moment it is turned on, because the
 * changes already waiting were made while people were told a part month is
 * not billed.
 */

export function prorationStatus() {
  const { on, by, since } = prorationMode();
  return { on, decided_by: by, since: by === 'portal' && on ? since : null };
}

const stamp = (at) => at.toISOString().slice(0, 19).replace('T', ' ');

export function setProration(on, { by = '', now = new Date() } = {}) {
  const before = prorationMode();
  if (before.by === 'server') {
    throw new HttpError(
      409,
      `BILLING_PRORATION in the server's settings file has this ${before.on ? 'on' : 'off'}. Take that line out of server/.env and restart the portal to decide it here.`,
    );
  }
  if (before.on === on) return { changed: false, ...prorationStatus() };
  db.transaction(() => {
    if (on) setPlatformSetting('billing_proration_since', stamp(now), by);
    setPlatformSetting('billing_proration', on ? '1' : '', by);
  })();
  return { changed: true, ...prorationStatus() };
}

/** Thrown to give back everything a trial invoice wrote. */
class Undone extends Error {}

/**
 * The invoice generateInvoice would make, without making it.
 *
 * The real thing, in a transaction that is then given back, rather than a
 * second working-out of the bill: a preview with its own arithmetic is right
 * until the day the bill's changes. Nothing is awaited inside, so nobody
 * else's request can see the invoice or be written into the same transaction.
 */
function trial(tenantId, period, proration, now) {
  let out;
  try {
    db.transaction(() => {
      const invoice = generateInvoice(tenantId, period.start, { status: 'draft', periodEnd: period.end, now, proration });
      const items = db.prepare('SELECT kind, description, amount_cents FROM invoice_items WHERE invoice_id = ? ORDER BY id').all(invoice.id);
      const carried = db.prepare('SELECT coalesce(sum(amount_cents), 0) AS n FROM account_credits WHERE from_invoice_id = ?').get(invoice.id).n;
      out = { total_cents: invoice.total_cents, carried_cents: carried, items };
      throw new Undone();
    })();
  } catch (err) {
    if (!(err instanceof Undone)) throw err;
  }
  return out;
}

/** The period an account's next invoice is for: the one it is in, or the first nothing bills yet. */
function nextPeriod(tenant, now) {
  let out = null;
  try {
    db.transaction(() => {
      const began = tenant.service_start ?? noteServiceStarted(tenant.id, now);
      if (began) {
        const today = localDate(tenant.timezone, now);
        const day = Number(began.slice(8, 10));
        let period = cycleFor(day, today < began ? began : today);
        for (let n = 0; n < 24 && invoiceCovering(tenant.id, period.start); n++) {
          const next = invoiceCovering(tenant.id, period.start).period_end;
          period = { start: next, end: next === period.end ? cycleFor(day, next).end : addMonths(next, 1) };
        }
        out = period;
      }
      // Looking must not write down a day service began.
      throw new Undone();
    })();
  } catch (err) {
    if (!(err instanceof Undone)) throw err;
  }
  return out;
}

/**
 * Every active account's next invoice as things stand today, without
 * proration and with every seat change since its last invoice counted.
 *
 * It is what the switch would have done had it been on all along, for judging
 * it by. The changes in it are not billed by turning it on: those were made
 * before.
 */
export async function prorationPreview({ now = new Date() } = {}) {
  const accounts = [];
  const skipped = [];
  const tenants = db
    .prepare(
      `SELECT t.*, r.name AS reseller_name FROM tenants t JOIN resellers r ON r.id = t.reseller_id
        WHERE t.status = 'active' ORDER BY t.name, t.id`,
    )
    .all();
  for (const t of tenants) {
    try {
      const period = nextPeriod(t, now);
      if (!period) {
        skipped.push({ tenant_id: t.id, name: t.name, reason: 'Nothing to bill yet' });
        continue;
      }
      const without = trial(t.id, period, { on: false, since: null }, now);
      const counted = trial(t.id, period, { on: true, since: null }, now);
      accounts.push({
        tenant_id: t.id,
        name: t.name,
        reseller_name: t.reseller_name,
        period_start: period.start,
        without_cents: without.total_cents,
        with_cents: counted.total_cents,
        // Credit that is more than the bill waits for the one after.
        carried_cents: counted.carried_cents - without.carried_cents,
        lines: counted.items.filter((i) => i.kind === 'prorated').map((i) => ({ description: i.description, amount_cents: i.amount_cents })),
      });
    } catch (err) {
      skipped.push({ tenant_id: t.id, name: t.name, reason: err.message });
    }
    // Between accounts, so a long book does not hold up a call's webhook.
    await new Promise((r) => setImmediate(r));
  }
  accounts.sort((a, b) => b.lines.length - a.lines.length || a.name.localeCompare(b.name));
  return { accounts, skipped };
}
