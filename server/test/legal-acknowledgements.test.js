import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from './helpers/server.js';

/**
 * The 911 notice and the service terms: who is asked, what is recorded, and
 * what is never refused.
 *
 * Against a real server on the demo seed, with the notice and the terms read
 * from scratch copies so a test can put a new version or a finished text in
 * front of the running server, the way update.sh would.
 *
 * The rules being pinned:
 *   - the people on a customer account are asked; staff and resellers never;
 *   - the server records and never refuses anything else for want of it --
 *     the mobile app and the portal's own API answer as they always did;
 *   - a new version of the notice asks again;
 *   - no terms are asked about until the operator publishes a version, and
 *     publishing is refused while a [bracketed placeholder] or the
 *     opening "Draft" note is left;
 *   - a quote accepted from its link records the acknowledgement, and the
 *     account it opens inherits it;
 *   - acceptances are never changed or deleted, and survive the account.
 */

const ROOT = path.join(import.meta.dirname, '..');
const LEGAL = path.join(ROOT, '..', 'docs', 'legal');
let dir;
let dbPath;
let noticeFile;
let termsFile;
let proc;
let BASE;
const tokens = {};

const api = async (p, { token, method = 'GET', body, headers = {} } = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = {};
  }
  return { status: res.status, body: json, text, headers: res.headers };
};

/** Reads the test database directly, for the things no route exposes. */
const query = (source) =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db } = await import('./src/db/index.js');
         const out = await (async () => { ${source} })();
         console.log(JSON.stringify(out ?? null));`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
      .trim()
      .split('\n')
      .pop(),
  );

const login = async (email) => {
  const res = await api('/auth/login', { method: 'POST', body: { email, password: 'demo1234' } });
  assert.equal(res.status, 200, `${email}: ${res.text}`);
  return res.body.token;
};

const pending = async (who) => {
  const res = await api('/legal/pending', { token: tokens[who] });
  assert.equal(res.status, 200, res.text);
  return res.body.data.documents;
};

const ack = (d) => ({ document: d.document, version: d.version, content_hash: d.content_hash });

describe('the 911 notice and the service terms', () => {
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legal-ack-'));
    dbPath = path.join(dir, 'test.db');
    noticeFile = path.join(dir, '911-notice.md');
    termsFile = path.join(dir, 'terms.md');
    fs.copyFileSync(path.join(LEGAL, '911-notice.md'), noticeFile);
    fs.copyFileSync(path.join(LEGAL, 'customer-service-agreement.md'), termsFile);

    execFileSync(process.execPath, ['src/db/seed.js', '--force'], {
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath },
      stdio: 'pipe',
    });
    // Beside the demo's own logins: a second administrator on the same
    // account, and a reseller's technician.
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db } = await import('./src/db/index.js');
         const hash = db.prepare("SELECT password_hash FROM users WHERE email='admin@acme.demo.com'").get().password_hash;
         const acme = db.prepare("SELECT id, reseller_id FROM tenants WHERE id = (SELECT tenant_id FROM users WHERE email='admin@acme.demo.com')").get();
         const add = db.prepare("INSERT INTO users (email, name, password_hash, role, reseller_id, tenant_id, account_kind) VALUES (?,?,?,?,?,?,'portal')");
         add.run('second@acme.demo.com', 'Sam Second', hash, 'customer_admin', acme.reseller_id, acme.id);
         db.prepare("INSERT INTO staff (email, name, password_hash, role, reseller_id) VALUES (?,?,?,?,?)")
           .run('tech@northwind.demo.com', 'Tess Tech', hash, 'reseller_tech', acme.reseller_id);`,
      ],
      { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe' },
    );

    proc = await startServer({
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        JWT_SECRET: 'l'.repeat(48),
        DEMO_MODE: 'false',
        SKIP_WEB_BUILD: '1',
        MFA_REQUIRED: 'false',
        ASTERISK_DRIVER: 'mock',
        APPLY_SPOOL: '/dev/null/apply',
        NUMBER_SWEEP_MINUTES: '0',
        AUTH_RATE_LIMIT: '500',
        PUBLIC_BASE_URL: 'https://portal.example.test',
        NOTICE_911_FILE: noticeFile,
        TERMS_DRAFT_FILE: termsFile,
      },
    });
    BASE = proc.base;
    for (const [who, email] of [
      ['super', 'super@platform.demo.com'],
      ['reseller', 'admin@northwind.demo.com'],
      ['beacon', 'admin@beacon.demo.com'],
      ['tech', 'tech@northwind.demo.com'],
      ['admin', 'admin@acme.demo.com'],
      ['second', 'second@acme.demo.com'],
    ]) {
      tokens[who] = await login(email);
    }
    // A plain user is a phone account: it cannot sign in to the web portal at
    // all, only to the apps. The server answers it the same way, so an app
    // can show the notice when it is taught to.
    const app = await api('/auth/app/login', { method: 'POST', body: { email: 'user@acme.demo.com', password: 'demo1234' } });
    assert.equal(app.status, 200, app.text);
    tokens.plain = app.body.token;
  });

  after(() => {
    proc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // -------------------------------------------------------------- who is asked

  test('the people on a customer account are asked to read the 911 notice', async () => {
    // The plain user's token here is the desktop app's: the web portal never
    // lets a plain user in, and the step is the portal's.

    for (const who of ['admin', 'second', 'plain']) {
      const docs = await pending(who);
      assert.deepEqual(docs.map((d) => d.document), ['911-notice'], who);
      assert.equal(docs[0].version, '1');
      assert.match(docs[0].markdown, /933/);
      assert.match(docs[0].content_hash, /^[0-9a-f]{64}$/);
    }
  });

  test('platform staff and resellers are never asked, inside a customer or not', async () => {
    for (const who of ['super', 'reseller', 'tech']) {
      assert.deepEqual(await pending(who), [], who);
    }
    // The operator inside a reseller's book is still the operator.
    const viewing = await api('/legal/pending', { token: tokens.super, headers: { 'x-reseller': '1' } });
    assert.deepEqual(viewing.body.data.documents, []);
  });

  test('staff cannot accept for a customer', async () => {
    const [notice] = await pending('admin');
    for (const who of ['super', 'reseller', 'tech']) {
      const res = await api('/legal/accept', {
        token: tokens[who],
        method: 'POST',
        body: { name: 'Someone', acknowledged: [ack(notice)] },
      });
      assert.equal(res.status, 403, who);
      assert.match(res.body.error, /customer’s own people/);
    }
  });

  test('nothing on the server refuses a person who has not accepted', async () => {
    // The step is the web portal's. The portal's own API, and every door the
    // mobile app uses, answer as they always did.
    const tenantId = query(`return db.prepare("SELECT tenant_id FROM users WHERE email='admin@acme.demo.com'").get().tenant_id;`);
    assert.equal((await api(`/tenants/${tenantId}`, { token: tokens.admin })).status, 200);
    assert.equal((await api('/e911', { token: tokens.admin })).status, 200);
    const tz = await api('/auth/timezone', { token: tokens.admin, method: 'PUT', body: { timezone: '' } });
    assert.equal(tz.status, 200, tz.text);
    // Not refused for who is asking: this test switch has no registrar name,
    // which is its own answer and nothing to do with the notice.
    const line = await api('/app/sip-credentials', { token: tokens.plain });
    assert.ok(![401, 403].includes(line.status), line.text);

    // The demo's plain user is a phone account and has accepted nothing.
    const mobile = await api('/auth/mobile/login', {
      method: 'POST',
      body: { email: 'user@acme.demo.com', password: 'demo1234', install_id: 'legal-test-phone' },
    });
    assert.equal(mobile.status, 200, mobile.text);
    assert.ok(mobile.body.token);
    assert.equal((await api('/mobile/config', { token: mobile.body.token })).status, 200);
    const app = await api('/auth/app/login', { method: 'POST', body: { email: 'user@acme.demo.com', password: 'demo1234' } });
    assert.equal(app.status, 200, app.text);
  });

  test('accepting needs a typed name and the version that was on the screen', async () => {
    const [notice] = await pending('admin');
    const nameless = await api('/legal/accept', { token: tokens.admin, method: 'POST', body: { acknowledged: [ack(notice)] } });
    assert.equal(nameless.status, 422);

    const old = await api('/legal/accept', {
      token: tokens.admin,
      method: 'POST',
      body: { name: 'Talia Moreau', acknowledged: [{ ...ack(notice), content_hash: 'a'.repeat(64) }] },
    });
    assert.equal(old.status, 409, 'a text that is not the current one is not recorded as read');
    assert.match(old.body.error, /updated while you were reading/);

    // A plain user has no terms to accept, published or not.
    const terms = await api('/legal/accept', {
      token: tokens.plain,
      method: 'POST',
      body: { name: 'Pat', acknowledged: [{ document: 'terms', version: 'x', content_hash: 'b'.repeat(64) }] },
    });
    assert.equal(terms.status, 403);
    assert.equal(query('return db.prepare("SELECT count(*) AS n FROM legal_acceptances").get().n;'), 0);
  });

  let shapes;
  test('an administrator accepts for the account; the answers the apps read keep their shape', async () => {
    const keys = async () => ({
      me: Object.keys((await api('/auth/me', { token: tokens.admin })).body.user).sort(),
      login: Object.keys((await api('/auth/login', { method: 'POST', body: { email: 'admin@acme.demo.com', password: 'demo1234' } })).body).sort(),
    });
    const before = await keys();

    const [notice] = await pending('admin');
    const res = await api('/legal/accept', {
      token: tokens.admin,
      method: 'POST',
      headers: { 'user-agent': 'LegalTest/1.0' },
      body: { name: '  Talia Moreau  ', acknowledged: [ack(notice)] },
    });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body.data.pending, []);
    assert.deepEqual(await pending('admin'), []);

    const row = query(`return db.prepare("SELECT * FROM legal_acceptances").get();`);
    assert.equal(row.document, '911-notice');
    assert.equal(row.version, '1');
    assert.equal(row.content_hash, notice.content_hash);
    assert.equal(row.typed_name, 'Talia Moreau');
    assert.equal(row.user_email, 'admin@acme.demo.com');
    assert.equal(row.user_role, 'customer_admin');
    assert.equal(row.tenant_name, 'Acme Manufacturing');
    assert.equal(row.user_agent, 'LegalTest/1.0');
    assert.ok(row.ip);
    // And the exact text that was read, kept in the database.
    assert.equal(
      query(`return db.prepare("SELECT markdown FROM legal_documents WHERE document='911-notice'").get().markdown;`),
      notice.markdown,
    );

    const after = await keys();
    assert.deepEqual(after, before, 'accepting changes nothing about the sign-in answers');
    for (const k of [...after.me, ...after.login]) assert.doesNotMatch(k, /legal|acknowledg|notice/i);
    shapes = after;
  });

  test('everybody else on the account still reads it once, for themselves', async () => {
    // The account has its acknowledgement; each person who signs in is still
    // shown the notice once and recorded.
    assert.deepEqual((await pending('second')).map((d) => d.document), ['911-notice']);
    const [notice] = await pending('plain');
    const res = await api('/legal/accept', { token: tokens.plain, method: 'POST', body: { name: 'Pat Plain', acknowledged: [ack(notice)] } });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(await pending('plain'), []);
    // Twice is once.
    await api('/legal/accept', { token: tokens.plain, method: 'POST', body: { name: 'Pat Plain', acknowledged: [ack(notice)] } });
    assert.equal(query(`return db.prepare("SELECT count(*) AS n FROM legal_acceptances WHERE user_email='user@acme.demo.com'").get().n;`), 1);
  });

  test('staff see per account whether it was accepted, when and by whom; resellers only their own', async () => {
    const all = await api('/legal/accounts', { token: tokens.super });
    assert.equal(all.status, 200, all.text);
    assert.equal(all.body.data.notice.version, '1');
    assert.equal(all.body.data.terms, null);
    const acme = all.body.data.accounts.find((a) => a.tenant_name === 'Acme Manufacturing');
    assert.equal(acme.notice.typed_name, 'Talia Moreau');
    assert.equal(acme.notice.email, 'admin@acme.demo.com');
    assert.ok(acme.notice.accepted_at);
    // The account's portal logins: its two administrators. A plain user is a
    // phone account and never sees the portal, so is not counted.
    assert.deepEqual(acme.people, { total: 2, read: 1 });
    assert.ok(all.body.data.accounts.some((a) => a.notice === null), 'an account nobody has accepted for says so');

    const northwind = await api('/legal/accounts', { token: tokens.reseller });
    const beacon = await api('/legal/accounts', { token: tokens.beacon });
    assert.ok(northwind.body.data.accounts.some((a) => a.tenant_name === 'Acme Manufacturing'));
    assert.ok(!beacon.body.data.accounts.some((a) => a.tenant_name === 'Acme Manufacturing'));
    assert.ok(beacon.body.data.accounts.every((a) => a.reseller_name === 'Beacon Telecom Partners'));

    for (const who of ['admin', 'plain']) {
      assert.equal((await api('/legal/accounts', { token: tokens[who] })).status, 403, who);
      assert.equal((await api('/legal/accounts.csv', { token: tokens[who] })).status, 403, who);
      assert.equal((await api('/legal/acceptances.csv', { token: tokens[who] })).status, 403, who);
    }
  });

  test('the list downloads as CSV, and so does every acceptance', async () => {
    const csv = await api('/legal/accounts.csv', { token: tokens.reseller });
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type'), /text\/csv/);
    assert.match(csv.headers.get('content-disposition'), /attachment; filename="911-acknowledgements-\d{4}-\d{2}-\d{2}\.csv"/);
    const lines = csv.text.trim().split('\r\n');
    assert.match(lines[0], /^Account,Reseller,Account status,911 notice version,911 notice accepted,Accepted at \(UTC\),Accepted by/);
    const acme = lines.find((l) => l.startsWith('Acme Manufacturing,'));
    assert.match(acme, /,1,yes,\d{4}-\d{2}-\d{2} [\d:]+,Talia Moreau,admin@acme\.demo\.com,Talia Moreau,portal,1,2,not published,/);
    assert.ok(!lines.some((l) => /Bluebird|Copper Ridge/.test(l)), 'another reseller’s accounts are not in it');

    const rows = await api('/legal/acceptances.csv', { token: tokens.super });
    assert.equal(rows.status, 200);
    const evidence = rows.text.trim().split('\r\n');
    assert.match(evidence[0], /^Accepted at \(UTC\),Document,Version,Text sha256,Account/);
    assert.equal(evidence.length, 3, 'one line per acceptance');
    assert.ok(evidence.some((l) => l.includes('LegalTest/1.0')));
  });

  test('a new version of the notice asks again', async () => {
    const before = fs.readFileSync(noticeFile, 'utf8');
    fs.writeFileSync(
      noticeFile,
      before
        .replace('**Version 1, dated 11 December 2026**', '**Version 2, dated 12 December 2026**')
        .replace('Please read all of it.', 'Please read all of it, again.'),
    );
    const docs = await pending('admin');
    assert.deepEqual(docs.map((d) => [d.document, d.version]), [['911-notice', '2']]);
    assert.deepEqual((await pending('plain')).map((d) => d.version), ['2']);

    const report = (await api('/legal/accounts', { token: tokens.super })).body.data;
    const acme = report.accounts.find((a) => a.tenant_name === 'Acme Manufacturing');
    assert.equal(acme.notice, null, 'version 1 is not version 2');
    assert.equal(acme.notice_earlier.version, '1', 'and the list can say it was accepted before the change');

    // The old version, sent back, is not taken for the new one.
    const stale = await api('/legal/accept', {
      token: tokens.admin,
      method: 'POST',
      body: { name: 'Talia Moreau', acknowledged: [{ document: '911-notice', version: '1', content_hash: docs[0].content_hash }] },
    });
    assert.equal(stale.status, 409);
    const ok = await api('/legal/accept', { token: tokens.admin, method: 'POST', body: { name: 'Talia Moreau', acknowledged: [ack(docs[0])] } });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(await pending('admin'), []);
  });

  test('a notice with a placeholder in it, or no version, is shown to nobody', async () => {
    const good = fs.readFileSync(noticeFile, 'utf8');
    try {
      fs.writeFileSync(noticeFile, good.replace('Please read all of it, again.', 'Call [PROVIDER] for help.'));
      assert.deepEqual(await pending('second'), []);
      fs.writeFileSync(noticeFile, good.replace(/^\*\*Version.*$/m, ''));
      assert.deepEqual(await pending('second'), []);
      // A blank that runs over a line break is still a blank.
      fs.writeFileSync(noticeFile, good.replace('Please read all of it, again.', 'Call [PROVIDER SUPPORT\nNUMBER] for help.'));
      assert.deepEqual(await pending('second'), []);
    } finally {
      fs.writeFileSync(noticeFile, good);
    }
    assert.equal((await pending('second')).length, 1);
  });

  // ------------------------------------------------------------------ terms

  test('no terms are asked about before the operator publishes them', async () => {
    assert.ok(!(await pending('second')).some((d) => d.document === 'terms'));
    const terms = await api('/legal/terms', { token: tokens.super });
    assert.equal(terms.status, 200);
    assert.equal(terms.body.data.published, null);
    assert.ok(terms.body.data.draft.placeholders.includes('[PROVIDER LEGAL NAME]'));
  });

  test('publishing is refused while the text has a bracketed placeholder, and is the operator’s alone', async () => {
    const draft = (await api('/legal/terms', { token: tokens.super })).body.data.draft;
    const res = await api('/legal/terms/publish', { token: tokens.super, method: 'POST', body: { content_hash: draft.content_hash } });
    assert.equal(res.status, 422);
    assert.match(res.body.error, /bracketed placeholder/);
    assert.match(res.body.error, /\[PROVIDER LEGAL NAME\]/);
    for (const who of ['reseller', 'admin']) {
      assert.equal((await api('/legal/terms/publish', { token: tokens[who], method: 'POST', body: { content_hash: draft.content_hash } })).status, 403, who);
      assert.equal((await api('/legal/terms', { token: tokens[who] })).status, 403, who);
    }
    assert.equal(query(`return db.prepare("SELECT count(*) AS n FROM legal_documents WHERE document='terms'").get().n;`), 0);
  });

  test('publishing is refused while the text still carries its Draft note, blanks filled or not', async () => {
    // Every blank filled in, and the "not reviewed by a lawyer" note left at the top.
    const original = fs.readFileSync(termsFile, 'utf8');
    try {
      fs.writeFileSync(termsFile, original.replace(/\[[^\]]*\](?!\()/g, 'Example Co'));
      const draft = (await api('/legal/terms', { token: tokens.super })).body.data.draft;
      assert.deepEqual(draft.placeholders, []);
      assert.equal(draft.still_draft, true);
      const res = await api('/legal/terms/publish', { token: tokens.super, method: 'POST', body: { content_hash: draft.content_hash } });
      assert.equal(res.status, 422);
      assert.match(res.body.error, /not reviewed by a lawyer/);
      assert.equal(query(`return db.prepare("SELECT count(*) AS n FROM legal_documents WHERE document='terms'").get().n;`), 0);
    } finally {
      fs.writeFileSync(termsFile, original);
    }
  });

  test('a bracketed placeholder that runs over a line break still stops publishing', async () => {
    // The real draft wraps its longer choices over two lines. Fill in every
    // blank that sits on one line, take the Draft note out, and what is left
    // is exactly what a hurried edit would leave behind.
    const original = fs.readFileSync(termsFile, 'utf8');
    try {
      const almost = original.replace(/\[[^\]\n]*\](?!\()/g, 'Example Co').replace(/^>\s*\*\*Draft\b.*$/m, '');
      assert.match(almost, /\[in advance for Subscriptions and\nNumbers, and in arrears for usage\]/);
      fs.writeFileSync(termsFile, almost);

      const draft = (await api('/legal/terms', { token: tokens.super })).body.data.draft;
      assert.equal(draft.still_draft, false);
      assert.ok(
        draft.placeholders.includes('[in advance for Subscriptions and Numbers, and in arrears for usage]'),
        JSON.stringify(draft.placeholders),
      );
      const res = await api('/legal/terms/publish', { token: tokens.super, method: 'POST', body: { content_hash: draft.content_hash } });
      assert.equal(res.status, 422, res.text);
      assert.match(res.body.error, /bracketed placeholder/);
      assert.match(res.body.error, /\[in advance for Subscriptions and Numbers/);
      assert.match(res.body.error, /not on this server/);
      assert.equal(query(`return db.prepare("SELECT count(*) AS n FROM legal_documents WHERE document='terms'").get().n;`), 0);
      assert.ok(!(await pending('second')).some((d) => d.document === 'terms'));
    } finally {
      fs.writeFileSync(termsFile, original);
    }
  });

  test('a finished text is published as read, with who and when, and administrators are asked', async () => {
    // What a lawyer's finished version looks like to the server: no blanks.
    fs.writeFileSync(
      termsFile,
      '# Customer Service Agreement\n\nThese are the finished terms. See [the notice](https://example.test/911).\n',
    );
    const stale = await api('/legal/terms/publish', { token: tokens.super, method: 'POST', body: { content_hash: 'c'.repeat(64) } });
    assert.equal(stale.status, 409, 'the text the operator read is the text that is published');

    const draft = (await api('/legal/terms', { token: tokens.super })).body.data.draft;
    assert.deepEqual(draft.placeholders, [], 'a link is not a placeholder');
    assert.equal(draft.still_draft, false);
    const res = await api('/legal/terms/publish', { token: tokens.super, method: 'POST', body: { content_hash: draft.content_hash } });
    assert.equal(res.status, 201, res.text);
    assert.match(res.body.data.version, /^\d{4}-\d{2}-\d{2}\.[0-9a-f]{8}$/);
    assert.equal(res.body.data.content_hash, draft.content_hash);

    const again = await api('/legal/terms/publish', { token: tokens.super, method: 'POST', body: { content_hash: draft.content_hash } });
    assert.equal(again.status, 409);

    const audit = query(`return db.prepare("SELECT actor_email, detail FROM audit_log WHERE action='legal.terms_published'").get();`);
    assert.equal(audit.actor_email, 'super@platform.demo.com');
    assert.match(audit.detail, new RegExp(draft.content_hash));

    // The draft changing afterwards does not change what was published.
    fs.writeFileSync(termsFile, '# Customer Service Agreement\n\nA later draft [TBD].\n');
    const docs = await pending('second');
    const terms = docs.find((d) => d.document === 'terms');
    assert.ok(terms, 'an administrator of an account that has not accepted is asked');
    assert.match(terms.markdown, /These are the finished terms/);
    assert.ok(!(await pending('plain')).some((d) => d.document === 'terms'), 'a plain user is not');
    assert.deepEqual(await pending('reseller'), []);
  });

  test('one administrator accepts the terms for the account', async () => {
    const docs = await pending('second');
    const res = await api('/legal/accept', { token: tokens.second, method: 'POST', body: { name: 'Sam Second', acknowledged: docs.map(ack) } });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(await pending('second'), []);
    assert.deepEqual(await pending('admin'), [], 'the other administrator is not asked the terms again');
    const acme = (await api('/legal/accounts', { token: tokens.super })).body.data.accounts.find((a) => a.tenant_name === 'Acme Manufacturing');
    assert.equal(acme.terms.typed_name, 'Sam Second');
  });

  // ----------------------------------------------------------------- quotes

  let quoteId;
  let linkToken;
  const publicGet = (token) => api(`/quotes/public/${encodeURIComponent(token)}`);
  const publicAnswer = (token, body) => api(`/quotes/public/${encodeURIComponent(token)}/answer`, { method: 'POST', body });

  async function sentQuote(name) {
    const options = (await api('/quotes/options', { token: tokens.reseller })).body.data;
    const made = await api('/quotes', {
      token: tokens.reseller,
      method: 'POST',
      body: {
        prospect_name: name,
        prospect_contact: 'Robin Vale',
        prospect_email: 'robin@prospect.example',
        valid_until: new Date(Date.now() + 20 * 864e5).toISOString().slice(0, 10),
        items: [{ kind: 'seat', plan_id: options.plans[0].id, quantity: 3 }],
      },
    });
    assert.equal(made.status, 201, made.text);
    await api(`/quotes/${made.body.data.id}/status`, { token: tokens.reseller, method: 'POST', body: { status: 'sent' } });
    const link = await api(`/quotes/${made.body.data.id}/link`, { token: tokens.reseller, method: 'POST', body: {} });
    return { id: made.body.data.id, token: link.body.data.accept_url.split('/q/')[1] };
  }

  test('the quote page shows the notice and the published terms', async () => {
    ({ id: quoteId, token: linkToken } = await sentQuote('Acknowledging Prospect Ltd'));
    const view = await publicGet(linkToken);
    assert.equal(view.status, 200);
    assert.deepEqual(view.body.data.documents.map((d) => d.document), ['911-notice', 'terms']);
    assert.match(view.body.data.documents[1].markdown, /These are the finished terms/);
  });

  test('a quote acceptance with an out-of-date acknowledgement is refused, and nothing is accepted', async () => {
    const docs = (await publicGet(linkToken)).body.data.documents;
    const res = await publicAnswer(linkToken, {
      decision: 'accepted',
      name: 'Robin Vale',
      acknowledged: [ack(docs[0])], // the terms are missing: a page from before they were published
    });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /Reload the page/);
    assert.equal((await api(`/quotes/${quoteId}`, { token: tokens.reseller })).body.data.status, 'sent');
  });

  test('accepting a quote records the acknowledgement with it', async () => {
    const docs = (await publicGet(linkToken)).body.data.documents;
    const res = await api(`/quotes/public/${encodeURIComponent(linkToken)}/answer`, {
      method: 'POST',
      headers: { 'user-agent': 'ProspectBrowser/2.0' },
      body: { decision: 'accepted', name: 'Robin Vale', acknowledged: docs.map(ack) },
    });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body.data.documents, [], 'nothing left to read once it is answered');

    const seller = (await api(`/quotes/${quoteId}`, { token: tokens.reseller })).body.data;
    assert.deepEqual(seller.acknowledgements.map((a) => a.document), ['911-notice', 'terms']);
    assert.ok(seller.acknowledgements.every((a) => a.typed_name === 'Robin Vale'));
    const rows = query(`return db.prepare("SELECT * FROM legal_acceptances WHERE quote_id = ${quoteId}").all();`);
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.source === 'quote' && r.tenant_id === null && r.user_agent === 'ProspectBrowser/2.0'));
  });

  let convertedId;
  test('the account the quote opens carries the acknowledgement', async () => {
    const res = await api(`/quotes/${quoteId}/convert`, { token: tokens.reseller, method: 'POST', body: {} });
    assert.equal(res.status, 201, res.text);
    convertedId = res.body.data.converted_tenant_id;
    const report = (await api('/legal/accounts', { token: tokens.reseller })).body.data;
    const opened = report.accounts.find((a) => a.tenant_id === convertedId);
    assert.equal(opened.notice.typed_name, 'Robin Vale');
    assert.equal(opened.notice.source, 'quote-carried');
    assert.equal(opened.terms.source, 'quote-carried');
    // The originals are untouched: a copy names where it came from.
    const rows = query(`return db.prepare("SELECT * FROM legal_acceptances WHERE quote_id = ${quoteId} ORDER BY id").all();`);
    assert.deepEqual(rows.map((r) => r.source), ['quote', 'quote', 'quote-carried', 'quote-carried']);
    assert.equal(rows[2].carried_from, rows[0].id);
    assert.equal(rows[2].accepted_at, rows[0].accepted_at);
  });

  test('a quote answered by a page from before the notice is accepted as it always was', async () => {
    const { id, token } = await sentQuote('Old Tab Co');
    const res = await publicAnswer(token, { decision: 'accepted', name: 'Old Tab' });
    assert.equal(res.status, 200, res.text);
    assert.equal((await api(`/quotes/${id}`, { token: tokens.reseller })).body.data.acknowledgements.length, 0);
  });

  // ---------------------------------------------------------- the record

  test('acceptances cannot be changed or deleted, even from inside the database', () => {
    const out = query(`
      const tried = [];
      for (const sql of ["UPDATE legal_acceptances SET typed_name = 'x'", 'DELETE FROM legal_acceptances',
                         "UPDATE legal_documents SET markdown = 'x'", 'DELETE FROM legal_documents']) {
        try { db.exec(sql); tried.push('allowed'); } catch (err) { tried.push(err.message); }
      }
      return tried;`);
    assert.ok(out.every((m) => /cannot be (changed|deleted)/.test(m)), JSON.stringify(out));
  });

  test('closing an account leaves its acceptances in the record', async () => {
    const before = query(`return db.prepare("SELECT count(*) AS n FROM legal_acceptances WHERE tenant_id = ${convertedId}").get().n;`);
    assert.equal(before, 2);
    // Acceptances are records that have to be kept, so an account holding
    // them is cancelled rather than deleted, and only the platform purges it
    // once the retention period is over. Wind the clock back on the cancel
    // so the purge is allowed, and check the acceptances outlive it.
    const cancelled = await api(`/tenants/${convertedId}/cancel`, {
      token: tokens.super,
      method: 'POST',
      body: { reason: 'Closing the test account' },
    });
    assert.equal(cancelled.status, 200, cancelled.text);
    // Both dates: the retention clock counts from the later of the effective
    // date and the day the cancel was recorded.
    query(
      `db.prepare("UPDATE tenants SET cancelled_on = '2001-01-01', cancelled_at = '2001-01-01 09:00:00' WHERE id = ${convertedId}").run();`,
    );
    const res = await api(`/tenants/${convertedId}`, {
      token: tokens.super,
      method: 'DELETE',
      body: { confirm: 'Acknowledging Prospect Ltd' },
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(query(`return db.prepare("SELECT count(*) AS n FROM tenants WHERE id = ${convertedId}").get().n;`), 0);
    const rows = query(`return db.prepare("SELECT * FROM legal_acceptances WHERE tenant_id = ${convertedId}").all();`);
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.tenant_name === 'Acknowledging Prospect Ltd' && r.typed_name === 'Robin Vale'));

    // The operator's evidence still has them; the account list does not.
    const evidence = (await api('/legal/acceptances.csv', { token: tokens.super })).text;
    assert.match(evidence, /Acknowledging Prospect Ltd/);
    const list = (await api('/legal/accounts', { token: tokens.super })).body.data.accounts;
    assert.ok(!list.some((a) => a.tenant_id === convertedId));
  });

  test('deleting a person leaves their acceptance in the record', async () => {
    const plainId = query(`return db.prepare("SELECT id FROM users WHERE email='user@acme.demo.com'").get().id;`);
    const res = await api(`/users/${plainId}`, { token: tokens.admin, method: 'DELETE' });
    assert.equal(res.status, 200, res.text);
    const rows = query(`return db.prepare("SELECT user_name, user_email FROM legal_acceptances WHERE user_id = ${plainId}").all();`);
    assert.ok(rows.length >= 1);
    assert.equal(rows[0].user_email, 'user@acme.demo.com');
  });

  test('the sign-in answers still have the shape they had', async () => {
    assert.ok(shapes);
    const me = Object.keys((await api('/auth/me', { token: tokens.second })).body.user).sort();
    assert.deepEqual(me, shapes.me);
  });
});
