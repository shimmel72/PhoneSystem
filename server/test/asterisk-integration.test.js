import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseMessage } from '../src/services/ami.js';

/**
 * The seams between the portal and the switch.
 *
 * Every case here is a fault that was found by pointing the portal at a real
 * Asterisk and making a call, and every one of them is invisible from inside
 * the portal: the screens all say the number is routed, the phone is
 * provisioned and the switch is connected, while the call goes nowhere.
 *
 * They share a shape. The portal stores a *row id* for "where does this go",
 * and a dialplan needs a *dialable number*. Three of the four places that
 * turned one into the other put the id straight into a Goto.
 */

const ROOT = path.join(import.meta.dirname, '..', '..');
let dir;
let dbPath;
let render;

describe('what the portal generates for the switch', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astint-'));
    dbPath = path.join(dir, 'test.db');
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        const { db, migrate } = await import(${JSON.stringify(path.join(ROOT, 'server/src/db/index.js'))});
        migrate();
        db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
        db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.example.com')").run();
        // Ids deliberately not equal to the numbers: that is the whole bug.
        db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name,voicemail_enabled) VALUES (7,1,'1001','Dana Whitfield',0)").run();
        db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name,voicemail_enabled) VALUES (8,1,'1002','Reception; front desk',0)").run();
        db.prepare("INSERT INTO devices (tenant_id,extension_id,label,sip_username,sip_password,status) VALUES (1,7,'Desk','acme-1001','s3cret','active')").run();
        // The mobile app's line. A WebSocket endpoint is generated differently
        // enough from a desk phone's that it needs its own row here.
        db.prepare("INSERT INTO devices (tenant_id,extension_id,label,kind,sip_username,sip_password,transport,status) VALUES (1,7,'Dana iPhone','mobile','acme-app-x1','s3cret','transport-wss','active')").run();
        db.prepare("INSERT INTO ring_groups (id,tenant_id,name,number,members,fallback_type,fallback_id) VALUES (4,1,'Front desk','600','[\\"1001\\"]','extension',8)").run();
        db.prepare("INSERT INTO ivrs (id,tenant_id,name,number,greeting,timeout,invalid_retries,direct_dial,options) VALUES (9,1,'Main menu','500','custom/welcome',8,3,1,'[{\\"digit\\":\\"1\\",\\"dest_type\\":\\"extension\\",\\"dest_id\\":7,\\"label\\":\\"Sales\\"},{\\"digit\\":\\"2\\",\\"dest_type\\":\\"ring_group\\",\\"dest_id\\":4,\\"label\\":\\"Front desk\\"}]')").run();
        db.prepare("INSERT INTO dids (id,reseller_id,tenant_id,e164,label,status,destination_type,destination_id) VALUES (3,1,1,'+12125550100','Main','active','ivr',9)").run();
        db.prepare("INSERT INTO dids (id,reseller_id,tenant_id,e164,label,status,destination_type,destination_id) VALUES (4,1,1,'+12125550101','Direct','active','extension',7)").run();
        `,
      ],
      { cwd: path.join(ROOT, 'server'), env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    process.env.DB_PATH = dbPath;
    render = await import('../src/services/asterisk.js');
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // --------------------------------------------- row ids are not extensions

  test('a DID reaches the number of what it points at, not its row id', () => {
    const plan = render.renderDialplan(1);
    // Extension 1001 is row 7. `Goto(tenant-1,7,1)` is what this used to
    // generate: Asterisk answers "sent to invalid extension" and hangs up on
    // the caller, while the portal shows the number as routed.
    assert.match(plan, /exten => \+12125550101,1,NoOp/);
    assert.match(plan, /Goto\(tenant-1,1001,1\)/);
    assert.doesNotMatch(plan, /Goto\(tenant-1,7,1\)/);
    // And the menu on the main number: IVR 'Main menu' is row 9, number 500.
    assert.match(plan, /Goto\(tenant-1,500,1\)/);
    assert.doesNotMatch(plan, /Goto\(tenant-1,9,1\)/);
  });

  test('a ring group falls back to a number, not a row id', () => {
    const plan = render.renderDialplan(1);
    // fallback_id 8 is extension 1002.
    assert.match(plan, /\[fallback-4\][\s\S]*?exten => s,1,Goto\(tenant-1,1002,1\)/);
  });

  test('a DID pointing at something deleted answers instead of jumping nowhere', async () => {
    const { db } = await import('../src/db/index.js');
    db.prepare("UPDATE dids SET destination_id = 999 WHERE id = 4").run();
    const plan = render.renderDialplan(1);
    assert.match(plan, /\+12125550101[\s\S]*?not on this account[\s\S]*?Playback\(ss-noservice\)/);
    db.prepare("UPDATE dids SET destination_id = 7 WHERE id = 4").run();
  });

  // ------------------------------------------------------- the menu context

  test('a menu is a context of its own, not extensions in the tenant context', () => {
    const plan = render.renderDialplan(1);
    // Emitted into the tenant context, `exten => 1` made 1 a dialable
    // extension for every handset on the account, and two menus with a
    // "press 1" defined it twice.
    assert.match(plan, /^\[ivr-9\]$/m);
    const tenantBlock = plan.slice(plan.indexOf('[tenant-1]'), plan.indexOf('[ivr-9]'));
    assert.doesNotMatch(tenantBlock, /^exten => 1,1,/m);
    assert.doesNotMatch(tenantBlock, /^exten => 2,1,/m);
    // The number rings the menu.
    assert.match(plan, /exten => 500,1,NoOp\(IVR Main menu\)[\s\S]*?Goto\(ivr-9,s,1\)/);
  });

  test('menu options resolve to numbers, and unanswered input is handled', () => {
    const menu = section(render.renderDialplan(1), 'ivr-9');
    // Each key is counted (the UserEvent) on its way to where it goes.
    assert.match(menu, /exten => 1,1,NoOp\(Sales\)\n same => n,UserEvent\(IvrKey,[^\n]*IKind: option,IKey: 1\)\n same => n,Goto\(tenant-1,1001,1\)/);
    assert.match(menu, /exten => 2,1,NoOp\(Front desk\)\n same => n,UserEvent\(IvrKey,[^\n]*IKind: option,IKey: 2\)\n same => n,Goto\(tenant-1,600,1\)/);
    // A caller who presses something not on the menu, and one who presses
    // nothing. Both used to fall off the end of the dialplan, which hangs up
    // on somebody who is still listening.
    assert.match(menu, /^exten => i,1,/m);
    assert.match(menu, /^exten => t,1,/m);
    assert.match(menu, /GotoIf\(\$\[\$\{IVR_TRIES\} < 3\]\?s,menu\)/);
    // direct_dial is on, so 1001 dials from the menu -- beside option 1,
    // which it starts with. Both have to work. What makes that bearable is
    // the switch being told how long to wait after a 1 for the rest of a
    // number before acting on the option: two seconds, not its own five,
    // which is the stall callers report as a menu that ignores them. See
    // ivr-options.test.js for the whole rule.
    assert.match(menu, /^exten => 1001,1,NoOp\(dialled straight through\)/m);
    assert.match(menu, /^exten => s,1,Set\(IVR_TRIES=0\)\n same => n,Set\(TIMEOUT\(digit\)=2\)/m);
    // Still never a pattern, which is the part that keeps a menu from
    // becoming a way to dial anything on the account.
    assert.doesNotMatch(menu, /^exten => _/m);
  });

  // ------------------------------------------------------ config injection

  test('a semicolon in a name cannot truncate a dialplan line', () => {
    // ';' starts a comment to end of line in Asterisk config syntax, so one
    // inside an application's arguments cuts the line off and takes the
    // closing parenthesis with it. Extension 1002 is called
    // "Reception; front desk" for exactly this.
    const plan = render.renderDialplan(1);
    for (const line of plan.split('\n')) {
      if (!/^\s*(exten|same)\s*=>/.test(line)) continue;
      // What Asterisk's parser keeps: everything up to the first *unescaped*
      // semicolon, with the backslash dropped from the escaped ones. `\;` is
      // how a line carries a literal semicolon into an argument -- the
      // auto-answer Call-Info header needs one -- and reading it as a comment
      // here would flag a line the switch parses perfectly.
      const code = line.replace(/\\;/g, ' ').split(';')[0];
      const opens = (code.match(/\(/g) || []).length;
      const closes = (code.match(/\)/g) || []).length;
      assert.equal(opens, closes, `unbalanced parentheses before any comment: ${line}`);
    }
  });


  test('every account is stamped on its own calls', () => {
    // Attribution by context alone loses every outbound call: the tenant
    // context ends at Goto(outbound,...), so by the time the CDR is written
    // the context is `outbound` and the portal cannot say whose call it was.
    assert.match(render.renderPjsipConf(1), /^accountcode=tenant-1$/m);
    assert.match(render.renderFromPstn(), /Set\(CHANNEL\(accountcode\)=tenant-1\)/);
    const plan = render.renderDialplan(1);
    assert.match(plan, /Set\(CDR\(direction\)=inbound\)/);
    assert.match(plan, /Set\(CDR\(direction\)=outbound\)/);
    // The number the caller actually dialled, because Asterisk's own CDR
    // destination is the last extension reached -- "s" for anything that
    // ends in a menu.
    assert.match(plan, /Set\(CDR\(did\)=\+12125550100\)/);
  });

  test('a handset is identified by its credential, not only by what it puts in From', () => {
    // PJSIP's default is `username,ip`, and "username" is the user part of the
    // From header -- not the credential. A phone has two username fields and
    // calls them different things (SIP User ID / Authenticate ID on
    // Grandstream, User Name / Register Name on Yealink), so the extension
    // lands in the first one and the SIP username in the second, which is the
    // natural way to fill that form in.
    //
    // Without auth_username, Asterisk then looks up an endpoint named after
    // the extension, finds none, and refuses a handset whose credentials are
    // entirely correct -- logging the extension as the account it could not
    // find, so it reads as the wrong username being configured.
    const conf = render.renderPjsipConf(1);
    assert.match(conf, /^identify_by=username,auth_username$/m);

    // One per endpoint. A missing line on the second device is the same bug
    // with a smaller blast radius, and harder to see.
    const endpoints = (conf.match(/^type=endpoint$/gm) || []).length;
    const identified = (conf.match(/^identify_by=/gm) || []).length;
    assert.equal(identified, endpoints, 'every endpoint needs it, not just the first');
  });

  /**
   * The keys pressed in an IVR from the app.
   *
   * RFC 4733 puts the tone in the RTP stream, which a browser does through
   * RTCDTMFSender. react-native-webrtc has no such thing -- no insertDTMF,
   * nothing on RTCRtpSender -- so the app cannot put a tone in the media at
   * all and sends SIP INFO instead.
   *
   * Under the default dtmf_mode the switch expects 4733 and nothing arrives.
   * There is no error anywhere: the call is up, the audio is fine, the menu
   * simply times out as though nobody pressed anything.
   */
  test('a WebSocket endpoint takes the DTMF a mobile app can actually send', () => {
    const conf = render.renderPjsipConf(1);
    const app = conf.slice(conf.indexOf('[acme-app-x1]'));

    assert.match(app, /^webrtc=yes$/m);
    // auto_info, not info: RFC 4733 stays in use with anything that negotiated
    // telephone-event, and INFO is the fallback rather than the rule.
    assert.match(app, /^dtmf_mode=auto_info$/m);
  });

  /**
   * And so does a desk phone, which is the correction.
   *
   * This test used to assert the opposite -- that a desk phone was left on
   * the PJSIP default -- on the reasoning that a desk phone "does 4733
   * properly and must be left alone". The reasoning was wrong twice over.
   *
   * A desk phone does 4733 properly only if it was configured to. One that
   * arrives set to inband, or to INFO, presses a key and nothing reaches the
   * switch: the IVR times out, and the voicemail menu answers "incorrect
   * password" for a PIN that is right. The app worked and the desk phone did
   * not, which points at the phone and was really this line.
   *
   * And auto_info does not move anybody onto INFO. It uses RFC 4733 with
   * anything that negotiated telephone-event, which every desk phone does;
   * INFO is what is left for the clients that cannot.
   */
  test('and so does a desk phone, on the same terms', () => {
    const conf = render.renderPjsipConf(1);
    const desk = conf.slice(conf.indexOf('[acme-1001]'), conf.indexOf('[acme-app-x1]'));

    assert.match(desk, /^dtmf_mode=auto_info$/m, desk);
  });

  test('the shipped cdr_manager.conf carries the mappings the dialplan needs', () => {
    // A dialplan that sets CDR variables nothing is mapped to is a dialplan
    // whose work never arrives.
    const conf = fs.readFileSync(path.join(ROOT, 'deploy/asterisk/cdr_manager.conf'), 'utf8');
    assert.match(conf, /^\s*enabled\s*=\s*yes/m);
    assert.match(conf, /^direction => CallDirection$/m);
    assert.match(conf, /^did => DialedNumber$/m);
    const cdr = fs.readFileSync(path.join(ROOT, 'deploy/asterisk/cdr.conf'), 'utf8');
    // Asterisk defaults this to no, and then a missed call leaves no record
    // at all -- so "who rang while we were out" is permanently empty.
    assert.match(cdr, /^\s*unanswered\s*=\s*yes/m);
  });
});

describe('carrier trunks', () => {
  // A trunk was a row in a table and nothing else: the page collected a host,
  // a username and a password, and no part of the system ever told Asterisk.
  // trunks.status defaults to the literal string 'registered', so it read as
  // up from the moment it was created and went on saying so while the carrier
  // had never seen a REGISTER.
  let conf;
  before(async () => {
    const { db } = await import('../src/db/index.js');
    db.prepare(`INSERT INTO trunks (id,owner_type,name,provider,host,port,username,password,
                                    transport,max_channels,registration,status)
                VALUES (1,'platform','Telnyx','telnyx','sip.telnyx.com',5060,'u','p',
                        'transport-udp',100,1,'registered')`).run();
    db.prepare(`INSERT INTO trunks (id,owner_type,name,provider,host,port,username,password,
                                    transport,max_channels,registration,status)
                VALUES (2,'platform','IP trunk','','1.2.3.4',5060,'','',
                        'transport-udp',100,0,'registered')`).run();
    conf = render.renderTrunks();
  });

  test('a credential trunk gets a registration, an auth, an aor and an endpoint', () => {
    assert.match(conf, /^\[trunk-1-reg\]\ntype=registration/m);
    assert.match(conf, /^client_uri=sip:u@sip\.telnyx\.com:5060$/m);
    assert.match(conf, /^\[trunk-1\]\ntype=auth/m);
    assert.match(conf, /^\[trunk-1\]\ntype=aor/m);
    assert.match(conf, /^\[trunk-1\]\ntype=endpoint/m);
    // Inbound has to land where the numbers are routed.
    assert.match(conf, /^context=from-pstn$/m);
  });

  test('inbound calls are identified by the carrier address', () => {
    // Without an identify, Asterisk cannot tell whose INVITE this is,
    // challenges the carrier for credentials it does not have, and every
    // inbound call fails while the trunk looks healthy.
    assert.match(conf, /^\[trunk-1-identify\]\ntype=identify\nendpoint=trunk-1\nmatch=sip\.telnyx\.com$/m);
  });

  test('an IP-authenticated trunk does not register', () => {
    // Registering to a carrier that does not expect it earns 403s.
    assert.doesNotMatch(conf, /\[trunk-2-reg\]/);
    assert.doesNotMatch(conf, /^\[trunk-2\]\ntype=auth/m);
    assert.match(conf, /^\[trunk-2\]\ntype=endpoint/m);
    assert.match(conf, /^match=1\.2\.3\.4$/m);
  });

  test('a disabled trunk is not on the switch at all', async () => {
    const { db } = await import('../src/db/index.js');
    db.prepare("UPDATE trunks SET status='disabled' WHERE id=2").run();
    assert.doesNotMatch(render.renderTrunks(), /\[trunk-2\]/);
    db.prepare("UPDATE trunks SET status='registered' WHERE id=2").run();
  });
});

describe('telling the switch to re-read its config', () => {
  // `pjsip reload` is not an Asterisk command -- it does not exist in 20 or
  // 22 -- and it was what both the sync script and the portal's Reload button
  // sent. Asterisk answered "No such command", `asterisk -rx` exited 0 and
  // the AMI driver returned success unconditionally, so every device change
  // wrote a correct file and left the switch running the old endpoints until
  // somebody restarted it. Nothing anywhere said so.
  const RELOAD = 'module reload res_pjsip.so';

  test('the SIP reload names a command Asterisk actually has', () => {
    // The driver's list of graceful reloads lives in apply-config.js and the
    // driver imports it, so the command is looked for there.
    for (const f of ['../../scripts/sync-asterisk.mjs', '../src/services/apply-config.js']) {
      const src = fs.readFileSync(path.join(import.meta.dirname, f), 'utf8');
      assert.match(src, new RegExp(RELOAD.replace(/\./g, '\\.')), `${f} does not issue ${RELOAD}`);
      assert.doesNotMatch(src, /'pjsip reload'|"pjsip reload"/, `${f} still issues the command that does not exist`);
    }
    const driver = fs.readFileSync(path.join(import.meta.dirname, '../src/services/asterisk.js'), 'utf8');
    assert.match(driver, /GRACEFUL_RELOADS/, 'the driver reloads from the shared list');
    assert.doesNotMatch(driver, /'pjsip reload'|"pjsip reload"/);
  });

  test('a reload that Asterisk refused is not reported as success', async () => {
    // Asterisk answers a CLI command with prose rather than a status, so the
    // text is the only thing there is to read. Returning success without
    // reading it is what let the above go unnoticed.
    const { AmiDriver } = await import('../src/services/asterisk.js');
    const driver = Object.create(AmiDriver.prototype);

    driver.client = { action: async () => ({ Output: "No such command 'pjsip reload'" }) };
    const refused = await driver.reload();
    assert.equal(refused.success, false);
    assert.match(refused.message, /No such command/);

    driver.client = { action: async () => ({ Output: "Module 'res_pjsip.so' reloaded successfully." }) };
    const done = await driver.reload();
    assert.equal(done.success, true);
  });
});

describe('reading the switch', () => {
  test('a repeated AMI key accumulates instead of overwriting', () => {
    // A Command response is one `Output:` line per line of CLI output.
    // Keeping only the last occurrence turned the whole of `dialplan show`
    // into whichever line came last, with nothing to say the rest had been
    // thrown away.
    const msg = parseMessage(
      ['Response: Success', 'Output: line one', 'Output: line two', 'Output: line three'].join('\r\n'),
    );
    assert.equal(msg.Response, 'Success');
    assert.equal(msg.Output, 'line one\nline two\nline three');
  });

  test('a single-valued key is unchanged', () => {
    const msg = parseMessage(['Event: Cdr', 'AccountCode: tenant-3'].join('\r\n'));
    assert.equal(msg.AccountCode, 'tenant-3');
  });
});

/** The body of one context in a generated dialplan. */
function section(plan, name) {
  const start = plan.indexOf(`[${name}]`);
  assert.ok(start !== -1, `no [${name}] context was generated`);
  const next = plan.indexOf('\n[', start + 1);
  return plan.slice(start, next === -1 ? undefined : next);
}
