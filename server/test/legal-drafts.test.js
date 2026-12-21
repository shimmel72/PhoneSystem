import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LEGAL_DIR, listAgreements, readAgreement } from '../src/services/agreements.js';
import { placeholdersIn } from '../src/services/legal.js';

/**
 * The privacy policy, acceptable-use policy and BAA template are drafts.
 * They say so at the top, they carry bracketed blanks for the owner to fill
 * in, and while any blank is left the check every published document goes
 * through refuses them -- so the portal cannot show one to a customer by
 * mistake. The operator can read them on the Agreements page.
 */

const DRAFTS = ['privacy-policy', 'acceptable-use-policy', 'business-associate-agreement'];

for (const slug of DRAFTS) {
  test(`${slug} is marked as an unreviewed draft and cannot be published while it has blanks`, () => {
    const text = fs.readFileSync(path.join(LEGAL_DIR, `${slug}.md`), 'utf8');
    assert.match(text, /Draft — not reviewed by a lawyer/);
    assert.ok(placeholdersIn(text).length > 0, 'no bracketed blanks: it would pass the publication check');
    assert.ok(listAgreements().some((a) => a.slug === slug && a.available));
    assert.equal(readAgreement(slug).markdown, text);
  });
}
