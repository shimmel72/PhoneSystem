#!/usr/bin/env node
/**
 * Sends one real message through Telnyx's email API and prints what came
 * back, so the parts that cannot be settled by reading are settled with your
 * own key instead.
 *
 *   sudo node scripts/telnyx-email.mjs --domain yourdomain.com
 *   sudo node scripts/telnyx-email.mjs --domain yourdomain.com --create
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
const domain = typeof flag('domain') === 'string' ? flag('domain') : null;
const creating = Boolean(flag('create'));

console.log('');
if (!to && !domain) {
  console.log('  Nothing to do. Two modes:');
  console.log('');
  console.log('    --domain yourdomain.com   set up and check your own sending domain');
  console.log('    --to you@example.com      send one real message through it');
  console.log('');
  process.exit(1);
}

const key = process.env.TELNYX_API_KEY || '';
const from = process.env.MAIL_FROM || '';
const base = process.env.TELNYX_API_URL || 'https://api.telnyx.com';

/**
 * Where sending domains live. Order is preference, not truth -- see the note
 * in domainMode about why this is a list rather than a constant.
 */
const DOMAIN_PATHS = ['/v2/email_domains', '/v2/sending_domains', '/v2/email/domains'];


// After the credentials are read, not before: domainMode needs them, and a
// dispatch above their declarations is a temporal-dead-zone crash rather than
// the "TELNYX_API_KEY is not set" it is trying to report.
if (domain) {
  await domainMode(domain);
  process.exit(0);
}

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
  subject: 'Skyway test message',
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


// ------------------------------------------------------------- your domain --

/**
 * Getting your own domain sending, rather than a shared one.
 *
 * Telnyx will send on a shared domain immediately, which is why so many
 * deployments never move off it -- and mail from a shared domain inherits
 * whatever reputation everybody else on it has earned that week. Your own
 * domain is the whole point of this mode.
 *
 * The endpoint is discovered rather than assumed. Their email docs are not
 * reachable from every network, their API is young enough to have moved, and
 * this project has already paid once for a vendor path that was written from
 * inference and looked right -- so the candidates are tried with your key and
 * the one that answers is reported. A wrong guess then costs a line of output
 * instead of a silent misconfiguration.
 */
async function domainMode(name) {
  const step = (n, label, ok, detail) =>
    console.log(`    ${ok ? 'ok  ' : 'FAIL'}  ${n}. ${String(label).padEnd(24)} ${detail ?? ''}`);

  console.log(`  Setting up ${name} as your sending domain`);
  console.log('');

  if (!key) {
    step(1, 'TELNYX_API_KEY', false, 'not set');
    console.log('');
    console.log('  Nothing here can run without it. It is the same key numbers and SMS use.');
    console.log('');
    process.exit(1);
  }

  // 1. Does the key work against the Email API at all? Sending domains and
  //    messages are the same product, so a key that cannot list is a key that
  //    could not have sent either.
  const found = await findDomainsPath();
  if (!found) {
    step(1, 'the email API', false, 'no sending-domain endpoint answered');
    console.log('');
    console.log('  Tried: ' + DOMAIN_PATHS.join(', '));
    console.log('');
    console.log('  Either the Email API is not enabled on this account -- it is enabled per');
    console.log('  account in the Telnyx portal, separately from numbers -- or the path has');
    console.log('  moved. If you can see Email in your portal, add the current path to');
    console.log('  DOMAIN_PATHS in scripts/telnyx-email.mjs and it will be used from then on.');
    console.log('');
    process.exit(1);
  }
  step(1, 'the email API', true, `${found.path} answered`);

  // 2. Is this domain already on the account?
  let mine = pickDomain(found.rows, name);
  if (!mine && creating) {
    const made = await createDomain(found.path, name);
    if (!made.ok) {
      step(2, 'the domain', false, made.detail);
      console.log('');
      console.log('  Add it by hand in the Telnyx portal under Email, then run this again');
      console.log('  without --create to read back the DNS records.');
      console.log('');
      process.exit(1);
    }
    mine = made.row;
    step(2, 'the domain', true, 'created just now');
  } else if (!mine) {
    step(2, 'the domain', false, 'not on this account');
    console.log('');
    console.log(`  Add it: re-run with --create, or add ${name} in the Telnyx portal under`);
    console.log('  Email. Until it exists there, Telnyx will not send as it and the only');
    console.log('  alternative is their shared domain.');
    if (found.rows.length) {
      console.log('');
      console.log('  Domains already on this account:');
      for (const row of found.rows) {
        console.log(`    ${nameOf(row).padEnd(32)} ${statusOf(row) || '(no status given)'}`);
      }
    }
    console.log('');
    process.exit(1);
  } else {
    step(2, 'the domain', true, statusOf(mine) || 'present');
  }

  // 3. The records Telnyx wants published, and whether they are actually
  //    live. Asked of DNS from this machine rather than taken on trust: a
  //    record that was pasted into the wrong zone, or is still propagating,
  //    looks identical in a dashboard to one that was never added.
  const records = recordsOf(mine);
  console.log('');
  if (!records.length) {
    console.log('  Telnyx returned no DNS records for it. The raw record is below -- if the');
    console.log('  records are in there under a name this does not know, that is the field to');
    console.log('  add to recordsOf() in this script.');
    console.log('');
    console.log(`    ${JSON.stringify(mine).slice(0, 900)}`);
  } else {
    console.log('  DNS records to publish, and whether they resolve from here');
    for (const rec of records) {
      const live = await resolves(rec);
      console.log(`    ${live ? 'live' : 'MISSING'}  ${String(rec.type).padEnd(5)} ${rec.name}`);
      console.log(`            ${String(rec.value).slice(0, 150)}`);
    }
    console.log('');
    console.log('  MISSING means this machine could not find it. That is usually propagation');
    console.log('  (wait, then re-run) or the record landing in the wrong zone -- publishing');
    console.log('  "mail.example.com" inside the example.com zone gives you');
    console.log('  mail.example.com.example.com, which resolves nowhere and reads as a typo');
    console.log('  nobody can see.');
  }

  // 4. Does the address the portal actually sends as live on this domain?
  //    Every record above can be perfect and this one line still wrong.
  console.log('');
  const configured = (process.env.MAIL_FROM || '').trim();
  const sendingAs = fromDomainOf(configured);
  if (!configured) {
    step(3, 'MAIL_FROM', false, 'not set');
    console.log('');
    console.log(`    Set it in server/.env:  MAIL_FROM="Skyway <no-reply@${name}>"`);
  } else if (sendingAs !== String(name).toLowerCase()) {
    step(3, 'MAIL_FROM', false, `sends as ${sendingAs || '(no domain)'}, not ${name}`);
    console.log('');
    console.log('    Everything above can be right and this still sends on the wrong domain.');
  } else {
    step(3, 'MAIL_FROM', true, configured);
  }

  const driver = (process.env.MAIL_DRIVER || '').toLowerCase();
  step(4, 'MAIL_DRIVER', driver === 'telnyx', driver || 'not set -- add MAIL_DRIVER=telnyx');

  console.log('');
  console.log('  When every line above is ok, send a real one:');
  console.log(`    sudo node scripts/telnyx-email.mjs --to you@example.com`);
  console.log('');
}

async function findDomainsPath() {
  for (const p of DOMAIN_PATHS) {
    const res = await call('GET', p);
    // 200 is the endpoint. 401/403 means the path is right and the key or the
    // product is not, which is worth reporting as such rather than moving on
    // to try paths that will fail identically.
    if (res.status === 401 || res.status === 403) {
      console.log(`    ${p} answered ${res.status} -- the path exists, the key or the product does not.`);
      return null;
    }
    if (res.ok) return { path: p, rows: rowsOf(res.json) };
  }
  return null;
}

async function createDomain(p, name) {
  // Both spellings, because which field names the domain is the one thing
  // here that could not be read from the documentation.
  for (const body of [{ name }, { domain: name }]) {
    const res = await call('POST', p, body);
    if (res.ok) return { ok: true, row: rowsOf(res.json)[0] ?? res.json?.data ?? res.json };
    // A field complaint means try the other spelling; anything else is a real
    // refusal and repeating it just gets the same answer.
    if (!/field|param|attribute|required/i.test(JSON.stringify(res.json ?? {}))) {
      return { ok: false, detail: refusal(res) };
    }
  }
  return { ok: false, detail: 'neither {name} nor {domain} was accepted' };
}

async function call(method, p, body) {
  try {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        accept: 'application/json',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // Not JSON; the status still decides.
    }
    return { ok: res.ok, status: res.status, json, text };
  } catch (err) {
    return { ok: false, status: 0, json: null, text: err.message };
  }
}

function refusal(res) {
  const first = res.json?.errors?.[0];
  return first ? [first.title, first.detail].filter(Boolean).join(' -- ') : String(res.text).slice(0, 200);
}

function rowsOf(json) {
  const data = json?.data ?? json;
  return Array.isArray(data) ? data : data ? [data] : [];
}

function nameOf(row) {
  return String(row?.name ?? row?.domain ?? row?.domain_name ?? '');
}
function statusOf(row) {
  return String(row?.status ?? row?.state ?? row?.verification_status ?? '');
}
function pickDomain(rows, name) {
  return rows.find((r) => nameOf(r).toLowerCase() === String(name).toLowerCase()) ?? null;
}

/** The DNS records on a domain record, whichever way they are nested. */
function recordsOf(row) {
  const raw = row?.dns_records ?? row?.records ?? row?.dns ?? row?.verification_records ?? [];
  return (Array.isArray(raw) ? raw : []).map((r) => ({
    type: r.type ?? r.record_type ?? '?',
    name: r.name ?? r.host ?? r.record_name ?? '',
    value: r.value ?? r.data ?? r.record_value ?? r.content ?? '',
  }));
}

/**
 * Whether a record is actually published, asked of real DNS.
 *
 * Only whether *something* of that type is there under that name -- not
 * whether the value matches. A DKIM key wraps across strings and a resolver
 * hands it back joined differently from how it was pasted, so comparing values
 * produces confident false alarms; presence is the part worth reporting.
 */
async function resolves(rec) {
  const dns = await import('node:dns/promises');
  const type = String(rec.type).toUpperCase();
  const host = String(rec.name).replace(/\.$/, '');
  if (!host) return false;
  try {
    const answers = await dns.resolve(host, type === 'CNAME' ? 'CNAME' : type === 'MX' ? 'MX' : 'TXT');
    return Array.isArray(answers) && answers.length > 0;
  } catch {
    return false;
  }
}

/** The domain half of a From, in either shape people write it. */
function fromDomainOf(value) {
  const angled = /<([^>]*)>/.exec(String(value ?? ''));
  const address = (angled ? angled[1] : String(value ?? '')).trim();
  const at = address.lastIndexOf('@');
  return at < 0 ? '' : address.slice(at + 1).trim().toLowerCase();
}
