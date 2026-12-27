import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameNumbers, SAME_ACCOUNTS, slugOf } from './helpers/same-numbers.js';
import { NO_SWITCH, startSwitch, until } from './helpers/real-switch.js';

/**
 * One account's calls never land in another's.
 *
 * Every account is on one switch, and the switch has one list of contexts, one
 * of queues, one of rooms, one database, one of lamps. Two sections with the
 * same name are read as one section: the first one's lines win, and nothing is
 * said. Do-not-disturb went to `vm-1001`, so an account with an extension 1001
 * left its callers' messages in the mailbox of whichever account came first.
 *
 * So several accounts are given the same of everything, and everything they
 * name on the switch has to be different. A name added later without the
 * account in it fails here, whatever it is a name of.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-separation-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.RECORDINGS_DIR = path.join(dir, 'recordings');
process.env.VOICEMAIL_DIR = path.join(dir, 'spool', 'voicemail');
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT']) delete process.env[name];
// The parts that are only written where a push provider and a speech agent are set up.
const key = path.join(dir, 'fcm.json');
fs.writeFileSync(key, JSON.stringify({ type: 'service_account', project_id: 'p', client_email: 'push@p.iam.gserviceaccount.com', private_key: ['-----BEGIN', ' PRIVATE KEY-----\nx\n', '-----END', ' PRIVATE KEY-----\n'].join('') }));
Object.assign(process.env, { FCM_SERVICE_ACCOUNT: key, AI_PROVIDER: 'sip', AI_SIP_HOST: '127.0.0.98', AI_ASSISTANT_ID: 'agent' });

const { db, migrate } = await import('../src/db/index.js');
const {
  renderDialplan, renderFeatures, renderFromPstn, renderOutbound, renderParkingConf, renderPjsipConf, renderTrunks, renderVoicemailConf,
} = await import('../src/services/asterisk.js');
const { renderQueuesConf } = await import('../src/services/queue-config.js');

migrate();
sameNumbers(db);
const PASSWORD = 'scratch-Secret-1';

const dialplans = () => Object.fromEntries(SAME_ACCOUNTS.map((t) => [t, renderDialplan(t)]));
const code = (text) => text.split('\n').map((l) => l.replace(/^\s*;.*$/, '').replace(/\s;\s.*$/, ''));
const contextsIn = (text) => code(text).map((l) => /^\[([^\]]+)\]/.exec(l)?.[1]).filter(Boolean);

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('accounts that hold the same numbers and the same names', () => {
  test('no section of the dialplan is written twice', () => {
    const all = [...Object.values(dialplans()), renderOutbound(), renderFromPstn()].flatMap(contextsIn);
    // The parts with conditions on them are there, so this is about all of it.
    for (const part of ['vm-1-1006', 'mobwake-1', 'mobleg-1', 'testphone-1', 'ai-headers-1', 'ai-agent-inbound', 'hotdesk-1', 'spy-1', 'e911-alert-1', 'e911-out-1', 'fwdout-1', 'hours-1-s1', 'qctl-1', 'page-call-1']) {
      assert.ok(all.includes(part), `the accounts here have no [${part}], so it was not checked`);
    }
    assert.deepEqual(all.filter((name, i) => all.indexOf(name) !== i), []);
  });

  test('nothing an account is given names a section of another account', () => {
    const plans = dialplans();
    const owner = new Map(SAME_ACCOUNTS.flatMap((t) => contextsIn(plans[t]).map((name) => [name, t])));
    const files = (t) => [plans[t], renderPjsipConf(t)].join('\n');
    for (const t of SAME_ACCOUNTS) {
      for (const line of code(files(t))) {
        for (const word of line.match(/[A-Za-z0-9][A-Za-z0-9_-]*/g) ?? []) {
          assert.ok(!owner.has(word) || owner.get(word) === t, `account ${t} is sent into account ${owner.get(word)}: ${line.trim()}`);
        }
      }
    }
    // The files every account shares, one section of which is one account's.
    const shared = { 'voicemail.conf': renderVoicemailConf(), 'res_parking.conf': renderParkingConf(), 'outbound.conf': renderOutbound(), 'features.conf': renderFeatures() };
    for (const [file, text] of Object.entries(shared)) {
      let t = null;
      let seen = 0;
      for (const line of code(text)) {
        const head = /^\[(?:outbound-)?(?:tenant-|t)(\d+)(?:-park-\d+)?\]/.exec(line);
        if (head) t = Number(head[1]);
        else if (line.startsWith('[')) t = null;
        for (const word of line.match(/[A-Za-z0-9][A-Za-z0-9_-]*/g) ?? []) {
          if (t === null || !owner.has(word)) continue;
          seen++;
          assert.equal(owner.get(word), t, `${file}, in account ${t}'s section: ${line}`);
        }
      }
      if (file !== 'features.conf') assert.ok(seen >= SAME_ACCOUNTS.length, `${file} was read as having no account's section in it`);
    }
  });

  test('every jump written out in full goes to a section that is there', () => {
    const plans = dialplans();
    const there = new Set([...Object.values(plans), renderOutbound(), renderFromPstn()].flatMap(contextsIn));
    let jumps = 0;
    for (const t of SAME_ACCOUNTS) {
      for (const line of code(plans[t])) {
        const named = [
          ...line.matchAll(/(?:Goto|Gosub|\?|:)\(?([a-z][A-Za-z0-9_-]*),[^,()]+,(?:1|[a-z]+)\b/g),
          ...line.matchAll(/hangup_handler_push\)=([a-z][\w-]*),/g),
          ...line.matchAll(/\bLocal\/[^@\s]+@([a-z][\w-]*)/g),
          ...line.matchAll(/\b[abBU]\(([a-z][\w-]*)\^/g),
          ...line.matchAll(/DIALPLAN_EXISTS\(([a-z][\w-]*),/g),
        ].map((m) => m[1]);
        for (const name of named) {
          jumps++;
          assert.ok(there.has(name), `account ${t}: nothing is called [${name}]: ${line.trim()}`);
        }
      }
    }
    assert.ok(jumps > 300, `only ${jumps} jumps were found to check`);
  });

  /**
   * Everything else the switch keeps by name, for as long as it is up, and in
   * its own database after that. Each is a list of its own on the switch.
   */
  const KEPT = {
    'keys in its database': /\bDB(?:_EXISTS|_DELETE|_KEYS)?\(([^)$]+)/g,
    'lamps': /Custom:([\w*-]+)/g,
    'counts of calls': /GROUP\(\w+\)=([\w-]+)/g,
    'counts read back': /GROUP_COUNT\(([\w-]+@\w+)/g,
    'locks': /TRYLOCK\(([^$)]+)/g,
    'meeting rooms': /ConfBridge\(([^,)]+)/g,
    'queues': /\bQueue\(([^,)]+)/g,
    'mailboxes': /VoiceMail(?:Main)?\((?:[^,()$]*|\$\{[^}]*\})@([\w-]+)/g,
    'phones': /PJSIP\/([\w.]+-[\w.-]+)(?!@)/g,
    'spied-on phones': /CHANNELS\(\^PJSIP\/([^[]+)-\[/g,
    'trunks': /@(trunk-\w+)/g,
    'folders of recordings, faxes and greetings': /(\/tenant-\d+\b)/g,
    'directories': /Directory\(([^,]+)/g,
    'watched things': /^exten => [^,]+,hint,(\S+)/gm,
    'names in the phone list': /^\[([^\]]+)\]/gm,
  };
  // ai-leg/ is one list for all, with one key for each call, by the switch's own
  // id for it, and what is kept there begins with whose call it was.
  const SHARED_BY_ALL = new Set(['telnyx-emergency', 'telnyx-emergency-account', 'ai-leg/']);

  test('no two accounts share a queue, room, lamp, key, lock, count, folder or anything else with a name', () => {
    const text = Object.fromEntries(SAME_ACCOUNTS.map((t) => [t, [renderDialplan(t), renderPjsipConf(t)].join('\n').split('\n').filter((l) => !l.trimStart().startsWith(';')).join('\n')]));
    for (const [what, pattern] of Object.entries(KEPT)) {
      const seen = new Map();
      for (const t of SAME_ACCOUNTS) {
        const names = new Set([...text[t].matchAll(pattern)].map((m) => m[1]).filter((n) => !SHARED_BY_ALL.has(n)));
        assert.ok(names.size, `account ${t} has no ${what} here, so they were not checked`);
        if (what === 'keys in its database') {
          for (const [, key, value] of text[t].matchAll(/Set\(DB\(ai-leg\/([^)]*)\)=(\d+:)/g)) assert.deepEqual([key, value], ['${UNIQUEID}', `${t}:`]);
        }
        for (const name of names) {
          assert.ok(!seen.has(name), `accounts ${seen.get(name)} and ${t} share ${what}: ${name}`);
          seen.set(name, t);
        }
      }
    }
    const names = (file) => [...file.matchAll(/^\[([^\]]+)\]/gm)].map((m) => m[1]).filter((n) => n !== 'general');
    for (const file of [renderQueuesConf(), renderVoicemailConf(), renderParkingConf()]) {
      const all = names(file);
      assert.ok(all.length >= SAME_ACCOUNTS.length);
      assert.equal(new Set(all).size, all.length);
    }
  });

  test('a recording is not found by typing its path', () => {
    const [mine, theirs] = SAME_ACCOUNTS;
    const message = (t) => `/var/spool/asterisk/voicemail/tenant-${t}/1001/INBOX/msg0000`;
    const ways = [message(theirs), `custom/../../tenant-${theirs}`, '../../../spool/x', `/var/spool/asterisk/voicemail/tenant\${NOTHING}-${theirs}/1001/greet`, `beep&${message(theirs)}`];
    const set = (value) => {
      db.prepare('UPDATE ivrs SET greeting = ? WHERE tenant_id = ?').run(value, mine);
      db.prepare('UPDATE recording_settings SET announcement_sound = ? WHERE tenant_id = ?').run(value, mine);
      db.prepare("UPDATE call_blocks SET action = 'message', prompt = ? WHERE tenant_id = ?").run(value, mine);
      return renderDialplan(mine);
    };
    try {
      for (const way of ways) assert.ok(!set(way).includes(way), `${way} would be played`);
      // A file of its own, or one the operator put on the server, is still played.
      for (const fine of ['custom/our-greeting', '/srv/sounds/hello', message(mine)]) {
        assert.equal(set(fine).split(`(${fine}`).length - 1 >= 3, true, `${fine} is no longer played`);
      }
    } finally {
      db.prepare("UPDATE ivrs SET greeting = 'custom/welcome'").run();
      db.prepare("UPDATE recording_settings SET announcement_sound = 'beep'").run();
      db.prepare("UPDATE call_blocks SET action = 'hangup', prompt = ''").run();
    }
  });
});

describe('messages the old section left in the wrong place', () => {
  test('are found by who left them, and nothing else is reported', async () => {
    const { misfiledVoicemail } = await import('../src/services/misfiled-voicemail.js');
    const root = path.join(dir, 'old-spool');
    const [first, second] = SAME_ACCOUNTS;
    const trunkOf = db.prepare("SELECT id FROM trunks WHERE owner_id = ?").get(second).id;
    const put = (t, box, n, context, by) => {
      const folder = path.join(root, `tenant-${t}`, box, 'INBOX');
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, `msg000${n}.txt`), `;\n[message]\norigmailbox=${box}\ncontext=${context}\nexten=s\ncallerchan=${by}\norigtime=1798266041\n`);
    };
    put(first, '1006', 0, 'vm-1006', `PJSIP/${slugOf(second)}-p1001-00000000`);
    put(first, '1006', 1, 'vm-1006', `PJSIP/trunk-${trunkOf}-0000000a`);
    put(first, '1006', 2, 'vm-1006', `PJSIP/${slugOf(first)}-p1001-00000001`);
    put(first, '1006', 3, 'tenant-1', `PJSIP/${slugOf(second)}-p1001-00000002`);
    put(first, '1006', 4, 'vm-1006', 'PJSIP/trunk-primary-00000003');
    put(first, '4444', 5, 'vm-4444', 'PJSIP/trunk-primary-00000004');
    put(first, '1006', 6, 'vm-1-1006', `PJSIP/${slugOf(second)}-p1001-00000005`);
    const { read, wrong, unsure } = misfiledVoicemail({ root });
    assert.equal(read, 7);
    assert.deepEqual(wrong.map((m) => [path.basename(m.file), m.tenant_id, m.from_tenant_id, m.mailbox]), [['msg0000.txt', first, second, '1006'], ['msg0001.txt', first, second, '1006']]);
    assert.deepEqual(unsure.map((m) => path.basename(m.file)), ['msg0004.txt']);
    assert.deepEqual(misfiledVoicemail({ root: path.join(dir, 'nowhere') }), { read: 0, wrong: [], unsure: [] });
  });
});

describe('on a real switch', { skip: NO_SWITCH }, () => {
  let pbx;
  before(async () => {
    pbx = await startSwitch({
      dir,
      write: (put, { transport }) => {
        put('pjsip.conf', [transport, ...SAME_ACCOUNTS.map((t) => renderPjsipConf(t)), renderTrunks().replaceAll('carrier.invalid', '127.0.0.99')].join('\n').replaceAll('transport-wss', 'transport-udp'));
        put('extensions.conf', [...Object.values(dialplans()), renderOutbound(), renderFromPstn()].join('\n'));
        put('voicemail.conf', renderVoicemailConf());
        put('queues.conf', renderQueuesConf());
        put('res_parking.conf', renderParkingConf());
      },
    });
  });
  after(() => pbx?.stop());

  const messages = (t) => {
    const inbox = path.join(pbx.spool, 'voicemail', `tenant-${t}`, '1006', 'INBOX');
    return fs.existsSync(inbox) ? fs.readdirSync(inbox).filter((f) => f.endsWith('.txt')).map((f) => fs.readFileSync(path.join(inbox, f), 'utf8')) : [];
  };

  test('a message left for a line on do-not-disturb is in that account’s mailbox', async () => {
    // The last account first: the first one's section is the one that used to
    // answer for all of them.
    const done = new Set();
    for (const t of [...SAME_ACCOUNTS].reverse()) {
      const caller = await pbx.phone({ user: `${slugOf(t)}-p1001`, password: PASSWORD, domain: `${slugOf(t)}.example.com` });
      const { status, call } = await caller.dial('1006');
      assert.equal(status, 200);
      // Past the greeting and to the beep.
      await until('the mailbox', () => new RegExp(`VoiceMail\\("PJSIP/${slugOf(t)}-p1001-`).test(pbx.log()));
      const beeps = () => pbx.log().split('Recording the message').length;
      const before = beeps();
      await call.press('#');
      await until('the beep', () => beeps() > before);
      await call.talk(3.5);
      await call.bye();
      await until(`the message for account ${t}`, () => messages(t).length === 1);
      assert.match(messages(t)[0], new RegExp(`callerchan=PJSIP/${slugOf(t)}-p1001-`));
      done.add(t);
      for (const o of SAME_ACCOUNTS) assert.equal(messages(o).length, done.has(o) ? 1 : 0, `account ${o} was given account ${t}'s message`);
    }
  });

  test('the switch read every section once', () => {
    // What it says when two files write the same one.
    const twice = pbx.log().split('\n').filter((l) => /Unable to register extension|already in use|already owned/.test(l));
    assert.deepEqual(twice, []);
    for (const t of SAME_ACCOUNTS) assert.match(pbx.cli(`dialplan show vm-${t}-1006`), new RegExp(`1006@tenant-${t},u`));
  });
});
