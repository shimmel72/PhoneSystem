import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeTemplate,
  starterFor,
  templateStanding,
  driftFrom,
  describeDrift,
} from '../src/lib/template-standing.js';
import { STARTER_PHONE_MODELS, LAST_RELEASE } from '../src/data/phone-models.js';

/**
 * One judgement of where a stored template stands against what this release
 * ships. There used to be three -- the route, the upgrade at start-up and the
 * phone doctor each had their own -- and they disagreed in the one case that
 * reached a customer: a reseller's copy of a starter was "custom" to the
 * route (no Restore button) and the upgrade (never looked), and a shipped
 * starter to the doctor, which told the operator to press the button the
 * page was not showing. The copy stayed at the release it was copied from,
 * and the phones it rendered for had no codec block and no admin password.
 */

const yealink = STARTER_PHONE_MODELS.find((m) => m.vendor === 'Yealink');
const row = (over = {}) => ({
  reseller_id: null,
  vendor: yealink.vendor,
  model: yealink.model,
  template: yealink.template,
  ...over,
});

describe('normalising a template', () => {
  test('line endings and trailing whitespace are not part of it', () => {
    const a = 'a = 1\nb = 2\n';
    assert.equal(normalizeTemplate('a = 1  \r\nb = 2\t\r\n'), a);
    assert.equal(normalizeTemplate('a = 1\rb = 2\r'), a);
    // However many blank lines end it, one newline does.
    assert.equal(normalizeTemplate('a = 1\nb = 2'), a);
    assert.equal(normalizeTemplate('a = 1\nb = 2\n\n\n'), a);
  });

  test('but leading whitespace and blank lines inside are', () => {
    // Indentation is meaning in XML, and a blank line between sections is
    // where somebody put it. Only what a phone cannot see is folded.
    assert.notEqual(normalizeTemplate('  a = 1\n'), normalizeTemplate('a = 1\n'));
    assert.notEqual(normalizeTemplate('a = 1\n\nb = 2\n'), normalizeTemplate('a = 1\nb = 2\n'));
  });

  test('nothing is a template of one empty line, not a crash', () => {
    assert.equal(normalizeTemplate(null), '\n');
    assert.equal(normalizeTemplate(undefined), '\n');
  });
});

describe('the standing of a row', () => {
  test('the platform’s row with the shipped text is current', () => {
    assert.deepEqual(templateStanding(row()), { shipped: true, standing: 'current', copy: false });
  });

  test('a reseller’s copy with the same text is current too, and says it is a copy', () => {
    // The case that was wrong. Ownership changes who may act, not what the text is.
    assert.deepEqual(templateStanding(row({ reseller_id: 4 })), {
      shipped: true,
      standing: 'current',
      copy: true,
    });
  });

  test('CRLF and trailing spaces do not make a shipped template edited', () => {
    const crlf = yealink.template.replace(/\n/g, ' \r\n');
    assert.notEqual(crlf, yealink.template, 'the fixture did not change anything');
    assert.equal(templateStanding(row({ template: crlf })).standing, 'current');
  });

  test('a version this project shipped earlier is behind', () => {
    const older = yealink.supersedes[0];
    const s = templateStanding(row({ template: older }));
    assert.equal(s.standing, 'behind');
    assert.equal(s.shipped, true);
    assert.equal(s.previous, false, 'the oldest version is not the last release’s');
  });

  test('and the last release’s wording is behind with `previous` set', () => {
    const last = LAST_RELEASE[`${yealink.vendor} ${yealink.model}`];
    assert.ok(last);
    const s = templateStanding(row({ template: last }));
    assert.equal(s.standing, 'behind');
    assert.equal(s.previous, true);
  });

  test('an older version with different line endings is still behind, not edited', () => {
    // The upgrade only replaces a row it recognises. Before, a CRLF copy of an
    // old version was unrecognised, so it never came forward.
    const older = yealink.supersedes[2].replace(/\n/g, '\r\n');
    assert.equal(templateStanding(row({ template: older })).standing, 'behind');
  });

  test('a template that matches nothing shipped is edited, and says what differs', () => {
    const mine = `${yealink.template}## mine\naccount.1.dtmf.type = 2\n`;
    const s = templateStanding(row({ template: mine, reseller_id: 9 }));
    assert.equal(s.standing, 'edited');
    assert.equal(s.shipped, true);
    assert.equal(s.copy, true);
    assert.equal(s.drift.from, 'the template this release ships');
    assert.deepEqual(s.drift.added, ['## mine', 'account.1.dtmf.type = 2']);
    assert.deepEqual(s.drift.removed, []);
    assert.equal(s.drift.size, 2);
  });

  test('the copy route’s label on the name does not make a copy custom', () => {
    // A copy is named "<model> (copy)" so the list can tell the two apart,
    // and a lookup on the exact name found no starter behind it -- which is
    // the other half of how every reseller copy read as custom.
    for (const name of [`${yealink.model} (copy)`, `${yealink.model} (copy 2)`, `${yealink.model} (copy 13)`]) {
      assert.equal(starterFor({ vendor: 'Yealink', model: name }), yealink, name);
      assert.equal(templateStanding(row({ reseller_id: 5, model: name })).standing, 'current', name);
    }
    // But only that label, in that place. A model somebody named themselves
    // is theirs, even if the name has "copy" in it.
    assert.equal(starterFor({ vendor: 'Yealink', model: `${yealink.model} copy` }), null);
    assert.equal(starterFor({ vendor: 'Yealink', model: `(copy) ${yealink.model}` }), null);
    assert.equal(starterFor({ vendor: 'Yealink', model: `${yealink.model} (copy) x` }), null);
    // And the make still has to match.
    assert.equal(starterFor({ vendor: 'Polycom', model: `${yealink.model} (copy)` }), null);
  });

  test('a make and model this project never shipped is custom', () => {
    const s = templateStanding({ reseller_id: null, vendor: 'Cisco', model: 'SPA504G', template: '<x/>' });
    assert.deepEqual(s, { shipped: false, standing: 'custom', copy: false });
    assert.equal(starterFor({ vendor: 'Cisco', model: 'SPA504G' }), null);
  });

  test('every recorded wording of every starter reads as behind, never edited', () => {
    // The whole list, because an entry in `supersedes` that this judgement
    // called "edited" would be a release nobody on it ever receives.
    for (const m of STARTER_PHONE_MODELS) {
      for (const [i, older] of (m.supersedes ?? []).entries()) {
        const s = templateStanding({ reseller_id: 3, vendor: m.vendor, model: m.model, template: older });
        assert.equal(s.standing, 'behind', `${m.vendor} ${m.model} supersedes[${i}]`);
      }
      assert.equal(
        templateStanding({ reseller_id: null, vendor: m.vendor, model: m.model, template: m.template }).standing,
        'current',
        `${m.vendor} ${m.model}`,
      );
    }
  });
});

describe('describing the drift of an edited template', () => {
  test('lines removed from the shipped text are listed as removed', () => {
    const lines = yealink.template.split('\n');
    const cut = lines.findIndex((l) => /^account\.1\.enable/.test(l));
    assert.ok(cut > 0, 'the fixture line is not in the template');
    const removed = lines[cut];
    const mine = [...lines.slice(0, cut), ...lines.slice(cut + 1)].join('\n');
    const d = driftFrom(mine, yealink);
    assert.deepEqual(d.removed, [removed]);
    assert.deepEqual(d.added, []);
  });

  test('the closest shipped version wins, not always the current one', () => {
    // A copy of an old version plus one line is an edit of that old version.
    // Saying it drifted from the current one would list every line the
    // releases since added as "removed" -- true, and useless.
    const older = yealink.supersedes[0];
    const d = driftFrom(`${older}## one line\n`, yealink);
    assert.match(d.from, /shipped version 1 of \d+ before it/);
    assert.deepEqual(d.added, ['## one line']);
    assert.deepEqual(d.removed, []);
  });

  test('blank lines are not counted; a comment is', () => {
    const d = driftFrom(`${yealink.template}\n\n\n`, yealink);
    assert.equal(d.size, 0);
    const c = driftFrom(`${yealink.template}## a comment\n`, yealink);
    assert.equal(c.size, 1);
  });

  test('a repeated line counts as many times as it appears', () => {
    const d = driftFrom(`${yealink.template}x = 1\nx = 1\n`, yealink);
    assert.deepEqual(d.added, ['x = 1', 'x = 1']);
  });

  test('the sentence a person reads', () => {
    assert.equal(
      describeDrift({ from: 'the template this release ships', size: 3, added: ['a', 'b'], removed: ['c'] }),
      'edited from the template this release ships: 2 line(s) added, 1 removed',
    );
    assert.equal(
      describeDrift({ from: 'the template this release ships', size: 0, added: [], removed: [] }),
      'edited from the template this release ships: no parameter differs',
    );
    assert.equal(describeDrift(null), '');
  });
});
