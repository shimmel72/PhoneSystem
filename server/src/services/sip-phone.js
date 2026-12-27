import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import tls from 'node:tls';
import { randomInt } from 'node:crypto';
import {
  answerChallenge, cseq, formatMessage, formatSdp, header, headersNamed, nameAddr, param, parseChallenge, parseMessage,
  parseSdp, token,
} from '../lib/sip-message.js';
import { SUITES, SrtpStream, newKey, payloadStart } from '../lib/srtp.js';
import { FRAME, SILENCE, SPEAKS, decode, encode, isOwnTone, loudness, toneFrame } from '../lib/phone-audio.js';

/**
 * A SIP phone with no handset: the live half of the virtual phone.
 *
 * It is told what its file said -- who it is, where it registers, over what,
 * with which codecs and which encryption -- and does what a phone holding that
 * file does: registers, keeps the registration, watches its lamps, rings,
 * answers, makes a sound and listens for one.
 *
 * It decides nothing about whether it *should*. Which address it may talk to,
 * whether a real phone is already there and which numbers may be dialled are
 * decided by services/test-phones.js, which is the only thing that makes one
 * besides the platform's own test calls (services/probe-call.js).
 * Two rules are here all the same, because they are about what is on the wire:
 *
 *   it sends to `target` and nowhere else. A host in a file, in a redirect or
 *   in a Contact header is never a place this connects to;
 *
 *   with `guard` set it asks the switch who is registered before every
 *   REGISTER, and stops for good the moment that is anybody else. The switch
 *   keeps a limited number of registrations a device and drops the oldest, so
 *   registering "as well" is how a real phone gets knocked off its line.
 *
 * Events: `log` ({ result, text, sip, advice }), `change` (anything shown on
 * the page), `end` (the reason, once, when it has finished).
 */

/** Everything timed, in one place, so a test can run it at a hundred times the speed. */
export const TIMING = {
  retry: 500, // first resend of an unanswered request over UDP, doubling
  giveUp: 8000, // how long a request waits for its answer
  expires: 120, // seconds a registration lasts: short, so one left behind by a crash is soon gone
  lampExpires: 300,
  watch: 20_000, // how often to look for a real phone turning up
  stop: 2500, // how long to spend saying goodbye
};

const DESCRIBE = { ulaw: 'G.711u', alaw: 'G.711a', g722: 'G.722', opus: 'Opus', g729: 'G.729', g726: 'G.726', ilbc: 'iLBC' };
const describe = (name) => DESCRIBE[name] ?? name;

/**
 * What a phone with this file does with an offered call.
 *
 * `{ codec, pt, crypto, would }` or `{ refuse, advice }`. `would` is the codec
 * the real phone would have used, where that is not one this can speak.
 */
export function chooseMedia(offer, account) {
  if (!offer) return { refuse: 'The call came with no audio in it.', advice: 'Nothing to change on the phone.' };
  const insisted = /SAVP/.test(offer.proto);
  const usable = offer.crypto.find((c) => SUITES[c.suite]);
  const srtp = account.srtp ?? 'off';
  if (srtp === 'off' && insisted) {
    return {
      refuse: 'The switch will only send encrypted sound to this phone, and the phone’s file leaves encryption off.',
      advice: 'Turn encrypted audio on in the template, or restore the template this release ships.',
    };
  }
  if (srtp === 'required' && !usable) {
    return {
      refuse: 'The phone’s file insists on encrypted sound, and the switch offered it plain.',
      advice: 'Move the device to TLS so the switch encrypts it too, or let the template follow the device’s transport.',
    };
  }
  if (insisted && !usable) {
    return { refuse: 'The switch offered an encryption this phone does not have.', advice: 'Nothing to change on the phone.' };
  }
  const common = offer.codecs.filter((c) => account.codecs.includes(c.name));
  if (!common.length) {
    return {
      refuse: `The phone and the switch have no codec in common. The switch offered ${offer.codecs.map((c) => describe(c.name)).join(', ') || 'none'}; `
        + `the phone’s file has ${account.codecs.map(describe).join(', ') || 'none'}.`,
      advice: 'Set the device’s codecs on the Devices page so that at least G.711 is in both.',
    };
  }
  const spoken = common.find((c) => SPEAKS.includes(c.name)) ?? common[0];
  return { codec: spoken.name, pt: spoken.pt, crypto: srtp === 'off' ? null : usable ?? null, would: common[0].name };
}

/** Why a certificate was refused, in words, or null for a fault that is not about one. */
export function explainTls(err, server) {
  const code = String(err?.code ?? '');
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
    const names = String(err.cert?.subjectaltname ?? '').replace(/(?:DNS|IP Address):/g, '') || err.cert?.subject?.CN || 'another name';
    return {
      text: `The switch’s certificate is for ${names}, and the phone was told to connect to ${server}. A phone that checks the name hangs up here.`,
      advice: `Give the switch a certificate for ${server}, or set SIP_REGISTRAR_HOST to a name the certificate covers.`,
    };
  }
  if (code === 'CERT_HAS_EXPIRED') {
    return { text: 'The switch’s certificate has expired.', advice: 'Renew it, then restart Asterisk: it only reads a new certificate for phones when it starts.' };
  }
  if (code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'UNABLE_TO_GET_ISSUER_CERT' || code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY') {
    return {
      text: 'The switch’s certificate cannot be traced back to an authority phones trust. Usually the file is missing the middle certificate.',
      advice: 'Point cert_file in the switch’s TLS transport at the full chain (fullchain.pem), then restart Asterisk.',
    };
  }
  if (/SELF_SIGNED|DEPTH_ZERO/.test(code)) {
    return { text: 'The switch’s certificate was signed by itself, so a phone that checks certificates will not connect.', advice: 'Use a certificate from a public authority, such as Let’s Encrypt.' };
  }
  if (/^(ERR_SSL|EPROTO|ERR_TLS)/.test(code)) {
    return { text: `The secure connection could not be set up (${code}).`, advice: 'Check that the switch’s TLS port is the one the phone was given, and that it allows TLS 1.2.' };
  }
  return null;
}

/** What a refusal to register means and what to do about it. */
function explainRegister(status, reason) {
  const sip = `${status} ${reason}`.trim();
  if (status === 401 || status === 407 || status === 403) {
    return {
      sip,
      text: 'The switch did not accept the phone’s user name and password.',
      advice: 'The password in the phone’s file is not the one the switch has. If the template has a password typed into it, put {{sip_password}} back; '
        + 'otherwise press Apply changes to the switch and try again.',
    };
  }
  if (status === 404) {
    return { sip, text: 'The switch does not know this phone.', advice: 'Press Apply changes to the switch, wait a minute and try again.' };
  }
  return { sip, text: 'The switch refused the registration.', advice: 'Look for this phone’s user name in the switch’s log at the time shown here.' };
}

/* ------------------------------------------------------------ the wire -- */

/** One connection to the switch, over any of the three transports. */
class Wire extends EventEmitter {
  constructor({ transport, host, port, server, ca }) {
    super();
    Object.assign(this, { transport, host, port, server, ca, buffer: Buffer.alloc(0), closed: false });
  }

  open(timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.close();
        reject(Object.assign(new Error('no answer'), { code: 'ETIMEDOUT' }));
      }, timeoutMs);
      const settle = (fn) => (value) => {
        clearTimeout(timer);
        fn(value);
      };
      const ready = settle(() => {
        const at = this.socket.address();
        this.localAddress = this.transport === 'udp' ? at.address : this.socket.localAddress;
        this.localPort = this.transport === 'udp' ? at.port : this.socket.localPort;
        resolve();
      });
      const failed = settle((err) => {
        reject(err);
        this.close();
      });
      if (this.transport === 'udp') {
        this.socket = dgram.createSocket(net.isIPv6(this.host) ? 'udp6' : 'udp4');
        // Connected, so the system drops anything that is not from the switch
        // and says so at once when nothing is listening there.
        this.socket.on('connect', ready);
        this.socket.on('message', (m) => this.emit('message', m));
        this.socket.on('error', (err) => {
          failed(err);
          this.emit('fault', err);
        });
        this.socket.connect(this.port, this.host);
        return;
      }
      this.socket = this.transport === 'tls'
        ? tls.connect({
          host: this.host,
          port: this.port,
          // Checked against the name in the phone's file, wherever this
          // actually connects: that is the name the phone would check.
          ...(net.isIP(this.server) ? {} : { servername: this.server }),
          checkServerIdentity: (_name, cert) => tls.checkServerIdentity(this.server, cert),
          minVersion: 'TLSv1.2',
          ...(this.ca ? { ca: this.ca } : {}),
        })
        : net.connect({ host: this.host, port: this.port });
      this.socket.on(this.transport === 'tls' ? 'secureConnect' : 'connect', ready);
      this.socket.on('data', (d) => this.#read(d));
      this.socket.on('error', (err) => {
        failed(err);
        this.emit('fault', err);
      });
      this.socket.on('close', () => {
        failed(Object.assign(new Error('closed'), { code: 'ECONNRESET' }));
        if (!this.closed) this.emit('fault', Object.assign(new Error('closed'), { code: 'ECONNRESET' }));
      });
    });
  }

  #read(data) {
    this.buffer = Buffer.concat([this.buffer, data]);
    // Nothing the switch sends a phone is anywhere near this long.
    if (this.buffer.length > 262_144) {
      this.emit('fault', new Error('The switch sent something that is not SIP.'));
      this.close();
      return;
    }
    for (;;) {
      let skip = 0;
      while (this.buffer[skip] === 13 || this.buffer[skip] === 10) skip++;
      if (skip) this.buffer = this.buffer.subarray(skip);
      const end = this.buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      const length = Number(/^(?:content-length|l)\s*:\s*(\d+)/im.exec(this.buffer.toString('latin1', 0, end))?.[1] ?? 0);
      if (this.buffer.length < end + 4 + length) return;
      const message = this.buffer.subarray(0, end + 4 + length);
      this.buffer = this.buffer.subarray(end + 4 + length);
      this.emit('message', message);
    }
  }

  send(buffer) {
    if (this.closed) return;
    if (this.transport === 'udp') this.socket.send(buffer, () => {});
    else this.socket.write(buffer);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.transport === 'udp') this.socket.close();
      else this.socket.end(() => this.socket.destroy());
    } catch { /* never opened */ }
  }
}

/* ----------------------------------------------------------- the sound -- */

/** A pair of ports, the first one even, as RTP and its reports expect. */
async function openPair(address) {
  const family = net.isIPv6(address) ? 'udp6' : 'udp4';
  const bind = (port) => new Promise((resolve) => {
    const socket = dgram.createSocket(family);
    socket.once('error', () => {
      socket.close();
      resolve(null);
    });
    socket.bind(port, address, () => {
      socket.removeAllListeners('error');
      socket.on('error', () => {});
      resolve(socket);
    });
  });
  for (let i = 0; i < 40; i++) {
    // Clear of the 10000 to 20000 Asterisk hands out from.
    const port = 2 * randomInt(20_500, 24_500);
    const rtp = await bind(port);
    if (!rtp) continue;
    const rtcp = await bind(port + 1);
    if (rtcp) return { port, rtp, rtcp };
    rtp.close();
  }
  throw new Error('There was no free port on the server for the sound.');
}

/** One call's audio: a tone going out, and an ear on what comes back. */
class Audio {
  constructor(pair) {
    Object.assign(this, pair);
    this.sent = 0;
    this.packets = 0;
    this.unreadable = 0;
    this.peak = 0;
    this.own = 0; // packets that were this phone's own tone, come back
    this.lastHeard = 0;
    this.ssrc = randomInt(1, 0x7fffffff);
    this.seq = randomInt(0, 0x7fff);
    this.rtp.on('message', (m) => this.#hear(m));
  }

  start({ host, port, codec, pt, send = null, receive = null }) {
    Object.assign(this, { host, remotePort: port, codec, pt, sendKey: send, receiveKey: receive });
    if (this.timer) return;
    this.began = process.hrtime.bigint();
    // By the clock rather than by counting ticks: a timer asked for every
    // 20 ms does not run every 20 ms, and a stream that falls behind crackles.
    this.timer = setInterval(() => {
      const due = Number((process.hrtime.bigint() - this.began) / 20_000_000n);
      for (let i = 0; this.sent < due && i < 10; i++) this.#speak();
      if (this.sent < due) this.sent = due;
    }, 20);
  }

  #speak() {
    const n = this.sent++;
    if (!SPEAKS.includes(this.codec) || !this.remotePort) return;
    const head = Buffer.alloc(12);
    head[0] = 0x80;
    head[1] = this.pt | (n === 0 ? 0x80 : 0);
    head.writeUInt16BE((this.seq + n) & 0xffff, 2);
    head.writeUInt32BE((n * FRAME) >>> 0, 4);
    head.writeUInt32BE(this.ssrc, 8);
    const packet = Buffer.concat([head, encode(this.codec, toneFrame(n))]);
    this.rtp.send(this.sendKey ? this.sendKey.protect(packet) : packet, this.remotePort, this.host, () => {});
  }

  #hear(packet) {
    if (packet.length < 12 || packet[0] >> 6 !== 2 || !this.codec) return;
    let plain = packet;
    if (this.receiveKey) {
      plain = this.receiveKey.unprotect(packet);
      if (!plain) {
        this.unreadable++;
        return;
      }
    }
    if ((plain[1] & 0x7f) !== this.pt) return;
    this.packets++;
    if (!SPEAKS.includes(this.codec)) return;
    const samples = decode(this.codec, plain.subarray(payloadStart(plain)));
    const level = loudness(samples);
    this.peak = Math.max(this.peak, level);
    if (isOwnTone(samples)) this.own++;
    if (level > SILENCE) this.lastHeard = Date.now();
  }

  /** nothing | silence | sound, with "unknown" for a codec this cannot listen to. */
  heard() {
    if (!this.packets) return this.unreadable ? 'unreadable' : 'nothing';
    if (!SPEAKS.includes(this.codec)) return 'unknown';
    return this.peak > SILENCE ? 'sound' : 'silence';
  }

  close() {
    clearInterval(this.timer);
    for (const s of [this.rtp, this.rtcp]) {
      try {
        s.close();
      } catch { /* closed already */ }
    }
  }
}

/* ----------------------------------------------------------- the phone -- */

const REASONS = {
  100: 'Trying', 180: 'Ringing', 200: 'OK', 405: 'Method Not Allowed', 480: 'Temporarily Unavailable', 481: 'Call/Transaction Does Not Exist',
  486: 'Busy Here', 487: 'Request Terminated', 488: 'Not Acceptable Here', 489: 'Bad Event', 500: 'Server Internal Error',
};
const ALLOW = 'INVITE, ACK, BYE, CANCEL, OPTIONS, NOTIFY, UPDATE, INFO, MESSAGE';

export class SipPhone extends EventEmitter {
  /**
   * @param account    { user, auth_user, password, display_name, server, port, transport, srtp, codecs, expires }, from the phone's file
   * @param target     { host, port, media }: the switch, as this process reaches it. `media` overrides the address in the call setup
   * @param lamps      [{ position, label, target }] to watch
   * @param register   false for one that only ever calls out: it connects, and never tells the switch where to ring it
   * @param autoAnswer (header lookup) => { answer, why, known } or null, for a page or an intercom call
   */
  constructor({ account, target, lamps = [], agent = 'Virtual phone', guard = false, register = true, autoAnswer = () => null, ca = null, timing = {} }) {
    super();
    Object.assign(this, { account, target, agent, guard, register, autoAnswer, ca });
    this.timing = { ...TIMING, ...timing };
    this.registered = false;
    this.expiresAt = null;
    this.lamps = lamps.map((l) => ({ ...l, state: 'asking', note: '' }));
    this.voicemail = { state: 'asking', waiting: false, messages: null, note: '' };
    this.calls = new Map();
    this.watching = new Map();
    this.pending = new Map();
    this.answered = new Map();
    this.timers = new Set();
    this.challenge = null;
    this.mine = new Set();
    this.registerId = token();
    this.registerTag = token(5);
    this.sequence = randomInt(1, 5000);
    this.over = false;
    this.server = account.server.includes(':') && !account.server.startsWith('[') ? `[${account.server}]` : account.server;
    this.me = `sip:${encodeURIComponent(account.user)}@${this.server}`;
  }

  log(result, text, extra = {}) {
    this.emit('log', { result, text, ...extra });
  }

  #later(ms, fn) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.over) fn();
    }, ms);
    this.timers.add(timer);
    return timer;
  }

  #forget(timer) {
    clearTimeout(timer);
    this.timers.delete(timer);
  }

  get contact() {
    const { transport, localAddress, localPort } = this.wire;
    const host = net.isIPv6(localAddress) ? `[${localAddress}]` : localAddress;
    return `<sip:${encodeURIComponent(this.account.user)}@${host}:${localPort}${transport === 'udp' ? '' : `;transport=${transport}`}>`;
  }

  /* --------------------------------------------------------- requests -- */

  #request(method, uri, headers, body = '', { onProgress = null, branch = `z9hG4bK${token()}` } = {}) {
    const host = net.isIPv6(this.wire.localAddress) ? `[${this.wire.localAddress}]` : this.wire.localAddress;
    const message = formatMessage(`${method} ${uri} SIP/2.0`, [
      ['Via', `SIP/2.0/${this.wire.transport.toUpperCase()} ${host}:${this.wire.localPort};branch=${branch};rport`],
      ['Max-Forwards', '70'],
      ...headers,
      ['User-Agent', this.agent],
    ], body);
    if (method === 'ACK') {
      this.wire.send(message);
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const entry = { method, onProgress, resolve };
      const finish = (answer) => {
        this.#forget(entry.timer);
        this.#forget(entry.limit);
        this.pending.delete(branch);
        resolve(answer);
      };
      entry.finish = finish;
      entry.limit = this.#later(this.timing.giveUp, () => finish(null));
      // Only over UDP, where a packet can simply be lost.
      if (this.wire.transport === 'udp') {
        let wait = this.timing.retry;
        const again = () => {
          this.wire.send(message);
          wait = Math.min(wait * 2, 4000);
          entry.timer = this.#later(wait, again);
        };
        entry.timer = this.#later(wait, again);
      }
      this.pending.set(branch, entry);
      this.wire.send(message);
    });
  }

  /** A request, answering the switch's challenge if there is one. */
  async #ask(method, uri, headers, body = '', options = {}) {
    for (let attempt = 0; ; attempt++) {
      const extra = [];
      if (this.challenge) {
        const value = answerChallenge({
          challenge: this.challenge.fields,
          method,
          uri,
          user: this.account.auth_user || this.account.user,
          password: this.account.password,
          count: ++this.challenge.count,
        });
        if (value) extra.push([this.challenge.proxy ? 'Proxy-Authorization' : 'Authorization', value]);
      }
      const number = ++this.sequence;
      options.onSend?.({ number, branch: (options.branch = `z9hG4bK${token()}`) });
      const answer = await this.#request(method, uri, [...headers(number), ...extra], body, options);
      if (!answer || (answer.status !== 401 && answer.status !== 407)) return answer;
      const offered = [...headersNamed(answer, 'www-authenticate').map((v) => [v, false]), ...headersNamed(answer, 'proxy-authenticate').map((v) => [v, true])]
        .map(([v, proxy]) => ({ fields: parseChallenge(v), proxy, count: 0 }))
        .find((c) => c.fields && answerChallenge({ challenge: c.fields, method, uri, user: '', password: '' }));
      const had = Boolean(extra.length);
      const stale = /^true$/i.test(offered?.fields?.stale ?? '');
      // A second refusal of the same password is an answer. A challenge kept
      // from earlier is allowed to have gone stale once.
      if (!offered || attempt >= 2 || (attempt >= 1 && had && !stale)) return answer;
      this.challenge = offered;
    }
  }

  #dialogHeaders(dialog, number, method) {
    return [
      ...dialog.route.map((r) => ['Route', r]),
      ['From', `${dialog.local};tag=${dialog.localTag}`],
      ['To', `${dialog.remote}${dialog.remoteTag ? `;tag=${dialog.remoteTag}` : ''}`],
      ['Call-ID', dialog.callId],
      ['CSeq', `${number} ${method}`],
      ['Contact', this.contact],
    ];
  }

  /* ---------------------------------------------------------- arrivals -- */

  #arrived(raw) {
    const message = parseMessage(raw);
    if (!message || this.over) return;
    if (message.status) {
      const entry = this.pending.get(param(header(message, 'via'), 'branch'));
      if (!entry || entry.method !== cseq(message).method) {
        // An answer to a call sent again because our acknowledgement was lost.
        const call = [...this.calls.values()].find((c) => c.dialog.callId === header(message, 'call-id') && c.acknowledge);
        if (call && message.status >= 200 && message.status < 300 && cseq(message).method === 'INVITE') call.acknowledge();
        return;
      }
      if (message.status < 200) {
        this.#forget(entry.timer);
        if (entry.method === 'INVITE') this.#forget(entry.limit);
        entry.onProgress?.(message);
        return;
      }
      entry.finish(message);
      return;
    }
    const key = `${param(header(message, 'via'), 'branch')}|${message.method}`;
    const before = this.answered.get(key);
    if (before && message.method !== 'ACK') {
      this.wire.send(before);
      return;
    }
    const handler = {
      INVITE: () => this.#invited(message),
      ACK: () => this.#acknowledged(message),
      CANCEL: () => this.#cancelled(message),
      BYE: () => this.#hungUp(message),
      NOTIFY: () => this.#notified(message),
      UPDATE: () => this.#updated(message),
      OPTIONS: () => this.#reply(message, 200, [['Allow', ALLOW], ['Accept', 'application/sdp']]),
      INFO: () => this.#reply(message, 200),
      MESSAGE: () => this.#reply(message, 200),
    }[message.method];
    if (handler) handler();
    else this.#reply(message, 405, [['Allow', ALLOW]]);
  }

  #reply(request, status, headers = [], body = '', tag = '') {
    const to = header(request, 'to');
    const answer = formatMessage(`SIP/2.0 ${status} ${REASONS[status] ?? ''}`, [
      ...headersNamed(request, 'via').map((v) => ['Via', v]),
      ...headersNamed(request, 'record-route').map((v) => ['Record-Route', v]),
      ['From', header(request, 'from')],
      ['To', param(to, 'tag') || status === 100 ? to : `${to};tag=${tag || token(5)}`],
      ['Call-ID', header(request, 'call-id')],
      ['CSeq', header(request, 'cseq')],
      ...headers,
      ['User-Agent', this.agent],
    ], body);
    const key = `${param(header(request, 'via'), 'branch')}|${request.method}`;
    this.answered.set(key, answer);
    if (this.answered.size > 200) this.answered.delete(this.answered.keys().next().value);
    this.wire.send(answer);
    return answer;
  }

  /* ------------------------------------------------------- registering -- */

  /** Connects and registers. Resolves with whether it did; the log says why not. */
  async start() {
    const { transport, server } = this.account;
    this.wire = new Wire({ transport, host: this.target.host, port: this.target.port, server, ca: this.ca });
    this.wire.on('message', (m) => this.#arrived(m));
    try {
      await this.wire.open(this.timing.giveUp);
    } catch (err) {
      const cert = explainTls(err, server);
      const where = `${transport.toUpperCase()} port ${this.target.port}`;
      if (cert) this.log('problem', cert.text, { advice: cert.advice });
      else {
        this.log('problem', err.code === 'ECONNREFUSED' ? `Nothing on the switch is listening on ${where}.` : `The switch did not answer on ${where}.`, {
          advice: `Check that Asterisk is running and has a ${transport.toUpperCase()} transport on that port. A new transport needs a restart of Asterisk, not a reload.`,
        });
      }
      return this.#finish('It could not connect to the switch.');
    }
    this.wire.on('fault', (err) => {
      if (this.over) return;
      if (this.registering) {
        // Nothing there at all: no use waiting out the time for an answer.
        for (const entry of [...this.pending.values()]) entry.finish(null);
        return;
      }
      this.log('problem', 'The connection to the switch was lost.', { advice: `Asterisk may have restarted. Plug it in again. (${err.code ?? err.message})` });
      this.#finish('The connection to the switch was lost.');
    });
    if (transport === 'tls') this.log('pass', `The secure connection is up, and the switch’s certificate is good for ${server}.`);

    if (!this.register) return true;
    this.registering = true;
    const ok = await this.#register();
    this.registering = false;
    if (!ok || this.over) return false;
    this.#watchForOthers();
    this.#askForLamps();
    return true;
  }

  /** Who is registered as this phone now, or the refusal. Changes nothing. */
  async #bindings() {
    // A REGISTER with no Contact is the question "who have you got?".
    const answer = await this.#ask('REGISTER', `sip:${this.server}`, (n) => this.#registerHeaders(n, null));
    if (answer?.status !== 200) return { refused: answer };
    return { there: headersNamed(answer, 'contact').map((c) => nameAddr(c).uri) };
  }

  #registerHeaders(number, expires) {
    return [
      ['From', `<${this.me}>;tag=${this.registerTag}`],
      ['To', `<${this.me}>`],
      ['Call-ID', this.registerId],
      ['CSeq', `${number} REGISTER`],
      ...(expires === null ? [] : [['Contact', this.contact], ['Expires', String(expires)]]),
      ['Allow', ALLOW],
    ];
  }

  #others(there) {
    return there.filter((uri) => !this.mine.has(hostPort(uri)));
  }

  async #register() {
    if (this.guard) {
      const { refused, there } = await this.#bindings();
      if (this.over) return false;
      if (!there) return this.#refused(refused);
      if (this.#others(there).length) return this.#displaced(!this.registered);
    }
    // Never longer than ours, whatever the file says: a real phone is there
    // tomorrow, and this one might be gone in a second.
    let wanted = Math.min(this.account.expires || this.timing.expires, this.timing.expires);
    let answer = await this.#ask('REGISTER', `sip:${this.server}`, (n) => this.#registerHeaders(n, wanted));
    if (answer?.status === 423) {
      wanted = Math.min(3600, Number(header(answer, 'min-expires')) || 60);
      answer = await this.#ask('REGISTER', `sip:${this.server}`, (n) => this.#registerHeaders(n, wanted));
    }
    if (this.over) return false;
    if (answer?.status !== 200) return this.#refused(answer);

    const contacts = headersNamed(answer, 'contact');
    if (!this.registered) {
      for (const c of contacts) this.mine.add(hostPort(nameAddr(c).uri));
      this.mine.add(hostPort(nameAddr(this.contact).uri));
    }
    const granted = Number(param(contacts.find((c) => this.mine.has(hostPort(nameAddr(c).uri))) ?? '', 'expires')) || Number(header(answer, 'expires')) || wanted;
    this.expiresAt = Date.now() + granted * 1000;
    if (!this.registered) {
      this.registered = true;
      this.log('pass', 'Registered. The switch will now send this phone its calls.', { sip: '200 OK' });
    }
    this.emit('change');
    this.#later(Math.max(500, granted * 500), () => this.#register());
    return true;
  }

  #refused(answer) {
    if (!answer) {
      this.log('problem', this.registered ? 'The switch stopped answering.' : 'The switch did not answer the phone’s request to register.', {
        advice: 'Check that Asterisk is running and that nothing between it and the portal blocks this port.',
      });
    } else {
      const { sip, text, advice } = explainRegister(answer.status, answer.reason);
      this.log('problem', text, { sip, advice });
    }
    this.lastRefusal = answer?.status ?? 0;
    return this.#finish(this.registered ? 'The switch let the registration go.' : 'It could not register.');
  }

  #displaced(before) {
    this.displaced = true;
    this.log(before ? 'problem' : 'warning', before
      ? 'A real phone is registered on this device now, so the virtual one stayed off. Registering as well could knock the real one off its line.'
      : 'The real phone has come back, so the virtual one is stepping aside.', {
      advice: 'Make a test phone on this page instead: it has an account of its own and can never be in a real phone’s way.',
    });
    return this.#finish(before ? 'A real phone is registered.' : 'The real phone came back.');
  }

  #watchForOthers() {
    if (!this.guard) return;
    this.#later(this.timing.watch, async () => {
      const { there } = await this.#bindings();
      if (this.over) return;
      if (there && this.#others(there).length) this.#displaced(false);
      else this.#watchForOthers();
    });
  }

  /* --------------------------------------------------- lamps and light -- */

  async #askForLamps() {
    await this.#subscribe({
      event: 'message-summary', accept: 'application/simple-message-summary', uri: this.me, item: this.voicemail,
      none: 'This line has no voicemail box, so the light stays off.',
    });
    for (const lamp of this.lamps) {
      if (this.over) return;
      await this.#subscribe({
        event: 'dialog', accept: 'application/dialog-info+xml', uri: `sip:${encodeURIComponent(lamp.target)}@${this.server}`, item: lamp,
        none: `The switch has nothing to watch at ${lamp.target}, so this lamp stays dark.`,
      });
    }
    const dark = this.lamps.filter((l) => l.state === 'dark');
    if (this.lamps.length) {
      this.log(dark.length ? 'warning' : 'pass', dark.length
        ? `${this.lamps.length - dark.length} of ${this.lamps.length} lamps are live. Dark: ${dark.map((l) => l.label || l.target).join(', ')}.`
        : this.lamps.length === 1 ? 'Its lamp is live.' : `Its ${this.lamps.length} lamps are live.`,
      dark.length ? { advice: 'A lamp works when the line it watches has a phone. Check what those keys point at.' } : {});
    }
  }

  async #subscribe(watch) {
    if (!watch.dialog) {
      watch.dialog = { callId: token(), localTag: token(5), remoteTag: '', local: `<${this.me}>`, remote: `<${watch.uri}>`, target: watch.uri, route: [] };
      this.watching.set(watch.dialog.callId, watch);
    }
    const { dialog, item } = watch;
    const again = Boolean(dialog.remoteTag);
    const answer = await this.#ask('SUBSCRIBE', dialog.target, (n) => [
      ...this.#dialogHeaders(dialog, n, 'SUBSCRIBE'), ['Event', watch.event], ['Accept', watch.accept], ['Expires', String(this.timing.lampExpires)],
    ]);
    if (this.over) return;
    if (answer && answer.status < 300) {
      dialog.remoteTag ||= param(header(answer, 'to'), 'tag');
      const contact = header(answer, 'contact');
      if (contact) dialog.target = nameAddr(contact).uri;
      if (item.state === 'asking') item.state = 'off';
      const granted = Number(header(answer, 'expires')) || this.timing.lampExpires;
      this.#later(Math.max(500, granted * 700), () => this.#subscribe(watch));
    } else if (again) {
      // The switch forgot, which a restart does. Ask afresh.
      this.#resubscribe(watch);
    } else {
      item.state = 'dark';
      item.note = answer ? watch.none : 'The switch did not answer when asked about this.';
      this.watching.delete(dialog.callId);
    }
    this.emit('change');
  }

  #resubscribe(watch) {
    this.watching.delete(watch.dialog.callId);
    watch.dialog = null;
    this.#later(1000, () => this.#subscribe(watch));
  }

  #notified(message) {
    this.#reply(message, 200);
    const event = header(message, 'event').split(';')[0].trim().toLowerCase();
    const watch = this.watching.get(header(message, 'call-id'));
    if (event === 'message-summary') {
      const waiting = /^Messages-Waiting:\s*yes/im.test(message.body);
      const count = /^Voice-Message:\s*(\d+)\/(\d+)/im.exec(message.body);
      Object.assign(this.voicemail, { state: waiting ? 'on' : 'off', waiting, messages: count ? Number(count[1]) : null, note: '' });
    } else if (event === 'dialog' && watch) {
      // Several calls make one lamp: talking beats ringing, ringing beats idle.
      const states = [...message.body.matchAll(/<state[^>]*>\s*(\w+)\s*<\/state>/g)].map((m) => m[1].toLowerCase());
      watch.item.state = states.includes('confirmed') ? 'busy' : states.some((s) => ['early', 'trying', 'proceeding'].includes(s)) ? 'ringing' : 'off';
    } else if (/^(check-sync|resync|reboot)/.test(event)) {
      this.log('info', 'The switch told the phone to fetch its file again. A real phone would do that now; unplug this one and plug it in to see the result.');
    }
    if (watch && /^terminated/i.test(header(message, 'subscription-state'))) {
      if (/reason=noresource/i.test(header(message, 'subscription-state'))) {
        watch.item.state = 'dark';
        watch.item.note = watch.none;
        this.watching.delete(watch.dialog.callId);
      } else if (!this.over && watch.dialog.remoteTag) this.#resubscribe(watch);
    }
    this.emit('change');
  }

  /* ------------------------------------------------------------- calls -- */

  #newCall(fields) {
    const call = {
      id: token(6), state: 'ringing', began: Date.now(), answeredAt: null, endedAt: null, name: '', number: '', secure: false, codec: null, note: '', reason: '', audio: null, ...fields,
    };
    this.calls.set(call.id, call);
    // The finished ones are kept for the page to show, a few of them.
    const done = [...this.calls.values()].filter((c) => c.state === 'ended');
    for (const old of done.slice(0, Math.max(0, done.length - 5))) this.calls.delete(old.id);
    return call;
  }

  #callOf(message) {
    return [...this.calls.values()].find((c) => c.state !== 'ended' && c.dialog.callId === header(message, 'call-id'));
  }

  #end(call, reason, { said = false } = {}) {
    if (call.state === 'ended') return;
    const talked = Boolean(call.answeredAt);
    call.state = 'ended';
    call.endedAt = Date.now();
    call.reason = reason;
    if (call.audio) {
      call.heard = call.audio.heard();
      call.packets = call.audio.packets;
      call.ownTone = call.audio.own;
      call.spoke = call.audio.sent;
      call.audio.close();
      call.audio = null;
    }
    if (talked) {
      const [result, text, advice] = {
        sound: ['pass', 'Sound arrived from the other end.'],
        silence: ['warning', 'Audio arrived, and it was silent all through.', 'If somebody was speaking, look at the microphone at the other end and at mute.'],
        nothing: ['problem', 'No audio arrived at all.', 'Look at the switch’s RTP ports, and at external_media_address in its transports.'],
        unreadable: ['problem', 'Audio arrived and could not be decrypted.', 'The two ends disagree about the encryption key. Try the call again; if it repeats, look at the switch’s log.'],
        unknown: ['not_known', `Audio arrived in ${describe(call.codec)}, which a virtual phone cannot listen to.`],
      }[call.heard ?? 'nothing'];
      this.log(result, `${reason} ${text}`, { advice });
    } else if (!said) this.log('info', reason);
    this.emit('change');
  }

  async #invited(message) {
    const existing = this.#callOf(message);
    if (existing) return this.#renegotiate(existing, message, true);
    // A phone rings for more than one call, but not without end.
    if ([...this.calls.values()].filter((c) => c.state !== 'ended').length >= 2) return this.#reply(message, 486);

    this.#reply(message, 100);
    const from = header(message, 'p-asserted-identity') || header(message, 'remote-party-id') || header(message, 'from');
    const { name, user } = nameAddr(from);
    const call = this.#newCall({
      direction: 'in',
      name: name && name !== user ? name : '',
      number: user,
      invite: message,
      dialog: {
        callId: header(message, 'call-id'),
        localTag: token(5),
        remoteTag: param(header(message, 'from'), 'tag'),
        local: header(message, 'to').replace(/;\s*tag=[^;]*/i, ''),
        remote: header(message, 'from').replace(/;\s*tag=[^;]*/i, ''),
        target: nameAddr(header(message, 'contact')).uri,
        route: headersNamed(message, 'record-route'),
      },
    });
    // A caller who hides both sends the same word for the name and the number.
    const who = [call.name, call.number].filter((v, i, all) => v && v.toLowerCase() !== all[i - 1]?.toLowerCase()).join(', ') || 'a caller with no number';
    call.offer = parseSdp(message.body);
    const chosen = chooseMedia(call.offer, this.account);
    if (chosen.refuse) {
      this.#reply(message, 488, [], '', call.dialog.localTag);
      call.note = chosen.refuse;
      this.log('problem', `A call came in from ${who} and the phone refused it. ${chosen.refuse}`, { sip: '488 Not Acceptable Here', advice: chosen.advice });
      this.#end(call, 'Refused.', { said: true });
      return undefined;
    }
    call.chosen = chosen;
    this.#reply(message, 180, [['Contact', this.contact]], '', call.dialog.localTag);
    this.log('pass', `Ringing: ${who}.`);

    const auto = this.autoAnswer((name) => headersNamed(message, name));
    if (auto) {
      call.note = auto.why;
      this.log(auto.known ? 'info' : 'not_known', auto.why);
      if (auto.answer) this.#later(300, () => this.answer(call.id).catch(() => {}));
    }
    this.emit('change');
    return undefined;
  }

  /** Where the sound goes, and the keys both ways, from what the two ends agreed. */
  #connect(call, remote, { codec, pt, crypto }) {
    call.codec = codec;
    call.secure = Boolean(crypto);
    call.audio.start({
      host: this.target.media ?? remote.address,
      port: remote.port,
      codec,
      pt,
      send: crypto ? (call.sending ??= new SrtpStream({ suite: crypto.suite, key: call.key })) : null,
      receive: crypto ? new SrtpStream({ suite: crypto.suite, key: crypto.key }) : null,
    });
  }

  #describe(call, { codec, pt, crypto }) {
    return formatSdp({
      address: this.wire.localAddress,
      port: call.audio.port,
      codecs: [{ name: codec, pt }],
      events: call.offer?.events ?? 101,
      crypto: crypto ? { tag: crypto.tag, suite: crypto.suite, key: (call.key ??= newKey()) } : null,
      session: (call.session ??= randomInt(1, 1e9)),
      version: (call.version = (call.version ?? 0) + 1),
    });
  }

  async answer(id) {
    const call = this.calls.get(id);
    if (!call || call.direction !== 'in' || call.state !== 'ringing') throw new Error('That call is not ringing any more.');
    call.state = 'answering';
    const pair = await openPair(this.wire.localAddress);
    // Hung up while the port was being opened.
    if (call.state !== 'answering' || this.over) {
      pair.rtp.close();
      pair.rtcp.close();
      return;
    }
    call.audio = new Audio(pair);
    const answer = this.#reply(call.invite, 200, [['Contact', this.contact], ['Allow', ALLOW], ['Content-Type', 'application/sdp']], this.#describe(call, call.chosen), call.dialog.localTag);
    this.#connect(call, call.offer, call.chosen);
    call.state = 'answered';
    call.answeredAt = Date.now();
    this.log('pass', `Answered, in ${describe(call.codec)}, ${call.secure ? 'encrypted' : 'not encrypted'}.`);
    if (call.chosen.would !== call.codec) {
      this.log('info', `The real phone would have used ${describe(call.chosen.would)}. A virtual phone only speaks G.711, so ${describe(call.chosen.would)} was not tried.`);
    }
    // Sent until it is acknowledged; the caller hears nothing until then.
    let wait = this.timing.retry;
    let tries = 0;
    const again = () => {
      if (call.acked || call.state !== 'answered') return;
      if (++tries > 8) {
        this.hangup(call.id).catch(() => {});
        return;
      }
      if (this.wire.transport === 'udp') this.wire.send(answer);
      wait = Math.min(wait * 2, 4000);
      this.#later(wait, again);
    };
    this.#later(wait, again);
    this.emit('change');
  }

  #acknowledged(message) {
    const call = this.#callOf(message);
    if (call) call.acked = true;
  }

  #cancelled(message) {
    this.#reply(message, 200);
    const call = this.#callOf(message);
    if (!call || !['ringing', 'answering'].includes(call.state)) return;
    this.#reply(call.invite, 487, [], '', call.dialog.localTag);
    this.#end(call, /answered elsewhere|completed elsewhere/i.test(header(message, 'reason')) ? 'Another phone on the line answered.' : 'The caller hung up, or it rang out.');
  }

  #hungUp(message) {
    const call = this.#callOf(message);
    this.#reply(message, call ? 200 : 481);
    if (call) this.#end(call, 'The other end hung up.');
  }

  #updated(message) {
    const call = this.#callOf(message);
    if (!call) return this.#reply(message, 481);
    if (message.body.trim()) return this.#renegotiate(call, message, false);
    return this.#reply(message, 200, [['Contact', this.contact]]);
  }

  /** The switch changing its mind mid-call: where the sound goes, or the key. */
  #renegotiate(call, message, invited) {
    const offer = message.body.trim() ? parseSdp(message.body) : call.offer;
    const chosen = chooseMedia(offer, this.account);
    if (chosen.refuse || !call.audio) return this.#reply(message, 488);
    call.offer = offer;
    if (invited) call.acked = false;
    const sdp = this.#describe(call, chosen);
    this.#connect(call, offer, chosen);
    return this.#reply(message, 200, [['Contact', this.contact], ['Content-Type', 'application/sdp']], sdp);
  }

  /**
   * Places a call. Who may be called is not decided here -- see allowedCall in
   * lib/test-phone-calls.js -- but the shape of the number is, so that nothing
   * can be slipped into the address.
   */
  async dial(number) {
    if ((this.register && !this.registered) || this.over) throw new Error('The phone is not registered.');
    if (!/^[0-9*]{1,8}$/.test(number)) throw new Error('That is not a number this phone can dial.');
    if ([...this.calls.values()].some((c) => c.state !== 'ended')) throw new Error('The phone is on a call already.');
    const codecs = SPEAKS.filter((c) => this.account.codecs.includes(c));
    if (!codecs.length) throw new Error('The phone’s file has no G.711, which is all a virtual phone can speak.');

    const uri = `sip:${encodeURIComponent(number).replace(/%2A/gi, '*')}@${this.server}`;
    const call = this.#newCall({
      direction: 'out',
      state: 'calling',
      number,
      dialog: {
        callId: token(), localTag: token(5), remoteTag: '', local: `"${this.account.display_name.replace(/["\\]/g, '')}" <${this.me}>`, remote: `<${uri}>`, target: uri, route: [],
      },
    });
    this.emit('change');
    call.audio = new Audio(await openPair(this.wire.localAddress));
    const secure = ['optional', 'required'].includes(this.account.srtp);
    this.log('info', `Calling ${number}.`);
    const heard = (message, final) => {
      const remote = parseSdp(message.body);
      if (!remote || call.state === 'ended') return;
      const crypto = remote.crypto.find((c) => SUITES[c.suite]) ?? null;
      const codec = remote.codecs.find((c) => codecs.includes(c.name));
      if (codec) this.#connect(call, remote, { codec: codec.name, pt: codec.pt, crypto: secure ? crypto : null });
      else if (final) call.note = 'The switch answered in a codec this phone cannot speak.';
    };
    let answer = null;
    // Asked for encrypted, then plain if the file lets it: what "optional" means.
    for (const encrypt of secure ? (this.account.srtp === 'optional' ? [true, false] : [true]) : [false]) {
      const suite = 'AES_CM_128_HMAC_SHA1_80';
      const body = formatSdp({
        address: this.wire.localAddress, port: call.audio.port, codecs, crypto: encrypt ? { tag: 1, suite, key: (call.key ??= newKey()) } : null, session: (call.session ??= randomInt(1, 1e9)),
      });
      answer = await this.#ask('INVITE', uri, (n) => [...this.#dialogHeaders(call.dialog, n, 'INVITE'), ['Allow', ALLOW], ['Content-Type', 'application/sdp']], body, {
        onSend: (sent) => (call.sent = sent),
        onProgress: (m) => {
          if (m.status === 180 && call.state === 'calling') {
            call.state = 'ringing';
            this.log('info', `${number} is ringing.`);
            this.emit('change');
          }
          call.proceeding = true;
          if (call.wantsCancel) this.#cancel(call);
          heard(m, false);
        },
      });
      if (!answer || answer.status < 300) break;
      this.#acknowledgeRefusal(call, uri, answer);
      if (answer.status !== 488 || call.state === 'ended') break;
    }
    if (!answer) {
      this.#end(call, call.state === 'ended' ? call.reason : 'The switch did not answer the call.');
      return call.id;
    }
    if (answer.status >= 300) {
      const why = {
        404: 'The switch has nothing at that number.', 480: 'The other phone is not available.', 486: 'The other phone is busy.', 487: 'Hung up before it was answered.',
        488: 'The switch and the phone could not agree on the sound.', 603: 'The other end declined the call.',
      }[answer.status] ?? 'The switch refused the call.';
      this.log(answer.status === 487 ? 'info' : 'warning', `${number}: ${why}`, { sip: `${answer.status} ${answer.reason}` });
      this.#end(call, why, { said: true });
      return call.id;
    }
    call.dialog.remoteTag = param(header(answer, 'to'), 'tag');
    call.dialog.target = nameAddr(header(answer, 'contact')).uri || uri;
    call.dialog.route = headersNamed(answer, 'record-route').reverse();
    const number2 = call.sent.number;
    call.acknowledge = () => this.#request('ACK', call.dialog.target, this.#dialogHeaders(call.dialog, number2, 'ACK'));
    call.acknowledge();
    call.acked = true;
    if (call.state === 'ended' || call.wantsCancel) {
      // Answered in the moment it was being given up.
      this.#bye(call);
      this.#end(call, 'Hung up.');
      return call.id;
    }
    heard(answer, true);
    call.audio.own = 0; // from here on it is the other end, not the network on the way
    call.state = 'answered';
    call.answeredAt = Date.now();
    this.log('pass', `The call to ${number} was answered, in ${describe(call.codec)}, ${call.secure ? 'encrypted' : 'not encrypted'}.`);
    this.emit('change');
    return call.id;
  }

  /** A refused call is acknowledged on the same branch, and the call is over. */
  #acknowledgeRefusal(call, uri, answer) {
    this.#request('ACK', uri, [
      ['From', `${call.dialog.local};tag=${call.dialog.localTag}`], ['To', header(answer, 'to')], ['Call-ID', call.dialog.callId], ['CSeq', `${call.sent.number} ACK`],
    ], '', { branch: call.sent.branch });
  }

  #cancel(call) {
    if (call.cancelled) return;
    call.cancelled = true;
    this.#request('CANCEL', call.dialog.target, [
      ['From', `${call.dialog.local};tag=${call.dialog.localTag}`], ['To', call.dialog.remote], ['Call-ID', call.dialog.callId], ['CSeq', `${call.sent.number} CANCEL`],
    ], '', { branch: call.sent.branch });
  }

  #bye(call) {
    return this.#ask('BYE', call.dialog.target, (n) => this.#dialogHeaders(call.dialog, n, 'BYE'));
  }

  /**
   * Hangs up, whatever stage the call is at.
   *
   * `quietly` leaves a ringing call the way a phone that has gone away does
   * (480), not the way one that declines it does (486): the switch takes a
   * decline as the whole line's answer and stops every other phone on it.
   */
  async hangup(id, { quietly = false } = {}) {
    const call = this.calls.get(id);
    if (!call || call.state === 'ended') throw new Error('That call has ended.');
    if (call.direction === 'in' && ['ringing', 'answering'].includes(call.state)) {
      this.#reply(call.invite, quietly ? 480 : 486, [], '', call.dialog.localTag);
      this.#end(call, quietly ? 'Not answered here. The line’s other phones were left ringing.' : 'Declined.');
    } else if (call.direction === 'out' && !call.answeredAt) {
      call.wantsCancel = true;
      // Nothing may be cancelled before the switch has said it is trying.
      if (call.proceeding) this.#cancel(call);
    } else {
      this.#end(call, 'Hung up.');
      await this.#bye(call);
    }
  }

  /* --------------------------------------------------------- unplugging -- */

  /** Hangs up, unregisters, closes. Safe to call twice, and never throws. */
  async stop(reason = 'Unplugged.') {
    if (this.over || this.stopping) return this.stopping;
    this.stopping = (async () => {
      const goodbye = (async () => {
        for (const call of [...this.calls.values()]) if (call.state !== 'ended') await this.hangup(call.id, { quietly: true }).catch(() => {});
        await Promise.all([...this.watching.values()].filter((w) => w.dialog?.remoteTag).map((w) => this.#ask('SUBSCRIBE', w.dialog.target, (n) => [
          ...this.#dialogHeaders(w.dialog, n, 'SUBSCRIBE'), ['Event', w.event], ['Expires', '0'],
        ])));
        if (this.registered) {
          const answer = await this.#ask('REGISTER', `sip:${this.server}`, (n) => this.#registerHeaders(n, 0));
          if (answer?.status === 200) this.log('info', 'Unregistered. The switch no longer sends this phone calls.');
        }
      })().catch(() => {});
      let timer;
      await Promise.race([goodbye, new Promise((r) => (timer = setTimeout(r, this.timing.stop)))]);
      clearTimeout(timer);
      this.#finish(reason);
    })();
    return this.stopping;
  }

  /** The end, once. Always answers false, which is what `start` wants to say. */
  #finish(reason) {
    if (this.over) return false;
    // Anything still registered is let go first, unless it is us being told so.
    if (this.registered && !this.stopping) {
      this.stop(reason);
      return false;
    }
    this.over = true;
    this.registered = false;
    this.ended = reason;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const entry of this.pending.values()) entry.resolve(null);
    this.pending.clear();
    for (const call of this.calls.values()) if (call.state !== 'ended') this.#end(call, 'Unplugged.');
    this.wire?.close();
    this.emit('change');
    this.emit('end', reason);
    return false;
  }

  /** What the page shows. No password is anywhere in it. */
  snapshot() {
    return {
      registered: this.registered,
      expires_in: this.registered ? Math.max(0, Math.round((this.expiresAt - Date.now()) / 1000)) : null,
      lamps: this.lamps.map(({ position, label, target, state, note }) => ({ position, label, target, state, note })),
      voicemail: { ...this.voicemail },
      calls: [...this.calls.values()].map((c) => ({
        id: c.id,
        direction: c.direction,
        state: c.state === 'answering' ? 'answered' : c.state,
        name: c.name,
        number: c.number,
        began: c.began,
        answered_at: c.answeredAt,
        ended_at: c.endedAt,
        secure: c.secure,
        codec: c.codec ? describe(c.codec) : null,
        heard: c.audio ? c.audio.heard() : c.heard ?? null,
        hearing_now: c.audio ? Date.now() - c.audio.lastHeard < 1500 : false,
        packets: c.audio ? c.audio.packets : c.packets ?? 0,
        own_tone: c.audio ? c.audio.own : c.ownTone ?? 0,
        note: c.note,
        reason: c.reason,
      })),
    };
  }
}

/** `sip:user@10.0.0.4:5060;transport=tcp` to `10.0.0.4:5060`. */
function hostPort(uri) {
  const m = /^sips?:(?:[^@]*@)?(\[[^\]]+\]|[^:;?]+)(?::(\d+))?/i.exec(String(uri));
  return m ? `${m[1].toLowerCase()}:${m[2] ?? (/^sips:|transport=tls/i.test(uri) ? 5061 : 5060)}` : String(uri);
}
