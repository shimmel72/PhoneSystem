import dgram from 'node:dgram';
import { answerChallenge, formatMessage, header, headersNamed, parseChallenge, parseMessage, token } from '../../src/lib/sip-message.js';

/**
 * A handset, or any other program holding a SIP password, for the suites that
 * ring a real switch.
 *
 * It does what the portal's own virtual phone never would, which is the point:
 * answers a ring with "try this number instead", and dials whatever it is told
 * to. UDP on 127.0.0.1 only, so it reaches a switch on this machine and
 * nothing else.
 *
 *   sipHandset({ port, user, password, reply })
 *     reply(message)   -> { status, reason, contact? } for a call that comes in
 *     .register(from)  -> the final status
 *     .dial(number)    -> { status, seen } once it is refused, or answered
 *     .rung            -> what it was sent an INVITE for
 */
export async function sipHandset({ port, user = 'carrier', password = '', domain = '127.0.0.1', address = '127.0.0.1', reply = () => ({ status: 486, reason: 'Busy Here' }) }) {
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve) => socket.bind(0, address, resolve));
  const mine = socket.address().port;
  const contact = `<sip:${user}@${address}:${mine}>`;
  const waiting = new Map();
  const state = { port: mine, rung: [] };

  const send = (text, to = { port, address: '127.0.0.1' }) => socket.send(text, to.port, to.address);
  const request = (method, uri, id, n, to, extra = [], body = '') => send(formatMessage(`${method} ${uri} SIP/2.0`, [
    ['Via', `SIP/2.0/UDP ${address}:${mine};branch=z9hG4bK${token()};rport`], ['Max-Forwards', '70'],
    ['From', `<sip:${user}@${domain}>;tag=${id.slice(0, 8)}`], ['To', to], ['Call-ID', id], ['CSeq', `${n} ${method}`], ['Contact', contact], ...extra,
  ], body));

  socket.on('message', (raw, from) => {
    const m = parseMessage(raw);
    if (!m) return;
    if (!m.method) return void waiting.get(header(m, 'call-id'))?.(m);
    if (m.method === 'ACK') return;
    let answer = { status: 200, reason: 'OK' };
    if (m.method === 'INVITE') {
      state.rung.push(m.uri);
      answer = reply(m);
    }
    const to = header(m, 'to');
    send(formatMessage(`SIP/2.0 ${answer.status} ${answer.reason}`, [
      ...headersNamed(m, 'via').map((v) => ['Via', v]), ['From', header(m, 'from')],
      ['To', /;tag=/.test(to) ? to : `${to};tag=${token(4)}`], ['Call-ID', header(m, 'call-id')], ['CSeq', header(m, 'cseq')],
      ...(answer.contact ? [['Contact', answer.contact]] : []),
    ]), from);
  });

  /** One request, signed when it is asked to be, until its final answer. */
  const ask = (method, uri, extra = [], body = '') => new Promise((resolve, reject) => {
    const id = token();
    const seen = [];
    const to = `<${uri}>`;
    let n = 1;
    const finish = (status) => {
      clearTimeout(timer);
      waiting.delete(id);
      resolve({ status, seen });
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
      if (m.status !== 401 || n > 1) return void finish(m.status);
      n += 1;
      const signed = answerChallenge({ challenge: parseChallenge(header(m, 'www-authenticate')), method, uri, user, password });
      request(method, uri, id, n, to, [...extra, ['Authorization', signed]], body);
    });
    request(method, uri, id, n, to, extra, body);
  });

  state.register = async () => (await ask('REGISTER', `sip:${domain}`, [['Expires', '120']])).status;
  state.dial = (number) => ask('INVITE', `sip:${number}@${domain}`, [['Content-Type', 'application/sdp']], [
    'v=0', `o=- 1 1 IN IP4 ${address}`, 's=-', `c=IN IP4 ${address}`, 't=0 0', 'm=audio 40000 RTP/AVP 0', 'a=rtpmap:0 PCMU/8000', '',
  ].join('\r\n'));
  state.close = () => socket.close();
  return state;
}
