/**
 * A tar archive, written by hand.
 *
 * Provisioning a customer means putting one file per handset onto a web or
 * TFTP server, and downloading them one at a time is how a twelve-phone office
 * becomes an afternoon. One archive, `tar xf` on the provisioning server, done.
 *
 * Hand-written rather than a dependency because the format is genuinely this
 * small -- a 512-byte header per file, the contents padded to 512, two empty
 * blocks at the end -- and a package pulled in for forty lines is a supply
 * chain to keep watching. Zip would have been the more familiar choice and is
 * several times this: CRCs, a central directory, two places every name is
 * written. Every machine that will receive one of these reads tar.
 */

const BLOCK = 512;

/** Zero-padded octal, as tar writes numbers. */
const octal = (value, width) => value.toString(8).padStart(width - 1, '0') + '\0';

function header(name, size, mtime) {
  const buf = Buffer.alloc(BLOCK);
  const write = (text, offset, length) => buf.write(String(text).slice(0, length), offset, length, 'utf8');

  write(name, 0, 100);
  write(octal(0o644, 8), 100, 8); // mode
  write(octal(0, 8), 108, 8); // uid
  write(octal(0, 8), 116, 8); // gid
  write(octal(size, 12), 124, 12);
  write(octal(Math.floor(mtime / 1000), 12), 136, 12);
  buf.write('        ', 148, 8, 'utf8'); // checksum field, spaces while summing
  buf.write('0', 156, 1, 'utf8'); // a regular file
  write('ustar\0', 257, 6);
  write('00', 263, 2);

  let sum = 0;
  for (const byte of buf) sum += byte;
  // Six octal digits, a NUL, then a space: the one field whose padding is not
  // what the rest of the header uses, and getting it wrong makes every tar
  // implementation reject the archive as corrupt.
  buf.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf8');
  return buf;
}

/**
 * `[{ name, body }]` to a tar buffer.
 *
 * Names are taken as given: callers pass file names they generated, and a
 * path with `..` in it is a caller bug rather than user input. Anything
 * arriving from outside should be checked before it gets here.
 */
export function tar(entries, { mtime = Date.now() } = {}) {
  const parts = [];
  for (const { name, body } of entries) {
    const data = Buffer.from(body, 'utf8');
    parts.push(header(name, data.length, mtime), data);
    const remainder = data.length % BLOCK;
    if (remainder) parts.push(Buffer.alloc(BLOCK - remainder));
  }
  // Two empty blocks mark the end. Without them tar reads to the end of the
  // file and warns about an unexpected EOF on an archive that is otherwise
  // perfectly readable.
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}
