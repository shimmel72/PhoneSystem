import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Whether a line has a handset registered, which a BLF lamp cannot work out
 * for itself.
 *
 * dialog-info reports calls. A phone that is unplugged has no calls in exactly
 * the way a phone sitting idle has no calls, and Asterisk renders both as a
 * terminated dialog -- so the app's key wall showed an unplugged desk phone as
 * free, and somebody rang a phone in a drawer. The switch is the only thing
 * that knows the difference, so it has to say.
 */

process.env.DB_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-blfreg-')),
  'blfreg.db',
);
process.env.ASTERISK_DRIVER = 'mock';

const dbModule = await import('../src/db/index.js');
dbModule.migrate();
const { db } = dbModule;
const { asterisk } = await import('../src/services/asterisk.js');

db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
db.prepare(
  "INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')",
).run();

describe('which lines have a handset registered', () => {
  test('the driver answers with a set of extension numbers', () => {
    const live = asterisk().registeredExtensions(1);
    assert.ok(live instanceof Set, 'expected a Set of extension numbers');
    for (const n of live) assert.equal(typeof n, 'string', 'extensions are compared as strings');
  });

  /**
   * An unknown account is not an error and is not "everybody". Asking about a
   * tenant with no devices must answer nobody rather than throw, because the
   * route calls this on every directory request and a throw there would cost
   * the whole directory.
   */
  test('an account with nothing on it answers nobody, rather than throwing', () => {
    assert.doesNotThrow(() => asterisk().registeredExtensions(999999));
    assert.equal(asterisk().registeredExtensions(999999).size, 0);
  });

  test('the answer is stable across calls, so a wall does not flicker', () => {
    const a = [...asterisk().registeredExtensions(1)].sort();
    const b = [...asterisk().registeredExtensions(1)].sort();
    assert.deepEqual(a, b);
  });
});
