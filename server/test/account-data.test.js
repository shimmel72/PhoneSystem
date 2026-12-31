import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { startServer } from './helpers/server.js';

/**
 * Keeping and handing over an account's data.
 *
 *   - an account administrator downloads their account's data as a zip, staff
 *     with the commercial side can for any account in their book, and nobody
 *     else can; the zip carries no passwords, secrets or credentials;
 *   - the activity log is kept by age (seven years by default, never under
 *     six), and the size limit says so when it costs history inside that;
 *   - a password set from now on is at least twelve characters, and a shorter
 *     one already set still signs in.
 */

const SERVER = path.join(import.meta.dirname, '..');
const PASSWORD = 'test-password-1234';
const SHORT = 'short-pw'; // eight characters, set before the rule

/** The files in a zip, by name, as text. Reads the central directory. */
function unzip(buf) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'not a zip');
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(at), 0x02014b50);
    const method = buf.readUInt16LE(at + 10);
    const size = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const extra = buf.readUInt16LE(at + 30);
    const comment = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + nameLen).toString('utf8');
    const dataAt = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const packed = buf.subarray(dataAt, dataAt + size);
    out[name] = (method === 8 ? zlib.inflateRawSync(packed) : packed).toString('utf8');
    at += 46 + nameLen + extra + comment;
  }
  return out;
}

describe('an account’s data', () => {
  let dir;
  let dbPath;
  let auditFile;
  let proc;
  let BASE;
  const tokens = {};

  const api = async (p, { method = 'GET', body, token, raw = false } = {}) => {
    const res = await fetch(`${BASE}${p}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (raw) return { status: res.status, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()) };
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const inDb = (source, env = {}) => {
    const out = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `const { db, migrate } = await import('./src/db/index.js');
         const say = (v) => process.stdout.write('@@' + JSON.stringify(v ?? null));
         ${source}`],
      { cwd: SERVER, env: { ...process.env, DB_PATH: dbPath, AUDIT_LOG_FILE: auditFile, ...env }, encoding: 'utf8', stdio: 'pipe' },
    );
    const at = out.indexOf('@@');
    return at >= 0 ? JSON.parse(out.slice(at + 2)) : null;
  };

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-data-'));
    dbPath = path.join(dir, 'test.db');
    auditFile = path.join(dir, 'audit.log');
    inDb(`
      migrate();
      const bcrypt = (await import('bcryptjs')).default;
      const h = bcrypt.hashSync('${PASSWORD}', 4);
      const shortHash = bcrypt.hashSync('${SHORT}', 4);
      db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R1','r1'),(2,'R2','r2')").run();
      const staff = db.prepare('INSERT INTO staff (email,name,password_hash,role,reseller_id,can_price) VALUES (?,?,?,?,?,?)');
      staff.run('ops@x.com', 'Ops', h, 'super_admin', null, 0);
      staff.run('r1@x.com', 'R One', h, 'reseller_admin', 1, 0);
      staff.run('tech@x.com', 'Tech', h, 'reseller_tech', 1, 0);
      staff.run('r2@x.com', 'R Two', h, 'reseller_admin', 2, 0);
      db.prepare("INSERT INTO plans (id,reseller_id,name,monthly_price_cents,max_extensions) VALUES (1,1,'Std',2500,25)").run();
      db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,provisioning_token) VALUES (1,1,'Acme','acme','acme.example','prov-SECRET-token'),(2,1,'Other','other','other.example','')").run();
      const user = db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,account_kind,reseller_id,tenant_id,plan_id,mfa_secret)
                                VALUES (?,?,?,?,?,?,1,?,1,?)\`);
      user.run(10, 'admin@acme.example', 'Ada Admin', h, 'customer_admin', 'portal', 1, 'MFA-SECRET-VALUE');
      user.run(11, 'pat@acme.example', 'Pat Plain', shortHash, 'customer_user', 'phone', 1, '');
      user.run(20, 'admin@other.example', 'Oz Other', h, 'customer_admin', 'portal', 2, '');
      db.prepare("INSERT INTO extensions (id,tenant_id,user_id,number,display_name,status,voicemail_pin) VALUES (1,1,11,'1001','Pat','active','4321')").run();
      db.prepare(\`INSERT INTO devices (tenant_id,extension_id,user_id,label,sip_username,sip_password,status)
                  VALUES (1,1,11,'Desk','acme-desk','SIP-SECRET-PASS','active')\`).run();
      db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,status,monthly_price_cents,wholesale_price_cents) VALUES (1,1,'+13035550100','active',200,77)").run();
      db.prepare("INSERT INTO cdrs (tenant_id,uniqueid,calldate,src,dst,direction,line_extension) VALUES (1,'c-1','2026-12-01 10:00:00','12125551234','+13035550100','inbound','1001'),(2,'c-other','2026-12-01 10:00:00','1','2','inbound','')").run();
      const inv = db.prepare(\`INSERT INTO invoices (tenant_id,reseller_id,number,period_start,period_end,status,subtotal_cents,total_cents,due_date)
                               VALUES (1,1,'INV-1','2026-11-01','2026-12-01','open',2500,2500,'2026-12-20')\`).run().lastInsertRowid;
      db.prepare("INSERT INTO invoice_items (invoice_id,kind,description,quantity,unit_cents,amount_cents,wholesale_cents) VALUES (?,'plan','Std',1,2500,2500,1234)").run(inv);
      db.prepare("INSERT INTO payments (tenant_id,invoice_id,amount_cents,method) VALUES (1,?,1000,'check')").run(inv);
      db.prepare("INSERT INTO connections (tenant_id,provider,name,credential,settings) VALUES (1,'slack','#front-desk','SLACK-SECRET-ADDRESS','{\\"events\\":[\\"missed\\"]}'),(2,'slack','#theirs','x','{}')").run();
    `);
    proc = await startServer({
      cwd: SERVER,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        AUDIT_LOG_FILE: auditFile,
        JWT_SECRET: 'e'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        ASTERISK_DRIVER: 'mock',
        MFA_REQUIRED: 'false',
        LOGIN_ACCOUNT_RATE_LIMIT: '500',
        AUTH_RATE_LIMIT: '1000',
        AUTO_APPLY: 'off',
      },
    });
    BASE = proc.base;
    for (const [k, email] of [['ops', 'ops@x.com'], ['r1', 'r1@x.com'], ['tech', 'tech@x.com'], ['r2', 'r2@x.com'], ['admin', 'admin@acme.example'], ['other', 'admin@other.example']]) {
      const res = await api('/auth/login', { method: 'POST', body: { email, password: PASSWORD } });
      assert.equal(res.status, 200, `${email}: ${JSON.stringify(res.body)}`);
      tokens[k] = res.body.token;
    }
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // ------------------------------------------------------------- export ---

  test('an administrator downloads their account as a zip of plain files', async () => {
    const res = await api('/tenants/1/export.zip', { token: tokens.admin, raw: true });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/zip');
    assert.match(res.headers.get('content-disposition'), /attachment; filename="acme-data-\d{4}-\d{2}-\d{2}\.zip"/);
    const files = unzip(res.buf);
    assert.deepEqual(Object.keys(files).sort(), [
      'README.txt', 'account.json', 'activity-log.csv', 'call-records.csv', 'calling-browsers.csv', 'connected-people.csv', 'connected-services.csv', 'credits.csv', 'devices.csv',
      'directory-groups.csv', 'directory-people.csv', 'extensions.csv',
      'invoice-items.csv', 'invoices.csv', 'numbers.csv', 'payments.csv', 'shared-contacts.csv', 'sites.csv',
      'toll-free-forms.csv', 'users.csv',
    ]);
    assert.equal(JSON.parse(files['account.json']).name, 'Acme');
    assert.match(files['users.csv'], /admin@acme\.example/);
    assert.match(files['devices.csv'], /acme-desk/);
    assert.match(files['call-records.csv'], /c-1/);
    assert.doesNotMatch(files['call-records.csv'], /c-other/, 'another account’s call is in the export');
    assert.match(files['connected-services.csv'], /Slack,#front-desk,,missed,every number and line/);
    assert.doesNotMatch(files['connected-services.csv'], /#theirs/);
    // Who was matched to whom there, by hand (a CRM's owners, or a person in Teams), with nothing of another account.
    assert.match(files['connected-people.csv'], /^service,connection,user_id,email,matched_to/);
    assert.match(files['invoices.csv'], /INV-1/);
    assert.match(files['payments.csv'], /check/);
    assert.match(files['README.txt'], /Not included: passwords/);
  });

  test('its sites and what it answered for a toll-free number are in it, and nobody else’s', async () => {
    inDb(`
      const site = db.prepare("INSERT INTO sites (id,tenant_id,name,address,street,city,state,postal_code,caller_id) VALUES (?,?,?,?,'1 Main St','Akron','OH','44308',?)");
      site.run(1, 1, 'Akron', '1 Main St, Akron', '+13305550100');
      site.run(2, 2, 'Not theirs', '', '');
      db.prepare('UPDATE devices SET site_id = 1 WHERE tenant_id = 1').run();
      // One whose site belongs to somebody else, which no page can make.
      db.prepare('UPDATE users SET site_id = 2 WHERE id = 11').run();
      const did = db.prepare("INSERT INTO dids (reseller_id,tenant_id,e164,status,tollfree_status) VALUES (1,1,'+18885550123','active','pending')").run().lastInsertRowid;
      db.prepare("INSERT INTO sms_tollfree_forms (did_id,tenant_id,details,sent_at) VALUES (?,1,?,'2026-12-01 10:00:00')")
        .run(did, JSON.stringify({ business_name: 'Acme Ltd', opt_in_links: ['https://a.example', 'https://b.example'], provider_name: 'PLATFORM-WORDS' }));
    `);
    const files = unzip((await api('/tenants/1/export.zip', { token: tokens.admin, raw: true })).buf);
    assert.match(files['sites.csv'], /Akron,"1 Main St, Akron",1 Main St,,Akron,OH,44308,US,.*13305550100/);
    assert.match(files['devices.csv'], /acme-desk.*,Akron\r\n/);
    assert.match(files['toll-free-forms.csv'], /18885550123",pending,.*Acme Ltd.*https:\/\/a\.example https:\/\/b\.example/);
    assert.doesNotMatch(Object.values(files).join('\n'), /Not theirs|PLATFORM-WORDS/);
    inDb('db.prepare("UPDATE users SET site_id = NULL").run();');
  });

  test('how it set chat and who is available, and the browsers that place its calls, are in it, and no key', async () => {
    inDb(`
      const crypto = await import('node:crypto');
      const mark = (id) => crypto.createHash('sha256').update('calling-browser ' + db.prepare('SELECT password_hash FROM users WHERE id = ?').get(id).password_hash).digest('hex');
      db.prepare("UPDATE tenants SET chat_enabled = 1, chat_retention_days = 30, presence_enabled = 1, browser_calling = 1 WHERE id = 1").run();
      db.prepare('UPDATE users SET ring_notice = 1 WHERE id = 10').run();
      const b = db.prepare("INSERT INTO calling_browsers (tenant_id,user_id,name,token_hash,password_mark,made_by) VALUES (?,?,?,?,?,'Ada Admin')");
      b.run(1, 10, 'Chrome on Windows', 'BROWSER-KEY-HASH', mark(10));
      b.run(2, 20, 'Not theirs either', 'OTHER-KEY-HASH', mark(20));
    `);
    try {
      const files = unzip((await api('/tenants/1/export.zip', { token: tokens.admin, raw: true })).buf);
      const account = JSON.parse(files['account.json']);
      assert.deepEqual([account.chat_enabled, account.chat_retention_days, account.presence_enabled, account.browser_calling], [1, 30, 1, 1]);
      assert.ok(!('chat_allowed' in account) && !('chat_storage_mb' in account), 'what the platform set for it is its own');
      assert.match(files['users.csv'], /admin@acme\.example,Ada Admin,.*,1\r\n/);
      assert.match(files['calling-browsers.csv'], /Ada Admin,Chrome on Windows,Ada Admin,/);
      const all = Object.values(files).join('\n');
      assert.doesNotMatch(all, /BROWSER-KEY-HASH|OTHER-KEY-HASH|Not theirs either|password_mark/);
    } finally {
      inDb("db.prepare('DELETE FROM calling_browsers').run(); db.prepare('UPDATE users SET ring_notice = 0').run();");
    }
  });

  test('it carries no passwords, secrets, credentials or wholesale cost', async () => {
    const files = unzip((await api('/tenants/1/export.zip', { token: tokens.admin, raw: true })).buf);
    const all = Object.values(files).join('\n');
    for (const secret of ['SIP-SECRET-PASS', 'SLACK-SECRET-ADDRESS', 'MFA-SECRET-VALUE', 'prov-SECRET-token', '$2a$', '$2b$', '4321']) {
      assert.ok(!all.includes(secret), `${secret} is in the export`);
    }
    assert.doesNotMatch(files['numbers.csv'], /wholesale|\b77\b/);
    assert.doesNotMatch(files['invoice-items.csv'], /wholesale|1234/);
    assert.ok(!('provisioning_token' in JSON.parse(files['account.json'])));
    assert.ok(!('processor_customer_id' in JSON.parse(files['account.json'])));
  });

  test('provider-only figures and processor ids are taken out of the activity log and payments', async () => {
    inDb(`
      db.prepare("INSERT INTO audit_log (actor_email, tenant_id, action, detail) VALUES ('ops@x.com', 1, 'did.updated', ?)")
        .run(JSON.stringify({ label: 'Main line', wholesale_price_cents: 31337, nested: { processor_id: 'pi_ZZZ' } }));
      db.prepare("INSERT INTO payments (tenant_id,amount_cents,method,reference,processor_id) VALUES (1,500,'card','pi_SECRETPROC','pi_SECRETPROC'),(1,700,'check','Cheque 1042','')").run();
    `);
    const files = unzip((await api('/tenants/1/export.zip', { token: tokens.admin, raw: true })).buf);
    assert.doesNotMatch(files['activity-log.csv'], /31337|wholesale|pi_ZZZ/);
    assert.match(files['activity-log.csv'], /Main line/);
    assert.doesNotMatch(files['payments.csv'], /pi_SECRETPROC/);
    assert.match(files['payments.csv'], /Cheque 1042/);
  });

  test('a HEAD request builds nothing and records nothing', async () => {
    const before = inDb(`say(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'account.exported'").get().n);`);
    const res = await fetch(`${BASE}/tenants/1/export.zip`, { method: 'HEAD', headers: { authorization: `Bearer ${tokens.admin}` } });
    assert.equal(res.status, 405);
    assert.equal(inDb(`say(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'account.exported'").get().n);`), before);
  });

  test('the download is recorded', () => {
    const entry = inDb(`say(db.prepare("SELECT * FROM audit_log WHERE action = 'account.exported' ORDER BY id DESC LIMIT 1").get());`);
    assert.ok(entry);
    assert.equal(entry.tenant_id, 1);
    assert.equal(entry.actor_email, 'admin@acme.example');
  });

  test('staff can for an account in their book; nobody else can', async () => {
    assert.equal((await api('/tenants/1/export.zip', { token: tokens.ops, raw: true })).status, 200);
    assert.equal((await api('/tenants/1/export.zip', { token: tokens.r1, raw: true })).status, 200);
    assert.equal((await api('/tenants/1/export.zip', { token: tokens.r2, raw: true })).status, 404);
    assert.equal((await api('/tenants/1/export.zip', { token: tokens.other, raw: true })).status, 404);
    // A technician without the commercial side: the export has the invoices in it.
    assert.equal((await api('/tenants/1/export.zip', { token: tokens.tech, raw: true })).status, 403);
    const app = await api('/auth/mobile/login', { method: 'POST', body: { email: 'pat@acme.example', password: SHORT, install_id: 'pat' } });
    assert.equal(app.status, 200, JSON.stringify(app.body));
    assert.equal((await api('/tenants/1/export.zip', { token: app.body.token, raw: true })).status, 403);
    assert.equal((await api('/tenants/1/export.zip', { raw: true })).status, 401);
  });

  // ------------------------------------------------------------ passwords ---

  test('a password shorter than twelve characters is refused when set', async () => {
    const short = await api('/users', {
      method: 'POST', token: tokens.admin,
      body: { email: 'new@acme.example', name: 'New', password: 'elevenchars', role: 'customer_admin' },
    });
    assert.equal(short.status, 422, JSON.stringify(short.body));
    assert.match(JSON.stringify(short.body), /at least 12 characters/);
    // A new account's first login is not given a password nobody chose.
    const noPassword = await api('/tenants', { method: 'POST', token: tokens.r1, body: { name: 'Fresh Co', admin_email: 'owner@fresh.example' } });
    assert.equal(noPassword.status, 422, JSON.stringify(noPassword.body));
    assert.match(JSON.stringify(noPassword.body), /12 characters/);
    const change = await api('/auth/change-password', {
      method: 'POST', token: tokens.admin, body: { current_password: PASSWORD, new_password: 'only-11-chr' },
    });
    assert.ok([400, 422].includes(change.status), JSON.stringify(change.body));
  });

  test('a shorter password already set still signs in', async () => {
    const res = await api('/auth/mobile/login', { method: 'POST', body: { email: 'pat@acme.example', password: SHORT, install_id: 'pat-2' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  });

  // ---------------------------------------------------------- audit by age ---

  test('the activity log keeps seven years by default and never fewer than six', async () => {
    process.env.DB_PATH = dbPath;
    const { auditRetentionYears, auditCutoff } = await import('../src/lib/audit.js');
    assert.equal(auditRetentionYears({}), 7);
    assert.equal(auditRetentionYears({ AUDIT_LOG_RETENTION_YEARS: '' }), 7);
    assert.equal(auditRetentionYears({ AUDIT_LOG_RETENTION_YEARS: 'lots' }), 7);
    assert.equal(auditRetentionYears({ AUDIT_LOG_RETENTION_YEARS: '2' }), 6, 'raised to the HIPAA six years');
    assert.equal(auditRetentionYears({ AUDIT_LOG_RETENTION_YEARS: '10' }), 10);
    assert.equal(auditCutoff({}, new Date('2026-12-21T00:00:00Z')), '2019-12-21 00:00:00');
  });

  test('entries past the retention are removed from both copies, and it is recorded', () => {
    const out = inDb(`
      const fs = (await import('node:fs')).default;
      const file = process.env.AUDIT_LOG_FILE;
      const add = db.prepare("INSERT INTO audit_log (actor_email, action, created_at) VALUES ('old@x', 'old.thing', ?)");
      add.run('2010-01-01 00:00:00');
      add.run('2018-06-01 00:00:00');
      add.run('2025-01-01 00:00:00');
      const lines = [
        JSON.stringify({ at: '2010-01-01T00:00:00.000Z', action: 'old.thing' }),
        JSON.stringify({ at: '2025-01-01T00:00:00.000Z', action: 'kept.thing' }),
      ];
      fs.writeFileSync(file, lines.join('\\n') + '\\n' + fs.readFileSync(file, 'utf8'));
      const { expireAuditLog } = await import('./src/lib/audit.js');
      const r = await expireAuditLog({ now: new Date('2026-12-21T00:00:00Z'), force: true });
      say({ r,
        left: db.prepare("SELECT created_at FROM audit_log WHERE actor_email = 'old@x' ORDER BY created_at").all().map((x) => x.created_at),
        noted: db.prepare("SELECT detail FROM audit_log WHERE action = 'audit.expired'").all().length,
        file: fs.readFileSync(file, 'utf8') });
    `);
    assert.equal(out.r.tableRows, 2);
    assert.deepEqual(out.left, ['2025-01-01 00:00:00']);
    assert.equal(out.noted, 1);
    assert.ok(!out.file.includes('2010-01-01'), 'the old line is still in the file');
    assert.ok(out.file.includes('kept.thing'));
  });

  test('a file entry is judged by when it was written, and one that does not say is kept', () => {
    const out = inDb(`
      const fs = (await import('node:fs')).default;
      const file = process.env.AUDIT_LOG_FILE;
      fs.writeFileSync(file, [
        JSON.stringify({ at: '2011-01-01T00:00:00.000Z', action: 'old' }),
        JSON.stringify({ at: '2019-12-21 13:00:00', action: 'inside, written with a space' }),
        JSON.stringify({ action: 'no time', detail: { at: '2001-01-01T00:00:00Z' } }),
        'not json at all',
        JSON.stringify({ at: '2026-01-01T00:00:00.000Z', action: 'recent' }),
      ].join('\\n') + '\\n');
      const { expireAuditLog } = await import('./src/lib/audit.js');
      const r = await expireAuditLog({ now: new Date('2026-12-21T00:00:00Z'), force: true });
      say({ r, file: fs.readFileSync(file, 'utf8') });
    `);
    assert.equal(out.r.fileLines, 1);
    for (const kept of ['inside, written with a space', 'no time', 'not json at all', 'recent']) assert.ok(out.file.includes(kept), kept);
    assert.ok(!out.file.includes('"old"'));
  });

  test('the size limit says when it costs history inside the retention', () => {
    const out = inDb(`
      const { trimAuditLog, audit } = await import('./src/lib/audit.js');
      const fake = { user: { id: 1, email: 'filler@x', role: 'super_admin' }, ip: '127.0.0.1' };
      for (let i = 0; i < 200; i++) audit(fake, { action: 'filler.created', detail: { pad: 'y'.repeat(2000), i } });
      const r = trimAuditLog({ limit: 128 * 1024 });
      say({ r, note: db.prepare("SELECT detail FROM audit_log WHERE action = 'audit.trimmed' ORDER BY id DESC LIMIT 1").get() });
    `);
    assert.ok(out.r.tableRows > 0);
    assert.equal(out.r.insideRetention, true);
    assert.match(out.note.detail, /"inside_retention":true/);
  });
});
