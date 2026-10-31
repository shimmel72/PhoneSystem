/**
 * What an uploaded document actually is, from its first bytes.
 *
 * A file name is something the uploader typed. A fax is stored under the
 * portal's data directory and later handed to the carrier as a PDF or a TIFF,
 * so checking only the extension stored whatever arrived with a .pdf on the
 * end -- a script, a renamed web shell -- on the portal's host. The magic
 * bytes are what a reader of the file goes by, so they are what is checked.
 *
 * Returns 'pdf', 'tiff' or null.
 */
export function documentKind(buffer) {
  if (!buffer || buffer.length < 8) return null;
  // A PDF starts %PDF-. Readers tolerate a little before it, and some
  // generators emit a byte-order mark or a blank line first, so whitespace
  // and a BOM are skipped -- and nothing else is.
  let at = 0;
  if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) at = 3;
  while (at < Math.min(buffer.length, 1024) && /\s/.test(String.fromCharCode(buffer[at]))) at++;
  if (buffer.subarray(at, at + 5).toString('latin1') === '%PDF-') return 'pdf';

  // Classic TIFF, either byte order: II*\0 or MM\0*.
  const head = buffer.subarray(0, 4).toString('latin1');
  if (head === 'II*\0' || head === 'MM\0*') return 'tiff';
  return null;
}
