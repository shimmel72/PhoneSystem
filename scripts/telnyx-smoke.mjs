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
  business_name: 'PhoneSystem Smoke Test',
  street_address: valueOf('--street', '600 Congress Ave'),
  locality: valueOf('--city', 'Austin'),
  administrative_area: valueOf('--state', 'TX'),
  postal_code: valueOf('--zip', '78701'),
  country_code: 'US',
};
const unit = valueOf('--unit', '');
if (unit) ADDRESS.extended_address = unit;
const CALLBACK = valueOf('--number', '');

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

const missing = (obj, fields) => fields.filter((f) => obj?.[f] === undefined);

console.log(`\nTelnyx smoke test against ${API}`);
console.log(dim(`  provisioning: ${has('--provision') ? 'yes' : 'no (pass --provision)'}`));
console.log(dim(`  porting:      ${has('--porting') ? 'yes (draft only)' : 'no (pass --porting)'}`));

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

  await step('POST /dynamic_emergency_addresses', async () => {
    const res = await call('POST', '/dynamic_emergency_addresses', ADDRESS);
    if (!res.ok) return `got ${res.status}: ${JSON.stringify(res.payload?.errors ?? res.payload).slice(0, 300)}`;
    addressId = res.payload?.data?.id;
    if (!addressId) return `no data.id in the response; keys: ${Object.keys(res.payload?.data ?? {}).join(', ')}`;
    return true;
  });

  if (addressId && !CALLBACK) {
    console.log(dim('  skipping endpoint creation: pass --number +1... (a number on your account)'));
  } else if (addressId) {
    await step('POST /dynamic_emergency_endpoints returns sip_from_id + sip_geolocation_id', async () => {
      const res = await call('POST', '/dynamic_emergency_endpoints', {
        dynamic_emergency_address_id: addressId,
        callback_number: CALLBACK,
        caller_name: 'PhoneSystem Smoke Test',
      });
      if (!res.ok) return `got ${res.status}: ${JSON.stringify(res.payload?.errors ?? res.payload).slice(0, 300)}`;
      const data = res.payload?.data;
      endpointId = data?.id;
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
    phone_numbers: [(CALLBACK || '+12165550123').replace(/^\+/, '')],
  });
  if (res.status === 404) {
    return 'endpoint not found -- services/porting.js checkPortability() has the wrong path';
  }
  if (!res.ok) return `got ${res.status}: ${JSON.stringify(res.payload?.errors ?? res.payload).slice(0, 300)}`;
  const first = res.payload?.data?.[0];
  if (!first) return 'no data[] in the response';
  // The code reads r.portable or r.portability_status.
  if (first.portable === undefined && first.portability_status === undefined) {
    return `neither portable nor portability_status present; keys: ${Object.keys(first).join(', ')}`;
  }
  console.log(dim(`\n      ${JSON.stringify(first).slice(0, 200)}`));
  return true;
});

if (has('--porting')) {
  console.log('\nPorting — draft order (created, then deleted; never confirmed)');
  let orderId = null;

  await step('POST /porting_orders creates a draft', async () => {
    const res = await call('POST', '/porting_orders', {
      phone_numbers: [{ phone_number: (CALLBACK || '+12165550123').replace(/^\+/, '') }],
      customer_reference: 'PHONESYSTEM-SMOKE',
    });
    if (!res.ok) return `got ${res.status}: ${JSON.stringify(res.payload?.errors ?? res.payload).slice(0, 400)}`;
    const data = res.payload?.data;
    // submit() assumes one order back per losing carrier and errors on more.
    const orders = Array.isArray(data) ? data : [data];
    orderId = orders[0]?.id;
    if (!orderId) return `no id in the response; keys: ${Object.keys(orders[0] ?? {}).join(', ')}`;
    console.log(dim(`\n      ${orders.length} order(s), status=${JSON.stringify(orders[0]?.status)}`));
    return true;
  });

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

// ---------------------------------------------------------------- done ---

console.log(`\n${pass} passed, ${fail} ${fail === 1 ? 'mismatch' : 'mismatches'}\n`);
if (fail) {
  console.log('Each mismatch is a place the code assumed a shape Telnyx does not use:');
  for (const n of notes) console.log(`  - ${n}`);
  console.log('');
  process.exit(1);
}
console.log(green('Every request shape and response field the integration depends on checked out.\n'));
