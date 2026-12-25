#!/usr/bin/env node
/**
 * Tries a phone nobody has to buy.
 *
 *   node scripts/virtual-phone.mjs --all               # every shipped template, every model it claims
 *   node scripts/virtual-phone.mjs --model T46U        # one model, in full
 *   node scripts/virtual-phone.mjs --model "VVX 411" --transport tls
 *   node scripts/virtual-phone.mjs --device 805ec0112233
 *                        # a real device on this portal: what it would get if it
 *                        # started up now. Nothing is recorded.
 *   node scripts/virtual-phone.mjs --device 805ec0112233 --model T54W
 *                        # the same, tried as a different model
 *   node scripts/virtual-phone.mjs --device 805ec0112233 --out-of-the-box
 *                        # the same, with no provisioning password yet
 *   node scripts/virtual-phone.mjs --device 805ec0112233 --http
 *                        # really fetches, from PUBLIC_BASE_URL. The portal cannot
 *                        # tell this from the phone and records a visit.
 *   node scripts/virtual-phone.mjs --list              # the models there are
 *
 * --all and --model use a made-up phone and need no portal: they work on a
 * fresh checkout. Ends with 1 if anything has a problem, so a build can use it.
 *
 * Add --file to see the file the phone was given, with its passwords struck
 * out. No password is ever printed, and neither is the account's token.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';

const say = (line = '') => process.stdout.write(`${line}\n`);
const stop = (message) => {
  process.stderr.write(`\n  ${message}\n\n`);
  process.exit(2);
};

const HELP = fs.readFileSync(import.meta.filename, 'utf8').match(/\/\*\*\n([\s\S]*?)\n \*\//)[1].replace(/^ \* ?/gm, '  ');

let args;
try {
  ({ values: args } = parseArgs({
    options: {
      all: { type: 'boolean' },
      list: { type: 'boolean' },
      model: { type: 'string' },
      device: { type: 'string' },
      transport: { type: 'string' },
      http: { type: 'boolean' },
      base: { type: 'string' },
      'out-of-the-box': { type: 'boolean' },
      file: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  }));
} catch (err) {
  stop(`${err.message}. Run it with --help to see what it takes.`);
}
if (args.help || !(args.all || args.list || args.model || args.device)) {
  say(`\n${HELP}\n`);
  process.exit(args.help ? 0 : 2);
}
const TRANSPORTS = { udp: 'transport-udp', tcp: 'transport-tcp', tls: 'transport-tls' };
if (args.transport && !TRANSPORTS[args.transport]) stop('--transport is udp, tcp or tls.');

/*
 * Which database, before anything opens one.
 *
 * Opening it creates it (see scripts/lib/require-db.mjs), and only --device
 * has any use for the portal's. The others are given an empty one of their own
 * to be thrown away, so trying a phone on a checkout leaves nothing behind and
 * on a server never touches the real thing.
 */
const serverDir = path.join(import.meta.dirname, '..', 'server');
process.chdir(serverDir);
if (args.device) {
  const { ENV_FILE } = await import('../server/src/lib/env.js');
  const { requireDatabase } = await import('./lib/require-db.mjs');
  requireDatabase({ serverDir, envFile: ENV_FILE, what: 'virtual-phone' });
} else {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'virtual-phone-'));
  process.env.DB_PATH = path.join(scratch, 'empty.db');
  process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
}

const {
  LIMITS, VIRTUAL_PHONES, deviceAuthorization, findVirtualPhone, httpFetcher, phoneFor, rehearseAll, rehearseDevice,
} = await import('../server/src/services/virtual-phone.js');

const WORD = { pass: 'ok', not_known: 'not known', warning: 'warning', problem: 'PROBLEM' };

const wrap = (text, indent, width = 100) => {
  const out = [];
  let line = '';
  for (const word of String(text).split(/\s+/)) {
    if (line && line.length + word.length + 1 > width - indent) {
      out.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  return [...out, line].join(`\n${' '.repeat(indent)}`);
};

/** One phone in full. */
function print(report) {
  const { phone, state } = report;
  say(`\n${phone.vendor} ${phone.name}, ${report.mode === 'sample' ? 'a made-up phone' : report.mac}, over ${report.transport.replace('transport-', '').toUpperCase()}`);
  if (report.template) say(`Template: ${report.template.vendor} ${report.template.model}`);

  say('\nWhat it asked for');
  for (const s of report.steps) say(`  ${s.status}  ${s.name}\n       ${wrap([s.why, s.note].filter(Boolean).join(' '), 7)}`);

  if (state) {
    say('\nWhat it would then be');
    for (const l of state.lines) {
      say(`  Line ${l.index}: ${l.label || l.display_name} (${l.user}), ${l.server}:${l.port ?? '?'} over ${l.transport ?? '?'}, encrypted audio ${l.srtp ?? '?'}, password ${l.has_password ? 'set' : 'MISSING'}`);
      say(`  Codecs: ${l.codecs.join(', ') || 'not set'}. Voicemail: ${l.voicemail || 'not set'}.`);
    }
    const { offset_minutes: offset, dst } = state.clock;
    say(`  Clock: ${offset === null ? 'not set' : `${offset / 60} hours from UTC${dst ? ', with clock changes' : ''}`}.`);
    for (const k of state.keys) say(`  Key ${k.position}: ${k.label || '(no label)'} -- ${k.type.replace('_', ' ')} ${k.target}`);
    // Not the address: it carries the account's token, which is all anybody
    // needs to ask for its phones' files.
    say(`  Fetches from next time: ${state.fetch.url ? 'the address in the file' : 'not set'}.`);
  }

  say('\nChecks');
  for (const result of ['problem', 'warning', 'not_known', 'pass']) {
    for (const c of report.checks.filter((x) => x.result === result)) {
      say(`  ${WORD[result].padEnd(10)}${wrap(`${c.title}. ${c.detail}`, 12)}`);
    }
  }
  if (args.file) {
    // The account's token goes too: with it anybody can ask for its phones' files.
    for (const f of report.files) say(`\n----- ${f.name}\n${f.text.replace(/\b[0-9a-f]{32}\b/gi, '********')}`);
  }
}

if (args.list) {
  for (const p of VIRTUAL_PHONES) say(`  ${p.id.padEnd(22)}${`${p.vendor} ${p.name}`.padEnd(24)}${p.starter}`);
  process.exit(0);
}

let reports = [];
const wanted = args.model ? findVirtualPhone(args.model) : null;
if (args.model && !wanted) stop(`There is no virtual "${args.model}". Run it with --list to see the ones there are.`);
const transports = args.transport ? [TRANSPORTS[args.transport]] : [TRANSPORTS.udp, TRANSPORTS.tls];

if (args.device) {
  const mac = args.device.toLowerCase().replace(/[^0-9a-f]/g, '');
  const { db } = await import('../server/src/db/index.js');
  const { requireMigrated } = await import('./lib/require-db.mjs');
  requireMigrated({
    db,
    what: 'virtual-phone',
    needs: [['tenants', 'provisioning_token'], ['devices', 'phone_model_id'], ['devices', 'hotdesk_extension_id']],
  });
  // More than one account may hold the same MAC -- a phone moved between them.
  // Each would be asked at its own address, so each is a different answer.
  const devices = db
    .prepare(`SELECT d.id, d.vendor, d.model, t.name AS account, t.provisioning_token, m.vendor AS starter_vendor, m.model AS starter_model
                FROM devices d JOIN tenants t ON t.id = d.tenant_id LEFT JOIN phone_models m ON m.id = d.phone_model_id
               WHERE d.mac_address = ? ORDER BY d.id`)
    .all(mac.length === 12 ? mac : '-');
  if (!devices.length) stop(`No device here has the MAC address ${args.device}.`);

  const base = args.base || (process.env.PUBLIC_BASE_URL ? `${process.env.PUBLIC_BASE_URL.replace(/\/+$/, '')}/prov` : '');
  if (args.http && !base) stop('PUBLIC_BASE_URL is not set in server/.env, so there is no address to fetch from. Give one with --base https://…/prov.');
  try {
    for (const device of devices) {
      if (devices.length > 1) say(`\nOn the account ${device.account}`);
      let fetcher = null;
      if (args.http) {
        if (!device.provisioning_token) throw new Error('This account has no provisioning address. Turn it on under Phone provisioning.');
        const starter = device.starter_vendor ? { vendor: device.starter_vendor, model: device.starter_model } : null;
        const phone = wanted ?? phoneFor({ ...device, starter }).phone;
        if (!phone) throw new Error('Nothing says what make of phone this is. Choose one with --model.');
        fetcher = httpFetcher({
          base,
          token: device.provisioning_token,
          phone,
          authorization: args['out-of-the-box'] ? '' : deviceAuthorization(device.id),
          // Straight to the portal on this machine, past the proxy that would
          // have said this.
          headers: /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(base) ? { 'x-forwarded-proto': 'https' } : {},
        });
      }
      const report = await rehearseDevice(device.id, {
        phone: wanted, fetcher, credential: args['out-of-the-box'] ? 'none' : 'stored',
      });
      print(report);
      reports.push(report);
    }
  } catch (err) {
    stop(err.message);
  }
} else if (wanted) {
  reports = await rehearseAll({ only: wanted, transports });
  reports.forEach(print);
} else {
  reports = await rehearseAll({ transports });
  const rows = new Map();
  for (const r of reports) {
    const key = r.phone.id;
    rows.set(key, [...(rows.get(key) ?? []), r]);
  }
  say(`\n  ${'Phone'.padEnd(24)}${transports.map((t) => t.replace('transport-', '').toUpperCase().padEnd(12)).join('')}What is not a plain yes`);
  let under = '';
  for (const list of rows.values()) {
    const [first] = list;
    const template = `${first.template.vendor} ${first.template.model}`;
    if (template !== under) say(`\n  ${template}`);
    under = template;
    const notes = new Set(list.flatMap((r) => r.checks.filter((c) => ['problem', 'warning'].includes(c.result)).map((c) => c.title)));
    const unknown = Math.max(...list.map((r) => r.counts.not_known));
    if (unknown) notes.add(`${unknown} not known`);
    say(`  ${`${first.phone.vendor} ${first.phone.name}`.padEnd(24)}${list.map((r) => WORD[r.verdict].padEnd(12)).join('')}${wrap([...notes].join('; '), 26 + 12 * transports.length, 130)}`);
  }
  const by = (v) => reports.filter((r) => r.verdict === v).length;
  say(`\n  ${reports.length} tried: ${by('problem')} with a problem, ${by('warning')} with a warning, ${by('not_known')} with only things we could not confirm, ${by('pass')} plain yes.`);
  say('  Run it with --model <name> for one phone in full.');
}

say(`\n${wrap(LIMITS, 0)}\n`);
process.exitCode = reports.some((r) => r.verdict === 'problem') ? 1 : 0;
