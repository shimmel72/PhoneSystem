import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { spawnSync } from 'node:child_process';
import { SipPhone, chooseMedia, explainTls } from '../src/services/sip-phone.js';
import { answerChallenge, formatMessage, header, parseChallenge, parseMessage, parseSdp } from '../src/lib/sip-message.js';
import { SrtpStream, deriveKeys, newKey } from '../src/lib/srtp.js';
import { SILENCE, decode, encode, loudness, toneFrame } from '../src/lib/phone-audio.js';
import { sipSwitch } from './helpers/sip-switch.js';

/** The phone's half of SIP, against a switch written in this repository. No Asterisk. */

const TIMING = { retry: 60, giveUp: 700, watch: 150, stop: 500 };
const until = async (what, check, ms = 4000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`never happened: ${what}`);
};

describe('the parts it is made of', () => {
  test('a digest answer matches the worked example in RFC 2617', () => {
    const challenge = parseChallenge('Digest realm="testrealm@host.com", qop="auth", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"');
    const said = answerChallenge({ challenge, method: 'GET', uri: '/dir/index.html', user: 'Mufasa', password: 'Circle Of Life', count: 1, cnonce: '0a4f113b' });
    assert.match(said, /response="6629fae49393a05397450978507c4ef1"/);
    assert.ok(!said.includes('Circle Of Life'));
  });

  test('call keys match the test vectors in RFC 3711', () => {
    const keys = deriveKeys(Buffer.from('E1F97A0D3E018BE0D64FA32C06DE4139', 'hex'), Buffer.from('0EC675AD498AFEEBB6960B3AABE6', 'hex'));
    assert.equal(keys.cipher.toString('hex').toUpperCase(), 'C61E7A93744F39EE10734AFE3FF7A087');
    assert.equal(keys.salt.toString('hex').toUpperCase(), '30CBBC08863D8C85D49DB34A9AE1');
    assert.equal(keys.auth.toString('hex').toUpperCase(), 'CEBE321F6FF7716B6FD4AB49AF256A156D38BAA4');
  });

  test('an encrypted packet opens with its own key and with no other', () => {
    const key = { suite: 'AES_CM_128_HMAC_SHA1_80', key: newKey() };
    const [out, back, stranger] = [new SrtpStream(key), new SrtpStream(key), new SrtpStream({ ...key, key: newKey() })];
    // Across the point where the packet number starts again from nought.
    for (const seq of [65534, 65535, 0, 1]) {
      const packet = Buffer.alloc(172, 7);
      packet[0] = 0x80;
      packet.writeUInt16BE(seq, 2);
      const sealed = out.protect(packet);
      assert.ok(!sealed.includes(packet.subarray(12, 40)));
      assert.equal(stranger.unprotect(sealed), null);
      assert.deepEqual(back.unprotect(sealed), packet);
    }
  });

  test('its tone is sound in both kinds of G.711, and silence is not', () => {
    for (const codec of ['ulaw', 'alaw']) {
      assert.ok(loudness(decode(codec, encode(codec, toneFrame(3)))) > SILENCE, codec);
      assert.ok(loudness(decode(codec, encode(codec, new Int16Array(160)))) < SILENCE, codec);
    }
  });

  test('a line break in a value cannot add a header', () => {
    const m = parseMessage(formatMessage('MESSAGE sip:a@b SIP/2.0', [['From', '"x\r\nEvil: yes" <sip:a@b>']]));
    assert.equal(header(m, 'evil'), '');
  });

  test('which calls a file lets the phone take', () => {
    const offer = (proto, extra = '') => parseSdp(`v=0\r\nc=IN IP4 127.0.0.1\r\nm=audio 4000 ${proto} 0 8\r\n${extra}`);
    const plain = offer('RTP/AVP');
    const secure = offer('RTP/SAVP', `a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${newKey()}\r\n`);
    const phone = (srtp, codecs = ['ulaw']) => ({ srtp, codecs });
    assert.equal(chooseMedia(plain, phone('off')).codec, 'ulaw');
    assert.ok(chooseMedia(secure, phone('required')).crypto);
    assert.match(chooseMedia(secure, phone('off')).refuse, /leaves encryption off/);
    assert.match(chooseMedia(plain, phone('required')).refuse, /insists on encrypted/);
    assert.match(chooseMedia(plain, phone('off', ['g729'])).refuse, /no codec in common/);
  });
});

describe('plugged in to a switch', () => {
  let sw;
  const phones = [];
  before(async () => { sw = await sipSwitch({ users: { desk: 'right-password' } }); });
  after(async () => {
    await Promise.all(phones.map((p) => p.stop()));
    sw.close();
  });

  const plug = async (account = {}, options = {}) => {
    const phone = new SipPhone({
      account: { user: 'desk', auth_user: 'desk', password: 'right-password', display_name: 'Desk', server: 'pbx.example.test', port: sw.port, transport: 'udp', srtp: 'off', codecs: ['ulaw', 'alaw'], ...account },
      target: { host: '127.0.0.1', port: sw.port, media: '127.0.0.1' }, timing: TIMING, ...options,
    });
    phone.said = [];
    phone.on('log', (e) => phone.said.push(e));
    phone.on('end', (why) => { phone.why = why; });
    phones.push(phone);
    phone.up = await phone.start();
    return phone;
  };
  const text = (phone) => phone.said.map((e) => `${e.result}: ${e.text} ${e.advice ?? ''} ${e.sip ?? ''}`).join('\n');

  test('registers, is refreshed, and is off the switch when unplugged', async () => {
    const phone = await plug({}, { timing: { ...TIMING, expires: 2 } });
    assert.ok(phone.up, text(phone));
    assert.equal(sw.contacts.get('desk').size, 1);
    const registers = () => sw.methods().filter((m) => m === 'REGISTER').length;
    const n = registers();
    await until('a refresh', () => registers() > n);
    await phone.stop();
    assert.equal(sw.contacts.get('desk').size, 0);
    assert.ok(!JSON.stringify([phone.snapshot(), phone.said]).includes('right-password'));
  });

  test('a wrong password, a refusal and silence are each explained', async () => {
    const wrong = await plug({ password: 'wrong' });
    assert.equal(wrong.up, false);
    assert.equal(wrong.lastRefusal, 401);
    assert.match(text(wrong), /password/i);
    for (const status of [403, 404]) {
      sw.refuse = status;
      const phone = await plug();
      sw.refuse = null;
      assert.equal(phone.up, false);
      assert.equal(phone.lastRefusal, status);
      assert.ok(phone.said.some((e) => e.result === 'problem' && e.advice && e.sip.includes(String(status))), text(phone));
    }
    sw.silent = true;
    const quiet = await plug();
    sw.silent = false;
    assert.equal(quiet.up, false);
    assert.match(text(quiet), /did not answer/);
  });

  test('its lamps and voicemail light follow the switch', async () => {
    const phone = await plug({}, { lamps: [{ position: 2, label: 'Ada', target: '2001' }] });
    await until('both subscriptions', () => sw.subs.some((s) => s.target === '2001') && sw.subs.some((s) => s.event.startsWith('message-summary')));
    const dialog = (state) => `<?xml version="1.0"?><dialog-info xmlns="urn:ietf:params:xml:ns:dialog-info" version="1" state="full" entity="sip:2001@x">${state ? `<dialog id="1"><state>${state}</state></dialog>` : ''}</dialog-info>`;
    for (const [state, lamp] of [['early', 'ringing'], ['confirmed', 'busy'], ['terminated', 'off']]) {
      sw.notify('dialog', '2001', 'application/dialog-info+xml', dialog(state));
      await until(`the lamp to go ${lamp}`, () => phone.snapshot().lamps[0].state === lamp);
    }
    sw.notify('message-summary', null, 'application/simple-message-summary', 'Messages-Waiting: yes\r\nVoice-Message: 3/0 (0/0)\r\n');
    await until('the voicemail light', () => phone.snapshot().voicemail.waiting);
    assert.equal(phone.snapshot().voicemail.messages, 3);
    sw.notify('message-summary', null, 'application/simple-message-summary', 'Messages-Waiting: no\r\n');
    await until('the light to go out', () => !phone.snapshot().voicemail.waiting);
    await phone.stop();
  });

  for (const srtp of [false, true]) {
    test(`rings, answers and hears ${srtp ? 'encrypted ' : ''}sound both ways`, async () => {
      const phone = await plug({ srtp: srtp ? 'required' : 'off' });
      const call = await sw.ring('desk', { srtp });
      const [ringing] = phone.snapshot().calls;
      assert.deepEqual([ringing.state, ringing.name, ringing.number], ['ringing', 'Ada', '2001']);
      await phone.answer(ringing.id);
      assert.equal((await call.answer).status, 200);
      await until('sound both ways', () => call.packets > 10 && phone.snapshot().calls[0].heard === 'sound');
      assert.equal(phone.snapshot().calls[0].secure, srtp);
      call.hangup();
      await until('the hang-up', () => phone.snapshot().calls[0].state === 'ended');
      await phone.stop();
    });
  }

  test('refuses what its file cannot take, with 488', async () => {
    const phone = await plug({ srtp: 'required' });
    const call = await sw.ring('desk');
    assert.equal((await call.answer).status, 488);
    assert.match(text(phone), /insists on encrypted/);
    await phone.stop();
  });

  test('a caller who gives up stops it ringing', async () => {
    const phone = await plug();
    const call = await sw.ring('desk');
    call.cancel();
    assert.equal((await call.answer).status, 487);
    await until('the end of it', () => phone.snapshot().calls[0].state === 'ended');
    await phone.stop();
  });

  test('answers a page by itself when its maker would', async () => {
    const phone = await plug({}, { autoAnswer: (get) => (get('alert-info').length ? { answer: true, known: true, why: 'A page.' } : null) });
    const call = await sw.ring('desk', { headers: [['Alert-Info', '<http://x>;info=alert-autoanswer']] });
    assert.equal((await call.answer).status, 200);
    await phone.stop();
  });

  test('places a call and hears what comes back', async () => {
    const phone = await plug();
    await phone.dial('2002');
    await until('sound', () => phone.snapshot().calls[0].heard === 'sound');
    const bye = sw.next((m) => m.method === 'BYE');
    await phone.hangup(phone.snapshot().calls[0].id);
    await bye;
    await phone.stop();
  });

  test('never registers beside a real phone, and steps aside when one comes back', async () => {
    const real = new Map([['sip:desk@10.0.0.9:5060', {}]]);
    sw.contacts.set('desk', new Map(real));
    const late = await plug({}, { guard: true });
    assert.equal(late.up, false);
    assert.deepEqual([...sw.contacts.get('desk').keys()], [...real.keys()]);
    assert.match(text(late), /real/);

    sw.contacts.set('desk', new Map());
    const first = await plug({}, { guard: true });
    assert.ok(first.up, text(first));
    sw.contacts.get('desk').set('sip:desk@10.0.0.9:5060', {});
    await until('it to step aside', () => first.why);
    assert.deepEqual([...sw.contacts.get('desk').keys()], [...real.keys()]);
    sw.contacts.set('desk', new Map());
  });
});

describe('over TLS', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sip-phone-tls-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Made on the spot, so that no key is kept in the repository.
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=pbx.example.test',
    '-addext', 'subjectAltName=DNS:pbx.example.test', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')]);

  test('a certificate for another name, or from nobody known, stops it and says so', { skip: made.status !== 0 && 'openssl is not here' }, async () => {
    const cert = fs.readFileSync(path.join(dir, 'cert.pem'));
    let bytes = 0;
    const server = tls.createServer({ key: fs.readFileSync(path.join(dir, 'key.pem')), cert }, (s) => s.on('data', (d) => { bytes += d.length; }).on('error', () => {}));
    server.on('tlsClientError', () => {});
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    const attempt = async (name, ca) => {
      const phone = new SipPhone({
        account: { user: 'desk', auth_user: 'desk', password: 'x', display_name: '', server: name, port, transport: 'tls', srtp: 'required', codecs: ['ulaw'] },
        target: { host: '127.0.0.1', port }, ca, timing: TIMING,
      });
      const said = [];
      phone.on('log', (e) => said.push(e.text));
      assert.equal(await phone.start(), false);
      await phone.stop();
      return said.join('\n');
    };
    assert.match(await attempt('other.example.test', cert), /certificate is for pbx\.example\.test, and the phone was told to connect to other\.example\.test/);
    assert.match(await attempt('pbx.example.test', null), /signed by itself/);
    assert.equal(bytes, 0, 'nothing is sent to a switch that has not proved who it is');
    server.close();
  });

  test('a fault that is not about a certificate is not called one', () => {
    assert.ok(!explainTls({ code: 'ECONNREFUSED' }, 'x'));
  });
});
