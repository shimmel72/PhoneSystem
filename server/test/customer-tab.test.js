import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * A customer's phone system is a tab.
 *
 * Opening a customer from the console opens a new tab; that tab is that
 * customer until Leave closes it or the person does. The console tab never
 * enters anybody. These pin the pieces that make that true, in the sources
 * the browser runs -- there is no web test runner, and the rules are
 * one-line facts about which storage and which window call is used, which
 * is exactly the kind of thing a refactor changes without noticing:
 *
 *   - the selection is per tab (sessionStorage, never localStorage), so
 *     closing the tab or the browser leaves the customer with no code at all
 *   - the tab is opened by window.open without noopener, because a browser
 *     lets a script close only a window a script opened, and Leave closes it
 *   - Leave clears the selection *before* closing, so a tab the browser will
 *     not close falls back to the console rather than staying inside
 *   - the console's "Open phone system" opens rather than enters
 */

const WEB = path.join(import.meta.dirname, '..', '..', 'web', 'src');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

describe('a customer opens in a tab of its own', () => {
  const tenant = read('lib/tenant.tsx');
  const layout = read('components/Layout.tsx');
  const customers = read('pages/Customers.tsx');
  const app = read('App.tsx');

  test('the selection lives in the tab that made it', () => {
    assert.match(tenant, /sessionStorage\.setItem\(STORE_KEY/);
    assert.doesNotMatch(tenant, /localStorage\.setItem/, 'localStorage outlives the tab, and the browser');
  });

  test('the tab is opened by script, closable by script', () => {
    assert.match(tenant, /window\.open\(openUrl\(id, to\), '_blank'\)/);
    assert.doesNotMatch(tenant, /window\.open\([^)]*noopener/, 'a noopener tab is one Leave could not close');
    // And the URL it opens is the landing route, with only a same-portal path
    // as its destination.
    assert.match(tenant, /`\/open\/\$\{id\}/);
    // The rule for that path lives in a file of its own now (lib/landing.ts),
    // where it can be tested by running it: hardening.test.js does.
    const landing = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'web', 'src', 'lib', 'landing.ts'), 'utf8');
    assert.match(landing, /raw\.startsWith\('\/\/'\)/, 'a protocol-relative "path" is another site');
    assert.match(tenant, /import \{ landingPath \} from '\.\/landing'/);
    assert.match(app, /path="\/open\/:id" element=\{<OpenAccount \/>\}/);
  });

  test('a blocked tab falls back to this one rather than to nothing', () => {
    assert.match(tenant, /if \(!tab\) \{[\s\S]*?enter\(id\);\s*navigate\(landingPath\(to\)\);/);
  });

  test('the console opens; it does not enter', () => {
    assert.match(customers, /open\(t\.id, '\/users'\)/);
    assert.doesNotMatch(customers, /\benter\(t\.id\)/, 'entering in the console tab is the old behaviour');
    assert.doesNotMatch(customers, /navigate\('\/users'\)/);
  });

  test('Leave clears the selection, raises the tab that opened this one, closes, then falls back', () => {
    // The label after the button's own title, not the first "Leave" in the
    // file: the operator's Leave for a reseller sits above this one.
    const start = layout.indexOf('title="Leave this customer');
    const leave = layout.slice(start, layout.indexOf('Leave\n', start));
    const order = ['tenant.leave();', 'back.focus();', 'window.close();', "window.setTimeout(() => navigate('/'), 250)"].map((s) => leave.indexOf(s));
    assert.ok(order.every((i) => i >= 0), 'all four steps are present');
    assert.deepEqual([...order].sort((a, b) => a - b), order, 'and in that order');
    // The way back is the opener, checked for still being there: a console
    // tab that was closed is not somewhere to go.
    assert.match(leave, /window\.opener && !window\.opener\.closed/);
    // And with nothing to go back to, this tab becomes the console instead
    // of closing to nothing.
    assert.match(leave, /if \(!back\) \{\s*navigate\('\/'\);\s*return;/);
  });

  test('there is no switcher inside a customer: one tab is one customer, and the console opens the rest', () => {
    // The "Also open" dropdown was taken out. A tab inside a customer is
    // that customer; another is opened from the console, not from here.
    assert.doesNotMatch(layout, /Also open/);
    assert.doesNotMatch(layout, /Another customer/);
    assert.doesNotMatch(layout, /tenant\.setTenantId\(/, 'switching in place would make one tab two customers');
  });

  test('the landing route refuses an account outside the book instead of half-entering it', () => {
    const open = app.slice(app.indexOf('function OpenAccount'), app.indexOf('function NeedsAnAccount'));
    assert.match(open, /tenants\.some\(\(t\) => t\.id === wanted\)/);
    assert.match(open, /not in your book/);
    assert.match(open, /if \(entered && tenantId === wanted\) return <Navigate to=\{to\} replace \/>/);
  });
});
