#!/usr/bin/env node
/**
 * Sends one real message through Telnyx's email API and prints what came
 * back, so the parts that cannot be settled by reading are settled with your
 * own key instead.
 *
 *   sudo node scripts/telnyx-email.mjs --domain yourdomain.com
 *   sudo node scripts/telnyx-email.mjs --domain yourdomain.com --create
 *   sudo node scripts/telnyx-email.mjs --domain yourdomain.com --bounces https://portal.yourdomain.com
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
import { compareTxt, compareMx, compareCname, domainVerified } from './lib/dns-records.mjs';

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
const verifying = Boolean(flag('verify'));
const bounces = flag('bounces');

console.log('');
if (!to && !domain) {
  console.log('  Nothing to do. Two modes:');
  console.log('');
  console.log('    --domain yourdomain.com   set up and check your own sending domain');
  console.log('      --create                  add the domain to your account if it is not there');
  console.log('      --verify                  ask Telnyx to check the DNS records again');
  console.log('      --bounces https://...     your portal: have Telnyx tell it which mail came back');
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

// Built by the portal's own driver, so what this sends is what the portal
// sends -- a test message assembled by other code proves that other code.
// This is what turned "from_email has invalid format" from a mystery into
// a one-line fix: the script and the driver used to build the request
// separately, and only one of them was wrong.
const { telnyxBody } = await import('../server/src/lib/telnyx-mail.js');
const body = telnyxBody({
  to,
  subject: 'Test message from your phone system portal',
  text:
    'If you are reading this, the portal can send mail through Telnyx.\n\n' +
    'Sent by scripts/telnyx-email.mjs.\n',
  html:
    '<p>If you are reading this, the portal can send mail through Telnyx.</p>' +
    '<p style="color:#666">Sent by <code>scripts/telnyx-email.mjs</code>.</p>',
  ...(attaching
    ? { attachments: [{ content: PDF, filename: 'test.pdf', contentType: 'application/pdf' }] }
    : {}),
}, from);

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
    // Telnyx's own word for it. "failed" and "pending" are not ok, whatever
    // the records below say: it is their check that decides whether they
    // will send as this domain, and this line used to print ok beside
    // "failed" as though presence were the same as verification.
    const status = statusOf(mine) || 'present';
    step(2, 'the domain', domainVerified(status), `Telnyx says ${status}`);
  }

  // 3. The records Telnyx wants published, and whether they are actually
  //    live. Asked of DNS from this machine rather than taken on trust: a
  //    record that was pasted into the wrong zone, or is still propagating,
  //    looks identical in a dashboard to one that was never added -- and a
  //    record that resolves with the wrong value looks identical to one
  //    that is right, so each is compared, not merely found.
  const records = recordsOf(mine);
  console.log('');
  let wrong = 0;
  if (!records.length) {
    console.log('  Telnyx returned no DNS records for it. The raw record is below -- if the');
    console.log('  records are in there under a name this does not know, that is the field to');
    console.log('  add to recordsOf() in this script.');
    console.log('');
    console.log(`    ${JSON.stringify(mine).slice(0, 900)}`);
  } else {
    console.log('  DNS records to publish, and whether they resolve from here with that value');
    for (const rec of records) {
      const r = await checkRecord(rec);
      const word = r.state === 'live' ? 'live   ' : r.state === 'differs' ? 'DIFFERS' : 'MISSING';
      if (r.state !== 'live') wrong++;
      console.log(`    ${word}  ${String(rec.type).padEnd(5)} ${rec.name}`);
      // The whole value, however long. This line is what people paste into
      // their DNS provider, and it used to be cut at 150 characters for
      // tidiness -- so a DKIM key was published as its first 150 characters,
      // resolved, read as live, and failed Telnyx's check, with nothing on
      // screen to say why.
      console.log(`             ${rec.value}`);
      if (r.state === 'differs') {
        for (const f of r.found.slice(0, 3)) console.log(`             found instead: ${f}`);
        if (r.truncated) {
          console.log('             -- the published value is the start of the right one and stops short.');
          console.log('                Either it was copied from something that cut it off, or the DNS');
          console.log('                provider kept only the first 255 characters. A key this long is one');
          console.log('                TXT record made of several quoted strings; enter the whole value.');
        }
      }
    }
    console.log('');
    console.log('  MISSING means this machine could not find it. That is usually propagation');
    console.log('  (wait, then re-run) or the record landing in the wrong zone -- publishing');
    console.log('  "mail.example.com" inside the example.com zone gives you');
    console.log('  mail.example.com.example.com, which resolves nowhere and reads as a typo');
    console.log('  nobody can see. DIFFERS means something is published under that name and it');
    console.log('  is not this: an old verification token from a domain created twice, a key');
    console.log('  that was cut short, an SPF that does not include Telnyx.');
  }

  // What to do about a domain Telnyx has not verified.
  if (!domainVerified(statusOf(mine))) {
    console.log('');
    if (records.length && !wrong) {
      console.log(`  Every record is published as Telnyx asked, and Telnyx still says ${statusOf(mine) || 'nothing'}.`);
      console.log('  Their check ran before the records existed, and it does not run again on its');
      console.log('  own. Ask for another one:');
      console.log(`    sudo node scripts/telnyx-email.mjs --domain ${name} --verify`);
      console.log('  or press Verify on the domain in the Telnyx portal under Email -> Domains.');
    } else if (records.length) {
      console.log(`  Telnyx says ${statusOf(mine) || 'nothing'}, and ${wrong} record(s) above explain why. Fix those,`);
      console.log('  wait for them to propagate, then re-run this -- with --verify to ask Telnyx to');
      console.log('  check again.');
    }
  }

  if (verifying) {
    console.log('');
    const outcome = await requestVerification(found.path, mine);
    if (outcome.ok) {
      const refreshed = await call('GET', found.path);
      const fresh = refreshed.ok ? pickDomain(rowsOf(refreshed.json), name) : null;
      const now = statusOf(fresh) || statusOf(mine) || 'unknown';
      console.log(`  Asked Telnyx to check again (${outcome.path} answered ${outcome.status}). Status now: ${now}.`);
      if (!domainVerified(now)) {
        console.log('  A check can take a minute. Re-run without --verify shortly to read the result;');
        console.log('  if it still says failed with every record live, the Telnyx portal shows which');
        console.log('  record their side could not see.');
      }
    } else {
      console.log('  Could not find a way to ask for a re-check over the API:');
      for (const line of outcome.tried) console.log(`    ${line}`);
      console.log('  Press Verify on the domain in the Telnyx portal under Email -> Domains, and if');
      console.log('  their documentation names the endpoint, add it to VERIFY_PATHS in this script.');
    }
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

  if (bounces !== null) await bounceNotices(`${found.path}/${mine.id}/webhooks`, step);

  console.log('');
  console.log('  When every line above is ok, send a real one:');
  console.log(`    sudo node scripts/telnyx-email.mjs --to you@example.com`);
  console.log('');
}

/**
 * Has Telnyx tell the portal which mail came back. It takes one webhook for
 * each domain, and running this twice does not make a second.
 * https://developers.telnyx.com/docs/messaging/email/webhooks-events
 */
async function bounceNotices(at, step) {
  const events = ['email.bounced', 'email.complained', 'email.delivered'];
  let portal;
  try {
    portal = new URL(String(bounces));
  } catch {
    // Said below, with the wrong scheme.
  }
  if (portal?.protocol !== 'https:') return step(5, 'mail that came back', false, 'give the address of your portal: --bounces https://portal.yourdomain.com');
  const url = `${portal.origin}/api/mail-webhooks/telnyx`;
  const listed = await call('GET', at);
  if (!listed.ok) return step(5, 'mail that came back', false, refusal(listed));
  const have = (listed.json?.data ?? []).find((w) => w.url === url);
  const missing = have ? events.filter((e) => !have.events?.includes(e)) : events;
  const done = !missing.length
    ? listed
    : have
      ? await call('PATCH', `${at}/${have.id}`, { events: [...new Set([...(have.events ?? []), ...events])] })
      : await call('POST', at, { url, events });
  step(5, 'mail that came back', done.ok, done.ok ? `Telnyx tells ${url}` : refusal(done));
  if (!process.env.TELNYX_PUBLIC_KEY) {
    console.log('');
    console.log('    TELNYX_PUBLIC_KEY is not set, so the portal will refuse every notice. It is in the');
    console.log('    Telnyx portal under Keys & Credentials -> Public Key. Put it in server/.env and');
    console.log('    restart the portal.');
  }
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
 * Whether a record is published, and whether it says what it should, asked
 * of real DNS.
 *
 * Compared after normalising, because a resolver hands a long TXT back as
 * several strings joined differently from how it was pasted -- see
 * lib/dns-records.mjs, which is where the comparison lives so it can be
 * tested without a resolver.
 */
async function checkRecord(rec) {
  const dns = await import('node:dns/promises');
  const type = String(rec.type).toUpperCase();
  const host = String(rec.name).replace(/\.$/, '');
  if (!host) return { state: 'missing', found: [] };
  // A resolver that never answers -- a host with no DNS egress -- must read
  // as MISSING after a few seconds, not hang the script on the first record.
  const ask = (p) =>
    Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error('DNS timed out')), 4000))]);
  try {
    if (type === 'MX') return compareMx(rec.value, await ask(dns.resolveMx(host)));
    if (type === 'CNAME') return compareCname(rec.value, await ask(dns.resolveCname(host)));
    return compareTxt(rec.value, await ask(dns.resolveTxt(host)));
  } catch {
    return { state: 'missing', found: [] };
  }
}

/**
 * Where a re-check is requested. The first candidate is the one that answered
 * on a real account (200, and the domain went from failed to verified); the
 * others are kept in case the path moves, tried in order and reported.
 *
 * A function declaration, not a const: domainMode runs from the top of the
 * file before this line is reached, and a const here is in its temporal
 * dead zone at that moment -- the same trap the credentials comment near
 * the top describes, met again one screen down.
 */
function verifyPaths(base, id) {
  return [`${base}/${id}/verify`, `${base}/${id}/actions/verify`, `${base}/${id}/verification`];
}

async function requestVerification(domainsPath, row) {
  const id = row?.id ?? row?.domain_id ?? '';
  const tried = [];
  if (!id) return { ok: false, tried: ['the domain record carries no id to verify by'] };
  for (const p of verifyPaths(domainsPath, id)) {
    const res = await call('POST', p, {});
    if (res.ok) return { ok: true, path: p, status: res.status };
    tried.push(`${p} answered ${res.status || res.text}`);
    // 401/403 is the key or the product, not the path; trying more paths
    // repeats the same answer.
    if (res.status === 401 || res.status === 403) break;
  }
  return { ok: false, tried };
}

/** The domain half of a From, in either shape people write it. */
function fromDomainOf(value) {
  const angled = /<([^>]*)>/.exec(String(value ?? ''));
  const address = (angled ? angled[1] : String(value ?? '')).trim();
  const at = address.lastIndexOf('@');
  return at < 0 ? '' : address.slice(at + 1).trim().toLowerCase();
}
