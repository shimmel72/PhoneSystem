import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

// The smoke script against a stand-in for the carrier, so what it asks for
// is seen without a real key: the read-only checks always run, and nothing
// that is billed or reaches a phone happens without its own flag.

const SCRIPT = path.join(import.meta.dirname, '..', '..', 'scripts', 'telnyx-smoke.mjs');

const made = [];
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

/** A sounds folder with the one prompt in it, kept the way a switch may keep it. */
function prompt(ext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-sounds-'));
  made.push(dir);
  fs.mkdirSync(path.join(dir, 'en'));
  const sound = Buffer.alloc(1600, 0x7f);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.write('WAVEfmt ', 8);
  head.writeUInt16LE(1, 20);
  head.writeUInt32LE(8000, 24);
  fs.writeFileSync(path.join(dir, 'en', `cannot-complete-as-dialed.${ext}`), ext === 'wav' ? Buffer.concat([head, sound]) : sound);
  return dir;
}

function fakeCarrier({ faxes = [], heard = 'Your call cannot be completed as dialed.' } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('latin1');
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
      if (url.startsWith('/phone_numbers?filter')) {
        const asked = new URL(url, 'http://x').searchParams.get('filter[phone_number]');
        return send(200, asked === '+15125550177' ? [] : [{ id: 'pn1', phone_number: asked }]);
      }
      if (url.startsWith('/phone_numbers?')) return send(200, []);
      if (url === '/phone_numbers/pn1/voice') return send(200, { cnam_listing: { cnam_listing_enabled: false } });
      if (url.startsWith('/addresses/actions/validate')) return send(200, { result: 'invalid' });
      if (url.startsWith('/portability_checks')) return send(200, [{ portable: true }]);
      if (url === '/faxes' && req.method === 'POST') return send(202, { id: 'fax-1', status: 'queued' });
      if (url === '/faxes/fax-1') return send(200, faxes.shift() ?? { status: 'delivered' });
      if (url.startsWith('/faxes')) return send(200, []);
      if (url === '/ai/audio/transcriptions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ text: heard }));
      }
      if (url.startsWith('/fax_applications/')) return send(200, { id: 'fa' });
      if (url.startsWith('/messaging_profiles')) return send(200, url.includes('?') ? [] : { id: 'mp' });
      if (url === '/number_orders') return send(200, { id: 'o1', status: 'pending', phone_numbers: [] });
      if (url === '/messages') return send(200, { id: 'm1', to: [{ status: 'queued' }] });
      send(404, null);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen })));
}

function run(args, env, typed = '') {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: { PATH: process.env.PATH, SMOKE_POLL_MS: '5', ...env },
    });
    child.stdin.on('error', () => {}); // it may be finished before it reads
    child.stdin.end(typed);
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
      'yes\nyes\n',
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

test('nothing that costs money happens until yes is typed, each time, and the cost is said first', async () => {
  const sounds = prompt('wav');
  const { server, seen } = await fakeCarrier();
  const env = { TELNYX_API_URL: `http://127.0.0.1:${server.address().port}`, TELNYX_API_KEY: 'fake', TELNYX_FAX_CONNECTION_ID: 'fa', ASTERISK_SOUNDS_DIR: sounds };
  const every = ['--number', '+15125550100', '--buy-number', '+15125550111', '--sms-to', '+15125550199', '--fax-to', '+15125550101', '--transcribe'];
  const paid = () => seen.filter((s) => s.method === 'POST' && ['/number_orders', '/messages', '/faxes', '/ai/audio/transcriptions'].includes(s.url)).map((s) => s.url);
  try {
    for (const typed of ['', '\n\n\n\n', 'y\nno\nok\nYES please\n']) {
      const { code, out } = await run(every, env, typed);
      assert.equal(code, 0, out);
      assert.deepEqual(paid(), [], JSON.stringify(typed));
      assert.equal(out.match(/Cost: /g).length, 4);
      assert.match(out, /Cost: about 3 cents.*\$0\.007/);
    }
    // One yes is one step's.
    const { out } = await run(every, env, 'no\nyes\nno\nno\n');
    assert.deepEqual(paid(), ['/faxes'], out);
  } finally {
    server.close();
  }
});

test('--fax-to sends one page between two of the account’s own numbers and says how it went', async () => {
  const { server, seen } = await fakeCarrier({ faxes: [{ status: 'queued' }, { status: 'sending' }] });
  const env = { TELNYX_API_URL: `http://127.0.0.1:${server.address().port}`, TELNYX_API_KEY: 'fake', TELNYX_FAX_CONNECTION_ID: 'fa' };
  const sent = () => seen.filter((s) => s.method === 'POST' && s.url === '/faxes');
  try {
    // Somebody else's number, itself, or nothing: refused before anything is asked.
    for (const args of [['--number', '+15125550100', '--fax-to', '+15125550177'], ['--number', '+15125550100', '--fax-to', '+15125550100'], ['--number', '+15125550100', '--fax-to', '911'], ['--fax-to', '+15125550101'], ['--number', '+15125550100', '--fax-to']]) {
      const { code, out } = await run(args, env, 'yes\n');
      assert.equal(code, 1, args.join(' '));
      assert.match(out, /Nothing was sent/);
    }
    assert.equal(sent().length, 0);

    const { code, out } = await run(['--number', '+15125550100', '--fax-to', '+15125550101'], env, 'yes\n');
    assert.equal(code, 0, out);
    const [{ body }] = sent();
    assert.match(body, /name="contents"; filename="smoke-test\.pdf"/);
    assert.match(body, /name="to"\r\n\r\n\+15125550101/);
    assert.match(body, /%PDF-1\.4[\s\S]*Phone system smoke test[\s\S]*%%EOF/);
    // The table of contents of the page really says where its parts are.
    const pdf = body.slice(body.indexOf('%PDF'), body.indexOf('%%EOF'));
    assert.equal(pdf.slice(Number(/startxref\n(\d+)/.exec(pdf)[1])).slice(0, 4), 'xref');
    for (const [i, m] of [...pdf.matchAll(/(\d{10}) 00000 n/g)].entries()) assert.ok(pdf.slice(Number(m[1])).startsWith(`${i + 1} 0 obj`));
    assert.equal(seen.filter((s) => s.url === '/faxes/fax-1').length, 3, 'asked until it was delivered');
  } finally {
    server.close();
  }
});

test('a fax that failed is said with the carrier’s reason', async () => {
  const { server } = await fakeCarrier({ faxes: [{ status: 'failed', failure_reason: 'receiver_no_answer' }] });
  try {
    const { code, out } = await run(['--number', '+15125550100', '--fax-to', '+15125550101'], { TELNYX_API_URL: `http://127.0.0.1:${server.address().port}`, TELNYX_API_KEY: 'fake', TELNYX_FAX_CONNECTION_ID: 'fa' }, 'yes\n');
    assert.equal(code, 1);
    assert.match(out, /it failed: receiver_no_answer/);
  } finally {
    server.close();
  }
});

test('--transcribe sends the switch’s own prompt, whichever way it is kept, and reads the words', async () => {
  for (const kept of ['wav', 'ulaw', 'sln']) {
    const { server, seen } = await fakeCarrier();
    try {
      // A portal set to another service still tests this one, with this key.
      const { code, out } = await run(['--transcribe'], {
        TELNYX_API_URL: `http://127.0.0.1:${server.address().port}`, TELNYX_API_KEY: 'fake', ASTERISK_SOUNDS_DIR: prompt(kept),
        TRANSCRIPTION_PROVIDER: 'openai', TRANSCRIPTION_URL: 'http://127.0.0.1:9/never', TRANSCRIPTION_API_KEY: 'other',
      }, 'yes\n');
      assert.equal(code, 0, `${kept}: ${out}`);
      const { body } = seen.find((s) => s.url === '/ai/audio/transcriptions');
      const wav = Buffer.from(body.slice(body.indexOf('RIFF')), 'latin1');
      assert.equal(wav.readUInt16LE(20), kept === 'ulaw' ? 7 : 1);
      assert.equal(wav.readUInt32LE(24), 8000);
      assert.match(out, /"Your call cannot be completed as dialed\."/);
    } finally {
      server.close();
    }
  }
  const { server } = await fakeCarrier({ heard: 'Thank you for watching.' });
  try {
    const { code, out } = await run(['--transcribe'], { TELNYX_API_URL: `http://127.0.0.1:${server.address().port}`, TELNYX_API_KEY: 'fake', ASTERISK_SOUNDS_DIR: prompt('wav') }, 'yes\n');
    assert.equal(code, 1);
    assert.match(out, /not the ones in the recording/);
  } finally {
    server.close();
  }
});
