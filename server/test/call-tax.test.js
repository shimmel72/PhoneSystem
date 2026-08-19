import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The tax that rides on top of the wholesale rate.
 *
 * Every account on the platform is priced from the same deck, so what makes
 * carrying a minute for one customer cost more than for another is where they
 * are billed. That rate is resolved and written onto the account when its
 * trunk is created, and this is what that has to get right:
 *
 *   - a state is read from an address only when the text actually ends in one.
 *     Guessing is how an account gets billed the wrong state with nothing on
 *     any screen to say so.
 *   - an unresolvable state is 0%, said out loud. Borrowing the nearest rate
 *     to hand would be a number nobody could tell was wrong.
 *   - it is a snapshot. Correcting a typo in the tax table must not silently
 *     re-cost every call ever placed from that state.
 *   - cost and tax stay in separate columns all the way to the invoice.
 */

describe('the tax on top of wholesale', () => {
  let taxDir;
  let taxDb;
  let rate;
  let tenantTax;

  before(async () => {
    taxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calltax-'));
    process.env.DB_PATH = path.join(taxDir, 'd.db');
    const mod = await import('../src/db/index.js');
    mod.migrate();
    taxDb = mod.db;
    rate = await import('../src/services/rating.js');
    tenantTax = await import('../src/services/tenant-tax.js');

    taxDb.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'Northwind','nw')").run();
    taxDb.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,address) VALUES (1,1,'Acme','acme','a.x','1400 Carnegie Ave, Cleveland, OH 44115')",
    ).run();
    taxDb.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,address) VALUES (2,1,'Nowhere','nowhere','n.x','somewhere else')",
    ).run();

    const deck = rate.wholesaleDeck();
    taxDb.prepare('INSERT INTO rates (deck_id, prefix, millicents_per_min, increment_sec) VALUES (?,?,?,?)')
      .run(deck.id, '1', 60000, 60);
  });

  after(() => fs.rmSync(taxDir, { recursive: true, force: true }));

  test('a state is read off the end of an address, and only in the shape one ends in', () => {
    assert.equal(tenantTax.stateFromAddress('1400 Carnegie Ave, Cleveland, OH 44115'), 'OH');
    assert.equal(tenantTax.stateFromAddress('600 Congress Ave, Austin, TX'), 'TX');
    // Free text that merely contains two letters is not an address. Guessing
    // here is how an account gets billed the wrong state's tax with nothing
    // on any screen to say so.
    assert.equal(tenantTax.stateFromAddress('somewhere else'), '');
    assert.equal(tenantTax.stateFromAddress(''), '');
  });

  test('resolving writes the rate onto the account and says where it came from', () => {
    const row = taxDb.prepare('SELECT * FROM tenants WHERE id=1').get();
    const out = tenantTax.applyTenantTax({ db: taxDb, tenant: row });
    assert.equal(out.state, 'OH');
    assert.equal(out.source, 'account address');
    assert.equal(out.known, true);
    assert.ok(out.tax_pct > 0);
    assert.equal(out.warning, null);

    const after = taxDb.prepare('SELECT * FROM tenants WHERE id=1').get();
    assert.equal(after.tax_state, 'OH');
    assert.equal(after.tax_pct, out.tax_pct);
    assert.ok(after.tax_set_at);
  });

  test('an unresolvable state is 0% and says so, rather than borrowing somebody else’s', () => {
    const row = taxDb.prepare('SELECT * FROM tenants WHERE id=2').get();
    const out = tenantTax.applyTenantTax({ db: taxDb, tenant: row });
    assert.equal(out.state, '');
    assert.equal(out.tax_pct, 0);
    assert.equal(out.known, false);
    assert.match(out.warning, /no state tax/i);
  });

  test('resolving again leaves an account where it is unless it is forced', () => {
    // Provisioning runs more than once -- a second trunk, a re-run. None of
    // those should quietly move an account onto a rate that has been edited
    // since it was set up.
    taxDb.prepare('UPDATE tax_rates SET tax_pct = 99 WHERE state = ?').run('OH');
    const row = taxDb.prepare('SELECT * FROM tenants WHERE id=1').get();
    const again = tenantTax.applyTenantTax({ db: taxDb, tenant: row });
    assert.equal(again.changed, false);
    assert.notEqual(taxDb.prepare('SELECT tax_pct FROM tenants WHERE id=1').get().tax_pct, 99);

    const forced = tenantTax.applyTenantTax({
      db: taxDb,
      tenant: taxDb.prepare('SELECT * FROM tenants WHERE id=1').get(),
      force: true,
    });
    assert.equal(forced.tax_pct, 99);
  });

  test('the tax is costed beside the wholesale rate, never folded into it', () => {
    // One minute at 60000 millicents = 60 cents wholesale. The two accounts
    // pay the same rate for the same call and cost different amounts to
    // carry, which is the entire point of keeping the columns apart.
    const priced = rate.rateCall({
      deckId: rate.wholesaleDeck().id,
      dialed: '12165551234',
      billsec: 60,
      taxPct: 10,
    });
    assert.equal(priced.costCents, 60);
    assert.equal(priced.taxCents, 6);

    const untaxed = rate.rateCall({
      deckId: rate.wholesaleDeck().id,
      dialed: '12165551234',
      billsec: 60,
      taxPct: 0,
    });
    assert.equal(untaxed.costCents, 60);
    assert.equal(untaxed.taxCents, 0);
  });

  test('an internal call carries no cost and no tax', () => {
    const priced = rate.rateCall({
      deckId: rate.wholesaleDeck().id,
      dialed: '1001',
      billsec: 60,
      direction: 'internal',
      taxPct: 10,
    });
    assert.equal(priced.costCents, 0);
    assert.equal(priced.taxCents, 0);
  });
});

