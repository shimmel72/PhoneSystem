#!/usr/bin/env node
/**
 * Answers one question: can this switch actually do anything with Opus?
 *
 *   sudo node scripts/opus-check.mjs
 *
 * It needs root, because it asks Asterisk -- `asterisk -rx` wants the control
 * socket, and as anybody else it prints "Unable to connect to remote asterisk".
 *
 * The question is worth a script of its own because every ordinary way of
 * checking says yes on a switch where the answer is no. Opus is a built-in
 * codec entry in Asterisk, so `allow=opus` is accepted silently, `core show
 * codecs` lists it, `module show like opus` finds res_format_attr_opus.so
 * loaded, and the SDP offers it -- on a switch that cannot convert a single
 * frame of it. The converter is a separate module and is not in the tarball.
 *
 * What that costs here: the portal puts opus on every endpoint and puts it
 * first on a mobile app install, and phones and carriers answer in G.711. So
 * every call that leaves an account needs the conversion. Without it the sync
 * offers opus to nobody (server/src/lib/switch-codecs.js), because a phone that
 * settled on it would be cut off as a G.711 phone or the carrier answered.
 */
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(here, '..', 'server');

const { loadEnv } = await import('./lib/load-env.mjs');
loadEnv(path.join(serverDir, '.env'));

const {
  opusSupport, parseModules, readConversions, offersOpus, codecList, TRANSCODERS, ATTRIBUTE_MODULE,
  INSTALL_STEPS,
} = await import('../server/src/lib/opus.js');
const { trunkCodecs, trunkT38, mobileCodecs } = await import('../server/src/lib/sip.js');

const cli = (command) => {
  try {
    return execFileSync('asterisk', ['-rx', command], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
  } catch (err) {
    return (err.stdout || '').trim();
  }
};

const say = (line = '') => console.log(line);

say();
say('  Opus on this switch');
say();

const modules = cli('module show like opus');
const translation = cli('core show translation');
const state = opusSupport({ modules, translation });

if (!state.asked) {
  say('  The switch could not be asked.');
  say();
  say('    asterisk -rx needs root and a running Asterisk. If it is running, try:');
  say('      sudo asterisk -rx "core show version"');
  say('    If that works and this does not, run this script with sudo.');
  say();
  process.exit(1);
}

// What is loaded, in its own words, so the answer below can be checked.
for (const m of parseModules(modules) ?? []) {
  const role = TRANSCODERS.includes(m.name)
    ? 'converts opus'
    : m.name === ATTRIBUTE_MODULE
      ? 'negotiates the fmtp line -- does NOT convert'
      : 'related, does not convert';
  say(`    ${m.running ? 'loaded    ' : 'NOT loaded'} ${m.name.padEnd(32)}${role}`);
}
if (!(parseModules(modules) ?? []).length) say('    no opus module of any kind is loaded');
say();

// The definitive line. `core show translation` prints a row and a column per
// format; on a switch with no converter every cell in the opus row and the
// opus column is a dash, on the same machine whose `core show codecs` lists
// opus perfectly happily.
if (state.measured) {
  say(`    translation matrix   opus -> other: ${state.decodes ? 'yes' : 'no'}` +
      `   other -> opus: ${state.encodes ? 'yes' : 'no'}`);
} else {
  // A switch without the converter leaves opus out of the table altogether.
  say(readConversions(translation)
    ? '    translation matrix   opus is not in it, so nothing converts to it or from it'
    : '    translation matrix   could not be read, so this is the module list talking');
}
say();

// What the portal is configured to ask for. Read only if the database is
// already there -- this script creates nothing, and an empty database it made
// itself would answer confidently about no endpoints at all.
const dbPath = process.env.DB_PATH
  ? path.resolve(serverDir, process.env.DB_PATH)
  : path.join(serverDir, 'data', 'phonesystem.db');
if (fs.existsSync(dbPath)) {
  process.env.DB_PATH = dbPath;
  const { db } = await import('../server/src/db/index.js');
  try {
    const rows = db
      .prepare(
        `SELECT d.codecs, count(*) AS n FROM devices d
           JOIN tenants t ON t.id = d.tenant_id
          WHERE d.status = 'active' AND t.status != 'cancelled'
          GROUP BY d.codecs ORDER BY n DESC`,
      )
      .all();
    for (const r of rows) {
      say(`    ${String(r.n).padStart(5)} endpoint(s)   ${r.codecs}`);
    }
    if (rows.length) say();
  } catch {
    // A database from a different schema version is not a reason to withhold
    // the answer about the switch, which is what was asked.
  }
}

const mobile = mobileCodecs();
if (offersOpus(mobile)) say(`    every new app install is given: ${mobile}`);
say(`    the carrier trunk offers: ${trunkCodecs()}${trunkT38() ? '   (T.38 on, so fax leaves the audio path)' : ''}`);
say();

// First is what gets used. PJSIP answers with the first codec both ends have,
// so this line is the difference between opus being the call and opus being a
// word in a config file.
const prefers = codecList(trunkCodecs())[0] === 'opus';

if (state.transcodes) {
  say(`  Yes. ${state.transcoder ?? 'The converter'} is loaded and opus converts both ways.`);
  say();
  if (prefers) {
    say('  Opus is first on the carrier leg and on the handset leg, so a call between them is opus');
    say('  end to end and nothing is converted in the middle. The converter still matters: it is');
    say('  what lets the switch play a prompt into that call, record it, or take a voicemail.');
  } else {
    say('  Note the trunk offers G.711 first, so calls to the carrier will use it. Set');
    say('  TRUNK_CODECS=opus,ulaw,alaw to prefer opus on that leg -- your carrier has to take it.');
  }
  say();
  process.exit(0);
}

if (state.transcoder && !state.transcoderLoaded) {
  say(`  No. ${state.transcoder} is installed and is not running.`);
  say();
  say(`    sudo asterisk -rx "module load ${state.transcoder}"`);
  say('    sudo journalctl -u asterisk -n 40 --no-pager      # if it refuses, the reason is here');
  say();
  process.exit(1);
}

say('  No. This switch can offer opus and pass it through, and cannot convert it.');
say();
// What would happen if it were offered anyway is a call that drops as it is
// answered, so it is not: see server/src/lib/switch-codecs.js.
say('  So the portal offers opus to no phone and no trunk, and calls use G.722 or G.711. They');
say('  work, 911 included. What is missing is the codec that copes best with a poor connection,');
say('  which matters most to the mobile app and the browser phone.');
say();
say('  Once the converter is loaded the next sync notices and offers opus again by itself.');
say();
say('  To install the converter, on a switch built from the Asterisk source:');
say();
for (const step of INSTALL_STEPS) say(`    ${step}`);
say();
say('  menuselect fetches a build matched to your Asterisk version and architecture, which is');
say('  why this is not a URL to paste -- the URL would be right until the next upgrade.');
say();
say('  Distributions that package Asterisk ship the same thing built from libopus, under the');
say(`  name ${TRANSCODERS[1]}; this script recognises either. Then run it again.`);
say();
process.exit(1);
