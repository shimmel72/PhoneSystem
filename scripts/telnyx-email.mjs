#!/usr/bin/env node
/**
 * Sends one real message through Telnyx's email API and prints what came
 * back, so the parts that cannot be settled by reading are settled with your
 * own key instead.
 *
 *   sudo node scripts/telnyx-email.mjs --to you@example.com
 *   sudo node scripts/telnyx-email.mjs --to you@example.com --attach
 *
 * `npm run telnyx-email` is the same on a checkout you own, and cannot work
 * on a deployment: npm runs it as you, and server/.env is not readable by you
 * because it holds credentials.
 *
 * Why this exists rather than a paragraph of instructions: Telnyx's email API
 * is in beta, and the two things most likely to be wrong are the two nobody
 * finds out about until a message matters -- whether the From address is on a
 * domain they will send for, and whether an attachment is in the shape they
 * take. A voicemail that is emailed without its recording, or a password
 * reset refused at three in the morning, is a bad way to learn either.
 *
 * --attach sends a small PDF, which is what a received fax arrives as. Use it
 * before pointing voicemail-to-email or fax delivery at this driver.
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(here, '..', 'server');

const envFile = path.join(serverDir, '.env');
if (fs.existsSync(envFile)) {
  const dotenv = await import('dotenv');
  dotenv.config({ path: envFile });
}

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? true) : null;
};

const to = typeof flag('to') === 'string' ? flag('to') : null;
const attaching = Boolean(flag('attach'));

console.log('');
if (!to) {
  console.log('  Who should receive the test? Pass --to you@example.com');
  console.log('');
  process.exit(1);
}

const key = process.env.TELNYX_API_KEY || '';
const from = process.env.MAIL_FROM || '';
const base = process.env.TELNYX_API_URL || 'https://api.telnyx.com';

console.log('  Sending one message through Telnyx');
console.log(`    key           ${key ? `${key.slice(0, 8)}…` : 'MISSING -- set TELNYX_API_KEY'}`);
console.log(`    from          ${from || 'MISSING -- set MAIL_FROM'}`);
console.log(`    to            ${to}`);
console.log(`    attachment    ${attaching ? 'a small PDF, as a received fax would be' : 'none'}`);
console.log('');

if (!key || !from) {
  console.log('  Both are needed. MAIL_FROM has to be an address on a sending domain you have');
  console.log('  verified in the Telnyx portal under Email -> Domains; a From they will not send');
  console.log('  for is the commonest refusal and it names the domain rather than the setting.');
  console.log('');
  process.exit(1);
}

// The smallest valid PDF there is. Real enough to be accepted or rejected on
// its merits rather than for being empty.
const PDF = Buffer.from(
  '%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]' +
    '/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 99 9]>>endobj\n' +
    'trailer<</Root 1 0 R>>\n%%EOF\n',
  'utf8',
);

const body = {
  from,
  to: [to],
  subject: 'PhoneSystem test message',
  text_body:
    'If you are reading this, the portal can send mail through Telnyx.\n\n' +
    'Sent by scripts/telnyx-email.mjs.\n',
  html_body:
    '<p>If you are reading this, the portal can send mail through Telnyx.</p>' +
    '<p style="color:#666">Sent by <code>scripts/telnyx-email.mjs</code>.</p>',
  ...(attaching
    ? {
        attachments: [
          { content: PDF.toString('base64'), filename: 'test.pdf', type: 'application/pdf' },
        ],
      }
    : {}),
};

let res;
let text = '';
try {
  res = await fetch(`${base}/v2/email_messages`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  text = await res.text();
} catch (err) {
  console.log(`  Could not reach ${base}: ${err.message}`);
  console.log('');
  console.log('  That is the network rather than the message. Check the host is reachable from');
  console.log('  this machine -- a switch behind a restrictive egress firewall often is not.');
  console.log('');
  process.exit(1);
}

if (res.ok) {
  let id = '';
  try {
    id = JSON.parse(text)?.data?.id ?? '';
  } catch {
    // Accepted with a body we cannot read is still accepted.
  }
  console.log(`  Accepted (${res.status})${id ? ` as ${id}` : ''}`);
  console.log('');
  console.log('  Accepted is not delivered -- nobody can promise that. Check the inbox, and the');
  console.log('  Telnyx portal under Email for what happened to it afterwards.');
  console.log('');
  if (attaching) {
    console.log('  If the message arrives without the PDF, the attachment field names are wrong.');
    console.log('  They are in one function -- telnyxAttachment() in server/src/services/mailer.js');
    console.log('  -- and that is the only place to correct.');
    console.log('');
  }
  console.log('  To use it for everything the portal sends, put this in server/.env:');
  console.log('    MAIL_DRIVER=telnyx');
  console.log('  then restart the portal. It is never chosen automatically: TELNYX_API_KEY is');
  console.log('  already set for numbers and SMS, and moving your mail onto a beta product');
  console.log('  because that key exists is not a decision this should make for you.');
  console.log('');
  process.exit(0);
}

console.log(`  Refused (${res.status})`);
let detail = text.slice(0, 500);
try {
  const parsed = JSON.parse(text);
  const first = parsed?.errors?.[0];
  if (first) detail = [first.title, first.detail].filter(Boolean).join(' -- ');
} catch {
  // Not JSON. The raw body is more use than a note about parsing.
}
console.log(`    ${detail}`);
console.log('');
console.log('  What that usually means:');
console.log('    401 or 403            the key, or the Email API is not enabled on the account.');
console.log('    a domain complaint    MAIL_FROM is not on a sending domain you have verified');
console.log('                          in the Telnyx portal under Email -> Domains.');
console.log('    a field complaint     this API is in beta and may have moved. The request body');
console.log('                          is built in one place -- telnyxDriver() in');
console.log('                          server/src/services/mailer.js -- and the field names it');
console.log('                          sends are printed below so they can be compared with the');
console.log('                          current documentation.');
console.log('');
console.log(`    fields sent: ${Object.keys(body).join(', ')}`);
console.log('');
process.exit(1);
