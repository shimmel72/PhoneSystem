import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * The link in a welcome email that lets somebody set their own password.
 *
 * There is no table behind it: the token is an HMAC over the account and a
 * fingerprint of its current password state, so using it invalidates it. That
 * is the whole design, and it is the part worth pinning hard -- every property
 * below is one that a table-backed implementation would get by deleting a row,
 * and that this gets by arithmetic instead. If any of them stops holding, the
 * link stops being single-use and nothing else in the system would notice.
 */
describe('the password setup token', () => {
  let db;
  let setupToken;
  let verifySetupToken;
  let setupLink;
  let userId;
  let staffId;

  before(async () => {
    process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-')), 'setup.db');
    process.env.JWT_SECRET = 'test-secret-for-setup-tokens';
    const mod = await import('../src/db/index.js');
    mod.migrate();
    db = mod.db;
    ({ setupToken, verifySetupToken, setupLink } = await import('../src/lib/setup-token.js'));

    db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
    db.prepare(
      "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')",
    ).run();
  });

  let n = 0;
  beforeEach(() => {
    n += 1;
    userId = Number(
      db
        .prepare(`INSERT INTO users (email,name,password_hash,role,tenant_id) VALUES (?,?,?,?,1)`)
        .run(`dana${n}@acme.example`, 'Dana', 'hash-one', 'customer_admin').lastInsertRowid,
    );
    staffId = Number(
      db
        .prepare(`INSERT INTO staff (email,name,password_hash,role,reseller_id) VALUES (?,?,?,?,1)`)
        .run(`sam${n}@beacon.example`, 'Sam', 'hash-one', 'reseller_admin').lastInsertRowid,
    );
  });

  /** What setting a password does: the hash moves and the stamp is written. */
  const setPassword = (table, id, hash) =>
    db
      .prepare(`UPDATE ${table} SET password_hash = ?, password_changed_at = datetime('now') WHERE id = ?`)
      .run(hash, id);

  test('a fresh token names the account it was minted for', () => {
    const check = verifySetupToken(setupToken('user', userId));
    assert.equal(check.ok, true);
    assert.equal(check.kind, 'user');
    assert.equal(check.id, userId);
    assert.equal(check.account.name, 'Dana');
  });

  test('setting the password invalidates the link', () => {
    // Single-use, and this is the mechanism: no row was deleted, the
    // fingerprint simply moved out from under the signature.
    const token = setupToken('user', userId);
    assert.equal(verifySetupToken(token).ok, true);

    setPassword('users', userId, 'hash-two');

    const after = verifySetupToken(token);
    assert.equal(after.ok, false);
    assert.equal(after.used, true);
    assert.match(after.reason, /already been used/);
  });

  test('setting it back to the same hash still invalidates the link', () => {
    // The reason the timestamp is in the fingerprint as well as the hash. On
    // the hash alone, somebody choosing the password they already had would
    // leave the emailed link live.
    const token = setupToken('user', userId);
    setPassword('users', userId, 'hash-one');
    assert.equal(verifySetupToken(token).ok, false);
  });

  test('an administrator resetting the password invalidates a link already sent', () => {
    // Correct rather than unfortunate: the link in somebody's inbox is stale,
    // and letting it through would quietly overwrite a password an
    // administrator has since chosen deliberately.
    const token = setupToken('user', userId);
    setPassword('users', userId, 'reset-by-admin');
    assert.equal(verifySetupToken(token).ok, false);
  });

  test('a staff token cannot open a customer with the same id', () => {
    // Ids repeat across the two tables, so this is a real collision rather
    // than a hypothetical one. The kind is baked into the signing key, so the
    // wrong table fails the signature outright.
    const forStaff = setupToken('staff', staffId);
    const check = verifySetupToken(forStaff);
    assert.equal(check.kind, 'staff');
    assert.equal(check.id, staffId);

    // Same payload, relabelled as the other kind.
    const [, body, sig] = forStaff.split('.');
    const swapped = verifySetupToken(`user.${body}.${sig}`);
    assert.equal(swapped.ok, false);
    assert.match(swapped.reason, /not one of ours/);
  });

  test('an expired token says so, and says what to do', () => {
    const token = setupToken('user', userId, { ttlSeconds: -1 });
    const check = verifySetupToken(token);
    assert.equal(check.ok, false);
    assert.equal(check.expired, true);
    assert.match(check.reason, /expired/);
    // Three different situations -- expired, used, forged -- with three
    // different things to do about them. Collapsing them into "invalid" sends
    // people to support to find out which.
    assert.notEqual(check.used, true);
  });

  test('a tampered signature is refused', () => {
    const token = setupToken('user', userId);
    const [kind, body] = token.split('.');
    assert.equal(verifySetupToken(`${kind}.${body}.AAAA`).ok, false);
  });

  test('a tampered payload is refused', () => {
    // The obvious attack: keep a valid signature, point the id at somebody
    // more interesting.
    const token = setupToken('user', userId);
    const [kind, , sig] = token.split('.');
    const forged = Buffer.from(`${userId + 1}.xxxxxxxxxxxxxxxxxxxxxx.${Math.floor(Date.now() / 1000) + 999}`)
      .toString('base64url');
    assert.equal(verifySetupToken(`${kind}.${forged}.${sig}`).ok, false);
  });

  test('a token signed with a different secret is refused', () => {
    // A check that the secret is actually load-bearing. Minted here by hand
    // under the wrong key rather than by moving the environment variable --
    // the module derives its key from the secret at import, so changing the
    // variable afterwards proves nothing, and a test written that way passes
    // whether or not the signature is ever checked.
    const payload = `${userId}.xxxxxxxxxxxxxxxxxxxxxx.${Math.floor(Date.now() / 1000) + 999}`;
    const wrongKey = crypto
      .createHash('sha256')
      .update('a-different-secret/password-setup/v1/user')
      .digest();
    const sig = crypto.createHmac('sha256', wrongKey).update(payload).digest();
    const forged = `user.${Buffer.from(payload).toString('base64url')}.${sig.toString('base64url')}`;

    const check = verifySetupToken(forged);
    assert.equal(check.ok, false);
    assert.match(check.reason, /not one of ours/);
  });

  test('rubbish never throws, whatever shape it is', () => {
    // Reached by anybody with a URL, so every branch has to survive junk.
    for (const junk of [undefined, null, '', '.', 'user', 'user.', 'user..', 'a.b.c.d', 'user.!!!.???', 12345, {}]) {
      const check = verifySetupToken(junk);
      assert.equal(check.ok, false, `${JSON.stringify(junk)} should be refused`);
      assert.ok(check.reason, 'and should say something');
    }
  });

  test('a token for an account that has since been deleted is refused', () => {
    const token = setupToken('user', userId);
    db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    const check = verifySetupToken(token);
    assert.equal(check.ok, false);
    assert.match(check.reason, /no longer exists/);
  });

  test('a disabled account cannot be opened with a valid link', () => {
    const token = setupToken('user', userId);
    db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(userId);
    const check = verifySetupToken(token);
    assert.equal(check.ok, false);
    assert.match(check.reason, /disabled/);
  });

  test('minting for an account that does not exist gives nothing', () => {
    // Null rather than a throw: the caller is composing an email during
    // account creation, and a missing row is a reason to send a plainer
    // message, not to fail the creation.
    assert.equal(setupToken('user', 999_999), null);
    assert.equal(setupToken('nonsense', userId), null);
  });

  // ---------------------------------------------------------------- link ---

  test('the link is absolute and carries the token', () => {
    const before = process.env.PUBLIC_BASE_URL;
    process.env.PUBLIC_BASE_URL = 'https://portal.example.com/';
    try {
      const url = setupLink('user', userId);
      assert.match(url, /^https:\/\/portal\.example\.com\/set-password\?token=/);
      const token = decodeURIComponent(new URL(url).searchParams.get('token'));
      assert.equal(verifySetupToken(token).id, userId);
    } finally {
      if (before === undefined) delete process.env.PUBLIC_BASE_URL;
      else process.env.PUBLIC_BASE_URL = before;
    }
  });

  test('with no address configured there is no link, rather than a broken one', () => {
    // A link that goes nowhere is worse than none: the person clicks it, gets
    // nothing, and has no idea whether the problem is them.
    const before = process.env.PUBLIC_BASE_URL;
    delete process.env.PUBLIC_BASE_URL;
    try {
      assert.equal(setupLink('user', userId), null);
    } finally {
      if (before !== undefined) process.env.PUBLIC_BASE_URL = before;
    }
  });
});
