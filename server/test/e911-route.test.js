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
const F = (variable) => `\${FILTER(A-Za-z0-9 .#/@+_-,\${${variable}})}`;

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
    ' same => n,Set(PJSIP_HEADER(add,Geolocation)=<${E911_GEO_ID}>)',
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
        assert.deepEqual(pbx.emergencyRoutes(1), ['telnyx-emergency', trunk]);
        const lines = block(pbx.renderDialplan(1), number);
        const dials = lines.map((l, i) => (/\bDial\(/.test(l) ? i : -1)).filter((i) => i >= 0);
        assert.equal(dials.length, 2);
        const second = lines[dials[1]];
        assert.equal(
          second,
          ' same => n,ExecIf($["${DIALSTATUS}" = "CHANUNAVAIL" | "${DIALSTATUS}" = "CONGESTION"]?' +
            `Dial(PJSIP/${number}@${trunk},,b(e911-out-1^s^1)))`,
        );
        // Never through [outbound], whose normalising is one edit from +1911.
        assert.ok(!lines.some((l) => /outbound-tenant|Goto\(/.test(l)));
        assert.ok(!lines.some((l) => /PJSIP\/\+|PJSIP\/1?9[13][13]\d/.test(l)));

        // Between the two attempts nothing can end, hold or refuse the call:
        // a NoOp and Set() only.
        for (const l of lines.slice(dials[0] + 1, dials[1])) {
          assert.match(app(l), /^(?:NoOp|Set)\(/, `${number} runs something between its attempts: ${l}`);
        }
        // And the entry still ends in the report and one Hangup.
        assert.deepEqual(lines.slice(dials[1] + 1).map((l) => (REPORT.test(l) ? 'report' : l)), ['report', 'report', ' same => n,Hangup()']);
      });
    }

    test('the second attempt is made only after a status that can mean the carrier was never reached', () => {
      const line = block(pbx.renderDialplan(1), '911').find((l) => l.includes(`@${trunk}`));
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
      const line = block(plan, '911').find((l) => l.includes(`@${trunk}`));
      const dial = line.slice(line.indexOf('Dial('));
      assert.equal(dial, `Dial(PJSIP/911@${trunk},,b(e911-out-1^s^1)))`);
      assert.doesNotMatch(dial, /\$\{/);
      assert.deepEqual(shellEscapes(plan), []);
    });

    test('the location id reaches the carrier leg by an inherited variable, set before the second Dial and after the first', () => {
      const lines = block(pbx.renderDialplan(1), '911');
      const first = lines.findIndex((l) => /\bDial\(/.test(l));
      const second = lines.findIndex((l) => l.includes(`@${trunk}`));
      const set = lines.indexOf(' same => n,Set(__E911_SEND_GEO=${E911_GEO_ID})');
      assert.ok(set > first && set < second);
      // The first attempt's result is kept before the second overwrites it.
      assert.ok(lines.indexOf(' same => n,Set(E911_FIRST_STATUS=${DIALSTATUS})') > first);
      assert.ok(lines.indexOf(' same => n,Set(E911_FIRST_CAUSE=${HANGUPCAUSE})') < second);
      // A generated trunk has no trust_id_outbound: a caller marked private
      // would otherwise go out as Anonymous with no P-Asserted-Identity.
      assert.ok(lines.indexOf(' same => n,Set(CALLERID(pres)=allowed_not_screened)') < second);
    });

    test('the pre-dial handler adds the Geolocation header as the carrier writes it, and can end nothing', () => {
      const handler = context(pbx.renderDialplan(1), 'e911-out-1').trim().split('\n');
      assert.deepEqual(handler.slice(1), [
        'exten => s,1,ExecIf($["${E911_SEND_GEO}" != ""]?Set(PJSIP_HEADER(add,Geolocation)=${E911_SEND_GEO}))',
        ' same => n,Return()',
      ]);
      const text = handler.join('\n');
      // No second identity beside the one send_pai builds, and nothing that
      // could stop, hold or redirect the carrier's leg.
      assert.doesNotMatch(text, /P-Asserted-Identity|Geolocation-Routing/);
      assert.doesNotMatch(text, /Hangup|Wait|System|Playback|Answer|Goto|Dial\(/);
    });

    test('the report is filtered like the event that announced the call, field for field', () => {
      for (const [tenantId, extra] of [[1, ['EFirst', 'EFirstStatus', 'EFirstCause']], [3, []]]) {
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
        /-- \$\{DIALSTATUS\} cause \$\{HANGUPCAUSE\} -- first attempt by telnyx-emergency: \$\{E911_FIRST_STATUS\} cause \$\{E911_FIRST_CAUSE\}\)$/,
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
        ['Acme', 2, ['telnyx-emergency', trunk]],
        ['Birch', 1, ['telnyx-emergency']],
        ['Cedar', 1, ['telnyx-emergency']],
      ]);
      for (const a of list) {
        const dialled = block(pbx.renderDialplan(a.id), '911')
          .flatMap((l) => [...l.matchAll(/Dial\(PJSIP\/911@([A-Za-z0-9_-]+)/g)].map((m) => m[1]));
        assert.deepEqual(dialled, a.routes);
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
      assert.match(none.headline, new RegExp(`Acme \\(2 phones\\) -- telnyx-emergency is not on the switch; ${trunk} is not on the switch`));
    });

    test('present: every account with a road passes, and is told that only a 933 call proves it', () => {
      // After the update on that server: the trunk carries it.
      const own = route.emergencyRouteVerdict(accounts().filter((a) => a.id === 1), { listing: listing(row(trunk)) });
      assert.equal(own.level, 'ok');
      assert.match(own.headline, /1 by its own carrier trunk \(telnyx-emergency is not installed, and does not need to be\)/);
      assert.match(own.detail, /not that the carrier accepts the call: only a 933 call/);
      assert.doesNotMatch(own.headline, /WILL NOT CONNECT/);

      // A hand-installed endpoint that answers carries the accounts with no trunk.
      const both = route.emergencyRouteVerdict(accounts(), {
        listing: listing(row(trunk), row('telnyx-emergency')), detail: DETAIL('realuser123'),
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
      const down = route.emergencyRouteVerdict(accounts().filter((a) => a.id === 1), { listing: listing(row(trunk, 'Unavailable')) });
      assert.equal(down.level, 'bad');
      assert.match(down.headline, new RegExp(`WILL NOT CONNECT for 1 of 1 .*${trunk} is on the switch and the carrier is not answering it \\(Unavailable\\)`));

      // Straight after the SIP stack was reloaded the carrier has not had
      // time to answer, and that is not reported as an outage.
      const settling = route.emergencyRouteVerdict(accounts().filter((a) => a.id === 1), {
        listing: listing(row(trunk, 'Unavailable')), settling: true,
      });
      assert.equal(settling.level, 'ok');

      // The dedicated endpoint down, with a trunk behind it: a warning.
      const skipped = route.emergencyRouteVerdict(accounts().filter((a) => a.id === 1), {
        listing: listing(row(trunk), row('telnyx-emergency', 'Unavailable')), detail: DETAIL('realuser'),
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

    test('a switch that has every road says so quietly, and an unchanged run asks it nothing', () => {
      db.prepare("UPDATE devices SET status = 'disabled' WHERE tenant_id IN (2, 3)").run();
      try {
        const bin = fakeSwitch('present', { list: listing(row(trunk)) });
        const out = sync('present', bin);
        assert.equal(out.status, 0, out.stderr);
        assert.doesNotMatch(out.stderr, /911/);
        assert.match(out.stdout, /911 {10}every account with a phone in service has a road to the carrier for 911/);
        assert.match(out.stdout, /only a 933\s+call|only a 933 call/);

        fs.rmSync(path.join(bin, 'seen'));
        const again = sync('present', bin);
        assert.match(again.stdout, /no changes/);
        assert.ok(!fs.existsSync(path.join(bin, 'seen')), 'an unchanged run sent the switch a command');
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
    });
  });
});
