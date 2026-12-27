import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { demoPortal, SUPER, ADMIN } from './helpers/demo.js';

/**
 * Where a reseller's money goes, and their tax form.
 *
 * What has to hold: no bank account or tax number leaves the server whole
 * except to a platform administrator who typed their password again, and
 * none reaches the activity log, a file on disk or the database in clear. A
 * change of bank details is on hold for three days and is told to whoever
 * heard about payouts before it. One reseller never sees another's. The
 * platform's own direct sales earn nothing, and undoing that loses nothing.
 */

const NORTHWIND = 'admin@northwind.demo.com'; // reseller 1, put on Co-Op below
const BEACON = 'admin@beacon.demo.com'; // reseller 2, buys at wholesale
const PASSWORD = 'demo1234';

const ACH = {
  method: 'ach', account_name: 'Northwind Communications LLC', bank_name: 'First Bank', account_type: 'checking',
  routing_number: '021000021', account_number: '000123454417', contact_email: 'accounts@northwind.example',
};
const THIEF = { ...ACH, account_number: '9988776655443322', contact_email: 'thief@elsewhere.example' };
const PDF = Buffer.from('%PDF-1.4\nSigned W-9 for Northwind, 12-3456789\n%%EOF\n');
const W9 = { kind: 'w9', legal_name: 'Northwind Communications LLC', id_type: 'ein', tax_id: '12-3456789', signed_on: '2026-11-02', document: PDF.toString('base64'), filename: '../../w9 "final".pdf' };

let portal;
let outbox;
before(async () => {
  outbox = fs.mkdtempSync(path.join(os.tmpdir(), 'payout-mail-'));
  portal = await demoPortal({
    prefix: 'payout-details-',
    env: { MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox, ALERT_EMAIL: 'ops@platform.example', PLATFORM_TIMEZONE: 'UTC', PUBLIC_BASE_URL: 'https://portal.example' },
  });
  portal.inDb(`db.prepare("UPDATE resellers SET reseller_plan_id = (SELECT id FROM reseller_plans WHERE model = 'coop'), coop_since = '2026-01-01' WHERE id = 1").run()`);
});
after(() => {
  portal?.stop();
  if (outbox) fs.rmSync(outbox, { recursive: true, force: true });
});

const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });
const money = async (id = 1, who = SUPER) => (await as(who, `/reseller-programme/${id}/money`)).body.data;
const put = (who, id, body) => as(who, `/reseller-programme/${id}/payout-details`, { method: 'PUT', body });
const reveal = (who, id, detailsId, password = PASSWORD) =>
  as(who, `/reseller-programme/${id}/payout-details/${detailsId}/reveal`, { method: 'POST', body: { password } });
/** The mail written since the last time this was asked, as { to, subject, text }. */
let seen = new Set();
const mail = () =>
  fs.readdirSync(outbox).filter((n) => n.endsWith('.eml') && !seen.has(n)).map((n) => {
    seen.add(n);
    const raw = fs.readFileSync(path.join(outbox, n), 'utf8').replace(/=\r?\n/g, '');
    return { to: /^To: (.*)$/m.exec(raw)[1].trim(), subject: /^Subject: (.*)$/m.exec(raw)[1].trim(), text: raw };
  });
const holdOver = () => portal.inDb("db.prepare(\"UPDATE reseller_payout_details SET hold_until = datetime('now', '-1 minute') WHERE hold_until IS NOT NULL\").run()");
const auditOf = (action) => portal.inDb(`return db.prepare('SELECT action, detail FROM audit_log WHERE action = ? ORDER BY id').all(${JSON.stringify(action)})`);

describe('payout details', () => {
  let first;

  test('the first the platform types are used at once, and no answer has the account number', async () => {
    const res = await put(SUPER, 1, ACH);
    assert.equal(res.status, 200, res.text);
    first = res.body.data.details;
    assert.equal(first.account_last4, '4417');
    assert.equal(first.has_account_number, true);
    assert.equal(res.body.data.held, null);
    for (const who of [SUPER, NORTHWIND]) {
      assert.ok(!(await as(who, '/reseller-programme/1/money')).text.includes('123454417'), who);
      assert.ok(!(await as(who, '/billing/payouts?resellerId=1')).text.includes('123454417'), who);
    }
    const stored = portal.inDb('return db.prepare("SELECT account_number FROM reseller_payout_details").get().account_number');
    assert.match(stored, /^enc:v1:/);
    mail();
  });

  test('the whole number is for a platform administrator with their password, and every look is written down', async () => {
    assert.equal((await reveal(NORTHWIND, 1, first.id)).status, 403);
    assert.equal((await reveal(ADMIN, 1, first.id)).status, 403);
    // 422 and not 401, which the portal takes for a session that has ended.
    const wrong = await reveal(SUPER, 1, first.id, 'not-it');
    assert.equal(wrong.status, 422);
    assert.ok(!wrong.text.includes('4417'));
    assert.equal((await as(SUPER, `/reseller-programme/1/payout-details/${first.id}/reveal`, { method: 'POST', body: {} })).status, 422);
    // The same row, asked for as another reseller's.
    assert.equal((await reveal(SUPER, 2, first.id)).status, 404);
    const ok = await reveal(SUPER, 1, first.id);
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.body.data.account_number, ACH.account_number);
    assert.match(ok.headers.get('cache-control'), /no-store/);
    assert.equal(auditOf('payout.account_number_shown').length, 1);
    assert.equal(auditOf('payout.account_number_refused').length, 1);
  });

  test('a change waits three days, and those who knew before are told', async () => {
    const res = await put(NORTHWIND, 1, THIEF);
    assert.equal(res.status, 200, res.text);
    const { details, held } = res.body.data;
    assert.equal(details.id, first.id, 'the old details stay in use');
    assert.equal(held.account_last4, '3322');
    const days = (new Date(`${held.hold_until.replace(' ', 'T')}Z`) - Date.now()) / 86_400_000;
    assert.ok(days > 2.99 && days <= 3, String(days));

    const sent = mail();
    assert.deepEqual(sent.map((m) => m.to).sort(), ['accounts@northwind.example', NORTHWIND, 'ops@platform.example'].sort());
    assert.ok(!sent.some((m) => m.to.includes('thief')), 'the new address is not told');
    for (const m of sent) {
      assert.match(m.subject, /Payout details changed/);
      assert.match(m.text, /ending 4417/);
      assert.match(m.text, /ending 3322/);
      assert.ok(!m.text.includes(THIEF.account_number) && !m.text.includes(ACH.account_number));
    }
    assert.ok(held.told.every((t) => t.state === 'sent'));

    // Not even the operator is shown a number they must not pay into yet.
    assert.equal((await reveal(SUPER, 1, held.id)).status, 409);
    assert.equal((await reveal(SUPER, 1, first.id)).status, 200);
  });

  test('a statement is not marked paid on hold, unless it was paid another way', async () => {
    const id = portal.inDb(`return db.prepare("INSERT INTO reseller_statements (reseller_id, number, period, total_cents, due_date) VALUES (1, 'PAY-HOLD', '2026-12', 15000, '2026-12-31')").run().lastInsertRowid`);
    const overview = (await as(SUPER, '/billing/payouts')).body.data.overview;
    const row = overview.resellers.find((r) => r.reseller_id === 1);
    assert.ok(row.details.hold_until);
    assert.equal(row.tax_form, null);
    const held = await as(SUPER, `/billing/payouts/statements/${id}/paid`, { method: 'POST', body: { reference: 'ACH 1' } });
    assert.equal(held.status, 409);
    assert.match(held.body.error?.message ?? held.text, /on hold until/);
    const ok = await as(SUPER, `/billing/payouts/statements/${id}/paid`, { method: 'POST', body: { reference: 'cheque 9', another_way: true } });
    assert.equal(ok.status, 200, ok.text);
    assert.match(auditOf('payout.statement_paid').at(-1).detail, /another way/);
  });

  test('another change starts the three days again; cancelling puts it back; the number that was asked for is gone', async () => {
    portal.inDb("db.prepare(\"UPDATE reseller_payout_details SET hold_until = datetime('now', '+1 hour') WHERE hold_until IS NOT NULL\").run()");
    const again = await put(NORTHWIND, 1, { ...THIEF, account_number: '11112222' });
    const held = again.body.data.held;
    assert.equal(held.account_last4, '2222');
    assert.ok(new Date(`${held.hold_until.replace(' ', 'T')}Z`) - Date.now() > 2.9 * 86_400_000);
    assert.ok(mail().some((m) => m.to === 'accounts@northwind.example'), 'told again');
    // The replaced change never comes into force, whatever its own date says.
    const cancelled = await as(NORTHWIND, '/reseller-programme/1/payout-details/held', { method: 'DELETE' });
    assert.equal(cancelled.status, 200);
    holdOver();
    const now = await money();
    assert.equal(now.details.id, first.id);
    assert.equal(now.held, null);
    assert.equal((await as(NORTHWIND, '/reseller-programme/1/payout-details/held', { method: 'DELETE' })).status, 409);
    assert.deepEqual(portal.inDb('return db.prepare("SELECT account_number a FROM reseller_payout_details WHERE withdrawn_at IS NOT NULL").all()'), [{ a: '' }, { a: '' }]);
  });

  test('a number left empty is the one in use, never one that is on hold', async () => {
    await put(NORTHWIND, 1, { ...THIEF, contact_email: ACH.contact_email });
    assert.equal((await money()).held.account_last4, '3322', 'the same bank, another number');
    const fixed = await put(SUPER, 1, { ...ACH, account_number: '', contact_email: 'pay@northwind.example' });
    assert.equal(fixed.status, 200, fixed.text);
    assert.equal(fixed.body.data.held.account_last4, '4417');
    // Another bank on hold: its number is not carried to it either.
    await put(NORTHWIND, 1, { ...THIEF, routing_number: '011401533' });
    const refused = await put(SUPER, 1, { ...ACH, routing_number: '011401533', account_number: '' });
    assert.equal(refused.status, 422);
    assert.ok(refused.body.details.account_number);
    assert.equal((await as(SUPER, '/reseller-programme/1/payout-details/held', { method: 'DELETE' })).status, 200);
    // A short number is not shown whole as its own last four.
    const short = await put(SUPER, 1, { ...ACH, account_number: '4321' });
    assert.equal(short.body.data.held.account_last4, '21');
    await as(SUPER, '/reseller-programme/1/payout-details/held', { method: 'DELETE' });
    mail();
  });

  test('after three days the new details are the ones in use, and the old number is erased', async () => {
    // Saved without typing the number again: it stays, for the same bank.
    const res = await put(NORTHWIND, 1, { ...ACH, account_number: '', contact_email: 'money@northwind.example' });
    assert.equal(res.body.data.held.account_last4, '4417');
    holdOver();
    const now = await money();
    assert.notEqual(now.details.id, first.id);
    assert.equal(now.details.contact_email, 'money@northwind.example');
    assert.equal((await reveal(SUPER, 1, now.details.id)).body.data.account_number, ACH.account_number);
    portal.inDb(`const m = await import('./src/services/reseller-payout-details.js'); return m.forgetReplacedNumbers();`);
    assert.equal((await reveal(SUPER, 1, first.id)).status, 404);
    assert.equal((await reveal(SUPER, 1, now.details.id)).status, 200);
    mail();
  });

  test('refuses what could not be paid into, and a save that changes nothing', async () => {
    const refused = async (change, field) => {
      const res = await put(SUPER, 1, { ...ACH, ...change });
      assert.equal(res.status, 422, JSON.stringify(change));
      assert.ok((res.body.error?.details ?? res.body.details)[field], `${field}: ${res.text}`);
    };
    await refused({ routing_number: '021000022' }, 'routing_number'); // one digit wrong
    await refused({ account_number: '12' }, 'account_number');
    await refused({ contact_email: 'nobody' }, 'contact_email');
    // Another bank with no number typed: the old number is not carried to it.
    await refused({ routing_number: '011401533', account_number: '' }, 'account_number');
    await refused({ method: 'check', mail_to: '' }, 'mail_to');
    assert.equal((await put(SUPER, 1, { ...ACH, contact_email: 'money@northwind.example' })).status, 409);
    const wire = await put(SUPER, 2, { ...ACH, method: 'wire', routing_number: 'DEUTDEFF', account_number: 'DE89 3704 0044 0532 0130 00', contact_email: 'pay@beacon.example' });
    assert.equal(wire.status, 200, wire.text);
    assert.equal(wire.body.data.details.account_last4, '3000');
    mail();
  });

  test('a reseller typing its own first details waits the three days too', async () => {
    const id = portal.inDb(`return db.prepare("INSERT INTO resellers (name, slug) VALUES ('Newcomer', 'newcomer')").run().lastInsertRowid`);
    portal.inDb(`db.prepare("INSERT INTO staff (email, name, password_hash, role, reseller_id) SELECT 'admin@newcomer.example', 'New', password_hash, 'reseller_admin', ${id} FROM staff WHERE email = '${NORTHWIND}'").run()`);
    const res = await put('admin@newcomer.example', id, ACH);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.details, null);
    assert.ok(res.body.data.held.hold_until);
    mail();
  });

  test('nobody else sees or changes them', async () => {
    assert.equal((await as(BEACON, '/reseller-programme/1/money')).status, 404);
    assert.equal((await put(BEACON, 1, THIEF)).status, 404);
    assert.equal((await as(BEACON, '/reseller-programme/1/payout-details/held', { method: 'DELETE' })).status, 404);
    assert.equal((await as(BEACON, '/reseller-programme/1/export.zip')).status, 404);
    assert.equal((await as(ADMIN, '/reseller-programme/1/money')).status, 403);
    // A technician given pricing access quotes; bank details are not theirs.
    portal.inDb(`db.prepare("INSERT INTO staff (email, name, password_hash, role, reseller_id, can_price) SELECT 'tech@northwind.example', 'Tech', password_hash, 'reseller_tech', 1, 1 FROM staff WHERE email = '${NORTHWIND}'").run()`);
    assert.equal((await as('tech@northwind.example', '/billing/payouts')).status, 200);
    assert.equal((await as('tech@northwind.example', '/reseller-programme/1/money')).status, 403);
    assert.equal((await put('tech@northwind.example', 1, THIEF)).status, 403);
  });
});

describe('the tax form', () => {
  let form;
  const send = (who, id, body) => as(who, `/reseller-programme/${id}/tax-form`, { method: 'POST', body });

  test('is stored encrypted, and shown as its last four digits', async () => {
    const res = await send(NORTHWIND, 1, W9);
    assert.equal(res.status, 201, res.text);
    form = res.body.data;
    assert.equal(form.tax_id_last4, '6789');
    assert.equal(form.filename, 'w9 final.pdf');
    assert.ok(!res.text.includes('123456789') && !res.text.includes('12-3456789'));
    const folder = path.join(portal.dir, 'reseller-forms', '1');
    const files = fs.readdirSync(folder);
    assert.equal(files.length, 1);
    assert.match(files[0], /\.enc$/);
    assert.ok(!fs.readFileSync(path.join(folder, files[0])).includes('Northwind'));
    assert.match(portal.inDb('return db.prepare("SELECT tax_id FROM reseller_tax_forms").get().tax_id'), /^enc:v1:/);
  });

  test('opens for a platform administrator with their password, and nobody else', async () => {
    const open = (who, id, password = PASSWORD) => as(who, `/reseller-programme/${id}/tax-form/${form.id}/open`, { method: 'POST', body: { password } });
    assert.equal((await open(NORTHWIND, 1)).status, 403);
    assert.equal((await open(SUPER, 1, 'wrong')).status, 422);
    assert.equal((await open(SUPER, 2)).status, 404);
    const res = await open(SUPER, 1);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.tax_id, '12-3456789');
    assert.ok(Buffer.from(res.body.data.document, 'base64').equals(PDF));
    assert.equal(auditOf('reseller.tax_form_opened').length, 1);
    assert.equal(auditOf('reseller.tax_form_refused').length, 1);
  });

  test('refuses what is not a scan, a number that is not one, and another reseller', async () => {
    assert.equal((await send(NORTHWIND, 1, { ...W9, document: Buffer.from('<script>x</script>').toString('base64') })).status, 422);
    assert.equal((await send(NORTHWIND, 1, { ...W9, tax_id: '1234' })).status, 422);
    assert.equal((await send(NORTHWIND, 1, { ...W9, signed_on: '2026-02-31' })).status, 422);
    assert.equal((await send(BEACON, 1, W9)).status, 404);
    assert.equal((await money()).tax_forms.length, 1);
    assert.equal(fs.readdirSync(path.join(portal.dir, 'reseller-forms', '1')).length, 1, 'a refused form left a file');
  });

  test('a new one leaves the one before, and only the platform removes one', async () => {
    const res = await send(SUPER, 1, { ...W9, kind: 'w8', id_type: '', tax_id: '', legal_name: 'Northwind Ltd' });
    assert.equal(res.status, 201, res.text);
    assert.deepEqual((await money()).tax_forms.map((f) => f.kind), ['w8', 'w9']);
    assert.equal((await as(NORTHWIND, `/reseller-programme/1/tax-form/${res.body.data.id}`, { method: 'DELETE' })).status, 403);
    assert.equal((await as(SUPER, `/reseller-programme/1/tax-form/${res.body.data.id}`, { method: 'DELETE' })).status, 200);
    assert.deepEqual((await money()).tax_forms.map((f) => f.kind), ['w9']);
    assert.equal(fs.readdirSync(path.join(portal.dir, 'reseller-forms', '1')).length, 1);
  });

  test('no account or tax number is in the activity log, in the database or the file', () => {
    const table = portal.inDb('return db.prepare("SELECT group_concat(detail, char(10)) t FROM audit_log").get().t');
    const file = fs.readFileSync(path.join(portal.dir, 'audit.log'), 'utf8');
    for (const secret of [ACH.account_number, THIEF.account_number, 'DE89370400440532013000', '123456789', '12-3456789', PASSWORD]) {
      assert.ok(!table.includes(secret), secret);
      assert.ok(!file.includes(secret), secret);
    }
  });

  test('a reseller’s records download with last four digits only', async () => {
    const res = await fetch(`${portal.base}/reseller-programme/1/export.zip`, { headers: { authorization: `Bearer ${await portal.login(NORTHWIND)}` } });
    assert.equal(res.status, 200);
    const zip = Buffer.from(await res.arrayBuffer());
    const { execFileSync } = await import('node:child_process');
    const file = path.join(portal.dir, 'records.zip');
    fs.writeFileSync(file, zip);
    const out = execFileSync('unzip', ['-p', file], { encoding: 'utf8' });
    for (const want of ['PAY-HOLD', '4417', '6789', 'Northwind Communications LLC']) assert.ok(out.includes(want), want);
    for (const secret of [ACH.account_number, '123456789', '12-3456789']) assert.ok(!out.includes(secret), secret);
  });
});

describe('statement emails', () => {
  const cut = (number, at = "datetime('now')", id = 1) =>
    portal.inDb(`return db.prepare("INSERT INTO reseller_statements (reseller_id, number, period, total_cents, due_date, issued_at) VALUES (${id}, '${number}', '2026-12', 41280, '2026-12-31', ${at})").run().lastInsertRowid`);
  const sweep = () =>
    portal.inDb(`Object.assign(process.env, { MAIL_DRIVER: 'file', MAIL_OUTBOX: ${JSON.stringify(outbox)}, PUBLIC_BASE_URL: 'https://portal.example' });
      const m = await import('./src/services/reseller-notices.js'); return m.runResellerNotices();`);

  test('are off for a reseller there already, and on for one made from now', async () => {
    cut('PAY-OFF');
    sweep();
    assert.equal(mail().length, 0);
    assert.equal((await money()).statement_emails.on, false);
    const made = await as(SUPER, '/resellers', { method: 'POST', body: { name: 'Made Today' } });
    assert.equal(made.status, 201, made.text);
    assert.equal((await money(made.body.data.id)).statement_emails.on, true);
  });

  test('turned on by the platform only, go once for each statement after that, with a link and no attachment', async () => {
    assert.equal((await as(NORTHWIND, '/reseller-programme/1/statement-emails', { method: 'PUT', body: { on: true } })).status, 403);
    portal.inDb("db.prepare(\"UPDATE reseller_statements SET issued_at = datetime('now', '-1 hour')\").run()");
    assert.equal((await as(SUPER, '/reseller-programme/1/statement-emails', { method: 'PUT', body: { on: true } })).body.data.statement_emails.on, true);
    sweep();
    assert.equal(mail().length, 0, 'statements from before are not sent');
    cut('PAY-ON');
    cut('PAY-OTHER', "datetime('now')", 2);
    sweep();
    const sent = mail();
    assert.deepEqual(sent.map((m) => m.to), ['money@northwind.example']);
    assert.match(sent[0].subject, /PAY-ON: \$412\.80/);
    assert.match(sent[0].text, /https:\/\/portal\.example\/payouts/);
    assert.ok(!/Content-Disposition: attachment/i.test(sent[0].text));
    sweep();
    assert.equal(mail().length, 0, 'once');
  });

  test('one that could not be sent is tried again', () => {
    cut('PAY-LATER');
    const failed = portal.inDb(`Object.assign(process.env, { MAIL_DRIVER: 'file', MAIL_OUTBOX: '/dev/null/nowhere' });
      const m = await import('./src/services/reseller-notices.js'); return m.runResellerNotices();`);
    assert.equal(failed.sent.length, 0);
    assert.equal(failed.errors.length, 1);
    sweep();
    assert.equal(mail().length, 0, 'not within the same ten minutes');
    portal.inDb("db.prepare(\"UPDATE reseller_notices SET tried_at = datetime('now', '-1 hour')\").run()");
    sweep();
    assert.match(mail()[0].subject, /PAY-LATER/);
  });
});

describe('our own direct sales', () => {
  const house = (who, id, body) => as(who, `/resellers/${id}/house`, { method: 'PUT', body });

  test('no reseller is, until the platform says so, whatever its name', async () => {
    const rows = (await as(SUPER, '/resellers')).body.data;
    assert.ok(rows.some((r) => /House/.test(r.name)));
    assert.ok(rows.every((r) => r.house === 0));
    assert.equal((await house(NORTHWIND, 1, { house: true })).status, 403);
  });

  test('says what is owed first, then earns nothing and is in no figure; undone, it is all owed again', async () => {
    const before = (await as(SUPER, '/billing/payouts?resellerId=1')).body.data;
    assert.ok(before.pending.total_cents > 0, 'the demo has earnings to test with');
    const owed = before.pending.total_cents + before.due_cents;
    const lines = () => portal.inDb('return db.prepare("SELECT count(*) n, sum(amount_cents) s FROM reseller_earnings").get()');
    const ledger = lines();
    // Paid this year already, so the total of what resellers were paid has it.
    const year = new Date().getUTCFullYear();
    const paid = async () => (await as(SUPER, `/platform/tax-report?year=${year}`)).body.data;
    const held = (await paid()).paid_to_resellers.find((r) => r.id === 1);
    assert.equal(held.paid_cents, 15000);
    assert.equal(held.tax_form.last4, '6789');

    const first = await house(SUPER, 1, { house: true });
    assert.equal(first.status, 409);
    assert.ok(first.text.includes((owed / 100).toFixed(2)), first.text);
    const done = await house(SUPER, 1, { house: true, leave_unpaid: true });
    assert.equal(done.status, 200, done.text);
    assert.equal(done.body.data.left_unpaid_cents, owed);
    assert.equal((await house(SUPER, 2, { house: true })).status, 409, 'one at most');

    const overview = (await as(SUPER, '/billing/payouts')).body.data.overview;
    assert.equal(overview.house.id, 1);
    assert.ok(!overview.resellers.some((r) => r.reseller_id === 1));
    assert.ok(!overview.due.some((s) => s.reseller_id === 1));
    const run = await as(SUPER, '/billing/payouts/run', { method: 'POST', body: { reseller_id: 1 } });
    assert.deepEqual(run.body.data.cut, []);
    const due = portal.inDb("return db.prepare(\"SELECT id FROM reseller_statements WHERE reseller_id = 1 AND status = 'due' LIMIT 1\").get().id");
    assert.equal((await as(SUPER, `/billing/payouts/statements/${due}/paid`, { method: 'POST', body: {} })).status, 409);
    const report = await paid();
    assert.ok(!report.paid_to_resellers.some((r) => r.id === 1));
    assert.equal(report.by_reseller.find((r) => r.id === 1).reseller_payout_cents, 0);
    assert.equal((await as(SUPER, '/resellers/1')).body.data.earnings.earnings_cents ?? 0, 0);
    assert.equal((await put(SUPER, 1, ACH)).status, 409);
    // Its own people still do not write in the books.
    const me = await as(NORTHWIND, '/auth/me');
    assert.match(me.text, /"platform_bills":true/);
    assert.deepEqual(lines(), ledger, 'nothing was added to or taken from the ledger');

    assert.equal((await house(SUPER, 1, { house: false })).status, 200);
    const after = (await as(SUPER, '/billing/payouts?resellerId=1')).body.data;
    assert.equal(after.pending.total_cents, before.pending.total_cents);
    assert.equal(after.due_cents, before.due_cents);
    assert.deepEqual(lines(), ledger);
  });

  test('undone on a later day, a Co-Op reseller earns on invoices from that day', async () => {
    await house(SUPER, 1, { house: true, leave_unpaid: true });
    portal.inDb("db.prepare(\"UPDATE resellers SET house_since = datetime('now', '-40 days') WHERE id = 1\").run()");
    await house(SUPER, 1, { house: false });
    assert.equal(portal.inDb('return db.prepare("SELECT coop_since c FROM resellers WHERE id = 1").get().c'), new Date().toISOString().slice(0, 10));
  });

  test('its customers are the platform’s: a wholesale reseller marked as ours loses its name on them', () => {
    const brands = portal.inDb(`const b = await import('./src/services/branding.js');
      const t = db.prepare('SELECT id FROM tenants WHERE reseller_id = 2 LIMIT 1').get().id;
      const before = b.brandForTenant(t).brand.name;
      db.prepare('UPDATE resellers SET house = 1 WHERE id = 2').run();
      const during = b.brandForTenant(t).brand.name;
      db.prepare('UPDATE resellers SET house = 0 WHERE id = 2').run();
      return { before, during, after: b.brandForTenant(t).brand.name };`);
    assert.notEqual(brands.before, brands.during);
    assert.equal(brands.after, brands.before);
  });
});

test('deleting a reseller removes its tax form files', async () => {
  const id = (await as(SUPER, '/resellers', { method: 'POST', body: { name: 'Short Lived' } })).body.data.id;
  await as(SUPER, `/reseller-programme/${id}/tax-form`, { method: 'POST', body: W9 });
  const folder = path.join(portal.dir, 'reseller-forms', String(id));
  assert.equal(fs.readdirSync(folder).length, 1);
  assert.equal((await as(SUPER, `/resellers/${id}`, { method: 'DELETE' })).status, 200);
  assert.equal(fs.readdirSync(folder).length, 0);
});

test('a password is not tried over and over', async () => {
  const id = (await money()).details.id;
  let last;
  for (let i = 0; i < 61; i++) last = await reveal(SUPER, 1, id, `guess-${i}`);
  assert.equal(last.status, 429);
});
