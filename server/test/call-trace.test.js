import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyse, parseSdp, redactSip, report } from '../../scripts/lib/call-trace.mjs';

/**
 * scripts/call-trace.mjs reads one test call back out of Asterisk's log. The
 * fixture is real Asterisk 20.6 output from a log channel added the way the
 * script adds one, with the SIP logger and RTP debugging on: a call that
 * answered and carried keys 1 2 # as RFC 2833, one refused 486 Busy Here,
 * and one refused 403.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const real = fs.readFileSync(path.join(here, 'fixtures', 'call-trace-asterisk20.txt'), 'utf8');

/** A SIP message as the logger writes it. */
const sip = (time, dir, peer, lines) =>
  [
    `[Nov  6 10:00:${time}] VERBOSE[100] res_pjsip_logger.c: <--- ${dir === 'in' ? 'Received' : 'Transmitting'} SIP ${/^SIP\/2\.0/.test(lines[0]) ? 'response' : 'request'} (500 bytes) ${dir === 'in' ? 'from' : 'to'} UDP:${peer} --->`,
    ...lines,
    '',
  ].join('\n');

describe('reading a call trace', () => {
  test('real Asterisk output: the answered call, its keys, and the two refusals', () => {
    const r = analyse(real);
    const invites = r.dialogs.filter((d) => d.method === 'INVITE');
    assert.equal(invites.length, 4);
    const [first, busy, declined, keys] = invites;
    assert.equal(first.answered, true);
    assert.equal(first.acked, true);
    assert.equal(first.endedBy, 'far end');
    assert.equal(busy.final, '486 Busy Here');
    assert.ok(busy.findings.some((f) => /refused by the far end: 486 Busy Here/.test(f)));
    assert.equal(declined.final, '403 Forbidden');
    assert.deepEqual(keys.media[0].codecs, ['opus', 'PCMU', 'PCMA']);
    assert.deepEqual(keys.media[0].events, [{ pt: 101, rate: 8000 }]);

    // The keys, read by the switch and sent on as RFC 2833.
    assert.deepEqual(r.channels, [{ channel: 'Local/keys@out-00000003;2', keys: ['1', '2', '#'] }]);
    const out = r.streams.find((s) => s.dir === 'out' && s.dtmfKeys);
    assert.equal(out.dtmfKeys, 3, 'three keys, however many packets each took');

    const text = report(r);
    assert.match(text, /<-- 486 Busy Here/);
    assert.match(text, /3 keys sent \(RFC 2833\)/);
    assert.match(text, /Local\/keys@out-00000003;2: 1 2 #/);
    assert.match(text, /Dial\(PJSIP\/busy@far,20\)/);
  });

  test('credentials never reach the report or the saved trace', () => {
    const log = [
      sip('01', 'in', '198.51.100.7:5060', [
        'INVITE sip:+12165550100@switch SIP/2.0',
        'Call-ID: call-1',
        'CSeq: 2 INVITE',
        'From: <sip:1001@switch>;tag=a',
        'To: <sip:+12165550100@switch>',
        'Authorization: Digest username="1001", realm="asterisk", nonce="abc", response="0123456789abcdef"',
        'Content-Length: 0',
      ]),
      sip('01', 'out', '198.51.100.7:5060', [
        'SIP/2.0 401 Unauthorized',
        'Call-ID: call-1',
        'CSeq: 1 INVITE',
        'WWW-Authenticate: Digest realm="asterisk",nonce="xyz"',
      ]),
      sip('02', 'out', '198.51.100.7:5060', ['SIP/2.0 180 Ringing', 'Call-ID: call-1', 'CSeq: 2 INVITE']),
    ].join('\n');
    const r = analyse(log);
    const raw = r.dialogs[0].raw.join('\n');
    assert.doesNotMatch(raw, /0123456789abcdef|nonce/);
    assert.match(raw, /Authorization: \[removed\]/);
    assert.doesNotMatch(report(r), /0123456789abcdef|nonce/);
    assert.deepEqual(redactSip(['Proxy-Authorization: Digest x', 'To: <sip:a@b>']), ['Proxy-Authorization: [removed]', 'To: <sip:a@b>']);
  });

  test("strangers' INVITEs and registrations are counted, not shown", () => {
    const log = [
      sip('01', 'in', '45.95.1.2:5070', ['INVITE sip:0011972@switch SIP/2.0', 'Call-ID: scan-1', 'CSeq: 1 INVITE']),
      sip('01', 'out', '45.95.1.2:5070', ['SIP/2.0 401 Unauthorized', 'Call-ID: scan-1', 'CSeq: 1 INVITE']),
      sip('02', 'in', '45.95.1.3:5070', ['REGISTER sip:switch SIP/2.0', 'Call-ID: reg-1', 'CSeq: 1 REGISTER']),
      sip('02', 'out', '45.95.1.3:5070', ['SIP/2.0 401 Unauthorized', 'Call-ID: reg-1', 'CSeq: 1 REGISTER']),
    ].join('\n');
    const r = analyse(log);
    assert.equal(r.dialogs.length, 0);
    assert.equal(r.noise.refusedInvites, 1);
    assert.equal(r.noise.registrations, 1);
    assert.match(report(r), /1 INVITE the switch refused before anything rang \(from 45\.95\.1\.2\)/);
  });

  test('an answer nobody acknowledged is called out -- the caller keeps ringing', () => {
    const ok = ['SIP/2.0 200 OK', 'Call-ID: c2', 'CSeq: 1 INVITE', 'Content-Type: application/sdp', '', 'v=0', 'c=IN IP4 203.0.113.1', 'm=audio 10000 RTP/AVP 0 101', 'a=rtpmap:101 telephone-event/8000'];
    const log = [
      sip('01', 'in', '192.76.120.10:5060', ['INVITE sip:+12165550100@switch SIP/2.0', 'Call-ID: c2', 'CSeq: 1 INVITE', 'Content-Type: application/sdp', '', 'v=0', 'c=IN IP4 192.76.120.50', 'm=audio 30000 RTP/AVP 0 8 101', 'a=rtpmap:101 telephone-event/8000']),
      sip('01', 'out', '192.76.120.10:5060', ['SIP/2.0 100 Trying', 'Call-ID: c2', 'CSeq: 1 INVITE']),
      sip('05', 'out', '192.76.120.10:5060', ok),
      sip('06', 'out', '192.76.120.10:5060', ok),
      sip('08', 'out', '192.76.120.10:5060', ok),
    ].join('\n');
    const [d] = analyse(log).dialogs;
    assert.equal(d.answered, true);
    assert.equal(d.acked, false);
    assert.ok(d.findings.some((f) => /the switch answered \(200 OK\), sent 3 times, and no ACK came back/.test(f)), d.findings.join('\n'));
    const text = report(analyse(log), { carrierAddresses: ['192.76.120.10'] });
    assert.match(text, /\(carrier\)/);
    assert.match(text, /--> 200 OK \(x3, until Nov {2}6 10:00:08\)/);
  });

  test('keys arriving as RFC 2833 are read off the stream, once each', () => {
    const rfc = (seq, ts, event, end) =>
      `[Nov  6 10:00:03] VERBOSE[101] res_rtp_asterisk.c: Got  RTP RFC2833 from   198.51.100.7:12000 (type 101, seq ${seq}, ts ${ts}, len 000004, mark 0, event ${event}, end ${end}, duration 00800) `;
    const log = [
      rfc('000010', '001000', '00000005', 0),
      rfc('000011', '001000', '00000005', 1),
      rfc('000012', '001000', '00000005', 1),
      rfc('000013', '001000', '00000005', 1),
      rfc('000020', '009000', '0000000b', 1),
      rfc('000021', '009000', '0000000b', 1),
      '[Nov  6 10:00:03] VERBOSE[101] res_rtp_asterisk.c: Got  RTP packet from    198.51.100.7:12000 (type 00, seq 000022, ts 009160, len 000160)',
      "[Nov  6 10:00:03] DTMF[102][C-00000001] channel.c: DTMF end '5' received on PJSIP/1001-00000001, duration 100 ms",
    ].join('\n');
    const r = analyse(log);
    const s = r.streams.find((x) => x.dir === 'in');
    assert.deepEqual(s.keys, ['5', '#']);
    assert.equal(s.audio, 1);
    assert.deepEqual(r.channels, [{ channel: 'PJSIP/1001-00000001', keys: ['5'] }]);
  });

  test('an SDP without telephone-event is said to be one', () => {
    const sdp = parseSdp(['v=0', 'c=IN IP4 10.0.0.5', 'm=audio 4000 RTP/AVP 0 8', 'a=sendonly']);
    assert.deepEqual(sdp, { address: '10.0.0.5', port: 4000, codecs: ['PCMU', 'PCMA'], events: [], direction: 'sendonly' });
  });
});
