import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseRegistrarHost } from '../src/lib/sip.js';

/**
 * The address handsets are told to register to.
 *
 * This exists because the portal printed SIP_REGISTRAR_HOST exactly as
 * configured, and a SIP client wants a bare *host* in that field -- it builds
 * the URI itself. Give it `sip:pbx.example.com` and it fails constructing a
 * URI, not reading the field, so the error is
 *
 *   Unable to create proxy address
 *
 * which names neither the setting nor the value. Correct credentials, nothing
 * in the switch's log, and nothing to search for.
 *
 * Every shape below is one somebody reasonably types into a variable called
 * SIP_REGISTRAR_HOST.
 */

const host = (raw) => parseRegistrarHost(raw).host;

describe('the registrar address a handset is given', () => {
  test('a bare hostname is passed through untouched, and says nothing', () => {
    const parsed = parseRegistrarHost('pbx.example.com');
    assert.equal(parsed.host, 'pbx.example.com');
    assert.equal(parsed.problem, null);
    assert.deepEqual(parsed.dropped, []);
  });

  test('a bare IPv4 address is a host too', () => {
    assert.equal(host('203.0.113.10'), '203.0.113.10');
    assert.equal(parseRegistrarHost('203.0.113.10').problem, null);
  });

  test('strips a sip: scheme, which is the one a phone builds itself', () => {
    const parsed = parseRegistrarHost('sip:pbx.example.com');
    assert.equal(parsed.host, 'pbx.example.com');
    assert.match(parsed.problem, /scheme/);
  });

  test('strips https:// too, because somebody will paste the portal URL', () => {
    assert.equal(host('https://pbx.example.com/'), 'pbx.example.com');
  });

  test('strips a port, and says where ports actually come from', () => {
    const parsed = parseRegistrarHost('pbx.example.com:5060');
    assert.equal(parsed.host, 'pbx.example.com');
    assert.equal(parsed.port, 5060);
    // Deliberately not honoured: 5060 and 5061 differ per transport, so a
    // port taken from here would hand a TLS handset the plain one.
    assert.match(parsed.problem, /SIP_PORT_UDP/);
  });

  test('handles the whole thing at once', () => {
    const parsed = parseRegistrarHost('  "sip:admin@pbx.example.com:5061;transport=tls"  ');
    assert.equal(parsed.host, 'pbx.example.com');
    assert.match(parsed.problem, /quotes/);
    assert.match(parsed.problem, /user part/);
  });

  test('brackets a bare IPv6 literal, which a phone needs and nobody types', () => {
    const parsed = parseRegistrarHost('2001:db8::1');
    assert.equal(parsed.host, '[2001:db8::1]');
    assert.match(parsed.problem, /brackets/);
  });

  test('keeps brackets that are already there, and takes the port off', () => {
    const parsed = parseRegistrarHost('[2001:db8::1]:5060');
    assert.equal(parsed.host, '[2001:db8::1]');
    assert.equal(parsed.port, 5060);
  });

  test('refuses something that is not an address at all, rather than printing it', () => {
    for (const junk of ['not a hostname', 'pbx example com', '/////', '@', 'http://']) {
      const parsed = parseRegistrarHost(junk);
      assert.equal(parsed.host, '', `${junk} should not pass as a host`);
      assert.match(parsed.problem, /not a hostname or IP address/);
    }
  });

  test('an octet over 255 is not an IPv4 address', () => {
    assert.equal(host('203.0.113.999'), '');
  });

  test('unset is not a problem, it is just unset', () => {
    for (const empty of [undefined, null, '', '   ']) {
      const parsed = parseRegistrarHost(empty);
      assert.equal(parsed.host, '');
      assert.equal(parsed.problem, null, 'nothing configured is not a misconfiguration');
    }
  });
});

describe('what the deployment is told at boot', () => {
  test('a malformed registrar is reported as incomplete configuration', async () => {
    const { preflight } = await import('../src/lib/preflight.js');
    const { incomplete } = preflight({ ...process.env, SIP_REGISTRAR_HOST: 'sip:pbx.example.com:5060' });
    assert.ok(
      incomplete.some((line) => /SIP_REGISTRAR_HOST/.test(line)),
      'the operator who set the variable should hear about it, not just the one holding the handset',
    );
  });

  test('a bare hostname is not complained about', async () => {
    const { preflight } = await import('../src/lib/preflight.js');
    const { incomplete } = preflight({ ...process.env, SIP_REGISTRAR_HOST: 'pbx.example.com' });
    assert.equal(incomplete.some((line) => /SIP_REGISTRAR_HOST/.test(line)), false);
  });
});
