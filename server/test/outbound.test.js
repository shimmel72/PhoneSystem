import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Placing a call to the outside world.
 *
 * The context every tenant dialplan ends at was never generated: the deploy
 * guide had the operator hand-write it, naming one endpoint -- `trunk-primary`
 * -- for the whole platform. That was right when a trunk was a platform-wide
 * thing. It stopped being right the moment every customer got their own, and
 * the way it stops being right is the expensive kind: calls complete, on
 * somebody else's carrier connection, billed to them and presenting their
 * caller id.
 *
 * So what is checked here is mostly *whose* trunk a call leaves by, and what
 * happens to an account that has none -- because the alternative to refusing
 * that call is dialling an endpoint that does not exist, which Asterisk
 * reports several layers from anything naming the account.
 */

let db;
let asterisk;
let dir;

describe('the outbound dialplan', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outbound-'));
    process.env.DB_PATH = path.join(dir, 'o.db');
    delete process.env.OUTBOUND_DIAL_FORMAT;
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    asterisk = await import('../src/services/asterisk.js');

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    // One account with a trunk, one without -- the two states that matter.
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')",
    ).run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (2,1,'Trunkless','trunkless','t.x')",
    ).run();
    db.prepare(
      `INSERT INTO trunks (id,owner_type,owner_id,name,provider,host,port,username,password,
                           transport,max_channels,registration,status)
       VALUES (7,'tenant',1,'Acme (acme)','telnyx','sip.telnyx.com',5060,'u','p','transport-udp',20,1,'registered')`,
    ).run();
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("each account leaves by its own trunk, not the platform's", async () => {
    // The whole point. A shared context naming one endpoint would put this
    // account's calls on another account's connection -- billed to them, and
    // presenting their caller id to the person being called.
    const conf = asterisk.renderOutbound();
    const acme = conf.slice(conf.indexOf('[outbound-tenant-1]'), conf.indexOf('[outbound-tenant-2]'));
    assert.match(acme, /Dial\(PJSIP\/\$\{DIALNUM\}@trunk-7,60,\$\{DIALOPTS\}\)/);
    // And nothing anywhere dials a made-up endpoint.
    //
    // Narrowed from a bare /@outbound/ when the fraud ceiling arrived: that
    // counts channels with GROUP_COUNT(tenant-N@outbound), where "@outbound"
    // names a *counter category*, not an endpoint. The check was never about
    // the substring -- it is about nothing being dialled that does not exist.
    assert.doesNotMatch(conf, /Dial\(PJSIP\/[^)]*@outbound/);
    assert.doesNotMatch(conf, /trunk-primary/);
  });

  test('the dispatcher routes by accountcode, which the endpoint stamps', async () => {
    const conf = asterisk.renderOutbound();
    assert.match(conf, /Goto\(outbound-\$\{CHANNEL\(accountcode\)\},\$\{EXTEN\},1\)/);
    // A channel with no accountcode is refused rather than charged to a guess.
    assert.match(conf, /GotoIf\(\$\["\$\{CHANNEL\(accountcode\)\}" = ""\]\?unknown,1\)/);
    assert.match(conf, /exten => unknown,1/);
  });

  test('a number beginning with + is matched, not dropped', async () => {
    // `_X.` matches digits only, and the tenant contexts offer `_+.` as an
    // outbound pattern -- so a handset dialling E.164 sends one. A context
    // carrying only `_X.` drops exactly those calls, with no matching
    // extension and nothing that names the cause.
    const conf = asterisk.renderOutbound();
    for (const context of ['[outbound]', '[outbound-tenant-1]', '[outbound-tenant-2]']) {
      const body = conf.slice(conf.indexOf(context));
      const next = body.indexOf('\n[', 1);
      const section = next === -1 ? body : body.slice(0, next);
      assert.match(section, /exten => _X\.,1,/, `${context} is missing the digit pattern`);
      assert.match(section, /exten => _\+X\.,1,/, `${context} is missing the +E.164 pattern`);
    }
  });

  test('an account with no trunk is refused, and the log says whose', async () => {
    // Not dialled into an endpoint that does not exist: Asterisk reports that
    // as a chan_pjsip warning with no account anywhere near it.
    const conf = asterisk.renderOutbound();
    const trunkless = conf.slice(conf.indexOf('[outbound-tenant-2]'));
    assert.match(trunkless, /No carrier trunk on this account/);
    assert.match(trunkless, /tenant-2 \(Trunkless\) has no trunk/);
    // 38 is "network out of order" -- a fault at this end, which it is.
    assert.match(trunkless, /Hangup\(38\)/);
    assert.doesNotMatch(trunkless, /Dial\(/);
  });

  test('every account the dispatcher can reach has a context to land in', async () => {
    // Goto into a context that is not there is a failed call and a warning
    // that names neither the account nor the reason.
    const conf = asterisk.renderOutbound();
    for (const t of db.prepare("SELECT id FROM tenants WHERE status != 'cancelled'").all()) {
      assert.ok(conf.includes(`[outbound-tenant-${t.id}]`), `tenant ${t.id} has no outbound context`);
    }
  });

  test('a cancelled account is not routed at all', async () => {
    db.prepare("UPDATE tenants SET status='cancelled' WHERE id=2").run();
    assert.doesNotMatch(asterisk.renderOutbound(), /\[outbound-tenant-2\]/);
    db.prepare("UPDATE tenants SET status='active' WHERE id=2").run();
  });
});

describe('putting a dialled number in the shape the carrier wants', () => {
  before(async () => {
    process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'outbound-e164-')), 'e.db');
    delete process.env.OUTBOUND_DIAL_FORMAT;
    (await import('../src/db/index.js')).migrate();
    asterisk = await import('../src/services/asterisk.js');
  });

  test('the shapes a person actually dials all reach +E.164', () => {
    // Telnyx refuses ten digits with a 404, which reads at this end as "that
    // number does not exist" and sends somebody looking at the number rather
    // than at its format.
    const { toE164 } = asterisk;
    assert.equal(toE164('2165550123'), '+12165550123');
    assert.equal(toE164('12165550123'), '+12165550123');
    assert.equal(toE164('+12165550123'), '+12165550123');
    assert.equal(toE164('+1 (216) 555-0123'), '+12165550123');
    // 011 is how somebody dials international from a US handset.
    assert.equal(toE164('011442071234567'), '+442071234567');
  });

  test('what is not a phone number is left exactly alone', () => {
    const { toE164 } = asterisk;
    // A feature code is not a number: stripping the star makes *97 into 97,
    // which is a different thing entirely and would be dialled at a carrier.
    assert.equal(toE164('*97'), '*97');
    assert.equal(toE164('911'), '911');
    assert.equal(toE164('1001'), '1001');
    assert.equal(toE164(''), '');
    assert.equal(toE164(null), '');
  });

  test('the dialplan normalises in the same order, longest prefix first', () => {
    // Order is load-bearing: an international number of ten characters would
    // be caught by the ten-digit rule if that ran first, and dialled as a US
    // number to somebody entirely different.
    const conf = asterisk.renderOutbound();
    const body = conf.slice(conf.indexOf('[outbound-tenant-'));
    const i011 = body.indexOf('011');
    const i11 = body.indexOf('= 11');
    const i10 = body.indexOf('= 10');
    assert.ok(i011 !== -1 && i11 !== -1 && i10 !== -1, 'a normalisation step is missing');
    assert.ok(i011 < i11 && i11 < i10, 'the normalisation steps are in the wrong order');
  });

  test('raw mode sends what was dialled, and says so in the file', async () => {
    // For a carrier that wants national format. Nothing is guessed there.
    process.env.OUTBOUND_DIAL_FORMAT = 'raw';
    const conf = asterisk.renderOutbound();
    assert.match(conf, /OUTBOUND_DIAL_FORMAT=raw/);
    assert.doesNotMatch(conf, /Set\(DIALNUM=\+1/);
    assert.equal(asterisk.toE164('2165550123'), '2165550123');
    delete process.env.OUTBOUND_DIAL_FORMAT;
  });
});
