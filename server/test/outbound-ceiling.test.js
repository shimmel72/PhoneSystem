import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The ceiling on simultaneous outbound calls per account.
 *
 * Two failure modes, pulling in opposite directions, and the tests are
 * lopsided on purpose because the two are not equally bad.
 *
 * A ceiling set too *high* costs money in the tail: a compromised extension
 * dialling premium numbers gets further before it stops. Bounded, survivable,
 * and visible in a bill.
 *
 * A ceiling set too *low* is a busy signal at a paying customer's busiest
 * hour, with a database column nobody remembers setting as the cause. That is
 * the failure this system exists to prevent, so most of what is checked here
 * is that the ceiling can never land below what an account actually needs --
 * including for an account whose `max_channels` column says otherwise, which
 * is the specific trap, because that column defaults to 20 for every account
 * ever created here and a hundred-seat account needs about 21.
 *
 * Before any of this there was no ceiling at all. `max_channels` sat in the
 * table and the generated pjsip config announced that the dialplan enforced
 * it, while nothing counted anything.
 */

let db;
let asterisk;
let dir;

/** Seats, in bulk, so the derived ceiling has something to derive from. */
const seat = (tenantId, n, status = 'active', from = 0) => {
  const ins = db.prepare(
    `INSERT INTO extensions (tenant_id,number,display_name,status) VALUES (?,?,?,?)`,
  );
  for (let i = from; i < from + n; i++) {
    ins.run(tenantId, `${tenantId}${String(1000 + i)}`, `E${i}`, status);
  }
};

/** The ceiling the generated dialplan actually enforces for one account. */
function ceilingInDialplan(conf, tenantId) {
  const m = conf.match(new RegExp(`GROUP_COUNT\\(tenant-${tenantId}@outbound\\)\\} > (\\d+)\\]`));
  return m ? Number(m[1]) : null;
}

describe('the outbound fraud ceiling', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outbound-ceiling-'));
    process.env.DB_PATH = path.join(dir, 'c.db');
    delete process.env.OUTBOUND_CEILING_FLOOR;
    delete process.env.OUTBOUND_CEILING_MULTIPLE;
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    asterisk = await import('../src/services/asterisk.js');

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    const tenant = db.prepare(
      `INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,max_channels) VALUES (?,1,?,?,?,?)`,
    );
    const trunk = db.prepare(
      `INSERT INTO trunks (id,owner_type,owner_id,name,provider,host,port,username,password,
                           transport,max_channels,registration,status)
       VALUES (?,'tenant',?,?,'telnyx','sip.telnyx.com',5060,'u','p','transport-udp',20,1,'registered')`,
    );

    // Two seats: below the floor however the arithmetic goes.
    tenant.run(1, 'Tiny', 'tiny', 't.x', 20);
    seat(1, 2);
    trunk.run(71, 1, 'Tiny');

    // Ten seats, the size being planned for.
    tenant.run(2, 'Small', 'small', 's.x', 20);
    seat(2, 10);
    trunk.run(72, 2, 'Small');

    // A hundred seats with the default max_channels of 20 still on the row.
    // Honouring that column literally caps this account below what it needs.
    tenant.run(3, 'Grown', 'grown', 'g.x', 20);
    seat(3, 100);
    trunk.run(73, 3, 'Grown');

    // Somebody deliberately raised it well above the derived figure.
    tenant.run(4, 'Raised', 'raised', 'r.x', 400);
    seat(4, 10);
    trunk.run(74, 4, 'Raised');

    // Two seats and a deliberately tiny max_channels, so nothing but the
    // floor can be holding the ceiling up. Tenant 1 could not test the floor:
    // its max_channels of 20 was rescuing the answer, so removing the floor
    // entirely left every assertion passing.
    tenant.run(5, 'Bare', 'bare', 'bare.x', 1);
    seat(5, 2);
    trunk.run(75, 5, 'Bare');
  });

  after(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('every account gets a counted ceiling in its outbound context', async () => {
    const conf = asterisk.renderOutbound();
    for (const id of [1, 2, 3, 4]) {
      assert.ok(conf.includes(`Set(GROUP(outbound)=tenant-${id})`), `tenant ${id} is not counted`);
      assert.ok(ceilingInDialplan(conf, id), `tenant ${id} has no ceiling`);
    }
  });

  test('the group is set before the count is read', async () => {
    // The other order lets two calls arriving together both see the figure
    // from before either of them joined, so a ceiling of N admits N+1 under
    // exactly the burst it exists to catch.
    const conf = asterisk.renderOutbound();
    const set = conf.indexOf('Set(GROUP(outbound)=tenant-2)');
    const read = conf.indexOf('GROUP_COUNT(tenant-2@outbound)');
    assert.ok(set > 0 && read > set, 'the count is read before the channel joins the group');
  });

  // ------------------------------------------ never below what is needed ---

  test('a hundred-seat account is not capped at the 20 its column says', async () => {
    // The trap. max_channels defaults to 20 on every account this portal
    // creates, and a hundred seats need about 21 simultaneous calls at peak.
    // Reading that column literally would produce busy signals at the busiest
    // hour of the account paying the most.
    const { outboundCeiling } = await import('../src/lib/outbound-ceiling.js');
    const grown = db.prepare('SELECT * FROM tenants WHERE id = 3').get();
    const cap = outboundCeiling(grown);

    assert.equal(cap.configured, 20);
    assert.ok(cap.ceiling > cap.need, `${cap.ceiling} is not above the ${cap.need} needed`);
    assert.ok(cap.ceiling >= 60, `${cap.ceiling} is not generous for 100 seats`);
    assert.equal(ceilingInDialplan(asterisk.renderOutbound(), 3), cap.ceiling);
  });

  test('the ceiling is above peak need for every size', async () => {
    const { outboundCeiling } = await import('../src/lib/outbound-ceiling.js');
    for (const t of db.prepare('SELECT * FROM tenants').all()) {
      const cap = outboundCeiling(t);
      assert.ok(
        cap.ceiling > cap.need,
        `${t.name}: ceiling ${cap.ceiling} is not above the ${cap.need} it needs`,
      );
    }
  });

  test('a tiny account is floored rather than given the arithmetic', async () => {
    const { outboundCeiling } = await import('../src/lib/outbound-ceiling.js');
    // max_channels of 1 on this one, so only the floor can be holding it up.
    const tiny = outboundCeiling(db.prepare('SELECT * FROM tenants WHERE id = 5').get());
    // Two seats work out at about 4 calls; a ceiling of 4 would refuse an
    // owner who conferences while the fax dials.
    assert.ok(tiny.ceiling >= 10, `${tiny.ceiling} is too tight for a two-seat office`);
    // And a configured value below the derived one must not win. That is the
    // whole safety property: this control can raise a ceiling, never lower it
    // into the range where normal use produces busy signals.
    assert.equal(tiny.configured, 1);
  });

  test('max_channels can raise the ceiling', async () => {
    const { outboundCeiling } = await import('../src/lib/outbound-ceiling.js');
    const raised = outboundCeiling(db.prepare('SELECT * FROM tenants WHERE id = 4').get());
    assert.equal(raised.ceiling, 400);
    assert.match(raised.reason, /configured/);
  });

  test('a raised ceiling reaches the dialplan, not just the function', async () => {
    // This test exists because its absence hid a real bug. The one above
    // passes a whole tenant row to outboundCeiling by hand; the generator was
    // selecting `id, name` only, so max_channels arrived undefined and the
    // configured 400 was silently ignored in the file Asterisk actually
    // loads. Checking the function and never the output is how a projection
    // narrower than its readers goes unnoticed.
    assert.equal(ceilingInDialplan(asterisk.renderOutbound(), 4), 400);
  });

  test('disabled seats do not inflate the ceiling', async () => {
    const { outboundCeiling } = await import('../src/lib/outbound-ceiling.js');
    const before = outboundCeiling(db.prepare('SELECT * FROM tenants WHERE id = 2').get());
    seat(2, 40, 'disabled', 500);
    const after = outboundCeiling(db.prepare('SELECT * FROM tenants WHERE id = 2').get());
    assert.equal(after.ceiling, before.ceiling, 'switched-off lines counted toward the ceiling');
  });

  // ------------------------------------------------- what a refusal does ---

  test('a refused call gets congestion, not a hangup that reads as a bad number', async () => {
    const conf = asterisk.renderOutbound();
    const block = conf.slice(conf.indexOf('[outbound-tenant-2]'), conf.indexOf('[outbound-tenant-3]'));
    assert.match(block, /exten => ceiling,1/);
    // 34 is "no circuit available". The caller hears fast busy -- what running
    // out of lines has always sounded like -- and anything retrying upstream
    // treats it as temporary rather than as a number not worth dialling again.
    assert.match(block, /Congestion\(5\)/);
    assert.match(block, /Hangup\(34\)/);
  });

  test('hitting the ceiling is logged loudly, with the reason', async () => {
    const conf = asterisk.renderOutbound();
    const block = conf.slice(conf.indexOf('[outbound-tenant-2]'), conf.indexOf('[outbound-tenant-3]'));
    // Verbose level 0 so it appears without anybody having raised logging
    // first. A refusal that only surfaces as a customer complaint is how the
    // whole control gets switched off instead of corrected.
    assert.match(block, /Verbose\(0,Skyway: tenant-2 .*outbound ceiling/);
    assert.match(block, /seat\(s\) need at peak|configured on the account/);
  });

  test('the pjsip comment no longer claims an enforcement that is not there', async () => {
    const conf = asterisk.renderTrunks();
    assert.ok(
      !conf.includes('is enforced by the dialplan, not PJSIP'),
      'the comment asserting an enforcement that never existed is still there',
    );
  });
});
