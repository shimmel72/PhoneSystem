/**
 * Reading one test call out of Asterisk's own log, for scripts/call-trace.mjs.
 *
 * Pure functions over the text of a log channel the script adds for the
 * duration of the trace (`logger add channel ... verbose(3),dtmf`), with the
 * SIP logger and RTP debugging on. Kept apart from the script so the parsing
 * can be tested against real Asterisk output without a switch.
 *
 * What it answers is the two questions that cannot be answered from the
 * portal: where a keypress stops (the phone never sent it, the switch never
 * read it, or the switch never passed it on), and how a call ended (who said
 * what, and whether the other side ever confirmed it).
 *
 * The log carries digest authentication headers. Nothing here returns one:
 * redactSip() is applied to every SIP message kept, and the raw log is
 * deleted by the script once it has been read.
 */

const HEADER = /^\[([^\]]{6,40})\] (VERBOSE|DTMF|NOTICE|WARNING|ERROR|DEBUG)\[(\d+)\](?:\[(C-[0-9a-f]+)\])? ([\w.-]+): ?(.*)$/;
const SIP_BANNER = /<--- (Received|Transmitting) SIP (request|response) \((\d+) bytes\) (?:from|to) (\w+):(.+?) --->/;
const RTP_LINE = /(Got  RTP packet from|Sent RTP packet to|Got  RTP RFC2833 from|Sent RTP DTMF packet to|Sent RTP P2P packet to)\s+(\S+?)(?: \(via ICE\))? \(type (\d+)(?:, seq (\d+), ts (\d+))?, len (\d+)(?:, mark \d, event ([0-9a-f]{8}), end (\d))?/;
const DTMF_END = /^DTMF end '([0-9A-D*#])' received on (\S+?), duration (\d+) ms/;

/** Headers that carry a credential, in full or compact form. */
const SECRET_HEADERS = /^(Authorization|Proxy-Authorization|WWW-Authenticate|Proxy-Authenticate)\s*:/i;

/** RFC 4733 event numbers as the key a person pressed. */
const EVENT_KEYS = '0123456789*#ABCD';

/** Log text as records: the header line, with any lines that continue it. */
export function parseLog(text) {
  const records = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = HEADER.exec(line);
    if (m) {
      records.push({ time: m[1], level: m[2], call: m[4] || '', source: m[5], text: m[6], more: [] });
    } else if (records.length) {
      records[records.length - 1].more.push(line);
    }
  }
  return records;
}

/** A SIP message with its credentials taken out. */
export function redactSip(lines) {
  return lines.map((l) => (SECRET_HEADERS.test(l) ? l.replace(/:.*/, ': [removed]') : l));
}

const COMPACT = { i: 'call-id', f: 'from', t: 'to', c: 'content-type', m: 'contact', l: 'content-length', v: 'via' };

/** One SIP log record as a message: direction, peer, first line, headers, body. */
export function parseSip(record) {
  const banner = SIP_BANNER.exec(record.text);
  if (!banner) return null;
  const lines = record.more.slice();
  while (lines.length && !lines[0].trim()) lines.shift();
  const first = lines.shift() ?? '';
  const headers = {};
  let i = 0;
  for (; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim()) break;
    const h = /^([A-Za-z0-9-]+)\s*:\s*(.*)$/.exec(l);
    if (!h) continue;
    const name = COMPACT[h[1].toLowerCase()] ?? h[1].toLowerCase();
    if (!(name in headers)) headers[name] = h[2].trim();
  }
  const body = lines.slice(i + 1);
  const req = /^([A-Z]+) (\S+) SIP\/2\.0/.exec(first);
  const res = /^SIP\/2\.0 (\d{3})\s*(.*)$/.exec(first);
  const cseq = /^(\d+)\s+([A-Z]+)/.exec(headers.cseq ?? '') ?? [];
  return {
    time: record.time,
    dir: banner[1] === 'Received' ? 'in' : 'out',
    transport: banner[4],
    peer: banner[5],
    method: req ? req[1] : null,
    uri: req ? req[2] : null,
    code: res ? Number(res[1]) : null,
    reason: res ? res[2].trim() : null,
    cseq: Number(cseq[1]) || 0,
    cseqMethod: cseq[2] || (req ? req[1] : ''),
    callId: headers['call-id'] ?? '',
    headers,
    body,
    raw: [record.text, ...redactSip(record.more)],
  };
}

/** What an SDP body offers: codecs by name, telephone-event, and where the media goes. */
export function parseSdp(body) {
  const text = body.join('\n');
  if (!/^v=0/m.test(text)) return null;
  const media = /^m=audio (\d+) \S+ ([\d ]+)/m.exec(text);
  const conn = /^c=IN IP[46] (\S+)/m.exec(text);
  const maps = {};
  for (const m of text.matchAll(/^a=rtpmap:(\d+) ([^\s/]+)\/(\d+)/gm)) maps[m[1]] = { name: m[2], rate: Number(m[3]) };
  const order = media ? media[2].trim().split(/\s+/) : Object.keys(maps);
  // Static payload types need no rtpmap; name the common ones.
  const STATIC = { 0: 'PCMU', 8: 'PCMA', 9: 'G722', 18: 'G729', 3: 'GSM' };
  const all = order.map((pt) => ({ pt: Number(pt), ...(maps[pt] ?? { name: STATIC[pt] ?? `pt${pt}`, rate: 8000 }) }));
  const direction = /^a=(sendrecv|sendonly|recvonly|inactive)/m.exec(text)?.[1] ?? 'sendrecv';
  return {
    address: conn ? conn[1] : '',
    port: media ? Number(media[1]) : 0,
    codecs: all.filter((c) => !/telephone-event/i.test(c.name)).map((c) => c.name),
    events: all.filter((c) => /telephone-event/i.test(c.name)).map((c) => ({ pt: c.pt, rate: c.rate })),
    direction,
  };
}

/** A key carried in a SIP INFO body: application/dtmf-relay "Signal=5", or application/dtmf "5". */
export function infoDigit(msg) {
  if (msg.method !== 'INFO') return null;
  const type = (msg.headers['content-type'] ?? '').toLowerCase();
  const text = msg.body.join('\n');
  if (type.includes('dtmf-relay')) return /Signal\s*=\s*([0-9A-D*#]|1[0-1])/i.exec(text)?.[1] ?? null;
  if (type.includes('application/dtmf')) return /^\s*([0-9A-D*#])\s*$/m.exec(text)?.[1] ?? null;
  return null;
}

const QUIET_METHODS = new Set(['REGISTER', 'OPTIONS', 'SUBSCRIBE', 'NOTIFY', 'PUBLISH', 'MESSAGE']);
const REFUSALS = new Set([100, 401, 403, 404, 407]);

/**
 * Everything one trace shows, gathered: the SIP dialogs of real calls, the
 * keys each RTP stream carried, the keys each channel read, and what the
 * dialplan did. The noise of a switch on a public address -- registrations,
 * keepalives, and strangers' INVITEs refused before they reached anything --
 * is counted, not kept.
 */
export function analyse(text) {
  const records = parseLog(text);
  const dialogs = new Map();
  const streams = new Map();
  const channels = new Map();
  const calls = new Map();
  const noise = { registrations: 0, refusedInvites: 0, refusedFrom: new Set() };

  for (const r of records) {
    if (r.source === 'res_pjsip_logger.c') {
      const msg = parseSip(r);
      if (!msg || !msg.callId) continue;
      if (!dialogs.has(msg.callId)) dialogs.set(msg.callId, { callId: msg.callId, messages: [] });
      dialogs.get(msg.callId).messages.push(msg);
      continue;
    }
    if (r.source === 'res_rtp_asterisk.c') {
      const m = RTP_LINE.exec(r.text);
      if (!m) continue;
      const [, kind, addr, type, , ts, , event, end] = m;
      const dir = kind.startsWith('Got') ? 'in' : 'out';
      const key = `${dir} ${addr}`;
      if (!streams.has(key)) {
        streams.set(key, { dir, address: addr, audio: 0, types: new Set(), keys: [], dtmfTs: new Set(), dtmfPackets: 0, p2p: 0, first: r.time, last: r.time });
      }
      const s = streams.get(key);
      s.last = r.time;
      if (kind.includes('RFC2833')) {
        // Each key's end packet is sent three times; one key per timestamp.
        if (end === '1' && !s.dtmfTs.has(ts)) {
          s.dtmfTs.add(ts);
          // Asterisk prints the event number alone, as %08x.
          s.keys.push(EVENT_KEYS[parseInt(event, 16)] ?? '?');
        }
        s.dtmfPackets++;
      } else if (kind.includes('DTMF')) {
        if (!s.dtmfTs.has(ts)) s.dtmfTs.add(ts);
        s.dtmfPackets++;
      } else if (kind.includes('P2P')) {
        s.p2p++;
        s.types.add(Number(type));
      } else {
        s.audio++;
        s.types.add(Number(type));
      }
      continue;
    }
    if (r.level === 'DTMF') {
      const m = DTMF_END.exec(r.text);
      if (m) {
        if (!channels.has(m[2])) channels.set(m[2], []);
        channels.get(m[2]).push(m[1]);
      }
      continue;
    }
    if (r.call && r.level === 'VERBOSE') {
      if (!calls.has(r.call)) calls.set(r.call, { id: r.call, first: r.time, last: r.time, steps: [] });
      const c = calls.get(r.call);
      c.last = r.time;
      const step = dialplanStep(r);
      if (step && c.steps[c.steps.length - 1] !== step) c.steps.push(step);
    }
  }

  const kept = [];
  for (const d of dialogs.values()) {
    const first = d.messages.find((m) => m.method) ?? d.messages[0];
    d.firstMethod = first?.method ?? d.messages[0]?.cseqMethod ?? '';
    if (QUIET_METHODS.has(d.firstMethod)) {
      noise.registrations++;
      continue;
    }
    if (d.firstMethod === 'INVITE' && first.dir === 'in') {
      const ours = d.messages.filter((m) => m.dir === 'out' && m.code);
      const others = d.messages.filter((m) => m.method && !['INVITE', 'ACK'].includes(m.method));
      // A stranger's INVITE: the switch only ever said 401/403/404 to it.
      // A real phone's call starts the same way (401, then the INVITE again
      // with credentials) and goes on to 100/180/200, so it stays.
      if (ours.some((m) => m.code >= 400) && ours.every((m) => REFUSALS.has(m.code)) && !others.length) {
        noise.refusedInvites++;
        noise.refusedFrom.add(first.peer.replace(/:\d+$/, ''));
        continue;
      }
    }
    kept.push(summariseDialog(d));
  }

  return {
    dialogs: kept.sort((a, b) => a.order - b.order),
    streams: [...streams.values()].map((s) => ({ ...s, types: [...s.types], dtmfKeys: s.dtmfTs.size, dtmfTs: undefined })),
    channels: [...channels.entries()].map(([channel, keys]) => ({ channel, keys })),
    calls: [...calls.values()].filter((c) => c.steps.length),
    noise: { ...noise, refusedFrom: [...noise.refusedFrom] },
  };
}

/** The dialplan lines worth reading, shortened. */
function dialplanStep(r) {
  const exec = /^Executing \[([^\]]+)\] (\w+)\("([^"]*)", "(.*)"\) in new stack$/.exec(r.text);
  if (exec) {
    const [, where, app, , args] = exec;
    if (!/^(Dial|Queue|Answer|Playback|Background|Read|WaitExten|VoiceMail|VMAuthenticate|Hangup|Busy|Congestion|ChannelRedirect|Transfer|ConfBridge|Page|Set)$/i.test(app)) return null;
    if (app === 'Set' && !/^(DYNAMIC_FEATURES|__TRANSFER_CONTEXT)=/.test(args)) return null;
    return `${where} ${app}(${args.length > 80 ? `${args.slice(0, 77)}...` : args})`;
  }
  if (r.source === 'app_dial.c') {
    if (/is ringing|is making progress|answered|is busy|is circuit-busy|Everyone is busy|Nobody picked up|Called /.test(r.text)) {
      return r.text.replace(/^-- /, '').slice(0, 140);
    }
  }
  if (r.source === 'pbx.c' && /Auto fallthrough/.test(r.text)) return r.text.slice(0, 140);
  return null;
}

let ordinal = 0;

/** One SIP dialog, as what happened and what is wrong with it. */
function summariseDialog(d) {
  const msgs = d.messages;
  const first = msgs.find((m) => m.method) ?? msgs[0];
  const user = (h) => /sip:([^@;>]+)@/.exec(h ?? '')?.[1] ?? '';
  const peer = first.peer;
  const agent = msgs.find((m) => m.dir === 'in' && (m.headers['user-agent'] || m.headers.server));
  const steps = [];
  for (const m of msgs) {
    const label = m.method ?? `${m.code} ${m.reason}`.trim();
    const sdp = parseSdp(m.body);
    const digit = infoDigit(m);
    const step = { time: m.time, dir: m.dir, label, cseq: m.cseq, cseqMethod: m.cseqMethod, code: m.code, method: m.method, sdp, digit, count: 1 };
    const prev = steps[steps.length - 1];
    // A retransmission is the same message again: collapse it and count.
    if (prev && prev.dir === step.dir && prev.label === step.label && prev.cseq === step.cseq) {
      prev.count++;
      prev.lastTime = m.time;
      continue;
    }
    steps.push(step);
  }

  const invite = first.method === 'INVITE' ? first : null;
  const inviteDir = invite?.dir;
  const finals = steps.filter((s) => s.code >= 200 && s.cseqMethod === 'INVITE');
  const final = finals[finals.length - 1] ?? null;
  const acked = final && steps.some((s) => s.method === 'ACK' && s.dir === inviteDir && steps.indexOf(s) > steps.indexOf(final));
  const bye = steps.find((s) => s.method === 'BYE');
  const byeAnswered = bye && steps.some((s) => s.cseqMethod === 'BYE' && s.code && s.dir !== bye.dir);
  const cancel = steps.find((s) => s.method === 'CANCEL');
  const sdps = steps.filter((s) => s.sdp);
  const infoKeys = steps.filter((s) => s.digit).map((s) => ({ dir: s.dir, key: s.digit }));
  const media = sdps.map((s) => ({ dir: s.dir, address: `${s.sdp.address}:${s.sdp.port}`, codecs: s.sdp.codecs, events: s.sdp.events, direction: s.sdp.direction }));

  const findings = [];
  if (invite) {
    const them = inviteDir === 'in' ? 'the switch' : 'the far end';
    const answerer = inviteDir === 'in' ? 'switch' : 'far end';
    if (!final) {
      findings.push(cancel ? `cancelled by ${cancel.dir === 'in' ? 'the far end' : 'the switch'} before any answer` : 'no final answer to the INVITE in the trace (still ringing, or the answer never arrived)');
    } else if (final.code < 300) {
      if (!acked) {
        findings.push(
          `${answerer === 'switch' ? 'the switch answered (200 OK)' : 'the far end answered (200 OK)'}${final.count > 1 ? `, sent ${final.count} times,` : ''} and no ACK came back: ` +
            `${answerer === 'switch' ? 'the caller' : 'the switch'} never received the answer, so its side keeps ringing while the other has a call`,
        );
      }
    } else {
      findings.push(`refused by ${them === 'the switch' ? 'the switch' : 'the far end'}: ${final.label}`);
    }
    const offer = sdps.find((s) => s.dir === inviteDir);
    const answer = sdps.find((s) => s.dir !== inviteDir);
    if (offer && answer) {
      if (!answer.sdp.events.length) {
        findings.push(
          offer.sdp.events.length
            ? 'telephone-event was offered and not accepted: keys on this leg can only travel as SIP INFO'
            : 'neither side offered telephone-event: keys on this leg can only travel as SIP INFO',
        );
      }
      if (answer.sdp.direction !== 'sendrecv') findings.push(`the answer's media is ${answer.sdp.direction}`);
    }
    if (final && final.code < 300 && !bye) findings.push('no BYE in the trace: the call was still up when it stopped');
    if (bye && !byeAnswered) findings.push(`BYE from ${bye.dir === 'in' ? 'the far end' : 'the switch'} was never answered: the other side may still hold the call`);
  }

  return {
    order: ordinal++,
    callId: d.callId,
    peer,
    agent: agent ? agent.headers['user-agent'] || agent.headers.server : '',
    method: first.method,
    direction: inviteDir === 'in' ? 'into the switch' : 'out of the switch',
    from: user(first.headers.from),
    to: user(first.headers.to) || user(first.uri),
    start: first.time,
    end: msgs[msgs.length - 1].time,
    steps,
    final: final ? final.label : null,
    answered: Boolean(final && final.code < 300),
    acked: Boolean(acked),
    endedBy: bye ? (bye.dir === 'in' ? 'far end' : 'switch') : null,
    media,
    infoKeys,
    findings,
    raw: msgs.flatMap((m) => [...m.raw, '']),
  };
}

/** The streams that belong to a dialog: RTP to or from an address its SDP named. */
export function streamsFor(dialog, streams) {
  const named = new Set(dialog.media.filter((m) => m.dir === 'in').map((m) => m.address));
  return streams.filter((s) => named.has(s.address));
}

/** One line per SIP step, arrows from the switch's point of view. */
export function renderSteps(steps) {
  return steps.map((s) => {
    const arrow = s.dir === 'out' ? '-->' : '<--';
    const times = s.count > 1 ? ` (x${s.count}, until ${s.lastTime})` : '';
    const sdp = s.sdp
      ? `  [SDP ${s.sdp.address}:${s.sdp.port} ${s.sdp.codecs.join(',')}${s.sdp.events.length ? ` + telephone-event/${s.sdp.events.map((e) => e.rate).join('/')}` : ', no telephone-event'}${s.sdp.direction !== 'sendrecv' ? ` ${s.sdp.direction}` : ''}]`
      : '';
    const key = s.digit ? `  [key ${s.digit}]` : '';
    return `${s.time}  ${arrow} ${s.label}${times}${sdp}${key}`;
  });
}

/**
 * The report a person reads -- and can paste: no credentials, and nothing a
 * stranger could use. Peer addresses stay in, because "which address" is half
 * of every answer here.
 */
export function report(result, { carrierAddresses = [] } = {}) {
  const out = [];
  const isCarrier = (peer) => carrierAddresses.some((a) => peer.startsWith(`${a}:`) || peer === a);
  const { dialogs, streams, channels, calls, noise } = result;

  if (!dialogs.length && !calls.length) {
    out.push('No call was traced. Place the call while the trace is running (it waits for Enter, or for the time limit).');
  }

  for (const c of calls) {
    out.push(`Call ${c.id}  ${c.first} - ${c.last}`);
    for (const s of c.steps.slice(0, 25)) out.push(`    ${s}`);
    if (c.steps.length > 25) out.push(`    ... ${c.steps.length - 25} more steps in the saved trace`);
    out.push('');
  }

  if (channels.length) {
    out.push('Keys the switch read (after the phone or carrier delivered them):');
    for (const ch of channels) out.push(`    ${ch.channel}: ${ch.keys.join(' ')}`);
    out.push('');
  } else if (dialogs.length) {
    out.push('Keys the switch read: none.', '');
  }

  for (const d of dialogs) {
    const who = isCarrier(d.peer) ? 'carrier' : d.agent || 'phone or device';
    out.push(`SIP ${d.method} ${d.direction}, ${d.peer} (${who})  from ${d.from || '?'} to ${d.to || '?'}`);
    for (const line of renderSteps(d.steps)) out.push(`    ${line}`);
    const legStreams = streamsFor(d, streams);
    for (const s of legStreams) {
      const what = s.dir === 'in' ? 'from' : 'to';
      const keys = s.dir === 'in' ? (s.keys.length ? `keys ${s.keys.join(' ')}` : 'no keys') : `${s.dtmfKeys} key${s.dtmfKeys === 1 ? '' : 's'} sent`;
      out.push(`    RTP ${what} ${s.address}: ${s.audio} audio packets${s.p2p ? `, ${s.p2p} relayed` : ''}, ${keys} (RFC 2833)`);
    }
    if (d.answered && d.media.some((m) => m.dir === 'in') && !legStreams.some((s) => s.dir === 'in')) {
      out.push('    RTP from the address its SDP named: nothing arrived (NAT, a firewall, or media going elsewhere)');
    }
    for (const k of d.infoKeys) out.push(`    SIP INFO key ${k.key} ${k.dir === 'in' ? 'received' : 'sent'}`);
    for (const f of d.findings) out.push(`    !! ${f}`);
    out.push('');
  }

  // Streams no dialog's SDP named -- media from an address nobody announced,
  // which is what NAT looks like.
  const named = new Set(dialogs.flatMap((d) => streamsFor(d, streams)));
  const strays = streams.filter((s) => !named.has(s));
  if (strays.length) {
    out.push('RTP to or from addresses no SDP named (usually NAT rewriting the port):');
    for (const s of strays) {
      out.push(`    ${s.dir === 'in' ? 'from' : 'to'} ${s.address}: ${s.audio} audio packets, ${s.dir === 'in' ? `keys ${s.keys.join(' ') || 'none'}` : `${s.dtmfKeys} keys sent`}`);
    }
    out.push('');
  }

  if (noise.registrations || noise.refusedInvites) {
    out.push(
      `Left out: ${noise.registrations} registration/keepalive exchange${noise.registrations === 1 ? '' : 's'}` +
        `${noise.refusedInvites ? `, ${noise.refusedInvites} INVITE${noise.refusedInvites === 1 ? '' : 's'} the switch refused before anything rang (from ${noise.refusedFrom.slice(0, 5).join(', ')}${noise.refusedFrom.length > 5 ? ', ...' : ''})` : ''}.`,
    );
  }
  return out.join('\n');
}
