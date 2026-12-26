#!/usr/bin/env node
/**
 * Creates the first platform administrator on a fresh install.
 *
 * `npm run seed` builds the demo platform -- two resellers, eight customer
 * accounts, three months of invented invoices -- which is exactly what you do
 * not want on a server that is about to carry real calls. Without this script
 * a production install has a schema, no users, and no supported way to get a
 * first login, which is the sort of gap that ends with somebody seeding demo
 * data onto a live box just to get in.
 *
 * The password comes from the environment or from a prompt, never from an
 * argument: argv is visible in `ps` to every user on the host and lands in
 * shell history besides.
 *
 * Usage:
 *   node scripts/create-admin.mjs you@example.com "Your Name"
 *     -- prompts for the password, twice, with no echo
 *
 *   ADMIN_PASSWORD=... node scripts/create-admin.mjs you@example.com "Your Name"
 *     -- for an unattended install. Mind that your shell may log this line.
 *
 *   node scripts/create-admin.mjs you@example.com "Your Name" --reset
 *     -- sets the password of an existing account instead of refusing
 */

import path from 'node:path';
import readline from 'node:readline';
import bcrypt from 'bcryptjs';

// The server's dotenv reads server/.env relative to the process, and this
// script runs from the repository root -- so DB_PATH is loaded by hand,
// before the database module resolves it at import time.
process.chdir(path.join(import.meta.dirname, '..', 'server'));
await import('dotenv/config');

const { db, migrate, DB_PATH } = await import('../server/src/db/index.js');
const { COMMON_MESSAGE, PERSONAL_MESSAGE, weakness } = await import('../server/src/lib/password-rules.js');

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const [email, name] = args.filter((a) => !a.startsWith('--'));

if (!email || !name) {
  console.error('Usage: node scripts/create-admin.mjs <email> <name> [--reset]\n');
  console.error('  The password is read from ADMIN_PASSWORD, or prompted for.');
  process.exit(1);
}
if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
  console.error(`"${email}" does not look like an email address.`);
  process.exit(1);
}

/** Reads a password from the terminal without echoing it. */
async function prompt(label) {
  if (!process.stdin.isTTY) {
    console.error('No terminal to prompt on. Set ADMIN_PASSWORD in the environment instead.');
    process.exit(1);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  // readline echoes as it goes, so the output stream is muted for the
  // duration and the prompt itself written once, by hand, before muting.
  process.stdout.write(label);
  const answer = await new Promise((resolve) => {
    rl.output.write = () => {};
    rl.question('', (value) => resolve(value));
  });
  rl.close();
  process.stdout.write('\n');
  return answer;
}

let password = process.env.ADMIN_PASSWORD;
if (!password) {
  password = await prompt('Password: ');
  const again = await prompt('Again: ');
  if (password !== again) {
    console.error('Those did not match.');
    process.exit(1);
  }
}

// Not a policy, a floor. bcrypt makes guessing expensive; it does not make a
// six-character password on a public portal a good idea.
if (password.length < 12) {
  console.error('That password is under 12 characters. This account can reach every tenant on the platform.');
  process.exit(1);
}

if (weakness(password)) {
  console.error(COMMON_MESSAGE);
  process.exit(1);
}
if (weakness(password, [name, email])) {
  console.error(PERSONAL_MESSAGE);
  process.exit(1);
}

migrate();

// The platform operator is staff, and staff are their own table -- writing
// this into `users` would create a customer-side login that the portal
// refuses at the door, with the right password and the wrong door.
const existing = db.prepare('SELECT id, role FROM staff WHERE lower(email) = lower(?)').get(email);
const hash = bcrypt.hashSync(password, 10);

if (existing) {
  if (!flags.has('--reset')) {
    console.error(`${email} already exists (role: ${existing.role}). Pass --reset to set a new password.`);
    process.exit(1);
  }
  db.prepare("UPDATE staff SET password_hash = ?, role = 'super_admin', status = 'active' WHERE id = ?")
    .run(hash, existing.id);
  console.log(`Reset ${email} and confirmed the platform administrator role.`);
} else {
  db.prepare(
    `INSERT INTO staff (email, name, password_hash, role, status)
     VALUES (?, ?, ?, 'super_admin', 'active')`,
  ).run(email, name, hash);
  console.log(`Created ${email} as a platform administrator.`);
}

console.log(`Database: ${DB_PATH}`);

const others = db.prepare("SELECT count(*) AS n FROM staff WHERE role = 'super_admin'").get().n;
if (others > 1) console.log(`${others} platform administrators now exist.`);
