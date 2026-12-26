import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Sending mail through Telnyx rather than Amazon.
 *
 * Worth having because the platform already talks to Telnyx for numbers, SMS
 * and the trunk -- one key, one bill, one place to look when something is
 * refused -- and because SES is a great deal of apparatus for the handful of
 * messages a phone system sends.
 *
 * Two things make it different from the other drivers and both are pinned
 * here.
 *
 * It does not compose with nodemailer. The others hand a mail server a raw
 * MIME message, which is why the file driver writes byte for byte what SMTP
 * would have transmitted; this API takes the parts and builds the MIME
 * itself. So the field names *are* the contract: send `text` where it wants
 * `text_body` and the message is accepted, delivered, and empty.
 *
 * And it is never chosen on its own. TELNYX_API_KEY is already set on any
 * deployment that buys numbers through them, so auto-selecting would move
 * every password reset and voicemail onto a beta email product because a key
 * for something else happens to exist.
 *
 * fetch is replaced rather than a server started: what these check is the
 * request the portal builds, which is the part that has to be right.
 */

const ENV_KEYS = [
  'MAIL_DRIVER', 'TELNYX_API_KEY', 'TELNYX_API_URL', 'MAIL_FROM', 'SMTP_HOST',
  'SES_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY',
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

/** The JSON the portal posted. */
const sent = () => JSON.parse(calls[0].init.body);

describe('sending through Telnyx', () => {
  let mailer;

  before(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    realFetch = globalThis.fetch;

    process.env.MAIL_DRIVER = 'telnyx';
    process.env.TELNYX_API_KEY = 'KEY0123456789';
    process.env.MAIL_FROM = 'Skyway <noreply@example.com>';
    delete process.env.TELNYX_API_URL;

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

  test('it is the driver in use, and says who it sends as', () => {
    const driver = mailer();
    assert.equal(driver.name, 'telnyx');
    assert.ok(driver.configured);
    assert.match(driver.describe, /noreply@example\.com/);
  });

  test('the message goes to the endpoint Telnyx documents', async () => {
    reply(200, { data: { id: 'em_123' } });
    const out = await mailer().send({ to: 'dana@example.com', subject: 'Hello', text: 'Hi' });

    assert.match(calls[0].url, /^https:\/\/api\.telnyx\.com\/v2\/email_messages$/);
    assert.equal(calls[0].init.method, 'POST');
    assert.match(out.detail, /em_123/);
  });

  test('the key travels as a bearer token and nowhere else', async () => {
    reply(200, {});
    await mailer().send({ to: 'dana@example.com', subject: 'Hello', text: 'Hi' });

    assert.equal(calls[0].init.headers.authorization, 'Bearer KEY0123456789');
    // Not in the body, not in the query. A credential belongs in one place.
    assert.ok(!calls[0].init.body.includes('KEY0123456789'));
    assert.ok(!calls[0].url.includes('KEY0123456789'));
  });

  test('the bodies are sent under the names Telnyx reads', async () => {
    // The failure this prevents is the quiet one: `text` and `html` are what
    // nodemailer calls them, and a message carrying those is accepted,
    // delivered, and empty.
    reply(200, {});
    await mailer().send({
      to: 'dana@example.com',
      subject: 'Hello',
      text: 'plain',
      html: '<p>rich</p>',
    });

    const body = sent();
    assert.equal(body.text_body, 'plain');
    assert.equal(body.html_body, '<p>rich</p>');
    assert.equal(body.subject, 'Hello');
    assert.deepEqual(body.to, ['dana@example.com']);
    assert.ok(!('text' in body) && !('html' in body));
  });

  test('the From is sent as a bare address in `from`, with the name apart', async () => {
    // Two real refusals decided this. `Skyway <no-reply@…>` in `from` came
    // back "from_email has invalid format" -- their name for the value of
    // `from`, failing on the angle brackets. The address in `from_email`
    // came back "from, to, and subject (or template_id) are required". So:
    // `from`, address alone.
    reply(200, {});
    await mailer().send({ to: 'dana@example.com', subject: 'Hello', text: 'Hi' });
    const body = sent();
    assert.equal(body.from, 'noreply@example.com');
    assert.equal(body.from_name, 'Skyway');
    assert.ok(!('from_email' in body), 'from_email is not a field Telnyx reads');
  });

  test('a bare MAIL_FROM sends no name, and a quoted name loses its quotes', async () => {
    const { telnyxFrom } = await import('../src/services/mailer.js');
    assert.deepEqual(telnyxFrom('noreply@example.com'), { address: 'noreply@example.com', name: '' });
    assert.deepEqual(telnyxFrom('"Skyway Voice" <noreply@example.com>'), { address: 'noreply@example.com', name: 'Skyway Voice' });
    assert.deepEqual(telnyxFrom('  Skyway  <noreply@example.com>  '), { address: 'noreply@example.com', name: 'Skyway' });
  });

  test('if Telnyx rejects the name field itself, the message is sent again without it', async () => {
    // Whether `from_name` exists could not be read from the documentation.
    // The message is worth more than the name.
    let n = 0;
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      n++;
      if (n === 1) {
        return new Response(JSON.stringify({ errors: [{ title: 'Validation Failed', detail: 'from_name is not a valid field' }] }), { status: 422 });
      }
      return new Response(JSON.stringify({ data: { id: 'em_2' } }), { status: 200 });
    };
    const out = await mailer().send({ to: 'dana@example.com', subject: 'Hello', text: 'Hi' });
    assert.equal(calls.length, 2);
    assert.ok('from_name' in JSON.parse(calls[0].init.body));
    assert.ok(!('from_name' in JSON.parse(calls[1].init.body)));
    assert.equal(JSON.parse(calls[1].init.body).from, 'noreply@example.com');
    assert.match(out.detail, /em_2/);
  });

  test('a refusal about the shape of a field points at the code, not the account', async () => {
    reply(422, { errors: [{ title: 'Validation Failed', detail: 'from_email has invalid format' }] });
    await assert.rejects(
      () => mailer().send({ to: 'dana@example.com', subject: 'x', text: 'y' }),
      (err) => {
        assert.match(err.message, /from_email has invalid format/);
        assert.match(err.message, /shape of the request/);
        assert.doesNotMatch(err.message, /Email -> Domains/, 'a format error is not a DNS errand');
        return true;
      },
    );
    // Only one attempt: the value was rejected, not the field.
    assert.equal(calls.length, 1);
  });

  test('a recipient is always a list, however it arrived', async () => {
    reply(200, {});
    await mailer().send({ to: ['a@example.com', 'b@example.com'], subject: 'x', text: 'y' });
    assert.deepEqual(sent().to, ['a@example.com', 'b@example.com']);
  });

  test('an attachment is carried as base64 with its name and type', async () => {
    // What a received fax and a voicemail recording both arrive as. A
    // voicemail emailed without its recording is the failure worth catching
    // before somebody relies on it.
    reply(200, {});
    await mailer().send({
      to: 'dana@example.com',
      subject: 'Fax',
      text: 'attached',
      attachments: [
        { filename: 'fax.pdf', content: Buffer.from('%PDF-1.1'), contentType: 'application/pdf' },
      ],
    });

    const [file] = sent().attachments;
    assert.equal(file.filename, 'fax.pdf');
    assert.equal(file.content_type, 'application/pdf');
    assert.equal(Buffer.from(file.content, 'base64').toString(), '%PDF-1.1');
  });

  test('a refusal about this message is not retried', async () => {
    // Asking again gets the same answer, and each attempt is another entry in
    // a delivery log that says nothing new.
    reply(422, { errors: [{ title: 'Unprocessable entity', detail: 'from domain is not verified' }] });
    await assert.rejects(
      () => mailer().send({ to: 'dana@example.com', subject: 'x', text: 'y' }),
      (err) => {
        assert.equal(err.permanent, true);
        // Their words, and then where to go -- "unprocessable entity" alone
        // sends nobody anywhere.
        assert.match(err.message, /from domain is not verified/);
        assert.match(err.message, /Email -> Domains/);
        return true;
      },
    );
  });

  test('a Telnyx refusal does not collect advice about Amazon', async () => {
    // The trap this closes. The first refusal anybody meets on Telnyx is an
    // unverified sending domain, and mailAdvice matches "not verified" as the
    // SES sandbox rule -- so the screen would answer a Telnyx problem with
    // instructions for a console the operator has no account on.
    const { mailAdvice } = await import('../src/services/mailer.js');
    const refusal =
      'Telnyx refused it (422): Unprocessable entity -- from domain is not verified. ' +
      'The From address has to be on a sending domain verified in the Telnyx portal';
    assert.equal(mailAdvice(refusal), null);

    // And the SES advice still applies to SES.
    assert.match(
      mailAdvice('Email address is not verified. The following identities failed'),
      /SES console/,
    );
  });

  test('a bad key says which key, since the account has several', async () => {
    reply(401, { errors: [{ title: 'Unauthorized' }] });
    await assert.rejects(
      () => mailer().send({ to: 'dana@example.com', subject: 'x', text: 'y' }),
      /TELNYX_API_KEY/,
    );
  });

  test('a rate limit and a server error are worth trying again', async () => {
    for (const status of [429, 500, 503]) {
      calls = [];
      reply(status, { errors: [{ title: 'Later' }] });
      await assert.rejects(
        () => mailer().send({ to: 'dana@example.com', subject: 'x', text: 'y' }),
        (err) => {
          assert.equal(err.permanent, false, `${status} should be retried`);
          return true;
        },
      );
    }
  });

  test('never reaching them is always worth trying again', async () => {
    globalThis.fetch = async () => {
      throw new Error('getaddrinfo ENOTFOUND api.telnyx.com');
    };
    await assert.rejects(
      () => mailer().send({ to: 'dana@example.com', subject: 'x', text: 'y' }),
      (err) => {
        assert.equal(err.permanent, false);
        assert.match(err.message, /Could not reach/);
        return true;
      },
    );
  });
});

describe('choosing Telnyx is a decision, not a default', () => {
  const local = {};

  before(() => {
    for (const k of ENV_KEYS) local[k] = process.env[k];
  });

  after(() => {
    for (const k of ENV_KEYS) {
      if (local[k] === undefined) delete process.env[k];
      else process.env[k] = local[k];
    }
  });

  test('a Telnyx key on its own does not move the mail onto it', async () => {
    // Every deployment that buys numbers through Telnyx has this key set.
    // Auto-selecting here would silently move every password reset and
    // voicemail onto a beta email product because a key for something else
    // exists -- and the first anybody would know is a message that did not
    // arrive.
    delete process.env.MAIL_DRIVER;
    delete process.env.SES_REGION;
    delete process.env.SMTP_HOST;
    process.env.TELNYX_API_KEY = 'KEY0123456789';

    const { mailer } = await import('../src/services/mailer.js');
    assert.equal(mailer().name, 'none');
  });

  test('and asking for it explicitly gets it', async () => {
    process.env.MAIL_DRIVER = 'telnyx';
    process.env.TELNYX_API_KEY = 'KEY0123456789';

    const { mailer } = await import('../src/services/mailer.js');
    assert.equal(mailer().name, 'telnyx');
  });

  test('asked for without a key, it says so rather than sending nothing', async () => {
    process.env.MAIL_DRIVER = 'telnyx';
    delete process.env.TELNYX_API_KEY;

    const { mailer } = await import('../src/services/mailer.js');
    const driver = mailer();
    assert.equal(driver.configured, false);
    await assert.rejects(() => driver.send({ to: 'x@example.com' }), /TELNYX_API_KEY/);
  });
});

describe('sending as your own domain rather than a shared one', () => {
  /**
   * A hosted email API sends as a domain it has verified. The portal's default
   * From is `no-reply@localhost`, which exists so a fresh checkout has a value
   * at all -- and handing it to Telnyx comes back as a complaint about the
   * domain. True, and read by almost everybody as "their API is broken" rather
   * than "this deployment never set MAIL_FROM".
   */
  let mailer;
  let fromDomain;

  before(async () => {
    ({ mailer, fromDomain } = await import('../src/services/mailer.js'));
  });

  const withEnv = async (env, fn) => {
    const saved = { ...process.env };
    Object.assign(process.env, env);
    try {
      return await fn();
    } finally {
      for (const k of Object.keys(env)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  };

  test('the domain is read out of either shape a From is written in', () => {
    assert.equal(fromDomain('no-reply@Example.COM'), 'example.com');
    assert.equal(fromDomain('Skyway <no-reply@example.com>'), 'example.com');
    // A display name containing an @ must not be mistaken for the address.
    assert.equal(fromDomain('a@b <no-reply@example.com>'), 'example.com');
    assert.equal(fromDomain('nonsense'), '');
    assert.equal(fromDomain(''), '');
  });

  test('the default From is refused before it reaches Telnyx', async () => {
    await withEnv({ MAIL_DRIVER: 'telnyx', TELNYX_API_KEY: 'KEY123', MAIL_FROM: '' }, async () => {
      const driver = mailer();
      assert.equal(driver.name, 'telnyx');
      // Not configured, so every screen says so rather than reporting mail as
      // working right up until the first message matters.
      assert.equal(driver.configured, false);
      await assert.rejects(
        () => driver.send({ to: 'x@example.com', subject: 's', text: 't' }),
        (err) => {
          assert.match(err.message, /MAIL_FROM is not set/);
          // Nothing to retry: no amount of waiting sets an environment
          // variable, so this must not sit in the queue backing off.
          assert.equal(err.permanent, true);
          return true;
        },
      );
    });
  });

  test('a From with no sendable domain is refused the same way', async () => {
    await withEnv(
      { MAIL_DRIVER: 'telnyx', TELNYX_API_KEY: 'KEY123', MAIL_FROM: 'Skyway <no-reply@localhost>' },
      async () => {
        const driver = mailer();
        assert.equal(driver.configured, false);
        await assert.rejects(
          () => driver.send({ to: 'x@example.com', subject: 's', text: 't' }),
          /no sendable domain/,
        );
      },
    );
  });

  test('a real domain is configured, and says which one it sends as', async () => {
    await withEnv(
      { MAIL_DRIVER: 'telnyx', TELNYX_API_KEY: 'KEY123', MAIL_FROM: 'Skyway <no-reply@skyway.example>' },
      async () => {
        const driver = mailer();
        assert.equal(driver.configured, true);
        assert.match(driver.describe, /no-reply@skyway\.example/);
      },
    );
  });
});
