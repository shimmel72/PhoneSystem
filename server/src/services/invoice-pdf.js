import { db } from '../db/index.js';
import { brandForTenant } from './branding.js';
import { billingSettings } from './billing-settings.js';
import { invoiceSurcharges } from './billing.js';

/**
 * An invoice as a PDF, written here, without a browser or a library.
 *
 * An invoice is text in a few sizes, some rules and one table, and PDF has
 * carried that since its first version with fonts every reader already has
 * (Helvetica, the standard fourteen). So this writes the file directly:
 * a page or more of text drawn at positions worked out from Helvetica's
 * published character widths, and the cross-reference table a reader needs
 * to find it all. Nothing is embedded and nothing is compressed, which keeps
 * the file a few kilobytes and its words searchable and copyable.
 *
 * What it shows is what the invoice row and its lines say, as they were
 * written when the invoice was made -- never worked out again -- so the PDF
 * and the invoice on the screen cannot disagree about a cent.
 *
 * The standard fonts read one byte a character, in the Windows code page
 * PDF calls WinAnsi. A name with an accent prints as itself; a character the
 * code page does not have (a Chinese name, an emoji) prints as "?", which is
 * the honest limit of not embedding a font.
 */

// ------------------------------------------------------------ the writer ---

// Advance widths, in thousandths of the font size, for the printable ASCII
// range (32-126), from the Helvetica and Helvetica-Bold font metrics.
// prettier-ignore
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
// prettier-ignore
const HELVETICA_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];

// The characters outside ASCII that invoices actually contain -- dashes and
// curly quotes in descriptions -- and where WinAnsi keeps them.
const WIN_ANSI = new Map([
  ['\u2013', 0x96], ['\u2014', 0x97], ['\u2018', 0x91], ['\u2019', 0x92], ['\u201c', 0x93],
  ['\u201d', 0x94], ['\u2022', 0x95], ['\u2026', 0x85], ['\u20ac', 0x80], ['\u2122', 0x99],
]);
const WIDE = new Map([[0x96, 556], [0x97, 1000], [0x91, 222], [0x92, 222], [0x93, 333], [0x94, 333], [0x95, 350], [0x85, 1000], [0x80, 556], [0x99, 1000]]);

/** Text as the bytes the standard fonts read. */
function winAnsi(text) {
  const out = [];
  for (const ch of String(text ?? '').replace(/[\r\n\t]+/g, ' ')) {
    const code = ch.codePointAt(0);
    if (code >= 32 && code <= 126) out.push(code);
    else if (WIN_ANSI.has(ch)) out.push(WIN_ANSI.get(ch));
    else if (code >= 0xa0 && code <= 0xff) out.push(code);
    else out.push(63); // ?
  }
  return out;
}

/** How wide a string is, in points, in one of the two fonts. */
export function textWidth(text, size, bold = false) {
  const table = bold ? HELVETICA_BOLD : HELVETICA;
  let units = 0;
  for (const b of winAnsi(text)) units += b >= 32 && b <= 126 ? table[b - 32] : WIDE.get(b) ?? 556;
  return (units * size) / 1000;
}

/** A PDF string literal: the bytes, with the three that mean something escaped. */
function literal(text) {
  let s = '(';
  for (const b of winAnsi(text)) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) s += `\\${String.fromCharCode(b)}`;
    else if (b > 126) s += `\\${b.toString(8).padStart(3, '0')}`;
    else s += String.fromCharCode(b);
  }
  return `${s})`;
}

/** Splits text into lines no wider than `width`, breaking at spaces where it can. */
export function wrap(text, width, size, bold = false) {
  const lines = [];
  for (const para of String(text ?? '').split(/\r?\n/)) {
    const words = para.split(/\s+/).filter(Boolean);
    if (!words.length) {
      lines.push('');
      continue;
    }
    let line = '';
    for (let word of words) {
      // A word longer than the whole line (a long reference, an IBAN) is cut.
      while (textWidth(word, size, bold) > width) {
        let cut = word.length - 1;
        while (cut > 1 && textWidth(word.slice(0, cut), size, bold) > width) cut--;
        if (line) lines.push(line);
        lines.push(word.slice(0, cut));
        line = '';
        word = word.slice(cut);
      }
      const next = line ? `${line} ${word}` : word;
      if (textWidth(next, size, bold) <= width) line = next;
      else {
        lines.push(line);
        line = word;
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}

const PAGE_W = 612; // US Letter, in points
const PAGE_H = 792;
const MARGIN = 54;

/**
 * Pages of drawing, and the file they make. `text` and `rule` add to the
 * current page; `ensure` starts a new one when what comes next will not fit.
 */
class Doc {
  constructor({ footer = () => '' } = {}) {
    this.pages = [];
    this.footer = footer;
    this.newPage();
  }

  newPage() {
    this.ops = [];
    this.pages.push(this.ops);
    this.y = PAGE_H - MARGIN;
  }

  ensure(height) {
    if (this.y - height < MARGIN + 24) {
      this.newPage();
      return true;
    }
    return false;
  }

  text(x, y, value, { size = 10, bold = false, align = 'left', gray = 0 } = {}) {
    const w = textWidth(value, size, bold);
    const left = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
    this.ops.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${gray ? `${gray} g ` : ''}${left.toFixed(2)} ${y.toFixed(2)} Td ${literal(value)} Tj ET${gray ? ' 0 g' : ''}`);
  }

  rule(x1, y, x2, { width = 0.5, gray = 0.75 } = {}) {
    this.ops.push(`${gray} G ${width} w ${x1.toFixed(2)} ${y.toFixed(2)} m ${x2.toFixed(2)} ${y.toFixed(2)} l S 0 G`);
  }

  band(x, y, w, h, rgb) {
    this.ops.push(`${rgb.map((c) => c.toFixed(3)).join(' ')} rg ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f 0 g`);
  }

  /** The finished file. */
  toBuffer({ title = '' } = {}) {
    const objects = [];
    const add = (body) => objects.push(body) && objects.length;
    const catalog = add('');
    const pagesObj = add('');
    const font1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const font2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    const kids = [];
    this.pages.forEach((ops, i) => {
      const footer = this.footer(i + 1, this.pages.length);
      const all = footer
        ? [...ops, `BT /F1 8 Tf 0.45 g ${MARGIN} ${MARGIN - 20} Td ${literal(footer)} Tj ET 0 g`]
        : ops;
      const stream = Buffer.from(all.join('\n'), 'latin1');
      const content = add(`<< /Length ${stream.length} >>\nstream\n${stream.toString('latin1')}\nendstream`);
      kids.push(
        add(
          `<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] ` +
            `/Resources << /Font << /F1 ${font1} 0 R /F2 ${font2} 0 R >> >> /Contents ${content} 0 R >>`,
        ),
      );
    });
    objects[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
    objects[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
    const info = add(`<< /Title ${literal(title)} /Producer (Billing) >>`);

    let body = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
    const offsets = [];
    objects.forEach((o, i) => {
      offsets.push(Buffer.byteLength(body, 'latin1'));
      body += `${i + 1} 0 obj\n${o}\nendobj\n`;
    });
    const xref = Buffer.byteLength(body, 'latin1');
    body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const off of offsets) body += `${String(off).padStart(10, '0')} 00000 n \n`;
    body += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(body, 'latin1');
  }
}

// ------------------------------------------------------------ the invoice ---

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** 2026-03-10 -> March 10, 2026 */
function longDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ''));
  return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}` : '';
}

/** Whole cents as dollars, with the minus sign in front. */
export function dollars(cents) {
  const c = Math.round(Number(cents) || 0);
  const abs = (Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${c < 0 ? '-' : ''}$${abs}`;
}

const quantity = (q) => (Number.isInteger(Number(q)) ? String(Number(q)) : Number(q).toFixed(2));

/** '#0f766e' -> a pale tint of it, for the band behind the table's heading. */
function tint(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex ?? '').trim());
  const rgb = m ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16) / 255) : [0.31, 0.27, 0.9];
  return rgb.map((c) => 1 - (1 - c) * 0.12);
}

/**
 * Everything the PDF prints, gathered from the database. Separate from the
 * drawing so a test (and the email) can read the same facts.
 */
export function invoicePdfFacts(invoiceId) {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(Number(invoiceId));
  if (!invoice) return null;
  const items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY id').all(invoice.id);
  const surcharges = invoiceSurcharges(invoice.id);
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(invoice.tenant_id) ?? {};
  const paid = db
    .prepare(`SELECT coalesce(sum(amount_cents), 0) AS n FROM payments WHERE invoice_id = ? AND status = 'succeeded'`)
    .get(invoice.id).n;
  const { brand } = brandForTenant(invoice.tenant_id);
  const billTo = tenant.billing_email
    || db
      .prepare(`SELECT email FROM users WHERE tenant_id = ? AND role = 'customer_admin' AND status = 'active' ORDER BY id LIMIT 1`)
      .get(invoice.tenant_id)?.email
    || '';
  return {
    invoice,
    items,
    surcharges,
    tenant,
    brand,
    bill_to_email: billTo,
    paid_cents: Math.round(paid),
    balance_cents: ['void', 'draft'].includes(invoice.status) ? 0 : Math.max(0, invoice.total_cents - Math.round(paid)),
    remittance: remittanceFor(brand),
  };
}

/**
 * The words on how to pay, for an account billed under this brand.
 *
 * The platform's own, only where the platform is the one billing. A
 * wholesale reseller's customers pay that reseller, and printing the
 * platform's bank details on their invoice would send their money to the
 * wrong company -- so theirs say who to ask instead.
 */
export function remittanceFor(brand) {
  if (brand?.platform) return billingSettings().remittance.trim();
  const contact = [brand?.support_email, brand?.support_phone].filter(Boolean).join(' or ');
  return contact ? `To pay, or with any question about this invoice, contact ${brand.name} at ${contact}.` : '';
}

/** The invoice as a PDF: `{ filename, content, contentType }`, ready to attach or download. */
export function invoicePdf(invoiceId) {
  const facts = invoicePdfFacts(invoiceId);
  if (!facts) return null;
  const { invoice, items, surcharges, tenant, brand } = facts;
  const right = PAGE_W - MARGIN;
  const doc = new Doc({ footer: (n, of) => `Invoice ${invoice.number}${of > 1 ? ` - page ${n} of ${of}` : ''}` });

  // Who is billing, and what this is.
  doc.text(MARGIN, doc.y - 18, brand.name, { size: 18, bold: true });
  doc.text(right, doc.y - 20, invoice.status === 'draft' ? 'DRAFT INVOICE' : 'INVOICE', { size: 20, bold: true, align: 'right' });
  let left = doc.y - 36;
  for (const line of [brand.support_email, brand.support_phone].filter(Boolean)) {
    doc.text(MARGIN, left, line, { size: 9, gray: 0.4 });
    left -= 12;
  }
  let at = doc.y - 40;
  const facts2 = [
    ['Invoice', invoice.number],
    ['Issued', longDate(invoice.issued_at)],
    ['Service period', `${longDate(invoice.period_start)} to ${longDate(invoice.period_end)}`],
    ['Due', longDate(invoice.due_date)],
  ];
  for (const [label, value] of facts2) {
    doc.text(right - 250, at, `${label}:`, { size: 9, gray: 0.4 });
    doc.text(right, at, value, { size: 9, align: 'right' });
    at -= 13;
  }

  // Who it is for.
  let y = Math.min(left, at) - 18;
  doc.text(MARGIN, y, 'Bill to', { size: 9, bold: true, gray: 0.4 });
  y -= 14;
  for (const line of [tenant.name, ...wrap(tenant.address, 260, 10), facts.bill_to_email].filter(Boolean)) {
    doc.text(MARGIN, y, line, { size: 10 });
    y -= 13;
  }
  doc.y = y - 14;

  // The lines, as the invoice carries them.
  const cols = { qty: right - 190, unit: right - 100, amount: right };
  const heading = () => {
    doc.band(MARGIN - 4, doc.y - 6, right - MARGIN + 8, 20, tint(brand.color));
    doc.text(MARGIN, doc.y, 'Description', { size: 9, bold: true });
    doc.text(cols.qty, doc.y, 'Qty', { size: 9, bold: true, align: 'right' });
    doc.text(cols.unit, doc.y, 'Unit price', { size: 9, bold: true, align: 'right' });
    doc.text(cols.amount, doc.y, 'Amount', { size: 9, bold: true, align: 'right' });
    doc.y -= 22;
  };
  heading();
  for (const item of items) {
    const lines = wrap(item.description, cols.qty - MARGIN - 50, 10);
    if (doc.ensure(lines.length * 13 + 6)) heading();
    doc.text(cols.qty, doc.y, quantity(item.quantity), { size: 10, align: 'right' });
    doc.text(cols.unit, doc.y, dollars(item.unit_cents), { size: 10, align: 'right' });
    doc.text(cols.amount, doc.y, dollars(item.amount_cents), { size: 10, align: 'right' });
    for (const line of lines) {
      doc.text(MARGIN, doc.y, line, { size: 10 });
      doc.y -= 13;
    }
    doc.rule(MARGIN, doc.y + 6, right, { gray: 0.88 });
    doc.y -= 6;
  }

  // The totals, from the invoice row: what it says it is for, not a sum done
  // again here.
  const totals = [['Subtotal', dollars(invoice.subtotal_cents), false]];
  if (surcharges.length) {
    totals.push(['Taxes and surcharges', '', false]);
    for (const s of surcharges) totals.push([`   ${s.name}${s.jurisdiction ? ` (${s.jurisdiction})` : ''}`, dollars(s.amount_cents), false, true]);
    totals.push(['Total taxes and surcharges', dollars(invoice.tax_cents), false]);
  } else {
    totals.push(['Taxes and surcharges', dollars(invoice.tax_cents), false]);
  }
  totals.push(['Total', dollars(invoice.total_cents), true]);
  if (facts.paid_cents) totals.push(['Paid', dollars(-facts.paid_cents), false]);
  if (!['void', 'draft'].includes(invoice.status)) totals.push(['Balance due', dollars(facts.balance_cents), true]);

  doc.ensure(totals.length * 15 + 10);
  doc.y -= 6;
  for (const [label, value, bold, small] of totals) {
    if (doc.ensure(15)) doc.y -= 4;
    if (bold) doc.rule(cols.qty - 60, doc.y + 11, right, { gray: 0.6 });
    doc.text(cols.unit, doc.y, label, { size: small ? 8 : 10, bold, align: 'right', gray: small ? 0.35 : 0 });
    if (value) doc.text(cols.amount, doc.y, value, { size: small ? 8 : 10, bold, align: 'right', gray: small ? 0.35 : 0 });
    doc.y -= small ? 11 : 15;
  }
  const stamp = { paid: 'PAID', void: 'VOID - NOTHING IS OWED ON THIS INVOICE' }[invoice.status];
  if (stamp) {
    doc.y -= 6;
    doc.text(right, doc.y, stamp, { size: 12, bold: true, align: 'right', gray: 0.3 });
    doc.y -= 16;
  }

  // Tax left off under an exemption certificate, said on the bill: the
  // customer's auditor and the state's both read it here. Nothing for an
  // invoice made without one.
  if (invoice.tax_exemption) {
    const lines = wrap(invoice.tax_exemption, right - MARGIN, 9);
    doc.y -= 8;
    if (doc.ensure(lines.length * 12 + 6)) doc.y -= 4;
    for (const line of lines) {
      doc.text(MARGIN, doc.y, line, { size: 9, gray: 0.35 });
      doc.y -= 12;
    }
  }

  // How to pay.
  const remit = facts.remittance;
  if (remit && invoice.status !== 'void' && invoice.status !== 'paid') {
    const lines = wrap(remit, right - MARGIN, 10);
    doc.y -= 14;
    if (doc.ensure(lines.length * 13 + 30)) doc.y -= 4;
    doc.text(MARGIN, doc.y, 'How to pay', { size: 11, bold: true });
    doc.y -= 16;
    for (const line of lines) {
      if (doc.ensure(13)) doc.y -= 4;
      doc.text(MARGIN, doc.y, line, { size: 10 });
      doc.y -= 13;
    }
    doc.y -= 4;
    doc.text(MARGIN, doc.y, `Please quote ${invoice.number} with your payment.`, { size: 9, gray: 0.4 });
  }

  return {
    filename: `${invoice.number}.pdf`,
    content: doc.toBuffer({ title: `Invoice ${invoice.number}` }),
    contentType: 'application/pdf',
  };
}

// The page writer, for other one-page documents (reseller statements) that
// want the same fonts and layout without a second PDF writer.
export { Doc };
