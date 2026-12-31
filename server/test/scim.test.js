import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADMIN, demoPortal } from './helpers/demo.js';
import zlib from 'node:zlib';
import { allMail } from './helpers/mail.js';

/**
 * The staff directory, asked the way Microsoft Entra ID and Okta ask: the
 * request bodies of their documentation, replayed against the running server
 * as sequences -- search, create, the same again, change, switch off, switch
 * on, delete, gone -- and what each did to the logins, the phones and the
 * switch's configuration.
 *
 * Stand-ins only: no real directory is connected. The tokens are made here.
 * Billing and phone service are in scim-billing.test.js.
 */

const BASE = 'https://portal.example.com';
const SCIM = 'application/scim+json';
let portal;
let spool;
let mailDir;
let acme; // tenant 1
let sunrise; // tenant 2
let lakeshore; // tenant 4
let vertexOff; // tenant 3, set up and switched off

before(async () => {
  spool = fs.mkdtempSync(path.join(os.tmpdir(), 'scim-vm-'));
  mailDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scim-mail-'));
  portal = await demoPortal({
    prefix: 'scim-',
    env: { VOICEMAIL_DIR: spool, MAIL_DRIVER: 'file', MAIL_OUTBOX: mailDir, PUBLIC_BASE_URL: BASE, DIRECTORY_SWEEP_MS: '1500', SCIM_RATE_LIMIT: '100000' },
  });
  acme = setUp(1, 'Entra provisioning');
  sunrise = setUp(2, 'Okta');
  lakeshore = setUp(4, 'Entra');
  vertexOff = setUp(3, 'Off', 0);
});
after(() => {
  portal?.stop();
  for (const dir of [spool, mailDir]) fs.rmSync(dir, { recursive: true, force: true });
});

/** A directory for the account, on or off, and a token for it. */
function setUp(tenant, name, enabled = 1) {
  return portal.inDb(`
    const d = await import('./src/services/directory.js');
    db.prepare('INSERT OR REPLACE INTO scim_settings (tenant_id, enabled) VALUES (?, ?)').run(${tenant}, ${enabled});
    return d.createToken({ tenantId: ${tenant}, name: ${JSON.stringify(name)}, by: 'test' }).token;`);
}

async function scim(token, p, { method = 'GET', body, raw, headers = {} } = {}) {
  const res = await fetch(`${portal.origin}/scim/v2${p}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined || raw !== undefined ? { 'content-type': SCIM } : {}),
      ...headers,
    },
    body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, body: json, text, headers: res.headers };
}

const q = (s) => encodeURIComponent(s);

/** The files of a zip, by its central directory, as account-data.test.js reads them. */
function unzip(buf) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(at + 10);
    const size = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + nameLen).toString('utf8');
    const dataAt = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const packed = buf.subarray(dataAt, dataAt + size);
    out[name] = (method === 8 ? zlib.inflateRawSync(packed) : packed).toString('utf8');
    at += 46 + nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return out;
}
const user = (email) => portal.inDb(`return db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(${JSON.stringify(email)})`);
const person = (email) =>
  portal.inDb(`return db.prepare("SELECT p.* FROM scim_people p JOIN users u ON u.id = p.user_id WHERE lower(u.email) = lower(?) ORDER BY p.id DESC").get(${JSON.stringify(email)})`);
const devicesOf = (userId) => portal.inDb(`return db.prepare('SELECT d.label, d.kind, d.status, d.disabled_by FROM devices d JOIN extensions e ON e.id = d.extension_id WHERE e.user_id = ${userId} ORDER BY d.id').all()`);
const config = (t = 1) => portal.inDb(`const a = await import('./src/services/asterisk.js'); return { pjsip: a.renderPjsipConf(${t}), plan: a.renderDialplan(${t}) }`);
const clean = (text) => text.replace(/^;.*\d{4}-\d\d-\d\d.*$/gm, '');
const find = async (token, email) => (await scim(token, `/Users?filter=${q(`userName eq "${email}"`)}`)).body.Resources[0];

// The request bodies from Microsoft's page on building a SCIM endpoint, and Okta's.
const entraCreate = (email, extra = {}) => ({
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:User', 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User'],
  externalId: email.split('@')[0],
  userName: email,
  active: true,
  emails: [{ primary: true, type: 'work', value: email }],
  meta: { resourceType: 'User' },
  name: { formatted: 'givenName familyName', familyName: 'familyName', givenName: 'givenName' },
  roles: [{ primary: 'False', type: 'WindowsAzureActiveDirectoryRole', value: 'customer_admin' }],
  'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User': { department: 'Sales', employeeNumber: '701984' },
  ...extra,
});
const oktaCreate = (email) => ({
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
  userName: email,
  name: { givenName: 'Okta', familyName: 'Person' },
  emails: [{ primary: true, value: email, type: 'work' }],
  displayName: 'Okta Person',
  locale: 'en-US',
  externalId: '00ujl29u0le5T6Aj10h7',
  groups: [],
  password: 'Okta-Placeholder-1!x',
  active: true,
});

describe('off until it is set up, and the same refusal whatever is wrong', () => {
  test('a fresh database has no directory anywhere, and nothing answers without a token', async () => {
    const fresh = portal.inDb("return db.prepare('SELECT tenant_id, enabled FROM scim_settings ORDER BY tenant_id').all()");
    // Only the four this suite made.
    assert.deepEqual(fresh.map((r) => r.tenant_id), [1, 2, 3, 4]);
    const none = await scim(null, '/Users');
    assert.equal(none.status, 401);
    assert.match(none.headers.get('content-type'), /application\/scim\+json/);
    assert.deepEqual(none.body.schemas, ['urn:ietf:params:scim:api:messages:2.0:Error']);
    assert.equal(none.body.status, '401');
  });

  test('a token that is wrong, revoked, of an account whose directory is off, or cancelled, all get the same 401', async () => {
    const revoked = setUp(5, 'to revoke');
    portal.inDb("db.prepare(\"UPDATE scim_tokens SET revoked_at = datetime('now') WHERE name = 'to revoke'\").run()");
    const cancelled = setUp(6, 'cancelled');
    portal.inDb("db.prepare(\"UPDATE tenants SET status = 'cancelled' WHERE id = 6\").run()");
    const bodies = new Set();
    for (const token of [`${acme.slice(0, -2)}xx`, 'scim_abcdefgh_' + 'a'.repeat(43), 'psk_abcdefgh_' + 'a'.repeat(43), revoked, vertexOff, cancelled, 'Bearer']) {
      const res = await scim(token, '/Users');
      assert.equal(res.status, 401, token);
      bodies.add(res.text);
    }
    assert.equal(bodies.size, 1, 'the refusals differ, so they say which tokens exist');
    // A sign-in to the portal, an administrator's or the operator's, is not a directory.
    for (const who of [ADMIN, 'super@platform.demo.com']) {
      const res = await scim(await portal.login(who), '/Users');
      assert.equal(res.status, 401, who);
      assert.equal(res.text, [...bodies][0]);
    }
  });

  test('the operator closing the directory stops every token, and switches nobody off', async () => {
    portal.inDb("db.prepare(\"INSERT OR REPLACE INTO platform_settings (key, value) VALUES ('directory_access', 'off')\").run()");
    assert.equal((await scim(acme, '/Users')).status, 401);
    portal.inDb("db.prepare(\"UPDATE platform_settings SET value = 'chosen' WHERE key = 'directory_access'\").run()");
    assert.equal((await scim(acme, '/Users')).status, 401);
    portal.inDb("db.prepare('UPDATE tenants SET directory_allowed = 1 WHERE id IN (1, 2, 4)').run()");
    assert.equal((await scim(acme, '/Users')).status, 200);
    portal.inDb("db.prepare(\"DELETE FROM platform_settings WHERE key = 'directory_access'\").run()");
    assert.equal(user('user@acme.demo.com').status, 'active');
  });

  test('what it offers, in SCIM’s own words', async () => {
    const config = await scim(acme, '/ServiceProviderConfig');
    assert.equal(config.status, 200);
    assert.equal(config.body.patch.supported, true);
    assert.equal(config.body.bulk.supported, false);
    assert.equal(config.body.filter.maxResults, 200);
    assert.equal(config.body.authenticationSchemes[0].type, 'oauthbearertoken');
    const types = await scim(acme, '/ResourceTypes');
    assert.deepEqual(types.body.Resources.map((r) => r.id), ['User', 'Group']);
    const schemas = await scim(acme, '/Schemas');
    const user = schemas.body.Resources.find((s) => s.name === 'User');
    // Nothing the directory sends that is not kept is offered.
    for (const missing of ['password', 'addresses', 'phoneNumbers', 'photos', 'roles', 'entitlements']) {
      assert.ok(!user.attributes.some((a) => a.name === missing), missing);
    }
    for (const p of ['/Bulk', '/Me', '/.search']) assert.equal((await scim(acme, p, { method: 'POST', body: {} })).status, 501, p);
  });
});

describe('Entra: search, create, the same again, change, off, on, delete, gone', () => {
  const email = 'jordan.reyes@acme.example';
  let id;

  test('a search that finds nobody is a 200 with nothing in it', async () => {
    const res = await scim(acme, `/Users?filter=${q(`userName eq "${email}"`)}`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.Resources, []);
    assert.equal(res.body.totalResults, 0);
  });

  test('a person is made: an ordinary login, never an administrator, and told by email at an address of the account’s', async () => {
    const res = await scim(acme, '/Users', { method: 'POST', body: entraCreate(email) });
    assert.equal(res.status, 201, res.text);
    id = res.body.id;
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.equal(res.headers.get('location'), `${BASE}/scim/v2/Users/${id}`);
    assert.equal(res.body.userName, email);
    assert.equal(res.body.active, true);
    assert.equal(res.body['urn:ietf:params:scim:schemas:extension:enterprise:2.0:User'].employeeNumber, '701984');
    const u = user(email);
    assert.equal(u.role, 'customer_user', 'the directory made an administrator');
    assert.equal(u.account_kind, 'phone');
    assert.equal(u.plan_id, null, 'a login only costs nothing');
    assert.equal(u.status, 'active');
    assert.equal(u.tenant_id, 1);
    assert.ok(['filed', 'sent'].includes(u.welcome_status), u.welcome_status);
    assert.ok(allMail(mailDir).some((m) => m.headers.to?.includes(email)));
  });

  test('the same person again is a 409, and Entra finds them by userName, in any capitals', async () => {
    const again = await scim(acme, '/Users', { method: 'POST', body: entraCreate(email) });
    assert.equal(again.status, 409);
    assert.equal(again.body.scimType, 'uniqueness');
    const found = await scim(acme, `/Users?filter=${q(`userName eq "${email.toUpperCase()}"`)}`);
    assert.equal(found.body.totalResults, 1);
    assert.equal(found.body.Resources[0].id, id);
    const byMail = await scim(acme, `/Users?filter=${q(`emails[type eq "work"].value eq "${email}"`)}`);
    assert.equal(byMail.body.Resources[0].id, id);
    const byExt = await scim(acme, `/Users?filter=${q('externalId eq "jordan.reyes"')}`);
    assert.equal(byExt.body.Resources[0].id, id);
  });

  test('a change in the newer dialect and in the older one, both read the same way', async () => {
    const newer = await scim(acme, `/Users/${id}`, {
      method: 'PATCH',
      body: {
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [
          { op: 'replace', path: 'displayName', value: 'Jordan Reyes' },
          { op: 'Add', path: 'title', value: 'Buyer' },
          { op: 'replace', path: 'name.givenName', value: 'Jordan' },
          { op: 'replace', path: 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department', value: 'Purchasing' },
        ],
      },
    });
    assert.equal(newer.status, 200, newer.text);
    assert.equal(newer.body.displayName, 'Jordan Reyes');
    assert.equal(newer.body.title, 'Buyer');
    const older = await scim(acme, `/Users/${id}`, {
      method: 'PATCH',
      body: { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'Replace', value: { displayName: 'J. Reyes', 'name.familyName': 'Reyes', title: 'Senior buyer' } }] },
    });
    assert.equal(older.status, 200, older.text);
    assert.equal(older.body.displayName, 'J. Reyes');
    assert.equal(older.body.name.familyName, 'Reyes');
    assert.equal(user(email).name, 'J. Reyes');
    assert.equal(user(email).job_title, 'Senior buyer');
    assert.match(older.body.meta.version, /^W\/"\d+"$/);
  });

  test('If-Match on a version that is not ours is a 412 and changes nothing', async () => {
    const res = await scim(acme, `/Users/${id}`, { method: 'PATCH', headers: { 'if-match': 'W/"999"' }, body: { Operations: [{ op: 'replace', path: 'displayName', value: 'Nope' }] } });
    assert.equal(res.status, 412);
    assert.equal(user(email).name, 'J. Reyes');
  });

  test('off, as Entra says it ("False"), and on again', async () => {
    const off = await scim(acme, `/Users/${id}`, { method: 'PATCH', body: { Operations: [{ op: 'Replace', path: 'active', value: 'False' }] } });
    assert.equal(off.status, 200, off.text);
    assert.equal(off.body.active, false);
    assert.equal(user(email).status, 'disabled');
    const on = await scim(acme, `/Users/${id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', value: { active: true } }] } });
    assert.equal(on.body.active, true);
    assert.equal(user(email).status, 'active');
  });

  test('a delete switches the login off and leaves it there; the person is then gone to the directory', async () => {
    const del = await scim(acme, `/Users/${id}`, { method: 'DELETE' });
    assert.equal(del.status, 204);
    assert.equal((await scim(acme, `/Users/${id}`)).status, 404);
    assert.equal((await scim(acme, `/Users/${id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', path: 'active', value: true }] } })).status, 404);
    const u = user(email);
    assert.ok(u, 'the directory deleted a login');
    assert.equal(u.status, 'disabled');
    assert.equal(person(email).state, 'removed');
    assert.equal((await scim(acme, `/Users?filter=${q(`userName eq "${email}"`)}`)).body.totalResults, 0);
  });

  test('sent again after its delete, the same login comes back under a new id', async () => {
    const res = await scim(acme, '/Users', { method: 'POST', body: entraCreate(email) });
    assert.equal(res.status, 201, res.text);
    assert.notEqual(res.body.id, id);
    assert.equal(user(email).status, 'active');
    assert.equal(portal.inDb(`return db.prepare('SELECT count(*) n FROM users WHERE lower(email) = lower(?)').get(${JSON.stringify(email)}).n`), 1);
  });

  test('every change is in the activity log as the directory, by its token’s name', async () => {
    const { body } = await portal.call('/system/audit?limit=300', { token: await portal.login(ADMIN) });
    const mine = body.data.filter((a) => a.action.startsWith('directory.'));
    assert.ok(mine.length >= 5);
    assert.ok(mine.every((a) => a.actor_email === 'directory (Entra provisioning)' && a.actor_role === 'directory'));
    assert.ok(mine.some((a) => a.action === 'directory.person_created'));
    assert.ok(mine.some((a) => a.action === 'directory.person_switched_off'));
  });
});

describe('Okta: a whole person by PUT, with the password it sends', () => {
  const email = 'okta.person@sunrise.example';
  let id;

  test('made, with the password nowhere', async () => {
    const res = await scim(sunrise, '/Users', { method: 'POST', body: oktaCreate(email) });
    assert.equal(res.status, 201, res.text);
    id = res.body.id;
    const everywhere = JSON.stringify(portal.inDb(`return {
      users: db.prepare('SELECT * FROM users WHERE tenant_id = 2').all(),
      people: db.prepare('SELECT * FROM scim_people').all(),
      log: db.prepare('SELECT * FROM scim_log').all(),
      audit: db.prepare('SELECT * FROM audit_log').all() }`));
    assert.ok(!everywhere.includes('Okta-Placeholder'), 'the password Okta sent was kept');
    assert.ok(!fs.readFileSync(path.join(portal.dir, 'audit.log'), 'utf8').includes('Okta-Placeholder'));
  });

  test('a PUT without active leaves them on; with active false switches them off', async () => {
    const { active, ...rest } = oktaCreate(email);
    const put = await scim(sunrise, `/Users/${id}`, { method: 'PUT', body: { ...rest, displayName: 'Okta P. Person' } });
    assert.equal(put.status, 200, put.text);
    assert.equal(user(email).status, 'active');
    assert.equal(user(email).name, 'Okta P. Person');
    const off = await scim(sunrise, `/Users/${id}`, { method: 'PUT', body: { ...rest, active: false } });
    assert.equal(off.status, 200);
    assert.equal(user(email).status, 'disabled');
    const on = await scim(sunrise, `/Users/${id}`, { method: 'PATCH', body: { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', value: { active: true } }] } });
    assert.equal(on.status, 200);
    assert.equal(user(email).status, 'active');
  });
});

describe('nonsense changes nothing', () => {
  const email = 'kwame.okoro.1008@acme.example';

  test('bodies that are not changes are refused, each with a reason, and the person is as they were', async () => {
    const before = user(email);
    const p = await find(acme, email);
    const tries = [
      [{ }, 'invalidSyntax'],
      [{ Operations: [] }, 'invalidSyntax'],
      [{ Operations: [{ op: 'frobnicate', path: 'active', value: false }] }, 'invalidSyntax'],
      [{ Operations: [{ op: 'replace', path: 'active', value: 'maybe' }] }, 'invalidValue'],
      [{ Operations: [{ op: 'remove', path: 'active' }] }, 'mutability'],
      [{ Operations: [{ op: 'remove', path: 'userName' }] }, 'mutability'],
      [{ Operations: [{ op: 'replace', path: 'displayName', value: 'Changed' }, { op: 'replace', path: 'active', value: 'nope' }] }, 'invalidValue'],
      [{ Operations: Array.from({ length: 101 }, () => ({ op: 'replace', path: 'title', value: 'x' })) }, 'tooMany'],
    ];
    for (const [body, scimType] of tries) {
      const res = await scim(acme, `/Users/${p.id}`, { method: 'PATCH', body });
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
      assert.equal(res.body.scimType, scimType, JSON.stringify(body).slice(0, 80));
    }
    assert.equal((await scim(acme, '/Users', { method: 'POST', body: {} })).body.scimType, 'invalidValue');
    assert.equal((await scim(acme, '/Users', { method: 'POST', raw: '[1,2' })).status, 400);
    assert.equal((await scim(acme, '/Users', { method: 'POST', body: [] })).status, 400);
    const after = user(email);
    assert.deepEqual({ name: after.name, status: after.status }, { name: before.name, status: before.status });
  });

  test('a path it does not keep is accepted and noted, so the switch-off beside it still happens', async () => {
    const p = await find(acme, email);
    const res = await scim(acme, `/Users/${p.id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', path: 'phoneNumbers[type eq "mobile"].value', value: '+15555550100' }, { op: 'add', path: 'nickName', value: 'K' }] } });
    assert.equal(res.status, 200, res.text);
    const log = portal.inDb("return db.prepare(\"SELECT note FROM scim_log WHERE tenant_id = 1 AND method = 'PATCH' ORDER BY id DESC LIMIT 1\").get().note");
    assert.match(log, /Not kept: phonenumbers\.value, nickname\./);
    assert.ok(!log.includes('5555550100'));
  });

  test('more than 1 MB is refused in SCIM’s words', async () => {
    const res = await scim(acme, '/Users', { method: 'POST', raw: JSON.stringify({ userName: 'big@acme.example', title: 'x'.repeat(1_100_000) }) });
    assert.equal(res.status, 413);
    assert.equal(res.body.status, '413');
  });
});

describe('filters, paging and the parts asked for', () => {
  before(() => {
    // 250 people on another account, made as the portal would have.
    portal.inDb(`
      const hash = db.prepare('SELECT password_hash FROM users WHERE id = 1').get().password_hash;
      const add = db.prepare("INSERT INTO users (tenant_id, reseller_id, email, name, password_hash, role, account_kind) VALUES (2, 1, ?, ?, ?, 'customer_user', 'phone')");
      for (let i = 0; i < 250; i++) add.run('p' + String(i).padStart(3, '0') + '@sunrise.example', 'Person ' + i, hash);
      add.run('quote"back\\\\slash@sunrise.example', 'Odd "one"', hash);
      add.run('per%cent_under@sunrise.example', 'Percent', hash);`);
  });

  test('every person once, in pages, without gaps', async () => {
    const seen = new Set();
    let total = 0;
    for (let start = 1; start < 400; start += 100) {
      const res = await scim(sunrise, `/Users?startIndex=${start}&count=100`);
      assert.equal(res.status, 200);
      total = res.body.totalResults;
      assert.equal(res.body.startIndex, start);
      assert.ok(Number.isInteger(res.body.itemsPerPage));
      for (const r of res.body.Resources) seen.add(r.id);
    }
    assert.ok(total >= 252);
    assert.equal(seen.size, total);
    const most = await scim(sunrise, '/Users?count=5000');
    assert.equal(most.body.Resources.length, 200);
    const none = await scim(sunrise, '/Users?count=0');
    assert.equal(none.body.Resources.length, 0);
    assert.equal(none.body.totalResults, total);
    assert.equal((await scim(sunrise, '/Users?startIndex=-4&count=1')).body.startIndex, 1);
  });

  test('quotes, backslashes, percent signs and underscores are only characters', async () => {
    const odd = await scim(sunrise, `/Users?filter=${q('userName eq "quote\\"back\\\\slash@sunrise.example"')}`);
    assert.equal(odd.status, 200, odd.text);
    assert.equal(odd.body.totalResults, 1);
    const pct = await scim(sunrise, `/Users?filter=${q('userName eq "per%cent_under@sunrise.example"')}`);
    assert.equal(pct.body.totalResults, 1);
    const wild = await scim(sunrise, `/Users?filter=${q('userName eq "%"')}`);
    assert.equal(wild.body.totalResults, 0);
    const both = await scim(sunrise, `/Users?filter=${q('userName eq "p001@sunrise.example" and active eq true')}`);
    assert.equal(both.body.totalResults, 1);
  });

  test('a filter we do not read is a 400 invalidFilter, never a guess', async () => {
    for (const f of ['userName co "p0"', 'userName eq p001', 'userName eq "a" or userName eq "b"', 'password eq "x"', 'userName eq "unclosed', '(userName eq "a")']) {
      const res = await scim(sunrise, `/Users?filter=${q(f)}`);
      assert.equal(res.status, 400, f);
      assert.equal(res.body.scimType, 'invalidFilter', f);
    }
  });

  test('attributes and excludedAttributes', async () => {
    const res = await scim(sunrise, `/Users?count=1&attributes=userName`);
    assert.deepEqual(Object.keys(res.body.Resources[0]).sort(), ['id', 'meta', 'schemas', 'userName']);
    const without = await scim(sunrise, `/Users?count=1&excludedAttributes=emails,name`);
    assert.ok(!('emails' in without.body.Resources[0]));
    assert.ok('userName' in without.body.Resources[0]);
  });
});

describe('a token reaches its own account and nothing else', () => {
  test('another account’s people are not found, not changed and not deleted, by id or by search', async () => {
    const theirs = await find(acme, 'maya.brennan.1004@acme.example');
    assert.ok(theirs);
    for (const [method, body] of [['GET'], ['PATCH', { Operations: [{ op: 'replace', path: 'active', value: false }] }], ['PUT', { userName: 'x@sunrise.example', active: false }], ['DELETE']]) {
      const res = await scim(sunrise, `/Users/${theirs.id}`, { method, body });
      assert.equal(res.status, 404, method);
    }
    assert.equal((await scim(sunrise, `/Users?filter=${q('userName eq "maya.brennan.1004@acme.example"')}`)).body.totalResults, 0);
    assert.equal(user('maya.brennan.1004@acme.example').status, 'active');
    const all = (await scim(sunrise, '/Users?count=200')).body.Resources;
    assert.ok(all.every((r) => !r.userName.includes('acme')));
  });

  test('an address in use on another account is a 409 that does not say where', async () => {
    const res = await scim(sunrise, '/Users', { method: 'POST', body: oktaCreate('maya.brennan.1004@acme.example') });
    assert.equal(res.status, 409);
    assert.equal(res.body.detail, 'This address cannot be used here.');
    const staff = await scim(sunrise, '/Users', { method: 'POST', body: oktaCreate('super@platform.demo.com') });
    assert.equal(staff.status, 409);
  });

  test('another account’s people cannot be put in a group, and its groups are not seen', async () => {
    const theirs = await find(acme, 'maya.brennan.1004@acme.example');
    const g = await scim(sunrise, '/Groups', { method: 'POST', body: { schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'], displayName: 'Sneaky', members: [{ value: theirs.id }] } });
    assert.equal(g.status, 201, g.text);
    assert.deepEqual(g.body.members, []);
    assert.equal((await scim(acme, `/Groups/${g.body.id}`)).status, 404);
    assert.equal((await scim(acme, `/Groups?filter=${q('displayName eq "Sneaky"')}`)).body.totalResults, 0);
  });

  test('wrong tokens are counted by address and token, so one customer’s mistake does not lock out another', async () => {
    const wrong = `scim_zzzzzzzz_${'z'.repeat(43)}`;
    let last;
    for (let i = 0; i < 32; i++) last = await scim(wrong, '/Users');
    assert.equal(last.status, 429);
    assert.ok(last.headers.get('retry-after'));
    assert.equal((await scim(acme, '/Users?count=1')).status, 200);
  });
});

describe('a leaver: their desk phone keeps 911, and nothing of theirs is lost', () => {
  const email = 'maya.brennan.1004@acme.example';
  let was;
  let theirs;

  test('switched off by the directory as by the portal: emergency calls only on the desk', async () => {
    was = portal.inDb(`const { voicemail_pin, ...line } = db.prepare('SELECT * FROM extensions WHERE id = 4').get(); return { line, did: db.prepare('SELECT * FROM dids WHERE destination_type = \\'extension\\' AND destination_id = 4').all(), e911: db.prepare('SELECT count(*) n FROM e911_locations WHERE tenant_id = 1').get().n }`);
    theirs = config(2);
    const p = await find(acme, email);
    const res = await scim(acme, `/Users/${p.id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', path: 'active', value: false }] } });
    assert.equal(res.status, 200, res.text);
    const u = user(email);
    assert.equal(u.status, 'disabled');
    assert.equal(u.plan_id, null, 'the seat was not put aside');
    assert.deepEqual(devicesOf(u.id).map((d) => d.status), ['emergency_only']);
    const { pjsip } = config();
    assert.match(pjsip, /\[acme-1004\]\ntype=endpoint(?:\n(?!\[).*)*?\ncontext=emergency-only-1/);
  });

  test('the line, its number and the 911 addresses are as they were, and the next account’s configuration is unchanged', () => {
    const now = portal.inDb(`const { voicemail_pin, ...line } = db.prepare('SELECT * FROM extensions WHERE id = 4').get(); return { line, did: db.prepare('SELECT * FROM dids WHERE destination_type = \\'extension\\' AND destination_id = 4').all(), e911: db.prepare('SELECT count(*) n FROM e911_locations WHERE tenant_id = 1').get().n }`);
    assert.equal(now.line.status, 'disabled', 'the line goes out of service with the seat');
    assert.deepEqual({ ...now.line, status: was.line.status }, was.line);
    assert.deepEqual(now.did, was.did);
    assert.equal(now.e911, was.e911);
    const next = config(2);
    assert.equal(clean(next.pjsip), clean(theirs.pjsip));
    assert.equal(clean(next.plan), clean(theirs.plan));
  });

  test('back from the directory: the login at once, the seat waits for an administrator, and nothing is billed', async () => {
    const seats = () => portal.inDb('return db.prepare("SELECT change FROM seat_events WHERE user_id = 3 ORDER BY id").all().map((r) => r.change)');
    const before = seats();
    const p = await find(acme, email);
    const res = await scim(acme, `/Users/${p.id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', path: 'active', value: true }] } });
    assert.equal(res.status, 200);
    const u = user(email);
    assert.equal(u.status, 'active');
    assert.equal(u.plan_id, null);
    assert.equal(person(email).pending, 'back');
    assert.deepEqual(seats(), before);
    assert.deepEqual(devicesOf(u.id).map((d) => d.status), ['emergency_only']);
  });

  test('a person switched off in the portal is not switched on by a routine update from the directory', async () => {
    const admin = await portal.login(ADMIN);
    const res = await portal.call('/users/7', { method: 'PATCH', token: admin, body: { status: 'disabled' } });
    assert.equal(res.status, 200, res.text);
    const p = await find(acme, 'kwame.okoro.1008@acme.example');
    await scim(acme, `/Users/${p.id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', path: 'active', value: true }] } });
    assert.equal(user('kwame.okoro.1008@acme.example').status, 'disabled');
  });

  // Entra and Okta send these pairs when somebody is unassigned and assigned
  // again. A login switched off in the portal must not come back by them.
  test('nor by an off then an on, nor by a delete then a create', async () => {
    const kwame = 'kwame.okoro.1008@acme.example';
    const p = await find(acme, kwame);
    for (const value of [false, true]) {
      const res = await scim(acme, `/Users/${p.id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', path: 'active', value }] } });
      assert.equal(res.status, 200, res.text);
    }
    assert.equal(user(kwame).status, 'disabled');
    assert.equal((await scim(acme, `/Users/${p.id}`, { method: 'DELETE' })).status, 204);
    const again = await scim(acme, '/Users', { method: 'POST', body: entraCreate(kwame) });
    assert.equal(again.status, 201, again.text);
    assert.equal(again.body.active, false);
    assert.equal(user(kwame).status, 'disabled');
    assert.equal(person(kwame).pending, '');
  });

  test('switched on in the portal and off there again, the directory’s own switch-off is forgotten', async () => {
    const email = 'maya.brennan.1004@acme.example';
    const admin = await portal.login(ADMIN);
    const id = user(email).id;
    const p = await find(acme, email);
    assert.equal((await scim(acme, `/Users/${p.id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', path: 'active', value: false }] } })).status, 200);
    assert.equal(user(email).status, 'disabled');
    assert.equal((await portal.call(`/users/${id}`, { method: 'PATCH', token: admin, body: { status: 'active' } })).status, 200);
    assert.equal((await portal.call(`/users/${id}`, { method: 'PATCH', token: admin, body: { status: 'disabled' } })).status, 200);
    await scim(acme, `/Users/${p.id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', path: 'active', value: true }] } });
    assert.equal(user(email).status, 'disabled');
    assert.equal((await portal.call(`/users/${id}`, { method: 'PATCH', token: admin, body: { status: 'active' } })).status, 200);
  });
});

describe('the last administrator', () => {
  const email = 'admin@acme.demo.com';

  test('is not switched off: 409, still able to sign in, their phones to emergency calls only, and the others told', async () => {
    const p = await find(acme, email);
    const res = await scim(acme, `/Users/${p.id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', path: 'active', value: false }, { op: 'replace', path: 'displayName', value: 'Gone' }] } });
    assert.equal(res.status, 409, res.text);
    assert.equal(res.body.scimType, undefined);
    const u = user(email);
    assert.equal(u.status, 'active');
    assert.equal(u.role, 'customer_admin');
    assert.notEqual(u.name, 'Gone', 'the rest of the request was carried out');
    assert.equal(person(email).pending, 'last_admin');
    assert.deepEqual(devicesOf(u.id).map((d) => d.status), ['emergency_only']);
    const signIn = await portal.call('/auth/login', { method: 'POST', body: { email, password: 'demo1234' } });
    assert.equal(signIn.status, 200);
    assert.ok(allMail(mailDir).some((m) => /only administrator/.test(m.subject) && m.headers.to?.includes('billing@acme.example')));
  });

  test('a delete is refused the same way', async () => {
    const p = await find(acme, email);
    assert.equal((await scim(acme, `/Users/${p.id}`, { method: 'DELETE' })).status, 409);
    assert.notEqual(person(email).state, 'removed');
    assert.equal(user(email).status, 'active');
  });

  test('carried out by itself once there is another administrator', async () => {
    portal.inDb("db.prepare(\"INSERT INTO users (tenant_id, reseller_id, email, name, password_hash, role) SELECT 1, 1, 'second@acme.demo.com', 'Second Admin', password_hash, 'customer_admin' FROM users WHERE id = 1\").run()");
    let u;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      u = user(email);
      if (u.status === 'disabled') break;
    }
    assert.equal(u.status, 'disabled');
    assert.equal(person(email).pending, '');
    assert.equal(user('second@acme.demo.com').status, 'active');
  });

  test('the one named to keep is never switched off, though another administrator exists', async () => {
    portal.inDb("db.prepare(\"INSERT INTO users (tenant_id, reseller_id, email, name, password_hash, role) SELECT 1, 1, 'third@acme.demo.com', 'Third Admin', password_hash, 'customer_admin' FROM users WHERE id = 1\").run()");
    portal.inDb("db.prepare(\"UPDATE scim_settings SET protected_user_id = (SELECT id FROM users WHERE email = 'second@acme.demo.com') WHERE tenant_id = 1\").run()");
    const p = await find(acme, 'second@acme.demo.com');
    const res = await scim(acme, `/Users/${p.id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', path: 'active', value: false }] } });
    assert.equal(res.status, 409);
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(user('second@acme.demo.com').status, 'active');
  });

  test('an administrator’s address is not the directory’s to change', async () => {
    const p = await find(acme, 'third@acme.demo.com');
    const res = await scim(acme, `/Users/${p.id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', path: 'emails[type eq "work"].value', value: 'third@acme.example' }, { op: 'replace', path: 'displayName', value: 'Third Admin Renamed' }] } });
    assert.equal(res.status, 200, res.text);
    assert.equal(user('third@acme.example'), null);
    assert.equal(user('third@acme.demo.com').name, 'Third Admin Renamed');
    assert.equal(user('third@acme.demo.com').role, 'customer_admin');
  });

  test('switched off by the directory, an administrator is not switched on by it alone: another administrator is asked', async () => {
    assert.equal(user(email).status, 'disabled', 'switched off by the directory above');
    const p = await find(acme, email);
    const mails = allMail(mailDir).length;
    const on = await scim(acme, `/Users/${p.id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', path: 'active', value: true }] } });
    assert.equal(on.status, 200, on.text);
    assert.equal(user(email).status, 'disabled');
    assert.equal(person(email).pending, 'admin_back');
    assert.equal((await portal.call('/auth/login', { method: 'POST', body: { email, password: 'demo1234' } })).status, 403);
    const told = allMail(mailDir).slice(mails).filter((m) => /an administrator back on/.test(m.subject));
    assert.ok(told.some((m) => m.headers.to === 'second@acme.demo.com'), 'the other administrators were not told');
    // The same again asks nobody twice.
    await scim(acme, `/Users/${p.id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', path: 'active', value: true }] } });
    assert.equal(allMail(mailDir).slice(mails).filter((m) => /an administrator back on/.test(m.subject)).length, told.length);

    const second = await portal.login('second@acme.demo.com');
    const waiting = await portal.call('/staff-directory/waiting', { token: second });
    const w = waiting.body.data.find((x) => x.email === email);
    assert.equal(w.reason, 'admin_back');
    assert.equal((await portal.call(`/staff-directory/waiting/${w.id}`, { method: 'POST', token: second, body: { answer: 'give_service' } })).status, 422);
    const yes = await portal.call(`/staff-directory/waiting/${w.id}`, { method: 'POST', token: second, body: { answer: 'switch_on' } });
    assert.equal(yes.status, 200, yes.text);
    assert.equal(user(email).status, 'active');
    assert.equal(user(email).role, 'customer_admin');
    assert.equal(person(email).pending, 'back', 'the login is on; the seat put aside waits, as anybody’s does');
    // And off again, as it was, for what follows.
    assert.equal((await scim(acme, `/Users/${p.id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', path: 'active', value: false }] } })).status, 200);
    assert.equal(user(email).status, 'disabled');
  });

  test('deleted while waiting, an administrator is off the waiting list, and an old entry switches nobody on', async () => {
    const p = await find(acme, email);
    assert.equal((await scim(acme, `/Users/${p.id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', path: 'active', value: true }] } })).status, 200);
    assert.equal(person(email).pending, 'admin_back');
    assert.equal((await scim(acme, `/Users/${p.id}`, { method: 'DELETE' })).status, 204);
    assert.equal(person(email).pending, '');
    const second = await portal.login('second@acme.demo.com');
    assert.equal((await portal.call('/staff-directory/waiting', { token: second })).body.data.find((x) => x.email === email), undefined);
    // One left behind (as before this was fixed) is refused, not answered 200 with nothing done.
    portal.inDb(`db.prepare("UPDATE scim_people SET pending = 'admin_back', pending_at = datetime('now') WHERE id = ${person(email).id}").run()`);
    const stale = (await portal.call('/staff-directory/waiting', { token: second })).body.data.find((x) => x.email === email);
    const res = await portal.call(`/staff-directory/waiting/${stale.id}`, { method: 'POST', token: second, body: { answer: 'switch_on' } });
    assert.equal(res.status, 422, res.text);
    assert.equal(user(email).status, 'disabled');
    assert.equal(person(email).pending, '', 'the entry nobody can act on is taken off the list');
    // Sent again, the directory asks again, as before.
    assert.equal((await scim(acme, '/Users', { method: 'POST', body: { userName: email, active: true } })).status, 201);
    assert.equal(user(email).status, 'disabled');
    assert.equal(person(email).pending, 'admin_back');
  });

  test('switched on and off again on the Users page, an administrator the directory sent back is not switched on from the waiting list', async () => {
    assert.equal(person(email).pending, 'admin_back', 'the directory sent them back above');
    const second = await portal.login('second@acme.demo.com');
    const id = user(email).id;
    assert.equal((await portal.call(`/users/${id}`, { method: 'PATCH', token: second, body: { status: 'active' } })).status, 200);
    assert.equal(user(email).status, 'active');
    let waiting = (await portal.call('/staff-directory/waiting', { token: second })).body.data;
    assert.equal(waiting.find((x) => x.email === email), undefined, 'still asked to switch on a login that is on');
    assert.equal((await portal.call(`/users/${id}`, { method: 'PATCH', token: second, body: { status: 'disabled' } })).status, 200);
    assert.equal(user(email).status, 'disabled');
    waiting = (await portal.call('/staff-directory/waiting', { token: second })).body.data;
    assert.equal(waiting.find((x) => x.email === email), undefined);
    // An entry left behind (as before this was fixed) does not undo the Users page.
    portal.inDb(`db.prepare("UPDATE scim_people SET pending = 'admin_back', pending_at = datetime('now') WHERE id = ${person(email).id}").run()`);
    const stale = (await portal.call('/staff-directory/waiting', { token: second })).body.data.find((x) => x.email === email);
    const res = await portal.call(`/staff-directory/waiting/${stale.id}`, { method: 'POST', token: second, body: { answer: 'switch_on' } });
    assert.equal(res.status, 422, res.text);
    assert.match(res.body.error, /Users page/);
    assert.equal(user(email).status, 'disabled');
    assert.equal((await portal.call('/auth/login', { method: 'POST', body: { email, password: 'demo1234' } })).status, 403);
    assert.equal(person(email).pending, '');
  });

  test('an administrator switched off in the portal stays off, whatever pairs the directory sends', async () => {
    const third = 'third@acme.demo.com';
    const second = await portal.login('second@acme.demo.com');
    assert.equal((await portal.call(`/users/${user(third).id}`, { method: 'PATCH', token: second, body: { status: 'disabled' } })).status, 200);
    const p = await find(acme, third);
    for (const value of [false, true]) {
      assert.equal((await scim(acme, `/Users/${p.id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', path: 'active', value }] } })).status, 200);
    }
    assert.equal(user(third).status, 'disabled');
    assert.equal(person(third).pending, '');
    assert.equal((await scim(acme, `/Users/${p.id}`, { method: 'DELETE' })).status, 204);
    const again = await scim(acme, '/Users', { method: 'POST', body: { userName: third, active: true } });
    assert.equal(again.status, 201, again.text);
    assert.equal(user(third).status, 'disabled');
    assert.equal(user(third).role, 'customer_admin');
    assert.equal((await portal.call('/auth/login', { method: 'POST', body: { email: third, password: 'demo1234' } })).status, 403);
  });
});

describe('a directory that says everybody left does not empty the account', () => {
  test('a few go; the rest wait for an administrator, who is told at once', async () => {
    const people = (await scim(lakeshore, '/Users?count=200')).body.Resources;
    assert.ok(people.length >= 7);
    const answers = [];
    for (const p of people) {
      answers.push((await scim(lakeshore, `/Users/${p.id}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', path: 'active', value: false }] } })).status);
    }
    const left = portal.inDb("return db.prepare(\"SELECT status, count(*) n FROM users WHERE tenant_id = 4 GROUP BY status\").all()");
    const off = left.find((r) => r.status === 'disabled')?.n ?? 0;
    assert.equal(off, 3, JSON.stringify(left));
    const waiting = portal.inDb("return db.prepare(\"SELECT pending, count(*) n FROM scim_people WHERE tenant_id = 4 AND pending != '' GROUP BY pending\").all()");
    assert.deepEqual(waiting.map((w) => w.pending).sort(), ['last_admin', 'many_leaving']);
    // The last administrator answered 409, everybody else was accepted.
    assert.equal(answers.filter((s) => s === 409).length, 1);
    const told = allMail(mailDir).filter((m) => /many people at once/.test(m.subject));
    assert.ok(told.some((m) => m.headers.to === 'admin@lakeshore.demo.com'));
    assert.equal(told.filter((m) => m.headers.to === 'admin@lakeshore.demo.com').length, 1, 'told more than once in the hour');
  });

  test('deleting everybody does not either', async () => {
    const people = (await scim(lakeshore, '/Users?count=200')).body.Resources;
    for (const p of people) await scim(lakeshore, `/Users/${p.id}`, { method: 'DELETE' });
    const on = portal.inDb("return db.prepare(\"SELECT count(*) n FROM users WHERE tenant_id = 4 AND status = 'active'\").get().n");
    assert.ok(on >= 4, `${on} left on`);
    assert.equal(user('admin@lakeshore.demo.com').status, 'active');
  });
});

describe('groups', () => {
  let gid;
  let a;
  let b;

  test('made with members, changed in both of Entra’s dialects and Okta’s, and deleted', async () => {
    a = (await find(sunrise, 'p010@sunrise.example')).id;
    b = (await find(sunrise, 'p011@sunrise.example')).id;
    const made = await scim(sunrise, '/Groups', { method: 'POST', body: { schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'], externalId: 'g-1', displayName: 'Front desk', members: [{ value: a }] } });
    assert.equal(made.status, 201, made.text);
    gid = made.body.id;
    assert.deepEqual(made.body.members.map((m) => m.value), [a]);
    const add = await scim(sunrise, `/Groups/${gid}`, { method: 'PATCH', body: { Operations: [{ op: 'Add', path: 'members', value: [{ $ref: null, value: b }] }] } });
    assert.equal(add.status, 204, add.text);
    const twice = await scim(sunrise, `/Groups/${gid}`, { method: 'PATCH', body: { Operations: [{ op: 'Add', path: 'members', value: [{ value: b }] }] } });
    assert.equal(twice.status, 204);
    let g = await scim(sunrise, `/Groups/${gid}`);
    assert.deepEqual(g.body.members.map((m) => m.value).sort(), [a, b].sort());
    // Older Entra: remove with the list in value.
    await scim(sunrise, `/Groups/${gid}`, { method: 'PATCH', body: { Operations: [{ op: 'Remove', path: 'members', value: [{ value: a }] }] } });
    // Newer Entra and Okta: by filter.
    await scim(sunrise, `/Groups/${gid}`, { method: 'PATCH', body: { Operations: [{ op: 'remove', path: `members[value eq "${b}"]` }] } });
    g = await scim(sunrise, `/Groups/${gid}?excludedAttributes=members`);
    assert.ok(!('members' in g.body));
    assert.deepEqual((await scim(sunrise, `/Groups/${gid}`)).body.members, []);
    const renamed = await scim(sunrise, `/Groups/${gid}`, { method: 'PATCH', body: { Operations: [{ op: 'replace', value: { id: gid, displayName: 'Reception' } }] } });
    assert.equal(renamed.status, 204);
    const found = await scim(sunrise, `/Groups?filter=${q('displayName eq "Reception"')}&excludedAttributes=members`);
    assert.equal(found.body.totalResults, 1);
    assert.equal((await scim(sunrise, `/Groups/${gid}`, { method: 'DELETE' })).status, 204);
    assert.equal((await scim(sunrise, `/Groups/${gid}`)).status, 404);
  });

  test('a group gives supervisor only where an administrator said so, and never a role', async () => {
    const made = await scim(sunrise, '/Groups', { method: 'POST', body: { displayName: 'Supervisors', members: [] } });
    portal.inDb(`db.prepare('UPDATE scim_groups SET gives_monitor = 1 WHERE public_id = ?').run(${JSON.stringify(made.body.id)})`);
    await scim(sunrise, `/Groups/${made.body.id}`, { method: 'PATCH', body: { Operations: [{ op: 'add', path: 'members', value: [{ value: a }] }] } });
    const u = user('p010@sunrise.example');
    assert.equal(u.can_monitor, 1);
    assert.equal(u.role, 'customer_user');
    await scim(sunrise, `/Groups/${made.body.id}`, { method: 'PATCH', body: { Operations: [{ op: 'remove', path: 'members' }] } });
    assert.equal(user('p010@sunrise.example').can_monitor, 0);
    // There is no way for a group to give a role at all.
    assert.ok(!portal.inDb("return db.prepare('PRAGMA table_info(scim_groups)').all().map((c) => c.name)").includes('gives_role'));
  });
});

describe('what the portal does to the directory’s people', () => {
  test('a login deleted in the portal is gone to the directory too', async () => {
    const p = await find(sunrise, 'p020@sunrise.example');
    const admin = await portal.login('admin@sunrise.demo.com');
    const id = user('p020@sunrise.example').id;
    const res = await portal.call(`/users/${id}`, { method: 'DELETE', token: admin });
    assert.equal(res.status, 200, res.text);
    assert.equal((await scim(sunrise, `/Users/${p.id}`)).status, 404);
  });

  test('the account’s data download lists who the directory manages, and no token', async () => {
    // The first administrator has gone by now: the directory switched them off.
    const res = await fetch(`${portal.base}/tenants/1/export.zip`, { headers: { authorization: `Bearer ${await portal.login('second@acme.demo.com')}` } });
    assert.equal(res.status, 200);
    const files = unzip(Buffer.from(await res.arrayBuffer()));
    assert.match(files['directory-people.csv'], /jordan\.reyes@acme\.example/);
    assert.ok(!Object.values(files).join('').includes('scim_'), 'a token is in the download');
  });
});
