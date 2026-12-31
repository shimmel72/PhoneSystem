import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { parseEnv } from '../../scripts/lib/load-env.mjs';
import { envProblems, looksLive, REQUIRED, stagingEnv } from '../../scripts/lib/staging.mjs';
import { providerReport } from '../src/lib/provider-report.js';
import { startServer } from './helpers/server.js';

/**
 * A restored backup made into a copy that can reach nobody
 * (scripts/staging.mjs, docs/staging.md): from every live setting there is,
 * and from a database with one of everything that reaches out.
 */

const ROOT = path.join(import.meta.dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'staging.mjs');
const URL_ = 'https://staging.example.com';
let dir;
let env;
let dbFile;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-staging-'));
  fs.mkdirSync(path.join(dir, 'server', 'data'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'bin'));
  dbFile = path.join(dir, 'server', 'data', 'phonesystem.db');
  const seed = { ...process.env, DB_PATH: dbFile };
  delete seed.NODE_PATH;
  execFileSync(process.execPath, ['src/db/seed.js', '--force'], { cwd: path.join(ROOT, 'server'), env: seed, stdio: 'ignore' });
  const db = new Database(dbFile);
  const tenant = db.prepare("SELECT id FROM tenants LIMIT 1").get().id;
  db.prepare("INSERT INTO webhook_endpoints (tenant_id, url, secret, events) VALUES (?, 'https://customer.example/hook', 'enc:v1:x', 'call.completed')").run(tenant);
  db.prepare("INSERT INTO tenant_sso (tenant_id, client_secret, enabled, provider, idp_metadata_url) VALUES (?, 'enc:v1:x', 1, 'saml', 'https://idp.customer.example/metadata')").run(tenant);
  // A customer's staff directory, switched on, with a token its Entra ID holds; and one revoked, to be left as it is.
  db.prepare('INSERT INTO scim_settings (tenant_id, enabled) VALUES (?, 1)').run(tenant);
  db.prepare("INSERT INTO scim_tokens (tenant_id, name, prefix, token_hash) VALUES (?, 'Entra', 'live1', 'x'), (?, 'Old', 'old1', 'y')").run(tenant, tenant);
  db.prepare("UPDATE scim_tokens SET revoked_at = '2026-01-01 00:00:00', revoked_by = 'admin' WHERE prefix = 'old1'").run();
  db.prepare("INSERT INTO connector_apps (provider, enabled, client_id, client_secret) VALUES ('slack', 1, 'c', 'enc:v1:x')").run();
  const slack = db.prepare("INSERT INTO connections (tenant_id, provider, name, credential) VALUES (?, 'slack', '#front-desk', 'enc:v1:x')").run(tenant).lastInsertRowid;
  db.prepare("INSERT INTO connector_jobs (connection_id, tenant_id, kind, dedupe) VALUES (?, ?, 'missed', 'x')").run(slack, tenant);
  // A CRM being connected, with what it answered, and a browser that places somebody's calls.
  const admin = db.prepare("SELECT id FROM users WHERE tenant_id = ? ORDER BY id LIMIT 1").get(tenant).id;
  db.prepare("INSERT INTO connector_logins (key_hash, provider, tenant_id, user_id, expires_at, answer) VALUES ('x', 'hubspot', ?, ?, ?, 'enc:v1:x')").run(tenant, admin, Date.now() + 600_000);
  db.prepare("INSERT INTO calling_browsers (tenant_id, user_id, name, token_hash, password_mark) VALUES (?, ?, 'Chrome', 'x', 'x')").run(tenant, admin);
  // The customer's Microsoft 365 for "In a call" in Teams, its Salesforce, the
  // registrations both are made with, a Salesforce sign-in half made with its
  // proof key, and somebody's own calendar with its keys.
  db.prepare("INSERT INTO connector_apps (provider, enabled, client_id, client_secret) VALUES ('microsoft', 1, 'c', 'enc:v1:x'), ('salesforce', 1, 'c', 'enc:v1:x'), ('google_calendar', 1, 'c', 'enc:v1:x'), ('microsoft_calendar', 1, 'c', 'enc:v1:x')").run();
  db.prepare("INSERT INTO connections (tenant_id, provider, name, credential) VALUES (?, 'microsoft', 'In a call', 'enc:v1:x'), (?, 'salesforce', 'Acme', 'enc:v1:x')").run(tenant, tenant);
  db.prepare("INSERT INTO connector_logins (key_hash, provider, tenant_id, user_id, expires_at, verifier) VALUES ('y', 'salesforce', ?, ?, ?, 'enc:v1:x')").run(tenant, admin, Date.now() + 600_000);
  db.prepare("INSERT INTO calendar_connections (tenant_id, user_id, provider, credential) VALUES (?, ?, 'google_calendar', 'enc:v1:x')").run(tenant, admin);
  db.prepare("INSERT INTO calling_browser_codes (tenant_id, user_id, code_hash, password_mark, expires_at) VALUES (?, ?, 'x', 'x', datetime('now', '+10 minutes'))").run(tenant, admin);
  db.prepare("INSERT INTO redirect_accounts (vendor, access_key_id) VALUES ('yealink', 'K')").run();
  // The two makers whose account is the platform's own, and a phone still to be taken off one.
  db.prepare("INSERT INTO redirect_accounts (vendor, access_key_id, access_key, login_name, login_secret) VALUES ('polycom', 'K', 'enc:v1:x', 'Company', ''), ('grandstream', 'K', 'enc:v1:x', 'user', 'enc:v1:x')").run();
  db.prepare("INSERT INTO redirect_orphans (tenant_id, vendor, mac) SELECT min(id), 'grandstream', '000b82aabbcc' FROM tenants").run();
  db.prepare("UPDATE tenants SET autopay = 1, poly_profile = 'Office phones', poly_profile_login = 'prov-x' WHERE id = ?").run(tenant);
  db.prepare("INSERT INTO platform_settings (key, value) VALUES ('log_shipping', '{\"on\":true}'), ('log_shipping_secret', 'enc:v1:x')").run();
  db.prepare("INSERT INTO platform_settings (key, value) VALUES ('probe_outside_did', '1'), ('probe_remote_from', '203.0.113.9'), ('probe_remote_word', 'x')").run();
  db.prepare("INSERT INTO setup_codes (tenant_id, device_id, code_hash, expires_at) SELECT tenant_id, id, 'x', datetime('now', '+1 hour') FROM devices LIMIT 1").run();
  assert.ok(db.prepare("SELECT count(*) AS n FROM trunks WHERE password != ''").get().n);
  db.close();
  // systemd: nothing is running, and it is told to read its files again.
  fs.writeFileSync(path.join(dir, 'bin', 'systemctl'), `#!/bin/sh\necho "$*" >> '${dir}/systemctl'\nif [ "$1" = is-active ] && [ "$2" = "$(cat '${dir}/running' 2>/dev/null)" ]; then echo active; exit 0; fi\n[ "$1" = is-active ] && { echo inactive; exit 3; }\nexit 0\n`, { mode: 0o755 });
  // Every setting the portal knows, with something in it: what a real one could hold at the most.
  const example = fs.readFileSync(path.join(ROOT, 'server', '.env.example'), 'utf8');
  const every = [...new Set([...example.matchAll(/^#?([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]))];
  assert.ok(every.length > 150);
  const live = {
    DB_PATH: './data/phonesystem.db', PUBLIC_BASE_URL: 'https://portal.example.com', ASTERISK_DRIVER: 'ami', NODE_ENV: 'production', DEMO_MODE: 'false',
    PORT: '4000', SECRET_KEY: 'k'.repeat(40), PLATFORM_NAME: 'Cloud Pathway',
  };
  fs.writeFileSync(path.join(dir, 'server', '.env'), every.map((k) => `${k}=${live[k] ?? (/_PROVIDER$|_DRIVER$/.test(k) ? 'telnyx' : `live-${k}`)}`).join('\n'));
  env = { ...process.env, STAGING_APP: dir, STAGING_UNITS: path.join(dir, 'units'), PATH: `${dir}/bin:${process.env.PATH}` };
  delete env.NODE_PATH;
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const run = (args, running = '') => {
  fs.writeFileSync(path.join(dir, 'running'), running);
  return spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: 'utf8' });
};
const settings = () => parseEnv(fs.readFileSync(path.join(dir, 'server', '.env'), 'utf8'));

test('a restored backup is not safe, and it is said', () => {
  const r = run(['check']);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /NOT SAFE/);
  for (const line of [/TELNYX_API_KEY is set/, /MAIL_DRIVER has to be file/, /trunk\(s\) with a carrier login/, /webhook\(s\)/, /3 phone maker account\(s\)/, /connected service\(s\)/, /code\(s\) for setting up a softphone/, /test calls are connected/, /can reach the internet/, /1 staff-directory token\(s\)/, /1 staff directory\(ies\) switched on/, /1 company sign-in\(s\) that fetch/]) assert.match(r.stdout, line);
  assert.doesNotMatch(r.stdout, /live-TELNYX_API_KEY/, 'names, not values');
});

test('it changes nothing without being told that this is the copy, on the live address, or where the portal runs', () => {
  const file = path.join(dir, 'server', '.env');
  const was = fs.readFileSync(file, 'utf8');
  for (const [args, running, why] of [
    [['--url', URL_], '', /--this-is-a-copy/],
    [['--url', 'https://portal.example.com', '--this-is-a-copy'], '', /live portal's own address/],
    [['--url', URL_, '--this-is-a-copy'], 'phonesystem.service', /phonesystem\.service is running/],
    [['--url', URL_, '--this-is-a-copy'], 'asterisk.service', /asterisk\.service is running/],
    [['--this-is-a-copy'], '', /--url/],
  ]) {
    const r = run(['prepare', ...args], running);
    assert.equal(r.status, 1);
    assert.match(r.stderr, why);
    assert.match(r.stderr, /Nothing was changed/);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), was);
  const certificates = path.join(dir, 'letsencrypt');
  fs.mkdirSync(path.join(certificates, 'portal.example.com'), { recursive: true });
  assert.match(looksLive({ env: parseEnv(was), url: URL_, certificates }), /it is the live server/);
});

test('disarmed: no live setting is left, whatever it was, and nothing in the database reaches out', () => {
  fs.writeFileSync(path.join(dir, 'server', '.env.from-backup-2026'), 'TELNYX_API_KEY=x');
  const r = run(['prepare', '--url', URL_, '--this-is-a-copy']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Safe\./);
  assert.doesNotMatch(r.stdout, /live-/);
  assert.equal(fs.existsSync(path.join(dir, 'server', '.env.from-backup-2026')), false);
  const now = settings();
  for (const secret of ['TELNYX_API_KEY', 'SMTP_PASSWORD', 'AWS_SECRET_ACCESS_KEY', 'AMI_PASSWORD', 'APNS_KEY', 'ALERT_WEBHOOK_URL', 'ALERT_SMS', 'ALERT_EMAIL', 'BACKUP_OFFSITE_RSYNC', 'WATCHDOG_PING_URL', 'POLY_ZTP_BASE_URL', 'GRANDSTREAM_GDMS_BASE_URL']) {
    assert.equal(now[secret], undefined, secret);
  }
  assert.notEqual(now.JWT_SECRET, 'live-JWT_SECRET');
  assert.equal(now.SECRET_KEY, 'k'.repeat(40), 'the key to its own data stays');
  assert.equal(now.PLATFORM_NAME, 'Cloud Pathway');
  assert.equal(now.PUBLIC_BASE_URL, URL_);
  // The portal's own account of itself agrees.
  assert.deepEqual(providerReport(now).providers.filter((p) => p.state === 'live').map((p) => p.key), []);
  const db = new Database(dbFile, { readonly: true });
  assert.equal(db.prepare("SELECT count(*) AS n FROM trunks WHERE password != '' OR status != 'disabled'").get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM webhook_endpoints WHERE enabled = 1').get().n, 0);
  for (const table of ['redirect_accounts', 'redirect_orphans']) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, table);
  assert.equal(db.prepare("SELECT count(*) AS n FROM tenants WHERE autopay = 1 OR poly_profile != '' OR poly_profile_login != ''").get().n, 0);
  assert.equal(db.prepare("SELECT (SELECT count(*) FROM connections) + (SELECT count(*) FROM connector_jobs) + (SELECT count(*) FROM connector_apps WHERE enabled = 1 OR client_secret != '') AS n").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM platform_settings WHERE key LIKE 'log_shipping%' OR key LIKE 'probe_%'").get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM setup_codes').get().n, 0);
  for (const table of ['connector_logins', 'calendar_connections', 'calling_browsers', 'calling_browser_codes']) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, table);
  assert.equal(db.prepare('SELECT count(*) AS n FROM scim_tokens WHERE revoked_at IS NULL').get().n, 0);
  assert.equal(db.prepare("SELECT revoked_by FROM scim_tokens WHERE prefix = 'old1'").get().revoked_by, 'admin', 'a token already revoked is left as it was');
  assert.equal(db.prepare('SELECT count(*) AS n FROM scim_settings WHERE enabled = 1').get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM tenant_sso WHERE enabled = 1 OR client_secret != '' OR idp_metadata_url != ''").get().n, 0);
  assert.ok(db.prepare('SELECT count(*) AS n FROM tenants').get().n, 'the customers are still there');
  db.close();
  for (const d of ['phonesystem.service.d', 'phonesystem-.service.d']) {
    assert.match(fs.readFileSync(path.join(dir, 'units', d, 'staging.conf'), 'utf8'), /^IPAddressDeny=any\nIPAddressAllow=localhost$/m);
  }
  assert.match(fs.readFileSync(path.join(dir, 'systemctl'), 'utf8'), /daemon-reload/);
  assert.equal(run(['check']).status, 0);
  assert.equal(run(['prepare', '--url', URL_, '--this-is-a-copy']).status, 0, 'and again');
});

test('the portal starts on it, says it is a copy on the sign-in page, and has no carrier', async () => {
  const child = { ...env, ...settings(), DB_PATH: dbFile, MAIL_OUTBOX: path.join(dir, 'outbox'), AUDIT_LOG_FILE: 'off', RECORDINGS_DIR: dir, VOICEMAIL_DIR: dir, FAX_DIR: dir };
  delete child.PORT;
  const server = await startServer({ cwd: path.join(ROOT, 'server'), env: child });
  try {
    const notices = await (await fetch(`${server.base}/notices`)).json();
    assert.match(notices.data[0].message, /copy for testing/);
    const health = await (await fetch(`${server.base}/health`)).json();
    assert.equal(health.asterisk_driver, 'mock');
    assert.equal(health.providers.telnyx_key, 'missing');
  } finally {
    server.stop();
  }
});

test('a live setting put back, or one nobody has heard of, is found', () => {
  const good = parseEnv(stagingEnv({}, URL_).text);
  assert.deepEqual(envProblems(good), []);
  assert.equal(envProblems({ ...good, NEXT_YEARS_API_KEY: 'x' }).length, 1);
  for (const k of Object.keys(REQUIRED)) assert.equal(envProblems({ ...good, [k]: 'something' }).length, 1, k);
  assert.equal(envProblems({ ...good, ALERT_EMAIL: '' }).length, 0, 'a line left empty is nothing');
});

test('a staff-directory token, a directory, a metadata address, a calendar or Microsoft 365 put back on the copy is found', () => {
  for (const [arm, disarm, line] of [
    ["UPDATE scim_tokens SET revoked_at = NULL WHERE prefix = 'live1'", "UPDATE scim_tokens SET revoked_at = datetime('now') WHERE prefix = 'live1'", /1 staff-directory token\(s\)/],
    ['UPDATE scim_settings SET enabled = 1', 'UPDATE scim_settings SET enabled = 0', /1 staff directory\(ies\) switched on/],
    ["UPDATE tenant_sso SET idp_metadata_url = 'https://idp.customer.example/metadata'", "UPDATE tenant_sso SET idp_metadata_url = ''", /1 company sign-in\(s\) that fetch/],
    // And from the Teams and calendar side: somebody's own calendar, the customer's Microsoft 365.
    ["INSERT INTO calendar_connections (tenant_id, user_id, provider, credential) SELECT tenant_id, id, 'microsoft_calendar', 'enc:v1:x' FROM users WHERE tenant_id IS NOT NULL LIMIT 1",
      'DELETE FROM calendar_connections', /1 calendar\(s\) people connected/],
    ["INSERT INTO connections (tenant_id, provider, name, credential) SELECT id, 'microsoft', 'In a call', 'enc:v1:x' FROM tenants LIMIT 1", 'DELETE FROM connections', /1 connected service\(s\)/],
  ]) {
    const db = new Database(dbFile);
    db.prepare(arm).run();
    db.close();
    const r = run(['check']);
    const again = new Database(dbFile);
    again.prepare(disarm).run();
    again.close();
    assert.equal(r.status, 1, arm);
    assert.match(r.stdout, line);
  }
  assert.equal(run(['check']).status, 0);
});
