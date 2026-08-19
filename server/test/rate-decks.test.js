import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Rate decks: making them, and which one prices a call.
 *
 * There were no routes to create, rename or delete a deck -- only to edit the
 * rates inside one. Every deck on every deployment came from the seed, and a
 * platform administrator who wanted a new one had no way to make it.
 *
 * Adding that is the small half. The large half is that a second deck for one
 * owner had no defined meaning: defaultDeckFor() was `LIMIT 1` with no ORDER
 * BY, so which deck priced a reseller's calls was whatever SQLite returned,
 * and it could differ between the live rating of a call and the re-rate that
 * followed. Nothing would have shown the disagreement -- two numbers on two
 * screens, both plausible.
 *
 * So most of this is about the states that cost money: a deck in effect with
 * nothing in it (every call free), a deleted deck with nothing to fall back to
 * (every call free), and a delete that quietly moves a reseller's customers
 * onto wholesale rates.
 */

let db;
let rating;
let dir;

const deckId = (name) => db.prepare('SELECT id FROM rate_decks WHERE name = ?').get(name).id;
const active = (name) => db.prepare('SELECT active FROM rate_decks WHERE name = ?').get(name).active;
const tenant = (id) => db.prepare('SELECT * FROM tenants WHERE id = ?').get(id);

/** A deck with one prefix in it, so it can legitimately be put in effect. */
function makeDeck(name, { owner_type = 'platform', owner_id = null, active: on = 1, rates = 1 } = {}) {
  const info = db
    .prepare('INSERT INTO rate_decks (owner_type, owner_id, name, currency, active) VALUES (?,?,?,?,?)')
    .run(owner_type, owner_id, name, 'USD', on);
  for (let i = 0; i < rates; i++) {
    db.prepare('INSERT INTO rates (deck_id, prefix, millicents_per_min) VALUES (?,?,?)')
      .run(info.lastInsertRowid, String(i + 1), 900);
  }
  return info.lastInsertRowid;
}

describe('which deck prices a call', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decks-'));
    process.env.DB_PATH = path.join(dir, 'd.db');
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    rating = await import('../src/services/rating.js');

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'Northwind','nw')").run();
    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (2,'Beacon','bc')").run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')",
    ).run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (2,2,'Globex','globex','g.x')",
    ).run();
  });

  beforeEach(() => {
    db.prepare('DELETE FROM rate_decks').run();
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("a reseller's own deck beats the platform's", () => {
    makeDeck('Platform wholesale');
    makeDeck('Northwind retail', { owner_type: 'reseller', owner_id: 1 });
    assert.equal(rating.defaultDeckFor(tenant(1)).name, 'Northwind retail');
    // Beacon has none of their own, so they fall through -- which is what
    // makes a new reseller work on day one.
    assert.equal(rating.defaultDeckFor(tenant(2)).name, 'Platform wholesale');
  });

  test('a draft deck does not price anything, however new it is', () => {
    // The failure this prevents: a deck is created empty, so one that took
    // effect on creation would match no prefix and rate every call at zero --
    // on live traffic, discovered on an invoice.
    makeDeck('Northwind retail', { owner_type: 'reseller', owner_id: 1 });
    makeDeck('Northwind 2027', { owner_type: 'reseller', owner_id: 1, active: 0, rates: 0 });
    assert.equal(rating.defaultDeckFor(tenant(1)).name, 'Northwind retail');
  });

  test('two decks marked active still resolve to one, not to whichever', () => {
    // The portal cannot produce this state; SQL at a prompt can, and a
    // deployment that has been repaired by hand should not start pricing by
    // coin toss. Lowest id wins, and it wins every time.
    makeDeck('First', { owner_type: 'reseller', owner_id: 1 });
    makeDeck('Second', { owner_type: 'reseller', owner_id: 1 });
    const picked = new Set();
    for (let i = 0; i < 20; i++) picked.add(rating.defaultDeckFor(tenant(1)).name);
    assert.deepEqual([...picked], ['First']);
  });

  test('an account with nothing to fall back on has no deck at all', () => {
    // Not an exception, and that is the danger: rateCall() is simply never
    // reached and the call costs nothing.
    assert.equal(rating.defaultDeckFor(tenant(1)), undefined);
  });

  test('which accounts a deck prices is answered by asking, not by its owner', () => {
    // A platform deck prices every account whose reseller has no deck of its
    // own -- which is not something the deck row knows about itself.
    const platform = makeDeck('Platform wholesale');
    const nw = makeDeck('Northwind retail', { owner_type: 'reseller', owner_id: 1 });
    assert.deepEqual(rating.tenantsPricedBy(nw).map((t) => t.name), ['Acme']);
    assert.deepEqual(rating.tenantsPricedBy(platform).map((t) => t.name), ['Globex']);
  });
});

describe('the migration onto one deck per owner', () => {
  test('an owner who already had two decks comes out with one in effect', async () => {
    // `active` defaults to 1, which is right for one deck per owner and wrong
    // for anybody who already had two -- they would come out of the migration
    // with both marked active, which is the same ambiguity in a new place.
    //
    // Set up as the pre-migration shape, then migrate() again: it is
    // idempotent, and this is the state it has to settle.
    db.prepare('DELETE FROM rate_decks').run();
    makeDeck('Old retail', { owner_type: 'reseller', owner_id: 1 });
    makeDeck('Newer retail', { owner_type: 'reseller', owner_id: 1 });
    makeDeck('Platform wholesale');
    makeDeck('Beacon retail', { owner_type: 'reseller', owner_id: 2 });

    const mod = await import('../src/db/index.js');
    mod.migrate();

    // The oldest keeps pricing their calls: it is the one the old `LIMIT 1`
    // most likely returned, so nobody is repriced by upgrading.
    assert.equal(active('Old retail'), 1);
    assert.equal(active('Newer retail'), 0);
    // Owners with a single deck are untouched, including a different
    // reseller -- the "one per owner" rule is per owner, not per table.
    assert.equal(active('Platform wholesale'), 1);
    assert.equal(active('Beacon retail'), 1);
  });
});
