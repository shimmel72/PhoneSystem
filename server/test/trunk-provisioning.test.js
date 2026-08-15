import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

/**
 * Creating a trunk in the portal creates the carrier's half of it.
 *
 * A trunk has two ends and the portal only ever built one. Somebody filled in
 * a name, a host and credentials here, then created the matching connection in
 * the carrier console by hand -- and any difference between the two, a typo in
 * a username, a password pasted with a trailing space, surfaced as a
 * registration refused with nothing to say which side was wrong.
 *
 * The carrier is stubbed. These assert what the portal does with each answer,
 * which is the part that can be got wrong; whether Telnyx accepts the payload
 * is Telnyx's to answer and is not something a test suite should be creating
 * real connections to find out.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
let token;
let stub;

const api = async (p, { method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

describe('provisioning a trunk at the carrier', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trunkprov-'));
    const dbPath = path.join(dir, 'test.db');
    stub = path.join(dir, 'stub.json');
    fs.writeFileSync(stub, JSON.stringify({ mode: 'create' }));

    // A stub carrier the server loads instead of Telnyx. Its behaviour is
    // read from a file per call, so one running server can be walked through
    // every answer the carrier can give.
    fs.writeFileSync(
      path.join(ROOT, 'src', 'services', 'trunk-provider-stub.mjs'),
      `import fs from 'node:fs';
       const state = () => JSON.parse(fs.readFileSync(process.env.TRUNK_STUB, 'utf8'));
       export const stubProvider = {
         async findByName(name) {
           const s = state();
           if (s.mode !== 'adopt') return null;
           return { id: 'existing-1', name, username: 'already-there', password: null, active: true };
         },
         async create({ name, username, password }) {
           const s = state();
           if (s.mode === 'fail') throw new Error('the carrier said no');
           return {
             id: 'made-1',
             name,
             username: username || 'carrier-issued',
             password: password || 'carrier-secret',
             active: true,
             outbound_profile: s.profile ? 'ovp-1' : null,
           };
         },
       };`,
    );

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         const pw = bcrypt.hashSync('test-password-1234', 4);
         db.prepare("INSERT INTO users (email,name,password_hash,role) VALUES ('super@x.com','S',?,'super_admin')").run(pw);`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    const port = await new Promise((resolve) => {
      const s = net.createServer();
      s.listen(0, () => {
        const { port: p } = s.address();
        s.close(() => resolve(p));
      });
    });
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
        TRUNK_STUB: stub,
        TRUNK_PROVIDER_MODULE: './trunk-provider-stub.mjs',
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
    const res = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'super@x.com', password: 'test-password-1234' }),
    });
    token = (await res.json()).token;
  });

  after(() => {
    proc?.kill();
    fs.rmSync(path.join(ROOT, 'src', 'services', 'trunk-provider-stub.mjs'), { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => fs.writeFileSync(stub, JSON.stringify({ mode: 'create' })));

  const make = (extra = {}) =>
    api('/platform/trunks', {
      method: 'POST',
      body: { name: `T${Math.random().toString(36).slice(2, 8)}`, provider: 'telnyx', host: 'sip.telnyx.com', ...extra },
    });

  test('a new trunk is created at the carrier, and its credentials are kept', async () => {
    const res = await make();
    assert.equal(res.status, 201);
    assert.equal(res.body.carrier.state, 'created');
    assert.equal(res.body.carrier.id, 'made-1');
    assert.equal(res.body.data.provider_connection_id, 'made-1');
    // What the carrier accepted, not what was asked for.
    assert.equal(res.body.data.username, 'carrier-issued');
    assert.equal(res.body.data.password, 'carrier-secret');
  });

  test('an existing connection with that name is adopted, never duplicated', async () => {
    // The normal case on an account that has been used before. Creating a
    // second connection leaves the numbers on one and the switch registering
    // to the other.
    fs.writeFileSync(stub, JSON.stringify({ mode: 'adopt' }));
    const res = await make();
    assert.equal(res.status, 201);
    assert.equal(res.body.carrier.state, 'adopted');
    assert.equal(res.body.data.provider_connection_id, 'existing-1');
    assert.equal(res.body.data.username, 'already-there');
    // The carrier will not return the password of a connection it already
    // has, so it must be left empty rather than guessed -- and said so.
    assert.equal(res.body.data.password, '');
    assert.match(res.body.carrier.warning, /already existed/i);
  });

  test('a carrier that refuses still saves the trunk, and says what happened', async () => {
    // Losing the whole save because an API call failed is worse than saving
    // it and reporting the carrier half as outstanding -- the row is still
    // what the switch is configured from.
    fs.writeFileSync(stub, JSON.stringify({ mode: 'fail' }));
    const res = await make();
    assert.equal(res.status, 201);
    assert.equal(res.body.carrier.state, 'failed');
    assert.equal(res.body.data.provider_connection_id, '');
    assert.match(res.body.carrier.warning, /carrier said no/);
  });

  test('a missing outbound voice profile is named, because outbound would fail', async () => {
    // The connection registers and receives calls perfectly well without one,
    // and every outbound call is rejected by the carrier.
    const res = await make();
    assert.match(res.body.carrier.warning, /outbound voice profile/i);

    fs.writeFileSync(stub, JSON.stringify({ mode: 'create', profile: true }));
    const withProfile = await make();
    assert.equal(withProfile.body.carrier.warning, null);
  });

  test('a carrier this does not know is left alone', async () => {
    // Inventing a connection at the wrong carrier is not a recoverable
    // mistake, so an unrecognised provider is recorded and nothing else.
    const res = await make({ provider: 'some-other-carrier' });
    assert.equal(res.status, 201);
    assert.equal(res.body.carrier.state, 'not_attempted');
    assert.equal(res.body.data.provider_connection_id, '');
  });

  test('the password never appears in the audit trail', async () => {
    await make();
    const log = await api('/system/audit?limit=20');
    const entry = log.body.data.find((a) => a.action === 'trunk.created');
    assert.ok(entry, 'the trunk creation was not audited');
    assert.doesNotMatch(entry.detail ?? '', /carrier-secret/);
    // The connection id is worth keeping -- it is how somebody finds the
    // thing in the carrier console.
    assert.match(entry.detail ?? '', /made-1/);
  });
});
