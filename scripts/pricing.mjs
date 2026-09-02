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

  // Buying inbound capacity flat instead of per minute.
  //
  // Two numbers, not one, because a "channel" is not a unit anybody agrees on
  // and getting it wrong is expensive in the flattering direction. On Telnyx
  // **one channel carries one simultaneous inbound call**. Ten channels carry
  // ten. Their price list reads "first 10 channels $12.00 each", which is
  // easy to read as $12 buying ten calls -- it does not, and that misreading
  // sizes a platform at a tenth of the capacity it needs, which is a busy
  // signal at the hour customers most want to call.
  //
  // Left at 0, the cost is taken from Telnyx's US tiers below. Pass
  // --channel-cost to price a flat contract of your own.
  channelCostCents: num('channel-cost', 0),
  callsPerChannel: num('calls-per-channel', 1),

  seats: num('seats', 25),

  // Seats across the whole platform, not just this account.
  //
  // This is what channels are actually bought against. Ten accounts of
  // twenty-five seats do not peak at the same moment, so capacity pooled at
  // the platform level costs far less per seat than the same capacity bought
  // per account -- and that difference is most of the margin at this price.
  totalSeats: num('total-seats', 0),

  margin: num('margin', 0.7),

  // A price you have already decided on, in cents.
  //
  // The script's usual direction is cost -> margin -> price. This runs it
  // backwards: given a price somebody has picked for commercial reasons, what
  // margin does it actually leave and how much talking does it survive? That
  // is the question anybody with a number in mind is really asking, and
  // answering it by fiddling --margin until the output matches is how you end
  // up believing a figure you reverse-engineered.
  priceCents: num('price', 0),

  // Domestic is not one rate, and a deck will not tell you the split.
  //
  // Telnyx's US deck prices 329 prefixes at the headline half a cent and
  // fifteen thousand above it: 8,848 "High Cost (Zone 4)" at 1c, 6,819
  // "Zone 5" at 7c -- fourteen times the headline -- and a handful of Zone 6
  // at 18.1c. Those are rural exchanges with high terminating access charges,
  // and they are real numbers a real customer dials.
  //
  // Prefix *count* is not traffic share: rural exchanges have few subscribers,
  // so most business calling lands in Zone 1. But it is not nothing either,
  // and the model treated domestic as one flat headline rate -- which is the
  // flattering direction, and the direction that produces a surprising first
  // invoice. These are the shares of domestic minutes that go above the base
  // rate. Guesses, and stated as such; your own CDRs replace them.
  highCostShare: num('high-cost-share', 0.02),
  midCostShare: num('mid-cost-share', 0.05),

  // Billing granularity, which the model ignored entirely.
  //
  // This deck is 60/60: a one-minute minimum and then whole minutes. A call
  // of 3 minutes 1 second bills as 4. Averaged over calls whose length is not
  // conveniently round, that is an extra half-increment every call -- about
  // 17% on a three-minute average, and more on a business that makes lots of
  // short ones. Nothing in a rate sheet shows it and it is charged on every
  // call you make.
  incrementSec: num('increment', 60),
  avgCallMin: num('avg-call', 3),

  // Infrastructure as a real monthly bill, not a per-seat guess.
  //
  // --platform-cost is per seat, which quietly assumes your hosting scales
  // with seats. It does not. A box running Asterisk and this portal costs the
  // same with ten seats on it as with two hundred, and at ten seats that
  // difference is the whole answer: $0.75/seat means $7.50/month of servers,
  // backups and monitoring, which is not a real number for anybody.
  //
  // Given here, it is divided across the platform's seats and replaces
  // --platform-cost. That makes the thing that actually hurts at low scale --
  // fixed cost over few seats -- visible instead of assumed away.
  fixedCostCents: num('fixed-cost', 0),

  // Revenue that does not depend on seat count.
  //
  // Your costs are shaped as fixed-plus-per-seat: channels come in whole
  // units, hosting is a monthly bill, minutes are per seat. Pricing purely
  // per seat asks a small account to carry a share of the fixed half that it
  // cannot -- which is why a pure per-seat price at ten seats has to be
  // absurd to work at all. A base fee per account matches the price to the
  // cost, and is what wholesale UCaaS actually does.
  accountFeeCents: num('account-fee', 0),
  accounts: Math.max(1, num('accounts', 1)),
};
A.totalSeats = A.totalSeats || A.seats;

/**
 * What a minute of talking actually bills, given the increment.
 *
 * A call is rounded up to the next whole increment, with one increment as the
 * minimum. Assuming call lengths are not aligned to the increment, the average
 * overage is half an increment per call -- so the uplift is that half divided
 * by the average call length. A six-second deck is negligible; a sixty-second
 * one, which is what Telnyx's US trunking deck is, adds about a sixth to every
 * metered line in this model.
 */
function incrementUplift() {
  const inc = Math.max(1, A.incrementSec) / 60;
  const avg = Math.max(0.01, A.avgCallMin);
  // A call shorter than one increment bills the whole increment.
  if (avg <= inc) return inc / avg;
  return (avg + inc / 2) / avg;
}

const UPLIFT = incrementUplift();

/**
 * Capacity a population of seats actually needs.
 *
 * Offered load is seats x concurrency -- the calls up at an average busy
 * moment. Capacity has to exceed that, because traffic arrives in bursts and a
 * pool sized to the mean turns every burst into a busy signal. The usual
 * engineering answer is square-root staffing: load plus a safety margin of
 * about 1.5 times its square root, which is a close enough stand-in for
 * Erlang-B at the blocking probabilities anyone actually wants.
 *
 * Note the direction. This is *more* than the mean, not less. An earlier
 * version of this damped the number downwards on the theory that big pools
 * peak together less often -- true of the ratio, false of the total, and it
 * sized a thousand seats at three channels. Under-buying voice capacity is not
 * a rounding error in a spreadsheet; it is customers getting busy signals at
 * the hour they most want to make calls.
 *
 * What genuinely improves with scale is the *margin*: the square-root term
 * grows slower than the load, so a big pool pays proportionally less for its
 * headroom. That is the pooling benefit, and it is real without being wishful.
 */
function requiredCalls(seats) {
  const load = seats * A.concurrency;
  return load + 1.5 * Math.sqrt(load);
}

/**
 * Only the inbound half needs channels.
 *
 * Channel billing is an inbound product -- the endpoint that provisions it is
 * literally `/inbound_channels`, and Telnyx rejects outbound calls originated
 * from a channel-billed number. So the concurrency to size against is the
 * inbound share of it, and the outbound half stays metered and is costed as
 * minutes further down.
 *
 * Splitting concurrency by the same ratio as minutes is an approximation, and
 * a mild one: a call up is a call up whichever way it was dialled, so the mix
 * of concurrent calls follows the mix of minutes closely enough at this
 * precision.
 */
const inboundShare = A.inboundRatio / (1 + A.inboundRatio);
const inboundCalls = (seats) => requiredCalls(seats) * inboundShare;
const channelsFor = (seats) => Math.max(1, Math.ceil(inboundCalls(seats) / A.callsPerChannel));

/**
 * What a number of channels costs a month.
 *
 * Telnyx's US zone is tiered -- the first ten channels are the most expensive
 * each and it falls from there -- so a flat per-channel figure overstates the
 * cost of a large pool. Marginal, not a flat rate at the top band: buying 60
 * channels pays $12 for the first ten, $11 for the next forty and $9 for the
 * last ten.
 */
const TIERS = [[10, 1200], [40, 1100], [200, 900], [Infinity, 800]];
function channelCost(channels) {
  if (A.channelCostCents > 0) return channels * A.channelCostCents;
  let left = channels;
  let total = 0;
  for (const [count, cents] of TIERS) {
    const take = Math.min(left, count);
    total += take * cents;
    left -= take;
    if (left <= 0) break;
  }
  return total;
}

/**
 * Where the minutes actually go.
 *
 * Domestic dominates every real deck, and the tail is what hurts: one seat
 * dialling a satellite phone can cost more in an hour than the account pays in
 * a month. Weighted so the blended rate reflects an ordinary business, with
 * the international exposure reported separately rather than averaged away --
 * averaging it away is exactly how an unlimited plan gets priced into a loss.
 */
const MIX = (() => {
  const domestic = Math.max(0, Math.min(1, num('domestic-share', 0.97)));
  const intl = [
    { prefix: '44', weight: 1, label: 'UK' },
    { prefix: '52', weight: 1, label: 'Mexico' },
    { prefix: '', weight: 1, label: 'other international' },
  ];
  // The international shares scale to whatever domestic leaves, so the mix
  // always sums to one. Fixed at 1% each, setting --domestic-share 1.0 to
  // model blocked international still charged 3% of minutes to it -- which is
  // the one thing that setting is meant to say does not happen.
  const rest = 1 - domestic;
  const total = intl.reduce((t, i) => t + i.weight, 0);
  return [
    { prefix: '1', share: domestic, label: 'US & Canada' },
    ...intl.map((i) => ({ prefix: i.prefix, share: (rest * i.weight) / total, label: i.label })),
  ].filter((m) => m.share > 0);
})();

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

  const header = splitCsv(lines[0]).map((h) => h.toLowerCase());

  // Named columns win over detection, for a deck whose headers this does not
  // recognise. Offered in the error below, so they have to exist.
  const named = (opt) => {
    const want = flag(opt);
    return want ? header.findIndex((h) => h === String(want).toLowerCase()) : -1;
  };
  const sample = lines.slice(1, 200).map(splitCsv);
  const iPrefix =
    named('prefix-col') >= 0 ? named('prefix-col') : pickColumn(header, PREFIX_NAMES, [], sample);
  const iRate = named('rate-col') >= 0 ? named('rate-col') : pickColumn(header, RATE_NAMES, [], sample);
  const iLabel =
    named('label-col') >= 0 ? named('label-col') : pickColumn(header, LABEL_NAMES, [iPrefix, iRate], sample);
  if (iPrefix < 0 || iRate < 0) {
    throw new Error(
      `Could not find a prefix and a rate column in: ${header.join(', ')}\n` +
      '  Pass --prefix-col and --rate-col with the exact column names to override.',
    );
  }

  const rates = [];
  let skipped = 0;
  for (const line of lines.slice(1)) {
    const c = splitCsv(line);
    const prefix = String(c[iPrefix] ?? '').replace(/^\+/, '').replace(/\D/g, '');
    const rate = Number(String(c[iRate] ?? '').replace(/[^0-9.]/g, ''));
    if (!prefix || !Number.isFinite(rate) || !String(c[iRate] ?? '').trim()) {
      skipped++;
      continue;
    }
    // A deck quotes dollars per minute. Stored as cents throughout here.
    rates.push({ prefix, label: iLabel >= 0 ? c[iLabel] : '', centsPerMin: rate * 100 });
  }

  // A deck where most rows were unreadable is the failure this whole function
  // is written around: it does not throw, it prices everything at zero, and
  // that looks like a wonderful margin until the first invoice. Said out loud
  // rather than left in the row count.
  if (skipped > rates.length) {
    throw new Error(
      `Only ${rates.length} of ${rates.length + skipped} rows had a usable prefix and rate.\n` +
      `  Columns read: prefix="${header[iPrefix]}", rate="${header[iRate]}".\n` +
      '  That is probably the wrong pair -- pass --prefix-col and --rate-col.',
    );
  }

  return {
    name: path.basename(file),
    source: `${file} (columns: ${header[iPrefix]}, ${header[iRate]}${skipped ? `; ${skipped} row(s) skipped` : ''})`,
    rates,
  };
}

/**
 * Splitting a CSV line, respecting quotes.
 *
 * `line.split(',')` was wrong and wrong in the silent direction. Carrier decks
 * are full of destination names with commas in them -- "United States, Alaska",
 * "Congo, Democratic Republic" -- and a naive split shifts every column after
 * the label by one. The rate column then reads a country name, Number() gives
 * NaN, the row is skipped, and a deck of fifty thousand rows quietly becomes a
 * deck of nine hundred with no error anywhere.
 */
function splitCsv(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        // A doubled quote inside a quoted field is one literal quote.
        if (line[i + 1] === '"') { cur += '"'; i++; } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/**
 * Which column is which, most specific name first.
 *
 * Substring matching in header order was the bug here. A Telnyx deck can carry
 * "Country Code", "Destination Code" and "Currency Code", and taking the first
 * header containing "code" picks whichever happens to come first -- which for
 * a country code is a two-digit number that matches nothing, so every lookup
 * silently falls through to the catch-all rate.
 *
 * So candidates are ranked by how specific the match is, not by where the
 * column sits: an exact header name beats a prefix match beats a substring.
 */
const PREFIX_NAMES = [
  'destination prefixes', 'destination prefix', 'destination code', 'dial code', 'dialcode',
  'dial prefix', 'prefix', 'code',
];
const RATE_NAMES = [
  'rate per minute', 'price per minute', 'per minute', 'per_minute', 'rate', 'price', 'cost',
];
const LABEL_NAMES = ['destination', 'description', 'country', 'name'];

function pickColumn(header, names, exclude = [], sample = []) {
  // A column that is empty in every row it was shown is not the column,
  // whatever it is called. Telnyx's US deck carries "Origination Prefixes"
  // beside "Destination Prefixes" and leaves the first one blank on all
  // sixteen thousand rows -- so a name match alone picks the empty one, every
  // row is skipped, and the deck reads as unusable.
  const populated = (i) =>
    !sample.length || sample.some((row) => String(row[i] ?? '').trim() !== '');

  let best = -1;
  let bestScore = 0;
  for (let i = 0; i < header.length; i++) {
    if (exclude.includes(i) || !populated(i)) continue;
    const h = header[i];
    for (let n = 0; n < names.length; n++) {
      const name = names[n];
      // Earlier names in the list are more specific, so they score higher --
      // "destination code" must beat a bare "code" wherever both appear.
      const specificity = names.length - n;
      const score = h === name ? specificity * 3 : h.startsWith(name) ? specificity * 2 : h.includes(name) ? specificity : 0;
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
    }
  }
  return best;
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

/**
 * A digest small enough to paste into a message.
 *
 * A carrier's global rate deck is tens of thousands of rows and several
 * megabytes, which is too big to send anywhere and is commercially sensitive
 * besides -- it is the wholesale price of every destination on earth, and
 * anyone holding it can work out your margin exactly.
 *
 * None of that needs to leave your machine. The model uses a handful of
 * numbers out of it, and this prints exactly those: what domestic costs, what
 * the blend works out at, the worst rate in the deck, and enough of the shape
 * to see whether the international tail is the usual one. Paste that; keep the
 * file.
 */
if (flag('summarise') !== null || flag('summarize') !== null) {
  const sorted = [...deck.rates].sort((a, b) => a.centsPerMin - b.centsPerMin);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  const domestic = rateFor(deck, '1');
  const named = (prefix, label) => {
    const r = rateFor(deck, prefix);
    return `    ${label.padEnd(22)} ${r === null ? 'not in this deck' : `${r.toFixed(4)}c/min`}`;
  };

  console.log('  ---- paste from here ----');
  console.log('');
  console.log(`  Deck: ${deck.name}, ${deck.rates.length} prefixes`);
  console.log(`  Columns read: ${deck.source.replace(/^.*\(columns: /, '').replace(/\)$/, '')}`);
  console.log('');
  console.log('  Key destinations');
  console.log(named('1', 'US & Canada'));
  console.log(named('1900', 'US premium'));
  console.log(named('1876', 'Jamaica'));
  console.log(named('44', 'UK'));
  console.log(named('52', 'Mexico'));
  console.log(named('63', 'Philippines'));
  console.log(named('91', 'India'));
  console.log('');
  console.log('  Shape of the whole deck');
  console.log(`    cheapest             ${sorted[0].centsPerMin.toFixed(4)}c/min  ${sorted[0].label}`);
  console.log(`    25th percentile      ${at(0.25).centsPerMin.toFixed(4)}c/min`);
  console.log(`    median               ${at(0.5).centsPerMin.toFixed(4)}c/min`);
  console.log(`    75th percentile      ${at(0.75).centsPerMin.toFixed(4)}c/min`);
  console.log(`    99th percentile      ${at(0.99).centsPerMin.toFixed(4)}c/min`);
  const worst = sorted[sorted.length - 1];
  console.log(`    most expensive       ${worst.centsPerMin.toFixed(4)}c/min  ${worst.label}`);
  console.log('');
  // The number that decides whether "unlimited" is safe to sell, so it is
  // stated rather than left to be read off the percentiles.
  console.log(`  One seat talking 250 min at the worst rate: $${((worst.centsPerMin * 250) / 100).toFixed(2)}`);
  console.log('');
  console.log('  ---- to here ----');
  console.log('');
  process.exit(0);
}

/**
 * What domestic really costs, across the deck's own tiers.
 *
 * The base rate is the one at the shortest domestic prefix -- the headline.
 * Everything above it in the same country is a high-cost tier: rural
 * exchanges whose terminating access charges the carrier passes on. This
 * takes the deck's distinct domestic rates, calls the top one "high cost" and
 * the middle of the rest "mid", and blends them at the shares in A.
 *
 * Derived from the deck, weighted by an assumption, and both halves said out
 * loud -- because the deck knows the rates and only your CDRs know the split.
 */
function domesticTiers(deck) {
  const dom = deck.rates.filter((r) => r.prefix.startsWith('1'));
  if (!dom.length) return null;
  const base = rateFor(deck, '1');
  if (base === null) return null;
  // Tiers weighted by how many prefixes sit in each, not by where they fall
  // in a sorted list. Telnyx's US deck has a 4.5c tier that is the whole of
  // the Virgin Islands -- 64 prefixes -- and an 18.1c tier with 36. Taking the
  // middle of the sorted distinct rates picked the Virgin Islands as the
  // typical high-cost destination and doubled the blended domestic rate.
  // The two tiers that actually matter are the two with the most exchanges in
  // them: Zone 4 at 1c with 8,848, and Zone 5 at 7c with 6,819.
  const counts = new Map();
  for (const r of dom) {
    if (r.centsPerMin > base) counts.set(r.centsPerMin, (counts.get(r.centsPerMin) ?? 0) + 1);
  }
  const above = [...counts.keys()].sort((a, b) => a - b);
  if (!above.length) return { base, mid: base, high: base, blended: base, tiers: 1, worst: base };

  const worst = above[above.length - 1];
  // A tier counts as typical only if a real share of the above-base exchanges
  // sit in it. Taking the two most common regardless still picked a one-prefix
  // tier whenever a deck had only two above the base -- which is the same skew
  // in a smaller deck.
  const aboveTotal = [...counts.values()].reduce((t, n) => t + n, 0);
  const common = [...counts.entries()]
    .filter(([, n]) => n / aboveTotal >= 0.05)
    .map(([c]) => c)
    .sort((a, b) => a - b);
  // Nothing common enough: the whole above-base tail is rare, so treat the
  // cheapest of it as typical rather than pricing 2% of domestic at an outlier.
  const pick = common.length ? common : [above[0]];
  const mid = pick[0];
  const high = pick[pick.length - 1];
  const hs = Math.max(0, Math.min(1, A.highCostShare));
  const ms = Math.max(0, Math.min(1 - hs, A.midCostShare));
  return {
    base,
    mid,
    high,
    tiers: above.length + 1,
    worst,
    blended: base * (1 - hs - ms) + mid * ms + high * hs,
  };
}

const DOM = domesticTiers(deck);

// The blended outbound rate, and the tail that the blend hides.
let blended = 0;
let mixKnown = true;
console.log('  Where the minutes go, and what they cost');
for (const m of MIX) {
  const rate = m.prefix === '1' && DOM ? DOM.blended : m.prefix ? rateFor(deck, m.prefix) : catchAllRate(deck);
  if (rate === null) {
    mixKnown = false;
    console.log(`    ${String(Math.round(m.share * 100) + '%').padStart(4)} ${m.label.padEnd(20)} no rate in this deck`);
    continue;
  }
  blended += rate * m.share;
  const how = m.prefix ? '' : '  (median of the non-domestic rates)';
  console.log(`    ${String(Math.round(m.share * 100) + '%').padStart(4)} ${m.label.padEnd(20)} ${rate.toFixed(4)}c/min${how}`);
}
if (DOM && DOM.tiers > 1) {
  console.log('');
  console.log('  Domestic is not one rate -- this deck has ' + DOM.tiers + ' tiers');
  console.log(`    base (Zone 1)        ${DOM.base.toFixed(4)}c/min`);
  console.log(`    common mid tier      ${DOM.mid.toFixed(4)}c/min   at ${Math.round(A.midCostShare * 100)}% of domestic minutes`);
  console.log(`    common high-cost     ${DOM.high.toFixed(4)}c/min   at ${Math.round(A.highCostShare * 100)}% (${(DOM.high / DOM.base).toFixed(0)}x the base)`);
  console.log(`    worst in the deck    ${DOM.worst.toFixed(4)}c/min   (${(DOM.worst / DOM.base).toFixed(0)}x, not blended in -- too few exchanges to be typical)`);
  console.log(`    blended domestic     ${DOM.blended.toFixed(4)}c/min  (${((DOM.blended / DOM.base - 1) * 100).toFixed(0)}% above the headline)`);
  console.log('');
  console.log('    Those are rural exchanges with high terminating charges, and they');
  console.log('    are numbers real customers dial. The shares are guesses -- prefix');
  console.log('    count is not traffic share -- so set --high-cost-share and');
  console.log('    --mid-cost-share once your own CDRs can answer it.');
}
if (A.incrementSec !== 6) {
  console.log('');
  console.log(`  Billed in ${A.incrementSec}s increments, ${A.incrementSec}s minimum`);
  console.log(`    a ${A.avgCallMin}-minute average call bills ${(UPLIFT * A.avgCallMin).toFixed(2)} minutes` +
    `  (+${((UPLIFT - 1) * 100).toFixed(0)}% on every metered minute below)`);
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
const totalMin = outMin + inMin;
const didCents = A.didsPerSeat * A.didCostCents;
// Infrastructure per seat: the real monthly bill spread across the platform
// when one was given, otherwise the per-seat guess.
const infraCents = A.fixedCostCents > 0 ? A.fixedCostCents / A.totalSeats : A.platformCents;
const fixedCents = didCents + infraCents;

// Metered: every minute is billed, so cost rises with how much people talk.
const meteredMinuteCents = totalMin * blended * UPLIFT;
const meteredSeat = meteredMinuteCents + fixedCents;

// Channels: **inbound** domestic capacity is flat. Everything else is not.
//
// This is the correction that matters most in this file. Channel billing buys
// unlimited *inbound* minutes -- Telnyx's endpoint for it is
// `/inbound_channels`, and a number set to channel billing has its outbound
// calls rejected outright. So under channel billing you still pay by the
// minute for every outbound call and for the whole international tail; what
// you stop paying for is inbound, which is the larger half.
//
// An earlier version of this treated channels as covering all domestic
// calling in both directions. That understated the cost of the channel column
// by the entire outbound line and made channel billing look like roughly a
// twentyfold saving. It is a real saving, on the inbound half, and it is worth
// having -- but a model that flatters the option you have already decided to
// buy is worse than no model.
const intlShare = MIX.filter((m) => m.prefix !== '1').reduce((t, m) => t + m.share, 0);
const intlRate = catchAllRate(deck) ?? blended;
const intlSeatCents = totalMin * intlShare * intlRate * UPLIFT;

// Outbound domestic, still metered under either model.
const outboundSeatCents = outMin * (1 - intlShare) * blended * UPLIFT;

const platformChannels = channelsFor(A.totalSeats);
const channelSeatCents = channelCost(platformChannels) / A.totalSeats;
const channelSeat = channelSeatCents + outboundSeatCents + intlSeatCents + fixedCents;

console.log('');
console.log(`  One seat, at ${outMin} outbound + ${Math.round(inMin)} inbound minutes`);
console.log('');
console.log('                          per minute      channels');
console.log(`    inbound calling    ${money(inMin * (1 - intlShare) * blended * UPLIFT).padStart(12)}  ${money(channelSeatCents).padStart(12)}`);
console.log(`    outbound calling   ${money(outboundSeatCents).padStart(12)}  ${money(outboundSeatCents).padStart(12)}`);
console.log(`    international      ${money(intlSeatCents).padStart(12)}  ${money(intlSeatCents).padStart(12)}`);
console.log(`    numbers            ${money(didCents).padStart(12)}  ${money(didCents).padStart(12)}`);
console.log(
  `    platform           ${money(infraCents).padStart(12)}  ${money(infraCents).padStart(12)}` +
    (A.fixedCostCents > 0 ? `   (${money(A.fixedCostCents)}/mo over ${A.totalSeats} seats)` : ''),
);
console.log('    ------------------------------------------------');
console.log(`    cost per seat      ${money(meteredSeat).padStart(12)}  ${money(channelSeat).padStart(12)}`);

const cheaper = channelSeat <= meteredSeat ? 'channels' : 'per minute';
const seatCost = Math.min(channelSeat, meteredSeat);
console.log('');
console.log(`    ${platformChannels} channel(s) at ${money(channelCost(platformChannels) / platformChannels)} average`);
console.log(`    covers ${platformChannels * A.callsPerChannel} simultaneous inbound calls, one per channel`);
console.log(`    across ${A.totalSeats} platform seat(s), needing about ${inboundCalls(A.totalSeats).toFixed(1)} inbound with headroom`);
console.log(`    (of ${requiredCalls(A.totalSeats).toFixed(1)} total concurrent; the outbound half stays metered)`);

const price = A.priceCents > 0 ? A.priceCents : seatCost / (1 - A.margin);
const marginAt = (p) => (p > 0 ? (p - seatCost) / p : 0);
console.log('');
if (A.priceCents > 0) {
  console.log(`  At ${money(price)}/seat/month on ${cheaper}, the margin is ${Math.round(marginAt(price) * 100)}%`);
  console.log(`    cost per seat      ${money(seatCost).padStart(8)}`);
  console.log(`    gross profit       ${money(price - seatCost).padStart(8)} per seat`);
  console.log(`    on ${A.seats} seats        ${money((price - seatCost) * A.seats).padStart(8)} a month`);
  if (marginAt(price) < A.margin) {
    console.log('');
    console.log(`    That is under the ${Math.round(A.margin * 100)}% target. Not necessarily wrong --`);
    console.log('    a wholesale price a reseller marks up is a different trade from a');
    console.log('    retail one -- but it is the number to have decided deliberately.');
  }
} else {
  console.log(`  On ${cheaper}, a ${Math.round(A.margin * 100)}% margin means ${money(price)}/seat/month`);
  console.log(`    gross profit       ${money(price - seatCost).padStart(8)} per seat`);
  console.log(`    on ${A.seats} seats        ${money((price - seatCost) * A.seats).padStart(8)} a month`);
}

// ---------------------------------------------------- the whole business
//
// Per-seat margin is a ratio, and a ratio is not what pays anybody. At small
// scale the honest question is what the platform *makes*, in money, against
// what it costs to run -- and that is where a healthy-looking percentage on
// ten seats turns out to be fifty dollars a month.
if (A.priceCents > 0) {
  const seatRevenue = price * A.totalSeats;
  const feeRevenue = A.accountFeeCents * A.accounts;
  const revenue = seatRevenue + feeRevenue;
  const cost = seatCost * A.totalSeats;
  console.log('');
  console.log(`  The whole platform: ${A.totalSeats} seat(s) across ${A.accounts} account(s)`);
  console.log(`    seat revenue       ${money(seatRevenue).padStart(9)} a month`);
  if (feeRevenue) {
    console.log(`    account fees       ${money(feeRevenue).padStart(9)} a month  (${money(A.accountFeeCents)} x ${A.accounts})`);
  }
  console.log(`    total cost         ${money(cost).padStart(9)} a month`);
  console.log(`    gross profit       ${money(revenue - cost).padStart(9)} a month   ${Math.round(((revenue - cost) / revenue) * 100)}%`);
  if (!feeRevenue && revenue - cost < 30000) {
    console.log('');
    console.log('    Thin, and the per-seat percentage above hides it. Your costs are');
    console.log('    fixed-plus-per-seat -- whole channels, one hosting bill, minutes');
    console.log('    per seat -- so a price that is purely per seat asks a small');
    console.log('    account to carry a share of the fixed half it cannot. Try');
    console.log('    --account-fee, which matches the shape of the price to the');
    console.log('    shape of the cost.');
  }
}

// What the same price is worth as the platform grows. A price is set once and
// lived with for years, so the interesting question is not the margin today
// but whether it improves or decays -- and on channel billing it improves,
// because the fixed half of the cost is shared across more seats.
if (A.priceCents > 0) {
  console.log('');
  console.log('    The same price as the platform grows');
  for (const n of [25, 100, 500, 1000]) {
    const ch = channelsFor(n);
    const cost = channelCost(ch) / n + outboundSeatCents + intlSeatCents + fixedCents;
    const m = (price - cost) / price;
    console.log(
      `      ${String(n).padStart(4)} seats   cost ${money(cost).padStart(7)}` +
        `   profit ${money(price - cost).padStart(7)}   ${String(Math.round(m * 100)).padStart(3)}%`,
    );
  }
}

// ------------------------------------------------------------- the break-even
//
// Which question this is depends on how capacity is bought, and that is the
// whole point of buying it flat: on channels, minutes stop being the thing
// that can ruin the plan and concurrency takes over. Reporting minutes for a
// flat-rate plan would be reporting a risk that is no longer there, and
// missing the one that is.
console.log('');
console.log('  Where that price stops working');
if (cheaper === 'channels') {
  const perSeatBudget = price - fixedCents - intlSeatCents - outboundSeatCents;
  const affordableChannels = Math.floor((perSeatBudget * A.totalSeats) / (channelCost(platformChannels) / platformChannels));
  const affordableCalls = affordableChannels * A.callsPerChannel;
  const headroomX = affordableCalls / Math.max(inboundCalls(A.totalSeats), 0.01);
  // Outbound is still metered on channels, so minutes have not stopped
  // mattering -- only inbound minutes have. Saying "minutes are no longer the
  // constraint" here, as an earlier version did, would hide the half of the
  // bill that is still variable.
  const outBudget = price - fixedCents - channelSeatCents - intlSeatCents;
  const breakEvenOut = outBudget / ((1 - intlShare) * blended);
  console.log(`    inbound minutes    no longer the constraint -- channels are flat`);
  console.log(`    outbound minutes   ${Math.round(breakEvenOut)} min/seat before the price is a loss (${(breakEvenOut / outMin).toFixed(1)}x)`);
  console.log(`    inbound concurrency ${affordableCalls} simultaneous calls, vs ${inboundCalls(A.totalSeats).toFixed(1)} needed (${headroomX.toFixed(0)}x)`);
  console.log('');
  console.log('    Two different risks, and only one of them is a cliff. Inbound');
  console.log('    minutes are free and a concurrency spike costs one more channel --');
  console.log('    a step, not a slope. Outbound minutes are still bought by the');
  console.log('    minute, so an account that dials out heavily is the thing that');
  console.log('    can still put this plan underwater.');
  console.log('');
  console.log('    International is metered on top. At the mix above that is');
  console.log(`    ${money(intlSeatCents)}/seat; at ten times the international share it would be`);
  console.log(`    ${money(intlSeatCents * 10)}. Meter it or block it -- see docs/pricing.md.`);
} else {
  const breakEvenTotal = (price - fixedCents) / blended;
  const breakEvenOut = breakEvenTotal / (1 + A.inboundRatio);
  console.log(`    break-even         ${Math.round(breakEvenOut)} outbound min/seat (${Math.round(breakEvenTotal)} total)`);
  console.log(`    headroom           ${(breakEvenOut / outMin).toFixed(1)}x your assumption`);
  if (breakEvenOut < outMin * 1.5) {
    console.log('');
    console.log('    That is thin. A single heavy account puts the plan underwater, and');
    console.log('    nothing in a monthly total would show it.');
  }
}

console.log('');
console.log('  Sensitivity -- profit per seat if the usage guess is wrong');
console.log(`  (both columns at the ${money(price)} price above, which was set from ${cheaper})`);
console.log('                     per minute            channels');
for (const m of [100, 250, 500, 1000, 2000]) {
  const mMetered = price - ((m * (1 + A.inboundRatio)) * blended + fixedCents);
  // Outbound scales with m on channels too -- only the inbound half is flat.
  const mChannel = price - (
    channelSeatCents
    + m * (1 - intlShare) * blended
    + (m * (1 + A.inboundRatio)) * intlShare * intlRate
    + fixedCents
  );
  const mark = (v) => `${money(v).padStart(9)}${v < -1 ? ' LOSS' : '     '}`;
  console.log(`    ${String(m).padStart(4)} min      ${mark(mMetered)}     ${mark(mChannel)}`);
}

// ------------------------------------------------------- what pooling is worth
console.log('');
console.log('  What the channel price does as the platform grows');
console.log('    (channels are bought against every seat you have, not one account)');
for (const n of [25, 50, 100, 250, 500, 1000]) {
  const ch = channelsFor(n);
  const perSeat = channelCost(ch) / n;
  console.log(`    ${String(n).padStart(4)} seats   ${String(ch).padStart(3)} channel(s)   ${money(perSeat).padStart(7)}/seat`);
}
console.log('');
console.log('    Pooling is worth real money, for two separate reasons. Headroom');
console.log('    grows as the square root of load, so a large pool pays');
console.log('    proportionally less for it; and the price is tiered, so a large');
console.log('    pool pays less per channel as well. Buy capacity once,');
console.log('    platform-wide, and let accounts share it.');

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
