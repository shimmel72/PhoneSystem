import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { demoPortal } from './helpers/demo.js';
import { STARTER_PHONE_MODELS } from '../src/data/phone-models.js';

/**
 * The Snom and Cisco starters: every placeholder is one the renderer knows,
 * and a phone on TLS is told to encrypt its audio (the switch refuses plain
 * audio on TLS by default) while a phone on UDP is not.
 */

let portal;
before(async () => {
  portal = await demoPortal({ prefix: 'snom-cisco-' });
});
after(() => portal?.stop());

const starter = (vendor) => STARTER_PHONE_MODELS.find((m) => m.vendor === vendor);

/** Renders device `id` of tenant 1 on `model`, over `transport`. */
const renderAs = (vendor, transport) =>
  portal.inDb(`
    const p = await import('./src/services/provisioning.js');
    const model = db.prepare("SELECT id FROM phone_models WHERE reseller_id IS NULL AND vendor = '${vendor}'").get();
    const device = db.prepare("SELECT id FROM devices WHERE tenant_id = 1 AND kind = 'desk_phone' AND mac_address != '' ORDER BY id LIMIT 1").get();
    db.prepare('UPDATE devices SET phone_model_id = ?, transport = ? WHERE id = ?').run(model.id, '${transport}', device.id);
    const r = p.renderForDevice(device.id);
    return { text: r.body, problems: r.problems, unknown: r.unknown, filename: r.filename };
  `);

describe('Snom and Cisco starters', () => {
  test('are offered, and use only placeholders the renderer knows', async () => {
    const { unknownPlaceholders } = await import('../src/services/provisioning.js');
    for (const vendor of ['Snom', 'Cisco']) {
      const m = starter(vendor);
      assert.ok(m, vendor);
      assert.equal(m.format, 'xml');
      assert.deepEqual(unknownPlaceholders(m.template), [], vendor);
    }
    const offered = portal.inDb(`return db.prepare("SELECT vendor FROM phone_models WHERE reseller_id IS NULL AND vendor IN ('Snom','Cisco')").all().map(r => r.vendor).sort()`);
    assert.deepEqual(offered, ['Cisco', 'Snom']);
  });

  test('a Snom on TLS encrypts its audio; on UDP it does not', () => {
    const tls = renderAs('Snom', 'tls');
    assert.deepEqual(tls.problems, []);
    assert.deepEqual(tls.unknown ?? [], []);
    assert.match(tls.text, /;transport=tls<\/user_host>/);
    assert.match(tls.text, /<user_srtp idx="1" perm="">on<\/user_srtp>/);
    assert.match(tls.text, /<user_savp idx="1" perm="">mandatory<\/user_savp>/);
    assert.ok(!tls.text.includes('{{'));
    const udp = renderAs('Snom', 'udp');
    assert.match(udp.text, /;transport=udp<\/user_host>/);
    assert.match(udp.text, /<user_savp idx="1" perm="">off<\/user_savp>/);
  });

  test('a Cisco on TLS requires secure calls; on UDP it does not', () => {
    const tls = renderAs('Cisco', 'tls');
    assert.deepEqual(tls.problems, []);
    assert.match(tls.text, /<SIP_Transport_1_>TLS<\/SIP_Transport_1_>/);
    assert.match(tls.text, /<Secure_Call_Option_1_>Required<\/Secure_Call_Option_1_>/);
    // Standard SDES, which is what the switch speaks; Cisco's own method is refused with 488.
    assert.match(tls.text, /<SRTP_Method_1_>s-descriptor<\/SRTP_Method_1_>/);
    assert.match(tls.text, /<Password_1_>[^<{]+<\/Password_1_>/);
    const udp = renderAs('Cisco', 'udp');
    assert.match(udp.text, /<SIP_Transport_1_>UDP<\/SIP_Transport_1_>/);
    assert.match(udp.text, /<Secure_Call_Option_1_>Optional<\/Secure_Call_Option_1_>/);
  });

  test('a label with -- in it cannot break the file', () => {
    for (const vendor of ['Snom', 'Cisco']) assert.ok(!starter(vendor).template.includes('<!--'), vendor);
  });

  test('every element opened is closed', () => {
    for (const vendor of ['Snom', 'Cisco']) {
      const { text } = renderAs(vendor, 'tls');
      const body = text.replace(/<\?xml[^>]*\?>/, '').replace(/<!--[\s\S]*?-->/g, '');
      const stack = [];
      for (const [, close, name, selfClosing] of body.matchAll(/<(\/?)([A-Za-z_][\w.-]*)[^>]*?(\/?)>/g)) {
        if (selfClosing) continue;
        if (close) assert.equal(stack.pop(), name, `${vendor}: </${name}>`);
        else stack.push(name);
      }
      assert.deepEqual(stack, [], vendor);
    }
  });
});

describe('Snom and Cisco clock and codecs', () => {
  test('New York: offset and the second-Sunday-in-March to first-Sunday-in-November rule', async () => {
    const { timeSnom, timeCisco } = await import('../src/lib/phone-time.js');
    const when = new Date('2026-06-01T00:00:00Z');
    assert.match(timeSnom('America/New_York', when), /<utc_offset perm="">-18000<\/utc_offset>/);
    assert.match(timeSnom('America/New_York', when), /<dst perm="">3600 03\.02\.07 02:00:00 11\.01\.07 02:00:00<\/dst>/);
    assert.match(timeCisco('America/New_York', when), /<Time_Zone>GMT-05:00<\/Time_Zone>/);
    assert.match(timeCisco('America/New_York', when), /start=3\/8\/7\/2;end=11\/1\/7\/2;save=1/);
    // No clock change: said so, not left to the phone's default.
    assert.match(timeCisco('Asia/Kolkata', when), /<Time_Zone>GMT\+05:30<\/Time_Zone>\n\s*<Daylight_Saving_Time_Enable>No/);
    // Cisco's list has "GMT" and no "GMT+00:00".
    assert.match(timeCisco('Europe/London', when), /<Time_Zone>GMT<\/Time_Zone>/);
  });

  test('codecs in the chosen order; what a vendor cannot name is said, not guessed', async () => {
    const { codecsSnom, codecsCisco } = await import('../src/lib/codecs.js');
    assert.match(codecsSnom('g722,ulaw,ilbc'), /<codec_priority_list idx="1" perm="">g722,pcmu<\/codec_priority_list>/);
    assert.match(codecsSnom('g722,ulaw,ilbc'), /No Snom codec name for: iLBC/);
    const cisco = codecsCisco('ulaw,g722');
    assert.match(cisco, /<Preferred_Codec_1_>G711u<\/Preferred_Codec_1_>/);
    assert.match(cisco, /<Second_Preferred_Codec_1_>G722<\/Second_Preferred_Codec_1_>/);
    assert.match(cisco, /<G729a_Enable_1_>No<\/G729a_Enable_1_>/);
  });
});
