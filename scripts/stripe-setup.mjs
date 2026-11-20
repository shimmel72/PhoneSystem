#!/usr/bin/env node
/**
 * Sets up card payments, or checks that they are set up.
 *
 *   sudo npm run stripe-setup              ask, verify with Stripe, save
 *   sudo npm run stripe-setup -- --check   look only; change nothing
 *   sudo npm run stripe-setup -- --rotate  replace the key and the webhook secret
 *
 * What it does, so nobody has to copy a secret by hand more than once:
 *
 *   1. makes sure the portal knows its own public address;
 *   2. takes the Stripe secret key at a prompt that does not echo, and asks
 *      Stripe whether it is good and which mode it is for;
 *   3. makes the webhook at Stripe for this portal's address -- with the
 *      events the portal acts on -- and keeps the signing secret Stripe
 *      answers with;
 *   4. writes those to server/.env, and checks the result.
 *
 * The key and the signing secret are never printed, never taken as an
 * argument (arguments are kept in the shell's history and shown in the
 * process list) and never written anywhere but server/.env. With no
 * terminal -- provisioning from a script -- they are read from the
 * STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET environment variables.
 *
 * Run it with sudo on a deployment: server/.env is not readable by an
 * ordinary user, which is the point of it.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadEnv } from './lib/load-env.mjs';
import { describeSetup, envFileExposure, inspectSetup, runSetup, updateEnvFile } from './lib/stripe-setup.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(root, 'server', '.env');
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const say = (line = '') => console.log(line);

// A key given as an argument is already in the shell's history. Say so
// rather than quietly use it.
const stray = args.find((a) => /^(sk|rk|pk)_(test|live)_|^whsec_/.test(a.replace(/^--[a-z-]+=/, '')));
if (stray) {
  console.error('A key was given on the command line. It is now in this shell\'s history, so treat it as exposed:');
  console.error('roll it in the Stripe dashboard, then run this again with no arguments and type the new one at the prompt.');
  process.exit(2);
}
for (const f of flags) {
  if (!['--check', '--rotate', '--help'].includes(f)) {
    console.error(`Unknown option ${f}. Use --check, --rotate, or nothing.`);
    process.exit(2);
  }
}
if (flags.has('--help')) {
  say('Usage: sudo npm run stripe-setup [-- --check | --rotate]');
  process.exit(0);
}

let fileEnv = {};
try {
  // Read without merging into this process: what is in the file and what
  // was exported to this shell are told apart below.
  const before = { ...process.env };
  fileEnv = loadEnv(envFile);
  for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
} catch (err) {
  if (err.code === 'EACCES') {
    console.error(`${envFile} cannot be read as this user. Run this with sudo.`);
    process.exit(1);
  }
  throw err;
}

if (flags.has('--check')) {
  if (!fs.existsSync(envFile)) say(`${envFile} does not exist yet.`);
  const report = await inspectSetup({ env: { ...process.env, ...fileEnv } });
  say('Card payments');
  for (const line of describeSetup(report)) say(`  ${line}`);
  const exposure = envFileExposure(envFile);
  if (exposure) report.problems.push(exposure);
  if (report.warnings.length) say('\nWorth knowing:');
  for (const w of report.warnings) say(`  - ${w}`);
  if (report.problems.length) {
    say('\nNot right:');
    for (const p of report.problems) say(`  - ${p}`);
    say('\nRun  sudo npm run stripe-setup  to put it right.');
    process.exit(1);
  }
  say(`\nAll set${report.key.mode === 'test' ? ' — in test mode. No real money moves until the live key is in place' : ''}.`);
  process.exit(0);
}

const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);

/** A line from the terminal. Hidden: nothing typed is echoed or kept. */
function prompt(label, { hidden = false } = {}) {
  if (!interactive) return Promise.resolve('');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true, historySize: 0 });
  process.stdout.write(label);
  return new Promise((resolve) => {
    // readline echoes as it goes, so its output is muted for a secret and
    // the prompt written once, by hand, beforehand.
    if (hidden) rl.output.write = () => {};
    rl.question('', (value) => {
      rl.close();
      process.stdout.write('\n');
      resolve(value);
    });
  });
}

const io = {
  interactive,
  say,
  ask: (label) => prompt(label),
  askSecret: (label) => prompt(label, { hidden: true }),
  confirm: async (label, fallback) => {
    if (!interactive) return fallback;
    const a = (await prompt(`${label} [${fallback ? 'Y/n' : 'y/N'}] `)).trim().toLowerCase();
    return a ? a.startsWith('y') : fallback;
  },
};

if (!interactive && !fileEnv.STRIPE_SECRET_KEY && !process.env.STRIPE_SECRET_KEY) {
  console.error('There is no terminal to ask on and no key to use. Run this in a terminal, or set STRIPE_SECRET_KEY in the environment.');
  process.exit(1);
}

say('Card payments: setting up Stripe');
say(`Settings file: ${envFile}\n`);
let result;
try {
  result = await runSetup({
    fileEnv,
    env: process.env,
    io,
    rotate: flags.has('--rotate'),
    save: (values) => updateEnvFile(envFile, values),
  });
} catch (err) {
  // The message only: an error object can carry the request that failed.
  console.error(`\nSetup stopped: ${err.message}`);
  process.exit(1);
}
if (!result.report) {
  console.error(`\n${result.reason}`);
  process.exit(1);
}

say('');
for (const line of describeSetup(result.report)) say(`  ${line}`);
const exposure = envFileExposure(envFile);
if (exposure) result.report.problems.push(exposure);
for (const w of result.report.warnings) say(`  - ${w}`);
if (result.report.problems.length) {
  say('\nStill not right:');
  for (const p of result.report.problems) say(`  - ${p}`);
}
say('');
if (result.saved.length) {
  say('The portal reads its settings when it starts. Restart it for these to take effect:');
  say('  sudo systemctl restart phonesystem');
}
say('Then: Invoices in the portal shows whether cards are on, and  Check connection  asks Stripe again from there.');
process.exit(result.report.problems.length ? 1 : 0);
