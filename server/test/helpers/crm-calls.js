import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { sameNumbers } from './same-numbers.js';

/**
 * A portal's inside for the suites of one connected CRM: two accounts with the
 * same extensions, calls as the switch writes them down, and the queue. `env`
 * is the stand-in's, set before anything of the portal is read.
 */

export const [OURS, NEXT] = [1, 11];
export const MAIN = '+12165550100';
export const CALLER = '+13105550100';
export const BACK = 'https://portal.example.com/api/connectors/callback';

export async function crmPortal(provider, standIn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `connector-${provider}-`));
  Object.assign(process.env, {
    DB_PATH: path.join(dir, 'test.db'), RECORDINGS_DIR: path.join(dir, 'recordings'), VOICEMAIL_DIR: path.join(dir, 'voicemail'), FAX_DIR: path.join(dir, 'fax'),
    JWT_SECRET: 'a-secret-for-this-test-only-0123456789', CDR_BACKFILL_FILE: 'off', ASTERISK_DRIVER: 'mock', PUBLIC_BASE_URL: 'https://portal.example.com', MAIL_DRIVER: 'file', MAIL_OUTBOX: path.join(dir, 'mail'), ...standIn.env,
  });
  const { db, migrate } = await import('../../src/db/index.js');
  const hooks = await import('../../src/services/webhooks.js');
  const services = await import('../../src/services/connectors/index.js');
  const jobs = await import('../../src/services/connectors/jobs.js');
  const { decrypt } = await import('../../src/lib/secrets.js');
  const { noticesSettled } = await import('../../src/services/account-notices.js');
  migrate();
  sameNumbers(db, { accounts: [OURS, NEXT] });
  const run = (sql, ...a) => db.prepare(sql).run(...a);
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const stamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  services.PROVIDERS[provider].gapMs = 0;
  services.saveApp(provider, { enabled: true, client_id: standIn.clientId, client_secret: standIn.clientSecret }, 'owner');
  run("INSERT INTO dids (reseller_id, tenant_id, e164, label, status) VALUES (1, 1, ?, 'Main line', 'active')", MAIN);

  let serial = 100;
  /** A call as the switch writes it down: a record for each phone and one for the whole. */
  function call({ tenant = OURS, other = CALLER, ours = MAIN, inbound = true, clid = '', answered = '', lines = [typeof answered === 'string' && answered ? answered : '1001'], talked = 15, at = Date.now() - 120_000 } = {}) {
    const key = `1798489.${(serial += 1)}`;
    const put = (disposition, line, seconds, billsec, reached) =>
      run(
        'INSERT INTO cdrs (tenant_id, uniqueid, linkedid, calldate, src, dst, direction, disposition, line_extension, duration, billsec, clid, cdr_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        tenant, key, key, stamp(at), inbound ? other : ours, inbound ? ours : other, inbound ? 'inbound' : 'outbound', disposition, line, seconds, billsec, clid, `${key}|${stamp(at)}|${line}|${reached}`,
      );
    if (!inbound) {
      put(answered ? 'ANSWERED' : 'NO ANSWER', lines[0], 20, answered ? talked : 0, answered ? 'PJSIP/carrier-00000009' : '');
      return key;
    }
    for (const l of lines) put(answered === l ? 'ANSWERED' : 'NO ANSWER', l, 20, answered === l ? talked : 0, `PJSIP/same-1-p${l}-00000001`);
    put('ANSWERED', '', 0, 0, '');
    return key;
  }
  const text = ({ tenant = OURS, direction = 'in', user = null } = {}) =>
    run("INSERT INTO sms_messages (tenant_id, purpose, to_number, from_number, body, direction, peer_number, status, user_id) VALUES (?, 'texting', ?, ?, 'my <b>private</b> {{words}}', ?, ?, 'received', ?)",
      tenant, direction === 'in' ? MAIN : CALLER, direction === 'in' ? CALLER : MAIN, direction, CALLER, user);
  function find() {
    hooks.collect();
    mock.timers.enable({ apis: ['Date'], now: Date.now() + 100_000 });
    try {
      hooks.collect();
    } finally {
      mock.timers.reset();
    }
  }
  const send = async () => {
    run('UPDATE connections SET blocked_until = 0');
    await jobs.sendDue();
  };
  return {
    dir, db, run, one, services, jobs, call, text, find, send, noticesSettled,
    tell: async () => { find(); await send(); },
    row: (id) => one('SELECT * FROM connections WHERE id = ?', id),
    keysOf: (id) => JSON.parse(decrypt(one('SELECT credential FROM connections WHERE id = ?', id).credential)),
    jobsOf: (id) => db.prepare('SELECT * FROM connector_jobs WHERE connection_id = ? ORDER BY id').all(id),
    mails: () => (fs.existsSync(process.env.MAIL_OUTBOX) ? fs.readdirSync(process.env.MAIL_OUTBOX).map((f) => fs.readFileSync(path.join(process.env.MAIL_OUTBOX, f), 'utf8')) : []),
    /** Told from yesterday on, of everything, as a test would have it. */
    choose: (id, settings) => run("UPDATE connections SET settings = ?, told_since = datetime('now', '-1 day') WHERE id = ?",
      JSON.stringify({ events: services.kindsOf(provider), lines: null, crm: { unknown: 'skip' }, ...settings }), id),
    /** A person who holds this extension. */
    holder: (n, email) => {
      const user = run("INSERT INTO users (tenant_id, name, email, password_hash, role, status) VALUES (1, ?, ?, 'x', 'user', 'active')", n, email).lastInsertRowid;
      run('UPDATE extensions SET user_id = ? WHERE tenant_id = 1 AND number = ?', user, n);
      return user;
    },
    reset: async () => {
      await noticesSettled();
      fs.rmSync(process.env.MAIL_OUTBOX, { recursive: true, force: true });
      for (const t of ['connections', 'connector_jobs', 'connector_calls', 'emergency_calls', 'cdrs', 'voicemail_messages', 'sms_messages']) run(`DELETE FROM ${t}`);
      run("DELETE FROM platform_settings WHERE key LIKE 'webhook_cursor%' OR key LIKE 'connector_cursor%'");
      run("UPDATE tenants SET phi_mode = 0, status = 'active'");
      hooks.collect();
    },
    close: () => {
      standIn.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
