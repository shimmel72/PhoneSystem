import { createHash, randomBytes } from 'node:crypto';

/**
 * Reading and writing SIP, for the virtual phone (services/sip-phone.js).
 *
 * Only what a desk phone needs in order to register, watch lamps and take a
 * call, written here rather than added as a dependency: the whole of it is
 * smaller than the review a SIP stack from elsewhere would need, and it only
 * ever talks to this deployment's own switch.
 *
 *   parseMessage(text)            -> { method, uri } or { status, reason }, headers, body
 *   formatMessage(first, headers, body)
 *   answerChallenge({ ... })      -> the value of an Authorization header, or null
 *   parseSdp(body)                -> { address, audio: { port, proto, codecs, crypto, direction } }
 *   nameAddr(value)               -> { name, uri, user, host, params }
 *
 * Headers are held as [name, value] pairs in the order they arrived, because
 * for Via and Record-Route the order is the meaning.
 */

const COMPACT = {
  v: 'via', f: 'from', t: 'to', i: 'call-id', m: 'contact', l: 'content-length', c: 'content-type', e: 'content-encoding',
  s: 'subject', k: 'supported', o: 'event', u: 'allow-events', r: 'refer-to', b: 'referred-by', x: 'session-expires',
};

/** Headers that may be written as one comma-separated line and mean several. */
const LISTS = new Set(['via', 'route', 'record-route', 'contact', 'allow', 'supported', 'accept']);

/** Splits on commas that are not inside quotes or angle brackets. */
function splitList(value) {
  const out = [];
  let depth = 0;
  let quoted = false;
  let from = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '<') depth++;
    else if (c === '>') depth--;
    else if (c === ',' && depth <= 0) {
      out.push(value.slice(from, i).trim());
      from = i + 1;
    }
  }
  out.push(value.slice(from).trim());
  return out.filter(Boolean);
}

/** One message, or null for something that is not SIP. */
export function parseMessage(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
  const gap = /\r?\n\r?\n/.exec(text);
  const head = gap ? text.slice(0, gap.index) : text;
  const body = gap ? text.slice(gap.index + gap[0].length) : '';
  // A folded header carries on over the next line, which starts with a space.
  const lines = head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/);
  const first = lines.shift() ?? '';

  const message = { headers: [], body };
  const status = /^SIP\/2\.0 (\d{3})\s?(.*)$/i.exec(first);
  const request = /^([A-Z]+) (\S+) SIP\/2\.0$/.exec(first);
  if (status) Object.assign(message, { status: Number(status[1]), reason: status[2] });
  else if (request) Object.assign(message, { method: request[1], uri: request[2] });
  else return null;

  for (const line of lines) {
    const at = line.indexOf(':');
    if (at < 1) continue;
    const given = line.slice(0, at).trim().toLowerCase();
    const name = COMPACT[given] ?? given;
    const value = line.slice(at + 1).trim();
    if (LISTS.has(name)) for (const v of splitList(value)) message.headers.push([name, v]);
    else message.headers.push([name, value]);
  }
  return message;
}

export const header = (message, name) => message.headers.find(([n]) => n === name)?.[1] ?? '';
export const headersNamed = (message, name) => message.headers.filter(([n]) => n === name).map(([, v]) => v);

/** `CSeq: 4 INVITE` as its two halves. */
export function cseq(message) {
  const m = /^(\d+)\s+([A-Z]+)/.exec(header(message, 'cseq'));
  return m ? { number: Number(m[1]), method: m[2] } : { number: 0, method: '' };
}

/** A parameter after the address: `;tag=`, `;branch=`. */
export function param(value, name) {
  const outside = String(value ?? '').replace(/^[^<]*<[^>]*>/, '');
  const m = new RegExp(`;\\s*${name}\\s*=\\s*("[^"]*"|[^;\\s,]+)`, 'i').exec(outside);
  return m ? m[1].replace(/^"|"$/g, '') : '';
}

/** `"Dana" <sip:1001@host>;tag=x`, taken apart. */
export function nameAddr(value) {
  const text = String(value ?? '');
  const bracketed = /^\s*(?:"((?:[^"\\]|\\.)*)"|([^<"]*?))\s*<([^>]*)>/.exec(text);
  const uri = bracketed ? bracketed[3] : text.split(';')[0].trim();
  const m = /^sips?:(?:([^@;?]*)@)?([^;?]*)/i.exec(uri);
  return {
    name: bracketed ? (bracketed[1] ?? bracketed[2] ?? '').replace(/\\(.)/g, '$1').trim() : '',
    uri,
    user: m?.[1] ? decodeURIComponentSafely(m[1].split(':')[0]) : '',
    host: m?.[2] ?? '',
  };
}

const decodeURIComponentSafely = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/**
 * Anything going into a message, with what would end the line taken out. The
 * account comes out of a phone's file, and a template is something a person
 * wrote: a line break in a name must not become a header.
 */
export const safe = (value) => String(value ?? '').replace(/[\r\n\0]/g, ' ');

export function formatMessage(first, headers, body = '') {
  const length = Buffer.byteLength(body, 'utf8');
  const lines = [safe(first), ...headers.map(([n, v]) => `${n}: ${safe(v)}`), `Content-Length: ${length}`];
  return Buffer.from(`${lines.join('\r\n')}\r\n\r\n${body}`, 'utf8');
}

export const token = (bytes = 8) => randomBytes(bytes).toString('hex');

/* -------------------------------------------------------------- digest -- */

const HASHES = { MD5: 'md5', 'SHA-256': 'sha256' };

/** `Digest realm="x", nonce="y"` as an object. */
export function parseChallenge(value) {
  const m = /^\s*Digest\s+(.*)$/is.exec(String(value ?? ''));
  if (!m) return null;
  const out = {};
  for (const [, name, quoted, bare] of m[1].matchAll(/([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g)) {
    out[name.toLowerCase()] = quoted !== undefined ? quoted.replace(/\\(.)/g, '$1') : bare;
  }
  return out.nonce === undefined ? null : out;
}

/**
 * The answer to a challenge, or null when it asks for something no phone here
 * can do. The password never leaves this function.
 */
export function answerChallenge({ challenge, method, uri, user, password, count = 1, cnonce = token(8) }) {
  const name = String(challenge.algorithm || 'MD5').toUpperCase();
  const hash = HASHES[name];
  if (!hash) return null;
  const h = (s) => createHash(hash).update(s, 'utf8').digest('hex');
  const qop = String(challenge.qop ?? '').split(',').map((q) => q.trim().toLowerCase()).filter(Boolean);
  if (qop.length && !qop.includes('auth')) return null;
  const nc = count.toString(16).padStart(8, '0');
  const ha1 = h(`${user}:${challenge.realm ?? ''}:${password}`);
  const ha2 = h(`${method}:${uri}`);
  const response = qop.length
    ? h(`${ha1}:${challenge.nonce}:${nc}:${cnonce}:auth:${ha2}`)
    : h(`${ha1}:${challenge.nonce}:${ha2}`);
  const quote = (s) => `"${String(s ?? '').replace(/(["\\])/g, '\\$1')}"`;
  return [
    `Digest username=${quote(user)}`,
    `realm=${quote(challenge.realm)}`,
    `nonce=${quote(challenge.nonce)}`,
    `uri=${quote(uri)}`,
    `response=${quote(response)}`,
    `algorithm=${name}`,
    ...(challenge.opaque !== undefined ? [`opaque=${quote(challenge.opaque)}`] : []),
    ...(qop.length ? ['qop=auth', `nc=${nc}`, `cnonce=${quote(cnonce)}`] : []),
  ].join(', ');
}

/* ----------------------------------------------------------------- SDP -- */

/** The numbers RTP fixes for good; everything else is given one per call. */
const STATIC = { 0: 'PCMU/8000', 3: 'GSM/8000', 8: 'PCMA/8000', 9: 'G722/8000', 18: 'G729/8000' };

/** SDP's names, as this project's (lib/codecs.js). */
const NAMES = {
  pcmu: 'ulaw', pcma: 'alaw', g722: 'g722', opus: 'opus', g729: 'g729', gsm: 'gsm', ilbc: 'ilbc', 'g726-32': 'g726', speex: 'speex',
};

/** The audio in an offer or an answer. Null when there is none. */
export function parseSdp(body) {
  let address = '';
  let audio = null;
  let inAudio = false;
  const session = { direction: 'sendrecv' };
  for (const line of String(body ?? '').split(/\r?\n/)) {
    const [, type, value] = /^([a-z])=(.*)$/.exec(line) ?? [];
    if (!type) continue;
    if (type === 'm') {
      const [kind, port, proto, ...types] = value.trim().split(/\s+/);
      inAudio = kind === 'audio' && !audio;
      if (inAudio) audio = { address: '', port: Number(port.split('/')[0]), proto, types: types.map(Number), maps: {}, crypto: [], direction: null };
      continue;
    }
    const target = inAudio ? audio : audio ? null : session;
    if (!target) continue;
    if (type === 'c') {
      const at = value.trim().split(/\s+/)[2]?.split('/')[0] ?? '';
      if (inAudio) audio.address = at;
      else address = at;
    }
    if (type !== 'a') continue;
    if (/^(sendrecv|sendonly|recvonly|inactive)$/.test(value)) target.direction = value;
    if (!inAudio) continue;
    const map = /^rtpmap:(\d+)\s+(\S+)/.exec(value);
    if (map) audio.maps[map[1]] = map[2];
    const crypto = /^crypto:(\d+)\s+(\S+)\s+inline:([A-Za-z0-9+/=]+)/.exec(value);
    if (crypto) audio.crypto.push({ tag: crypto[1], suite: crypto[2], key: crypto[3] });
  }
  if (!audio) return null;
  const codecs = audio.types
    .map((pt) => ({ pt, map: audio.maps[pt] ?? STATIC[pt] ?? '' }))
    .filter((c) => c.map && !/^telephone-event/i.test(c.map))
    .map((c) => ({ pt: c.pt, name: NAMES[c.map.split('/')[0].toLowerCase()] ?? c.map.split('/')[0].toLowerCase() }));
  const events = audio.types.find((pt) => /^telephone-event\/8000/i.test(audio.maps[pt] ?? ''));
  return {
    address: audio.address || address,
    port: audio.port,
    proto: audio.proto,
    codecs,
    events: events ?? null,
    crypto: audio.crypto,
    direction: audio.direction ?? session.direction,
  };
}

const RTPMAP = { ulaw: [0, 'PCMU/8000'], alaw: [8, 'PCMA/8000'], g722: [9, 'G722/8000'] };

/** One audio line, offering or answering. */
export function formatSdp({ address, port, codecs, crypto = null, events = 101, version = 1, session = Date.now() % 1e9 }) {
  const list = codecs.map((c) => (typeof c === 'string' ? { name: c, pt: RTPMAP[c][0] } : c));
  return [
    'v=0',
    `o=- ${session} ${version} IN IP4 ${address}`,
    's=-',
    `c=IN IP4 ${address}`,
    't=0 0',
    `m=audio ${port} ${crypto ? 'RTP/SAVP' : 'RTP/AVP'} ${[...list.map((c) => c.pt), ...(events === null ? [] : [events])].join(' ')}`,
    ...list.map((c) => (RTPMAP[c.name] ? `a=rtpmap:${c.pt} ${RTPMAP[c.name][1]}` : c.map ? `a=rtpmap:${c.pt} ${c.map}` : '')).filter(Boolean),
    ...(events === null ? [] : [`a=rtpmap:${events} telephone-event/8000`, `a=fmtp:${events} 0-15`]),
    ...(crypto ? [`a=crypto:${crypto.tag} ${crypto.suite} inline:${crypto.key}`] : []),
    'a=ptime:20',
    'a=sendrecv',
    '',
  ].join('\r\n');
}
