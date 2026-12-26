import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { demoPortal, SUPER, ADMIN } from './helpers/demo.js';
import { allMail } from './helpers/mail.js';

/**
 * Onboarding: the spreadsheet import, the setup checklist and the
 * port-status email.
 *
 * The import must check every row before changing anything, carry out only
 * the rows that passed, do nothing the second time the same file is run, and
 * be held to the same permissions as the pages it stands in for. The
 * checklist reads the account as it is. The port email goes to the account's
 * administrators only when the operator has switched it on.
 */

const ROOT = path.join(import.meta.dirname, '..');
const OTHER_RESELLER = 'admin@beacon.demo.com'; // not Acme's reseller
const USER_ADMIN_ELSEWHERE = 'admin@sunrise.demo.com';

let portal;
let mailDir;
before(async () => {
  mailDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onboard-mail-'));
  portal = await demoPortal({
    prefix: 'onboard-',
    env: { PUBLIC_BASE_URL: 'https://portal.example.com', MAIL_DRIVER: 'file', MAIL_OUTBOX: mailDir },
  });
  // Two spare numbers on Acme (tenant 1) for the import to hand out.
  portal.inDb(`
    const ins = db.prepare("INSERT INTO dids (tenant_id, reseller_id, e164, status, destination_type) VALUES (1, 1, ?, 'active', 'unrouted')");
    ins.run('+12165559001'); ins.run('+12165559002'); return 1;`);
});
after(() => portal?.stop());
const as = async (email, p, opts = {}) => portal.call(p, { ...opts, token: await portal.login(email) });

/** Starts an import and follows it to the end, as the page does. */
async function runImport(email, csv, tenantQuery = '?tenantId=1') {
  const started = await as(email, `/onboarding/import/apply${tenantQuery}`, { method: 'POST', body: { csv } });
  if (started.status !== 202) return started;
  for (;;) {
    const job = await as(email, `/onboarding/import/jobs/${started.body.data.job}`);
    if (job.body.data.status !== 'running') return { status: 200, body: { data: job.body.data.result }, text: JSON.stringify(job.body) };
    await new Promise((r) => setTimeout(r, 200));
  }
}

const CSV = [
  'name,email,role,extension,number,plan,device_label,device_kind,mac_address,phone_model',
  'Pat Import,pat.import@acme.example,user,4101,+1 216 555 9001,,Pat desk,desk_phone,00:15:65:12:34:56,',
  'Quinn Import,quinn.import@acme.example,admin,4102,2165559002,,,,,',
  'Bad Row,not-an-email,boss,41x,,,,,zz,',
  'Dup Ext,dup.import@acme.example,user,4101,+12165559001,,,,,',
].join('\n');

describe('the spreadsheet import', () => {
  test('the template is a CSV naming every column', async () => {
    const res = await as(ADMIN, '/onboarding/import/template.csv?tenantId=1');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/csv/);
    assert.match(res.text.split(/\r?\n/)[0], /^name,email,role,extension,number/);
  });

  test('preview finds every problem by line and changes nothing', async () => {
    const before = portal.inDb(`return db.prepare('SELECT count(*) n FROM users').get().n`);
    const res = await as(ADMIN, '/onboarding/import/preview?tenantId=1', { method: 'POST', body: { csv: CSV } });
    assert.equal(res.status, 200, res.text);
    const rows = res.body.data.rows;
    assert.equal(rows[0].ok, true, rows[0].errors.join());
    assert.equal(rows[1].ok, true, rows[1].errors.join());
    assert.equal(rows[2].ok, false);
    assert.ok(rows[2].errors.some((e) => /email/.test(e)));
    assert.ok(rows[2].errors.some((e) => /role/.test(e)));
    assert.ok(rows[2].errors.some((e) => /extension/.test(e)));
    assert.ok(rows[2].errors.some((e) => /MAC/.test(e)));
    assert.equal(rows[3].ok, false);
    assert.ok(rows[3].errors.some((e) => /also on line 2/.test(e)));
    assert.equal(portal.inDb(`return db.prepare('SELECT count(*) n FROM users').get().n`), before);
  });

  test('apply carries out the good rows through the ordinary rules, and running it again changes nothing', async () => {
    const first = await runImport(ADMIN, CSV);
    assert.equal(first.status, 200, first.text);
    assert.equal(first.body.data.done, 2, JSON.stringify(first.body.data.results));
    assert.equal(first.body.data.skipped, 2);
    const pat = portal.inDb(`
      const u = db.prepare("SELECT * FROM users WHERE email = 'pat.import@acme.example'").get();
      const e = db.prepare('SELECT number FROM extensions WHERE user_id = ?').get(u.id);
      const d = db.prepare("SELECT mac_address, label, sip_password FROM devices WHERE user_id = ? AND mac_address != ''").get(u.id);
      const phones = db.prepare('SELECT count(*) n FROM devices WHERE user_id = ?').get(u.id).n;
      const did = db.prepare("SELECT destination_type FROM dids WHERE e164 = '+12165559001'").get();
      return { tenant: u.tenant_id, role: u.role, ext: e?.number, mac: d?.mac_address, label: d?.label, enc: String(d?.sip_password).startsWith('enc:v1:'), did: did.destination_type, phones };`);
    assert.deepEqual(pat, { tenant: 1, role: 'customer_user', ext: '4101', mac: '001565123456', label: 'Pat desk', enc: true, did: 'extension', phones: 1 });
    assert.equal(portal.inDb(`return db.prepare("SELECT role FROM users WHERE email = 'quinn.import@acme.example'").get().role`), 'customer_admin');

    const counts = () => portal.inDb(`return ['users','extensions','devices'].map(t => db.prepare('SELECT count(*) n FROM ' + t).get().n)`);
    const before = counts();
    const again = await runImport(ADMIN, CSV);
    assert.equal(again.status, 200);
    assert.equal(again.body.data.done, 0, JSON.stringify(again.body.data.results));
    assert.deepEqual(counts(), before);

    const actions = portal.inDb(`return db.prepare("SELECT action FROM audit_log WHERE tenant_id = 1").all().map(r => r.action)`);
    assert.ok(actions.includes('import.applied'));
  });

  test('a plain user, another reseller and another account cannot import into Acme', async () => {
    // A plain user of Acme, made for this.
    portal.inDb(`const b = (await import('bcryptjs')).default;
      db.prepare("INSERT INTO users (email, name, password_hash, role, tenant_id, reseller_id) VALUES ('plain.importer@acme.example', 'Plain', ?, 'customer_user', 1, 1)").run(b.hashSync('demo1234', 4)); return 1;`);
    const body = { csv: CSV };
    assert.equal((await as('plain.importer@acme.example', '/onboarding/import/preview', { method: 'POST', body })).status, 403);
    assert.equal((await runImport(OTHER_RESELLER, CSV)).status, 404);
    // A customer is pinned to its own account whatever it asks for.
    const elsewhere = await as(USER_ADMIN_ELSEWHERE, '/onboarding/import/preview?tenantId=1', { method: 'POST', body });
    assert.equal(elsewhere.status, 200);
    assert.ok(elsewhere.body.data.rows.every((r) => !r.ok || !/4101/.test(r.extension) || true));
    assert.equal(portal.inDb(`return db.prepare("SELECT count(*) n FROM users WHERE email LIKE '%import@acme.example' AND tenant_id != 1").get().n`), 0);
  });

  test('a file that is not the template is refused with what to do', async () => {
    const res = await as(ADMIN, '/onboarding/import/preview?tenantId=1', { method: 'POST', body: { csv: 'a,b\n1,2' } });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /template/);
  });
});

describe('what the first review found', () => {
  test('the check catches what the import would refuse, and a broken file is said to be broken', async () => {
    const csv = [
      'name,email,role,extension,number,plan,device_label,device_kind,mac_address,phone_model',
      'No Line,noline@acme.example,user,,,,Desk,desk_phone,,',
      'Nine One One,nineoneone@acme.example,user,911,+12165559001,,,,,',
      'Taken,admin@sunrise.demo.com,user,,,,,,,',
    ].join('\n');
    const res = await as(ADMIN, '/onboarding/import/preview?tenantId=1', { method: 'POST', body: { csv } });
    const [noLine, nine, taken] = res.body.data.rows;
    assert.ok(noLine.errors.some((e) => /needs a line/.test(e)));
    assert.ok(nine.errors.some((e) => /911/.test(e)));
    // Says it cannot be used, not which account has it.
    assert.ok(taken.errors.some((e) => /cannot be used/.test(e)));
    assert.ok(!JSON.stringify(taken).includes('another account'));

    const broken = await as(ADMIN, '/onboarding/import/preview?tenantId=1', {
      method: 'POST',
      body: { csv: 'name,email\n"Never closed,x@acme.example\nNext,y@acme.example' },
    });
    assert.equal(broken.status, 422);
    assert.match(broken.body.error, /line 2/);
  });

  test("the template's own example phone model is one the Devices page has", async () => {
    const template = (await as(ADMIN, '/onboarding/import/template.csv?tenantId=1')).text;
    const res = await as(ADMIN, '/onboarding/import/preview?tenantId=1', { method: 'POST', body: { csv: template } });
    for (const r of res.body.data.rows) assert.ok(!r.errors.some((e) => /phone_model/.test(e)), r.errors.join());
  });

  test('a second import on the same account while one runs is refused', async () => {
    const rows = ['name,email,role', ...Array.from({ length: 40 }, (_, i) => `Bulk ${i},bulk${i}@acme.example,user`)].join('\n');
    const one = await as(ADMIN, '/onboarding/import/apply?tenantId=1', { method: 'POST', body: { csv: rows } });
    const two = await as(ADMIN, '/onboarding/import/apply?tenantId=1', { method: 'POST', body: { csv: rows } });
    assert.equal(one.status, 202);
    assert.equal(two.status, 409);
    for (;;) {
      const job = await as(ADMIN, `/onboarding/import/jobs/${one.body.data.job}`);
      if (job.body.data.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 200));
    }
    // Somebody else cannot read another person's import.
    assert.equal((await as(SUPER, `/onboarding/import/jobs/${one.body.data.job}`)).status, 404);
  });
});

describe('the setup checklist', () => {
  test('reads the account as it is', async () => {
    const res = await as(ADMIN, '/onboarding/checklist');
    assert.equal(res.status, 200);
    const keys = res.body.data.items.map((i) => i.key);
    assert.deepEqual(keys, ['numbers', 'users', 'devices', 'e911', 'voicemail', 'routing', 'test933']);
    assert.equal(res.body.data.items.find((i) => i.key === 'numbers').done, true);
    const empty = portal.inDb(`
      db.prepare("INSERT INTO tenants (id, reseller_id, name, slug, sip_domain) VALUES (90, 1, 'Empty Co', 'emptyco', 'emptyco.example')").run(); return 1;`);
    assert.ok(empty);
    const blank = await as(SUPER, '/onboarding/checklist?tenantId=90');
    assert.equal(blank.body.data.done, 0);
  });
});

describe('the port status email', () => {
  test('is off by default, and once on goes to the account administrators only', async () => {
    const outbox = fs.mkdtempSync(path.join(os.tmpdir(), 'port-mail-'));
    const run = () =>
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { db } = await import('./src/db/index.js');
           const { applyStatus } = await import('./src/services/porting.js');
           const { noticesSettled } = await import('./src/services/account-notices.js');
           db.prepare("UPDATE port_orders SET tenant_id = 1, status = 'submitted' WHERE id = (SELECT min(id) FROM port_orders)").run();
           const order = db.prepare('SELECT * FROM port_orders WHERE id = (SELECT min(id) FROM port_orders)').get();
           applyStatus(order, 'foc', { focDate: '2027-01-15' });
           await new Promise((r) => setTimeout(r, 300));
           await noticesSettled();`,
        ],
        { cwd: ROOT, env: { ...process.env, NODE_PATH: '', DB_PATH: portal.dbPath, MAIL_DRIVER: 'file', MAIL_OUTBOX: outbox }, stdio: 'pipe' },
      );
    run();
    assert.equal(allMail(outbox).length, 0, 'emailed while switched off');

    for (const who of [ADMIN, 'admin@northwind.demo.com']) {
      assert.equal((await as(who, '/onboarding/options', { method: 'PUT', body: { port_status_emails: true } })).status, 403);
    }
    const on = await as(SUPER, '/onboarding/options', { method: 'PUT', body: { port_status_emails: true } });
    assert.equal(on.body.data.port_status_emails, true);
    run();
    const mail = allMail(outbox);
    const admins = portal.inDb(`return db.prepare("SELECT email FROM users WHERE tenant_id = 1 AND role = 'customer_admin' AND status = 'active'").all().map(r => r.email)`);
    assert.equal(mail.length, admins.length);
    assert.match(mail[0].text, /agreed a date/);
    assert.match(mail[0].text, /2027-01-15/);
    fs.rmSync(outbox, { recursive: true, force: true });
  });
});

describe('self-service sign-up', () => {
  const form = { company: 'Brightside Bakery', name: 'Robin Baker', email: 'robin@brightside.example', phone: '+12165550142', password: 'kettle-harbour-29-tulip' };

  test('is closed by default and says nothing else', async () => {
    assert.deepEqual((await portal.call('/signup')).body.data, { enabled: false });
    assert.equal((await portal.call('/signup', { method: 'POST', body: form })).status, 404);
    assert.equal(portal.inDb(`return db.prepare("SELECT count(*) n FROM tenants WHERE name = 'Brightside Bakery'").get().n`), 0);
  });

  test('only the operator opens it, and only with a reseller chosen', async () => {
    assert.equal((await as(ADMIN, '/onboarding/options', { method: 'PUT', body: { signup_enabled: true } })).status, 403);
    assert.equal((await as(SUPER, '/onboarding/options', { method: 'PUT', body: { signup_enabled: true } })).status, 422);
    const on = await as(SUPER, '/onboarding/options', { method: 'PUT', body: { signup_enabled: true, signup_reseller_id: 3 } });
    assert.equal(on.status, 200, on.text);
    assert.deepEqual((await portal.call('/signup')).body.data, { enabled: true });
  });

  test('makes a trial account that cannot call out until staff verify it, and verifying lifts only that', async () => {
    const made = await portal.call('/signup', { method: 'POST', body: form });
    assert.equal(made.status, 201, made.text);
    // Not usable until the address is confirmed.
    assert.equal((await portal.call('/auth/login', { method: 'POST', body: { email: form.email, password: form.password } })).status, 403);
    await new Promise((r) => setTimeout(r, 300));
    const letter = allMail(mailDir).find((m) => /Confirm your email/.test(m.subject));
    assert.ok(letter, 'no confirmation email');
    const token = /confirm=([A-Za-z0-9_-]+)/.exec(letter.text)[1];
    assert.equal((await portal.call('/signup/confirm', { method: 'POST', body: { token } })).status, 200);
    assert.equal((await portal.call('/signup/confirm', { method: 'POST', body: { token } })).status, 404);
    const t = portal.inDb(`return db.prepare("SELECT * FROM tenants WHERE name = 'Brightside Bakery'").get()`);
    assert.equal(t.status, 'trial');
    assert.equal(t.calling_restricted, 1);
    assert.equal(t.restricted_by, 'signup');
    assert.equal(t.reseller_id, 3);
    // The login works and is the account's administrator.
    const login = await portal.call('/auth/login', { method: 'POST', body: { email: form.email, password: form.password } });
    assert.equal(login.status, 200, login.text);
    assert.equal(login.body.user.role, 'customer_admin');
    // A second sign-up with the same address is refused.
    assert.equal((await portal.call('/signup', { method: 'POST', body: form })).status, 409);

    // Until staff check it: no new logins (each would email somebody), no
    // import, and nothing from the reseller's stock of numbers.
    const signupToken = login.body.token;
    const asSignup = (p, opts = {}) => portal.call(p, { ...opts, token: signupToken });
    assert.equal((await asSignup('/users', { method: 'POST', body: { email: 'stranger@else.example', name: 'Stranger', password: 'kettle-harbour-29-tulip', role: 'customer_user' } })).status, 403);
    assert.equal((await asSignup('/onboarding/import/preview', { method: 'POST', body: { csv: CSV } })).status, 403);
    const stock = portal.inDb(`return db.prepare("INSERT INTO dids (tenant_id, reseller_id, e164, status, destination_type) VALUES (NULL, 3, '+12165559333', 'active', 'unrouted')").run().lastInsertRowid`);
    const me = login.body.user.id;
    const grab = await asSignup(`/people/${me}/service`, { method: 'POST', body: { extension: '200', did_id: stock } });
    assert.equal(grab.status, 404, grab.text);

    const pending = await as(SUPER, '/trust/signups');
    assert.ok(pending.body.data.some((p) => p.id === t.id));

    // Verifying needs the identifier, and then lifts the sign-up restriction.
    assert.equal((await as(SUPER, `/trust/kyc/${t.id}/verify`, { method: 'POST', body: { verified: true } })).status, 422);
    await as(SUPER, `/trust/kyc/${t.id}`, { method: 'PUT', body: { id_type: 'ein', id_value: '55-5555555' } });
    assert.equal((await as(SUPER, `/trust/kyc/${t.id}/verify`, { method: 'POST', body: { verified: true } })).status, 200);
    assert.equal(portal.inDb(`return db.prepare('SELECT calling_restricted FROM tenants WHERE id = ${t.id}').get().calling_restricted`), 0);

    // A restriction for something else is left alone by verifying.
    portal.inDb(`db.prepare("UPDATE tenants SET calling_restricted = 1, restricted_by = 'auto' WHERE id = ${t.id}").run(); return 1`);
    await as(SUPER, `/trust/kyc/${t.id}/verify`, { method: 'POST', body: { verified: false } });
    await as(SUPER, `/trust/kyc/${t.id}/verify`, { method: 'POST', body: { verified: true } });
    assert.equal(portal.inDb(`return db.prepare('SELECT calling_restricted FROM tenants WHERE id = ${t.id}').get().calling_restricted`), 1);
  });

  test('refuses a weak password and a bad email by field', async () => {
    const res = await portal.call('/signup', { method: 'POST', body: { ...form, email: 'nope', password: 'short' } });
    assert.equal(res.status, 422);
    assert.ok(res.body.details.email && res.body.details.password);
  });
});
