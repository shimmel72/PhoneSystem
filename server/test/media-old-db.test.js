import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The sync runs from the checkout the moment an update pulls it; the portal,
 * which creates new tables, may restart a minute later. Until it does, the
 * generators must not ask for a table that is not there -- or the switch
 * stops getting any change at all.
 */
test('hold music and prompts render on a database the portal has not migrated yet', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediaold-'));
  process.env.DB_PATH = path.join(dir, 'd.db');
  const { db, migrate } = await import('../src/db/index.js');
  migrate();
  db.prepare("INSERT INTO resellers (id,name,slug) VALUES (1,'R','r')").run();
  db.prepare("INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (1,1,'Acme','acme','a.x')").run();
  db.prepare("INSERT INTO ivrs (id,tenant_id,name,number,greeting) VALUES (1,1,'Main','500','prompt:welcome')").run();
  db.exec('DROP TABLE media_files');
  const { renderMusicOnHold } = await import('../src/services/media.js');
  const { renderDialplan, renderPjsipConf } = await import('../src/services/asterisk.js');
  assert.equal(renderMusicOnHold(), '');
  // A menu naming an upload falls back to the stock greeting.
  assert.match(renderDialplan(1), /custom\/welcome/);
  assert.doesNotThrow(() => renderPjsipConf(1));
});
