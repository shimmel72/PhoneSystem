#!/usr/bin/env node
/**
 * Why a handset is not doing what the file says.
 *
 *   node scripts/phone-doctor.mjs                 # every provisioned phone
 *   node scripts/phone-doctor.mjs 805ec0112233    # one, by MAC
 *   node scripts/phone-doctor.mjs --file 805ec0112233   # and print the file
 *   node scripts/phone-doctor.mjs --register 805ec0112233
 *                        # ask the vendor's cloud to register it now, and print
 *                        # the request and the answer with credentials struck out
 *
 * ---------------------------------------------------------------------------
 * The four places a setting gets lost, and why none of them is visible
 * ---------------------------------------------------------------------------
 *
 * A codec or a password that "is not being applied" has already survived a
 * chain of four steps, and every one of them fails silently:
 *
 *   1. the *template* on this deployment may not be the one this release
 *      ships. Starters are upgraded only when the stored row is byte-identical
 *      to a version this project has shipped -- an edited row is the operator's
 *      and is deliberately left alone. Nothing says so afterwards, so a
 *      deployment can sit on a template from a year ago indefinitely.
 *
 *   2. the *rendered file* may not contain the parameter at all, if the
 *      template has no placeholder for it.
 *
 *   3. the *phone* may never have fetched since the change. A handset re-reads
 *      when it is told to, not when the portal changes its mind.
 *
 *   4. the phone may have fetched and *ignored* the parameter, because Yealink
 *      discards a name it does not recognise without a word.
 *
 * This walks all four and says which one it is. It reads and changes nothing
 * -- with one exception, asked for by name: --register does what the Register
 * button does, once, for the phone named, and shows the exchange. It exists
 * for the case where the portal and the vendor disagree about a fact -- "the
 * serial number is empty", says the vendor, of a row that has one -- and the
 * only evidence that settles it is what actually went over the wire.
 */

import path from 'node:path';
import process from 'node:process';

/*
 * Where the database is, before anything opens one.
 *
 * This script's first version guessed a path under the checkout and handed it
 * straight to better-sqlite3, which *creates* the file it is asked for. On a
 * real deployment that produced "no such table: devices" from a database it
 * had just made -- a stack trace about the tool rather than an answer about
 * the phone, and on a writable checkout it would have been worse: every check
 * below passing confidently, about a file nothing else will ever read.
 *
 * The rest of scripts/ already solves this and I did not reuse it. chdir into
 * server/ so relative DB_PATHs resolve the way the service resolves them, load
 * the deployment's own .env for DB_PATH, and refuse to run if the database is
 * not there -- requireDatabase prints the fix, including whether .env was
 * unreadable because this was not run as the service account.
 */
process.chdir(path.join(import.meta.dirname, '..', 'server'));
const { ENV_FILE } = await import('../server/src/lib/env.js');
const { requireDatabase, requireMigrated } = await import('./lib/require-db.mjs');
requireDatabase({
  serverDir: path.join(import.meta.dirname, '..', 'server'),
  envFile: ENV_FILE,
  what: 'phone-doctor',
});

const { db } = await import('../server/src/db/index.js');
requireMigrated({
  db,
  what: 'phone-doctor',
  // The two this reads that arrived with recent releases. A copy of the code
  // newer than the last restart has neither, and the honest answer is "restart
  // and ask again" rather than a query that throws.
  // redirect_status is read as step 0 now. Without it every phone reads as
  // "not registered with a vendor service", which is a confident wrong answer
  // rather than a missing one.
  needs: [
    ['devices', 'provisioned_agent'],
    ['devices', 'refused_reason'],
    ['devices', 'redirect_status'],
  ],
});
const { templateStanding, describeDrift } = await import('../server/src/lib/template-standing.js');
const { renderForDevice } = await import('../server/src/services/provisioning.js');
const { looksLikeMissingSerial } = await import('../server/src/services/redirect-provider.js');

const args = process.argv.slice(2);
const showFile = args.includes('--file');
const register = args.includes('--register');
const wanted = args.filter((a) => !a.startsWith('-')).map((a) => a.replace(/[^0-9a-f]/gi, '').toLowerCase());

if (register && !wanted.length) {
  // The one thing here that talks to a vendor is not done for a whole estate
  // by accident. Name the phone.
  console.error('--register needs the MAC of the phone to register: phone-doctor.mjs --register 805ec0112233');
  process.exit(2);
}

const ok = (s) => `  ok    ${s}`;
const bad = (s) => `  ISSUE ${s}`;
const note = (s) => `        ${s}`;
let problems = 0;

/**
 * Which shipped version this stored template is, if any.
 *
 * "current" is what this release would write. A named older version is one the
 * next restart will replace on its own. "edited" is the important answer: it
 * matches nothing this project has ever shipped, so no upgrade will ever touch
 * it and every fix since it was edited is missing from it.
 */
function templateAge(model) {
  // The same judgement the page and the upgrade make -- there used to be
  // three, and this one told operators to press a Restore button the page
  // did not show them for a reseller's copy.
  // `model` is the device row with the model's columns joined on, so the
  // owner has to be named explicitly: the device has no reseller_id of its own
  // and the model's arrives as model_reseller_id.
  const s = templateStanding({
    vendor: model.vendor,
    model: model.model,
    template: model.template,
    reseller_id: model.model_reseller_id ?? null,
  });
  const who = s.copy ? ' (a reseller copy)' : '';
  if (s.standing === 'custom') return { kind: 'custom', why: 'not one of the shipped starters' };
  if (s.standing === 'current') return { kind: 'current' };
  if (s.standing === 'behind') {
    return {
      kind: s.previous ? 'previous' : 'older',
      why: `${s.previous ? 'the release before this one' : 'an older shipped version'}${who} -- restart the portal to upgrade`,
    };
  }
  return {
    kind: 'edited',
    why: `${describeDrift(s.drift)}${who}; upgrades skip an edited template on purpose`,
    drift: s.drift,
  };
}

/** How far back the audit log is asked about. */
const WINDOW_DAYS = 14;

/**
 * Every provisioning request that could plausibly be this handset.
 *
 * Deliberately wider than "requests we attributed to this device", because
 * every interesting case is one we could *not* attribute:
 *
 *   unknown_device   the MAC is not on the account the URL's token names --
 *                    a phone moved between accounts, or a MAC typed wrong.
 *   no_mac           we could not find twelve hex digits in the name it asked
 *                    for. Fanvil and Grandstream both fetch a model-wide file
 *                    before the per-MAC one, and that is the shape of it.
 *   unknown_token    the URL it was given does not name any account here. It
 *                    is knocking on the right host with the wrong address, and
 *                    it cannot be tied to a device at all -- so these are
 *                    counted for the platform rather than the phone.
 *
 * The MAC is matched inside `detail` as text. It is stored there as JSON, and
 * a LIKE over a fortnight of one table beats teaching this script the shape of
 * every payload -- especially since the payload is what varies.
 */
function knocks(device) {
  return db
    .prepare(
      `SELECT action, detail, ip, created_at
         FROM audit_log
        WHERE action LIKE 'provisioning.%'
          AND created_at >= datetime('now', ?)
          AND (entity_id = ? OR detail LIKE ?)
        ORDER BY created_at DESC
        LIMIT 200`,
    )
    .all(`-${WINDOW_DAYS} days`, String(device.id), `%${device.mac_address}%`);
}

/**
 * "The serial number is empty", says the vendor. Whether it is, here, and if
 * not, which of two very different things happened.
 *
 * The portal used to answer this with one sentence -- "no serial number
 * recorded here, add it under Devices" -- whatever the row held. An operator
 * with the number already typed in read that as the portal losing it, typed
 * it again, and read it again. The two cases have to be told apart, and the
 * activity log can tell them apart: it records every save of the device, so
 * the last save carrying this serial is either after the refusal (nothing has
 * been sent since -- wait for the sweep, or send now) or before it (the vendor
 * was sent something while the serial was here and still called it empty --
 * the request itself is the evidence, and --register shows it).
 */
function serialTimeline(d) {
  if (!String(d.serial_number ?? '').trim()) {
    console.log(note('no serial number is recorded here. Add it to the device under Devices; the sweep'));
    console.log(note('retries every quarter hour, or run this with --register to send it now.'));
    return;
  }
  console.log(note(`a serial number is recorded here: ${d.serial_number}`));
  const saved = db
    .prepare(
      `SELECT created_at, actor_email FROM audit_log
        WHERE action = 'device.updated' AND entity = 'device' AND entity_id = ? AND detail LIKE ?
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(String(d.id), `%"serial_number":${JSON.stringify(String(d.serial_number).trim())}%`);
  const who = saved?.actor_email ? ` by ${saved.actor_email}` : '';
  if (saved && d.redirect_at && saved.created_at > d.redirect_at) {
    console.log(note(`it was saved ${saved.created_at}${who}, AFTER this refusal (${d.redirect_at}), so the vendor`));
    console.log(note('has not been sent it yet. The sweep retries every quarter hour on its own; or run this'));
    console.log(note('with --register to send it now and watch the request and the answer.'));
  } else if (saved) {
    console.log(note(`it was saved ${saved.created_at}${who}, BEFORE this refusal (${d.redirect_at}), so the vendor`));
    console.log(note('was sent a registration while the serial was recorded here and still called it empty:'));
    console.log(note('the field went out under a name the vendor does not read, or not at all. Run this with'));
    console.log(note('--register: the exact request and answer are printed, and that is what to send to support.'));
  } else {
    console.log(note('the activity log does not show when it was saved (older than the log keeps, or not saved'));
    console.log(note('through the portal). Run this with --register to send it now and watch the exchange.'));
  }
}

/**
 * --register: the Register button, from here, with the exchange shown.
 *
 * Every request to the vendor and every answer is printed as it happens, with
 * credentials struck out -- see REDIRECT_TRACE in redirect-provider.js. The
 * row is then re-read so the report below describes the outcome of this
 * attempt and not the one before it.
 */
async function registerNow(d) {
  process.env.REDIRECT_TRACE = 'true';
  const { syncDeviceRedirect } = await import('../server/src/services/device-redirect.js');
  console.log(note('--register: asking the vendor now. What is sent and what comes back:'));
  let res;
  try {
    // `explicit`, because running this with --register *is* a person asking
    // for the phone to be registered -- so it also ends a removal, exactly as
    // the Register button does.
    res = await syncDeviceRedirect(d.id, { reason: 'doctor', explicit: true });
  } catch (err) {
    res = { attempted: true, ok: false, error: err.message };
  }
  if (!res.attempted) console.log(note(`not attempted: ${res.reason ?? 'no reason given'}`));
  else if (res.ok) console.log(note(`the vendor accepted it${res.warning ? ` -- ${res.warning}` : ''}`));
  else console.log(note(`the vendor refused it: ${res.error ?? res.reason ?? 'no reason given'}`));
  Object.assign(
    d,
    db.prepare('SELECT redirect_status, redirect_error, redirect_at FROM devices WHERE id = ?').get(d.id),
  );
}

/** The same request a hundred times is one line, with a count. */
function summarise(rows) {
  const by = new Map();
  for (const r of rows) {
    let file = '';
    try {
      file = JSON.parse(r.detail || '{}').file || '';
    } catch {
      // A payload this cannot read still counts as an attempt; the action and
      // the time are the load-bearing parts and they are columns.
    }
    const key = `${r.action}${file ? ` asking for "${file}"` : ''}`;
    const at = by.get(key) || { n: 0, ip: r.ip };
    at.n++;
    by.set(key, at);
  }
  return [...by.entries()].map(
    ([what, at]) =>
      `${at.n}x ${what.replace(/^provisioning\./, '')}${at.ip ? ` from ${at.ip}` : ''}`,
  );
}

const devices = db
  .prepare(
    `SELECT d.*, t.name AS tenant_name, m.vendor, m.model, m.template, m.id AS model_id,
            m.reseller_id AS model_reseller_id
       FROM devices d
       JOIN tenants t ON t.id = d.tenant_id
       LEFT JOIN phone_models m ON m.id = d.phone_model_id
      WHERE d.mac_address != '' AND d.status IN ('active', 'emergency_only')
      ORDER BY t.name, d.label`,
  )
  .all()
  .filter((d) => !wanted.length || wanted.includes(String(d.mac_address).toLowerCase()));

if (!devices.length) {
  console.log(wanted.length ? `No active device with that MAC.` : 'No provisionable devices.');
  process.exit(0);
}

for (const d of devices) {
  console.log(`\n${d.tenant_name} -- ${d.label}  ${d.mac_address}  ${d.vendor ?? '(no model)'} ${d.model ?? ''}`);

  if (!d.phone_model_id) {
    // Ordinary, not broken. A phone with no model is one somebody set up by
    // hand, and counting it as a fault would bury the real ones under a list
    // of handsets nobody intended to provision.
    console.log(note('no model, so nothing is provisioned for it -- set up by hand'));
    continue;
  }

  // 0 -- the vendor's redirection service
  //
  // First in the chain and it was not checked at all. For a phone that was
  // never touched by hand, this is the only thing that tells it where to ask:
  // a factory-reset handset knows its vendor's cloud and nothing else. If the
  // registration failed, every check below passes and describes a file the
  // phone has no way to find out about.
  if (register) await registerNow(d);
  if (d.redirect_status === 'registered') {
    console.log(ok(`registered with the vendor's redirection service ${d.redirect_at || ''}`.trim()));
    // Registered with a caveat -- "without its serial number" -- is still a
    // phone that may refuse, and this is the only place the caveat is kept.
    if (d.redirect_error) console.log(note(d.redirect_error));
  } else if (d.redirect_status === 'failed') {
    console.log(bad(`the vendor's redirection service refused it${d.redirect_at ? ` at ${d.redirect_at}` : ''}:`));
    console.log(note(d.redirect_error || 'no reason recorded'));
    if (looksLikeMissingSerial(d.redirect_error)) serialTimeline(d);
    else {
      console.log(note('until this succeeds a factory-reset phone has no way to learn its URL.'));
      console.log(note('Phone provisioning → the device → Register, and read what comes back;'));
      console.log(note('or run this with --register to do the same here and see the exchange.'));
    }
    problems++;
  } else if (d.redirect_status === 'removed') {
    // Somebody took it away on purpose, so it is not a fault and is not
    // counted as one. Said plainly, though: a factory-reset phone will not
    // find its way here, and nothing will register it again by itself.
    console.log(note(`its redirect was removed on purpose${d.redirect_at ? ` at ${d.redirect_at}` : ''}, and it stays`));
    console.log(note('removed until somebody registers it again: Phone provisioning → the device →'));
    console.log(note('Register, or run this with --register.'));
    if (d.redirect_error) console.log(note(d.redirect_error));
  } else if (d.redirect_status === 'blocked') {
    // Not this phone's fault and not fixable on it: the account or the
    // deployment cannot register anything, and the row says which setting.
    console.log(bad(`nothing on this account can be registered${d.redirect_at ? ` (as of ${d.redirect_at})` : ''}:`));
    console.log(note(d.redirect_error || 'no reason recorded'));
    problems++;
  } else {
    // Not a fault by itself: a phone provisioned by hand at a desk never needs
    // this. It is only a fault if nothing else has reached the phone either,
    // which step 3 below is what decides.
    console.log(note('not registered with a vendor redirection service -- set up by hand, or'));
    console.log(note('never registered. Only matters if it has never fetched; see below.'));
  }

  // 1 -- the template
  const age = templateAge(d);
  if (age.kind === 'current') console.log(ok('template is the one this release ships'));
  else {
    console.log(bad(`template is ${age.kind}: ${age.why}`));
    if (age.kind === 'edited') {
      // What restoring would discard, so the choice is made knowing it. The
      // first few lines each way: a template edited to add two keys reads
      // very differently from one that is a different file.
      const show = (label, lines) => {
        for (const l of lines.slice(0, 4)) console.log(note(`  ${label} ${l.trim().slice(0, 96)}`));
        if (lines.length > 4) console.log(note(`  ${label} … and ${lines.length - 4} more`));
      };
      if (age.drift?.added.length) show('+', age.drift.added);
      if (age.drift?.removed.length) show('-', age.drift.removed);
      console.log(note('Phone provisioning → this model → Restore shipped template, then'));
      console.log(note('re-read or reboot the phones. What it replaces is kept in the activity log.'));
    }
    problems++;
  }

  // 2 -- the rendered file
  let built;
  try {
    built = renderForDevice(d.id);
  } catch (err) {
    console.log(bad(`the file will not render: ${err.message}`));
    problems++;
    continue;
  }
  if (built.problems?.length) {
    console.log(bad(`the file renders with problems: ${built.problems.join('; ')}`));
    problems++;
  }
  const body = built.body ?? '';
  const params = body.split('\n').filter((l) => l.trim() && !l.trimStart().startsWith('##'));

  const has = (re) => params.some((l) => re.test(l));
  if (d.vendor === 'Yealink') {
    // Which spelling reached the file, named as parameters rather than as
    // "codecs". Two forms exist: numbered slots (account.1.codec.6.enable,
    // slot 6 being G722 on the phone's own table) for firmware before V81,
    // and by name (account.1.codec.g722.enable) from V81 on. Every earlier
    // release of this project got one of them wrong in silence -- slots
    // without their rtpmap; names alone, reverted as a form that "does not
    // exist"; then slots filled in our order, which a T58W read as its own
    // fixed table and put the right codecs in the wrong order.
    const named = params.filter((l) => /^account\.\d+\.codec\.[a-z][a-z0-9_]*\.enable = 1/.test(l));
    const numbered = has(/^account\.\d+\.codec\.\d+\.payload_type/);
    const numberedRtpmap = has(/^account\.\d+\.codec\.\d+\.rtpmap/);
    // The order the file asks for, read back from the by-name priorities, so
    // what is printed is what the phone was told and not what was chosen.
    const order = named
      .map((l) => l.match(/codec\.([a-z][a-z0-9_]*)\.enable/)[1])
      .map((k) => ({ k, p: Number((params.find((l) => l.startsWith(`account.1.codec.${k}.priority = `)) ?? '= 0').split('= ')[1]) }))
      .sort((a, b) => a.p - b.p)
      .map((x) => x.k);
    if (named.length && numbered && numberedRtpmap) {
      console.log(ok(`codecs written by name for V81+ firmware and as the phone's own slots for older: ${order.join(' > ')}`));
    } else if (named.length) {
      console.log(ok(`codecs written by name, which V81 and later firmware reads: ${order.join(' > ')}`));
      console.log(note('a handset on firmware before V81 reads numbered slots instead; this release writes both'));
    } else if (numbered && numberedRtpmap) {
      console.log(bad('codecs written only as numbered slots, filled in the portal\'s order'));
      console.log(note('V81 and later firmware reads codecs by name and takes the slot number as the codec --'));
      console.log(note('slot 1 is PCMU whatever is written beside it -- so the right codecs come out in the'));
      console.log(note('wrong order. Upgrade the portal and Re-read: the block is generated at render time.'));
      problems++;
    } else if (numbered) {
      console.log(bad('codecs written as numbered slots without rtpmap -- a slot keeps its old payload number'));
      console.log(note('opus in a slot that held PCMU goes out as payload 0; upgrade the portal, the block is generated'));
      problems++;
    } else {
      console.log(bad('no codec parameters in the file at all'));
      if (!/\{\{\s*codecs_yealink\s*\}\}/.test(d.template)) {
        console.log(note('the template has no {{codecs_yealink}} placeholder -- it predates it'));
      }
      problems++;
    }

    if (has(/^static\.security\.user_password|^security\.user_password/)) {
      if (has(/user_name\.admin/)) {
        console.log(bad('the file sets the admin *name* as well as the password'));
        console.log(note('Yealink renames the account mid-provision and then sets neither'));
        problems++;
      } else console.log(ok('admin password set, and the account is not renamed alongside it'));
    } else {
      console.log(bad('no admin password parameter in the file'));
      if (!/\{\{\s*admin_password\s*\}\}/.test(d.template)) {
        console.log(note('the template has no {{admin_password}} placeholder -- it predates it'));
      }
      problems++;
    }
  }

  // 3 -- did the phone fetch it
  if (!d.provisioned_at) {
    console.log(bad('this phone has never fetched its file'));
    // And then the question that decides everything else: is it knocking?
    // "Never fetched" used to be the end of the answer, and it is the same
    // sentence for two opposite faults -- a phone that cannot reach us at all,
    // and a phone reaching us every boot and being turned away at the door.
    // Only the second leaves a trace, and the trace is in the audit log rather
    // than on the row, which is why this looked like silence.
    const tried = knocks(d);
    if (!tried.length) {
      console.log(note('and it has not knocked: no provisioning request naming this MAC has'));
      console.log(note(`reached the portal in the last ${WINDOW_DAYS} days. So the phone either`));
      console.log(note('never asked, or asked somewhere else -- check the redirect above, then'));
      console.log(note('that the URL it was given resolves and its TLS is trusted from the'));
      console.log(note('phone\'s network. A handset that cannot validate the certificate fails'));
      console.log(note('silently and leaves nothing here.'));
    } else {
      console.log(note(`but it IS knocking -- ${tried.length} request(s), last ${tried[0].created_at}:`));
      for (const t of summarise(tried)) console.log(note(`  ${t}`));
    }
    problems++;
  } else {
    console.log(ok(`last fetched ${d.provisioned_at} by ${d.provisioned_agent || 'an unnamed client'}`));
    console.log(note('a fetch older than your last change means the phone has not re-read yet'));
  }
  if (d.refused_at) {
    console.log(bad(`it was turned away at ${d.refused_at}: ${d.refused_reason}`));
    problems++;
  }

  if (showFile) {
    console.log('\n--- the file as served -------------------------------------------------');
    console.log(body);
    console.log('------------------------------------------------------------------------');
  }
}

/*
 * Knocks that could not be pinned on any handset.
 *
 * Reported apart from the phones rather than left out, because for the case
 * that is hardest to see they are the *only* evidence there is. A phone asking
 * for a name with no MAC in it cannot be attributed to a device -- finding the
 * device is what the MAC is for -- so every check above is silent about it and
 * every phone on the account reads as "never knocked".
 *
 * That is not a rare shape. Fanvil and Grandstream both fetch a model-wide or
 * vendor-wide file before the per-MAC one, and if the phone gives up when that
 * 404s, the per-MAC request never happens and the only trace of the whole
 * affair is a handful of no_mac rows.
 */
const stray = db
  .prepare(
    `SELECT action, detail, ip, tenant_id, count(*) AS n, max(created_at) AS last
       FROM audit_log
      WHERE action IN ('provisioning.no_mac','provisioning.unknown_token','provisioning.refused_plaintext')
        AND created_at >= datetime('now', ?)
      GROUP BY action, detail
      ORDER BY n DESC
      LIMIT 20`,
  )
  .all(`-${WINDOW_DAYS} days`);

if (stray.length) {
  console.log(`\nRequests that reached the portal but named no handset (last ${WINDOW_DAYS} days):\n`);
  for (const s of stray) {
    let file = '';
    try {
      file = JSON.parse(s.detail || '{}').file || '';
    } catch {
      // The action and the count are columns; a payload this cannot read
      // does not make the attempt less real.
    }
    const what = s.action.replace(/^provisioning\./, '');
    console.log(`  ${String(s.n).padStart(4)}x ${what}${file ? `  "${file}"` : ''}  last ${s.last}${s.ip ? `  from ${s.ip}` : ''}`);
  }
  console.log('');
  if (stray.some((s) => s.action === 'provisioning.no_mac')) {
    console.log('  no_mac         a phone asked for a file with no MAC address in the name, so');
    console.log('                 there was nothing to look a handset up by and it got a 404.');
    console.log('                 If a phone here has never fetched, this is very likely it:');
    console.log('                 the name above is what it wants, and it is asking for that');
    console.log('                 before it asks for its own. Send it to support with the');
    console.log('                 filename -- serving it needs a decision about what goes in it,');
    console.log('                 not a guess.');
  }
  if (stray.some((s) => s.action === 'provisioning.unknown_token')) {
    console.log('  unknown_token  the right host, an address belonging to no account here.');
    console.log('                 A phone holding a URL from before the account was re-tokened,');
    console.log('                 or from a different deployment.');
  }
  if (stray.some((s) => s.action === 'provisioning.refused_plaintext')) {
    console.log('  refused_plaintext  it asked over http. The config carries the SIP password,');
    console.log('                 so that is refused rather than downgraded. The phone needs an');
    console.log('                 https URL and a certificate its firmware trusts.');
  }
  console.log('');
}

console.log(
  problems
    ? `\n${problems} thing(s) to fix above.`
    : '\nEverything this can check is in order. If a setting is still not on the '
      + 'phone, the phone is reading the file and discarding that parameter -- '
      + 'get its firmware from the fetch above and check the parameter against '
      + "Yealink's guide for that version.",
);
process.exit(problems ? 1 : 0);
