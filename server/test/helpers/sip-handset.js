import dgram from 'node:dgram';
import { answerChallenge, formatMessage, header, headersNamed, parseChallenge, parseMessage, token } from '../../src/lib/sip-message.js';

/**
 * A handset, or any other program holding a SIP password, for the suites that
 * ring a real switch. `shows` is the caller's name, whatever is in it, and
 * `speaks` the codecs it offers, first choice first.
 *
 * It does what the portal's own virtual phone never would, which is the point:
 * answers a ring with "try this number instead", and dials whatever it is told
 * to. UDP on 127.0.0.1 only, so it reaches a switch on this machine and
 * nothing else.
 *
 *   sipHandset({ port, user, password, reply })
 *     reply(message)   -> { status, reason, contact?, body? } for a call that comes in
 *     .register(from)  -> the final status
 *     .dial(number, headers) -> { status, seen, call } once it is refused, or answered;
 *                         `headers` are [name, value] pairs to send with it
 *     .rung            -> what it was sent an INVITE for, and .invites the whole of each
 *     .cancelled       -> which of those the caller then gave up on
 *     .hungUp          -> { id, at } of each call the switch ended
 *     .on(invite)      -> the call one of .invites brought, once it was answered
 *     .taken           -> the calls it answered, each as `call` below
 *     .serve(port)     -> the switch is on this port; for a handset made before it was
 *
 * A reply of 180 leaves a call ringing until the switch cancels it.
 * `call` is there when the call was answered: .transfer(number) sends the
 * other end somewhere else, as a Transfer key does, .handTo(call) and
 * .join(call) put it on another call of this handset's and drop out of both,
 * .hold() puts it on hold, .press('1001#') types on
 * the keypad, .talk(seconds) makes a noise into it, and .bye() hangs up. .ended says the switch hung up first.
 */

const SPOKEN = { ulaw: [0, 'PCMU/8000'], alaw: [8, 'PCMA/8000'], g722: [9, 'G722/8000'], opus: [107, 'opus/48000/2'] };

/** Enough of an SDP body for the switch to call it a phone call. */
export const sdp = (address, speaks = ['ulaw']) => [
  'v=0', `o=- 1 1 IN IP4 ${address}`, 's=-', `c=IN IP4 ${address}`, 't=0 0',
  `m=audio 40000 RTP/AVP ${speaks.map((c) => SPOKEN[c][0]).join(' ')}`, ...speaks.map((c) => `a=rtpmap:${SPOKEN[c].join(' ')}`), '',
].join('\r\n');

export async function sipHandset({ port, user = 'carrier', password = '', shows = '', speaks = ['ulaw'], domain = '127.0.0.1', address = '127.0.0.1', reply = () => ({ status: 486, reason: 'Busy Here' }) }) {
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve) => socket.bind(0, address, resolve));
  const mine = socket.address().port;
  const contact = `<sip:${user}@${address}:${mine}>`;
  const waiting = new Map();
  const ringing = new Map();
  const over = new Set();
  const state = { port: mine, rung: [], invites: [], cancelled: [], taken: [], hungUp: [] };

  const send = (text, to = { port, address: '127.0.0.1' }) => socket.send(text, to.port, to.address);
  const request = (method, uri, id, n, to, extra = [], body = '') => send(formatMessage(`${method} ${uri} SIP/2.0`, [
    ['Via', `SIP/2.0/UDP ${address}:${mine};branch=z9hG4bK${token()};rport`], ['Max-Forwards', '70'],
    ['From', `${shows ? `"${shows.replace(/[\\"]/g, '\\$&')}" ` : ''}<sip:${user}@${domain}>;tag=${id.slice(0, 8)}`], ['To', to], ['Call-ID', id], ['CSeq', `${n} ${method}`], ['Contact', contact], ...extra,
  ], body));

  const respond = (m, answer, from) => {
    const to = header(m, 'to');
    send(formatMessage(`SIP/2.0 ${answer.status} ${answer.reason}`, [
      ...headersNamed(m, 'via').map((v) => ['Via', v]), ['From', header(m, 'from')],
      ['To', /;tag=/.test(to) ? to : `${to};tag=${header(m, 'call-id').slice(0, 8)}`], ['Call-ID', header(m, 'call-id')], ['CSeq', header(m, 'cseq')],
      ...(answer.contact ? [['Contact', answer.contact]] : answer.body ? [['Contact', contact], ['Content-Type', 'application/sdp']] : []),
    ], answer.body), from);
  };

  socket.on('message', (raw, from) => {
    const m = parseMessage(raw);
    if (!m) return;
    if (!m.method) return void waiting.get(header(m, 'call-id'))?.(m);
    if (m.method === 'ACK') return;
    if (m.method === 'BYE') {
      over.add(header(m, 'call-id'));
      state.hungUp.push({ id: header(m, 'call-id'), at: Date.now() });
    }
    let answer = { status: 200, reason: 'OK' };
    if (m.method === 'INVITE') {
      state.rung.push(m.uri);
      state.invites.push(m);
      answer = reply(m);
    }
    respond(m, answer, from);
    // The same tag respond() gave, so what is asked later is within that call.
    if (m.method === 'INVITE' && answer.status === 200) {
      state.taken.push(answered({ id: header(m, 'call-id'), body: m.body, n: 1, to: header(m, 'from'), uri: /<([^>]+)>/.exec(header(m, 'contact'))?.[1] }));
    }
    if (m.method === 'INVITE' && answer.status < 200) ringing.set(header(m, 'call-id'), m);
    const given = m.method === 'CANCEL' && ringing.get(header(m, 'call-id'));
    if (given) {
      ringing.delete(header(m, 'call-id'));
      state.cancelled.push(given.uri);
      respond(given, { status: 487, reason: 'Request Terminated' }, from);
    }
  });

  /** One request, signed when it is asked to be, until its final answer. */
  const ask = (method, uri, extra = [], body = '', within = null) => new Promise((resolve, reject) => {
    const id = within?.id ?? token();
    const seen = [];
    const to = within?.to ?? `<${uri}>`;
    let n = within ? within.n + 1 : 1;
    const first = n;
    const finish = (status, m) => {
      clearTimeout(timer);
      waiting.delete(id);
      if (within) within.n = n;
      resolve({ status, seen, ...(method === 'INVITE' && status === 200 ? { call: answered({ id, body: m.body, n, to: header(m, 'to'), uri: /<([^>]+)>/.exec(header(m, 'contact'))?.[1] ?? uri }) } : {}) });
    };
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`${method} ${uri}: no final answer, only ${seen.join(' ') || 'silence'}`));
    }, 15_000);
    waiting.set(id, (m) => {
      if (!header(m, 'cseq').endsWith(method) || parseInt(header(m, 'cseq'), 10) !== n) return;
      seen.push(m.status);
      if (m.status < 200) return;
      if (method === 'INVITE') request('ACK', uri, id, n, header(m, 'to'));
      if (m.status !== 401 || n > first) return void finish(m.status, m);
      n += 1;
      const signed = answerChallenge({ challenge: parseChallenge(header(m, 'www-authenticate')), method, uri, user, password });
      request(method, uri, id, n, to, [...extra, ['Authorization', signed]], body);
    });
    request(method, uri, id, n, to, extra, body);
  });

  const answered = (dialog) => ({
    dialog,
    handTo: async ({ dialog: other }) => {
      const replaces = `${other.id};to-tag=${/;tag=([^;>\s]+)/.exec(other.to)[1]};from-tag=${other.id.slice(0, 8)}`;
      return (await ask('REFER', dialog.uri, [['Refer-To', `<${other.uri}?Replaces=${encodeURIComponent(replaces)}>`], ['Referred-By', contact]], '', dialog)).status;
    },
    hold: async () => (await ask('INVITE', dialog.uri, [['Content-Type', 'application/sdp']], `${sdp(address, speaks)}a=sendonly\r\n`, dialog)).status,
    transfer: async (number) => (await ask('REFER', dialog.uri, [['Refer-To', `<sip:${number}@${domain}>`]], '', dialog)).status,
    join: async (other) => (await ask('REFER', dialog.uri, [['Refer-To', `<sip:${user}@${domain}?Replaces=${encodeURIComponent(other.replaces)}>`]], '', dialog)).status,
    replaces: `${dialog.id};to-tag=${/;tag=([^;>]+)/.exec(dialog.to)?.[1]};from-tag=${dialog.id.slice(0, 8)}`,
    press: async (keys, gap = 60) => {
      for (const key of String(keys)) {
        await ask('INFO', dialog.uri, [['Content-Type', 'application/dtmf-relay']], `Signal=${key}\r\nDuration=100\r\n`, dialog);
        await new Promise((r) => setTimeout(r, gap));
      }
    },
    // Real audio, at the pace a phone sends it: what voicemail keeps, and what
    // it throws away as silence, are decided by it.
    talk: async (seconds) => {
      const to = /^m=audio (\d+)/m.exec(dialog.body)?.[1];
      const sound = dgram.createSocket('udp4');
      const packet = Buffer.alloc(172);
      packet[0] = 0x80;
      for (let i = 0; i < seconds * 50; i++) {
        packet.writeUInt16BE(i, 2);
        packet.writeUInt32BE(i * 160, 4);
        for (let b = 12; b < 172; b++) packet[b] = Math.floor(b / 8) % 2 ? 0x10 : 0x90;
        sound.send(packet, Number(to), '127.0.0.1');
        await new Promise((r) => setTimeout(r, 20));
      }
      sound.close();
    },
    bye: async () => (await ask('BYE', dialog.uri, [], '', dialog)).status,
    /** What the switch answered it may speak, first choice first. */
    spoken: [...String(dialog.body ?? '').matchAll(/^a=rtpmap:\d+ ([A-Za-z0-9]+)\//gm)].map((m) => m[1].toLowerCase()).filter((c) => c !== 'telephone'),
    get ended() {
      return over.has(dialog.id);
    },
  });

  // Nothing signs in a second time, so once has to outlast the longest suite on a busy machine.
  state.register = async () => (await ask('REGISTER', `sip:${domain}`, [['Expires', '1800']])).status;
  state.dial = (number, headers = []) => ask('INVITE', `sip:${number}@${domain}`, [...headers, ['Content-Type', 'application/sdp']], sdp(address, speaks));
  // The call that `m`, one of .invites, brought in and `reply` answered.
  state.on = (m) => answered({ id: header(m, 'call-id'), body: m.body, n: 1, to: header(m, 'from'), uri: /<([^>]+)>/.exec(header(m, 'contact'))?.[1] });
  // Where the switch turned out to be, for one made before it was started.
  state.serve = (at) => { port = at; };
  state.close = () => socket.close();
  return state;
}
