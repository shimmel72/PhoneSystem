#!/usr/bin/env node
/**
 * A load test for the portal's API: how many requests a second it answers,
 * how long the slow ones take, and whether any fail.
 *
 *   node scripts/load-test.mjs --url http://127.0.0.1:4000 --email admin@example.com \
 *        [--seconds 30] [--concurrency 20] [--paths /api/extensions,/api/cdrs]
 *
 * The password is read from the LOAD_TEST_PASSWORD environment variable, or
 * typed when asked -- never from the command line, where it would sit in
 * the shell history and the process list. Use a test login on a test
 * account: every request is made as that person.
 *
 * Only reads (GET). Against anything but this machine it asks for
 * --i-own-this-server first, because a load test against somebody else's
 * server is an attack on it.
 *
 * The portal's own rate limit (API_RATE_LIMIT, per address per minute) can
 * answer 429 before the server is busy; that is counted separately and is
 * the limit working, not the server failing. It does not apply to requests
 * from this machine or a private network, so a test run on the server
 * itself measures the server.
 */
import readline from 'node:readline';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const has = (name) => args.includes(`--${name}`);

if (has('help') || !flag('url') || !flag('email')) {
  console.log('Usage: node scripts/load-test.mjs --url URL --email EMAIL [--seconds 30] [--concurrency 20] [--paths /api/a,/api/b]');
  console.log('The password comes from LOAD_TEST_PASSWORD or is asked for.');
  process.exit(has('help') ? 0 : 2);
}

const base = String(flag('url')).replace(/\/+$/, '');
const seconds = Math.max(1, Math.min(3600, Number(flag('seconds', 30)) || 30));
const concurrency = Math.max(1, Math.min(500, Number(flag('concurrency', 20)) || 20));
// Not /api/auth/*: those share the sign-in limit (AUTH_RATE_LIMIT, 20 a
// minute per address), and a load test there locks the address out of
// signing in for a minute.
const paths = String(flag('paths', '/api/extensions,/api/cdrs,/api/dids'))
  .split(',')
  .map((p) => p.trim())
  .filter(Boolean);

let host;
try {
  const u = new URL(base);
  // Said without repeating it: the address would carry a password.
  if (u.username || u.password) {
    console.error('Put no user name or password in --url. The password comes from LOAD_TEST_PASSWORD.');
    process.exit(2);
  }
  host = u.hostname;
} catch {
  console.error('That --url is not a web address.');
  process.exit(2);
}
const local = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host);
if (!local && !has('i-own-this-server')) {
  console.error(`${host} is not this machine. Add --i-own-this-server if it is yours to load-test.`);
  process.exit(2);
}

async function password() {
  if (process.env.LOAD_TEST_PASSWORD) return process.env.LOAD_TEST_PASSWORD;
  if (!process.stdin.isTTY) {
    console.error('Set LOAD_TEST_PASSWORD, or run this in a terminal to type it.');
    process.exit(2);
  }
  process.stdout.write('Password: ');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  // Not echoed: what is typed is not written back.
  rl._writeToOutput = (s) => rl.output.write(s.includes('\n') ? '\n' : '');
  rl.on('SIGINT', () => {
    rl.close();
    process.stdout.write('\n');
    process.exit(130);
  });
  const answer = await new Promise((r) => rl.question('', r));
  rl.close();
  process.stdout.write('\n');
  return answer;
}

async function signIn() {
  let res;
  try {
    res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: flag('email'), password: await password() }),
    });
  } catch (err) {
    console.error(`Could not reach ${base}: ${err.cause?.code ?? err.message}`);
    process.exit(1);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.token) {
    console.error(`Could not sign in (${res.status}): ${body.error ?? 'no token in the answer'}`);
    process.exit(1);
  }
  if (body.mfa) {
    console.error('That login needs its second factor, which this script does not do. Use a test login without one on a test server.');
    process.exit(1);
  }
  return body.token;
}

const pct = (sorted, p) => (sorted.length ? sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] : 0);

async function run({ token, until }) {
  const times = [];
  const byStatus = new Map();
  let errors = 0;
  let next = 0;
  async function worker() {
    while (Date.now() < until) {
      const p = paths[next++ % paths.length];
      const started = performance.now();
      try {
        const res = await fetch(`${base}${p}`, { headers: { authorization: `Bearer ${token}` } });
        await res.arrayBuffer();
        byStatus.set(res.status, (byStatus.get(res.status) ?? 0) + 1);
        if (res.status < 400) times.push(performance.now() - started);
      } catch {
        errors++;
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return { times: times.sort((a, b) => a - b), byStatus, errors };
}

const token = await signIn();
console.log(`Load test: ${concurrency} at a time for ${seconds}s against ${base}`);
console.log(`Paths: ${paths.join(', ')}`);
const started = Date.now();
const { times, byStatus, errors } = await run({ token, until: started + seconds * 1000 });
const elapsed = (Date.now() - started) / 1000;
const total = [...byStatus.values()].reduce((a, b) => a + b, 0) + errors;
const ok = times.length;
const limited = byStatus.get(429) ?? 0;
const failed = total - ok - limited;

console.log('');
console.log(`Requests:      ${total} in ${elapsed.toFixed(1)}s (${(total / elapsed).toFixed(1)} a second)`);
console.log(`Answered OK:   ${ok}`);
console.log(`Rate-limited:  ${limited}${limited ? '  (the portal\'s own limit working -- API_RATE_LIMIT, which does not apply from this machine or a private network)' : ''}`);
console.log(`Failed:        ${failed}${errors ? ` (${errors} never answered)` : ''}`);
console.log(`Answer times:  median ${pct(times, 50).toFixed(0)} ms, 95% under ${pct(times, 95).toFixed(0)} ms, 99% under ${pct(times, 99).toFixed(0)} ms`);
console.log(`By status:     ${[...byStatus.entries()].sort().map(([s, n]) => `${s}: ${n}`).join(', ') || 'none'}`);
process.exitCode = failed > 0 ? 1 : 0;
