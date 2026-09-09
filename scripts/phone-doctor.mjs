#!/usr/bin/env node
/**
 * Why a handset is not doing what the file says.
 *
 *   node scripts/phone-doctor.mjs                 # every provisioned phone
 *   node scripts/phone-doctor.mjs 805ec0112233    # one, by MAC
 *   node scripts/phone-doctor.mjs --file 805ec0112233   # and print the file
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
 * This walks all four and says which one it is. It reads; it changes nothing.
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
  needs: [['devices', 'provisioned_agent'], ['devices', 'refused_reason']],
});
const { STARTER_PHONE_MODELS, LAST_RELEASE } = await import('../server/src/data/phone-models.js');
const { renderForDevice } = await import('../server/src/services/provisioning.js');

const args = process.argv.slice(2);
const showFile = args.includes('--file');
const wanted = args.filter((a) => !a.startsWith('-')).map((a) => a.replace(/[^0-9a-f]/gi, '').toLowerCase());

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
  const starter = STARTER_PHONE_MODELS.find(
    (m) => m.vendor === model.vendor && m.model === model.model,
  );
  if (!starter) return { kind: 'custom', why: 'not one of the shipped starters' };
  if (model.template === starter.template) return { kind: 'current' };
  if (model.template === LAST_RELEASE[`${model.vendor} ${model.model}`]) {
    return { kind: 'previous', why: 'the release before this one -- restart the portal to upgrade' };
  }
  if (starter.supersedes?.includes(model.template)) {
    return { kind: 'older', why: 'an older shipped version -- restart the portal to upgrade' };
  }
  return {
    kind: 'edited',
    why: 'matches no version this project has shipped, so upgrades skip it on purpose',
  };
}

const devices = db
  .prepare(
    `SELECT d.*, t.name AS tenant_name, m.vendor, m.model, m.template, m.id AS model_id
       FROM devices d
       JOIN tenants t ON t.id = d.tenant_id
       LEFT JOIN phone_models m ON m.id = d.phone_model_id
      WHERE d.mac_address != '' AND d.status = 'active'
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

  // 1 -- the template
  const age = templateAge(d);
  if (age.kind === 'current') console.log(ok('template is the one this release ships'));
  else {
    console.log(bad(`template is ${age.kind}: ${age.why}`));
    if (age.kind === 'edited') {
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
    // The two this has actually been wrong about, named as parameters rather
    // than as "codecs" -- the point is which spelling reached the file.
    if (has(/^account\.\d+\.codec\.[a-z0-9_]+\.enable/)) {
      const on = params.filter((l) => /codec\..*\.enable = 1/.test(l)).length;
      console.log(ok(`codecs written the way Yealink indexes them (${on} enabled)`));
    } else if (has(/payload_type/)) {
      console.log(bad('codecs written as numbered slots with payload_type -- Yealink ignores these'));
      console.log(note('this is the old broken form; the template or the build is out of date'));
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
    console.log(note('reboot it, or press Re-read if it is registered'));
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

console.log(
  problems
    ? `\n${problems} thing(s) to fix above.`
    : '\nEverything this can check is in order. If a setting is still not on the '
      + 'phone, the phone is reading the file and discarding that parameter -- '
      + 'get its firmware from the fetch above and check the parameter against '
      + "Yealink's guide for that version.",
);
process.exit(problems ? 1 : 0);
