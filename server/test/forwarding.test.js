import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Forwarding on busy, no answer and unavailable, find-me, simultaneous ring,
 * and the star codes that switch forwarding and do-not-disturb from a phone.
 *
 * What these pin: a line that uses none of it renders exactly as it did; an
 * outside leg goes through the account's own outbound path (its caller ID,
 * ceiling and permissions) rather than straight at the trunk; destinations
 * that would reach 911, another country without permission, or the account's
 * own numbers are refused when saved; and a code dialled on a phone only ever
 * changes that phone's own line, on its own account.
 */

let db;
let render;
let fwd;
let codes;

const block = (conf, number) => {
  const at = conf.indexOf(`exten => ${number},1,`);
  if (at < 0) return '';
  const end = conf.indexOf('\nexten => ', at + 1);
  return conf.slice(at, end < 0 ? undefined : end);
};
const ctx = (conf, name) => {
  const at = conf.indexOf(`[${name}]`);
  if (at < 0) return '';
  const after = conf.indexOf('\n[', at + 1);
  return conf.slice(at, after < 0 ? undefined : after);
};
const strip = (conf) => conf.replace(/^; generated .*$/m, '');

describe('conditional forwarding, find-me, simultaneous ring and star codes', () => {
  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fwd-'));
    process.env.DB_PATH = path.join(dir, 'd.db');
    process.env.AUDIT_LOG_FILE = path.join(dir, 'audit.log');
    process.env.APPLY_SPOOL = '/dev/null/apply';
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    render = (await import('../src/services/asterisk.js')).renderDialplan;
    fwd = await import('../src/lib/forwarding.js');
    codes = await import('../src/services/feature-code-events.js');

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,default_outbound_cid) VALUES (1,1,'Acme','acme','a.x','+12165550100')").run();
    db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (2,1,'Globex','globex','g.x')").run();
    db.prepare("INSERT INTO trunks (id,name,owner_type,owner_id,host,status) VALUES (1,'T','tenant',1,'sip.telnyx.com','active')").run();
    const ext = db.prepare('INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (?,?,?,?)');
    ext.run(11, 1, '1001', 'Ann');
    ext.run(12, 1, '1002', 'Bo');
    ext.run(13, 1, '1003', 'No phone');
    ext.run(21, 2, '1001', 'Gil');
    const dev = db.prepare("INSERT INTO devices (tenant_id,extension_id,label,sip_username,sip_password,status) VALUES (?,?,?,?,'p','active')");
    dev.run(1, 11, 'Desk', 'acme-1001');
    dev.run(1, 12, 'Desk', 'acme-1002');
    dev.run(2, 21, 'Desk', 'globex-1001');
    db.prepare("INSERT INTO dids (id,reseller_id,tenant_id,e164,label,status,destination_type,destination_id) VALUES (1,1,1,'+12165550100','Main','active','extension',11)").run();
    db.prepare("INSERT INTO ring_groups (id,tenant_id,name,number,members) VALUES (1,1,'Front','600','[\"1001\"]')").run();
  });

  test('a line that uses none of it renders exactly as before', () => {
    const before = strip(render(1));
    db.prepare("UPDATE extensions SET forward_busy = '1002' WHERE id = 11").run();
    const after = strip(render(1));
    // Only Ann's block changed; Bo's and the rest are byte for byte the same.
    assert.equal(block(after, '1002'), block(before, '1002'));
    assert.equal(block(after, '1003'), block(before, '1003'));
    assert.notEqual(block(after, '1001'), block(before, '1001'));
    assert.equal(ctx(before, 'fwdout-1'), '');
    db.prepare("UPDATE extensions SET forward_busy = '' WHERE id = 11").run();
    assert.equal(strip(render(1)), before);
  });

  test('busy, unavailable and no answer each go where they were told, then voicemail', () => {
    db.prepare("UPDATE extensions SET forward_busy = '1002', forward_unavailable = '+12125550199', forward_noanswer = '600' WHERE id = 11").run();
    const conf = render(1);
    const b = block(conf, '1001');
    assert.match(b, /GotoIf\(\$\["\$\{DIALSTATUS\}" = "BUSY"\]\?fwdbusy\)/);
    assert.match(b, /GotoIf\(\$\["\$\{DIALSTATUS\}" = "CHANUNAVAIL"\]\?fwdunavail\)/);
    assert.match(b, /n\(fwdbusy\),NoOp\(busy: forwarding to 1002\)\n same => n,Gosub\(hops-1,s,1\)\n same => n,Goto\(tenant-1,1002,1\)/);
    // The outside leg goes through fwdout -- never straight at the trunk.
    assert.match(b, /n,Dial\(Local\/\+12125550199@fwdout-1\/n,60,r\)/);
    assert.doesNotMatch(b, /@trunk|PJSIP\/\+1212/);
    assert.match(b, /Set\(__FWD_LINE=1001\)/);
    // No answer reaches the ring group, with a hop counted.
    assert.match(b, /no answer: forwarding to 600\)\n same => n,Gosub\(hops-1,s,1\)\n same => n,Goto\(tenant-1,600,1\)/);
    assert.match(b, /n\(fwddone\)[^\n]*\n[^\n]*(VoiceMail|Hangup)/);
    const out = ctx(conf, 'fwdout-1');
    assert.match(out, /Set\(CHANNEL\(accountcode\)=tenant-1\)/);
    assert.match(out, /Gosub\(cid-1,\$\{FWD_LINE\},1\)/);
    assert.match(out, /Goto\(outbound,\$\{EXTEN\},1\)/);
    db.prepare("UPDATE extensions SET forward_busy = '', forward_unavailable = '', forward_noanswer = '' WHERE id = 11").run();
  });

  test('simultaneous ring dials the outside number with the phones; find-me rings it after', () => {
    db.prepare("UPDATE extensions SET simring_to = '+12125550111', followme_to = '1002', followme_seconds = 15 WHERE id = 11").run();
    const b = block(render(1), '1001');
    assert.match(b, /Dial\(PJSIP\/acme-1001&Local\/\+12125550111@fwdout-1\/n,/);
    assert.match(b, /find-me: ringing 1002\)\n same => n,Dial\(PJSIP\/acme-1002,15,r\)/);
    db.prepare("UPDATE extensions SET simring_to = '', followme_to = '' WHERE id = 11").run();
  });

  test('forwarding every call to an outside number goes through the checked path too, not straight at the trunk', () => {
    db.prepare("UPDATE extensions SET call_forward = '+12125550144' WHERE id = 12").run();
    const conf = render(1);
    assert.match(block(conf, '1002'), /Set\(__FWD_LINE=1002\)\n same => n,Dial\(Local\/\+12125550144@fwdout-1\/n,30,r\)/);
    assert.doesNotMatch(block(conf, '1002'), /PJSIP\/\+12125550144@/);
    assert.match(ctx(conf, 'fwdout-1'), /Goto\(outbound,\$\{EXTEN\},1\)/);
    db.prepare("UPDATE extensions SET call_forward = '' WHERE id = 12").run();
  });

  test('a line with no phone goes straight to its unavailable forward', () => {
    db.prepare("UPDATE extensions SET forward_unavailable = '1001' WHERE id = 13").run();
    assert.match(block(render(1), '1003'), /no phone on this line: forwarding to 1001\)\n same => n,Gosub\(hops-1,s,1\)\n same => n,Goto\(tenant-1,1001,1\)/);
    db.prepare("UPDATE extensions SET forward_unavailable = '' WHERE id = 13").run();
  });

  test('an account restricted for non-payment dials no outside leg at all', () => {
    db.prepare("UPDATE extensions SET simring_to = '+12125550111', forward_noanswer = '+12125550112' WHERE id = 11").run();
    db.prepare('UPDATE tenants SET calling_restricted = 1 WHERE id = 1').run();
    const conf = render(1);
    assert.doesNotMatch(block(conf, '1001'), /Local\/\+/);
    assert.equal(ctx(conf, 'fwdout-1'), '');
    // 911 is untouched, and still first.
    assert.ok(conf.indexOf('exten => 911,') < conf.indexOf('exten => 1001,'));
    db.prepare('UPDATE tenants SET calling_restricted = 0 WHERE id = 1').run();
    db.prepare("UPDATE extensions SET simring_to = '', forward_noanswer = '' WHERE id = 11").run();
  });

  test('a phone that answers busy or declines sends the caller to the busy forward, not voicemail', () => {
    db.prepare("UPDATE extensions SET forward_busy = '1002' WHERE id = 11").run();
    const b = block(render(1), '1001');
    assert.match(b, /n\(declined\),NoOp\([^\n]*\n same => n,Goto\(fwdbusy\)/);
    assert.doesNotMatch(b, /n\(declined\),VoiceMail/);
    db.prepare("UPDATE extensions SET forward_busy = '', forward_noanswer = '1002' WHERE id = 11").run();
    assert.match(block(render(1), '1001'), /n\(declined\),NoOp\([^\n]*\n same => n,Goto\(fwdnoans\)/);
    db.prepare("UPDATE extensions SET forward_noanswer = '' WHERE id = 11").run();
    // A line without forwarding keeps the label on its voicemail.
    assert.match(block(render(1), '1002'), /n\(declined\),(VoiceMail|Hangup)/);
  });

  test('a forward the account may no longer dial is left out, not refused to the caller with a recording', () => {
    db.prepare('UPDATE tenants SET international_enabled = 1 WHERE id = 1').run();
    db.prepare("UPDATE extensions SET simring_to = '+442071234567' WHERE id = 11").run();
    assert.match(block(render(1), '1001'), /Local\/\+442071234567@fwdout-1/);
    db.prepare('UPDATE tenants SET international_enabled = 0 WHERE id = 1').run();
    const conf = render(1);
    assert.doesNotMatch(block(conf, '1001'), /\+442071234567@/);
    assert.equal(ctx(conf, 'fwdout-1'), '');
    db.prepare("UPDATE extensions SET simring_to = '' WHERE id = 11").run();
  });

  test('forward every call never reaches the trunk with whatever was stored', () => {
    for (const bad of ['911', '9011442071234567', '442071234567']) {
      db.prepare('UPDATE extensions SET call_forward = ? WHERE id = 12').run(bad);
      const b = block(render(1), '1002');
      assert.doesNotMatch(b, /@trunk|PJSIP\/9|PJSIP\/4/, bad);
      assert.match(b, /not followed/, bad);
    }
    db.prepare("UPDATE extensions SET call_forward = '1001' WHERE id = 12").run();
    assert.match(block(render(1), '1002'), /Gosub\(hops-1,s,1\)\n same => n,Goto\(tenant-1,1001,1\)/);
    db.prepare("UPDATE extensions SET call_forward = '' WHERE id = 12").run();
  });

  test('a colleague on do-not-disturb, or out of service, is not rung alongside', () => {
    db.prepare("UPDATE extensions SET simring_to = '1002', followme_to = '1002' WHERE id = 11").run();
    db.prepare('UPDATE extensions SET dnd = 1 WHERE id = 12').run();
    let b = block(render(1), '1001');
    assert.doesNotMatch(b, /acme-1001&PJSIP\/acme-1002/);
    assert.doesNotMatch(b, /find-me/);
    db.prepare('UPDATE extensions SET dnd = 0 WHERE id = 12').run();
    b = block(render(1), '1001');
    assert.match(b, /Dial\(PJSIP\/acme-1001&PJSIP\/acme-1002,/);
    db.prepare("UPDATE extensions SET simring_to = '', followme_to = '' WHERE id = 11").run();
  });

  test('a destination is refused when saved if it would reach 911, another country, or come straight back', () => {
    const bad = (v, re) => assert.throws(() => fwd.checkForwardTarget(1, v), (err) => err.status === 422 && re.test(err.message));
    bad('911', /cannot be 911/);
    bad('933', /cannot be 933/);
    bad('988', /cannot be 988/);
    bad('711', /cannot be 711/);
    bad('+442071234567', /international/);
    bad('9005551234', /premium/);
    bad('+12165550100', /own numbers/);
    bad('4444', /not a number on this account/);
    bad('12ab', /digits only/);
    assert.deepEqual(fwd.checkForwardTarget(1, '(212) 555-0123'), { kind: 'external', value: '+12125550123' });
    assert.deepEqual(fwd.checkForwardTarget(1, '1002'), { kind: 'internal', value: '1002' });
    assert.equal(fwd.checkForwardTarget(1, ''), null);
    assert.throws(() => fwd.checkForwardTarget(1, '600', { internalExtensionsOnly: true }), /person's extension/);
    db.prepare("INSERT INTO paging_groups (tenant_id,name,number) VALUES (1,'Floor','800')").run();
    assert.throws(() => fwd.checkForwardTarget(1, '800'), /paging group/);
    db.prepare("UPDATE extensions SET status = 'disabled' WHERE id = 13").run();
    assert.throws(() => fwd.checkForwardTarget(1, '1003'), /out of service/);
    db.prepare("UPDATE extensions SET status = 'active' WHERE id = 13").run();
    db.prepare('UPDATE tenants SET international_enabled = 1 WHERE id = 1').run();
    assert.equal(fwd.checkForwardTarget(1, '+442071234567').value, '+442071234567');
    db.prepare('UPDATE tenants SET international_enabled = 0 WHERE id = 1').run();
  });

  test('the star codes are not on the switch until the account switches them on', () => {
    assert.doesNotMatch(render(1), /\*72/);
    db.prepare('UPDATE tenants SET star_codes_enabled = 1 WHERE id = 1').run();
    const conf = render(1);
    assert.match(conf, /^exten => _\*72X\.,1,/m);
    assert.match(conf, /^exten => \*73,1,/m);
    assert.match(conf, /^exten => \*78,1,/m);
    assert.match(conf, /^exten => \*79,1,/m);
    assert.ok(conf.indexOf('exten => 911,') < conf.indexOf('exten => _*72X.,'));
    assert.doesNotMatch(render(2), /\*72/);
  });

  test('a code on a phone changes that phone\'s own line, on its own account, and is logged', () => {
    let r = codes.featureCodeUsed({ FTenant: '1', FCode: 'forward_on', FValue: '2125550177', FEndpoint: 'acme-1001' });
    assert.equal(r.ok, true);
    assert.equal(db.prepare('SELECT call_forward FROM extensions WHERE id = 11').get().call_forward, '+12125550177');
    codes.featureCodeUsed({ FTenant: '1', FCode: 'dnd_on', FEndpoint: 'acme-1001' });
    assert.equal(db.prepare('SELECT dnd FROM extensions WHERE id = 11').get().dnd, 1);
    codes.featureCodeUsed({ FTenant: '1', FCode: 'dnd_off', FEndpoint: 'acme-1001' });
    codes.featureCodeUsed({ FTenant: '1', FCode: 'forward_off', FEndpoint: 'acme-1001' });
    assert.equal(db.prepare('SELECT call_forward, dnd FROM extensions WHERE id = 11').get().call_forward, '');

    // Globex's phone naming Acme's account changes nothing.
    r = codes.featureCodeUsed({ FTenant: '1', FCode: 'dnd_on', FEndpoint: 'globex-1001' });
    assert.equal(r.ok, false);
    assert.equal(db.prepare('SELECT dnd FROM extensions WHERE id = 21').get().dnd, 0);
    // 911 and an extension number are refused, and the refusal is logged.
    r = codes.featureCodeUsed({ FTenant: '1', FCode: 'forward_on', FValue: '911', FEndpoint: 'acme-1001' });
    assert.equal(r.ok, false);
    assert.equal(db.prepare('SELECT call_forward FROM extensions WHERE id = 11').get().call_forward, '');
    const logged = db.prepare("SELECT action FROM audit_log WHERE action LIKE 'extension.%' ORDER BY id").all().map((x) => x.action);
    assert.ok(logged.includes('extension.forward_set') && logged.includes('extension.forward_refused'));
    // Codes off: nothing happens.
    db.prepare('UPDATE tenants SET star_codes_enabled = 0 WHERE id = 1').run();
    assert.equal(codes.featureCodeUsed({ FTenant: '1', FCode: 'dnd_on', FEndpoint: 'acme-1001' }).ok, false);
  });
});
