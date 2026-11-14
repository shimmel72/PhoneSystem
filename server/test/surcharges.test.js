import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Itemised surcharges: federal and state universal service, and the state,
 * county and city lines, for the states billed that way -- Ohio first.
 *
 * What matters: an Ohio bill carries each charge as its own line at the rate
 * in the table, and those lines are what the invoice total is made of; the
 * county comes from the account, or from its ZIP code only when that ZIP is
 * in one county; a state that is not itemised is billed exactly as before;
 * and the shipped rates move an install forward without overwriting a rate
 * somebody set.
 */

let db;
let b;
let tax;
let s;
let seed;

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surch-'));
  process.env.DB_PATH = path.join(dir, 'test.db');
  const dbmod = await import('../src/db/index.js');
  db = dbmod.db;
  dbmod.migrate();
  b = await import('../src/services/billing.js');
  tax = await import('../src/services/tax.js');
  s = await import('../src/services/tax-surcharges.js');
  seed = await import('../src/lib/surcharge-seed.js');

  db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'NW','nw')").run();
  db.prepare(
    `INSERT INTO plans (id,name,description,monthly_price_cents,wholesale_price_cents,max_extensions,status)
     VALUES (1,'Business','',2500,1500,3,'active')`,
  ).run();
  const tenant = db.prepare(
    'INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,billing_state,billing_county,billing_city,address) VALUES (?,1,?,?,?,?,?,?,?)',
  );
  // Steel: Ohio, county chosen. Ridge: Ohio, county from its ZIP. Split: Ohio,
  // a ZIP in two counties. Keystone: Pennsylvania, not itemised.
  tenant.run(1, 'Steel', 'steel', 's.x', 'OH', 'Jefferson', '', '100 Market St, Steubenville, OH 43952');
  tenant.run(2, 'Ridge', 'ridge', 'r.x', 'OH', '', '', '1 Main St, Steubenville, OH 43952');
  tenant.run(3, 'Split', 'split', 'p.x', 'OH', '', '', '5 Broad St, Blacklick, OH 43004');
  tenant.run(4, 'Keystone', 'keystone', 'k.x', 'PA', '', '', '9 Penn Ave, Pittsburgh, PA 15222');
  const user = db.prepare(
    `INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id,plan_id,account_kind)
     VALUES (?,?,'x','customer_user',1,?,1,'phone')`,
  );
  for (const t of [1, 2, 3, 4]) for (let i = 0; i < 4; i++) user.run(`u${i}@t${t}.x`, `U${i}`, t);
});

const line = (rated, code) => rated.lines.find((l) => l.code === code);

describe('what ships', () => {
  test('federal USF, Ohio state lines and every Ohio county, none verified', () => {
    const rows = s.listSurcharges();
    const fusf = rows.find((r) => r.code === 'US:fusf');
    assert.equal(fusf.level, 'federal');
    assert.equal(fusf.rate, 42);
    assert.equal(fusf.applies_to_pct, 64.9, "the FCC's safe harbor for interconnected VoIP");
    assert.equal(fusf.review, 'quarterly');
    assert.equal(rows.find((r) => r.code === 'OH:sales').rate, 5.75);
    assert.equal(rows.find((r) => r.code === 'OH:state-usf').rate, 0, 'a place for a state fund, charging nothing');
    const counties = s.countiesOf('OH');
    assert.equal(counties.filter((c) => !c.name.includes('(')).length, 88);
    assert.equal(counties.find((c) => c.name === 'Jefferson').rate, 1.5);
    assert.equal(counties.find((c) => c.name === 'Cuyahoga').rate, 2.25);
    assert.ok(counties.some((c) => c.name === 'Delaware (COTA)'), 'the part of a county inside a transit authority is its own entry');
    assert.ok(rows.every((r) => !r.verified_at));
    assert.deepEqual(s.itemisedStates(), [{ state: 'OH', name: 'Ohio' }]);
    assert.equal(tax.rateFor('OH').e911_cents, 60, 'ORC 128.41 as of 30 September 2025');
  });

  test('an install on the old 40-cent 911 fee is moved to 60; a verified or edited one is not', () => {
    const run = (cents, verified) => {
      db.exec('DELETE FROM tax_surcharges');
      db.prepare('UPDATE tax_rates SET e911_cents = ?, verified_at = ?, itemised = 0 WHERE state = ?').run(cents, verified, 'OH');
      seed.syncShippedSurcharges(db);
      return tax.rateFor('OH');
    };
    assert.equal(run(40, null).e911_cents, 60);
    assert.equal(run(40, '2026-01-01 00:00:00').e911_cents, 40, 'somebody checked it: theirs');
    assert.equal(run(75, null).e911_cents, 75, 'not a figure the platform shipped: theirs');
    assert.equal(run(60, null).itemised, 1);
  });

  test('a new shipped rate moves an untouched row and leaves an edited one', () => {
    const jefferson = () => db.prepare("SELECT * FROM tax_surcharges WHERE code = 'OH:county:Jefferson'").get();
    const monroe = () => db.prepare("SELECT * FROM tax_surcharges WHERE code = 'OH:county:Monroe'").get();
    // As though the last release shipped Jefferson and Monroe at 1.25: one
    // left alone since, one set by hand to 1.4.
    db.prepare('UPDATE tax_surcharges SET rate = 1.25, seed_rate = 1.25 WHERE id = ?').run(jefferson().id);
    db.prepare('UPDATE tax_surcharges SET rate = 1.4, seed_rate = 1.25 WHERE id = ?').run(monroe().id);
    const result = seed.syncShippedSurcharges(db);
    assert.equal(jefferson().rate, 1.5, 'untouched: takes the new figure');
    assert.equal(monroe().rate, 1.4, 'set by hand: kept');
    assert.equal(monroe().seed_rate, 1.5);
    assert.ok(result.moved.some((m) => /Jefferson/.test(m)));
    assert.ok(result.kept.some((m) => /Monroe/.test(m)));
    assert.deepEqual(s.surchargeReview().differs.map((d) => d.name), ['Monroe County sales tax']);
    s.updateSurcharge(monroe().id, { rate: 1.5 });
    // Run again: nothing to do, nothing added twice.
    const again = seed.syncShippedSurcharges(db);
    assert.equal(again.added, 0);
    assert.deepEqual(again.moved, []);
  });
});

describe('the calculation', () => {
  test('an Ohio bill: federal USF on the interstate share, state, county, and the 911 fee per line', () => {
    const rated = tax.taxOn({ state: 'OH', county: 'Jefferson', subtotalCents: 10000, seats: 4 });
    assert.equal(rated.itemised, true);
    assert.deepEqual(rated.lines.map((l) => l.code), ['US:fusf', 'OH:sales', 'OH:county:Jefferson', 'OH:e911']);
    // 42% of 64.9% of $100.00.
    assert.equal(line(rated, 'US:fusf').base_cents, 6490);
    assert.equal(line(rated, 'US:fusf').amount_cents, 2726);
    assert.equal(line(rated, 'OH:sales').amount_cents, 575);
    assert.equal(line(rated, 'OH:county:Jefferson').amount_cents, 150);
    assert.equal(line(rated, 'OH:e911').amount_cents, 240);
    assert.equal(line(rated, 'OH:e911').name, 'Ohio Next Generation 9-1-1 Access Fee');
    assert.equal(rated.tax_cents, 2726 + 575 + 150);
    assert.equal(rated.e911_cents, 240);
    assert.equal(rated.total_cents, rated.lines.reduce((t, l) => t + l.amount_cents, 0), 'the lines are the total');
    assert.equal(rated.tax_pct, 34.508);
    assert.deepEqual(rated.warnings, []);
    // The state's old single percentage is on none of it.
    assert.ok(!rated.lines.some((l) => l.code === 'OH:tax'));
  });

  test('no county: the county line is left off and said to be', () => {
    const rated = tax.taxOn({ state: 'OH', subtotalCents: 10000, seats: 4 });
    assert.ok(!rated.lines.some((l) => l.level === 'county'));
    assert.match(rated.warnings[0], /No county is set/);
  });

  test('a state that is not itemised is taxed as it always was, with no federal line', () => {
    const pa = tax.rateFor('PA');
    const rated = tax.taxOn({ state: 'PA', county: 'Allegheny', subtotalCents: 10000, seats: 4 });
    assert.equal(rated.itemised, false);
    assert.equal(rated.tax_cents, Math.round(10000 * pa.tax_pct) / 100);
    assert.equal(rated.e911_cents, pa.e911_cents * 4);
    assert.deepEqual(rated.lines.map((l) => l.code), ['PA:tax', 'PA:e911']);
    assert.equal(tax.taxOn({ state: 'ZZ', subtotalCents: 10000, seats: 4 }).known, false);
  });

  test('a city surcharge and a per-line fee, added by hand, reach the bills of that city only', () => {
    const city = s.addSurcharge({ state: 'OH', level: 'city', jurisdiction: 'Steubenville', name: 'Steubenville right-of-way fee', rate: 2 });
    const flat = s.addSurcharge({ state: 'OH', level: 'state', name: 'Ohio relay service fee', kind: 'per_line', rate: 5 });
    assert.equal(city.seed_rate, null);
    const inCity = tax.taxOn({ state: 'OH', county: 'Jefferson', city: 'steubenville', subtotalCents: 10000, seats: 4 });
    assert.equal(line(inCity, city.code).amount_cents, 200);
    assert.equal(line(inCity, flat.code).amount_cents, 20);
    assert.equal(inCity.lines[inCity.lines.length - 2].level, 'city', 'federal, state, county, city, then the 911 fee');
    const elsewhere = tax.taxOn({ state: 'OH', county: 'Jefferson', city: 'Toronto', subtotalCents: 10000, seats: 4 });
    assert.equal(line(elsewhere, city.code), undefined);
    // Switched off, it is on nobody's bill; one that came with the platform cannot be removed.
    s.updateSurcharge(flat.id, { enabled: false });
    assert.equal(line(tax.taxOn({ state: 'OH', county: 'Jefferson', subtotalCents: 10000, seats: 4 }), flat.code), undefined);
    s.removeSurcharge(flat.id);
    s.removeSurcharge(city.id);
    assert.throws(() => s.removeSurcharge(s.listSurcharges().find((r) => r.code === 'US:fusf').id), /Switch it off/);
    // Only for a state billed this way, and only a county it has.
    assert.throws(() => s.addSurcharge({ state: 'PA', level: 'state', name: 'x', rate: 1 }), /not billed with itemised/);
    assert.throws(() => s.addSurcharge({ state: 'OH', level: 'county', jurisdiction: 'Nowhere', name: 'x', rate: 1 }), /not a county/);
  });

  test('changing a rate un-verifies it; verifying is only ever said', () => {
    const row = s.listSurcharges().find((r) => r.code === 'OH:sales');
    assert.ok(s.updateSurcharge(row.id, { verifiedBy: 'ops@x' }).verified_at);
    assert.ok(s.updateSurcharge(row.id, { note: 'typo' }).verified_at, 'a note is not a new rate');
    assert.equal(s.updateSurcharge(row.id, { rate: 6 }).verified_at, null);
    s.updateSurcharge(row.id, { rate: 5.75 });
  });

  test('a rate reset every quarter is flagged once a new quarter starts', () => {
    assert.deepEqual(s.surchargeReview(new Date()).stale, []);
    const nextQuarter = new Date(Date.UTC(new Date().getUTCFullYear() + 1, 0, 2));
    assert.deepEqual(s.surchargeReview(nextQuarter).stale.map((r) => r.name), ['Federal Universal Service Fund']);
  });
});

describe('which county', () => {
  test('a ZIP in one county names it; a ZIP in two names both', () => {
    assert.deepEqual(s.countiesForZip('OH', '43952'), ['Jefferson']);
    assert.deepEqual(s.countiesForZip('OH', '43952-1234'), ['Jefferson']);
    assert.deepEqual(s.countiesForZip('OH', '43004'), ['Franklin', 'Licking']);
    assert.deepEqual(s.countiesForZip('OH', '15222'), []);
    assert.deepEqual(s.countiesForZip('PA', '43952'), []);
    assert.equal(s.zipFromAddress('100 Market St, Steubenville, OH 43952'), '43952');
    assert.equal(s.zipFromAddress('Suite 43952, Columbus'), '');
  });

  test("the account's choice wins, then a ZIP that is in one county; a ZIP in two resolves to nothing", () => {
    const t = (id) => db.prepare('SELECT * FROM tenants WHERE id = ?').get(id);
    assert.deepEqual(
      (({ county, source }) => ({ county, source }))(s.resolveBillingPlace(t(1))),
      { county: 'Jefferson', source: 'chosen on the account' },
    );
    const ridge = s.resolveBillingPlace(t(2));
    assert.equal(ridge.county, 'Jefferson');
    assert.match(ridge.source, /ZIP 43952 of the account address/);
    const split = s.resolveBillingPlace(t(3));
    assert.equal(split.county, '');
    assert.deepEqual(split.candidates, ['Franklin', 'Licking']);
    assert.match(split.source, /more than one county/);
    assert.equal(s.resolveBillingPlace(t(4)).county, '', 'Pennsylvania has no counties in the table');
    // A verified 911 address is believed over the typed one.
    db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (30,3,'1001','Desk')").run();
    db.prepare(
      "INSERT INTO devices (id,tenant_id,extension_id,label,kind,sip_username,sip_password,status) VALUES (31,3,30,'Desk','desk_phone','split-1001','pw','active')",
    ).run();
    db.prepare(
      `INSERT INTO e911_locations (tenant_id, device_id, caller_name, street, city, state, postal_code, status)
       VALUES (3, 31, 'Split', '5 Broad St', 'Columbus', 'OH', '43215', 'verified')`,
    ).run();
    assert.equal(s.resolveBillingPlace(t(3)).county, 'Franklin');
    db.prepare('DELETE FROM e911_locations WHERE tenant_id = 3').run();
  });
});

describe('on the invoice', () => {
  test("an Ohio invoice's tax is its surcharge lines, kept with it", () => {
    const inv = b.generateInvoice(1, '2030-01-01');
    // Four seats at $25.00.
    assert.equal(inv.subtotal_cents, 10000);
    const lines = b.invoiceSurcharges(inv.id);
    assert.deepEqual(lines.map((l) => l.name), [
      'Federal Universal Service Fund',
      'Ohio state sales tax',
      'Jefferson County sales tax',
      'Ohio Next Generation 9-1-1 Access Fee',
    ]);
    assert.equal(inv.tax_cents, lines.reduce((t, l) => t + l.amount_cents, 0));
    assert.equal(inv.tax_cents, 2726 + 575 + 150 + 240);
    assert.equal(inv.total_cents, 10000 + inv.tax_cents);
    assert.equal(inv.tax_state, 'OH');
    assert.equal(inv.tax_county, 'Jefferson');
    assert.equal(inv.e911_cents, 240);
  });

  test('the county worked out from the ZIP is charged; an unresolved one is not', () => {
    const ridge = b.generateInvoice(2, '2030-01-01');
    assert.equal(ridge.tax_county, 'Jefferson');
    assert.ok(b.invoiceSurcharges(ridge.id).some((l) => l.code === 'OH:county:Jefferson'));
    const split = b.generateInvoice(3, '2030-01-01');
    assert.equal(split.tax_county, '');
    assert.ok(!b.invoiceSurcharges(split.id).some((l) => l.level === 'county'));
    assert.equal(split.tax_cents, 2726 + 575 + 240);
  });

  test('a rate changed afterwards does not rewrite an invoice already made', () => {
    const before = b.invoiceSurcharges(db.prepare("SELECT id FROM invoices WHERE tenant_id = 1 AND period_start = '2030-01-01'").get().id);
    const fusf = s.listSurcharges().find((r) => r.code === 'US:fusf');
    s.updateSurcharge(fusf.id, { rate: 30 });
    const after = b.invoiceSurcharges(db.prepare("SELECT id FROM invoices WHERE tenant_id = 1 AND period_start = '2030-01-01'").get().id);
    assert.deepEqual(after, before);
    const next = b.generateInvoice(1, '2030-02-01');
    assert.equal(b.invoiceSurcharges(next.id)[0].amount_cents, Math.round(6490 * 0.3));
    s.updateSurcharge(fusf.id, { rate: 42 });
  });

  test('the estimate a customer reads all month carries the same lines', () => {
    const usage = b.usageSummary(1, '2030-03-01', '2030-04-01');
    assert.equal(usage.tax.itemised, true);
    assert.equal(usage.tax_cents, 2726 + 575 + 150 + 240);
    assert.equal(usage.tax_place.county, 'Jefferson');
    assert.equal(usage.estimated_total_cents, 10000 + usage.tax_cents);
  });

  test('a Pennsylvania invoice is as it was, with its two lines kept too', () => {
    const pa = tax.rateFor('PA');
    const inv = b.generateInvoice(4, '2030-01-01');
    assert.equal(inv.tax_cents, Math.round((10000 * pa.tax_pct) / 100) + pa.e911_cents * 4);
    assert.deepEqual(b.invoiceSurcharges(inv.id).map((l) => l.code), ['PA:tax', 'PA:e911']);
    assert.equal(inv.tax_county, '');
  });

  test('the tax report lists what is owed to each jurisdiction, by quarter', async () => {
    const { taxReport, taxReportCsv, CSV_SECTIONS } = await import('../src/services/tax-report.js');
    const year = Number(new Date().toISOString().slice(0, 4));
    const report = taxReport(year);
    const jefferson = report.by_surcharge.find((r) => r.code === 'OH:county:Jefferson');
    // Steel twice (January and February) and Ridge once.
    assert.equal(jefferson.invoices, 3);
    assert.equal(jefferson.amount_cents, 450);
    assert.equal(jefferson.base_cents, 30000);
    const fusf = report.by_surcharge.find((r) => r.code === 'US:fusf');
    assert.equal(fusf.level, 'federal');
    assert.match(fusf.rates, /42% of 64\.9%/);
    assert.match(fusf.rates, /30% of 64\.9%/, 'both rates that were charged in the quarter are named');
    assert.ok(CSV_SECTIONS.includes('surcharges'));
    const csv = taxReportCsv(report, 'surcharges');
    assert.match(csv.split('\n')[0], /^Quarter,Owed to,State,County or city,Surcharge,Rate charged/);
    assert.match(csv, /County,OH,Jefferson,Jefferson County sales tax,1\.5%,3,300\.00,,4\.50/);
  });
});

describe('quotes', () => {
  test('a quote for an Ohio county carries the county line, and hands the county to the account', async () => {
    const q = await import('../src/services/quotes.js');
    const totals = q.totalsFor([{ kind: 'seat', recurring: 1, quantity: 4, unit_cents: 2500, wholesale_unit_cents: 1500 }], {
      billingState: 'OH',
      billingCounty: 'Jefferson',
    });
    assert.deepEqual(totals.tax.lines.map((l) => l.code), ['US:fusf', 'OH:sales', 'OH:county:Jefferson', 'OH:e911']);
    assert.equal(totals.monthly_with_tax_cents, 10000 + 2726 + 575 + 150 + 240);
    const without = q.totalsFor([{ kind: 'seat', recurring: 1, quantity: 4, unit_cents: 2500, wholesale_unit_cents: 1500 }], { billingState: 'OH' });
    assert.match(without.tax.warnings[0], /No county is set/);
  });
});

describe('the refresh script', () => {
  test("reads the Department of Taxation's file into counties and ZIP codes, and refuses a bad one", async () => {
    const { build } = await import('../../scripts/ohio-tax-rates.mjs');
    const head = 'Zip,Multiple Counties,County,Rate\n';
    const all = JSON.parse(fs.readFileSync(new URL('../src/data/ohio-sales-tax.json', import.meta.url), 'utf8'));
    const rows = all.counties.map((c, i) => `${44000 + i},,${c.name},${(c.total_pct / 100).toFixed(4)}`).join('\n');
    const data = build(`${head}${rows}\n44000,*,Allen,0.0685\n`, { asOf: '2027-01-02' });
    assert.equal(data.counties.find((c) => c.name === 'Jefferson').local_pct, 1.5);
    assert.deepEqual(data.zips['44000'], ['Adams', 'Allen']);
    assert.throws(() => build(`${head}43952,,Jefferson,0.0725\n`, { asOf: 'x' }), /only 1 counties/);
    assert.throws(() => build(`${head}${rows}\n43953,,Jefferson,0.0750\n`, { asOf: 'x' }), /two rates/);
    assert.throws(() => build(`${head}${rows.replace(/,Adams,0\.0725/, ',Adams,0.0500')}\n`, { asOf: 'x' }), /outside what Ohio allows/);
  });
});
