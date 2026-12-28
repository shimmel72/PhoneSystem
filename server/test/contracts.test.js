import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { allMail } from './helpers/mail.js';

/**
 * Contract terms, and the reminders that one is nearly up.
 *
 *   the state       in term until the day the term is up, out of term from
 *                   it, and rolling on only for a contract that renews
 *   the reminders   90, 60 and 30 days before, each once, to whoever
 *                   provides the account -- a wholesale reseller for its own
 *                   customers -- and to a customer only when that was turned
 *                   on with the owner's words
 */

let db;
let c;
let settings;
let outbox;

const at = (iso) => new Date(`${iso}T15:00:00Z`);
const mail = () => allMail(outbox).map((m) => ({ to: String(m.headers.to), subject: String(m.headers.subject), text: String(m.text ?? m.body ?? m.raw ?? '') }));
const row = (id) => db.prepare('SELECT * FROM tenants WHERE id = ?').get(id);
const account = (id, reseller, fields = {}) => {
  db.prepare(
    `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone,billing_email,contract_start,contract_term_months,contract_renew_months,status)
     VALUES (?,?,?,?,?,'UTC',?,?,?,?,?)`,
  ).run(id, reseller, `Acct ${id}`, `acct-${id}`, `a${id}.x`, `billing@a${id}.x`, fields.start ?? null, fields.term ?? null, fields.renew ?? null, fields.status ?? 'active');
};

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contracts-'));
  outbox = path.join(dir, 'outbox');
  Object.assign(process.env, {
    DB_PATH: path.join(dir, 'test.db'), MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox, AUDIT_LOG_FILE: 'off',
    AUTO_APPLY: 'off', ALERT_EMAIL: 'ops@platform.example', PUBLIC_BASE_URL: 'https://portal.test',
  });
  const dbmod = await import('../src/db/index.js');
  db = dbmod.db;
  dbmod.migrate();
  c = await import('../src/services/contracts.js');
  settings = await import('../src/services/billing-settings.js');
  const plan = (model) => db.prepare('SELECT id FROM reseller_plans WHERE model = ?').get(model).id;
  db.prepare("INSERT INTO resellers (id,name,slug,reseller_plan_id,support_email) VALUES (1,'Share','share',?,'share@r1.example')").run(plan('revshare'));
  db.prepare("INSERT INTO resellers (id,name,slug,reseller_plan_id,support_email) VALUES (2,'Whole','whole',?,'whole@r2.example')").run(plan('markup'));
});

describe('where a contract stands', () => {
  const t = (start, term, renew = null) => ({ contract_start: start, contract_term_months: term, contract_renew_months: renew, timezone: 'UTC' });

  test('in term until the day it is up, out of term from it, for ever', () => {
    const k = t('2026-01-15', 12);
    assert.deepEqual(
      ['2026-01-15', '2027-01-14', '2027-01-15', '2031-06-01'].map((d) => c.contractState(k, at(d)).state),
      ['in_term', 'in_term', 'out_of_term', 'out_of_term'],
    );
    assert.equal(c.contractState(k, at('2031-06-01')).ends_on, '2027-01-15');
    assert.equal(c.contractState(k, at('2027-01-14')).days_left, 1);
  });

  test('one that renews rolls on by its renewal, not by its first term, and keeps its day of the month', () => {
    const k = t('2025-01-31', 12, 1);
    assert.equal(c.contractState(k, at('2026-01-30')).ends_on, '2026-01-31');
    assert.equal(c.contractState(k, at('2026-01-31')).ends_on, '2026-02-28');
    // Back to the 31st in March: worked from the start, not from February's 28th.
    assert.equal(c.contractState(k, at('2026-02-28')).ends_on, '2026-03-31');
    assert.equal(c.contractState(k, at('2026-02-28')).state, 'in_term');
  });

  test('month to month, and nothing recorded, have no term to run out', () => {
    assert.equal(c.contractState(t('2025-01-01', 0), at('2030-01-01')).state, 'monthly');
    for (const k of [t(null, 12), t('2025-01-01', null), t('rubbish', 12), t('2025-01-01', -3), {}]) {
      assert.equal(c.contractState(k, at('2030-01-01')).state, 'none');
      assert.equal(c.dueStep(c.contractState(k, at('2030-01-01'))), null);
    }
  });

  test('a reminder is the latest step reached, and never one as long as the term', () => {
    const k = t('2026-01-01', 12);
    assert.deepEqual(['2026-10-02', '2026-10-03', '2026-11-02', '2026-12-02', '2026-12-31', '2027-01-01'].map((d) => c.dueStep(c.contractState(k, at(d)))), [null, 90, 60, 30, 30, null]);
    assert.equal(c.dueStep(c.contractState(t('2026-01-01', 1, 1), at('2026-05-10'))), null, 'a contract renewing monthly is not nearly up every day');
    assert.equal(c.dueStep(c.contractState(t('2026-01-01', 3), at('2026-01-02'))), null);
    assert.equal(c.dueStep(c.contractState(t('2026-01-01', 3), at('2026-02-15'))), 60);
  });
});

describe('the reminders', () => {
  test('go once for each step, to whoever provides the account, in one message each', async () => {
    account(10, 1, { start: '2026-01-01', term: 12 });
    account(11, 1, { start: '2026-01-10', term: 12, renew: 6 });
    account(12, 2, { start: '2026-01-05', term: 12 });
    account(13, 1, { start: '2026-01-05', term: 12, status: 'cancelled' });
    account(14, 1, { start: '2026-01-05', term: 0 });
    account(15, 1);
    await c.runContractReminders({ now: at('2026-09-01') });
    assert.equal(mail().length, 0);

    const first = await c.runContractReminders({ now: at('2026-10-15') });
    assert.deepEqual(first.errors, []);
    const sent = mail();
    assert.equal(sent.length, 2);
    const ours = sent.find((m) => m.to.includes('share@r1.example'));
    assert.ok(ours.to.includes('ops@platform.example'), 'the platform provides a revenue-share account');
    assert.match(ours.text, /Acct 10: up on .*does not renew by itself/);
    assert.match(ours.text, /Acct 11: up on .*renews by itself for 6 months/);
    assert.doesNotMatch(ours.text, /Acct 1[2345]/);
    const theirs = sent.find((m) => m.to.includes('whole@r2.example'));
    assert.ok(!theirs.to.includes('ops@'), 'a wholesale reseller’s contract is theirs alone');
    assert.match(theirs.text, /Acct 12/);

    await c.runContractReminders({ now: at('2026-10-15') });
    await c.runContractReminders({ now: at('2026-10-20') });
    assert.equal(mail().length, 2, 'the same step is not sent again');
    await c.runContractReminders({ now: at('2026-12-20') });
    assert.equal(mail().length, 4, 'the next step is');
    // Missed 60 altogether: 30 goes, and 60 does not follow it.
    await c.runContractReminders({ now: at('2026-12-21') });
    assert.equal(mail().length, 4);
    assert.ok(mail().every((m) => !m.to.includes('billing@')), 'no customer has been told anything');
  });

  test('a customer is told only when it is turned on, in the owner’s words, and never a wholesale reseller’s', async () => {
    settings.saveBillingSettings({ contract_customer_emails: true });
    const before = mail().length;
    await c.runContractReminders({ now: at('2026-12-20') });
    assert.equal(mail().length, before, 'on, with no words written: nobody is told');
    settings.saveBillingSettings({ contract_words: 'Call us to talk about a new term.\nPlease.' });
    await c.runContractReminders({ now: at('2026-12-20') });
    await c.runContractReminders({ now: at('2026-12-20') });
    const told = mail().slice(before);
    assert.deepEqual(told.map((m) => m.to).sort(), ['billing@a10.x', 'billing@a11.x']);
    assert.match(told[0].text, /Call us to talk about a new term/);
  });

  test('a new contract starts again, and turning reminders off stops them', async () => {
    db.prepare("UPDATE tenants SET contract_start = '2027-01-01' WHERE id = 10").run();
    const before = mail().length;
    settings.saveBillingSettings({ contract_reminders: false, contract_customer_emails: false });
    await c.runContractReminders({ now: at('2027-12-20') });
    assert.equal(mail().length, before);
    settings.saveBillingSettings({ contract_reminders: true });
    await c.runContractReminders({ now: at('2027-12-20') });
    assert.ok(mail().slice(before).some((m) => /Acct 10/.test(m.text)));
  });

  test('a mail server that is down keeps the reminder for the next run', async () => {
    account(20, 2, { start: '2028-01-05', term: 12 });
    const before = mail().length;
    fs.renameSync(outbox, `${outbox}-away`);
    fs.writeFileSync(outbox, 'not a folder');
    const failed = await c.runContractReminders({ now: at('2028-12-20') });
    assert.ok(failed.errors.length);
    assert.equal(db.prepare('SELECT count(*) AS n FROM contract_notices WHERE tenant_id = 20').get().n, 0);
    fs.unlinkSync(outbox);
    fs.renameSync(`${outbox}-away`, outbox);
    await c.runContractReminders({ now: at('2028-12-20') });
    assert.ok(mail().slice(before).some((m) => /Acct 20/.test(m.text)));
  });

  test('nothing about the account changed', () => {
    assert.equal(row(12).status, 'active');
    assert.equal(row(12).contract_start, '2026-01-05');
    assert.equal(db.prepare('SELECT count(*) AS n FROM invoices').get().n, 0);
  });
});
