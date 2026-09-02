#!/usr/bin/env node
/**
 * What a seat costs you, and what it has to sell for.
 *
 *   node scripts/pricing.mjs                       the stored platform deck
 *   node scripts/pricing.mjs --csv telnyx.csv      a deck exported from Telnyx
 *   node scripts/pricing.mjs --minutes 400         a heavier assumption
 *   node scripts/pricing.mjs --margin 0.6          a thinner target
 *   node scripts/pricing.mjs --cdrs                measure usage instead
 *
 * ---------------------------------------------------------------------------
 * The point of this is the break-even, not the price
 *
 * "Unlimited calling" means the customer's usage is your cost and their
 * behaviour is not something you control. So the interesting number is not
 * what a plan should cost -- any margin target gives you that in one line of
 * arithmetic -- but *how much a seat can talk before that price stops working*.
 * A plan priced for 250 minutes with a break-even at 280 is a plan that loses
 * money the first time somebody hires a telesales team, and nothing in a
 * monthly total would show it until the quarter closed.
 *
 * So every run prints the break-even and a sensitivity table beside the
 * recommendation, and they matter more than the recommendation does.
 * ---------------------------------------------------------------------------
 *
 * Nothing here writes anything. It reads a rate deck, applies assumptions you
 * can see and change, and prints arithmetic.
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(here, '..', 'server');

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? true) : fallback;
};
const num = (name, fallback) => {
  const v = flag(name);
  return v === null ? fallback : Number(v);
};
const money = (cents) => `$${(cents / 100).toFixed(2)}`;

// --------------------------------------------------------------- assumptions

/**
 * Every number this depends on, in one place, with the reasoning attached.
 *
 * These are stated rather than measured because a new platform has no traffic
 * to measure. They are all overridable, and `--cdrs` replaces the usage ones
 * with what your own switch actually did once there is enough of it. Until
 * then the honest position is that these are assumptions and the sensitivity
 * table below is the real answer.
 */
const A = {
  // Outbound minutes per seat per month. The figure that matters most and the
  // one nobody knows in advance. Industry surveys of hosted PBX seats cluster
  // between 100 and 400; a mixed office lands near the bottom of that and a
  // sales floor blows through the top. 250 is a deliberately unremarkable
  // middle -- change it and watch the break-even move.
  minutes: num('minutes', 250),

  // Inbound minutes as a multiple of outbound. Inbound is usually the larger
  // half for a business with published numbers, and on most carriers it is
  // billed too -- so leaving it out understates cost by more than any other
  // single omission here.
  inboundRatio: num('inbound-ratio', 1.2),

  // Peak simultaneous calls per seat. Only used for the channel-billing
  // comparison. 0.15 is roughly one channel per seven seats, which is the
  // usual planning figure for a mixed office; a contact centre is closer to
  // 0.8 and should not be sold an unlimited seat plan at all.
  concurrency: num('concurrency', 0.15),

  // Numbers per seat, and what each costs you monthly. A DID is a hard
  // recurring cost that does not care whether anybody calls it.
  didsPerSeat: num('dids-per-seat', 0.25),
  didCostCents: num('did-cost', 100),

  // Your own infrastructure, per seat: servers, storage, backups, monitoring,
  // the transcoding the Opus policy needs. Guessed low on purpose -- if this
  // is wrong it is wrong in the direction that flatters the margin, so raise
  // it rather than trust it.
  platformCents: num('platform-cost', 75),

  // Monthly cost of one concurrent channel, if you buy capacity that way
  // instead of per minute. Left at zero because it varies by carrier and
  // commitment; pass the real figure to make the comparison meaningful.
  channelCostCents: num('channel-cost', 0),

  seats: num('seats', 25),
  margin: num('margin', 0.7),
};

/**
 * Where the minutes actually go.
 *
 * Domestic dominates every real deck, and the tail is what hurts: one seat
 * dialling a satellite phone can cost more in an hour than the account pays in
 * a month. Weighted so the blended rate reflects an ordinary business, with
 * the international exposure reported separately rather than averaged away --
 * averaging it away is exactly how an unlimited plan gets priced into a loss.
 */
const MIX = [
  { prefix: '1', share: num('domestic-share', 0.97), label: 'US & Canada' },
  { prefix: '44', share: 0.01, label: 'UK' },
  { prefix: '52', share: 0.01, label: 'Mexico' },
  { prefix: '', share: 0.01, label: 'other international' },
];

/**
 * Chargeable extras, and what each one costs you to provide.
 *
 * Structured for expansion: add a row and it appears in the output with its
 * own margin. `cost` is per unit per month unless the unit says otherwise.
 * A feature whose cost is zero here is one nobody has costed yet -- shown as
 * such rather than assumed free, because "it is just software" is how a
 * transcription bill arrives as a surprise.
 */
const FEATURES = [
  { key: 'recording', label: 'Call recording', unit: 'per seat',
    costCents: num('cost-recording', 0),
    note: 'Storage is already billed per GB. This is the per-seat cost of capturing it.' },
  { key: 'transcription', label: 'Voicemail transcription', unit: 'per minute',
    costCents: num('cost-transcription', 0),
    note: 'A real per-minute charge from the speech provider. Meter it or cap it.' },
  { key: 'ai_receptionist', label: 'AI receptionist', unit: 'per minute',
    costCents: num('cost-ai', 0),
    note: 'The most expensive thing per call here. Never bundle it into unlimited.' },
  { key: 'extra_did', label: 'Additional number', unit: 'per number',
    costCents: A.didCostCents,
    note: 'A hard monthly carrier cost. Anything bundled beyond one is margin given away.' },
  { key: 'fax', label: 'Fax line', unit: 'per line',
    costCents: num('cost-fax', 0),
    note: 'A DID plus the T.38 handling.' },
];

// ------------------------------------------------------------------- the deck

/** A rate deck as {prefix, label, centsPerMin}, from a CSV or from the portal. */
async function loadDeck() {
  const csv = flag('csv');
  if (csv) return fromCsv(String(csv));

  // The portal's own deck, so this agrees with what the switch actually
  // charges rather than a copy that drifted.
  //
  // Env first, then chdir, in that order -- DB_PATH is usually relative and
  // resolving it from the wrong directory opens an empty database that reports
  // no rates rather than saying it looked in the wrong place.
  const envFile = path.join(serverDir, '.env');
  if (fs.existsSync(envFile)) {
    const dotenv = await import('dotenv');
    dotenv.config({ path: envFile });
  }
  process.chdir(serverDir);
  const { db } = await import(path.join(serverDir, 'src/db/index.js'));
  const wanted = flag('deck');
  const deck = wanted
    ? db.prepare('SELECT * FROM rate_decks WHERE id = ? OR name = ?').get(wanted, wanted)
    : db.prepare("SELECT * FROM rate_decks WHERE owner_type = 'platform' ORDER BY id LIMIT 1").get();
  if (!deck) return null;
  const rates = db.prepare('SELECT * FROM rates WHERE deck_id = ?').all(deck.id);
  return {
    name: deck.name,
    source: 'the portal',
    // millicents are thousandths of a cent -- the switch stores them that way
    // so a sub-cent rate survives arithmetic without rounding to nothing.
    rates: rates.map((r) => ({ prefix: r.prefix, label: r.description, centsPerMin: r.millicents_per_min / 1000 })),
  };
}

/**
 * A carrier's own export.
 *
 * Column names are detected rather than assumed, and what was detected is
 * printed. Carriers do not agree on these and a deck read with the wrong
 * column silently prices everything at zero, which looks like a fantastic
 * margin right up until the first invoice.
 */
function fromCsv(file) {
  if (!fs.existsSync(file)) throw new Error(`No such file: ${file}`);
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) throw new Error('That file is empty');

  const split = (line) => line.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
  const header = split(lines[0]).map((h) => h.toLowerCase());
  const find = (...names) => header.findIndex((h) => names.some((n) => h.includes(n)));

  // Named columns win over detection, for a deck whose headers this does not
  // recognise. Offered in the error below, so they have to exist.
  const named = (opt) => {
    const want = flag(opt);
    return want ? header.findIndex((h) => h === String(want).toLowerCase()) : -1;
  };
  const iPrefix = named('prefix-col') >= 0 ? named('prefix-col') : find('prefix', 'code', 'dial', 'destination code');
  const iRate = named('rate-col') >= 0 ? named('rate-col') : find('rate', 'price', 'cost', 'per minute', 'per_minute');
  const iLabel = named('label-col') >= 0 ? named('label-col') : find('destination', 'description', 'country', 'name');
  if (iPrefix < 0 || iRate < 0) {
    throw new Error(
      `Could not find a prefix and a rate column in: ${header.join(', ')}\n` +
      '  Pass --prefix-col and --rate-col with the exact column names to override.',
    );
  }

  const rates = [];
  for (const line of lines.slice(1)) {
    const c = split(line);
    const prefix = String(c[iPrefix] ?? '').replace(/^\+/, '');
    const rate = Number(String(c[iRate] ?? '').replace(/[^0-9.]/g, ''));
    if (!prefix || !Number.isFinite(rate)) continue;
    // A deck quotes dollars per minute. Stored as cents throughout here.
    rates.push({ prefix, label: iLabel >= 0 ? c[iLabel] : '', centsPerMin: rate * 100 });
  }
  return { name: path.basename(file), source: `${file} (columns: ${header[iPrefix]}, ${header[iRate]})`, rates };
}

/** The rate a prefix would be billed at: longest matching prefix wins. */
function rateFor(deck, prefix) {
  const matches = deck.rates
    .filter((r) => prefix.startsWith(r.prefix) || r.prefix === '')
    .sort((a, b) => b.prefix.length - a.prefix.length);
  return matches[0]?.centsPerMin ?? null;
}

/**
 * A stand-in rate for "everywhere else".
 *
 * The catch-all row in the mix has no prefix, so nothing in a deck matches it
 * and it used to drop out of the blend entirely -- which understated the cost
 * of the one slice most likely to be expensive. The median non-domestic rate
 * is a defensible stand-in and is at least the right order of magnitude; the
 * maximum is reported separately as the real exposure.
 */
function catchAllRate(deck) {
  const foreign = deck.rates
    .filter((r) => r.prefix && !r.prefix.startsWith('1') && r.centsPerMin > 0)
    .map((r) => r.centsPerMin)
    .sort((a, b) => a - b);
  if (!foreign.length) return null;
  return foreign[Math.floor(foreign.length / 2)];
}

/**
 * What the switch actually did, when there is enough of it to mean anything.
 *
 * Replaces the guess at the top with a measurement. Deliberately refuses on a
 * short or thin window rather than reporting a number: a fortnight of a new
 * platform's traffic extrapolates to nonsense, and a confident wrong figure is
 * worse than the assumption it replaced because nobody argues with it.
 */
async function measureUsage(days) {
  const envFile = path.join(serverDir, '.env');
  if (fs.existsSync(envFile)) {
    const dotenv = await import('dotenv');
    dotenv.config({ path: envFile });
  }
  process.chdir(serverDir);
  const { db } = await import(path.join(serverDir, 'src/db/index.js'));

  const since = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 19).replace('T', ' ');
  const row = db
    .prepare(
      `SELECT
         sum(CASE WHEN direction = 'outbound' THEN billsec ELSE 0 END) AS out_sec,
         sum(CASE WHEN direction = 'inbound'  THEN billsec ELSE 0 END) AS in_sec,
         count(*) AS calls
       FROM cdrs
       WHERE calldate >= ? AND disposition = 'ANSWERED' AND direction != 'internal'`,
    )
    .get(since);
  const seats = db
    .prepare("SELECT count(*) AS n FROM users WHERE account_kind = 'phone' AND status = 'active'")
    .get().n;

  return {
    days,
    seats,
    calls: row?.calls ?? 0,
    outMin: (row?.out_sec ?? 0) / 60,
    inMin: (row?.in_sec ?? 0) / 60,
  };
}

if (flag('cdrs')) {
  const days = Number(flag('cdrs') === true ? 30 : flag('cdrs')) || 30;
  const u = await measureUsage(days);
  console.log('');
  console.log(`  What this platform actually did in the last ${u.days} days`);
  if (!u.seats || u.calls < 200) {
    console.log(`    ${u.calls} answered call(s) across ${u.seats} seat(s) -- not enough to extrapolate.`);
    console.log('');
    console.log('    A number from this would be confidently wrong, which is worse than the');
    console.log('    assumption it replaced. Keep using --minutes until there is a full');
    console.log('    month of ordinary traffic behind it.');
    console.log('');
    process.exit(0);
  }
  const perSeatOut = (u.outMin / u.seats) * (30 / u.days);
  const perSeatIn = (u.inMin / u.seats) * (30 / u.days);
  console.log(`    ${u.calls} answered calls, ${u.seats} seats`);
  console.log(`    outbound           ${perSeatOut.toFixed(0)} min/seat/month`);
  console.log(`    inbound            ${perSeatIn.toFixed(0)} min/seat/month`);
  console.log(`    inbound ratio      ${(perSeatIn / Math.max(perSeatOut, 1)).toFixed(2)}`);
  console.log('');
  console.log('    Feed those back in:');
  console.log(`      node scripts/pricing.mjs --minutes ${perSeatOut.toFixed(0)} --inbound-ratio ${(perSeatIn / Math.max(perSeatOut, 1)).toFixed(2)}`);
  console.log('');
  process.exit(0);
}

// --------------------------------------------------------------------- output

// Caught rather than thrown. Both failures here are ordinary operator
// mistakes -- a path typo, a deck whose columns are named something else --
// and a stack trace answers neither of them while looking like the tool is
// broken rather than the input.
let deck;
try {
  deck = await loadDeck();
} catch (err) {
  console.log('');
  console.log(`  ${err.message}`);
  console.log('');
  process.exit(1);
}
console.log('');
if (!deck || !deck.rates.length) {
  console.log('  No rate deck to work from.');
  console.log('');
  console.log('  Export one from your carrier and pass it:');
  console.log('    node scripts/pricing.mjs --csv telnyx-rates.csv');
  console.log('');
  console.log('  Any CSV with a prefix column and a per-minute rate column will do.');
  console.log('');
  process.exit(1);
}

console.log(`  Rate deck: ${deck.name}`);
console.log(`    from ${deck.source}, ${deck.rates.length} prefixes`);
console.log('');

// The blended outbound rate, and the tail that the blend hides.
let blended = 0;
let mixKnown = true;
console.log('  Where the minutes go, and what they cost');
for (const m of MIX) {
  const rate = m.prefix ? rateFor(deck, m.prefix) : catchAllRate(deck);
  if (rate === null) {
    mixKnown = false;
    console.log(`    ${String(Math.round(m.share * 100) + '%').padStart(4)} ${m.label.padEnd(20)} no rate in this deck`);
    continue;
  }
  blended += rate * m.share;
  const how = m.prefix ? '' : '  (median of the non-domestic rates)';
  console.log(`    ${String(Math.round(m.share * 100) + '%').padStart(4)} ${m.label.padEnd(20)} ${rate.toFixed(4)}c/min${how}`);
}
if (!mixKnown) {
  console.log('');
  console.log('    Part of the mix had no matching rate, so the blend below is understated.');
}

const worst = deck.rates.reduce((a, b) => (b.centsPerMin > a.centsPerMin ? b : a), deck.rates[0]);
console.log('');
console.log(`    blended            ${blended.toFixed(4)}c/min`);
console.log(`    most expensive     ${worst.centsPerMin.toFixed(4)}c/min  ${worst.label || worst.prefix}`);

// --------------------------------------------------------------- cost a seat
const outMin = A.minutes;
const inMin = A.minutes * A.inboundRatio;
const minuteCents = (outMin + inMin) * blended;
const didCents = A.didsPerSeat * A.didCostCents;
const seatCost = minuteCents + didCents + A.platformCents;

console.log('');
console.log(`  What one seat costs you, at ${outMin} outbound + ${Math.round(inMin)} inbound minutes`);
console.log(`    minutes            ${money(minuteCents).padStart(8)}`);
console.log(`    numbers            ${money(didCents).padStart(8)}   ${A.didsPerSeat} DID/seat at ${money(A.didCostCents)}`);
console.log(`    platform           ${money(A.platformCents).padStart(8)}`);
console.log(`    ---------------------------`);
console.log(`    cost per seat      ${money(seatCost).padStart(8)}`);

const price = seatCost / (1 - A.margin);
console.log('');
console.log(`  To make a ${Math.round(A.margin * 100)}% gross margin, sell it at ${money(price)}/seat/month`);
console.log(`    gross profit       ${money(price - seatCost).padStart(8)} per seat`);
console.log(`    on ${A.seats} seats        ${money((price - seatCost) * A.seats).padStart(8)} a month`);

// ------------------------------------------------------------- the break-even
//
// The number this script exists for. Everything above assumes the usage
// guess; this says how wrong the guess can be before the price is a loss.
const fixed = didCents + A.platformCents;
const breakEvenTotal = (price - fixed) / blended;
const breakEvenOut = breakEvenTotal / (1 + A.inboundRatio);

console.log('');
console.log('  Where that price stops working');
console.log(`    break-even         ${Math.round(breakEvenOut)} outbound min/seat (${Math.round(breakEvenTotal)} total)`);
console.log(`    headroom           ${(breakEvenOut / outMin).toFixed(1)}x your assumption`);
if (breakEvenOut < outMin * 1.5) {
  console.log('');
  console.log('    That is thin. A single heavy account puts the plan underwater, and');
  console.log('    nothing in a monthly total would show it. Raise the price, cap the');
  console.log('    minutes, or price that customer separately.');
}

console.log('');
console.log('  Sensitivity -- profit per seat if the usage guess is wrong');
for (const m of [100, 150, 250, 400, 600, 1000]) {
  const cost = (m * (1 + A.inboundRatio)) * blended + fixed;
  const profit = price - cost;
  const pct = (profit / price) * 100;
  const flag = profit < 0 ? '  LOSS' : pct < 40 ? '  thin' : '';
  console.log(`    ${String(m).padStart(4)} min   cost ${money(cost).padStart(7)}   profit ${money(profit).padStart(8)}  ${pct.toFixed(0).padStart(3)}%${flag}`);
}

// -------------------------------------------------- channels or per minute
console.log('');
console.log('  Channel billing, or per minute');
const channels = Math.max(1, Math.ceil(A.seats * A.concurrency));
const meteredMonthly = (outMin + inMin) * blended * A.seats;
if (A.channelCostCents > 0) {
  const channelMonthly = channels * A.channelCostCents;
  console.log(`    ${A.seats} seats needs about ${channels} channel(s) at ${A.concurrency} peak/seat`);
  console.log(`    channels           ${money(channelMonthly).padStart(9)} a month, flat`);
  console.log(`    per minute         ${money(meteredMonthly).padStart(9)} a month at the assumption`);
  const breakEvenMin = (channels * A.channelCostCents) / (A.seats * blended * (1 + A.inboundRatio));
  console.log(`    they cross at      ${Math.round(breakEvenMin)} outbound min/seat`);
  console.log('');
  console.log(channelMonthly < meteredMonthly
    ? '    Channels are cheaper here, and they are also predictable -- which for an'
    : '    Per minute is cheaper here, but it is the option that can surprise you --');
  console.log(channelMonthly < meteredMonthly
    ? '    unlimited plan is worth paying for on its own. Your cost stops depending'
    : '    an unlimited plan sold on metered wholesale is an open-ended liability.');
  console.log(channelMonthly < meteredMonthly
    ? '    on how much your customers talk, which is the whole risk of selling'
    : '    Once usage is real, re-run this: the crossover moves as accounts grow.');
  if (channelMonthly < meteredMonthly) console.log('    unlimited.');
} else {
  console.log('    Pass --channel-cost with what one concurrent channel costs you monthly');
  console.log('    and this compares the two properly. The general shape:');
  console.log('');
  console.log(`    at ${A.concurrency} peak calls per seat, ${A.seats} seats needs about ${channels} channel(s)`);
  console.log(`    metered would cost ${money(meteredMonthly)} a month at the assumption above`);
  console.log(`    so channels win below ${money(meteredMonthly / channels)} per channel`);
  console.log('');
  console.log('    For an unlimited plan the flat option is worth a premium even when it');
  console.log('    is not the cheaper one: it makes your cost independent of how much');
  console.log('    your customers talk, which is the entire risk you are taking on.');
}

// --------------------------------------------------------------- the extras
console.log('');
console.log('  Chargeable extras');
let uncosted = 0;
for (const f of FEATURES) {
  const known = f.costCents > 0;
  if (!known) uncosted += 1;
  const suggested = known ? money(f.costCents / (1 - A.margin)) : '?';
  console.log(`    ${f.label.padEnd(24)} ${f.unit.padEnd(12)} cost ${(known ? money(f.costCents) : 'not costed').padStart(10)}   sell ${suggested}`);
  console.log(`      ${f.note}`);
}
if (uncosted) {
  console.log('');
  console.log(`  ${uncosted} of these have no cost recorded. They are shown rather than hidden`);
  console.log('  because "it is just software" is how a per-minute bill becomes a surprise.');
  console.log('  Pass --cost-transcription, --cost-ai, --cost-recording, --cost-fax in cents.');
}

console.log('');
console.log('  Every number above comes from the assumptions at the top of this script.');
console.log('  Change them on the command line and re-run:');
console.log('    --minutes --inbound-ratio --concurrency --dids-per-seat --did-cost');
console.log('    --platform-cost --channel-cost --seats --margin');
console.log('');
