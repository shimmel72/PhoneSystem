import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './helpers/server.js';
import { sameNumbers } from './helpers/same-numbers.js';
import { FIELDS } from '../src/services/cdr-backfill.js';

/**
 * Which number a call is priced by, and from when.
 *
 * The deck was asked for the digits as they were typed: 614 555 0123 in Ohio was
 * priced as Australia, 61, and a call dialled with 011 cost nothing. Accounts on
 * a plan that charges for calls are billed from those records, so the operator
 * had it corrected for new calls only. Two things are held here: a new call
 * costs what the number it rang costs, and nothing whatever moves the price of
 * an earlier one -- not its record arriving late, not the re-rate button.
 */

const SERVER = path.join(import.meta.dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-pricing-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'rec'), VOICEMAIL_DIR: path.join(dir, 'vm'), FAX_DIR: path.join(dir, 'fax'),
  CDR_BACKFILL_FILE: 'off', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'outbox'), AUTO_APPLY: 'off', AUDIT_LOG_FILE: 'off',
  // Five hours behind in December: a time compared as the switch wrote it would be on the wrong side.
  SWITCH_TIMEZONE: 'America/New_York',
});
for (const name of ['AMI_HOST', 'OUTBOUND_DIAL_FORMAT', 'BILLING_PRORATION', 'TAX_RATE']) delete process.env[name];

const { db, migrate, DB_PATH } = await import('../src/db/index.js');
const rating = await import('../src/services/rating.js');
const { AmiDriver, outboundTrunkFor } = await import('../src/services/asterisk.js');
const { AI_ENDPOINT } = await import('../src/services/ai-receptionist.js');
const billing = await import('../src/services/billing.js');
const { totalToday, startingFigure, forgetStartingFigure } = await import('../src/services/spend-guard.js');
const { usageToday } = await import('../src/services/toll-guard.js');

const KEY = 'calls_priced_as_rung_from';
const COPY = `${DB_PATH}.calls-priced-as-rung-from`;
/** The update: five in the morning in New York. */
const FROM = '2026-12-28 10:00:00';
const BEFORE = '2026-12-28 09:59:59';

migrate();
sameNumbers(db, { accounts: [1, 11] });
db.prepare('UPDATE tenants SET tax_pct = 10 WHERE id = 1').run();
db.prepare("INSERT INTO conference_rooms (tenant_id, name, number) VALUES (1, 'Long', '61455512')").run();
const deck = rating.wholesaleDeck().id;
const DECK = { 1: 1000, 1876: 30000, 1800: 0, 1900: 50000, 44: 5000, 55: 7000, 61: 9000, 7: 8000, 86: 6000, 91: 4000, 961: 45000, 98: 90000 };
for (const [prefix, price] of Object.entries(DECK)) db.prepare('INSERT INTO rates (deck_id, prefix, millicents_per_min, increment_sec) VALUES (?, ?, ?, 60)').run(deck, prefix, price);
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const undecide = () => {
  db.prepare('DELETE FROM platform_settings WHERE key = ?').run(KEY);
  fs.rmSync(COPY, { force: true });
};
const decide = (at = FROM) => rating.startPricingAsRung({ now: new Date(`${at.replace(' ', 'T')}Z`) });
beforeEach(() => {
  undecide();
  db.prepare('DELETE FROM cdrs').run();
});

const cost = (dialed, calldate, more = {}) => rating.rateCall({ deckId: deck, dialed, billsec: 60, calldate, ...more }).costCents;

describe('what a number costs', () => {
  // [as dialled, before the update, after it]
  const FORMS = {
    'Ohio, ten digits': ['6145550123', 9, 1],
    'New York, ten digits': ['2125550123', 0, 1],
    'ten digits written out': ['(614) 555-0123', 9, 1],
    'with the 1': ['16145550123', 1, 1],
    'with + and the 1': ['+16145550123', 1, 1],
    'Jamaica, ten digits': ['8765551212', 0, 30],
    'premium, ten digits': ['9005550123', 0, 50],
    'London with 011': ['011442071234567', 0, 5],
    'an area code in the US with 011': ['01116145550123', 0, 1],
    'London with +': ['+442071234567', 5, 5],
    'London with its country code and nothing in front': ['442071234567', 5, 5],
    'Australia itself, ten digits and a +': ['+6145550123', 9, 9],
    'with something after a semicolon': ['6145550123;ext=9', 9, 1],
    'seven digits, which say nothing about where': ['5551234', 7, 0],
    // The switch does not take the 9 off, so this is the number the carrier is given.
    'a 9 and ten digits': ['96145550123', 45, 45],
    'a 9, a 1 and ten digits': ['916145550123', 4, 4],
    'a star code in front': ['*676145550123', 0, 0],
    'a star code and another country’s digits': ['*8661455501', 6, 0],
    'toll-free, ten digits': ['8005550123', 0, 0],
    'toll-free, ten digits that begin like China': ['8665550123', 6, 0],
    'toll-free with the 1': ['18005550123', 0, 0],
    'toll-free with the 1, not in the deck by itself': ['+18665550123', 1, 1],
    '911': ['911', 0, 0], '933': ['933', 0, 0], '988': ['988', 0, 0], '711': ['711', 0, 0], '211': ['211', 0, 0], '9911': ['9911', 0, 0],
    '988 with a +': ['+988', 90, 0],
    '911 with a +1': ['+1911', 1, 0],
    'nothing': ['', 0, 0],
    's': ['s', 0, 0],
  };
  for (const [what, [dialled, was, is]] of Object.entries(FORMS)) {
    test(`${what}: ${dialled}`, () => {
      decide();
      assert.equal(cost(dialled, BEFORE), was, 'an earlier call changed');
      assert.equal(cost(dialled, FROM), is, 'a new call');
    });
  }

  test('the tax and the rate go with it, and calls inside or coming in cost nothing however long the number', () => {
    decide();
    const call = rating.rateCall({ deckId: deck, dialed: '6145550123', billsec: 61, taxPct: 10, calldate: FROM });
    assert.deepEqual([call.millicentsPerMin, call.costCents, call.taxCents], [1000, 2, 0.2]);
    for (const direction of ['internal', 'inbound']) assert.equal(cost('6145550123', FROM, { direction }), 0);
    assert.equal(cost('6145550123', FROM, { billsec: 0 }), 0);
  });

  test('until the moment is decided every call is priced as it was; one with no time given is a call now', () => {
    assert.equal(cost('6145550123', '2099-01-01 00:00:00'), 9);
    assert.equal(rating.rateCall({ deckId: deck, dialed: '6145550123', billsec: 60 }).costCents, 9);
    rating.startPricingAsRung({ now: new Date(Date.now() - 1000) });
    assert.equal(rating.rateCall({ deckId: deck, dialed: '6145550123', billsec: 60 }).costCents, 1);
  });
});

describe('the moment it counts from', () => {
  const held = () => db.prepare('SELECT value FROM platform_settings WHERE key = ?').get(KEY)?.value;

  test('is the first start, and no later start moves it', () => {
    assert.equal(decide(), FROM);
    assert.equal(decide('2027-03-01 00:00:00'), FROM);
    assert.equal(decide('2026-01-01 00:00:00'), FROM);
    assert.equal(held(), FROM);
  });

  test('comes back with a database from before the update, and with a copy that was lost', () => {
    decide();
    db.prepare('DELETE FROM platform_settings WHERE key = ?').run(KEY);
    assert.equal(decide('2027-03-01 00:00:00'), FROM, 'the database was put back, and the moment moved');
    fs.rmSync(COPY);
    assert.equal(decide('2027-03-02 00:00:00'), FROM);
    assert.equal(fs.readFileSync(COPY, 'utf8').trim(), FROM);
    // On another server, whose copy says otherwise: the database's is the one.
    fs.writeFileSync(COPY, '2020-01-01 00:00:00\n');
    assert.equal(decide('2027-03-02 00:00:00'), FROM);
    assert.equal(fs.readFileSync(COPY, 'utf8').trim(), FROM);
  });

  test('a copy or a setting that is not a time is not believed, and one that cannot be written stops nothing', () => {
    fs.writeFileSync(COPY, 'soon');
    db.prepare("INSERT INTO platform_settings (key, value) VALUES (?, 'later')").run(KEY);
    assert.equal(cost('6145550123', '2099-01-01 00:00:00'), 9);
    assert.equal(decide(), FROM);
    undecide();
    assert.equal(rating.startPricingAsRung({ now: new Date(`${FROM.replace(' ', 'T')}Z`), file: path.join(dir, 'not', 'there') }), FROM);
  });

  test('is after every call already filed, on a switch whose clock is ahead', () => {
    const put = db.prepare("INSERT INTO cdrs (tenant_id, uniqueid, calldate, src, dst, billsec, cost_cents) VALUES (1, ?, ?, '1001', '6145550123', 60, 9)");
    put.run('ahead', '2026-12-28 15:00:00');
    put.run('nonsense', '2099-01-01 00:00:00');
    assert.equal(decide(), '2026-12-28 15:00:01');
    db.prepare("DELETE FROM cdrs WHERE uniqueid = 'nonsense'").run();
    rating.rerateTenant(1);
    assert.equal(db.prepare('SELECT cost_cents FROM cdrs').get().cost_cents, 9);
  });
});

describe('the record of a call', () => {
  const driver = new AmiDriver({ host: '127.0.0.1', port: 9, username: 'u', password: 'p', reconnect: false });
  let n = 0;
  /** A record as the switch sends it, its times on the switch's own clock. */
  const file = (more) => {
    const id = `made-up-${n++}`;
    driver.client.emit('event', {
      Event: 'Cdr', AccountCode: 'tenant-1', UniqueID: id, StartTime: '2026-12-28 05:00:00', EndTime: '2026-12-28 05:01:00', Source: '1001',
      Channel: 'PJSIP/same-1-p1001-00000001', DestinationChannel: '', Disposition: 'ANSWERED', Duration: '60', BillableSeconds: '60', CallDirection: 'outbound', ...more,
    });
    return { ...db.prepare('SELECT * FROM cdrs WHERE uniqueid = ?').get(id) };
  };
  const price = (r) => [r.calldate, r.rate_millicents, r.cost_cents, r.tax_cents];

  test('is priced by when the call started, in the time the record is kept in', () => {
    decide();
    assert.deepEqual(price(file({ Destination: '6145550123' })), [FROM, 1000, 1, 0.1]);
    assert.deepEqual(price(file({ Destination: '011442071234567' })), [FROM, 5000, 5, 0.5]);
    // In progress during the update: it began before, and ended an hour after.
    const across = file({ Destination: '6145550123', StartTime: '2026-12-28 04:59:59', EndTime: '2026-12-28 06:00:00' });
    assert.deepEqual(price(across), [BEFORE, 9000, 9, 0.9]);
  });

  test('re-rating gives back what was there on both sides, and a new rate reaches each by its own rule', () => {
    decide();
    const both = () => [{ StartTime: '2026-12-28 04:59:59' }, {}].flatMap((when) => ['6145550123', '2125550123', '011442071234567', '+16145550123'].map((Destination) => file({ Destination, ...when })));
    const filed = both();
    assert.deepEqual(filed.map((r) => r.cost_cents), [9, 0, 0, 1, 1, 1, 5, 1]);
    rating.rerateTenant(1);
    assert.deepEqual(db.prepare('SELECT * FROM cdrs ORDER BY id').all().map((r) => ({ ...r })), filed);
    db.prepare("UPDATE rates SET millicents_per_min = millicents_per_min * 2 WHERE prefix IN ('1', '61')").run();
    rating.rerateTenant(1);
    db.prepare("UPDATE rates SET millicents_per_min = millicents_per_min / 2 WHERE prefix IN ('1', '61')").run();
    assert.deepEqual(db.prepare('SELECT cost_cents AS c FROM cdrs ORDER BY id').all().map((r) => r.c), [18, 0, 0, 2, 2, 2, 5, 2]);
  });

  test('a caller sent on outside by a menu costs what the number they were sent to costs', () => {
    decide();
    const sent = (Destination, more) => {
      const r = file({ Destination, CallDirection: 'inbound', DialedNumber: '+12125561001', Source: '+13035550100', Channel: `PJSIP/trunk-${outboundTrunkFor(1).id}-00000001`, DestinationChannel: `PJSIP/trunk-${outboundTrunkFor(1).id}-00000002`, ...more });
      return [r.sent_out, r.cost_cents, r.sent_out_cents];
    };
    assert.deepEqual(sent('6145550123'), ['+16145550123', 0, 1]);
    assert.deepEqual(sent('011442071234567'), ['+442071234567', 0, 5]);
    assert.deepEqual(sent('5551234'), ['5551234', 0, 0]);
    assert.deepEqual(sent('6145550123', { StartTime: '2026-12-28 04:00:00' }), ['+16145550123', 0, 1]);
    assert.deepEqual(sent('5551234', { StartTime: '2026-12-28 04:00:00' }), ['5551234', 0, 7]);
    const was = db.prepare('SELECT sent_out_cents AS c FROM cdrs ORDER BY id').all();
    rating.rerateTenant(1);
    assert.deepEqual(db.prepare('SELECT sent_out_cents AS c FROM cdrs ORDER BY id').all(), was);
  });

  test('of a call to a receptionist still charges its minutes, at the time on the record, and not for one it never answered', () => {
    decide();
    const was = db.prepare('SELECT plan_id FROM tenants WHERE id = 1').get().plan_id;
    db.prepare("INSERT INTO plans (id, name, monthly_price_cents, max_extensions, status, usage_billed, ai_minute_cents) VALUES (803, 'Robot', 0, 3, 'active', 1, 10)").run();
    db.prepare('UPDATE tenants SET plan_id = 803 WHERE id = 1').run();
    try {
      const toRobot = { Destination: '740', CallDirection: 'inbound', DestinationChannel: `PJSIP/${AI_ENDPOINT}-00000001` };
      const before = file({ ...toRobot, StartTime: '2026-12-28 04:59:59' });
      const since = file(toRobot);
      file({ ...toRobot, Disposition: 'BUSY' });
      const charged = db.prepare("SELECT ref, call_id, seconds, occurred_at FROM usage_events WHERE tenant_id = 1 AND kind = 'ai_receptionist' ORDER BY id").all();
      assert.deepEqual(charged.map((u) => ({ ...u })), [before, since].map((r) => ({ ref: `cdr:${r.id}`, call_id: r.uniqueid, seconds: 60, occurred_at: r.calldate })));
      assert.deepEqual([before.calldate, since.calldate], [BEFORE, FROM]);
    } finally {
      db.prepare('DELETE FROM usage_events').run();
      db.prepare('UPDATE tenants SET plan_id = ? WHERE id = 1').run(was);
    }
  });

  test('a room or an extension with a long number is not taken for an outside number', () => {
    decide();
    db.prepare("INSERT INTO extensions (tenant_id, number, display_name) VALUES (1, '6145550199', 'Ten digits')").run();
    for (const Destination of ['61455512', '6145550199']) {
      const now = file({ Destination, CallDirection: '' });
      assert.deepEqual([now.direction, now.cost_cents], ['internal', 0], Destination);
      const then = file({ Destination, CallDirection: '', StartTime: '2026-12-28 04:00:00' });
      assert.deepEqual([then.direction, then.cost_cents], ['outbound', 9], Destination);
    }
    // A number that is nobody's here is still guessed to be outside, and the
    // number of an account's own extension when the switch says it went out.
    assert.deepEqual([file({ Destination: '6145550123', CallDirection: '' }).cost_cents, file({ Destination: '6145550199' }).cost_cents], [1, 1]);
  });
});

describe('the daily limits', () => {
  const put = (dst, cents, more = {}) => {
    const row = { tenant_id: 1, uniqueid: `d-${dst}-${Math.random()}`, calldate: FROM, src: '1001', dst, direction: 'outbound', billsec: 60, cost_cents: cents, ...more };
    db.prepare(`INSERT INTO cdrs (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
  };
  const tenant = { id: 1, timezone: 'UTC' };
  const at = new Date('2026-12-28T20:00:00Z');

  test('take the record’s word for a new call, and work out an earlier one as before', () => {
    decide();
    // 77 is in no deck: a price worked out a second time would not say it.
    put('6145550123', 77);
    put('011442071234567', 77);
    assert.equal(totalToday(tenant, at).cost_cents, 154);
    assert.equal(usageToday(tenant, at).cost_cents, 77);
    db.prepare('UPDATE cdrs SET calldate = ?').run(BEFORE);
    assert.equal(totalToday(tenant, at).cost_cents, 1 + 5);
    assert.equal(usageToday(tenant, at).cost_cents, 5);
  });

  test('and so does the figure they start from', () => {
    decide();
    put('6145550123', 7700);
    const busiest = () => {
      forgetStartingFigure();
      return startingFigure(new Date('2026-12-30T12:00:00Z')).busiest.cost.cost_cents;
    };
    assert.equal(busiest(), 7700);
    db.prepare('UPDATE cdrs SET calldate = ?').run(BEFORE);
    assert.equal(busiest(), 1);
  });
});

describe('the bill', () => {
  const lines = (id) => db.prepare('SELECT kind, description, amount_cents FROM invoice_items WHERE invoice_id = ? ORDER BY id').all(id);
  const call = (tenantId, calldate, dialled) => {
    const r = rating.rateCall({ deckId: deck, dialed: dialled, billsec: 6000, calldate });
    db.prepare("INSERT INTO cdrs (tenant_id, uniqueid, calldate, src, dst, direction, billsec, rate_millicents, cost_cents) VALUES (?, ?, ?, '1001', ?, 'outbound', 6000, ?, ?)")
      .run(tenantId, `b-${Math.random()}`, calldate, dialled, r.millicentsPerMin, r.costCents);
  };

  test('of a month with the update in it charges each call by its own rule; a plan that does not charge sees none of it', () => {
    decide();
    db.prepare("INSERT INTO plans (id, name, monthly_price_cents, max_extensions, status, usage_billed) VALUES (801, 'Metered', 3000, 3, 'active', 1), (802, 'All in', 3000, 3, 'active', 0)").run();
    db.prepare("UPDATE tenants SET plan_id = 801, timezone = 'UTC' WHERE id = 1").run();
    db.prepare("UPDATE tenants SET plan_id = 802, timezone = 'UTC' WHERE id = 11").run();
    const bill = (t) => billing.generateInvoice(t, '2027-01-15', { periodEnd: '2027-02-15' });
    // The plan that does not charge, billed before any call and again with them.
    const quiet = bill(11);
    const without = lines(quiet.id);
    billing.deleteInvoice(quiet.id);
    for (const t of [1, 11]) {
      call(t, BEFORE, '6145550123'); // 100 minutes at Australia's 9 cents
      call(t, BEFORE, '011442071234567'); // nothing
      call(t, FROM, '6145550123'); // 100 minutes at 1 cent
      call(t, FROM, '011442071234567'); // 100 at 5
    }
    assert.deepEqual(lines(bill(11).id), without);
    const mine = bill(1);
    assert.equal(lines(mine.id).find((l) => l.kind === 'usage').amount_cents, 900 + 100 + 500);
    // A bill that has been made is not worked out again.
    const made = JSON.stringify([db.prepare('SELECT * FROM invoices WHERE id = ?').get(mine.id), lines(mine.id)]);
    rating.rerateTenant(1);
    decide('2027-06-01 00:00:00');
    assert.equal(JSON.stringify([db.prepare('SELECT * FROM invoices WHERE id = ?').get(mine.id), lines(mine.id)]), made);
  });
});

describe('a server, from its first start', () => {
  const now = (minutes = 0) => new Date(Date.now() + minutes * 60_000).toISOString().replace('T', ' ').slice(0, 19);
  const home = path.join(dir, 'served');
  const dbPath = path.join(home, 'test.db');
  const csv = path.join(home, 'phonesystem.csv');
  const sockets = new Set();
  let live = '';
  let ami;
  let proc;

  const record = (more) => ({
    AccountCode: 'tenant-1', Source: '1001', Destination: '6145550123', DestinationContext: 'outbound-tenant-1', CallerID: '', Channel: 'PJSIP/acme-1001-1', DestinationChannel: 'PJSIP/trunk-1-2',
    LastApplication: 'Dial', AnswerTime: '', Duration: '60', BillableSeconds: '60', Disposition: 'ANSWERED', UserField: '', CallDirection: 'outbound', DialedNumber: '', EndTime: more.StartTime, ...more,
  });
  const line = (r) => `"ps1",${FIELDS.map((f) => `"${r[f] ?? ''}"`).join(',')}\n`;
  const event = (r) => `Event: Cdr\r\n${FIELDS.map((f) => `${f}: ${r[f] ?? ''}`).join('\r\n')}\r\n\r\n`;
  const inDb = (source) => {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', `const { db, migrate } = await import('./src/db/index.js'); const say = (v) => process.stdout.write('@@' + JSON.stringify(v ?? null)); ${source}`], {
      cwd: SERVER, env: { ...process.env, DB_PATH: dbPath }, encoding: 'utf8', stdio: 'pipe',
    });
    return out.includes('@@') ? JSON.parse(out.slice(out.indexOf('@@') + 2)) : null;
  };
  const prices = () => Object.fromEntries(inDb("say(db.prepare('SELECT uniqueid, cost_cents FROM cdrs').all())").map((r) => [r.uniqueid, r.cost_cents]));
  const filed = async (...ids) => {
    for (const until = Date.now() + 15_000; ; await new Promise((r) => setTimeout(r, 200))) {
      const got = prices();
      if (ids.every((id) => id in got) || Date.now() > until) return got;
    }
  };
  const start = async () => {
    proc = await startServer({
      cwd: SERVER,
      env: {
        ...process.env, DB_PATH: dbPath, JWT_SECRET: 'p'.repeat(48), DEMO_MODE: '', SKIP_WEB_BUILD: '1', MFA_REQUIRED: 'false', ASTERISK_DRIVER: 'ami', AMI_HOST: '127.0.0.1',
        AMI_PORT: String(ami.address().port), SWITCH_TIMEZONE: 'UTC', CDR_BACKFILL_FILE: csv,
      },
    });
  };
  const stop = async () => {
    const gone = new Promise((r) => proc.proc.once('exit', r));
    proc.stop();
    await gone;
    proc = null;
  };
  const asked = async () => {
    const post = await fetch(`${proc.base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'super@x.com', password: 'test-password-1234' }) });
    const { token } = await post.json();
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    return { headers, decks: await (await fetch(`${proc.base}/platform/rate-decks`, { headers })).json() };
  };

  before(async () => {
    fs.mkdirSync(home);
    inDb(`
      migrate();
      const bcrypt = (await import('bcryptjs')).default;
      db.prepare("INSERT INTO users (email,name,password_hash,role) VALUES ('super@x.com','S',?,'super_admin')").run(bcrypt.hashSync('test-password-1234', 4));
      db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
      db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','acme.example')").run();
      const deck = db.prepare("INSERT INTO rate_decks (owner_type,name,active) VALUES ('platform','W',1)").run().lastInsertRowid;
      const rate = db.prepare('INSERT INTO rates (deck_id,prefix,millicents_per_min,increment_sec) VALUES (?,?,?,60)');
      rate.run(deck, '1', 1000); rate.run(deck, '61', 9000);
      db.prepare("INSERT INTO cdrs (tenant_id,uniqueid,calldate,src,dst,direction,billsec,cost_cents) VALUES (1,'filed','${now(-60)}','1001','6145550123','outbound',60,9)").run();`);
    ami = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      socket.write('Asterisk Call Manager/9.0.0\r\n');
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += String(chunk);
        for (let end; (end = buffer.indexOf('\r\n\r\n')) !== -1; buffer = buffer.slice(end + 4)) {
          const said = buffer.slice(0, end);
          socket.write(`Response: Success\r\nActionID: ${/ActionID:\s*(\S+)/i.exec(said)?.[1] ?? ''}\r\nMessage: ok\r\n\r\n`);
          if (/Action:\s*Login/i.test(said) && live) setTimeout(() => socket.write(live), 50);
        }
      });
    });
    await new Promise((r) => ami.listen(0, '127.0.0.1', r));
  });
  after(() => {
    proc?.stop();
    for (const s of sockets) s.destroy();
    ami?.close();
  });

  test('a tool that opens the database does not decide the moment; the server does, once, and every record follows it', async () => {
    assert.equal(inDb(`migrate(); say(db.prepare("SELECT value FROM platform_settings WHERE key = '${KEY}'").get());`), null);
    // Ended while the portal was being updated, and read back from the file.
    fs.writeFileSync(csv, line(record({ UniqueID: 'late', StartTime: now(-10) })));
    await start();
    assert.equal((await filed('late')).late, 9);
    const from = (await asked()).decks.priced_as_rung_from;
    assert.ok(from > now(-2) && from <= now(), from);

    // A new call, live and in the file as well, and one from before that comes with it.
    const fresh = record({ UniqueID: 'fresh', StartTime: now() });
    live = event(fresh);
    fs.appendFileSync(csv, line(fresh) + line(record({ UniqueID: 'later still', StartTime: now(-5) })) + line(record({ UniqueID: 'read back', StartTime: now() })));
    for (const s of sockets) s.destroy();
    const expected = { filed: 9, late: 9, fresh: 1, 'later still': 9, 'read back': 1 };
    assert.deepEqual(await filed('fresh', 'later still', 'read back'), expected);

    await stop();
    await start();
    const { headers, decks } = await asked();
    assert.equal(decks.priced_as_rung_from, from);
    const res = await fetch(`${proc.base}/platform/rate-decks/${decks.data.id}/rerate`, { method: 'POST', headers, body: '{}' });
    assert.equal((await res.json()).data.rerated_calls, 5);
    assert.deepEqual(prices(), expected);
  });
});
