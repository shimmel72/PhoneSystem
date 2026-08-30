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
const { YealinkRedirect, YmcsRedirect, cloudForBaseUrl } =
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
