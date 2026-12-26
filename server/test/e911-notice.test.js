import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/**
 * The on-site 911 notice: sent by the portal, recorded, and noticed when it
 * fails.
 *
 * Kari's Law (47 CFR 9.16) wants somebody at the site told when 911 is
 * dialled. The whole of that used to be a shell script on the switch that
 * mailed through a local `sendmail` nothing installs, was skipped for an
 * account with no alert target, could not ring an extension at all (the
 * context and the sound it named did not exist), and left no record in the
 * portal. So a 911 call that told nobody looked exactly like one that told
 * the front desk.
 *
 * The properties here, in the order they matter:
 *
 *   - nothing about the notice can hold or end the emergency call;
 *   - nothing a person typed -- a name, an address -- can become a second
 *     field of the event, a shell word, or a mail header;
 *   - the portal sends the notice, writes the call down, and says in words
 *     what became of it;
 *   - when nobody on site could be told, the operator is, once per cooldown;
 *   - 933 goes through all of it marked as a test;
 *   - "ring an extension" rings through contexts that exist and speaks with
 *     prompts that ship with Asterisk;
 *   - and the switch's own script still works, with the arguments it has
 *     always been given first.
 */

const REPO = path.join(import.meta.dirname, '..', '..');
const SCRIPT = path.join(REPO, 'deploy', 'asterisk', 'scripts', 'notify-911.sh');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (probe, what, ms = 5000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const got = await probe();
    if (got) return got;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await wait(25);
  }
};

/**
 * A mail server that says no to some people.
 *
 * Enough SMTP for nodemailer to deliver through, and it refuses any recipient
 * in `refuse` with a 550 -- so the notice to the front desk can be turned
 * away while the alert to the operator is accepted, which is the case the
 * operator alert exists for.
 */
function fakeSmtp() {
  const state = { accepted: [], refuse: new Set(), down: false };
  const server = net.createServer((socket) => {
    let rcpt = [];
    let data = null;
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.write('220 test ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        if (data !== null) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          state.accepted.push({ to: rcpt, raw: data + buffer.slice(0, end) });
          buffer = buffer.slice(end + 5);
          data = null;
          rcpt = [];
          socket.write('250 queued\r\n');
          continue;
        }
        const eol = buffer.indexOf('\r\n');
        if (eol < 0) return;
        const line = buffer.slice(0, eol);
        buffer = buffer.slice(eol + 2);
        if (/^(EHLO|HELO)/i.test(line)) socket.write('250 test\r\n');
        else if (/^MAIL FROM/i.test(line)) socket.write(state.down ? '451 try later\r\n' : '250 ok\r\n');
        else if (/^RCPT TO/i.test(line)) {
          const address = /<([^>]*)>/.exec(line)?.[1] ?? '';
          if (state.refuse.has(address)) socket.write('550 5.1.1 no such mailbox here\r\n');
          else {
            rcpt.push(address);
            socket.write('250 ok\r\n');
          }
        } else if (/^DATA/i.test(line)) {
          data = '';
          socket.write('354 go on\r\n');
        } else if (/^QUIT/i.test(line)) {
          socket.write('221 bye\r\n');
          socket.end();
        } else socket.write('250 ok\r\n');
      }
    });
  });
  return { server, state };
}

/** A header out of a raw message, unfolded and with its encoded words read. */
function header(raw, name) {
  const unfolded = raw.replace(/\r\n[ \t]+/g, ' ');
  const line = new RegExp(`^${name}: (.*)$`, 'mi').exec(unfolded)?.[1] ?? '';
  return line.replace(/=\?UTF-8\?([BQ])\?([^?]*)\?=\s*/gi, (_, enc, text) =>
    enc.toUpperCase() === 'B'
      ? Buffer.from(text, 'base64').toString('utf8')
      : text.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/gi, (__, h) => String.fromCharCode(parseInt(h, 16))),
  );
}

/** The text of every part of a raw message, with its transfer encoding undone. */
function bodies(raw) {
  return raw
    .split(/\r\n--[^\r\n]+/)
    .map((part) => {
      const gap = part.indexOf('\r\n\r\n');
      if (gap < 0) return '';
      const text = part.slice(gap + 4);
      const encoding = /^Content-Transfer-Encoding: *(\S+)/im.exec(part.slice(0, gap))?.[1]?.toLowerCase();
      if (encoding === 'base64') return Buffer.from(text, 'base64').toString('utf8');
      if (encoding !== 'quoted-printable') return text;
      const bytes = text.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
      return Buffer.from(bytes, 'latin1').toString('utf8');
    })
    .join('\n');
}

/**
 * Asterisk's FILTER(), as funcs/func_strings.c reads its list of allowed
 * characters: one at a time, a dash after one making a range up to the next.
 *
 * The part that matters is the dash with nothing after it. It is not a
 * literal hyphen -- that has to be written `\-`, or come first -- but a range
 * whose end could not be read, which Asterisk closes where it began. So a list
 * ending `_-` allows the underscore and no hyphen, and every list here did. (The `\x` and octal escapes are
 * left out: nothing the generator writes uses them.)
 */
function asteriskFilter(allowed, value) {
  const permitted = new Set();
  let i = 0;
  const next = () => {
    if (i >= allowed.length) return null;
    if (allowed[i] === '\\' && i + 1 < allowed.length) {
      i += 2;
      return allowed.charCodeAt(i - 1);
    }
    return allowed.charCodeAt(i++);
  };
  while (i < allowed.length) {
    const first = next();
    let last = first;
    if (allowed[i] === '-') {
      i += 1;
      last = next() ?? first;
    }
    for (let c = first; ; c = (c + 1) % 256) {
      permitted.add(c);
      if (c === last) break;
    }
  }
  return [...String(value)].filter((ch) => permitted.has(ch.charCodeAt(0))).join('');
}

/**
 * The fields of a UserEvent as the manager interface would deliver them: the
 * generated line, with every FILTER() in it worked out the way the switch
 * works it out from the channel's variables.
 */
function raisedAs(line, variables) {
  const args = line.slice(line.indexOf('UserEvent(') + 'UserEvent('.length, -1).replace(
    /\$\{FILTER\(([^,]*),\$\{([A-Z0-9_]+(?:\([a-z]+\))?)\}\)\}/g,
    (_, allowed, name) => asteriskFilter(allowed, variables[name] ?? ''),
  );
  const [name, ...fields] = args.split(',');
  const event = { Event: 'UserEvent', UserEvent: name };
  for (const field of fields) {
    const colon = field.indexOf(':');
    event[field.slice(0, colon).trim()] = field.slice(colon + 1).trim();
  }
  return event;
}

let dir;
let db;
let pbx;
let notice;
let lib;
let templates;
let shellEscapes;
let smtp;

describe('the on-site 911 notice', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e911-notice-'));
    smtp = fakeSmtp();
    await new Promise((r) => smtp.server.listen(0, '127.0.0.1', r));

    process.env.DB_PATH = path.join(dir, 'n.db');
    process.env.ASTERISK_DRIVER = 'mock';
    process.env.MAIL_DRIVER = 'smtp';
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = String(smtp.server.address().port);
    delete process.env.SMTP_USER;
    delete process.env.SMTP_SECURE;
    process.env.MAIL_FROM = 'alerts@skyway.example.com';
    process.env.ALERT_EMAIL = 'ops@skyway.example.com';
    delete process.env.E911_ALERT_COOLDOWN_MIN;
    delete process.env.PUBLIC_BASE_URL;

    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    pbx = await import('../src/services/asterisk.js');
    notice = await import('../src/services/emergency-notice.js');
    lib = await import('../src/lib/emergency-notify.js');
    templates = await import('../src/services/email-templates.js');
    ({ shellEscapes } = await import('../src/lib/config-tripwire.js'));

    db.prepare(`INSERT INTO resellers (id,name,slug,support_email) VALUES (1,'R','r','support@reseller.example.com')`).run();
    // 1: emails the front desk. 2: rings extension 100. 3: nothing set.
    const tenant = db.prepare(
      `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone,emergency_notify) VALUES (?,1,?,?,?,?,?)`,
    );
    tenant.run(1, 'Acme', 'acme', 'a.x', 'America/Chicago', 'frontdesk@acme.example');
    tenant.run(2, 'Birch', 'birch', 'b.x', 'America/New_York', '100');
    tenant.run(3, 'Cedar', 'cedar', 'c.x', 'America/New_York', '');
    const pw = 'x';
    db.prepare(
      `INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,account_kind) VALUES (5,'dana@acme.example',?,?,'customer_user',1,1,'portal')`,
    ).run("Dana O'Brien", pw);
    const ext = db.prepare('INSERT INTO extensions (id,tenant_id,number,display_name,user_id) VALUES (?,?,?,?,?)');
    ext.run(10, 1, '1001', 'Dana', 5);
    ext.run(20, 2, '1001', 'Sam', null);
    ext.run(21, 2, '100', 'Front desk', null);
    ext.run(30, 3, '1001', 'Lee', null);
    const dev = db.prepare(
      `INSERT INTO devices (id,tenant_id,extension_id,user_id,label,kind,sip_username,sip_password,status) VALUES (?,?,?,?,?,?,?,'pw','active')`,
    );
    dev.run(100, 1, 10, 5, 'Desk phone', 'desk_phone', 'acme-1001');
    dev.run(200, 2, 20, null, 'Sam desk', 'desk_phone', 'birch-1001');
    dev.run(201, 2, 21, null, 'Lobby phone', 'desk_phone', 'birch-100');
    dev.run(300, 3, 30, null, 'Lee desk', 'desk_phone', 'cedar-1001');
    // A registered location whose name and address carry everything that
    // could break a dialplan line, an event, a shell word or a mail header.
    db.prepare(
      `INSERT INTO e911_locations (tenant_id, device_id, caller_name, street, unit, city, state, postal_code,
                                   status, provider, provider_endpoint_id, sip_from_id, sip_geolocation_id)
       VALUES (1, 100, ?, ?, ?, 'Columbus', 'OH', '43215', 'verified', 'telnyx', 'ep1', 'from1', 'geo1')`,
    ).run('Dana "D" O\'Brien,ETenant: 2', '1 Main St,EKind: 933', 'Suite 2;Hangup()');
  });

  beforeEach(() => {
    // Before each rather than after: a reset placed after the last assertion
    // never runs when the assertion fails.
    db.prepare('DELETE FROM emergency_calls').run();
    smtp.state.accepted.length = 0;
    smtp.state.refuse.clear();
    smtp.state.down = false;
  });

  after(() => {
    smtp?.server.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    for (const k of ['MAIL_DRIVER', 'SMTP_HOST', 'SMTP_PORT', 'ALERT_EMAIL', 'MAIL_FROM']) delete process.env[k];
  });

  const block = (plan, exten) => {
    const from = plan.indexOf(`exten => ${exten},1,`);
    assert.ok(from >= 0, `no ${exten} in the dialplan`);
    return plan.slice(from, plan.indexOf('\n\n', from)).split('\n');
  };
  const context = (plan, name) => {
    const from = plan.indexOf(`[${name}]`);
    if (from < 0) return null;
    const next = plan.indexOf('\n[', from + 1);
    return plan.slice(from, next < 0 ? undefined : next);
  };
  const rows = (tenantId) => db.prepare('SELECT * FROM emergency_calls WHERE tenant_id = ? ORDER BY id').all(tenantId);
  let serial = 0;
  const event = (over = {}) => ({
    tenantId: 1,
    kind: '911',
    endpoint: 'acme-1001',
    extension: '1001',
    name: 'Acme - Dana',
    location: '1 Main St Suite 2 Columbus OH 43215',
    uniqueid: `1733650000.${++serial}`,
    ...over,
  });

  /**
   * The event one phone's call raises, as the switch runs it: the location
   * table sets the variables, the emergency block raises the event through
   * FILTER(), and the manager interface hands the portal the result. `plan`
   * is the dialplan the switch was last given, which need not be what the
   * database says now -- nor written by this version: older ones had lists that
   * dropped every hyphen, and a switch goes on running one until its next sync.
   */
  const OLDER = (plan) => plan.replaceAll('FILTER(-A-Za-z0-9 .#/@+_,', 'FILTER(A-Za-z0-9 .#/@+_-,').replaceAll('FILTER(-A-Za-z0-9._,', 'FILTER(A-Za-z0-9._-,');
  const raisedBy = (plan, tenantId, endpoint, { kind = '911', uniqueid = `1733650000.${++serial}` } = {}) => {
    const variables = { 'CHANNEL(endpoint)': endpoint, UNIQUEID: uniqueid };
    for (const l of block(context(plan, `e911-loc-${tenantId}`), endpoint)) {
      const set = /^ same => n,Set\(([A-Z0-9_]+)=(.*)\)$/.exec(l);
      if (set) variables[set[1]] = set[2];
    }
    return raisedAs(block(plan, kind).find((l) => l.includes('UserEvent(EmergencyCall,')), variables);
  };
  /** The same event handed to the portal the way the manager interface hands it over, and the row it leaves. */
  const delivered = async (tenantId, raised) => {
    const driver = new pbx.AmiDriver({ host: '127.0.0.1', port: 9, username: 'u', password: 'p', reconnect: false });
    try {
      driver.client.emit('event', raised);
      return await until(
        () => rows(tenantId).find((r) => r.uniqueid === raised.EId && r.notify_status),
        'the call to be recorded',
      );
    } finally {
      driver.client.close();
    }
  };

  // ------------------------------------------------------ the dialplan ---

  describe('what the emergency block does', () => {
    /** The only applications that may run between 911 being dialled and the Dial. */
    const HARMLESS = /^(?:NoOp|Gosub|Set|ExecIf|UserEvent|TrySystem)\(/;

    for (const number of ['911', '933']) {
      test(`${number} raises the event and goes straight on to dial`, () => {
        for (const tenantId of [1, 2, 3]) {
          const lines = block(pbx.renderDialplan(tenantId), number);
          const raised = lines.findIndex((l) => l.includes('UserEvent(EmergencyCall,'));
          const dial = lines.findIndex((l) => l.includes(`Dial(PJSIP/${number}@telnyx-emergency`));
          assert.ok(raised > 0, `account ${tenantId} raises no event on ${number}`);
          assert.ok(dial > raised, `the event on ${number} is not raised as the call is placed`);
          assert.match(lines[raised], new RegExp(`^ same => n,UserEvent\\(EmergencyCall,ETenant: ${tenantId},EKind: ${number},`));
          // Nothing between the first line and the Dial waits for anything:
          // no Wait, no Playback, no Originate, no System() that could end
          // the call, no Answer.
          for (const l of lines.slice(1, dial)) {
            const app = l.replace(/^ same => n(?:\([a-z]+\))?,/, '');
            assert.match(app, HARMLESS, `${number} runs something that could hold the call: ${l}`);
          }
          assert.equal(lines.filter((l) => /\bDial\(/.test(l)).length, 1, 'one Dial, and it is the emergency one');
        }
      });
    }

    test('every value on the event is filtered where it is used, so none can start another field', () => {
      for (const number of ['911', '933']) {
        const line = block(pbx.renderDialplan(1), number).find((l) => l.includes('UserEvent(EmergencyCall,'));
        const fields = line.slice(line.indexOf('ETenant:'), -1).split(/,(?=E[A-Z][a-z]+: )/);
        assert.deepEqual(
          fields.map((f) => f.split(': ')[0]),
          ['ETenant', 'EKind', 'EEndpoint', 'EDevice', 'EExten', 'EName', 'ELocation', 'EId'],
        );
        for (const f of fields.slice(2)) {
          if (f.startsWith('EDevice: ')) {
            // The phone's id in the portal: digits and nothing else.
            assert.equal(f, 'EDevice: ${FILTER(0-9,${E911_DEVICE})}');
            continue;
          }
          assert.match(f, /^E[A-Za-z]+: \$\{FILTER\(-A-Za-z0-9 \.#\/@\+_,\$\{[A-Z0-9_]+(?:\(endpoint\))?\}\)\}$/, `not filtered: ${f}`);
        }
      }
      // What the filter lets through has no comma to begin a field and no
      // colon to name one.
      assert.doesNotMatch('-A-Za-z0-9 .#/@+_', /[,:"'`$\\;()]/);
    });

    test('a name with quotes, commas and a line break in it breaks nothing', () => {
      db.prepare("UPDATE devices SET label = ? WHERE id = 100").run('Desk "A"\nexten => 911,1,Hangup()');
      const plan = pbx.renderDialplan(1);
      db.prepare("UPDATE devices SET label = 'Desk phone' WHERE id = 100").run();
      // Still exactly one 911 entry, and it is the generator's.
      assert.equal(plan.split('\n').filter((l) => /^exten => 911,/.test(l)).length, 1);
      assert.match(plan, /Set\(E911_NAME=Dana D O'Brien,ETenant: 2\)/);
      assert.match(plan, /Set\(E911_ADDRESS=1 Main St,EKind: 933, Suite 2 Hangup , Columbus, OH, 43215\)/);
      assert.deepEqual(shellEscapes(plan), []);
      // And on the event those reach the portal only through FILTER().
      const raised = block(plan, '911').find((l) => l.includes('UserEvent(EmergencyCall,'));
      assert.doesNotMatch(raised, /: \$\{E911_/);
    });

    test('the switch\'s own script is started in the background and cannot end the call', () => {
      const plan = pbx.renderDialplan(1);
      const run = block(plan, '911').find((l) => l.includes('notify-911.sh'));
      // The first four arguments are the ones the script has always been
      // given, in the order it has always read them: an installed copy from
      // before this change keeps working with no reinstall.
      assert.match(
        run,
        /^ same => n,TrySystem\(\$\{ASTDATADIR\}\/scripts\/notify-911\.sh "frontdesk@acme\.example" "\$\{FILTER\([^)]*,\$\{E911_EXTEN\}\)\}" "\$\{FILTER\([^)]*,\$\{E911_NAME\}\)\}" "\$\{FILTER\([^)]*,\$\{E911_ADDRESS\}\)\}" "1" "\$\{FILTER\([^)]*,\$\{UNIQUEID\}\)\}" "911" &\)$/,
      );
      // System() hangs the call up when the script is not installed.
      assert.doesNotMatch(plan, /,System\(\$\{ASTDATADIR\}/);
      assert.deepEqual(shellEscapes(plan), []);
    });

    test('a 933 test hands the script its target last, so an old copy sends nothing', () => {
      const run = block(pbx.renderDialplan(1), '933').find((l) => l.includes('notify-911.sh'));
      assert.match(run, /notify-911\.sh "" "\$\{FILTER/);
      assert.match(run, / "933" "frontdesk@acme\.example" &\)$/);
    });

    test('an account with no target still raises the event, and runs no script', () => {
      const plan = pbx.renderDialplan(3);
      assert.ok(block(plan, '911').some((l) => l.includes('UserEvent(EmergencyCall,ETenant: 3,EKind: 911,')));
      assert.doesNotMatch(plan, /notify-911\.sh/);
      assert.match(plan, /WARNING: no on-site notification address is set/);
    });

    test('the extension that dialled is written down before the caller id is replaced', () => {
      const plan = pbx.renderDialplan(1);
      const table = context(plan, 'e911-loc-1');
      assert.match(table, /exten => acme-1001,1,NoOp\(Desk phone\)\n same => n,Set\(E911_EXTEN=1001\)/);
      // A phone that is not in the table is known only by what it presented.
      assert.match(table, /unknown endpoint \$\{EXTEN\}\)\n same => n,Set\(E911_EXTEN=\$\{CALLERID\(num\)\}\)/);
      // And which phone it is, by a number: the endpoint name does not
      // survive the filter the event's values go through.
      assert.match(table, /exten => acme-1001,1,NoOp\(Desk phone\)\n same => n,Set\(E911_EXTEN=1001\)\n same => n,Set\(E911_DEVICE=100\)\n/);
      assert.match(table, /Set\(E911_EXTEN=\$\{CALLERID\(num\)\}\)\n same => n,Set\(E911_DEVICE=\)\n/);
      const lines = block(plan, '911');
      assert.ok(
        lines.findIndex((l) => l.includes('Gosub(e911-loc-1,')) < lines.findIndex((l) => l.includes('Set(CALLERID(num)=')),
      );
    });

    test('the tripwire still refuses the alert in any other shape', () => {
      const filtered = (v) => `"\${FILTER(-A-Za-z0-9 .#/@+_,\${${v}})}"`;
      const values = `${filtered('E911_EXTEN')} ${filtered('E911_NAME')} ${filtered('E911_ADDRESS')} "1" ${filtered('UNIQUEID')}`;
      const good = ` same => n,TrySystem(\${ASTDATADIR}/scripts/notify-911.sh "a@b.co" ${values} "911" &)`;
      assert.deepEqual(shellEscapes(good), []);
      for (const bad of [
        good.replace('"a@b.co"', '"a@b.co;id"'),
        good.replace(filtered('E911_NAME'), '"${E911_NAME}"'),
        good.replace(' &)', ' ; id &)'),
        good.replace('"1"', '"$(id)"'),
        good.replace('notify-911.sh', 'other.sh'),
      ]) {
        assert.ok(shellEscapes(bad).length, `not caught: ${bad}`);
      }
    });
  });

  // ------------------------------------------------- ringing an extension ---

  describe('ringing an extension', () => {
    test('rings the alert line through contexts the generator writes', () => {
      const plan = pbx.renderDialplan(2);
      const ring = context(plan, 'e911-alert-2');
      const say = context(plan, 'e911-say-2');
      assert.ok(ring, 'no context to ring the alert extension through');
      assert.ok(say, 'no context for the announcement');
      for (const number of ['911', '933']) {
        assert.match(ring, new RegExp(`^exten => _${number}\\*\\.,1,`, 'm'));
        assert.match(say, new RegExp(`^exten => _${number}\\*\\.,1,`, 'm'));
      }
      // The phones on extension 100, directly: Do Not Disturb and a forward
      // must not turn an emergency alert away.
      assert.match(ring, /^ same => n,Dial\(PJSIP\/birch-100,25,b\(redirpre-2\^s\^1\)\)$/m);
      assert.doesNotMatch(ring, /tenant-2|Voice[Mm]ail/);
      // Shown as a 911 call from the extension that dialled, and calling the
      // missed call back reaches that extension -- never 911.
      assert.match(ring, /Set\(CALLERID\(name\)=911 CALL EXT \$\{ALERT_FROM\}\)/);
      assert.match(ring, /Set\(CALLERID\(name\)=TEST 933 EXT \$\{ALERT_FROM\}\)/);
      assert.match(ring, /Set\(CALLERID\(num\)=\$\{ALERT_FROM\}\)/);
      assert.doesNotMatch(ring, /CALLERID\(num\)=911/);
      // Shorter than the thirty seconds the Asterisk command line allows a
      // call it originates, so an unanswered alert ends here and is reported.
      assert.ok(Number(/Dial\(PJSIP\/birch-100,(\d+),/.exec(ring)[1]) < 30);
      // Not a call anybody made, so not in anybody's call history.
      assert.equal(ring.match(/^ same => n,Set\(CDR_PROP\(disable\)=1\)$/gm).length, 2);
      assert.equal(say.match(/^ same => n,Set\(CDR_PROP\(disable\)=1\)$/gm).length, 2);
      // One ring per emergency call, whichever of the two paths gets there
      // second.
      assert.match(ring, /GotoIf\(\$\["\$\{TRYLOCK\(e911-alert-2-\$\{FILTER\(-A-Za-z0-9\._,\$\{CUT\(EXTEN,\*,3\)\}\)\}\)\}" = "0"\]\?dup\)/);
      assert.deepEqual(shellEscapes(plan), []);
    });

    test('speaks with prompts that ship with Asterisk, and nothing else', () => {
      const plan = pbx.renderDialplan(2);
      const both = context(plan, 'e911-alert-2') + context(plan, 'e911-say-2');
      const played = [...both.matchAll(/(?:Playback|Background)\(([^)]*)\)/g)].map((m) => m[1]);
      assert.ok(played.length > 0);
      // Both are in the core sound set every Asterisk install carries.
      assert.deepEqual([...new Set(played)].sort(), ['beep', 'extension']);
      assert.doesNotMatch(both, /custom\//);
      const say = context(plan, 'e911-say-2');
      assert.match(say, /SayDigits\(911\)/);
      assert.match(say, /SayDigits\(933\)/, 'a test must not say nine one one');
      assert.match(say, /SayDigits\(\$\{ALERT_FROM\}\)/);
      // Digits only, whatever the call was named.
      assert.match(say, /Set\(ALERT_FROM=\$\{FILTER\(0-9,\$\{CUT\(EXTEN,\*,2\)\}\)\}\)/);
    });

    test('every context and label the alert jumps to exists', () => {
      const plan = pbx.renderDialplan(2);
      for (const name of ['e911-alert-2', 'e911-say-2']) {
        const ctx = context(plan, name);
        for (const [, target] of ctx.matchAll(/Gosub\(([a-z0-9-]+),/g)) {
          assert.ok(plan.includes(`[${target}]`), `${name} calls into ${target}, which is not written`);
        }
        for (const [, label] of ctx.matchAll(/\?([a-z]+)\)/g)) {
          assert.match(ctx, new RegExp(`same => n\\(${label}\\),`), `${name} jumps to a label ${label} it does not have`);
        }
      }
    });

    test('an app on the alert line is woken and rung the way the line itself rings it', async () => {
      const push = await import('../src/services/push-provider.js');
      process.env.PUSH_PROVIDER = 'simulated';
      push.resetPushDrivers();
      db.prepare(
        `INSERT INTO devices (id,tenant_id,extension_id,label,kind,sip_username,sip_password,status) VALUES (202,2,21,'Lobby app','mobile','birch-app','pw','active')`,
      ).run();
      try {
        // Beside a desk phone: the desk phone rings at once, the app through
        // the leg that waits for it to wake.
        let plan = pbx.renderDialplan(2);
        let ring = context(plan, 'e911-alert-2');
        assert.match(ring, /^ same => n,Gosub\(mobwake-2,100,1\)\n same => n,Dial\(PJSIP\/birch-100&Local\/202@mobleg-2,25,b\(redirpre-2\^s\^1\)\)$/m);
        assert.match(context(plan, 'mobwake-2'), /^exten => 100,1,/m);
        assert.match(context(plan, 'mobleg-2'), /^exten => 202,1,/m);
        // On its own: woken first, then dialled.
        db.prepare("UPDATE devices SET status = 'disabled' WHERE id = 201").run();
        plan = pbx.renderDialplan(2);
        ring = context(plan, 'e911-alert-2');
        assert.match(ring, /^ same => n,Gosub\(mobwake-2,100,1\)\n same => n,Dial\(PJSIP\/birch-app,25,b\(redirpre-2\^s\^1\)\)$/m);
        assert.match(context(plan, 'mobwake-2'), /^exten => 100,1,/m);
        // With no way to wake an app there is no wake context to call into.
        delete process.env.PUSH_PROVIDER;
        push.resetPushDrivers();
        plan = pbx.renderDialplan(2);
        assert.equal(context(plan, 'mobwake-2'), null);
        assert.doesNotMatch(context(plan, 'e911-alert-2'), /Gosub\(/);
      } finally {
        delete process.env.PUSH_PROVIDER;
        push.resetPushDrivers();
        db.prepare('DELETE FROM devices WHERE id = 202').run();
        db.prepare("UPDATE devices SET status = 'active' WHERE id = 201").run();
      }
    });

    test('the alert is its own call: nothing on the emergency call waits for it', () => {
      const lines = block(pbx.renderDialplan(2), '911');
      assert.ok(!lines.some((l) => /Originate|e911-alert|e911-say|Wait\(|Playback/.test(l)), lines.join('\n'));
    });

    test('says whether it was answered, whichever path placed it', () => {
      const plan = pbx.renderDialplan(2);
      assert.match(
        context(plan, 'e911-say-2'),
        /Answer\(\)\n same => n,UserEvent\(EmergencyAlert,ETenant: 2,EKind: 911,EId: \$\{FILTER\(-A-Za-z0-9\._,\$\{CUT\(EXTEN,\*,3\)\}\)\},EResult: ANSWER\)/,
      );
      assert.match(
        context(plan, 'e911-alert-2'),
        /Dial\(PJSIP\/birch-100,25,b\(redirpre-2\^s\^1\)\)\n same => n,UserEvent\(EmergencyAlert,ETenant: 2,EKind: 911,EId: \S+,EResult: \$\{DIALSTATUS\}\)/,
      );
    });

    test('a target that is not a line with a phone on it rings nothing, and says so', () => {
      const cases = [
        ['555', /there is no extension 555 on the account/],
        // The alert is a call the switch places. Aimed at 911 it would be a
        // second emergency call.
        ['911', /911 is 911 emergency calling, not an extension/],
        ['933', /not an extension/],
      ];
      for (const [target, why] of cases) {
        db.prepare('UPDATE tenants SET emergency_notify = ? WHERE id = 2').run(target);
        const plan = pbx.renderDialplan(2);
        const ring = context(plan, 'e911-alert-2');
        assert.ok(ring, `${target}: the script still dials here, so the context has to exist`);
        assert.doesNotMatch(ring, /Dial\(/, `${target} is dialled`);
        assert.match(ring, why);
        assert.match(lib.noticeState({ id: 2, emergency_notify: target }).problem, why);
      }
      db.prepare("UPDATE devices SET status = 'disabled' WHERE id = 201").run();
      db.prepare("UPDATE tenants SET emergency_notify = '100' WHERE id = 2").run();
      assert.match(lib.noticeState({ id: 2, emergency_notify: '100' }).problem, /extension 100 has no phone on it that rings/);
      assert.doesNotMatch(context(pbx.renderDialplan(2), 'e911-alert-2'), /Dial\(/);
      db.prepare("UPDATE devices SET status = 'active' WHERE id = 201").run();
    });

    test('an email target writes no alert context at all', () => {
      assert.equal(context(pbx.renderDialplan(1), 'e911-alert-1'), null);
      assert.equal(context(pbx.renderDialplan(3), 'e911-alert-3'), null);
    });

    test('the portal asks the switch for the same call the script does', async () => {
      const driver = new pbx.AmiDriver({ host: '127.0.0.1', port: 9, username: 'u', password: 'p', reconnect: false });
      const asked = [];
      driver.client.action = async (fields) => {
        asked.push(fields);
        return { Response: 'Success', Message: 'Originate successfully queued' };
      };
      try {
        // As the manager interface delivers it.
        driver.client.emit('event', {
          Event: 'UserEvent', UserEvent: 'EmergencyCall', ETenant: '2', EKind: '911', EEndpoint: 'birch-1001',
          EExten: '1001', EName: 'Birch - Sam', ELocation: 'UNREGISTERED', EId: '1733650000.77',
        });
        const row = await until(() => rows(2).find((r) => r.notify_status), 'the call to be recorded');
        assert.equal(row.notify_path, 'extension');
        assert.equal(row.notify_target, '100');
        assert.equal(row.notify_status, 'ringing');
        assert.equal(asked.length, 1);
        assert.deepEqual(
          { ...asked[0] },
          {
            Action: 'Originate',
            Channel: 'Local/911*1001*1733650000.77@e911-alert-2',
            Context: 'e911-say-2',
            Exten: '911*1001*1733650000.77',
            Priority: 1,
            Timeout: 60000,
            // Asynchronous: a manager session that waits for a phone to be
            // answered delivers no other event until it is.
            Async: 'true',
          },
        );
        // And the announcement end reports back.
        driver.client.emit('event', {
          Event: 'UserEvent', UserEvent: 'EmergencyAlert', ETenant: '2', EKind: '911', EId: '1733650000.77', EResult: 'ANSWER',
        });
        await until(() => rows(2)[0].notify_status === 'answered', 'the answer to be recorded');
        // The alert's own legs are not calls anybody made: a record of one
        // is neither filed in the account's history nor counted as lost.
        for (const ctx of ['e911-alert-2', 'e911-say-2']) {
          driver.client.emit('event', {
            Event: 'Cdr', AccountCode: '', Source: '1001', Destination: '911*1001*1733650000.77',
            DestinationContext: ctx, Channel: 'Local/911*1001*1733650000.77@e911-alert-2-00000001;2',
            Duration: '12', BillableSeconds: '9', Disposition: 'ANSWERED', UniqueID: '1733650000.78',
          });
        }
        assert.equal(driver.cdrsUnattributed, 0);
        assert.equal(db.prepare('SELECT count(*) AS n FROM cdrs').get().n, 0);
      } finally {
        driver.client.close();
      }
    });

    test('a call name carries nothing but digits and an id', () => {
      assert.equal(pbx.alertExten({ kind: '911', from: '1001', uniqueid: '1733650000.42' }), '911*1001*1733650000.42');
      assert.equal(pbx.alertExten({ kind: '933', from: '', uniqueid: 'pbx1-17.3' }), '933**pbx1-17.3');
      assert.equal(
        pbx.alertExten({ kind: 'x', from: '10@evil/n', uniqueid: '1.2@default\r\nApplication: System' }),
        '911*10*1.2defaultApplicationSystem',
      );
    });
  });

  // ---------------------------------------------------------- the handler ---

  describe('when the event arrives', () => {
    test('the notice is emailed to the account\'s address and the call is recorded', async () => {
      const out = await notice.recordEmergencyCall(event());
      assert.equal(out.recorded, true, JSON.stringify(out));
      assert.equal(out.status, 'sent');

      assert.equal(smtp.state.accepted.length, 1);
      const mail = smtp.state.accepted[0];
      assert.deepEqual(mail.to, ['frontdesk@acme.example']);
      assert.match(header(mail.raw, 'Subject'), /^911 CALL PLACED from extension 1001 \(Dana O'Brien\)$/);

      const [row] = rows(1);
      assert.equal(row.kind, '911');
      assert.equal(row.extension, '1001');
      assert.equal(row.device_label, 'Desk phone');
      assert.equal(row.device_id, 100);
      assert.equal(row.caller_name, "Dana O'Brien");
      assert.equal(row.caller_id, 'Acme - Dana');
      assert.equal(row.location, '1 Main St Suite 2 Columbus OH 43215');
      assert.equal(row.notify_target, 'frontdesk@acme.example');
      assert.equal(row.notify_path, 'email');
      assert.equal(row.notify_status, 'sent');
      assert.equal(row.notify_error, '');
      assert.equal(row.operator_alerted_at, null);
    });

    test('it says who, which extension and phone, where, and when in the account\'s own time', () => {
      const call = {
        kind: '911', at: '2026-12-08 20:14:05', extension: '1001', device_label: 'Desk phone',
        caller_name: "Dana O'Brien", caller_id: 'Acme - Dana', location: '1 Main St Suite 2 Columbus OH 43215',
      };
      const tenant = db.prepare('SELECT * FROM tenants WHERE id = 1').get();
      const mail = notice.composeNotice(tenant, call);
      // 20:14 UTC is 2:14 in the afternoon in Chicago, in winter.
      assert.equal(notice.whenIn(call.at, 'America/Chicago'), 'Tue, Dec 8, 2026, 2:14:05 PM CST');
      for (const body of [mail.text, mail.html.replace(/&#39;/g, "'")]) {
        for (const fact of ["Dana O'Brien", '1001', 'Desk phone', '1 Main St Suite 2 Columbus OH 43215', 'Tue, Dec 8, 2026, 2:14:05 PM CST']) {
          assert.ok(body.includes(fact), `the notice does not say ${fact}`);
        }
        assert.match(body, /meet the responders/);
        // Which path sent it, so a second message from the switch reads as
        // the same call.
        assert.match(body, /Sent by the phone system portal/);
        assert.match(body, /about this same call, not another one/);
      }
      assert.ok(mail.html.includes('#b91c1c'), 'a 911 notice is not set in the critical tone');
      // A zone nobody has heard of is not a reason to send nothing.
      assert.match(notice.whenIn(call.at, 'Mars/Olympus'), /2026/);
    });

    test('a phone with no registered location says so, loudly', async () => {
      await notice.recordEmergencyCall(event({ location: 'UNREGISTERED' }));
      const tenant = db.prepare('SELECT * FROM tenants WHERE id = 1').get();
      const mail = notice.composeNotice(tenant, rows(1)[0]);
      assert.match(mail.text, /NO REGISTERED LOCATION/);
      assert.match(mail.text, /no address went to the 911 centre/);
    });

    test('933 goes through the same path, marked as a test at every step', async () => {
      const out = await notice.recordEmergencyCall(event({ kind: '933' }));
      assert.equal(out.status, 'sent');
      assert.equal(rows(1)[0].kind, '933');
      const subject = header(smtp.state.accepted[0].raw, 'Subject');
      assert.match(subject, /^TEST ONLY: /);
      assert.match(subject, /933 was dialled, not 911/);
      assert.doesNotMatch(subject, /911 CALL PLACED/);
      const tenant = db.prepare('SELECT * FROM tenants WHERE id = 1').get();
      const mail = notice.composeNotice(tenant, rows(1)[0]);
      assert.match(mail.text, /^THIS IS A TEST\./);
      assert.doesNotMatch(mail.text, /meet the responders/);
      assert.match(mail.html, /Test only/);
    });

    test('anything that is not 933 is treated as the real thing', async () => {
      await notice.recordEmergencyCall(event({ kind: '933\n911' }));
      await notice.recordEmergencyCall(event({ kind: '' }));
      assert.deepEqual(rows(1).map((r) => r.kind), ['911', '911']);
    });

    test('a mail server that refuses the notice is recorded, and the operator is told', async () => {
      smtp.state.refuse.add('frontdesk@acme.example');
      const out = await notice.recordEmergencyCall(event());
      assert.equal(out.recorded, true);
      assert.equal(out.status, 'failed');

      const [row] = rows(1);
      assert.equal(row.notify_status, 'failed');
      assert.match(row.notify_error, /no such mailbox here|rejected/i);
      assert.ok(row.operator_alerted_at, 'the operator was not told');
      assert.equal(row.operator_alert_error, '');

      // The reseller and the platform, as for an outbound ceiling.
      assert.equal(smtp.state.accepted.length, 1);
      const mail = smtp.state.accepted[0];
      assert.deepEqual([...mail.to].sort(), ['ops@skyway.example.com', 'support@reseller.example.com']);
      assert.equal(header(mail.raw, 'Subject'), 'Acme: 911 was dialled and nobody on site was told');
    });

    test('an account with no target is recorded, and the operator is told which account', async () => {
      const out = await notice.recordEmergencyCall(event({ tenantId: 3, endpoint: 'cedar-1001' }));
      assert.equal(out.status, 'no_target');
      const [row] = rows(3);
      assert.equal(row.notify_path, 'none');
      assert.equal(row.notify_status, 'no_target');
      assert.match(row.notify_error, /No on-site alert is set/);
      assert.ok(row.operator_alerted_at);
      assert.equal(smtp.state.accepted.length, 1);
      assert.equal(header(smtp.state.accepted[0].raw, 'Subject'), 'Cedar: 911 was dialled and nobody on site was told');

      const gap = templates.emergencyNoticeGapEmail({
        account: 'Cedar', tenantId: 3, extension: '1001', path: 'none', reason: row.notify_error,
        fix: lib.noticeState({ id: 3, emergency_notify: '' }).fix, when: 'now', location: 'UNREGISTERED', registered: false,
      });
      assert.match(gap.text, /Nothing: the account has no alert target/);
      assert.match(gap.text, /To fix it: Open Emergency \(E911\)/);
      assert.match(gap.text, /dial 933/);
      // Not held up by the notice -- which is all this message can know. It
      // used to say the call "went to the carrier", and on the first
      // production server it had not.
      assert.match(gap.text, /The call itself was not held up by this/);
      assert.doesNotMatch(gap.text, /went to the carrier/);
    });

    test('a test session does not flood the operator, and does not use up a real call\'s alert', async () => {
      for (let i = 0; i < 6; i++) await notice.recordEmergencyCall(event({ tenantId: 3, kind: '933', endpoint: 'cedar-1001' }));
      assert.equal(rows(3).length, 6, 'tests were dropped rather than recorded');
      assert.equal(rows(3).filter((r) => r.operator_alerted_at).length, 1, 'more than one email for one test session');
      assert.equal(smtp.state.accepted.length, 1);
      assert.match(header(smtp.state.accepted[0].raw, 'Subject'), /^TEST \(933\): Cedar has no working on-site 911 notice$/);

      // A real call inside the tests' cooldown is still owed its own.
      const real = await notice.recordEmergencyCall(event({ tenantId: 3, endpoint: 'cedar-1001' }));
      assert.equal(real.operator.alerted, true, JSON.stringify(real));
      // And a second real one inside that cooldown is recorded, not emailed.
      const again = await notice.recordEmergencyCall(event({ tenantId: 3, endpoint: 'cedar-1001' }));
      assert.equal(again.operator.alerted, false);
      assert.match(again.operator.reason, /cooldown/);
      assert.equal(smtp.state.accepted.length, 2);

      // The cooldown expiring lets the next one through.
      db.prepare(`UPDATE emergency_calls SET operator_alerted_at = datetime('now', '-2 hours') WHERE operator_alerted_at IS NOT NULL`).run();
      const later = await notice.recordEmergencyCall(event({ tenantId: 3, endpoint: 'cedar-1001' }));
      assert.equal(later.operator.alerted, true);
    });

    test('another account is not silenced by the first one being reported', async () => {
      await notice.recordEmergencyCall(event({ tenantId: 3, endpoint: 'cedar-1001' }));
      db.prepare("UPDATE tenants SET emergency_notify = '' WHERE id = 1").run();
      const other = await notice.recordEmergencyCall(event());
      db.prepare("UPDATE tenants SET emergency_notify = 'frontdesk@acme.example' WHERE id = 1").run();
      assert.equal(other.operator.alerted, true, JSON.stringify(other));
    });

    test('an operator alert that could not be sent does not start the cooldown', async () => {
      smtp.state.down = true;
      const first = await notice.recordEmergencyCall(event({ tenantId: 3, endpoint: 'cedar-1001' }));
      assert.equal(first.recorded, true);
      assert.equal(first.operator.alerted, false);
      const [row] = rows(3);
      assert.equal(row.operator_alerted_at, null);
      assert.ok(row.operator_alert_error, 'the failure to tell the operator was not written down');
      smtp.state.down = false;
      const next = await notice.recordEmergencyCall(event({ tenantId: 3, endpoint: 'cedar-1001' }));
      assert.equal(next.operator.alerted, true);
    });

    test('no mail transport at all is a failure that is recorded, not an exception', async () => {
      process.env.MAIL_DRIVER = 'none';
      try {
        const out = await notice.recordEmergencyCall(event());
        assert.equal(out.recorded, true);
        assert.equal(out.status, 'failed');
        assert.match(rows(1)[0].notify_error, /No mail transport is configured/);
        assert.match(rows(1)[0].operator_alert_error, /No mail transport is configured/);
      } finally {
        process.env.MAIL_DRIVER = 'smtp';
      }
    });

    test('the same call arriving twice sends one notice', async () => {
      const e = event();
      await notice.recordEmergencyCall(e);
      const again = await notice.recordEmergencyCall(e);
      assert.equal(again.recorded, false);
      assert.match(again.reason, /already recorded/);
      assert.equal(rows(1).length, 1);
      assert.equal(smtp.state.accepted.length, 1);
    });

    test('hostile values cannot break the record or the email', async () => {
      db.prepare('UPDATE users SET name = ? WHERE id = 5').run('Eve\r\nBcc: evil@example.com');
      const out = await notice.recordEmergencyCall(
        event({
          name: 'Acme "HQ", <script>alert(1)</script>\r\nBcc: evil@example.com',
          location: '1 Main St,\nETenant: 3\r\nSubject: nothing happened',
          extension: '1001\r\nX: y',
          uniqueid: '17.5\r\nAction: Logoff',
        }),
      );
      db.prepare('UPDATE users SET name = ? WHERE id = 5').run("Dana O'Brien");
      assert.equal(out.status, 'sent', JSON.stringify(out));

      const [row] = rows(1);
      for (const column of ['caller_name', 'caller_id', 'location', 'extension', 'uniqueid']) {
        assert.doesNotMatch(row[column], /[\r\n]/, `${column} carries a line break`);
      }
      assert.equal(row.tenant_id, 1);
      assert.equal(row.uniqueid, '17.5ActionLogoff');

      const mail = smtp.state.accepted[0];
      // One recipient, the one the account named; no header came from a value.
      assert.deepEqual(mail.to, ['frontdesk@acme.example']);
      assert.doesNotMatch(mail.raw.split('\r\n\r\n')[0], /^Bcc:/im);
      assert.match(header(mail.raw, 'Subject'), /^911 CALL PLACED from extension 1001 \(Eve Bcc: evil@example\.com\)$/);
      const tenant = db.prepare('SELECT * FROM tenants WHERE id = 1').get();
      const composed = notice.composeNotice(tenant, row);
      assert.doesNotMatch(composed.html, /<script>/);
      assert.match(composed.html, /&lt;script&gt;/);
    });

    test('an event that names no account, or one that does not exist, is dropped without a throw', async () => {
      for (const tenantId of [NaN, 0, -1, 999, '1\n2']) {
        const out = await notice.recordEmergencyCall(event({ tenantId }));
        assert.equal(out.recorded, false, String(tenantId));
      }
      assert.equal(db.prepare('SELECT count(*) AS n FROM emergency_calls').get().n, 0);
      assert.equal((await notice.recordEmergencyCall(null)).recorded, false);
    });

    test('the phone is identified from what the switch really sends, by an older dialplan with no hyphen in it too', async () => {
      // What a list ending in a dash does: every SIP username on the platform
      // has a hyphen, and none arrived. The hyphen comes first now.
      assert.equal(asteriskFilter('A-Za-z0-9 .#/@+_-', 'acme-1001'), 'acme1001');
      assert.equal(asteriskFilter('-A-Za-z0-9 .#/@+_', 'acme-1001'), 'acme-1001');
      assert.equal(asteriskFilter('-A-Za-z0-9 .#/@+_', 'a_b c,d:e"f'), 'a_b cdef');
      assert.equal(asteriskFilter('0-9', 'x100-'), '100');
      assert.equal(asteriskFilter('a\\-z', 'a-mz'), 'a-z');

      // The call as the switch runs it, handed over by the manager interface.
      assert.equal(raisedBy(pbx.renderDialplan(1), 1, 'acme-1001').EEndpoint, 'acme-1001');
      const raised = raisedBy(OLDER(pbx.renderDialplan(1)), 1, 'acme-1001');
      assert.equal(raised.EEndpoint, 'acme1001', 'the test is not filtering the way the switch does');
      assert.equal(raised.EDevice, '100');
      assert.equal(raised.ETenant, '1');
      assert.equal(raised.EKind, '911');

      // A second phone whose name is the same once the hyphens are gone. The
      // name now fits two phones and is not guessed at (see the test below),
      // so the only thing left that can name the phone is its id -- and this
      // fails if the manager interface ever stops passing the id through.
      // Without it the name alone found the phone, and the id went unproved.
      db.prepare(
        `INSERT INTO devices (id,tenant_id,extension_id,label,kind,sip_username,sip_password,status) VALUES (101,1,10,'Other phone','desk_phone','acme-10-01','pw','active')`,
      ).run();
      try {
        const row = await delivered(1, raised);
        assert.equal(row.device_id, 100);
        assert.equal(row.device_label, 'Desk phone');
        assert.equal(row.caller_name, "Dana O'Brien");
        assert.equal(row.extension, '1001');
        // Recorded under the phone's real name, which can be found in a log.
        assert.equal(row.endpoint, 'acme-1001');
        assert.equal(row.notify_status, 'sent');
        const mail = smtp.state.accepted[0];
        assert.match(header(mail.raw, 'Subject'), /^911 CALL PLACED from extension 1001 \(Dana O'Brien\)$/);
        assert.match(mail.raw, /Desk phone/);
      } finally {
        db.prepare('DELETE FROM devices WHERE id = 101').run();
      }
    });

    test('a switch still running a dialplan from before the id was sent has its phone found by name', async () => {
      // No id, and the name as the filter leaves it.
      await notice.recordEmergencyCall(event({ endpoint: 'acme1001' }));
      const [row] = rows(1);
      assert.equal(row.device_id, 100);
      assert.equal(row.device_label, 'Desk phone');
      assert.equal(row.caller_name, "Dana O'Brien");
      assert.equal(row.endpoint, 'acme-1001');
    });

    test('a name that fits two phones is not guessed at', async () => {
      db.prepare(
        `INSERT INTO devices (id,tenant_id,extension_id,label,kind,sip_username,sip_password,status) VALUES (101,1,10,'Other phone','desk_phone','acme-10-01','pw','active')`,
      ).run();
      try {
        await notice.recordEmergencyCall(event({ endpoint: 'acme1001', extension: '1001' }));
        const [row] = rows(1);
        assert.equal(row.device_id, null);
        assert.equal(row.device_label, '');
        assert.equal(row.caller_name, '');
        assert.equal(row.extension, '1001');
        assert.equal(row.endpoint, 'acme1001');
        // With the id there is nothing to guess.
        await notice.recordEmergencyCall(event({ endpoint: 'acme1001', deviceId: '101' }));
        assert.equal(rows(1)[1].device_label, 'Other phone');
      } finally {
        db.prepare('DELETE FROM devices WHERE id = 101').run();
      }
    });

    test('an id that is another account\'s phone, or not an id at all, names nobody', async () => {
      // 200 is Birch's phone. The account on the event is Acme.
      for (const deviceId of ['200', '100 OR 1=1', '-100', '1e2', '999999999999999999999', '\r\nETenant: 2']) {
        db.prepare('DELETE FROM emergency_calls').run();
        const out = await notice.recordEmergencyCall(event({ endpoint: 'handmade', deviceId }));
        assert.equal(out.recorded, true, deviceId);
        const [row] = rows(1);
        assert.equal(row.device_id, null, deviceId);
        assert.equal(row.device_label, '', deviceId);
        assert.equal(row.tenant_id, 1);
      }
      // And a wrong id does not stop the name from finding the phone.
      db.prepare('DELETE FROM emergency_calls').run();
      await notice.recordEmergencyCall(event({ deviceId: '200' }));
      assert.equal(rows(1)[0].device_id, 100);
    });

    test('a phone the portal does not know is still recorded, by what the switch reported', async () => {
      await notice.recordEmergencyCall(event({ endpoint: 'handmade', extension: '4455' }));
      const [row] = rows(1);
      assert.equal(row.device_id, null);
      assert.equal(row.extension, '4455');
      assert.equal(row.endpoint, 'handmade');
      assert.equal(row.notify_status, 'sent');
    });
  });

  // ------------------------------------------- the name and the address ---

  /*
   * The event's filter takes hyphens, commas, apostrophes and accents out of
   * everything, so the notice used to tell the people on site that the call
   * came from "3711 30th Ave Suite 2B" when the address on file, and the one
   * the 911 centre has, is "37-11 30th Ave, Suite 2-B". The notice now takes
   * the text from the portal's own record of the phone -- but only when that
   * record is what the switch sent, because the switch can be a sync behind.
   * Every call here is raised the way the switch raises it, from a dialplan
   * the generator wrote, so the filtering is the real one.
   */
  describe('the name and the address on the notice', () => {
    const ADDRESS = '37-11 30th Ave, Suite 2-B, Astoria, NY, 11103';
    const AS_THE_SWITCH_SENDS_IT = '37-11 30th Ave Suite 2-B Astoria NY 11103';
    const AS_AN_OLDER_DIALPLAN_DID = '3711 30th Ave Suite 2B Astoria NY 11103';
    const NAME = 'Acme - Ana-Mar\u00eda Pe\u00f1a';
    const onFile = (columns) => {
      const names = Object.keys(columns);
      db.prepare(`UPDATE e911_locations SET ${names.map((n) => `${n} = ?`).join(', ')} WHERE device_id = 110`).run(
        ...names.map((n) => columns[n]),
      );
    };
    const REGISTERED = { provider_endpoint_id: 'ep110', sip_from_id: 'from110', sip_geolocation_id: 'geo110' };
    const NOT_REGISTERED = { provider_endpoint_id: '', sip_from_id: '', sip_geolocation_id: '' };

    before(() => {
      db.prepare(
        `INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id,account_kind) VALUES (6,'ana@acme.example',?,'x','customer_user',1,1,'portal')`,
      ).run('Ana-Mar\u00eda Pe\u00f1a');
      db.prepare('INSERT INTO extensions (id,tenant_id,number,display_name,user_id) VALUES (11,1,?,?,6)').run('1002', 'Ana');
      db.prepare(
        `INSERT INTO devices (id,tenant_id,extension_id,user_id,label,kind,sip_username,sip_password,status) VALUES (110,1,11,6,'Annex phone','desk_phone','acme-1002','pw','active')`,
      ).run();
      db.prepare(
        `INSERT INTO e911_locations (tenant_id, device_id, caller_name, street, unit, city, state, postal_code, status, provider)
         VALUES (1, 110, '', '', '', 'Astoria', 'NY', '11103', 'verified', 'telnyx')`,
      ).run();
    });
    beforeEach(() => onFile({ caller_name: '', street: '37-11 30th Ave', unit: 'Suite 2-B', ...REGISTERED }));
    after(() => {
      db.prepare('DELETE FROM e911_locations WHERE device_id = 110').run();
      db.prepare('DELETE FROM devices WHERE id = 110').run();
      db.prepare('DELETE FROM extensions WHERE id = 11').run();
      db.prepare('DELETE FROM users WHERE id = 6').run();
    });

    test('hyphens, commas, an apostrophe and an accent reach the people on site as they were registered', async () => {
      const raised = raisedBy(pbx.renderDialplan(1), 1, 'acme-1002');
      // What the switch sends, which is all the notice used to have.
      assert.equal(raised.ELocation, AS_THE_SWITCH_SENDS_IT, 'the test is not filtering the way the switch does');
      assert.equal(raised.EName, 'Acme - Ana-Mara Pea');
      assert.equal(raised.EDevice, '110');

      // The same call from a switch that has not had its new dialplan yet.
      const older = raisedBy(OLDER(pbx.renderDialplan(1)), 1, 'acme-1002');
      assert.equal(older.ELocation, AS_AN_OLDER_DIALPLAN_DID);
      assert.equal(older.EName, 'Acme  AnaMara Pea');
      const before = await delivered(1, older);
      assert.deepEqual([before.device_id, before.location, before.caller_id], [110, ADDRESS, NAME]);
      smtp.state.accepted.length = 0;
      db.prepare('DELETE FROM emergency_calls WHERE id = ?').run(before.id);

      const row = await delivered(1, raised);
      assert.equal(row.device_id, 110);
      assert.equal(row.location, ADDRESS);
      assert.equal(row.caller_id, NAME);
      assert.equal(row.notify_status, 'sent');

      // In the email that was sent, both halves of it.
      const mail = bodies(smtp.state.accepted[0].raw);
      assert.equal(mail.split(ADDRESS).length - 1 >= 2, true, `the email does not carry the address as registered:\n${mail}`);
      assert.ok(mail.includes(`Name sent to 911: ${NAME}`), mail);
      assert.ok(!mail.includes(AS_THE_SWITCH_SENDS_IT), 'the email carries the address without its commas');

      // And in what the Emergency page is given.
      const [shown] = notice.recentEmergencyCalls(1);
      assert.equal(shown.location, ADDRESS);
      assert.equal(shown.caller_id, NAME);

      // A name somebody typed, with an apostrophe, an ampersand, a comma, and
      // the two things the dialplan itself changes on the way: parentheses
      // become spaces, and one program name is broken at its underscore.
      const typed = "O'Brien-Smith & Sons, Inc. (MONITOR_EXEC)";
      onFile({ caller_name: typed });
      const again = raisedBy(pbx.renderDialplan(1), 1, 'acme-1002');
      assert.equal(again.EName, 'OBrien-Smith  Sons Inc. MONITOR EXEC');
      const second = await delivered(1, again);
      assert.equal(second.caller_id, typed);
      assert.equal(second.location, ADDRESS);
      const composed = notice.composeNotice(db.prepare('SELECT * FROM tenants WHERE id = 1').get(), second);
      assert.ok(composed.text.includes(typed));
      assert.ok(composed.html.includes('O&#39;Brien-Smith &amp; Sons, Inc. (MONITOR_EXEC)'), 'the name is not escaped in the HTML half');
    });

    test('text that would break a dialplan line is shown as it is on file, and still breaks nothing', async () => {
      // The fixture phone: a name and an address with a quote, a comma, a
      // colon, a semicolon and parentheses in them.
      const row = await delivered(1, raisedBy(pbx.renderDialplan(1), 1, 'acme-1001'));
      assert.equal(row.tenant_id, 1);
      assert.equal(row.kind, '911');
      assert.equal(row.device_id, 100);
      assert.equal(row.caller_id, 'Dana "D" O\'Brien,ETenant: 2');
      assert.equal(row.location, '1 Main St,EKind: 933, Suite 2;Hangup(), Columbus, OH, 43215');
      assert.equal(smtp.state.accepted.length, 1);
      assert.deepEqual(smtp.state.accepted[0].to, ['frontdesk@acme.example']);
      const composed = notice.composeNotice(db.prepare('SELECT * FROM tenants WHERE id = 1').get(), row);
      assert.ok(composed.html.includes('Dana &quot;D&quot; O&#39;Brien,ETenant: 2'), 'the name is not escaped in the HTML half');
    });

    test('an address changed since the switch was given its dialplan is not shown as the one the call carried', async () => {
      const plan = pbx.renderDialplan(1);

      // Registered again somewhere else, and the switch not yet told.
      onFile({ street: '40-02 Broadway' });
      let row = await delivered(1, raisedBy(plan, 1, 'acme-1002'));
      assert.equal(row.location, AS_THE_SWITCH_SENDS_IT, 'the notice shows an address the call did not carry');
      // The name did not change, and is judged on its own.
      assert.equal(row.caller_id, NAME);

      // Saved and not registered again: the portal clears the registration at
      // once, the switch goes on sending the old address until its next sync.
      // The call carried an address, and the notice must not say it had none.
      onFile({ street: '40-02 Broadway', ...NOT_REGISTERED });
      row = await delivered(1, raisedBy(plan, 1, 'acme-1002'));
      assert.equal(row.location, AS_THE_SWITCH_SENDS_IT);
      assert.equal(row.caller_id, 'Acme - Ana-Mara Pea', 'the notice shows a name the call did not carry');
      const composed = notice.composeNotice(db.prepare('SELECT * FROM tenants WHERE id = 1').get(), row);
      assert.doesNotMatch(composed.text, /NO REGISTERED LOCATION/);

      // The name changed and the address did not.
      onFile({ street: '37-11 30th Ave', caller_name: 'Somebody Else', ...REGISTERED });
      row = await delivered(1, raisedBy(plan, 1, 'acme-1002'));
      assert.equal(row.caller_id, 'Acme - Ana-Mara Pea');
      assert.equal(row.location, ADDRESS);
    });

    test('a call the switch sent with no address stays unregistered, whatever is on file now', async () => {
      onFile(NOT_REGISTERED);
      const plan = pbx.renderDialplan(1);
      const raised = () => raisedBy(plan, 1, 'acme-1002');
      assert.equal(raised().ELocation, 'UNREGISTERED');
      assert.equal(raised().EName, 'Acme - LOCATION UNKNOWN');

      // The portal agrees with the switch: nothing registered. The name is
      // the one the switch was given, hyphen and all.
      let row = await delivered(1, raised());
      assert.equal(row.location, 'UNREGISTERED');
      assert.equal(row.caller_id, 'Acme - LOCATION UNKNOWN');

      // Registered since, and the switch not yet told. The call went out with
      // no address, and that is what the people on site have to be told.
      onFile(REGISTERED);
      row = await delivered(1, raised());
      assert.equal(row.location, 'UNREGISTERED');
      assert.equal(row.caller_id, 'Acme - LOCATION UNKNOWN');
      const composed = notice.composeNotice(db.prepare('SELECT * FROM tenants WHERE id = 1').get(), row);
      assert.match(composed.text, /NO REGISTERED LOCATION/);
      assert.ok(!composed.text.includes('37-11'), 'an address the call did not carry is on the notice');

      // And an event with no location on it at all.
      await notice.recordEmergencyCall(event({ endpoint: 'acme1002', deviceId: '110', location: '' }));
      assert.equal(rows(1).at(-1).location, 'UNREGISTERED');
    });

    test('a phone the portal cannot name is shown as the switch reported it, and another account\'s record is never read', async () => {
      const reported = { name: 'Acme - Ana-Mara Pea', location: AS_THE_SWITCH_SENDS_IT };

      // No id, and a name that is nobody's.
      await notice.recordEmergencyCall(event({ endpoint: 'handmade', ...reported }));
      let [row] = rows(1);
      assert.equal(row.device_id, null);
      assert.equal(row.location, AS_THE_SWITCH_SENDS_IT);
      assert.equal(row.caller_id, 'Acme - Ana-Mara Pea');

      // Cedar's event carrying the id of Acme's phone, and text that matches
      // that phone's record letter for letter. The id is not Cedar's, so the
      // record is not looked at and nothing of Acme's is printed.
      await notice.recordEmergencyCall(event({ tenantId: 3, endpoint: 'handmade', deviceId: '110', ...reported }));
      [row] = rows(3);
      assert.equal(row.device_id, null);
      assert.equal(row.device_label, '');
      assert.equal(row.caller_name, '');
      assert.equal(row.location, AS_THE_SWITCH_SENDS_IT);
      assert.equal(row.caller_id, 'Acme - Ana-Mara Pea');

      // The same text with the right account on it is the phone's own.
      db.prepare('DELETE FROM emergency_calls').run();
      await notice.recordEmergencyCall(event({ endpoint: 'acme1002', deviceId: '110', ...reported }));
      assert.equal(rows(1)[0].location, ADDRESS);
    });

    test('a record that cannot be read costs the notice nothing', async () => {
      const raised = raisedBy(pbx.renderDialplan(1), 1, 'acme-1002');
      db.exec('ALTER TABLE e911_locations RENAME TO e911_locations_away');
      let row;
      try {
        row = await delivered(1, raised);
      } finally {
        db.exec('ALTER TABLE e911_locations_away RENAME TO e911_locations');
      }
      assert.equal(row.notify_status, 'sent');
      assert.equal(row.device_id, 110);
      assert.equal(row.location, AS_THE_SWITCH_SENDS_IT);
      assert.equal(row.caller_id, 'Acme - Ana-Mara Pea');
      assert.equal(smtp.state.accepted.length, 1);
    });
  });

  describe('when the target is an extension', () => {
    const birch = (over = {}) => event({ tenantId: 2, endpoint: 'birch-1001', name: 'Birch - Sam', location: 'UNREGISTERED', ...over });

    test('the switch is asked to ring it, and the outcome is written when it comes back', async () => {
      const asked = [];
      const e = birch();
      const out = await notice.recordEmergencyCall(e, { ring: async (a) => (asked.push(a), { success: true }) });
      assert.equal(out.status, 'ringing');
      assert.deepEqual(asked, [{ tenantId: 2, kind: '911', from: '1001', uniqueid: e.uniqueid }]);
      assert.equal(smtp.state.accepted.length, 0, 'ringing is not a failure, and nobody is emailed');

      // Rang out: recorded, and left at that.
      await notice.recordAlertOutcome({ tenantId: 2, kind: '911', uniqueid: e.uniqueid, result: 'NOANSWER' });
      assert.equal(rows(2)[0].notify_status, 'unanswered');
      assert.match(rows(2)[0].notify_error, /Extension 100 rang and nobody picked up/);
      assert.equal(smtp.state.accepted.length, 0);

      // Picked up after all, by the other path's call: answered wins.
      await notice.recordAlertOutcome({ tenantId: 2, kind: '911', uniqueid: e.uniqueid, result: 'ANSWER' });
      assert.equal(rows(2)[0].notify_status, 'answered');
      assert.equal(rows(2)[0].notify_error, '');
      // And a stray late result cannot take that away.
      await notice.recordAlertOutcome({ tenantId: 2, kind: '911', uniqueid: e.uniqueid, result: 'CHANUNAVAIL' });
      assert.equal(rows(2)[0].notify_status, 'answered');
    });

    test('nothing ringing at all is a failure, and the operator is told', async () => {
      const e = birch();
      await notice.recordEmergencyCall(e, { ring: async () => ({ success: true }) });
      const out = await notice.recordAlertOutcome({ tenantId: 2, kind: '911', uniqueid: e.uniqueid, result: 'CHANUNAVAIL' });
      assert.equal(out.status, 'failed');
      assert.match(rows(2)[0].notify_error, /Nothing rang on extension 100/);
      assert.equal(smtp.state.accepted.length, 1);
      assert.equal(header(smtp.state.accepted[0].raw, 'Subject'), 'Birch: 911 was dialled and nobody on site was told');
    });

    test('a result that arrives before the switch has finished answering is not lost', async () => {
      // An alert line whose phone is not registered: the alert's call ends
      // at once, and "nothing rang" reaches the portal in the same read of
      // the socket as "queued" -- handled before the request has returned.
      const e = birch();
      let early;
      const out = await notice.recordEmergencyCall(e, {
        ring: async () => {
          early = notice.recordAlertOutcome({ tenantId: 2, kind: '911', uniqueid: e.uniqueid, result: 'CHANUNAVAIL' });
          return { success: true };
        },
      });
      assert.equal((await early).status, 'failed', 'the result was dropped: no row was waiting for it');
      const [row] = rows(2);
      assert.equal(row.notify_path, 'extension');
      assert.equal(row.notify_target, '100');
      assert.equal(row.notify_status, 'failed', 'left saying the phone is ringing when nothing rang');
      assert.match(row.notify_error, /Nothing rang on extension 100/);
      assert.equal(out.status, 'failed');
      // The operator is told, and told once.
      assert.ok(rows(2)[0].operator_alerted_at, 'the operator was not told');
      assert.equal(smtp.state.accepted.length, 1);
      assert.equal(header(smtp.state.accepted[0].raw, 'Subject'), 'Birch: 911 was dialled and nobody on site was told');
    });

    test('the same through the manager interface, with both messages in one read', async () => {
      const driver = new pbx.AmiDriver({ host: '127.0.0.1', port: 9, username: 'u', password: 'p', reconnect: false });
      driver.client.action = async () => {
        // Delivered while the Originate is still being answered.
        driver.client.emit('event', {
          Event: 'UserEvent', UserEvent: 'EmergencyAlert', ETenant: '2', EKind: '911', EId: '1733650000.88', EResult: 'CHANUNAVAIL',
        });
        return { Response: 'Success', Message: 'Originate successfully queued' };
      };
      try {
        driver.client.emit('event', {
          Event: 'UserEvent', UserEvent: 'EmergencyCall', ETenant: '2', EKind: '911', EEndpoint: 'birch1001', EDevice: '200',
          EExten: '1001', EName: 'Birch  Sam', ELocation: 'UNREGISTERED', EId: '1733650000.88',
        });
        await until(() => smtp.state.accepted.length === 1, 'the operator to be told');
        await wait(100);
        const [row] = rows(2);
        assert.equal(row.notify_status, 'failed');
        assert.match(row.notify_error, /Nothing rang on extension 100/);
        assert.equal(row.device_label, 'Sam desk');
        assert.equal(smtp.state.accepted.length, 1, 'told twice about one call');
      } finally {
        driver.client.close();
      }
    });

    test('an answer that arrives that early stands, and so does one that beats a refusal', async () => {
      const answered = (e) => notice.recordAlertOutcome({ tenantId: 2, kind: '911', uniqueid: e.uniqueid, result: 'ANSWER' });
      const first = birch();
      const out = await notice.recordEmergencyCall(first, { ring: async () => (await answered(first), { success: true }) });
      assert.equal(out.status, 'answered');
      assert.equal(rows(2)[0].notify_status, 'answered');

      // The portal's own request refused, the switch's script already
      // through and picked up: somebody heard it, and that is what is kept.
      const second = birch();
      const refused = await notice.recordEmergencyCall(second, {
        ring: async () => (await answered(second), { success: false, message: 'Permission denied' }),
      });
      assert.equal(refused.status, 'answered');
      assert.equal(rows(2)[1].notify_status, 'answered');
      assert.equal(rows(2)[1].notify_error, '');
      assert.equal(smtp.state.accepted.length, 0, 'an answered alert is not a failure');
    });

    test('a refusal is written over the ringing the row began with', async () => {
      const e = birch();
      let during;
      const out = await notice.recordEmergencyCall(e, {
        ring: async () => {
          during = { ...rows(2)[0] };
          return { success: false, message: 'Permission denied' };
        },
      });
      // Marked before the switch was asked, so a result has a row to land on.
      assert.equal(during.notify_path, 'extension');
      assert.equal(during.notify_target, '100');
      assert.equal(during.notify_status, 'ringing');
      assert.equal(out.status, 'failed');
      assert.equal(rows(2)[0].notify_status, 'failed');
      assert.match(rows(2)[0].notify_error, /Permission denied/);
      assert.equal(out.operator.alerted, true);
      assert.equal(smtp.state.accepted.length, 1);
    });

    test('a switch that refuses, a switch that throws, and no switch at all are each a recorded failure', async () => {
      const refused = await notice.recordEmergencyCall(birch(), { ring: async () => ({ success: false, message: 'Permission denied' }) });
      assert.equal(refused.status, 'failed');
      assert.match(refused.error, /Permission denied/);
      const thrown = await notice.recordEmergencyCall(birch(), { ring: async () => { throw new Error('AMI is not connected'); } });
      assert.equal(thrown.status, 'failed');
      assert.match(thrown.error, /AMI is not connected/);
      const none = await notice.recordEmergencyCall(birch());
      assert.equal(none.status, 'failed');
      assert.match(none.error, /no connection to a switch/);
      assert.equal(rows(2).length, 3);
      assert.ok(rows(2).every((r) => r.notify_status === 'failed'));
    });

    test('an extension with nothing to ring is not rung, and says why', async () => {
      db.prepare("UPDATE tenants SET emergency_notify = '555' WHERE id = 2").run();
      const asked = [];
      const out = await notice.recordEmergencyCall(birch(), { ring: async (a) => (asked.push(a), { success: true }) });
      db.prepare("UPDATE tenants SET emergency_notify = '100' WHERE id = 2").run();
      assert.equal(out.status, 'failed');
      assert.match(out.error, /there is no extension 555 on the account/);
      assert.deepEqual(asked, []);
    });

    test('an outcome for a call nobody recorded changes nothing', async () => {
      const out = await notice.recordAlertOutcome({ tenantId: 2, kind: '911', uniqueid: 'nope.1', result: 'ANSWER' });
      assert.equal(out.recorded, false);
      assert.equal((await notice.recordAlertOutcome(null)).recorded, false);
    });
  });

  // ------------------------------------------------- before an emergency ---

  describe('finding the gap before an emergency', () => {
    test('every account with a phone and no working alert is named, with the fix', () => {
      db.prepare("UPDATE tenants SET emergency_notify = '555' WHERE id = 2").run();
      const untold = lib.accountsWithoutNotice();
      db.prepare("UPDATE tenants SET emergency_notify = '100' WHERE id = 2").run();
      assert.deepEqual(untold.map((t) => t.name), ['Birch', 'Cedar']);
      assert.match(untold[0].problem, /rings extension 555, and there is no extension 555/);
      assert.match(untold[1].problem, /no on-site alert is set/);
      for (const t of untold) assert.match(t.fix, /dial 933/);
      // Fixed, it is no longer listed.
      assert.deepEqual(lib.accountsWithoutNotice().map((t) => t.name), ['Cedar']);
    });

    test('an account with no phones, or one that has been cancelled, is not a gap', () => {
      db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (4,1,'Empty','empty','e.x')").run();
      db.prepare("UPDATE tenants SET status = 'cancelled' WHERE id = 3").run();
      const names = lib.accountsWithoutNotice().map((t) => t.name);
      db.prepare("UPDATE tenants SET status = 'active' WHERE id = 3").run();
      db.prepare('DELETE FROM tenants WHERE id = 4').run();
      assert.deepEqual(names, []);
    });

    test('the doctor reports it as a warning, and nothing blocks a phone or a call over it', () => {
      const doctor = fs.readFileSync(path.join(REPO, 'scripts', 'asterisk-doctor.mjs'), 'utf8');
      assert.match(doctor, /const untold = accountsWithoutNotice\(\);/);
      assert.match(doctor, /warn\('On-site 911 alert',/);
      assert.doesNotMatch(doctor, /bad\('On-site 911 alert'/);
      // The dialplan of an account with no target still dials 911.
      assert.match(pbx.renderDialplan(3), /Dial\(PJSIP\/911@telnyx-emergency,,e\)/);
    });

    test('a switch without CUT() or TRYLOCK() is named, and one that could not be asked is not', () => {
      // What `core show function NAME` prints on a switch that has it, and on
      // one that does not.
      const has = (name) => `\n  -= Info about Function '${name}' =- \n\n[Synopsis]\nSomething about strings.\n`;
      const HAS_NOT = 'No function by that name registered.\n';

      assert.deepEqual(lib.alertFunctionsMissing({ CUT: has('CUT'), TRYLOCK: has('TRYLOCK') }), { asked: 2, missing: [] });

      const noLock = lib.alertFunctionsMissing({ CUT: has('CUT'), TRYLOCK: HAS_NOT });
      assert.equal(noLock.asked, 2);
      assert.deepEqual(noLock.missing.map((f) => [f.name, f.module]), [['TRYLOCK', 'func_lock']]);
      assert.match(noLock.missing[0].without, /rings once for the portal and again for the script/);

      const neither = lib.alertFunctionsMissing({ CUT: HAS_NOT, TRYLOCK: HAS_NOT });
      assert.deepEqual(neither.missing.map((f) => [f.name, f.module]), [['CUT', 'func_cut'], ['TRYLOCK', 'func_lock']]);
      assert.match(neither.missing[0].without, /shows "911 CALL" with no extension/);

      // A switch that is stopped, a host with no switch, an answer cut short:
      // none of them is the switch saying it has no such function.
      for (const unanswered of [
        {},
        undefined,
        { CUT: '', TRYLOCK: '' },
        { CUT: 'Unable to connect to remote asterisk (does /var/run/asterisk/asterisk.ctl exist?)', TRYLOCK: null },
        { CUT: 42, TRYLOCK: ['No function by that name registered.'] },
      ]) {
        assert.deepEqual(lib.alertFunctionsMissing(unanswered), { asked: 0, missing: [] });
      }
      // One answered and one not: the one that answered is still reported.
      assert.deepEqual(lib.alertFunctionsMissing({ CUT: HAS_NOT, TRYLOCK: '' }).missing.map((f) => f.name), ['CUT']);

      // The check is about something the generator really writes: the alert
      // contexts use both, and no function besides the ones every dialplan
      // here has always used. A third one added later fails this until the
      // doctor is taught to look for it.
      const plan = pbx.renderDialplan(2);
      const alert = `${context(plan, 'e911-alert-2')}\n${context(plan, 'e911-say-2')}`;
      // Read (${NAME(...)}) or written (Set(NAME(...)=...)).
      const used = [...new Set([...alert.matchAll(/(?:\$\{|Set\()([A-Z_]+)\(/g)].map((m) => m[1]))].sort();
      assert.deepEqual(used, ['CALLERID', 'CDR_PROP', 'CUT', 'FILTER', 'TRYLOCK']);
      assert.deepEqual(lib.ALERT_FUNCTIONS.map((f) => f.name), ['CUT', 'TRYLOCK']);
    });

    test('the doctor asks the switch for both, and only ever warns', () => {
      const doctor = fs.readFileSync(path.join(REPO, 'scripts', 'asterisk-doctor.mjs'), 'utf8');
      assert.match(doctor, /ALERT_FUNCTIONS\.map\(\(f\) => \[f\.name, asteriskCli\(`core show function \$\{f\.name\}`\)\]\)/);
      assert.match(doctor, /if \(functions\.missing\.length\) \{\s+warn\('911 alert functions',/);
      // Never a failure: the alert rings without them, and so does 911.
      assert.doesNotMatch(doctor, /bad\('911 alert functions'/);
      const check = doctor.slice(doctor.indexOf("warn('911 alert functions',"), doctor.indexOf('// Carrier features this server is only simulating.'));
      assert.match(check, /The alert still rings, and the 911 call is not affected/);
      assert.match(check, /sudo asterisk -rx "module load \$\{f\.module\}\.so"/);
      // "All present" is only said when every one of them answered, so a
      // switch that could not be asked gets no line at all.
      assert.match(check, /\} else if \(functions\.asked === ALERT_FUNCTIONS\.length\) \{\s+ok\('911 alert functions',/);
      assert.doesNotMatch(check, /\} else \{/);
    });

    test('the Emergency page shows the calls, and says how to test', () => {
      const page = fs.readFileSync(path.join(REPO, 'web', 'src', 'pages', 'Emergency.tsx'), 'utf8');
      assert.match(page, /\/e911\/calls/);
      assert.match(page, /911 calls and tests/);
      assert.match(page, /enabled: ready && !isPlainUser/);
      assert.match(page, /notify_problem/);
      assert.match(page, />933</);
    });

    test('the recent calls are newest first, with the account\'s own time', async () => {
      await notice.recordEmergencyCall(event({ kind: '933' }));
      await notice.recordEmergencyCall(event());
      const recent = notice.recentEmergencyCalls(1);
      assert.deepEqual(recent.map((r) => [r.kind, r.test]), [['911', false], ['933', true]]);
      assert.match(recent[0].at_local, /C[SD]T$/);
      assert.equal(recent[0].notify_status, 'sent');
      assert.deepEqual(notice.recentEmergencyCalls(3), []);
    });
  });

  // ------------------------------------------------------- the templates ---

  describe('the emails', () => {
    test('both have a sample on the Email templates page', async () => {
      const samples = await import('../src/services/email-samples.js');
      const real = samples.renderSample('e911-notice');
      assert.match(real.subject, /^911 CALL PLACED from extension 1001/);
      const trial = samples.renderSample('e911-notice-test');
      assert.match(trial.subject, /^TEST ONLY/);
      const gap = samples.renderSample('e911-no-notice');
      assert.match(gap.subject, /nobody on site was told/);
      // To the operator, so it speaks as the platform whatever the reseller.
      assert.match(gap.html, />CLOUD<\/span>/);
      for (const s of [real, trial, gap]) {
        assert.ok(s.text.length > 100 && s.html.includes('<!doctype html>'));
      }
    });

    test('the notice carries the account\'s brand when a wholesale reseller is its provider', () => {
      const branded = templates.emergencyNoticeEmail({
        account: 'Acme', extension: '1001', location: 'x', when: 'now',
        brand: { name: 'Northwind Voice', color: '#0f766e', support_email: 'help@nw.example' },
      });
      assert.ok(branded.html.includes('Northwind Voice'));
      assert.ok(branded.html.includes('help@nw.example'));
    });
  });
});

// ------------------------------------------------------- the switch's copy ---

describe("the switch's own alert script", () => {
  let box;
  let bin;
  let log;

  before(() => {
    box = fs.mkdtempSync(path.join(os.tmpdir(), 'e911-script-'));
    bin = path.join(box, 'bin');
    log = path.join(box, 'e911.log');
    fs.mkdirSync(bin);
  });

  beforeEach(() => {
    for (const f of fs.readdirSync(box)) if (f !== 'bin') fs.rmSync(path.join(box, f), { recursive: true, force: true });
    for (const f of fs.readdirSync(bin)) fs.rmSync(path.join(bin, f));
    // Stand-ins that write down what they were asked to do.
    const fake = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    fake('sendmail', `{ printf 'ARGS=%s\\n' "$*"; cat; } > "${box}/mail.tmp" && mv "${box}/mail.tmp" "${box}/mail"`);
    fake('asterisk', `printf '%s\\n' "$@" > "${box}/cli.tmp" && mv "${box}/cli.tmp" "${box}/cli"`);
    fake('logger', `printf '%s\\n' "$*" >> "${box}/syslog"`);
  });

  after(() => fs.rmSync(box, { recursive: true, force: true }));

  const run = (...args) =>
    spawnSync('sh', [SCRIPT, ...args], {
      env: { PATH: `${bin}:/usr/bin:/bin`, E911_NOTIFY_LOG: log },
      encoding: 'utf8',
    });
  const appears = async (name) => {
    const file = path.join(box, name);
    await until(() => fs.existsSync(file), `${name} to be written`);
    return fs.readFileSync(file, 'utf8');
  };
  const never = async (name) => {
    await wait(300);
    assert.equal(fs.existsSync(path.join(box, name)), false, `${name} was written`);
  };

  test('is still a script the shell accepts, and still executable', () => {
    execFileSync('sh', ['-n', SCRIPT]);
    assert.ok(fs.statSync(SCRIPT).mode & 0o111, 'the script lost its executable bit');
  });

  test('the four arguments it has always taken still send the 911 email', async () => {
    // What a dialplan generated before this change passes.
    const out = run('frontdesk@acme.example', '1001', 'Acme - Dana', '1 Main St Columbus OH 43215');
    assert.equal(out.status, 0, out.stderr);
    const mail = await appears('mail');
    assert.match(mail, /^ARGS=-t$/m);
    assert.match(mail, /^To: frontdesk@acme\.example$/m);
    assert.match(mail, /^Subject: 911 CALL PLACED from extension 1001$/m);
    assert.match(mail, /Location {3}: 1 Main St Columbus OH 43215/);
    assert.match(mail, /meet the responders/);
    // Which path sent it.
    assert.match(mail, /Sent by the phone switch itself/);
    assert.match(mail, /about this same call, not another one/);
    assert.match(fs.readFileSync(log, 'utf8'), /\tEXTEN=1001\tNAME=Acme - Dana\tADDRESS=1 Main St Columbus OH 43215\tNOTIFY=frontdesk@acme\.example\tKIND=911\t/);
  });

  test('it logs first, and a host with no sendmail is not an error', async () => {
    fs.rmSync(path.join(bin, 'sendmail'));
    const out = run('frontdesk@acme.example', '1001', 'Acme', 'UNREGISTERED', '1', '17.1', '911');
    assert.equal(out.status, 0, out.stderr);
    assert.match(fs.readFileSync(log, 'utf8'), /EXTEN=1001.*KIND=911\tACCOUNT=1\tCALL=17\.1/);
    assert.match(await appears('syslog'), /no sendmail on this host/);
  });

  test('a 933 test is marked as a test, and takes its target from the end', async () => {
    const out = run('', '1001', 'Acme - Dana', '1 Main St', '1', '17.2', '933', 'frontdesk@acme.example');
    assert.equal(out.status, 0, out.stderr);
    const mail = await appears('mail');
    assert.match(mail, /^To: frontdesk@acme\.example$/m);
    assert.match(mail, /^Subject: TEST ONLY: 911 alert check from extension 1001 \(933 was dialled, not 911\)$/m);
    assert.match(mail, /THIS IS A TEST\./);
    assert.doesNotMatch(mail, /911 CALL PLACED|meet the responders/);
    assert.match(fs.readFileSync(log, 'utf8'), /KIND=933/);
  });

  test('no target logs the call and sends nothing', async () => {
    const out = run('', '1001', 'Acme', 'UNREGISTERED', '1', '17.3', '911');
    assert.equal(out.status, 0);
    assert.match(fs.readFileSync(log, 'utf8'), /EXTEN=1001/);
    await never('mail');
    await never('cli');
  });

  test('an extension is rung through the account\'s own contexts, as the portal rings it', async () => {
    const { alertExten } = await import('../src/services/asterisk.js');
    const out = run('100', '1001', 'Birch - Sam', 'UNREGISTERED', '2', '1733650000.42', '911');
    assert.equal(out.status, 0, out.stderr);
    const cli = await appears('cli');
    const dial = alertExten({ kind: '911', from: '1001', uniqueid: '1733650000.42' });
    assert.equal(cli, `-rx\nchannel originate Local/${dial}@e911-alert-2 extension ${dial}@e911-say-2\n`);
    // Neither the context nor the sound that never existed.
    assert.doesNotMatch(fs.readFileSync(SCRIPT, 'utf8'), /@e911-alert |custom\/e911-alert/);
  });

  test('and a test rings it as a test', async () => {
    run('', '1001', 'Birch - Sam', 'UNREGISTERED', '2', '17.9', '933', '100');
    assert.match(await appears('cli'), /Local\/933\*1001\*17\.9@e911-alert-2 extension 933\*1001\*17\.9@e911-say-2/);
  });

  test('a target, an account or a call id with anything else in it runs nothing', async () => {
    for (const args of [
      ['a@b.co;id', '1001', 'n', 'a', '1', '17.1', '911'],
      ['a@b.co`id`', '1001', 'n', 'a', '1', '17.1', '911'],
      ['100', '1001', 'n', 'a', '2;id', '17.1', '911'],
      ['100', '1001', 'n', 'a', '', '17.1', '911'],
      ['front desk', '1001', 'n', 'a', '2', '17.1', '911'],
    ]) {
      const out = run(...args);
      assert.equal(out.status, 0, args.join(' '));
    }
    await never('mail');
    await never('cli');
    // What reaches the Asterisk command line is digits and an id, whatever
    // the extension and the call id arrived as.
    run('100', '10 01; core stop now', 'n', 'a', '2', '17.1@x extension s@default', '911');
    assert.equal(await appears('cli'), '-rx\nchannel originate Local/911*1001*17.1xextensionsdefault@e911-alert-2 extension 911*1001*17.1xextensionsdefault@e911-say-2\n');
  });

  test('a line break in a value cannot add a header to the email', async () => {
    run('frontdesk@acme.example', '1001\nBcc: evil@example.com', 'Acme\r\nBcc: evil@example.com', 'x', '1', '17.4', '911');
    const mail = await appears('mail');
    assert.doesNotMatch(mail, /^Bcc:/m);
    assert.match(mail, /^Subject: 911 CALL PLACED from extension 1001 Bcc: evil@example\.com$/m);
  });

  test('nothing installs or replaces it for an existing server', () => {
    // The update leaves the switch's copy alone: a server keeps the script it
    // has until somebody installs this one by hand, and the dialplan above
    // is written so that either copy works.
    const update = fs.readFileSync(path.join(REPO, 'scripts', 'update.sh'), 'utf8');
    assert.doesNotMatch(update, /notify-911/);
    const checklist = fs.readFileSync(path.join(REPO, 'deploy', 'asterisk', 'pjsip-emergency.conf'), 'utf8');
    assert.match(checklist, /install -m 0755 scripts\/notify-911\.sh \/var\/lib\/asterisk\/scripts\//);
  });
});
