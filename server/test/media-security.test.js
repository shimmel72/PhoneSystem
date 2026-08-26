import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Whether the conversation itself is protected, on every leg it travels.
 *
 * "The phones are on TLS" is a statement about a few metres of office
 * cabling. A call to the PSTN spends almost all of its life on the carrier
 * leg, and nothing here encrypted that: the handsets got SDES and DTLS during
 * the media hardening and the trunk was left on UDP, so every outside
 * conversation crossed the public internet in clear while the portal reported
 * the platform as encrypted -- truthfully, about the half it was counting.
 *
 * The other half of the same question is whether the audio goes through this
 * switch at all. PJSIP defaults direct_media to *yes* and nothing set it, so
 * two handsets were told to send their audio straight to each other. That was
 * invisible for a reason worth writing down: chan_pjsip_get_rtp_peer() returns
 * FORBID as soon as an endpoint has media_encryption set, so an encrypted
 * phone never went direct and an unencrypted one always did. Media topology
 * was a side effect of whether SRTP happened to be on.
 *
 * What cannot be tested here, and is the reason this file is about
 * configuration: there is no per-call proof of SDES to be had.
 * ${CHANNEL(rtp,secure)} looks like the answer and is not -- in
 * res_pjsip_sdp_rtp.c the AST_SRTP_CRYPTO_OFFER_OK flag it reads is set in
 * parse_dtls_attrib() and nowhere else, so it reports 1 for a WebRTC call and
 * 0 for a perfectly good SDES one. A report built on it would call every TLS
 * desk phone insecure. The policy is the thing that can be verified, so the
 * policy is what these check.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let dbPath;

const run = (source, env = {}) =>
  execFileSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: ROOT,
    env: { ...process.env, DB_PATH: dbPath, ...env },
    stdio: 'pipe',
    encoding: 'utf8',
  });

const answer = (out) => out.slice(out.indexOf('@@') + 2);

/** The generated carrier configuration, for the trunk with this transport. */
const trunkConf = (transport) =>
  answer(
    run(`const { db } = await import('./src/db/index.js');
         db.prepare('UPDATE trunks SET transport = ? WHERE id = 1').run(${JSON.stringify(transport)});
         const { renderTrunks } = await import('./src/services/asterisk.js');
         process.stdout.write('@@' + renderTrunks());`),
  );

/** One device's endpoint block. */
const endpoint = (label) => {
  const conf = answer(
    run(`const { renderPjsipConf } = await import('./src/services/asterisk.js');
         process.stdout.write('@@' + renderPjsipConf(1));`),
  );
  return conf.split('; ').find((b) => b.startsWith(label)) ?? '';
};

describe('the conversation, on every leg it travels', () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-'));
    dbPath = path.join(dir, 'test.db');
    run(`const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const { encrypt } = await import('./src/lib/secrets.js');
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();
         db.prepare(\`INSERT INTO trunks (id,owner_type,name,provider,host,port,username,password,
                                          transport,max_channels,registration,status)
                     VALUES (1,'platform','Carrier','telnyx','sip.example.net',5060,'u',?,
                             'transport-udp',100,1,'registered')\`).run(encrypt('p'));
         for (const [id, num] of [[11,'1001'],[12,'1002'],[13,'1003']]) {
           db.prepare('INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (?,1,?,?)')
             .run(id, num, 'Line ' + num);
         }
         const rows = [
           [1, 11, 'Desk on UDP', 'desk_phone', 'transport-udp'],
           [2, 12, 'Desk on TLS', 'desk_phone', 'transport-tls'],
           [3, 13, 'The app', 'softphone', 'transport-wss'],
         ];
         for (const [id, ext, label, kind, transport] of rows) {
           db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,sip_username,sip_password,label,
                                            kind,codecs,transport,max_contacts,status)
                       VALUES (?,1,?,?,?,?,?,'ulaw,alaw',?,1,'active')\`)
             .run(id, ext, 'acme-100' + id, encrypt('p'), label, kind, transport);
         }`);
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // ----------------------------------------------------------- the carrier ---

  test('a TLS trunk encrypts the audio and will not fall back', () => {
    const conf = trunkConf('transport-tls-carrier');
    assert.match(conf, /^media_encryption=sdes$/m);
    // The opposite of the handset rule, and deliberately. Optimistic exists
    // for a fleet containing phones that cannot do SRTP; a carrier is one peer
    // configured on purpose, so a quiet fall back to clear there is the
    // failure this is meant to catch, not a kindness.
    assert.match(conf, /^media_encryption_optimistic=no$/m);
  });

  test('a UDP trunk is left alone rather than given a key in clear', () => {
    // SDES carries the media key inside the SDP. On an unencrypted transport
    // that key travels beside the audio it protects, which is theatre -- the
    // same reason the handsets only get it on TLS.
    const conf = trunkConf('transport-udp');
    assert.doesNotMatch(conf, /media_encryption/);
  });

  test('every trunk still keeps the switch in the media path', () => {
    assert.match(trunkConf('transport-udp'), /^direct_media=no$/m);
  });

  // ---------------------------------------------------------- the handsets ---

  test('a TLS handset gets SDES, and a plain one does not', () => {
    assert.match(endpoint('Desk on TLS'), /^media_encryption=sdes$/m);
    assert.doesNotMatch(endpoint('Desk on UDP'), /media_encryption/);
  });

  test('the app gets DTLS, which is not optional and not SDES', () => {
    // A WebRTC stack refuses a call without DTLS, so there is no optimistic
    // case here -- and offering it SDES instead is a call that fails to set up.
    const app = endpoint('The app');
    assert.match(app, /^webrtc=yes$/m);
    assert.doesNotMatch(app, /^media_encryption=sdes$/m);
  });

  test('SRTP_REQUIRED turns the handset offer into a condition', () => {
    const conf = answer(
      run(`const { renderPjsipConf } = await import('./src/services/asterisk.js');
           process.stdout.write('@@' + renderPjsipConf(1));`,
        { SRTP_REQUIRED: 'true' }),
    );
    assert.match(conf, /^media_encryption_optimistic=no$/m);
    assert.doesNotMatch(conf, /^media_encryption_optimistic=yes$/m);
  });

  // -------------------------------------------------------- the media path ---

  test('audio stays on the switch whatever the transport', () => {
    // Without this line PJSIP defaults to yes and the two unencrypted phones
    // are re-INVITEd to each other -- so the switch is out of the path for
    // exactly the calls that are not protected, and only because they are not
    // protected.
    for (const label of ['Desk on UDP', 'Desk on TLS', 'The app']) {
      assert.match(endpoint(label), /^direct_media=no$/m, `${label} may send audio off-switch`);
    }
  });
});

describe('the API is not offered to whoever asks', () => {
  const saved = {};
  const keys = ['NODE_ENV', 'CORS_ORIGIN', 'DEMO_MODE'];

  before(() => {
    for (const k of keys) saved[k] = process.env[k];
  });

  after(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test('an unset origin in production is named, since unset means reflect-any', async () => {
    // `cors({ origin: true })` echoes whichever Origin arrived. Only the typed
    // star was ever caught, and the two are the same permission.
    process.env.NODE_ENV = 'production';
    process.env.DEMO_MODE = 'false';
    delete process.env.CORS_ORIGIN;

    const { preflight } = await import('../src/lib/preflight.js');
    const { incomplete, unsafe } = preflight();
    assert.ok(incomplete.some((l) => /CORS_ORIGIN is unset/.test(l)));
    // A warning, not a refusal: sessions are bearer tokens rather than
    // cookies, so this widens the surface without opening the door -- and
    // taking a working portal down on the next restart would be the worse
    // outcome.
    assert.ok(!unsafe.some((l) => /CORS_ORIGIN/.test(l)));
  });

  test('and a star is still refused outright', async () => {
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGIN = '*';

    const { preflight } = await import('../src/lib/preflight.js');
    assert.ok(preflight().unsafe.some((l) => /CORS_ORIGIN is "\*"/.test(l)));
  });

  test('a laptop with nothing configured is not nagged', async () => {
    process.env.NODE_ENV = 'development';
    // DEMO_MODE=false is the other half of what makes a deployment count as
    // production here, so clearing NODE_ENV alone would not be a laptop.
    delete process.env.DEMO_MODE;
    delete process.env.CORS_ORIGIN;

    const { preflight } = await import('../src/lib/preflight.js');
    assert.ok(!preflight().incomplete.some((l) => /CORS_ORIGIN/.test(l)));
  });
});
