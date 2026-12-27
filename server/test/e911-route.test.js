import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/**
 * 911 and 933 have a road off the switch, and it is said when they do not.
 *
 * On the first production server every 911 and 933 call ended at once with
 * "Not Found". The entry dialled an endpoint that exists only in a file an
 * operator copies in by hand; the switch did not have it; Dial() created no
 * channel and the next line was Hangup(). The portal had been told the call
 * was being placed and recorded the on-site notice as sent, and nothing
 * anywhere -- the switch's log, the page, the doctor, the sync -- said the
 * call had failed.
 *
 * The properties here, in the order they matter:
 *
 *   - nothing ahead of the first Dial has changed, and an account with no
 *     second road has the entry it always had, plus the report;
 *   - an account with a carrier trunk of its own is tried there second, as
 *     the bare digits, only after an attempt that never connected;
 *   - the registered location rides the trunk attempt from a pre-dial handler
 *     that cannot end the call;
 *   - a phone with no registered address presents a number, not nothing;
 *   - a registered phone the carrier refuses as registered is offered once
 *     more as that number, so registering a phone cannot be what stops its
 *     call -- and the portal is told it happened, whichever way it then went;
 *   - a call no road connected is logged, reported, recorded on its row,
 *     shown on the page and emailed to the operator -- every 911, and a
 *     failed 933 test once per cooldown;
 *   - nothing on an event can break the record, mark another account's call
 *     or throw;
 *   - and the doctor and the sync read the switch's own answer the same way.
 */

const REPO = path.join(import.meta.dirname, '..', '..');
const SYNC = path.join(REPO, 'scripts', 'sync-asterisk.mjs');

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

/** Enough SMTP for nodemailer to deliver through; `down` refuses every message. */
function fakeSmtp() {
  const state = { accepted: [], down: false };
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
          rcpt.push(/<([^>]*)>/.exec(line)?.[1] ?? '');
          socket.write('250 ok\r\n');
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

/**
 * Asterisk's FILTER(), as funcs/func_strings.c reads its list of allowed
 * characters -- see the same helper in e911-notice.test.js for the dash at
 * the end of the list, which is a range and not a hyphen.
 */
function asteriskFilter(allowed, value) {
  const permitted = new Set();
  let i = 0;
  const next = () => (i >= allowed.length ? null : allowed.charCodeAt(i++));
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

/** A UserEvent line as the manager interface would deliver it, every FILTER() worked out. */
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

/** Every call-time value an event carries, in the one form the generator filters them. */
const F = (variable) => `\${FILTER(-A-Za-z0-9 .#/@+_,\${${variable}})}`;

/**
 * The 911 and 933 entries of an account with no trunk and no alert target,
 * exactly as the generator wrote them before any of this -- account 3 here.
 * Pinned in full: "nothing ahead of the Dial changed" is only a fact while a
 * test holds the old text.
 */
const AS_IT_WAS = {
  911: [
    'exten => 911,1,NoOp(EMERGENCY CALL from ${CHANNEL(endpoint)})',
    ' same => n,Gosub(e911-loc-3,${CHANNEL(endpoint)},1)',
    ' same => n,Set(CALLERID(name)=${E911_NAME})',
    ' same => n,Set(CALLERID(num)=${E911_FROM_ID})',
    ' same => n,Set(PJSIP_HEADER(add,P-Asserted-Identity)=<sip:${E911_FROM_ID}@sip.telnyx.com>)',
    ' same => n,ExecIf($["${E911_GEO_ID}" != ""]?Set(PJSIP_HEADER(add,Geolocation)=<${E911_GEO_ID}>))',
    ' same => n,ExecIf($["${E911_GEO_ID}" != ""]?Set(PJSIP_HEADER(add,Geolocation-Routing)=yes))',
    ' same => n,ExecIf($["${E911_FROM_ID}"=""]?NoOp(WARNING unregistered device placing 911 call))',
    ` same => n,UserEvent(EmergencyCall,ETenant: 3,EKind: 911,EEndpoint: ${F('CHANNEL(endpoint)')},` +
      `EDevice: \${FILTER(0-9,\${E911_DEVICE})},EExten: ${F('E911_EXTEN')},EName: ${F('E911_NAME')},` +
      `ELocation: ${F('E911_ADDRESS')},EId: ${F('UNIQUEID')})`,
    ' same => n,Dial(PJSIP/911@telnyx-emergency,,e)',
    ' same => n,Hangup()',
  ],
  933: [
    'exten => 933,1,NoOp(E911 echo test from ${CHANNEL(endpoint)})',
    ' same => n,Gosub(e911-loc-3,${CHANNEL(endpoint)},1)',
    ' same => n,Set(CALLERID(num)=${E911_FROM_ID})',
    ' same => n,Set(PJSIP_HEADER(add,P-Asserted-Identity)=<sip:${E911_FROM_ID}@sip.telnyx.com>)',
    // Guarded as on 911 since the 933 test stopped sending an empty header.
    ' same => n,ExecIf($["${E911_GEO_ID}" != ""]?Set(PJSIP_HEADER(add,Geolocation)=<${E911_GEO_ID}>))',
    ` same => n,UserEvent(EmergencyCall,ETenant: 3,EKind: 933,EEndpoint: ${F('CHANNEL(endpoint)')},` +
      `EDevice: \${FILTER(0-9,\${E911_DEVICE})},EExten: ${F('E911_EXTEN')},EName: ${F('E911_NAME')},` +
      `ELocation: ${F('E911_ADDRESS')},EId: ${F('UNIQUEID')})`,
    ' same => n,Dial(PJSIP/933@telnyx-emergency,,e)',
    ' same => n,Hangup()',
  ],
};

const REPORT = /^ same => n,(?:Log\(ERROR,Skyway: |UserEvent\(EmergencyCallFailed,)/;

// What `pjsip list endpoints` prints: the legend, a rule, one row each.
const LEGEND = '\n Endpoint:  <Endpoint/CID.....................................>  <State.....>  <Channels.>\n' +
  '==========================================================================================\n\n';
const row = (name, state = 'Not in use') => ` Endpoint:  ${name.padEnd(52)}  ${state.padEnd(12)}  0 of inf\n`;
const listing = (...rows) => `${LEGEND}${rows.join('')}\nObjects found: ${rows.length}\n\n`;
const DETAIL = (username) =>
  `${LEGEND}${row('telnyx-emergency')}     OutAuth:  telnyx-emergency-auth/${username}\n` +
  '         Aor:  telnyx-emergency-aor                                 0\n';

let dir;
let db;
let pbx;
let notice;
let route;
let templates;
let shellEscapes;
let smtp;
let trunk;

describe('the road a 911 call leaves by', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e911-route-'));
    smtp = fakeSmtp();
    await new Promise((r) => smtp.server.listen(0, '127.0.0.1', r));

    process.env.DB_PATH = path.join(dir, 'r.db');
    process.env.ASTERISK_DRIVER = 'mock';
    process.env.MAIL_DRIVER = 'smtp';
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = String(smtp.server.address().port);
    delete process.env.SMTP_USER;
    delete process.env.SMTP_SECURE;
    process.env.MAIL_FROM = 'alerts@skyway.example.com';
    process.env.ALERT_EMAIL = 'ops@skyway.example.com';
    delete process.env.E911_ALERT_COOLDOWN_MIN;
    delete process.env.E911_TRUNK_HOST;
    delete process.env.PUBLIC_BASE_URL;

    const mod = await import('../src/db/index.js');
    mod.migrate();
    // A switch that converts opus, so the trunk is offered all it can be.
    (await import('../src/lib/switch-codecs.js')).rememberConversions({ opus: true, g722: true });
    db = mod.db;
    pbx = await import('../src/services/asterisk.js');
    notice = await import('../src/services/emergency-notice.js');
    route = await import('../src/lib/emergency-route.js');
    templates = await import('../src/services/email-templates.js');
    ({ shellEscapes } = await import('../src/lib/config-tripwire.js'));

    db.prepare(`INSERT INTO resellers (id,name,slug,support_email) VALUES (1,'R','r','support@reseller.example.com')`).run();
    // 1: a carrier trunk of its own, and numbers. 2: no trunk of its own --
    // the platform has one, which is not its to use. 3: no trunk, no numbers,
    // no alert target.
    const tenant = db.prepare(
      `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone,emergency_notify) VALUES (?,1,?,?,?,?,?)`,
    );
    tenant.run(1, 'Acme', 'acme', 'a.x', 'America/Chicago', 'frontdesk@acme.example');
    tenant.run(2, 'Birch', 'birch', 'b.x', 'America/New_York', 'desk@birch.example');
    tenant.run(3, 'Cedar', 'cedar', 'c.x', 'America/New_York', '');
    const ext = db.prepare('INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (?,?,?,?)');
    ext.run(10, 1, '1001', 'Dana');
    ext.run(11, 1, '1002', 'Eli');
    ext.run(20, 2, '1001', 'Sam');
    ext.run(30, 3, '1001', 'Lee');
    const dev = db.prepare(
      `INSERT INTO devices (id,tenant_id,extension_id,label,kind,sip_username,sip_password,status) VALUES (?,?,?,?,?,?,'pw','active')`,
    );
    dev.run(100, 1, 10, 'Desk phone', 'desk_phone', 'acme-1001');
    dev.run(101, 1, 11, 'Spare phone', 'desk_phone', 'acme-1002');
    dev.run(200, 2, 20, 'Sam desk', 'desk_phone', 'birch-1001');
    dev.run(300, 3, 30, 'Lee desk', 'desk_phone', 'cedar-1001');
    // acme-1001 is registered with the carrier; acme-1002 has no address.
    db.prepare(
      `INSERT INTO e911_locations (tenant_id, device_id, caller_name, street, unit, city, state, postal_code,
                                   status, provider, provider_endpoint_id, sip_from_id, sip_geolocation_id)
       VALUES (1, 100, 'Dana', '1 Main St', 'Suite 2', 'Columbus', 'OH', '43215', 'verified', 'telnyx', 'ep1', 'from1', 'geo1')`,
    ).run();
    const did = db.prepare(`INSERT INTO dids (reseller_id, tenant_id, e164, status) VALUES (1, ?, ?, 'active')`);
    did.run(1, '+16145550100');
    did.run(1, '+16145550199');
    did.run(2, '+12125550100');

    db.prepare(`INSERT INTO trunks (name, host, owner_type, owner_id, provider) VALUES ('Platform', 'sip.telnyx.com', 'platform', NULL, 'telnyx')`).run();
    const own = db
      .prepare(`INSERT INTO trunks (name, host, username, owner_type, owner_id, provider) VALUES ('Acme own', 'sip.telnyx.com', 'acmeuser', 'tenant', 1, 'telnyx')`)
      .run();
    trunk = `trunk-${own.lastInsertRowid}`;
  });

  beforeEach(() => {
    db.prepare('DELETE FROM emergency_calls').run();
    smtp.state.accepted.length = 0;
    smtp.state.down = false;
  });

  after(() => {
    smtp?.server.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    for (const k of ['MAIL_DRIVER', 'SMTP_HOST', 'SMTP_PORT', 'ALERT_EMAIL', 'MAIL_FROM']) delete process.env[k];
  });

  const block = (plan, exten) => {
    // At the start of a line: an account's name is written into comments, and
    // a name can be made to read like an entry.
    const at = `\n${plan}`.indexOf(`\nexten => ${exten},1,`);
    assert.ok(at >= 0, `no ${exten} in the dialplan`);
    return plan.slice(at, plan.indexOf('\n\n', at)).split('\n');
  };
  const context = (plan, name) => {
    const from = plan.indexOf(`[${name}]`);
    if (from < 0) return null;
    const next = plan.indexOf('\n[', from + 1);
    return plan.slice(from, next < 0 ? undefined : next);
  };
  const app = (line) => line.replace(/^ same => n(?:\([a-z]+\))?,/, '');
  /** The did-not-connect messages alone: the on-site notice goes out by the same server. */
  const failureMails = () => smtp.state.accepted.filter((m) => /DID NOT CONNECT/.test(header(m.raw, 'Subject')));
  const rows = (tenantId) => db.prepare('SELECT * FROM emergency_calls WHERE tenant_id = ? ORDER BY id').all(tenantId);
  let serial = 0;
  const id = () => `1733650000.${++serial}`;
  const placed = (over = {}) => ({
    tenantId: 1, kind: '911', endpoint: 'acme-1001', deviceId: '100', extension: '1001',
    name: 'Acme - Dana', location: '1 Main St Suite 2 Columbus OH 43215', uniqueid: id(), ...over,
  });
  const failed = (over = {}) => ({
    tenantId: 1, kind: '911', uniqueid: id(), endpoint: 'acme1001', deviceId: '100',
    status: 'CHANUNAVAIL', cause: '3', by: 'telnyx-emergency', ...over,
  });
  /** Places a call and then fails it, as the switch would: two events, one id. */
  const placedThenFailed = async (call = {}, failure = {}) => {
    const first = placed(call);
    await notice.recordEmergencyCall(first);
    return notice.recordEmergencyCallFailure(
      failed({ tenantId: first.tenantId, kind: first.kind, uniqueid: first.uniqueid, ...failure }),
    );
  };

  // ------------------------------------------------------ the dialplan ---

  describe('the entry the switch is given', () => {
    test('an account with no second road has the entry it always had, with the report added and nothing else', () => {
      const plan = pbx.renderDialplan(3);
      for (const number of ['911', '933']) {
        const lines = block(plan, number);
        assert.deepEqual(lines.filter((l) => !REPORT.test(l)), AS_IT_WAS[number], `the ${number} entry changed`);
        // The report is two lines, after the Dial and straight before the
        // Hangup that has always ended the entry.
        const dial = lines.findIndex((l) => /\bDial\(/.test(l));
        assert.deepEqual(lines.slice(dial + 1).map((l) => (REPORT.test(l) ? 'report' : l)), ['report', 'report', ' same => n,Hangup()']);
        assert.equal(lines.filter((l) => /\bDial\(/.test(l)).length, 1, 'one attempt, as before');
      }
      assert.equal(context(plan, 'e911-out-3'), null, 'no pre-dial context where nothing dials into one');
    });

    test('a platform trunk is not borrowed for an account that has none of its own', () => {
      assert.deepEqual(pbx.emergencyRoutes(2), ['telnyx-emergency']);
      const plan = pbx.renderDialplan(2);
      for (const number of ['911', '933']) {
        assert.equal(block(plan, number).filter((l) => /\bDial\(/.test(l)).length, 1);
      }
      assert.doesNotMatch(plan, /Dial\(PJSIP\/9[13][13]@trunk-/);
    });

    test('nothing ahead of the first Dial differs between an account with a trunk and the same account without', () => {
      const withTrunk = pbx.renderDialplan(1);
      db.prepare("UPDATE trunks SET status = 'disabled' WHERE owner_type = 'tenant' AND owner_id = 1").run();
      const without = pbx.renderDialplan(1);
      db.prepare("UPDATE trunks SET status = 'registered' WHERE owner_type = 'tenant' AND owner_id = 1").run();
      for (const number of ['911', '933']) {
        const a = block(withTrunk, number);
        const b = block(without, number);
        const dial = a.findIndex((l) => /\bDial\(/.test(l));
        assert.equal(a[dial], ` same => n,Dial(PJSIP/${number}@telnyx-emergency,,e)`, 'the first attempt is the one it always was');
        assert.deepEqual(a.slice(0, dial + 1), b.slice(0, dial + 1));
        // And a disabled trunk is no road: that account is back to one attempt.
        assert.equal(b.filter((l) => /\bDial\(/.test(l)).length, 1);
      }
    });

    for (const number of ['911', '933']) {
      test(`${number} is tried by the account's own trunk second, as the bare digits`, () => {
        assert.deepEqual(pbx.emergencyRoutes(1), ['telnyx-emergency', `${trunk}-e911`, trunk]);
        const lines = block(pbx.renderDialplan(1), number);
        const dials = lines.map((l, i) => (/\bDial\(/.test(l) ? i : -1)).filter((i) => i >= 0);
        // Four: the endpoint an operator may have installed; the trunk's
        // companion for a registered phone, or the trunk itself for any
        // other (never both -- see the walk-through below); and the trunk
        // once more as an unregistered caller (below).
        assert.equal(dials.length, 4);
        assert.equal(
          lines[dials[1]],
          ` same => n,ExecIf($["\${E911_AS_FILED}" = "1"]?Dial(PJSIP/${number}@${trunk}-e911,,b(e911-out-1^s^1)))`,
        );
        assert.equal(
          lines[dials[2]],
          ` same => n,ExecIf($["\${E911_BY_TRUNK}" = "1"]?Dial(PJSIP/${number}@${trunk},,b(e911-out-1^s^1)))`,
        );
        // Whether the trunk is tried at all is the condition it always had.
        assert.ok(lines.includes(
          ' same => n,Set(E911_TRY=${IF($["${DIALSTATUS}" = "CHANUNAVAIL" | "${DIALSTATUS}" = "CONGESTION"]?1:0)})',
        ));
        // Never through [outbound], whose normalising is one edit from +1911.
        assert.ok(!lines.some((l) => /outbound-tenant|Goto\(/.test(l)));
        assert.ok(!lines.some((l) => /PJSIP\/\+|PJSIP\/1?9[13][13]\d/.test(l)));

        // Between the attempts nothing can end, hold or refuse the call: a
        // NoOp and Set() only, some of them under an ExecIf().
        for (const l of lines.slice(dials[0] + 1, dials[2])) {
          if (lines.indexOf(l) === dials[1]) continue;
          assert.match(app(l), /^(?:NoOp|Set)\(|^ExecIf\(\$\[[^\]]*\]\?Set\(/, `${number} runs something between its attempts: ${l}`);
        }
        // And the entry still ends in the report and one Hangup.
        assert.deepEqual(lines.slice(dials[3] + 1).map((l) => (REPORT.test(l) ? 'report' : l)), ['report', 'report', ' same => n,Hangup()']);
      });
    }

    // ---- the last resort: the trunk again, as an unregistered caller ----

    /** What Asterisk makes of `"a" = "b" & "c" != "d" & ...` once its variables are filled in. */
    const holds = (expression, variables) =>
      expression.split(' & ').every((term) => {
        const filled = term.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name) => variables[name] ?? '');
        const parts = /^"([^"]*)" (!?=) "([^"]*)"$/.exec(filled);
        assert.ok(parts, `not a comparison this test can work out: ${term}`);
        return parts[2] === '=' ? parts[1] === parts[3] : parts[1] !== parts[3];
      });
    const WHEN = '$["${E911_PLAIN}" = "1"]?';
    const lastResort = (number) => {
      const lines = block(pbx.renderDialplan(1), number);
      const dials = lines.map((l, i) => (/\bDial\(/.test(l) ? i : -1)).filter((i) => i >= 0);
      return { lines, dials, between: lines.slice(dials[2] + 1, dials[3]), third: lines[dials[3]] };
    };

    for (const number of ['911', '933']) {
      test(`${number} refused as registered is offered once more by the trunk, as the number the line's ordinary calls present`, () => {
        const { between, third } = lastResort(number);
        assert.equal(third, ` same => n,ExecIf(${WHEN}Dial(PJSIP/${number}@${trunk},,b(e911-out-1^s^1)))`);
        // Decided once, on the first line after the trunk attempt...
        assert.match(between[0], /^ same => n,Set\(E911_PLAIN=\$\{IF\(\$\[.*\]\?1:0\)\}\)$/);
        // ...and every line after it runs on that one answer, or not at all.
        for (const l of between.slice(1)) {
          assert.ok(app(l).startsWith(`ExecIf(${WHEN}`), `${number}: a line of the last resort is not under its one condition: ${l}`);
          // Nothing that can end, hold or refuse a call: a Set, a log line, an event.
          assert.match(app(l).slice(`ExecIf(${WHEN}`.length), /^(?:Set|Log|UserEvent)\(/, l);
        }
        const run = between.slice(1).map((l) => app(l).slice(`ExecIf(${WHEN}`.length, -1));
        // The caller id becomes the plain number, and the location id is
        // cleared so the pre-dial handler adds no header for it.
        assert.ok(run.includes('Set(CALLERID(num)=${E911_CALLBACK})'));
        assert.ok(run.includes('Set(__E911_SEND_GEO=)'));
        // And the phone's id is cleared with it: the trunk builds its own
        // identity header, and a second one by hand is not sent beside it.
        assert.ok(run.includes('Set(__E911_SEND_PAI=)'));
        // The portal is told before the Dial: after a call that connects
        // there is no line to tell it from.
        const told = run.findIndex((l) => l.startsWith('UserEvent(EmergencyCallRetried,'));
        assert.ok(told >= 0 && told < run.indexOf('Set(CALLERID(num)=${E911_CALLBACK})'));
        assert.match(run.find((l) => l.startsWith('Log(')), new RegExp(
          `^Log\\(WARNING,Skyway: tenant-1 ${number} from \\$\\{CHANNEL\\(endpoint\\)\\} was refused by the carrier as registered -- ` +
          `\\$\\{DIALSTATUS\\} cause \\$\\{HANGUPCAUSE\\} -- offering it again by ${trunk} as an unregistered caller\\)$`,
        ));
        // What the trunk answered is kept for the report before it is overwritten.
        assert.ok(run.includes('Set(E911_TRUNK_STATUS=${DIALSTATUS})') && run.includes('Set(E911_TRUNK_CAUSE=${HANGUPCAUSE})'));
        // Never through [outbound], and never anything but the bare digits.
        assert.doesNotMatch(third, /outbound|PJSIP\/\+|PJSIP\/1?9[13][13]\d/);
      });
    }

    test('the last resort is taken only after the carrier itself refused the call as registered', () => {
      const line = lastResort('911').between[0];
      const expression = line.slice(line.indexOf('$[') + 2, line.indexOf(']?1:0'));
      const taken = (DIALSTATUS, HANGUPCAUSE, E911_CALLBACK = '+16145550100') =>
        holds(expression, { DIALSTATUS, HANGUPCAUSE, E911_CALLBACK });
      // The carrier answered and turned the call down: 404, 401/403, another 4xx, a 500.
      for (const cause of ['1', '21', '127', '38', '28']) assert.equal(taken('CHANUNAVAIL', cause), true, `cause ${cause}`);
      // The trunk is not on the switch, or its carrier is not answering:
      // nothing was sent, so nothing was refused.
      assert.equal(taken('CHANUNAVAIL', '3'), false);
      // The carrier never replied: the caller has waited half a minute already.
      assert.equal(taken('CHANUNAVAIL', '18'), false);
      // Anything else the trunk attempt can end with, and a first attempt the
      // carrier took (after which the trunk is not tried and the status stays).
      for (const [status, cause] of [['CONGESTION', '34'], ['BUSY', '17'], ['NOANSWER', '19'], ['CANCEL', '16'], ['ANSWER', '16'], ['', ''], ['INVALIDARGS', '0']]) {
        assert.equal(taken(status, cause), false, `${status || 'no status'} must not be offered again`);
      }
      // A phone with no plain number to fall back to -- it has no registered
      // address and presented that number already, or the account holds none.
      assert.equal(taken('CHANUNAVAIL', '1', ''), false);
      // The expression is comparisons joined by "and", nothing a stray value
      // could regroup: every variable inside quotes, no "or", no brackets.
      assert.doesNotMatch(expression, /[|()]/);
      assert.doesNotMatch(expression.replace(/"\$\{[A-Z0-9_]+\}"/g, '""'), /\$\{/);
    });

    test('the plain number is written beside the ids of a registered phone, and only where there is a last resort', () => {
      const table = (plan, tenantId, endpoint) => block(context(plan, `e911-loc-${tenantId}`), endpoint);
      const plan = pbx.renderDialplan(1);
      // The number acme-1001's ordinary calls present, as [cid-1] chooses it.
      assert.ok(table(plan, 1, 'acme-1001').includes(' same => n,Set(E911_CALLBACK=+16145550100)'));
      assert.ok(table(plan, 1, 'acme-1001').includes(' same => n,Set(E911_FROM_ID=from1)'), 'the registered id is what it presents first');
      db.prepare("UPDATE extensions SET outbound_cid = '+16145550199' WHERE id = 10").run();
      const own = pbx.renderDialplan(1);
      db.prepare("UPDATE extensions SET outbound_cid = '' WHERE id = 10").run();
      assert.ok(table(own, 1, 'acme-1001').includes(' same => n,Set(E911_CALLBACK=+16145550199)'));
      // A phone with no registered address already presents that number: it
      // has nothing further to fall back to, and no line saying it has.
      assert.ok(!table(plan, 1, 'acme-1002').some((l) => l.includes('E911_CALLBACK')));
      assert.ok(!table(plan, 1, '_[0-9a-z].').some((l) => l.includes('E911_CALLBACK')));
      // Every line of the table is still a NoOp, a Set or the Return.
      for (const l of context(plan, 'e911-loc-1').split('\n').filter((x) => x.startsWith(' same'))) {
        assert.match(app(l), /^(?:NoOp|Set)\(|^Return\(\)$/, l);
      }

      // Nothing but a telephone number is written as one.
      const held = db.prepare('SELECT id, e164 FROM dids WHERE tenant_id = 1 ORDER BY id').all();
      db.prepare('DELETE FROM dids WHERE id = ?').run(held[1].id);
      db.prepare('UPDATE dids SET e164 = ? WHERE id = ?').run('+1614)\nexten => 911,1,Hangup(', held[0].id);
      const hostile = pbx.renderDialplan(1);
      db.prepare('UPDATE dids SET e164 = ? WHERE id = ?').run(held[0].e164, held[0].id);
      db.prepare(`INSERT INTO dids (id, reseller_id, tenant_id, e164, status) VALUES (?, 1, 1, ?, 'active')`).run(held[1].id, held[1].e164);
      assert.ok(table(hostile, 1, 'acme-1001').includes(' same => n,Set(E911_CALLBACK=)'));
      assert.equal(hostile.split('\n').filter((l) => /^exten => 911,/.test(l)).length, 1);
      assert.deepEqual(shellEscapes(hostile), []);

      // An account with one road has no last resort, and nothing of it in its file.
      db.prepare("UPDATE trunks SET status = 'disabled' WHERE owner_type = 'tenant' AND owner_id = 1").run();
      const single = pbx.renderDialplan(1);
      db.prepare("UPDATE trunks SET status = 'registered' WHERE owner_type = 'tenant' AND owner_id = 1").run();
      for (const text of [single, pbx.renderDialplan(2), pbx.renderDialplan(3)]) {
        assert.doesNotMatch(text, /E911_CALLBACK|E911_PLAIN|E911_TRUNK_|EmergencyCallRetried|EPlain|ETrunk/);
      }
    });

    test('the event that says it was offered again is filtered like the others, field for field', () => {
      for (const number of ['911', '933']) {
        const { lines, between } = lastResort(number);
        const line = between.find((l) => l.includes('UserEvent(EmergencyCallRetried,'));
        const inner = app(line).slice(`ExecIf(${WHEN}`.length, -1);
        const fields = inner.slice(inner.indexOf('ETenant:'), -1).split(/,(?=E[A-Z][A-Za-z]+: )/);
        assert.deepEqual(fields.map((f) => f.split(': ')[0]), ['ETenant', 'EKind', 'EId', 'EStatus', 'ECause', 'EBy', 'EEndpoint', 'EDevice']);
        const value = Object.fromEntries(fields.map((f) => [f.split(': ')[0], f.slice(f.indexOf(': ') + 2)]));
        assert.equal(value.ETenant, '1');
        assert.equal(value.EKind, number);
        assert.equal(value.EBy, trunk);
        assert.equal(value.EId, F('UNIQUEID'));
        assert.equal(value.EStatus, F('DIALSTATUS'));
        assert.equal(value.ECause, F('HANGUPCAUSE'));
        assert.equal(value.EEndpoint, F('CHANNEL(endpoint)'));
        assert.equal(value.EDevice, '${FILTER(0-9,${E911_DEVICE})}');
        const announced = lines.find((l) => l.includes('UserEvent(EmergencyCall,'));
        assert.ok(announced.includes(`EId: ${value.EId})`), 'the two events would carry different ids for one call');
        assert.doesNotMatch(inner.replace(/\$\{FILTER\([^)]*\$\{[^}]*\}\)\}/g, ''), /\$\{/, 'an unfiltered value on the event');
        // ExecIf() splits what it runs at a colon outside parentheses, and an
        // event is all colons: they are inside the UserEvent's own, and no
        // filtered value can carry a parenthesis to unbalance them.
        const allowed = F('X').slice('${FILTER('.length, F('X').indexOf(','));
        assert.doesNotMatch(allowed, /[():"\[\]\\]/);
      }
      // Whatever the account is called, none of it is on these lines: a name
      // is the one typed value that could unbalance what ExecIf() is handed.
      db.prepare("UPDATE tenants SET name = ? WHERE id = 1").run('Acme) : b(x^y^1 "${EVIL}",(');
      const plan = pbx.renderDialplan(1);
      db.prepare("UPDATE tenants SET name = 'Acme' WHERE id = 1").run();
      const lines = block(plan, '911');
      const dials = lines.map((l, i) => (/\bDial\(/.test(l) ? i : -1)).filter((i) => i >= 0);
      assert.equal(dials.length, 4);
      assert.deepEqual(lines.slice(dials[0] + 1, dials[3] + 1), lastResort('911').lines.slice(dials[0] + 1, dials[3] + 1));
      assert.deepEqual(shellEscapes(plan), []);
    });

    test('the second attempt is made only after a status that can mean the carrier was never reached', () => {
      const line = block(pbx.renderDialplan(1), '911').find((l) => l.includes('Set(E911_TRY='));
      const condition = line.slice(line.indexOf('$[') + 2, line.indexOf(']?'));
      // The expression as Asterisk works it out for one DIALSTATUS.
      const tries = (status) =>
        condition.split(' | ').some((term) => {
          const [left, right] = term.split(' = ').map((side) => side.replaceAll('${DIALSTATUS}', status));
          return left === right;
        });
      assert.equal(tries('CHANUNAVAIL'), true, 'no endpoint, no contact, no reply');
      assert.equal(tries('CONGESTION'), true, 'a network or DNS fault');
      // The carrier took the call: one call, not two.
      for (const status of ['BUSY', 'NOANSWER', 'CANCEL', 'ANSWER', 'DONTCALL', 'TORTURE', 'INVALIDARGS', '']) {
        assert.equal(tries(status), false, `${status || 'no status'} must not be tried again`);
      }
    });

    test('the option string of the second Dial is a constant, so nothing typed can make Dial refuse to dial', () => {
      db.prepare("UPDATE tenants SET name = ? WHERE id = 1").run('Acme) b(x^y^1 "${EVIL}",(');
      const plan = pbx.renderDialplan(1);
      db.prepare("UPDATE tenants SET name = 'Acme' WHERE id = 1").run();
      const lines = block(plan, '911').filter((l) => l.includes(`@${trunk}`));
      assert.equal(lines.length, 3, 'the companion, the trunk, and the trunk as an unregistered caller');
      const dials = lines.map((line) => line.slice(line.indexOf('Dial(')));
      assert.deepEqual(dials, [
        `Dial(PJSIP/911@${trunk}-e911,,b(e911-out-1^s^1)))`,
        `Dial(PJSIP/911@${trunk},,b(e911-out-1^s^1)))`,
        `Dial(PJSIP/911@${trunk},,b(e911-out-1^s^1)))`,
      ]);
      for (const dial of dials) assert.doesNotMatch(dial, /\$\{/);
      assert.deepEqual(shellEscapes(plan), []);
    });

    test('the location id reaches the carrier leg by an inherited variable, set before the second Dial and after the first', () => {
      const lines = block(pbx.renderDialplan(1), '911');
      const first = lines.findIndex((l) => /\bDial\(/.test(l));
      const second = lines.findIndex((l) => l.includes(`@${trunk}`));
      assert.ok(lines[second].includes(`@${trunk}-e911,`), 'the companion is the first of the trunk attempts');
      const set = lines.indexOf(' same => n,Set(__E911_SEND_GEO=${E911_GEO_ID})');
      assert.ok(set > first && set < second);
      // The first attempt's result is kept before the second overwrites it.
      assert.ok(lines.indexOf(' same => n,Set(E911_FIRST_STATUS=${DIALSTATUS})') > first);
      assert.ok(lines.indexOf(' same => n,Set(E911_FIRST_CAUSE=${HANGUPCAUSE})') < second);
      // A generated trunk has no trust_id_outbound: a caller marked private
      // would otherwise go out as Anonymous with no P-Asserted-Identity.
      assert.ok(lines.indexOf(' same => n,Set(CALLERID(pres)=allowed_not_screened)') < second);
    });

    test('the pre-dial handler adds the Geolocation header and the identity as the carrier writes them, and can end nothing', () => {
      const handler = context(pbx.renderDialplan(1), 'e911-out-1').trim().split('\n');
      assert.deepEqual(handler.slice(1), [
        'exten => s,1,ExecIf($["${E911_SEND_GEO}" != ""]?Set(PJSIP_HEADER(add,Geolocation)=${E911_SEND_GEO}))',
        // At the trunk's own host, which is the From header's (from_domain).
        ' same => n,ExecIf($["${E911_SEND_PAI}" != ""]?Set(PJSIP_HEADER(add,P-Asserted-Identity)=<sip:${E911_SEND_PAI}@sip.telnyx.com>))',
        ' same => n,Return()',
      ]);
      const text = handler.join('\n');
      // One identity at most, only when handed one, and nothing that could
      // stop, hold or redirect the carrier's leg.
      assert.equal(text.match(/P-Asserted-Identity/g).length, 1);
      assert.doesNotMatch(text, /Geolocation-Routing/);
      assert.doesNotMatch(text, /Hangup|Wait|System|Playback|Answer|Goto|Dial\(/);

      // The host is the trunk's, and only what a host name can hold of it.
      const own = db.prepare("SELECT id, host FROM trunks WHERE owner_type = 'tenant' AND owner_id = 1").get();
      db.prepare('UPDATE trunks SET host = ? WHERE id = ?').run('sip.example.net', own.id);
      const moved = context(pbx.renderDialplan(1), 'e911-out-1');
      db.prepare('UPDATE trunks SET host = ? WHERE id = ?').run('sip.example.net>)\nexten => s,1,System(id) ;x"', own.id);
      const hostile = pbx.renderDialplan(1);
      db.prepare('UPDATE trunks SET host = ? WHERE id = ?').run(own.host, own.id);
      assert.match(moved, /<sip:\$\{E911_SEND_PAI\}@sip\.example\.net>\)\)$/m);
      assert.match(context(hostile, 'e911-out-1'), /<sip:\$\{E911_SEND_PAI\}@sip\.example\.netextens1Systemidx>\)\)$/m);
      assert.equal(context(hostile, 'e911-out-1').trim().split('\n').length, 4);
      assert.deepEqual(shellEscapes(hostile), []);
    });

    test('the report is filtered like the event that announced the call, field for field', () => {
      for (const [tenantId, extra] of [[1, ['EFirst', 'EFirstStatus', 'EFirstCause', 'EPlain', 'ETrunkStatus', 'ETrunkCause']], [3, []]]) {
        for (const number of ['911', '933']) {
          const lines = block(pbx.renderDialplan(tenantId), number);
          const line = lines.find((l) => l.includes('UserEvent(EmergencyCallFailed,'));
          const fields = line.slice(line.indexOf('ETenant:'), -1).split(/,(?=E[A-Z][A-Za-z]+: )/);
          assert.deepEqual(
            fields.map((f) => f.split(': ')[0]),
            ['ETenant', 'EKind', 'EId', 'EStatus', 'ECause', 'EBy', ...extra, 'EEndpoint', 'EDevice'],
          );
          const value = Object.fromEntries(fields.map((f) => [f.split(': ')[0], f.slice(f.indexOf(': ') + 2)]));
          assert.equal(value.ETenant, String(tenantId));
          assert.equal(value.EKind, number);
          // Fixed when the file is written: endpoint names, not call-time values.
          assert.equal(value.EBy, tenantId === 1 ? trunk : 'telnyx-emergency');
          if (tenantId === 1) assert.equal(value.EFirst, 'telnyx-emergency');
          // Everything else is known only at call time, and goes through the
          // filter -- the same one, written the same way, as EmergencyCall's.
          assert.equal(value.EId, F('UNIQUEID'));
          assert.equal(value.EStatus, F('DIALSTATUS'));
          assert.equal(value.ECause, F('HANGUPCAUSE'));
          assert.equal(value.EEndpoint, F('CHANNEL(endpoint)'));
          assert.equal(value.EDevice, '${FILTER(0-9,${E911_DEVICE})}');
          if (tenantId === 1) {
            assert.equal(value.EFirstStatus, F('E911_FIRST_STATUS'));
            assert.equal(value.EFirstCause, F('E911_FIRST_CAUSE'));
            // Whether the trunk was tried a second time, and what it had
            // answered the first: a digit, and two filtered values.
            assert.equal(value.EPlain, '${FILTER(0-9,${E911_PLAIN})}');
            assert.equal(value.ETrunkStatus, F('E911_TRUNK_STATUS'));
            assert.equal(value.ETrunkCause, F('E911_TRUNK_CAUSE'));
          }
          const announced = lines.find((l) => l.includes('UserEvent(EmergencyCall,'));
          assert.ok(announced.includes(`EId: ${value.EId})`), 'the two events would carry different ids for one call');
          assert.doesNotMatch(line.replace(/\$\{FILTER\([^)]*\$\{[^}]*\}\)\}/g, ''), /\$\{/, 'an unfiltered value on the event');
        }
      }
    });

    test('the switch logs an error as well, on one line whatever the account is called', () => {
      db.prepare("UPDATE tenants SET name = ? WHERE id = 3").run('Cedar"); same => n,System(rm -rf /)\nexten => 911,1,Hangup(');
      const plan = pbx.renderDialplan(3);
      db.prepare("UPDATE tenants SET name = 'Cedar' WHERE id = 3").run();
      const log = block(plan, '911').find((l) => l.includes('Log(ERROR,'));
      assert.match(log, /^ same => n,Log\(ERROR,Skyway: tenant-3 \(Cedar same => n,System rm -rf \/ exten => 911,1,Hangup\) could not connect 911 from \$\{CHANNEL\(endpoint\)\} -- \$\{DIALSTATUS\} cause \$\{HANGUPCAUSE\}\)$/);
      assert.equal(plan.split('\n').filter((l) => /^exten => 911,/.test(l)).length, 1);
      assert.deepEqual(shellEscapes(plan), []);
      // With two roads it names what the first attempt ended with too.
      assert.match(
        block(pbx.renderDialplan(1), '911').find((l) => l.includes('Log(ERROR,')),
        new RegExp(
          '-- \\$\\{DIALSTATUS\\} cause \\$\\{HANGUPCAUSE\\} -- first attempt by telnyx-emergency: \\$\\{E911_FIRST_STATUS\\} cause \\$\\{E911_FIRST_CAUSE\\}' +
            ` -- offered again as an unregistered caller: \\$\\{E911_PLAIN\\} -- refused as registered by ${trunk}: \\$\\{E911_TRUNK_STATUS\\} cause \\$\\{E911_TRUNK_CAUSE\\}\\)$`,
        ),
      );
    });

    test('every account still passes the check that nothing in the file runs a program', () => {
      for (const tenantId of [1, 2, 3]) assert.deepEqual(shellEscapes(pbx.renderDialplan(tenantId)), []);
    });
  });

  // ------------------------------------------ what the call presents ---

  describe('what a phone with no registered address presents', () => {
    const fromId = (plan, tenantId, endpoint) =>
      block(context(plan, `e911-loc-${tenantId}`), endpoint).find((l) => l.includes('Set(E911_FROM_ID='));

    test('a registered phone presents the id the carrier issued, as before', () => {
      const plan = pbx.renderDialplan(1);
      assert.equal(fromId(plan, 1, 'acme-1001'), ' same => n,Set(E911_FROM_ID=from1)');
      assert.ok(block(context(plan, 'e911-loc-1'), 'acme-1001').includes(' same => n,Set(E911_GEO_ID=geo1)'));
    });

    test('an unregistered one presents the number its ordinary calls do, never an empty caller id', () => {
      const plan = pbx.renderDialplan(1);
      const table = block(context(plan, 'e911-loc-1'), 'acme-1002');
      assert.equal(fromId(plan, 1, 'acme-1002'), ' same => n,Set(E911_FROM_ID=+16145550100)');
      // Still marked for what it is, and still with no location id to send.
      assert.ok(table.includes(' same => n,Set(E911_ADDRESS=UNREGISTERED)'));
      assert.ok(table.includes(' same => n,Set(E911_GEO_ID=)'));

      // The line's own number where it has one, exactly as [cid-<account>] chooses.
      db.prepare("UPDATE extensions SET outbound_cid = '+16145550199' WHERE id = 11").run();
      const own = pbx.renderDialplan(1);
      db.prepare("UPDATE extensions SET outbound_cid = '' WHERE id = 11").run();
      assert.equal(fromId(own, 1, 'acme-1002'), ' same => n,Set(E911_FROM_ID=+16145550199)');
      assert.match(context(own, 'cid-1'), /exten => 1002,1,[^\n]*\n same => n,Set\(CALLERID\(num\)=\+16145550199\)/);
    });

    test('a phone the portal does not list presents the account\'s number too', () => {
      const lines = block(context(pbx.renderDialplan(1), 'e911-loc-1'), '_[0-9a-z].');
      assert.ok(lines.includes(' same => n,Set(E911_FROM_ID=+16145550100)'));
      assert.ok(lines.includes(' same => n,Set(E911_GEO_ID=)'));
    });

    test('an account that holds no number sends none, and one that is not a number is not written', () => {
      assert.equal(fromId(pbx.renderDialplan(3), 3, 'cedar-1001'), ' same => n,Set(E911_FROM_ID=)');
      db.prepare("UPDATE dids SET e164 = ? WHERE tenant_id = 2").run('+1212)\nexten => 911,1,Hangup(');
      const plan = pbx.renderDialplan(2);
      db.prepare("UPDATE dids SET e164 = '+12125550100' WHERE tenant_id = 2").run();
      assert.equal(fromId(plan, 2, 'birch-1001'), ' same => n,Set(E911_FROM_ID=)');
      assert.equal(plan.split('\n').filter((l) => /^exten => 911,/.test(l)).length, 1);
    });
  });

  // ------------------------------- the registered attempt, as documented ---

  describe('a registered phone\'s trunk attempt, in the form the carrier documents', () => {
    /**
     * The lines of one entry, run as Asterisk would run them, for one way
     * the attempts end: `ends` maps an endpoint to [DIALSTATUS, HANGUPCAUSE].
     * The phone's own location-table entry is run first, as the Gosub does.
     * Returns each Dial made, with the caller id it presented and the two
     * values the pre-dial handler is handed. Only the applications these
     * entries use are understood; anything else fails the test, so a new
     * kind of line cannot slip through unwalked.
     */
    const walk = (plan, number, endpoint, ends, over = {}) => {
      const v = {};
      const fill = (text) => text.replace(/\$\{([A-Za-z0-9_]+(?:\([a-z]+\))?)\}/g, (_, name) => v[name] ?? '');
      const truth = (expression) =>
        fill(expression).split(' | ').some((any) =>
          any.split(' & ').every((term) => {
            const parts = /^"([^"]*)"\s*(!?=)\s*"([^"]*)"$/.exec(term.trim());
            assert.ok(parts, `not a comparison this test can work out: ${term}`);
            return parts[2] === '=' ? parts[1] === parts[3] : parts[1] !== parts[3];
          }),
        );
      const dials = [];
      const run = (application) => {
        let m;
        if ((m = /^Set\(([A-Z0-9_]+)=\$\{IF\(\$\[(.*)\]\?1:0\)\}\)$/.exec(application))) v[m[1]] = truth(m[2]) ? '1' : '0';
        else if ((m = /^ExecIf\(\$\[(.*?)\]\?(.*)\)$/.exec(application))) return truth(m[1]) ? run(m[2]) : true;
        else if ((m = /^Set\(([^=]+)=(.*)\)$/.exec(application))) v[m[1].replace(/^__/, '')] = fill(m[2]);
        else if ((m = /^Dial\(PJSIP\/(\d+)@([A-Za-z0-9_-]+),,(.*)\)$/.exec(application))) {
          assert.equal(m[1], number, 'dialled as the bare digits');
          dials.push({ to: m[2], from: v['CALLERID(num)'] ?? '', pai: v.E911_SEND_PAI ?? '', geo: v.E911_SEND_GEO ?? '' });
          const [status, cause] = ends[m[2]] ?? assert.fail(`dialled ${m[2]}, which this case did not expect`);
          v.DIALSTATUS = status;
          v.HANGUPCAUSE = cause;
          // A call that is answered ends the dialplan when it is hung up.
          return status !== 'ANSWER';
        } else if (/^(?:NoOp|Log|UserEvent|TrySystem|Gosub)\(/.test(application)) return true;
        else if (application === 'Return()' || application === 'Hangup()') return false;
        else assert.fail(`an application this test does not know: ${application}`);
        return true;
      };
      const table = block(context(plan, 'e911-loc-1'), endpoint);
      for (const line of table.slice(1)) if (!run(app(line))) break;
      Object.assign(v, over);
      for (const line of block(plan, number).slice(1)) if (!run(app(line))) break;
      return dials;
    };
    const setCallback = (value, field = 'registered_callback') =>
      db.prepare(`UPDATE e911_locations SET ${field} = ? WHERE device_id = 100`).run(value);
    after(() => {
      setCallback('');
      setCallback('', 'callback_number');
    });
    const fromNum = (plan, endpoint) =>
      block(context(plan, 'e911-loc-1'), endpoint).filter((l) => l.includes('E911_FROM_NUM'));

    const HELD = '+16145550199'; // what the carrier was given when the phone was registered
    const RULE = '+16145550100'; // what the rule would give today, and the last resort's number

    for (const number of ['911', '933']) {
      test(`${number}: the companion carries the held number in From and the id in P-Asserted-Identity; a refusal is offered again exactly as before`, () => {
        setCallback(HELD);
        const plan = pbx.renderDialplan(1);
        const dials = walk(plan, number, 'acme-1001', {
          'telnyx-emergency': ['CHANUNAVAIL', '3'],
          [`${trunk}-e911`]: ['CHANUNAVAIL', '21'],
          [trunk]: ['ANSWER', '16'],
        });
        assert.deepEqual(dials, [
          { to: 'telnyx-emergency', from: 'from1', pai: '', geo: '' },
          { to: `${trunk}-e911`, from: HELD, pai: 'from1', geo: 'geo1' },
          // The last resort: the rule's number, no location id, no hand-made identity.
          { to: trunk, from: RULE, pai: '', geo: '' },
        ]);
      });

      test(`${number}: a companion that never left the switch hands the phone to the trunk in the old form, and then the last resort as before`, () => {
        setCallback(HELD);
        const plan = pbx.renderDialplan(1);
        const ends = { 'telnyx-emergency': ['CHANUNAVAIL', '3'], [`${trunk}-e911`]: ['CHANUNAVAIL', '3'] };
        assert.deepEqual(walk(plan, number, 'acme-1001', { ...ends, [trunk]: ['ANSWER', '16'] }), [
          { to: 'telnyx-emergency', from: 'from1', pai: '', geo: '' },
          { to: `${trunk}-e911`, from: HELD, pai: 'from1', geo: 'geo1' },
          { to: trunk, from: 'from1', pai: '', geo: 'geo1' },
        ]);
        // The trunk refuses that as registered: offered once more, as before.
        let refusals = 0;
        const dials = walk(plan, number, 'acme-1001', {
          ...ends,
          get [trunk]() { refusals += 1; return refusals === 1 ? ['CHANUNAVAIL', '1'] : ['ANSWER', '16']; },
        });
        assert.deepEqual(dials.slice(2), [
          { to: trunk, from: 'from1', pai: '', geo: 'geo1' },
          { to: trunk, from: RULE, pai: '', geo: '' },
        ]);
      });

      test(`${number}: nothing is placed twice when the carrier took the call, or did not reply`, () => {
        setCallback(HELD);
        const plan = pbx.renderDialplan(1);
        const companion = `${trunk}-e911`;
        // The first attempt connected, or reached the carrier: no second road.
        for (const end of [['ANSWER', '16'], ['BUSY', '17'], ['NOANSWER', '19']]) {
          assert.deepEqual(walk(plan, number, 'acme-1001', { 'telnyx-emergency': end }).map((d) => d.to), ['telnyx-emergency']);
        }
        // The companion connected, was answered busy, rang out, or the carrier never replied.
        for (const end of [['ANSWER', '16'], ['BUSY', '17'], ['NOANSWER', '19'], ['CHANUNAVAIL', '18'], ['CONGESTION', '34']]) {
          assert.deepEqual(
            walk(plan, number, 'acme-1001', { 'telnyx-emergency': ['CONGESTION', '34'], [companion]: end }).map((d) => d.to),
            ['telnyx-emergency', companion],
            end.join(' '),
          );
        }
      });

      test(`${number}: a phone with no registered address goes by the trunk exactly as before, and never by the companion`, () => {
        const plan = pbx.renderDialplan(1);
        for (const end of [['CHANUNAVAIL', '21'], ['CHANUNAVAIL', '3'], ['ANSWER', '16']]) {
          assert.deepEqual(walk(plan, number, 'acme-1002', { 'telnyx-emergency': ['CHANUNAVAIL', '3'], [trunk]: end }), [
            { to: 'telnyx-emergency', from: RULE, pai: '', geo: '' },
            { to: trunk, from: RULE, pai: '', geo: '' },
          ]);
        }
      });

      test(`${number}: a registered phone with no number to present goes by the trunk in the old form`, () => {
        const plan = pbx.renderDialplan(1);
        const dials = walk(plan, number, 'acme-1001', { 'telnyx-emergency': ['CHANUNAVAIL', '3'], [trunk]: ['ANSWER', '16'] }, { E911_FROM_NUM: '' });
        assert.deepEqual(dials.map((d) => [d.to, d.from, d.pai]), [['telnyx-emergency', 'from1', ''], [trunk, 'from1', '']]);
      });
    }

    test('the number is the one the carrier holds, else the one on file from before that was kept, else the rule\'s', () => {
      setCallback(HELD);
      assert.deepEqual(fromNum(pbx.renderDialplan(1), 'acme-1001'), [` same => n,Set(E911_FROM_NUM=${HELD})`]);
      // Registered before the portal kept what it gave the carrier: the
      // number on file is what it gave, ten digits read as +1 and those.
      setCallback('');
      setCallback('6145550142', 'callback_number');
      assert.deepEqual(fromNum(pbx.renderDialplan(1), 'acme-1001'), [' same => n,Set(E911_FROM_NUM=+16145550142)']);
      // Nothing on file at all: the rule's number, the same one E911_CALLBACK has.
      setCallback('', 'callback_number');
      const plan = pbx.renderDialplan(1);
      assert.deepEqual(fromNum(plan, 'acme-1001'), [` same => n,Set(E911_FROM_NUM=${RULE})`]);
      assert.ok(block(context(plan, 'e911-loc-1'), 'acme-1001').includes(` same => n,Set(E911_CALLBACK=${RULE})`));
      // Written beside the ids, after the last-resort number, and nowhere else.
      const table = block(context(plan, 'e911-loc-1'), 'acme-1001');
      assert.equal(table.indexOf(` same => n,Set(E911_FROM_NUM=${RULE})`), table.indexOf(` same => n,Set(E911_CALLBACK=${RULE})`) + 1);
      assert.deepEqual(fromNum(plan, 'acme-1002'), [], 'a phone with no registered address has none');
      assert.deepEqual(fromNum(plan, '_[0-9a-z].'), []);
    });

    test('nothing but a telephone number is written as one, whatever is stored', () => {
      for (const hostile of [
        '+1614)\nexten => 911,1,Hangup(',
        '+16145550199;x',
        '+1 (614) 555-0199',
        '${SHELL(id)}',
        '+16145550199"',
        '+1234567890123456789',
        'sip:+16145550199@evil',
      ]) {
        setCallback(hostile);
        setCallback(hostile, 'callback_number');
        const plan = pbx.renderDialplan(1);
        assert.deepEqual(fromNum(plan, 'acme-1001'), [` same => n,Set(E911_FROM_NUM=${RULE})`], JSON.stringify(hostile));
        assert.equal(plan.split('\n').filter((l) => /^exten => 911,/.test(l)).length, 1);
        assert.deepEqual(shellEscapes(plan), []);
      }
      // And with no number anywhere -- the rule's is not one either -- it is
      // written empty, which sends the phone by the trunk in the old form.
      const held = db.prepare('SELECT id, e164 FROM dids WHERE tenant_id = 1 ORDER BY id').all();
      db.prepare("UPDATE dids SET e164 = 'not a number ' || id WHERE tenant_id = 1").run();
      const none = pbx.renderDialplan(1);
      for (const d of held) db.prepare('UPDATE dids SET e164 = ? WHERE id = ?').run(d.e164, d.id);
      assert.deepEqual(fromNum(none, 'acme-1001'), [' same => n,Set(E911_FROM_NUM=)']);
      setCallback('');
      setCallback('', 'callback_number');
    });

    test('an account with no trunk of its own has no part of it: no number, no companion, no identity by hand', () => {
      for (const tenantId of [2, 3]) {
        const plan = pbx.renderDialplan(tenantId);
        assert.doesNotMatch(plan, /E911_FROM_NUM|E911_SEND_PAI|E911_AS_FILED|E911_BY_TRUNK|E911_TRY|-e911\b/);
      }
      // The same account with its trunk disabled is back to one attempt and no companion.
      db.prepare("UPDATE trunks SET status = 'disabled' WHERE owner_type = 'tenant' AND owner_id = 1").run();
      const single = pbx.renderDialplan(1);
      const trunks = pbx.renderTrunks();
      db.prepare("UPDATE trunks SET status = 'registered' WHERE owner_type = 'tenant' AND owner_id = 1").run();
      assert.doesNotMatch(single, /E911_FROM_NUM|E911_SEND_PAI|-e911\b/);
      assert.doesNotMatch(trunks, /-e911\]/);
    });
  });

  // ------------------------------------------- the companion endpoint ---

  describe('the companion endpoint, beside the trunk', () => {
    /** One section of a PJSIP file by its header, with the type to tell same-named sections apart. */
    const section = (conf, name, type) => {
      const at = conf.indexOf(`\n[${name}]\ntype=${type}\n`);
      if (at < 0) return null;
      const end = conf.indexOf('\n\n', at + 1);
      return conf.slice(at + 1, end < 0 ? undefined : end).split('\n');
    };
    const id = () => trunk.replace('trunk-', '');

    test('is written for the trunk the account\'s 911 calls use, with exactly these options', () => {
      const conf = pbx.renderTrunks();
      assert.deepEqual(section(conf, `${trunk}-e911`, 'endpoint'), [
        `[${trunk}-e911]`,
        'type=endpoint',
        'context=e911-outbound-only',
        'identify_by=ip',
        'accountcode=tenant-1',
        'disallow=all',
        'allow=opus,ulaw,alaw',
        't38_udptl=yes',
        't38_udptl_ec=redundancy',
        't38_udptl_maxdatagram=1440',
        `aors=${trunk}`,
        'transport=transport-udp',
        `outbound_auth=${trunk}`,
        'from_domain=sip.telnyx.com',
        'dtmf_mode=auto_info',
        'rtp_symmetric=yes',
        'force_rport=yes',
        'rewrite_contact=yes',
        'direct_media=no',
        'send_pai=no',
        'send_rpid=no',
        'trust_id_outbound=yes',
      ]);
      // One of each option, so no later line quietly overrides an earlier one.
      const keys = section(conf, `${trunk}-e911`, 'endpoint').slice(1).map((l) => l.split('=')[0]);
      assert.deepEqual(keys, [...new Set(keys)]);
      // It only places calls: nothing registers as it, and nothing arriving is matched to it.
      assert.equal(conf.match(new RegExp(`^\\[${trunk}-e911`, 'gm')).length, 1, 'one section of that name, and no -reg or -identify');
      assert.doesNotMatch(conf, new RegExp(`^endpoint=${trunk}-e911$`, 'm'));
      assert.doesNotMatch(conf, /^\[e911-outbound-only\]/m);
      // The context it names is defined nowhere, so nothing could reach anything through it.
      for (const tenantId of [1, 2, 3]) assert.doesNotMatch(pbx.renderDialplan(tenantId), /\[e911-outbound-only\]/);
      // Not for the platform's trunk, which an account's 911 call never uses.
      assert.doesNotMatch(conf, /^\[trunk-1-e911\]/m);
      assert.match(route.companionOf(trunk), new RegExp(`^${trunk}-e911$`));
      assert.equal(route.isCompanion(`${trunk}-e911`), true);
      assert.equal(route.isCompanion(trunk), false);
    });

    test('every trunk is matched to an arriving call by where it comes from, never by the name a caller puts in From', () => {
      // With Asterisk's default (username,ip) an INVITE from anywhere with
      // From: sip:trunk-<id>@... is taken for the trunk, which has no inbound
      // auth, and lands in the account's own dialling context.
      const conf = pbx.renderTrunks();
      const endpoints = conf.split(/\n\s*\n/)
        .map((block) => block.trim().match(/^\[([^\]]+)\]\ntype=endpoint\n([\s\S]*)$/))
        .filter((m) => m && /^trunk-/.test(m[1]));
      assert.ok(endpoints.length >= 2, 'a platform trunk and an account trunk are rendered');
      for (const [, name, body] of endpoints) {
        assert.match(body, /^identify_by=ip$/m, `${name} identifies by ip only`);
        assert.doesNotMatch(body, /^identify_by=.*username/m, name);
      }
    });

    test('the trunk\'s own sections are written exactly as they were', () => {
      const conf = pbx.renderTrunks();
      assert.deepEqual(section(conf, `${trunk}-reg`, 'registration'), [
        `[${trunk}-reg]`, 'type=registration', 'transport=transport-udp', `outbound_auth=${trunk}`,
        'server_uri=sip:sip.telnyx.com:5060', 'client_uri=sip:acmeuser@sip.telnyx.com:5060',
        'retry_interval=60', 'forbidden_retry_interval=600', 'expiration=3600', 'line=yes', `endpoint=${trunk}`,
      ]);
      assert.deepEqual(section(conf, trunk, 'aor'), [`[${trunk}]`, 'type=aor', 'contact=sip:sip.telnyx.com:5060', 'qualify_frequency=60']);
      assert.deepEqual(section(conf, trunk, 'endpoint'), [
        `[${trunk}]`, 'type=endpoint', 'context=tenant-1', 'identify_by=ip', 'accountcode=tenant-1', 'disallow=all', 'allow=opus,ulaw,alaw',
        't38_udptl=yes', 't38_udptl_ec=redundancy', 't38_udptl_maxdatagram=1440', `aors=${trunk}`, 'transport=transport-udp',
        `outbound_auth=${trunk}`, 'from_domain=sip.telnyx.com', 'send_pai=yes', 'dtmf_mode=auto_info', 'rtp_symmetric=yes',
        'force_rport=yes', 'rewrite_contact=yes', 'direct_media=no',
        '; max_channels=100 raises the outbound ceiling; see [outbound-tenant-*]',
      ]);
      assert.deepEqual(section(conf, `${trunk}-identify`, 'identify'), [
        `[${trunk}-identify]`, 'type=identify', `endpoint=${trunk}`, 'match=sip.telnyx.com',
      ]);
      // Every identify section still names the endpoint it always did.
      assert.deepEqual([...conf.matchAll(/^endpoint=(.*)$/gm)].map((m) => m[1]), ['trunk-1', trunk, trunk]);
      // And the companion comes after all of them, so nothing above it moved.
      const companion = conf.indexOf(`[${trunk}-e911]`);
      assert.ok(companion > conf.indexOf(`[${trunk}-identify]`));
      assert.equal(
        conf.slice(0, conf.lastIndexOf('\n; ----', companion)).length,
        conf.indexOf('\n; ---- Acme own: the same connection'),
      );
    });

    test('follows the trunk: encryption, no credentials, a second trunk, a cancelled account', () => {
      const own = db.prepare("SELECT * FROM trunks WHERE owner_type = 'tenant' AND owner_id = 1").get();
      try {
        // On TLS the trunk requires SRTP, and so does its companion.
        db.prepare("UPDATE trunks SET transport = 'transport-tls-carrier' WHERE id = ?").run(own.id);
        const tls = section(pbx.renderTrunks(), `${trunk}-e911`, 'endpoint');
        assert.ok(tls.includes('transport=transport-tls-carrier'));
        assert.ok(tls.includes('media_encryption=sdes') && tls.includes('media_encryption_optimistic=no'));
        db.prepare("UPDATE trunks SET transport = ? WHERE id = ?").run(own.transport, own.id);

        // An IP-authenticated trunk has no credentials, and neither does the companion.
        db.prepare("UPDATE trunks SET username = '' WHERE id = ?").run(own.id);
        const plain = section(pbx.renderTrunks(), `${trunk}-e911`, 'endpoint');
        assert.ok(!plain.some((l) => l.startsWith('outbound_auth=')));
        db.prepare('UPDATE trunks SET username = ? WHERE id = ?').run(own.username, own.id);

        // A second trunk of the same account is not the one 911 uses, and gets none.
        const second = db
          .prepare(`INSERT INTO trunks (name, host, username, owner_type, owner_id, provider) VALUES ('Acme spare', 'sip2.telnyx.com', 'spare', 'tenant', 1, 'telnyx')`)
          .run().lastInsertRowid;
        const both = pbx.renderTrunks();
        db.prepare('DELETE FROM trunks WHERE id = ?').run(second);
        assert.ok(section(both, `${trunk}-e911`, 'endpoint'));
        assert.equal(section(both, `trunk-${second}-e911`, 'endpoint'), null);

        // A cancelled account has no trunk written, and no companion.
        db.prepare("UPDATE tenants SET status = 'cancelled' WHERE id = 1").run();
        const gone = pbx.renderTrunks();
        db.prepare("UPDATE tenants SET status = 'active' WHERE id = 1").run();
        assert.doesNotMatch(gone, /-e911\]/);
        assert.match(gone, /not configured: the account is cancelled/);
      } finally {
        db.prepare('UPDATE trunks SET transport = ?, username = ? WHERE id = ?').run(own.transport, own.username, own.id);
        db.prepare("UPDATE tenants SET status = 'active' WHERE id = 1").run();
      }
      assert.equal(id(), String(own.id));
    });

    test('a trunk name nobody should have typed stays a comment', () => {
      const own = db.prepare("SELECT * FROM trunks WHERE owner_type = 'tenant' AND owner_id = 1").get();
      db.prepare('UPDATE trunks SET name = ? WHERE id = ?').run('Acme\n[trunk-1]\ntype=endpoint;(x)', own.id);
      const conf = pbx.renderTrunks();
      db.prepare('UPDATE trunks SET name = ? WHERE id = ?').run(own.name, own.id);
      assert.match(conf, /^; ---- Acme \[trunk-1\] type=endpoint x: the same connection, for 911 and 933 from a registered phone$/m);
      assert.equal(conf.match(/^\[trunk-1\]$/gm).length, 2, 'the platform trunk\'s aor and endpoint, and nothing more');
    });
  });

  // ------------------------------- the switch's answer, about the companion ---

  describe('when the companion is not on the switch', () => {
    const accounts = () => pbx.emergencyRouteAccounts();

    test('it is a warning naming it, never a failure, and an account with no road still fails', () => {
      const v = route.emergencyRouteVerdict(accounts().filter((a) => a.id === 1), { listing: listing(row('acme-1001/1001'), row(trunk)) });
      assert.equal(v.level, 'warn');
      assert.match(v.headline, /^REGISTERED PHONES ARE SENT TO THE CARRIER IN THE FORM IT REFUSED on 1 of 1 account\(s\)/);
      assert.match(v.headline, new RegExp(`Acme \\(2 phones\\) -- ${trunk}-e911 is not on the switch, so its registered phones' 911 calls go by ${trunk} as before`));
      assert.doesNotMatch(v.headline, /WILL NOT CONNECT/);
      assert.match(v.detail, /offers it again as an unregistered caller/);
      assert.match(v.fix, new RegExp(`sudo asterisk -rx "pjsip show endpoint ${trunk}-e911"`));
      assert.match(v.fix, /\/var\/log\/asterisk\/messages/);
      assert.match(v.fix, /dial 933/);
      assert.deepEqual(v.without, []);

      // With it there, it passes.
      const fine = route.emergencyRouteVerdict(accounts().filter((a) => a.id === 1), { listing: listing(row(trunk), row(`${trunk}-e911`)) });
      assert.equal(fine.level, 'ok');

      // Accounts with no road at all are still the failure, whatever else is said.
      const worse = route.emergencyRouteVerdict(accounts(), { listing: listing(row(trunk)) });
      assert.equal(worse.level, 'bad');
      assert.deepEqual(worse.without.map((a) => a.name), ['Birch', 'Cedar']);

      // The companion alone, with the trunk gone, is still a road.
      const alone = route.emergencyRouteVerdict(accounts().filter((a) => a.id === 1), { listing: listing(row(`${trunk}-e911`)) });
      assert.notEqual(alone.level, 'bad');
    });

    test('the doctor counts the companion as the portal\'s own endpoint, and the sync says it is missing after a reload', () => {
      const doctor = fs.readFileSync(path.join(REPO, 'scripts', 'asterisk-doctor.mjs'), 'utf8');
      assert.match(doctor, /\.concat\(db\.prepare\('SELECT id FROM trunks'\)\.all\(\)\.map\(\(r\) => companionOf\(`trunk-\$\{r\.id\}`\)\)\)/);
      assert.match(doctor, /companionOf, emergencyRouteVerdict \} = await import\('\.\.\/server\/src\/lib\/emergency-route\.js'\)/);

      db.prepare("UPDATE devices SET status = 'disabled' WHERE tenant_id IN (2, 3)").run();
      try {
        const bin = path.join(dir, 'bin-companion');
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(path.join(bin, 'list.txt'), listing(row(trunk)));
        fs.writeFileSync(
          path.join(bin, 'asterisk'),
          `#!/bin/sh\ncase "$2" in\n  "pjsip list endpoints") cat ${bin}/list.txt ;;\n  *) echo "Module reloaded." ;;\nesac\n`,
          { mode: 0o755 },
        );
        const etc = path.join(dir, 'etc-companion');
        fs.mkdirSync(etc, { recursive: true });
        const out = spawnSync(process.execPath, [SYNC], {
          cwd: REPO,
          env: {
            ...process.env, ASTERISK_ETC: etc, APPLY_SPOOL: path.join(dir, 'spool-companion'),
            VOICEMAIL_DIR: path.join(dir, 'vm-companion'), PATH: `${bin}:${process.env.PATH}`,
          },
          encoding: 'utf8',
        });
        assert.equal(out.status, 0, out.stderr);
        assert.match(out.stderr, new RegExp(`WARNING {2}REGISTERED PHONES ARE SENT TO THE CARRIER IN THE FORM IT REFUSED[^\\n]*${trunk}-e911 is not on the switch`));
        // What it wrote has the companion, for the switch to load.
        assert.match(fs.readFileSync(path.join(etc, 'pjsip.d', 'trunks.conf'), 'utf8'), new RegExp(`^\\[${trunk}-e911\\]$`, 'm'));
      } finally {
        db.prepare("UPDATE devices SET status = 'active' WHERE tenant_id IN (2, 3)").run();
      }
    });

    test('the guide says how to prove it, and how to share a capture without the credentials', () => {
      const guide = fs.readFileSync(path.join(REPO, 'docs', 'deploy-centos10.md'), 'utf8');
      const readme = fs.readFileSync(path.join(REPO, 'README.md'), 'utf8');
      const sample = fs.readFileSync(path.join(REPO, 'deploy', 'asterisk', 'pjsip-emergency.conf'), 'utf8');
      const step = guide.slice(guide.indexOf('#### Proving the registered form'), guide.indexOf('### Emergency calls: the callback number'));
      assert.ok(step.length > 200, 'no "Proving the registered form" in the 911 section');
      assert.match(step, /sudo \.\/scripts\/update\.sh/);
      assert.match(step, /sudo asterisk -rx "pjsip show endpoint trunk-4-e911"/);
      assert.match(step, /send_pai : false/);
      assert.match(step, /pjsip set logger on/);
      assert.match(step, /pjsip set logger off/);
      assert.match(step, /\*\*Dial 933 from the desk phone\*\*/);
      assert.match(step, /\*\*A pass reads back\*\* that phone's \*\*callback number\*\*/);
      assert.match(step, /delete every `Authorization:` and `Proxy-Authorization:` line/);
      // "Not yet proven" says what changed and what 933 must now read back.
      const unproven = guide.slice(guide.indexOf('**Not yet proven.**'), guide.indexOf('#### Proving the registered form'));
      assert.match(unproven, /\*\*What changed:\*\*/);
      assert.match(unproven, /\*\*What the 933 test must now read back\*\*/);
      assert.match(unproven, /P-Asserted-Identity: <sip:SIP_FROM_ID@sip\.telnyx\.com>/);
      assert.match(readme, /`trunk-<id>-e911`/);
      assert.match(readme, /REGISTERED PHONES ARE SENT TO THE CARRIER IN THE FORM IT REFUSED/);
      // The hand-installed file says what it sends, and what would have to change.
      assert.match(sample, /NOT the form Telnyx\n; documents/);
      assert.match(sample, /send_pai=no/);
      assert.match(sample, /trunk-<id>-e911/);
    });
  });

  // -------------------------------------------- when no road connected ---

  describe('when the switch reports that the call did not connect', () => {
    test('the call\'s own row says so, in words, beside what became of the notice', async () => {
      const out = await placedThenFailed({ tenantId: 3, endpoint: 'cedar-1001', deviceId: '300' }, { by: 'telnyx-emergency' });
      assert.equal(out.recorded, true);
      const [call] = rows(3);
      assert.equal(rows(3).length, 1, 'a second row for one call');
      assert.equal(call.call_outcome, 'failed');
      assert.equal(call.call_status, 'CHANUNAVAIL');
      assert.equal(call.call_cause, '3');
      assert.match(call.call_reason, /^The switch has no emergency trunk it can use: telnyx-emergency is not installed on it/);
      assert.match(call.call_reason, /The call never left the switch \(CHANUNAVAIL, cause 3\)\./);
      assert.match(call.call_reason, /This account has no carrier trunk of its own for the switch to try instead\.$/);
      // The notice's own result is untouched by it.
      assert.equal(call.notify_status, 'no_target');
    });

    test('through the manager interface, from the line the switch really runs', async () => {
      const call = placed();
      await notice.recordEmergencyCall(call);
      const line = block(pbx.renderDialplan(1), '911').find((l) => l.includes('UserEvent(EmergencyCallFailed,'));
      const raised = raisedAs(line, {
        UNIQUEID: call.uniqueid, DIALSTATUS: 'CHANUNAVAIL', HANGUPCAUSE: '1',
        E911_FIRST_STATUS: 'CHANUNAVAIL', E911_FIRST_CAUSE: '3', 'CHANNEL(endpoint)': 'acme-1001', E911_DEVICE: '100',
      });
      assert.equal(raised.EBy, trunk);
      const driver = new pbx.AmiDriver({ host: '127.0.0.1', port: 9, username: 'u', password: 'p', reconnect: false });
      try {
        driver.client.emit('event', raised);
        await until(() => rows(1).find((r) => r.call_outcome === 'failed' && r.call_alerted_at), 'the failure to be recorded');
      } finally {
        driver.client.close();
      }
      const [row] = rows(1);
      assert.equal(row.uniqueid, call.uniqueid);
      assert.equal(row.call_status, 'CHANUNAVAIL');
      assert.equal(row.call_cause, '1');
      assert.match(row.call_reason, /^Tried by two roads\. First telnyx-emergency: the switch has no emergency trunk it can use/);
      assert.match(row.call_reason, /\(CHANUNAVAIL, cause 3\)\. Then the account's own carrier trunk \(trunk-\d+\): the carrier answered 404 -- this phone's number or address is not enabled for emergency calls there \(CHANUNAVAIL, cause 1\)\.$/);
    });

    test('each way an attempt can end is said in words somebody can act on', () => {
      const said = (status, cause, by = 'trunk-9') => notice.callFailure({ status, cause, by }).reason;
      assert.match(said('CHANUNAVAIL', '3', 'telnyx-emergency'), /the switch has no emergency trunk/i);
      assert.match(said('CHANUNAVAIL', '3'), /could not use the account's own carrier trunk \(trunk-9\): it is not loaded on the switch, or the carrier is not answering it/);
      assert.match(said('CHANUNAVAIL', '1'), /the carrier answered 404 -- this phone's number or address is not enabled for emergency calls there/i);
      assert.match(said('CHANUNAVAIL', '21'), /the carrier refused the call \(401 or 403\)/i);
      assert.match(said('CHANUNAVAIL', '18'), /the carrier did not reply/i);
      // Asterisk's cause for a 4xx it has no other name for -- what a carrier
      // that cannot read a header answers with.
      assert.match(said('CHANUNAVAIL', '127'), /rejected the call as the switch sent it \(a 4xx reply other than 404, 401 or 403\)/);
      assert.match(said('CONGESTION', '34'), /could not be reached \(a network or DNS fault\), or it answered that it is unavailable \(503\)/);
      assert.match(said('BUSY', '17'), /answered busy/);
      assert.match(said('NOANSWER', '19'), /nobody answered/);
      assert.match(said('CHANUNAVAIL', ''), /could not be reached, or refused the call \(CHANUNAVAIL\)/);
      assert.match(said('', ''), /^The call failed \(no status\)\.$/);

      // A first attempt the carrier answered is not followed by a second, and
      // the sentence does not pretend it was.
      const once = notice.callFailure({
        status: 'BUSY', cause: '17', by: 'trunk-9', first: 'telnyx-emergency', firstStatus: 'BUSY', firstCause: '17',
      }).reason;
      assert.match(once, /^By telnyx-emergency: the carrier answered busy \(BUSY, cause 17\)\. The account's own trunk was not tried/);
      // What to do names the doctor and the test that proves the repair.
      const { fix } = notice.callFailure({ status: 'CHANUNAVAIL', cause: '3' });
      assert.match(fix, /sudo node scripts\/asterisk-doctor\.mjs/);
      assert.match(fix, /dial 933 \(never 911\)/);
      assert.match(fix, /AND saying emergency routing is active/);
    });

    test('a failure for a call the portal never heard announced is still recorded, and says no notice went', async () => {
      const out = await notice.recordEmergencyCallFailure(failed());
      assert.equal(out.recorded, true);
      const [row] = rows(1);
      assert.equal(row.call_outcome, 'failed');
      assert.equal(row.kind, '911');
      // The phone found the way the announcement finds it: by its id.
      assert.equal(row.endpoint, 'acme-1001');
      assert.equal(row.extension, '1001');
      assert.equal(row.notify_status, 'failed');
      assert.match(row.notify_error, /was not told when this call was placed, so it sent no on-site notice/);
      assert.equal(smtp.state.accepted.length, 1, 'the operator is told all the same');
    });

    test('the same report twice records and emails once', async () => {
      const call = placed();
      await notice.recordEmergencyCall(call);
      const report = failed({ uniqueid: call.uniqueid });
      assert.equal((await notice.recordEmergencyCallFailure(report)).recorded, true);
      const again = await notice.recordEmergencyCallFailure(report);
      assert.equal(again.recorded, false);
      assert.equal(again.reason, 'already recorded');
      assert.equal(rows(1).length, 1);
      assert.equal(failureMails().length, 1);
    });

    test('another account\'s id cannot mark this account\'s call', async () => {
      const call = placed();
      await notice.recordEmergencyCall(call);
      await notice.recordEmergencyCallFailure(failed({ tenantId: 2, uniqueid: call.uniqueid, deviceId: '100' }));
      assert.equal(rows(1)[0].call_outcome, '', "account 1's call was marked by an event naming account 2");
      // It is recorded under the account it named, without account 1's phone.
      const [theirs] = rows(2);
      assert.equal(theirs.call_outcome, 'failed');
      assert.equal(theirs.device_id, null);
      assert.equal(theirs.extension, '');
    });

    test('a failed test does not mark the real call with the same id, or the other way about', async () => {
      const call = placed();
      await notice.recordEmergencyCall(call);
      await notice.recordEmergencyCallFailure(failed({ uniqueid: call.uniqueid, kind: '933' }));
      const mine = rows(1);
      assert.deepEqual(mine.map((r) => [r.kind, r.call_outcome]), [['911', ''], ['933', 'failed']]);
      // Anything that is not the test number is the real thing.
      await notice.recordEmergencyCallFailure(failed({ kind: 'nonsense' }));
      assert.equal(rows(1).at(-1).kind, '911');
    });

    test('hostile values reach the row as a status, a number and a name, or not at all', async () => {
      const call = placed();
      await notice.recordEmergencyCall(call);
      const out = await notice.recordEmergencyCallFailure({
        tenantId: 1,
        kind: '911',
        uniqueid: `${call.uniqueid}\r\nETenant: 2`,
        status: 'CHANUNAVAIL\r\nBcc: x@evil.example<script>',
        cause: '3; DROP TABLE emergency_calls',
        by: '<img src=x onerror=1>trunk-7',
        first: { toString() { throw new Error('no'); } },
        firstStatus: ['CONGESTION'],
        firstCause: null,
        endpoint: 'acme-1001\nX: y',
        deviceId: '100 OR 1=1',
      });
      // The id with its line break is no call's id: a row of its own, under
      // this account, and the announced call is not marked by it.
      assert.equal(out.recorded, true);
      const mine = rows(1);
      assert.equal(mine[0].call_outcome, '');
      const made = mine.at(-1);
      assert.match(made.call_status, /^[A-Z]{0,20}$/);
      assert.match(made.call_cause, /^\d{0,3}$/);
      assert.doesNotMatch(made.call_reason, /[<>\r\n]|script|DROP|evil/);
      assert.doesNotMatch(made.uniqueid, /[\r\n :]/);
      // And the email it sends has one subject line and no header from the event.
      const mail = failureMails().at(-1).raw;
      assert.equal(header(mail, 'Subject'), 'Acme: A 911 CALL DID NOT CONNECT');
      assert.doesNotMatch(mail.split('\r\n\r\n')[0], /evil\.example/);
    });

    test('an event with nothing usable on it is dropped without a throw', async () => {
      const throwing = { get tenantId() { throw new Error('boom'); } };
      for (const event of [undefined, null, {}, 'x', 7, { tenantId: 'abc' }, { tenantId: -1 }, { tenantId: 999, uniqueid: 'u' }, throwing]) {
        const out = await notice.recordEmergencyCallFailure(event);
        assert.equal(out.recorded, false);
      }
      assert.equal(db.prepare('SELECT count(*) AS n FROM emergency_calls').get().n, 0);
      assert.equal(smtp.state.accepted.length, 0);
      // And through the driver, where a throw would cost every later event.
      const driver = new pbx.AmiDriver({ host: '127.0.0.1', port: 9, username: 'u', password: 'p', reconnect: false });
      try {
        assert.doesNotThrow(() => driver.client.emit('event', { Event: 'UserEvent', UserEvent: 'EmergencyCallFailed' }));
        assert.doesNotThrow(() => driver.client.emit('event', { Event: 'UserEvent', UserEvent: 'EmergencyCallFailed', ETenant: {}, EId: [] }));
      } finally {
        driver.client.close();
      }
    });

    test('the page\'s list carries the outcome, and a call nothing was reported about reads as not known', async () => {
      await notice.recordEmergencyCall(placed({ kind: '933' }));
      await placedThenFailed();
      const [latest, earlier] = notice.recentEmergencyCalls(1);
      assert.equal(latest.call_outcome, 'failed');
      assert.equal(latest.call_status, 'CHANUNAVAIL');
      assert.equal(latest.call_cause, '3');
      assert.match(latest.call_reason, /no emergency trunk/);
      assert.ok(latest.call_alerted_at);
      assert.equal(latest.call_alert_error, '');
      // Everything the list already answered is still there, unchanged.
      for (const key of ['id', 'kind', 'test', 'at', 'at_local', 'extension', 'notify_status', 'notify_error', 'operator_alerted_at']) {
        assert.ok(key in latest, `${key} is gone from the answer`);
      }
      // Not "connected": nothing reports that.
      assert.equal(earlier.call_outcome, '');
      assert.equal(earlier.call_reason, '');
      assert.equal(earlier.call_alerted_at, null);
    });
  });

  // ------------------------------- refused as registered, offered again ---

  describe('when the carrier refuses a call as the phone is registered', () => {
    const retried = (over = {}) => ({
      tenantId: 1, kind: '911', uniqueid: id(), endpoint: 'acme1001', deviceId: '100',
      status: 'CHANUNAVAIL', cause: '1', by: trunk, ...over,
    });
    const refusedMails = () => smtp.state.accepted.filter((m) => /REFUSED/.test(header(m.raw, 'Subject')));
    const placedThenRetried = async (call = {}, retry = {}) => {
      const first = placed(call);
      await notice.recordEmergencyCall(first);
      const out = await notice.recordEmergencyCallRetry(
        retried({ tenantId: first.tenantId, kind: first.kind, uniqueid: first.uniqueid, ...retry }),
      );
      return { ...out, uniqueid: first.uniqueid };
    };

    test('the row says it was refused and offered again, and neither that it connected nor that it failed', async () => {
      const out = await placedThenRetried();
      assert.equal(out.recorded, true);
      assert.equal(rows(1).length, 1, 'a second row for one call');
      const [row] = rows(1);
      assert.equal(row.call_outcome, 'retried');
      assert.equal(row.call_status, 'CHANUNAVAIL');
      assert.equal(row.call_cause, '1');
      assert.match(row.call_reason, /^The carrier refused this call as the phone is registered \(by trunk-\d+\): the carrier answered 404 -- this phone's number or address is not enabled for emergency calls there \(CHANUNAVAIL, cause 1\)\./);
      assert.match(row.call_reason, /The switch offered it again by the same trunk, presenting the phone's callback number and no registered address\./);
      assert.match(row.call_reason, /Nothing has reported that attempt failing\./);
      assert.match(row.call_reason, /a national centre that is not given the address/);
      assert.doesNotMatch(row.call_reason, /DID NOT CONNECT|the call connected|did not connect/i);
      // The notice's own result is untouched by it.
      assert.equal(row.notify_status, 'sent');

      // The page's list carries it under its own outcome.
      const [latest] = notice.recentEmergencyCalls(1);
      assert.equal(latest.call_outcome, 'retried');
      assert.ok(latest.call_alerted_at);

      // And the operator is told, in words that do not say the call failed.
      assert.equal(refusedMails().length, 1);
      assert.equal(header(refusedMails()[0].raw, 'Subject'), 'Acme: A 911 CALL WAS REFUSED AS REGISTERED and offered again without its address');
      assert.deepEqual([...refusedMails()[0].to].sort(), ['ops@skyway.example.com', 'support@reseller.example.com']);
      assert.equal(failureMails().length, 0);

      // What to do names the registration, the test that proves it, and the guide.
      const { fix } = notice.callRetry(retried());
      assert.match(fix, /Save & register/);
      assert.match(fix, /dial 933 \(never 911\)/);
      assert.match(fix, /"Emergency calls: the road to the carrier" in docs\/deploy-centos10\.md/);
    });

    test('through the manager interface, from the lines the switch really runs: refused, offered again, and then failed as well', async () => {
      const call = placed();
      await notice.recordEmergencyCall(call);
      const lines = block(pbx.renderDialplan(1), '911');
      // The line is ExecIf(...?UserEvent(...)): one closing parenthesis more than the event's own.
      const told = lines.find((l) => l.includes('UserEvent(EmergencyCallRetried,')).slice(0, -1);
      const first = raisedAs(told, {
        UNIQUEID: call.uniqueid, DIALSTATUS: 'CHANUNAVAIL', HANGUPCAUSE: '1', 'CHANNEL(endpoint)': 'acme-1001', E911_DEVICE: '100',
      });
      assert.equal(first.UserEvent, 'EmergencyCallRetried');
      assert.equal(first.EBy, trunk);
      const driver = new pbx.AmiDriver({ host: '127.0.0.1', port: 9, username: 'u', password: 'p', reconnect: false });
      try {
        driver.client.emit('event', first);
        await until(() => rows(1).find((r) => r.call_outcome === 'retried' && r.call_alerted_at), 'the refusal to be recorded');
        assert.equal(rows(1)[0].call_cause, '1');
        assert.equal(failureMails().length, 0);

        // The last attempt fails too: the report that follows is the later
        // and the worse news, and replaces what the row said.
        const report = raisedAs(lines.find((l) => l.includes('UserEvent(EmergencyCallFailed,')), {
          UNIQUEID: call.uniqueid, DIALSTATUS: 'CHANUNAVAIL', HANGUPCAUSE: '21',
          E911_FIRST_STATUS: 'CHANUNAVAIL', E911_FIRST_CAUSE: '3', E911_PLAIN: '1',
          E911_TRUNK_STATUS: 'CHANUNAVAIL', E911_TRUNK_CAUSE: '1', 'CHANNEL(endpoint)': 'acme-1001', E911_DEVICE: '100',
        });
        assert.equal(report.EPlain, '1');
        driver.client.emit('event', report);
        await until(() => rows(1).find((r) => r.call_outcome === 'failed') && failureMails().length === 1, 'the failure to replace it');
      } finally {
        driver.client.close();
      }
      assert.equal(rows(1).length, 1);
      const [row] = rows(1);
      assert.equal(row.call_status, 'CHANUNAVAIL');
      assert.equal(row.call_cause, '21');
      assert.match(row.call_reason, /^Tried by two roads, and then again as an unregistered caller\. First telnyx-emergency: the switch has no emergency trunk it can use/);
      assert.match(row.call_reason, /Then the account's own carrier trunk \(trunk-\d+\), as the phone is registered: the carrier answered 404 [^.]* \(CHANUNAVAIL, cause 1\)\./);
      assert.match(row.call_reason, /Then the same trunk again, presenting the phone's callback number and no registered address: the carrier refused the call \(401 or 403\) [^.]*\(CHANUNAVAIL, cause 21\)\.$/);
      // A real call: both messages are sent, the second saying the worse thing.
      assert.equal(refusedMails().length, 1);
      assert.equal(header(failureMails()[0].raw, 'Subject'), 'Acme: A 911 CALL DID NOT CONNECT');
    });

    test('a call that was not offered a third time is reported exactly as it was before', () => {
      const two = {
        status: 'CHANUNAVAIL', cause: '1', by: 'trunk-9', first: 'telnyx-emergency', firstStatus: 'CHANUNAVAIL', firstCause: '3',
      };
      const plainly = notice.callFailure(two).reason;
      assert.match(plainly, /^Tried by two roads\. First telnyx-emergency: /);
      // What the switch writes when it did not: a 0, and two empty values.
      assert.equal(notice.callFailure({ ...two, plain: '0', trunkStatus: '', trunkCause: '' }).reason, plainly);
      // Only the one value counts, and only with what the trunk had answered.
      for (const plain of ['yes', 'true', '11', ' ', null, undefined, {}, ['1']]) {
        assert.equal(notice.callFailure({ ...two, plain, trunkStatus: 'CHANUNAVAIL', trunkCause: '1' }).reason, plainly, String(plain));
      }
      assert.equal(notice.callFailure({ ...two, plain: '1' }).reason, plainly);
      assert.match(
        notice.callFailure({ ...two, cause: '21', plain: '1', trunkStatus: 'CHANUNAVAIL', trunkCause: '1' }).reason,
        /^Tried by two roads, and then again as an unregistered caller\./,
      );
      // Three sentences of the longest kind still fit on the row whole.
      const long = notice.callFailure({
        status: 'CHANUNAVAIL', cause: '21', by: 'trunk-123456', first: 'telnyx-emergency', firstStatus: 'CONGESTION', firstCause: '34',
        plain: '1', trunkStatus: 'CHANUNAVAIL', trunkCause: '21',
      }).reason;
      assert.match(long, /\(CHANUNAVAIL, cause 21\)\.$/);
    });

    test('a failure that arrived first stands, and the same report twice records and emails once', async () => {
      const call = placed();
      await notice.recordEmergencyCall(call);
      await notice.recordEmergencyCallFailure(failed({ uniqueid: call.uniqueid }));
      const late = await notice.recordEmergencyCallRetry(retried({ uniqueid: call.uniqueid }));
      assert.equal(late.recorded, false);
      assert.equal(late.reason, 'already recorded');
      assert.equal(rows(1)[0].call_outcome, 'failed');
      assert.equal(refusedMails().length, 0);

      const once = await placedThenRetried();
      const again = await notice.recordEmergencyCallRetry(retried({ uniqueid: once.uniqueid }));
      assert.equal(again.recorded, false);
      assert.equal(again.reason, 'already recorded');
      assert.equal(rows(1).length, 2);
      assert.equal(refusedMails().length, 1);
    });

    test('a refusal for a call the portal never heard announced is still recorded, and says no notice went', async () => {
      const out = await notice.recordEmergencyCallRetry(retried());
      assert.equal(out.recorded, true);
      const [row] = rows(1);
      assert.equal(row.call_outcome, 'retried');
      assert.equal(row.endpoint, 'acme-1001');
      assert.equal(row.extension, '1001');
      assert.equal(row.notify_status, 'failed');
      assert.match(row.notify_error, /was not told when this call was placed/);
      assert.equal(refusedMails().length, 1);
    });

    test('another account\'s id cannot mark this account\'s call, and a test does not mark the real call', async () => {
      const call = placed();
      await notice.recordEmergencyCall(call);
      await notice.recordEmergencyCallRetry(retried({ tenantId: 2, uniqueid: call.uniqueid }));
      assert.equal(rows(1)[0].call_outcome, '', "account 1's call was marked by an event naming account 2");
      const [theirs] = rows(2);
      assert.equal(theirs.call_outcome, 'retried');
      assert.equal(theirs.device_id, null);

      await notice.recordEmergencyCallRetry(retried({ uniqueid: call.uniqueid, kind: '933' }));
      assert.deepEqual(rows(1).map((r) => [r.kind, r.call_outcome]), [['911', ''], ['933', 'retried']]);
    });

    test('hostile and missing values reach the row as a status, a number and a name, or not at all, and nothing throws', async () => {
      const call = placed();
      await notice.recordEmergencyCall(call);
      const out = await notice.recordEmergencyCallRetry({
        tenantId: 1,
        kind: '911',
        uniqueid: `${call.uniqueid}\r\nETenant: 2`,
        status: 'CHANUNAVAIL\r\nBcc: x@evil.example<script>',
        cause: '1; DROP TABLE emergency_calls',
        by: { toString() { throw new Error('no'); } },
        endpoint: 'acme-1001\nX: y',
        deviceId: '100 OR 1=1',
      });
      assert.equal(out.recorded, true);
      const mine = rows(1);
      assert.equal(mine[0].call_outcome, '', 'an id with a line break in it is no call\'s id');
      const made = mine.at(-1);
      assert.match(made.call_status, /^[A-Z]{0,20}$/);
      assert.match(made.call_cause, /^\d{0,3}$/);
      assert.doesNotMatch(made.call_reason, /[<>\r\n]|script|DROP|evil/);
      assert.doesNotMatch(made.uniqueid, /[\r\n :]/);
      const mail = refusedMails().at(-1).raw;
      assert.equal(header(mail, 'Subject'), 'Acme: A 911 CALL WAS REFUSED AS REGISTERED and offered again without its address');
      assert.doesNotMatch(mail.split('\r\n\r\n')[0], /evil\.example/);

      db.prepare('DELETE FROM emergency_calls').run();
      smtp.state.accepted.length = 0;
      const throwing = { get tenantId() { throw new Error('boom'); } };
      for (const event of [undefined, null, {}, 'x', 7, { tenantId: 'abc' }, { tenantId: -1 }, { tenantId: 999, uniqueid: 'u' }, throwing]) {
        assert.equal((await notice.recordEmergencyCallRetry(event)).recorded, false);
      }
      assert.equal(db.prepare('SELECT count(*) AS n FROM emergency_calls').get().n, 0);
      assert.equal(smtp.state.accepted.length, 0);
      const driver = new pbx.AmiDriver({ host: '127.0.0.1', port: 9, username: 'u', password: 'p', reconnect: false });
      try {
        assert.doesNotThrow(() => driver.client.emit('event', { Event: 'UserEvent', UserEvent: 'EmergencyCallRetried' }));
        assert.doesNotThrow(() => driver.client.emit('event', { Event: 'UserEvent', UserEvent: 'EmergencyCallRetried', ETenant: {}, EId: [] }));
      } finally {
        driver.client.close();
      }
    });

    test('a real call is emailed every time; tests share the one message per cooldown that failed tests have', async () => {
      for (let i = 0; i < 3; i++) await placedThenRetried();
      assert.equal(refusedMails().length, 3);
      assert.equal(rows(1).filter((r) => r.call_alerted_at).length, 3);

      smtp.state.accepted.length = 0;
      for (let i = 0; i < 3; i++) await placedThenRetried({ kind: '933' });
      assert.equal(rows(1).filter((r) => r.kind === '933' && r.call_outcome === 'retried').length, 3, 'every one is on its row');
      assert.equal(refusedMails().length, 1);
      assert.equal(header(refusedMails()[0].raw, 'Subject'), 'TEST (933): Acme -- the carrier REFUSED the 911 test call as registered');
      // A test that fails outright inside the same hour is recorded, not emailed again.
      const failedTest = await placedThenFailed({ kind: '933' });
      assert.equal(failedTest.recorded, true);
      assert.equal(failedTest.operator.alerted, false);
      // And none of it uses up what a real call is owed.
      assert.equal((await placedThenFailed()).operator.alerted, true);
    });

    test('the message says what is known, what to do, and never that the call connected or that it failed', () => {
      const real = templates.emergencyCallFailedEmail({
        retried: true, account: 'Acme', tenantId: 1, extension: '1001', when: 'now', location: '1 Main St',
        reason: 'The carrier refused this call as the phone is registered.', fix: 'Register the phone again.',
      });
      assert.equal(real.subject, 'Acme: A 911 CALL WAS REFUSED AS REGISTERED and offered again without its address');
      assert.match(real.text, /REFUSED IT AS THE PHONE IS REGISTERED/);
      assert.match(real.text, /offered it again as an unregistered caller/);
      assert.match(real.text, /What the switch said:\s+The carrier refused this call as the phone is registered\./);
      assert.match(real.text, /To fix it: Register the phone again\./);
      assert.match(real.text, /If that last attempt connected, .* if it did not, a second message follows this one/);
      assert.match(real.text, /Every 911 call the carrier refuses as registered is emailed, with no limit/);
      const trial = templates.emergencyCallFailedEmail({ retried: true, test: true, account: 'Acme', tenantId: 1, reason: 'x', cooldownMinutes: 45 });
      assert.equal(trial.subject, 'TEST (933): Acme -- the carrier REFUSED the 911 test call as registered');
      assert.match(trial.text, /This is a failed test even if the carrier then answered/);
      assert.match(trial.text, /for 45 minutes/);
      for (const mail of [real, trial]) {
        assert.doesNotMatch(`${mail.subject}\n${mail.text}\n${mail.html}`, /DID NOT CONNECT|did not connect\b|the call connected|call was connected/);
      }
      // The message for a call that did fail is word for word what it was.
      const failedMail = templates.emergencyCallFailedEmail({ account: 'Acme', tenantId: 1, reason: 'x' });
      assert.equal(failedMail.subject, 'Acme: A 911 CALL DID NOT CONNECT');
      assert.match(failedMail.text, /Every 911 call that does not connect is emailed, with no limit; each is recorded on the account's Emergency page\./);
      assert.match(failedMail.html, /The call did not connect/);
    });
  });

  // ------------------------------------------------ telling the operator ---

  describe('the email to the people who run the platform', () => {
    test('a 911 call that did not connect is emailed every time, cooldown or no cooldown', async () => {
      // A notice gap on the same account has just started its own cooldown.
      db.prepare("UPDATE tenants SET emergency_notify = '' WHERE id = 1").run();
      for (let i = 0; i < 3; i++) await placedThenFailed();
      db.prepare("UPDATE tenants SET emergency_notify = 'frontdesk@acme.example' WHERE id = 1").run();

      const mails = smtp.state.accepted.map((m) => header(m.raw, 'Subject'));
      assert.equal(mails.filter((s) => s === 'Acme: A 911 CALL DID NOT CONNECT').length, 3, mails.join(' | '));
      assert.equal(mails.filter((s) => /nobody on site was told/.test(s)).length, 1, 'the notice gap keeps its own cooldown');
      assert.equal(rows(1).filter((r) => r.call_alerted_at).length, 3);

      const mail = smtp.state.accepted.find((m) => header(m.raw, 'Subject') === 'Acme: A 911 CALL DID NOT CONNECT');
      assert.deepEqual([...mail.to].sort(), ['ops@skyway.example.com', 'support@reseller.example.com']);
    });

    test('failed 933 tests are held to one message per cooldown, and do not use up a real call\'s', async () => {
      for (let i = 0; i < 4; i++) await placedThenFailed({ kind: '933' });
      assert.equal(rows(1).length, 4, 'tests were dropped rather than recorded');
      assert.equal(rows(1).filter((r) => r.call_outcome === 'failed').length, 4, 'every failure is on its row');
      assert.equal(failureMails().length, 1);
      assert.equal(header(failureMails()[0].raw, 'Subject'), 'TEST (933): Acme -- the 911 test call DID NOT CONNECT');

      const real = await placedThenFailed();
      assert.equal(real.operator.alerted, true, JSON.stringify(real.operator));
      const test5 = await placedThenFailed({ kind: '933' });
      assert.equal(test5.operator.alerted, false);
      assert.match(test5.operator.reason, /cooldown/);

      // The cooldown running out lets the next test through.
      db.prepare(`UPDATE emergency_calls SET call_alerted_at = datetime('now', '-2 hours') WHERE call_alerted_at IS NOT NULL`).run();
      assert.equal((await placedThenFailed({ kind: '933' })).operator.alerted, true);
    });

    test('a message that could not be sent is written on the row and does not start the cooldown', async () => {
      smtp.state.down = true;
      const out = await placedThenFailed({ kind: '933' });
      assert.equal(out.recorded, true);
      assert.equal(out.operator.alerted, false);
      const [row] = rows(1);
      assert.equal(row.call_outcome, 'failed', 'the record does not depend on the email');
      assert.equal(row.call_alerted_at, null);
      assert.ok(row.call_alert_error);
      smtp.state.down = false;
      assert.equal((await placedThenFailed({ kind: '933' })).operator.alerted, true);
    });

    test('it says what happened, what to do, and never that the call connected', () => {
      const real = templates.emergencyCallFailedEmail({
        account: 'Acme', tenantId: 1, extension: '1001', when: 'now', location: '1 Main St',
        reason: 'The carrier answered 404.', fix: 'Run the doctor.',
      });
      assert.equal(real.subject, 'Acme: A 911 CALL DID NOT CONNECT');
      assert.match(real.text, /THE CALL DID NOT CONNECT/);
      assert.match(real.text, /What the switch said:\s+The carrier answered 404\./);
      assert.match(real.text, /To fix it: Run the doctor\./);
      assert.match(real.text, /Every 911 call that does not connect is emailed, with no limit/);
      const trial = templates.emergencyCallFailedEmail({ test: true, account: 'Acme', tenantId: 1, reason: 'x', cooldownMinutes: 45 });
      assert.match(trial.subject, /^TEST \(933\): Acme -- the 911 test call DID NOT CONNECT$/);
      assert.match(trial.text, /A real 911 call from that phone would fail the same way/);
      assert.match(trial.text, /for 45 minutes/);
      // The notice-gap message no longer says the call reached the carrier.
      const gap = templates.emergencyNoticeGapEmail({ account: 'Acme', tenantId: 1, reason: 'x' });
      assert.doesNotMatch(gap.text, /went to the carrier/);
      assert.match(gap.text, /Whether the call connected is not something this message can say/);
    });

    test('it has a sample on the Email templates page', async () => {
      const samples = await import('../src/services/email-samples.js');
      const sample = samples.renderSample('e911-call-failed');
      assert.equal(sample.subject.endsWith('A 911 CALL DID NOT CONNECT'), true);
      assert.ok(sample.text.length > 100 && sample.html.includes('<!doctype html>'));
    });
  });

  // ------------------------------------------------ an existing database ---

  describe('a database from before the outcome was recorded', () => {
    test('gains the columns once, and its old rows read as not known', () => {
      const dbPath = path.join(dir, 'old.db');
      const child = (script) =>
        execFileSync(process.execPath, ['--input-type=module', '-e', script], {
          cwd: path.join(REPO, 'server'),
          env: { ...process.env, DB_PATH: dbPath },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      const columns = ['call_outcome', 'call_status', 'call_cause', 'call_reason', 'call_alerted_at', 'call_alert_error'];
      // The table as the previous release left it, with a call on it.
      child(`
        const { db, migrate } = await import('./src/db/index.js');
        migrate();
        for (const c of ${JSON.stringify(columns)}) db.exec('ALTER TABLE emergency_calls DROP COLUMN ' + c);
        db.prepare("INSERT INTO emergency_calls (tenant_id, kind, uniqueid, notify_status) VALUES (1, '911', 'old.1', 'sent')").run();
      `);
      // Started twice, as any server is restarted.
      const read = `
        const { db, migrate } = await import('./src/db/index.js');
        migrate();
        migrate();
        console.log('ROW ' + JSON.stringify(db.prepare("SELECT * FROM emergency_calls WHERE uniqueid = 'old.1'").get()));
      `;
      const first = child(read);
      const second = child(read);
      for (const c of columns) assert.match(first, new RegExp(`added emergency_calls\\.${c}\\b`), `${c} was not added`);
      assert.doesNotMatch(second, /added emergency_calls\./, 'added again on the second start');
      const old = JSON.parse(/^ROW (.*)$/m.exec(second)[1]);
      assert.equal(old.notify_status, 'sent');
      assert.equal(old.call_outcome, '');
      assert.equal(old.call_reason, '');
      assert.equal(old.call_alerted_at, null);
    });
  });

  // ------------------------------------------------------------ the page ---

  describe('the Emergency page', () => {
    const page = fs.readFileSync(path.join(REPO, 'web', 'src', 'pages', 'Emergency.tsx'), 'utf8');

    test('says THE CALL DID NOT CONNECT, with the reason, beside the notice', () => {
      assert.match(page, /c\.call_outcome === 'failed'/);
      assert.match(page, /THE CALL DID NOT CONNECT/);
      assert.match(page, /\{c\.call_reason\}/);
      assert.ok(page.indexOf("key: 'call'") < page.indexOf("key: 'notice'"), 'the call is not beside the notice');
      // Above the table as well when the newest call is the one that failed.
      assert.match(page, /calls\[0\]\?\.call_outcome === 'failed'/);
    });

    test('says when the carrier refused a phone as registered, as a fault and not as a call that got through', () => {
      assert.match(page, /c\.call_outcome === 'retried'/);
      assert.match(page, /REFUSED AS REGISTERED — OFFERED AGAIN WITHOUT THE ADDRESS/);
      assert.match(page, /This test is a fail, whatever the carrier then read back/);
      // Above the table as well when it is the newest call.
      assert.match(page, /calls\[0\]\?\.call_outcome === 'retried'/);
      assert.match(page, /THE CARRIER REFUSED THIS PHONE AS REGISTERED/);
      assert.match(page, /say where you are\s+as soon as the call is answered/);
      // Its reason is printed in both places, as a failure's is.
      assert.equal(page.split('{c.call_reason}').length - 1, 2);
      assert.equal(page.split('{calls[0].call_reason}').length - 1, 2);
    });

    test('never shows a call as connected because its notice went out', () => {
      // A call with no failure reported is "not known" -- there is no word
      // for success here because nothing reports one.
      assert.match(page, />not known</);
      assert.doesNotMatch(page, /call_outcome === 'connected'|>connected<|call connected</i);
      assert.match(page, /The alert arriving does not mean the call connected/);
      assert.doesNotMatch(page, /still connects/);
    });

    test('says what a pass on a 933 test sounds like, and what is a fail', () => {
      assert.match(page, /reads back your callback number and the right address/);
      assert.match(page, /says that emergency routing is active/);
      assert.match(page, /unregistered or that routing is inactive, that is a fail even when the address is right/);
    });
  });

  // ------------------------------------------------------ what is written ---

  describe('the guide, the README and the sample file', () => {
    const guide = fs.readFileSync(path.join(REPO, 'docs', 'deploy-centos10.md'), 'utf8');
    const readme = fs.readFileSync(path.join(REPO, 'README.md'), 'utf8');
    const sample = fs.readFileSync(path.join(REPO, 'deploy', 'asterisk', 'pjsip-emergency.conf'), 'utf8');

    test('the deployment guide has the step, under the name every fix points at', () => {
      const title = 'Emergency calls: the road to the carrier';
      assert.ok(guide.includes(`### ${title}`));
      // The doctor's fix and the failed-call email both send the reader here.
      assert.ok(route.emergencyRouteVerdict(pbx.emergencyRouteAccounts(), { listing: listing() }).fix.includes(`"${title}" in docs/deploy-centos10.md`));
      assert.ok(notice.callFailure({ status: 'CHANUNAVAIL', cause: '3' }).fix.includes(`"${title}" in docs/deploy-centos10.md`));
      const step = guide.slice(guide.indexOf(`### ${title}`), guide.indexOf('## 9. Before you take real calls'));
      assert.match(step, /Prove it with 933 before you take a customer/);
      assert.match(step, /Never dial 911 to test/);
      // What a pass is, and that the two near-misses are not one.
      assert.match(step, /\*\*callback number\*\* and the \*\*right address\*\*, and says \*\*emergency routing is active\*\*/);
      assert.match(step, /\*\*unregistered\*\*, or says routing is \*\*inactive\*\*/);
      assert.match(step, /THE CALL DID NOT CONNECT/);
      assert.match(step, /The \*\*notice\*\* works\. It says nothing about the call/);
      // And it does not claim what nobody has seen.
      assert.match(step, /Nothing in this release has been tested against a live\s+Telnyx connection/);
      assert.match(step, /Never install that file with the placeholders still in it/);
    });

    test('nothing still says the hand-installed file is what makes 911 work, or that a notice means a call', () => {
      assert.doesNotMatch(readme, /has to be installed for 911 to work/);
      assert.doesNotMatch(readme, /A device with no registered location \*\*still connects\*\*/);
      assert.match(readme, /the notice arriving proves the notice, not the\s+call/);
      assert.match(readme, /saying that\s+emergency routing is active/);
      assert.match(readme, /Not proven against Telnyx/);
      assert.doesNotMatch(sample, /Those headers\s+; are set by the dialplan/);
      assert.match(sample, /an OPTIONAL dedicated endpoint/);
      assert.match(sample, /DO NOT INSTALL IT WITH THE PLACEHOLDERS BELOW/);
    });

    test('they say what the last resort is, that it is a fail on a test, and that the sync warns on every run', () => {
      const step = guide.slice(guide.indexOf('### Emergency calls: the road to the carrier'), guide.indexOf('## 9. Before you take real calls'));
      assert.match(step, /The same trunk once more, \*\*as an unregistered caller\*\*/);
      assert.match(step, /Only when the carrier itself \*\*refused\*\* the call as the phone is registered/);
      // The words on the page are the words in the guide, so one can be found from the other.
      const headline = 'REFUSED AS REGISTERED — OFFERED AGAIN WITHOUT THE ADDRESS';
      assert.ok(fs.readFileSync(path.join(REPO, 'web', 'src', 'pages', 'Emergency.tsx'), 'utf8').includes(headline));
      assert.ok(step.includes(`**${headline}**`));
      assert.match(step, /\*\*A fail\*\*, whatever was read back/);
      assert.match(step, /a 933 call from a\s+registered phone that passes is the gate/);
      assert.match(step, /Telnyx bills such a call as unregistered/);
      assert.match(readme, /\*\*The same trunk once more, as an unregistered caller\*\*/);
      assert.match(readme, /`UserEvent\(EmergencyCallRetried, …\)`/);
      // The sync's warning is a standing one, and nothing still says otherwise.
      assert.match(step, /on every run for as long as an account has no\s+road/);
      assert.match(readme, /on \*\*every run for as long as\s+an account has no road\*\*/);
      assert.doesNotMatch(step + readme, /(?:after|on) any run that reloaded the switch/);
    });

    test('every reload the reader is told to run is a command Asterisk has', () => {
      // `pjsip reload` reads like one and is not: Asterisk 22 answers "No such
      // command" to it, with exit status 0, and loads nothing. Somebody who
      // typed real credentials into the sample file and then ran it would
      // have an endpoint on disk and none on the switch. The only commands
      // that begin that way reload the qualify timers of one endpoint or aor.
      const told = /-rx\s+\\?["']pjsip reload(?! qualify (?:endpoint|aor) )[^"']*["']/;
      const read = (...parts) => fs.readFileSync(path.join(REPO, ...parts), 'utf8');
      const files = [
        'README.md',
        ...fs.readdirSync(path.join(REPO, 'docs')).filter((f) => f.endsWith('.md')).map((f) => path.join('docs', f)),
        ...fs.readdirSync(path.join(REPO, 'deploy', 'asterisk')).filter((f) => f.endsWith('.conf')).map((f) => path.join('deploy', 'asterisk', f)),
        ...fs.readdirSync(path.join(REPO, 'scripts')).filter((f) => /\.(?:mjs|sh)$/.test(f)).map((f) => path.join('scripts', f)),
        path.join('server', 'src', 'lib', 'emergency-route.js'),
      ];
      assert.ok(files.length > 10);
      for (const file of files) assert.doesNotMatch(read(file), told, `${file} tells the reader to run a command Asterisk does not have`);
      assert.match('sudo asterisk -rx "pjsip reload"', told);
      assert.match("asterisk -rx 'pjsip reload' && asterisk -rx 'dialplan reload'", told);
      assert.doesNotMatch('asterisk -rx "pjsip reload qualify endpoint trunk-4"', told);

      // The hand-install step ends on the reload that works, and then on the
      // check that proves the endpoint is on the switch.
      const step = guide.slice(guide.indexOf('### Emergency calls: the road to the carrier'), guide.indexOf('## 9. Before you take real calls'));
      const install = step.slice(step.indexOf('#include pjsip-emergency.conf'), step.indexOf('**Never install that file'));
      assert.match(install, /sudo asterisk -rx "module reload res_pjsip\.so"\n\s+sudo node scripts\/asterisk-doctor\.mjs/);
      assert.match(sample, /^; Then: {2}asterisk -rx "module reload res_pjsip\.so"$/m);
      assert.match(sample, /^; 4\. Reload: {2}asterisk -rx "module reload res_pjsip\.so" && asterisk -rx "dialplan reload"$/m);
      // The same spelling the doctor's own fix has always used.
      const placeholder = route.emergencyRouteVerdict(pbx.emergencyRouteAccounts(), {
        listing: listing(row('telnyx-emergency'), row(trunk)), detail: DETAIL('YOUR_TELNYX_SIP_USER'),
      });
      assert.match(placeholder.fix, /sudo asterisk -rx "module reload res_pjsip\.so"/);
    });

    test('the sample endpoint places calls and claims none: no identify section, one object of each name', () => {
      const sections = [...sample.matchAll(/^\[([^\]]+)\]/gm)].map((m) => m[1]);
      assert.deepEqual(sections, ['telnyx-emergency-auth', 'telnyx-emergency-aor', 'telnyx-emergency']);
      assert.doesNotMatch(sample, /^type=identify/m);
      // The doctor knows the file by the placeholders it ships with.
      assert.equal(route.hasPlaceholderCredentials(sample), true);
    });
  });

  // ------------------------------------------------- asking the switch ---

  describe('what the switch\'s answer means', () => {
    const accounts = () => pbx.emergencyRouteAccounts();

    test('the accounts asked about are the ones with a phone, with the endpoints their entries really dial', () => {
      const list = accounts();
      assert.deepEqual(list.map((a) => [a.name, a.phones, a.routes]), [
        ['Acme', 2, ['telnyx-emergency', `${trunk}-e911`, trunk]],
        ['Birch', 1, ['telnyx-emergency']],
        ['Cedar', 1, ['telnyx-emergency']],
      ]);
      for (const a of list) {
        const dialled = block(pbx.renderDialplan(a.id), '911')
          .flatMap((l) => [...l.matchAll(/Dial\(PJSIP\/911@([A-Za-z0-9_-]+)/g)].map((m) => m[1]));
        // The trunk is dialled twice -- the second time as an unregistered
        // caller -- and is one road; its companion is asked about as well:
        // the entry names no endpoint the doctor and the sync do not ask the
        // switch about.
        assert.deepEqual([...new Set(dialled)], a.routes);
        assert.deepEqual(dialled.slice(0, a.routes.length), a.routes);
      }
      db.prepare("UPDATE tenants SET status = 'cancelled' WHERE id = 3").run();
      db.prepare("UPDATE devices SET status = 'disabled' WHERE tenant_id = 2").run();
      const fewer = accounts().map((a) => a.name);
      db.prepare("UPDATE tenants SET status = 'active' WHERE id = 3").run();
      db.prepare("UPDATE devices SET status = 'active' WHERE tenant_id = 2").run();
      assert.deepEqual(fewer, ['Acme']);
    });

    test('the listing is read by name and state, and the legend is not an endpoint', () => {
      const read = route.readEndpoints(listing(row('acme-1001/1001'), row(trunk), row('telnyx-emergency', 'Unavailable')));
      assert.equal(read.answered, true);
      assert.deepEqual([...read.endpoints.keys()], ['acme-1001', trunk, 'telnyx-emergency']);
      assert.equal(read.endpoints.get(trunk).reachable, true);
      assert.deepEqual(read.endpoints.get('telnyx-emergency'), { state: 'Unavailable', reachable: false });
      assert.deepEqual(route.readEndpoints('No objects found.\n\n'), { answered: true, endpoints: new Map() });
    });

    test('absent: an account with no road is a failure nobody can miss, by name', () => {
      // The production server as it was found: no emergency endpoint.
      const v = route.emergencyRouteVerdict(accounts(), { listing: listing(row('acme-1001/1001'), row(trunk)) });
      assert.equal(v.level, 'bad');
      assert.ok(v.headline.startsWith('911 CALLS FROM THIS SYSTEM WILL NOT CONNECT for 2 of 3 account(s)'), v.headline);
      assert.match(v.headline, /Birch \(1 phone\) -- telnyx-emergency is not on the switch; the account has no carrier trunk of its own/);
      assert.match(v.headline, /Cedar \(1 phone\)/);
      assert.doesNotMatch(v.headline, /Acme/, 'an account with a working trunk is not one of them');
      assert.deepEqual(v.without.map((a) => a.name), ['Birch', 'Cedar']);
      assert.match(v.fix, /open Trunks in the portal/);
      assert.match(v.fix, /sudo systemctl start phonesystem-sync/);
      assert.match(v.fix, /dial 933/);
      assert.match(v.fix, /docs\/deploy-centos10\.md/);

      // Nothing at all on the switch for it, trunk included.
      const none = route.emergencyRouteVerdict(accounts(), { listing: listing(row('acme-1001/1001')) });
      assert.match(none.headline, new RegExp(`Acme \\(2 phones\\) -- telnyx-emergency is not on the switch; ${trunk}-e911 is not on the switch; ${trunk} is not on the switch`));
    });

    test('present: every account with a road passes, and is told that only a 933 call proves it', () => {
      // After the update on that server: the trunk carries it.
      const own = route.emergencyRouteVerdict(accounts().filter((a) => a.id === 1), { listing: listing(row(trunk), row(`${trunk}-e911`)) });
      assert.equal(own.level, 'ok');
      assert.match(own.headline, /1 by its own carrier trunk \(telnyx-emergency is not installed, and does not need to be\)/);
      assert.match(own.detail, /not that the carrier accepts the call: only a 933 call/);
      assert.doesNotMatch(own.headline, /WILL NOT CONNECT/);

      // A hand-installed endpoint that answers carries the accounts with no trunk.
      const both = route.emergencyRouteVerdict(accounts(), {
        listing: listing(row(trunk), row(`${trunk}-e911`), row('telnyx-emergency')), detail: DETAIL('realuser123'),
      });
      assert.equal(both.level, 'ok');
      assert.match(both.headline, /3 by telnyx-emergency$/);
    });

    test('placeholder: the shipped credentials are a failure, with the line to take out', () => {
      const v = route.emergencyRouteVerdict(accounts(), {
        listing: listing(row(trunk), row('telnyx-emergency')), detail: DETAIL('YOUR_TELNYX_SIP_USER'),
      });
      assert.equal(v.level, 'bad');
      assert.match(v.headline, /^911 CALLS FROM THIS SYSTEM WILL NOT CONNECT for 2 of 3/);
      assert.match(v.headline, /Birch \(1 phone\) -- telnyx-emergency is installed with placeholder credentials the carrier refuses/);
      assert.match(v.detail, /deploy\/asterisk\/pjsip-emergency\.conf with its placeholder username/);
      assert.match(v.fix, /#include pjsip-emergency\.conf/);

      // Where every account has a trunk to fall back on it is still a failure,
      // and it does not claim more than is true.
      const rescued = route.emergencyRouteVerdict(accounts().filter((a) => a.id === 1), {
        listing: listing(row(trunk), row('telnyx-emergency')), detail: DETAIL('YOUR_TELNYX_SIP_USER'),
      });
      assert.equal(rescued.level, 'bad');
      assert.match(rescued.headline, /^911 IS OFFERED TO THE CARRIER WITH PLACEHOLDER CREDENTIALS FIRST/);
      assert.doesNotMatch(rescued.headline, /WILL NOT CONNECT/);
      assert.match(rescued.detail, /delayed, not lost/);
      assert.equal(route.hasPlaceholderCredentials(DETAIL('acme_real')), false);
    });

    test('unreachable: a road the carrier is not answering is no road', () => {
      const down = route.emergencyRouteVerdict(accounts().filter((a) => a.id === 1), {
        listing: listing(row(trunk, 'Unavailable'), row(`${trunk}-e911`, 'Unavailable')),
      });
      assert.equal(down.level, 'bad');
      assert.match(down.headline, new RegExp(`WILL NOT CONNECT for 1 of 1 .*${trunk} is on the switch and the carrier is not answering it \\(Unavailable\\)`));

      // Straight after the SIP stack was reloaded the carrier has not had
      // time to answer, and that is not reported as an outage.
      const settling = route.emergencyRouteVerdict(accounts().filter((a) => a.id === 1), {
        listing: listing(row(trunk, 'Unavailable'), row(`${trunk}-e911`, 'Unavailable')), settling: true,
      });
      assert.equal(settling.level, 'ok');

      // The dedicated endpoint down, with a trunk behind it: a warning.
      const skipped = route.emergencyRouteVerdict(accounts().filter((a) => a.id === 1), {
        listing: listing(row(trunk), row(`${trunk}-e911`), row('telnyx-emergency', 'Unavailable')), detail: DETAIL('realuser'),
      });
      assert.equal(skipped.level, 'warn');
      assert.match(skipped.headline, /telnyx-emergency is installed and the carrier is not answering it \(Unavailable\)/);
      // And down with nothing behind it: those accounts have no road.
      const stranded = route.emergencyRouteVerdict(accounts(), {
        listing: listing(row(trunk), row('telnyx-emergency', 'Unavailable')), detail: DETAIL('realuser'),
      });
      assert.equal(stranded.level, 'bad');
      assert.deepEqual(stranded.without.map((a) => a.name), ['Birch', 'Cedar']);
    });

    test('switch not answering: nothing is claimed either way', () => {
      for (const said of [
        '',
        undefined,
        'Unable to connect to remote asterisk (does /var/run/asterisk/asterisk.ctl exist?)\n',
        "No such command 'pjsip list endpoints' (type 'core show help pjsip list endpoints' for other possible commands)\n",
        'Module reloaded.\n',
      ]) {
        const v = route.emergencyRouteVerdict(accounts(), { listing: said });
        assert.equal(v.level, 'unknown', JSON.stringify(said));
        assert.doesNotMatch(v.headline, /WILL NOT CONNECT/);
        assert.deepEqual(v.without, []);
      }
    });

    test('no account with a phone is nothing to report', () => {
      assert.equal(route.emergencyRouteVerdict([], { listing: listing() }).level, 'ok');
    });

    test('the doctor asks first among its 911 checks, fails on a missing road and only warns when it cannot ask', () => {
      const doctor = fs.readFileSync(path.join(REPO, 'scripts', 'asterisk-doctor.mjs'), 'utf8');
      const check = doctor.slice(doctor.indexOf("asteriskCli('pjsip list endpoints')"));
      assert.ok(check.length < doctor.length, 'the doctor never asks the switch for its endpoints');
      assert.match(check, /emergencyRouteVerdict\(emergencyRouteAccounts\(\), \{/);
      assert.match(check, /asteriskCli\(`pjsip show endpoint \$\{EMERGENCY_ENDPOINT\}`\)/);
      assert.match(check, /if \(verdict\.level === 'bad'\) bad\('Emergency calling', said, verdict\.fix\);/);
      assert.match(check, /else if \(verdict\.level === 'ok'\) ok\('Emergency calling', said\);/);
      assert.match(check, /else warn\('Emergency calling', said, verdict\.fix\);/);
      // Ahead of the notice check: that one takes the call's road for granted.
      assert.ok(doctor.indexOf("bad('Emergency calling'") < doctor.indexOf('const untold = accountsWithoutNotice();'));
      assert.doesNotMatch(doctor, /The 911 call itself still connects/);
      assert.equal(route.WILL_NOT_CONNECT, '911 CALLS FROM THIS SYSTEM WILL NOT CONNECT');
    });
  });

  // ------------------------------------------------------------ the sync ---

  describe('the sync says so too, where update.sh prints it', () => {
    /** A switch that answers the two questions from files and "reloaded" to everything else. */
    const fakeSwitch = (name, { list, detail = '' }) => {
      const bin = path.join(dir, `bin-${name}`);
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, 'list.txt'), list);
      fs.writeFileSync(path.join(bin, 'detail.txt'), detail);
      fs.writeFileSync(
        path.join(bin, 'asterisk'),
        `#!/bin/sh\necho "$2" >> ${bin}/seen\ncase "$2" in\n` +
          `  "pjsip list endpoints") cat ${bin}/list.txt ;;\n` +
          `  "pjsip show endpoint telnyx-emergency") cat ${bin}/detail.txt ;;\n` +
          '  *) echo "Module reloaded." ;;\nesac\n',
        { mode: 0o755 },
      );
      return bin;
    };
    const sync = (name, bin, ...extra) => {
      const etc = path.join(dir, `etc-${name}`);
      fs.mkdirSync(etc, { recursive: true });
      return spawnSync(process.execPath, [SYNC, ...extra], {
        cwd: REPO,
        env: {
          ...process.env, DB_PATH: process.env.DB_PATH, ASTERISK_ETC: etc, APPLY_SPOOL: path.join(dir, `spool-${name}`),
          VOICEMAIL_DIR: path.join(dir, `vm-${name}`), PATH: `${bin}:${process.env.PATH}`,
        },
        encoding: 'utf8',
      });
    };

    test('a switch with no road for an account is a warning --quiet does not silence, and not a failed sync', () => {
      const bin = fakeSwitch('absent', { list: listing(row('acme-1001/1001'), row(trunk)) });
      const out = sync('absent', bin, '--quiet');
      assert.equal(out.status, 0, out.stderr);
      assert.match(out.stderr, /WARNING {2}911 CALLS FROM THIS SYSTEM WILL NOT CONNECT for 2 of 3 account\(s\)/);
      assert.match(out.stderr, /Birch \(1 phone\) -- telnyx-emergency is not on the switch/);
      assert.match(out.stderr, /asterisk-doctor\.mjs says the same in full/);
      // Asked after the reloads, not before them.
      const seen = fs.readFileSync(path.join(bin, 'seen'), 'utf8').trim().split('\n');
      assert.ok(seen.indexOf('pjsip list endpoints') > seen.indexOf('dialplan reload'));
    });

    test('and it is said again on every run that changes nothing, for as long as it is true', () => {
      // The timer runs every minute, so after an update the run that wrote
      // the new files is as likely to be the timer's as update.sh's own. The
      // run update.sh prints is then this one: nothing to write, and the
      // account still with no road.
      const bin = fakeSwitch('standing', { list: listing(row('acme-1001/1001'), row(trunk)) });
      assert.match(sync('standing', bin, '--quiet').stderr, /911 CALLS FROM THIS SYSTEM WILL NOT CONNECT/);
      for (const flags of [[], ['--quiet']]) {
        fs.rmSync(path.join(bin, 'seen'));
        const again = sync('standing', bin, ...flags);
        assert.equal(again.status, 0, again.stderr);
        if (!flags.length) assert.match(again.stdout, /no changes/);
        assert.match(again.stderr, /WARNING {2}911 CALLS FROM THIS SYSTEM WILL NOT CONNECT for 2 of 3 account\(s\)/);
        assert.match(again.stderr, /Cedar \(1 phone\) -- telnyx-emergency is not on the switch/);
        assert.match(again.stderr, /asterisk-doctor\.mjs says the same in full/);
        // Two questions the switch answers by reading, and nothing else: an
        // unchanged run reloads nothing.
        assert.deepEqual(
          fs.readFileSync(path.join(bin, 'seen'), 'utf8').trim().split('\n'),
          ['core waitfullybooted', 'pjsip list endpoints', 'pjsip show endpoint telnyx-emergency'],
        );
      }

      // Once the road is there the warning stops, without a file changing.
      fs.writeFileSync(path.join(bin, 'list.txt'), listing(row('telnyx-emergency'), row(trunk)));
      fs.writeFileSync(path.join(bin, 'detail.txt'), DETAIL('realuser'));
      const fixed = sync('standing', bin);
      assert.match(fixed.stdout, /no changes/);
      assert.doesNotMatch(fixed.stdout + fixed.stderr, /911 CALLS|WARNING/);
    });

    test('a switch that has every road says so once, quietly, and not again on a run that changes nothing', () => {
      db.prepare("UPDATE devices SET status = 'disabled' WHERE tenant_id IN (2, 3)").run();
      try {
        const bin = fakeSwitch('present', { list: listing(row(trunk), row(`${trunk}-e911`)) });
        const out = sync('present', bin);
        assert.equal(out.status, 0, out.stderr);
        assert.doesNotMatch(out.stderr, /911/);
        assert.match(out.stdout, /911 {10}every account with a phone in service has a road to the carrier for 911/);
        assert.match(out.stdout, /only a 933\s+call|only a 933 call/);

        fs.rmSync(path.join(bin, 'seen'));
        const again = sync('present', bin);
        assert.match(again.stdout, /no changes/);
        assert.doesNotMatch(again.stdout + again.stderr, /911 CALLS|road to the carrier|WARNING/);
        // It asked, and only asked.
        assert.deepEqual(
          fs.readFileSync(path.join(bin, 'seen'), 'utf8').trim().split('\n'),
          ['core waitfullybooted', 'pjsip list endpoints', 'pjsip show endpoint telnyx-emergency'],
        );

        // Something on the way that is wrong but leaves every account a road
        // is said when the switch is reloaded, not every minute after.
        fs.writeFileSync(path.join(bin, 'list.txt'), listing(row('telnyx-emergency', 'Unavailable'), row(trunk), row(`${trunk}-e911`)));
        fs.writeFileSync(path.join(bin, 'detail.txt'), DETAIL('realuser'));
        const minor = sync('present', bin);
        assert.match(minor.stdout, /no changes/);
        assert.doesNotMatch(minor.stdout + minor.stderr, /911 CALLS|road to the carrier|WARNING/);
      } finally {
        db.prepare("UPDATE devices SET status = 'active' WHERE tenant_id IN (2, 3)").run();
      }
    });

    test('a switch that does not answer the question, or is not reloaded at all, is passed over in silence', () => {
      const mute = fakeSwitch('mute', { list: 'Module reloaded.\n' });
      const out = sync('mute', mute);
      assert.equal(out.status, 0, out.stderr);
      assert.doesNotMatch(out.stdout + out.stderr, /911 CALLS|road to the carrier/);

      const bin = fakeSwitch('noreload', { list: listing() });
      const dry = sync('noreload', bin, '--no-reload');
      assert.equal(dry.status, 0, dry.stderr);
      assert.ok(!fs.existsSync(path.join(bin, 'seen')), 'asked a switch it was told not to touch');
      assert.doesNotMatch(dry.stdout + dry.stderr, /911 CALLS/);
      // The same on a run with nothing left to write, and on a dry run.
      for (const flag of ['--no-reload', '--dry-run']) {
        const still = sync('noreload', bin, flag);
        assert.equal(still.status, 0, still.stderr);
        assert.ok(!fs.existsSync(path.join(bin, 'seen')), `${flag} asked a switch it was told not to touch`);
        assert.doesNotMatch(still.stdout + still.stderr, /911 CALLS/);
      }

      // And a switch that stops answering between two runs fails nothing.
      const gone = fakeSwitch('gone', { list: listing(row(trunk)) });
      sync('gone', gone);
      fs.writeFileSync(path.join(gone, 'list.txt'), 'Unable to connect to remote asterisk (does /var/run/asterisk/asterisk.ctl exist?)\n');
      const unanswered = sync('gone', gone);
      assert.equal(unanswered.status, 0, unanswered.stderr);
      assert.match(unanswered.stdout, /no changes/);
      assert.doesNotMatch(unanswered.stdout + unanswered.stderr, /911 CALLS|WARNING/);
    });
  });
});
