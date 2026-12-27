import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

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

    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        // Not a test about the second factor. Enrolment is required platform-wide
        // by default now, and it would hold every sign-in below at the enrol
        // step -- see mfaRequirement() in middleware/auth.js.
        MFA_REQUIRED: 'false',
        SIP_REGISTRAR_HOST: 'sip.example.com',
      },
    });
    BASE = proc.base;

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
    proc?.stop();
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

  // ------------------------------------------------ vendor redirection --

  /**
   * The credentials for a vendor cloud, which the portal stores per reseller.
   *
   * Untested until a second vendor arrived, and worth fixing then rather than
   * later: the accepted list is now derived from the set of makes that have a
   * driver, so a vendor present in one place and absent in the other is a card
   * on the screen whose Save button answers 400 forever.
   */
  test('a redirection account can be saved and read back, per vendor', async () => {
    for (const vendor of ['yealink', 'fanvil']) {
      const saved = await api('/provisioning/redirect-account', {
        method: 'PUT',
        token: resellerToken,
        body: { vendor, access_key_id: `${vendor}-id`, access_key: 'a-secret' },
      });
      assert.equal(saved.status, 200, `${vendor} was refused`);

      const read = await api(`/provisioning/redirect-account?vendor=${vendor}`, { token: resellerToken });
      assert.equal(read.body.data.access_key_id, `${vendor}-id`);
      assert.equal(read.body.data.configured, true);
      // Never the secret, in either direction.
      assert.equal(read.body.data.access_key, undefined);
    }
  });

  test('the two vendors do not overwrite each other', async () => {
    // One row per vendor per owner. A reseller may hold both accounts, and
    // filling in one used to be the only thing anybody could test.
    const yealink = await api('/provisioning/redirect-account?vendor=yealink', { token: resellerToken });
    const fanvil = await api('/provisioning/redirect-account?vendor=fanvil', { token: resellerToken });
    assert.equal(yealink.body.data.access_key_id, 'yealink-id');
    assert.equal(fanvil.body.data.access_key_id, 'fanvil-id');
  });

  test('a blank secret keeps the stored one rather than erasing it', async () => {
    // The field comes back masked, so a save that echoed it would overwrite a
    // working key with the mask.
    const res = await api('/provisioning/redirect-account', {
      method: 'PUT',
      token: resellerToken,
      body: { vendor: 'fanvil', access_key_id: 'fanvil-id-2', access_key: '' },
    });
    assert.equal(res.status, 200);
    const read = await api('/provisioning/redirect-account?vendor=fanvil', { token: resellerToken });
    assert.equal(read.body.data.access_key_id, 'fanvil-id-2');
    assert.equal(read.body.data.configured, true, 'the secret was wiped by a blank field');
  });

  test('a make the portal cannot talk to is refused', async () => {
    const res = await api('/provisioning/redirect-account', {
      method: 'PUT',
      token: resellerToken,
      body: { vendor: 'snom', access_key_id: 'x', access_key: 'y' },
    });
    assert.equal(res.status, 422);
  });

  /**
   * The vendor console reads every reseller's account on the deployment at
   * once, and reports MACs and customer names belonging to all of them
   * together. That is a platform-operator view even though a reseller owns one
   * of the accounts it reads, so the permission is the feature.
   */
  test('the vendor console is the platform operator’s alone', async () => {
    for (const token of [resellerToken, otherResellerToken, customerToken]) {
      const res = await api('/provisioning/vendor-console?vendor=fanvil', { token });
      assert.equal(res.status, 403, 'a non-platform login reached the console');
    }
  });

  test('the platform operator gets the console, and it names what it could not read', async () => {
    const res = await api('/provisioning/vendor-console?vendor=fanvil', { token: superToken });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.data));
    assert.equal(res.body.vendor, 'fanvil');
    assert.ok(res.body.counts);
    // No Fanvil account is set up on this rig, so there is nothing to read --
    // and saying so is the point. A console that drew an empty table here
    // would be indistinguishable from one reporting that every phone is fine.
    assert.ok(Array.isArray(res.body.problems));
  });

  test('an account whose saved address cannot be used is named, and the console still opens', async () => {
    // An address saved before addresses were checked. It is refused where
    // it would be fetched from, and that used to be by throwing before the
    // console's own "never throws" could see it: one such row and nobody
    // could open the screen for any account on the platform.
    const Database = (await import('better-sqlite3')).default;
    const write = (sql) => {
      const d = new Database(path.join(dir, 'test.db'));
      d.prepare(sql).run();
      d.close();
    };
    write(`INSERT INTO redirect_accounts (reseller_id,vendor,access_key_id,access_key,base_url,status)
           VALUES (NULL,'yealink','AK-old','key-old','https://169.254.169.254/latest','ok')`);
    try {
      const res = await api('/provisioning/vendor-console?vendor=yealink', { token: superToken });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const said = res.body.problems.find((p) => p.startsWith('the platform:'));
      assert.match(said ?? '', /The saved vendor API address cannot be used/, res.body.problems.join(' | '));
      // Nothing was asked of that account, so nothing may be claimed about
      // what the vendor holds for it -- not even one MAC at a time.
      assert.doesNotMatch(said, /one MAC at a time/);

      // And the Test connection button says the same, as an answer.
      const tested = await api('/provisioning/redirect-account/test', { method: 'POST', token: superToken, body: { vendor: 'yealink' } });
      assert.equal(tested.status, 200, JSON.stringify(tested.body));
      assert.equal(tested.body.data.ok, false);
      assert.match(tested.body.data.detail, /cannot be used/);
    } finally {
      write("DELETE FROM redirect_accounts WHERE access_key_id = 'AK-old'");
    }
  });

  test('a make with no redirection service is refused rather than answered emptily', async () => {
    const res = await api('/provisioning/vendor-console?vendor=polycom', { token: superToken });
    assert.equal(res.status, 422);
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

  test("a reseller's copy is judged by its text, and can be restored", async () => {
    /**
     * The case that reached a customer. A copy is the only kind of starter a
     * reseller can edit, and it used to be "custom" to this route: no
     * standing, no Restore button, a 422 from the restore route, and an
     * upgrade that never looked at it. So a copy made before a placeholder
     * existed stayed without it for good, and the phone doctor -- which
     * recognised the copy by make and model -- told the operator to press a
     * button the page was not showing.
     */
    const platform = (await api('/provisioning/models', { token: resellerToken })).body.data.find(
      (m) => m.reseller_id === null && m.standing === 'current',
    );
    assert.ok(platform, 'no shipped starter to copy');
    const made = await api(`/provisioning/models/${platform.id}/copy`, { method: 'POST', token: resellerToken });
    assert.equal(made.status, 201);
    const id = made.body.data.id;
    const mine = async () =>
      (await api('/provisioning/models', { token: resellerToken })).body.data.find((m) => m.id === id);

    // Fresh from the copy: the shipped text, and says whose it is.
    let m = await mine();
    assert.equal(m.shipped, true, 'a copy of a starter is a starter');
    assert.equal(m.standing, 'current');
    assert.equal(m.copy, true);

    // Saved from Windows: every line ending changed, no parameter did.
    const crlf = await api(`/provisioning/models/${id}`, {
      method: 'PATCH',
      token: resellerToken,
      body: { template: platform.template.replace(/\n/g, '  \r\n') },
    });
    assert.equal(crlf.status, 200, JSON.stringify(crlf.body));
    m = await mine();
    assert.equal(m.standing, 'current', 'line endings are not an edit');

    // A real edit: edited, and it says what differs.
    const edit = await api(`/provisioning/models/${id}`, {
      method: 'PATCH',
      token: resellerToken,
      body: { template: `${platform.template}## reseller one was here\naccount.1.dtmf.type = 2\n` },
    });
    assert.equal(edit.status, 200, JSON.stringify(edit.body));
    m = await mine();
    assert.equal(m.standing, 'edited');
    assert.deepEqual(m.drift.added, ['## reseller one was here', 'account.1.dtmf.type = 2']);
    assert.deepEqual(m.drift.removed, []);
    assert.match(m.drift.summary, /2 line\(s\) added/);

    // A competitor gets the same answer as for any row that is not theirs.
    const theirs = await api(`/provisioning/models/${id}/restore`, { method: 'POST', token: otherResellerToken });
    assert.equal(theirs.status, 404);

    // The owner can put it back -- the route used to say there was nothing
    // to restore a copy to.
    const back = await api(`/provisioning/models/${id}/restore`, { method: 'POST', token: resellerToken });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(back.body.data.template, platform.template);
    assert.equal(back.body.data.reseller_id, 1, 'restoring must not hand the row to the platform');
    assert.match(back.body.data.model, /copy/, 'restoring must not rename it');
    m = await mine();
    assert.equal(m.standing, 'current');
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
    // The templates for that make, named -- up to three of them, because a
    // vendor with several families is exactly the case where "set a model"
    // is the sentence somebody cannot act on. Pinned as "names the one that
    // applies" rather than as the whole string: the platform ships two
    // Yealink templates now and will ship more, and an assertion on the
    // exact wording would fail every time one is added while the behaviour
    // it is checking stayed right.
    assert.match(res.body.error, /Recorded as a Yealink T54W/);
    assert.match(res.body.error, /Yealink T4x \/ T5x series/);
    assert.match(res.body.error, /is probably the one\.$/);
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

describe('the endpoint the phones talk to', () => {
  /**
   * The only route in the portal that hands a SIP password to a request
   * carrying no session, because a phone booting for the first time has
   * nothing to sign in with. Everything here is about what stands between the
   * URL and a stranger reading a customer's credentials.
   *
   * Run with PROVISIONING_ALLOW_HTTP, which is the lab switch -- these run
   * over plain HTTP against 127.0.0.1, and the refusal that setting overrides
   * has a test of its own below.
   */
  let dir2;
  let proc2;
  let BASE2;
  let ROOT2;
  let token;
  let admin;
  let deviceId;
  let dbPath2;

  const call = (path, { auth, headers = {} } = {}) =>
    fetch(`${ROOT2}${path}`, {
      headers: {
        ...headers,
        ...(auth ? { authorization: `Basic ${Buffer.from(auth).toString('base64')}` } : {}),
      },
    });

  const api2 = async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(`${BASE2}${p}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${admin}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  before(async () => {
    dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'prov-http-'));
    const dbPath = path.join(dir2, 'test.db');
    dbPath2 = dbPath;
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const pw = bcrypt.hashSync('test-password-1234', 4);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id)
                     VALUES ('c@x.com','C',?,'customer_admin',1,1)\`).run(pw);
         db.prepare("INSERT INTO users (email,name,password_hash,role) VALUES ('s@x.com','S',?,'super_admin')").run(pw);
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','Dana')").run();
         const m = db.prepare(\`INSERT INTO phone_models (vendor,model,file_pattern,format,template)
                               VALUES ('Testphone','TP-1','{mac}.cfg','text','user = {{sip_username}}
pass = {{sip_password}}
{{autoprovision_yealink}}')\`).run();
         db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,label,mac_address,phone_model_id,
                                          sip_username,sip_password)
                     VALUES (1,1,11,'Dana desk','001565aabbcc',?,'acme-aa11bb','sip-secret-1')\`)
           .run(m.lastInsertRowid);
         // A second account, to prove one account's token cannot fetch
         // another's handset.
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (2,1,'Other','other','o.x')").run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    proc2 = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        // Not a test about the second factor. Enrolment is required platform-wide
        // by default now, and it would hold every sign-in below at the enrol
        // step -- see mfaRequirement() in middleware/auth.js.
        MFA_REQUIRED: 'false',
        SIP_REGISTRAR_HOST: 'sip.example.com',
        PUBLIC_BASE_URL: 'https://portal.example.com',
        // The lab switch, so these can run over plain HTTP on the loopback --
        // which means this server must not look like production, or preflight
        // (rightly) refuses to start it. '' keeps demo endpoints off without
        // DEMO_MODE:'false', which is one of the two things that mark a host
        // as production.
        DEMO_MODE: '',
        PROVISIONING_ALLOW_HTTP: 'true',
        // These suites fetch far more often than a phone does, and the limiter
        // keys on the address -- so without this, adding a test makes some
        // later one fail with a 429 that says nothing about either.
        PROVISIONING_RATE_LIMIT: '10000',
      },
    });
    ROOT2 = proc2.origin;
    BASE2 = `${ROOT2}/api`;
    admin = (
      await (
        await fetch(`${BASE2}/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'c@x.com', password: 'test-password-1234' }),
        })
      ).json()
    ).token;
    deviceId = 1;
  });

  after(() => {
    proc2?.stop();
    fs.rmSync(dir2, { recursive: true, force: true });
  });

  test('there is no URL until somebody turns one on', async () => {
    // A route that hands out SIP passwords should exist because it was asked
    // for, not because the software was installed.
    const before = await api2('/provisioning/server');
    assert.equal(before.body.data.enabled, false);

    const on = await api2('/provisioning/server/token', { method: 'POST' });
    assert.equal(on.status, 200);
    assert.match(on.body.data.url, /^https:\/\/portal\.example\.com\/prov\/[0-9a-f]{32}\/$/);
    token = /\/prov\/([0-9a-f]{32})\//.exec(on.body.data.url)[1];
  });

  test('an account with a URL serves its phones whenever they ask', async () => {
    // There is no window to be outside of any more, and no switch that turns
    // this off. A phone the vendor's cloud redirects here boots at a moment
    // nobody chose -- unboxed at a customer site, or factory reset by somebody
    // who is not us -- and a window it happened to arrive outside of was a
    // handset that came up blank with nothing on any screen saying why.
    const res = await call(`/prov/${token}/001565aabbcc.cfg`);
    assert.equal(res.status, 200);
    // Twice, and a third time. The old rule spent the one chance on the first
    // fetch, so a reboot was refused by design.
    assert.equal((await call(`/prov/${token}/001565aabbcc.cfg`)).status, 200);
    assert.equal((await call(`/prov/${token}/001565aabbcc.cfg`)).status, 200);
  });

  test('opened, the phone gets exactly its own file', async () => {
    const open = await api2(`/provisioning/devices/${deviceId}/open`, {
      method: 'POST',
      body: { minutes: 10 },
    });
    assert.equal(open.status, 200);
    assert.equal(open.body.filename, '001565aabbcc.cfg');

    const res = await call(`/prov/${token}/001565aabbcc.cfg`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /^user = acme-aa11bb$/m);
    assert.match(body, /^pass = sip-secret-1$/m);
    // Nothing between here and the phone should keep a copy.
    assert.match(res.headers.get('cache-control'), /no-store/);
  });

  test('and the fetch is still recorded against the phone', async () => {
    // The window closing on the first fetch used to be what made a URL that
    // hands out SIP passwords safe to leave reachable. That job now belongs
    // entirely to the credential, so what is left here is the record: the only
    // evidence a handset ever collected its file.
    const status = await api2('/provisioning/status');
    const phone = status.body.data.ready.find((r) => r.device_id === deviceId);
    assert.equal(phone.open, true);
    assert.ok(phone.provisioned_at, 'the fetch was not recorded on the device');
  });

  test('a successful fetch clears the refusal', async () => {
    // Otherwise a stale warning outlives the problem and the screen keeps
    // reporting a fault that is fixed.
    await api2(`/provisioning/devices/${deviceId}/open`, { method: 'POST' });
    assert.equal((await call(`/prov/${token}/001565aabbcc.cfg`)).status, 200);

    const status = await api2('/provisioning/status');
    const phone = status.body.data.ready.find((r) => r.device_id === deviceId);
    assert.equal(phone.refused_at, null);
    assert.equal(phone.refused_reason, '');
  });

  test('a MAC this account does not own is not found', async () => {
    await api2(`/provisioning/devices/${deviceId}/open`, { method: 'POST' });
    assert.equal((await call(`/prov/${token}/00156500ffff.cfg`)).status, 404);
    // Nor is a file name with no MAC in it at all.
    assert.equal((await call(`/prov/${token}/sip.cfg`)).status, 404);
  });

  test('a wrong token is refused and recorded', async () => {
    assert.equal((await call(`/prov/${'0'.repeat(32)}/001565aabbcc.cfg`)).status, 404);
    // Too short to be a token: refused before the database is touched.
    assert.equal((await call('/prov/abc/001565aabbcc.cfg')).status, 404);

    // Read from the database rather than through the portal: a token that
    // resolves to no account belongs to no account either, so the row has no
    // tenant and is invisible to a customer's own activity log -- which is
    // correct, and means this has to be checked from outside.
    const Database = (await import('better-sqlite3')).default;
    const audit = new Database(dbPath2, { readonly: true });
    const rows = audit
      .prepare("SELECT * FROM audit_log WHERE action = 'provisioning.unknown_token'")
      .all();
    audit.close();
    assert.ok(rows.length, 'a wrong token was not recorded');
    // And what was recorded does not itself contain the guess, so a log full
    // of attempts is not a list of near-miss tokens.
    assert.doesNotMatch(rows[0].detail ?? '', /[0-9a-f]{32}/);
  });

  test('a served file is recorded against the phone, with where it came from', async () => {
    // The only record that a handset ever collected its file, and the only way
    // to tell a phone provisioning itself from somebody walking the URL.
    const log = await api2('/system/audit?limit=50');
    const served = log.body.data.find((a) => a.action === 'provisioning.served');
    assert.ok(served, 'the fetch was not recorded');
    assert.doesNotMatch(served.detail ?? '', /sip-secret/);
  });

  test('credentials, when set, are required', async () => {
    const made = await api2(`/provisioning/devices/${deviceId}/credentials`, { method: 'POST' });
    assert.equal(made.status, 200);
    const { user, password } = made.body.data;
    await api2(`/provisioning/devices/${deviceId}/open`, { method: 'POST' });

    const bare = await call(`/prov/${token}/001565aabbcc.cfg`);
    assert.equal(bare.status, 401);
    assert.match(bare.headers.get('www-authenticate'), /^Basic realm=/);

    assert.equal((await call(`/prov/${token}/001565aabbcc.cfg`, { auth: `${user}:wrong` })).status, 401);
    const ok = await call(`/prov/${token}/001565aabbcc.cfg`, { auth: `${user}:${password}` });
    assert.equal(ok.status, 200);

    await api2(`/provisioning/devices/${deviceId}/credentials`, { method: 'POST', body: { clear: true } });
  });

  test('the account credential does not lock out a phone that was never given one', async () => {
    // The account's credential belongs to the vendor's cloud. It is minted the
    // first time anything registers a handset -- or merely reads it -- and it
    // is one per account, so from that moment it exists for every phone on the
    // account including the ones no cloud has ever heard of.
    //
    // Those phones provision through a window, and a window is the thing they
    // have. Asking them instead for a password that was never issued to them,
    // and that nothing in the portal can hand them, refuses a handset nobody
    // has misconfigured -- and it happens without anyone touching a phone.
    // Reading does not create it -- that is its own fix below. Asking does.
    assert.equal((await api2('/provisioning/account-credentials')).body.data, null);
    const account = await api2('/provisioning/account-credentials', { method: 'POST' });
    assert.equal(account.status, 200);
    assert.ok(account.body.data.user, 'the account has no credential to test against');

    await api2(`/provisioning/devices/${deviceId}/open`, { method: 'POST' });
    const bare = await call(`/prov/${token}/001565aabbcc.cfg`);
    assert.equal(bare.status, 200, 'a window was open and the phone was still refused');

    // The account's credential is still a way in -- that is what the cloud
    // sends, and the second phone on an account has nothing else.
    await api2(`/provisioning/devices/${deviceId}/open`, { method: 'POST' });
    const withAccount = await call(`/prov/${token}/001565aabbcc.cfg`, {
      auth: `${account.body.data.user}:${account.body.data.password}`,
    });
    assert.equal(withAccount.status, 200);

    // And always-available, which lives in the same branch the credential made
    // unreachable.
    await api2('/provisioning/server', { method: 'PATCH', body: { always: true } });
    assert.equal((await call(`/prov/${token}/001565aabbcc.cfg`)).status, 200);
    await api2('/provisioning/server', { method: 'PATCH', body: { always: false } });
  });

  test('the account credential can be read, made and taken away again', async () => {
    // There was no way back. Nothing anywhere cleared this column -- not the
    // device-level clear, not rotating the token, not deleting the URL -- so
    // an account that had one had it for good.
    const read = await api2('/provisioning/account-credentials');
    assert.equal(read.status, 200);
    assert.ok(read.body.data.user, 'the credential made above is not readable');

    const cleared = await api2('/provisioning/account-credentials', { method: 'DELETE' });
    assert.equal(cleared.status, 200);
    assert.equal((await api2('/provisioning/account-credentials')).body.data, null);

    // And made again on request, which is the only thing that makes one now.
    const again = await api2('/provisioning/account-credentials', { method: 'POST' });
    assert.equal(again.status, 200);
    assert.ok(again.body.data.user);
  });

  test('a phone with its own credential is still gated by it, window or not', async () => {
    // The other half, and the reason this cannot simply fall back to the
    // window: a handset that has been issued a password is held to it. A
    // leftover window must not let a phone in that the credential is refusing.
    const made = await api2(`/provisioning/devices/${deviceId}/credentials`, { method: 'POST' });
    const { user, password } = made.body.data;
    await api2(`/provisioning/devices/${deviceId}/open`, { method: 'POST' });

    assert.equal((await call(`/prov/${token}/001565aabbcc.cfg`)).status, 401);
    assert.equal((await call(`/prov/${token}/001565aabbcc.cfg`, { auth: `${user}:wrong` })).status, 401);
    assert.equal((await call(`/prov/${token}/001565aabbcc.cfg`, { auth: `${user}:${password}` })).status, 200);

    await api2(`/provisioning/devices/${deviceId}/credentials`, { method: 'POST', body: { clear: true } });
  });

  /**
   * The file has to carry the phone's way back in.
   *
   * A vendor cloud redirects a handset once and the phone then uses whatever
   * it stored, so a file that writes no server address produces a device that
   * provisions perfectly on day one and never checks again -- silently, with
   * nothing to see but a "last fetched" date that stops moving.
   *
   * What is proved here is the round trip rather than the presence of a
   * string: the credential the phone is handed in its own config file is used,
   * as a phone would use it, to fetch that file again. A block that wrote a
   * plausible-looking credential the endpoint did not accept would pass any
   * assertion about the text and lock a fleet out on its second boot.
   */
  test('the file hands the phone a server address and a credential that works', async () => {
    const made = await api2(`/provisioning/devices/${deviceId}/credentials`, { method: 'POST' });
    const { user, password } = made.body.data;
    await api2('/provisioning/server', { method: 'PATCH', body: { always: true } });

    const served = await call(`/prov/${token}/001565aabbcc.cfg`, { auth: `${user}:${password}` });
    assert.equal(served.status, 200);
    const file = await served.text();

    // The address it will ask next time, and it must be this account's.
    const url = /static\.auto_provision\.server\.url = (\S+)/.exec(file)?.[1];
    assert.ok(url, 'the file told the phone nothing about where to fetch from');
    assert.ok(url.includes(`/prov/${token}/`), `the phone was pointed at ${url}`);

    // And the credential, used exactly as the phone would use it.
    const fileUser = /static\.auto_provision\.server\.username = (\S+)/.exec(file)?.[1];
    const filePass = /static\.auto_provision\.server\.password = (\S+)/.exec(file)?.[1];
    assert.ok(fileUser && filePass, 'the file carried no credential');
    const again = await call(`/prov/${token}/001565aabbcc.cfg`, { auth: `${fileUser}:${filePass}` });
    assert.equal(again.status, 200, 'the credential in the file was refused by the endpoint');

    await api2(`/provisioning/devices/${deviceId}/credentials`, { method: 'POST', body: { clear: true } });
    await api2('/provisioning/server', { method: 'PATCH', body: { always: false } });
  });

  /**
   * The regression that writing this feature caused, and the reason the block
   * renders to nothing rather than to a blank.
   *
   * `provisioning_user` on the row is what the endpoint reads to decide a
   * phone must authenticate. Creating one while *rendering* a file therefore
   * switched every device on the platform out of the installer-window flow at
   * a stroke: the Open button disappears, and a handset standing on a desk
   * with no credential yet cannot be served at all.
   */
  test('rendering a file never gives a phone credentials it did not have', async () => {
    const credentialed = async () =>
      (await api2('/provisioning/status')).body.data.ready.find((p) => p.device_id === deviceId)
        ?.has_credentials;
    assert.equal(await credentialed(), false);

    await api2(`/provisioning/devices/${deviceId}/open`, { method: 'POST' });
    // Rendered here, and rendered again by the fetch below.
    assert.equal((await api2(`/provisioning/devices/${deviceId}/file`)).status, 200);

    assert.equal(await credentialed(), false, 'rendering minted a credential');

    // And the window still works, which is the thing that broke.
    assert.equal((await call(`/prov/${token}/001565aabbcc.cfg`)).status, 200);
  });

  test('a phone shows its account\'s time, or its own user\'s where they have set one', async () => {
    /**
     * The zone reaches a phone as numbers worked out from it, not as its
     * name. Whose zone: the person's own, for somebody working in another
     * state than the office, and otherwise the account's. One nobody has
     * heard of is passed over, not handed to a phone.
     */
    const Database = (await import('better-sqlite3')).default;
    const d = new Database(dbPath2);
    const model = d.prepare('SELECT phone_model_id AS id FROM devices WHERE id = ?').get(deviceId).id;
    const before = d.prepare('SELECT template FROM phone_models WHERE id = ?').get(model).template;
    const file = async () => {
      const res = await fetch(`${BASE2}/provisioning/devices/${deviceId}/file`, { headers: { authorization: `Bearer ${admin}` } });
      assert.equal(res.status, 200);
      return res.text();
    };
    try {
      d.prepare('UPDATE phone_models SET template = ? WHERE id = ?').run('zone = {{timezone}}\n{{time_yealink}}\n', model);
      d.prepare("UPDATE tenants SET timezone = 'America/Chicago' WHERE id = 1").run();
      let text = await file();
      assert.match(text, /^zone = America\/Chicago$/m);
      assert.match(text, /^local_time\.time_zone = -6$/m);
      assert.match(text, /^local_time\.start_time = 3\/2\/7\/2$/m);

      d.prepare("UPDATE extensions SET timezone = 'America/Phoenix' WHERE id = 11").run();
      text = await file();
      assert.match(text, /^local_time\.time_zone = -7$/m);
      assert.match(text, /^local_time\.summer_time = 0$/m, 'Arizona does not change its clocks');

      d.prepare("UPDATE extensions SET timezone = 'Mars/Olympus' WHERE id = 11").run();
      text = await file();
      assert.match(text, /^zone = America\/Chicago$/m, 'a zone nobody knows fell through to a phone');
      assert.match(text, /^local_time\.time_zone = -6$/m);
    } finally {
      d.prepare('UPDATE phone_models SET template = ? WHERE id = ?').run(before, model);
      d.prepare("UPDATE tenants SET timezone = 'America/New_York' WHERE id = 1").run();
      d.prepare("UPDATE extensions SET timezone = '' WHERE id = 11").run();
      d.close();
    }

    // And an account cannot be given a zone the server cannot turn into one.
    const bad = await api2('/tenants/1', { method: 'PATCH', body: { timezone: 'Mars/Olympus' } });
    assert.equal(bad.status, 422, JSON.stringify(bad.body));
    const good = await api2('/tenants/1', { method: 'PATCH', body: { timezone: 'America/Denver' } });
    assert.equal(good.status, 200, JSON.stringify(good.body));
    assert.equal(good.body.data.timezone, 'America/Denver');
    await api2('/tenants/1', { method: 'PATCH', body: { timezone: 'America/New_York' } });
  });

  /**
   * The one state a phone cannot leave on its own.
   *
   * Seen on a live deployment: a T58W, always-available switched on,
   * zero-touch showing failed, and the row reading "asked 3m ago — refused,
   * wrong or missing provisioning credentials".
   *
   * A handset holding its own password is held to it, and a window does not
   * let it in. That is right for a phone that *has* the password and wrong for
   * one that never received it -- which is what a registration that failed
   * after the credential was minted leaves behind. The vendor never carried
   * it, the config file it would have arrived in is refused, and the Open
   * button is hidden precisely because the credential exists. Every door is
   * shut, at a site nobody here can reach.
   */
  test('a phone held to a password it never got is told how to get out', async () => {
    await api2(`/provisioning/devices/${deviceId}/credentials`, { method: 'POST' });
    await api2('/provisioning/server', { method: 'PATCH', body: { always: true } });

    // Always-available, and still refused: the credential is a gate.
    const refused = await call(`/prov/${token}/001565aabbcc.cfg`);
    assert.equal(refused.status, 401);

    const row = (await api2('/provisioning/status')).body.data.ready
      .find((p) => p.device_id === deviceId);
    // The message has to name the way out, not restate the symptom. "wrong or
    // missing provisioning credentials" is true and leaves somebody staring at
    // a phone with nothing to press.
    assert.match(row.refused_reason, /never been given/);
    assert.match(row.refused_reason, /clear the password/i);

    // And clearing it ends the deadlock: the phone fetches through the
    // account, and the file it gets carries the credential for next time.
    await api2(`/provisioning/devices/${deviceId}/credentials`, {
      method: 'POST',
      body: { clear: true },
    });
    assert.equal((await call(`/prov/${token}/001565aabbcc.cfg`)).status, 200);

    await api2('/provisioning/server', { method: 'PATCH', body: { always: false } });
  });

  test('a phone sending the wrong password is told something different', async () => {
    // Two faults, two remedies. A handset that sends nothing was never given
    // one; a handset that sends the wrong thing was set up before the password
    // was last changed. Reporting both the same way sends somebody looking in
    // the wrong place.
    const made = await api2(`/provisioning/devices/${deviceId}/credentials`, { method: 'POST' });
    const { user } = made.body.data;
    await api2('/provisioning/server', { method: 'PATCH', body: { always: true } });

    assert.equal((await call(`/prov/${token}/001565aabbcc.cfg`, { auth: `${user}:stale` })).status, 401);
    const row = (await api2('/provisioning/status')).body.data.ready
      .find((p) => p.device_id === deviceId);
    assert.match(row.refused_reason, /not the one on its record/);

    await api2(`/provisioning/devices/${deviceId}/credentials`, { method: 'POST', body: { clear: true } });
    await api2('/provisioning/server', { method: 'PATCH', body: { always: false } });
  });

  test('a row that still says window-only is served anyway', async () => {
    /**
     * Belt and braces on the rule above, and it is the state a
     * partly-migrated database is actually in: `provisioning_always` is a
     * column, the backfill sets it and issuing a URL sets it, but a row
     * written by hand or by an older release can still hold 0 while carrying
     * a perfectly good token.
     *
     * Having a URL is what decides now, so such a row serves its phones
     * regardless of what the column says. Without this the guarantee would be
     * true only for accounts the backfill happened to reach.
     */
    const Database = (await import('better-sqlite3')).default;
    const d = new Database(dbPath2);
    d.prepare('UPDATE tenants SET provisioning_always = 0 WHERE id = 1').run();
    // And no window either, or this would pass on a leftover one opened by an
    // earlier test rather than on the rule being tested. Nothing clears
    // `provisioning_until` any more, so those do now outlive the fetch.
    d.prepare('UPDATE devices SET provisioning_until = NULL WHERE id = ?').run(deviceId);
    d.close();

    assert.equal((await call(`/prov/${token}/001565aabbcc.cfg`)).status, 200);
    // And the screen agrees with the endpoint, which is the other half: a
    // portal reporting "window only" about a phone being served continuously
    // is how somebody ends up debugging the wrong thing.
    const row = (await api2('/provisioning/status')).body.data.ready
      .find((r) => r.device_id === deviceId);
    assert.equal(row.always, true);
    assert.equal(row.open, true);
  });

  test('and it cannot be switched back to a window', async () => {
    // The switch is gone rather than defaulted, because the failure it caused
    // is silent and lands at somebody else's site: a phone redirected here by
    // RPS or FDPS boots when it is unboxed or factory reset, and a window it
    // arrives outside of is a handset that comes up blank.
    const refused = await api2('/provisioning/server', { method: 'PATCH', body: { always: false } });
    assert.equal(refused.status, 409);
    assert.match(JSON.stringify(refused.body), /cannot be turned off/i);

    // And the phone is still served, which is the thing that matters.
    assert.equal((await call(`/prov/${token}/001565aabbcc.cfg`)).status, 200);
  });

  /**
   * The file a Yealink actually asks for first.
   *
   * V81 and later request `<mac>.boot` before anything else and then download
   * only the configuration files that boot file names. Nothing here knew that,
   * and the file name is matched on the twelve hex digits in it -- so
   * `001565aabbcc.boot` found the right handset and was answered with the
   * *configuration*. The phone read that as a boot file, found no `include`
   * statements in it, and downloaded nothing.
   *
   * Every screen here showed a healthy serve: 200, last-fetched moved, no
   * refusal. Reported from a live deployment as "reached out on a factory
   * default reboot, but it never grabbed the file".
   */
  test('a boot file is answered with a boot file, not with the configuration', async () => {
    await api2(`/provisioning/devices/${deviceId}/open`, { method: 'POST' });
    const before = (await api2('/provisioning/status')).body.data.ready
      .find((r) => r.device_id === deviceId);
    assert.ok(before.provisioned_at, 'expected an earlier fetch to compare against');

    const res = await call(`/prov/${token}/001565aabbcc.boot`);
    assert.equal(res.status, 200);
    const body = await res.text();

    // Verbatim, and first. Yealink ignores a boot file without this exact line,
    // which fails the same silent way as serving the wrong file entirely.
    assert.equal(body.split('\n')[0], '#!version:1.0.0.1');
    // The whole point of the document: the name of the file to go and read.
    assert.match(body, /^include:config <001565aabbcc\.cfg>$/m);
    // And not the configuration, which is what it used to be.
    assert.doesNotMatch(body, /sip-secret-1/);

    // Serving it is not a fetch and does not spend the phone's one window. The
    // handset has been told where its configuration is and has not yet asked
    // for it, so recording a fetch here would be a lie -- and consuming the
    // window would refuse the request that matters, which is the next one.
    const after = (await api2('/provisioning/status')).body.data.ready
      .find((r) => r.device_id === deviceId);
    assert.equal(after.provisioned_at, before.provisioned_at, 'the boot file was recorded as a fetch');
    assert.equal(after.open, true, 'serving the boot file spent the window');

    // ...and so the request that matters still succeeds.
    const cfg = await call(`/prov/${token}/001565aabbcc.cfg`);
    assert.equal(cfg.status, 200);
    assert.match(await cfg.text(), /^pass = sip-secret-1$/m);
  });

  test('and a boot file collected with no configuration behind it is visible', async () => {
    // The state worth being able to see: the phone reached the portal, was
    // given the list, and never came back for what was on it. Without its own
    // record that is indistinguishable from a handset that never asked at all.
    const log = await api2('/system/audit?limit=50');
    const boot = log.body.data.find((a) => a.action === 'provisioning.boot_served');
    assert.ok(boot, 'nothing recorded that the phone collected its boot file');
    assert.doesNotMatch(boot.detail ?? '', /sip-secret/);
  });

  test('the URL is permanent: it cannot be reissued or switched off', async () => {
    /**
     * Rotating used to be the revocation, and losing it is the real cost of
     * this. What it also did, every time, was invalidate the copy of this
     * address held in the vendor's cloud for every phone registered through
     * RPS or FDPS -- and the copy written into each handset by the file it
     * fetched. Both stop resolving at once, in every phone on the account, at
     * sites nobody here can reach, and nothing reports it because nothing has
     * failed yet: it surfaces weeks later as a handset that was factory reset
     * and came up blank.
     *
     * What stands in its place is the credential, which is what the endpoint
     * actually checks and can still be reissued for one phone at a time.
     */
    const old = token;
    assert.equal((await call(`/prov/${old}/001565aabbcc.cfg`)).status, 200);

    // Asking again returns the URL there is, not a new one.
    const again = await api2('/provisioning/server/token', { method: 'POST' });
    assert.equal(again.status, 200);
    assert.equal(/\/prov\/([0-9a-f]{32})\//.exec(again.body.data.url)[1], old,
      'pressing this twice changed the account URL');
    assert.equal((await call(`/prov/${old}/001565aabbcc.cfg`)).status, 200);

    // And it cannot be taken away. Refused with a reason rather than 404,
    // which would read as a wrong path and send somebody looking for the
    // right one.
    const off = await api2('/provisioning/server/token', { method: 'DELETE' });
    assert.equal(off.status, 409);
    assert.match(JSON.stringify(off.body), /cannot be switched off/i);
    assert.equal((await call(`/prov/${old}/001565aabbcc.cfg`)).status, 200);
  });

  test('the audit trail never contains the token', async () => {
    // It is the credential in the URL. A log somebody can read is not a place
    // for it.
    const log = await api2('/system/audit?limit=100');
    for (const row of log.body.data) {
      assert.doesNotMatch(String(row.detail ?? ''), /[0-9a-f]{32}/);
    }
  });
});

describe('registering a phone with the vendor, so it never has to be touched', () => {
  /**
   * The zero-touch case: phones at customer sites nobody here can reach. The
   * portal registers the MAC with the vendor's redirection service, pointing
   * it at the account URL, and gives the handset a password so that URL is
   * safe to leave reachable for whenever the phone eventually boots.
   *
   * Run with REDIRECT_FORCE_SIMULATED, so no request leaves the process -- the
   * live Yealink call is the one thing these cannot exercise, and it has its
   * own answer in the Test connection button.
   */
  let dir4;
  let proc4;
  let base4;
  let admin4;
  let dbPath4;

  const api4 = async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(`${base4}/api${p}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${admin4}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  before(async () => {
    dir4 = fs.mkdtempSync(path.join(os.tmpdir(), 'prov-rps-'));
    dbPath4 = path.join(dir4, 'test.db');
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const pw = bcrypt.hashSync('test-password-1234', 4);
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role,reseller_id,tenant_id)
                     VALUES ('c@x.com','C',?,'customer_admin',1,1)\`).run(pw);
         db.prepare("INSERT INTO users (email,name,password_hash,role) VALUES ('s@x.com','S',?,'super_admin')").run(pw);
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','Dana')").run();
         const m = db.prepare(\`INSERT INTO phone_models (vendor,model,file_pattern,format,template)
                               VALUES ('Yealink','T54W','{mac}.cfg','text','user = {{sip_username}}')\`).run();
         db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,label,mac_address,phone_model_id,sip_username,sip_password)
                     VALUES (1,1,11,'Dana desk','001565aabbcc',?,'acme-aa11bb','sip-secret-1')\`).run(m.lastInsertRowid);
         // A phone with no MAC, to prove bulk names the ones it cannot do.
         db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,label,phone_model_id,sip_username,sip_password)
                     VALUES (2,1,11,'No MAC phone',?,'acme-bb22cc','sip-secret-2')\`).run(m.lastInsertRowid);
         // Two more on the same account, both fully renderable. The credential
         // the vendor is given is per account, so "does the second phone get
         // served" is a question that needs a second phone.
         db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,label,mac_address,phone_model_id,sip_username,sip_password)
                     VALUES (3,1,11,'Desk one','001565008801',?,'acme-cc33dd','sip-secret-3')\`).run(m.lastInsertRowid);
         db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,label,mac_address,phone_model_id,sip_username,sip_password)
                     VALUES (4,1,11,'Desk two','001565008802',?,'acme-dd44ee','sip-secret-4')\`).run(m.lastInsertRowid);
         db.prepare("UPDATE devices SET serial_number='SN-OLD' WHERE id=4").run();
         // Nothing provisions these, so somebody has to type their password.
         db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,label,sip_username,sip_password)
                     VALUES (5,1,11,'Bare softphone','acme-ee55ff','sip-secret-5')\`).run();
         const empty = db.prepare(\`INSERT INTO phone_models (vendor,model,file_pattern,format,template)
                                   VALUES ('Yealink','T31P','{mac}.cfg','text','')\`).run();
         db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,label,mac_address,phone_model_id,sip_username,sip_password)
                     VALUES (6,1,11,'Model but no template','001565008803',?,'acme-ff66gg','sip-secret-6')\`)
           .run(empty.lastInsertRowid);
         // An app install, which is handed its credential at sign-in.
         db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,label,kind,install_id,sip_username,sip_password)
                     VALUES (7,1,11,'Dana iPhone','mobile','inst-1','acme-gg77hh','sip-secret-7')\`).run();
         // A second make, because the Event header sent to a phone depends on
         // it: Yealink documents reboot=true and Polycom does not, so a suite
         // with one vendor in it cannot tell a mapping from a constant.
         const vvx = db.prepare(\`INSERT INTO phone_models (vendor,model,file_pattern,format,template)
                                 VALUES ('Polycom','VVX 450','{mac}.cfg','xml','<ALL user="{{sip_username}}"/>')\`).run();
         db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,label,mac_address,phone_model_id,sip_username,sip_password)
                     VALUES (8,1,11,'Reception VVX','0004f2001122',?,'acme-hh88ii','sip-secret-8')\`)
           .run(vvx.lastInsertRowid);
         // The reseller's Yealink account. The key is never really used --
         // REDIRECT_FORCE_SIMULATED stands in for the live call -- but its
         // presence is what says "this vendor is set up".
         db.prepare(\`INSERT INTO redirect_accounts (reseller_id,vendor,access_key_id,access_key,status)
                     VALUES (1,'yealink','AK-test','key-test','ok')\`).run();`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath4 }, stdio: 'pipe' },
    );

    proc4 = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath4,
        JWT_SECRET: 'a'.repeat(48),
        // A lab config must not claim production -- see the suite above.
        DEMO_MODE: '',
        SKIP_WEB_BUILD: '1',
        // Not a test about the second factor. Enrolment is required platform-wide
        // by default now, and it would hold every sign-in below at the enrol
        // step -- see mfaRequirement() in middleware/auth.js.
        MFA_REQUIRED: 'false',
        SIP_REGISTRAR_HOST: 'sip.example.com',
        PUBLIC_BASE_URL: 'https://portal.example.com',
        PROVISIONING_ALLOW_HTTP: 'true',
        // These suites fetch far more often than a phone does, and the limiter
        // keys on the address -- so without this, adding a test makes some
        // later one fail with a 429 that says nothing about either.
        PROVISIONING_RATE_LIMIT: '10000',
        // No request leaves the process; the flow is real, the vendor is not.
        REDIRECT_FORCE_SIMULATED: 'true',
      },
    });
    base4 = proc4.origin;
    admin4 = (
      await (
        await fetch(`${base4}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'c@x.com', password: 'test-password-1234' }),
        })
      ).json()
    ).token;
    // The account needs a URL to send phones to.
    await api4('/provisioning/server/token', { method: 'POST' });
  });

  after(() => {
    proc4?.stop();
    fs.rmSync(dir4, { recursive: true, force: true });
  });

  test('registering points the MAC here and makes the phone servable forever', async () => {
    const reg = await api4('/provisioning/devices/1/redirect', { method: 'POST' });
    assert.equal(reg.status, 200);
    assert.equal(reg.body.data.redirect_status, 'registered');
    // The whole reason a shipped phone works: it now has its own password, so
    // it is served whenever it boots rather than only inside a window.
    assert.equal(reg.body.data.has_credentials, true);

    const status = await api4('/provisioning/status');
    const phone = status.body.data.ready.find((r) => r.device_id === 1);
    assert.equal(phone.redirect_status, 'registered');
    // No window has been opened, and it is still servable -- that is the point.
    assert.equal(phone.open, true);
  });

  const token4 = async () => {
    const Database = (await import('better-sqlite3')).default;
    const d = new Database(dbPath4, { readonly: true });
    const t = d.prepare('SELECT provisioning_token FROM tenants WHERE id=1').get().provisioning_token;
    d.close();
    return t;
  };

  test('a fetch with the phone credentials works with no window at all', async () => {
    // The credentials the register call made, read back.
    const creds = await api4('/provisioning/devices/1/credentials', { method: 'POST' });
    const { user, password } = creds.body.data;
    const token = await token4();
    const res = await fetch(`${base4}/prov/${token}/001565aabbcc.cfg`, {
      headers: { authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` },
    });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /^user = acme-aa11bb$/m);

    // And without the credentials, refused -- the URL being permanently
    // reachable is only safe because of them.
    const bare = await fetch(`${base4}/prov/${token}/001565aabbcc.cfg`);
    assert.equal(bare.status, 401);
  });

  test('registering a phone with no MAC is refused, not half-done', async () => {
    const res = await api4('/provisioning/devices/2/redirect', { method: 'POST' });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /no MAC/i);
  });

  test('deregistering removes it from the vendor and leaves it removed', async () => {
    // Not back to '', which is "never attempted" -- the state the sweep
    // registers. That is what made a removal last a quarter of an hour.
    const res = await api4('/provisioning/devices/1/redirect', { method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.redirect_status, 'removed');

    // The screen people read says the same thing.
    const status = await api4('/provisioning/status');
    assert.equal(status.body.data.ready.find((r) => r.device_id === 1).redirect_status, 'removed');
  });

  test('editing a deregistered phone does not register it again', async () => {
    // A serial number is half of what identifies a handset to the vendor, so
    // changing one goes back to the cloud for any other phone. For this one it
    // is still an edit, not somebody asking for it to be registered.
    const res = await api4('/devices/1', { method: 'PATCH', body: { serial_number: 'SN-EDITED-1' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.redirect?.attempted, false);
    assert.equal(res.body.redirect?.removed, true);
    assert.equal((await deviceRow(1)).redirect_status, 'removed');
  });

  test('correcting the MAC of a deregistered phone does not register it again', async () => {
    // The MAC-change path clears the old MAC's outcome off the row, and used
    // to do it by writing '' -- which would have handed a removed phone back
    // to the sweep by a side door.
    const before = (await deviceRow(1)).mac_address;
    const res = await api4('/devices/1', { method: 'PATCH', body: { mac_address: '00:15:65:00:77:01' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.redirect?.removed, true);
    assert.equal((await deviceRow(1)).redirect_status, 'removed');
    // Put back, so the tests after this one find the phone they expect.
    await api4('/devices/1', { method: 'PATCH', body: { mac_address: before } });
    assert.equal((await deviceRow(1)).redirect_status, 'removed');
  });

  test('pressing Register on a deregistered phone is what brings it back', async () => {
    const reg = await api4('/provisioning/devices/1/redirect', { method: 'POST' });
    assert.equal(reg.status, 200);
    assert.equal(reg.body.data.redirect_status, 'registered');

    // Removed again, so the bulk register below starts from a removed phone.
    const gone = await api4('/provisioning/devices/1/redirect', { method: 'DELETE' });
    assert.equal(gone.body.data.redirect_status, 'removed');
  });

  test('bulk registers what it can and names what it cannot', async () => {
    const res = await api4('/provisioning/redirect/bulk', { method: 'POST' });
    assert.equal(res.status, 200);
    assert.ok(
      res.body.data.registered.some((r) => r.device_id === 1),
      'the phone with a MAC was not registered',
    );
    // Device 1 arrived here deregistered. Registering everything is a person
    // asking, so it is one of the things that ends a removal.
    assert.equal((await deviceRow(1)).redirect_status, 'registered');
    // Device 2 has no MAC, so it is not in the active-with-mac set at all --
    // bulk only visits phones it could plausibly register.
    assert.ok(!res.body.data.registered.some((r) => r.device_id === 2));
  });

  test('an address that cannot be used fails each phone by name, not the whole request', async () => {
    const Database = (await import('better-sqlite3')).default;
    const write = (sql) => {
      const d = new Database(dbPath4);
      d.prepare(sql).run();
      d.close();
    };
    write("UPDATE redirect_accounts SET base_url = 'https://169.254.169.254/latest' WHERE vendor = 'yealink'");
    try {
      const res = await api4('/provisioning/redirect/bulk', { method: 'POST' });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.data.registered, []);
      const failed = res.body.data.failed.find((f) => f.device_id === 1);
      assert.ok(failed, 'the phone that could not be registered was not named');
      assert.match(failed.error, /saved vendor API address cannot be used/);

      // One phone says why, in the vendor-refusal shape the screen expects.
      const one = await api4('/provisioning/devices/1/redirect', { method: 'POST' });
      assert.equal(one.status, 422);
      assert.match(one.body.error, /would not register .*cannot be used/);

    } finally {
      write("UPDATE redirect_accounts SET base_url = '' WHERE vendor = 'yealink'");
    }
    // Put right, it registers again -- nothing was left behind by the failure.
    const again = await api4('/provisioning/redirect/bulk', { method: 'POST' });
    assert.ok(again.body.data.registered.some((r) => r.device_id === 1));
  });

  test('a removal the vendor was never told about is not reported as done', async () => {
    // It used to be: the failure was swallowed, the row cleared, "removed"
    // logged and 200 returned, with the vendor still sending the handset to
    // this account. Somebody taking a phone off an account has to know when
    // it is still pointed there.
    const Database = (await import('better-sqlite3')).default;
    const sql = (text, ...args) => {
      const d = new Database(dbPath4);
      try {
        return /^select/i.test(text.trim()) ? d.prepare(text).all(...args) : d.prepare(text).run(...args);
      } finally {
        d.close();
      }
    };
    const logged = (action) => sql('SELECT count(*) AS n FROM audit_log WHERE action = ? AND entity_id = 1', action)[0].n;
    assert.equal(sql('SELECT redirect_status FROM devices WHERE id = 1')[0].redirect_status, 'registered');
    const removedBefore = logged('provisioning.redirect_removed');

    sql("UPDATE redirect_accounts SET base_url = 'https://169.254.169.254/latest' WHERE vendor = 'yealink'");
    try {
      const off = await api4('/provisioning/devices/1/redirect', { method: 'DELETE' });
      assert.equal(off.status, 502, JSON.stringify(off.body));
      assert.match(off.body.error, /was not told to stop sending .* here, so it still will: .*cannot be used/);
      const [row] = sql('SELECT redirect_status, redirect_error FROM devices WHERE id = 1');
      assert.equal(row.redirect_status, 'registered', 'the row says it is gone when the vendor still has it');
      assert.match(row.redirect_error, /Could not be removed at yealink/);
      assert.equal(logged('provisioning.redirect_removed'), removedBefore, 'a removal that did not happen was logged as one');
      assert.equal(logged('provisioning.redirect_remove_failed'), 1);
    } finally {
      sql("UPDATE redirect_accounts SET base_url = '' WHERE vendor = 'yealink'");
    }

    // With the address put right the same request does it, and says so.
    const off = await api4('/provisioning/devices/1/redirect', { method: 'DELETE' });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    // `removed`, not '': '' is "never attempted", which the sweep registers.
    assert.equal(off.body.data.redirect_status, 'removed');
    assert.equal(logged('provisioning.redirect_removed'), removedBefore + 1);
    // Left as the tests after this one expect to find it.
    const back = await api4('/provisioning/redirect/bulk', { method: 'POST' });
    assert.ok(back.body.data.registered.some((r) => r.device_id === 1));
  });

  test('the status view says which vendors can be registered automatically', async () => {
    // The buttons key off this: an account with a set-up vendor gets the
    // Register action, one without gets pointed at the manual path.
    const status = await api4('/provisioning/status');
    assert.equal(status.body.data.redirect.yealink, true);
  });

  /**
   * The same thing, without the button.
   *
   * The suite above proves the manual register works, which it always did.
   * These prove the wiring: that a phone added or corrected through the
   * ordinary device screens is registered without anybody going to the
   * provisioning page afterwards. That gap is the whole reason a handset ever
   * reached a customer pointing at nothing.
   */
  const deviceRow = async (id) => {
    const Database = (await import('better-sqlite3')).default;
    const d = new Database(dbPath4, { readonly: true });
    const row = d.prepare('SELECT * FROM devices WHERE id = ?').get(id);
    d.close();
    return row;
  };

  test('a second phone on the account is actually served, not just registered', async () => {
    // The end of the chain, walked for real: two phones added, both registered,
    // both fetching with the credential the vendor was given -- which is the
    // account's, because the vendor keeps it on one server entry per URL.
    //
    // With a per-handset credential this passed for the first phone and failed
    // for every other one, and the row said "registered" throughout. That is
    // the shape of failure this whole feature exists to prevent, so it is
    // pinned end to end rather than at the register call.
    const creds = await api4('/provisioning/account-credentials');
    const account = creds.body.data;

    for (const id of [3, 4]) {
      const reg = await api4(`/provisioning/devices/${id}/redirect`, { method: 'POST' });
      assert.equal(reg.status, 200, `device ${id} was not registered`);
      // The link that makes the rest of this mean anything: the credential the
      // *vendor* was handed. Without this the fetches below prove only that
      // the portal accepts a credential it was asked about, not that it is the
      // one a phone will actually arrive holding.
      assert.equal(reg.body.credential_user, account.user, `device ${id} gave the vendor its own credential`);
    }

    const token = await token4();
    const auth = `Basic ${Buffer.from(`${account.user}:${account.password}`).toString('base64')}`;

    for (const mac of ['001565008801', '001565008802']) {
      const res = await fetch(`${base4}/prov/${token}/${mac}.cfg`, { headers: { authorization: auth } });
      assert.equal(res.status, 200, `${mac} was refused its configuration`);
    }
  });

  test('adding a phone registers it, with nobody pressing anything', async () => {
    const res = await api4('/devices', {
      method: 'POST',
      body: { label: 'Reception', mac_address: '00:15:65:00:99:01', phone_model_id: 1, serial_number: 'SN-9901' },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.redirect?.ok, true);
    assert.equal((await deviceRow(res.body.data.id)).redirect_status, 'registered');
  });

  test('a phone added without a MAC is not a failure, and registers when the MAC arrives', async () => {
    // The commonest order of events: the phone is created when the order is
    // placed and the sticker is read a week later when the box is opened.
    const made = await api4('/devices', { method: 'POST', body: { label: 'Spare' } });
    assert.equal(made.body.redirect?.attempted, false);
    assert.equal((await deviceRow(made.body.data.id)).redirect_status ?? '', '');

    const fixed = await api4(`/devices/${made.body.data.id}`, {
      method: 'PATCH',
      body: { mac_address: '00:15:65:00:99:02', phone_model_id: 1, serial_number: 'SN-9902' },
    });
    assert.equal(fixed.body.redirect?.ok, true);
    assert.equal((await deviceRow(made.body.data.id)).redirect_status, 'registered');
  });

  test('correcting a mistyped MAC clears the old registration', async () => {
    const made = await api4('/devices', {
      method: 'POST',
      body: { label: 'Typo', mac_address: '00:15:65:00:99:03', phone_model_id: 1, serial_number: 'SN-9903' },
    });
    const id = made.body.data.id;

    const fixed = await api4(`/devices/${id}`, {
      method: 'PATCH',
      body: { mac_address: '00:15:65:00:99:04' },
    });
    assert.equal(fixed.body.redirect?.ok, true);
    assert.equal(fixed.body.redirect.mac, '001565009904');
    // The row describes the MAC it now carries, not the one it used to.
    assert.equal((await deviceRow(id)).mac_address, '001565009904');
    assert.equal((await deviceRow(id)).redirect_status, 'registered');
  });

  test('renaming a phone does not go back to the vendor', async () => {
    // Idempotent or not, an edit form that fires a supplier API call per save
    // is a rate limit waiting to happen.
    const made = await api4('/devices', {
      method: 'POST',
      body: { label: 'Before', mac_address: '00:15:65:00:99:05', phone_model_id: 1, serial_number: 'SN-9905' },
    });
    const res = await api4(`/devices/${made.body.data.id}`, {
      method: 'PATCH',
      body: { label: 'After' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.redirect, undefined);
  });

  /**
   * The serial number, asked for where the box is.
   *
   * Yealink's RPS record identifies a handset by MAC *and* Machine ID -- the
   * serial from the sticker underneath -- and a phone made before 2018 will not
   * accept a redirection without it. So it is collected when the phone is
   * added, which is the one moment somebody is holding the box. A week later
   * the sticker is on a desk in another state.
   *
   * Refused, not warned. A warning on this produces a device that looks
   * complete on every screen and cannot be registered, discovered at a customer
   * site by somebody with no way to read the sticker.
   */
  describe('the serial number a vendor record needs', () => {
    test('a Yealink with a template cannot be added without one', async () => {
      const res = await api4('/devices', {
        method: 'POST',
        body: { label: 'No serial', mac_address: '00:15:65:00:77:01', phone_model_id: 1 },
      });
      assert.equal(res.status, 422);
      assert.match(res.body.error, /serial/i);
      // Named where it goes, so the form can mark the field rather than
      // showing a sentence at the top and leaving somebody hunting.
      assert.equal(res.body.details.serial_number, 'Required for this model');
    });

    test('with one, it is stored and sent to the vendor', async () => {
      const res = await api4('/devices', {
        method: 'POST',
        body: {
          label: 'Has serial',
          mac_address: '00:15:65:00:77:02',
          phone_model_id: 1,
          serial_number: '  SN-770002  ',
        },
      });
      assert.equal(res.status, 201);
      // Trimmed: a serial pasted from a label carries whitespace, and the
      // vendor compares it as a string.
      assert.equal(res.body.data.serial_number, 'SN-770002');
      assert.equal(res.body.redirect?.ok, true);
    });

    test('a make with no redirection service is not asked for one', async () => {
      // A Polycom provisions itself perfectly well and has no cloud record for
      // a serial to go on. Demanding one would block an add for a field
      // nothing ever reads.
      const models = await api4('/provisioning/models');
      const polycom = models.body.data.find((m) => m.vendor === 'Polycom');
      assert.equal(polycom.needs_serial, false);
      const res = await api4('/devices', {
        method: 'POST',
        body: { label: 'Polycom', mac_address: '00:04:f2:00:77:03', phone_model_id: polycom.id },
      });
      assert.equal(res.status, 201);
    });

    test('a make whose cloud identifies a phone by MAC alone is not asked for one', async () => {
      // Fanvil has a redirection service here, so this is *not* the Polycom
      // case above. Its device record is a MAC and a configuration group, and
      // that is the whole of it -- there is nowhere for a serial to go.
      //
      // Worth its own test because the rule used to be "any make with a
      // redirection service", derived from the set of them. That was right
      // while Yealink was the only one, and the moment a second vendor arrived
      // it would have started demanding a serial number on the add form for a
      // field Fanvil is never sent.
      const models = await api4('/provisioning/models');
      const fanvil = models.body.data.find((m) => m.vendor === 'Fanvil');
      assert.equal(fanvil.needs_serial, false);
      const res = await api4('/devices', {
        method: 'POST',
        body: { label: 'Fanvil', mac_address: '0c:38:3e:00:77:05', phone_model_id: fanvil.id },
      });
      assert.equal(res.status, 201);
    });

    test('a phone set up by hand is not asked for one', async () => {
      const res = await api4('/devices', { method: 'POST', body: { label: 'Manual' } });
      assert.equal(res.status, 201);
    });

    /**
     * Not asked for is not the same as not wanted.
     *
     * The add form shows the serial box for every phone, whatever the make and
     * whether or not anything can auto-provision it: the one moment somebody
     * has the serial is while the box is in front of them, and a week later the
     * sticker is on a desk in another state. A make that needs no serial today
     * needs one the day it gets a redirection service, and a phone nothing can
     * provision is the case where a written-down serial is worth the most,
     * because identifying it is all anybody will have.
     *
     * Which makes this the property the field depends on: a serial typed where
     * nothing demands it has to be *kept*. If it were dropped the box would be
     * decorative, and would read as working right up until somebody went
     * looking for the number a year later.
     */
    test('but a serial given where none is demanded is still kept', async () => {
      const models = await api4('/provisioning/models');
      const fanvil = models.body.data.find((m) => m.vendor === 'Fanvil');
      assert.equal(fanvil.needs_serial, false, 'this test is pointless if Fanvil demands one');

      const made = await api4('/devices', {
        method: 'POST',
        body: {
          label: 'Fanvil with serial',
          mac_address: '0c:38:3e:00:77:06',
          phone_model_id: fanvil.id,
          serial_number: '  FV-770006  ',
        },
      });
      assert.equal(made.status, 201);
      assert.equal(made.body.data.serial_number, 'FV-770006', 'the serial was dropped on create');

      // And on a phone with no model at all, which is the case with no vendor
      // record of any kind behind it.
      const manual = await api4('/devices', {
        method: 'POST',
        body: { label: 'Cisco by hand', serial_number: 'CS-770007' },
      });
      assert.equal(manual.status, 201);
      assert.equal(manual.body.data.serial_number, 'CS-770007');

      // Read back rather than trusted from the create response: the field has
      // to survive the round trip to be worth asking for.
      const listed = await api4('/devices');
      const row = listed.body.data.find((d) => d.id === made.body.data.id);
      assert.equal(row.serial_number, 'FV-770006');
    });

    test('the form is told which models need one', async () => {
      // One rule, read by both sides. A form that asks on a different set of
      // models from the server that refuses is a form somebody cannot submit.
      const models = await api4('/provisioning/models');
      const yealink = models.body.data.find((m) => m.id === 1);
      assert.equal(yealink.needs_serial, true);
    });

    test('setting such a template on a phone that has no serial is refused', async () => {
      // The other way in. Without this, the rule is enforced on the add form
      // and walked straight around by an edit.
      const made = await api4('/devices', { method: 'POST', body: { label: 'Later' } });
      const res = await api4(`/devices/${made.body.data.id}`, {
        method: 'PATCH',
        body: { phone_model_id: 1, mac_address: '00:15:65:00:77:04' },
      });
      assert.equal(res.status, 422);
      assert.match(res.body.error, /serial/i);

      // And accepted with one.
      const ok = await api4(`/devices/${made.body.data.id}`, {
        method: 'PATCH',
        body: { phone_model_id: 1, mac_address: '00:15:65:00:77:04', serial_number: 'SN-770004' },
      });
      assert.equal(ok.status, 200);
    });

    test('correcting a serial is saved and re-sent to the vendor', async () => {
      // A serial is half of what identifies the handset to Yealink, so a
      // corrected one has to reach them. Storing it here and leaving the
      // vendor holding the old number is, on a pre-2018 phone, the difference
      // between provisioning and not -- and every screen would say the device
      // was registered throughout.
      const res = await api4('/devices/4', {
        method: 'PATCH',
        body: { serial_number: 'SN-CORRECTED' },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.data.serial_number, 'SN-CORRECTED');
      assert.equal(res.body.redirect?.ok, true, 'the vendor was not told about the new serial');
    });

    test('clearing the serial on a phone that needs one is refused', async () => {
      const res = await api4('/devices/3', { method: 'PATCH', body: { serial_number: '' } });
      assert.equal(res.status, 422);
    });

    test('an unrelated edit is not blocked by a serial that was never there', async () => {
      // Device 1 predates the field. Renaming it must not demand a sticker
      // nobody can reach -- the rule applies when the model or the serial is
      // being changed, not to every save.
      const res = await api4('/devices/1', { method: 'PATCH', body: { label: 'Dana desk renamed' } });
      assert.equal(res.status, 200);
    });
  });

  /**
   * A SIP password is only shown where somebody has to type one.
   *
   * A handset with a working template reads its credential out of the file it
   * fetches, and the app is handed one at sign-in. Printing a password for
   * either was a live SIP credential on a screen, in a support call, and in
   * whatever the person copying it pasted it into, bought for nothing.
   *
   * The line is drawn at *can this actually be provisioned*, not at "has a
   * model set" -- the case that decides it is device 6 below, which is pointed
   * at a template that renders nothing. That phone still has to be configured
   * by hand, and withholding its password would take away the only thing that
   * could get it working.
   */
  describe('passwords for devices that configure themselves', () => {
    const creds = (id) => api4(`/devices/${id}/credentials`);

    test('a phone with a working template is not given one', async () => {
      const res = await creds(3);
      assert.equal(res.status, 200);
      assert.equal(res.body.data.sip_password, undefined);
      assert.equal(res.body.data.password_withheld, true);
      assert.match(res.body.data.password_reason, /provisioned automatically/i);
      // The rest of the panel is still there -- it is also the screen somebody
      // opens to find out what the endpoint is called.
      assert.equal(res.body.data.sip_username, 'acme-cc33dd');
      assert.ok(res.body.data.server);
    });

    test('an app install is not given one', async () => {
      const res = await creds(7);
      assert.equal(res.body.data.sip_password, undefined);
      assert.match(res.body.data.password_reason, /signs in/i);
    });

    test('a device nothing provisions still is', async () => {
      const res = await creds(5);
      assert.ok(res.body.data.sip_password?.length > 8);
      assert.equal(res.body.data.password_withheld, undefined);
    });

    test('a model whose template renders nothing still is', async () => {
      // The one that would strand somebody. This phone has a model set and
      // provisions nothing, so it is configured by hand like any other.
      const res = await creds(6);
      assert.ok(res.body.data.sip_password?.length > 8, 'a phone that cannot provision was left with no password');
    });

    test('rotating still works, and hands back nothing it should not', async () => {
      // Cutting off a stolen handset must never be blocked -- but the new
      // secret is only read out where somebody has to type it.
      //
      // Compared before and against after, not against the seeded literal:
      // migrate() sweeps plaintext credentials into ciphertext at startup, so
      // "it is no longer 'sip-secret-3'" is true whether or not anything
      // rotated. That version of this test passed with the rotation deleted.
      const stored = async (id) => {
        const Database = (await import('better-sqlite3')).default;
        const d = new Database(dbPath4, { readonly: true });
        const row = d.prepare('SELECT sip_password FROM devices WHERE id = ?').get(id);
        d.close();
        return row.sip_password;
      };

      const before = await stored(3);
      const auto = await api4('/devices/3/regenerate-secret', { method: 'POST' });
      assert.equal(auto.status, 200);
      assert.equal(auto.body.data.sip_password, undefined);
      assert.equal(auto.body.data.password_withheld, true);
      // A withheld password must not mean a rotation that did not happen --
      // that is a stolen handset still registering while the operator is told
      // it was cut off.
      assert.notEqual(await stored(3), before, 'the secret was not actually rotated');

      const manual = await api4('/devices/5/regenerate-secret', { method: 'POST' });
      assert.ok(manual.body.data.sip_password?.length > 8);
    });
  });

  test('each phone gets its own web password, and the screen shows the one in its file', async () => {
    /**
     * The whole reason the templates may write this at all. A platform-wide
     * password in a file fetched over the network means learning one phone's
     * is learning every phone's; one per device means learning one tells you
     * nothing about the next.
     *
     * Round-tripped rather than pattern-matched: what the SIP details screen
     * shows has to be the string actually in that handset's file, or the
     * portal is confidently naming a password the phone was never given.
     */
    const Database = (await import('better-sqlite3')).default;
    const d = new Database(dbPath4, { readonly: true });
    const rows = d.prepare("SELECT id, web_password FROM devices WHERE web_password != ''").all();
    d.close();
    assert.ok(rows.length >= 2, 'every seeded device should have been issued one');

    const seen = new Set();
    for (const row of rows) {
      // Never stored in the clear: the same kind of secret as the SIP
      // password beside it.
      assert.doesNotMatch(row.web_password, /^[a-zA-Z0-9]{12}$/, `device ${row.id} stored it unencrypted`);
      const shown = (await api4(`/devices/${row.id}/credentials`)).body.data.web_password;
      assert.match(shown, /^[a-zA-Z0-9]{12}$/, `device ${row.id}: ${shown}`);
      // No two the same. A generator seeded per process, or one that fell back
      // to a constant, passes every other assertion here.
      assert.equal(seen.has(shown), false, `two devices share the password ${shown}`);
      seen.add(shown);
    }

    // And it is shown for a phone that provisions itself, which is the case
    // the SIP *password* is deliberately withheld for. Those are opposite:
    // that one is hidden because nobody should need it, this one is the only
    // place anybody can learn what the file has set.
    const auto = (await api4('/devices/1/credentials')).body.data;
    assert.equal(auto.password_withheld, true);
    assert.match(auto.web_password, /^[a-zA-Z0-9]{12}$/);

    // And the file carries that device's own -- on a real starter template,
    // because the fixtures above use a cut-down one that asks for nothing.
    // Device 3 is a fully renderable handset with a line; it is put on the
    // Yealink starter for this and put back afterwards, so the tests that
    // follow see the fixture they were written against.
    const starter = (await api4('/provisioning/models')).body.data
      .find((m) => m.vendor === 'Yealink' && m.model.startsWith('T4x'));
    assert.ok(starter, 'the Yealink starter should be visible to this account');

    // Moved in the database rather than through the API: the route has its
    // own rules about which models an account may use, and this test is about
    // what a rendered file contains, not about those.
    const write = new Database(dbPath4);
    const was = write.prepare('SELECT phone_model_id FROM devices WHERE id = 3').get().phone_model_id;
    const point = (id) => write.prepare('UPDATE devices SET phone_model_id = ? WHERE id = 3').run(id);
    try {
      point(starter.id);
      const mine = (await api4('/devices/3/credentials')).body.data.web_password;

      // Fetched as text: this endpoint answers with the config file itself,
      // not with an envelope around it.
      const raw = await fetch(`${base4}/api/provisioning/devices/3/file`, {
        headers: { authorization: `Bearer ${admin4}` },
      });
      assert.equal(raw.status, 200);
      const body = await raw.text();

      // Where the handset reads it, not merely somewhere in the file.
      assert.match(body, new RegExp(`^static\\.security\\.user_password = admin:${mine}$`, 'm'));
      // And the account is not renamed in the same file, which is what stopped
      // the password being set at all -- see the note in phone-models.js.
      assert.doesNotMatch(body, /^static\.security\.user_name\.admin/m);
      // The behaviour settings, on the same real file.
      assert.match(body, /^local_time\.time_format = 0$/m);
      // The clock, as numbers a Yealink reads: an offset and whether it
      // changes -- not the zone's name in a field that is a pick from the
      // phone's own list of places, which left every handset on factory time.
      assert.match(body, /^local_time\.time_zone = (0|[+-]\d{1,2}(:\d{2})?)$/m);
      assert.match(body, /^local_time\.summer_time = [01]$/m);
      assert.doesNotMatch(body, /local_time\.time_zone_name/);
      assert.doesNotMatch(body, /\{\{\s*time_/, 'the clock block was not filled in');
      assert.match(body, /^features\.missed_call_popup\.enable = 0$/m);
      assert.match(body, /^features\.intercom\.allow = 1$/m);
      // And the codecs, both ways: the by-name form V81 and later firmware
      // reads, and the numbered slots older firmware reads -- in the phone's
      // own numbering, where opus is slot 13 and slot 1 is PCMU. The release
      // before this one put opus in slot 1, and a T58W took the slot number
      // over the name beside it: right codecs, wrong order.
      assert.match(body, /^account\.1\.codec\.opus\.enable = 1$/m);
      assert.match(body, /^account\.1\.codec\.opus\.priority = 1$/m);
      assert.match(body, /^account\.1\.codec\.pcmu\.priority = 2$/m);
      assert.match(body, /^account\.1\.codec\.13\.payload_type = opus$/m);
      assert.match(body, /^account\.1\.codec\.13\.priority = 1$/m);
      assert.match(body, /^account\.1\.codec\.13\.rtpmap = 107$/m);
      assert.match(body, /^account\.1\.codec\.1\.payload_type = PCMU$/m);
      assert.doesNotMatch(body, /^account\.1\.codec\.1\.payload_type = opus$/m);
    } finally {
      point(was);
      write.close();
    }
  });

  /**
   * The way back from an edited starter.
   *
   * refreshStarterPhoneModels() will not touch a row it does not recognise --
   * an upgrade that overwrote somebody's edits would be an upgrade that undoes
   * decisions -- so a template edited once never upgrades again. Every
   * parameter added since is simply absent from the files it renders, and
   * nothing said so: it reached a customer as a fleet provisioned with no
   * codec block and no admin password, with every screen reporting the phones
   * as healthy.
   */
  describe('putting an edited starter back', () => {
    let starterId;
    let shipped;
    let token;

    // A platform starter belongs to the platform: a reseller gets a 404 for
    // one, the same answer as for a competitor's, so this is the operator.
    const rApi = async (p, { method = 'GET', body } = {}) => {
      const res = await fetch(`${base4}/api${p}`, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    };

    before(async () => {
      token = (
        await (
          await fetch(`${base4}/api/auth/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email: 's@x.com', password: 'test-password-1234' }),
          })
        ).json()
      ).token;
      assert.ok(token, 'the platform admin could not sign in');

      const list = await rApi('/provisioning/models');
      // A real starter, not the T54W fixture this suite makes -- that one was
      // never shipped and has nothing to restore to.
      shipped = list.body.data.find((m) => m.standing === 'current');
      assert.ok(shipped, 'no shipped starter to work with');
      starterId = shipped.id;
    });

    test('the list says a starter is the one this release ships', async () => {
      const list = await rApi('/provisioning/models');
      const m = list.body.data.find((x) => x.id === starterId);
      assert.equal(m.shipped, true);
      assert.equal(m.standing, 'current');
    });

    test('and says when one has been edited away from it', async () => {
      const edited = await rApi(`/provisioning/models/${starterId}`, {
        method: 'PATCH',
        body: { template: `${shipped.template}\n## someone was here\n` },
      });
      assert.equal(edited.status, 200, JSON.stringify(edited.body));

      const list = await rApi('/provisioning/models');
      const m = list.body.data.find((x) => x.id === starterId);
      assert.equal(m.standing, 'edited', 'an edited starter must not read as current');
    });

    test('restoring puts the shipped template back', async () => {
      const res = await rApi(`/provisioning/models/${starterId}/restore`, { method: 'POST' });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.data.template, shipped.template);

      const list = await rApi('/provisioning/models');
      assert.equal(list.body.data.find((x) => x.id === starterId).standing, 'current');
    });

    test('and says how many phones have to be told', async () => {
      // A phone re-reads when it is told to, not when a template changes. The
      // count is the work left, and leaving it out is how "I restored it and
      // nothing happened" starts.
      await rApi(`/provisioning/models/${starterId}`, {
        method: 'PATCH',
        body: { template: `${shipped.template}\n## again\n` },
      });
      const res = await rApi(`/provisioning/models/${starterId}/restore`, { method: 'POST' });
      assert.equal(res.status, 200);
      assert.equal(typeof res.body.provisioned_devices, 'number');
    });

    test('restoring one that is already current is refused rather than audited as a change', async () => {
      const res = await rApi(`/provisioning/models/${starterId}/restore`, { method: 'POST' });
      assert.equal(res.status, 422);
      assert.match(res.body.error, /already/i);
    });

    test('a template the platform never shipped has nothing to go back to', async () => {
      const made = await rApi('/provisioning/models', {
        method: 'POST',
        body: {
          vendor: 'Cisco', model: 'SPA504G', file_pattern: '{mac}.xml',
          format: 'xml', template: '<x/>',
        },
      });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      const res = await rApi(`/provisioning/models/${made.body.data.id}/restore`, { method: 'POST' });
      assert.equal(res.status, 422);
      assert.match(res.body.error, /not one the platform ships/i);
    });

    test('the text it replaced is kept, because this throws work away', async () => {
      const mine = `${shipped.template}\n## worth keeping\n`;
      await rApi(`/provisioning/models/${starterId}`, { method: 'PATCH', body: { template: mine } });
      await rApi(`/provisioning/models/${starterId}/restore`, { method: 'POST' });

      // Compared on content rather than byte-for-byte: the save trims, so what
      // was stored is not quite what was sent. What matters is that the text
      // somebody wrote can be read back out of the log.
      const log = await rApi('/system/audit?limit=200');
      const entry = (log.body.data ?? [])
        .filter((e) => e.action === 'phone_model.template_restored')
        .find((e) => String(JSON.parse(e.detail ?? '{}').replaced).includes('## worth keeping'));
      assert.ok(entry, 'the replaced template is not recoverable from anywhere');
    });
  });

  test('a MAC and a key never appear in the redirect audit detail', async () => {
    // The key is the credential; the MAC is fine, but the secret must never be.
    const Database = (await import('better-sqlite3')).default;
    const d = new Database(dbPath4, { readonly: true });
    const rows = d.prepare("SELECT detail FROM audit_log WHERE action LIKE 'provisioning.redirect%' OR action='redirect_account.saved'").all();
    d.close();
    for (const row of rows) assert.doesNotMatch(row.detail ?? '', /access|secret|password/i);
  });

  /**
   * The button somebody wants after changing a line key.
   *
   * The edit is in the portal and the phone will not show it until it reads
   * its file again -- and on most firmware not until it has restarted, because
   * the keys beside the screen are drawn at boot. So a saved layout and a
   * handset showing the old one is the ordinary state after an edit, with
   * nothing on any screen saying the two disagree.
   *
   * Device 3 is registered on the simulated switch and device 1 is not; that
   * is deterministic per device id rather than random, so both cases can be
   * asked for by name.
   */
  describe('restarting a phone so it comes back holding the new file', () => {
    const untilOf = async (id) => {
      const Database = (await import('better-sqlite3')).default;
      const d = new Database(dbPath4, { readonly: true });
      const row = d
        .prepare(
          `SELECT (julianday(provisioning_until) - julianday('now')) * 1440 AS minutes
             FROM devices WHERE id = ?`,
        )
        .get(id);
      d.close();
      return row.minutes;
    };

    test('a Yealink is sent the parameter that makes the restart certain', async () => {
      const res = await api4('/provisioning/devices/3/reboot', { method: 'POST' });
      assert.equal(res.status, 200);
      assert.equal(res.body.data.sent, true);
      // Plain check-sync leaves the restart to a setting on the phone. The
      // parameter is what makes the button mean what it says on a handset
      // whose default has been changed.
      assert.equal(res.body.data.event, 'check-sync;reboot=true');
      assert.match(res.body.data.message, /restart/i);
      // It drops any call in progress, and somebody pressing this should have
      // been told so.
      assert.match(res.body.data.message, /call/i);
    });

    test('a Polycom is told plainly that the restart is not this end’s to promise', async () => {
      // Polycom does not document the parameter, so it is not sent one -- a
      // phone reaching an Event header it does not understand answers 200 and
      // does nothing, which from here is identical to success.
      const res = await api4('/provisioning/devices/8/reboot', { method: 'POST' });
      assert.equal(res.status, 200);
      assert.equal(res.body.data.event, 'check-sync');
      assert.match(res.body.data.message, /setting on the phone/i);
      assert.match(res.body.data.message, /Polycom/);
    });

    test('re-read is still a re-read, on the same handset', async () => {
      // The gentler instruction has to stay gentle: if this quietly became a
      // reboot, every Re-read press would drop a call.
      const res = await api4('/provisioning/devices/3/push', { method: 'POST' });
      assert.equal(res.status, 200);
      assert.equal(res.body.data.event, 'check-sync');
    });

    test('no window is opened, because none is needed', async () => {
      // This used to open one -- thirty minutes for a restart, ten for a
      // re-read -- because telling a handset to go and read and then refusing
      // it the file is worse than not telling it at all, and on a restart it
      // is worse again: the phone dropped its calls to do it. Sizing that
      // window was guesswork about how long a T58W takes to get through POST,
      // network, DHCP and an Android boot, and a phone that came back late
      // found it shut and returned holding exactly the configuration the
      // restart was meant to replace.
      //
      // An account with a URL now serves its phones whenever they ask, so
      // there is no clock to lose a race against.
      const Database = (await import('better-sqlite3')).default;
      const before = new Database(dbPath4, { readonly: true });
      before.prepare('UPDATE devices SET provisioning_until = NULL WHERE id = 3');
      before.close();

      await api4('/provisioning/devices/3/reboot', { method: 'POST' });

      const d = new Database(dbPath4, { readonly: true });
      const row = d.prepare('SELECT provisioning_until FROM devices WHERE id = 3').get();
      d.close();
      assert.equal(row.provisioning_until, null, 'a window was opened that nothing reads');

      // And the phone is served regardless, which is the point. With the
      // account credential, because registering a handset earlier in this
      // suite minted one -- and once it exists it is what the endpoint asks
      // every phone on the account for. That is the gate now; the window is
      // not.
      const token = await token4();
      const account = (await api4('/provisioning/account-credentials')).body.data;
      const auth = Buffer.from(`${account.user}:${account.password}`).toString('base64');
      const served = await fetch(`${base4}/prov/${token}/001565008801.cfg`, {
        headers: { authorization: `Basic ${auth}` },
      });
      assert.equal(served.status, 200);
    });

    test('a phone that is not registered is refused, not silently believed', async () => {
      // A NOTIFY reaches a registration or nothing. Reporting "restarting" for
      // a handset the switch has never heard of sends somebody back to a desk
      // to wait for a reboot that was never asked for.
      const res = await api4('/provisioning/devices/1/reboot', { method: 'POST' });
      assert.equal(res.status, 409);
      assert.match(JSON.stringify(res.body), /not registered/);
    });

    test('the log says which of the two was done', async () => {
      // "Somebody restarted this phone at 14:52" is the answer to a support
      // call. "Somebody pushed configuration" is not, and the two are not
      // equally excusable when the phone was on a call at the time.
      const Database = (await import('better-sqlite3')).default;
      const d = new Database(dbPath4, { readonly: true });
      const actions = d
        .prepare("SELECT action, detail FROM audit_log WHERE action IN ('provisioning.reboot_sent','provisioning.push_sent')")
        .all();
      d.close();
      const reboots = actions.filter((a) => a.action === 'provisioning.reboot_sent');
      const pushes = actions.filter((a) => a.action === 'provisioning.push_sent');
      assert.ok(reboots.length, 'a restart was not recorded as one');
      assert.ok(pushes.length, 'a re-read was not recorded as one');
      // And what was actually sent, so a phone that ignored it can be told
      // apart from one that was never sent the parameter.
      assert.match(reboots[0].detail ?? '', /check-sync;reboot=true/);
    });
  });
});

describe('provisioning over plain HTTP', () => {
  /**
   * Its own server, because the refusal is decided by an environment variable
   * that the suite above deliberately overrides.
   */
  let dir3;
  let proc3;
  let base3;
  let db3;

  const PLAIN_TOKEN = 'b'.repeat(32);
  const sql3 = (source) =>
    execFileSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: ROOT,
      env: { ...process.env, DB_PATH: db3 },
      stdio: 'pipe',
      encoding: 'utf8',
    });

  before(async () => {
    dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'prov-plain-'));
    const dbPath = path.join(dir3, 'test.db');
    db3 = dbPath;
    sql3(`const { db, migrate } = await import('./src/db/index.js');
          migrate();
          db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
          db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,provisioning_token)
                      VALUES (1,1,'Acme','acme','a.x','${PLAIN_TOKEN}')\`).run();
          db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','Dana')").run();
          db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,label,kind,mac_address,
                                            sip_username,sip_password,status)
                      VALUES (7,1,11,'Desk','desk_phone','001565aabbcc','acme-1001','x','active')\`).run();`);
    proc3 = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        // Not a test about the second factor. Enrolment is required platform-wide
        // by default now, and it would hold every sign-in below at the enrol
        // step -- see mfaRequirement() in middleware/auth.js.
        MFA_REQUIRED: 'false',
        PROVISIONING_ALLOW_HTTP: '',
      },
    });
    base3 = proc3.origin;
  });

  after(() => {
    proc3?.stop();
    fs.rmSync(dir3, { recursive: true, force: true });
  });

  test('a config file is not served over an unencrypted connection', async () => {
    // The body is a SIP password. Serving it on port 80 puts every credential
    // on the account in front of whatever is between the phone and here --
    // and it would work, which is why it has to be refused rather than warned
    // about.
    const res = await fetch(`${base3}/prov/${'a'.repeat(32)}/001565aabbcc.cfg`);
    assert.equal(res.status, 403);
    assert.match(await res.text(), /requires HTTPS/i);
  });

  /**
   * The refusal that used to vanish.
   *
   * Every other way this endpoint says no leaves something behind -- an audit
   * row, and `refused_at` on the handset so the provisioning screen can say
   * "asked, refused" instead of "never fetched". The transport gate left
   * nothing at all, so a phone knocking every boot over plain HTTP was
   * indistinguishable from one that had never asked, which is the first thing
   * anybody wants to know when a registered phone comes up blank.
   */
  test('a phone turned away for plaintext is recorded against the phone', async () => {
    const res = await fetch(`${base3}/prov/${PLAIN_TOKEN}/001565aabbcc.cfg`);
    assert.equal(res.status, 403);

    const row = JSON.parse(
      sql3(`const { db } = await import('./src/db/index.js');
            process.stdout.write('@@' + JSON.stringify(
              db.prepare('SELECT refused_at, refused_reason FROM devices WHERE id = 7').get()));`)
        .split('@@')[1],
    );
    assert.ok(row.refused_at, 'the phone asked and the portal kept no record of it');
    assert.match(row.refused_reason, /http/i);

    // Attached to the handset, not merely present. A refusal recorded against
    // nothing is the audit log saying "somebody asked" -- which is what it
    // already said, and not the question anybody is asking.
    const audit = JSON.parse(
      sql3(`const { db } = await import('./src/db/index.js');
            process.stdout.write('@@' + JSON.stringify(
              db.prepare(\`SELECT detail FROM audit_log
                           WHERE action = 'provisioning.refused_plaintext' AND entity_id = '7'\`).all()));`)
        .split('@@')[1],
    );
    assert.equal(audit.length, 1, 'the refusal was not attached to the handset that made it');
    assert.match(audit[0].detail, /001565aabbcc\.cfg/);
  });

  test('the refusal is the same before any lookup happens', async () => {
    // Checked before the token is examined, so a plaintext request cannot be
    // used to find out whether a token is real.
    const real = await fetch(`${base3}/prov/${'a'.repeat(32)}/001565aabbcc.cfg`);
    const nonsense = await fetch(`${base3}/prov/nope/nope.cfg`);
    assert.equal(real.status, nonsense.status);
  });

  test('a request through a Cloudflare Tunnel counts as HTTPS', async () => {
    // The deployment this exists for: the host cannot accept inbound 443, so
    // TLS terminates at Cloudflare's edge and cloudflared delivers the request
    // to the loopback as HTTP -- carrying X-Forwarded-Proto with the scheme
    // the phone actually used. `trust proxy` is on, so that header is the
    // answer to "was this encrypted", and no PROVISIONING_ALLOW_HTTP is
    // needed. Past the gate, an unknown token is a 404 -- which is the proof:
    // the request was refused for its token, not its transport.
    const res = await fetch(`${base3}/prov/${'a'.repeat(32)}/001565aabbcc.cfg`, {
      headers: { 'x-forwarded-proto': 'https' },
    });
    assert.equal(res.status, 404);

    // And a phone that used plain http at the edge is still refused: the
    // header reflects the visitor's scheme, so the tunnel does not launder
    // plaintext into passing.
    const plain = await fetch(`${base3}/prov/${'a'.repeat(32)}/001565aabbcc.cfg`, {
      headers: { 'x-forwarded-proto': 'http' },
    });
    assert.equal(plain.status, 403);
  });

  test('CF-Visitor is believed when a middle hop rewrote the scheme', async () => {
    // The real deployment's failure: an nginx between cloudflared and the
    // portal sets X-Forwarded-Proto from its own loopback hop, overwriting
    // what Cloudflare said about the visitor. The phone used https and gets a
    // 403 about HTTPS, which sends somebody hunting a certificate problem
    // that does not exist. CF-Visitor is set at the edge and nothing in
    // between rewrites it.
    const res = await fetch(`${base3}/prov/${'a'.repeat(32)}/001565aabbcc.cfg`, {
      headers: {
        'x-forwarded-proto': 'http',
        'cf-visitor': '{"scheme":"https"}',
      },
    });
    assert.equal(res.status, 404, 'a genuinely https visitor was refused for its transport');
  });

  test('CF-Visitor saying http does not grant, and nor does nonsense', async () => {
    // It only ever grants. A visitor Cloudflare says used plain http is still
    // refused, and a malformed header is not evidence of anything.
    for (const header of ['{"scheme":"http"}', 'not json at all', '{}']) {
      const res = await fetch(`${base3}/prov/${'a'.repeat(32)}/001565aabbcc.cfg`, {
        headers: { 'cf-visitor': header },
      });
      assert.equal(res.status, 403, `CF-Visitor ${header} should not grant`);
    }
  });

  test('HSTS comes back when CF-Visitor is the only honest header', async () => {
    // The bug the provisioning 403 uncovered, and the reason the correction
    // moved into middleware rather than staying in this route: HSTS is only
    // sent over HTTPS, so a deployment whose X-Forwarded-Proto says http was
    // silently serving every page of the portal without it.
    const fixed = await fetch(`${base3}/api/health`, {
      headers: { 'x-forwarded-proto': 'http', 'cf-visitor': '{"scheme":"https"}' },
    });
    assert.match(
      fixed.headers.get('strict-transport-security') ?? '',
      /max-age=\d+/,
      'HSTS was withheld from a request that reached the edge over TLS',
    );

    // And still withheld from one that really is plaintext -- sending it would
    // pin a developer's browser to a scheme their laptop does not serve.
    const plain = await fetch(`${base3}/api/health`, { headers: { 'x-forwarded-proto': 'http' } });
    assert.equal(plain.headers.get('strict-transport-security'), null);
  });

  test('/_check names the header that is lying, not just the conclusion', async () => {
    // Reporting only "https" would hide the misconfiguration the correction is
    // compensating for, and it is worth fixing at the hop.
    const res = await fetch(`${base3}/prov/_check`, {
      headers: { 'x-forwarded-proto': 'http', 'cf-visitor': '{"scheme":"https"}' },
    });
    const seen = await res.json();
    assert.equal(seen.would_serve, true);
    // The raw headers, not the reconciled ones.
    assert.equal(seen.headers['x-forwarded-proto'], 'http');
    assert.match(seen.scheme_taken_from, /cf-visitor/);
    assert.match(seen.advice, /proxy_set_header X-Forwarded-Proto/);
  });

  test('/_check reports the scheme the portal sees, and carries no secret', async () => {
    // The only way to see these headers as the portal sees them without a
    // packet capture. It answers about the request that was just made.
    const bad = await fetch(`${base3}/prov/_check`, { headers: { 'x-forwarded-proto': 'http' } });
    const seen = await bad.json();
    assert.equal(seen.would_serve, false);
    assert.equal(seen.headers['x-forwarded-proto'], 'http');
    assert.match(seen.advice, /X-Forwarded-Proto/);

    const good = await fetch(`${base3}/prov/_check`, { headers: { 'cf-visitor': '{"scheme":"https"}' } });
    const ok = await good.json();
    assert.equal(ok.would_serve, true);
    assert.equal(ok.scheme_seen, 'https');

    // Nothing about the deployment beyond the request itself.
    const whole = JSON.stringify(ok);
    assert.doesNotMatch(whole, /token|password|secret/i);
  });

  test('the refusal names the headers, so the middle hop is findable', async () => {
    // The 403 this replaces said only "requires HTTPS", which is true and
    // useless when the phone did use HTTPS.
    const res = await fetch(`${base3}/prov/${'a'.repeat(32)}/001565aabbcc.cfg`, {
      headers: { 'x-forwarded-proto': 'http' },
    });
    const body = await res.text();
    assert.match(body, /X-Forwarded-Proto: http/);
    assert.match(body, /CF-Visitor: \(absent\)/);
    // And points at the fix rather than at the override.
    assert.match(body, /proxy_set_header X-Forwarded-Proto/);
  });
});

describe('bringing a starter template forward on upgrade', () => {
  /**
   * The Yealink template shipped with only V81+ parameter names, so a phone on
   * older firmware fetched the file, recognised none of the server settings,
   * applied nothing and reported no error. Platforms that already loaded that
   * version need the fixed one -- but only where nobody has edited it.
   */
  let db4;
  let mod4;

  before(async () => {
    process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prov-refresh-')), 'r.db');
    mod4 = await import('../src/db/index.js');
    mod4.migrate();
    db4 = mod4.db;
  });

  test('an untouched platform template is replaced with the current one', async () => {
    const { STARTER_PHONE_MODELS } = await import('../src/data/phone-models.js');
    const yealink = STARTER_PHONE_MODELS.find((m) => m.vendor === 'Yealink');
    const old = yealink.supersedes[0];

    // Put the database back into the state an existing install is in.
    db4.prepare(`UPDATE phone_models SET template = ? WHERE reseller_id IS NULL AND vendor = 'Yealink'`)
      .run(old);
    mod4.migrate();

    const now = db4
      .prepare(`SELECT template FROM phone_models WHERE reseller_id IS NULL AND vendor = 'Yealink'`)
      .get().template;
    assert.equal(now, yealink.template);
    // The point of the change: both firmware families in one file.
    assert.match(now, /account\.1\.sip_server\.1\.address/);
    assert.match(now, /account\.1\.sip_server_host/);
  });

  test('every recorded wording, including the newest, comes forward', async () => {
    const { STARTER_PHONE_MODELS } = await import('../src/data/phone-models.js');
    for (const model of STARTER_PHONE_MODELS.filter((m) => m.supersedes.length)) {
      for (const previous of model.supersedes) {
        db4.prepare(
          `UPDATE phone_models SET template = ?
            WHERE reseller_id IS NULL AND vendor = ? AND model = ?`,
        ).run(previous, model.vendor, model.model);
        mod4.migrate();
        const now = db4
          .prepare('SELECT template FROM phone_models WHERE reseller_id IS NULL AND vendor = ? AND model = ?')
          .get(model.vendor, model.model).template;
        assert.equal(now, model.template, `${model.vendor} ${model.model} did not come forward`);
      }
    }
  });

  test('the wording being replaced this release is actually recorded', async () => {
    /**
     * The failure this catches is the quiet one, and iterating `supersedes`
     * cannot catch it: a change that edits a starter template and forgets to
     * record the outgoing text leaves a list that is still internally
     * consistent. Every entry in it still upgrades, every test still passes,
     * and not one existing deployment receives the change, because only a
     * byte-identical row is replaced.
     *
     * So the outgoing text is named in the source, as LAST_RELEASE, and this
     * asserts it is in the list. A later change that edits these templates
     * will fail here until LAST_RELEASE is updated to match -- which is
     * exactly the step being guarded, and the only one that puts the change
     * on an existing fleet.
     *
     * This used to assert a relationship instead: current template, minus the
     * block that release added, equals the last recorded entry. That worked
     * while the only change was appending one block, and stopped meaning
     * anything the moment a release edited the body of a template as well.
     */
    const { STARTER_PHONE_MODELS, LAST_RELEASE } = await import('../src/data/phone-models.js');

    // The ones that have been replaced at least once. A starter in its first
    // release has nothing recorded, and says so with an empty list.
    const carrying = STARTER_PHONE_MODELS.filter((m) => /\{\{\s*(autoprovision|keys_grandstream)/.test(m.template) && m.supersedes.length);
    // Four Yealink starters, the VVX, the two Fanvil ones since their files
    // began writing the provisioning server too, and the Grandstream one since
    // its file began writing keys.
    assert.equal(carrying.length, 8, 'the set of templates carrying the block changed');
    assert.equal(
      Object.keys(LAST_RELEASE).length,
      carrying.length,
      'LAST_RELEASE and the starters that ship an auto-provision block have drifted apart',
    );

    for (const model of carrying) {
      const name = `${model.vendor} ${model.model}`;
      const shipped = LAST_RELEASE[name];
      assert.ok(shipped, `${name}: nothing recorded as the previous release's wording`);
      assert.ok(
        model.supersedes.includes(shipped),
        `${name}: the wording this release replaced is not in supersedes, `
          + 'so no existing deployment would receive the change',
      );
      // And it has to be a *replacement*. A LAST_RELEASE entry that still
      // equals the current template would satisfy the line above and mean
      // nothing was changed at all.
      assert.notEqual(model.template, shipped, `${name}: the template did not actually change`);
    }
  });

  test('every starter that can be sets a 12-hour clock, kills the missed-call pop-up, and answers a page', async () => {
    /**
     * Three settings, and the interesting half is where they are deliberately
     * absent. A Yealink silently ignores a parameter name it does not know, so
     * a guess costs nothing there and is worth making; a Grandstream P-value
     * that is wrong is stored against whatever setting that number happens to
     * be, and Fanvil does not publish the names at all. So those two get
     * nothing rather than something invented, and this pins that decision --
     * a later change that "helpfully" fills them in has to come here first.
     */
    const { STARTER_PHONE_MODELS } = await import('../src/data/phone-models.js');
    const by = (v, m) => STARTER_PHONE_MODELS.find((x) => x.vendor === v && x.model.startsWith(m));

    for (const model of ['T4x', 'T58W', 'Conference']) {
      const t = by('Yealink', model).template;
      // 0 is 12 Hour. 1 is 24 Hour and is the handset's own default, so this
      // has to be written rather than left out.
      assert.match(t, /^local_time\.time_format = 0$/m, model);
      assert.match(t, /^features\.missed_call_popup\.enable = 0$/m, model);
      // And no voicemail pop-up: the switch sends the message count on every
      // registration, and a phone re-registers whenever it applies a
      // re-fetched config -- so a message already heard put the box up again
      // every few minutes. The envelope and the lamp still show.
      assert.match(t, /^features\.voice_mail_popup\.enable = 0$/m, model);
      // The accept switch for a page. Not account.N.auto_answer, which is
      // blanket auto-answer -- a desk phone that picks up every call.
      assert.match(t, /^features\.intercom\.allow = 1$/m, model);
      assert.doesNotMatch(t, /^account\.\d+\.auto_answer = 1$/m, `${model}: blanket auto-answer`);
    }

    // A base station has no screen of its own, so the handset parameter is the
    // one that means anything.
    const dect = by('Yealink', 'DECT').template;
    assert.match(dect, /^custom\.handset\.time_format = 0$/m);
    assert.doesNotMatch(dect, /^local_time\.time_format/m, 'the desk-phone parameter on a base');

    const poly = by('Polycom', 'VVX').template;
    assert.match(poly, /lcl\.datetime\.time\.24HourClock="0"/);
    // The switch sends `Alert-Info: Ring Answer` on a page; this maps that
    // exact string to the class that answers. The value has to match what the
    // dialplan sends, character for character, or the phone just rings.
    assert.match(poly, /voIpProt\.SIP\.alertInfo\.1\.value="Ring Answer"/);
    assert.match(poly, /voIpProt\.SIP\.alertInfo\.1\.class="autoAnswer"/);

    {
      const t = STARTER_PHONE_MODELS.find((m) => m.vendor === 'Grandstream').template;
      assert.doesNotMatch(t, /time_format|24HourClock|missed_call|autoAnswer|intercom/i,
        'Grandstream: a parameter this project has not verified for it');
      // And the template says why, so nobody has to rediscover it.
      const notes = STARTER_PHONE_MODELS.find((m) => m.vendor === 'Grandstream').notes;
      assert.match(notes, /not set here|left alone here/);
    }

    /**
     * The Fanvil answers a page, and carries its audio.
     *
     * A Fanvil in intercom mode mutes its own microphone and, muted, sends no
     * RTP -- so behind NAT the switch never learns the way back to it, the
     * page arrives in silence, and the BYE that ends the page never gets
     * through the router. The parameter names are the ones the maintained
     * open-source Fanvil templates ship in this same dialect.
     */
    const fanvil = STARTER_PHONE_MODELS.find((m) => m.vendor === 'Fanvil' && m.model === 'X / XU series');
    // The dialect the current firmware speaks natively, and the parameter
    // names as the maintained open-source template sets carry them.
    assert.match(fanvil.template, /^<\?xml[^\n]*\n<sysConf>\n  <Version>2\.0000000000<\/Version>/);
    assert.match(fanvil.template, /<call>\s*<port index="1">[\s\S]*<EnableIntercom>1<\/EnableIntercom>/);
    assert.match(fanvil.template, /<IntercomMute>0<\/IntercomMute>/, 'muted, the phone sends nothing');
    assert.match(fanvil.template, /<IntercomTone>1<\/IntercomTone>/);
    assert.match(fanvil.template, /<IntercomBarge>1<\/IntercomBarge>/);
    assert.match(fanvil.template, /<mm>\s*(<!--[\s\S]*?-->\s*)?<RTPKeepAlive>1<\/RTPKeepAlive>/);
    // The line: the username in both places, the keep-alive, and TLS as this
    // dialect numbers it.
    assert.match(fanvil.template, /<line index="1">[\s\S]*<PhoneNumber>\{\{sip_username\}\}<\/PhoneNumber>/);
    assert.match(fanvil.template, /<RegisterUser>\{\{sip_username\}\}<\/RegisterUser>/);
    assert.match(fanvil.template, /<EnableRport>1<\/EnableRport>\s*<NATUDPUpdate>2<\/NATUDPUpdate>\s*<UDPUpdateTTL>30<\/UDPUpdateTTL>/);
    assert.match(fanvil.template, /<Transport>\{\{transport_fanvil_sysconf\}\}<\/Transport>/);
    assert.doesNotMatch(fanvil.template, /\{\{transport_fanvil\}\}/, 'the old numbering puts a TLS fleet on whatever 2 means here');
    assert.match(fanvil.template, /<PickupNum>\{\{pickup_prefix\}\}<\/PickupNum>/);
    assert.match(fanvil.template, /\{\{codecs_fanvil\}\}/);
    // The keys, which the older dialect never had.
    assert.match(fanvil.template, /<dsskey>\s*\{\{keys_fanvil\}\}\s*<\/dsskey>/);
    // The clock, the pop-up and the web password are still left alone.
    assert.doesNotMatch(fanvil.template, /time_format|24HourClock|missed_call|autoAnswer/i);
    assert.match(fanvil.notes, /left as the phone has them/);
    // No silence suppression: on a page nobody at the paged end speaks, and
    // a phone that sends nothing while its room is quiet is one the switch
    // never learns the way back to behind NAT.
    assert.match(fanvil.template, /<mm>[\s\S]*<VAD>0<\/VAD>[\s\S]*<\/mm>/);
    // Every earlier release is named, so a deployment holding any of them is
    // brought forward: three in the old dialect, and the first sysConf
    // release, which had silence suppression at the phone's default.
    assert.equal(fanvil.supersedes.length, 7);
    assert.ok(fanvil.supersedes.slice(0, 3).every((old) => /<VOIP_CONFIG_FILE>/.test(old) && !/<sysConf>/.test(old)));
    assert.match(fanvil.supersedes[3], /<sysConf>/);
    assert.doesNotMatch(fanvil.supersedes[3], /<VAD>/);
    // The fifth had no SRTP setting, so on TLS every call was refused with
    // 488 Not Acceptable Here. The current one sets it from the transport.
    assert.doesNotMatch(fanvil.supersedes[4], /MediaCrypto/);
    assert.match(fanvil.template, /<Transport>\{\{transport_fanvil_sysconf\}\}<\/Transport>[\s\S]*?<MediaCrypto>\{\{srtp_fanvil\}\}<\/MediaCrypto>/);
    // And where to fetch from next time, in every file: FDPS says it once.
    assert.doesNotMatch(fanvil.supersedes[5], /autoprovision_fanvil/);
    assert.match(fanvil.template, /\{\{autoprovision_fanvil\}\}\n<\/sysConf>\n$/);
    // And the phones that speak only the old dialect keep a starter of their own.
    const older = STARTER_PHONE_MODELS.find((m) => m.vendor === 'Fanvil' && /older firmware/.test(m.model));
    assert.ok(older, 'the older-firmware starter is missing');
    // It holds the last old-dialect release with SRTP added, and brings a row
    // still holding that release forward.
    assert.equal(older.supersedes[0], fanvil.supersedes[2]);
    assert.equal(older.supersedes.length, 3);
    assert.match(older.template, /<Media_Crypto>\{\{srtp_fanvil\}\}<\/Media_Crypto>/);
    assert.match(older.template, /\{\{autoprovision_fanvil_legacy\}\}\n<\/VOIP_CONFIG_FILE>\n$/);
    assert.equal(
      older.template
        .replace(/        <!-- Encrypted audio[\s\S]*?<\/Media_Crypto>\n/, '')
        .replace('{{time_fanvil_legacy}}\n', '')
        .replace('{{autoprovision_fanvil_legacy}}\n', ''),
      fanvil.supersedes[2],
    );
  });

  test('the admin password in a file is this handset\'s own, and never a shared one', async () => {
    /**
     * The reason the starters left the phone's admin password alone for so
     * long: setting it from a platform-wide value puts one password on every
     * handset the platform provisions, in a file any device on that network
     * can fetch. Learning one phone's would be learning every phone's.
     *
     * Per device removes both halves, so the templates can write it -- and a
     * fleet of handsets still on the vendor's factory password is worse than
     * either.
     */
    const { STARTER_PHONE_MODELS } = await import('../src/data/phone-models.js');
    const setting = STARTER_PHONE_MODELS.filter((m) => m.template.includes('{{admin_password}}'));
    assert.equal(setting.length, 9, 'every Yealink, the Polycom, the Poly, the Snom and the Cisco should set it');

    for (const m of setting) {
      if (m.vendor === 'Yealink') {
        // "user:password", where the user names the account being changed.
        assert.match(m.template, /security\.user_password = admin:\{\{admin_password\}\}/);
        /*
         * And the account is *not* renamed alongside it, which the templates
         * used to do. Setting security.user_name.admin in the same file is a
         * documented Yealink fault -- the phone renames the account partway
         * through provisioning and then no longer knows where to put the
         * password, so neither takes and the handset keeps the factory one.
         *
         * Matched against parameter lines only: the templates now carry a
         * comment naming the parameter to explain why it is absent, and a
         * search of the whole file would find that and fail.
         */
        const params = m.template
          .split('\n')
          .filter((l) => !l.trimStart().startsWith('##'));
        assert.deepEqual(
          params.filter((l) => /user_name\.admin/.test(l)),
          [],
          `${m.model} renames the admin account, which stops the password being set`,
        );
      } else if (m.vendor === 'Snom') {
        assert.match(m.template, /<admin_mode_password perm="">\{\{admin_password\}\}<\/admin_mode_password>/);
      } else if (m.vendor === 'Cisco') {
        assert.match(m.template, /<Admin_Password>\{\{admin_password\}\}<\/Admin_Password>/);
      } else {
        // Every Polycom device.* parameter needs its .set companion, or the
        // value is parsed and then ignored -- a file that reads as correct and
        // changes nothing.
        assert.match(m.template, /device\.auth\.localAdminPassword\.set="1"/);
        assert.match(m.template, /device\.auth\.localAdminPassword="\{\{admin_password\}\}"/);
      }
    }
  });

  test('every Yealink and Polycom starter now tells the phone where to fetch from', async () => {
    // The whole point of the change. A file that does not write the server
    // down provisions a handset once -- when the vendor cloud sends it here --
    // and then never again, with nothing anywhere reporting a failure.
    const { STARTER_PHONE_MODELS } = await import('../src/data/phone-models.js');
    for (const model of STARTER_PHONE_MODELS) {
      const vendor = model.vendor.toLowerCase();
      const wants = ['yealink', 'polycom', 'poly'].includes(vendor);
      const has = /\{\{\s*autoprovision_(yealink|polycom)\s*\}\}/.test(model.template);
      assert.equal(has, wants, `${model.vendor} ${model.model}`);
    }
  });

  test("a template somebody edited is left exactly as they left it", async () => {
    // Even when the edit is what shipped plus one line. An upgrade that
    // overwrote it would be an upgrade that undoes decisions.
    const mine = '#!version:1.0.0.1\naccount.1.enable = 1\n## mine\n';
    db4.prepare(`UPDATE phone_models SET template = ? WHERE reseller_id IS NULL AND vendor = 'Yealink'`)
      .run(mine);
    mod4.migrate();
    assert.equal(
      db4.prepare(`SELECT template FROM phone_models WHERE reseller_id IS NULL AND vendor = 'Yealink'`).get().template,
      mine,
    );
  });

  test("a reseller's copy that still reads as some release shipped it comes forward too", async () => {
    /**
     * This used to assert the opposite -- "byte-identical to what shipped, but
     * theirs, so not ours to change" -- and that rule is how a reseller's
     * phones came to be provisioned with no codec block and no admin password
     * while every screen said they were fine. A copy is the only kind of
     * starter a reseller can edit, so every reseller who wanted to change one
     * line held one; a copy nobody had changed a line of was frozen at the
     * release it was copied from, for good, with no button to bring it forward.
     *
     * The text is what is judged, whoever owns the row. A copy that reads
     * exactly as a release shipped holds no decision of the reseller's, and
     * carrying it forward undoes nothing.
     */
    const { STARTER_PHONE_MODELS } = await import('../src/data/phone-models.js');
    const yealink = STARTER_PHONE_MODELS.find((m) => m.vendor === 'Yealink');
    const old = yealink.supersedes[0];
    db4.prepare("INSERT INTO resellers (id,name,slug) VALUES (77,'R','r77')").run();
    // Named the way the copy route names one, because that label is the
    // other half of how a copy went unrecognised.
    db4.prepare(
      `INSERT INTO phone_models (id,reseller_id,vendor,model,file_pattern,format,template)
       VALUES (7701,77,'Yealink','T4x / T5x series (copy)','{mac}.cfg','text',?)`,
    ).run(old);

    mod4.migrate();
    assert.equal(
      db4.prepare('SELECT template FROM phone_models WHERE id = 7701').get().template,
      yealink.template,
      "the reseller's unedited copy was left behind",
    );
  });

  test('line endings are not an edit', async () => {
    // A template saved from Windows, or pasted, arrives with CRLF and trailing
    // spaces and not one parameter different. Compared byte for byte it was
    // "edited", and an edited template is one the upgrade must leave alone --
    // so a whitespace change froze the row as surely as a real edit.
    const { STARTER_PHONE_MODELS } = await import('../src/data/phone-models.js');
    const yealink = STARTER_PHONE_MODELS.find((m) => m.vendor === 'Yealink');
    const crlf = yealink.supersedes[1].replace(/\n/g, '  \r\n');
    db4.prepare('UPDATE phone_models SET template = ? WHERE id = 7701').run(crlf);

    mod4.migrate();
    assert.equal(
      db4.prepare('SELECT template FROM phone_models WHERE id = 7701').get().template,
      yealink.template,
    );
  });

  test("a reseller's copy they edited is left exactly as they left it", async () => {
    // The rule the change above must not weaken: a row with a decision in it
    // is theirs. Even when the decision is one added line.
    const mine = '#!version:1.0.0.1\naccount.1.enable = 1\n## reseller 77 was here\n';
    db4.prepare('UPDATE phone_models SET template = ? WHERE id = 7701').run(mine);
    mod4.migrate();
    assert.equal(db4.prepare('SELECT template FROM phone_models WHERE id = 7701').get().template, mine);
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
