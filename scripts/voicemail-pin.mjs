#!/usr/bin/env node
/**
 * Follows one voicemail PIN all the way from the portal to the switch, and
 * prints what each stage actually holds.
 *
 *   sudo node scripts/voicemail-pin.mjs                every mailbox
 *   sudo node scripts/voicemail-pin.mjs --mailbox 1001
 *   sudo node scripts/voicemail-pin.mjs --fix          write and reload
 *
 * `npm run voicemail-pin` is the same on a checkout you own, and cannot work
 * on a deployment: npm runs it as you, and server/.env is not readable by you
 * because it holds credentials.
 *
 * It exists because a PIN that does not work has four places to be wrong and
 * all of them look identical from a handset -- the caller is told the
 * password is incorrect, and no log line on either side says which stage
 * disagreed:
 *
 *   the database, which is what the portal shows;
 *   voicemail.conf, which is only a fallback and is the stage people check;
 *   secret.conf in the spool, which is what app_voicemail actually reads,
 *     and which the portal must be permitted to write;
 *   and app_voicemail's own memory, which is read from secret.conf once at
 *     load and never again -- so a correct file the module has not re-read is
 *     a PIN that is refused.
 *
 * Read-only unless you pass --fix.
 */
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { requireDatabase } from './lib/require-db.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(here, '..', 'server');

const envFile = path.join(serverDir, '.env');
if (fs.existsSync(envFile)) {
  const dotenv = await import('dotenv');
  dotenv.config({ path: envFile });
}
requireDatabase({ serverDir, envFile, what: 'The voicemail PIN check' });

process.chdir(serverDir);
const { db } = await import(path.join(serverDir, 'src/db/index.js'));
const { decrypt } = await import(path.join(serverDir, 'src/lib/secrets.js'));
const vm = await import(path.join(serverDir, 'src/services/voicemail.js'));
const { renderVoicemailConf } = await import(path.join(serverDir, 'src/services/asterisk.js'));

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? true) : null;
};
const only = typeof flag('mailbox') === 'string' ? flag('mailbox') : null;
const fixing = Boolean(flag('fix'));

/** Asterisk's own CLI, when this is running as somebody who may use it. */
const cli = (command) => {
  try {
    return execFileSync('asterisk', ['-rx', command], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
  } catch (err) {
    return (err.stdout || '').trim();
  }
};

const boxes = db
  .prepare(
    `SELECT b.*, t.name AS tenant_name FROM voicemail_boxes b
       JOIN tenants t ON t.id = b.tenant_id
      WHERE b.status = 'active' AND t.status != 'cancelled'
      ${only ? 'AND b.mailbox = ?' : ''}
      ORDER BY b.tenant_id, b.mailbox`,
  )
  .all(...(only ? [only] : []));

console.log('');
if (!boxes.length) {
  console.log(only ? `  No active mailbox ${only}.` : '  No active mailboxes.');
  console.log('');
  process.exit(1);
}

const conf = renderVoicemailConf();
const confPin = (box) => {
  const section = conf.slice(conf.indexOf(`[tenant-${box.tenant_id}]`));
  const line = section.split('\n').find((l) => l.startsWith(`${box.mailbox} =>`));
  return line ? line.split('=>')[1].split(',')[0].trim() : null;
};

// What the switch is holding right now cannot be read back: app_voicemail
// exposes every mailbox setting over AMI and the CLI except the password,
// which is correct of it. So the closest available fact is whether the module
// has re-read the file since it was written -- that is what the reload column
// is for.
const uptime = cli('core show uptime');
const reloaded = /Last reload:?\s*(.+)/i.exec(uptime)?.[1] ?? null;

/** Names for the numbers stat gives back. Groups are not in /etc/passwd. */
const nameFrom = (file, field) => (id) => {
  try {
    const line = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .find((l) => l.split(':')[field] === String(id));
    return line ? line.split(':')[0] : String(id);
  } catch {
    return String(id);
  }
};
const userName = nameFrom('/etc/passwd', 2);
const groupName = nameFrom('/etc/group', 2);

/** Who Asterisk runs as, which is who has to be able to read these files. */
const asteriskUid = (() => {
  try {
    const line = fs.readFileSync('/etc/passwd', 'utf8').split('\n').find((l) => l.startsWith('asterisk:'));
    return line ? Number(line.split(':')[2]) : null;
  } catch {
    return null;
  }
})();

console.log('  mailbox        portal    voicemail.conf  secret.conf  asterisk reads  spool file');
console.log('  ' + '-'.repeat(88));

let unwritten = 0;
let disagree = 0;
let unreadable = 0;
let locked = 0;

for (const box of boxes) {
  const ours = String(decrypt(box.pin) ?? '').replace(/\D/g, '') || '(none)';
  const theirs = vm.spoolPin(box);
  const file = path.join(vm.storageRoot(), `tenant-${box.tenant_id}`, box.mailbox, 'secret.conf');

  let state = 'not written';
  if (theirs) state = theirs.pin === ours ? 'agrees' : `HAS ${theirs.pin}`;
  if (!theirs && fs.existsSync(file)) state = 'unparseable';

  let detail = '--';
  let reachable = '--';
  try {
    const st = fs.statSync(file);
    detail = `${(st.mode & 0o777).toString(8)} ${userName(st.uid)}:${groupName(st.gid)}`;
    // The question that actually decides it, answered here rather than left
    // as arithmetic on a mode and two names. A file the switch cannot open is
    // a mailbox nobody can enter, and it looks identical from every screen to
    // a PIN that saved perfectly.
    reachable = asteriskUid === null ? '?' : vm.readableBy(asteriskUid, st) ? 'yes' : 'NO';
    if (reachable === 'NO') locked++;
  } catch {
    detail = 'absent';
    unwritten++;
  }

  if (theirs && theirs.pin !== ours) disagree++;
  if (!theirs && fs.existsSync(file)) unreadable++;

  console.log(
    `  ${String(box.mailbox).padEnd(14)} ${ours.padEnd(9)} ${String(confPin(box) ?? '--').padEnd(15)} ` +
      `${state.padEnd(12)} ${reachable.padEnd(15)} ${detail}`,
  );
}

console.log('');
console.log('  What each column is');
console.log('    portal          the database, and what every screen shows');
console.log('    voicemail.conf  a fallback only, used until secret.conf exists');
console.log('    secret.conf     what app_voicemail reads. This is the one that decides');
console.log('    asterisk reads  whether the user Asterisk runs as can open that file');
console.log('    spool file      its mode, owner and group');
console.log('');

if (unwritten) {
  console.log(`  ${unwritten} mailbox(es) have no secret.conf.`);
  console.log('    Until one exists the PIN in voicemail.conf applies, so this is not');
  console.log('    itself a fault -- but the first time anybody changes a PIN from a');
  console.log('    handset, that file appears and the conf stops being consulted.');
  console.log('');
}
if (disagree) {
  console.log(`  ${disagree} mailbox(es) hold a different PIN in the spool than the portal shows.`);
  console.log('    That is a phone refusing the number somebody reads off the screen.');
  console.log('    `--fix` writes the portal\'s, and the sync would do the same.');
  console.log('');
}
if (locked) {
  console.log(`  ${locked} secret.conf file(s) cannot be read by the user Asterisk runs as.`);
  console.log('    That is a mailbox nobody can enter, and it looks from every screen like');
  console.log('    a PIN that saved perfectly. Give the tree to Asterisk and let the portal');
  console.log('    in through the group:');
  console.log('      sudo chgrp -R asterisk /var/spool/asterisk/voicemail');
  console.log('      sudo chmod -R g+rwX /var/spool/asterisk/voicemail');
  console.log('      sudo usermod -aG asterisk phonesystem   # then restart the portal');
  console.log('');
}
if (unreadable) {
  console.log(`  ${unreadable} secret.conf file(s) could not be parsed or read as this user.`);
  console.log('');
}

console.log('  Whether the switch has re-read them');
console.log(`    ${reloaded ? `last reload: ${reloaded}` : 'could not ask Asterisk -- run this as root to use its CLI'}`);
console.log('    app_voicemail reads secret.conf once, while it loads voicemail.conf,');
console.log('    and keeps the PIN in memory from then on. A file written after that');
console.log('    moment is a PIN on disk that the phone still refuses, until:');
console.log('      sudo asterisk -rx "module reload app_voicemail.so"');
console.log('');

if (fixing) {
  console.log('  Writing the portal\'s PIN to every mailbox, then reloading');
  const out = vm.reconcilePins();
  console.log(`    ${out.pushed} written, ${out.adopted} read back from a handset change`);
  if (out.failure) {
    console.log(`    PROBLEM   ${out.failure}`);
  } else {
    const said = cli('module reload app_voicemail.so');
    console.log(`    reload    ${said || 'issued'}`);
  }
  console.log('');
}
