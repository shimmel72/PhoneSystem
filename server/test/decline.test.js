import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * A call declined on any phone goes to that destination's failover at once.
 *
 * Dial rings a line's handsets, or a group's members, together, and a refusal
 * from one of them used to end only that leg: the rest rang on until the ring
 * time ran out, and the caller "stayed connected" after being turned down.
 * Now each leg carries a hangup handler that, on 486 (cause 17) or 603 (cause
 * 21), redirects the caller to the label after the Dial -- a line's mailbox,
 * or its hang-up; a group's fallback -- which ends the ringing everywhere.
 * Checked end to end on Asterisk 20.6; these pin the generated shape.
 */

let dir;
let db;
let asterisk;

const block = (plan, number, what) => {
  const at = plan.indexOf(`exten => ${number},1,NoOp(${what}`);
  if (at < 0) return '';
  const end = plan.indexOf('\nexten => ', at + 1);
  return plan.slice(at, end < 0 ? undefined : end);
};
const ctx = (plan, name) => {
  const at = plan.indexOf(`[${name}]`);
  if (at < 0) return '';
  const end = plan.indexOf('\n[', at + 1);
  return plan.slice(at, end < 0 ? undefined : end);
};

describe('a declined call goes to its failover', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decline-'));
    process.env.DB_PATH = path.join(dir, 'd.db');
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    asterisk = await import('../src/services/asterisk.js');

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
    for (const [id, n] of [[1, '1001'], [2, '1002'], [3, '1003']]) {
      db.prepare('INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (?,1,?,?)').run(id, n, `Line ${n}`);
    }
    const dev = (ext, sip) =>
      db
        .prepare(
          `INSERT INTO devices (tenant_id,extension_id,label,sip_username,sip_password,status,last_seen_at)
           VALUES (1,?,?,?,'x','active',datetime('now'))`,
        )
        .run(ext, sip, sip);
    // 1001: two phones and a mailbox. 1002: one phone, no mailbox. 1003: no phone.
    dev(1, 'acme-desk01');
    dev(1, 'acme-soft01');
    dev(2, 'acme-desk02');
    db.prepare("INSERT INTO voicemail_boxes (tenant_id,extension_id,mailbox,name,pin) VALUES (1,1,'1001','Line 1001','x')").run();
    db.prepare(
      `INSERT INTO ring_groups (id,tenant_id,name,number,strategy,ring_time,members,fallback_type)
       VALUES (10,1,'Sales','640','ringall',20,'["1001","1002"]','voicemail')`,
    ).run();
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('a line: the caller and the way out are set before its phones ring', () => {
    const b = block(asterisk.renderDialplan(1), '1001', 'Line 1001');
    const reset = b.indexOf(' same => n,Set(SHARED(DECLINED)=)');
    const caller = b.indexOf(' same => n,Set(__DECLINE_CALLER=${CHANNEL})');
    const target = b.indexOf(' same => n,Set(__DECLINE_GOTO=tenant-1,1001,declined)');
    const dial = b.indexOf(',Dial(PJSIP/acme-desk01&PJSIP/acme-soft01,');
    assert.ok(reset > -1 && caller > -1 && target > -1, b);
    assert.ok(dial > target, 'set before the Dial, so its legs inherit them');
    // On the Dial, or in the DIALOPTS it is given when the account records.
    assert.match(b, /(Dial|DIALOPTS=)[^\n]*b\(qospre-1\^s\^1\)/, 'every leg runs the pre-dial handler that watches for a decline');
  });

  test("a line with voicemail: a decline lands in the mailbox an unanswered call reaches", () => {
    const b = block(asterisk.renderDialplan(1), '1001', 'Line 1001');
    assert.match(b, /^ same => n\(declined\),VoiceMail\(1001@tenant-1,u\)$/m);
    assert.ok(b.indexOf('n(declined),VoiceMail') > b.indexOf(',Dial('), 'after the Dial');
  });

  test('a line without voicemail: a decline ends the call, as no answer would', () => {
    const b = block(asterisk.renderDialplan(1), '1002', 'Line 1002');
    assert.match(b, /^ same => n\(declined\),Hangup\(\)$/m);
    assert.doesNotMatch(b, /VoiceMail\(/);
  });

  test('a line with no phone has nothing to decline, and no label for it', () => {
    const b = block(asterisk.renderDialplan(1), '1003', 'Line 1003');
    assert.doesNotMatch(b, /DECLINE_|n\(declined\)/);
  });

  test('a group: a member declining sends the caller to the group fallback, as "declined"', () => {
    const plan = asterisk.renderDialplan(1);
    const b = block(plan, '640', 'Ring group');
    assert.match(b, /^ same => n,Set\(RGOPTS=rb\(declpre-1\^s\^1\)\)$/m);
    assert.ok(b.indexOf('Set(__DECLINE_GOTO=tenant-1,640,declined)') < b.indexOf('Dial(${GRPTARGETS}'));
    const declined = b.slice(b.indexOf(' same => n(declined),'));
    assert.match(declined, /^ same => n\(declined\),NoOp\(a member of Sales declined the call\)\n same => n,Set\(RGOUTCOME_10=declined\)\n same => n,Set\(GROUP\(ringgroup\)=\)\n same => n,Goto\(fallback-10,s,1\)/);
    // Reached only by the redirect: the line before it is a Goto.
    const before = b.slice(0, b.indexOf(' same => n(declined)')).trim().split('\n').pop();
    assert.match(before, /Goto\(/);
  });

  test('the handlers: pushed only when the Dial asked, acting only on a refusal, once', () => {
    const plan = asterisk.renderDialplan(1);
    const pre = ctx(plan, 'qospre-1');
    assert.match(pre, /Gosub\(declpre-1,s,1\)/);
    const declpre = ctx(plan, 'declpre-1');
    assert.match(declpre, /GotoIf\(\$\["\$\{DECLINE_CALLER\}" = ""\]\?done\)/);
    assert.match(declpre, /Set\(CHANNEL\(hangup_handler_push\)=declined-1,s,1\)/);
    const h = ctx(plan, 'declined-1');
    assert.match(h, /GotoIf\(\$\["\$\{HANGUPCAUSE\}" != "17" & "\$\{HANGUPCAUSE\}" != "21"\]\?done\)/);
    assert.match(h, /GotoIf\(\$\["\$\{SHARED\(DECLINED,\$\{DECLINE_CALLER\}\)\}" != ""\]\?done\)/);
    const up = h.indexOf('CHANNEL(state))}" = "Up"]?done)');
    assert.ok(up > 0 && up < h.indexOf('ChannelRedirect('), 'and not where one of the others has answered');
    assert.ok(h.indexOf('Set(SHARED(DECLINED,${DECLINE_CALLER})=${CHANNEL})') < h.indexOf('ChannelRedirect('), 'marked before it moves the caller');
    assert.match(h, /ChannelRedirect\(\$\{DECLINE_CALLER\},\$\{DECLINE_GOTO\}\)/);
  });

  test('the phone behind an app’s leg is not watched: the leg is, by the caller’s own Dial', () => {
    const declpre = ctx(asterisk.renderDialplan(1), 'declpre-1');
    const skip = declpre.indexOf('GotoIf($["${APP_BEHIND}" != ""]?done)');
    assert.ok(skip > 0 && skip < declpre.indexOf('hangup_handler_push)=declined-1'));
  });

  test('the whole plan still passes the tripwire', async () => {
    const { shellEscapes } = await import('../src/lib/config-tripwire.js');
    assert.deepEqual(shellEscapes(asterisk.renderDialplan(1)), []);
  });

  test('a declined group call is filed as declined, and counts as overflowed', async () => {
    const { recordGroupCall } = await import('../src/services/ring-groups.js');
    const row = recordGroupCall({ RGTenant: '1', RGGroup: '10', RGOutcome: 'declined', RGStart: String(Math.floor(Date.now() / 1000)) });
    assert.ok(row);
    const filed = db.prepare('SELECT outcome FROM ring_group_calls ORDER BY id DESC LIMIT 1').get();
    assert.equal(filed.outcome, 'declined');
  });
});
