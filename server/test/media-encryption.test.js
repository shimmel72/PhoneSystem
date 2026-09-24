import assert from 'node:assert/strict';
import { describe, test, beforeEach } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * What the switch offers a handset, and whether it will settle for less.
 *
 * Both defaults here were the other way round until recently, and both failed
 * in the same direction: silently, in favour of a call nobody could tell was
 * unencrypted. These are the assertions that stop them drifting back.
 *
 * Loaded fresh per case because both answers are read from the environment and
 * from the switch's own configuration on disk.
 */

const ORIGINAL = { ...process.env };
let dir;

async function sip() {
  // A query string defeats the module cache, so each case sees its own env.
  return import(`../src/lib/sip.js?case=${Math.random().toString(36).slice(2)}`);
}

beforeEach(() => {
  for (const key of ['SRTP_REQUIRED', 'SIP_DEFAULT_TRANSPORT', 'ASTERISK_ETC']) delete process.env[key];
  Object.assign(process.env, ORIGINAL);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pjsip-'));
  process.env.ASTERISK_ETC = dir;
});

const writeTransports = (body) => fs.writeFileSync(path.join(dir, 'pjsip.conf'), body);

describe('whether a TLS handset may decline to encrypt the audio', () => {
  /**
   * media_encryption_optimistic=yes offers SRTP and accepts plain RTP when the
   * phone answers with it. The portal reports the device as being on TLS the
   * whole time, which is true, and is about the signalling.
   */
  test('it may not, by default', async () => {
    delete process.env.SRTP_REQUIRED;
    assert.equal((await sip()).srtpRequired(), true);
  });

  /** The way back, for an estate that has a handset which genuinely cannot. */
  test('SRTP_REQUIRED=false puts the old behaviour back', async () => {
    process.env.SRTP_REQUIRED = 'false';
    assert.equal((await sip()).srtpRequired(), false);
  });

  test('anything else is read as required, including a typo', async () => {
    for (const value of ['true', 'yes', 'TRUE', '1', 'no-idea', '']) {
      process.env.SRTP_REQUIRED = value;
      assert.equal((await sip()).srtpRequired(), true, `SRTP_REQUIRED=${value}`);
    }
  });
});

describe('what transport a new device is issued', () => {
  /**
   * A handset on UDP has no media encryption available to it at all: SDES
   * carries its key inside the SDP, so it is never offered over an
   * unencrypted transport.
   */
  test('TLS, when the switch has a TLS transport', async () => {
    writeTransports('[transport-tls]\ntype=transport\nprotocol=tls\nbind=0.0.0.0:5061\n');
    assert.equal((await sip()).defaultTransport(), 'transport-tls');
  });

  /**
   * The worse failure, and the reason this is conditional. A handset issued a
   * transport nothing is listening on does not get an error -- it retries into
   * a void, with nothing in the switch's log, because the packets never reach
   * a port anybody is bound to.
   */
  test('UDP, when the switch has none, rather than a line that cannot register', async () => {
    writeTransports('[transport-udp]\ntype=transport\nprotocol=udp\nbind=0.0.0.0:5060\n');
    assert.equal((await sip()).defaultTransport(), 'transport-udp');
  });

  /** A commented-out transport is not a transport. */
  test('is not fooled by a transport that is commented out', async () => {
    writeTransports('[transport-udp]\ntype=transport\nprotocol=udp\n\n;[transport-tls]\n;protocol=tls\n');
    assert.equal((await sip()).defaultTransport(), 'transport-udp');
  });

  /**
   * Unknown is not the same as no. A portal that is not on the switch's own
   * box cannot read these files, and issuing TLS on a guess would be the
   * silent-dead-handset failure above.
   */
  test('UDP when the configuration cannot be read at all', async () => {
    process.env.ASTERISK_ETC = path.join(dir, 'nothing-here');
    assert.equal((await sip()).defaultTransport(), 'transport-udp');
  });

  test('an explicit setting wins over both', async () => {
    writeTransports('[transport-tls]\ntype=transport\nprotocol=tls\n');
    process.env.SIP_DEFAULT_TRANSPORT = 'transport-udp';
    assert.equal((await sip()).defaultTransport(), 'transport-udp');
  });

  test('and a nonsense setting does not', async () => {
    writeTransports('[transport-tls]\ntype=transport\nprotocol=tls\n');
    process.env.SIP_DEFAULT_TRANSPORT = 'carrier-pigeon';
    assert.equal((await sip()).defaultTransport(), 'transport-tls');
  });
});

describe('the alternate UDP port, for handsets behind a router SIP ALG', () => {
  /**
   * A router's SIP ALG finds SIP by port, 5060. On two Fanvils behind such a
   * router the paged phone's answer was held back until the page had ended,
   * while a hosted provider's phones -- off 5060 -- paged fine on the same
   * network. transport-udp-alt is plain UDP on another port.
   */
  test('is UDP to a template, on its own port, and never offered SDES', async () => {
    const s = await sip();
    assert.equal(s.transportProtocol('transport-udp-alt'), 'udp');
    assert.equal(s.transportProtocol('transport-tls'), 'tls');
    assert.equal(s.sipPort('transport-udp-alt'), 5080);
    assert.equal(s.sipPort('transport-udp'), 5060, 'the ordinary UDP port is unchanged');
    assert.equal(s.sdesTransport('transport-udp-alt'), false, 'a key in clear beside the audio');
  });

  test('its port follows SIP_PORT_UDP_ALT, which has to match the bind', async () => {
    process.env.SIP_PORT_UDP_ALT = '5090';
    assert.equal((await sip()).sipPort('transport-udp-alt'), 5090);
  });

  test('the switch is known to have it only when a live section defines it', async () => {
    // Commented out, as a copy of an older file would have it: not there.
    writeTransports('[transport-udp]\nprotocol=udp\n;[transport-udp-alt]\n;protocol=udp\n');
    assert.equal((await sip()).switchHasTransport('transport-udp-alt'), false);
    writeTransports('[transport-udp]\nprotocol=udp\n\n[transport-udp-alt]\ntype=transport\nprotocol=udp\nbind=0.0.0.0:5080\n');
    assert.equal((await sip()).switchHasTransport('transport-udp-alt'), true);
    // Files that cannot be read are not evidence either way.
    process.env.ASTERISK_ETC = path.join(dir, 'nowhere');
    assert.equal((await sip()).switchHasTransport('transport-udp-alt'), null);
  });

  test('the shipped transports file defines it, on the default port', () => {
    const shipped = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'deploy', 'asterisk', 'pjsip-transports.conf'), 'utf8');
    const live = shipped.split('\n').filter((l) => !/^\s*;/.test(l)).join('\n');
    assert.match(live, /^\[transport-udp-alt\]\ntype = transport\nprotocol = udp\nbind = 0\.0\.0\.0:5080$/m);
  });
});
