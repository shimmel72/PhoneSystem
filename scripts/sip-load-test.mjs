#!/usr/bin/env node
/**
 * How many calls and sign-ins a switch carries: measured, on this machine.
 *
 *   node scripts/sip-load-test.mjs            # the whole of it, about twenty minutes
 *   node scripts/sip-load-test.mjs --quick    # a few calls, to see that it works
 *
 * It starts an Asterisk of its own, with this version's own dial plan, invented
 * phones and a pretend carrier, all on this machine's own 127 addresses, and
 * takes them away again. It does not touch the real switch, its files or the
 * portal's database, and nothing it does reaches a carrier.
 *
 * It will not start on a machine whose switch has phones signed in to it or a
 * call up, and stops if one appears: they would share the processor. It will
 * not load any address that is not this machine without being told twice. It
 * never rings 911, 933, 988, 711 or a number that could be somebody's.
 *
 * Needs Asterisk and SIPp installed. docs/load-testing.md has the rest.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { USAGE, addressRefusal, asker, inUse, readDevices, readOptions, report, switchesRunning, whereIs } from './lib/sip-load.mjs';
import { Load, findAsterisk, findSipp, runLoad, sippVersion, sourceFor, startLoadSwitch, switchEnv, thisMachine } from './lib/sip-load-run.mjs';

const stop = (code, text) => {
  console.error(text);
  process.exit(code);
};

const { options, error } = readOptions(process.argv.slice(2));
if (error) stop(2, `${error}\n\n${USAGE}`);
if (options.help) {
  console.log(USAGE);
  process.exit(0);
}
if (process.platform !== 'linux') stop(2, 'This runs on Linux only.');
const sipp = findSipp();
if (!sipp) stop(2, 'SIPp is not installed. On CentOS, Rocky or Alma: sudo dnf install epel-release && sudo dnf install sipp. On Debian or Ubuntu: sudo apt install sip-tester.');

let remote = null;
if (options.server) {
  try {
    const at = await whereIs(options.host);
    const no = addressRefusal({ host: options.host, here: at.here }, options);
    if (no) stop(2, no);
    remote = { ...at, phones: readDevices(fs.readFileSync(options.devices, 'utf8')) };
  } catch (err) {
    stop(2, err.message);
  }
}
const bin = findAsterisk();
if (!bin && !remote) stop(2, 'Asterisk is not installed here. Set ASTERISK_BIN if it is somewhere unusual.');
let ownPid = 0;
const ask = bin ? asker(bin, switchEnv(bin)) : () => '';
// Asked of every switch on this machine but the test's own. On one that is
// being tested from here, the phones made for the test are not customers'.
const customers = () => (remote && !remote.here ? '' : inUse({ ask, not: [ownPid], mine: remote?.phones.map((p) => p.user) }));
const busy = customers();
if (busy) stop(3, busy);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sip-load-'));
let pbx;
let load;
let ended;
const tidy = () => (ended ??= (async () => {
  await load?.stop();
  await pbx?.stop();
  if (options.keep) console.error(`Its folder: ${dir}`);
  else fs.rmSync(dir, { recursive: true, force: true });
})());
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => tidy().then(() => process.exit(130)));

let code = 0;
const machine = thisMachine({ sipp: sippVersion(sipp), asterisk: '?' });
const ladders = [];
const tell = () => {
  if (!ladders.some((l) => l.results.length)) return;
  console.log(report({ machine, ladders, recorded: Boolean(options.record) }));
  if (options.json) fs.writeFileSync(options.json, `${JSON.stringify({ machine, recorded: Boolean(options.record), ladders }, null, 2)}\n`);
};
try {
  let target;
  if (remote) {
    target = { host: remote.address, port: options.port, phones: remote.phones, from: await sourceFor(remote.address, options.port) };
    const running = remote.here ? switchesRunning() : [];
    // Only when there is no doubt which one is being measured.
    if (running.length === 1) Object.assign(target, { pid: running[0].pid, cli: (command) => ask(running[0].conf, command) });
    machine.against = options.server;
  } else {
    // Two phones for each call, and enough that signing in is not the same few.
    const count = Math.max(options.quick ? 20 : 400, options['max-calls'] * 2);
    console.error(`Starting a test switch with ${count} phones ...`);
    pbx = await startLoadSwitch({ bin, dir, count, record: options.record });
    ownPid = pbx.pid;
    machine.asterisk = pbx.version;
    target = pbx;
  }
  load = new Load({ sipp, dir: path.join(dir, 'sipp'), target });
  await runLoad({ load, target, options, not: customers, ladders, say: (text) => console.error(text) });
  tell();
} catch (err) {
  // Stopped from the keyboard: whatever failed after that is only the stopping.
  if (ended) await new Promise(() => {});
  tell();
  console.error(err.message);
  code = 1;
} finally {
  await tidy();
}
process.exit(code);
