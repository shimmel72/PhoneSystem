import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calledIn, namingAt, partsOf, shownCount } from '../../web/src/lib/chat-text.ts';

const people = [{ id: 1, name: 'Ann' }, { id: 2, name: 'Ann Lee' }, { id: 3, name: 'José Núñez' }, { id: 4, name: 'Bo (Ohio)' }, { id: 5, name: 'Bo (Ohio)' }];

test('a message calls whom it names, and not somebody whose name begins the same', () => {
  assert.deepEqual(calledIn('@Ann Lee can you look', people), { mentions: [2], everyone: false });
  assert.deepEqual(calledIn('@Ann, and @José Núñez.', people), { mentions: [1, 3], everyone: false });
  assert.deepEqual(calledIn('@Annette', people).mentions, []);
  assert.deepEqual(calledIn('@Bo (Ohio)!', people).mentions, [4, 5]);
  assert.equal(calledIn('listen, @everyone', people).everyone, true);
  assert.equal(calledIn('mail me@everyone.example', people).everyone, false);
  const crowd = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, name: `P${i}x` }));
  assert.equal(calledIn(crowd.map((p) => `@${p.name}`).join(' '), crowd).mentions.length, 20);
});

test('names are offered while one is being typed, and not in an address or a sentence', () => {
  assert.deepEqual(namingAt('Hello @An', 9), { from: 6, words: 'An' });
  assert.deepEqual(namingAt('@', 1), { from: 0, words: '' });
  assert.equal(namingAt('ann@example', 11), null);
  assert.equal(namingAt('@Ann can you look at it', 23), null);
  assert.deepEqual(namingAt('@An and more', 3), { from: 0, words: 'An' });
});

test('the pieces of a message are the message, and only web addresses open', () => {
  const text = 'See (https://example.com/a_(b)) or http://x.example/?q=1. @Ann Lee, javascript:alert(1) data:text/html,x https://';
  const parts = partsOf(text, people.map((p) => p.name));
  assert.equal(parts.map((p) => p.text).join(''), text);
  assert.deepEqual(parts.filter((p) => p.is === 'link').map((p) => p.href), ['https://example.com/a_(b)', 'http://x.example/?q=1']);
  assert.deepEqual(parts.filter((p) => p.is === 'name').map((p) => p.text), ['@Ann Lee']);
  assert.deepEqual(partsOf('', []), []);
  assert.deepEqual(partsOf('a\n b', []), [{ is: 'text', text: 'a\n b' }]);
});

test('a count stops where the server stops counting', () => {
  assert.equal(shownCount(7), '7');
  assert.equal(shownCount(100), '99+');
});
