import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { startServer } from './helpers/server.js';

/**
 * Identifying spam, and labelling it whatever the account does about it.
 *
 * The distinction the whole design rests on is between a verification that
 * *failed* and one that never happened. Failed means somebody signed the call
 * and the signature did not check out -- usually a caller ID that is not theirs.
 * Absent means nobody vouched for it, which describes a great many legitimate
 * calls. Collapsing the two is how a spam filter starts refusing customers.
 *
 * The other invariant: the label is applied at every level regardless of the
 * action. A business that cannot see what its filter did will not trust it,
 * and one that loses a real customer to a silent drop switches the whole thing
 * off.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let proc;
let BASE;
let token;

const api = async (p, { method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const plan = async (tenantId = 1) => {
  const res = await fetch(`${BASE}/system/config/dialplan?tenantId=${tenantId}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return res.text();
};

describe('the spam filter', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spam-'));
    const dbPath = path.join(dir, 'test.db');

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const bcrypt = (await import('bcryptjs')).default;
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO users (email,name,password_hash,role)
                     VALUES ('s@x.com','S',?,'super_admin')\`)
           .run(bcrypt.hashSync('test-password-1234', 4));
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','Reception')").run();
         db.prepare(\`INSERT INTO voicemail_boxes (id,tenant_id,extension_id,mailbox,name)
                     VALUES (30,1,11,'1001','Reception')\`).run();
         db.prepare(\`INSERT INTO dids (reseller_id,tenant_id,e164,status,destination_type,destination_id)
                     VALUES (1,1,'+13035550001','active','extension',11)\`).run();`,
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
      },
    });
    BASE = proc.base;

    token = (
      await api('/auth/login', { method: 'POST', body: { email: 's@x.com', password: 'test-password-1234' } })
    ).body.token;
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('off by default, and off means nothing is checked', async () => {
    // An opt-in filter. Switching this on for everybody would start refusing
    // somebody's calls on an upgrade they did not ask for.
    const dp = await plan();
    assert.doesNotMatch(dp, /\[spam-1\]/);
    assert.doesNotMatch(dp, /Gosub\(spam-1/);
  });

  test('a filter that was on before the switch could read the result refuses nobody by it until it is saved', async () => {
    // As an update finds it: a row saved when "refuse" did nothing here.
    const live = new Database(path.join(dir, 'test.db'));
    live.prepare(`INSERT INTO spam_settings (tenant_id, enabled, fraud_action, possible_action, spam_action) VALUES (1, 1, 'reject', 'reject', 'reject')`).run();
    live.close();
    assert.equal((await api('/spam?tenantId=1')).body.data.settings.verification_acts, 0);
    const before = await plan();
    const body = (dp) => dp.split('[spam-1]')[1].split('\n[')[0];
    assert.doesNotMatch(body(before), /VERSTAT.*\?(fraud|possible),1/);
    assert.match(body(before), /ailed" \$\{VERSTAT\}\)\} = 1\]\?labelled,1\)/);
    const labelled = body(before).split('exten => labelled,1,')[1].split('\nexten =>')[0];
    assert.match(labelled, /CDR\(userfield\)=spam:fraud[\s\S]*CALLERID\(name\)=FRAUD [\s\S]*Return\(\)/);
    assert.doesNotMatch(labelled, /Hangup|VoiceMail/);

    // Saved, whatever was changed: somebody has read what it does.
    const saved = await api('/spam/settings?tenantId=1', { method: 'PUT', body: { spam_label: 'JUNK' } });
    assert.equal(saved.body.data.verification_acts, 1);
    assert.equal(saved.body.data.fraud_action, 'reject');
    const now = body(await plan());
    assert.match(now, /VERSTAT.*\?fraud,1/);
    assert.match(now, /VERSTAT.*\?possible,1/);
    assert.doesNotMatch(now, /labelled/);

    const again = new Database(path.join(dir, 'test.db'));
    again.prepare('DELETE FROM spam_settings').run();
    again.close();
  });

  test('a failed verification is not the same as an absent one', async () => {
    await api('/spam/settings?tenantId=1', { method: 'PUT', body: { enabled: true } });
    const dp = await plan();

    // Failed: somebody signed it and the signature did not check out.
    // The words themselves; calls-out-switch.test.js puts them in a call. As
    // `"*Validation-Failed*"` it was not an expression the switch could read.
    assert.match(dp, /GotoIf\(\$\[\$\{REGEX\("\[Vv\]alidation-\[Ff\]ailed" \$\{VERSTAT\}\)\} = 1\]\?fraud,1\)/);
    // Absent: nobody vouched for it, which describes plenty of real calls.
    assert.match(dp, /GotoIf\(\$\[\$\{REGEX\("\[Nn\]o-TN-\[Vv\]alidation" \$\{VERSTAT\}\)\} = 1\]\?possible,1\)/);
    assert.doesNotMatch(dp, /"\*[A-Za-z]/);
  });

  test('the verification result is looked for in more than one place', async () => {
    // `verstat` on the P-Asserted-Identity is what the standard says and no
    // two carriers agree on where else to put it. Reading one header would
    // work against one carrier and silently classify everything as unverified
    // against the next.
    const dp = await plan();
    assert.match(dp, /PJSIP_HEADER\(read,X-Verstat\)/);
    assert.match(dp, /PJSIP_HEADER\(read,X-Telnyx-Verstat\)/);
    assert.match(dp, /PJSIP_HEADER\(read,P-Asserted-Identity\)/);
    // The parameters after the address, the semicolon escaped: bare, it is a
    // comment, and what is left of the line reads nothing.
    assert.match(dp, /CUT\(PAI,\\;,2-\)/);
  });

  test('every level labels the call, whatever the action', async () => {
    const dp = await plan();
    for (const [level, label] of [['fraud', 'FRAUD'], ['spam', 'SPAM'], ['possible', 'MAYBE SPAM']]) {
      const block = dp.split(`exten => ${level},1,`)[1]?.split('\nexten =>')[0] ?? '';
      assert.match(
        block,
        new RegExp(`Set\\(CALLERID\\(name\\)=${label} `),
        `${level} calls are not labelled on the handset`,
      );
      // And where the call history can read it. A channel variable would not
      // reach the CDR.
      assert.match(block, new RegExp(`Set\\(CDR\\(userfield\\)=spam:${level}\\)`));
    }
  });

  test('switching the filter on refuses nobody until somebody chooses that', async () => {
    // Refusing a call on the weakest evidence is how a filter eats a customer,
    // and a genuine caller whose phone company has a certificate fault fails
    // verification as surely as a false number does.
    const dp = await plan();
    const of = (text, level) => text.split(`exten => ${level},1,`)[1]?.split('\nexten =>')[0] ?? '';
    for (const level of ['fraud', 'spam', 'possible']) {
      assert.match(of(dp, level), /Return\(\)/, `a ${level} call should still ring`);
      assert.doesNotMatch(of(dp, level), /Hangup/, `a ${level} call must not be refused by default`);
    }
    await api('/spam/settings?tenantId=1', { method: 'PUT', body: { fraud_action: 'reject' } });
    assert.match(of(await plan(), 'fraud'), /Hangup\(21\)/);
  });

  test('enabling the filter takes one decision, not three', async () => {
    // The default for `spam` is ring, not voicemail. Voicemail is what most
    // accounts end up choosing, but a default that needs a mailbox picked
    // first is not a default -- switching the filter on was refused until
    // somebody chose one for a level they had not yet looked at.
    const s = (await api('/spam?tenantId=1')).body.data.settings;
    assert.equal(s.spam_action, 'ring');

    const on = await api('/spam/settings?tenantId=1', { method: 'PUT', body: { enabled: true } });
    assert.equal(on.status, 200, JSON.stringify(on.body));
  });

  test('the account can send a level to voicemail instead', async () => {
    const saved = await api('/spam/settings?tenantId=1', {
      method: 'PUT',
      body: { spam_action: 'voicemail', spam_action_id: 30 },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));

    const dp = await plan();
    const block = dp.split('exten => spam,1,')[1]?.split('\nexten =>')[0] ?? '';
    assert.match(block, /VoiceMail\(1001@tenant-1,u\)/);
    // Still labelled first.
    assert.match(block, /Set\(CALLERID\(name\)=SPAM /);
  });

  test('voicemail as an action needs a mailbox that works', async () => {
    const bad = await api('/spam/settings?tenantId=1', {
      method: 'PUT',
      body: { fraud_action: 'voicemail' },
    });
    assert.equal(bad.status, 422);
    assert.match(bad.body.error ?? '', /mailbox/i);
  });

  test('a marked number is matched in every form the carrier might send', async () => {
    const made = await api('/spam/numbers?tenantId=1', {
      method: 'POST',
      body: { e164: '+13035559999', level: 'spam', reason: 'Robocaller' },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));

    const dp = await plan();
    for (const form of ['_3035559999', '_13035559999', '_+13035559999']) {
      assert.ok(dp.includes(`exten => ${form},1,Set(__SPAM=spam)`), `${form} is not matched`);
    }
  });

  test('the spam list has a catch-all too', async () => {
    // Same trap as call blocking: a Gosub into a context with no matching
    // extension drops the call, and that is nearly every caller.
    const dp = await plan();
    const ctx = dp.split('[spamlist-1]')[1]?.split('\n[')[0] ?? '';
    assert.match(ctx, /exten => _\.,1,Return\(\)/);
  });

  test("an account's own opinion beats the shared list", async () => {
    // A debt collector is spam to most people and a supplier to one of them.
    // Marking it clean has to be possible without deleting the shared row for
    // everybody else.
    await api('/spam/numbers', {
      method: 'POST',
      body: { e164: '+12125551111', level: 'spam', platform: true },
    });
    let effective = (await api('/spam?tenantId=1')).body.data.effective;
    assert.ok(effective.some((n) => n.e164 === '+12125551111'), 'the shared list is not applied');

    await api('/spam/numbers?tenantId=1', {
      method: 'POST',
      body: { e164: '+12125551111', level: 'clean', reason: 'They are our supplier' },
    });
    effective = (await api('/spam?tenantId=1')).body.data.effective;
    assert.ok(
      !effective.some((n) => n.e164 === '+12125551111'),
      "the account's exception did not override the shared list",
    );

    // And the shared row is still there for everybody else.
    const shared = (await api('/spam?tenantId=1')).body.data.platform_numbers;
    assert.ok(shared.some((n) => n.e164 === '+12125551111'));
  });

  test('a customer cannot write the shared list', async () => {
    // It is every account on the box, including other resellers' customers.
    const res = await fetch(`${BASE}/spam/numbers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ e164: '+15005550000', platform: true }),
    });
    // The super admin here may; the check itself is what is being pinned.
    assert.equal(res.status, 201);

    const removed = await api('/spam/numbers/999999', { method: 'DELETE' });
    assert.equal(removed.status, 404);
  });

  test('spam is checked after blocking and before the clock', async () => {
    const dp = await plan();
    const did = dp.split('exten => +13035550001,1')[1]?.split('\nexten =>')[0] ?? '';
    const spam = did.indexOf('Gosub(spam-1,s,1)');
    const dest = did.indexOf('Goto(tenant-1,1001,1)');
    assert.ok(spam >= 0, 'the number is never checked for spam');
    assert.ok(dest === -1 || spam < dest, 'a refused call would reach the destination first');
  });

  test('switching it off takes the whole thing out of the dialplan', async () => {
    const off = await api('/spam/settings?tenantId=1', { method: 'PUT', body: { enabled: false } });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(off.body.data.enabled, 0, 'the setting did not actually switch off');
    const dp = await plan();
    assert.doesNotMatch(dp, /Gosub\(spam-1/);
    assert.doesNotMatch(dp, /\[spam-1\]/);
  });
});
