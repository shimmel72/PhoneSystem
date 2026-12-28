import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { csvRow } from '../lib/csv.js';
import { listAgreements } from './agreements.js';
import { pendingFor, platformZone, statementsFor, statementWithLines } from './reseller-payouts.js';
import { localDate } from './billing.js';
import { zipFiles } from '../lib/zip.js';
import { METHODS, utc } from './reseller-payout-details.js';
import { taxFormsFor, taxFormSummary } from './reseller-tax-forms.js';
import { isWholesale } from './branding.js';

/**
 * The paperwork of the reseller programme: which agreement each reseller
 * signed, the statements of what they are paid, and -- for a wholesale
 * reseller -- the statement of what they owe the platform for their
 * customers each month.
 *
 * Nothing here changes an amount. Payouts are worked out in
 * services/reseller-payouts.js and the invoices in services/billing.js;
 * this only records, reads and prints what those already hold.
 */

// --------------------------------------------------------------- signed ---

/** Which agreement each reseller signed, newest first. */
export function signedAgreements(resellerId) {
  return db
    .prepare('SELECT * FROM reseller_agreements WHERE reseller_id = ? ORDER BY signed_on DESC, id DESC')
    .all(Number(resellerId));
}

export function recordSigned(resellerId, body, by) {
  // What a reseller signs: its reseller agreement, or the master agreement.
  const known = listAgreements().filter((a) => a.audience === 'Reseller' || a.slug === 'master-service-agreement').map((a) => a.slug);
  if (!known.includes(body.agreement)) {
    throw new HttpError(422, 'Validation failed', { agreement: `Choose one of: ${known.join(', ')}` });
  }
  const id = db
    .prepare(
      `INSERT INTO reseller_agreements (reseller_id, agreement, version, signed_on, signed_by, signed_title, notes, recorded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(Number(resellerId), body.agreement, body.version, body.signed_on, body.signed_by, body.signed_title ?? '', body.notes ?? '', by)
    .lastInsertRowid;
  return db.prepare('SELECT * FROM reseller_agreements WHERE id = ?').get(id);
}

// ----------------------------------------------------------- statements ---

const money = (cents) => (Number(cents || 0) / 100).toFixed(2);

/** A payout statement as a spreadsheet. */
export function statementCsv(id) {
  const s = statementWithLines(id);
  return [
    csvRow([`Payout statement ${s.number}`, s.reseller_name, `Period ${s.period}`]),
    csvRow(['Status', s.status, s.paid_at ? `Paid ${s.paid_at} ${s.paid_reference}` : `Due ${s.due_date}`]),
    '',
    csvRow(['Account', 'Invoice', 'Kind', 'Invoice before tax', 'Your buy price', 'Invoice total', 'Collected', 'Earned']),
    ...s.lines.map((l) =>
      csvRow([l.tenant_name, l.invoice_number, l.kind, money(l.retail_cents), money(l.wholesale_cents), money(l.total_cents), money(l.collected_cents), money(l.amount_cents)]),
    ),
    csvRow(['Total', '', '', '', '', '', '', money(s.total_cents)]),
    '',
  ].join('\r\n');
}

/**
 * What a wholesale reseller owes the platform for one month: for each of
 * their customers' invoices issued that month, the wholesale cost of what
 * was on it. The same wholesale figures the invoices already carry, summed;
 * a revenue-share or Co-Op reseller is not billed this way and is refused.
 */
export function wholesaleStatement(resellerId, period) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(period))) {
    throw new HttpError(422, 'Validation failed', { period: 'Choose a month, like 2026-12' });
  }
  const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(Number(resellerId));
  if (!reseller) throw new HttpError(404, 'Reseller not found');
  if (!isWholesale(reseller)) {
    throw new HttpError(
      422,
      `${reseller.name} is not on wholesale terms: the platform bills their customers directly, so there is no wholesale statement.`,
    );
  }
  const lines = db
    .prepare(
      `SELECT i.id, i.number, i.issued_at, i.status, i.subtotal_cents, coalesce(t.name, '') AS tenant_name,
              coalesce((SELECT sum(x.wholesale_cents) FROM invoice_items x WHERE x.invoice_id = i.id), 0) AS wholesale_cents
         FROM invoices i LEFT JOIN tenants t ON t.id = i.tenant_id
        WHERE i.reseller_id = ? AND i.status NOT IN ('draft', 'void') AND substr(i.issued_at, 1, 7) = ?
        ORDER BY i.issued_at, i.id`,
    )
    .all(reseller.id, period)
    .map((l) => ({ ...l, wholesale_cents: Math.round(l.wholesale_cents) }));
  return {
    reseller: { id: reseller.id, name: reseller.name },
    period,
    lines,
    total_cents: lines.reduce((t, l) => t + l.wholesale_cents, 0),
  };
}

export function wholesaleCsv(statement) {
  return [
    csvRow([`Wholesale statement for ${statement.reseller.name}`, `Period ${statement.period}`]),
    '',
    csvRow(['Account', 'Invoice', 'Issued', 'Status', 'Billed to the customer (before tax)', 'Wholesale cost']),
    ...statement.lines.map((l) =>
      csvRow([l.tenant_name, l.number, l.issued_at, l.status, money(l.subtotal_cents), money(l.wholesale_cents)]),
    ),
    csvRow(['Total', '', '', '', '', money(statement.total_cents)]),
    '',
  ].join('\r\n');
}

/**
 * A simple PDF: a title, a few facts and a table. Drawn with the same writer
 * the invoices use, so it needs nothing installed.
 */
export async function tablePdf({ title, facts, columns, rows, total }) {
  const { Doc } = await import('./invoice-pdf.js');
  const doc = new Doc({ footer: (page, pages) => `${title} -- page ${page} of ${pages}` });
  const left = 54;
  const right = 612 - 54;
  doc.text(left, doc.y, title, { size: 16, bold: true });
  doc.y -= 26;
  for (const [k, v] of facts) {
    doc.text(left, doc.y, `${k}: ${v}`, { size: 10 });
    doc.y -= 15;
  }
  doc.y -= 10;
  const widths = columns.map((c) => c.width);
  const xs = [];
  let x = left;
  for (const w of widths) {
    xs.push(x);
    x += w;
  }
  const header = () => {
    columns.forEach((c, i) => doc.text(c.align === 'right' ? xs[i] + widths[i] : xs[i], doc.y, c.label, { size: 8, bold: true, align: c.align ?? 'left' }));
    doc.y -= 6;
    doc.rule(left, doc.y, right);
    doc.y -= 12;
  };
  header();
  for (const row of rows) {
    if (doc.ensure(16)) header();
    columns.forEach((c, i) => {
      let value = String(row[i] ?? '');
      while (value.length > 1 && (c.max && value.length > c.max)) value = `${value.slice(0, c.max - 1)}…`;
      doc.text(c.align === 'right' ? xs[i] + widths[i] : xs[i], doc.y, value, { size: 9, align: c.align ?? 'left' });
    });
    doc.y -= 14;
  }
  doc.rule(left, doc.y + 6, right);
  doc.y -= 8;
  if (total) doc.text(right, doc.y, total, { size: 11, bold: true, align: 'right' });
  return doc.toBuffer({ title });
}

export async function statementPdf(id) {
  const s = statementWithLines(id);
  return tablePdf({
    title: `Payout statement ${s.number}`,
    facts: [
      ['Reseller', s.reseller_name],
      ['Period', s.period],
      ['Status', s.status === 'paid' ? `Paid ${s.paid_at}${s.paid_reference ? ` (${s.paid_reference})` : ''}` : `Due ${s.due_date}`],
    ],
    columns: [
      { label: 'Account', width: 150, max: 30 },
      { label: 'Invoice', width: 90, max: 16 },
      { label: 'Before tax', width: 70, align: 'right' },
      { label: 'Buy price', width: 70, align: 'right' },
      { label: 'Collected', width: 62, align: 'right' },
      { label: 'Earned', width: 62, align: 'right' },
    ],
    rows: s.lines.map((l) => [l.tenant_name, l.invoice_number, `$${money(l.retail_cents)}`, `$${money(l.wholesale_cents)}`, `$${money(l.collected_cents)}`, `$${money(l.amount_cents)}`]),
    total: `Total $${money(s.total_cents)}`,
  });
}

export async function wholesalePdf(statement) {
  return tablePdf({
    title: `Wholesale statement ${statement.period}`,
    facts: [
      ['Reseller', statement.reseller.name],
      ['Period', statement.period],
      ['Invoices', String(statement.lines.length)],
    ],
    columns: [
      { label: 'Account', width: 170, max: 34 },
      { label: 'Invoice', width: 100, max: 18 },
      { label: 'Issued', width: 72 },
      { label: 'Billed (before tax)', width: 80, align: 'right' },
      { label: 'Wholesale', width: 82, align: 'right' },
    ],
    rows: statement.lines.map((l) => [l.tenant_name, l.number, String(l.issued_at).slice(0, 10), `$${money(l.subtotal_cents)}`, `$${money(l.wholesale_cents)}`]),
    total: `Total owed $${money(statement.total_cents)}`,
  });
}

// --------------------------------------------------- what was paid, by year ---

/**
 * What each reseller was paid in a calendar year, for the tax forms the
 * platform sends them: the statements marked paid in it, on the platform's
 * own calendar, and whether there is a form on file to report it with. By
 * the day it was paid, not the month it was earned in. The platform's own
 * direct sales are left out: nobody was paid.
 */
export function paidToResellers(year) {
  const zone = platformZone();
  const rows = new Map();
  for (const s of db
    .prepare(
      `SELECT s.reseller_id, s.total_cents, s.paid_at, r.name FROM reseller_statements s JOIN resellers r ON r.id = s.reseller_id
        WHERE s.status = 'paid' AND s.paid_at IS NOT NULL AND r.house = 0 ORDER BY r.name, s.id`,
    )
    .all()) {
    if (localDate(zone, utc(s.paid_at)).slice(0, 4) !== String(year)) continue;
    if (!rows.has(s.reseller_id)) {
      rows.set(s.reseller_id, { id: s.reseller_id, name: s.name, statements: 0, paid_cents: 0, tax_form: taxFormSummary(s.reseller_id) });
    }
    const row = rows.get(s.reseller_id);
    row.statements += 1;
    row.paid_cents += s.total_cents;
  }
  return [...rows.values()];
}

// -------------------------------------------------- a reseller's own records ---

const csvFile = (columns, rows) => `${[csvRow(columns), ...rows.map((r) => csvRow(columns.map((c) => r[c])))].join('\r\n')}\r\n`;

/**
 * Everything kept about a reseller's side of the business, as a zip of plain
 * files: what they earned and were paid, where payouts are sent and were
 * sent, the tax forms on file and the agreements signed. Account numbers and
 * tax numbers are their last four digits, and the forms themselves are not in
 * it: the file is downloaded to somebody's own computer.
 */
export function resellerExport(resellerId, { now = new Date() } = {}) {
  const id = Number(resellerId);
  const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(id);
  const statements = statementsFor(id);
  const earnings = [
    ...pendingFor(id).lines.map((l) => ({ ...l, statement: '' })),
    ...statements.flatMap((s) => statementWithLines(s.id).lines.map((l) => ({ ...l, statement: s.number }))),
  ];
  const details = db
    .prepare('SELECT * FROM reseller_payout_details WHERE reseller_id = ? ORDER BY id DESC')
    .all(id)
    .map((d) => ({ ...d, method: METHODS[d.method] ?? d.method }));
  const files = [
    ['statements.csv', ['number', 'period', 'total_cents', 'status', 'issued_at', 'due_date', 'paid_at', 'paid_reference'], statements, 'Payout statements. Amounts are in cents.'],
    ['earnings.csv', ['statement', 'created_at', 'kind', 'tenant_name', 'invoice_number', 'retail_cents', 'wholesale_cents', 'total_cents', 'collected_cents', 'amount_cents'], earnings, 'The invoices behind each amount. With no statement: earned and not yet paid out.'],
    ['payout-details.csv', ['set_at', 'set_by', 'method', 'account_name', 'bank_name', 'account_type', 'routing_number', 'account_last4', 'mail_to', 'contact_email', 'hold_until', 'withdrawn_at'], details, 'Where payouts are sent, newest first. The account number is its last four digits.'],
    ['tax-forms.csv', ['kind', 'legal_name', 'id_type', 'tax_id_last4', 'signed_on', 'filename', 'uploaded_by', 'uploaded_at'], taxFormsFor(id), 'Tax forms on file. The tax number is its last four digits, and the forms themselves are not in this download.'],
    ['agreements.csv', ['agreement', 'version', 'signed_on', 'signed_by', 'signed_title', 'recorded_by'], signedAgreements(id), 'The agreements signed.'],
  ];
  const readme = [
    `${reseller.name}: payout records, ${now.toISOString().slice(0, 10)}. Times are UTC.`,
    '',
    ...files.map(([name, , rows, what]) => `${name.padEnd(20)}${what} (${rows.length} rows)`),
    '',
  ].join('\r\n');
  return {
    name: `${String(reseller.slug || `reseller-${id}`).replace(/[^A-Za-z0-9_-]/g, '')}-payout-records-${now.toISOString().slice(0, 10)}.zip`,
    data: zipFiles([{ name: 'README.txt', data: readme }, ...files.map(([name, columns, rows]) => ({ name, data: csvFile(columns, rows) }))], { now }),
  };
}
