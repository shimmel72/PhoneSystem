import dgram from 'node:dgram';
import { createHash } from 'node:crypto';
import { SrtpStream, newKey } from '../../src/lib/srtp.js';
import { toneFrame, encode } from '../../src/lib/phone-audio.js';
import { formatMessage, formatSdp, header, headersNamed, param, parseMessage, parseSdp, token } from '../../src/lib/sip-message.js';

/**
 * A SIP switch small enough to read, for the suites about virtual phones.
 *
 * It registers phones by digest, lists who is registered, answers
 * subscriptions, rings a phone with sound, and takes a call. Everything that
 * reaches it is kept in `seen`, which is how a test says that a number was
 * never dialled: not that it was refused, but that no packet came.
 */

const md5 = (s) => createHash('md5').update(s).digest('hex');

export async function sipSwitch({ users = {} } = {}) {
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  const seen = [];
  const contacts = new Map(); // user -> Map(contact uri -> { address })
  const subs = [];
  const nonce = token();
  const waiting = [];
  const rtps = new Set();
  const state = {
    port, seen, contacts, subs,
    /** Set to a status to have every REGISTER refused with it. */
    refuse: null,
    /** Set to stop answering at all. */
    silent: false,
    methods: () => seen.map((m) => m.method).filter(Boolean),
  };

  const send = (text, to) => socket.send(text, to.port, to.address);
  const answer = (m, from, status, extra = [], body = '') => {
    const to = header(m, 'to');
    send(formatMessage(`SIP/2.0 ${status} ${{ 200: 'OK', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found' }[status] ?? 'Answer'}`, [
      ...headersNamed(m, 'via').map((v) => ['Via', v]),
      ['From', header(m, 'from')],
      ['To', /;tag=/.test(to) ? to : `${to};tag=${token(4)}`],
      ['Call-ID', header(m, 'call-id')],
      ['CSeq', header(m, 'cseq')],
      ...extra,
    ], body), from);
  };

  /** Whoever signed this, by the RFC's arithmetic and not the phone's own code. */
  const signedBy = (m) => {
    const auth = header(m, 'authorization');
    const get = (name) => new RegExp(`(?:^|[\\s,])${name}="?([^",]+)"?`, 'i').exec(auth)?.[1] ?? '';
    const user = get('username');
    if (!auth || users[user] === undefined) return null;
    const expected = md5([md5(`${user}:test:${users[user]}`), nonce, get('nc'), get('cnonce'), 'auth', md5(`${m.method}:${get('uri')}`)].join(':'));
    return get('response') === expected ? user : null;
  };
  const challenge = (m, from) => answer(m, from, 401, [['WWW-Authenticate', `Digest realm="test", nonce="${nonce}", algorithm=MD5, qop="auth"`]]);

  socket.on('message', (raw, from) => {
    const m = parseMessage(raw);
    if (!m) return;
    seen.push(m);
    for (const w of [...waiting]) if (w.match(m)) { waiting.splice(waiting.indexOf(w), 1); w.resolve(m); }
    if (state.silent || !m.method || m.method === 'ACK') return;
    if (m.method === 'OPTIONS') return void answer(m, from, 200);
    if (m.method === 'BYE' || m.method === 'CANCEL') return void answer(m, from, 200);
    if (m.method === 'REGISTER' && state.refuse) return void answer(m, from, state.refuse);
    const user = signedBy(m);
    if (!user) return void challenge(m, from);

    if (m.method === 'REGISTER') {
      const held = contacts.get(user) ?? contacts.set(user, new Map()).get(user);
      const contact = header(m, 'contact');
      const uri = /<([^>]+)>/.exec(contact)?.[1];
      const expires = Number(param(contact, 'expires') || header(m, 'expires') || 0);
      if (uri && expires) held.set(uri, { address: from });
      else if (uri) held.delete(uri);
      return void answer(m, from, 200, [...held.keys()].map((u) => ['Contact', `<${u}>;expires=${expires || 60}`]));
    }
    if (m.method === 'SUBSCRIBE') {
      const tag = token(4);
      const to = `${header(m, 'to')};tag=${tag}`;
      const target = /sip:([^@>]+)/.exec(header(m, 'to'))?.[1];
      m.headers = m.headers.map(([n, v]) => (n === 'to' ? [n, to] : [n, v]));
      answer(m, from, 200, [['Expires', header(m, 'expires') || '300'], ['Contact', `<sip:switch@127.0.0.1:${port}>`]]);
      if (header(m, 'expires') !== '0') subs.push({ target, event: header(m, 'event'), to, from: header(m, 'from'), id: header(m, 'call-id'), contact: /<([^>]+)>/.exec(header(m, 'contact'))[1], address: from, n: 1 });
      return undefined;
    }
    if (m.method === 'INVITE') {
      const offer = parseSdp(m.body);
      const rtp = dgram.createSocket('udp4');
      rtps.add(rtp);
      // Everything it says comes straight back.
      rtp.on('message', (p, at) => rtp.send(p, at.port, at.address));
      return void rtp.bind(0, '127.0.0.1', () => answer(m, from, 200, [['Contact', `<sip:switch@127.0.0.1:${port}>`], ['Content-Type', 'application/sdp']], formatSdp({ address: '127.0.0.1', port: rtp.address().port, codecs: [offer.codecs[0]] })));
    }
    return undefined;
  });

  /** The next message that fits, or one already here. */
  state.next = (match, ms = 4000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the phone never sent it. It sent: ${state.methods().join(' ') || 'nothing'}`)), ms);
    waiting.push({ match, resolve: (m) => { clearTimeout(timer); resolve(m); } });
  });

  /** Tells the phone about a line it watches, or about its voicemail. */
  state.notify = (event, target, type, body) => {
    const sub = subs.findLast((s) => s.event.startsWith(event) && (!target || s.target === target));
    if (!sub) throw new Error(`nobody subscribed to ${event} ${target ?? ''}`);
    send(formatMessage(`NOTIFY ${sub.contact} SIP/2.0`, [
      ['Via', `SIP/2.0/UDP 127.0.0.1:${port};branch=z9hG4bK${token()}`], ['Max-Forwards', '70'],
      ['From', sub.to], ['To', sub.from], ['Call-ID', sub.id], ['CSeq', `${sub.n++} NOTIFY`],
      ['Contact', `<sip:switch@127.0.0.1:${port}>`], ['Event', sub.event], ['Subscription-State', 'active;expires=300'], ['Content-Type', type],
    ], body), sub.address);
  };

  /**
   * Rings a registered phone, with a tone once it answers.
   * @returns { answer, hangup, heard, status } -- `answer` is the final reply
   */
  state.ring = async (user, { codecs = ['ulaw'], srtp = false, name = 'Ada', number = '2001', headers = [] } = {}) => {
    const [uri, { address }] = [...contacts.get(user)][0];
    const rtp = dgram.createSocket('udp4');
    rtps.add(rtp);
    await new Promise((resolve) => rtp.bind(0, '127.0.0.1', resolve));
    const mine = { tag: 1, suite: 'AES_CM_128_HMAC_SHA1_80', key: newKey() };
    const id = token();
    const tag = token(4);
    const from = `"${name}" <sip:${number}@127.0.0.1>;tag=${tag}`;
    const branch = `z9hG4bK${token()}`;
    const request = (method, to, n, extra = [], body = '', via = `z9hG4bK${token()}`) => send(formatMessage(`${method} ${uri} SIP/2.0`, [
      ['Via', `SIP/2.0/UDP 127.0.0.1:${port};branch=${via}`], ['Max-Forwards', '70'], ['From', from], ['To', to], ['Call-ID', id], ['CSeq', `${n} ${method}`],
      ['Contact', `<sip:switch@127.0.0.1:${port}>`], ...extra,
    ], body), address);
    const replies = (status) => (m) => header(m, 'call-id') === id && /INVITE/.test(header(m, 'cseq')) && status(m.status);
    const final = state.next(replies((s) => s >= 200), 8000);
    const ringing = state.next(replies((s) => s >= 180), 4000);
    request('INVITE', `<${uri}>`, 1, [...headers, ['Content-Type', 'application/sdp']], formatSdp({ address: '127.0.0.1', port: rtp.address().port, codecs, crypto: srtp ? mine : null }), branch);
    await ringing;
    const call = { heard: 0, packets: 0 };
    call.answer = final.then((m) => {
      request('ACK', header(m, 'to'), 1, [], '', m.status === 200 ? undefined : branch);
      call.to = header(m, 'to');
      if (m.status !== 200) return m;
      const theirs = parseSdp(m.body);
      call.sdp = theirs;
      const out = srtp ? new SrtpStream(mine) : null;
      const back = srtp ? new SrtpStream(theirs.crypto[0]) : null;
      rtp.on('message', (p) => {
        const plain = back ? back.unprotect(p) : p;
        if (plain) call.packets += 1;
      });
      let n = 0;
      const timer = setInterval(() => {
        const head = Buffer.alloc(12);
        head[0] = 0x80;
        head[1] = theirs.codecs[0].pt;
        head.writeUInt16BE(n & 0xffff, 2);
        head.writeUInt32BE(n * 160, 4);
        head.writeUInt32BE(77, 8);
        const packet = Buffer.concat([head, encode(theirs.codecs[0].name, toneFrame(n))]);
        rtp.send(out ? out.protect(packet) : packet, theirs.port, '127.0.0.1');
        n += 1;
      }, 20);
      rtp.on('close', () => clearInterval(timer));
      return m;
    });
    call.cancel = () => request('CANCEL', `<${uri}>`, 1, [], '', branch);
    call.hangup = () => request('BYE', call.to, 2);
    return call;
  };

  state.close = () => {
    for (const r of rtps) try { r.close(); } catch { /* closed already */ }
    socket.close();
  };
  return state;
}
