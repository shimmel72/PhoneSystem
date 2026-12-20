import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { demoPortal, ADMIN } from './helpers/demo.js';

/**
 * A desk phone added from the portal is issued TLS when the switch can serve
 * it. The add-device form starts on the server's default, which it reads
 * from /devices/codecs, and a request that names no transport gets the same
 * default -- so a phone added from the portal is encrypted exactly when one
 * added any other way is. Existing phones keep the transport they have.
 */

for (const [label, tls] of [['with a TLS transport', true], ['without one', false]]) {
  describe(`a switch ${label}`, () => {
    let portal;
    let etc;
    before(async () => {
      etc = fs.mkdtempSync(path.join(os.tmpdir(), 'etc-asterisk-'));
      fs.writeFileSync(
        path.join(etc, 'pjsip.conf'),
        tls
          ? '[transport-udp]\ntype=transport\nprotocol=udp\n\n[transport-tls]\ntype=transport\nprotocol=tls\n'
          : '[transport-udp]\ntype=transport\nprotocol=udp\n',
      );
      portal = await demoPortal({ prefix: 'transport-', env: { ASTERISK_ETC: etc } });
    });
    after(() => {
      portal?.stop();
      fs.rmSync(etc, { recursive: true, force: true });
    });

    test('the form is told the default, and a device added without naming one gets it', async () => {
      const token = await portal.login(ADMIN);
      const codecs = await portal.call('/devices/codecs', { token });
      assert.equal(codecs.status, 200);
      const want = tls ? 'transport-tls' : 'transport-udp';
      assert.equal(codecs.body.default_transport, want);
      // The shape the existing pages read is unchanged.
      assert.ok(Array.isArray(codecs.body.data));
      assert.equal(typeof codecs.body.default, 'string');

      const before = portal.inDb(`return db.prepare("SELECT id, transport FROM devices WHERE tenant_id = 1 ORDER BY id").all()`);
      const made = await portal.call('/devices', {
        token,
        method: 'POST',
        body: { label: 'Front desk', kind: 'desk_phone' },
      });
      assert.equal(made.status, 201, made.text);
      const row = portal.inDb(`return db.prepare("SELECT transport FROM devices WHERE tenant_id = 1 ORDER BY id DESC LIMIT 1").get()`);
      assert.equal(row.transport, want);
      // Nobody else's phone moved.
      const after = portal.inDb(`return db.prepare("SELECT id, transport FROM devices WHERE tenant_id = 1 ORDER BY id").all()`);
      assert.deepEqual(after.slice(0, before.length), before);
    });
  });
}
