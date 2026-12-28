import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { demoPortal } from './helpers/demo.js';

/**
 * A phone nobody had to buy, against every template this project ships.
 *
 * The first half is the one that matters day to day: it puts each shipped
 * template on each model it claims and fails if any of them would leave a
 * phone that does not work. The rest makes sure it can tell -- a checker that
 * passes everything would keep that half green for ever.
 */

const ROOT = path.join(import.meta.dirname, '..', '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'virtual-phone-test-'));
process.env.DB_PATH = path.join(scratch, 'empty.db');
for (const name of ['DEVICE_CODECS', 'SRTP_REQUIRED', 'SIP_PORT_TLS', 'SIP_PORT_UDP', 'VOICEMAIL_FEATURE_CODE', 'NTP_SERVER']) {
  delete process.env[name];
}

const { STARTER_PHONE_MODELS } = await import('../src/data/phone-models.js');
const engine = await import('../src/services/virtual-phone.js');
const { VIRTUAL_PHONES, findVirtualPhone, phonesFor, rehearseAll, rehearseTemplate } = engine;
const { readPhoneFile, effective, parseXml } = await import('../src/lib/phone-file-readers.js');
const { lookUp } = await import('../src/data/phone-parameters.js');

after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const starter = (vendor, start = '') => STARTER_PHONE_MODELS.find((m) => m.vendor === vendor && m.model.startsWith(start));
const found = (report, id, result) => report.checks.find((c) => c.id === id && (!result || c.result === result));
const problems = (report) => report.checks.filter((c) => c.result === 'problem').map((c) => `${c.id}: ${c.title}. ${c.detail}`);
/** A shipped template with one thing changed in it. */
const altered = (template, from, to) => {
  assert.ok(template.includes(from), `the template no longer contains ${JSON.stringify(from)}`);
  return template.replace(from, to);
};
const T = STARTER_PHONE_MODELS[0];
const yealink = (from, to, options = {}) =>
  rehearseTemplate({ ...T, template: altered(T.template, from, to), phone: 'T54W', transport: 'transport-tls', ...options });

describe('the catalogue', () => {
  test('every shipped template has phones, and every phone a shipped template', () => {
    for (const m of STARTER_PHONE_MODELS) assert.ok(phonesFor(m.vendor, m.model).length, `${m.vendor} ${m.model} has no virtual phone`);
    const shipped = new Set(STARTER_PHONE_MODELS.map((m) => `${m.vendor} ${m.model}`));
    for (const p of VIRTUAL_PHONES) assert.ok(shipped.has(p.starter), `${p.id} names a template that is not shipped`);
    assert.equal(new Set(VIRTUAL_PHONES.map((p) => p.id)).size, VIRTUAL_PHONES.length);
    assert.deepEqual(engine.unreadable(), []);
  });

  test('found however somebody types it', () => {
    for (const typed of ['T54W', 'sip-t54w', 'Yealink T54W', 'yealink-t54w']) assert.equal(findVirtualPhone(typed)?.name, 'T54W', typed);
    assert.equal(findVirtualPhone('vvx411')?.id, 'polycom-vvx-411');
    assert.equal(findVirtualPhone('T99Z'), null);
    assert.equal(findVirtualPhone(''), null);
  });
});

describe('every shipped template on every model it claims', () => {
  let reports;
  before(async () => { reports = await rehearseAll(); });

  // What is known to be missing and is said in the notes: these makes' files
  // do not write keys or the next address, and some phones have no Opus.
  const EXPECTED_WARNINGS = {
    Yealink: ['codecs_model'],
    Polycom: ['codecs_model', 'keys_missing'],
    Poly: ['keys_missing'],
    Grandstream: ['next_fetch'],
    Fanvil: ['keys_missing'],
    Snom: ['next_fetch', 'keys_missing'],
    Cisco: ['next_fetch', 'keys_missing'],
  };

  test('none leaves a phone that would not work', () => {
    assert.equal(reports.length, VIRTUAL_PHONES.length * 2);
    const bad = reports.filter((r) => r.verdict === 'problem').map((r) => `${r.phone.id} on ${r.transport}\n    ${problems(r).join('\n    ')}`);
    assert.deepEqual(bad, []);
  });

  test('no warning but the ones already known about', () => {
    for (const r of reports) {
      const extra = r.checks.filter((c) => c.result === 'warning' && !EXPECTED_WARNINGS[r.phone.vendor].includes(c.id));
      assert.deepEqual(extra.map((c) => `${r.phone.id}: ${c.title}. ${c.detail}`), []);
    }
  });

  test('no setting that is not in the dictionary, one way or the other', () => {
    for (const r of reports) assert.equal(found(r, 'unknown'), undefined, `${r.phone.id}: ${found(r, 'unknown')?.detail}`);
  });

  test('the phone each file makes is the one intended', () => {
    for (const r of reports) {
      const line = r.state.lines[0];
      const tls = r.transport === 'transport-tls';
      const at = `${r.phone.id} on ${r.transport}`;
      assert.equal(line.user, 'sample-1001', at);
      assert.equal(line.server, 'pbx.example.com', at);
      assert.equal(line.transport, tls ? 'tls' : 'udp', at);
      assert.equal(line.port, tls ? 5061 : 5060, at);
      assert.equal(line.srtp, tls ? 'required' : 'off', at);
      assert.equal(line.codecs[0], 'opus', at);
      assert.equal(line.voicemail, '*97', at);
      assert.equal(line.has_password, true, at);
      assert.equal(line.display_name, 'Zoë & Sam', at);
      assert.equal(r.state.clock.offset_minutes, -300, at);
      assert.deepEqual(r.state.clock.dst.start, { month: 3, week: 2, weekday: 0, hour: 2 }, at);
      assert.equal(r.secrets.lines[line.index], 'sample-line-password', at);
    }
  });

  test('nothing whose name Fanvil does not publish is called a pass', () => {
    for (const r of reports.filter((x) => x.phone.vendor === 'Fanvil')) {
      assert.deepEqual(r.checks.filter((c) => c.result === 'pass').map((c) => c.id).sort(), ['boot', 'readable']);
    }
  });

  test('every report says what it cannot show, and holds no password', () => {
    for (const r of reports) {
      assert.match(r.limits, /firmware bug.*one real phone of each family/s);
      assert.doesNotMatch(JSON.stringify(r), /sample-(line|fetch|admin)-password/, r.phone.id);
    }
  });

  test('a Poly Edge E is checked against its own guide, and every setting is in it', () => {
    const edges = reports.filter((r) => r.phone.vendor === 'Poly');
    assert.equal(edges.length, 18);
    for (const r of edges) {
      assert.match(found(r, 'settings', 'pass').source.title, /Poly Edge E/, r.phone.id);
      assert.equal(found(r, 'unconfirmed'), undefined, r.phone.id);
      assert.deepEqual(r.state.keys.map((k) => k.target), ['1002', '701', '1004'], r.phone.id);
      // An automata slot, pressed in a call, transfers it to a number that only collects.
      assert.ok(r.state.keys.every((k) => k.code === 'normal'), r.phone.id);
    }
  });

  test('a Yealink T8x is told its keys, and nothing only old firmware read', () => {
    const t8 = reports.filter((r) => /^T8/.test(r.phone.name));
    assert.equal(t8.length, 8);
    for (const r of t8) assert.equal(r.state.keys.length, 4, r.phone.id);
    assert.doesNotMatch(starter('Yealink', 'T8x').template, /sip_server_host|sip_server_port|account\.1\.transport =|V80/);
  });

  test('a Grandstream is told every key, in its own model’s numbers', () => {
    for (const r of reports.filter((x) => x.phone.vendor === 'Grandstream')) {
      assert.deepEqual(r.state.keys.map((k) => [k.position, k.target, k.type]),
        [[2, '1002', 'blf'], [3, '1003', 'speed_dial'], [4, '701', 'blf'], [5, '1004', 'blf']], r.phone.id);
    }
  });

  test('a zone with no clock changes, and one level with UTC', async () => {
    for (const zone of ['Asia/Kolkata', 'Europe/London', 'America/Phoenix', 'Australia/Sydney']) {
      for (const r of await rehearseAll({ zone, transports: ['transport-udp'] })) {
        const clock = r.checks.filter((c) => c.id === 'clock' || c.id === 'value');
        // Grandstream's guides show no way to write the hour, so its file takes
        // the usual one: right on the right day, and an hour out until then.
        const allowed = { Fanvil: /^Not confirmed/, Grandstream: /at the wrong hour/ }[r.phone.vendor];
        assert.ok(clock.every((c) => c.result === 'pass' || (allowed && c.result !== 'problem' && allowed.test(c.title))),
          `${r.phone.id} in ${zone}: ${clock.map((c) => c.title + c.detail).join('; ')}`);
      }
    }
  });

  test('all seven codecs chosen: every value still one the phone takes', async () => {
    for (const r of await rehearseAll({ codecs: 'opus,g722,ulaw,alaw,g729,g726,ilbc', transports: ['transport-udp'] })) {
      assert.deepEqual(problems(r), [], r.phone.id);
    }
  });
});

describe('it finds what is wrong', () => {
  test('the releases before this one, which is how these faults were found', async () => {
    const last = (vendor, start) => {
      const m = starter(vendor, start);
      // The last one whose file was missing something: the one after it for a
      // Grandstream only made room for keys.
      return { ...m, template: m.supersedes.at(vendor === 'Grandstream' ? -2 : -1) };
    };
    for (const [m, phone] of [[last('Yealink', 'T4x'), 'T54W'], [last('Yealink', 'DECT'), 'W70B'], [last('Yealink', 'Conference'), 'CP920']]) {
      const tls = await rehearseTemplate({ ...m, phone, transport: 'transport-tls' });
      assert.match(found(tls, 'srtp', 'problem').detail, /488/, phone);
      assert.deepEqual(problems(await rehearseTemplate({ ...m, phone })), [], `${phone} on UDP was always fine`);
    }
    for (const [vendor, phone] of [['Polycom', 'VVX 411'], ['Grandstream', 'GRP2614']]) {
      const tls = await rehearseTemplate({ ...last(vendor), phone, transport: 'transport-tls' });
      assert.ok(found(tls, 'transport', 'problem'), phone);
      assert.ok(found(tls, 'srtp', 'problem'), phone);
    }
  });

  test('a misspelt name, with the one that was meant', async () => {
    const r = await yealink('account.1.sip_server.1.transport_type', 'account.1.sip_server.1.transprot_type');
    assert.match(found(r, 'misspelt', 'problem').detail, /account\.X\.sip_server\.Y\.transport_type/);
  });

  test('a made-up name that resembles nothing is not known, and never a pass', async () => {
    const r = await yealink('account.1.enable = 1', 'account.1.enable = 1\nfeatures.make_the_tea = 1');
    assert.deepEqual(found(r, 'unknown', 'not_known').parameters, ['features.make_the_tea']);
  });

  test('a value the phone does not take', async () => {
    const r = await yealink('account.1.srtp_encryption = {{srtp_yealink}}', 'account.1.srtp_encryption = 7');
    assert.match(found(r, 'value', 'problem').title, /srtp_encryption/);
  });

  test('a placeholder that names nothing', async () => {
    const r = await yealink('{{server}}', '{{sever}}');
    assert.match(found(r, 'variables', 'problem').detail, /\{\{sever\}\}/);
    assert.match(found(r, 'placeholders', 'problem').detail, /\{\{sever\}\}/);
  });

  test('a port that belongs to the other transport', async () => {
    const r = await yealink('account.1.sip_server.1.port = {{port}}', 'account.1.sip_server.1.port = 5060');
    assert.match(found(r, 'port', 'problem').detail, /5060.*5061/);
  });

  test('a line left off, a password left out, somebody else’s name', async () => {
    assert.ok(found(await yealink('account.1.enable = 1', 'account.1.enable = 0'), 'enabled', 'problem'));
    assert.ok(found(await yealink('account.1.enable = 1\n', ''), 'enabled', 'problem'));
    assert.match(found(await yealink('account.1.password = {{sip_password}}', ''), 'credentials', 'problem').detail, /password/);
    // The extension where the SIP username goes: refused by the switch with a
    // password that is right.
    assert.ok(found(await yealink('account.1.user_name = {{sip_username}}', 'account.1.user_name = {{extension}}'), 'credentials', 'problem'));
  });

  test('a password that is not this phone’s, in every make’s file, and neither one is shown', async () => {
    const mine = 'sample-line-password';
    for (const [m, phone] of [
      [T, 'T54W'], [starter('Polycom'), 'VVX 411'], [starter('Grandstream'), 'GRP2614'], [starter('Fanvil', 'X / XU'), 'X5U'],
      [starter('Fanvil', 'X-S'), 'X3S'], [starter('Snom'), 'D735'], [starter('Cisco'), '7841'],
    ]) {
      assert.ok(!found(await rehearseTemplate({ ...m, phone }), 'credentials', 'problem'), `${phone} as shipped`);
      // The password the file is fetched with, and one somebody typed.
      for (const wrong of ['{{provisioning_password}}', 'Typed-By-Hand-77']) {
        const r = await rehearseTemplate({ ...m, template: altered(m.template, '{{sip_password}}', wrong), phone });
        const said = found(r, 'credentials');
        assert.equal(said.result, 'problem', `${phone} with ${wrong}`);
        assert.match(said.title, /not this phone’s password/);
        assert.match(said.detail, /\{\{sip_password\}\}/);
        assert.doesNotMatch(JSON.stringify(r), new RegExp(`${mine}|sample-fetch-password|Typed-By-Hand-77`), phone);
      }
    }
  });

  test('a password where the name goes is not repeated in the report', async () => {
    const r = await yealink('account.1.user_name = {{sip_username}}', 'account.1.user_name = {{sip_password}}');
    assert.match(found(r, 'credentials', 'problem').detail, /registers as "\*{8}"/);
    assert.doesNotMatch(JSON.stringify(r), /sample-line-password/);
  });

  test('a line the phone does not have', async () => {
    const snom = starter('Snom');
    const cisco = starter('Cisco');
    const moved = (m, from, to) => ({ ...m, template: m.template.replaceAll(from, to) });
    for (const [m, phone, says] of [
      [moved(snom, 'idx="1"', 'idx="99"'), 'D735', /D735 has no line 99.*It has 12 lines/],
      [moved(snom, 'idx="1"', 'idx="0"'), 'D735', /no line 0.*counted from 1/],
      [moved(cisco, '_1_>', '_9_>'), '7841', /7841 has no line 9.*It has 4 lines/],
      [moved(cisco, '_1_>', '_2_>'), '7811', /7811 has no line 2.*It has one line/],
      [moved(starter('Polycom'), 'reg.1.', 'reg.3.'), 'VVX 201', /VVX 201 has no line 3/],
    ]) {
      const r = await rehearseTemplate({ ...m, phone });
      const said = found(r, 'enabled');
      assert.equal(said.result, 'problem', phone);
      assert.match(`${said.title} ${said.detail}`, says);
      assert.ok(!r.checks.some((c) => c.result === 'pass' && /Line \d+ is switched on|needs to register/.test(c.title + c.detail)), phone);
    }
    // Whose count was found nowhere, and whose count depends on what is plugged in.
    const unknown = await rehearseTemplate({ ...moved(snom, 'idx="1"', 'idx="3"'), phone: 'D785' });
    assert.match(found(unknown, 'lines', 'not_known').title, /How many lines the D785 has/);
    const module = await rehearseTemplate({ ...moved(starter('Polycom'), 'reg.1.', 'reg.9.'), phone: 'VVX 301' });
    assert.match(found(module, 'enabled', 'warning').title, /expansion module/);
  });

  test('a second account is mentioned, and one on another server by name', async () => {
    const second = (n, server = '{{server}}', on = 1) =>
      yealink('account.1.enable = 1', `account.1.enable = 1\naccount.${n}.enable = ${on}\naccount.${n}.user_name = extra\naccount.${n}.sip_server.1.address = ${server}`, { phone: 'T46U' });
    const past = found(await second(20), 'other_line');
    assert.equal(past.result, 'problem');
    assert.match(past.title + past.detail, /T46U has no line 20.*16 lines/);
    const away = found(await second(2, 'sip.elsewhere.example'), 'other_line');
    assert.equal(away.result, 'warning');
    assert.match(away.detail, /line 2 as "extra" on sip\.elsewhere\.example, which is not this switch/);
    assert.match(found(await second(2), 'other_line', 'warning').title, /Line 2 is set up as well/);
    assert.equal(found(await second(2, 'sip.elsewhere.example', 0), 'other_line'), undefined, 'it is switched off');
    // Grandstream numbers its accounts in P-values far apart.
    const g = starter('Grandstream');
    const r = await rehearseTemplate({ ...g, template: altered(g.template, '</config>', '<P401>1</P401><P402>sip.elsewhere.example</P402><P404>extra</P404></config>'), phone: 'GRP2614' });
    assert.match(found(r, 'other_line', 'warning').detail, /line 2 as "extra" on sip\.elsewhere\.example/);
  });

  test('a misspelt Fanvil name, though Fanvil publishes no list', async () => {
    for (const [start, phone, name, close] of [['X / XU', 'X5U', 'RegisterUser', 'RegisterUser'], ['X-S', 'X3S', 'Register_User', 'Register_User']]) {
      const m = starter('Fanvil', start);
      const r = await rehearseTemplate({ ...m, template: altered(m.template, `<${name}>{{sip_username}}</${name}>`, `<${name}r>{{sip_username}}</${name}r><MakeTheTea>1</MakeTheTea>`), phone });
      const said = found(r, 'misspelt', 'warning');
      assert.match(said.title, new RegExp(`^${name}r is not a name this system has seen in a Fanvil file$`));
      assert.match(said.detail, new RegExp(`Close to ${close}\\.`));
      assert.match(found(r, 'unknown', 'not_known').detail, /^MakeTheTea\./);
    }
  });

  test('a Fanvil value nobody knows is not called a missing one', async () => {
    const m = starter('Fanvil', 'X / XU');
    const line = /<Transport>.*<\/Transport>/.exec(m.template)[0];
    assert.match(found(await rehearseTemplate({ ...m, template: altered(m.template, line, '<Transport>9</Transport>'), phone: 'X5U' }), 'transport', 'not_known').detail, /a value this phone does not know/);
    assert.match(found(await rehearseTemplate({ ...m, template: altered(m.template, line, ''), phone: 'X5U' }), 'transport', 'not_known').detail, /does not say/);
  });

  test('a Snom told never to fetch again, or given a word that is not one of the four', async () => {
    const m = starter('Snom');
    const with_ = (extra, phone = 'D735') => rehearseTemplate({ ...m, template: altered(m.template, '    <ntp_server', `    <setting_server perm="">{{provisioning_url}}</setting_server>\n${extra}\n    <ntp_server`), phone });
    assert.equal(found(await with_('<update_policy perm="">settings_only</update_policy>'), 'next_fetch').result, 'pass');
    const never = await with_('<update_policy perm="">never_update</update_policy>');
    assert.match(found(never, 'next_fetch', 'problem').title, /never fetch/);
    assert.ok(!never.checks.some((c) => c.id === 'next_fetch' && c.result === 'pass'));
    assert.match(found(await with_('<update_policy perm="">sometimes</update_policy>'), 'value', 'problem').title, /update_policy/);
    // The web login's names changed on the D86x.
    const login = '<http_user perm="">admin</http_user><http_pass perm="">Web-Login-Pw-1</http_pass>';
    const old = (await with_(login, 'D865')).checks.filter((c) => c.id === 'replaced');
    assert.deepEqual(old.map((c) => [c.result, c.parameters[0]]), [['warning', 'http_user'], ['warning', 'http_pass']]);
    assert.match(old[1].detail, /webserver_user_password/);
    assert.equal(found(await with_(login), 'replaced'), undefined);
    const fresh = '<webserver_admin_name perm="">admin</webserver_admin_name>';
    assert.equal(found(await with_(fresh, 'D862'), 'unconfirmed'), undefined);
    assert.deepEqual(found(await with_(fresh), 'unconfirmed', 'not_known').parameters, ['webserver_admin_name']);
  });

  test('no codec the switch would take', async () => {
    const r = await yealink('{{codecs_yealink}}', 'account.1.codec.g729.enable = 1\naccount.1.codec.g729.priority = 1');
    assert.ok(found(r, 'codecs', 'problem'));
  });

  test('keys past the last one the phone has', async () => {
    const keys = [2, 3, 4, 5].map((position) => ({ position, label: `K${position}`, dial: `100${position}`, watch: '', mailbox: '', kind: 'speed_dial' }));
    const r = await rehearseTemplate({ ...T, phone: 'T40G', keys });
    assert.match(found(r, 'keys', 'warning').detail, /key 4 \(K4\), key 5 \(K5\)/);
    assert.equal(found(await rehearseTemplate({ ...T, phone: 'T54W', keys }), 'keys').result, 'pass');
  });

  test('an address for next time that is not this account’s', async () => {
    const r = await yealink('{{autoprovision_yealink}}', 'static.auto_provision.server.url = https://elsewhere.example.net/prov/');
    assert.ok(found(r, 'next_fetch', 'problem'));
  });

  test('one unescaped ampersand, and the phone keeps its old settings', async () => {
    const m = starter('Polycom');
    const r = await rehearseTemplate({ ...m, template: altered(m.template, 'reg.1.displayName="{{display_name}}"', 'reg.1.displayName="Sam & Co"'), phone: 'VVX 411' });
    assert.match(found(r, 'readable', 'problem').detail, /"&"/);
    // The file cannot be searched for passwords, so it is not shown.
    assert.doesNotMatch(JSON.stringify(r), /sample-line-password/);
  });

  test('a template for another make', async () => {
    const r = await rehearseTemplate({ ...starter('Snom'), phone: 'GRP2614' });
    assert.match(found(r, 'readable', 'problem').detail, /<settings>.*<gs_provision>/);
  });

  test('a password anywhere in the file is struck out, comments included', async () => {
    const r = await yealink('account.1.enable = 1', 'account.1.enable = 1\n## was {{sip_password}}');
    assert.match(r.files.at(-1).text, /## was \*{8}/);
    assert.match(r.files.at(-1).text, /account\.1\.password = \*{8}\n/);
  });
});

describe('each make’s own reading of a file', () => {
  test('of two settings with the same name, a Polycom keeps the first', () => {
    const read = readPhoneFile('polycom', '<PHONE_CONFIG><A reg.1.address="one"/><B reg.1.address="two"/></PHONE_CONFIG>');
    assert.equal(effective(read).get('reg.1.address').value, 'one');
    const y = readPhoneFile('yealink', '#!version:1.0.0.1\na.b = 1\na.b = 2\n');
    assert.equal(effective(y).get('a.b').value, '2');
  });

  test('a Yealink file without its first line is not a file', () => {
    assert.equal(readPhoneFile('yealink', 'account.1.enable = 1\n').ok, false);
  });

  test('Cisco’s names are case-sensitive', () => {
    assert.ok(lookUp('cisco', 'User_ID_1_').entry);
    assert.deepEqual(lookUp('cisco', 'user_id_1_'), { entry: null, nearest: 'User_ID_X_' });
  });

  test('XML is read strictly', () => {
    for (const [xml, says] of [
      ['<a><b></a>', /<\/a> where <\/b> was expected/],
      ['<a x="1" x="2"/>', /written twice/],
      ['<a x=1/>', /not in quotes/],
      ['<a>&nbsp;</a>', /not an entity/],
      ['<!-- a -- b --><a/>', /Two hyphens/],
      ['<a/><b/>', /second top-level/],
      ['<!DOCTYPE a><a/>', /DOCTYPE/],
      ['<a>', /never closed/],
      ['', /no element/],
    ]) assert.match(parseXml(xml).error?.message ?? 'read without complaint', says, xml);
    const { root } = parseXml('<?xml version="1.0"?>\n<!-- x -->\n<a b="&lt;&#65;&#x42;">1 &amp; 2<c/></a>\n');
    assert.equal(root.attributes[0].value, '<AB');
    assert.equal(root.text, '1 & 2');
  });
});

describe('against a portal', () => {
  let portal;
  let device;
  const TOKEN = 'a1'.repeat(16);
  const saved = {};
  const VARS = { SIP_REGISTRAR_HOST: 'pbx.example.com', PUBLIC_BASE_URL: 'https://portal.example.com' };

  before(async () => {
    for (const [k, v] of Object.entries(VARS)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    portal = await demoPortal({ prefix: 'virtual-phone-' });
    // The Polycom and the Yealink the seed gives the demo account.
    device = portal.inDb(`
      const { encrypt } = await import('./src/lib/secrets.js');
      const rows = {};
      for (const [vendor, name, mac] of [['Yealink', 'T4x / T5x series', '02005e200001'], ['Polycom', 'VVX series', '02005e200002']]) {
        const row = db.prepare("SELECT id, tenant_id FROM devices WHERE vendor = ? AND extension_id IS NOT NULL LIMIT 1").get(vendor)
          ?? db.prepare("SELECT id, tenant_id FROM devices WHERE extension_id IS NOT NULL AND mac_address != '' AND mac_address NOT LIKE '02005e20%' LIMIT 1").get();
        const model = db.prepare('SELECT id FROM phone_models WHERE vendor = ? AND model = ?').get(vendor, name);
        db.prepare("UPDATE devices SET vendor = ?, mac_address = ?, phone_model_id = ?, sip_password = ?, status = 'active', transport = 'transport-tls' WHERE id = ?")
          .run(vendor, mac, model.id, encrypt('Secret-Line-Pw-9'), row.id);
        db.prepare('UPDATE tenants SET provisioning_token = ? WHERE id = ?').run('${TOKEN}', row.tenant_id);
        rows[vendor] = { ...row, mac };
      }
      return rows;`);
    assert.equal(device.Yealink.tenant_id, device.Polycom.tenant_id, 'the seed puts both on one account');
  });
  after(() => {
    portal?.stop();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const ask = (file, headers = {}) =>
    fetch(`${portal.origin}/prov/${TOKEN}/${file}`, { headers: { 'x-forwarded-proto': 'https', ...headers } });
  const marks = () => portal.inDb(`return {
    audit: db.prepare('SELECT count(*) AS n FROM audit_log').get().n,
    devices: db.prepare('SELECT * FROM devices ORDER BY id').all(),
    tenants: db.prepare('SELECT * FROM tenants ORDER BY id').all(),
  };`);
  const rehearse = (id, options = {}) => portal.inDb(`
    const { rehearseDevice } = await import('./src/services/virtual-phone.js');
    return rehearseDevice(${id}, ${JSON.stringify(options)});`);
  const visit = (id) => portal.inDb(`
    const { rehearseDevice, httpFetcher, phoneFor } = await import('./src/services/virtual-phone.js');
    const d = db.prepare('SELECT * FROM devices WHERE id = ?').get(${id});
    const fetcher = httpFetcher({ base: '${portal.origin}/prov', token: '${TOKEN}', phone: phoneFor(d).phone ?? { agent: 'x' }, headers: { 'x-forwarded-proto': 'https' } });
    return rehearseDevice(${id}, { fetcher });`);

  test('a rehearsal leaves nothing behind', () => {
    const was = marks();
    for (const one of [device.Yealink, device.Polycom]) {
      const report = rehearse(one.id);
      assert.equal(report.mode, 'dry');
      assert.deepEqual(problems(report), []);
      assert.doesNotMatch(JSON.stringify(report), /Secret-Line-Pw-9/);
    }
    assert.deepEqual(marks(), was);
  });

  test('and says what a real visit gets', () => {
    for (const one of [device.Yealink, device.Polycom]) {
      const dry = rehearse(one.id);
      const real = visit(one.id);
      assert.equal(real.mode, 'http');
      assert.deepEqual(real.steps.map((s) => [s.name, s.status]), dry.steps.map((s) => [s.name, s.status]));
      assert.deepEqual(real.files, dry.files);
      assert.deepEqual(real.state, dry.state);
    }
    // The real one was a visit, and is on the record as one.
    const row = marks().devices.find((d) => d.id === device.Polycom.id);
    assert.ok(row.provisioned_at);
    assert.match(row.provisioned_agent, /VVX/);
  });

  test('a Polycom is given its list of files first, then the file', async () => {
    const { mac, id } = device.Polycom;
    portal.inDb(`db.prepare('UPDATE devices SET provisioned_at = NULL WHERE id = ?').run(${id});`);
    const master = await ask(`${mac}.cfg`);
    assert.equal(master.status, 200);
    const list = await master.text();
    assert.match(list, new RegExp(`<APPLICATION [^>]*CONFIG_FILES="phone-${mac}\\.cfg"`));
    assert.doesNotMatch(list, /PHONE_CONFIG|Secret-Line-Pw-9/);
    // Told where its settings are, not given them yet.
    assert.equal(marks().devices.find((d) => d.id === id).provisioned_at, null);
    const config = await ask(`phone-${mac}.cfg`);
    assert.equal(config.status, 200);
    assert.match(await config.text(), /<PHONE_CONFIG/);
    assert.ok(marks().devices.find((d) => d.id === id).provisioned_at);
    // Under the name the template gives it, as before.
    assert.match(await (await ask(`${mac}-phone.cfg`)).text(), /<PHONE_CONFIG/);
    // The shared one names no phone, so nobody is told anything by it.
    assert.equal((await ask('000000000000.cfg')).status, 404);
  });

  test('a Yealink’s own file is still its settings, not a list', async () => {
    assert.match(await (await ask(`${device.Yealink.mac}.cfg`)).text(), /account\.1\.enable = 1/);
  });

  test('the list is behind the same password as the file', async () => {
    const { mac, id } = device.Polycom;
    portal.inDb(`const { encrypt } = await import('./src/lib/secrets.js');
      db.prepare('UPDATE devices SET provisioning_user = ?, provisioning_password = ? WHERE id = ?').run('p', encrypt('Fetch-Pw-77'), ${id});`);
    try {
      for (const file of [`${mac}.cfg`, `phone-${mac}.cfg`]) {
        assert.equal((await ask(file)).status, 401, file);
        assert.equal((await ask(file, { authorization: `Basic ${Buffer.from('p:Fetch-Pw-77').toString('base64')}` })).status, 200, file);
      }
      const stored = rehearse(id);
      assert.deepEqual(problems(stored), []);
      assert.equal(stored.credential, 'device');
      assert.doesNotMatch(JSON.stringify(stored), /Fetch-Pw-77|Secret-Line-Pw-9/);
      const fresh = rehearse(id, { credential: 'none' });
      assert.equal(fresh.verdict, 'problem');
      assert.match(fresh.checks.find((c) => c.id === 'boot').detail, /refused/);
    } finally {
      portal.inDb(`db.prepare("UPDATE devices SET provisioning_user = '', provisioning_password = '' WHERE id = ?").run(${id});`);
    }
    // And a phone that is not on the account learns nothing.
    assert.equal((await ask('02005e2000ff.cfg')).status, 404);
  });

  test('a phone the portal cannot answer is told why', () => {
    const { id } = device.Yealink;
    const was = portal.inDb(`return db.prepare('SELECT phone_model_id FROM devices WHERE id = ?').get(${id}).phone_model_id;`);
    portal.inDb(`db.prepare('UPDATE devices SET phone_model_id = NULL WHERE id = ?').run(${id});`);
    const report = rehearse(id, { phone: 'T54W' });
    portal.inDb(`db.prepare('UPDATE devices SET phone_model_id = ? WHERE id = ?').run(${was}, ${id});`);
    assert.match(found(report, 'boot', 'problem').detail, /No provisioning template is set/);
  });

  test('from the command line, with no password in it', () => {
    const env = { ...process.env, DB_PATH: portal.dbPath };
    const run = (...args) => spawnSync(process.execPath, ['scripts/virtual-phone.mjs', ...args], { cwd: ROOT, env, encoding: 'utf8' });
    const one = run('--device', '02:00:5E:20:00:02', '--file');
    assert.equal(one.status, 0, one.stderr + one.stdout);
    assert.match(one.stdout, /phone-02005e200002\.cfg/);
    assert.match(one.stdout, /one real phone of each family/);
    assert.doesNotMatch(one.stdout + one.stderr, /Secret-Line-Pw-9/);
    assert.ok(!one.stdout.includes(TOKEN), 'nor the account’s token');

    const all = run('--all');
    assert.equal(all.status, 0, all.stderr);
    for (const p of VIRTUAL_PHONES) assert.ok(all.stdout.includes(`${p.vendor} ${p.name}`), p.id);
    assert.match(all.stdout, /0 with a problem/);

    const model = run('--model', 'T54W', '--transport', 'tls', '--file');
    assert.equal(model.status, 0, model.stderr);
    assert.doesNotMatch(model.stdout, /sample-(line|fetch|admin)-password/);

    assert.equal(run('--model', 'T99Z').status, 2);
    assert.equal(run('--device', '02005e2000ff').status, 2);
  });
});
