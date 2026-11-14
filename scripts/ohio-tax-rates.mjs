#!/usr/bin/env node
/**
 * Ohio's county sales tax rates, from the Ohio Department of Taxation.
 *
 *   npm run ohio-tax-rates            # refresh server/src/data/ohio-sales-tax.json
 *   npm run ohio-tax-rates -- --dry-run
 *   npm run ohio-tax-rates -- --file CountySalesTaxRateReport.csv   # a copy you downloaded
 *
 * Ohio's sales tax on a phone bill is the state's 5.75% plus what the
 * customer's county (and, in places, its transit authority) adds -- a
 * different figure in nearly every county, changed a few counties at a time
 * each quarter. The Department publishes the lot as one file, "Ohio County
 * Rate Table by Zip Code", in The Finder (thefinder.tax.ohio.gov, File
 * Downloads): every ZIP code, the county or counties it lies in, and the
 * combined rate there.
 *
 * This reads that file and writes what the portal needs from it: each county
 * (and each part of one inside a transit authority, which the file lists as
 * "Delaware (COTA)") with what it adds on top of the state rate, and which
 * counties each ZIP code can be in -- so an account's county can be worked
 * out from its address, and asked for only when a ZIP straddles a line.
 *
 * The portal takes the new rates at its next start: a county rate nobody has
 * edited moves to the new figure, and one somebody set by hand is left alone
 * (see ensureSurcharges in server/src/services/tax-surcharges.js).
 *
 * Writes nothing if the file does not look right: fewer than 88 counties, or
 * a county below the state rate.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, '..', 'server', 'src', 'data', 'ohio-sales-tax.json');
const SOURCE = 'https://thefinder.tax.ohio.gov/api/file-downloads/content?target=CountySalesTaxRateReport.csv';
/** Ohio's state sales tax rate, ORC 5739.02. The file gives combined rates only. */
const STATE_PCT = 5.75;

const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');
const fileArg = argv.includes('--file') ? argv[argv.indexOf('--file') + 1] : null;

async function read() {
  if (fileArg) return fs.readFileSync(fileArg, 'utf8');
  const res = await fetch(SOURCE, { headers: { 'user-agent': 'Mozilla/5.0 (rate table refresh)' } });
  if (!res.ok) throw new Error(`The Finder answered ${res.status} for the county rate table`);
  return res.text();
}

/** Percent with the float noise taken off: 0.0725 -> 7.25. */
const pct = (rate) => Math.round(Number(rate) * 1e6) / 1e4;

export function parseReport(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  const head = lines.shift().split(',').map((h) => h.trim().toLowerCase());
  const at = (name) => head.indexOf(name);
  if (at('zip') < 0 || at('county') < 0 || at('rate') < 0) throw new Error(`unexpected columns: ${head.join(', ')}`);

  const counties = new Map();
  const zips = new Map();
  for (const line of lines) {
    const cells = line.split(',').map((c) => c.trim());
    const zip = cells[at('zip')];
    const name = cells[at('county')];
    const total = pct(cells[at('rate')]);
    if (!/^\d{5}$/.test(zip) || !name || !Number.isFinite(total)) continue;
    const seen = counties.get(name);
    if (seen !== undefined && seen !== total) throw new Error(`${name} has two rates in the file: ${seen}% and ${total}%`);
    counties.set(name, total);
    if (!zips.has(zip)) zips.set(zip, []);
    if (!zips.get(zip).includes(name)) zips.get(zip).push(name);
  }
  return { counties, zips };
}

export function build(text, { asOf }) {
  const { counties, zips } = parseReport(text);
  const whole = [...counties.keys()].filter((n) => !/\(/.test(n));
  if (whole.length < 88) throw new Error(`only ${whole.length} counties in the file; Ohio has 88`);
  for (const [name, total] of counties) {
    if (total < STATE_PCT || total > 9) throw new Error(`${name} at ${total}% is outside what Ohio allows`);
  }
  return {
    source: 'Ohio Department of Taxation, The Finder: Ohio County Rate Table by Zip Code',
    source_url: 'https://thefinder.tax.ohio.gov/?tab=fileDownloads',
    as_of: asOf,
    state_pct: STATE_PCT,
    // What each county adds to the state rate -- its own permissive tax plus
    // any transit authority's. "(COTA)" and "(TARTA)" entries are the parts
    // of a county inside a transit authority that the rest of it is not in.
    counties: [...counties]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, total]) => ({ name, total_pct: total, local_pct: Math.round((total - STATE_PCT) * 1e4) / 1e4 })),
    zips: Object.fromEntries([...zips].sort(([a], [b]) => a.localeCompare(b)).map(([z, names]) => [z, names.sort()])),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const data = build(await read(), { asOf: new Date().toISOString().slice(0, 10) });
    const before = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : null;
    const was = new Map((before?.counties ?? []).map((c) => [c.name, c.total_pct]));
    const changed = data.counties.filter((c) => was.has(c.name) && was.get(c.name) !== c.total_pct);
    const added = data.counties.filter((c) => before && !was.has(c.name));
    console.log(`${data.counties.length} county areas, ${Object.keys(data.zips).length} ZIP codes, state ${data.state_pct}%.`);
    for (const c of changed) console.log(`  ${c.name}: ${was.get(c.name)}% -> ${c.total_pct}%`);
    for (const c of added) console.log(`  new: ${c.name} ${c.total_pct}%`);
    if (before && !changed.length && !added.length) console.log('  No rate has changed since the last refresh.');
    if (dryRun) console.log('Dry run: nothing written.');
    else {
      fs.writeFileSync(OUT, `${JSON.stringify(data, null, 1)}\n`);
      console.log(`Wrote ${path.relative(process.cwd(), OUT)}. Restart the portal to take the new rates.`);
    }
  } catch (err) {
    console.error(`Nothing written: ${err.message}`);
    process.exit(1);
  }
}
