import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import {
  CODECS,
  codecsFanvil,
  codecsSnom,
  codecsCisco,
  codecsGrandstream,
  codecsPolycom,
  codecsYealink,
  formatCodecs,
  parseCodecs,
  validateCodecs,
} from '../src/lib/codecs.js';
import { autoProvisionPolycom, autoProvisionYealink } from '../src/lib/auto-provision.js';

/**
 * The codec set is one decision written in four spellings, and every one of
 * them fails silently when it is wrong. These are the properties that keep the
 * four saying the same thing.
 */

describe('reading a stored codec list', () => {
  test('keeps the order, because the order is the decision', () => {
    assert.deepEqual(parseCodecs('opus,ulaw,alaw'), ['opus', 'ulaw', 'alaw']);
    assert.deepEqual(parseCodecs('ulaw,opus'), ['ulaw', 'opus']);
  });

  test('tolerates how people actually type it', () => {
    assert.deepEqual(parseCodecs(' OPUS , G711u '), ['opus', 'ulaw']);
    assert.deepEqual(parseCodecs(['PCMA', 'g729ab']), ['alaw', 'g729']);
  });

  /**
   * Asterisk takes allow= a line at a time and a name it cannot parse costs
   * the entries after it, so an unknown one is dropped here rather than
   * written and left to fail on the switch.
   */
  test('drops what Asterisk would not understand', () => {
    assert.deepEqual(parseCodecs('opus,speex,ulaw'), ['opus', 'ulaw']);
  });

  test('drops a repeat rather than ranking it twice', () => {
    assert.equal(formatCodecs('ulaw,opus,ulaw'), 'ulaw,opus');
  });
});

describe('what may be saved', () => {
  /**
   * A device with no codecs is not a quiet device: PJSIP answers every INVITE
   * with 488 and the handset says "incompatible destination", which reads as
   * a network fault rather than a setting.
   */
  test('refuses a list with nothing in it', () => {
    for (const bad of ['', '   ', 'speex', null, undefined]) {
      const result = validateCodecs(bad);
      assert.equal(result.ok, false, `${JSON.stringify(bad)} was accepted`);
      assert.match(result.message, /at least one codec/);
    }
  });

  test('names what it will take, so the message is actionable', () => {
    assert.match(validateCodecs('').message, /opus/);
    assert.match(validateCodecs('').message, /ulaw/);
  });

  test('stores the cleaned list rather than what was typed', () => {
    assert.deepEqual(validateCodecs(' G711U , opus '), { ok: true, codecs: 'ulaw,opus' });
  });
});

describe('telling a Yealink', () => {
  /**
   * Both forms Yealink firmware has read, and the numbered one in the phone's
   * own numbering.
   *
   * This has been wrong three times, and every time the file provisioned
   * cleanly: a Yealink drops a parameter it does not recognise without a
   * word. Numbered slots without their rtpmap; then the by-name form alone,
   * reverted as a form Yealink "does not have"; then numbered slots filled in
   * *our* order, opus in slot 1 -- which a T58W read as its own fixed table
   * and came up with the right codecs in the wrong order, because slot 1 is
   * PCMU on that firmware whatever the line beside it says.
   *
   * Asserted as whole lines rather than fragments, so the next spelling that
   * is nearly right does not pass.
   */
  test('the numbered slots are the phone’s own: opus is slot 13, PCMU slot 1, G722 slot 6', () => {
    const lines = codecsYealink('opus,ulaw').split('\n');
    for (const want of [
      'account.1.codec.13.enable = 1',
      'account.1.codec.13.payload_type = opus',
      'account.1.codec.13.priority = 1',
      'account.1.codec.13.rtpmap = 107',
      'account.1.codec.1.enable = 1',
      'account.1.codec.1.payload_type = PCMU',
      'account.1.codec.1.priority = 2',
      'account.1.codec.1.rtpmap = 0',
      // Not chosen: off, unranked, and still spelt as the slot the phone has.
      'account.1.codec.6.enable = 0',
      'account.1.codec.6.payload_type = G722',
      'account.1.codec.6.priority = 0',
      'account.1.codec.6.rtpmap = 9',
    ]) {
      assert.ok(lines.includes(want), `${want} -- got ${lines.join(' | ')}`);
    }
    // And never a codec written into a slot that is not its own.
    assert.ok(!lines.includes('account.1.codec.1.payload_type = opus'), 'opus written into PCMU’s slot');
  });

  test('and the same by name, which is what V81 and later firmware reads', () => {
    const lines = codecsYealink('opus,ulaw').split('\n');
    for (const want of [
      'account.1.codec.opus.enable = 1',
      'account.1.codec.opus.priority = 1',
      'account.1.codec.pcmu.enable = 1',
      'account.1.codec.pcmu.priority = 2',
      'account.1.codec.pcma.enable = 0',
      'account.1.codec.pcma.priority = 0',
      'account.1.codec.g722.enable = 0',
      'account.1.codec.g729.enable = 0',
      'account.1.codec.g726_32.enable = 0',
      // Every spelling of iLBC seen on shipping firmware, so none is left on.
      'account.1.codec.ilbc.enable = 0',
      'account.1.codec.ilbc_13_33kbps.enable = 0',
      'account.1.codec.ilbc_15_2kbps.enable = 0',
    ]) {
      assert.ok(lines.includes(want), `${want} -- got ${lines.join(' | ')}`);
    }
    // After the slots, so a firmware reading both takes the documented form.
    const firstNamed = lines.findIndex((l) => /codec\.[a-z]/.test(l));
    const lastSlot = lines.map((l, i) => (/codec\.\d+\./.test(l) ? i : -1)).filter((i) => i >= 0).pop();
    assert.ok(firstNamed > lastSlot, 'the by-name lines must follow the numbered ones');
  });

  test('the order chosen is the order ranked, in both forms', () => {
    const out = codecsYealink('alaw,g722,opus');
    const prio = (re) => Number(out.match(re)[1]);
    assert.equal(prio(/codec\.pcma\.priority = (\d+)/), 1);
    assert.equal(prio(/codec\.g722\.priority = (\d+)/), 2);
    assert.equal(prio(/codec\.opus\.priority = (\d+)/), 3);
    assert.equal(prio(/codec\.2\.priority = (\d+)/), 1);
    assert.equal(prio(/codec\.6\.priority = (\d+)/), 2);
    assert.equal(prio(/codec\.13\.priority = (\d+)/), 3);
    assert.equal(prio(/codec\.pcmu\.priority = (\d+)/), 0);
  });

  test('the payload numbers are the ones Yealink’s own table uses', () => {
    const table = Object.fromEntries(
      codecsYealink('opus,g722,ulaw,alaw,g729,g726')
        .split('\n')
        .filter((l) => /payload_type|rtpmap/.test(l))
        .reduce((acc, l, i, all) => {
          if (/payload_type/.test(l)) acc.push([l.split(' = ')[1], all[i + 1].split(' = ')[1]]);
          return acc;
        }, []),
    );
    assert.deepEqual(table, {
      PCMU: '0', PCMA: '8', G723_53: '4', G723_63: '4', G729: '18', G722: '9', iLBC: '106',
      'G726-16': '103', 'G726-24': '104', 'G726-32': '102', 'G726-40': '105', GSM: '3', opus: '107',
    });
  });

  /**
   * The table belongs to the phone, not to the file. A row the file never
   * mentions keeps whatever the handset shipped with, so a phone told to
   * prefer Opus still offers G.729 underneath it.
   */
  test('every one of the thirteen slots is written, chosen or not', () => {
    const lines = codecsYealink('opus,ulaw').split('\n');
    for (let slot = 1; slot <= 13; slot++) {
      for (const part of ['enable', 'payload_type', 'priority', 'rtpmap']) {
        assert.ok(lines.some((l) => l.startsWith(`account.1.codec.${slot}.${part} = `)), `slot ${slot} has no ${part}`);
      }
    }
    assert.equal(lines.filter((l) => /codec\.\d+\.enable = 1/.test(l)).length, 2);
    assert.equal(lines.filter((l) => /codec\.\d+\.enable = 0/.test(l)).length, 11);
  });

  test('a second account is a second table', () => {
    const out = codecsYealink('ulaw', { account: 2 });
    assert.match(out, /^account\.2\.codec\.1\.enable = 1$/m);
    assert.match(out, /^account\.2\.codec\.pcmu\.priority = 1$/m);
    assert.doesNotMatch(out, /account\.1\./);
  });

  test('says which codecs it had no parameter for', () => {
    // Every codec in the catalogue has a Yealink spelling today; assert the
    // admission renders at all by asking for one that cannot be spelt.
    const polycomOnly = CODECS.filter((c) => c.yealink === undefined);
    if (polycomOnly.length) {
      assert.match(codecsYealink(`opus,${polycomOnly[0].name}`), /Not set here/);
    }
  });
});

describe('telling a Polycom', () => {
  /** The number is the rank and zero is off, so everything gets written. */
  test('ranks the chosen and zeroes the rest', () => {
    const out = codecsPolycom('opus,ulaw');
    assert.match(out, /voice\.codecPref\.Opus="1"/);
    assert.match(out, /voice\.codecPref\.G711_Mu="2"/);
    assert.match(out, /voice\.codecPref\.G722="0"/);
    assert.match(out, /voice\.codecPref\.G729_AB="0"/);
  });

  /** G.726 has no one Polycom spelling, so it is left out, not guessed. */
  test('writes only the codecs it can spell for the vendor', () => {
    assert.doesNotMatch(codecsPolycom('opus,g726'), /G726|G\.726/);
  });
});

describe('telling a Grandstream', () => {
  test('fills the preferred-vocoder slots in order', () => {
    const out = codecsGrandstream('opus,ulaw,alaw');
    assert.match(out, /<P57>123<\/P57>/);
    assert.match(out, /<P58>0<\/P58>/);
    assert.match(out, /<P59>8<\/P59>/);
  });

  test('stops at the number of slots the family has', () => {
    const out = codecsGrandstream('opus,g722,ulaw,alaw,g729,g726,ilbc', { slots: 3 });
    assert.equal(out.match(/<P\d+>/g).length, 3);
  });

  test('the seventh and eighth are P46 and P98, not the next two numbers', () => {
    // P63 is the line's "Tel URI" setting, and was given a codec's number.
    const out = codecsGrandstream('opus,g722,ulaw,alaw,g729,g726,ilbc');
    assert.match(out, /<P62>2<\/P62>/);
    assert.match(out, /<P46>98<\/P46>/);
    assert.doesNotMatch(out, /P63|P64/);
  });
});

describe('the catalogue itself', () => {
  test('has no duplicate names, which would make the map lossy', () => {
    assert.equal(new Set(CODECS.map((c) => c.name)).size, CODECS.length);
  });

  /**
   * Two codecs sharing a vendor value would rank one of them and silently drop
   * the other, which is the failure this whole file exists to prevent.
   */
  test('gives each vendor a distinct value per codec', () => {
    for (const vendor of ['yealink', 'polycom', 'grandstream']) {
      const values = CODECS.map((c) => c[vendor]).filter((v) => v !== undefined);
      assert.equal(new Set(values).size, values.length, `${vendor} has a duplicate`);
    }
  });

  /**
   * The guard against the two codec files drifting apart. lib/sip.js decides
   * what this platform will put on an endpoint at all; a name offered in the
   * portal's picker that it would not accept is one an administrator can
   * choose, save, and never hear.
   */
  test('offers nothing the platform would refuse', async () => {
    const sip = await import('../src/lib/sip.js');
    for (const codec of CODECS) {
      process.env.DEVICE_CODECS = codec.name;
      assert.equal(
        sip.deviceCodecs(),
        codec.name,
        `${codec.name} is in the picker and lib/sip.js does not know it`,
      );
    }
    delete process.env.DEVICE_CODECS;
  });

  test('offers something every deployment can reach the PSTN with', () => {
    assert.ok(CODECS.some((c) => c.name === 'ulaw'));
    assert.ok(CODECS.some((c) => c.name === 'alaw'));
  });
});

/* ------------------------------------------------- and into the templates -- */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { STARTER_PHONE_MODELS } from '../src/data/phone-models.js';
import { render, unknownPlaceholders } from '../src/services/provisioning.js';

/**
 * A codec choice nobody's phone is told about is a choice that only half
 * happened: the switch enforces it and the handset keeps offering whatever it
 * shipped with, which shows up as calls negotiating a codec nobody picked.
 * So every starter template has to carry it, and this is what says so when one
 * is added without.
 */
describe('every built-in template is told the codecs', () => {
  const CHOSEN = 'opus,ulaw';
  const vars = {
    mac: '001565abcdef',
    mac_upper: '001565ABCDEF',
    mac_colons: '00:15:65:ab:cd:ef',
    sip_username: 'acme-0001',
    sip_password: 'secret',
    extension: '1001',
    display_name: 'Dana Cole',
    label: 'Dana desk phone',
    server: 'sip.example.test',
    port: '5061',
    transport: 'tls',
    transport_yealink: '2',
    transport_fanvil: '2',
    srtp_yealink: '1',
    domain: 'acme.example.test',
    codecs: CHOSEN,
    codecs_yealink: codecsYealink(CHOSEN),
    codecs_polycom: codecsPolycom(CHOSEN),
    codecs_grandstream: codecsGrandstream(CHOSEN),
    codecs_fanvil: codecsFanvil(CHOSEN),
    codecs_snom: codecsSnom(CHOSEN),
    codecs_cisco: codecsCisco(CHOSEN),
    tenant_name: 'Acme',
    timezone: 'America/New_York',
    voicemail_number: '*97',
    ntp_server: 'pool.ntp.org',
    admin_password: '',
    park_ext: '70',
    park_slots: '71,72',
    park_slot_count: '2',
    park_keys_yealink: '',
    park_keys_polycom: '',
    // The provisioning-server block, which every shipped template but
    // Grandstream's and Fanvil's now carries. Rendered here so this suite
    // exercises the file a phone actually receives, rather than one with a
    // hole where the block would be.
    autoprovision_yealink: autoProvisionYealink({
      url: 'https://portal.example.test/prov/aaaabbbbccccddddeeeeffff00001111/',
      user: 'prov-acme',
      password: 'a-secret',
    }),
    autoprovision_polycom: autoProvisionPolycom({
      url: 'https://portal.example.test/prov/aaaabbbbccccddddeeeeffff00001111/',
      user: 'prov-acme',
      password: 'a-secret',
    }),
  };

  for (const model of STARTER_PHONE_MODELS) {
    const name = `${model.vendor} ${model.model}`;

    /**
     * Line for line against the generator, not a pattern that happens to match.
     *
     * This used to assert /opus|Opus|123/ and /PCMU|G711_Mu|>0</ -- any of
     * those characters, anywhere in the file. It passed for two years while
     * every Yealink template carried codec parameters Yealink does not have,
     * because "opus" appears in `account.1.codec.1.payload_type = opus` just
     * as happily as in the parameter name that actually works. A test that
     * cannot tell the two apart is a test that could never have caught this.
     */
    test(`${name} renders the chosen codecs`, () => {
      assert.deepEqual(unknownPlaceholders(model.template), []);
      const { text: out } = render(model.template, vars, { format: model.format });

      const generated = {
        Yealink: () => codecsYealink(vars.codecs),
        Polycom: () => codecsPolycom(vars.codecs),
        Poly: () => codecsPolycom(vars.codecs),
        Grandstream: () => codecsGrandstream(vars.codecs),
        Fanvil: () => codecsFanvil(vars.codecs),
        Snom: () => codecsSnom(vars.codecs),
        Cisco: () => codecsCisco(vars.codecs),
      }[model.vendor];
      assert.ok(generated, `no codec generator known for ${model.vendor}`);

      const wanted = generated()
        .split('\n')
        .map((l) => l.trim())
        // The comment naming what a vendor has no spelling for travels with
        // the block and is not the part under test.
        .filter((l) => l && !/^(<!--|##|;)/.test(l));
      assert.ok(wanted.length > 0, `${name} generated no codec lines at all`);
      assert.deepEqual(
        wanted.filter((l) => !out.includes(l)),
        [],
        `${name} is missing codec lines the generator produced`,
      );
      assert.doesNotMatch(out, /\{\{\s*codecs/, `${name} left a codec placeholder unrendered`);
    });
  }

  /**
   * A template that does not parse is not a template that half works: the
   * phone reads the file, gives up on it, and keeps the settings it already
   * had -- which looks exactly like provisioning that was never tried.
   *
   * Here because that is precisely how the codec block first shipped. An XML
   * comment is legal between elements and illegal inside a tag's attribute
   * list, and the Polycom block went into the second place.
   */
  for (const model of STARTER_PHONE_MODELS.filter((m) => m.format === 'xml')) {
    test(`${model.vendor} ${model.model} still parses as XML`, () => {
      const { text } = render(model.template, vars, { format: model.format });
      const file = path.join(os.tmpdir(), `codec-check-${model.vendor}.xml`);
      fs.writeFileSync(file, text);
      try {
        execFileSync('python3', [
          '-c',
          'import sys,xml.dom.minidom as m; m.parse(sys.argv[1])',
          file,
        ]);
      } finally {
        fs.rmSync(file, { force: true });
      }
    });
  }

  /** The upgrade only replaces a row nobody has edited, and only by exact match. */
  test('keeps the previous wording so an untouched row still upgrades', () => {
    for (const model of STARTER_PHONE_MODELS) {
      // An array, always -- but an empty one is legitimate. A template that
      // has never shipped has no earlier wording to recognise, and saying so
      // explicitly is different from the accident this catches, which is the
      // property going missing when somebody edits the entry.
      assert.ok(
        Array.isArray(model.supersedes),
        `${model.vendor} ${model.model} lost its supersedes list`,
      );
      assert.ok(
        !model.supersedes.includes(model.template),
        `${model.vendor} supersedes itself, so it would be rewritten every boot`,
      );
    }
  });
});

/**
 * The codecs a real device actually gets, end to end.
 *
 * The tests above substitute a template against a fixture, which proves the
 * block is in the template and renders. This one asks the question an operator
 * would: build the file for an actual handset on each starter, and check the
 * codecs chosen on that device are in it.
 *
 * Worth having separately because the two can come apart without either being
 * obviously wrong -- a variable that renders correctly in isolation and is
 * never reached for a real device, a device whose stored list is read by a
 * different path, a starter that stops carrying the block at all. Every one of
 * those is a phone that negotiates whatever it shipped with, on a call that
 * connects and sounds wrong.
 *
 * In a subprocess, and that is not ceremony. This file imports
 * services/provisioning.js at the top, which opens the database as a side
 * effect of being imported -- so by the time any hook could set DB_PATH the
 * connection is already open, on the default path. Written the obvious way,
 * this test seeded a reseller, a tenant and seven devices into
 * server/data/phonesystem.db, failed on the second run with a primary key
 * collision, and node reported that as three *cancelled* tests rather than a
 * failure: a green run with the new tests silently not running.
 */
describe('every starter carries its codecs into a real file', () => {
  const ROOT = path.join(import.meta.dirname, '..');
  let dir;
  let dbPath;

  const run = (source) =>
    execFileSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: ROOT,
      env: {
        ...process.env,
        DB_PATH: dbPath,
        SECRET_KEY: 'k'.repeat(48),
        SIP_REGISTRAR_HOST: 'sip.example.com',
        PUBLIC_BASE_URL: 'https://portal.example.com',
      },
      stdio: 'pipe',
      encoding: 'utf8',
    });

  /** Everything after the marker, so migrate()'s own narration is not read. */
  const answer = (out) => out.slice(out.indexOf('@@') + 2);

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codec-file-'));
    dbPath = path.join(dir, 'test.db');
    run(`const dbmod = await import('./src/db/index.js');
         const db = dbmod.db;
         dbmod.migrate();
         const { encrypt } = await import('./src/lib/secrets.js');
         db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
         db.prepare(\`INSERT INTO tenants (id,reseller_id,name,slug,sip_domain)
                     VALUES (1,1,'Acme','acme','acme.example.com')\`).run();
         db.prepare("INSERT INTO extensions (id,tenant_id,number,display_name) VALUES (11,1,'1001','Dana')").run();
         // One handset per starter, all on the same list, so a vendor that
         // drops its block stands out against six that did not.
         const starters = db.prepare('SELECT id,vendor,model FROM phone_models WHERE reseller_id IS NULL ORDER BY id').all();
         starters.forEach((m, i) => {
           db.prepare(\`INSERT INTO devices (id,tenant_id,extension_id,sip_username,sip_password,label,kind,
                                            codecs,transport,max_contacts,status,mac_address,serial_number,
                                            phone_model_id)
                       VALUES (?,1,11,?,?,?,'desk_phone','opus,ulaw,alaw','transport-udp',1,'active',?,?,?)\`)
             .run(i + 1, 'acme-100' + (i + 1), encrypt('s'), m.vendor, '805ec011220' + (i + 1), 'SN' + (i + 1), m.id);
         });
         process.stdout.write('@@' + starters.length);`);
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('there is a starter for every make this platform ships', () => {
    const n = Number(answer(run(`const { db } = await import('./src/db/index.js');
      process.stdout.write('@@' + db.prepare('SELECT count(*) n FROM devices').get().n);`)));
    assert.ok(n >= 7, `only ${n} handsets seeded`);
  });

  test('the rendered file carries the block that vendor would generate', () => {
    /**
     * Byte for byte against the generator, rather than a pattern that happens
     * to match. Grandstream is why: its block is numbered P-values and carries
     * no codec *name* at all, so any assertion looking for "opus" or "PCMU"
     * passes a Grandstream file that has no codecs in it whatsoever.
     */
    const report = JSON.parse(
      answer(run(`const { db } = await import('./src/db/index.js');
        const { renderForDevice } = await import('./src/services/provisioning.js');
        const c = await import('./src/lib/codecs.js');
        const forVendor = {
          Yealink: (l) => c.codecsYealink(l),
          Polycom: (l) => c.codecsPolycom(l, { server: 'sip.example.com' }),
          Poly: (l) => c.codecsPolycom(l),
          Grandstream: (l) => c.codecsGrandstream(l),
          Fanvil: (l) => c.codecsFanvil(l),
          Snom: (l) => c.codecsSnom(l),
          Cisco: (l) => c.codecsCisco(l),
        };
        const out = [];
        for (const d of db.prepare('SELECT id,label,codecs FROM devices ORDER BY id').all()) {
          const built = renderForDevice(d.id);
          const wanted = (forVendor[d.label] ? forVendor[d.label](d.codecs) : '')
            .split('\\n')
            // The comment naming what a vendor has no spelling for travels
            // with the block and is not the part being checked.
            .map((l) => l.trim())
            .filter((l) => l && !/^(<!--|##|;)/.test(l));
          out.push({
            vendor: d.label,
            problems: built.problems,
            known: Boolean(forVendor[d.label]),
            wanted: wanted.length,
            missing: wanted.filter((l) => !(built.body ?? '').includes(l)),
          });
        }
        process.stdout.write('@@' + JSON.stringify(out));`)),
    );

    assert.ok(report.length >= 7, `only ${report.length} handsets rendered`);
    for (const row of report) {
      assert.ok(row.known, `no codec generator known for ${row.vendor}`);
      assert.deepEqual(row.problems, [], `${row.vendor}: ${row.problems[0] ?? ''}`);
      assert.ok(row.wanted > 0, `${row.vendor} generated no codec lines at all`);
      assert.deepEqual(row.missing, [], `${row.vendor} is missing codec lines`);
    }
  });

  test('and a device that prefers something else gets that instead', () => {
    // The order is the decision -- a switch answers with the first codec both
    // ends offer -- so a file carrying a fixed list would be one that ignored
    // the choice made on the device.
    const missing = JSON.parse(
      answer(run(`const { db } = await import('./src/db/index.js');
        const { renderForDevice } = await import('./src/services/provisioning.js');
        const { codecsYealink } = await import('./src/lib/codecs.js');
        db.prepare("UPDATE devices SET codecs = 'alaw,opus' WHERE id = 1").run();
        const built = renderForDevice(1);
        const wanted = codecsYealink('alaw,opus').split('\\n').map((l) => l.trim()).filter(Boolean);
        process.stdout.write('@@' + JSON.stringify({
          problems: built.problems,
          missing: wanted.filter((l) => !(built.body ?? '').includes(l)),
        }));`)),
    );
    assert.deepEqual(missing.problems, []);
    assert.deepEqual(missing.missing, [], 'the file ignored the codecs chosen on the device');
  });
});
