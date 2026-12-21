import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { demoPortal, SUPER, ADMIN } from './helpers/demo.js';

const OTHER_ADMIN = 'admin@sunrise.demo.com';

/**
 * Traceback, the do-not-originate list and know-your-customer records.
 *
 * What matters: only platform staff can search every account's calls or
 * change the list; a search finds the call and the phone that placed it and
 * is recorded in the audit log; a listed number stops calls presenting it,
 * in the generated dialplan, while an empty list leaves the dialplan exactly
 * as it was; a reseller sees and edits only its own customers' records and
 * cannot mark one verified; the tax id never comes back; and the
 * international hold catches new accounts only.
 */

const RESELLER = 'admin@northwind.demo.com'; // reseller 1: Acme (tenant 1) is theirs
const OTHER_RESELLER = 'admin@beacon.demo.com'; // reseller 2: not Acme's

let portal;
before(async () => {
  portal = await demoPortal({ prefix: 'trust-' });
  // The demo accounts have no carrier trunk, and an account without one has
  // no outbound dialplan to check: give three of them one.
  portal.inDb(`for (const id of [1, 2, 3]) db.prepare("INSERT INTO trunks (owner_type, owner_id, name, host) VALUES ('tenant', ?, ?, 'sip.example.com')").run(id, 'trunk-' + id); return 1`);
});
after(() => portal?.stop());

const as = async (email, path, opts = {}) => portal.call(path, { ...opts, token: await portal.login(email) });

describe('who may use it', () => {
  test('traceback, the list and the settings are the platform operator\'s alone', async () => {
    const q = '/trust/traceback?number=2125550100&from=2026-01-01T00:00&to=2026-12-31T23:59';
    for (const who of [ADMIN, OTHER_ADMIN, RESELLER]) {
      assert.equal((await as(who, q)).status, 403, who);
      assert.equal((await as(who, '/trust/dno')).status, 403, who);
      assert.equal((await as(who, '/trust/dno', { method: 'POST', body: { number: '2125550100' } })).status, 403, who);
      assert.equal((await as(who, '/trust/settings', { method: 'PUT', body: { kyc_hold_international: true } })).status, 403, who);
    }
    assert.equal((await portal.call(q)).status, 401);
  });

  test('a customer cannot read or write a know-your-customer record, even their own', async () => {
    assert.equal((await as(ADMIN, '/trust/kyc/1')).status, 403);
    assert.equal((await as(ADMIN, '/trust/kyc/1', { method: 'PUT', body: { business_name: 'x' } })).status, 403);
  });

  test("a reseller reaches its own customers' records and nobody else's, and cannot verify", async () => {
    assert.equal((await as(RESELLER, '/trust/kyc/1')).status, 200);
    assert.equal((await as(OTHER_RESELLER, '/trust/kyc/1')).status, 404);
    assert.equal((await as(OTHER_RESELLER, '/trust/kyc/1', { method: 'PUT', body: { business_name: 'x' } })).status, 404);
    assert.equal((await as(RESELLER, '/trust/kyc/1/verify', { method: 'POST', body: { verified: true } })).status, 403);
  });
});

describe('know your customer', () => {
  test('the identifier is stored encrypted and only its last four come back', async () => {
    const put = await as(RESELLER, '/trust/kyc/1', {
      method: 'PUT',
      body: {
        business_name: 'Acme Manufacturing LLC',
        id_type: 'ein',
        id_value: '12-3456789',
        contact_name: 'Talia Moreau',
        contact_email: 'talia@acme.example',
        contact_phone: '+12165550100',
        notes: 'Checked against the IRS letter.\nSecond line.',
      },
    });
    assert.equal(put.status, 200, put.text);
    assert.equal(put.body.data.id_last4, '6789');
    assert.equal(put.body.data.has_id, true);
    assert.ok(!put.text.includes('3456789'), 'the identifier came back');
    const stored = portal.inDb(`return db.prepare('SELECT id_value FROM tenant_kyc WHERE tenant_id = 1').get().id_value`);
    assert.match(stored, /^enc:v1:/);
    const log = portal.inDb(`return db.prepare("SELECT detail FROM audit_log WHERE action = 'kyc.updated'").all().map(r => r.detail).join('\\n')`);
    assert.ok(!log.includes('3456789'), 'the identifier reached the audit log');
  });

  test('a bad email is refused by name', async () => {
    const res = await as(RESELLER, '/trust/kyc/1', { method: 'PUT', body: { contact_email: 'not-an-email' } });
    assert.equal(res.status, 422);
    assert.ok(res.body.details.contact_email);
  });

  test('platform staff verify it, and changing who the business is takes the verification away', async () => {
    const ok = await as(SUPER, '/trust/kyc/1/verify', { method: 'POST', body: { verified: true } });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.body.data.verified, true);
    assert.equal(ok.body.data.verified_by, SUPER);

    // Saving without retyping the identifier keeps both it and the verification.
    const same = await as(RESELLER, '/trust/kyc/1', { method: 'PUT', body: { contact_phone: '+12165550101' } });
    assert.equal(same.body.data.verified, true);
    assert.equal(same.body.data.id_last4, '6789');

    const changed = await as(RESELLER, '/trust/kyc/1', { method: 'PUT', body: { id_value: '98-7654321' } });
    assert.equal(changed.body.unverified, true);
    assert.equal(changed.body.data.verified, false);
  });

  test('an empty record cannot be verified', async () => {
    const res = await as(SUPER, '/trust/kyc/2/verify', { method: 'POST', body: { verified: true } });
    assert.equal(res.status, 422);
  });
});

describe('the international hold', () => {
  test('is off by default and catches only accounts created after it was turned on', async () => {
    const outbound = async () => (await as(SUPER, '/system/config/outbound')).text;
    // The tenant's own outbound context, up to the next context header.
    const context = (text, id) =>
      text.split(/\n(?=\[)/).find((part) => part.startsWith(`[outbound-tenant-${id}]`)) ?? '';
    const heldIn = (text, id) => context(text, id).includes('exten => intl,');
    portal.inDb(`db.prepare('UPDATE tenants SET international_enabled = 1 WHERE id IN (2, 3)').run(); return 1`);
    const before = await outbound();
    assert.ok(!heldIn(before, 2), 'tenant 2 is held with the hold off');

    const on = await as(SUPER, '/trust/settings', { method: 'PUT', body: { kyc_hold_international: true } });
    assert.equal(on.body.data.kyc_hold_international, true);
    const since = on.body.data.kyc_hold_international_since;

    // Tenant 2 existed before; tenant 3 is made to look new.
    portal.inDb(`db.prepare("UPDATE tenants SET created_at = datetime('now', '+1 minute') WHERE id = 3").run(); return 1`);
    const held = await outbound();
    assert.ok(!heldIn(held, 2), 'an existing account was held');
    assert.ok(heldIn(held, 3), 'a new unverified account was not held');
    assert.equal((await as(SUPER, '/trust/kyc/3')).body.data.international_held, true);

    // Saving "on" again keeps the original time.
    const again = await as(SUPER, '/trust/settings', { method: 'PUT', body: { kyc_hold_international: true } });
    assert.equal(again.body.data.kyc_hold_international_since, since);

    await as(SUPER, '/trust/kyc/3', {
      method: 'PUT',
      body: { business_name: 'Vertex Legal LLP', id_type: 'ein', id_value: '11-1111111', contact_name: 'A Person' },
    });
    await as(SUPER, '/trust/kyc/3/verify', { method: 'POST', body: { verified: true } });
    assert.ok(!heldIn(await outbound(), 3), 'verified and still held');

    await as(SUPER, '/trust/settings', { method: 'PUT', body: { kyc_hold_international: false } });
    portal.inDb(`db.prepare('UPDATE tenants SET international_enabled = 0 WHERE id IN (2, 3)').run(); return 1`);
  });
});

describe('do not originate', () => {
  test('an empty list leaves the outbound dialplan as it was; a number on it is refused', async () => {
    const strip = (t) => t.replace(/^; 20\d\d-.*$/gm, '');
    const before = strip((await as(SUPER, '/system/config/outbound')).text);
    assert.ok(!before.includes('dno'), 'the empty list rendered something');

    const added = await as(SUPER, '/trust/dno', { method: 'POST', body: { number: '(800) 555-0199', reason: 'IRS inbound only' } });
    assert.equal(added.status, 201, added.text);
    assert.equal(added.body.data.e164, '+18005550199');
    const again = await as(SUPER, '/trust/dno', { method: 'POST', body: { number: '+1 800 555 0199' } });
    assert.equal(again.status, 200);
    assert.equal(again.body.added, false);

    const plan = (await as(SUPER, '/system/config/outbound')).text;
    assert.match(plan, /\[dno-list\]/);
    for (const form of ['+18005550199', '18005550199', '8005550199']) {
      assert.ok(plan.includes(`exten => ${form},1,NoOp`), form);
    }
    assert.match(plan, /GotoIf\(\$\{DIALPLAN_EXISTS\(dno-list,\$\{CALLERID\(num\)\},1\)\}\?dno,1\)/);
    assert.match(plan, /exten => dno,1,/);
    assert.match(plan, /Hangup\(21\)/);

    const bad = await as(SUPER, '/trust/dno', { method: 'POST', body: { number: 'call me' } });
    assert.equal(bad.status, 422);

    const id = added.body.data.id;
    assert.equal((await as(SUPER, `/trust/dno/${id}`, { method: 'DELETE' })).status, 200);
    assert.equal(strip((await as(SUPER, '/system/config/outbound')).text), before);
  });

  test('a pasted list is imported, a header skipped and nonsense reported', async () => {
    const res = await as(SUPER, '/trust/dno/import', {
      method: 'POST',
      body: { text: 'number,reason\n2025550111,spoofed in traceback 123\n+44 20 7946 0000\nnonsense\n2025550111', source: 'ITG list 2026-12' },
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.added, 2);
    assert.equal(res.body.data.already, 1);
    assert.deepEqual(res.body.data.invalid, ['nonsense']);
    const list = (await as(SUPER, '/trust/dno?search=2025550111')).body.data;
    assert.equal(list.length, 1);
    assert.equal(list[0].source, 'ITG list 2026-12');
    assert.equal(list[0].reason, 'spoofed in traceback 123');
  });

  test('emergency calls never pass the check', async () => {
    const tenantPlan = (await as(SUPER, '/system/config/dialplan?tenantId=1')).text;
    // 911 is answered in the tenant's own context and never reaches the
    // outbound contexts the list is checked in.
    assert.ok(!/exten => 911,[^\n]*\n(?: same[^\n]*\n)*? same => n,GotoIf\(\$\{DIALPLAN_EXISTS\(dno-list/.test(tenantPlan));
  });
});

describe('traceback', () => {
  test('finds a call across accounts with the phone that placed it, exports it, and is audited', async () => {
    const call = portal.inDb(`
      const c = db.prepare("SELECT * FROM cdrs WHERE direction = 'inbound' AND tenant_id = 8 ORDER BY id LIMIT 1").get();
      return c;
    `);
    const from = `${call.calldate.slice(0, 10)}T00:00`;
    const to = `${call.calldate.slice(0, 10)}T23:59`;
    const number = call.src.slice(-10);
    const res = await as(SUPER, `/trust/traceback?number=${number}&from=${from}&to=${to}`);
    assert.equal(res.status, 200, res.text);
    const hit = res.body.data.calls.find((c) => c.uniqueid === call.uniqueid);
    assert.ok(hit, 'the call was not found');
    assert.equal(hit.tenant_name, 'Orion Health Partners');
    assert.ok(hit.device?.sip_username, 'the device was not named');

    const csv = await as(SUPER, `/trust/traceback.csv?number=${number}&from=${from}&to=${to}`);
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type'), /text\/csv/);
    assert.match(csv.text, /Orion Health Partners/);
    assert.match(csv.text, new RegExp(hit.device.sip_username));

    const actions = portal.inDb(`return db.prepare("SELECT action FROM audit_log WHERE action LIKE 'traceback.%'").all().map(r => r.action)`);
    assert.ok(actions.includes('traceback.searched'));
    assert.ok(actions.includes('traceback.exported'));
  });

  test('an outbound call recorded under its extension is found by the number it presents', async () => {
    const found = portal.inDb(`
      const { presentedBy } = await import('./src/services/caller-id.js');
      const c = db.prepare("SELECT c.*, t.id AS tid FROM cdrs c JOIN tenants t ON t.id = c.tenant_id WHERE c.direction = 'outbound' ORDER BY c.id LIMIT 200").all();
      for (const row of c) {
        const t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(row.tenant_id);
        const e = db.prepare('SELECT * FROM extensions WHERE tenant_id = ? AND number = ?').get(row.tenant_id, row.line_extension || row.src);
        const p = presentedBy(e, t);
        if (p.e164) return { row, presented: p.e164 };
      }
      return null;
    `);
    assert.ok(found, 'the seed has no outbound call with a presented number');
    const day = found.row.calldate.slice(0, 10);
    const res = await as(SUPER, `/trust/traceback?number=${encodeURIComponent(found.presented)}&called=${found.row.dst.slice(-10)}&from=${day}T00:00&to=${day}T23:59`);
    assert.equal(res.status, 200, res.text);
    assert.ok(res.body.data.calls.some((c) => c.uniqueid === found.row.uniqueid), 'not found by presented number');
  });

  test('asks for a number and a time, and refuses a window that runs backwards', async () => {
    assert.equal((await as(SUPER, '/trust/traceback?from=2026-01-01T00:00&to=2026-01-02T00:00')).status, 422);
    assert.equal((await as(SUPER, '/trust/traceback?number=2125550100')).status, 422);
    assert.equal((await as(SUPER, '/trust/traceback?number=2125550100&from=2026-02-01T00:00&to=2026-01-01T00:00')).status, 422);
  });
});

describe('what the first review found', () => {
  test('numbers are read the way a list writes them, and what cannot match is refused', async () => {
    const { normalizeNumber } = await import('../src/services/trust.js');
    assert.equal(normalizeNumber('011 44 20 7946 0960'), '+442079460960');
    assert.equal(normalizeNumber('0044 20 7946 0960'), '+442079460960');
    assert.equal(normalizeNumber('+44 20 7946 0960'), '+442079460960');
    assert.equal(normalizeNumber('(800) 555-0199'), '+18005550199');
    assert.equal(normalizeNumber('1-800-555-0199'), '+18005550199');
    assert.equal(normalizeNumber('0123456789'), '');
    assert.equal(normalizeNumber('800-555-0199 x123'), '');
    assert.equal(normalizeNumber('12345'), '');
  });

  test('211, 311, 511 and 811 are checked too, and the refusal line has no comment character in it', async () => {
    await as(SUPER, '/trust/dno', { method: 'POST', body: { number: '8005550177' } });
    const plan = (await as(SUPER, '/system/config/outbound')).text;
    const ctx = plan.split(/\n(?=\[)/).find((p) => p.startsWith('[outbound-tenant-1]'));
    for (const n of ['211', '311', '511', '811']) {
      const entry = ctx.split('\n').slice(ctx.split('\n').findIndex((l) => l.startsWith(`exten => ${n},1,`))).slice(0, 4).join('\n');
      assert.match(entry, /DIALPLAN_EXISTS\(dno-list/, `${n} is not checked`);
    }
    const refusal = ctx.split('\n').find((l) => l.includes('tried to present'));
    assert.ok(refusal && !refusal.includes(';'), refusal);
    const id = (await as(SUPER, '/trust/dno?search=8005550177')).body.data[0].id;
    await as(SUPER, `/trust/dno/${id}`, { method: 'DELETE' });
  });

  test('the list stops at its limit and says so', async () => {
    const { DNO_LIMIT } = await import('../src/services/trust.js');
    const have = portal.inDb(`return db.prepare('SELECT count(*) n FROM dno_numbers').get().n`);
    portal.inDb(`const ins = db.prepare("INSERT INTO dno_numbers (e164, source) VALUES (?, 'test')");
      db.transaction(() => { for (let i = 0; i < ${DNO_LIMIT - have}; i++) ins.run('+1303' + String(2000000 + i)); })(); return 1`);
    const one = await as(SUPER, '/trust/dno', { method: 'POST', body: { number: '3035550123' } });
    assert.equal(one.status, 422);
    assert.match(one.body.error, /limit/);
    const many = await as(SUPER, '/trust/dno/import', { method: 'POST', body: { text: '3035550124\n3035550125' } });
    assert.equal(many.body.data.added, 0);
    assert.equal(many.body.data.over_limit, 2);
    // Rendering a full list still works, and is bounded.
    const plan = await as(SUPER, '/system/config/outbound');
    assert.equal(plan.status, 200);
    portal.inDb(`db.prepare("DELETE FROM dno_numbers WHERE source = 'test'").run(); return 1`);
  });

  test('turning the hold off and on again keeps holding the accounts it held', async () => {
    portal.inDb(`db.prepare('UPDATE tenants SET international_enabled = 1 WHERE id = 3').run(); db.prepare("UPDATE tenant_kyc SET verified_at = NULL WHERE tenant_id = 3").run(); return 1`);
    await as(SUPER, '/trust/settings', { method: 'PUT', body: { kyc_hold_international: true } });
    assert.equal((await as(SUPER, '/trust/kyc/3')).body.data.international_held, true);
    await as(SUPER, '/trust/settings', { method: 'PUT', body: { kyc_hold_international: false } });
    assert.equal((await as(SUPER, '/trust/kyc/3')).body.data.international_held, false);
    await new Promise((r) => setTimeout(r, 1100));
    await as(SUPER, '/trust/settings', { method: 'PUT', body: { kyc_hold_international: true } });
    assert.equal((await as(SUPER, '/trust/kyc/3')).body.data.international_held, true, 'released by off and on');
    await as(SUPER, '/trust/settings', { method: 'PUT', body: { kyc_hold_international: false } });
    portal.inDb(`db.prepare('UPDATE tenants SET international_enabled = 0 WHERE id = 3').run(); return 1`);
  });

  test('a search to 23:59 takes in that whole minute, a London number is not a Maine one, and a busy day does not hide the call', async () => {
    portal.inDb(`
      const ins = db.prepare("INSERT INTO cdrs (tenant_id, uniqueid, calldate, clid, src, dst, direction) VALUES (?, ?, ?, '', ?, ?, 'inbound')");
      db.transaction(() => {
        for (let i = 0; i < 1500; i++) ins.run(2, 'busy-' + i, '2026-11-05 08:' + String(i % 60).padStart(2, '0') + ':00', '+13125550000', '+12165550100');
        ins.run(2, 'late-call', '2026-11-05 23:59:30', '+12079460958', '+12165550100');
      })();
      return 1;`);
    const day = 'from=2026-11-05T00:00&to=2026-11-05T23:59';
    const late = await as(SUPER, `/trust/traceback?number=2079460958&${day}`);
    assert.ok(late.body.data.calls.some((c) => c.uniqueid === 'late-call'), 'the last minute was cut off');
    const london = await as(SUPER, `/trust/traceback?number=${encodeURIComponent('+44 20 7946 0958')}&${day}`);
    assert.equal(london.body.data.calls.length, 0);
    const busy = await as(SUPER, `/trust/traceback?called=2165550100&${day}`);
    assert.equal(busy.body.data.truncated, true);
    assert.equal(busy.body.data.calls.length, 1000);
    assert.equal((await as(SUPER, `/trust/traceback?number=11&${day}`)).status, 422);
  });
});

test('an account restricted for non-payment still sends 911, 933, 988 and 711 without the list check', async () => {
  await as(SUPER, '/trust/dno', { method: 'POST', body: { number: '8005550166' } });
  portal.inDb(`db.prepare('UPDATE tenants SET calling_restricted = 1 WHERE id = 2').run(); return 1`);
  const plan = (await as(SUPER, '/system/config/outbound')).text;
  const ctx = plan.split(/\n(?=\[)/).find((p) => p.startsWith('[outbound-tenant-2]'));
  const lines = ctx.split('\n');
  for (const n of ['911', '933', '988', '711']) {
    const at = lines.findIndex((l) => l.startsWith(`exten => ${n},1,`));
    assert.ok(at >= 0, `${n} has no entry`);
    let end = lines.findIndex((l, i) => i > at && l.startsWith('exten =>'));
    if (end < 0) end = lines.length;
    assert.ok(!lines.slice(at, end).join('\n').includes('dno-list'), `${n} passes the list check`);
  }
  portal.inDb(`db.prepare('UPDATE tenants SET calling_restricted = 0 WHERE id = 2').run(); db.prepare("DELETE FROM dno_numbers WHERE e164 = '+18005550166'").run(); return 1`);
});
