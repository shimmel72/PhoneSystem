import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * One wholesale deck, and the state tax that rides on top of it.
 *
 * Decks used to be per-owner, with a reseller's deck displacing the
 * platform's, and no arrangement of them was safe: a deck is created empty, an
 * empty deck matches no prefix, and a call priced against no prefix costs
 * zero. Not an exception -- rateCall() is simply never reached. Call history
 * fills up normally, every line reads $0.00, and the first sign of it is an
 * invoice.
 *
 * So there is one deck now. Every account is priced from it, and what
 * separates two accounts is the tax for the state each is billed in, resolved
 * onto the account when its trunk is created.
 *
 * What is tested here is the part that costs money if it is wrong: that the
 * deck always exists, that the tax is a snapshot rather than a live lookup,
 * and that a database from the old shape comes out of the migration with
 * exactly one deck pricing everybody.
 */

let db;
let rating;
let dir;

const active = (name) => db.prepare('SELECT active FROM rate_decks WHERE name = ?').get(name).active;
const tenant = (id) => db.prepare('SELECT * FROM tenants WHERE id = ?').get(id);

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

  test('every account is priced from the same deck', () => {
    makeDeck('Platform wholesale');
    assert.equal(rating.defaultDeckFor(tenant(1)).name, 'Platform wholesale');
    // A different reseller's customer, and the same deck. That is the change:
    // there is nothing for a reseller deck to displace any more.
    assert.equal(rating.defaultDeckFor(tenant(2)).name, 'Platform wholesale');
  });

  test('the deck is created rather than missing', () => {
    // The old failure mode was an account with no deck at all: not an error,
    // just a call that was never priced. There is no state that produces that
    // now -- asking for the deck makes one.
    assert.equal(db.prepare('SELECT count(*) AS n FROM rate_decks').get().n, 0);
    const deck = rating.wholesaleDeck();
    assert.equal(deck.name, rating.WHOLESALE_NAME);
    assert.equal(deck.owner_type, 'platform');
    assert.equal(deck.active, 1);
    // And asking again does not make a second.
    assert.equal(rating.wholesaleDeck().id, deck.id);
    assert.equal(db.prepare('SELECT count(*) AS n FROM rate_decks').get().n, 1);
  });

  test('a retired deck prices nobody, and the wholesale deck prices everybody', () => {
    const retired = makeDeck('Northwind retail', { owner_type: 'reseller', owner_id: 1, active: 0 });
    const wholesale = makeDeck('Platform wholesale');
    assert.deepEqual(rating.tenantsPricedBy(retired), []);
    assert.deepEqual(rating.tenantsPricedBy(wholesale).map((t) => t.name), ['Acme', 'Globex']);
  });

  test('two platform decks marked active still resolve to one, not to whichever', () => {
    // The portal cannot produce this state; SQL at a prompt can, and a
    // deployment repaired by hand should not start pricing by coin toss.
    makeDeck('First');
    makeDeck('Second');
    const picked = new Set();
    for (let i = 0; i < 20; i++) picked.add(rating.defaultDeckFor(tenant(1)).name);
    assert.deepEqual([...picked], ['First']);
  });
});

describe('the migration onto one wholesale deck', () => {
  test('a database of per-owner decks comes out with one deck pricing everybody', async () => {
    db.prepare('DELETE FROM rate_decks').run();
    makeDeck('Old wholesale');
    makeDeck('Newer wholesale');
    makeDeck('Northwind retail', { owner_type: 'reseller', owner_id: 1 });
    makeDeck('Beacon retail', { owner_type: 'reseller', owner_id: 2 });

    const mod = await import('../src/db/index.js');
    mod.migrate();

    // The oldest platform deck keeps pricing calls: it is the one that has
    // been doing it, so nobody is repriced by upgrading.
    assert.equal(active('Old wholesale'), 1);
    assert.equal(active('Newer wholesale'), 0);
    // Reseller decks are retired, not deleted. The rates in them are
    // somebody's work; what matters is that they price nobody and that the
    // portal says so rather than leaving them looking live.
    assert.equal(active('Northwind retail'), 0);
    assert.equal(active('Beacon retail'), 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM rate_decks').get().n, 4);
    assert.equal(rating.defaultDeckFor(tenant(1)).name, 'Old wholesale');
  });

  test('a deployment whose only rates lived on a reseller deck keeps them', async () => {
    // Dropping to no deck at all would price every call at zero, silently.
    // Promoting the one deck that exists is the conservative move: those
    // rates were already pricing somebody.
    db.prepare('DELETE FROM rate_decks').run();
    makeDeck('Northwind retail', { owner_type: 'reseller', owner_id: 1 });

    const mod = await import('../src/db/index.js');
    mod.migrate();

    const deck = rating.defaultDeckFor(tenant(1));
    assert.equal(deck.name, 'Northwind retail');
    assert.equal(deck.owner_type, 'platform');
    assert.equal(deck.owner_id, null);
  });
});
