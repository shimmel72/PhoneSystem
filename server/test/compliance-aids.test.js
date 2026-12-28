import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { allMail } from './helpers/mail.js';

/**
 * Filing dates, the outage log, lines by state, unchecked tax, and the daily
 * look at unusual calling. All of them report. The last test in each part is
 * the one that matters most on a live server: that nothing is sent, refused
 * or changed for somebody who never opened the page.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compliance-aids-'));
const outbox = path.join(dir, 'outbox');
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox, AUDIT_LOG_FILE: 'off',
  ALERT_EMAIL: 'owner@platform.example.com', PUBLIC_BASE_URL: 'https://portal.example.com', SWITCH_TIMEZONE: '',
});
const { db, migrate } = await import('../src/db/index.js');
migrate();
const f = await import('../src/services/filings.js');
const u = await import('../src/services/unusual-calls.js');
const { taxCheck, stateChecked } = await import('../src/services/tenant-tax.js');
const { rateFor } = await import('../src/services/tax.js');
const { setPlatformSetting } = await import('../src/lib/platform-settings.js');
const { generateInvoice } = await import('../src/services/billing.js');

after(() => fs.rmSync(dir, { recursive: true, force: true }));
const mail = () => allMail(outbox);
const by = { by: 'owner@platform.example.com' };
const insert = (table, row) => Number(db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row)).lastInsertRowid);
const noon = (day) => new Date(`${day}T17:00:00Z`);

const reseller = insert('resellers', { name: 'R', slug: 'r-aids' });
let n = 0;
const account = (more = {}) => insert('tenants', { reseller_id: reseller, name: `Account ${++n}`, slug: `aids-${n}`, ...more });
const line = (tenant, number, { state = null, zip = '', status = 'verified', kind = 'desk_phone', device = 'active' } = {}) => {
  const ext = insert('extensions', { tenant_id: tenant, number, display_name: number });
  const d = insert('devices', { tenant_id: tenant, extension_id: ext, label: number, kind, sip_username: `aids-${tenant}-${number}`, sip_password: 'scratch', transport: 'transport-udp', status: device });
  if (state !== null) insert('e911_locations', { tenant_id: tenant, device_id: d, state, postal_code: zip, status });
  return ext;
};

beforeEach(() => {
  fs.rmSync(outbox, { recursive: true, force: true });
  for (const t of ['operator_notices', 'filing_history', 'filings', 'unusual_calls', 'subscriber_counts', 'outages']) db.prepare(`DELETE FROM ${t}`).run();
});

describe('filing dates', () => {
  test('the dates the agencies publish, moved off a weekend only where they say so', () => {
    // USAC's own list for 2026: February 2, April 1, May 1, August 3, November 2.
    let day = '2026-01-01';
    const q = [];
    for (let i = 0; i < 4; i += 1) { day = f.nextDate('fcc-499-q', day); q.push(day); day = new Date(Date.parse(day) + 5 * 86_400_000).toISOString().slice(0, 10); }
    assert.deepEqual(q, ['2026-02-02', '2026-05-01', '2026-08-03', '2026-11-02']);
    assert.equal(f.nextDate('fcc-499-a', '2026-01-01'), '2026-04-01');
    // March 1, 2026 was a Sunday: the FCC moved the subscription filing and not the database.
    assert.equal(f.nextDate('fcc-bdc', '2026-01-01'), '2026-03-02');
    assert.equal(f.nextDate('fcc-rmd', '2026-01-01'), '2026-03-01');
    assert.equal(f.nextDate('fcc-regfees', '2026-01-01'), null);
    assert.ok(f.SUGGESTED.every((s) => /^https:\/\//.test(s.link)));
  });

  test('nobody is reminded of a date nobody confirmed', async () => {
    f.listFilings(noon('2027-01-30'));
    for (const day of ['2027-01-30', '2027-02-22', '2027-03-01', '2027-03-20']) await f.runFilingReminders({ now: noon(day) });
    assert.deepEqual(mail(), []);
  });

  test('30 days, 7 days and once after, each a single email', async () => {
    const id = f.addFiling({ name: 'State report', due_on: '2027-05-15', every_months: 12 }, by).id;
    const run = (day) => f.runFilingReminders({ now: noon(day) });
    for (const day of ['2027-04-14', '2027-04-15', '2027-04-15', '2027-04-20', '2027-05-07', '2027-05-08', '2027-05-14', '2027-05-15', '2027-05-16', '2027-05-17', '2027-08-01']) await run(day);
    assert.deepEqual(mail().map((m) => m.subject), ['State report: due May 15, 2027', 'State report: due May 15, 2027', 'State report: was due May 15, 2027']);
    assert.match(mail()[0].text, /in 30 days/);
    assert.match(mail()[1].text, /in 7 days/);
    assert.match(mail()[0].text, /https:\/\/portal\.example\.com\/filings/);
    assert.equal(mail()[0].headers.to, 'owner@platform.example.com');
    // Filed: the next one starts again, and the old one is remembered.
    f.markFiled(id, { filed_on: '2027-08-02', reference: 'ABC-1', next_due_on: '2028-05-15' }, by);
    await run('2027-08-02');
    assert.equal(mail().length, 3);
    await run('2028-04-20');
    assert.equal(mail().length, 4);
    assert.equal(f.listFilings(noon('2028-04-20')).find((x) => x.id === id).history[0].reference, 'ABC-1');
  });

  test('one confirmed the week it is due gets one reminder, not two', async () => {
    f.addFiling({ name: 'Late find', due_on: '2027-05-15', every_months: 0 }, by);
    await f.runFilingReminders({ now: noon('2027-05-11') });
    await f.runFilingReminders({ now: noon('2027-05-12') });
    assert.equal(mail().length, 1);
  });

  test('a mail server that is down is tried again, and two dates on one day are one email', async () => {
    f.addFiling({ name: 'One', due_on: '2027-05-15', every_months: 12 }, by);
    f.addFiling({ name: 'Two', due_on: '2027-05-15', every_months: 12 }, by);
    process.env.MAIL_OUTBOX = '/dev/null/no';
    const bad = await f.runFilingReminders({ now: noon('2027-05-01') });
    process.env.MAIL_OUTBOX = outbox;
    assert.equal(bad.errors.length, 1, JSON.stringify(bad));
    await f.runFilingReminders({ now: noon('2027-05-01') });
    assert.equal(mail().length, 1);
    assert.match(mail()[0].subject, /2 filings due/);
  });

  test('confirm, file, set aside, put back', () => {
    const now = noon('2027-01-10');
    const get = (slug) => f.listFilings(now).find((x) => x.slug === slug);
    const q = get('fcc-499-q');
    assert.deepEqual([q.status, q.due_on], ['suggested', '2027-02-01']);
    assert.throws(() => f.markFiled(q.id, { filed_on: '2027-01-10' }, by), /Confirm/);
    f.changeFiling(q.id, { status: 'confirmed', due_on: '2027-01-28', name: 'Renamed' }, by);
    assert.equal(get('fcc-499-q').name, 'FCC Form 499-Q');
    // Moved up by the owner: what follows is the next quarter's, not this one's again.
    assert.equal(get('fcc-499-q').following, '2027-05-03');
    f.markFiled(q.id, { filed_on: '2027-01-20', next_due_on: '2027-05-03' }, by);
    assert.deepEqual([get('fcc-499-q').status, get('fcc-499-q').due_on], ['confirmed', '2027-05-03']);
    f.changeFiling(q.id, { status: 'not_ours' }, by);
    assert.equal(get('fcc-499-q').status, 'not_ours');
    f.changeFiling(q.id, { status: 'suggested' }, by);
    assert.equal(get('fcc-499-q').status, 'suggested');
    // Announced each year: filed, and waiting for a date rather than given one.
    const fees = get('fcc-regfees');
    assert.throws(() => f.changeFiling(fees.id, { status: 'confirmed' }, by), /Enter the date/);
    f.changeFiling(fees.id, { due_on: '2027-09-23' }, by);
    f.markFiled(fees.id, { filed_on: '2027-09-20' }, by);
    assert.deepEqual([get('fcc-regfees').status, get('fcc-regfees').due_on], ['suggested', null]);
    assert.throws(() => f.removeFiling(fees.id), /built-in/);
    assert.throws(() => f.readFiling(99999), /not on the list/);
  });
});

describe('lines by state', () => {
  let wide;
  before(() => {
    wide = account({ name: 'Wide', address: '1 Main St, Denver, CO 80202', billing_state: 'TX' });
    line(wide, '1001', { state: 'OH', zip: '44101' });
    line(wide, '1002', { state: 'OH', zip: '44102-1234' });
    line(wide, '1003', { state: 'ny', zip: '10001', status: 'unverified' });
    line(wide, '1004'); // two states registered, so the typed address
    line(wide, '1005', { state: 'FL', status: 'rejected' });
    line(wide, '1006', { kind: 'test_phone' });
    line(wide, '1007', { device: 'disabled' });
    insert('extensions', { tenant_id: wide, number: '1008', display_name: 'no phone' });
    const one = account({ name: 'One state', address: 'somewhere', billing_state: 'TX' });
    line(one, '1001', { state: 'MI', zip: '48201' });
    line(one, '1002');
    line(account({ name: 'Billed only', billing_state: 'tx' }), '1001');
    line(account({ name: '=cmd()', address: 'Toronto' }), '1001');
    line(account({ name: 'Gone', status: 'cancelled', billing_state: 'TX' }), '1001');
    account({ name: 'No phones yet', address: '5 Elm, Reno, NV 89501' });
  });

  test('each line is where its phone is registered, then the account, and never guessed', () => {
    const rows = f.subscribersNow().filter((r) => !/^Account \d/.test(r.account));
    const of = (name) => rows.filter((r) => r.account === name).map((r) => [r.state, r.lines, r.from, r.zips.join(' ')]);
    assert.deepEqual(of('Wide'), [['CO', 2, 'Account address', ''], ['NY', 1, '911 address of the phone', '10001'], ['OH', 2, '911 address of the phone', '44101 44102']]);
    assert.deepEqual(of('One state'), [['MI', 1, '911 address of the phone', '48201'], ['MI', 1, 'The account’s 911 address', '']]);
    assert.deepEqual(of('Billed only'), [['TX', 1, 'State it is billed in', '']]);
    assert.deepEqual(of('=cmd()'), [['', 1, 'None found', '']]);
    assert.deepEqual(of('No phones yet'), [['NV', 0, 'Account address', '']]);
    assert.deepEqual(of('Gone'), []);
    const states = f.byState(rows);
    assert.deepEqual(states.at(-1), { state: '', accounts: 1, lines: 1 });
    assert.deepEqual(states.find((s) => s.state === 'MI'), { state: 'MI', accounts: 1, lines: 2 });
    const csv = f.subscribersCsv(rows).split('\r\n');
    assert.equal(csv.length, rows.length + 1);
    assert.match(csv.at(-1), /^None,"\t'=cmd\(\)"/, 'a name that is a formula is text, and no state is last');
  });

  test('kept on June 30 and December 31, late in the day, once, and up to three days late', () => {
    assert.equal(f.keepSubscriberCount(new Date('2027-06-30T17:00:00Z')), null, 'too early in the day');
    assert.equal(f.keepSubscriberCount(new Date('2027-07-01T02:30:00Z')), '2027-06-30');
    const kept = f.subscribersAsOf('2027-06-30').length;
    line(account({ name: 'Joined after', billing_state: 'TX' }), '1001');
    assert.equal(f.keepSubscriberCount(new Date('2027-07-01T03:30:00Z')), null);
    assert.equal(f.subscribersAsOf('2027-06-30').length, kept);
    assert.equal(f.subscribersNow().length, kept + 1);
    assert.equal(f.keepSubscriberCount(new Date('2028-01-02T12:00:00Z')), '2027-12-31', 'the server was down that night');
    assert.equal(f.keepSubscriberCount(new Date('2028-07-04T12:00:00Z')), null, 'four days late is another month’s count');
    assert.throws(() => f.subscribersAsOf('2026-06-30'), /No count/);
  });
});

describe('the outage log', () => {
  const now = new Date('2027-02-01T12:00:00Z');
  test('its length, the user-minutes, and what cannot be', () => {
    const o = f.addOutage({ started_at: '2027-02-01 10:00:00', what: 'Trunk down', lines: 40, numbers: 60 }, { ...by, now });
    assert.deepEqual([o.minutes, o.user_minutes, o.affected_911, o.ended_at], [120, 7200, 'unknown', null]);
    const { after: done } = f.changeOutage(o.id, { ended_at: '2027-02-01 10:45:00', affected_911: 'no', told: 'Everybody' }, { by: 'two@platform.example.com', now });
    assert.deepEqual([done.minutes, done.user_minutes, done.updated_by, done.created_by], [45, 2700, 'two@platform.example.com', by.by]);
    assert.throws(() => f.changeOutage(o.id, { ended_at: '2027-02-01 09:00:00' }, { ...by, now }), /before it started/);
    assert.throws(() => f.addOutage({ started_at: '2027-02-01 13:00:00', what: 'x' }, { ...by, now }), /future/);
    assert.throws(() => f.addOutage({ started_at: '2027-02-01 10:00:00', discovered_at: '2027-02-01 09:00:00', what: 'x' }, { ...by, now }), /noticed/);
    assert.match(f.outagesCsv(f.listOutages(now)), /45,Trunk down,,40,60,2700,No,No,Everybody/);
  });
});

describe('tax nobody has checked', () => {
  test('said until it is verified, and an invoice is made either way', async () => {
    const t = account({ name: 'New in Texas', billing_state: 'TX', service_start: '2026-12-01' });
    const row = () => db.prepare('SELECT * FROM tenants WHERE id = ?').get(t);
    assert.deepEqual(taxCheck(row()), { state: 'TX', state_name: 'Texas', checked: false, unchecked: ['tax rate and 911 fee'] });
    assert.equal(taxCheck({ billing_state: '' }), null);
    // In service with no bill yet: one email, and only one.
    const mine = () => mail().filter((m) => /New in Texas/.test(m.text));
    await f.runFilingReminders({ now: noon('2027-01-05') });
    await f.runFilingReminders({ now: noon('2027-01-06') });
    assert.equal(mine().length, 1);
    assert.match(mine()[0].text, /Texas/);
    assert.match(mine()[0].text, /\/tax/);
    // It holds nothing back.
    db.prepare("INSERT INTO billing_charges (tenant_id, description, quantity, unit_cents, taxable) VALUES (?,'Setup',1,5000,1)").run(t);
    const invoice = generateInvoice(t, '2027-01-01', { status: 'open' });
    assert.ok(invoice.total_cents >= 5000);
    db.prepare('DELETE FROM operator_notices').run();
    await f.runFilingReminders({ now: noon('2027-01-07') });
    assert.equal(mine().length, 1, 'an account that has had a bill is not a first one');
    db.prepare("UPDATE tax_rates SET verified_at = datetime('now') WHERE state = 'TX'").run();
    assert.equal(taxCheck(row()).checked, true);
    assert.equal(stateChecked(rateFor('TX')), true);
  });

  test('a state billed line by line is checked when all its lines are', () => {
    const ohio = { id: 0, billing_state: 'OH', billing_county: '', billing_city: '', address: '' };
    assert.equal(rateFor('OH').itemised, 1);
    db.prepare("UPDATE tax_rates SET verified_at = datetime('now') WHERE state = 'OH'").run();
    assert.equal(taxCheck(ohio).checked, false);
    assert.ok(taxCheck(ohio).unchecked.length > 0);
    db.prepare("UPDATE tax_surcharges SET verified_at = datetime('now') WHERE state IN ('US','OH') AND level IN ('federal','state')").run();
    assert.deepEqual(taxCheck(ohio), { state: 'OH', state_name: 'Ohio', checked: true, unchecked: [] });
  });
});

describe('unusual calling', () => {
  const DAY = '2026-12-20';
  let id = 0;
  const calls = (tenant, day, count, { numbers = count, answered = 0.8, seconds = 90 } = {}) => {
    const put = db.prepare("INSERT INTO cdrs (tenant_id, uniqueid, calldate, src, dst, direction, disposition, duration, billsec) VALUES (?,?,?,'1001',?,'outbound',?,?,?)");
    db.transaction(() => {
      for (let i = 0; i < count; i += 1) {
        const yes = i < count * answered;
        put.run(tenant, `u${id++}`, `${day} ${String(8 + (i % 12)).padStart(2, '0')}:00:00`, `+1303555${String(i % numbers).padStart(4, '0')}`, yes ? 'ANSWERED' : 'NO ANSWER', yes ? seconds : 20, yes ? seconds : 0);
      }
    })();
  };
  const before30 = (tenant, count, more) => { for (let d = 1; d <= 20; d += 1) calls(tenant, new Date(Date.parse(DAY) - d * 86_400_000).toISOString().slice(0, 10), count, more); };
  const keys = (tenant) => { const r = db.prepare('SELECT reasons FROM unusual_calls WHERE tenant_id = ?').get(tenant); return r ? JSON.parse(r.reasons).map((x) => x.key) : null; };
  const who = {};

  before(() => {
    const make = (name, usual, day) => { who[name] = account({ name }); if (usual) before30(who[name], ...usual); if (day) calls(who[name], DAY, ...day); };
    make('Office as ever', [30], [40]);
    make('Broken into', [20], [300, { answered: 0.1 }]);
    make('Short calls', [80, { numbers: 40 }], [80, { numbers: 40, seconds: 4 }]);
    // What it always does is not unusual, however it looks to anybody else.
    make('Collector', [400, { answered: 0.1, seconds: 5 }], [420, { answered: 0.1, seconds: 5 }]);
    make('Brand new, busy', null, [300, { answered: 0.9 }]);
    make('Brand new, normal', null, [40]);
    make('Small sample', [2], [6, { answered: 0 }]);
    make('Same number over and over', [30], [300, { numbers: 2 }]);
    make('Quiet', [30], null);
    // Written down three times by the switch: one call.
    who.Group = account({ name: 'Group' });
    for (let i = 0; i < 60; i += 1) for (let leg = 0; leg < 3; leg += 1) {
      insert('cdrs', { tenant_id: who.Group, uniqueid: `g${i}`, calldate: `${DAY} 10:00:00`, src: '1001', dst: `+1303777${String(i).padStart(4, '0')}`, direction: 'outbound', disposition: leg ? 'NO ANSWER' : 'ANSWERED', duration: 60, billsec: leg ? 0 : 60 });
    }
    // Neither 911 nor somebody at the next desk.
    who.Inside = account({ name: 'Inside' });
    for (let i = 0; i < 300; i += 1) insert('cdrs', { tenant_id: who.Inside, uniqueid: `i${i}`, calldate: `${DAY} 10:00:00`, src: '1001', dst: i % 2 ? '911' : String(1000 + i), direction: 'outbound', disposition: 'NO ANSWER' });
  });

  test('each account against itself', () => {
    u.lookAt(DAY);
    assert.deepEqual(Object.fromEntries(Object.keys(who).map((k) => [k, keys(who[k])])), {
      'Office as ever': null, 'Broken into': ['numbers', 'unanswered'], 'Short calls': ['short'], Collector: null,
      'Brand new, busy': ['numbers'], 'Brand new, normal': null, 'Small sample': null, 'Same number over and over': null,
      Quiet: null, Group: null, Inside: null,
    });
    const row = u.listUnusual().find((r) => r.account === 'Broken into');
    assert.match(row.reasons[0].text, /^Called 300 different numbers in a day\. Its busiest day of the last 30 was 20\.$/);
    assert.match(row.reasons[1].text, /^10% of 300 calls were answered\. 80% is usual for it\.$/);
  });

  test('once a day, one email, not again for the same account the next day, and nothing changed', async () => {
    const tenants = () => JSON.stringify(db.prepare('SELECT * FROM tenants').all());
    const before = tenants();
    setPlatformSetting('unusual_calls_through', '');
    assert.equal((await u.runUnusualCalls({ now: new Date('2026-12-21T00:30:00Z') })).day, null, 'yesterday may still be running');
    const first = await u.runUnusualCalls({ now: new Date('2026-12-21T01:30:00Z') });
    assert.equal(first.found.length, 3);
    assert.equal(first.told, 'owner@platform.example.com');
    assert.equal((await u.runUnusualCalls({ now: new Date('2026-12-21T02:30:00Z') })).day, null);
    assert.equal(mail().length, 1);
    assert.match(mail()[0].text, /Broken into[\s\S]*No call was stopped/);
    calls(who['Broken into'], '2026-12-21', 700, { answered: 0.05 });
    const second = await u.runUnusualCalls({ now: new Date('2026-12-22T03:00:00Z') });
    assert.deepEqual(second.found.map((x) => x.name), ['Broken into']);
    assert.equal(mail().length, 1, 'said the day before');
    assert.equal(u.listUnusual().length, 4);
    // Switched off: listed all the same.
    setPlatformSetting('unusual_calls_email', '0');
    setPlatformSetting('unusual_calls_through', '2026-12-19');
    db.prepare('DELETE FROM unusual_calls').run();
    await u.runUnusualCalls({ now: new Date('2026-12-21T05:00:00Z') });
    assert.equal(mail().length, 1);
    assert.equal(u.listUnusual().length, 3);
    assert.equal(tenants(), before);
    const row = u.markLooked(u.listUnusual()[0].id, 'Spoke to them', by);
    assert.deepEqual([row.note, row.looked_by], ['Spoke to them', by.by]);
  });
});

const ACTIONS = ['filing.added', 'filing.confirmed', 'filing.filed', 'outage.added', 'outage.changed', 'outage.removed', 'outage.exported', 'subscribers.exported'];

describe('what the operator writes in the activity log for itself', () => {
  test('is read by nobody else, by any way the log leaves', async () => {
    const { demoPortal, SUPER, ADMIN } = await import('./helpers/demo.js');
    const portal = await demoPortal({ prefix: 'aids-log-' });
    try {
      const NORTHWIND = 'admin@northwind.demo.com';
      const TECH = 'tech@northwind.example.com';
      // The second row is what the version before this one wrote.
      const { report, tenant, bounce } = portal.inDb(`
        const user = db.prepare("SELECT tenant_id FROM users WHERE email = '${ADMIN}'").get();
        const boss = db.prepare("SELECT * FROM staff WHERE email = '${NORTHWIND}'").get();
        db.prepare("INSERT INTO staff (email, name, password_hash, role, reseller_id, can_price) VALUES ('${TECH}', 'Tech', ?, 'reseller_tech', ?, 1)").run(boss.password_hash, boss.reseller_id);
        const log = db.prepare("INSERT INTO audit_log (actor_email, actor_role, reseller_id, tenant_id, action, entity, detail) VALUES (?, ?, ?, ?, ?, 'x', ?)");
        log.run('${SUPER}', 'super_admin', null, user.tenant_id, 'unusual_calls.looked_at', '{"note":"PRIVATE from before"}');
        log.run('${SUPER}', 'super_admin', null, user.tenant_id, 'tenant.updated', '{"name":"ORDINARY"}');
        log.run('${NORTHWIND}', 'reseller_admin', boss.reseller_id, null, 'payout.details_changed', '{"last4":"BANK-6789"}');
        log.run('${NORTHWIND}', 'reseller_admin', boss.reseller_id, null, 'reseller.tax_form_uploaded', '{"last4":"TAX-4321"}');
        const report = db.prepare("INSERT INTO unusual_calls (tenant_id, day) VALUES (?, '2026-12-20')").run(user.tenant_id).lastInsertRowid;
        const bounce = db.prepare("INSERT INTO mail_bounces (address, tenant_id, kind, source, detail) VALUES ('pat@acme.demo.com', ?, 'complaint', 'telnyx', 'SAIDSPAM')").run(user.tenant_id).lastInsertRowid;
        return { report, tenant: user.tenant_id, bounce };`);
      const as = async (who, path, opts = {}) => portal.call(path, { ...opts, token: await portal.login(who) });
      assert.equal((await as(SUPER, `/trust/unusual-calls/${report}`, { method: 'PUT', body: { note: 'PRIVATE suspect fraud by the owner' } })).status, 200);
      assert.equal((await as(SUPER, `/system/mail/returned/${bounce}/clear`, { method: 'POST', body: {} })).status, 200);

      const seen = async (who) => {
        const all = await as(who, '/system/audit?limit=500');
        assert.equal(all.status, 200, all.text);
        const csv = await as(who, '/system/audit?format=csv');
        const one = await as(who, `/system/audit?limit=500&tenantId=${tenant}`);
        const found = (await as(who, '/system/audit?q=PRIVATE')).body.total;
        const text = all.text + csv.text + one.text;
        return { ordinary: all.text.includes('ORDINARY') && csv.text.includes('ORDINARY'), note: /PRIVATE|unusual_calls/.test(text) || found > 0, spam: /SAIDSPAM/.test(text), bank: /BANK-6789|TAX-4321/.test(text) };
      };
      assert.deepEqual(await seen(ADMIN), { ordinary: true, note: false, spam: false, bank: false });
      assert.deepEqual(await seen(NORTHWIND), { ordinary: true, note: false, spam: true, bank: true });
      assert.deepEqual(await seen(TECH), { ordinary: true, note: false, spam: true, bank: false });
      assert.deepEqual(await seen(SUPER), { ordinary: true, note: true, spam: true, bank: true });

      // The account's own copy of everything, whoever makes it.
      const file = path.join(dir, 'export.zip');
      for (const who of [ADMIN, NORTHWIND, SUPER]) {
        const res = await fetch(`${portal.base}/tenants/${tenant}/export.zip`, { headers: { authorization: `Bearer ${await portal.login(who)}` } });
        assert.equal(res.status, 200, who);
        fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
        const log = execFileSync('unzip', ['-p', file, 'activity-log.csv'], { encoding: 'utf8' });
        assert.match(log, /ORDINARY/);
        assert.doesNotMatch(log, /PRIVATE|unusual_calls|SAIDSPAM/, who);
      }
      // Named, so that the operator still finds it from the account.
      const mine = (await as(SUPER, '/system/audit?q=suspect')).body.data[0];
      assert.deepEqual([mine.tenant_id, JSON.parse(mine.detail)], [null, { account: tenant, day: '2026-12-20', note: 'PRIVATE suspect fraud by the owner' }]);
    } finally {
      portal.stop();
    }
  });
});

describe('through the API', () => {
  test('the operator alone, and every change is in the activity log', async () => {
    const { demoPortal, SUPER, ADMIN } = await import('./helpers/demo.js');
    const portal = await demoPortal({ prefix: 'aids-api-' });
    try {
      const F = '/platform/filings';
      const paths = [
        [F], [`${F}/dates`, 'POST', { name: 'x', due_on: '2027-01-01', every_months: 12 }], [`${F}/dates/1`, 'PATCH', { status: 'not_ours' }], [`${F}/dates/1/filed`, 'POST', { filed_on: '2027-01-01' }], [`${F}/dates/1`, 'DELETE'],
        [`${F}/outages`, 'POST', { started_at: '2026-01-01T00:00:00Z', what: 'x' }], [`${F}/outages/1`, 'PATCH', { what: 'y' }], [`${F}/outages/1`, 'DELETE'], [`${F}/outages.csv`], [`${F}/subscribers.csv`],
        ['/trust/unusual-calls'], ['/trust/unusual-calls/email', 'PUT', { on: false }], ['/trust/unusual-calls/1', 'PUT', { note: 'x' }],
      ];
      for (const who of [ADMIN, 'admin@northwind.demo.com', 'user@acme.demo.com']) {
        const token = await portal.login(who).catch(() => 'none');
        for (const [path, method = 'GET', body] of paths) assert.ok([401, 403].includes((await portal.call(path, { token, method, body })).status), `${who} ${method} ${path}`);
      }
      const token = await portal.login(SUPER);
      const call = (path, method, body) => portal.call(path, { token, method, body });
      const page = (await call(F)).body.data;
      assert.equal(page.filings.length, 7);
      assert.ok(page.filings.every((x) => x.status === 'suggested'));
      assert.ok(page.states.length && page.in_service.lines > 0);
      const added = await call(`${F}/dates`, 'POST', { name: 'State report', due_on: '2027-06-01', every_months: 12, link: 'https://example.com/x' });
      assert.equal(added.status, 201, added.text);
      for (const bad of [{ name: '', due_on: '2027-06-01', every_months: 12 }, { name: 'x', due_on: '2027-02-30', every_months: 12 }, { name: 'x', due_on: '2027-06-01', every_months: 5 }, { name: 'x', due_on: '2027-06-01', every_months: 12, link: 'javascript:alert(1)' }]) {
        assert.equal((await call(`${F}/dates`, 'POST', bad)).status, 422, JSON.stringify(bad));
      }
      const id = added.body.data.id;
      assert.equal((await call(`${F}/dates/${id}`, 'PATCH', { due_on: '2027-06-02' })).body.data.due_on, '2027-06-02');
      assert.equal((await call(`${F}/dates/${id}/filed`, 'POST', { filed_on: '2027-05-30', next_due_on: '2027-06-01' })).status, 422);
      assert.equal((await call(`${F}/dates/${id}/filed`, 'POST', { filed_on: '2027-05-30', next_due_on: '2028-06-01' })).status, 200);
      assert.equal((await call(`${F}/dates/${id}`, 'DELETE')).status, 409, 'what was filed is kept');
      const o = await call(`${F}/outages`, 'POST', { started_at: '2026-12-01T10:00:00.000Z', what: 'Down', numbers: 10 });
      assert.equal(o.body.data.started_at, '2026-12-01 10:00:00');
      assert.equal((await call(`${F}/outages`, 'POST', { started_at: '2026-12-01 10:00', what: 'Down' })).status, 422);
      assert.equal((await call(`${F}/outages/${o.body.data.id}`, 'PATCH', { ended_at: '2026-12-01T11:00:00Z' })).body.data.user_minutes, 600);
      assert.match((await call(`${F}/outages.csv`)).text, /^Started \(UTC\)/);
      const csv = await call(`${F}/subscribers.csv`);
      assert.match(csv.text, /^State,Account,Reseller/);
      assert.equal((await call(`${F}/subscribers.csv?as_of=2020-06-30`)).status, 404);
      assert.equal((await call(`${F}/outages/${o.body.data.id}`, 'DELETE')).status, 200);
      const log = await call('/system/audit?limit=100');
      assert.equal(log.status, 200);
      for (const a of ACTIONS) assert.ok(log.text.includes(`"${a}"`), a);
      // The rate list and the schedule say it, to a reseller as well, and as they always did besides.
      const reseller = await portal.login('admin@northwind.demo.com');
      const rates = (await portal.call('/platform/tax-rates', { token: reseller })).body;
      assert.ok(rates.data.every((r) => r.checked === false && 'tax_pct' in r));
      const schedule = (await portal.call('/billing/schedule', { token: reseller })).body.data;
      assert.ok(schedule.every((r) => 'first_bill_tax_unchecked' in r && 'billing_day' in r));
    } finally {
      portal.stop();
    }
  });
});
