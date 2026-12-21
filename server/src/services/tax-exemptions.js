import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { certificateKind } from '../lib/file-kind.js';
import { PLATFORM_BRAND } from '../lib/email-layout.js';
import { mailer } from './mailer.js';
import { alertRecipients } from './ceiling-alerts.js';
import { taxCertificateExpiringEmail } from './email-templates.js';

/**
 * An account that does not pay some of the taxes on its bill.
 *
 * A school, a charity, a government office or a business buying for resale
 * can hold a certificate from its state that exempts it from sales tax. The
 * invoice used to charge it anyway, because nothing could say otherwise. Now
 * the platform -- or the reseller who sold the account -- can record the
 * certificate, and an invoice made while it is good leaves off the taxes it
 * covers and says so on the bill.
 *
 * Three kinds of charge, each exempted on its own, because they are not
 * exempted alike:
 *
 *   sales  the state's tax (the single estimated percentage, or in a state
 *          billed line by line its state, county and city lines). What an
 *          exemption certificate is normally for.
 *   e911   the per-line 911 fee. Almost no state exempts anybody from it, so
 *          it is off unless somebody turns it on deliberately.
 *   usf    the federal and state universal service funds. Exempt only for a
 *          buyer who contributes to the fund itself (a carrier reselling the
 *          service), which a certificate from a state does not show -- off
 *          unless turned on.
 *
 * What a certificate covers is the tax of the state that issued it. A
 * Texas certificate does nothing to an account billed in Ohio, and the
 * account's page says so rather than quietly exempting it.
 *
 * Nothing changes for an account without an exemption: applyExemption hands
 * the tax back untouched, so its invoice is the one it always got. An
 * invoice already made is never changed -- an exemption recorded today, or
 * one that has expired, counts from the next invoice on.
 */

export const CATEGORIES = [
  { key: 'sales', column: 'exempt_sales', label: 'sales and communications tax' },
  { key: 'e911', column: 'exempt_e911', label: '911 fees' },
  { key: 'usf', column: 'exempt_usf', label: 'universal service funds' },
];

/** The largest certificate that is accepted: a scanned page or two, with room to spare. */
export const CERTIFICATE_MAX_BYTES = 5 * 1024 * 1024;

const CONTENT_TYPES = { pdf: 'application/pdf', png: 'image/png', jpeg: 'image/jpeg' };
const EXTENSIONS = { pdf: 'pdf', png: 'png', jpeg: 'jpg' };

/** How long before a certificate expires its provider is told. */
export const WARN_DAYS = 30;

/**
 * Which kind of charge a tax line is: 'e911', 'usf' or 'sales'.
 *
 * The per-line 911 fee is `XX:e911`; a 911 fee somebody added as a city or
 * county row says 911 in its name. Anything federal is the universal service
 * fund, as is a state row named for one. Everything else on the bill -- the
 * state's percentage, the county and city lines -- is sales and
 * communications tax.
 */
export function categoryOf(line) {
  const words = `${line?.code ?? ''} ${line?.name ?? ''}`;
  if (/e911|(^|[^\d])9-?1-?1([^\d]|$)/i.test(words)) return 'e911';
  if (line?.level === 'federal' || /usf|universal service/i.test(words)) return 'usf';
  return 'sales';
}

const asDate = (value) => (/^\d{4}-\d{2}-\d{2}$/.test(String(value ?? '')) ? String(value) : null);

const dayNumber = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d) / 86_400_000;
};

/** Today where the account is, the way billing works out its day. */
export function todayFor(timezone, now = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/** The stored row for an account, or null: an account nobody has given an exemption. */
export const exemptionRow = (tenantId) =>
  db.prepare('SELECT * FROM tax_exemptions WHERE tenant_id = ?').get(Number(tenantId)) ?? null;

/** The certificate an account points at, without its bytes. */
function certificateMeta(id) {
  if (!id) return null;
  return (
    db
      .prepare(
        `SELECT id, filename, content_type, size_bytes, sha256, uploaded_by, uploaded_at
           FROM tax_exemption_certificates WHERE id = ?`,
      )
      .get(id) ?? null
  );
}

/**
 * The exemption that applies to an invoice made on `today`, or null.
 *
 * Needs at least one kind of charge exempted, a certificate number and an
 * issuing state -- an exemption with no certificate behind it is not one --
 * and, where the certificate has an end date, a day on or before it.
 */
export function activeExemption(tenantId, today) {
  const row = exemptionRow(tenantId);
  if (!row) return null;
  const categories = new Set(CATEGORIES.filter((c) => row[c.column]).map((c) => c.key));
  if (!categories.size || !row.certificate_number || !row.issuing_state) return null;
  if (row.expires_on && today > row.expires_on) return null;
  return {
    categories,
    state: row.issuing_state,
    number: row.certificate_number,
    expires_on: row.expires_on ?? null,
  };
}

/**
 * The tax on a bill with what an exemption covers taken off.
 *
 * `rated` is what taxOn worked out; `fallbackCents` is the flat-rate tax an
 * invoice charges an account whose state is not in the table, which is a
 * stand-in for sales tax and is exempted as one.
 *
 * Returns `{ rated, taxCents, exemptCents, note, removed }`. With no exemption
 * -- or one that covers nothing on this bill -- `rated` is the very object
 * that was passed in and `taxCents` what the invoice would have charged, so
 * the bill is exactly what it was.
 */
export function applyExemption(rated, exemption, { fallbackCents = 0 } = {}) {
  const plain = { rated, taxCents: rated.known ? rated.total_cents : fallbackCents, exemptCents: 0, note: '', removed: [] };
  if (!exemption) return plain;
  const state = String(rated.state ?? '').toUpperCase();
  const covers = (line) =>
    exemption.categories.has(categoryOf(line)) && (line.state === 'US' || line.state === exemption.state);

  if (!rated.known) {
    // No rate on file, so the invoice falls back to a flat percentage. It
    // stands in for the state's sales tax, so a sales exemption from the
    // account's own state takes it off.
    if (!exemption.categories.has('sales') || state !== exemption.state || fallbackCents <= 0) return plain;
    return { rated, taxCents: 0, exemptCents: fallbackCents, note: noteFor(exemption, ['sales']), removed: [] };
  }

  const removed = rated.lines.filter(covers);
  if (!removed.length) return plain;
  const kept = rated.lines.filter((l) => !covers(l));
  const sum = (lines) => lines.reduce((t, l) => t + l.amount_cents, 0);
  const e911 = sum(kept.filter((l) => String(l.code).endsWith(':e911')));
  const total = sum(kept);
  return {
    rated: { ...rated, lines: kept, e911_cents: e911, tax_cents: total - e911, total_cents: total, exempted: removed },
    taxCents: total,
    exemptCents: sum(removed),
    note: noteFor(exemption, [...new Set(removed.map(categoryOf))]),
    removed,
  };
}

/** The sentence an invoice carries: what was not charged, and under which certificate. */
function noteFor(exemption, keys) {
  const labels = CATEGORIES.filter((c) => keys.includes(c.key)).map((c) => c.label);
  const list = labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}` : labels[0];
  return (
    `Exempt from ${list} under certificate ${exemption.number} (${exemption.state})` +
    `${exemption.expires_on ? `, valid to ${exemption.expires_on}` : ''}.`
  );
}

/**
 * An account's exemption as its page shows it: what is exempted, the
 * certificate, and whether it counts on the next invoice -- and if not, why.
 */
export function describeExemption(tenant, now = new Date()) {
  const row = exemptionRow(tenant.id);
  const today = todayFor(tenant.timezone, now);
  if (!row) {
    return {
      tenant_id: tenant.id, exempt_sales: false, exempt_e911: false, exempt_usf: false, certificate_number: '',
      issuing_state: '', expires_on: null, note: '', certificate: null, status: 'none', applies: false,
      days_left: null, warnings: [], updated_at: null, updated_by: '',
    };
  }
  const any = CATEGORIES.some((c) => row[c.column]);
  const days = row.expires_on ? dayNumber(row.expires_on) - dayNumber(today) : null;
  const certificate = certificateMeta(row.certificate_id);
  const billed = String(tenant.billing_state ?? '').toUpperCase();
  let status = 'active';
  if (!any) status = 'none';
  else if (!row.certificate_number || !row.issuing_state) status = 'incomplete';
  else if (days !== null && days < 0) status = 'expired';
  else if (days !== null && days <= WARN_DAYS) status = 'expiring';
  const warnings = [];
  if (status === 'expired') {
    warnings.push(`The certificate expired on ${row.expires_on}. Invoices made since are taxed in full; record the renewed certificate to exempt the next one.`);
  } else if (status === 'expiring') {
    warnings.push(`The certificate expires on ${row.expires_on}, in ${days} day${days === 1 ? '' : 's'}. Ask the customer for the renewed one.`);
  }
  if (any && row.issuing_state && billed && billed !== row.issuing_state && row.exempt_sales) {
    warnings.push(
      `The certificate is from ${row.issuing_state} but the account is billed in ${billed}, so it exempts nothing from ${billed}'s tax.`,
    );
  }
  if (any && !certificate) warnings.push('No copy of the certificate is on file. Upload it so the exemption can be shown if the account is audited.');
  return {
    tenant_id: tenant.id,
    exempt_sales: Boolean(row.exempt_sales),
    exempt_e911: Boolean(row.exempt_e911),
    exempt_usf: Boolean(row.exempt_usf),
    certificate_number: row.certificate_number,
    issuing_state: row.issuing_state,
    expires_on: row.expires_on ?? null,
    note: row.note,
    certificate,
    status,
    applies: status === 'active' || status === 'expiring',
    days_left: days,
    warnings,
    updated_at: row.updated_at,
    updated_by: row.updated_by,
  };
}

/**
 * Records what an account is exempt from, and under which certificate.
 *
 * Exempting anything needs the certificate's number and the state that
 * issued it. Turning every kind off keeps the record (and its certificate)
 * for the account's history, and stops the exemption from the next invoice.
 *
 * Only the fields that were sent are changed. A caller that sends just a note
 * (a reseller's script, say) must not be taken as asking to end the exemption,
 * so a field left out keeps what is stored; ending one means sending the
 * categories as false, and clearing the expiry date means sending it as null
 * or empty.
 */
export function saveExemption(tenantId, input, { by = '' } = {}) {
  const stored = exemptionRow(tenantId) ?? {};
  const sent = (key) => input?.[key] !== undefined;
  const body = {};
  for (const key of ['exempt_sales', 'exempt_e911', 'exempt_usf', 'certificate_number', 'issuing_state', 'expires_on', 'note']) {
    body[key] = sent(key) ? input[key] : stored[key];
  }
  const any = CATEGORIES.some((c) => body[c.column]);
  const number = String(body.certificate_number ?? '').trim();
  const state = String(body.issuing_state ?? '').trim().toUpperCase();
  const expires = body.expires_on ? asDate(body.expires_on) : null;
  if (body.expires_on && !expires) throw new HttpError(422, 'Enter the expiry date as YYYY-MM-DD', { expires_on: 'A date, as YYYY-MM-DD' });
  if (any && !number) {
    throw new HttpError(422, 'Enter the certificate number. An exemption needs the certificate it rests on.', {
      certificate_number: 'Required to exempt anything',
    });
  }
  if (any && !/^[A-Z]{2}$/.test(state)) {
    throw new HttpError(422, 'Choose the state that issued the certificate. It exempts that state’s tax only.', {
      issuing_state: 'Required to exempt anything',
    });
  }
  db.prepare(
    `INSERT INTO tax_exemptions (tenant_id, exempt_sales, exempt_e911, exempt_usf, certificate_number, issuing_state,
                                 expires_on, note, updated_at, updated_by)
     VALUES (?,?,?,?,?,?,?,?, datetime('now'), ?)
     ON CONFLICT(tenant_id) DO UPDATE SET
       exempt_sales = excluded.exempt_sales, exempt_e911 = excluded.exempt_e911, exempt_usf = excluded.exempt_usf,
       certificate_number = excluded.certificate_number, issuing_state = excluded.issuing_state,
       expires_on = excluded.expires_on, note = excluded.note,
       -- A new expiry date is a new certificate to be warned about.
       warned_for = CASE WHEN coalesce(excluded.expires_on, '') = coalesce(tax_exemptions.expires_on, '')
                         THEN tax_exemptions.warned_for ELSE '' END,
       updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  ).run(
    Number(tenantId),
    Number(Boolean(body.exempt_sales)),
    Number(Boolean(body.exempt_e911)),
    Number(Boolean(body.exempt_usf)),
    number.slice(0, 80),
    state,
    expires,
    String(body.note ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 500),
    by,
  );
  return exemptionRow(tenantId);
}

/**
 * Stores an uploaded certificate and makes it the account's current one.
 *
 * Refused when it is empty, over 5 MB, or not a PDF, PNG or JPEG by its own
 * bytes, whatever its name says. The file is kept as it came; the name is
 * kept only to offer it back under, cut down to plain characters.
 */
export function storeCertificate(tenantId, { buffer, filename = '', by = '' }) {
  if (!buffer?.length) throw new HttpError(422, 'The file is empty. Choose the certificate again.');
  if (buffer.length > CERTIFICATE_MAX_BYTES) {
    throw new HttpError(413, 'That file is over 5 MB. Scan the certificate at a lower resolution, or save it as a PDF, and try again.');
  }
  const kind = certificateKind(buffer);
  if (!kind) throw new HttpError(422, 'A certificate has to be a PDF, a PNG or a JPEG. That file is none of them, whatever its name says.');
  const base = String(filename ?? '').split(/[\\/]/).pop().replace(/\.[^.]*$/, '').replace(/[^\w .-]+/g, '').trim().slice(0, 80);
  const name = `${base || 'tax-exemption-certificate'}.${EXTENSIONS[kind]}`;
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const id = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO tax_exemption_certificates (tenant_id, filename, content_type, size_bytes, sha256, content, uploaded_by)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(Number(tenantId), name, CONTENT_TYPES[kind], buffer.length, sha256, buffer, by);
    db.prepare(
      `INSERT INTO tax_exemptions (tenant_id, certificate_id, updated_by) VALUES (?,?,?)
       ON CONFLICT(tenant_id) DO UPDATE SET certificate_id = excluded.certificate_id,
         updated_at = datetime('now'), updated_by = excluded.updated_by`,
    ).run(Number(tenantId), info.lastInsertRowid, by);
    return info.lastInsertRowid;
  })();
  return certificateMeta(id);
}

/** The account's current certificate, bytes and all, or null. */
export function currentCertificate(tenantId) {
  const row = exemptionRow(tenantId);
  if (!row?.certificate_id) return null;
  return db.prepare('SELECT * FROM tax_exemption_certificates WHERE id = ? AND tenant_id = ?').get(row.certificate_id, Number(tenantId)) ?? null;
}

// ----------------------------------------------------------- the warning ---

/** Reasons a warning could not be sent, said once per process rather than every hour. */
const said = new Set();

/**
 * Tells the provider about every certificate that runs out within thirty
 * days: the reseller who sold the account, if it has a support address, and
 * the platform's alert address -- the same people told when an account hits
 * its outbound ceiling. Once per certificate: the expiry date it was sent
 * for is written down, and a new date (a renewed certificate) starts again.
 *
 * Only for an exemption that is in force -- one that exempts something, with
 * a number and a state -- on an account that is not cancelled. Never throws:
 * a warning that cannot be sent is logged, and the hourly run goes on.
 */
export async function runExemptionWarnings({ now = new Date() } = {}) {
  const rows = db
    .prepare(
      `SELECT x.*, t.name AS tenant_name, t.timezone, t.status AS tenant_status
         FROM tax_exemptions x JOIN tenants t ON t.id = x.tenant_id
        WHERE x.expires_on IS NOT NULL AND x.warned_for != x.expires_on
          AND (x.exempt_sales = 1 OR x.exempt_e911 = 1 OR x.exempt_usf = 1)
          AND x.certificate_number != '' AND x.issuing_state != ''
          AND t.status != 'cancelled'`,
    )
    .all();
  const warned = [];
  const errors = [];
  for (const row of rows) {
    const today = todayFor(row.timezone, now);
    const days = dayNumber(row.expires_on) - dayNumber(today);
    if (days < 0 || days > WARN_DAYS) continue;
    const mark = () => db.prepare('UPDATE tax_exemptions SET warned_for = ? WHERE tenant_id = ?').run(row.expires_on, row.tenant_id);
    const { to } = alertRecipients(row.tenant_id);
    if (!to.length) {
      // Nowhere to send it is not going to change by the hour.
      mark();
      errors.push({ tenant_id: row.tenant_id, error: 'no reseller support address and no ALERT_EMAIL, so nobody was told' });
      continue;
    }
    const driver = mailer();
    if (!driver.configured) {
      const key = `${row.tenant_id}|${row.expires_on}`;
      if (!said.has(key)) {
        said.add(key);
        errors.push({ tenant_id: row.tenant_id, error: 'no mail transport is configured, so nobody was emailed' });
      }
      continue;
    }
    const message = taxCertificateExpiringEmail({
      account: row.tenant_name,
      certificateNumber: row.certificate_number,
      state: row.issuing_state,
      expiresOn: row.expires_on,
      daysLeft: days,
      covers: CATEGORIES.filter((c) => row[c.column]).map((c) => c.label),
      link: `${(process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '')}/customers`.replace(/^\/customers$/, ''),
      brand: PLATFORM_BRAND,
    });
    try {
      await driver.send({ to: to.join(', '), ...message });
      mark();
      warned.push({ tenant_id: row.tenant_id, name: row.tenant_name, expires_on: row.expires_on, to });
    } catch (err) {
      errors.push({ tenant_id: row.tenant_id, error: String(err?.message ?? err) });
    }
  }
  return { warned, errors };
}
