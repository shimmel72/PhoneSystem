import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * Auto-provisioning: the file a handset asks for when it boots.
 *
 * What makes this worth testing rather than eyeballing is that every way of
 * getting it wrong is silent. A phone that cannot parse its config file does
 * not report a parse error -- it ignores the file and keeps the settings it
 * already had, which looks exactly like provisioning that has not been tried.
 * A placeholder that names nothing is written into the file literally, and the
 * phone stores those characters as its password. A file named after a MAC the
 * portal does not know is a file no phone will ever ask for.
 *
 * So: the escaping, the refusals, and who may read whose.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;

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

const raw = async (p, token) => {
  const res = await fetch(`${BASE}${p}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) };
};

describe('provisioning a phone', () => {
  let superToken;
  let resellerToken;
  let otherResellerToken;
  let customerToken;
  let userToken;
  let modelId;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provisioning-'));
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
         db.prepare("INSERT INTO users (email,name,password_hash,role) VALUES ('super@x.com','S',?,'super_admin')").run(pw);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'Reseller One','r1')").run();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (2,'Reseller Two','r2')").run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id)
                     VALUES ('r1@x.com','R1',?,'reseller_admin',1)\`).run(pw);
         db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id)
                     VALUES ('r2@x.com','R2',?,'reseller_admin',2)\`).run(pw);
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,timezone)
                     VALUES (1,1,'Acme & Sons','acme','acme.example.com','America/Denver')\`).run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id)
                     VALUES ('c@x.com','C',?,'customer_admin',1,1)\`).run(pw);
         db.prepare(\`INSERT INTO users (id,email,name,password_hash,role,reseller_id,tenant_id)
                     VALUES (99,'u@x.com','U',?,'customer_user',1,1)\`).run(pw);
         // A display name with an ampersand in it, because that is the
         // character that quietly breaks an XML config file.
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','Dana & Co')").run();
         db.prepare(\`INSERT INTO devices (id,tenant_id,user_id,extension_id,label,mac_address,sip_username,sip_password)
                     VALUES (1,1,99,11,'Dana desk','00:15:65:AB:CD:EF','acme-aa11bb','sip-secret-1')\`).run();
         // No MAC: the case where a file would be named after nothing.
         db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,label,sip_username,sip_password)
                     VALUES (2,1,11,'Spare handset','acme-cc22dd','sip-secret-2')\`).run();`,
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
        SIP_REGISTRAR_HOST: 'sip.example.com',
      },
      stdio: 'ignore',
    });
    for (let i = 0; i < 80; i++) {
      try {
        await fetch(`${BASE}/health`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }

    const login = async (email) =>
      (await api('/auth/login', { method: 'POST', body: { email, password: 'test-password-1234' } })).body.token;
    // A customer_user is a phone account and comes in by the app's door;
    // the portal's refuses it by design.
    const appLogin = async (email) =>
      (await api('/auth/app/login', { method: 'POST', body: { email, password: 'test-password-1234' } })).body.token;
    superToken = await login('super@x.com');
    resellerToken = await login('r1@x.com');
    otherResellerToken = await login('r2@x.com');
    customerToken = await login('c@x.com');
    userToken = await appLogin('u@x.com');
  });

  after(() => {
    proc?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // ------------------------------------------------------------- catalogue --

  test('a fresh platform already knows some phones', async () => {
    // A provisioning tab with nothing in it is a feature somebody has to
    // research a vendor's documentation to start using.
    const res = await api('/provisioning/models', { token: resellerToken });
    assert.equal(res.status, 200);
    assert.ok(res.body.data.length >= 3, 'no starter templates were loaded');
    assert.ok(res.body.data.some((m) => m.vendor === 'Yealink'));
    // And the editor is told what it may refer to, rather than the list
    // living only in the source.
    assert.ok(res.body.variables.some((v) => v.name === 'sip_password'));
  });

  test('a template that names nothing is refused, with the typo', async () => {
    // The whole reason this is checked on save. `{{sip_pasword}}` renders as
    // those literal characters, the phone stores them as its password, and
    // what you get is a handset that will not register holding a config file
    // that looks entirely correct.
    const res = await api('/provisioning/models', {
      method: 'POST',
      token: resellerToken,
      body: { vendor: 'Typo', model: 'X1', template: 'password = {{sip_pasword}}' },
    });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /sip_pasword/);
  });

  test('a reseller adds their own model', async () => {
    const res = await api('/provisioning/models', {
      method: 'POST',
      token: resellerToken,
      body: {
        vendor: 'Testphone',
        model: 'TP-1',
        file_pattern: '{mac}.cfg',
        format: 'text',
        template: [
          'user = {{sip_username}}',
          'pass = {{sip_password}}',
          'name = {{display_name}}',
          'server = {{server}}:{{port}}',
          'ext = {{extension}}',
        ].join('\n'),
      },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.data.reseller_id, 1);
    modelId = res.body.data.id;
  });

  test('the same make and model is not added twice', async () => {
    const res = await api('/provisioning/models', {
      method: 'POST',
      token: resellerToken,
      body: { vendor: 'Testphone', model: 'TP-1' },
    });
    assert.equal(res.status, 409);
  });

  test("a reseller cannot see or edit another reseller's template", async () => {
    const theirs = await api('/provisioning/models', { token: otherResellerToken });
    assert.ok(
      !theirs.body.data.some((m) => m.id === modelId),
      "one reseller was shown another's template",
    );
    // 404 rather than 403: which templates a competitor has is their business.
    const edit = await api(`/provisioning/models/${modelId}`, {
      method: 'PATCH',
      token: otherResellerToken,
      body: { notes: 'mine now' },
    });
    assert.equal(edit.status, 404);
  });

  test('a reseller cannot edit the platform’s, but can copy it', async () => {
    const platform = (await api('/provisioning/models', { token: resellerToken })).body.data.find(
      (m) => m.reseller_id === null,
    );
    const edit = await api(`/provisioning/models/${platform.id}`, {
      method: 'PATCH',
      token: resellerToken,
      body: { template: 'mine' },
    });
    assert.equal(edit.status, 404);

    const copy = await api(`/provisioning/models/${platform.id}/copy`, { method: 'POST', token: resellerToken });
    assert.equal(copy.status, 201);
    assert.equal(copy.body.data.reseller_id, 1);
    assert.equal(copy.body.data.template, platform.template);
    // Distinguishable in a list where both appear.
    assert.match(copy.body.data.model, /copy/);
  });

  test('a customer may read the list but not write to it', async () => {
    assert.equal((await api('/provisioning/models', { token: customerToken })).status, 200);
    const res = await api('/provisioning/models', {
      method: 'POST',
      token: customerToken,
      body: { vendor: 'Nope', model: 'N1' },
    });
    assert.equal(res.status, 403);
  });

  // ---------------------------------------------------------------- devices --

  test('a device with no model says so rather than producing an empty file', async () => {
    const res = await api('/provisioning/devices/1', { token: customerToken });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /no provisioning template/i);
  });

  test('the make already on the device is used to suggest a template', async () => {
    // "Set a model on the device" is a sentence somebody has to go and
    // interpret. The handset already records what it is.
    await api('/devices/2', { method: 'PATCH', token: customerToken, body: { vendor: 'Yealink', model: 'T54W' } });
    const res = await api('/provisioning/devices/2', { token: customerToken });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /Yealink T4x \/ T5x series is probably the one/);
  });

  test('the file is built from the template, with this phone’s own credentials', async () => {
    await api('/devices/1', { method: 'PATCH', token: customerToken, body: { phone_model_id: modelId } });
    const res = await api('/provisioning/devices/1', { token: customerToken });
    assert.equal(res.status, 200);

    // Named what the phone will ask for: its own MAC, normalised out of the
    // colons somebody typed.
    assert.equal(res.body.data.filename, '001565abcdef.cfg');
    assert.match(res.body.data.body, /^user = acme-aa11bb$/m);
    assert.match(res.body.data.body, /^pass = sip-secret-1$/m);
    assert.match(res.body.data.body, /^ext = 1001$/m);
    // The registrar the credentials panel prints, through the same
    // normalisation -- a fleet provisioned with a different address from the
    // one on screen is a fleet that does not register.
    assert.match(res.body.data.body, /^server = sip\.example\.com:5060$/m);
  });

  test('a phone with no MAC is named, not silently left out', async () => {
    await api('/devices/2', { method: 'PATCH', token: customerToken, body: { phone_model_id: modelId } });
    const res = await api('/provisioning/devices/2', { token: customerToken });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /MAC address/i);
    assert.match(res.body.error, /underneath/i);
  });

  test('XML templates escape what would otherwise break the file', async () => {
    // "Dana & Co" in an XML attribute makes the document unparseable, and a
    // phone that cannot parse its config file ignores it silently.
    const xml = await api('/provisioning/models', {
      method: 'POST',
      token: resellerToken,
      body: {
        vendor: 'Testphone',
        model: 'TP-XML',
        file_pattern: 'cfg{mac}.xml',
        format: 'xml',
        template: '<reg displayName="{{display_name}}" user="{{sip_username}}"/>',
      },
    });
    await api('/devices/1', {
      method: 'PATCH',
      token: customerToken,
      body: { phone_model_id: xml.body.data.id },
    });

    const res = await api('/provisioning/devices/1', { token: customerToken });
    assert.equal(res.body.data.filename, 'cfg001565abcdef.xml');
    assert.match(res.body.data.body, /displayName="Dana &amp; Co"/);
    assert.doesNotMatch(res.body.data.body, /Dana & Co/);
  });

  test('a plain user may fetch their own phone and nobody else’s', async () => {
    // Device 1 belongs to user 99; the file carries its SIP password, so it
    // is the same secret the credentials panel guards and the same rule.
    assert.equal((await api('/provisioning/devices/1', { token: userToken })).status, 200);
    const other = await api('/devices', {
      method: 'POST',
      token: customerToken,
      body: { label: 'Somebody else', mac_address: '001565000001', phone_model_id: modelId },
    });
    const res = await api(`/provisioning/devices/${other.body.data.id}`, { token: userToken });
    assert.equal(res.status, 403);
  });

  test('reading a config file is written to the activity log', async () => {
    // It contains a SIP password. Reading one is the same act as opening the
    // credentials panel and is recorded the same way.
    await api('/provisioning/devices/1', { token: customerToken });
    const log = await api('/system/audit?limit=50', { token: superToken });
    const entry = log.body.data.find((a) => a.action === 'device.config_viewed');
    assert.ok(entry, 'reading a device config was not audited');
    assert.doesNotMatch(entry.detail ?? '', /sip-secret/);
  });

  test('a model in use cannot be deleted out from under a fleet', async () => {
    const res = await api(`/provisioning/models/${modelId}`, { method: 'DELETE', token: resellerToken });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /disable/i);
  });

  test("a customer cannot borrow another reseller's template", async () => {
    const theirs = await api('/provisioning/models', {
      method: 'POST',
      token: otherResellerToken,
      body: { vendor: 'Elsewhere', model: 'E1', template: 'user = {{sip_username}}' },
    });
    const res = await api('/devices/1', {
      method: 'PATCH',
      token: customerToken,
      body: { phone_model_id: theirs.body.data.id },
    });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /not available/i);
  });

  // ---------------------------------------------------------------- bundle --

  test('the whole account comes down as one archive that tar can read', async () => {
    // Downloading twelve files one at a time is how provisioning an office
    // becomes an afternoon.
    await api('/devices/1', { method: 'PATCH', token: customerToken, body: { phone_model_id: modelId } });
    const res = await raw('/provisioning/bundle', customerToken);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition'), /acme-provisioning\.tar/);

    const out = path.join(dir, 'unpacked');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(dir, 'bundle.tar'), res.buffer);
    // Read by the tool that will actually read it, rather than by a parser
    // written to match the writer -- which would agree with itself about any
    // mistake in the header.
    execFileSync('tar', ['xf', path.join(dir, 'bundle.tar'), '-C', out]);

    const files = fs.readdirSync(out).sort();
    assert.ok(files.includes('001565abcdef.cfg'), `expected a file per phone, got ${files}`);
    assert.match(fs.readFileSync(path.join(out, '001565abcdef.cfg'), 'utf8'), /^user = acme-aa11bb$/m);

    // The phone that could not be built is named in the archive rather than
    // quietly missing from it.
    assert.ok(files.includes('README.txt'));
    assert.match(fs.readFileSync(path.join(out, 'README.txt'), 'utf8'), /Spare handset/);
  });

  test('the status view separates what is ready from what is waiting', async () => {
    const res = await api('/provisioning/status', { token: customerToken });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.counts.ready >= 1, true);
    const blocked = res.body.data.blocked.find((b) => b.label === 'Spare handset');
    assert.ok(blocked, 'the phone with no MAC is not listed as blocked');
    assert.match(blocked.problems[0], /MAC/);
  });

  test('a preview never carries a real credential', async () => {
    // It is rendered against an obviously fake handset, so a preview left on
    // a screen or pasted into a ticket cannot be a leak.
    const res = await api('/provisioning/preview', {
      method: 'POST',
      token: resellerToken,
      body: { template: 'pass = {{sip_password}}', format: 'text' },
    });
    assert.equal(res.status, 200);
    assert.match(res.body.data.body, /NOT-A-REAL-PASSWORD/);
    assert.equal(res.body.data.sample, true);
  });
});

describe('rendering, in isolation', () => {
  let provisioning;
  before(async () => {
    process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prov-unit-')), 'u.db');
    const mod = await import('../src/db/index.js');
    mod.migrate();
    provisioning = await import('../src/services/provisioning.js');
  });

  test('a value containing a newline cannot inject a second setting', async () => {
    // A display name is free text an account administrator types. In a
    // key=value config file a line break in one turns into an extra line, and
    // the extra line could be `admin.password`.
    const { text } = provisioning.render('name = {{display_name}}\n', {
      display_name: 'Dana\nadmin.password = hunter2',
    });
    assert.equal(text, 'name = Dana admin.password = hunter2\n');
    assert.equal(text.split('\n').filter(Boolean).length, 1);
  });

  test('XML escaping covers the characters that break a document', async () => {
    const { text } = provisioning.render('<a v="{{label}}"/>', { label: `a&b<c>"d"'e` }, { format: 'xml' });
    assert.equal(text, '<a v="a&amp;b&lt;c&gt;&quot;d&quot;&apos;e"/>');
  });

  test('a file name cannot escape the directory it is written into', async () => {
    // The name is substituted from device data, and a device field that found
    // its way into one could otherwise write outside the provisioning
    // directory when the archive is unpacked.
    assert.equal(
      provisioning.fileName('{sip_username}.cfg', { sip_username: '../../etc/passwd' }),
      '....etcpasswd.cfg',
    );
  });

  test('an unknown placeholder is reported rather than blanked', async () => {
    // Blanking it would produce a file that looks complete and configures the
    // phone with an empty password.
    const { text, unknown } = provisioning.render('a = {{nope}}', {});
    assert.deepEqual(unknown, ['nope']);
    assert.equal(text, 'a = {{nope}}');
  });
});
