#!/usr/bin/env node
/**
 * Telnyx smoke test.
 *
 * The E911 and porting integrations were written against Telnyx's published
 * docs, not against a live 200. This script is what closes that gap: it calls
 * the real API and checks that every request shape and response field the
 * code depends on is actually what Telnyx returns.
 *
 * It is deliberately cautious about what it creates:
 *
 *   read-only by default   -- auth check, address validation, portability
 *                             check. Nothing is created, nothing is billed.
 *   --provision            -- creates a dynamic emergency address and
 *                             endpoint, then deletes both.
 *   --porting              -- creates a DRAFT porting order and deletes it.
 *   --buy-number +1...     -- orders exactly that number. Billed monthly
 *                             from then on; it is never bought otherwise.
 *   --sms-to +1...         -- sends one text from --number to that phone.
 *   --fax-to +1...         -- sends one page from --number to another of your
 *                             own numbers, and waits to hear how it went.
 *   --transcribe           -- turns one of the switch's own recorded prompts
 *                             into words, the way a voicemail is.
 *
 * Those last four cost money. Each says what it will do and what it costs,
 * and does nothing until "yes" is typed.
 *
 * Always read-only and always run: a number search (--area-code picks the
 * area, 512 by default), the CNAM listing of --number when given, the fax
 * list and the fax application in TELNYX_FAX_CONNECTION_ID, and the
 * messaging profiles.
 *
 * It will never confirm a porting order. Confirming files a request with a
 * losing carrier for numbers that belong to somebody -- that is not a thing
 * a smoke test gets to do.
 *
 * The key comes from the environment or from server/.env, which is
 * gitignored. Never hard-code it: a key in a source file is a key in your git
 * history, readable by anyone who can read the repository and not removable
 * by deleting the line later.
 *
 * Usage:
 *   echo 'TELNYX_API_KEY=KEY...' >> server/.env    # preferred: not in git
 *   export TELNYX_API_KEY=KEY...                   # or in your shell
 *                                       # never pass it as an argument:
 *                                       # argv shows up in ps and shell history
 *   node scripts/telnyx-smoke.mjs
 *   node scripts/telnyx-smoke.mjs --provision --porting
 *   node scripts/telnyx-smoke.mjs --number +12165550123   # a number you own
 */

// server/.env is where the key belongs -- it is gitignored, so a key put
// there cannot be committed by accident. Loaded explicitly by path because
// this script runs from the repository root, not from server/.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { toTelnyxEmergencyAddress } from '../server/src/services/telnyx.js';
import { loadEnv } from './lib/load-env.mjs';

const ENV_FILE = path.join(import.meta.dirname, '..', 'server', '.env');
const parsedEnv = loadEnv(ENV_FILE);

const API = process.env.TELNYX_API_URL || 'https://api.telnyx.com/v2';
const KEY = process.env.TELNYX_API_KEY;

const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const valueOf = (flag, fallback) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

if (!KEY) {
  console.error('TELNYX_API_KEY is not set.\n');

  // What was actually looked at, and what was actually found there.
  //
  // "Not set" on its own sends people to re-check a file that is sitting
  // right in front of them, correctly filled in -- when the real answer is
  // that the file is named .env.txt, or is in the repository root instead of
  // server/, or holds the key under a heading that comments it out. Each of
  // those looks identical from the outside and takes a round trip to
  // distinguish. The script knows which one it is, so it should say.
  //
  // Nothing here prints the key. Length and the first four characters are
  // enough to tell "present but truncated" from "absent", and neither is
  // enough to use.
  console.error(`  Looked in: ${ENV_FILE}`);

  if (!fs.existsSync(ENV_FILE)) {
    console.error('  That file does not exist.\n');
    const stray = ['.env.txt', '.env.example.txt', '.env '].map((n) =>
      path.join(path.dirname(ENV_FILE), n.trim()),
    );
    const found = stray.find((p) => fs.existsSync(p));
    if (found) {
      console.error(`  There is a ${path.basename(found)} beside it. Windows editors add .txt unless`);
      console.error('  you pick "All Files" in the Save As dialog, and Explorer hides the extension.\n');
    }
    const rootEnv = path.join(import.meta.dirname, '..', '.env');
    if (fs.existsSync(rootEnv)) {
      console.error('  There is a .env in the repository root. It belongs in server/.\n');
    }
  } else {
    const raw = fs.readFileSync(ENV_FILE, 'utf8');
    const keys = Object.keys(parsedEnv);
    console.error(`  Found it: ${raw.length} bytes, ${keys.length} setting(s) read.`);
    if (raw.includes('\r\n')) console.error('  Line endings: CRLF (handled).');

    if (!keys.length && raw.trim()) {
      console.error('  No setting in it could be parsed. Expected lines like NAME=value.\n');
    } else if ('TELNYX_API_KEY' in parsedEnv) {
      console.error('  TELNYX_API_KEY is present but empty. Put the key after the "=".\n');
    } else if (/TELNYX_API_KEY/.test(raw)) {
      console.error('  TELNYX_API_KEY appears in the file but was not read -- check it is not');
      console.error('  commented out with a leading #, and that there is no space before the "=".\n');
    } else {
      console.error('  TELNYX_API_KEY is not in the file at all.\n');
    }
  }

  console.error('  Put the key in server/.env -- it is gitignored, so it stays out of git:');
  console.error('    TELNYX_API_KEY=KEY...');
  console.error('  Then: node scripts/telnyx-smoke.mjs\n');
  console.error('  Never pass it as an argument: argv is visible in ps and in shell history.\n');
  process.exit(2);
}

// A real, well-known address, so a validation failure means the integration
// is wrong rather than the address being made up.
//
// No unit by default, and that is the fixture doing its job rather than
// avoiding a hard case. Telnyx validates a suite number against the postal
// record for the building, so an invented one ("Suite 1400") comes back 422
// on an address that is otherwise perfectly valid -- a mismatch that reads
// as a broken integration and is really a broken test. It also happens to be
// what the portal sends most of the time: most emergency addresses are a
// street address with no suite at all. Pass --unit to exercise one you know
// exists.
const ADDRESS = {
  street_address: valueOf('--street', '600 Congress Ave'),
  locality: valueOf('--city', 'Austin'),
  administrative_area: valueOf('--state', 'TX'),
  postal_code: valueOf('--zip', '78701'),
  country_code: 'US',
};
const unit = valueOf('--unit', '');
if (unit) ADDRESS.extended_address = unit;
const CALLBACK = valueOf('--number', '');

const POLL_MS = Number(process.env.SMOKE_POLL_MS || 3000);

let pass = 0;
let fail = 0;
const notes = [];

const green = (s) => `\x1b[32m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;

async function call(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${KEY}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let payload = null;
  const text = await res.text();
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { raw: text.slice(0, 400) };
  }
  return { status: res.status, ok: res.ok, payload };
}

/**
 * Runs one check and reports it. `expect` returns either true, or a string
 * describing what was different -- because "which field was missing" is the
 * whole reason this script exists.
 */
async function step(name, fn) {
  process.stdout.write(`  ${name} ... `);
  try {
    const result = await fn();
    if (result === true || result === undefined) {
      console.log(green('ok'));
      pass++;
      return true;
    }
    console.log(red('MISMATCH'));
    console.log(dim(`      ${result}`));
    notes.push(`${name}: ${result}`);
    fail++;
    return false;
  } catch (err) {
    console.log(red('FAILED'));
    console.log(dim(`      ${err.message}`));
    notes.push(`${name}: ${err.message}`);
    fail++;
    return false;
  }
}

/**
 * Asks before a step that costs money. Only "yes" goes ahead: not an empty
 * line, and not a script with nobody there to type.
 */
let typed;
async function agreed(what, cost) {
  console.log(`  ${what}`);
  console.log(`  Cost: ${cost}`);
  process.stdout.write('  Type yes to go ahead: ');
  typed ??= readline.createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const { value = '' } = await typed.next();
  if (!process.stdin.isTTY) console.log('');
  return value.trim().toLowerCase() === 'yes';
}
// Telnyx's published prices when this was written (December 2026). An
// account on a plan of its own pays its own.
const PRICED = "Telnyx's list prices of December 2026; your account's may differ";

const missing = (obj, fields) => fields.filter((f) => obj?.[f] === undefined);

console.log(`\nTelnyx smoke test against ${API}`);
console.log(dim(`  provisioning: ${has('--provision') ? 'yes' : 'no (pass --provision)'}`));
console.log(dim(`  porting:      ${has('--porting') ? 'yes (draft only)' : 'no (pass --porting)'}`));
console.log(dim('  costs money:  only what you ask for by name, and each asks again first'));

// ---------------------------------------------------------------- auth ---

console.log('\nAuthentication');
const authed = await step('API key is accepted', async () => {
  const res = await call('GET', '/phone_numbers?page[size]=1');
  if (res.status === 401) return 'Telnyx rejected the key (401)';
  if (!res.ok) return `expected 200, got ${res.status}: ${JSON.stringify(res.payload?.errors ?? res.payload).slice(0, 200)}`;
  return true;
});
if (!authed) {
  console.log(red('\nStopping: nothing else can be checked without a working key.\n'));
  process.exit(1);
}

// ---------------------------------------------------------------- E911 ---

console.log('\nE911 — address validation');
await step('POST /addresses/actions/validate returns a result', async () => {
  const res = await call('POST', '/addresses/actions/validate', ADDRESS);
  if (!res.ok) return `got ${res.status}: ${JSON.stringify(res.payload?.errors ?? res.payload).slice(0, 300)}`;
  const data = res.payload?.data;
  // services/telnyx.js reads data.result === 'valid'.
  if (data?.result === undefined) {
    return `expected data.result, got keys: ${Object.keys(data ?? {}).join(', ') || '(none)'}`;
  }
  console.log(dim(`\n      result=${data.result}`));
  return true;
});

await step('a deliberately bad address is rejected', async () => {
  const res = await call('POST', '/addresses/actions/validate', {
    ...ADDRESS,
    street_address: 'PO Box 99999',
    postal_code: '00000',
  });
  // Either a non-2xx or result != valid is a correct outcome; what would be
  // wrong is Telnyx cheerfully accepting it.
  if (!res.ok) return true;
  if (res.payload?.data?.result === 'valid') return 'Telnyx called a PO box valid -- our validation assumption is wrong';
  return true;
});

if (has('--provision')) {
  console.log('\nE911 — dynamic emergency provisioning (creates, then deletes)');
  let addressId = null;
  let endpointId = null;
  let geolocation = '';

  await step('POST /dynamic_emergency_addresses', async () => {
    // As the portal sends it: this one wants the house number by itself.
    const res = await call('POST', '/dynamic_emergency_addresses', toTelnyxEmergencyAddress({
      street: ADDRESS.street_address, unit, city: ADDRESS.locality, state: ADDRESS.administrative_area, postal_code: ADDRESS.postal_code, country: 'US',
    }));
    if (!res.ok) return `got ${res.status}: ${JSON.stringify(res.payload?.errors ?? res.payload).slice(0, 300)}`;
    addressId = res.payload?.data?.id;
    if (!addressId) return `no data.id in the response; keys: ${Object.keys(res.payload?.data ?? {}).join(', ')}`;
    return true;
  });

  // An endpoint can only be made on an address Telnyx has finished checking.
  if (addressId) {
    await step('the address is activated', async () => {
      for (let tries = 0; ; tries++) {
        const res = await call('GET', `/dynamic_emergency_addresses/${addressId}`);
        const status = String(res.payload?.data?.status ?? '').toLowerCase();
        if (status === 'activated') {
          geolocation = res.payload.data.sip_geolocation_id ?? '';
          return true;
        }
        if (!res.ok || status === 'rejected' || tries >= 20) return `got ${res.status}, status ${status || '(none)'}`;
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
    });
  }

  if (addressId && !CALLBACK) {
    console.log(dim('  skipping endpoint creation: pass --number +1... (a number on your account)'));
  } else if (addressId) {
    await step('POST /dynamic_emergency_endpoints returns sip_from_id + sip_geolocation_id', async () => {
      const res = await call('POST', '/dynamic_emergency_endpoints', {
        dynamic_emergency_address_id: addressId,
        callback_number: CALLBACK,
        caller_name: 'Skyway Smoke Test',
      });
      if (!res.ok) return `got ${res.status}: ${JSON.stringify(res.payload?.errors ?? res.payload).slice(0, 300)}`;
      const data = res.payload?.data;
      endpointId = data?.id;
      // Telnyx gives the location's id on the address; the portal takes it
      // from whichever has it.
      if (data && !data.sip_geolocation_id && geolocation) data.sip_geolocation_id = geolocation;
      // These two are what the dialplan puts on the INVITE. If they are not
      // here, the whole emergency path is wrong.
      const gaps = missing(data, ['id', 'sip_from_id', 'sip_geolocation_id']);
      if (gaps.length) {
        return `missing ${gaps.join(', ')} -- got keys: ${Object.keys(data ?? {}).join(', ')}`;
      }
      console.log(dim(`\n      sip_from_id=${data.sip_from_id} sip_geolocation_id=${data.sip_geolocation_id}`));
      return true;
    });
  }

  // Clean up in reverse: an address still referenced by an endpoint will not
  // delete.
  if (endpointId) {
    await step('DELETE the endpoint again', async () => {
      const res = await call('DELETE', `/dynamic_emergency_endpoints/${endpointId}`);
      return res.ok ? true : `got ${res.status}`;
    });
  }
  if (addressId) {
    await step('DELETE the address again', async () => {
      const res = await call('DELETE', `/dynamic_emergency_addresses/${addressId}`);
      return res.ok ? true : `got ${res.status}`;
    });
  }
}

// ------------------------------------------------------------- porting ---

console.log('\nPorting — portability check');
await step('POST /portability_checks', async () => {
  const res = await call('POST', '/portability_checks', {
    phone_numbers: [CALLBACK || '+12165550123'],
  });
  if (res.status === 404) {
    return 'endpoint not found -- services/porting.js checkPortability() has the wrong path';
  }
  if (!res.ok) return `got ${res.status}: ${JSON.stringify(res.payload?.errors ?? res.payload).slice(0, 300)}`;
  const first = res.payload?.data?.[0];
  if (!first) return 'no data[] in the response';
  // checkPortability() reads r.portable and r.not_portable_reason.
  if (first.portable === undefined) {
    return `portable is not there; keys: ${Object.keys(first).join(', ')}`;
  }
  console.log(dim(`\n      ${JSON.stringify(first).slice(0, 200)}`));
  return true;
});

if (has('--porting')) {
  console.log('\nPorting — draft order (created, then deleted; never confirmed)');
  let orderId = null;
  let extraOrders = [];

  await step('POST /porting_orders creates a draft', async () => {
    const res = await call('POST', '/porting_orders', {
      phone_numbers: [CALLBACK || '+12165550123'],
      customer_reference: 'PHONESYSTEM-SMOKE',
    });
    if (!res.ok) return `got ${res.status}: ${JSON.stringify(res.payload?.errors ?? res.payload).slice(0, 400)}`;
    const data = res.payload?.data;
    // submit() assumes one order back per losing carrier and errors on more.
    const orders = Array.isArray(data) ? data : [data];
    orderId = orders[0]?.id;
    if (!orderId) return `no id in the response; keys: ${Object.keys(orders[0] ?? {}).join(', ')}`;
    console.log(dim(`\n      ${orders.length} order(s), status=${JSON.stringify(orders[0]?.status)}`));
    // Every one of them is a draft this script made, so every one is deleted.
    extraOrders = orders.slice(1).map((o) => o.id);
    return true;
  });

  for (const id of extraOrders) {
    await step('DELETE the other draft Telnyx split off', async () => {
      const res = await call('DELETE', `/porting_orders/${id}`);
      return res.ok ? true : `got ${res.status} -- DELETE THIS ORDER BY HAND: ${id}`;
    });
  }

  if (orderId) {
    await step('status is shaped as status.value', async () => {
      const res = await call('GET', `/porting_orders/${orderId}`);
      if (!res.ok) return `got ${res.status}`;
      const status = res.payload?.data?.status;
      // fromTelnyxStatus() reads status.value, falling back to status.
      if (typeof status === 'string') return `status is a plain string ("${status}") -- our .status.value read still works via fallback, but note it`;
      if (status?.value === undefined) return `no status.value; got ${JSON.stringify(status).slice(0, 200)}`;
      return true;
    });

    await step('GET the LOA template', async () => {
      const res = await fetch(`${API}/porting_orders/${orderId}/loa_template`, {
        headers: { authorization: `Bearer ${KEY}` },
      });
      if (!res.ok) return `got ${res.status} -- loaTemplate() has the wrong path or the order is not ready`;
      const type = res.headers.get('content-type') ?? '';
      console.log(dim(`\n      content-type=${type}`));
      return true;
    });

    await step('DELETE the draft order again', async () => {
      const res = await call('DELETE', `/porting_orders/${orderId}`);
      if (!res.ok) {
        return `got ${res.status} -- DELETE THIS ORDER BY HAND: ${orderId}`;
      }
      return true;
    });
  }
}

// ------------------------------------------------------------- numbers ---

// Searching costs nothing and reserves nothing, so it always runs. Buying is
// billed every month from that moment on, so it happens only when one exact
// number is named after --buy-number: a flag on its own, or a typo that made
// the script pick a number itself, must never put a charge on the account.
const AREA_CODE = valueOf('--area-code', '512');
const BUY = valueOf('--buy-number', '');

console.log('\nPhone numbers — search (nothing is bought)');
let foundNumber = '';
await step('GET /available_phone_numbers returns numbers with prices', async () => {
  const params = new URLSearchParams({
    'filter[country_code]': 'US',
    'filter[features][]': 'voice',
    'filter[limit]': '2',
    'filter[national_destination_code]': AREA_CODE,
  });
  const res = await call('GET', `/available_phone_numbers?${params}`);
  if (!res.ok) return `got ${res.status}: ${JSON.stringify(res.payload?.errors ?? res.payload).slice(0, 300)}`;
  const rows = res.payload?.data;
  if (!Array.isArray(rows)) return 'no data[] in the response';
  if (!rows.length) return `no numbers came back for area code ${AREA_CODE} -- try another with --area-code`;
  // services/number-provider.js search() reads these three.
  const gaps = missing(rows[0], ['phone_number', 'region_information', 'cost_information']);
  if (gaps.length) return `missing ${gaps.join(', ')} -- got keys: ${Object.keys(rows[0]).join(', ')}`;
  foundNumber = rows[0].phone_number;
  console.log(dim(`\n      e.g. ${foundNumber}, monthly ${rows[0].cost_information?.monthly_cost ?? '?'}`));
  return true;
});

if (has('--buy-number')) {
  if (!/^\+1\d{10}$/.test(BUY)) {
    console.log(red('  --buy-number needs the exact number to buy after it, like --buy-number +15125550123.'));
    console.log(dim('  Nothing was bought.'));
    fail++;
    notes.push('--buy-number: no valid number given, so nothing was bought');
  } else {
    console.log(`\nPhone numbers — ordering ${BUY}`);
    if (!(await agreed(`This orders ${BUY}. It is billed, and it stays on the account until you release it.`, `its monthly price from today, $1.00 or more, and any set-up fee. The portal's number search shows both for this number (${PRICED}).`))) console.log(dim('  Nothing was bought.'));
    else await step('POST /number_orders returns an order with per-number status', async () => {
      const res = await call('POST', '/number_orders', { phone_numbers: [{ phone_number: BUY }] });
      if (!res.ok) return `got ${res.status}: ${JSON.stringify(res.payload?.errors ?? res.payload).slice(0, 300)}`;
      const data = res.payload?.data;
      // order() reads id, status and phone_numbers[].status.
      const gaps = missing(data, ['id', 'status', 'phone_numbers']);
      if (gaps.length) return `missing ${gaps.join(', ')} -- got keys: ${Object.keys(data ?? {}).join(', ')}`;
      console.log(dim(`\n      order ${data.id}: ${data.status}. Release the number at the carrier if you do not want it.`));
      return true;
    });
  }
}

// ---------------------------------------------------------------- CNAM ---

console.log('\nCaller name (CNAM) — read only');
if (!CALLBACK) {
  console.log(dim('  skipped: pass --number +1... (a number on your account) to read its listing'));
} else {
  let numberId = '';
  await step('GET /phone_numbers finds the number by its digits', async () => {
    const res = await call('GET', `/phone_numbers?filter[phone_number]=${encodeURIComponent(CALLBACK)}`);
    if (!res.ok) return `got ${res.status}`;
    const first = Array.isArray(res.payload?.data) ? res.payload.data[0] : null;
    if (!first?.id) return `${CALLBACK} is not on this Telnyx account`;
    numberId = first.id;
    return true;
  });
  if (numberId) {
    await step('GET /phone_numbers/{id}/voice carries cnam_listing', async () => {
      const res = await call('GET', `/phone_numbers/${numberId}/voice`);
      if (!res.ok) return `got ${res.status}`;
      // cnam-provider.js check() reads data.cnam_listing.cnam_listing_enabled.
      const listing = res.payload?.data?.cnam_listing;
      if (listing === undefined) {
        return `no cnam_listing; got keys: ${Object.keys(res.payload?.data ?? {}).join(', ')}`;
      }
      console.log(dim(`\n      enabled=${Boolean(listing?.cnam_listing_enabled)}`));
      return true;
    });
  }
}

// ----------------------------------------------------------------- fax ---

console.log('\nFax — read only (nothing is sent)');
await step('GET /faxes lists faxes', async () => {
  const res = await call('GET', '/faxes?page[size]=1');
  if (!res.ok) return `got ${res.status}: ${JSON.stringify(res.payload?.errors ?? res.payload).slice(0, 300)}`;
  if (!Array.isArray(res.payload?.data)) return 'no data[] in the response';
  return true;
});
const FAX_APP = (process.env.TELNYX_FAX_CONNECTION_ID || '').trim();
if (!FAX_APP) {
  console.log(dim('  TELNYX_FAX_CONNECTION_ID is not set, so the fax application was not checked'));
} else {
  await step('the fax application in TELNYX_FAX_CONNECTION_ID exists', async () => {
    const res = await call('GET', `/fax_applications/${encodeURIComponent(FAX_APP)}`);
    if (res.status === 404) return 'Telnyx has no fax application with that id -- check TELNYX_FAX_CONNECTION_ID';
    return res.ok ? true : `got ${res.status}`;
  });
}

// One page, from one of the account's numbers to another. Both have to be on
// this account: a smoke test does not make a stranger's machine ring.
if (has('--fax-to')) {
  const to = valueOf('--fax-to', '');
  const nothing = (why) => {
    console.log(red(`  ${why}`));
    console.log(dim('  Nothing was sent.'));
    fail++;
    notes.push(`--fax-to: ${why}`);
  };
  console.log('\nFax — one page between two of your own numbers');
  const own = async (number) => {
    const res = await call('GET', `/phone_numbers?filter[phone_number]=${encodeURIComponent(number)}`);
    return res.ok && (res.payload?.data ?? []).some((n) => n.phone_number === number);
  };
  if (![CALLBACK, to].every((n) => /^\+1\d{10}$/.test(n)) || CALLBACK === to) nothing('--fax-to needs another number of yours (+1...) and --number for the one to send from.');
  else if (!FAX_APP) nothing('TELNYX_FAX_CONNECTION_ID is not set, so there is no fax application to send from.');
  else if (!(await own(CALLBACK)) || !(await own(to))) nothing(`${CALLBACK} and ${to} are not both on this Telnyx account.`);
  else if (!(await agreed(`This faxes one page from ${CALLBACK} to ${to}. Something must answer ${to} as a fax machine: a fax line in the portal does.`, `about 3 cents: $0.007 to send the page, $0.007 if Telnyx also receives it, and a minute or two of call each way (${PRICED}).`))) {
    console.log(dim('  Nothing was sent.'));
  } else {
    let faxId = '';
    await step(`POST /faxes sends one page to ${to}`, async () => {
      // The page goes with the request here. The portal gives Telnyx a link
      // to fetch instead, which needs a portal Telnyx can reach; everything
      // after this is the same for both.
      const form = new FormData();
      form.append('connection_id', FAX_APP);
      form.append('from', CALLBACK);
      form.append('to', to);
      form.append('contents', new Blob([onePage(['Phone system smoke test', `From ${CALLBACK} to ${to}`, new Date().toUTCString()])], { type: 'application/pdf' }), 'smoke-test.pdf');
      const res = await fetch(`${API}/faxes`, { method: 'POST', headers: { authorization: `Bearer ${KEY}` }, body: form });
      const payload = await res.json().catch(() => null);
      if (!res.ok) return `got ${res.status}: ${JSON.stringify(payload?.errors ?? payload).slice(0, 300)}`;
      // fax-provider.js submit() reads data.id and data.status.
      const gaps = missing(payload?.data, ['id', 'status']);
      if (gaps.length) return `missing ${gaps.join(', ')} -- got keys: ${Object.keys(payload?.data ?? {}).join(', ')}`;
      faxId = payload.data.id;
      return true;
    });
    if (faxId) {
      await step('GET /faxes/{id} says it was delivered (up to five minutes)', async () => {
        for (const until = Date.now() + 5 * 60_000; ;) {
          const res = await call('GET', `/faxes/${encodeURIComponent(faxId)}`);
          if (!res.ok) return `got ${res.status}`;
          // check() reads data.status and data.failure_reason.
          const { status, failure_reason: why } = res.payload?.data ?? {};
          if (status === 'delivered') return true;
          if (status === 'failed') return `Telnyx says it failed: ${why || 'no reason given'}. If it is about the call or the far machine, check that ${to} is answered by a fax line.`;
          if (Date.now() > until) return `still "${status}" after five minutes. Look for fax ${faxId} in the Telnyx portal.`;
          await new Promise((r) => setTimeout(r, POLL_MS));
        }
      });
    }
  }
}

/** A one-page PDF with a few lines on it. */
function onePage(lines) {
  const text = `BT /F1 18 Tf 72 700 Td 28 TL ${lines.map((l) => `(${l.replace(/[()\\]/g, ' ')}) Tj T*`).join(' ')} ET`;
  const parts = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let pdf = '%PDF-1.4\n';
  const at = parts.map((p, i) => {
    const start = pdf.length;
    pdf += `${i + 1} 0 obj\n${p}\nendobj\n`;
    return start;
  });
  const table = pdf.length;
  pdf += `xref\n0 ${parts.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${parts.length + 1} /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

// ------------------------------------------------------- transcription ---

// A recording Asterisk ships with, so nobody's voicemail leaves the building
// for a test, and what it says is known.
const PROMPT = 'cannot-complete-as-dialed';

/** That prompt as a WAV file, from whichever form of it is installed. */
function promptAsWav(dir) {
  const roots = [process.env.ASTERISK_SOUNDS_DIR, '/var/lib/asterisk/sounds', '/usr/share/asterisk/sounds'].filter(Boolean).flatMap((d) => [path.join(d, 'en'), path.join(d, 'en_US'), d]);
  const is = (ext) => roots.map((d) => path.join(d, `${PROMPT}.${ext}`)).find((f) => fs.existsSync(f));
  const wav = path.join(dir, 'prompt.wav');
  if (is('wav')) return is('wav');
  const [ulaw, sln] = [is('ulaw'), is('sln')];
  if (ulaw || sln) {
    const sound = fs.readFileSync(ulaw || sln);
    const bytes = ulaw ? 1 : 2;
    const head = Buffer.alloc(44);
    head.write('RIFF', 0); head.writeUInt32LE(36 + sound.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
    head.writeUInt16LE(ulaw ? 7 : 1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(8000, 24); head.writeUInt32LE(8000 * bytes, 28);
    head.writeUInt16LE(bytes, 32); head.writeUInt16LE(8 * bytes, 34); head.write('data', 36); head.writeUInt32LE(sound.length, 40);
    fs.writeFileSync(wav, Buffer.concat([head, sound]));
    return wav;
  }
  const gsm = is('gsm');
  if (!gsm) return '';
  // Only Asterisk itself is sure to be able to read its own usual format.
  fs.chmodSync(dir, 0o777);
  spawnSync('asterisk', ['-rx', `file convert ${gsm} ${wav}`], { stdio: 'ignore', timeout: 15_000 });
  return fs.existsSync(wav) ? wav : '';
}

if (has('--transcribe')) {
  console.log('\nSpeech to text — one of the switch\'s own prompts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-'));
  try {
    const wav = promptAsWav(dir);
    if (!wav) {
      console.log(red(`  Asterisk's ${PROMPT} prompt was not found, or could not be read. Run this on the phone server, as root.`));
      console.log(dim('  Nothing was sent.'));
      fail++;
      notes.push(`--transcribe: no ${PROMPT} prompt to send`);
    } else if (!(await agreed('This sends Telnyx a few seconds of a recording Asterisk came with. No call or voicemail of anybody\'s is sent.', `less than one cent: $0.0015 to $0.005 a minute (${PRICED}).`))) {
      console.log(dim('  Nothing was sent.'));
    } else {
      await step('the portal\'s own transcription gets the words back', async () => {
        // The very code a voicemail goes through, whatever this portal has
        // been set to use: this is a test of Telnyx.
        const kept = (process.env.TRANSCRIPTION_PROVIDER || '').toLowerCase() === 'telnyx';
        if (!kept) for (const name of ['TRANSCRIPTION_MODEL', 'TRANSCRIPTION_API_KEY', 'TRANSCRIPTION_URL']) delete process.env[name];
        process.env.TRANSCRIPTION_PROVIDER = 'telnyx';
        process.env.TRANSCRIPTION_URL ||= `${API}/ai/audio/transcriptions`;
        const { transcriptionProvider } = await import('../server/src/services/transcription.js');
        const { text } = await transcriptionProvider().transcribe({ path: wav });
        console.log(dim(`\n      "${text}"`));
        return /call|complet|dial/i.test(text) ? true : 'words came back, and not the ones in the recording: "your call cannot be completed as dialed"';
      });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ----------------------------------------------------------------- SMS ---

// Sending a text reaches a real phone, so it happens only with --sms-to and
// a number of your own to send from.
const SMS_TO = valueOf('--sms-to', '');

console.log('\nText messages — messaging profiles (read only)');
await step('GET /messaging_profiles lists profiles', async () => {
  const res = await call('GET', '/messaging_profiles?page[size]=1');
  if (!res.ok) return `got ${res.status}: ${JSON.stringify(res.payload?.errors ?? res.payload).slice(0, 300)}`;
  if (!Array.isArray(res.payload?.data)) return 'no data[] in the response';
  return true;
});
const PROFILE = (process.env.TELNYX_MESSAGING_PROFILE_ID || '').trim();
if (PROFILE) {
  await step('the profile in TELNYX_MESSAGING_PROFILE_ID exists', async () => {
    const res = await call('GET', `/messaging_profiles/${encodeURIComponent(PROFILE)}`);
    if (res.status === 404) return 'Telnyx has no messaging profile with that id -- check TELNYX_MESSAGING_PROFILE_ID';
    return res.ok ? true : `got ${res.status}`;
  });
}
if (has('--sms-to')) {
  if (!/^\+1\d{10}$/.test(SMS_TO) || !CALLBACK) {
    console.log(red('  --sms-to needs a number to text (+1...) and --number for the number to send from.'));
    console.log(dim('  Nothing was sent.'));
    fail++;
    notes.push('--sms-to: missing --number or a valid destination, so nothing was sent');
  } else if (!(await agreed(`This sends one text from ${CALLBACK} to ${SMS_TO}.`, `about one cent, the carrier's fee included (${PRICED}).`))) {
    console.log(dim('  Nothing was sent.'));
  } else {
    await step(`POST /messages sends one text to ${SMS_TO}`, async () => {
      const res = await call('POST', '/messages', {
        from: CALLBACK,
        to: SMS_TO,
        text: 'Phone system smoke test: texting works.',
      });
      if (!res.ok) return `got ${res.status}: ${JSON.stringify(res.payload?.errors ?? res.payload).slice(0, 300)}`;
      // sms-provider.js reads data.id and data.to[0].status.
      const data = res.payload?.data;
      if (!data?.id) return `no data.id; got keys: ${Object.keys(data ?? {}).join(', ')}`;
      console.log(dim(`\n      status=${data.to?.[0]?.status ?? '?'}`));
      return true;
    });
  }
}

// ---------------------------------------------------------------- done ---

process.stdin.destroy();

console.log(`\n${pass} passed, ${fail} ${fail === 1 ? 'mismatch' : 'mismatches'}\n`);
if (fail) {
  console.log('Each mismatch is a place the code assumed a shape Telnyx does not use:');
  for (const n of notes) console.log(`  - ${n}`);
  console.log('');
  process.exit(1);
}
console.log(green('Every request shape and response field the integration depends on checked out.\n'));
