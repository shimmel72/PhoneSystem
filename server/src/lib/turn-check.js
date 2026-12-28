import { createHash, createHmac, randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import tls from 'node:tls';

/**
 * Asks a media relay what it would do, the way a phone would.
 *
 * Two faults are found here and nowhere else before a customer finds them. A
 * relay that refuses the portal's passwords fails only for the callers who
 * need it, as calls with no sound. And a relay that will send anywhere is a
 * way into the network it stands in, open to everybody who is handed a
 * password for it: nothing about it looks wrong from outside.
 *
 * It speaks just enough of TURN (RFC 8656) to ask for a relay address and for
 * permission to reach a list of addresses. It sends no media and gives the
 * address back when it is done.
 */

const COOKIE = 0x2112a442;
const TYPES = { allocate: 0x0003, refresh: 0x0004, permission: 0x0008 };
const ATTR = { username: 0x0006, integrity: 0x0008, error: 0x0009, lifetime: 0x000d, peer: 0x0012, realm: 0x0014, nonce: 0x0015, relayed: 0x0016, transport: 0x0019 };

const attr = (type, value) => {
  const head = Buffer.alloc(4);
  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(value.length, 2);
  return Buffer.concat([head, value, Buffer.alloc((4 - (value.length % 4)) % 4)]);
};

const cookieBytes = Buffer.from([0x21, 0x12, 0xa4, 0x42]);
/** An IPv4 address as TURN writes it; the port is not looked at for a permission. */
const peerAttr = (ip, port = 9) => {
  const v = Buffer.alloc(8);
  v[1] = 1;
  v.writeUInt16BE(port ^ (COOKIE >>> 16), 2);
  ip.split('.').forEach((n, i) => (v[4 + i] = Number(n) ^ cookieBytes[i]));
  return attr(ATTR.peer, v);
};
const readAddress = (v) => (v?.[1] === 1 ? [0, 1, 2, 3].map((i) => v[4 + i] ^ cookieBytes[i]).join('.') : null);

function message(type, attributes, key) {
  const id = randomBytes(12);
  const build = (parts, extra) => {
    const body = Buffer.concat(parts);
    const head = Buffer.alloc(8);
    head.writeUInt16BE(type, 0);
    head.writeUInt16BE(body.length + extra, 2);
    head.writeUInt32BE(COOKIE, 4);
    return Buffer.concat([head, id, body]);
  };
  if (!key) return { id, packet: build(attributes, 0) };
  // Signed over the message as if the signature were already in its length.
  const sig = createHmac('sha1', key).update(build(attributes, 24)).digest();
  return { id, packet: build([...attributes, attr(ATTR.integrity, sig)], 0) };
}

function parse(buf) {
  const attrs = {};
  for (let at = 20; at + 4 <= buf.length;) {
    const type = buf.readUInt16BE(at);
    const len = buf.readUInt16BE(at + 2);
    attrs[type] ??= buf.subarray(at + 4, at + 4 + len);
    at += 4 + len + ((4 - (len % 4)) % 4);
  }
  const e = attrs[ATTR.error];
  return { type: buf.readUInt16BE(0), id: buf.subarray(8, 20), attrs, error: e ? e[2] * 100 + e[3] : null };
}

/**
 * `turn:host:3478?transport=udp`, `turns:host:5349` -- or null when it is not
 * one. No parameter means UDP for turn: and TCP for turns:, as browsers read it.
 */
export function parseTurnUrl(url) {
  const m = /^(turns?):(\[[0-9a-f:]+\]|[^:?\s/]+)(?::(\d{1,5}))?(?:\?transport=(udp|tcp))?$/i.exec(String(url ?? '').trim());
  if (!m) return null;
  const secure = m[1].toLowerCase() === 'turns';
  const port = Number(m[3] || (secure ? 5349 : 3478));
  if (port < 1 || port > 65535) return null;
  return { secure, host: m[2].replace(/^\[|\]$/g, ''), port, transport: secure ? 'tls' : (m[4] || 'udp').toLowerCase() };
}

function open({ host, port, transport }, { timeoutMs, ca }) {
  const waiting = new Map();
  const got = (buf) => {
    const msg = parse(buf);
    const key = msg.id.toString('hex');
    waiting.get(key)?.(msg);
    waiting.delete(key);
  };
  let send;
  let close;
  const ready = new Promise((resolve, reject) => {
    if (transport === 'udp') {
      const s = dgram.createSocket('udp4');
      s.on('message', (b) => b.length >= 20 && got(b));
      s.on('error', reject);
      send = (b) => s.send(b, port, host, (err) => err && reject(err));
      close = () => s.close();
      s.bind(0, resolve);
      return;
    }
    const s = transport === 'tls' ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, ca }, resolve) : net.connect({ host, port }, resolve);
    s.setTimeout(timeoutMs, () => s.destroy(new Error('no answer')));
    s.on('error', reject);
    s.on('close', () => reject(new Error('closed the connection')));
    let held = Buffer.alloc(0);
    s.on('data', (d) => {
      held = Buffer.concat([held, d]);
      while (held.length >= 20 && held.length >= 20 + held.readUInt16BE(2)) {
        const size = 20 + held.readUInt16BE(2);
        got(held.subarray(0, size));
        held = held.subarray(size);
      }
    });
    send = (b) => s.write(b);
    close = () => s.destroy();
  });
  const failed = ready.then(() => new Promise(() => {}), (err) => err);
  const ask = async ({ id, packet }) => {
    await ready;
    const answer = new Promise((resolve) => waiting.set(id.toString('hex'), resolve));
    // A datagram can be lost, so it is sent again; a stream carries its own.
    const tries = transport === 'udp' ? 4 : 1;
    for (let i = 0; i < tries; i++) {
      send(packet);
      let timer;
      const late = new Promise((r) => (timer = setTimeout(() => r(null), timeoutMs / tries)));
      const first = await Promise.race([answer, late, failed]);
      clearTimeout(timer);
      if (first instanceof Error) throw first;
      if (first) return first;
    }
    throw new Error('no answer');
  };
  return { ask, ready, close: () => close?.() };
}

/** Addresses a relay must never send to for anybody: itself, private networks, the cloud's own service. */
export const NEVER = ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.0.1', '100.64.0.1', '169.254.169.254'];

/**
 * What the relay at `url` does with this username and password.
 *
 *   open        it gave an address to somebody with no password at all
 *   allowed     it accepted the username and password
 *   reaches     of the addresses asked about, the ones it would send to
 *   relayed     the address it hands out
 *   problem     why it could not be asked, in words
 */
export async function askRelay({ url, username, credential, peers = [], timeoutMs = 4000, ca }) {
  const at = parseTurnUrl(url);
  const out = { url, open: false, allowed: false, relayed: null, reaches: [], problem: null };
  if (!at) return { ...out, problem: `"${url}" is not a relay address. It looks like turn:turn.example.com:3478` };
  const link = open(at, { timeoutMs, ca });
  const udp = attr(ATTR.transport, Buffer.from([17, 0, 0, 0]));
  try {
    const first = await link.ask(message(TYPES.allocate, [udp]));
    if (first.error === null) return { ...out, open: true, relayed: readAddress(first.attrs[ATTR.relayed]) };
    if (first.error !== 401) return { ...out, problem: `it answered ${first.error} before a password was asked for` };
    const realm = first.attrs[ATTR.realm];
    const nonce = first.attrs[ATTR.nonce];
    if (!realm || !nonce) return { ...out, problem: 'it asked for a password without saying for what' };
    const key = createHash('md5').update(`${username}:${realm}:${credential}`).digest();
    const signed = (type, more) =>
      message(type, [...more, attr(ATTR.username, Buffer.from(String(username ?? ''))), attr(ATTR.realm, realm), attr(ATTR.nonce, nonce)], key);

    const second = await link.ask(signed(TYPES.allocate, [udp]));
    if (second.error !== null) {
      return { ...out, problem: second.error === 401 ? 'it refused the username and password' : `it refused with error ${second.error}` };
    }
    out.allowed = true;
    out.relayed = readAddress(second.attrs[ATTR.relayed]);
    for (const ip of peers) {
      const res = await link.ask(signed(TYPES.permission, [peerAttr(ip)]));
      if (res.error === null) out.reaches.push(ip);
    }
    await link.ask(signed(TYPES.refresh, [attr(ATTR.lifetime, Buffer.alloc(4))])).catch(() => {});
    return out;
  } catch (err) {
    return { ...out, problem: err.code === 'ECONNREFUSED' ? 'nothing is listening there' : String(err.message || err.code) };
  } finally {
    link.close();
  }
}

/**
 * The answer in one line for a person, and how much it matters.
 *
 * `media` is the addresses the phone system itself sends sound from. A relay
 * that will not send there is no use to anybody, and one that will send to
 * any of NEVER is a hole.
 */
export function relayVerdict(answer, media = []) {
  if (answer.open) {
    return {
      level: 'bad',
      detail: `${answer.url} hands out an address to anybody, without a password. Strangers can send their traffic through it`,
      fix: 'Turn it off, or set it up again with deploy/turn/install-turn.sh.',
    };
  }
  const inside = answer.reaches.filter((ip) => NEVER.includes(ip) && !media.includes(ip));
  if (inside.length) {
    return {
      level: 'bad',
      detail: `${answer.url} would pass traffic on to private addresses (${inside.join(', ')}), so everybody with a browser phone can reach into the network it stands in`,
      fix: 'Deny every address and allow only the phone system’s own: deploy/turn/turnserver.conf shows how.',
    };
  }
  if (answer.problem) {
    return {
      level: 'bad',
      detail: `${answer.url}: ${answer.problem}. Phones that need the relay connect calls with no sound`,
      fix: /username and password/.test(answer.problem)
        ? 'TURN_SECRET in server/.env has to be the secret in the relay’s own settings (/etc/phonesystem-turn/portal.env there), and both clocks have to be right.'
        : /certificate|altnames/i.test(answer.problem)
          ? 'Its certificate has run out, is for another name, or is not one browsers trust. On the relay: sudo certbot renew, or run install-turn.sh again.'
          : 'Check that the relay is running, that its name points at it, and that its ports are open.',
    };
  }
  if (media.length && !media.some((ip) => answer.reaches.includes(ip))) {
    return {
      level: 'bad',
      detail: `${answer.url} works and refuses to send to this phone system (${media.join(', ')}), so calls through it have no sound`,
      fix: 'Run install-turn.sh again on the relay with --media set to the address phones outside are given.',
    };
  }
  return { level: 'ok', detail: `${answer.url} takes the portal’s passwords, sends to this phone system, and refuses private addresses` };
}

/** Every relay in the settings, asked once each. */
export async function checkRelays({ relays, username, credential, media = [], timeoutMs, ca }) {
  const v4 = media.filter((ip) => net.isIPv4(ip));
  return Promise.all(
    relays.map(async (url) => {
      const answer = await askRelay({ url, username, credential, peers: [...new Set([...NEVER, ...v4])], timeoutMs, ca });
      return { url, answer, ...relayVerdict(answer, v4) };
    }),
  );
}

/** Relay settings that cannot work as they are written, for the log at start. */
export function turnSettingProblems(env = process.env) {
  const urls = String(env.TURN_URL || '').split(/[\s,]+/).filter(Boolean);
  const out = [];
  if (!urls.length) {
    if (env.TURN_SECRET || env.TURN_PASSWORD) {
      out.push('A password for a media relay is set and TURN_URL is not, so no phone is told about the relay.');
    }
    return out;
  }
  for (const url of urls) {
    if (!parseTurnUrl(url)) out.push(`TURN_URL has "${url}", which browsers will not read. It looks like turn:turn.example.com:3478, and several are separated by commas.`);
  }
  if (!env.TURN_SECRET && !(env.TURN_USERNAME && env.TURN_PASSWORD)) {
    out.push('TURN_URL is set with no password for it (TURN_SECRET, or TURN_USERNAME and TURN_PASSWORD), so the relay will refuse every phone.');
  } else if (env.TURN_SECRET && env.TURN_SECRET.length < 24) {
    out.push('TURN_SECRET is short enough to guess, and whoever guesses it can use the relay. deploy/turn/install-turn.sh makes a good one.');
  }
  return out;
}
