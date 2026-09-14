import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Sending through SES's API rather than its SMTP port.
 *
 * Worth its own suite because the failure it replaces is silent. An SMTP
 * password travels on every connection; a signed request carries only a hash
 * of the secret, the bytes being sent and the minute they were sent -- so
 * getting the signing wrong does not leak anything, it just produces a
 * request AWS refuses with a message about the signature, and no amount of
 * checking the credentials in the file explains it.
 *
 * fetch is replaced rather than a server started: what these check is the
 * shape of the request and how each kind of refusal is classified, and both
 * are decided before anything leaves the process.
 */

const ENV_KEYS = [
  'MAIL_DRIVER', 'SES_REGION', 'AWS_REGION', 'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'MAIL_FROM', 'SMTP_HOST',
];
const saved = {};
let realFetch;
let calls;

const reply = (status, body) => {
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
};

describe('sending through the SES API', () => {
  let mailer;

  before(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    realFetch = globalThis.fetch;

    process.env.MAIL_DRIVER = 'ses';
    process.env.SES_REGION = 'us-east-2';
    process.env.AWS_ACCESS_KEY_ID = 'AKIAIOSFODNN7EXAMPLE';
    process.env.AWS_SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
    delete process.env.AWS_SESSION_TOKEN;
    process.env.MAIL_FROM = 'Skyway <noreply@example.com>';

    ({ mailer } = await import('../src/services/mailer.js'));
  });

  after(() => {
    globalThis.fetch = realFetch;
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  beforeEach(() => {
    calls = [];
  });

  test('the signing key matches the algorithm AWS publishes', async () => {
    // The one part of this that cannot be checked by reading it. A signer
    // that is subtly wrong does not leak anything -- it produces a request
    // AWS refuses with a message about the signature, and no amount of
    // re-checking the credentials in the file explains why.
    //
    // AWS's own worked example: secret above, 20150830, us-east-1, iam.
    const { signingKey } = await import('../src/lib/aws-sig.js');
    const key = signingKey('wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', '20150830', 'us-east-1', 'iam');
    assert.equal(
      key.toString('hex'),
      'c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9',
    );
  });

  test('it is the driver in use, and says which region', () => {
    const driver = mailer();
    assert.equal(driver.name, 'ses');
    assert.equal(driver.configured, true);
    assert.match(driver.describe, /us-east-2/);
  });

  test('the request is signed, and the secret is not in it', async () => {
    reply(200, { MessageId: '0100018f-abc' });
    const result = await mailer().send({ to: 'someone@example.com', subject: 'Hi', text: 'Body' });
    assert.match(result.detail, /accepted as 0100018f-abc/);

    const [{ url, init }] = calls;
    assert.equal(url, 'https://email.us-east-2.amazonaws.com/v2/email/outbound-emails');
    assert.match(init.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/us-east-2\/ses\/aws4_request/);
    assert.match(init.headers.authorization, /SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date/);
    assert.match(init.headers.authorization, /Signature=[0-9a-f]{64}$/);

    // The whole point of the exercise: nothing on the wire can be replayed as
    // a credential.
    const whole = JSON.stringify({ headers: init.headers, body: init.body });
    assert.ok(
      !whole.includes(process.env.AWS_SECRET_ACCESS_KEY),
      'the secret access key was transmitted',
    );
  });

  test('it sends the same MIME the other drivers compose', async () => {
    reply(200, { MessageId: 'x' });
    await mailer().send({ to: 'someone@example.com', subject: 'A subject line', text: 'Hello there' });

    const body = JSON.parse(calls[0].init.body);
    const mime = Buffer.from(body.Content.Raw.Data, 'base64').toString('utf8');
    assert.match(mime, /^From: Skyway <noreply@example\.com>$/m);
    assert.match(mime, /^To: someone@example\.com$/m);
    assert.match(mime, /A subject line/);
    assert.match(mime, /Hello there/);

    // The envelope is stated rather than parsed back out of the headers: it
    // decides where the message is actually delivered.
    assert.deepEqual(body.Destination.ToAddresses, ['someone@example.com']);
  });

  test('temporary credentials are signed, not merely attached', async () => {
    // A session token sent but left out of the signature makes the request
    // contradict itself, and it fails as though the secret were wrong.
    process.env.AWS_SESSION_TOKEN = 'FwoGZXIvYXdzEXAMPLETOKEN';
    reply(200, { MessageId: 'x' });
    await mailer().send({ to: 'someone@example.com', subject: 'S', text: 'B' });
    delete process.env.AWS_SESSION_TOKEN;

    const { headers } = calls[0].init;
    assert.equal(headers['x-amz-security-token'], 'FwoGZXIvYXdzEXAMPLETOKEN');
    assert.match(headers.authorization, /SignedHeaders=[^,]*x-amz-security-token/);
  });

  test('a refusal about this message is permanent', async () => {
    // The sandbox rejection, which is what a new account gets for every real
    // customer. Retrying it four more times changes nothing.
    reply(400, { message: 'Email address is not verified. The following identities failed the check in region US-EAST-2: a@b.com' });
    await assert.rejects(
      () => mailer().send({ to: 'a@b.com', subject: 'S', text: 'B' }),
      (err) => {
        assert.equal(err.permanent, true);
        assert.match(err.message, /not verified/);
        return true;
      },
    );
  });

  test('a rate limit and a server error are worth trying again', async () => {
    for (const status of [429, 500, 503]) {
      reply(status, { message: 'Maximum sending rate exceeded' });
      await assert.rejects(
        () => mailer().send({ to: 'a@b.com', subject: 'S', text: 'B' }),
        (err) => {
          assert.equal(err.permanent, false, `${status} should retry`);
          return true;
        },
      );
    }
  });

  test('never reaching SES is always worth trying again', async () => {
    globalThis.fetch = async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    };
    await assert.rejects(
      () => mailer().send({ to: 'a@b.com', subject: 'S', text: 'B' }),
      (err) => {
        // Says nothing about the message, so it cannot be a permanent
        // verdict on one.
        assert.equal(err.permanent, false);
        assert.match(err.message, /Could not reach email\.us-east-2\.amazonaws\.com/);
        return true;
      },
    );
  });
});

describe('choosing between SES and SMTP', () => {
  const keys = ['MAIL_DRIVER', 'SES_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'SMTP_HOST'];
  const stash = {};
  before(() => keys.forEach((k) => (stash[k] = process.env[k])));
  after(() => keys.forEach((k) => (stash[k] === undefined ? delete process.env[k] : (process.env[k] = stash[k]))));

  const chosen = async (env) => {
    keys.forEach((k) => delete process.env[k]);
    Object.assign(process.env, env);
    const { mailer } = await import('../src/services/mailer.js');
    return mailer();
  };
  const pick = async (env) => (await chosen(env)).name;

  test('every choice says why it was made', async () => {
    // The question this answers in practice is "why is it still SES when the
    // file says Telnyx", and the answer is in the wording: unset, ignored, or
    // exactly what was asked for.
    const ses = { SES_REGION: 'us-east-2', AWS_ACCESS_KEY_ID: 'AKIA', AWS_SECRET_ACCESS_KEY: 'secret' };
    assert.equal((await chosen(ses)).why, 'MAIL_DRIVER is unset and SES_REGION is set');
    assert.equal((await chosen({ ...ses, MAIL_DRIVER: 'ses' })).why, 'MAIL_DRIVER=ses');
    assert.equal((await chosen({ SMTP_HOST: 'smtp.example.com' })).why, 'MAIL_DRIVER is unset and SMTP_HOST is set');
    assert.equal((await chosen({})).why, 'MAIL_DRIVER is unset and no transport is configured');
  });

  test('a value that is not a transport is ignored, and said to be', async () => {
    // "telynx" used to fall through to SES in silence and look, from the
    // outside, like Telnyx not working.
    const ses = { SES_REGION: 'us-east-2', AWS_ACCESS_KEY_ID: 'AKIA', AWS_SECRET_ACCESS_KEY: 'secret' };
    const d = await chosen({ ...ses, MAIL_DRIVER: 'telynx' });
    assert.equal(d.name, 'ses');
    assert.match(d.why, /^MAIL_DRIVER is "telynx", which is not one of ses, telnyx, smtp, file, none, so it was ignored and SES_REGION is set$/);
    const { mailDriverRecognised } = await import('../src/services/mailer.js');
    assert.equal(mailDriverRecognised({ MAIL_DRIVER: 'telynx' }), false);
    assert.equal(mailDriverRecognised({ MAIL_DRIVER: ' Telnyx ' }), true, 'case and padding are forgiven');
    assert.equal(mailDriverRecognised({}), true);
  });

  test('preflight names a MAIL_DRIVER that is not a transport, and which one it fell back to', async () => {
    const ses = { SES_REGION: 'us-east-2', AWS_ACCESS_KEY_ID: 'AKIA', AWS_SECRET_ACCESS_KEY: 'secret' };
    await chosen({ ...ses, MAIL_DRIVER: 'telynx' });
    const { preflight } = await import('../src/lib/preflight.js');
    const { incomplete } = preflight({ ...process.env });
    const line = incomplete.find((l) => /MAIL_DRIVER is "telynx"/.test(l));
    assert.ok(line, 'the misspelling is reported');
    assert.match(line, /ignored, and mail goes through SES us-east-2 instead/);
    // And a real value is not complained about.
    await chosen({ ...ses, MAIL_DRIVER: 'ses' });
    assert.equal(preflight({ ...process.env }).incomplete.some((l) => /MAIL_DRIVER is "/.test(l)), false);
  });

  test('SES wins when both are configured', async () => {
    // Leaving SMTP credentials behind is the ordinary state of a deployment
    // that has just moved to the API. Preferring the older one there would
    // ignore the change without saying so.
    assert.equal(
      await pick({
        SES_REGION: 'us-east-2',
        AWS_ACCESS_KEY_ID: 'AKIA',
        AWS_SECRET_ACCESS_KEY: 'secret',
        SMTP_HOST: 'smtp.example.com',
      }),
      'ses',
    );
  });

  test('SMTP still works on its own', async () => {
    assert.equal(await pick({ SMTP_HOST: 'smtp.example.com' }), 'smtp');
  });

  test('half-configured SES does not silently become the driver', async () => {
    // A region and no keys is somebody part-way through. Falling through to
    // SMTP is right; claiming to be configured and failing every send is not.
    assert.equal(await pick({ SES_REGION: 'us-east-2', SMTP_HOST: 'smtp.example.com' }), 'smtp');
    assert.equal(await pick({ SES_REGION: 'us-east-2' }), 'none');
  });
});
