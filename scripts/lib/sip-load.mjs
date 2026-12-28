import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ownAddresses } from '../../server/src/lib/own-addresses.js';
import { parseContacts } from './watchdog.mjs';

/**
 * What the load test of the switch may do, and how it decides what it saw.
 * Nothing here places a call: scripts/lib/sip-load-run.mjs does that.
 */

export const USAGE = `Usage: node scripts/sip-load-test.mjs [options]

  Starts a switch of its own on this machine, with this version's own dial
  plan and invented phones, a pretend carrier beside it, and finds how many
  calls and sign-ins it carries.

  --kinds inside,out,in   which calls: phone to phone, out to the pretend carrier, in from it
  --max-calls 400         stop going up at this many at once
  --step 50               how many more each time
  --calls-a-second 20     how fast each round of calls is started
  --hold 15               seconds all of a round's calls are held together
  --record                every call is recorded, as an account that records everything
  --quick                 a few calls only, to see that it works
  --json FILE             also write the figures to FILE
  --keep                  leave the test switch's folder behind

  Or against a switch that is already running, with phones made for this:

  --server ADDRESS[:PORT] --devices FILE
  --i-own-this-server       needed when ADDRESS is not this machine
  --nobody-is-using-it      needed with it: this cannot look and see
`;

const NUMBERS = { 'max-calls': [400, 1, 2000], step: [50, 1, 500], 'calls-a-second': [20, 1, 100], hold: [15, 6, 600] };
const WORDS = ['kinds', 'json', 'server', 'devices'];
const SWITCHES = ['record', 'quick', 'keep', 'i-own-this-server', 'nobody-is-using-it', 'help'];
export const KINDS = ['inside', 'out', 'in'];

/** The command line, as { options } or { error }. An option it does not know stops it: a misspelt one would be a different test. */
export function readOptions(argv) {
  const given = {};
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].replace(/^--/, '');
    if (!argv[i].startsWith('--') || ![...Object.keys(NUMBERS), ...WORDS, ...SWITCHES].includes(name)) return { error: `${argv[i]} is not an option.` };
    if (SWITCHES.includes(name)) given[name] = true;
    else if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) return { error: `--${name} needs something after it.` };
    else given[name] = argv[++i];
  }
  const options = { ...given };
  for (const [name, [usual, least, most]] of Object.entries(NUMBERS)) {
    const n = given[name] === undefined ? usual : Number(given[name]);
    if (!Number.isInteger(n) || n < least || n > most) return { error: `--${name} is a whole number from ${least} to ${most}.` };
    options[name] = n;
  }
  options.kinds = String(given.kinds ?? (given.server ? 'inside' : KINDS.join(','))).split(',').map((k) => k.trim()).filter(Boolean);
  if (!options.kinds.length || options.kinds.some((k) => !KINDS.includes(k))) return { error: `--kinds is any of ${KINDS.join(', ')}.` };
  if (Boolean(given.server) !== Boolean(given.devices)) return { error: '--server and --devices go together.' };
  if (given.server) {
    // Outside calls on a switch in use would go to a real carrier.
    if (options.kinds.some((k) => k !== 'inside')) return { error: 'Only calls inside the account are made on a switch that is already running.' };
    if (given.record) return { error: '--record is set on the account there, not here.' };
    const at = /^(\[[0-9a-f:]+\]|[^:]+)(?::(\d{1,5}))?$/i.exec(given.server);
    const port = Number(at?.[2] ?? 5060);
    if (!at || port < 1 || port > 65535) return { error: '--server is an address or a name, with :port after it if it is not 5060.' };
    options.host = at[1].replace(/^\[|\]$/g, '');
    options.port = port;
  }
  if (given.quick) Object.assign(options, { 'max-calls': given['max-calls'] ? options['max-calls'] : 4, step: given.step ? options.step : 4, hold: given.hold ? options.hold : 6 });
  return { options };
}

/** An address to test, as { address, here }: here when it is this machine's own. */
export async function whereIs(host, { lookup = (h) => dns.lookup(h, { all: true }), own = ownAddresses() } = {}) {
  const all = net.isIP(host) ? [host] : (await lookup(host)).map((a) => a.address);
  if (!all.length) throw new Error(`${host} has no address`);
  // Every address of a name, since only one of them has to be somebody else's.
  return { address: all[0], here: all.every((a) => /^127\./.test(a) || a === '::1' || own.includes(a)) };
}

/** Why this address may not be loaded, or ''. */
export function addressRefusal({ host, here }, options) {
  if (here) return '';
  if (!options['i-own-this-server']) return `${host} is not this machine, and a load test on somebody else's phone system is an attack on it. Add --i-own-this-server if it is yours to load.`;
  if (!options['nobody-is-using-it']) return `Whether customers' phones are signed in to ${host} cannot be seen from here. Make sure that none are, then add --nobody-is-using-it.`;
  return '';
}

/** Numbers that must never be rung by a tool, however it was asked. */
const NEVER = /^\+?1?(?:9?911|933|988|[2-9]11)$/;

/**
 * The one door every number goes through before it is written into a file of
 * calls. Inside: an extension. Outside: only the numbers set aside for use in
 * fiction (555-0100 to 555-0199), so that even a wrong turn rings nobody.
 */
export function mayRing(number, where = 'inside') {
  const n = String(number);
  if (NEVER.test(n)) throw new Error(`${n} is never rung by this`);
  if (where === 'inside' ? !/^\d{2,6}$/.test(n) : !/^\+?1[2-9]\d{2}55501\d{2}$/.test(n)) throw new Error(`${n} is not a number this may ring`);
  return n;
}

/** The phones in a --devices file: one a line, username;password;extension. */
export function readDevices(text) {
  const devices = [];
  for (const [i, line] of String(text).split(/\r?\n/).entries()) {
    if (!line.trim() || line.startsWith('#')) continue;
    const [user, password, number, ...more] = line.split(';').map((v) => v.trim());
    if (more.length || !number || !/^[\w.-]{1,80}$/.test(user) || !password || /[\s"\]\\]/.test(password)) throw new Error(`Line ${i + 1} of the devices file is not username;password;extension.`);
    devices.push({ user, password, number: mayRing(number) });
  }
  if (devices.length < 2) throw new Error('The devices file needs at least two phones: one to ring and one to be rung.');
  return devices;
}

// ------------------------------------------------------- who is using it ---

/** Every Asterisk running on this machine, by the settings file it was started with ('' is the usual one). Its consoles are not switches. */
export function switchesRunning({ proc = '/proc' } = {}) {
  const found = [];
  for (const pid of fs.readdirSync(proc).filter((d) => /^\d+$/.test(d))) {
    let args;
    try {
      if (fs.readFileSync(path.join(proc, pid, 'comm'), 'utf8').trim() !== 'asterisk') continue;
      args = fs.readFileSync(path.join(proc, pid, 'cmdline'), 'utf8').split('\0');
    } catch {
      continue; // gone since it was listed
    }
    if (args.slice(1).some((a) => /^-[a-zA-Z]*[rRx]/.test(a))) continue;
    const at = args.indexOf('-C');
    found.push({ pid: Number(pid), conf: at > 0 ? args[at + 1] ?? '' : '' });
  }
  return found;
}

/**
 * Whether anybody would notice: phones signed in to a switch on this machine,
 * or calls up on one. Returns the sentence that stops the test, or ''.
 *
 * A switch that cannot be asked counts as one in use. The usual reason is not
 * being root, and guessing would put a hundred calls beside a customer's.
 * `mine` are the phones the test itself signed in, on a switch it is testing.
 */
export function inUse({ switches = switchesRunning(), ask, not = [], mine = [] }) {
  for (const s of switches) {
    if (not.includes(s.pid)) continue;
    const contacts = ask(s.conf, 'pjsip show contacts');
    const channels = ask(s.conf, 'core show channels count');
    const calls = /(\d+) active channel/.exec(channels);
    if (!/objects found/i.test(contacts) || !calls) return `There is a switch running on this machine (process ${s.pid}) and it could not be asked whether anybody is using it. Run this as root: sudo node scripts/sip-load-test.mjs`;
    // Not phones: the carrier's own addresses and the AI receptionist's provider.
    const phones = parseContacts(contacts).filter((c) => !/^trunk-\d+$|emergency/i.test(c.aor) && c.aor !== 'ai-agent' && !mine.includes(c.aor)).length;
    if (phones) return `${phones} phone${phones === 1 ? ' is' : 's are'} signed in to the switch on this machine. A load test would take their calls' share of it. Use a server nobody's phones are on.`;
    if (Number(calls[1])) return 'There is a call up on the switch on this machine.';
  }
  return '';
}

export const asker = (bin, env) => (conf, command) => {
  const r = spawnSync(bin, [...(conf ? ['-C', conf] : []), '-rx', command], { encoding: 'utf8', env, timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 ? r.stdout : '';
};

// ---------------------------------------------------------------- rounds ---

/** How many calls at once each round has: up by a step, ending exactly at the most asked for. */
export function rounds({ step, most }) {
  const out = [];
  for (let n = step; n < most; n += step) out.push(n);
  return [...out, most];
}
/** Sign-ins and call starts are tried at doubling speeds. */
export const speeds = (from, most) => {
  const out = [];
  for (let n = from; n <= most; n *= 2) out.push(n);
  return out;
};

export const percentile = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : null);

/** SIPp's file of answer times: a heading, then `when;milliseconds;name` for each. */
export const readTimes = (text) => String(text).split('\n').slice(1).map((l) => Number(l.split(';')[1])).filter((n) => Number.isFinite(n)).map(Math.round).sort((a, b) => a - b);

/** The last line of SIPp's statistics, by column name. */
export function readTotals(text) {
  const [names, ...rows] = String(text).trim().split('\n').map((l) => l.split(';'));
  const last = rows.at(-1) ?? [];
  const of = (name) => Number(last[names.indexOf(name)] ?? 0) || 0;
  return { made: of('TotalCallCreated'), ok: of('SuccessfulCall(C)'), failed: of('FailedCall(C)'), resent: of('Retransmissions(C)') };
}

/**
 * `pjsip show channelstats`, added up: how many ends of calls there are, how
 * many packets of sound have reached the switch and how many it knows it missed.
 */
export function readSound(text) {
  const sum = { ends: 0, got: 0, lost: 0 };
  for (const line of String(text).split('\n')) {
    // The bridge may be missing, so it is read from the time onwards.
    const m = /\b\d\d:\d\d:\d\d\s+\S+\s+(\d+)\s?(K?)\s+(\d+)\s?(K?)\s/.exec(line);
    if (!m) continue;
    sum.ends++;
    sum.got += Number(m[1]) * (m[2] ? 1000 : 1);
    sum.lost += Number(m[3]) * (m[4] ? 1000 : 1);
  }
  return sum;
}

/** A telephone call is 50 packets a second each way. */
const PACKETS = 50;

/**
 * The sound between two such looks, as shares of what there should have been:
 * what was sent and missed, and what arrived. They differ when the pretend
 * phones could not send it all, which is this test running out and not the
 * switch.
 */
export function soundBetween(a, b) {
  const [got, lost] = [b.got - a.got, b.lost - a.lost];
  const due = (b.ends * PACKETS * (b.at - a.at)) / 1000;
  return { lostPercent: got + lost > 0 ? (100 * lost) / (got + lost) : 0, arrivedPercent: due > 0 ? Math.min(100, (100 * got) / due) : 0 };
}

/** What a round has to do to count as carried. */
export const LIMITS = { failedPercent: 1, answerMs: 1000, lostPercent: 1, arrivedPercent: 97 };

/** Why a round does not count as carried, in words. Empty when it does. */
export function shortfalls(r) {
  const out = [];
  if (r.failed * 100 > LIMITS.failedPercent * r.tried) out.push(`${r.failed} of ${r.tried} failed`);
  if (r.p95 === null || r.p95 > LIMITS.answerMs) out.push(r.p95 === null ? 'nothing was answered' : `one in twenty took longer than ${(r.p95 / 1000).toFixed(1)} seconds`);
  if (r.endsWanted && r.ends < r.endsWanted * 0.99) out.push(`only ${Math.floor(r.ends / 2)} of ${r.endsWanted / 2} calls were up together`);
  if (r.endsWanted && !(r.lostPercent <= LIMITS.lostPercent)) out.push(`${r.lostPercent.toFixed(1)}% of the sound was lost`);
  else if (r.endsWanted && !(r.arrivedPercent >= LIMITS.arrivedPercent)) out.push(`only ${r.arrivedPercent.toFixed(0)}% of the sound arrived, with none missing on the way: the pretend phones and the switch together want more than this machine has`);
  if (r.speed && r.took > (r.tried / r.speed) * 1.25 + 3) out.push(`they could not be started that fast from this machine`);
  return out;
}

/** The most that was carried, and what happened at the first that was not. */
export function ceiling(results) {
  const bad = results.find((r) => r.why.length);
  const good = results.filter((r) => !bad || r.size < bad.size).at(-1);
  return { carried: good?.size ?? 0, stoppedAt: bad?.size ?? null, why: bad?.why ?? [] };
}

const NAMES = {
  'sign-ins': ['Phones signing in', 'a second'],
  starts: ['Calls started (phone to phone, a second long)', 'a second'],
  inside: ['Calls held, phone to phone', 'at once'],
  out: ['Calls held, out through the pretend carrier', 'at once'],
  in: ['Calls held, in from the pretend carrier', 'at once'],
};
const cell = (v, n) => String(v).padStart(n);

/** The figures, for a person. The machine comes first: a figure without it means nothing. */
export function report({ machine, ladders, recorded = false }) {
  const lines = machine.against ? [
    `Measured ${machine.when} against ${machine.against}, with SIPp ${machine.sipp} on ${machine.cpu}, ${machine.cores} cores.`,
    'Write down what that server is: these figures mean nothing without it.',
    '',
  ] : [
    `Measured ${machine.when} on ${machine.cpu}, ${machine.cores} cores, ${machine.memoryGb} GB, ${machine.system}.`,
    `Asterisk ${machine.asterisk}, SIPp ${machine.sipp}. The pretend phones and carrier ran on the same machine and took their share of it.`,
    `Load before it started: ${machine.loadBefore} (over ${machine.cores} cores).${machine.loadBefore > machine.cores * 0.1 ? ' The machine was busy with other work, so these may be lower than it can do.' : ''}`,
    ...(recorded ? ['Every call was recorded.'] : []),
    '',
  ];
  for (const { kind, results } of ladders.filter((l) => l.results.length)) {
    const [name, unit] = NAMES[kind];
    lines.push(name, `  ${cell(unit, 9)}  failed   answered in ms (half / 95% / worst)   switch CPU   whole machine${kind === 'starts' || kind === 'sign-ins' ? '' : '   sound arrived   lost'}`);
    for (const r of results) {
      lines.push(`  ${cell(r.size, 9)}  ${cell(r.failed, 6)}   ${cell(`${r.p50 ?? '-'} / ${r.p95 ?? '-'} / ${r.worst ?? '-'}`, 36)}   ${cell(r.switchCpu === null ? '-' : `${r.switchCpu}%`, 10)}   ${cell(`${r.machineCpu}%`, 13)}${r.endsWanted ? `   ${cell(`${r.arrivedPercent.toFixed(1)}%`, 13)}  ${cell(`${r.lostPercent.toFixed(1)}%`, 5)}` : ''}`);
    }
    const c = ceiling(results);
    lines.push(c.stoppedAt ? `  Carried ${c.carried}. At ${c.stoppedAt}: ${c.why.join('; ')}.` : `  Carried ${c.carried}, the most that was tried.`, '');
  }
  lines.push(`Switch CPU is out of 100% for each core.${machine.against ? '' : " These figures are this machine's, not another server's."}`);
  return lines.join('\n');
}
