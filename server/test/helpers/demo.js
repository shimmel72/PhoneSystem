import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startServer } from './server.js';

/**
 * A portal on the demo seed, for suites that want the ordinary accounts and
 * logins (admin@acme.demo.com, user@acme.demo.com, super@platform.demo.com,
 * password demo1234) rather than a hand-built database.
 */

const ROOT = path.join(import.meta.dirname, '..', '..');

export async function demoPortal({ env = {}, prefix = 'demo-' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'test.db');
  // Each portal its own voicemail, recordings and faxes, unless the suite
  // names them. Left to the defaults, every portal shared server/data: the
  // demo seed's voicemail of each one landed in the others' spool, which then
  // filed it as new messages, so a suite's own message could drop off a list
  // when several suites ran at once.
  const media = {
    VOICEMAIL_DIR: path.join(dir, 'voicemail'),
    RECORDINGS_DIR: path.join(dir, 'recordings'),
    FAX_DIR: path.join(dir, 'fax'),
  };
  for (const key of Object.keys(media)) if (env[key] !== undefined) media[key] = env[key];
  const baseEnv = { ...process.env, ...media };
  delete baseEnv.NODE_PATH;
  execFileSync(process.execPath, ['src/db/seed.js', '--force'], {
    cwd: ROOT,
    env: { ...baseEnv, DB_PATH: dbPath },
    stdio: 'ignore',
  });
  const server = await startServer({
    cwd: ROOT,
    env: {
      ...baseEnv,
      DB_PATH: dbPath,
      JWT_SECRET: 'demo-portal-test-secret-0123456789abcdefghijkl',
      MFA_REQUIRED: 'false',
      ASTERISK_DRIVER: 'mock',
      AUTH_RATE_LIMIT: '1000',
      API_RATE_LIMIT: '100000',
      AUDIT_LOG_FILE: path.join(dir, 'audit.log'),
      APPLY_SPOOL: '/dev/null/apply',
      NUMBER_SWEEP_MINUTES: '0',
      ...env,
    },
  });

  // `rawBody` is sent exactly as given, for a request signed over its bytes.
  async function call(pathname, { token, method = 'GET', body, rawBody, headers = {}, raw = false } = {}) {
    const res = await fetch(server.base + pathname, {
      method,
      headers: {
        ...(body !== undefined || rawBody !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, body: json, text, headers: res.headers };
  }

  const tokens = {};
  async function login(email) {
    if (tokens[email]) return tokens[email];
    let res = await call('/auth/login', { method: 'POST', body: { email, password: 'demo1234' } });
    // Somebody who only has a phone comes in by the app's door, which is the
    // one they have unless their account gives them a web page of their own.
    if (res.status === 403 && /phone account/.test(res.body?.error ?? '')) {
      // And they are on the account's phone system, as anybody added on the
      // Users page is: a suite's bare row is not.
      inDb(`const { ensureEndpointUser } = await import('./src/lib/endpoint-users.js');
        const u = db.prepare('SELECT id, tenant_id FROM users WHERE lower(email) = lower(?)').get(${JSON.stringify(email)});
        ensureEndpointUser(u.id, u.tenant_id);`);
      res = await call('/auth/app/login', { method: 'POST', body: { email, password: 'demo1234' } });
    }
    if (res.status !== 200) throw new Error(`login failed for ${email}: ${res.text}`);
    tokens[email] = res.body.token;
    return res.body.token;
  }

  /** Runs a snippet against the database with the server's own modules. */
  function inDb(source) {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db } = await import('./src/db/index.js');
         const result = await (async () => { ${source} })();
         process.stdout.write('@@' + JSON.stringify(result ?? null));`,
      ],
      { cwd: ROOT, env: { ...baseEnv, DB_PATH: dbPath }, encoding: 'utf8', stdio: 'pipe' },
    );
    return JSON.parse(out.slice(out.lastIndexOf('@@') + 2));
  }

  return {
    dir,
    dbPath,
    base: server.base,
    origin: server.origin,
    call,
    login,
    inDb,
    output: server.output,
    kill: (signal) => server.proc.kill(signal),
    exited: () => new Promise((resolve) => server.proc.once('exit', resolve)),
    stop: () => {
      server.stop();
      // The server is told to stop, not waited for, and its voicemail,
      // recordings and faxes are in this folder: one still writing there on
      // its way out makes a single attempt fail with ENOTEMPTY.
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

export const SUPER = 'super@platform.demo.com';
export const ADMIN = 'admin@acme.demo.com';
export const USER = 'user@acme.demo.com';
