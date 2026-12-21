import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Where an account may dial.
 *
 * "Block international" reads as one rule and is three, and the one that gets
 * missed is the one that gets used. A call to Jamaica is dialled `1 876 …`:
 * eleven digits, no `011`, and identical at the keypad to a call to Denver.
 * A platform that blocks `011` and stops there has blocked the front door and
 * left the side one open -- and NANP Caribbean numbers are the classic toll
 * fraud destination precisely because of it.
 *
 * The second thing being defended is the shape of the list. It is an
 * allow-list, so an area code assigned next year is refused until somebody
 * prices it. A block-list would admit each new one as domestic on the day it
 * came into service, which is the wrong direction for a rule whose failure is
 * an unpriced call.
 *
 * And the third: premium ranges are their own gate. They are US numbers, so
 * enabling international later must not quietly enable 1-900 along with it.
 */

let db;
let asterisk;
let dir;

/** The lines of one account's outbound context. */
function contextFor(conf, id) {
  const start = conf.indexOf(`[outbound-tenant-${id}]`);
  const next = conf.indexOf('\n[', start + 1);
  return conf.slice(start, next === -1 ? undefined : next);
}

describe('dial permissions', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dial-perms-'));
    process.env.DB_PATH = path.join(dir, 'p.db');
    delete process.env.OUTBOUND_DIAL_FORMAT;
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    asterisk = await import('../src/services/asterisk.js');

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    const tenant = db.prepare(
      `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,international_enabled,premium_enabled)
       VALUES (?,1,?,?,?,?,?)`,
    );
    const trunk = db.prepare(
      `INSERT INTO trunks (owner_type,owner_id,name,provider,host,port,username,password,
                           transport,max_channels,registration,status)
       VALUES ('tenant',?,?,'telnyx','sip.telnyx.com',5060,'u','p','transport-udp',20,1,'registered')`,
    );
    tenant.run(1, 'Blocked', 'blocked', 'b.x', 0, 0);
    trunk.run(1, 'Blocked');
    tenant.run(2, 'Worldwide', 'worldwide', 'w.x', 1, 0);
    trunk.run(2, 'Worldwide');
    tenant.run(3, 'Everything', 'everything', 'e.x', 1, 1);
    trunk.run(3, 'Everything');
  });

  after(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  // ------------------------------------------------------------ the gates ---

  test('a blocked account has all three gates', () => {
    const c = contextFor(asterisk.renderOutbound(), 1);
    // Anything that is not +1: 011 dialling and +<country>.
    assert.match(c, /GotoIf\(\$\["\$\{DIALNUM:0:2\}" != "\+1"\]\?intl,1\)/);
    // +1 into a NANP country that is not on the allow-list.
    assert.match(c, /GotoIf\(\$\[!\$\{REGEX\("\^\\\+1\(201\|/);
    assert.match(c, /GotoIf\(\$\[\$\{REGEX\("\^\\\+1\(900\|976\)/);
    assert.match(c, /exten => intl,1/);
    assert.match(c, /exten => premium,1/);
  });

  test('enabling international removes that gate and leaves premium', () => {
    const c = contextFor(asterisk.renderOutbound(), 2);
    assert.ok(!/\?intl,1\)/.test(c), 'the international gate survived being enabled');
    assert.ok(!/exten => intl,1/.test(c));
    // The point of the separation: 1-900 is not international and must not
    // ride along with it.
    assert.match(c, /\?premium,1\)/);
    assert.match(c, /exten => premium,1/);
  });

  test('an account allowed everywhere carries no gate at all', () => {
    const c = contextFor(asterisk.renderOutbound(), 3);
    assert.ok(!/\?intl,1\)/.test(c));
    assert.ok(!/\?premium,1\)/.test(c));
  });

  // ------------------------------------------- what the rule actually is ---

  test('the NANP list is checked, not just the 011 prefix', async () => {
    const { nanpAllowedRegex } = await import('../src/lib/dial-permissions.js');
    const allowed = new RegExp(nanpAllowedRegex());

    // Domestic, and priced in the United States deck.
    for (const n of ['+12125550123', '+19075550123', '+18085550123', '+13405550123']) {
      assert.ok(allowed.test(n), `${n} should be domestic`);
    }
    // NANP, dialled with no 011, and not in that deck. Jamaica is the one
    // toll fraud reaches for; the rest cost the same kind of money.
    for (const n of ['+18765550123', '+18095550123', '+12425550123', '+18685550123']) {
      assert.ok(!allowed.test(n), `${n} should not be treated as domestic`);
    }
  });

  test('toll-free numbers are domestic, with international off as it is by default', async () => {
    // They were missing from the list, so every 800 and 888 number was
    // refused as international -- and some businesses can only be reached on
    // one. The codes reserved for toll-free but not yet opened stay out.
    const { nanpAllowedRegex } = await import('../src/lib/dial-permissions.js');
    const allowed = new RegExp(nanpAllowedRegex());
    for (const code of ['800', '833', '844', '855', '866', '877', '888']) {
      assert.ok(allowed.test(`+1${code}5550123`), `${code} should be dialable`);
    }
    assert.ok(!allowed.test('+18225550123'), '822 is reserved, not in service');
  });

  test('international toll-free stays off by default, like any international call', async () => {
    // Only North American toll-free, dialled as +1 8XX, is let through.
    // Another country's freephone, or the global +800 range, does not start
    // +1 and meets the international gate until international is switched on.
    const { nanpAllowedRegex } = await import('../src/lib/dial-permissions.js');
    const allowed = new RegExp(nanpAllowedRegex());
    for (const n of ['+448001234567', '+80012345678', '+61180012345', '+498001234567']) {
      assert.ok(!allowed.test(n), `${n} should not be allowed by default`);
    }
  });

  test('Canada and Puerto Rico are not domestic, because the deck does not price them', async () => {
    // The uncomfortable one, and the honest one. Both feel domestic to a US
    // business, and neither appears in the United States rate deck -- so
    // there is no priced rate, and selling unlimited calling to a destination
    // whose cost is unknown is the mistake the pricing model exists to avoid.
    const { nanpAllowedRegex } = await import('../src/lib/dial-permissions.js');
    const allowed = new RegExp(nanpAllowedRegex());
    assert.ok(!allowed.test('+14165550123'), 'Toronto');
    assert.ok(!allowed.test('+16045550123'), 'Vancouver');
    assert.ok(!allowed.test('+17875550123'), 'Puerto Rico');
    assert.ok(!allowed.test('+16715550123'), 'Guam');
  });

  test('the list is an allow-list, so an unknown area code is refused', async () => {
    const { nanpAllowedRegex } = await import('../src/lib/dial-permissions.js');
    // 999 is unassigned. A block-list would let it through as domestic the
    // day it came into service.
    assert.ok(!new RegExp(nanpAllowedRegex()).test('+19995550123'));
  });

  test('a refusal is rejection, not congestion', () => {
    const c = contextFor(asterisk.renderOutbound(), 1);
    const intl = c.slice(c.indexOf('exten => intl,1'));
    // 21 is "call rejected" -- a deliberate refusal by policy, which is what
    // this is. 34 (congestion) says try again later and invites a retry loop
    // against a number that will never be allowed.
    assert.match(intl, /Hangup\(21\)/);
    assert.ok(!/Hangup\(34\)/.test(intl.slice(0, intl.indexOf('Hangup(21)'))));
  });

  test('the refusal is logged with the number, so fraud is visible', () => {
    const c = contextFor(asterisk.renderOutbound(), 1);
    assert.match(c, /Verbose\(0,Skyway: tenant-1 \(Blocked\) tried \$\{DIALNUM\}/);
  });

  // --------------------------------------------------------- the raw case ---

  test('raw dial format says the gate is not enforced rather than pretending', async () => {
    // Without normalisation DIALNUM is whatever was keyed, so the checks would
    // be testing a format that is not guaranteed. Skipping them silently is
    // how a missing permission gate gets discovered from a bill.
    process.env.OUTBOUND_DIAL_FORMAT = 'raw';
    try {
      const c = contextFor(asterisk.renderOutbound(), 1);
      assert.match(c, /dial permissions are NOT enforced/);
      assert.ok(!/\?intl,1\)/.test(c));
    } finally {
      delete process.env.OUTBOUND_DIAL_FORMAT;
    }
  });
});
