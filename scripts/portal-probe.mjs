#!/usr/bin/env node
/**
 * What actually happens to the requests the landing page makes, from here.
 *
 *   node scripts/portal-probe.mjs https://portal.example.com
 *   node scripts/portal-probe.mjs https://portal.example.com --rounds 10
 *
 * Run it from the machine that sees the problem, and then from one that does
 * not. The difference between the two answers is the fault.
 *
 * ---------------------------------------------------------------------------
 * Why this exists rather than "check the logs"
 * ---------------------------------------------------------------------------
 *
 * The landing tiles report a status and nothing else, and the statuses seen so
 * far are three different faults wearing one label:
 *
 *   500  the app answered, and failed. There is a message and a stack, and
 *        they are in this app's log.
 *   502  the app never answered. Something between the browser and the app
 *        made this up, and *nothing is in this app's log*, because from the
 *        app's side no request went wrong. Most often a proxy reusing an idle
 *        connection the app was closing -- see lib/server-timeouts.js.
 *   429  the app refused on purpose, and says for how long.
 *
 * Chasing those together wastes the evidence. This separates them: it fires
 * the same six requests the page fires, the same way -- all at once, on
 * reused connections -- and reports what each one got, how long it took, and
 * which hop answered. A 502 carries a `server:` header from whatever invented
 * it, which names the hop to fix.
 *
 * It reads. It signs in if given credentials, and it asks for nothing else.
 */

import process from 'node:process';

const args = process.argv.slice(2);
const base = (args.find((a) => !a.startsWith('-')) || '').replace(/\/+$/, '');
const rounds = Number(args[args.indexOf('--rounds') + 1]) || 5;

if (!base) {
  console.log('Usage: node scripts/portal-probe.mjs https://portal.example.com [--rounds 10]');
  console.log('');
  console.log('Run it from the machine that sees the failures, then from one that does not.');
  process.exit(2);
}

/*
 * Credentials are read from the environment and never from a flag.
 *
 * An argument goes into shell history, into `ps` output for every account on
 * the box while it runs, and into any terminal recording. This is a
 * diagnostic somebody runs while something is broken and they are in a hurry,
 * which is exactly when that matters.
 */
const email = process.env.PORTAL_EMAIL || '';
const password = process.env.PORTAL_PASSWORD || '';

/** The six the landing page asks for, in the order it asks. */
const TILES = [
  ['/api/auth/me', 'who am I'],
  ['/api/dashboard', 'Dashboard'],
  ['/api/resellers', 'Resellers'],
  ['/api/platform/trunks', 'SIP trunks'],
  ['/api/platform/rate-decks', 'Wholesale rates'],
  ['/api/billing/plans', 'Subscription plans'],
];

let token = '';
if (email && password) {
  try {
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const body = await res.json().catch(() => ({}));
    token = body.token || '';
    if (!token) {
      console.log(`Could not sign in (${res.status}): ${body.error || 'no token returned'}`);
      console.log('Carrying on unauthenticated -- 401s below are expected in that case.\n');
    }
  } catch (err) {
    console.log(`Could not reach ${base}: ${err.message}`);
    console.log('That is the answer: nothing below would add to it.');
    process.exit(1);
  }
} else {
  console.log('No PORTAL_EMAIL / PORTAL_PASSWORD set, so every tile will answer 401.');
  console.log('That still shows *which hop* answers and how fast, which is most of the question.\n');
}

/** One request, reporting what came back rather than throwing. */
async function probe(path) {
  const started = Date.now();
  try {
    const res = await fetch(`${base}${path}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    const text = await res.text();
    let message = '';
    if (!res.ok) {
      try {
        message = JSON.parse(text).error || '';
      } catch {
        // Not JSON, so it did not come from the app -- a proxy's error page.
        // The first line of it is worth more than 4KB of markup.
        message = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
      }
    }
    return {
      status: res.status,
      ms: Date.now() - started,
      // Who answered. On a 502 this is the hop that made it up, and it is the
      // one place the answer is written down.
      by: res.headers.get('server') || res.headers.get('via') || (res.headers.get('cf-ray') ? 'cloudflare' : ''),
      message,
    };
  } catch (err) {
    // Never reached a responder at all: DNS, TLS, refused, reset.
    return { status: 0, ms: Date.now() - started, by: '', message: err.cause?.code || err.message };
  }
}

console.log(`${base} -- ${rounds} rounds of the six requests the landing page makes\n`);

const seen = new Map(); // "label status" -> { n, message, by, slowest }

for (let round = 1; round <= rounds; round++) {
  // All at once, which is how the page does it and is the condition the
  // intermittent failures need. One at a time hides them completely.
  const results = await Promise.all(TILES.map(([path]) => probe(path)));
  const line = results
    .map((r, i) => `${TILES[i][1]}:${r.status || 'x'}`)
    .join('  ');
  console.log(`  round ${String(round).padStart(2)}  ${line}`);

  results.forEach((r, i) => {
    const key = `${TILES[i][1]} ${r.status}`;
    const at = seen.get(key) || { n: 0, message: r.message, by: r.by, slowest: 0 };
    at.n++;
    at.slowest = Math.max(at.slowest, r.ms);
    if (r.message && !at.message) at.message = r.message;
    seen.set(key, at);
  });
}

console.log('');
const bad = [...seen.entries()].filter(([k]) => !/ 2\d\d$/.test(k));
if (!bad.length) {
  console.log('Every request answered normally, every round.');
  console.log('If the tiles still fail in the browser, the difference is the browser:');
  console.log('a stale bundle, or a session this did not use. Reload with the network');
  console.log('tab open and read the status of the request that fails.');
  process.exit(0);
}

console.log('What failed, and what answered:\n');
for (const [what, at] of bad) {
  const [, status] = what.match(/ (\d+|0)$/) || [];
  console.log(`  ${what}   ${at.n} of ${rounds}${at.slowest ? `, slowest ${at.slowest}ms` : ''}`);
  if (at.by) console.log(`      answered by: ${at.by}`);
  if (at.message) console.log(`      said: ${at.message}`);
  if (status === '502' || status === '0') {
    console.log('      This did not come from the portal -- it has no record of it. Something');
    console.log('      between here and it closed or refused the connection. The commonest');
    console.log('      cause is a proxy reusing an idle connection the app had closed: the app');
    console.log('      now holds them for 80s, so restart it if it has not been restarted since');
    console.log("      that change, and check your proxy's keepalive is shorter than 80s.");
  }
  if (status === '500') {
    console.log('      This one IS in the portal log, with a stack. Get it with:');
    console.log("        journalctl -u phonesystem -n 200 --no-pager | grep -A 20 '\\[error\\]'");
  }
  if (status === '429') {
    console.log('      A deliberate refusal, not a fault. The page asks for six things at once,');
    console.log('      so a limit below that will always catch some of them.');
  }
  console.log('');
}
process.exit(1);
