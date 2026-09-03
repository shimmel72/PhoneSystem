import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * Two rules about what an extension is, and they lean on each other.
 *
 * The first: a number can land on anything a call can reach -- a person's
 * handsets, a ring group, a queue, a menu, a mailbox, an outside number. Only
 * one of those was possible before, so a company wanting 700 to reach the
 * front desk group had no internal number for it at all.
 *
 * The second: a person may only be given a line at a company they are an
 * endpoint user of. That is how an administrator gets a desk phone without
 * holding a second account -- their one login is listed under the company,
 * and the listing is what makes them eligible.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
const tokens = {};

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const api = async (p, { method = 'GET', token, body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const login = async (email) =>
  (await api('/auth/login', { method: 'POST', body: { email, password: 'test-password-1234' } }))
    .body.token;

describe('what an extension lands on, and who may hold one', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'endpoints-'));
    const dbPath = path.join(dir, 'test.db');

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const pw = bcrypt.hashSync('test-password-1234', 4);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'Northwind','northwind')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (2,1,'Globex','globex','g.x')").run();
         const mk = db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id)
                                VALUES (?,?,?,?,?,?)\`);
         mk.run('super@x.com','S',pw,'super_admin',null,null);
         mk.run('rs@x.com','Rhea Solberg',pw,'reseller_admin',1,null);
         mk.run('admin@acme.com','Talia Moreau',pw,'customer_admin',1,1);
         mk.run('user@acme.com','Dana Whitfield',pw,'customer_user',1,1);
         mk.run('admin@globex.com','Priya Brennan',pw,'customer_admin',1,2);
         db.prepare("INSERT INTO ring_groups (id,tenant_id,name,number) VALUES (1,1,'Front desk','600')").run();
         db.prepare("INSERT INTO ring_groups (id,tenant_id,name,number) VALUES (2,2,'Theirs','600')").run();
         db.prepare("INSERT INTO ivrs (id,tenant_id,name,number) VALUES (1,1,'Main menu','500')").run();
         // A phone account created before this ran is listed by the migration.
         migrate();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    const port = await freePort();
    BASE = `http://127.0.0.1:${port}/api`;
    proc = spawn(process.execPath, ['src/index.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        PORT: String(port),
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        // Not a test about the second factor. Enrolment is required platform-wide
        // by default now, and it would hold every sign-in below at the enrol
        // step -- see mfaRequirement() in middleware/auth.js.
        MFA_REQUIRED: 'false',
      },
      stdio: 'ignore',
    });
    for (let i = 0; i < 80; i++) {
      try {
        await fetch(`${BASE}/health`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    tokens.super = await login('super@x.com');
    tokens.reseller = await login('rs@x.com');
    tokens.admin = await login('admin@acme.com');
    tokens.other = await login('admin@globex.com');
  });

  after(() => {
    proc?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // ---------------------------------------------------------- endpoint users

  test('a phone account is an endpoint user of its own company already', async () => {
    const res = await api('/endpoint-users', { token: tokens.admin });
    assert.equal(res.status, 200);
    const dana = res.body.data.find((r) => r.email === 'user@acme.com');
    assert.ok(dana, 'the phone account was not listed');
    assert.equal(dana.inherent, true, 'a phone account belongs here rather than visiting');
  });

  test('an administrator cannot hold a line until they are listed', async () => {
    const talia = 3;
    const refused = await api('/extensions?tenantId=1', {
      method: 'POST',
      token: tokens.admin,
      body: { number: '1001', display_name: 'Talia', user_id: talia },
    });
    assert.equal(refused.status, 422);
    // The message has to name the fix, not restate the rule -- this is the
    // one an administrator sees when they try to give themselves a phone.
    assert.match(refused.body.error, /endpoint user/i);
    assert.match(refused.body.error, /Add them/i);

    const added = await api('/endpoint-users?tenantId=1', {
      method: 'POST',
      token: tokens.admin,
      body: { user_id: talia },
    });
    assert.equal(added.status, 201);

    const made = await api('/extensions?tenantId=1', {
      method: 'POST',
      token: tokens.admin,
      body: { number: '1001', display_name: 'Talia', user_id: talia },
    });
    assert.equal(made.status, 201, made.body.error);
    assert.equal(made.body.data.user_id, talia);
  });

  test('a handset cannot be given to somebody with no line', async () => {
    // Being an endpoint user says they *may* be given a line. Holding one
    // says a handset assigned to them would ring. Both are needed, and only
    // the first was checked: the phone was created with a real SIP
    // credential, registered, showed as assigned on every screen, and rang
    // nothing -- because extension_id is derived from the line they do not
    // have. The Devices page said "has no extension" in small amber text
    // beside a phone somebody had just set up and walked away from.
    // A person of this test's own. Talia holds a line by now -- the tests in
    // this file share one server and run in order -- and a fixture that
    // happens to be right today is how a test stops testing anything.
    const made_login = await api('/users?tenantId=1', {
      method: 'POST',
      token: tokens.admin,
      body: {
        email: 'lineless@acme.com', name: 'Lineless Person',
        password: 'password123', role: 'customer_admin', tenant_id: 1,
      },
    });
    assert.equal(made_login.status, 201, made_login.body.error);
    const talia = made_login.body.data.id;
    await api('/endpoint-users?tenantId=1', {
      method: 'POST',
      token: tokens.admin,
      body: { user_id: talia },
    });

    const refused = await api('/devices?tenantId=1', {
      method: 'POST',
      token: tokens.admin,
      body: { tenant_id: 1, user_id: talia, label: 'Would ring nothing', kind: 'desk_phone' },
    });
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    // Names the fix, and names it on the screen where it is done.
    assert.match(refused.body.error, /no line/i);
    assert.match(refused.body.error, /Service/i);

    // A shared handset belongs to nobody and is unaffected.
    const shared = await api('/devices?tenantId=1', {
      method: 'POST',
      token: tokens.admin,
      body: { tenant_id: 1, label: 'Lobby phone', kind: 'desk_phone' },
    });
    assert.equal(shared.status, 201, shared.body.error);

    // Give them a line and the same request goes through.
    const line = await api('/extensions?tenantId=1', {
      method: 'POST',
      token: tokens.admin,
      body: { number: '1044', display_name: 'Talia', user_id: talia },
    });
    assert.equal(line.status, 201, line.body.error);

    const made = await api('/devices?tenantId=1', {
      method: 'POST',
      token: tokens.admin,
      body: { tenant_id: 1, user_id: talia, label: 'Now it rings', kind: 'desk_phone' },
    });
    assert.equal(made.status, 201, made.body.error);
    assert.ok(made.body.data.extension_id, 'the handset should have picked up their line');
  });

  test('a line that exists but is disabled is not a line', async () => {
    // The rule is asked as "would impliedExtensionFor find them one", which
    // is what actually decides the device's extension_id -- so a person whose
    // only line is switched off is refused for the same reason as a person
    // with none. Counting rows would have said yes and minted a mute handset.
    const people = await api('/users?tenantId=1', { token: tokens.admin });
    const talia = people.body.data.find((u) => u.email === 'lineless@acme.com').id;
    const lines = await api('/extensions?tenantId=1', { token: tokens.admin });
    const theirs = lines.body.data.find((e) => e.user_id === talia);
    assert.ok(theirs, 'expected the line added by the previous test');

    const off = await api(`/extensions/${theirs.id}`, {
      method: 'PATCH',
      token: tokens.admin,
      body: { status: 'disabled' },
    });
    assert.equal(off.status, 200, off.body.error);

    const refused = await api('/devices?tenantId=1', {
      method: 'POST',
      token: tokens.admin,
      body: { tenant_id: 1, user_id: talia, label: 'Still nothing', kind: 'desk_phone' },
    });
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.match(refused.body.error, /no line/i);

    await api(`/extensions/${theirs.id}`, {
      method: 'PATCH',
      token: tokens.admin,
      body: { status: 'active' },
    });
  });

  test('it is the same account, not a second one', async () => {
    // The thing the whole design turns on: being on a company's phone system
    // adds a row about them, and nothing about the login itself changes.
    const me = await api('/auth/me', { token: tokens.admin });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.role, 'customer_admin');
    assert.equal(me.body.user.account_kind, 'portal');
    const users = await api('/users?tenantId=1', { token: tokens.admin });
    assert.equal(
      users.body.data.filter((u) => u.email === 'admin@acme.com').length,
      1,
      'the administrator ended up with two accounts',
    );
  });

  test("a reseller's own login is not a candidate for a customer's phone system", async () => {
    // This used to be allowed, and is the accepted cost of separating staff
    // from the people at a customer: a reseller admin is not in `users` at
    // all any more, so there is no account of theirs to list here.
    //
    // The need it served has an answer that does not put staff in a
    // customer's directory: make them a person on that customer, the same as
    // anybody else who answers a phone there. That account is theirs, lives
    // with the customer, and goes when the customer does.
    const candidates = await api('/endpoint-users/candidates?tenantId=1', {
      token: tokens.reseller,
    });
    assert.equal(candidates.status, 200);
    assert.ok(
      !candidates.body.data.some((c) => c.email === 'rs@x.com'),
      'a reseller login was offered as somebody who could hold a line',
    );
  });

  // An administrator *of the customer* keeping their one account and holding
  // a line is the capability that stays, and it is already proven above --
  // "an administrator cannot hold a line until they are listed" lists Talia
  // and gives her 1001.

  test("one company's administrator is not a candidate for another's", async () => {
    const candidates = await api('/endpoint-users/candidates', { token: tokens.other });
    assert.equal(candidates.status, 200);
    assert.ok(
      !candidates.body.data.some((c) => c.email === 'admin@acme.com'),
      "another company's login was offered",
    );
    // And naming the id directly is refused the same way a missing account
    // is, so this cannot be used to find out which ids exist.
    const forced = await api('/endpoint-users', {
      method: 'POST',
      token: tokens.other,
      body: { user_id: 3 },
    });
    assert.equal(forced.status, 404);
  });

  test('removing somebody takes their lines with them', async () => {
    // Their lines used to be released instead -- user_id to NULL, the row left
    // standing because the handset on the desk still exists and the number is
    // still the company's. Both true, and the leftover was still wrong: it was
    // indistinguishable from a deliberately shared line, so it kept their name
    // and turned up in every handset's Contacts under a line they no longer
    // held, kept their address on the mailbox, and held the number and SIP
    // credential so neither could be reissued.
    //
    // Shared phones are Resources now, owned by nobody from the start, so a
    // line with a holder is only ever that person's.
    const removed = await api('/endpoint-users/3?tenantId=1', {
      method: 'DELETE',
      token: tokens.admin,
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.extensions_released, 1);

    const lines = await api('/extensions?tenantId=1', { token: tokens.admin });
    assert.equal(
      lines.body.data.find((e) => e.number === '1001'),
      undefined,
      'the line outlived its holder',
    );

    // And the login is untouched.
    const users = await api('/users?tenantId=1', { token: tokens.admin });
    assert.ok(users.body.data.some((u) => u.email === 'admin@acme.com'));

    // Put both back for the tests that follow: the membership, and the line
    // that now goes with it. Recreating the line is the point of the change --
    // the number is free again, which it would not have been when the row was
    // merely released.
    await api('/endpoint-users?tenantId=1', {
      method: 'POST',
      token: tokens.admin,
      body: { user_id: 3 },
    });
    const rebuilt = await api('/extensions?tenantId=1', {
      method: 'POST',
      token: tokens.admin,
      body: { number: '1001', display_name: 'Talia', user_id: 3 },
    });
    assert.equal(rebuilt.status, 201, rebuilt.body.error);
  });

  test('a phone account cannot be taken off its own company', async () => {
    const dana = (await api('/endpoint-users?tenantId=1', { token: tokens.admin })).body.data.find(
      (r) => r.email === 'user@acme.com',
    );
    const res = await api(`/endpoint-users/${dana.user_id}?tenantId=1`, {
      method: 'DELETE',
      token: tokens.admin,
    });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /phone account/i);
  });

  // ------------------------------------------------------------- assignments

  test('an extension can ring a ring group', async () => {
    const made = await api('/extensions?tenantId=1', {
      method: 'POST',
      token: tokens.admin,
      body: {
        number: '700',
        display_name: 'Front desk',
        assigned_type: 'ring_group',
        assigned_id: 1,
      },
    });
    assert.equal(made.status, 201, made.body.error);
    assert.equal(made.body.data.assigned_type, 'ring_group');
    assert.equal(made.body.data.user_id, null);

    const listed = (await api('/extensions?tenantId=1', { token: tokens.admin })).body.data.find(
      (e) => e.number === '700',
    );
    // Resolved by the API: 'ring_group 1' names nothing a person recognises.
    assert.equal(listed.assigned_target, 'Front desk');
    assert.equal(listed.assigned_warning, null);
  });

  test('a line that is not a person gets no SIP credential', async () => {
    const ext = (await api('/extensions?tenantId=1', { token: tokens.admin })).body.data.find(
      (e) => e.number === '700',
    );
    assert.equal(
      ext.device_count,
      0,
      'a number that opens onto a group should not have a registerable handset',
    );
  });

  test('an outside number must carry its country code', async () => {
    const bad = await api('/extensions?tenantId=1', {
      method: 'POST',
      token: tokens.admin,
      body: {
        number: '702',
        display_name: 'Answering service',
        assigned_type: 'external',
        assigned_value: '555-0199',
      },
    });
    // '555-0199' normalises to the well-formed +5550199, which is a number
    // in nobody's country. Format alone would let it through.
    assert.equal(bad.status, 422);
    assert.match(bad.body.error, /country code/i);

    const good = await api('/extensions?tenantId=1', {
      method: 'POST',
      token: tokens.admin,
      body: {
        number: '702',
        display_name: 'Answering service',
        assigned_type: 'external',
        assigned_value: '+12125550199',
      },
    });
    assert.equal(good.status, 201, good.body.error);
    assert.equal(good.body.data.assigned_value, '+12125550199');
  });

  test("an extension cannot point at another company's queue or group", async () => {
    // The check that matters: without it the generated dialplan would Goto a
    // context belonging to somebody else.
    const res = await api('/extensions?tenantId=1', {
      method: 'POST',
      token: tokens.admin,
      body: { number: '703', display_name: 'Theirs', assigned_type: 'ring_group', assigned_id: 2 },
    });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /not on this account/i);
  });

  test('retargeting a line away from a person releases them', async () => {
    const ext = (await api('/extensions?tenantId=1', { token: tokens.admin })).body.data.find(
      (e) => e.number === '1001',
    );
    await api(`/extensions/${ext.id}`, {
      method: 'PATCH',
      token: tokens.admin,
      body: { user_id: 3 },
    });

    const moved = await api(`/extensions/${ext.id}`, {
      method: 'PATCH',
      token: tokens.admin,
      body: { assigned_type: 'ivr', assigned_id: 1 },
    });
    assert.equal(moved.status, 200, moved.body.error);
    assert.equal(moved.body.data.assigned_type, 'ivr');
    assert.equal(
      moved.body.data.user_id,
      null,
      'a line pointed at a menu cannot also be somebody’s',
    );
  });

  test('editing something else does not quietly unassign a line', async () => {
    // The form echoes the whole row back, so a change to do-not-disturb must
    // leave the assignment exactly where it was.
    const ext = (await api('/extensions?tenantId=1', { token: tokens.admin })).body.data.find(
      (e) => e.number === '700',
    );
    const res = await api(`/extensions/${ext.id}`, {
      method: 'PATCH',
      token: tokens.admin,
      body: { display_name: 'Front desk line' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.assigned_type, 'ring_group');
    assert.equal(res.body.data.assigned_id, 1);
  });

  test('the picker is served the same list the validator enforces', async () => {
    const res = await api('/extensions/assignment-targets?tenantId=1', { token: tokens.admin });
    assert.equal(res.status, 200);
    assert.ok(res.body.data.types.some((t) => t.type === 'queue'));
    assert.deepEqual(
      res.body.data.targets.ring_group.map((g) => g.name),
      ['Front desk'],
      "another company's groups must not be offered",
    );
  });

  /**
   * The half that actually matters. A portal that records an assignment the
   * switch was never told about is a system of record for a phone system that
   * does not do any of it -- so the generated dialplan is checked, not the
   * row that produced it.
   */
  test('the generated dialplan sends the call where the assignment says', async () => {
    const res = await fetch(`${BASE}/system/config/dialplan?tenantId=1`, {
      headers: { authorization: `Bearer ${tokens.super}` },
    });
    assert.equal(res.status, 200);
    const conf = await res.text();
    const block = (number) =>
      conf.slice(conf.indexOf(`exten => ${number},1,`), conf.indexOf('\n\n', conf.indexOf(`exten => ${number},1,`)));

    // A group is reached by Goto rather than by a second copy of its own
    // dialplan: one of them is the definition, and generating two is how the
    // two drift.
    assert.match(block('700'), /Goto\(tenant-1,600,1\)/);
    // Out through the [outbound] context, which is where the account's own
    // trunk, number format and recording options live. This asserted
    // `Dial(PJSIP/...@outbound,45)` for as long as it existed -- an endpoint
    // called "outbound" that was never generated by anything, so the call had
    // nowhere to go. The test pinned the bug.
    assert.match(block('702'), /Goto\(outbound,\+12125550199,1\)/);
    // 1001 was retargeted at the menu, and must no longer dial anybody's
    // handset.
    assert.match(block('1001'), /Goto\(tenant-1,500,1\)/);
    assert.doesNotMatch(block('1001'), /VoiceMail\(/);
  });

  test('a line pointing at something deleted says so in the dialplan', async () => {
    // Silence at 2am is indistinguishable from a broken switch. A number that
    // answers and says "not in service" is a number somebody has not finished
    // setting up.
    const made = await api('/extensions?tenantId=1', {
      method: 'POST',
      token: tokens.admin,
      body: { number: '704', display_name: 'Spare', assigned_type: 'unassigned' },
    });
    assert.equal(made.status, 201, made.body.error);
    const res = await fetch(`${BASE}/system/config/dialplan?tenantId=1`, {
      headers: { authorization: `Bearer ${tokens.super}` },
    });
    const conf = await res.text();
    const i = conf.indexOf('exten => 704,1,');
    assert.match(conf.slice(i, conf.indexOf('\n\n', i)), /Playback\(ss-noservice\)/);
  });

  // ------------------------------------------- one place an address is typed

  describe('where a line sends its voicemail', () => {
    // It used to be typed on the extension as well as on the account, so the
    // same fact lived in two places and drifted the ordinary way: somebody
    // changes their email, voicemail keeps going to the old address, and both
    // screens look right because each is correct about its own copy.
    const ext = (n) =>
      api(`/extensions?tenantId=1`, {
        method: 'POST',
        token: tokens.admin,
        body: { number: n, display_name: 'VM test', user_id: 4 },
      });

    test('a line takes the address of whoever holds it', async () => {
      const made = await ext('1310');
      assert.equal(made.status, 201, made.body.error);
      assert.equal(made.body.data.email, 'user@acme.com');
    });

    test('an address typed on the line is ignored when a person holds it', async () => {
      // Accepting it would recreate the second copy this removes.
      const made = await api('/extensions?tenantId=1', {
        method: 'POST',
        token: tokens.admin,
        body: { number: '1311', display_name: 'VM test', user_id: 4, email: 'typo@elsewhere.com' },
      });
      assert.equal(made.status, 201, made.body.error);
      assert.equal(made.body.data.email, 'user@acme.com');
    });

    test('changing the address moves the voicemail with it', async () => {
      const made = await ext('1312');
      assert.equal(made.status, 201, made.body.error);
      const changed = await api('/users/4', {
        method: 'PATCH',
        token: tokens.admin,
        body: { email: 'dana.new@acme.com' },
      });
      assert.equal(changed.status, 200, changed.body.error);

      const list = await api('/extensions?tenantId=1', { token: tokens.admin });
      const line = list.body.data.find((e) => e.number === '1312');
      assert.equal(line.email, 'dana.new@acme.com', 'voicemail would still go to the old address');
      // Put it back, so the tests after this see the account they expect.
      await api('/users/4', { method: 'PATCH', token: tokens.admin, body: { email: 'user@acme.com' } });
    });

    test('a line with nobody on it keeps the address it was given', async () => {
      // A lobby phone or a department mailbox has no account to take one
      // from, so this is the one case where typing it is still the answer.
      const made = await api('/extensions?tenantId=1', {
        method: 'POST',
        token: tokens.admin,
        body: {
          number: '1313',
          display_name: 'Lobby',
          assigned_type: 'unassigned',
          email: 'frontdesk@acme.com',
        },
      });
      assert.equal(made.status, 201, made.body.error);
      assert.equal(made.body.data.email, 'frontdesk@acme.com');
    });
  });
});
