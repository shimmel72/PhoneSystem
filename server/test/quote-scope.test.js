import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * That a quote says what is being sold.
 *
 * Somebody who took "cloud phone service" to have chat and video in it finds
 * out after signing, unless the paper they signed told them.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-scope-'));
process.env.DB_PATH = path.join(dir, 'quotes.db');
const { db, migrate } = await import('../src/db/index.js');
migrate();
const { proposalFor, composeQuoteEmail, SCOPE_NOTE } = await import('../src/services/quotes.js');

const reseller = db.prepare(`INSERT INTO resellers (name, slug) VALUES ('House', 'house')`).run().lastInsertRowid;
const quote = (status) => {
  const id = db
    .prepare(`INSERT INTO quotes (reference, reseller_id, prospect_name, prospect_email, status) VALUES (?, ?, 'A Prospect', 'p@example.com', ?)`)
    .run(`QUO-${status}`, reseller, status).lastInsertRowid;
  return proposalFor(id);
};

test('a quote somebody can still answer says that chat and video are not in it', () => {
  assert.match(SCOPE_NOTE, /telephone service/);
  for (const status of ['draft', 'sent']) assert.equal(quote(status).scope_note, SCOPE_NOTE);
  const email = composeQuoteEmail(proposalFor(1));
  assert.ok(email.text.includes(SCOPE_NOTE));
  assert.ok(email.html.includes('Team chat and video meetings are not included'));
});

test('what somebody has signed does not grow a sentence afterwards', () => {
  for (const status of ['accepted', 'declined']) assert.equal(quote(status).scope_note, '');
});
