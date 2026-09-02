import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Reading a carrier's own rate deck.
 *
 * Both failures this guards against are silent, and silent in the direction
 * that flatters you -- which is the worst direction for a number you are about
 * to set prices from.
 *
 * *Commas inside quoted fields.* A carrier deck is full of destination names
 * containing them: "United States, Alaska", "Congo, Democratic Republic". A
 * naive split on "," shifts every column after the label, the rate column then
 * holds a country name, Number() gives NaN, and the row is skipped. Fifty
 * thousand rows quietly become nine hundred, with no error anywhere and a
 * blended rate computed from whichever rows happened to survive.
 *
 * *Ambiguous column names.* A Telnyx export can carry "Country Code",
 * "Destination Code" and "Currency Code" at once, and "Rate Effective Date"
 * beside "Rate Per Minute". Taking the first header containing "code" or
 * "rate" picks whichever comes first in the file. A country code matches no
 * dialled number, so every lookup falls through to the catch-all; a date
 * parses as a number and prices calls at four hundred thousand cents a minute
 * or at zero.
 *
 * The fixture below is built to break the old reader on both counts.
 */

const ROOT = path.join(import.meta.dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'pricing.mjs');
let dir;
let deck;

const run = (...args) =>
  execFileSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8' });

describe('reading a carrier rate deck', () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-deck-'));
    deck = path.join(dir, 'carrier.csv');
    // Column order chosen so a first-match-wins reader picks the wrong one
    // every time: Country Code before Destination Code, Rate Effective Date
    // before Rate Per Minute.
    fs.writeFileSync(
      deck,
      [
        'Country Code,Destination,Destination Code,Rate Effective Date,Rate Per Minute,Currency Code',
        'US,"United States, Alaska",1907,2026-01-01,0.0055,USD',
        'US,United States,1,2026-01-01,0.0050,USD',
        'US,"United States, Premium",1900,2026-01-01,0.0950,USD',
        'GB,United Kingdom,44,2026-01-01,0.0120,USD',
        'CD,"Congo, Democratic Republic",243,2026-01-01,0.2400,USD',
        'MX,Mexico,52,2026-01-01,0.0190,USD',
      ].join('\n'),
    );
  });

  after(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('every row is read, not just the ones without commas in a name', () => {
    const out = run('--csv', deck, '--summarise');
    // Six rows in, six prefixes out. The old reader dropped the three with a
    // quoted comma -- and dropped them without saying so.
    assert.match(out, /6 prefixes/);
  });

  test('the right columns are chosen out of an ambiguous header', () => {
    const out = run('--csv', deck, '--summarise');
    assert.match(out, /Columns read: destination code, rate per minute/);
    // And the rate that arrives is the rate in the file, not a parsed date.
    assert.match(out, /US & Canada\s+0\.5000c\/min/);
  });

  test('a destination whose name contains a comma keeps its rate', () => {
    const out = run('--csv', deck, '--summarise');
    // 24c/min, the most expensive row, and one of the quoted ones.
    assert.match(out, /most expensive\s+24\.0000c\/min\s+Congo, Democratic Republic/);
  });

  test('the summary is small enough to paste and says what it read', () => {
    const out = run('--csv', deck, '--summarise');
    const block = out.slice(out.indexOf('paste from here'), out.indexOf('to here'));
    assert.ok(block.split('\n').length < 40, 'the digest has grown too big to paste');
    // The two numbers somebody actually needs out of a deck.
    assert.match(block, /US & Canada/);
    assert.match(block, /most expensive/);
  });

  test('a deck read with the wrong columns is refused, not priced at zero', () => {
    // The failure this whole area exists to prevent: a deck that parses into
    // nothing looks like a wonderful margin until the first invoice.
    const junk = path.join(dir, 'junk.csv');
    fs.writeFileSync(junk, ['prefix,rate', 'notanumber,alsonotanumber', 'x,y'].join('\n'));

    let out = '';
    let failed = false;
    try {
      run('--csv', junk, '--summarise');
    } catch (err) {
      failed = true;
      // The script prints its reason to stdout and exits 1, so the useful
      // half is on the error object rather than in its message. Asserting
      // only that it threw would pass for a crash, which is the opposite of
      // what is wanted here.
      out = String(err.stdout ?? '');
    }
    assert.ok(failed, 'an unreadable deck was accepted');
    assert.match(out, /rows had a usable prefix and rate|No rate deck/);
    assert.match(out, /--prefix-col/, 'the refusal does not say how to fix it');
  });

  test('named columns override the detection', () => {
    // The escape hatch for a deck this does not recognise. It is promised in
    // the error message, so it has to work.
    const out = run('--csv', deck, '--prefix-col', 'Destination Code', '--rate-col', 'Rate Per Minute', '--summarise');
    assert.match(out, /US & Canada\s+0\.5000c\/min/);
  });

  test('the deck still prices a full run', () => {
    const out = run('--csv', deck, '--price', '1099', '--seats', '10', '--total-seats', '10', '--platform-cost', '0');
    assert.match(out, /the margin is \d+%/);
    assert.match(out, /blended\s+0\.5\d+c\/min/);
  });
});
