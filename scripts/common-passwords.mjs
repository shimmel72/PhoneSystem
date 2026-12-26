#!/usr/bin/env node
/**
 * Rebuilds server/src/data/common-passwords.txt.gz, the list new passwords
 * are checked against (server/src/lib/password-rules.js).
 *
 *   node scripts/common-passwords.mjs <list.txt>
 *
 * <list.txt> is one password a line, most used first. The one shipped was made
 * from Passwords/Common-Credentials/Pwdb_top-1000000.txt in SecLists
 * (https://github.com/danielmiessler/SecLists), which is under the MIT
 * licence; the notice it asks for is kept at the top of the file made here.
 *
 * Only what can matter is kept, which is what makes a million lines a small
 * file. A new password has twelve characters or more, so a shorter one is
 * only of use as the word a longer one is built on; and a long one the rules
 * already refuse as such a build does not need to be listed. Lines that look
 * like somebody's address or telephone number are left out: they are in the
 * list because a person was careless once, not because they are common.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const from = process.argv[2];
if (!from) {
  console.error('Usage: node scripts/common-passwords.mjs <list.txt>');
  process.exit(1);
}
const out = path.join(import.meta.dirname, '..', 'server', 'src', 'data', 'common-passwords.txt.gz');
const WORDS_FROM_TOP = 60_000;

const lines = fs.readFileSync(from, 'utf8').split(/\r?\n/);
const words = new Set();
const long = new Set();
lines.forEach((line, i) => {
  const p = line.toLowerCase();
  if (i < WORDS_FROM_TOP && /^[a-z]{4,11}$/.test(p)) words.add(p);
  if (p.length < 12 || p.length > 40 || !/^[\x21-\x7e]+$/.test(p)) return;
  if (/@/.test(p) || /\d{7}/.test(p) || /^[0-9a-f]{20,}$/.test(p)) return;
  long.add(p);
});

const { useCommonPasswords, weakness } = await import('../server/src/lib/password-rules.js');
useCommonPasswords({ words, long: new Set() });
for (const p of long) if (weakness(p)) long.delete(p);

const text = `# Common passwords, made by scripts/common-passwords.mjs. One a line: first the
# words that longer passwords are built on, then, after a line of "--", long
# passwords in common use.
#
# From SecLists, https://github.com/danielmiessler/SecLists
# (Passwords/Common-Credentials/Pwdb_top-1000000.txt), under the MIT licence:
#
# Copyright (c) 2018 Daniel Miessler
#
# Permission is hereby granted, free of charge, to any person obtaining a copy
# of this software and associated documentation files (the "Software"), to deal
# in the Software without restriction, including without limitation the rights
# to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
# copies of the Software, and to permit persons to whom the Software is
# furnished to do so, subject to the following conditions:
#
# The above copyright notice and this permission notice shall be included in all
# copies or substantial portions of the Software.
#
# THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
# IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
# FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
# AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
# LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
# OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
# SOFTWARE.
${[...words].sort().join('\n')}
--
${[...long].sort().join('\n')}
`;
fs.writeFileSync(out, zlib.gzipSync(text, { level: 9 }));
console.log(`${words.size} words and ${long.size} long passwords, ${fs.statSync(out).size} bytes`);
