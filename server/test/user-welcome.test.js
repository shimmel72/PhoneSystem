import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Telling somebody an account has been made for them.
 *
 * Nothing did. Creating a login wrote a row and returned it, so whoever it was
 * for found out because the person who created it happened to mention it -- and
 * from the portal, somebody who was never told looked identical to somebody who
 * had been told and had not bothered signing in.
 *
 * Most of what is worth pinning here is about what the message must *not*
 * contain, because those are the parts that would be quietly convenient to add
 * later and are wrong for reasons no test failure would ever surface.
 */
describe('the welcome email', () => {
  let composeWelcomeEmail;

  before(async () => {
    // Not ':memory:' -- db/index.js resolves DB_PATH against the server
    // directory, so that becomes a literal file called ":memory:" sitting in
    // the checkout and surviving between runs. A real temporary file is both
    // honest about what it is and actually fresh each time.
    process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-')), 'test.db');
    const { migrate } = await import('../src/db/index.js');
    migrate();
    ({ composeWelcomeEmail } = await import('../src/services/user-welcome.js'));
  });

  const user = { id: 1, name: 'Dana Reeves', email: 'dana@acme.example' };
  const tenant = { id: 1, name: 'Acme Manufacturing' };

  test('it says who it is for, where, and what to sign in with', () => {
    const mail = composeWelcomeEmail(user, { tenant, invitedBy: 'Sam Vance' });
    assert.equal(mail.to, 'dana@acme.example');
    assert.match(mail.subject, /Acme Manufacturing/);
    assert.match(mail.text, /Dana Reeves/);
    assert.match(mail.text, /Sam Vance/);
    assert.match(mail.text, /dana@acme\.example/);
  });

  test('the temporary password goes with it at creation, said to be temporary', () => {
    // The operator's decision: a login nobody can use is no login. The
    // password is the one the administrator typed and is passed in for the
    // message -- never read off the account, which holds only a hash.
    const mail = composeWelcomeEmail(user, {
      tenant,
      invitedBy: 'Sam Vance',
      password: 'hunter2-correct-horse',
      link: 'https://portal.example.com/setup/abc',
    });
    assert.match(mail.text, /Password: +hunter2-correct-horse/);
    assert.match(mail.text, /temporary/i);
    assert.match(mail.html, /hunter2-correct-horse/);
    // The link to choose their own is still there, beside it.
    assert.match(mail.text, /Or set a password of your own/);
    assert.match(mail.text, /setup\/abc/);
  });

  test('a welcome sent again carries no password, and says where it comes from', () => {
    // Only the hash is kept, so a resend has nothing to carry. With no link
    // either, the message explains rather than reading as an omission.
    const mail = composeWelcomeEmail({ ...user, password: 'hunter2-correct-horse' }, { tenant, invitedBy: 'Sam Vance' });
    assert.doesNotMatch(mail.text, /hunter2/, 'a password on the row is a hash and must never be read into mail');
    assert.match(mail.text, /not in this email/i);
    assert.match(mail.text, /Ask Sam Vance/);
  });

  test('it carries no voicemail PIN', () => {
    // A mailbox is reachable from any phone on earth and app_voicemail has no
    // lockout, so its PIN is the entire control on it -- and an inbox is the
    // one place it should never sit for years.
    const mail = composeWelcomeEmail(user, { tenant, invitedBy: 'Sam Vance' });
    assert.doesNotMatch(mail.text, /\bPIN\b/i);
    assert.doesNotMatch(mail.text, /voicemail/i);
  });

  test('it links to the portal when the platform knows its own address', () => {
    const before = process.env.PUBLIC_BASE_URL;
    process.env.PUBLIC_BASE_URL = 'https://portal.example.com/';
    try {
      const mail = composeWelcomeEmail(user, { tenant });
      // Trailing slash trimmed, or the address reads as a typo.
      assert.match(mail.text, /https:\/\/portal\.example\.com$/m);
    } finally {
      if (before === undefined) delete process.env.PUBLIC_BASE_URL;
      else process.env.PUBLIC_BASE_URL = before;
    }
  });

  test('with no address configured it says so rather than inventing one', () => {
    const before = process.env.PUBLIC_BASE_URL;
    delete process.env.PUBLIC_BASE_URL;
    try {
      const mail = composeWelcomeEmail(user, { tenant });
      assert.doesNotMatch(mail.text, /Portal: /);
      assert.match(mail.text, /address to sign in at/i);
    } finally {
      if (before !== undefined) process.env.PUBLIC_BASE_URL = before;
    }
  });

  test('a platform login with no company still gets a sensible message', () => {
    // Staff and resellers have no tenant, and "your account on null's phone
    // system" is the sort of thing that ships.
    const mail = composeWelcomeEmail(user, { tenant: null });
    assert.doesNotMatch(mail.text, /null|undefined/);
    assert.doesNotMatch(mail.subject, /null|undefined/);
    assert.match(mail.subject, /Cloud Pathway portal/i);
  });

  test('with nobody named as the inviter it still reads as a sentence', () => {
    const mail = composeWelcomeEmail(user, { tenant });
    assert.doesNotMatch(mail.text, /^\s*has created/m);
    assert.match(mail.text, /An account has been created for you/);
    assert.match(mail.text, /whoever set up your account/);
  });
});
