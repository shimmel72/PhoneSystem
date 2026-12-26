import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers, SAME_ACCOUNTS } from './helpers/same-numbers.js';
import { AMI_SECRET, NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';

/**
 * What the switch's FILTER() lets through, and what it must never.
 *
 * A list that ended `_-` was meant to keep the hyphen and dropped every one:
 * `acme-1004` reached the portal as `acme1004`. Nothing here had noticed,
 * because the text was exactly what had been written. So the lists are read
 * here the way the switch reads them, and then the real lines are run on a
 * real one with the worst values anybody could put in them.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dialplan-filter-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.RECORDINGS_DIR = path.join(dir, 'recordings');
process.env.VOICEMAIL_DIR = path.join(dir, 'spool', 'voicemail');
Object.assign(process.env, { AI_PROVIDER: 'sip', AI_SIP_HOST: '127.0.0.98', AI_ASSISTANT_ID: 'agent' });
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT']) delete process.env[name];

const { db, migrate } = await import('../src/db/index.js');
const { KEPT, keep, phoneNamed } = await import('../src/lib/dialplan-filter.js');
const { AmiClient } = await import('../src/services/ami.js');
const { renderDialplan, renderFromPstn, renderOutbound } = await import('../src/services/asterisk.js');

migrate();
sameNumbers(db);
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Every byte a value can hold, in an order where nothing hides behind anything else. */
const EVERYTHING = Buffer.from(Array.from({ length: 255 }, (_, i) => i + 1));
/** The characters that end a shell word, run something, begin another field, or start a line. */
const NEVER = /["'`$\\,;:(){}[\]<>|&!~^%=?\x00-\x1f\x7f-\xff]/;

/** The list as funcs/func_strings.c reads it, or null where it does not read as it is written. */
function readAs(list) {
  let kept = '';
  for (let i = 0; i < list.length; i++) {
    if (list[i] === '\\') return null;
    if (list[i + 1] !== '-') {
      kept += list[i];
      continue;
    }
    const to = list[i + 2];
    // A dash with nothing after it, a range that runs backwards, or one that
    // is not between two letters or two digits is not what anybody meant.
    if (!to || !/^(?:[a-z]{2}|[A-Z]{2}|\d{2})$/.test(list[i] + to) || to < list[i]) return null;
    for (let c = list.charCodeAt(i); c <= to.charCodeAt(0); c++) kept += String.fromCharCode(c);
    i += 2;
  }
  return kept;
}

describe('the lists of characters a value is cut down to', () => {
  test('each reads the way it is written, and holds nothing that could end a word or begin a field', () => {
    for (const [name, list] of Object.entries(KEPT)) {
      const kept = readAs(list);
      assert.ok(kept, `${name}: ${list}`);
      assert.doesNotMatch(name === 'caller' ? kept.replace("'", '') : kept, NEVER, name);
      assert.equal(kept.includes('-'), name !== 'file', `${name}: the hyphen`);
    }
    for (const list of ['A-Za-z0-9._-', 'A-Za-z0-9 .#/@+_-', '+-9', 'z-a']) assert.equal(readAs(list), null, list);
    assert.equal(keep('name', '${CHANNEL(endpoint)}'), '${FILTER(-A-Za-z0-9._,${CHANNEL(endpoint)})}');
    assert.throws(() => keep('anything', '${X}'));
  });

  test('every list in everything generated reads the way it is written', () => {
    const all = [...SAME_ACCOUNTS.map((t) => renderDialplan(t)), renderFromPstn(), renderOutbound()].join('\n');
    const lists = [...all.matchAll(/FILTER\(([^,]*),/g)].map((m) => m[1]);
    assert.ok(lists.length > 200);
    for (const list of new Set(lists)) {
      const kept = readAs(list);
      assert.ok(kept, `FILTER(${list}) does not keep what it says`);
      assert.doesNotMatch(kept.replace(/['*]/g, ''), NEVER, list);
    }
  });

  test('a phone reported without its hyphens is found when only one can be meant', () => {
    assert.equal(phoneNamed(1, 'same-1-p1001'), 'same-1-p1001');
    assert.equal(phoneNamed(1, 'same1p1001'), 'same-1-p1001');
    // Another account's phone is not this one's.
    assert.equal(phoneNamed(11, 'same1p1001'), 'same1p1001');
    assert.equal(phoneNamed(1, 'same-1p1001'), 'same-1p1001');
    db.prepare("INSERT INTO devices (tenant_id, label, kind, sip_username, sip_password) VALUES (1, 'x', 'desk_phone', 'same-1p-1001', 'x')").run();
    assert.equal(phoneNamed(1, 'same1p1001'), 'same1p1001');
    assert.equal(phoneNamed(1, undefined), '');
  });
});

describe('on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  let ami;
  const events = [];
  const ran = path.join(dir, 'ran');
  const HOSTILE = {
    all: EVERYTHING.toString('latin1'),
    shell: 'Dana "; $(touch PWNED) `touch PWNED` ${SHELL(touch PWNED)} \\" && touch PWNED #',
    field: "O'Brien-Smith,ETenant: 11,EKind: 933\r\nAction: Originate\r\n\r\n",
    name: 'same-1-p1001',
  };

  before(async () => {
    // The lines themselves, taken out of the account's own 911 block and codes.
    const plan = renderDialplan(1).split('\n');
    const line = (part) => plan.find((l) => l.includes(part)) ?? assert.fail(`nothing is generated with ${part}`);
    const emergency = [line('UserEvent(EmergencyCall,'), line('notify-911.sh "1002"'), line('UserEvent(EmergencyCallFailed,')];
    const extra = ['[hostile]'];
    for (const [k, value] of Object.entries(HOSTILE)) {
      const v = `\${BASE64_DECODE(${Buffer.from(value, 'latin1').toString('base64')})}`;
      extra.push(
        `exten => ${k},1,NoOp()`,
        ...['E911_NAME', 'E911_ADDRESS', 'E911_EXTEN', 'DIALSTATUS'].map((n) => ` same => n,Set(${n}=${v})`),
        ...emergency,
        ` same => n,UserEvent(Lists,Which: ${k},${Object.keys(KEPT).map((l) => `L${l}: ${keep(l, '${E911_NAME}')}`).join(',')})`,
        ' same => n,Hangup()',
      );
    }
    pbx = await startSwitch({
      dir,
      // Every word it was started with, on a line of its own, in hex.
      scripts: { 'notify-911.sh': `#!/bin/bash\n{ for a in "$@"; do printf '%s' "$a" | od -An -v -tx1 | tr -d ' \\n'; echo; done; echo end; } >> '${ran}'\n` },
      options: 'systemname = pbx-1',
      write: (put, { transport }) => {
        put('pjsip.conf', transport);
        put('extensions.conf', `${extra.join('\n')}\n`);
      },
    });
    ami = new AmiClient({ host: '127.0.0.1', port: pbx.amiPort, username: 'portal', password: AMI_SECRET });
    ami.on('event', (e) => events.push(e));
    ami.on('error', () => {});
    await ami.connect();
    for (const k of Object.keys(HOSTILE)) {
      pbx.cli(`channel originate Local/${k}@hostile/n application Wait 0.1`);
      await until(`the events for ${k}`, () => events.some((e) => e.UserEvent === 'Lists' && e.Which === k));
    }
    await until('the script', () => fs.existsSync(ran) && fs.readFileSync(ran, 'utf8').split('end\n').length > Object.keys(HOSTILE).length);
  });
  after(async () => {
    ami?.close();
    await pbx?.stop();
  });

  const said = (name) => events.filter((e) => e.UserEvent === name);
  const listsOf = (k) => said('Lists').find((e) => e.Which === k);

  test('every list keeps exactly what it says it keeps, out of every character there is', () => {
    const got = listsOf('all');
    for (const [name, list] of Object.entries(KEPT)) {
      const kept = readAs(list);
      const expected = [...EVERYTHING.toString('latin1')].filter((c) => kept.includes(c)).join('').trim();
      assert.equal(got[`L${name}`], expected, name);
    }
    assert.equal(listsOf('name').Lname, 'same-1-p1001');
    assert.equal(listsOf('name').Ltext, 'same-1-p1001');
  });

  test('the 911 event has the fields it was written with and no others, whatever the name holds', () => {
    const FIELDS = ['EDevice', 'EEndpoint', 'EExten', 'EId', 'EKind', 'ELocation', 'EName', 'ETenant'];
    assert.equal(said('EmergencyCall').length, 4);
    for (const e of said('EmergencyCall')) {
      assert.deepEqual(Object.keys(e).filter((k) => /^E[A-Z]/.test(k)).sort(), FIELDS);
      assert.deepEqual([e.ETenant, e.EKind], ['1', '911']);
      assert.doesNotMatch(e.EName + e.ELocation, NEVER);
      // The switch's id for the call, with the hyphens a named switch puts in it.
      assert.match(e.EId, /^pbx-1-\d+\.\d+$/);
    }
    assert.ok(said('EmergencyCall').some((e) => e.EName === 'OBrien-SmithETenant 11EKind 933Action Originate'));
    for (const e of said('EmergencyCallFailed')) assert.deepEqual([e.ETenant, e.EKind], ['1', '911']);
  });

  test('the alert script is started with the words it was written with, and nothing else is run', () => {
    const runs = fs.readFileSync(ran, 'utf8').split('end\n').filter(Boolean).map((r) => r.split('\n').slice(0, -1).map((h) => Buffer.from(h, 'hex').toString('latin1')));
    assert.equal(runs.length, 4);
    for (const words of runs) {
      assert.equal(words.length, 7, JSON.stringify(words));
      assert.deepEqual([words[0], words[4], words[6]], ['1002', '1', '911']);
      for (const w of words) assert.doesNotMatch(w, NEVER);
    }
    const looked = [dir, process.cwd(), os.homedir(), '/'].filter((d) => fs.existsSync(path.join(d, 'PWNED')));
    assert.deepEqual(looked, []);
    assert.ok(runs.some((w) => w[2].startsWith('OBrien-Smith')));
  });
});
