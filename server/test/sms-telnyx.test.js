import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newSecret, totp } from '../src/lib/totp.js';

import { startServer } from './helpers/server.js';

/**
 * Telnyx as the platform's messaging carrier, and a second factor sent over it.
 *
 * Two failure modes are worth more than all the others here, and most of what
 * follows is about one of them.
 *
 * **A text that was accepted and never arrived.** `POST /messages` answering
 * 200 means Telnyx took the message, not that a handset buzzed -- and a US
 * long code that is not registered for messaging accepts every send and
 * delivers none of them, indefinitely, with a 200 each time. That is
 * indistinguishable from a customer who did not look at their phone unless
 * something writes down what the carrier said afterwards.
 *
 * **A texted code that is not actually a second factor.** Six digits are one
 * in a million to a person and four minutes to a script, so a code with no
 * attempt limit is a shorter password. And every send costs money, which makes
 * "send a code" an endpoint somebody can turn into a bill: SMS pumping works by
 * driving traffic to ranges the fraudster earns from.
 *
 * So the tests below are mostly about the things that are invisible when they
 * are wrong: what is stored, what is refused, and what a wrong answer costs.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let db;
let sms;
let mfaSms;
let provider;

describe('the SMS spine', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sms-'));
    process.env.DB_PATH = path.join(dir, 'sms.db');
    process.env.SMS_PROVIDER = 'simulated';
    delete process.env.SMS_ALLOW_INTERNATIONAL;
    delete process.env.SMS_DAILY_CAP;
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    sms = await import('../src/services/sms.js');
    mfaSms = await import('../src/lib/mfa-sms.js');
    provider = await import('../src/services/sms-provider.js');
  });

  beforeEach(() => {
    db.prepare('DELETE FROM sms_messages').run();
    db.prepare('DELETE FROM mfa_codes').run();
    delete process.env.SMS_ALLOW_INTERNATIONAL;
    delete process.env.SMS_DAILY_CAP;
    delete process.env.MFA_SMS_RESEND_SECONDS;
    delete process.env.MFA_SMS_DAILY_LIMIT;
    delete process.env.MFA_SMS_MAX_ATTEMPTS;
    delete process.env.MFA_SMS_TTL_MINUTES;
  });

  after(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.SMS_PROVIDER;
  });

  // -------------------------------------------------------------- the number ---

  describe('reading a phone number somebody typed', () => {
    test('the three ways an American writes their own mobile all work', () => {
      for (const written of ['4155550123', '(415) 555-0123', '415.555.0123', '1-415-555-0123',
        '+1 415 555 0123']) {
        const out = sms.toE164(written);
        assert.equal(out.ok, true, `${written} was refused`);
        assert.equal(out.number, '+14155550123');
        assert.equal(out.nanp, true);
      }
    });

    test('a number that cannot exist is refused at the form, not at the carrier', () => {
      // An area code cannot start with 0 or 1, and neither can an exchange.
      // Eleven digits look plausible enough to store and then wonder about
      // later, when somebody is standing at a login screen waiting for a code
      // that was never going anywhere.
      assert.equal(sms.toE164('+11555550123').ok, false);
      assert.match(sms.toE164('+11555550123').reason, /area code/);
      assert.equal(sms.toE164('+14151550123').ok, false);
      assert.match(sms.toE164('+14151550123').reason, /exchange/);
    });

    test('too few digits is a sentence, not a false', () => {
      // The caller renders this straight onto the screen, so "reason" has to
      // be something a person can act on.
      const out = sms.toE164('555-0123');
      assert.equal(out.ok, false);
      assert.match(out.reason, /10-digit/);
    });

    test('an international number parses, and is marked as one', () => {
      const out = sms.toE164('+442071838750');
      assert.equal(out.ok, true);
      assert.equal(out.nanp, false);
    });
  });

  // ------------------------------------------------------------ what it costs ---

  describe('counting what the carrier will bill for', () => {
    test('one segment, and then two', () => {
      assert.equal(sms.segments('x'.repeat(160)), 1);
      assert.equal(sms.segments('x'.repeat(161)), 2);
    });

    test('one curly quote turns a one-segment message into three', () => {
      // A transcript pasted into a voicemail notification is where this comes
      // from: a single non-Latin character switches the whole message to UCS-2
      // and the limit drops from 160 to 70. It is the difference between one
      // billed unit and several, and nothing on any screen would say why.
      const plain = 'x'.repeat(160);
      assert.equal(sms.segments(plain), 1);
      assert.equal(sms.segments(`${plain.slice(0, 159)}’`), 3);
    });
  });

  // ------------------------------------------------------------- the sending ---

  describe('sending one', () => {
    test('every send leaves a row, because "sent" and "arrived" are different facts', async () => {
      await sms.sendSms({ to: '4155550123', text: 'hello', purpose: 'test' });
      const row = db.prepare('SELECT * FROM sms_messages').get();
      assert.equal(row.to_number, '+14155550123');
      assert.equal(row.status, 'sent');
      assert.equal(row.purpose, 'test');
      assert.ok(row.sent_at, 'nothing recorded when it went');
      // Not settled: the carrier has not said anything yet, and pretending it
      // has is exactly the lie this table exists to stop telling.
      assert.equal(row.settled_at, null);
    });

    test('a redacted send stores a description and never the secret', async () => {
      // The whole reason redactAs exists. A live second-factor code sitting in
      // the outbox is a working credential in the database and in every backup
      // taken during the ten minutes it is worth stealing.
      await sms.sendSms({
        to: '4155550123',
        text: '123456 is your code',
        purpose: 'mfa',
        redactAs: 'a code (not stored)',
      });
      const row = db.prepare('SELECT * FROM sms_messages').get();
      assert.equal(row.redacted, 1);
      assert.equal(row.body, 'a code (not stored)');
      assert.ok(!row.body.includes('123456'), 'the code was written to the outbox');
    });

    test('nowhere but North America, by default', async () => {
      await assert.rejects(
        () => sms.sendSms({ to: '+442071838750', text: 'hi' }),
        /outside North America/,
      );
      // And nothing was sent, rather than a row left saying it was.
      assert.equal(db.prepare('SELECT count(*) AS n FROM sms_messages').get().n, 0);
    });

    test('unless somebody has said they priced it', async () => {
      process.env.SMS_ALLOW_INTERNATIONAL = 'true';
      const row = await sms.sendSms({ to: '+442071838750', text: 'hi' });
      assert.equal(row.status, 'sent');
    });

    test('the daily cap is a circuit breaker and it says so', async () => {
      process.env.SMS_DAILY_CAP = '2';
      await sms.sendSms({ to: '4155550123', text: 'one' });
      await sms.sendSms({ to: '4155550123', text: 'two' });
      await assert.rejects(
        () => sms.sendSms({ to: '4155550123', text: 'three' }),
        /SMS_DAILY_CAP/,
      );
    });

    test('a send that could not happen is written down as failed, not dropped', async () => {
      // Without the row, the only evidence a text did not go is a log line
      // nobody is reading at the time -- and the person waiting for it is
      // told nothing at all.
      process.env.SMS_PROVIDER = 'off';
      provider.resetSmsProvider();
      try {
        const row = await sms.sendSms({ to: '4155550123', text: 'hi', purpose: 'test' });
        assert.equal(row.status, 'failed');
        assert.match(row.error, /No SMS provider/);
        assert.equal(row.sent_at, null);
      } finally {
        process.env.SMS_PROVIDER = 'simulated';
        provider.resetSmsProvider();
      }
    });
  });

  // ---------------------------------------------------------- what came back ---

  describe('the carrier\'s verdict, arriving later', () => {
    const sent = async () => {
      const row = await sms.sendSms({ to: '4155550123', text: 'hi', purpose: 'test' });
      db.prepare("UPDATE sms_messages SET provider_id = 'msg-1' WHERE id = ?").run(row.id);
      return row.id;
    };

    test('a delivery receipt settles the row', async () => {
      const id = await sent();
      sms.recordReceipt({ providerId: 'msg-1', status: 'delivered' });
      const row = db.prepare('SELECT * FROM sms_messages WHERE id = ?').get(id);
      assert.equal(row.status, 'delivered');
      assert.ok(row.settled_at);
    });

    test('a failure carries the carrier\'s own words', async () => {
      const id = await sent();
      sms.recordReceipt({ providerId: 'msg-1', status: 'failed', error: 'not registered for messaging' });
      const row = db.prepare('SELECT * FROM sms_messages WHERE id = ?').get(id);
      assert.equal(row.status, 'failed');
      assert.match(row.error, /not registered/);
    });

    test('a late "sent" does not walk a delivered message backwards', async () => {
      // Telnyx sends message.sent and message.finalized and promises no order
      // between them. Without this, a delivered text can end the day reading
      // as merely sent.
      const id = await sent();
      sms.recordReceipt({ providerId: 'msg-1', status: 'delivered' });
      sms.recordReceipt({ providerId: 'msg-1', status: 'sent' });
      assert.equal(db.prepare('SELECT status FROM sms_messages WHERE id = ?').get(id).status, 'delivered');
    });

    test('a receipt for a message we never sent creates nothing', () => {
      // An endpoint that inserts rows from unsolicited deliveries can be
      // filled with invented history by anybody who reaches it.
      assert.equal(sms.recordReceipt({ providerId: 'never-ours', status: 'delivered' }), null);
      assert.equal(db.prepare('SELECT count(*) AS n FROM sms_messages').get().n, 0);
    });

    test('a status this does not understand is left alone, not guessed at', () => {
      // The dangerous direction: an unmapped status turning a delivered
      // message into a failed one, or the reverse.
      assert.equal(sms.fromTelnyxDeliveryStatus('some_new_thing_telnyx_added'), null);
      assert.equal(sms.fromTelnyxDeliveryStatus('delivery_failed'), 'failed');
      assert.equal(sms.fromTelnyxDeliveryStatus('delivered'), 'delivered');
    });
  });

  // ----------------------------------------------------------- which provider ---

  describe('choosing the driver', () => {
    const withEnv = (env, fn) => {
      const before = { ...process.env };
      Object.assign(process.env, env);
      for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k];
      provider.resetSmsProvider();
      try {
        return fn();
      } finally {
        process.env = before;
        provider.resetSmsProvider();
      }
    };

    test('an unset provider with a Telnyx key means Telnyx', () => {
      // The alternative default is the worst outcome available: every text
      // written to a log file, nothing sent, and no error anywhere. Somebody
      // waiting for a code would sit there while it scrolled past in the
      // journal.
      withEnv({ SMS_PROVIDER: undefined, TELNYX_API_KEY: 'key' }, () => {
        assert.equal(provider.smsProvider().name, 'telnyx');
      });
    });

    test('an unset provider with no key stays simulated', () => {
      withEnv({ SMS_PROVIDER: undefined, TELNYX_API_KEY: undefined }, () => {
        assert.equal(provider.smsProvider().name, 'simulated');
      });
    });

    test('an explicit choice is honoured even where a key exists', () => {
      // What keeps a test rig and a demo from texting anybody.
      withEnv({ SMS_PROVIDER: 'simulated', TELNYX_API_KEY: 'key' }, () => {
        assert.equal(provider.smsProvider().name, 'simulated');
      });
      withEnv({ SMS_PROVIDER: 'off', TELNYX_API_KEY: 'key' }, () => {
        assert.equal(provider.smsProvider().configured, false);
      });
    });
  });

  // ------------------------------------------------------------ the MFA code ---

  describe('a code, texted', () => {
    const user = { id: 1, is_staff: false, mfa_sms_enabled: 1, mfa_sms_number: '+14155550123' };

    /** The code as it was texted, dug out of the simulated driver's output. */
    const codeFromLog = (lines) => {
      const line = lines.find((l) => /is your .* verification code/.test(l));
      return line?.match(/\b(\d{6})\b/)?.[1] ?? null;
    };

    test('the code is stored as a digest and never in the clear', async () => {
      const log = [];
      const original = console.log;
      console.log = (...a) => log.push(a.join(' '));
      try {
        await mfaSms.sendCode({ user, purpose: 'login' });
      } finally {
        console.log = original;
      }
      const code = codeFromLog(log);
      assert.ok(code, 'no code was texted');

      const row = db.prepare('SELECT * FROM mfa_codes').get();
      assert.ok(!row.code_hash.includes(code), 'the code itself is in the row');
      assert.equal(row.code_hash, crypto.createHash('sha256').update(code).digest('hex'));
      // And the outbox has the description rather than the message.
      const out = db.prepare('SELECT * FROM sms_messages WHERE id = ?').get(row.sms_id);
      assert.equal(out.redacted, 1);
      assert.ok(!out.body.includes(code));
    });

    /** Sends a code and returns it, by reading what the simulated driver printed. */
    const issue = async (opts) => {
      const log = [];
      const original = console.log;
      console.log = (...a) => log.push(a.join(' '));
      try {
        await mfaSms.sendCode({ user, purpose: 'login', ...opts });
      } finally {
        console.log = original;
      }
      return codeFromLog(log);
    };

    test('the right code works exactly once', async () => {
      const code = await issue();
      assert.equal(mfaSms.verifyCode({ user, code, purpose: 'login' }).ok, true);
      // A code that goes on working is a short password, not a factor.
      assert.equal(mfaSms.verifyCode({ user, code, purpose: 'login' }).ok, false);
    });

    test('five wrong answers spend the code', async () => {
      // This is what makes six digits a factor. A million combinations is a
      // lot for a person and about four minutes for a script.
      process.env.MFA_SMS_MAX_ATTEMPTS = '5';
      const code = await issue();
      const wrong = code === '000000' ? '111111' : '000000';
      for (let i = 0; i < 4; i += 1) {
        assert.equal(mfaSms.verifyCode({ user, code: wrong, purpose: 'login' }).ok, false);
      }
      const last = mfaSms.verifyCode({ user, code: wrong, purpose: 'login' });
      assert.equal(last.exhausted, true);
      // And the real code is now worthless, which is the half that would be
      // easy to leave out.
      assert.equal(mfaSms.verifyCode({ user, code, purpose: 'login' }).ok, false);
    });

    test('a code past its life is refused', async () => {
      const code = await issue();
      db.prepare(`UPDATE mfa_codes SET expires_at = datetime('now','-1 second')`).run();
      const out = mfaSms.verifyCode({ user, code, purpose: 'login' });
      assert.equal(out.ok, false);
      assert.equal(out.reason, 'expired');
    });

    test('sending a second code invalidates the first', async () => {
      process.env.MFA_SMS_RESEND_SECONDS = '0';
      const first = await issue();
      const second = await issue();
      assert.notEqual(first, second);
      assert.equal(mfaSms.verifyCode({ user, code: first, purpose: 'login' }).ok, false);
      assert.equal(mfaSms.verifyCode({ user, code: second, purpose: 'login' }).ok, true);
    });

    test('resending is throttled, and does not spend the code already in flight', async () => {
      // The half that is easy to get wrong: a refused resend that supersedes
      // the live code leaves somebody holding six digits that stopped working
      // because they pressed a button.
      process.env.MFA_SMS_RESEND_SECONDS = '60';
      const code = await issue();
      await assert.rejects(() => mfaSms.sendCode({ user, purpose: 'login' }), /Try again in/);
      assert.equal(mfaSms.verifyCode({ user, code, purpose: 'login' }).ok, true);
    });

    test('a day\'s worth of codes is a ceiling, because each one is a bill', async () => {
      process.env.MFA_SMS_RESEND_SECONDS = '0';
      process.env.MFA_SMS_DAILY_LIMIT = '3';
      await issue();
      await issue();
      await issue();
      await assert.rejects(() => mfaSms.sendCode({ user, purpose: 'login' }), /Too many codes/);
    });

    test('a login code goes to the stored number, never to one in the request', async () => {
      // The property that makes "text me a code" safe to expose to somebody
      // who has only presented a password.
      process.env.MFA_SMS_RESEND_SECONDS = '0';
      await mfaSms.sendCode({ user, purpose: 'login', to: '+12125550100' });
      const row = db.prepare('SELECT * FROM mfa_codes ORDER BY id DESC').get();
      assert.equal(row.to_number, '+14155550123');
    });

    test('removing the number kills the code in flight with it', async () => {
      // A number removed after a SIM swap must not leave ten minutes of usable
      // second factor behind it on the handset that was just taken.
      db.prepare(
        `INSERT INTO users (id,name,email,password_hash,role,status,mfa_sms_number,mfa_sms_enabled)
         VALUES (1,'X','x@example.com','h','customer_user','active','+14155550123',1)`,
      ).run();
      try {
        const code = await issue();
        mfaSms.forgetNumber(user);
        assert.equal(mfaSms.verifyCode({ user, code, purpose: 'login' }).ok, false);
        const row = db.prepare('SELECT * FROM users WHERE id = 1').get();
        assert.equal(row.mfa_sms_enabled, 0);
        assert.equal(row.mfa_sms_number, '');
      } finally {
        db.prepare('DELETE FROM users WHERE id = 1').run();
      }
    });

    test('only the last four is ever shown', () => {
      // A settings page carrying the whole number is a shopping list for the
      // SIM swap that makes this the weaker channel in the first place.
      const masked = mfaSms.maskNumber('+14155550123');
      assert.match(masked, /0123$/);
      assert.ok(!masked.includes('415'));
    });

    test('nobody may lean on a texted code alone', () => {
      // A SIM swap costs an attacker a fake ID and twenty minutes. An account
      // that is *made* to have a second factor is one where that would be a
      // breach, so it has the app and may keep a number beside it -- and since
      // an authenticator is required of every login, that is everybody.
      assert.equal(mfaSms.requiresStrongFactor({ is_staff: false }, { phi: true }), true);
      assert.equal(mfaSms.requiresStrongFactor({ is_staff: false }, { phi: false }), true);
    });

    test('and a PHI account still may not, even where the rule is switched off', () => {
      // The one that survives a deployment turning the global requirement off.
      // This is checked separately because it is the assertion that would go
      // green for the wrong reason if it sat beside the one above.
      process.env.MFA_REQUIRED = 'false';
      try {
        assert.equal(mfaSms.requiresStrongFactor({ is_staff: false }, { phi: false }), false);
        assert.equal(mfaSms.requiresStrongFactor({ is_staff: false }, { phi: true }), true);
      } finally {
        delete process.env.MFA_REQUIRED;
      }
    });
  });
});

// ===========================================================================
// End to end, against a running server
// ===========================================================================

describe('signing in with a texted code', () => {
  let dir2;
  let dbPath;
  let proc;
  let BASE;
  let out = [];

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

  const sql = (source) =>
    execFileSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath },
      stdio: 'pipe',
      encoding: 'utf8',
    });

  /** The code the server just texted, read out of the simulated driver's log. */
  const lastCode = async () => {
    // The send is awaited by the route, so by the time the response is back
    // the line is written -- but stdout is a pipe and arrives on its own
    // schedule, so give it a tick.
    for (let i = 0; i < 40; i += 1) {
      const line = [...out].reverse().find((l) => /is your .* verification code/.test(l));
      if (line) return line.match(/\b(\d{6})\b/)?.[1] ?? null;
      await new Promise((r) => setTimeout(r, 50));
    }
    return null;
  };

  before(async () => {
    dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sms-e2e-'));
    dbPath = path.join(dir2, 'test.db');
    sql(`const { db, migrate } = await import('./src/db/index.js');
         const bcrypt = (await import('bcryptjs')).default;
         migrate();
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain,phi_mode)
                     VALUES (1,1,'Garage','garage','garage.example.com',0),
                            (2,1,'Clinic','clinic','clinic.example.com',1)\`).run();
         const hash = bcrypt.hashSync('test-password-1234', 10);
         db.prepare(\`INSERT INTO users (id,tenant_id,name,email,password_hash,role,status)
                     VALUES (1,1,'Garage admin','garage@example.com',?,'customer_admin','active'),
                            (2,2,'Clinic admin','clinic@example.com',?,'customer_admin','active')\`)
           .run(hash, hash);`);

    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'a'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        SMS_PROVIDER: 'simulated',
        MFA_SMS_RESEND_SECONDS: '0',
        // High enough that the enrolment and sign-in flows below do not trip
        // the per-account ceiling, which has its own test above.
        MFA_SMS_DAILY_LIMIT: '50',
        LOGIN_ACCOUNT_RATE_LIMIT: '200',
        AUTH_RATE_LIMIT: '500',
      },
      onOutput: (b) => out.push(...String(b).split('\n')),
    });
    BASE = proc.base;
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir2, { recursive: true, force: true });
  });

  const login = (email) =>
    api('/auth/login', { method: 'POST', body: { email, password: 'test-password-1234' } });

  /**
   * Signs in and enrols an authenticator, returning the now-complete token.
   *
   * Needed because an authenticator is required of every login: a texted code
   * is an additional channel and never the only one, so an account that wants
   * to test the SMS path has to have the app first. That ordering is the rule
   * rather than a test detail -- see lib/mfa-sms.js.
   */
  const enrolTotp = async (email) => {
    const res = await login(email);
    assert.equal(res.body.mfa, 'enrol', `expected ${email} to be told to enrol`);
    const token = res.body.token;
    const setup = await api('/auth/mfa/setup', { method: 'POST', token });
    const on = await api('/auth/mfa/enable', {
      method: 'POST',
      token,
      body: { secret: setup.body.secret, code: totp(setup.body.secret) },
    });
    assert.equal(on.status, 200, `enrolling ${email} failed: ${JSON.stringify(on.body)}`);
    return token;
  };

  test('a number is not stored until a code sent to it comes back', async () => {
    // Enrol the app first, because a texted code is now strictly an extra
    // channel: an authenticator is required of every login, so nobody can be
    // SMS-only and this rig must not pretend otherwise.
    const token = await enrolTotp('garage@example.com');

    out = [];
    const started = await api('/auth/mfa/sms/start', {
      method: 'POST', token, body: { number: '(415) 555-0123' },
    });
    assert.equal(started.status, 200);
    // Masked in the response, so the number does not end up in a screenshot.
    assert.match(started.body.masked, /0123$/);
    assert.ok(!started.body.masked.includes('415'));

    // Not enrolled yet -- the code has not come back.
    const half = await api('/auth/me', { token });
    assert.equal(half.body.user.mfa_sms_enabled, false, 'the number was stored before it was proved');

    const code = await lastCode();
    assert.ok(code, 'no code was texted');
    const done = await api('/auth/mfa/sms/confirm', { method: 'POST', token, body: { code } });
    assert.equal(done.status, 200);
    // No fresh backup codes: this account got its set when it enrolled the
    // authenticator a moment ago, and issuing new ones here would silently
    // invalidate the card in somebody's drawer. The other branch -- an account
    // with none, which gets a set -- cannot happen now that an authenticator
    // is required first, and stays for a deployment with MFA_REQUIRED=false.
    assert.equal(done.body.backup_codes, null);

    const me = await api('/auth/me', { token });
    assert.equal(me.body.user.mfa_sms_enabled, true);
    assert.match(me.body.user.mfa_sms_masked, /0123$/);
  });

  test('the next sign-in asks for a code and says a text is one of the ways', async () => {
    const res = await login('garage@example.com');
    assert.equal(res.body.mfa, 'required');
    // Both, and the app first. The order is the order they should be picked
    // in -- see lib/mfa-sms.js on why these are not interchangeable.
    assert.deepEqual(res.body.mfa_methods, ['totp', 'sms']);
  });

  test('and the texted code completes it', async () => {
    const res = await login('garage@example.com');
    const token = res.body.token;

    // Half signed in: the token reaches the two-factor routes and nothing else.
    const blocked = await api('/auth/sessions', { token });
    assert.equal(blocked.status, 401);

    out = [];
    const sent = await api('/auth/mfa/sms/send', { method: 'POST', token });
    assert.equal(sent.status, 200);
    const code = await lastCode();

    const verified = await api('/auth/mfa/verify', { method: 'POST', token, body: { code } });
    assert.equal(verified.status, 200);

    const now = await api('/auth/sessions', { token });
    assert.equal(now.status, 200, 'the session is still half signed in after a good code');
  });

  test('a wrong code is refused in the same words as every other failure', async () => {
    const res = await login('garage@example.com');
    const token = res.body.token;
    out = [];
    await api('/auth/mfa/sms/send', { method: 'POST', token });
    const code = await lastCode();
    const wrong = code === '000000' ? '111111' : '000000';

    const bad = await api('/auth/mfa/verify', { method: 'POST', token, body: { code: wrong } });
    assert.equal(bad.status, 401);
    // Not "expired", not "you have two guesses left" -- the same sentence a
    // wrong TOTP code gets, so the form cannot be used to find out whether a
    // guess was close.
    assert.match(bad.body.error, /not right/);
  });

  test('an account that must have a factor is not let off with a number', async () => {
    // The rule the whole feature turns on. A SIM swap must not be enough to
    // reach health information, so this account is still told to enrol an app
    // even after a mobile is verified on it -- and since an authenticator is
    // now required of everybody, that holds for every account, not only this
    // one. The clinic is kept as the case that survives MFA_REQUIRED=false.
    const first = await login('clinic@example.com');
    assert.equal(first.body.mfa, 'enrol');
    const token = first.body.token;

    out = [];
    await api('/auth/mfa/sms/start', { method: 'POST', token, body: { number: '4155550199' } });
    const code = await lastCode();
    const added = await api('/auth/mfa/sms/confirm', { method: 'POST', token, body: { code } });
    assert.equal(added.status, 200);
    assert.equal(added.body.mfa, 'enrol');
    assert.equal((await api('/auth/sessions', { token })).status, 401, 'a number signed it in where an app is asked for');

    // The number is asked for before the app is, so that the password alone
    // does not get to set one up.
    const again = await login('clinic@example.com');
    assert.equal(again.body.mfa, 'required');
    assert.deepEqual(again.body.mfa_methods, ['sms']);
    const early = newSecret();
    for (const [p, body] of [['enable', { secret: early, code: totp(early) }], ['sms/start', { number: '4155550177' }], ['sms/confirm', { code: '123456' }]]) {
      assert.equal((await api(`/auth/mfa/${p}`, { method: 'POST', token: again.body.token, body })).status, 401, p);
    }
    out = [];
    await api('/auth/mfa/sms/send', { method: 'POST', token: again.body.token });
    const verified = await api('/auth/mfa/verify', { method: 'POST', token: again.body.token, body: { code: await lastCode(), remember: true } });
    assert.equal(verified.status, 200);
    assert.equal(verified.body.mfa, 'enrol', 'a texted code satisfied a requirement it must not');
    assert.match(verified.body.mfa_reason, /authenticator app/);
    assert.equal(verified.body.device_token, undefined);
    assert.equal((await api('/auth/sessions', { token: again.body.token })).status, 401);
    // And its only factor is not taken off from here.
    assert.equal((await api('/auth/mfa/sms/remove', { method: 'POST', token: again.body.token, body: { password: 'test-password-1234' } })).status, 401);

    const mine = newSecret();
    assert.equal((await api('/auth/mfa/enable', { method: 'POST', token: again.body.token, body: { secret: mine, code: totp(mine) } })).status, 200);
    assert.equal((await api('/auth/sessions', { token: again.body.token })).status, 200);
    sql(`const { db } = await import('./src/db/index.js');
         db.prepare("UPDATE users SET mfa_enabled = 0, mfa_secret = '' WHERE id = 2").run()`);
  });

  test('and its only factor cannot be removed', async () => {
    const first = await login('clinic@example.com');
    const token = first.body.token;
    // As it is after the app was taken off: a signed-in session, and a number.
    sql(`const { db } = await import('./src/db/index.js');
         db.prepare("UPDATE sessions SET mfa_ok = 1 WHERE actor_id = 2").run()`);

    const gone = await api('/auth/mfa/sms/remove', {
      method: 'POST', token, body: { password: 'test-password-1234' },
    });
    assert.equal(gone.status, 403);
    assert.match(gone.body.error, /cannot be removed/);
  });

  test('removing a number needs the password', async () => {
    const res = await login('garage@example.com');
    const token = res.body.token;
    out = [];
    await api('/auth/mfa/sms/send', { method: 'POST', token });
    await api('/auth/mfa/verify', { method: 'POST', token, body: { code: await lastCode() } });

    const wrong = await api('/auth/mfa/sms/remove', {
      method: 'POST', token, body: { password: 'not-the-password' },
    });
    assert.equal(wrong.status, 401);

    const right = await api('/auth/mfa/sms/remove', {
      method: 'POST', token, body: { password: 'test-password-1234' },
    });
    assert.equal(right.status, 200);
    const me = await api('/auth/me', { token });
    assert.equal(me.body.user.mfa_sms_enabled, false);
  });
});
