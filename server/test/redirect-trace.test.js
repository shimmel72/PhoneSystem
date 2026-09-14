import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import {
  YmcsRedirect, redactForTrace, traceRequest, traceResponse, redirectFailure,
} from '../src/services/redirect-provider.js';

/**
 * What went over the wire, when the portal and the vendor disagree.
 *
 * "The serial number is empty", says the vendor, of a device whose row holds
 * one. Every check on this side passes; the only evidence that can settle it
 * is the request itself, and nothing kept it. REDIRECT_TRACE prints each
 * request and answer -- with the credentials struck out, because the trace
 * is meant to be pasted into a ticket.
 */

const capture = async (fn) => {
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return lines;
};

describe('the redirect trace', () => {
  afterEach(() => {
    delete process.env.REDIRECT_TRACE;
  });

  test('strikes out every credential field and keeps the rest', () => {
    const out = redactForTrace(
      '{"mac":"001565aabbcc","sn":"SN-12345","password":"pw-1","apPassword":"ap-1",'
      + '"access_token":"tok","authName":"prov-acme","secret":"s","token": "t"}',
    );
    assert.match(out, /"sn":"SN-12345"/);
    assert.match(out, /"mac":"001565aabbcc"/);
    assert.match(out, /"authName":"prov-acme"/, 'the username is not a secret');
    for (const gone of ['pw-1', 'ap-1', '"tok"', '"s"', '"t"']) assert.doesNotMatch(out, new RegExp(gone));
    assert.equal((out.match(/<redacted>/g) ?? []).length, 5);
  });

  test('prints nothing unless it is switched on', async () => {
    const quiet = await capture(() => {
      traceRequest('YMCS', 'POST', 'https://x/v2/rps/devices', '{"mac":"a"}');
      traceResponse('YMCS', 200, '{"id":7}');
    });
    assert.deepEqual(quiet, []);

    process.env.REDIRECT_TRACE = 'true';
    const loud = await capture(() => {
      traceRequest('YMCS', 'POST', 'https://x/v2/rps/devices', '{"mac":"a","password":"p"}');
      traceResponse('YMCS', 400, '{"message":"no"}');
      // An answer can carry a credential too -- a token, a password echoed
      // back -- and it is struck out on the way in as on the way out.
      traceResponse('YMCS', 200, '{"id":7,"access_token":"tok-9","password":"echoed"}');
    });
    assert.equal(loud.length, 3);
    assert.match(loud[0], /^\[redirect:trace\] YMCS -> POST https:\/\/x\/v2\/rps\/devices \{"mac":"a","password":"<redacted>"\}$/);
    assert.match(loud[1], /^\[redirect:trace\] YMCS <- HTTP 400 \{"message":"no"\}$/);
    assert.equal(loud[2], '[redirect:trace] YMCS <- HTTP 200 {"id":7,"access_token":"<redacted>","password":"<redacted>"}');
  });

  test('is read when a request is made, so a script can switch it on after loading', async () => {
    // The doctor imports the driver first and sets REDIRECT_TRACE only for
    // --register. A flag read once at import would make that a no-op.
    const before = await capture(() => traceRequest('YMCS', 'GET', 'https://x/a'));
    process.env.REDIRECT_TRACE = '1';
    const after = await capture(() => traceRequest('YMCS', 'GET', 'https://x/a'));
    assert.deepEqual(before, []);
    assert.equal(after.length, 1);
  });
});

describe('the trace through a YMCS registration', () => {
  let server;
  let base;
  let bodies;

  before(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        bodies.push({ path: url.pathname, body });
        const reply = (code, obj) => {
          res.writeHead(code, { 'content-type': 'application/json' });
          res.end(JSON.stringify(obj));
        };
        if (url.pathname === '/v2/token') return reply(200, { access_token: 'tok-1', expires_in: 3600 });
        if (url.pathname === '/v2/rps/listServers') return reply(200, { total: 0, data: [] });
        if (url.pathname === '/v2/rps/servers') return reply(200, { id: 43 });
        if (url.pathname === '/v2/rps/devices') return reply(200, { id: 7 });
        return reply(404, { message: 'no' });
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());
  beforeEach(() => {
    bodies = [];
  });
  afterEach(() => {
    delete process.env.REDIRECT_TRACE;
  });

  test('shows the serial going out under its field, and never the passwords', async () => {
    process.env.REDIRECT_TRACE = 'true';
    const driver = new YmcsRedirect({ keyId: 'AK-test', secret: 'sh-secret', baseUrl: base });
    const lines = await capture(() =>
      driver.register({
        mac: '001565aabbcc',
        url: 'https://portal.example/prov/tok/',
        user: 'prov-acme',
        password: 'pw-account-1',
        serial: 'SN-12345',
      }),
    );

    const sent = lines.filter((l) => /^\[redirect:trace\] YMCS -> /.test(l));
    const got = lines.filter((l) => /^\[redirect:trace\] YMCS <- /.test(l));
    // listServers, servers, devices -- the token exchange is not traced: it
    // carries the API secret in a header and says nothing about a phone.
    assert.deepEqual(sent.map((l) => l.match(/\/v2\/rps\/\w+/)[0]), ['/v2/rps/listServers', '/v2/rps/servers', '/v2/rps/devices']);
    assert.equal(got.length, 3);

    const add = sent.find((l) => l.includes('/v2/rps/devices'));
    assert.match(add, /"sn":"SN-12345"/, 'the serial and the name it went out under');
    assert.match(add, /"mac":"001565aabbcc"/);

    const joined = lines.join('\n');
    assert.doesNotMatch(joined, /pw-account-1/, 'the account password reached the log');
    assert.doesNotMatch(joined, /sh-secret/, 'the API secret reached the log');
    assert.match(joined, /"password":"<redacted>"/, 'the server entry carries the password, struck out');
    // And what the vendor actually sent, so the trace is not a paraphrase.
    assert.match(bodies.find((b) => b.path === '/v2/rps/devices').body, /"sn":"SN-12345"/);
  });

  test('is silent by default, even with the same calls', async () => {
    const driver = new YmcsRedirect({ keyId: 'AK-test', secret: 'sh-secret', baseUrl: base });
    const lines = await capture(() =>
      driver.register({ mac: '001565aabbcc', url: 'https://portal.example/prov/tok/', serial: 'SN-1' }),
    );
    assert.deepEqual(lines.filter((l) => l.startsWith('[redirect:trace]')), []);
  });
});

describe('what a "serial is empty" refusal is told to mean', () => {
  const said = 'Can not be empty -- sn: Can not be empty';

  test('with no serial recorded: type it in, and where', () => {
    const out = redirectFailure(said);
    assert.match(out, /no serial number recorded here/);
    assert.match(out, /under Devices/);
    assert.equal(redirectFailure(said, { serial: '  ' }), out, 'blank is the same as none');
  });

  test('with a serial recorded: the opposite advice, naming the number', () => {
    // This used to say "no serial number recorded here" whatever the row
    // held, and sent an operator back to retype a number that was there.
    const out = redirectFailure(said, { serial: 'SN-12345' });
    assert.match(out, /recorded here \(SN-12345\)/);
    assert.doesNotMatch(out, /no serial number recorded here/);
    assert.match(out, /phone-doctor\.mjs --register/);
    // The vendor's own words survive at the front either way.
    assert.ok(out.startsWith(said));
  });

  test('a refusal about something else is passed through untouched', () => {
    assert.equal(redirectFailure('Device already exists', { serial: 'SN-1' }), 'Device already exists');
  });
});
