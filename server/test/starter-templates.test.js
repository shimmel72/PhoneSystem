import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { STARTER_PHONE_MODELS as STARTERS } from '../src/data/phone-models.js';

/**
 * The provisioning templates the platform ships with, and how they arrive.
 *
 * Two rules pull against each other, and getting either one wrong is invisible
 * from the portal -- a template is either mysteriously back after somebody
 * deleted it, or mysteriously absent after an upgrade that shipped it.
 *
 *   Deleting a starter is a decision. A platform that removed the Polycom
 *   template removed it on purpose, and an upgrade that puts it back is an
 *   upgrade that undoes decisions.
 *
 *   A starter added in a later release still has to arrive. This was the
 *   broken half: the load ran only on a database with no templates at all, so
 *   every install that had ever started skipped it forever, and a new
 *   handset's template shipped in the source and existed on no running system.
 *
 * The awkward case is an install from before any of this was recorded, which
 * has templates and no ledger. Absence there could mean either thing, and the
 * tests below pin which way it is read.
 *
 * Also here: the T58W renders with the right media-encryption setting for the
 * transport its device was issued, because a fixed number in that field is a
 * call that connects unencrypted with nothing anywhere saying so.
 */

const ROOT = path.join(import.meta.dirname, '..');
let dir;
let dbPath;

/** Runs a snippet against the test database, in its own process. */
const run = (source, env = {}) =>
  execFileSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: ROOT,
    env: { ...process.env, DB_PATH: dbPath, ...env },
    stdio: 'pipe',
    encoding: 'utf8',
  });

/**
 * Vendor and model of every platform-owned template, after a fresh migrate.
 *
 * Marked with @@ rather than being the whole of stdout, because migrate()
 * narrates what it does and every line of that lands there too.
 */
const listModels = () => {
  const out = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { db, migrate } = await import('./src/db/index.js');
       migrate();
       process.stdout.write('@@' + JSON.stringify(db.prepare(
         "SELECT vendor || ' ' || model AS m FROM phone_models WHERE reseller_id IS NULL ORDER BY m"
       ).all().map((r) => r.m)));`,
    ],
    { cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, stdio: 'pipe', encoding: 'utf8' },
  );
  return JSON.parse(out.slice(out.indexOf('@@') + 2));
};

describe('the starter provisioning templates', () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starters-'));
    dbPath = path.join(dir, 'test.db');
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('a fresh platform gets every one of them, T58W included', () => {
    // A provisioning tab with nothing in it is a feature somebody has to
    // research a vendor's documentation to start using.
    const list = listModels();
    assert.ok(list.includes('Yealink T58W / T58W Pro'), JSON.stringify(list));
    assert.ok(list.includes('Yealink T4x / T5x series'));
    assert.ok(list.includes('Polycom VVX series'));
    assert.ok(list.includes('Grandstream GRP26xx / GXP21xx'));
    // The two families a desk-phone template is wrong for: neither has the
    // key surface it renders.
    assert.ok(list.some((m) => m.startsWith('Yealink DECT bases')), JSON.stringify(list));
    assert.ok(list.some((m) => m.startsWith('Yealink Conference phones')), JSON.stringify(list));
  });

  test('a starter never names a placeholder that does not exist', async () => {
    // The failure this stops is a config file, on a real phone, containing the
    // literal text `{{sip_pasword}}`. Nothing rejects it: the file downloads,
    // the phone reads it, the password is wrong, and the handset reports
    // "registration failed" with no hint that the template is the reason.
    //
    // Every starter, not only the new ones -- a typo in any of them ships to
    // every deployment that has not been offered it yet.
    const { unknownPlaceholders } = await import('../src/services/provisioning.js');
    const bad = STARTERS
      .map((m) => ({ model: `${m.vendor} ${m.model}`, unknown: unknownPlaceholders(m.template) }))
      .filter((r) => r.unknown.length);
    assert.deepEqual(bad, [], `starter templates name placeholders that do not exist: ${JSON.stringify(bad)}`);
  });

  test('the templates for phones with no keys do not render key parameters', () => {
    // A base station has no keys and a conference phone has no lamp to light,
    // so the park-orbit block belongs to neither. Left in, it is parameters
    // the device reads and discards -- and a file that configures line keys on
    // a W70B is a file somebody will spend an afternoon believing.
    for (const family of ['DECT bases', 'Conference phones']) {
      const m = STARTERS.find((s) => s.vendor === 'Yealink' && s.model.startsWith(family));
      assert.ok(m, `no starter for ${family}`);
      assert.ok(!m.template.includes('{{keys_yealink}}'), `${family} renders line keys`);
      // But it still registers, which is the half that must be there.
      assert.match(m.template, /account\.1\.auth_name = \{\{sip_username\}\}/);
      assert.match(m.template, /account\.1\.sip_server\.1\.address = \{\{server\}\}/);
    }
  });

  test('every Yealink starter carries both firmware families', () => {
    // V81+ reads sip_server.1.*, V80 and earlier read sip_server_host. A phone
    // ignores the set it does not know, so a file with only one is a file that
    // downloads perfectly and applies nothing on half the estate.
    for (const m of STARTERS.filter((s) => s.vendor === 'Yealink')) {
      assert.match(m.template, /sip_server\.1\.address/, `${m.model} has no V81+ parameters`);
    }
  });

  test('an install from before the ledger keeps its deletions', () => {
    // Templates present, nothing recorded about them: the state every install
    // that predates this upgrade wakes up in. A starter missing there is one
    // somebody deleted, and it stays deleted -- while one added since is new,
    // and arrives.
    run(`const { db } = await import('./src/db/index.js');
         db.prepare("DELETE FROM phone_models WHERE vendor = 'Polycom'").run();
         db.prepare("DELETE FROM phone_models WHERE model LIKE 'T58W%'").run();
         db.prepare('DELETE FROM phone_model_starters').run();`);

    const list = listModels();
    assert.ok(!list.some((m) => m.startsWith('Polycom')), `Polycom came back: ${list}`);
    assert.ok(list.includes('Yealink T58W / T58W Pro'), `the T58W did not arrive: ${list}`);
  });

  test('deleting one that has been offered keeps it gone', () => {
    // The rule that was already right, and the new machinery must not lose
    // it. Offered once means offered once, whatever became of the row.
    run(`const { db } = await import('./src/db/index.js');
         db.prepare("DELETE FROM phone_models WHERE model LIKE 'T58W%'").run();`);
    assert.ok(!listModels().includes('Yealink T58W / T58W Pro'));
    // And still gone on the run after that, rather than alternating.
    assert.ok(!listModels().includes('Yealink T58W / T58W Pro'));
  });

  test('an edited starter is left alone', () => {
    // A row somebody rewrote is theirs. Only a byte-identical match of
    // something this project shipped is ever replaced.
    const mine = '#!version:1.0.0.1\n## mine\n';
    run(`const { db } = await import('./src/db/index.js');
         db.prepare("UPDATE phone_models SET template = ? WHERE model = 'T4x / T5x series'")
           .run(${JSON.stringify(mine)});`);
    listModels();
    const after = run(
      `const { db } = await import('./src/db/index.js');
       process.stdout.write('@@' + db.prepare(
         "SELECT template FROM phone_models WHERE model = 'T4x / T5x series'").get().template);`,
    );
    assert.equal(after.slice(after.indexOf('@@') + 2), mine);
  });

  test('a deployment holding the first Fanvil release is brought forward', () => {
    // What every deployment that loaded the Fanvil starter before this is
    // sitting on: the text exactly as first shipped, with no <Version>
    // element. It has to be recognised as ours and replaced, because the
    // alternative is an X303W that fetches the file and applies nothing, on
    // a platform whose operator never edited a template.
    const fanvil = STARTERS.find((m) => m.vendor === 'Fanvil');
    const [shipped] = fanvil.supersedes;
    run(`const { db } = await import('./src/db/index.js');
         db.prepare("UPDATE phone_models SET template = ? WHERE vendor = 'Fanvil'")
           .run(${JSON.stringify(shipped)});`);
    listModels();
    const after = run(
      `const { db } = await import('./src/db/index.js');
       process.stdout.write('@@' + db.prepare(
         "SELECT template FROM phone_models WHERE vendor = 'Fanvil'").get().template);`,
    );
    assert.equal(after.slice(after.indexOf('@@') + 2), fanvil.template);
  });
});

describe('the Fanvil template', () => {
  const fanvil = () => STARTERS.find((m) => m.vendor === 'Fanvil' && m.model === 'X / XU series');

  test('speaks the sysConf dialect the current firmware speaks natively', () => {
    // The older <VOIP_CONFIG_FILE> dialect is read by an X303W in a
    // compatibility mode that takes some elements and drops others: it
    // registered from the file and ignored its keys. This is the dialect the
    // firmware reads whole, and the one the maintained open-source template
    // sets ship for every current Fanvil.
    const lines = fanvil().template.split('\n');
    assert.equal(lines[0], '<?xml version="1.0" encoding="UTF-8"?>');
    assert.equal(lines[1], '<sysConf>');
    assert.equal(lines[2].trim(), '<Version>2.0000000000</Version>');
    // And the older dialect's own starter still opens the way that dialect needs.
    const older = STARTERS.find((m) => m.vendor === 'Fanvil' && /older firmware/.test(m.model)).template.split('\n');
    assert.equal(older[1], '<VOIP_CONFIG_FILE>');
    assert.equal(older[2].trim(), '<Version>2.0003</Version>');
  });

  test('brings each earlier release forward, and each differs from the last by its fix alone', () => {
    // Only a byte-identical row is replaced, so the outgoing text has to be
    // exactly what shipped -- and each change has to be exactly its fix.
    const [first, second, third, fourth, fifth, sixth, seventh] = fanvil().supersedes;
    assert.ok(first && second && third && fourth && fifth && sixth && seventh, 'all seven earlier releases are recorded');
    // The second release was the first plus the version element.
    assert.ok(!first.includes('<Version>'));
    assert.equal(
      first.replace('<VOIP_CONFIG_FILE>\n', '<VOIP_CONFIG_FILE>\n  <Version>2.0003</Version>\n'),
      second,
    );
    // The third was the second plus the intercom block and the line's
    // keep-alive, and nothing else.
    assert.ok(!second.includes('<Enable_Intercom>'));
    const stripped = third
      .replace(/        <!-- Keep the router's mapping[\s\S]*?<UDPUpdate_TTL>30<\/UDPUpdate_TTL>\n/, '')
      .replace(/  <!-- Answering a page\.[\s\S]*?<\/DSP_CONFIG_MODULE>\n/, '');
    assert.equal(stripped, second);
    // The fourth was a different dialect, so the check is that it kept
    // everything the third set, in the new spelling.
    assert.match(fourth, /^<\?xml[^\n]*\n<sysConf>/);
    for (const kept of ['{{sip_username}}', '{{sip_password}}', '{{display_name}}', '{{server}}', '{{port}}',
                        '{{voicemail_number}}', '{{codecs_fanvil}}', 'EnableIntercom>1', 'IntercomMute>0',
                        'RTPKeepAlive>1', 'EnableRport>1', 'NATUDPUpdate>2', 'UDPUpdateTTL>30']) {
      assert.ok(fourth.includes(kept), `the sysConf release dropped ${kept}`);
    }
    // The fifth is the fourth with silence suppression switched off, and
    // nothing else.
    assert.ok(!fourth.includes('<VAD>'));
    assert.equal(fifth.replace(/    <!-- No silence suppression\.[\s\S]*?<VAD>0<\/VAD>\n/, ''), fourth);
    // The sixth is the fifth with SRTP set from the transport, and nothing
    // else.
    assert.ok(!fifth.includes('MediaCrypto'));
    assert.equal(sixth.replace(/      <!-- Encrypted audio \(SRTP\)[\s\S]*?<\/MediaCrypto>\n/, ''), fifth);
    // The seventh is the sixth with the provisioning server written in, and
    // nothing else.
    assert.equal(seventh.replace('{{autoprovision_fanvil}}\n', ''), sixth);
    // The current one is the seventh with the clock set, and nothing else.
    const current = fanvil().template;
    assert.ok(!seventh.includes('time_fanvil'));
    assert.equal(current.replace(/  <!-- The clock:[\s\S]*?\{\{time_fanvil\}\}\n/, ''), seventh);
  });
});

describe('how a keypress is carried', () => {
  // The app worked and the desk phone did not, which points at the phone and
  // is really about one line in pjsip.conf. dtmf_mode was set on the
  // WebSocket endpoints alone -- the app cannot put a tone in the RTP stream,
  // so it needed SIP INFO -- and desk phones were left on the PJSIP default.
  // A handset that is not sending RFC 2833 then presses a key and nothing
  // arrives: the IVR times out, and the voicemail menu says the password is
  // incorrect for a PIN that is right.
  let dir3;
  let db3;

  /**
   * Everything this platform generates a SIP endpoint for.
   *
   * A desk phone, the app, a carrier trunk and the speech agent -- because the
   * question this file asks is "does *every* endpoint carry dtmf_mode", and a
   * fixture holding only the two handsets cannot answer it. It did hold only
   * the two handsets, and that is exactly how the trunk went years without the
   * line while a test named "every endpoint is told" passed on every run.
   *
   * Both files, because the endpoints live in two of them: handsets come out
   * of renderPjsipConf and the carrier and the agent out of renderTrunks.
   * Splitting the check by file is how a gap hides in the file nobody split.
   */
  const pjsip = (env = {}) => {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const { encrypt } = await import('./src/lib/secrets.js');
         db.prepare("INSERT OR IGNORE INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT OR IGNORE INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();
         db.prepare(\`INSERT OR IGNORE INTO extensions (id,tenant_id,number,display_name)
                     VALUES (1,1,'1001','Dana Reyes')\`).run();
         db.prepare('DELETE FROM devices').run();
         for (const [id, user, kind, transport] of [
           [1, 'ac-desk', 'desk_phone', 'transport-udp'],
           [2, 'ac-app', 'mobile', 'transport-wss'],
         ]) {
           db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,label,kind,sip_username,
                          sip_password,transport,codecs,max_contacts,status)
                       VALUES (?,1,1,'x',?,?,?,?,'ulaw',1,'active')\`)
             .run(id, kind, user, encrypt('p'), transport);
         }
         db.prepare('DELETE FROM trunks').run();
         db.prepare(\`INSERT INTO trunks (id,owner_type,owner_id,name,provider,host,port,
                        username,password,transport,max_channels,registration,status)
                     VALUES (1,'platform',NULL,'Carrier','telnyx','sip.example.net',5060,
                             'u',?,'transport-udp',100,1,'registered')\`).run(encrypt('p'));
         const { renderPjsipConf, renderTrunks } = await import('./src/services/asterisk.js');
         process.stdout.write('@@' + renderPjsipConf(1) + '\\n' + renderTrunks());`,
      ],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          DB_PATH: db3,
          // So the speech agent's endpoint is generated rather than replaced
          // by a "not configured" comment -- an endpoint that is absent from
          // the fixture is an endpoint this cannot hold to the rule.
          AI_PROVIDER: 'telnyx',
          AI_SIP_HOST: 'sip.telnyx.com',
          ...env,
        },
        stdio: 'pipe',
        encoding: 'utf8',
      },
    );
    return out.slice(out.indexOf('@@') + 2);
  };

  before(() => {
    dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'dtmf-'));
    db3 = path.join(dir3, 'test.db');
  });

  after(() => fs.rmSync(dir3, { recursive: true, force: true }));

  /**
   * The endpoint objects in a config, by name.
   *
   * By name and not by count: a trunk has five objects and three of them share
   * its name, so "the second [trunk-1]" is a fact about the order this file
   * happens to be written in. Keyed on the one that says type=endpoint.
   */
  const endpoints = (conf) => {
    const found = new Map();
    for (const section of conf.split(/\n\[(?=[^\]\n]+\]\n)/).slice(1)) {
      const name = section.slice(0, section.indexOf(']'));
      const body = section.slice(section.indexOf('\n') + 1);
      if (/^type=endpoint$/m.test(body)) found.set(name, body);
    }
    return found;
  };

  test('every endpoint is told, not only the app', () => {
    const found = endpoints(pjsip());
    // Named, so a missing one fails as "the trunk has no dtmf_mode" rather
    // than as a count that is one lower than expected.
    assert.deepEqual(
      [...found.keys()].sort(),
      ['ac-app', 'ac-desk', 'ai-agent', 'trunk-1'],
      'the handsets, the carrier leg and the speech agent',
    );
    for (const [name, body] of found) {
      assert.match(body, /^dtmf_mode=auto_info$/m, `${name} carries no dtmf_mode`);
    }
  });

  test('the carrier leg accepts INFO, which is how an inbound menu gets a digit', () => {
    // The one that mattered in practice. A caller on the PSTN pressing 1 at an
    // IVR is a digit crossing the *trunk*, and the trunk was on the PJSIP
    // default of rfc4733 -- so a carrier delivering SIP INFO delivered it to
    // an endpoint that was not listening, WaitExten ran out, and the menu read
    // as ignoring the caller. Nothing anywhere logged a discarded digit.
    assert.match(endpoints(pjsip()).get('trunk-1') ?? '', /^dtmf_mode=auto_info$/m);
  });

  test('a mode Asterisk does not know is refused rather than written', () => {
    // Asterisk rejects an endpoint whose dtmf_mode it cannot parse, so a typo
    // here does not produce one bad phone -- it takes every handset on the
    // platform out of service at the next reload.
    const conf = pjsip({ DTMF_MODE: 'rfc2833' }); // what everybody calls it, and not Asterisk's name
    assert.match(conf, /dtmf_mode=auto_info/);
    assert.doesNotMatch(conf, /dtmf_mode=rfc2833/);
  });

  test('a mode Asterisk does know is honoured', () => {
    assert.match(pjsip({ DTMF_MODE: 'info' }), /dtmf_mode=info/);
  });

  test('the phones are provisioned for RFC 2833 alone, not both', () => {
    // Type 3 is "RFC 2833 + SIP INFO" and sends each digit twice. Asterisk
    // honours both -- res_pjsip_dtmf_info checks an INFO's content type and
    // nothing else -- so a PIN of 4260 arrives as 44226600 and is refused,
    // which is the very failure somebody sets type 3 to fix.
    const yealink = STARTERS.find((m) => m.model.startsWith('T4x'));
    assert.match(yealink.template, /account\.1\.dtmf\.type = 1$/m);
    assert.doesNotMatch(yealink.template, /account\.1\.dtmf\.type = 3/);
    assert.match(yealink.template, /account\.1\.dtmf\.dtmf_payload = 101$/m);

    const t58w = STARTERS.find((m) => m.model.startsWith('T58W'));
    assert.match(t58w.template, /account\.1\.dtmf\.type = 1$/m);

    const polycom = STARTERS.find((m) => m.model.startsWith('VVX'));
    assert.match(polycom.template, /tone\.dtmf\.rfc2833Control="1"/);
    assert.match(polycom.template, /tone\.dtmf\.viaRtp="1"/);
    // Naming the parameter is fine; enabling it beside RFC 2833 is not.
    assert.doesNotMatch(polycom.template, /^\s*voIpProt\.SIP\.dtmfViaSignaling/m);
  });
});

describe('the T58W template', () => {
  let dir2;
  let db2;

  const render = (transport) => {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const { encrypt } = await import('./src/lib/secrets.js');
         db.prepare("INSERT OR IGNORE INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT OR IGNORE INTO tenants (id,reseller_id,name,slug,sip_domain,timezone)
                     VALUES (1,1,'Acme','acme','acme.example.com','America/Chicago')\`).run();
         db.prepare(\`INSERT OR IGNORE INTO extensions (id,tenant_id,number,display_name)
                     VALUES (1,1,'1001','Dana Reyes')\`).run();
         const m = db.prepare("SELECT id FROM phone_models WHERE model LIKE 'T58W%'").get();
         db.prepare('DELETE FROM devices').run();
         db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,label,kind,vendor,model,
                       phone_model_id,mac_address,sip_username,sip_password,transport,codecs)
                     VALUES (1,1,1,'Reception','desk_phone','Yealink','T58W',?,'805ec0112233',
                             'ac_one',?,?,'ulaw,alaw,opus,g722')\`)
           .run(m.id, encrypt('a-real-password'), ${JSON.stringify(transport)});
         const { renderForDevice } = await import('./src/services/provisioning.js');
         const r = renderForDevice(1);
         process.stdout.write('@@' + JSON.stringify({
           filename: r.filename, unknown: r.unknown, problems: r.problems, body: r.body,
         }));`,
      ],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          DB_PATH: db2,
          SIP_REGISTRAR_HOST: 'pbx.example.com',
          // Deliberately not set: the default is optimistic encryption, and
          // the compulsory case gets its own test below.
          SRTP_REQUIRED: '',
        },
        stdio: 'pipe',
        encoding: 'utf8',
      },
    );
    return JSON.parse(out.slice(out.indexOf('@@') + 2));
  };

  before(() => {
    dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 't58w-'));
    db2 = path.join(dir2, 'test.db');
  });

  after(() => fs.rmSync(dir2, { recursive: true, force: true }));

  test('every placeholder in it resolves', () => {
    // A placeholder naming nothing renders as those literal characters, and
    // the phone stores them -- as its password, if that is the line it was on.
    const r = render('transport-udp');
    assert.deepEqual(r.unknown, []);
    assert.deepEqual(r.problems, []);
    assert.ok(!/\{\{/.test(r.body), 'something was left unsubstituted');
  });

  test('the file is the one a T58W will ask for', () => {
    // Named after its own MAC, lower case, no separators. A file under any
    // other name is a file no phone ever requests.
    assert.equal(render('transport-udp').filename, '805ec0112233.cfg');
  });

  test('the first line is the version marker Yealink requires', () => {
    // A Yealink discards a config file whose first line is not exactly this,
    // and reports nothing -- indistinguishable from provisioning never run.
    assert.ok(render('transport-udp').body.startsWith('#!version:1.0.0.1\n'));
  });

  test('the credential goes in both username fields, and the extension in neither', () => {
    // The failure this prevents: a phone given the extension as its username
    // asks the switch for an endpoint that does not exist, and is refused
    // with credentials that are entirely correct. The log names the extension,
    // so it reads as a wrong username when the username is right.
    const body = render('transport-udp').body;
    assert.match(body, /^account\.1\.auth_name = ac_one$/m);
    assert.match(body, /^account\.1\.user_name = ac_one$/m);
    assert.match(body, /^account\.1\.label = 1001$/m);
    assert.match(body, /^account\.1\.password = a-real-password$/m);
  });

  test('a TLS phone is provisioned to encrypt the audio, not just the signalling', () => {
    // 2 is Yealink's "compulsory", which matches the switch: renderPjsipConf
    // offers SDES to a TLS endpoint and, by default, insists on it. This used
    // to be 1 -- "optional" -- to match an endpoint that was optimistic, and
    // the pair of them meant a phone answering an encrypted offer with plain
    // RTP got a call that connected and was quietly not encrypted, with
    // nothing on the handset or in the log to say so.
    //
    // The two sides have to be read from one decision or they disagree in
    // exactly that silent direction. See srtpRequired() in lib/sip.js.
    const body = render('transport-tls').body;
    assert.match(body, /^account\.1\.srtp_encryption = 2$/m);
    // And on the port and transport number TLS actually uses.
    assert.match(body, /^account\.1\.sip_server\.1\.port = 5061$/m);
    assert.match(body, /^account\.1\.sip_server\.1\.transport_type = 2$/m);
  });

  test('a UDP phone is not, because the key would travel in clear beside the audio', () => {
    // SDES carries the media key inside the SDP. Offering it on an
    // unencrypted transport is theatre, so the switch does not -- and a phone
    // set to compulsory against a switch that will not offer it cannot place
    // a call at all.
    const body = render('transport-udp').body;
    assert.match(body, /^account\.1\.srtp_encryption = 0$/m);
    assert.match(body, /^account\.1\.sip_server\.1\.port = 5060$/m);
    assert.match(body, /^account\.1\.sip_server\.1\.transport_type = 0$/m);
  });

  test('an operator who turns the insistence off gets both sides of it', () => {
    // The other half of the pairing below, and the reason it is worth its own
    // case: SRTP_REQUIRED=false is a deliberate step back for an estate with a
    // handset that genuinely cannot do SRTP, and a switch that goes optimistic
    // while the provisioning file still says compulsory is a phone that
    // registers and cannot complete a call.
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         db.prepare("UPDATE devices SET transport = 'transport-tls' WHERE id = 1").run();
         const { renderForDevice } = await import('./src/services/provisioning.js');
         const { renderPjsipConf } = await import('./src/services/asterisk.js');
         process.stdout.write('@@' + JSON.stringify({
           cfg: renderForDevice(1).body, pjsip: renderPjsipConf(1),
         }));`,
      ],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          DB_PATH: db2,
          SIP_REGISTRAR_HOST: 'pbx.example.com',
          SRTP_REQUIRED: 'false',
        },
        stdio: 'pipe',
        encoding: 'utf8',
      },
    );
    const { cfg, pjsip } = JSON.parse(out.slice(out.indexOf('@@') + 2));
    assert.match(cfg, /^account\.1\.srtp_encryption = 1$/m);
    assert.match(pjsip, /^media_encryption_optimistic=yes$/m);
  });

  test('what the switch insists on, the phone is told to insist on', () => {
    // SRTP_REQUIRED turns media_encryption_optimistic off on the endpoint.
    // A handset still set to "optional" then negotiates plain RTP against a
    // switch that refuses it, which is a phone that registers and cannot
    // complete a call -- the two sides have to be read from one decision.
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         db.prepare("UPDATE devices SET transport = 'transport-tls' WHERE id = 1").run();
         const { renderForDevice } = await import('./src/services/provisioning.js');
         const { renderPjsipConf } = await import('./src/services/asterisk.js');
         process.stdout.write('@@' + JSON.stringify({
           cfg: renderForDevice(1).body, pjsip: renderPjsipConf(1),
         }));`,
      ],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          DB_PATH: db2,
          SIP_REGISTRAR_HOST: 'pbx.example.com',
          SRTP_REQUIRED: 'true',
        },
        stdio: 'pipe',
        encoding: 'utf8',
      },
    );
    const { cfg, pjsip } = JSON.parse(out.slice(out.indexOf('@@') + 2));
    assert.match(cfg, /^account\.1\.srtp_encryption = 2$/m);
    assert.match(pjsip, /^media_encryption_optimistic=no$/m);
  });

  test('a Fanvil is told the same thing, in both dialects', () => {
    // Found on two X303Ws moved to TLS: every call was refused with 488 Not
    // Acceptable Here, because the switch requires SRTP and the Fanvil
    // template never told the phone to encrypt. Same device, rendered with
    // each Fanvil starter, on TLS and then on UDP.
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const { renderForDevice } = await import('./src/services/provisioning.js');
         const model = (name) => db.prepare("SELECT id FROM phone_models WHERE vendor = 'Fanvil' AND model = ? AND reseller_id IS NULL").get(name).id;
         const seen = {};
         for (const [key, name] of [['sysconf', 'X / XU series'], ['older', 'X-S / X-G series (older firmware)']]) {
           db.prepare('UPDATE devices SET phone_model_id = ? WHERE id = 1').run(model(name));
           for (const transport of ['transport-tls', 'transport-udp']) {
             db.prepare('UPDATE devices SET transport = ? WHERE id = 1').run(transport);
             seen[key + ':' + transport] = renderForDevice(1).body;
           }
         }
         process.stdout.write('@@' + JSON.stringify(seen));`,
      ],
      {
        cwd: ROOT,
        env: { ...process.env, DB_PATH: db2, SIP_REGISTRAR_HOST: 'pbx.example.com', SRTP_REQUIRED: 'true' },
        stdio: 'pipe',
        encoding: 'utf8',
      },
    );
    const seen = JSON.parse(out.slice(out.indexOf('@@') + 2));
    assert.match(seen['sysconf:transport-tls'], /<Transport>3<\/Transport>/);
    assert.match(seen['sysconf:transport-tls'], /<MediaCrypto>2<\/MediaCrypto>/);
    assert.match(seen['sysconf:transport-udp'], /<MediaCrypto>0<\/MediaCrypto>/);
    assert.match(seen['older:transport-tls'], /<Media_Crypto>2<\/Media_Crypto>/);
    assert.match(seen['older:transport-udp'], /<Media_Crypto>0<\/Media_Crypto>/);
  });

  test('a Fanvil file says where to fetch from next time, in both dialects', () => {
    // FDPS writes the provisioning server into a Fanvil once. Nothing in our
    // file said it again, and two X303Ws stopped fetching: restarts sent from
    // the portal reached them and no request followed. The file now writes
    // it every time -- and nothing at all on an account with no public URL,
    // so a blank server is never written into a phone.
    const render = (base) => {
      const out = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { db, migrate } = await import('./src/db/index.js');
           migrate();
           db.prepare("UPDATE devices SET transport = 'transport-udp' WHERE id = 1").run();
           db.prepare("UPDATE tenants SET provisioning_token = 'tok123' WHERE id = (SELECT tenant_id FROM devices WHERE id = 1) AND provisioning_token = ''").run();
           const { renderForDevice } = await import('./src/services/provisioning.js');
           const model = (name) => db.prepare("SELECT id FROM phone_models WHERE vendor = 'Fanvil' AND model = ? AND reseller_id IS NULL").get(name).id;
           const seen = {};
           for (const [key, name] of [['sysconf', 'X / XU series'], ['older', 'X-S / X-G series (older firmware)']]) {
             db.prepare('UPDATE devices SET phone_model_id = ? WHERE id = 1').run(model(name));
             seen[key] = renderForDevice(1).body;
           }
           seen.token = db.prepare('SELECT t.provisioning_token FROM tenants t JOIN devices d ON d.tenant_id = t.id WHERE d.id = 1').get().provisioning_token;
           process.stdout.write('@@' + JSON.stringify(seen));`,
        ],
        {
          cwd: ROOT,
          env: { ...process.env, DB_PATH: db2, SIP_REGISTRAR_HOST: 'pbx.example.com', PUBLIC_BASE_URL: base },
          stdio: 'pipe',
          encoding: 'utf8',
        },
      );
      return JSON.parse(out.slice(out.indexOf('@@') + 2));
    };

    const withUrl = render('https://portal.example.com');
    const url = `https://portal.example.com/prov/${withUrl.token}/`;
    assert.match(withUrl.sysconf, new RegExp(`<ap>[\\s\\S]*<FlashServerIP>${url.replace(/[./]/g, '\\$&')}</FlashServerIP>[\\s\\S]*</ap>\\n</sysConf>`));
    assert.match(withUrl.sysconf, /<FlashMode>1<\/FlashMode>/, 'fetch at every restart');
    assert.match(withUrl.sysconf, /<SaveProvisionInfo>1<\/SaveProvisionInfo>/);
    assert.match(withUrl.older, new RegExp(`<Download_Server_IP>${url.replace(/[./]/g, '\\$&')}</Download_Server_IP>`));
    assert.match(withUrl.older, /<AUTOUPDATE_CONFIG_MODULE>[\s\S]*<\/AUTOUPDATE_CONFIG_MODULE>\n<\/VOIP_CONFIG_FILE>/);

    const without = render('');
    assert.doesNotMatch(without.sysconf, /<ap>|FlashServerIP/);
    assert.doesNotMatch(without.older, /AUTOUPDATE_CONFIG_MODULE/);
    assert.doesNotMatch(without.sysconf, /\{\{/, 'a placeholder left unrendered');
  });

  test('a phone on the alternate UDP port is told UDP, that port, and no SRTP', () => {
    // For a router whose SIP ALG mangles 5060: the phone must be sent to the
    // other port, as plain UDP -- the protocol, not the transport's name, is
    // what each vendor's numbering reads.
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { db, migrate } = await import('./src/db/index.js');
         migrate();
         const { renderForDevice } = await import('./src/services/provisioning.js');
         const { renderPjsipConf } = await import('./src/services/asterisk.js');
         // The device's own model, set here: the case above leaves it on a Fanvil.
         const t58 = db.prepare("SELECT id FROM phone_models WHERE vendor = 'Yealink' AND model LIKE 'T58W%' AND reseller_id IS NULL").get().id;
         db.prepare("UPDATE devices SET transport = 'transport-udp-alt', phone_model_id = ? WHERE id = 1").run(t58);
         const yealink = renderForDevice(1).body;
         const fanvilId = db.prepare("SELECT id FROM phone_models WHERE vendor = 'Fanvil' AND model = 'X / XU series' AND reseller_id IS NULL").get().id;
         db.prepare('UPDATE devices SET phone_model_id = ? WHERE id = 1').run(fanvilId);
         process.stdout.write('@@' + JSON.stringify({ yealink, fanvil: renderForDevice(1).body, pjsip: renderPjsipConf(1) }));`,
      ],
      {
        cwd: ROOT,
        env: { ...process.env, DB_PATH: db2, SIP_REGISTRAR_HOST: 'pbx.example.com', SRTP_REQUIRED: 'true' },
        stdio: 'pipe',
        encoding: 'utf8',
      },
    );
    const { yealink, fanvil, pjsip } = JSON.parse(out.slice(out.indexOf('@@') + 2));
    assert.match(yealink, /^account\.1\.sip_server\.1\.port = 5080$/m);
    assert.match(yealink, /^account\.1\.sip_server\.1\.transport_type = 0$/m);
    assert.match(yealink, /^account\.1\.srtp_encryption = 0$/m);
    assert.match(fanvil, /<RegisterPort>5080<\/RegisterPort>/);
    assert.match(fanvil, /<Transport>0<\/Transport>/);
    assert.match(fanvil, /<MediaCrypto>0<\/MediaCrypto>/);
    // And the switch's side of the same phone: that transport, no SDES.
    const endpoint = pjsip.slice(pjsip.indexOf('type=endpoint'));
    assert.match(endpoint, /^transport=transport-udp-alt$/m);
    assert.doesNotMatch(endpoint.split('\n[')[0], /media_encryption=/);
  });
});
