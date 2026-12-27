import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { allMail } from './helpers/mail.js';

/**
 * Chasing what is owed: the invoice PDF, reminders, the late fee, restricted
 * calling and bounces.
 *
 * The promise to the live server comes first: with the settings as they
 * ship, the hourly runs send nobody anything, add no fee and restrict
 * nobody, however late an invoice is. Then each switch, one at a time --
 * that it does its one thing once, stops when the money arrives, and that
 * a restricted account can still reach 911, 933, 988 and 711.
 */

let db;
let b;
let pay;
let coll;
let settings;
let pdf;
let ast;
let acct;
let outbox;

const DAY = 86_400_000;
const at = (iso) => new Date(`${iso}T15:00:00Z`);
const mailTo = (address) => allMail(outbox).filter((m) => String(m.headers.to).includes(address));
const tenantRow = (id) => db.prepare('SELECT * FROM tenants WHERE id = ?').get(id);
const notices = (invoiceId, kind) =>
  db.prepare('SELECT * FROM billing_notices WHERE invoice_id = ? AND kind = ? ORDER BY step').all(invoiceId, kind);

let nextId = 300;
/** An account with two seats and an invoice the automatic run made, due 2027-02-05. */
function owing({ reseller = 1, email = true, issued = '2027-01-05' } = {}) {
  const id = nextId++;
  db.prepare(
    `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone,service_start,billing_email)
     VALUES (?,?,?,?,?,'UTC','2027-01-05',?)`,
  ).run(id, reseller, `Acct ${id}`, `acct-${id}`, `a${id}.x`, email ? `billing@a${id}.x` : '');
  for (let i = 0; i < 2; i++) {
    db.prepare(
      `INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind)
       VALUES (?,?,'x','customer_user',?,?,1,'phone')`,
    ).run(`u${i}@a${id}.x`, `U${i}`, reseller, id);
  }
  const invoice = b.generateInvoice(id, '2027-01-05', { origin: 'auto' });
  db.prepare('UPDATE invoices SET issued_at = ? WHERE id = ?').run(issued, invoice.id);
  return { tenantId: id, invoice: db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoice.id) };
}

/** Puts the settings back to how they ship. */
function shipped() {
  db.prepare('DELETE FROM billing_settings').run();
}

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collections-'));
  outbox = path.join(dir, 'outbox');
  Object.assign(process.env, {
    DB_PATH: path.join(dir, 'test.db'),
    PUBLIC_BASE_URL: 'https://portal.test',
    MAIL_DRIVER: 'file',
    MAIL_OUTBOX: outbox,
    AUDIT_LOG_FILE: 'off',
    AUTO_APPLY: 'off',
    ASTERISK_SOUNDS_DIR: path.join(dir, 'sounds'),
  });
  delete process.env.PAYMENT_PROVIDER;
  delete process.env.INVOICE_EMAILS;
  const dbmod = await import('../src/db/index.js');
  db = dbmod.db;
  dbmod.migrate();
  b = await import('../src/services/billing.js');
  pay = await import('../src/services/payments.js');
  coll = await import('../src/services/collections.js');
  settings = await import('../src/services/billing-settings.js');
  pdf = await import('../src/services/invoice-pdf.js');
  ast = await import('../src/services/asterisk.js');
  acct = await import('../src/services/account-billing.js');

  const coop = db.prepare("SELECT id FROM reseller_plans WHERE model = 'coop'").get().id;
  const markup = db.prepare("SELECT id FROM reseller_plans WHERE model = 'markup'").get()?.id ?? null;
  const revshare = db.prepare("SELECT id FROM reseller_plans WHERE model = 'revshare'").get().id;
  // Revenue share: the platform bills these accounts under its own name.
  db.prepare("INSERT INTO resellers (id,name,slug,reseller_plan_id) VALUES (1,'House','house',?)").run(revshare);
  db.prepare("INSERT INTO resellers (id,name,slug,reseller_plan_id,coop_since) VALUES (2,'Coop R','coopr',?,'2020-01-01')").run(coop);
  db.prepare(
    `INSERT INTO resellers (id,name,slug,reseller_plan_id,brand_name,support_email) VALUES (3,'Wholesale R','wsr',?,'Northwind Voice','help@northwind.example')`,
  ).run(markup);
  db.prepare(
    `INSERT INTO plans (id,name,description,monthly_price_cents,wholesale_price_cents,max_extensions,status)
     VALUES (1,'Business','',2995,1800,3,'active')`,
  ).run();
});

describe('as the settings ship', () => {
  test('every switch is off, and the remittance words are empty', () => {
    const s = settings.billingSettings();
    for (const key of ['invoice_emails', 'reminders', 'late_fee', 'auto_restrict']) assert.equal(s[key], false, key);
    assert.equal(s.remittance, '');
    assert.deepEqual(s.reminder_days, [3, 10, 20]);
    assert.equal(pay.invoiceEmailsOn(), false);
  });

  test('nothing is sent, charged or restricted however late an invoice is', async () => {
    const { tenantId, invoice } = owing();
    for (const day of ['2027-02-06', '2027-02-20', '2027-03-20', '2027-06-01']) {
      b.markOverdueInvoices(day);
      await pay.runCollections({ now: at(day) });
      const out = await coll.runDunning({ now: at(day) });
      assert.deepEqual(
        [out.reminded, out.fees, out.notices, out.restricted, out.lifted, out.errors].map((x) => x.length),
        [0, 0, 0, 0, 0, 0],
      );
    }
    assert.equal(allMail(outbox).length, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM billing_charges').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM billing_notices').get().n, 0);
    assert.equal(tenantRow(tenantId).calling_restricted, 0);
    // And the invoice email is what it always was: no PDF, no payment words.
    process.env.INVOICE_EMAILS = 'true';
    try {
      await pay.sendInvoice(invoice.id);
    } finally {
      delete process.env.INVOICE_EMAILS;
    }
    const [mail] = mailTo(`billing@a${tenantId}.x`);
    assert.ok(mail);
    assert.doesNotMatch(mail.raw, /application\/pdf/);
    assert.doesNotMatch(mail.text, /How to pay/);
  });

  test('a stored value that makes no sense reads as the default, which does nothing', () => {
    db.prepare("INSERT INTO billing_settings (key, value) VALUES ('reminders', 'true'), ('late_fee_cents', '\"lots\"'), ('reminder_days', '{\"x\":1}')").run();
    try {
      const s = settings.billingSettings();
      // On with no day it was turned on is not on: there is no telling which invoices it is for.
      assert.equal(s.reminders, false);
      assert.equal(s.late_fee_cents, 0);
      assert.deepEqual(s.reminder_days, [3, 10, 20]);
    } finally {
      shipped();
    }
  });
});

describe('the invoice PDF', () => {
  test('is a well-formed PDF that carries the invoice row’s own totals and lines', () => {
    const { invoice } = owing();
    const file = pdf.invoicePdf(invoice.id);
    assert.equal(file.filename, `${invoice.number}.pdf`);
    assert.equal(file.contentType, 'application/pdf');
    const raw = file.content.toString('latin1');
    assert.match(raw, /^%PDF-1\.4/);
    assert.match(raw, /%%EOF\n$/);
    // The cross-reference table points at every object it lists.
    const xref = Number(/startxref\n(\d+)\n/.exec(raw)[1]);
    assert.equal(raw.slice(xref, xref + 4), 'xref');
    const entries = [...raw.slice(xref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    assert.ok(entries.length >= 6);
    entries.forEach((off, i) => assert.equal(raw.slice(off, off + `${i + 1} 0 obj`.length), `${i + 1} 0 obj`));
    // What it prints is the invoice as it was written.
    assert.ok(raw.includes(`(${invoice.number})`));
    assert.ok(raw.includes(`(${pdf.dollars(invoice.subtotal_cents)})`));
    assert.ok(raw.includes(`(${pdf.dollars(invoice.tax_cents)})`));
    assert.ok(raw.includes(`(${pdf.dollars(invoice.total_cents)})`));
    assert.ok(raw.includes('(Business - 2 users, all inclusive)'));
    assert.equal(invoice.total_cents, invoice.subtotal_cents + invoice.tax_cents);
  });

  test('prints the platform’s payment words only where the platform bills, and a wholesale reseller’s contact otherwise', () => {
    settings.saveBillingSettings({ remittance: 'Pay Example LLC (routing 000) — reference your invoice' });
    try {
      const ours = owing();
      const raw = pdf.invoicePdf(ours.invoice.id).content.toString('latin1');
      assert.ok(raw.includes('(How to pay)'));
      // Parentheses escaped, the dash in the code page the fonts read.
      assert.ok(raw.includes('(Pay Example LLC \\(routing 000\\) \\227 reference your invoice)'), raw.slice(raw.indexOf('How to pay'), raw.indexOf('How to pay') + 300));

      const theirs = owing({ reseller: 3 });
      const wraw = pdf.invoicePdf(theirs.invoice.id).content.toString('latin1');
      assert.ok(!wraw.includes('Pay Example LLC'), 'the platform’s bank details on a wholesale reseller’s invoice');
      assert.ok(wraw.includes('(Northwind Voice)'));
      assert.ok(wraw.includes('help@northwind.example'));
    } finally {
      shipped();
    }
  });

  test('is attached to the invoice email, with the payment words, once "Email invoices with a PDF" is on', async () => {
    settings.saveBillingSettings({ invoice_emails: true, remittance: 'Cheques to Example LLC.' }, { today: '2027-01-01' });
    try {
      const { tenantId, invoice } = owing();
      const out = await pay.runCollections({ now: at('2027-01-06') });
      assert.ok(out.emailed.some((e) => e.invoice_id === invoice.id), JSON.stringify(out));
      const [mail] = mailTo(`billing@a${tenantId}.x`);
      assert.match(mail.raw, /Content-Type: application\/pdf; name=INV-/i);
      assert.match(mail.raw, new RegExp(`filename=${invoice.number}\\.pdf`));
      assert.match(mail.text, /How to pay:\nCheques to Example LLC\./);
      assert.match(mail.text, new RegExp(`attached as ${invoice.number}\\.pdf`));
      // The attachment is the same PDF the download gives.
      const body = mail.raw.split(/filename=.*\.pdf\r?\n\r?\n/)[1].split(/\r?\n--/)[0].replace(/\s+/g, '');
      assert.ok(Buffer.from(body, 'base64').toString('latin1').startsWith('%PDF-1.4'));
    } finally {
      shipped();
    }
  });

  test('turning invoice emails on does not send every bill already out', async () => {
    const { tenantId } = owing({ issued: '2026-12-01' });
    settings.saveBillingSettings({ invoice_emails: true }, { today: '2027-01-01' });
    try {
      await pay.runCollections({ now: at('2027-01-06') });
      assert.equal(mailTo(`billing@a${tenantId}.x`).length, 0);
    } finally {
      shipped();
    }
  });
});

describe('reminders', () => {
  test('each is sent once, on its day, and a missed one is not sent late', async () => {
    settings.saveBillingSettings({ reminders: true }, { today: '2027-01-01' });
    try {
      const { tenantId, invoice } = owing();
      const run = (day) => coll.runDunning({ now: at(day) });
      for (const day of ['2027-02-05', '2027-02-07']) await run(day); // due day, and 2 days late
      assert.equal(mailTo(`billing@a${tenantId}.x`).length, 0);
      await run('2027-02-08'); // 3 days
      await run('2027-02-08');
      await run('2027-02-09');
      assert.deepEqual(notices(invoice.id, 'reminder').map((n) => n.step), [3]);
      const first = mailTo(`billing@a${tenantId}.x`);
      assert.equal(first.length, 1);
      assert.match(first[0].subject, new RegExp(`Reminder: invoice ${invoice.number}`));
      assert.match(first[0].text, /3 days past due/);
      assert.match(first[0].raw, /application\/pdf/);
      // 10 days is skipped by a server that was down; 25 days sends the 20-day one only.
      await run('2027-03-02');
      await run('2027-03-03');
      assert.deepEqual(notices(invoice.id, 'reminder').map((n) => n.step), [3, 20]);
      assert.equal(mailTo(`billing@a${tenantId}.x`).length, 2);
    } finally {
      shipped();
    }
  });

  test('stop once the invoice is paid, once credit covers it, and once the account is cancelled', async () => {
    settings.saveBillingSettings({ reminders: true }, { today: '2027-01-01' });
    try {
      const paid = owing();
      b.payInvoice(paid.invoice.id, { method: 'check', reference: '1001' });
      const credited = owing();
      acct.issueCredit(credited.tenantId, { amountCents: credited.invoice.total_cents, reason: 'Outage' });
      const cancelled = owing();
      db.prepare("UPDATE tenants SET status = 'cancelled', cancelled_on = '2027-02-01' WHERE id = ?").run(cancelled.tenantId);
      const older = owing({ issued: '2026-12-31' });

      await coll.runDunning({ now: at('2027-02-16') });
      for (const t of [paid, credited, cancelled, older]) {
        assert.equal(mailTo(`billing@a${t.tenantId}.x`).length, 0, `account ${t.tenantId}`);
        assert.equal(notices(t.invoice.id, 'reminder').length, 0);
      }
    } finally {
      shipped();
    }
  });

  test('an account with nobody to write to is noted once, and mail that is not set up is waited for', async () => {
    settings.saveBillingSettings({ reminders: true }, { today: '2027-01-01' });
    try {
      const { invoice } = owing({ email: false });
      process.env.MAIL_DRIVER = 'none';
      try {
        await coll.runDunning({ now: at('2027-02-09') });
      } finally {
        process.env.MAIL_DRIVER = 'file';
      }
      assert.equal(notices(invoice.id, 'reminder').length, 0, 'nothing recorded while mail is off');
      await coll.runDunning({ now: at('2027-02-09') });
      await coll.runDunning({ now: at('2027-02-09') });
      const [n] = notices(invoice.id, 'reminder');
      assert.equal(n.sent, 0);
      assert.equal(n.detail, 'no billing address');
      assert.equal(notices(invoice.id, 'reminder').length, 1);
    } finally {
      shipped();
    }
  });
});

describe('reminders when runs overlap or mail fails', () => {
  let smtp;
  before(async () => {
    smtp = await rejectingSmtp('dead@');
  });
  after(() => smtp.close());

  const viaSmtp = async (fn) => {
    Object.assign(process.env, { MAIL_DRIVER: 'smtp', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false' });
    try {
      return await fn();
    } finally {
      process.env.MAIL_DRIVER = 'file';
      delete process.env.SMTP_HOST;
      delete process.env.SMTP_PORT;
      delete process.env.SMTP_SECURE;
    }
  };

  test('two runs at once send each reminder once: counted in the outbox, not in the table', async () => {
    settings.saveBillingSettings({ reminders: true, auto_restrict: true, restrict_notice_days: 3 }, { today: '2027-01-01' });
    try {
      const accounts = [owing(), owing(), owing()];
      // A second copy of the module is a second process as far as the
      // in-process guard is concerned: only the claimed row stands between
      // the two of them and the same email twice.
      const other = await import('../src/services/collections.js?second-process');
      await Promise.all([coll.runDunning({ now: at('2027-02-09') }), other.runDunning({ now: at('2027-02-09') })]);
      for (const { tenantId, invoice } of accounts) {
        const mail = mailTo(`billing@a${tenantId}.x`);
        assert.equal(mail.filter((m) => /^Reminder:/.test(m.subject)).length, 1, `reminders to account ${tenantId}`);
        assert.equal(mail.filter((m) => /Final notice/.test(m.subject)).length, 1, `notices to account ${tenantId}`);
        const [reminder] = notices(invoice.id, 'reminder');
        assert.equal(reminder.sent, 1);
        assert.equal(reminder.sent_to, `billing@a${tenantId}.x`);
        assert.equal(reminder.detail, '');
        const [notice] = notices(invoice.id, 'restrict_notice');
        assert.equal(notice.sent, 1);
        assert.match(notice.detail, /^restrict on 2027-02-16$/);
      }
    } finally {
      shipped();
    }
  });

  test('a run that starts while one is going returns at once and sends nothing', async () => {
    settings.saveBillingSettings({ reminders: true }, { today: '2027-01-01' });
    try {
      const { tenantId } = owing();
      const [first, second] = await Promise.all([coll.runDunning({ now: at('2027-02-09') }), coll.runDunning({ now: at('2027-02-09') })]);
      assert.equal(second.busy, true);
      assert.equal(second.reminded.length, 0);
      assert.ok(first.reminded.length >= 1);
      assert.equal(mailTo(`billing@a${tenantId}.x`).length, 1);
      // And the guard is let go: the next run is a real one.
      const third = await coll.runDunning({ now: at('2027-02-09') });
      assert.equal(third.busy, undefined);
    } finally {
      shipped();
    }
  });

  test('a mail server refusing every message uses up nothing: the reminder and the notice go once it is fixed', async () => {
    settings.saveBillingSettings({ reminders: true, auto_restrict: true, restrict_notice_days: 3, restrict_grace_days: 7 }, { today: '2027-01-01' });
    try {
      const { tenantId, invoice } = owing();
      // 554 for the whole message: the server's fault (an unverified sending
      // domain, say), permanent by its code but nothing to do with the address.
      smtp.refuseAll = true;
      let out;
      try {
        out = await viaSmtp(() => coll.runDunning({ now: at('2027-02-09') }));
      } finally {
        smtp.refuseAll = false;
      }
      assert.ok(out.held.some((h) => h.invoice_id === invoice.id && h.kind === 'reminder' && /554/.test(h.reason)), JSON.stringify(out.held));
      assert.equal(notices(invoice.id, 'reminder').length, 0);
      assert.equal(notices(invoice.id, 'restrict_notice').length, 0);
      assert.equal(db.prepare('SELECT count(*) AS n FROM mail_bounces WHERE tenant_id = ?').get(tenantId).n, 0);
      // Fixed by the next day: the 3-day reminder and the notice still go.
      await coll.runDunning({ now: at('2027-02-10') });
      assert.deepEqual(notices(invoice.id, 'reminder').map((n) => [n.step, n.sent]), [[3, 1]]);
      const [notice] = notices(invoice.id, 'restrict_notice');
      assert.equal(notice.sent, 1);
      // So the restriction still follows, counted from the day it went.
      await coll.runDunning({ now: at('2027-02-17') });
      assert.equal(tenantRow(tenantId).calling_restricted, 1);
      coll.liftRestriction(tenantId);
    } finally {
      shipped();
    }
  });

  test('an address the mail server refuses by name is final: noted once, not tried every hour', async () => {
    settings.saveBillingSettings({ reminders: true }, { today: '2027-01-01' });
    try {
      const { tenantId, invoice } = owing();
      db.prepare("UPDATE tenants SET billing_email = 'dead@gone.example' WHERE id = ?").run(tenantId);
      await viaSmtp(async () => {
        await coll.runDunning({ now: at('2027-02-09') });
        await coll.runDunning({ now: at('2027-02-09') });
      });
      const rows = notices(invoice.id, 'reminder');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].sent, 0);
      assert.match(rows[0].detail, /550/);
    } finally {
      shipped();
    }
  });
});

describe('the late fee', () => {
  test('is added once per invoice, as a pending untaxed charge on the next bill', async () => {
    settings.saveBillingSettings({ late_fee: true, late_fee_cents: 1500, late_fee_days: 15 }, { today: '2027-01-01' });
    try {
      const { tenantId, invoice } = owing();
      await coll.runDunning({ now: at('2027-02-19') }); // 14 days
      assert.equal(acct.pendingCharges(tenantId).length, 0);
      for (const day of ['2027-02-20', '2027-02-20', '2027-03-01']) await coll.runDunning({ now: at(day) });
      const charges = acct.pendingCharges(tenantId);
      assert.equal(charges.length, 1);
      assert.equal(charges[0].unit_cents, 1500);
      assert.equal(charges[0].taxable, 0);
      assert.match(charges[0].description, new RegExp(`Late fee: invoice ${invoice.number}`));
      // The platform's own account: the fee is the platform's.
      assert.equal(charges[0].wholesale_cents, 1500);
      // Removing it by hand is final: it is not put back.
      acct.removeCharge(charges[0].id);
      await coll.runDunning({ now: at('2027-03-02') });
      assert.equal(acct.pendingCharges(tenantId).length, 0);
      // Nothing was emailed: reminders are a separate switch.
      assert.equal(mailTo(`billing@a${tenantId}.x`).length, 0);
    } finally {
      shipped();
    }
  });

  test('a percentage is of what is still owed, and a wholesale reseller keeps the whole fee', async () => {
    settings.saveBillingSettings({ late_fee: true, late_fee_kind: 'percent', late_fee_pct: 1.5, late_fee_days: 10 }, { today: '2027-01-01' });
    try {
      const ours = owing();
      b.payInvoice(ours.invoice.id, { amountCents: 1000, method: 'check' });
      const theirs = owing({ reseller: 3 });
      await coll.runDunning({ now: at('2027-02-15') });
      const [fee] = acct.pendingCharges(ours.tenantId);
      assert.equal(fee.unit_cents, Math.round(((ours.invoice.total_cents - 1000) * 1.5) / 100));
      const [theirFee] = acct.pendingCharges(theirs.tenantId);
      assert.equal(theirFee.wholesale_cents, 0);
      // And it goes on the next invoice like any charge, outside the tax.
      const next = b.generateInvoice(ours.tenantId, '2027-02-05', { origin: 'auto' });
      const line = db.prepare(`SELECT * FROM invoice_items WHERE invoice_id = ? AND kind = 'onetime'`).get(next.id);
      assert.equal(line.amount_cents, fee.unit_cents);
    } finally {
      shipped();
    }
  });
});

describe('restricted calling', () => {
  const exten = (plan, ex) => {
    const lines = plan.split('\n');
    const i = lines.findIndex((l) => l.startsWith(`exten => ${ex},1,`));
    if (i < 0) return null;
    let j = i + 1;
    while (j < lines.length && lines[j].startsWith(' same => ')) j++;
    return lines.slice(i, j).join('\n');
  };
  const scrub = (text) => text.split('\n').filter((l) => !/^; generated /.test(l)).join('\n');

  test('a restricted account cannot dial an outside number, but 911, 933, 988 and 711 are exactly as they were', () => {
    const { tenantId } = owing();
    const before = scrub(ast.renderDialplan(tenantId));
    coll.liftRestriction(tenantId);
    db.prepare("UPDATE tenants SET calling_restricted = 1, restricted_by = 'x' WHERE id = ?").run(tenantId);
    const during = scrub(ast.renderDialplan(tenantId));
    for (const ex of ['911', '933', '988', '711']) {
      assert.ok(exten(before, ex), `${ex} is in the plan`);
      assert.equal(exten(during, ex), exten(before, ex), `${ex} changed`);
      assert.doesNotMatch(exten(during, ex), /restricted/);
    }
    const outside = ['_NXXNXXXXXX', '_1NXXNXXXXXX', '_011.', '_+.'];
    // With *67 in front it is refused by the entry for the number itself.
    const hidden = outside.map((ex) => `_*67${ex.slice(1)}`);
    for (const ex of hidden) {
      assert.match(exten(before, ex), /Goto\(outbound,/);
      assert.equal(exten(during, ex).trim(), `exten => ${ex},1,Goto(\${EXTEN:3},1)`);
    }
    for (const ex of outside) {
      assert.match(exten(before, ex), /Goto\(outbound,/);
      const refused = exten(during, ex);
      assert.match(refused, /calling is restricted/);
      assert.doesNotMatch(refused, /Goto\(outbound|Dial\(/);
      assert.match(refused, /Playback\(cannot-complete-as-dialed,noanswer\)/);
      assert.match(refused, /Hangup\(21\)/);
    }
    // Everything but the outside patterns is the same plan.
    const strip = (plan) => [...outside, ...hidden].reduce((p, ex) => p.replace(exten(p, ex), ''), plan).replace(/\n{2,}/g, '\n');
    assert.equal(strip(during), strip(before));
    // Unrestricted again, it is byte for byte the plan it was.
    db.prepare('UPDATE tenants SET calling_restricted = 0 WHERE id = ?').run(tenantId);
    assert.equal(scrub(ast.renderDialplan(tenantId)), before);
  });

  /** One account's [outbound-tenant-N] section of the switch-wide outbound file. */
  const outboundOf = (tenantId) => {
    const lines = ast.renderOutbound().split('\n');
    const i = lines.findIndex((l) => l.startsWith(`[outbound-tenant-${tenantId}]`));
    assert.ok(i >= 0, `outbound-tenant-${tenantId} is in the file`);
    let j = i + 1;
    while (j < lines.length && !lines[j].startsWith('[')) j++;
    return lines.slice(i, j).join('\n');
  };
  /** Each entry's first line and the Dial lines under it. */
  const dialsByExten = (section) => {
    const out = {};
    let current = null;
    for (const line of section.split('\n')) {
      const head = /^exten => ([^,]+),1,/.exec(line);
      if (head) current = head[1];
      if (current && /Dial\(/.test(line)) (out[current] ??= []).push(line);
    }
    return out;
  };

  test('nor can it reach one by a forward, an extension pointed outside or a menu: only the emergency and service numbers dial', () => {
    const { tenantId } = owing();
    const trunk = db
      .prepare(
        `INSERT INTO trunks (owner_type,owner_id,name,provider,host,port,username,password,transport,max_channels,registration,status)
         VALUES ('tenant',?,'Own','telnyx','sip.telnyx.com',5060,'u','p','transport-udp',20,1,'registered')`,
      )
      .run(tenantId).lastInsertRowid;
    const user = db.prepare('SELECT id FROM users WHERE tenant_id = ? ORDER BY id LIMIT 1').get(tenantId).id;
    db.prepare(`INSERT INTO extensions (tenant_id,user_id,number,display_name,call_forward) VALUES (?,?,'1001','Fwd','2125550199')`).run(tenantId, user);
    db.prepare(
      `INSERT INTO extensions (tenant_id,number,display_name,assigned_type,assigned_value) VALUES (?,'1002','Mobile','external','+12125550123')`,
    ).run(tenantId);
    // Through the account's own outbound path (fwdout), which a restricted
    // account's outbound context refuses -- and which is not dialled at all
    // while it is restricted.
    void trunk;
    const forward = 'Dial(Local/+12125550199@fwdout-';

    const planBefore = scrub(ast.renderDialplan(tenantId));
    const outBefore = outboundOf(tenantId);
    const everyOther = (text) => text.replace(outboundOf(tenantId), '').split('\n').filter((l) => !/^; \d{4}-/.test(l)).join('\n');
    const restOfFile = everyOther(ast.renderOutbound());
    assert.ok(planBefore.includes(forward), 'the forward dials out before');
    assert.match(exten(planBefore, '1002'), /Goto\(outbound,\+12125550123,1\)/);

    db.prepare("UPDATE tenants SET calling_restricted = 1, restricted_by = 'x' WHERE id = ?").run(tenantId);
    const plan = scrub(ast.renderDialplan(tenantId));
    const out = outboundOf(tenantId);

    // The forward is not followed: the line rings, then its voicemail.
    assert.ok(!plan.includes(forward), 'the forward still dials the trunk');
    assert.ok(!plan.includes('@trunk-' + trunk + ',30,r'));
    const ext1001 = exten(plan, '1001');
    assert.match(ext1001, /forwards to 2125550199, not followed: calling is restricted/);
    assert.equal(ext1001.replace(/\n same => n,NoOp\(1001 forwards[^\n]*/, ''), exten(planBefore, '1001').replace(/\n same => n,Set\(__FWD_LINE=1001\)\n same => n,Dial\(Local\/[^\n]*/, ''));

    // Everything that reaches the account's outbound context by Goto -- the
    // extension pointed outside, a menu's outside number -- meets a refusal.
    for (const pattern of ['_X.', '_+X.']) {
      const refused = exten(out, pattern);
      assert.match(refused, /calling is restricted/);
      assert.doesNotMatch(refused, /Dial\(/);
      assert.match(refused, /Playback\(cannot-complete-as-dialed,noanswer\)/);
      assert.match(refused, /Hangup\(21\)/);
    }
    // The only things in it that still dial are 911, 933, 988 and 711, and
    // the free service lines. The four go straight to the carrier: they used
    // to run the same body as the pattern, whose permission gate sends
    // anything not starting +1 to the international refusal -- so with
    // international calling off, "911" arriving here was refused.
    const dials = dialsByExten(out);
    const plussed = ['911', '933', '988', '711'].flatMap((n) => [`+${n}`, `+1${n}`]);
    assert.deepEqual(Object.keys(dials).sort(), ['211', '311', '511', '711', '811', '911', '933', '988', ...plussed].sort());
    for (const n of ['911', '933', '988', '711']) {
      const body = exten(out, n);
      assert.match(body, new RegExp(`Dial\\(PJSIP/\\$\\{DIALNUM\\}@trunk-${trunk},60,`), n);
      assert.doesNotMatch(body, /intl|premium|GROUP_COUNT|REGEX/, `${n} passes a gate or the ceiling`);
    }
    for (const n of ['211', '311', '511', '811']) assert.equal(exten(out, n), exten(outBefore, n));
    // And in the account's own context, nothing dials the trunk but the
    // emergency and service numbers' own entries.
    for (const [ex, lines] of Object.entries(dialsByExten(plan))) {
      for (const line of lines.filter((l) => l.includes(`@trunk-${trunk}`))) {
        assert.ok(['911', '933', '988', '711'].includes(ex), `${ex} dials the trunk: ${line}`);
      }
    }
    // No other account's outbound lines moved.
    assert.equal(everyOther(ast.renderOutbound()), restOfFile);

    // Lifted: both files are exactly what they were.
    db.prepare('UPDATE tenants SET calling_restricted = 0 WHERE id = ?').run(tenantId);
    assert.equal(scrub(ast.renderDialplan(tenantId)), planBefore);
    assert.equal(outboundOf(tenantId), outBefore);
  });

  test('the operator’s own recording is used when there is one', () => {
    const { tenantId } = owing();
    db.prepare('UPDATE tenants SET calling_restricted = 1 WHERE id = ?').run(tenantId);
    const dir = path.join(process.env.ASTERISK_SOUNDS_DIR, 'custom');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'calling-restricted.wav'), 'RIFF');
    try {
      assert.match(exten(ast.renderDialplan(tenantId), '_NXXNXXXXXX'), /Playback\(custom\/calling-restricted,noanswer\)/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a suspended account is not restricted: it dials out exactly as an active one', () => {
    const { tenantId } = owing();
    const active = scrub(ast.renderDialplan(tenantId));
    db.prepare("UPDATE tenants SET status = 'suspended' WHERE id = ?").run(tenantId);
    assert.equal(scrub(ast.renderDialplan(tenantId)), active);
    assert.match(exten(active, '_NXXNXXXXXX'), /Goto\(outbound,/);
  });

  test('automatic: a notice, the restriction a week after it, and calling back the moment it is paid', async () => {
    settings.saveBillingSettings({ auto_restrict: true, restrict_notice_days: 30, restrict_grace_days: 7 }, { today: '2027-01-01' });
    try {
      const { tenantId, invoice } = owing();
      const run = (day) => coll.runDunning({ now: at(day) });
      await run('2027-03-06'); // 29 days
      assert.equal(notices(invoice.id, 'restrict_notice').length, 0);
      await run('2027-03-07'); // 30 days: the notice
      await run('2027-03-07');
      const [notice] = mailTo(`billing@a${tenantId}.x`);
      assert.match(notice.subject, /Final notice/);
      assert.match(notice.text, /restricted from that day/);
      assert.match(notice.text, /911/);
      assert.equal(notices(invoice.id, 'restrict_notice').length, 1);
      // The grace counts from the day the notice went.
      assert.equal(notices(invoice.id, 'restrict_notice')[0].created_at, '2027-03-07 15:00:00');
      await run('2027-03-13'); // 6 days after
      assert.equal(tenantRow(tenantId).calling_restricted, 0);
      const out = await run('2027-03-14'); // 7 days after
      assert.deepEqual(out.restricted.filter((r) => r.tenant_id === tenantId).length, 1);
      const row = tenantRow(tenantId);
      assert.equal(row.calling_restricted, 1);
      assert.equal(row.restricted_by, 'auto');
      assert.match(row.restricted_reason, new RegExp(invoice.number));
      const told = mailTo(`billing@a${tenantId}.x`).find((m) => /Outgoing calls restricted/.test(m.subject));
      assert.ok(told);
      assert.match(told.text, /911/);
      // Paid: lifted on the next pass, and the plan is as it was.
      b.payInvoice(invoice.id, { method: 'transfer', reference: 'T-1' });
      const after = await run('2027-03-15');
      assert.ok(after.lifted.some((r) => r.tenant_id === tenantId));
      assert.equal(tenantRow(tenantId).calling_restricted, 0);
      assert.doesNotMatch(ast.renderDialplan(tenantId), /calling is restricted/);
    } finally {
      shipped();
    }
  });

  test('with no notice delivered, nobody is restricted', async () => {
    settings.saveBillingSettings({ auto_restrict: true, restrict_notice_days: 30, restrict_grace_days: 7 }, { today: '2027-01-01' });
    try {
      const quiet = owing({ email: false });
      for (const day of ['2027-03-07', '2027-03-20', '2027-04-30']) await coll.runDunning({ now: at(day) });
      assert.equal(tenantRow(quiet.tenantId).calling_restricted, 0);
      const [n] = notices(quiet.invoice.id, 'restrict_notice');
      assert.equal(n.sent, 0);
      process.env.MAIL_DRIVER = 'none';
      const unsent = owing();
      try {
        for (const day of ['2027-03-07', '2027-03-20', '2027-04-30']) await coll.runDunning({ now: at(day) });
      } finally {
        process.env.MAIL_DRIVER = 'file';
      }
      assert.equal(tenantRow(unsent.tenantId).calling_restricted, 0);
      assert.equal(notices(unsent.invoice.id, 'restrict_notice').length, 0);
    } finally {
      shipped();
    }
  });

  test('restricted by hand stays restricted until money comes in, then lifts', async () => {
    const { tenantId, invoice } = owing();
    b.markOverdueInvoices('2027-02-10');
    await coll.restrictAccount(tenantId, { by: 'staff@x', reason: 'Spoke to them' });
    await coll.runDunning({ now: at('2027-02-10') });
    assert.equal(tenantRow(tenantId).calling_restricted, 1, 'nothing paid yet');
    // An account restricted with nothing past due is not lifted just for being square.
    const square = owing();
    await coll.restrictAccount(square.tenantId, { by: 'staff@x', reason: 'Asked to' });
    await coll.runDunning({ now: at('2027-01-20') });
    assert.equal(tenantRow(square.tenantId).calling_restricted, 1);
    // Paid in full: lifted.
    b.payInvoice(invoice.id, { method: 'check', reference: '42' });
    assert.equal(coll.liftIfPaid(tenantId, { now: at('2027-02-10') }), true);
    assert.equal(tenantRow(tenantId).calling_restricted, 0);
  });

  test('a cancelled account cannot be restricted', async () => {
    const { tenantId } = owing();
    db.prepare("UPDATE tenants SET status = 'cancelled' WHERE id = ?").run(tenantId);
    await assert.rejects(coll.restrictAccount(tenantId, { by: 'x' }), /cancelled/);
  });
});

describe('bounces', () => {
  let smtp;
  before(async () => {
    smtp = await rejectingSmtp('dead@');
  });
  after(() => smtp.close());

  test('an address the mail server refuses is recorded on the account, and cleared by the next message accepted', async () => {
    const { tenantId, invoice } = owing();
    db.prepare("UPDATE tenants SET billing_email = 'dead@nowhere.example' WHERE id = ?").run(tenantId);
    Object.assign(process.env, { MAIL_DRIVER: 'smtp', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false' });
    try {
      const result = await pay.sendInvoice(invoice.id);
      assert.equal(result.sent, false);
      assert.equal(result.bounced, true);
      const bounce = coll && (await import('../src/services/mail-bounces.js')).billingBounce(tenantRow(tenantId));
      assert.equal(bounce.address, 'dead@nowhere.example');
      assert.match(bounce.detail, /550/);
      // Told, as far as it can be: the hourly run does not try it again every hour.
      assert.ok(db.prepare('SELECT notified_at FROM invoices WHERE id = ?').get(invoice.id).notified_at);
      // A refusal of the whole message is not the address's fault.
      const other = owing();
      db.prepare("UPDATE tenants SET billing_email = 'ok@fine.example' WHERE id = ?").run(other.tenantId);
      smtp.refuseAll = true;
      const refused = await pay.sendInvoice(other.invoice.id);
      smtp.refuseAll = false;
      assert.equal(refused.sent, false);
      assert.equal(refused.bounced, false);
      assert.equal(db.prepare("SELECT count(*) AS n FROM mail_bounces WHERE address = 'ok@fine.example'").get().n, 0);
      // The address works again (fixed at the other end): cleared.
      smtp.allow('dead@');
      const again = await pay.sendInvoice(invoice.id);
      assert.equal(again.sent, true);
      assert.equal((await import('../src/services/mail-bounces.js')).billingBounce(tenantRow(tenantId)), null);
    } finally {
      Object.assign(process.env, { MAIL_DRIVER: 'file' });
      delete process.env.SMTP_HOST;
      delete process.env.SMTP_PORT;
      delete process.env.SMTP_SECURE;
    }
  });
});

/**
 * Enough SMTP for nodemailer: refuses RCPT TO for addresses starting with
 * `prefix` (550, the answer for a mailbox that does not exist), or the
 * whole message at DATA when `refuseAll` is set.
 */
function rejectingSmtp(prefix) {
  const state = { refuseAll: false, prefixes: new Set([prefix]) };
  const server = net.createServer((socket) => {
    let buffer = '';
    let inData = false;
    let rcpt = 0;
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.write('220 test ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          buffer = buffer.slice(end + 5);
          inData = false;
          socket.write(state.refuseAll ? '554 5.7.1 Message refused\r\n' : '250 queued\r\n');
          continue;
        }
        const eol = buffer.indexOf('\r\n');
        if (eol < 0) return;
        const line = buffer.slice(0, eol);
        buffer = buffer.slice(eol + 2);
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO' || verb === 'HELO') socket.write('250 test\r\n');
        else if (verb === 'MAIL') {
          rcpt = 0;
          socket.write('250 ok\r\n');
        } else if (verb === 'RCPT') {
          const to = (/<([^>]*)>/.exec(line)?.[1] ?? '').toLowerCase();
          if ([...state.prefixes].some((p) => to.startsWith(p))) socket.write('550 5.1.1 No such user here\r\n');
          else {
            rcpt += 1;
            socket.write('250 ok\r\n');
          }
        } else if (verb === 'DATA') {
          if (!rcpt) socket.write('554 no valid recipients\r\n');
          else {
            inData = true;
            socket.write('354 go ahead\r\n');
          }
        } else if (verb === 'QUIT') {
          socket.write('221 bye\r\n');
          socket.end();
        } else socket.write('250 ok\r\n');
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: server.address().port,
        get refuseAll() {
          return state.refuseAll;
        },
        set refuseAll(v) {
          state.refuseAll = v;
        },
        allow: (p) => state.prefixes.delete(p),
        close: () => server.close(),
      }),
    );
  });
}

// Keep the clock arithmetic honest: the dates above are whole days apart.
assert.equal((at('2027-02-08') - at('2027-02-05')) / DAY, 3);
