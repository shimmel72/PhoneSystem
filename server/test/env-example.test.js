import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'dotenv';
import { weakenedSettings } from '../src/lib/weakened-settings.js';

/**
 * The example settings file, as somebody who follows the setup guide ends up
 * with it: copied whole to server/.env.
 *
 * It had SIP_DEFAULT_TRANSPORT=transport-udp and SRTP_REQUIRED=false switched
 * on, from when those were the defaults. So every server set up by the guide
 * gave its phones unencrypted lines, on a switch that could encrypt them.
 */

const EXAMPLE = parse(fs.readFileSync(path.join(import.meta.dirname, '..', '.env.example')));

describe('a server whose settings are the example file', () => {
  const was = { ...process.env };
  let dir;
  let sip;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-example-'));
    fs.writeFileSync(path.join(dir, 'pjsip.conf'), '[transport-udp]\ntype=transport\nprotocol=udp\n[transport-tls]\ntype=transport\nprotocol=tls\n');
    delete process.env.SIP_DEFAULT_TRANSPORT;
    delete process.env.SRTP_REQUIRED;
    Object.assign(process.env, EXAMPLE, { ASTERISK_ETC: dir });
    sip = await import('../src/lib/sip.js');
  });
  after(() => {
    for (const k of Object.keys(EXAMPLE)) if (!(k in was)) delete process.env[k];
    Object.assign(process.env, was);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('gives a new phone an encrypted line, and insists on encrypted audio', () => {
    assert.equal(sip.defaultTransport(), 'transport-tls');
    assert.equal(sip.sipPort(), 5061);
    assert.equal(sip.srtpRequired(), true);
    assert.deepEqual(weakenedSettings({ hasTls: true }), []);
  });

  test('turns nothing else off that is on by itself', () => {
    // Each is on, or strict, with no line at all. A line may repeat that.
    for (const [key, off] of [
      ['MFA_REQUIRED', 'false'], ['MFA_APP', 'challenge'], ['MFA_APP', 'off'], ['MEDIA_ENCRYPTION', 'off'], ['TRUNK_T38', 'no'],
      ['PROVISIONING_ALLOW_HTTP', 'true'], ['TRUST_PROXY', 'true'],
      ['SESSION_MAX_HOURS', '0'], ['IDLE_MINUTES', '0'], ['PHI_IDLE_MINUTES', '0'], ['AUTH_RATE_LIMIT', '0'], ['API_RATE_LIMIT', '0'],
    ]) assert.notEqual(EXAMPLE[key]?.toLowerCase(), off, key);
  });
});

describe('a server that has the old lines', () => {
  test('is told about them, and what it does is not changed', () => {
    const env = { SIP_DEFAULT_TRANSPORT: 'transport-udp', SRTP_REQUIRED: 'false' };
    const found = weakenedSettings({ env, hasTls: true, tlsPhones: 3 });
    assert.deepEqual(found.map((f) => f.setting), ['SIP_DEFAULT_TRANSPORT', 'SRTP_REQUIRED']);
    assert.match(found[0].detail, /every new phone is given an unencrypted line, though this switch can encrypt it/);
    assert.match(found[0].fix, /already in service keep the line/);
    assert.match(found[1].detail, /3 phone\(s\) on TLS/);
    assert.match(weakenedSettings({ env, hasTls: false })[0].detail, /and will be after the switch is set up/);
    // Encrypted by choice, and a word that is ignored anyway, are neither.
    assert.deepEqual(weakenedSettings({ env: { SIP_DEFAULT_TRANSPORT: 'transport-tls', SRTP_REQUIRED: 'true' } }), []);
    assert.deepEqual(weakenedSettings({ env: { SIP_DEFAULT_TRANSPORT: 'carrier-pigeon' } }), []);
  });
});
