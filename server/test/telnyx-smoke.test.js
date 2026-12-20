import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';

// The smoke script against a stand-in for the carrier, so what it asks for
// is seen without a real key: the read-only checks always run, and nothing
// that is billed or reaches a phone happens without its own flag.

const SCRIPT = path.join(import.meta.dirname, '..', '..', 'scripts', 'telnyx-smoke.mjs');

function fakeCarrier() {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body });
      const send = (status, data) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data }));
      };
      const url = req.url;
      if (url.startsWith('/available_phone_numbers')) {
        return send(200, [{ phone_number: '+15125550111', region_information: [], cost_information: { monthly_cost: '1.00' } }]);
      }
      if (url.startsWith('/phone_numbers?filter')) return send(200, [{ id: 'pn1' }]);
      if (url.startsWith('/phone_numbers?')) return send(200, []);
      if (url === '/phone_numbers/pn1/voice') return send(200, { cnam_listing: { cnam_listing_enabled: false } });
      if (url.startsWith('/addresses/actions/validate')) return send(200, { result: 'invalid' });
      if (url.startsWith('/portability_checks')) return send(200, [{ portable: true }]);
      if (url.startsWith('/faxes')) return send(200, []);
      if (url.startsWith('/fax_applications/')) return send(200, { id: 'fa' });
      if (url.startsWith('/messaging_profiles')) return send(200, url.includes('?') ? [] : { id: 'mp' });
      if (url === '/number_orders') return send(200, { id: 'o1', status: 'pending', phone_numbers: [] });
      if (url === '/messages') return send(200, { id: 'm1', to: [{ status: 'queued' }] });
      send(404, null);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen })));
}

function run(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: { PATH: process.env.PATH, ...env },
    });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    child.on('close', (code) => resolve({ code, out }));
  });
}

test('the smoke test searches numbers and reads CNAM, fax and texting without buying or sending', async () => {
  const { server, seen } = await fakeCarrier();
  try {
    const { code, out } = await run(['--number', '+15125550100'], {
      TELNYX_API_URL: `http://127.0.0.1:${server.address().port}`,
      TELNYX_API_KEY: 'fake-key-for-a-fake-carrier',
      TELNYX_FAX_CONNECTION_ID: 'fa',
      TELNYX_MESSAGING_PROFILE_ID: 'mp',
    });
    assert.equal(code, 0, out);
    const urls = seen.map((s) => `${s.method} ${s.url.split('?')[0]}`);
    for (const want of [
      'GET /available_phone_numbers',
      'GET /phone_numbers/pn1/voice',
      'GET /faxes',
      'GET /fax_applications/fa',
      'GET /messaging_profiles',
      'GET /messaging_profiles/mp',
    ]) {
      assert.ok(urls.includes(want), `${want} was not asked: ${urls.join(', ')}`);
    }
    assert.ok(!urls.includes('POST /number_orders'), 'a number was ordered without --buy-number');
    assert.ok(!urls.includes('POST /messages'), 'a text was sent without --sms-to');
    // The key is never printed.
    assert.ok(!out.includes('fake-key-for-a-fake-carrier'));
  } finally {
    server.close();
  }
});

test('--buy-number with no number after it buys nothing and fails', async () => {
  const { server, seen } = await fakeCarrier();
  try {
    const { code, out } = await run(['--buy-number'], {
      TELNYX_API_URL: `http://127.0.0.1:${server.address().port}`,
      TELNYX_API_KEY: 'fake',
    });
    assert.equal(code, 1);
    assert.match(out, /Nothing was bought/);
    assert.ok(!seen.some((s) => s.url === '/number_orders'));
  } finally {
    server.close();
  }
});

test('--buy-number and --sms-to do exactly what they name', async () => {
  const { server, seen } = await fakeCarrier();
  try {
    const { code, out } = await run(
      ['--number', '+15125550100', '--buy-number', '+15125550111', '--sms-to', '+15125550199'],
      { TELNYX_API_URL: `http://127.0.0.1:${server.address().port}`, TELNYX_API_KEY: 'fake' },
    );
    assert.equal(code, 0, out);
    const order = seen.find((s) => s.method === 'POST' && s.url === '/number_orders');
    assert.deepEqual(JSON.parse(order.body), { phone_numbers: [{ phone_number: '+15125550111' }] });
    const text = seen.find((s) => s.method === 'POST' && s.url === '/messages');
    assert.equal(JSON.parse(text.body).to, '+15125550199');
    assert.equal(JSON.parse(text.body).from, '+15125550100');
  } finally {
    server.close();
  }
});
