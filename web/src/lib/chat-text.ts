/**
 * What is in the text of a chat message: whom it calls by name, and what in it
 * can be pressed. Apart from the page so that it can be tried without one
 * (server/test/chat-web.test.js).
 */

export type Named = { id: number; name: string };

/** As the server has it; it counts again. */
const MOST_CALLED = 20;

/**
 * Whom a message calls: everybody whose "@Name" is in it, chosen from the list
 * or typed. "@Ann Lee" does not call Ann, who is somebody else: the longest name
 * at a place is the one that is meant.
 */
export function calledIn(text: string, people: Named[]): { mentions: number[]; everyone: boolean } {
  const byLength = people.filter((p) => p.name).sort((a, b) => b.name.length - a.name.length);
  const mentions = new Set<number>();
  for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@', at + 1)) {
    const after = text.slice(at + 1);
    const longest = byLength.find((p) => after.startsWith(p.name) && !/^[\p{L}\p{N}]/u.test(after.slice(p.name.length)));
    // Two people of one name: both, since nothing says which.
    if (longest) for (const p of byLength) if (p.name === longest.name) mentions.add(p.id);
  }
  return { mentions: [...mentions].slice(0, MOST_CALLED), everyone: /(^|[^\w])@everyone\b/i.test(text) };
}

/** What is being typed after an "@" at the cursor, or null where nobody is being named. */
export function namingAt(text: string, cursor: number): { from: number; words: string } | null {
  const before = text.slice(0, cursor);
  const from = before.lastIndexOf('@');
  if (from < 0 || (from > 0 && !/[\s(]/.test(before[from - 1]))) return null;
  const words = before.slice(from + 1);
  // A name can have a space in it, and hardly two: after that it is a sentence.
  if (words.length > 40 || /\n/.test(words) || words.split(' ').length > 3) return null;
  return { from, words };
}

export type Part = { is: 'text' | 'link' | 'name'; text: string; href?: string };

/** An address that begins as one, and not the full stop or bracket after it. */
const LINK = /https?:\/\/[^\s<>"']+/gi;

/** The text in pieces: links to open, names that were called, and the rest. Together they are the text, unchanged. */
export function partsOf(text: string, names: string[]): Part[] {
  const out: Part[] = [];
  let at = 0;
  for (const found of text.matchAll(LINK)) {
    let address = found[0].replace(/[.,;:!?]+$/, '');
    // "(see https://example.com/a)" and not an address with a bracket of its own.
    while (address.endsWith(')') && address.split(')').length > address.split('(').length) address = address.slice(0, -1);
    let href = '';
    try {
      const url = new URL(address);
      if (url.protocol === 'http:' || url.protocol === 'https:') href = url.href;
    } catch {
      // Looks like one and is not.
    }
    if (!href) continue;
    out.push(...namesIn(text.slice(at, found.index), names), { is: 'link', text: address, href });
    at = found.index + address.length;
  }
  out.push(...namesIn(text.slice(at), names));
  return out;
}

function namesIn(text: string, names: string[]): Part[] {
  const wanted = [...new Set(names.filter(Boolean))].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!text) return [];
  if (!wanted.length) return [{ is: 'text', text }];
  return text
    .split(new RegExp(`(@(?:${wanted.join('|')}))(?![\\p{L}\\p{N}])`, 'u'))
    .map((t, i): Part => ({ is: i % 2 ? 'name' : 'text', text: t }))
    .filter((p) => p.text);
}

/** A count as it is shown: the server stops at a hundred. */
export const shownCount = (n: number) => (n > 99 ? '99+' : String(n));

/** The size of a file, as somebody would say it. */
export const fileSize = (bytes: number) =>
  bytes < 1000 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : bytes < 1024 ** 3 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${(bytes / 1024 ** 3).toFixed(1)} GB`;
