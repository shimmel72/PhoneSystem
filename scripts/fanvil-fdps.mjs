#!/usr/bin/env node
/**
 * Talks to Fanvil's FDPS with the credentials this portal has stored, and
 * prints what came back.
 *
 *   sudo node scripts/fanvil-fdps.mjs              test the key, list groups
 *   sudo node scripts/fanvil-fdps.mjs --probe      which server answers
 *   sudo node scripts/fanvil-fdps.mjs --mac 0c383e112233   known? in which group?
 *   sudo node scripts/fanvil-fdps.mjs --base https://fdps-hk.fanvil.com
 *   sudo node scripts/fanvil-fdps.mjs --link       is the whole chain linked
 *   sudo node scripts/fanvil-fdps.mjs --link --tenant acme    just that account
 *
 * `npm run fanvil-fdps` is the same on a checkout you own, and cannot work on
 * a deployment: npm runs it as you, and server/.env is not readable by you
 * because it holds credentials.
 *
 * Read-only. It lists and it checks; registering a phone is a button in the
 * portal, because that writes to somebody's device and belongs in the audit
 * trail rather than in a shell. That is also why nothing here creates a
 * configuration group: the group has to carry the account's provisioning
 * credentials, which only the portal knows, and a group made here would point
 * at the right address with the wrong password -- which is worse than none,
 * because the phone is redirected perfectly and then answered 401.
 *
 * --probe exists because Fanvil runs fdps-eu.fanvil.com and fdps-hk.fanvil.com
 * and an account lives on one of them. A key issued for the other is refused
 * exactly as though it were wrong, so rather than guess: try both with the
 * real credentials and report which one answers.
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
requireDatabase({ serverDir, envFile, what: 'The Fanvil FDPS check' });

process.chdir(serverDir);
const { db } = await import(path.join(serverDir, 'src/db/index.js'));
const { decrypt } = await import(path.join(serverDir, 'src/lib/secrets.js'));
const {
  FanvilRedirect, FANVIL_PF_MODE_AFTER_REBOOT, FANVIL_PF_MODE_DISABLED, fanvilGroupName, fanvilServerParts,
  fanvilUpdateMode, normaliseVendorDevice,
} = await import(path.join(serverDir, 'src/services/redirect-provider.js'));

/** The name FDPS gives a group row, under whichever key it uses. */
const groupNameOf = (g) => String(g.cfgName ?? g.groupName ?? '');
/** The fields FDPS holds on a group row. */
const groupValue = (g) => g.configGroupValue ?? g.json ?? {};

/**
 * What in a group stops a phone in it from provisioning, in words. Empty when
 * nothing does. Both are fields the portal did not use to write, found on a
 * live account one after the other: without the first the phone never fetches,
 * without the second it fetches with no credentials and is refused.
 */
function stuckBy(value) {
  const out = [];
  if (String(value.pfMode ?? '') === FANVIL_PF_MODE_DISABLED) out.push('Update Mode 0 (Disable)');
  if (String(value.apSaveAuto ?? '') === '0') out.push('"Save Auto Provision Information" off (apSaveAuto=0)');
  return out;
}

/** FANVIL_PF_MODE as the driver reads it, or the reason it cannot. */
const updateMode = (() => {
  try {
    return { mode: fanvilUpdateMode(), error: '' };
  } catch (err) {
    return { mode: '', error: err.message };
  }
})();

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? true) : null;
};

/** The servers Fanvil documents for FDPS. An account exists on exactly one. */
const CANDIDATES = ['https://fdps-eu.fanvil.com', 'https://fdps-hk.fanvil.com'];

const rows = db
  .prepare(
    `SELECT r.*, s.name AS reseller_name FROM redirect_accounts r
       LEFT JOIN resellers s ON s.id = r.reseller_id
      WHERE r.vendor = 'fanvil' ORDER BY r.reseller_id IS NOT NULL, r.reseller_id`,
  )
  .all();

console.log('');
console.log('  Fanvil FDPS accounts stored in this portal');
if (!rows.length) {
  console.log('    None. Add the client credentials under Phone provisioning → Fanvil zero-touch (FDPS).');
  console.log('');
  process.exit(1);
}
for (const r of rows) {
  console.log(
    `    ${(r.reseller_name ?? 'the platform').padEnd(20)} client ${String(r.access_key_id).slice(0, 6)}…  ` +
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
  console.log('  That account has no client ID or no secret stored. Re-enter both under Phone provisioning.');
  console.log('');
  process.exit(1);
}

/** One attempt against one server, reporting rather than throwing. */
async function attempt(baseUrl) {
  const started = Date.now();
  try {
    const res = await new FanvilRedirect({ keyId, secret, baseUrl }).test();
    return { baseUrl, ok: true, ms: Date.now() - started, detail: res.detail };
  } catch (err) {
    return {
      baseUrl,
      ok: false,
      ms: Date.now() - started,
      // Fanvil's own words. "Could not reach" is a host problem and a refused
      // credential is an account problem, and they send you to different
      // places, so the message is carried rather than summarised.
      detail: err.message,
      vendor_code: err.details?.vendor_code ?? null,
    };
  }
}

const chosen = flag('base') || account.base_url || process.env.FANVIL_FDPS_BASE_URL || null;

if (flag('probe')) {
  console.log('');
  console.log('  Probing the FDPS servers Fanvil publishes, with your credentials');
  for (const base of [...new Set([chosen, ...CANDIDATES].filter(Boolean))]) {
    const r = await attempt(base);
    console.log(`    ${r.ok ? 'ok  ' : 'FAIL'}  ${base.padEnd(32)} ${r.ms}ms  ${r.detail}`);
  }
  console.log('');
  console.log('  Put whichever answered into the API base URL field under Phone provisioning,');
  console.log('  or FANVIL_FDPS_BASE_URL in server/.env.');
  console.log('');
  process.exit(0);
}

const driver = new FanvilRedirect({ keyId, secret, baseUrl: chosen ?? undefined });

console.log('');
console.log('  Talking to Fanvil');
console.log(`    base URL          ${driver.baseUrl}`);
console.log(`    client ID         ${String(keyId).slice(0, 6)}…`);

const mac = flag('mac');

/**
 * Linking an FDPS group to this portal, checked in the order it breaks.
 *
 * "Zero-touch does not work" has five separate causes and they look alike from
 * the phone: it boots, finds nothing, and shows a blank screen for all of
 * them. So this walks the chain and stops at the first thing that is actually
 * wrong, rather than reporting the last:
 *
 *   1  the client key      can this portal talk to Fanvil at all
 *   2  PUBLIC_BASE_URL     is there an address to send a phone to
 *   3  the update mode     will the phone be told to fetch from it at all
 *   4  reachable + https   can a phone at a customer site actually fetch it,
 *                          with a certificate it will accept
 *   5  the account's URL   does that address serve this account's config
 *   6  the group           does Fanvil hold one pointing at it, with the
 *                          download username this account actually uses
 *
 * Steps 3 and 6 are the ones particular to Fanvil, and both are the failure
 * worth looking for: a group with its update mode off, or with an apUsername
 * that is not this account's, sends every handset here correctly and has each
 * of them fetch nothing or be refused, which looks exactly like a redirect
 * that never happened.
 */
async function linkCheck() {
  const step = (n, name, ok, detail) =>
    console.log(`    ${ok ? 'ok  ' : 'FAIL'}  ${n}. ${name.padEnd(26)} ${detail ?? ''}`);
  console.log('');
  console.log('  Linking an FDPS group to this portal');

  // 1. The credentials.
  try {
    const res = await driver.test();
    step(1, 'Fanvil client key', true, res.detail);
  } catch (err) {
    step(1, 'Fanvil client key', false, err.message);
    console.log('');
    console.log('  Nothing below can be checked until this works. Run --probe if the account');
    console.log('  may be on the other FDPS server.');
    return;
  }

  // 2. Somewhere to send the phone.
  const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  if (!base) {
    step(2, 'PUBLIC_BASE_URL', false, 'not set');
    console.log('');
    console.log('  This is the address a phone is told to fetch from, so without it there is');
    console.log("  nothing to register. Set it in server/.env to the portal's public https URL,");
    console.log('  for example PUBLIC_BASE_URL=https://portal.example.com');
    return;
  }
  step(2, 'PUBLIC_BASE_URL', true, base);
  if (!base.startsWith('https://')) {
    console.log('');
    console.log('  It is not https. Phones refuse to provision over plain http unless');
    console.log('  PROVISIONING_ALLOW_HTTP=true, which sends the SIP password in clear.');
  }

  // 3. Whether the phone will be told to use the address. Written into every
  //    group the portal creates; the only way this fails is an override in
  //    server/.env that is not a number.
  if (updateMode.error) {
    step(3, 'the update mode', false, updateMode.error);
  } else if (updateMode.mode === FANVIL_PF_MODE_AFTER_REBOOT) {
    step(3, 'the update mode', true, `${updateMode.mode} (Update After Reboot) -- written into every group made`);
  } else {
    step(3, 'the update mode', true, `${updateMode.mode} from FANVIL_PF_MODE -- written into every group made`);
  }

  // 4. Whether a phone could actually fetch from it. Asked of the portal
  //    itself, which answers what scheme it believes the request arrived on --
  //    the thing a reverse proxy in front of it usually gets wrong.
  try {
    const res = await fetch(`${base}/prov/_check`, { redirect: 'follow' });
    const body = await res.json();
    step(4, 'a phone could fetch', body.would_serve, `scheme seen: ${body.scheme_seen}`);
    if (!body.would_serve) {
      console.log('');
      console.log(`  ${body.advice}`);
      return;
    }
  } catch (err) {
    step(4, 'a phone could fetch', false, err.message);
    console.log('');
    console.log('  The portal could not reach its own public URL. That is usually DNS, a');
    console.log('  firewall, or a certificate this machine does not trust -- and a phone at a');
    console.log('  customer site has to make the same request from further away. Fix it before');
    console.log('  registering anything: Fanvil will happily point a phone at an address that');
    console.log('  does not answer.');
    return;
  }

  // 5 and 6. The accounts, and the group each would be registered under.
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
    step(5, "the account's URL", false, wanted ? `no account matches "${wanted}"` : 'no accounts with a token');
    return;
  }

  const groups = await driver.listGroups().catch(() => []);
  const byName = new Map(groups.map((g) => [String(g.cfgName ?? g.groupName ?? ''), g]));

  console.log('');
  console.log('  Provisioning URLs, and whether Fanvil already points at them');
  for (const t of tenants) {
    const url = `${base}/prov/${t.provisioning_token}/`;
    const name = fanvilGroupName(url, { user: t.provisioning_user, mode: updateMode.mode });
    const want = fanvilServerParts(url);
    const group = byName.get(name);

    console.log(`    ${t.name}`);
    console.log(`      ${url}`);
    console.log(`      group ${name}  ${group ? `exists, id ${group.id}` : 'NOT in Fanvil'}`);

    // Every other group pointing at this account's address is an older one:
    // made by a release that wrote less into a group than this one does, and
    // superseded rather than edited, because FDPS cannot edit one. Phones
    // registered into it stay in it until they are registered again.
    for (const older of groups) {
      const olderName = groupNameOf(older);
      if (olderName === name || String(groupValue(older).pfIp ?? '') !== want.pfIp) continue;
      const stuck = stuckBy(groupValue(older));
      console.log(`      older group ${olderName} (id ${older.id}) also points here, from a release that wrote`);
      if (stuck.length) {
        console.log(`      less into a group. It has ${stuck.join(' and ')}, so a phone still bound to`);
        console.log('      it cannot provision: Register again from the portal moves it to the current');
        console.log('      group, then factory-reset the phone.');
      } else {
        console.log('      less into a group, but carries nothing that stops a phone -- edited in the');
        console.log('      console, presumably. Register again moves one to the current group when convenient.');
      }
    }

    if (!group) continue;
    const value = group.configGroupValue ?? group.json ?? {};

    // The address, taken apart the way Fanvil stores it. A group pointing
    // somewhere else is a fleet sent to another account.
    if (value.pfIp && value.pfIp !== want.pfIp) {
      console.log(`      WRONG ADDRESS -- group points at ${value.pfIp}, this account is ${want.pfIp}`);
    }
    // The download credential, which is the quiet one. One group serves every
    // phone on the account, so a group holding the wrong username means every
    // handset is redirected correctly and then answered 401.
    const theirs = String(value.apUsername ?? '');
    if (theirs && t.provisioning_user && theirs !== t.provisioning_user) {
      console.log(`      WRONG CREDENTIAL -- group has "${theirs}", this account uses "${t.provisioning_user}"`);
      console.log('      FDPS cannot edit a group. Delete it in the Fanvil console and register a');
      console.log('      phone again from the portal, which will recreate it correctly.');
    }
  }

  if (groups.length) {
    console.log('');
    console.log('  Configuration groups Fanvil holds for this account');
    for (const g of groups) {
      const v = g.configGroupValue ?? g.json ?? {};
      console.log(
        `    id ${String(g.id).padEnd(6)} ${String(g.cfgName ?? g.groupName ?? '(unnamed)').padEnd(24)} ` +
          `${v.pfProt === '5' ? 'https' : v.pfProt === '4' ? 'http' : `prot ${v.pfProt ?? '?'}`} ` +
          `${v.pfIp ?? '(no address)'}`,
      );
      // Everything FDPS holds on the group, not only the four fields the
      // line above summarises. The portal writes five -- pfProt, pfIp,
      // pfPort, apUsername, apPassword -- and anything else here is a value
      // FDPS filled in on its own, which the phone is handed just the same.
      // That is where an update mode or a file name the portal never set
      // shows up, and a phone with the address written and its update mode
      // off is a phone that stores the address and never fetches.
      const rest = Object.entries(v)
        .filter(([k]) => k !== 'id' && k !== 'apPassword')
        .map(([k, val]) => `${k}=${val === '' || val === null || val === undefined ? '(blank)' : val}`);
      if (rest.length) console.log(`           ${rest.join('  ')}`);
      // pfMode is the phone's Update Mode under Static Provisioning Server,
      // and 0 is Disable. FDPS puts it there when nothing sets it, which is
      // what the portal does, and the phone honours it: the address is
      // stored and never fetched from.
      if (String(v.pfMode ?? '') === FANVIL_PF_MODE_DISABLED) {
        console.log('           UPDATE MODE OFF -- pfMode=0 is Disable. Every phone in this group is handed');
        console.log('           the address and told never to fetch. In the Fanvil console: Group → Edit →');
        console.log('           Phone Flash → Update Mode → "Update After Reboot", then factory-reset the');
        console.log('           phone so it asks FDPS again (or set Update Mode on the phone itself).');
      }
      // The other switch, found once the first was on: the phone reached the
      // portal and asked with no credentials, having forgotten the ones FDPS
      // handed it before it rebooted into the fetch.
      if (String(v.apSaveAuto ?? '') === '0') {
        console.log('           CREDENTIALS NOT KEPT -- apSaveAuto=0 is "Save Auto Provision Information" off.');
        console.log('           Every phone in this group is given the download username and password and');
        console.log('           forgets them before it fetches, so it asks with none and is refused 401. In');
        console.log('           the Fanvil console turn the switch on and factory-reset the phone, or enter');
        console.log('           the account credential on the phone under Auto Provision and tick it there.');
      }
    }
    console.log('');
    console.log('  The portal sets pfProt, pfIp, pfPort, pfMode, apSaveAuto, apUsername and');
    console.log("  apPassword. Every other field above is FDPS's own default. FDPS cannot change a");
    console.log('  group through its API, so a group missing any of those is superseded, not');
    console.log('  edited: the next registration on its account makes a new one.');
  }

  // Every handset the portal has an opinion about. The chain above can be
  // perfect and a phone still be sitting unregistered for a reason that
  // belongs to the phone: no MAC, or a make with no redirection service.
  const phones = db
    .prepare(
      `SELECT d.label, d.mac_address, d.redirect_status, d.redirect_error, t.name AS tenant
         FROM devices d JOIN tenants t ON t.id = d.tenant_id
         LEFT JOIN phone_models m ON m.id = d.phone_model_id
        WHERE d.kind NOT IN ('mobile', 'test_phone') AND lower(m.vendor) LIKE 'fanvil%'
        ORDER BY d.redirect_status = 'registered', t.name`,
    )
    .all();
  if (phones.length) {
    console.log('');
    console.log('  Fanvil handsets in this portal');
    for (const p of phones.slice(0, 30)) {
      const state = p.redirect_status || 'never attempted';
      console.log(
        `    ${(p.mac_address || '(no MAC)').padEnd(14)} ${String(p.tenant).padEnd(20)} ${state}` +
          `${p.redirect_error ? ` -- ${p.redirect_error}` : ''}`,
      );
    }
  }
}

if (flag('link')) {
  await linkCheck();
  console.log('');
  process.exit(0);
}

try {
  const res = await driver.test();
  console.log(`    connection        ok -- ${res.detail}`);
} catch (err) {
  console.log(`    connection        FAILED -- ${err.message}`);
  const status = err.details?.http_status;
  const code = err.details?.vendor_code;
  if (status) console.log(`    HTTP status       ${status}`);
  if (code !== undefined && code !== null) console.log(`    Fanvil code       ${code}`);
  console.log('');
  console.log('  What that usually means:');
  console.log('    "Could not reach"        the server is wrong or unreachable. Try --probe.');
  console.log('    code 401                 the client ID or secret is wrong, or was revoked.');
  console.log('    code 403                 the credentials are valid but this account is not');
  console.log('                             allowed the call. FDPS scopes what an agent may do.');
  console.log('    a non-JSON response      something in front of Fanvil answered instead --');
  console.log('                             a captive portal or a proxy error page.');
  console.log('');
  console.log('  Note that /oapi/ping is NOT a test of the credentials: Fanvil documents it as');
  console.log('  needing no authentication, so it answers "pong" to anybody. This check gets a');
  console.log('  token instead, which is the part that can actually fail.');
  process.exit(1);
}

if (typeof mac === 'string') {
  const cleaned = mac.replace(/[^0-9a-fA-F]/g, '').toLowerCase();
  try {
    const res = await driver.checkMac(cleaned);
    console.log(`    ${cleaned}      ${res.known ? 'Fanvil knows this MAC' : 'Fanvil does NOT know this MAC'}`);
    if (!res.known) {
      console.log('');
      console.log('    A phone that has never been registered is not in the account yet, which is');
      console.log('    ordinary -- register it from the portal. If it should already be there,');
      console.log('    check it was not bought outside your Fanvil channel: FDPS will not accept');
      console.log('    a MAC that is not yours, and that is a conversation with your supplier.');
    } else {
      await whereBound(cleaned);
    }
  } catch (err) {
    console.log(`    ${cleaned}      could not be checked: ${err.message}`);
  }
}

/**
 * Which group Fanvil has this MAC in, against the one this portal would put
 * it in.
 *
 * "Fanvil knows this MAC" is only half the question. A phone bound to a
 * group that points somewhere else -- a group made by hand, or one left from
 * another platform -- is redirected perfectly and fetches from the wrong
 * place, and from the Fanvil console that looks like a phone that is linked
 * and working. So the group is named, and compared with the one the account
 * that owns this MAC here would be registered under.
 */
async function whereBound(cleaned) {
  const rows = await driver.listDevices().catch(() => []);
  const raw = rows.find((r) => normaliseVendorDevice(r).mac === cleaned);
  if (!raw) {
    console.log('    Fanvil holds the MAC but did not list it, so which group it is in could not');
    console.log('    be read. Check it in the Fanvil console under Devices.');
    return;
  }
  const row = normaliseVendorDevice(raw);
  const bound = row.points_at || '(no group)';
  console.log(`    bound to group    ${bound}${row.model ? `  (model ${row.model})` : ''}`);
  // Everything FDPS holds on the device, as it holds it. The portal writes a
  // MAC and a group id; anything else is FDPS's own, and a switch among them
  // that a phone needs is found the way the group's were -- by reading.
  const fields = Object.entries(raw)
    .map(([k, val]) => `${k}=${val === '' || val === null || val === undefined ? '(blank)' : val}`);
  if (fields.length) console.log(`    as FDPS holds it  ${fields.join('  ')}`);

  const owner = db
    .prepare(
      `SELECT t.name, t.provisioning_token, t.provisioning_user FROM devices d JOIN tenants t ON t.id = d.tenant_id
        WHERE d.mac_address = ? AND d.status IN ('active', 'emergency_only') ORDER BY d.id DESC LIMIT 1`,
    )
    .get(cleaned);
  const publicBase = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  if (!owner) {
    console.log('    No active phone on this portal has that MAC, so there is nothing to compare');
    console.log('    the group with. If the phone was deleted here, it is an orphan at Fanvil.');
    return;
  }
  if (!owner.provisioning_token || !publicBase) {
    console.log(`    Held by ${owner.name} here, which has no provisioning URL to compare against.`);
    return;
  }
  const url = `${publicBase}/prov/${owner.provisioning_token}/`;
  const expected = fanvilGroupName(url, { user: owner.provisioning_user, mode: updateMode.mode });
  if (row.points_at === expected) {
    console.log(`    which is the group for ${owner.name} on this portal. The redirect is right;`);
    console.log('    if the phone still fetches nothing, look at the phone itself -- see');
    console.log('    "Where phones would be sent" below, and --link for the group\'s own fields.');
    return;
  }
  // Not the current group. An older one for the same account is a different
  // thing from somebody else's: it points here, and what it lacks is known.
  const groups = await driver.listGroups().catch(() => []);
  const boundGroup = groups.find((g) => groupNameOf(g) === row.points_at);
  if (boundGroup && String(groupValue(boundGroup).pfIp ?? '') === fanvilServerParts(url).pfIp) {
    const stuck = stuckBy(groupValue(boundGroup));
    console.log(`    which is an older group for ${owner.name}, from a release that wrote less into a`);
    if (stuck.length) {
      console.log(`    group. It has ${stuck.join(' and ')}, so this phone cannot provision.`);
    } else {
      console.log('    group, but it carries nothing that stops a phone -- edited in the console, presumably.');
    }
    console.log(`    Register the phone again from the portal to move it to ${expected}, then`);
    console.log('    factory-reset it.');
  } else {
    console.log(`    WRONG GROUP -- ${owner.name} on this portal would be ${expected}. The phone`);
    console.log('    is being sent wherever that other group points. Register it again from the');
    console.log('    portal, which moves it; or check the group in the Fanvil console.');
  }
}

// What the portal would ask Fanvil to send phones to. Printed because a
// registration that succeeds against an unreachable URL is a phone that boots,
// asks Fanvil, is told to go somewhere that answers nothing, and gives up --
// with everything on this side reporting success.
const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
console.log('');
console.log('  Where phones would be sent');
if (!base) {
  console.log('    PUBLIC_BASE_URL is not set, so registration is refused before it starts.');
} else if (!base.startsWith('https://')) {
  console.log(`    ${base} -- not HTTPS. Fanvil will accept it and the config file, which`);
  console.log('    carries a SIP password, would travel in clear.');
} else {
  console.log(`    ${base}/prov/<account token>/`);
  // Fanvil does not store a URL, so showing the pieces is showing what is
  // really sent -- and the address keeping its path is the part people are
  // surprised by, because the field is called "Server IP".
  const parts = fanvilServerParts(`${base}/prov/example/`);
  console.log(`    which Fanvil stores as protocol ${parts.pfProt} (https), port ${parts.pfPort},`);
  console.log(`    address ${parts.pfIp.replace(/example$/, '<account token>')}`);
  console.log('');
  console.log(`  with Update Mode ${updateMode.mode || '(refused: ' + updateMode.error + ')'}`
    + `${updateMode.mode === FANVIL_PF_MODE_AFTER_REBOOT ? ' (Update After Reboot)' : ''}, and the download`);
  console.log('  username and password. On the phone: System → Auto Provision → Static');
  console.log('  Provisioning Server. What FDPS wrote should read as above, and Update Mode as');
  console.log('  "Update After Reboot". A group made before the portal wrote a mode carries 0,');
  console.log('  Disable, and --link says which those are.');
  console.log('  A phone asks FDPS on its first boot and after a factory reset, not on every');
  console.log('  boot: one powered on before it was registered has already asked, and needs a');
  console.log('  reset. DHCP option 66 and a PnP server on the same LAN both take precedence');
  console.log('  over what FDPS wrote.');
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
