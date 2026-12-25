#!/usr/bin/env node
/**
 * Talks to Yealink's RPS with the key this portal has stored, and prints what
 * came back.
 *
 *   sudo node scripts/yealink-rps.mjs              test the key, list servers
 *   sudo node scripts/yealink-rps.mjs --probe      which base URL answers
 *   sudo node scripts/yealink-rps.mjs --mac 805ec0112233
 *   sudo node scripts/yealink-rps.mjs --base https://dm.yealink.com
 *   sudo node scripts/yealink-rps.mjs --show-signing   the exact signed string
 *   sudo node scripts/yealink-rps.mjs --link       is the whole chain linked
 *   sudo node scripts/yealink-rps.mjs --link --tenant acme    just that account
 *
 * `npm run yealink-rps` is the same on a checkout you own, and cannot work on
 * a deployment: npm runs it as you, and server/.env is not readable by you
 * because it holds credentials.
 *
 * Read-only. It lists and it checks; registering a phone is a button in the
 * portal, because that writes to somebody's device and belongs in the audit
 * trail rather than in a shell.
 *
 * --probe exists because the base URL is the one thing here that cannot be
 * settled by reading. Yealink's own documents give
 * api-dm.yealink.com:8443 and their published Postman collection uses
 * dm.yealink.com with no port, there are regional clouds besides, and a key
 * issued in one region is refused in another as though it were simply wrong.
 * So rather than guess: try the candidates with the real key and report which
 * one answers. A wrong host and a wrong key produce very different failures
 * and this tells them apart.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { requireDatabase } from './lib/require-db.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(here, '..', 'server');

const envFile = path.join(serverDir, '.env');
if (fs.existsSync(envFile)) {
  const dotenv = await import('dotenv');
  dotenv.config({ path: envFile });
}
requireDatabase({ serverDir, envFile, what: 'The Yealink RPS check' });

process.chdir(serverDir);
const { db } = await import(path.join(serverDir, 'src/db/index.js'));
const { decrypt } = await import(path.join(serverDir, 'src/lib/secrets.js'));
const { YealinkRedirect, YmcsRedirect, cloudForBaseUrl, sameProvisioningUrl } =
  await import(path.join(serverDir, 'src/services/redirect-provider.js'));
// For --show-signing, which rebuilds the signed string from what was sent.
const { canonicalString } = await import(path.join(serverDir, 'src/lib/yealink-sig.js'));

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? true) : null;
};

/** Hosts Yealink has published for this API. Order is preference, not truth. */
// dm.yealink.com first: it is what Yealink's own reference client and their
// Postman collection use. api-dm on 8443 appears in some of their docs and
// answers for some accounts, so it stays on the list rather than being the
// default it used to be.
const CANDIDATES = [
  // YMCS regions -- a different cloud with a different protocol, picked
  // automatically from the host. See cloudForBaseUrl.
  'https://us-api.ymcs.yealink.com',
  'https://eu-api.ymcs.yealink.com',
  'https://au-api.ymcs.yealink.com',
  // The RPS JSON API.
  'https://dm.yealink.com',
  'https://api-dm.yealink.com:8443',
  'https://api-dm.yealink.com',
  'https://dm.yealink.com:8443',
];

const rows = db
  .prepare(
    `SELECT r.*, s.name AS reseller_name FROM redirect_accounts r
       LEFT JOIN resellers s ON s.id = r.reseller_id
      WHERE r.vendor = 'yealink' ORDER BY r.reseller_id IS NOT NULL, r.reseller_id`,
  )
  .all();

console.log('');
console.log('  Yealink RPS accounts stored in this portal');
if (!rows.length) {
  console.log('    None. Add the key under Phone provisioning → Yealink zero-touch (RPS).');
  console.log('');
  process.exit(1);
}
for (const r of rows) {
  console.log(
    `    ${(r.reseller_name ?? 'the platform').padEnd(20)} key ${String(r.access_key_id).slice(0, 6)}…  ` +
      `base ${r.base_url || '(default)'}  last test: ${r.status}${r.last_error ? ` -- ${r.last_error}` : ''}`,
  );
}

// The first row is the one used for anything not scoped to a reseller, which
// is what a single-operator platform has.
const account = rows[0];
const keyId = account.access_key_id;
const secret = decrypt(account.access_key);

if (!keyId || !secret) {
  console.log('');
  console.log('  That account has no key or no secret stored. Re-enter both under Phone provisioning.');
  console.log('');
  process.exit(1);
}

/** One attempt against one base URL, reporting rather than throwing. */
function driverFor(baseUrl) {
  return cloudForBaseUrl(baseUrl) === 'ymcs'
    ? new YmcsRedirect({ keyId, secret, baseUrl })
    : new YealinkRedirect({ keyId, secret, baseUrl });
}

async function attempt(baseUrl) {
  const driver = driverFor(baseUrl);
  const started = Date.now();
  try {
    const res = await driver.test();
    return { baseUrl, ok: true, ms: Date.now() - started, detail: res.detail };
  } catch (err) {
    return {
      baseUrl,
      ok: false,
      ms: Date.now() - started,
      // Yealink's own words. "Could not reach" is a host problem, a signature
      // complaint is a key or a clock problem, and they send you to different
      // places -- so the message is carried rather than summarised.
      detail: err.message,
      vendor_code: err.vendor_code ?? err.details?.vendor_code ?? null,
    };
  }
}

const chosen = flag('base') || account.base_url || process.env.YEALINK_RPS_BASE_URL || null;

if (flag('probe')) {
  console.log('');
  console.log('  Probing the hosts Yealink has published, with your key');
  for (const base of [...new Set([chosen, ...CANDIDATES].filter(Boolean))]) {
    const r = await attempt(base);
    console.log(`    ${r.ok ? 'ok  ' : 'FAIL'}  ${base.padEnd(36)} ${r.ms}ms  ${r.ok ? r.detail : r.detail}`);
  }
  console.log('');
  console.log('  Put whichever answered into the API base URL field under Phone provisioning,');
  console.log('  or YEALINK_RPS_BASE_URL in server/.env.');
  console.log('');
  process.exit(0);
}

const driver = driverFor(chosen ?? undefined);

console.log('');
console.log('  Talking to Yealink');
console.log(`    base URL          ${driver.baseUrl}`);
console.log(`    cloud             ${driver.vendor === 'ymcs'
  ? 'YMCS (OAuth2 bearer token)'
  : 'RPS JSON API (per-request HMAC)'}`);
console.log(`    key               ${String(keyId).slice(0, 6)}…`);

const mac = flag('mac');

/**
 * Linking the RPS server to this portal, checked in the order it breaks.
 *
 * "Zero-touch does not work" has five separate causes and they look alike from
 * the phone -- it boots, finds nothing, and shows a blank screen for all of
 * them. So this walks the chain and stops at the first thing that is actually
 * wrong, rather than reporting the last:
 *
 *   1  the API key         can this portal talk to Yealink at all
 *   2  PUBLIC_BASE_URL     is there an address to send a phone to
 *   3  reachable + https    can a phone at a customer site actually fetch it,
 *                          with a certificate it will accept
 *   4  the account's URL    does that address serve this account's config
 *   5  the server entry     does Yealink hold a record pointing at it
 *
 * Read-only throughout. The server entry is created by registering a phone
 * from the portal, because the entry has to carry the account's provisioning
 * credentials and only the portal knows those -- a copy made here would point
 * at the right URL with the wrong password, which is worse than none.
 */
async function linkCheck() {
  const step = (n, name, ok, detail) =>
    console.log(`    ${ok ? 'ok  ' : 'FAIL'}  ${n}. ${name.padEnd(26)} ${detail ?? ''}`);
  console.log('');
  console.log('  Linking the RPS server to this portal');

  // 1. The API key.
  try {
    const res = await driver.test();
    step(1, 'Yealink API key', true, res.detail);
  } catch (err) {
    step(1, 'Yealink API key', false, err.message);
    console.log('');
    console.log('  Nothing below can be checked until this works. Run without --link for the');
    console.log('  full diagnosis, and --probe if the host may be wrong.');
    return;
  }

  // 2. Somewhere to send the phone.
  const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  if (!base) {
    step(2, 'PUBLIC_BASE_URL', false, 'not set');
    console.log('');
    console.log('  This is the address a phone is told to fetch from, so without it there is');
    console.log('  nothing to register. Set it in server/.env to the portal\'s public https URL,');
    console.log('  for example PUBLIC_BASE_URL=https://portal.example.com');
    return;
  }
  step(2, 'PUBLIC_BASE_URL', true, base);
  if (!base.startsWith('https://')) {
    console.log('');
    console.log('  It is not https. Phones refuse to provision over plain http unless');
    console.log('  PROVISIONING_ALLOW_HTTP=true, which sends the SIP password in clear.');
  }

  // 3. Whether a phone could actually fetch from it. Asked of the portal
  //    itself, which answers what scheme it believes the request arrived on --
  //    the thing a reverse proxy in front of it usually gets wrong.
  try {
    const res = await fetch(`${base}/prov/_check`, { redirect: 'follow' });
    const body = await res.json();
    step(3, 'a phone could fetch', body.would_serve, `scheme seen: ${body.scheme_seen}`);
    if (!body.would_serve) {
      console.log('');
      console.log(`  ${body.advice}`);
      return;
    }
  } catch (err) {
    step(3, 'a phone could fetch', false, err.message);
    console.log('');
    console.log('  The portal could not reach its own public URL. That is usually DNS, a');
    console.log('  firewall, or a certificate this machine does not trust -- and a phone at a');
    console.log('  customer site has to make the same request from further away. Fix it before');
    console.log('  registering anything: Yealink will happily point a phone at an address that');
    console.log('  does not answer.');
    return;
  }

  // 4. The account, and the URL that would be registered for it.
  const wanted = flag('tenant');
  const tenants = db
    .prepare(
      `SELECT id, name, slug, provisioning_token, provisioning_user FROM tenants
        WHERE status = 'active' AND provisioning_token != ''
        ORDER BY id`,
    )
    .all()
    .filter((t) => !wanted || String(t.id) === String(wanted) || t.slug === wanted);

  if (!tenants.length) {
    step(4, "the account's URL", false, wanted ? `no account matches "${wanted}"` : 'no accounts with a token');
    return;
  }

  console.log('');
  console.log('  Provisioning URLs, and whether Yealink already points at them');
  const servers = await driver.listServers().catch(() => []);

  for (const t of tenants) {
    const url = `${base}/prov/${t.provisioning_token}/`;
    // The same loose compare the driver uses, not an exact string match. The
    // clouds echo back what they stored rather than what was sent -- a
    // trailing slash dropped, a host lower-cased -- so an exact compare here
    // reported "NOT linked" about accounts that are linked, and sent somebody
    // looking for a problem that was in this line.
    const known = servers.find((s) => sameProvisioningUrl(s.url ?? s.serverUrl ?? s.server_url, url));
    console.log(`    ${t.name}`);
    console.log(`      ${url}`);
    console.log(
      `      ${known ? `linked -- Yealink server id ${known.id ?? known.serverId}` : 'NOT linked in Yealink'}`,
    );
    // Which credential the entry carries, when the cloud says. It has to be
    // the account's -- one server entry serves every phone on the account, so
    // an entry still holding some individual handset's username means every
    // other phone is redirected correctly and then refused.
    const theirs = known?.authName ?? known?.auth_name ?? known?.username ?? known?.provision_username ?? '';
    if (known && theirs && t.provisioning_user && theirs !== t.provisioning_user) {
      console.log(`      WRONG CREDENTIAL -- entry has "${theirs}", this account uses "${t.provisioning_user}"`);
      console.log('      Delete that server entry in the console and register a phone again.');
    }
  }

  if (servers.length) {
    console.log('');
    console.log('  RPS servers Yealink holds for this account');
    for (const s of servers) {
      console.log(`    id ${String(s.id ?? s.serverId).padEnd(8)} ${s.url ?? s.serverUrl ?? s.server_url ?? '(no url)'}`);
    }
  }

  // 6. Every handset the portal has an opinion about, and what that opinion
  //    is. The chain above can be perfect and a phone still be sitting
  //    unregistered for a reason that belongs to the phone -- no MAC, a make
  //    with no redirection service, a refusal from the vendor last time.
  console.log('');
  console.log('  What the portal thinks of each handset');
  const devices = db
    .prepare(
      `SELECT d.id, d.label, d.mac_address, d.kind, d.redirect_status, d.redirect_error,
              d.tenant_id, t.name AS tenant, t.slug AS tenant_slug
         FROM devices d JOIN tenants t ON t.id = d.tenant_id
        WHERE d.kind NOT IN ('mobile', 'test_phone') AND t.status = 'active'
        ORDER BY d.redirect_status = 'registered', t.name, d.label`,
    )
    .all()
    // Same --tenant argument as the URLs above, matched the same way, so one
    // flag narrows the whole report rather than half of it.
    .filter((d) => !wanted || String(d.tenant_id) === String(wanted) || d.tenant_slug === wanted);

  if (!devices.length) {
    console.log('    No desk phones on this platform yet.');
  } else {
    const counts = {};
    for (const d of devices) counts[d.redirect_status || 'never tried'] = (counts[d.redirect_status || 'never tried'] ?? 0) + 1;
    console.log(`    ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')}`);
    console.log('');
    // Registered ones are the boring majority; the ones worth printing are
    // the ones somebody would otherwise have to go looking for.
    for (const d of devices.filter((x) => x.redirect_status !== 'registered').slice(0, 25)) {
      console.log(`    ${(d.mac_address || '(no MAC)').padEnd(14)} ${(d.label || '').slice(0, 24).padEnd(26)} ${d.redirect_status || 'never tried'}`);
      if (d.redirect_error) console.log(`      ${d.redirect_error.slice(0, 150)}`);
    }
  }

  console.log('');
  console.log('  A server entry is created automatically the first time a phone on that');
  console.log('  account is registered, which now happens as soon as one is added. There is');
  console.log('  nothing to create by hand, and no reason to: the entry has to carry the');
  console.log("  account's provisioning credentials, which only the portal knows.");
  console.log('');
  console.log('  What to do next:');
  console.log('    1. Check Yealink has the handset:  --mac 805ec0112233');
  console.log('    2. Add it in the portal, or wait for the sweep. Nothing to press.');
  console.log('    3. Factory reset the phone. It asks Yealink on boot and is sent here.');
}


/**
 * The exact bytes that were signed, and the headers that went with them.
 *
 * Printed on request, and automatically when the call fails, because this is
 * the one thing that makes a signature argument with a vendor finishable. Both
 * sides can hash the same string and compare; without it the conversation is
 * "it says invalid" against "it works for everyone else".
 *
 * The signature itself is shown -- it is a MAC over a public string and proves
 * nothing without the secret -- and the secret never is.
 */
function showSigning() {
  const req = driver.lastRequest;
  if (!req) return;
  console.log('');
  console.log('  What was sent');
  console.log(`    ${req.method} ${req.url}`);
  for (const [k, v] of Object.entries(req.headers)) console.log(`    ${k}: ${v}`);
  if (req.body) console.log(`    body: ${req.body}`);
  if (driver.vendor === 'ymcs') {
    // YMCS signs nothing per request -- it carries a bearer token from
    // /v2/token. There is no canonical string to compare, and pretending
    // otherwise would send somebody hunting a signature bug that cannot exist.
    console.log('');
    console.log('  YMCS authenticates with an OAuth2 bearer token, not a per-request signature,');
    console.log('  so there is no signed string to compare. A 401 here means the token exchange');
    console.log('  was refused or the token was rejected -- check the AccessKey pair under the');
    console.log('  YMCS API Service section, and that it is enabled for this enterprise.');
    return;
  }
  console.log('');
  console.log('  The string that was signed (\\n shown as ⏎, one line each)');
  const s = signedStringFor(req);
  for (const line of s.split('\n')) console.log(`    ${line}⏎`);
  console.log('');
  console.log('  Yealink hashes exactly that with HMAC-SHA256 and your secret, base64. If their');
  console.log('  support can tell you what string *they* built, the first line that differs is');
  console.log('  the bug.');
}

/** Rebuilds the signed string from a recorded request, for display only. */
function signedStringFor(req) {
  const u = new URL(req.url);
  const query = u.search ? Object.fromEntries(u.searchParams) : null;
  return canonicalString({
    method: req.method,
    path: u.pathname,
    keyId: req.headers['X-Ca-Key'],
    nonce: req.headers['X-Ca-Nonce'],
    timestamp: req.headers['X-Ca-Timestamp'],
    contentMd5: req.headers['Content-MD5'] || '',
    query: req.body ? null : query,
  });
}

if (flag('link')) {
  await linkCheck();
  console.log('');
  process.exit(0);
}

try {
  const res = await driver.test();
  console.log(`    connection        ok -- ${res.detail}`);
  if (flag('show-signing')) showSigning();
} catch (err) {
  console.log(`    connection        FAILED -- ${err.message}`);
  const status = err.details?.http_status;
  const code = err.vendor_code ?? err.details?.vendor_code;
  if (status) console.log(`    HTTP status       ${status}`);
  if (code !== undefined && code !== null) console.log(`    Yealink code      ${code}`);
  console.log('');
  console.log('  What that usually means:');
  console.log('    "Could not reach"        the host or port is wrong. Try --probe.');
  console.log('    "invalid request header" a header Yealink does not expect. Their API takes only');
  console.log('                             X-Ca-Key, X-Ca-Timestamp, X-Ca-Nonce, X-Ca-Signature');
  console.log('                             and Content-MD5 -- notably NOT X-Ca-Signature-Headers,');
  console.log('                             which the Alibaba gateway scheme uses and this portal');
  console.log('                             used to send.');
  console.log('    a signature complaint    the secret is wrong, or this machine\'s clock is off:');
  console.log('                             the request is signed with a timestamp Yealink checks,');
  console.log('                             and a nonce it refuses to see twice in five minutes.');
  console.log('    a key complaint          the key belongs to another region, or was revoked.');
  // Unconditionally on failure: this is exactly when somebody needs it.
  showSigning();
  process.exit(1);
}

if (typeof mac === 'string') {
  const cleaned = mac.replace(/[^0-9a-fA-F]/g, '').toLowerCase();
  try {
    const res = await driver.checkMac(cleaned);
    console.log(`    ${cleaned}      ${res.known ? 'Yealink knows this MAC' : 'Yealink does NOT know this MAC'}`);
    if (!res.known) {
      console.log('');
      console.log('    A phone bought outside your Yealink channel is not in your account, and');
      console.log('    cannot be registered for redirection until Yealink adds it. That is a');
      console.log('    conversation with your supplier, not a setting here.');
    }
  } catch (err) {
    console.log(`    ${cleaned}      could not be checked: ${err.message}`);
  }
}

// What the portal would ask Yealink to send phones to. Printed because a
// registration that succeeds against an unreachable URL is a phone that boots,
// asks Yealink, is told to go somewhere that answers nothing, and gives up --
// with everything on this side reporting success.
const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
console.log('');
console.log('  Where phones would be sent');
if (!base) {
  console.log('    PUBLIC_BASE_URL is not set, so registration is refused before it starts.');
} else if (!base.startsWith('https://')) {
  console.log(`    ${base} -- not HTTPS. Yealink will accept it and the config file, which`);
  console.log('    carries a SIP password, would travel in clear.');
} else {
  console.log(`    ${base}/prov/<account token>/`);
}

const accounts = db
  .prepare(
    `SELECT name, provisioning_token != '' AS on_ FROM tenants WHERE status != 'cancelled' ORDER BY name`,
  )
  .all();
const off = accounts.filter((a) => !a.on_);
if (off.length) {
  console.log('');
  console.log(`    ${off.length} account(s) have no provisioning URL turned on, so a phone`);
  console.log('    registered for them would be sent nowhere:');
  for (const a of off.slice(0, 10)) console.log(`      ${a.name}`);
}

console.log('');
