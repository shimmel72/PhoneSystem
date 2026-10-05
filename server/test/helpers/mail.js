import fs from 'node:fs';
import path from 'node:path';

/**
 * Reading a message the file mail driver wrote.
 *
 * Every test that checks what an email says was reading the raw file and
 * matching a regex against it, and that is reading the *wire format* -- which
 * is not the text anybody receives. Two encodings sit between them, and both
 * have already broken an assertion:
 *
 * **quoted-printable** wraps at 76 characters with a soft line break, `=\r\n`,
 * inserted wherever the limit falls -- including the middle of a word. The
 * voicemail suite asserted on "as best a machine could make out" and the line
 * happened to break after "best ", so the phrase was present, correct, and
 * unmatchable. Nothing was wrong with the email. The test had been failing for
 * long enough to be treated as a known flake, which is the real cost: a suite
 * with one permanently red test is a suite people stop reading.
 *
 * **RFC 2047** encodes any header carrying a non-ASCII character, so a subject
 * with an em-dash in it arrives as `=?UTF-8?Q?...?=`, split across folded
 * lines. Matching a subject as plain text works right up until somebody puts a
 * curly quote in it.
 *
 * So assertions go through here. The decoding is small, and small enough is
 * the point: a dependency to read a test fixture is more to keep working than
 * the fifty lines below.
 */

/** The most recent message in an outbox directory, decoded. */
export function lastMail(outbox) {
  const files = fs.existsSync(outbox) ? fs.readdirSync(outbox).sort() : [];
  if (!files.length) return null;
  return readMail(path.join(outbox, files[files.length - 1]));
}

/** Every message in an outbox, oldest first. */
export function allMail(outbox) {
  const files = fs.existsSync(outbox) ? fs.readdirSync(outbox).sort() : [];
  return files.map((f) => readMail(path.join(outbox, f)));
}

/**
 * One message: its headers, its readable body, and the raw bytes.
 *
 * `raw` is kept because a few things are genuinely about the wire -- that an
 * attachment is present, that a header exists at all -- and those should not
 * have to re-read the file. What should never be asserted against `raw` is
 * anything a person would read.
 */
export function readMail(file) {
  const raw = fs.readFileSync(file, 'utf8');
  return { raw, file, headers: headersOf(raw), subject: subjectOf(raw), text: textOf(raw), html: htmlOf(raw) };
}

/**
 * The headers, unfolded and with encoded words decoded.
 *
 * Header names are lowercased because their case is not significant and a test
 * should not have to know whether nodemailer wrote `Message-ID` or
 * `Message-Id` this week.
 */
export function headersOf(raw) {
  const head = raw.split(/\r?\n\r?\n/)[0] ?? '';
  // A header may be folded across lines, continued by leading whitespace.
  const unfolded = head.replace(/\r?\n[ \t]+/g, '');
  const out = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at < 1) continue;
    out[line.slice(0, at).trim().toLowerCase()] = decodeWords(line.slice(at + 1).trim());
  }
  return out;
}

export const subjectOf = (raw) => headersOf(raw).subject ?? '';

/**
 * The plain-text part, as the person reading it would see it.
 *
 * Walks the MIME parts rather than decoding the whole file: the attachment on
 * a voicemail notification is base64 audio, and running quoted-printable over
 * that produces noise that a regex can match by accident.
 */
export function textOf(raw) {
  return partOf(raw, 'text/plain');
}

/** The HTML part, decoded the same way. */
export function htmlOf(raw) {
  return partOf(raw, 'text/html');
}

/**
 * Recursive, because a message with both bodies and an attachment is a
 * multipart/mixed whose first part is a multipart/alternative holding the
 * two bodies -- the text part is two levels down, and reading one level
 * finds only the attachment and an envelope it does not open.
 */
function partOf(raw, type) {
  const split = raw.split(/\r?\n\r?\n/);
  const head = split[0] ?? '';
  const body = split.slice(1).join('\n\n');
  const boundary = head.match(/boundary="?([^"\r\n;]+)"?/i)?.[1];

  if (boundary) {
    for (const part of body.split(`--${boundary}`).slice(1, -1)) {
      const found = partOf(part.replace(/^\r?\n/, ''), type);
      if (found) return found;
    }
    return '';
  }
  if (!new RegExp(`content-type:\\s*${type.replace('/', '\\/')}`, 'i').test(head)) return '';
  const encoding = head.match(/content-transfer-encoding:\s*(\S+)/i)?.[1]?.toLowerCase();
  if (encoding === 'base64') return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
  if (encoding === 'quoted-printable') return decodeQuotedPrintable(body);
  return body;
}

/**
 * RFC 2045 §6.7.
 *
 * Two rules, and the first is the one that broke a test: a line ending in `=`
 * is a *soft* break the sender inserted to stay under 76 characters, and it
 * disappears entirely on decoding -- it is not a newline and not a space. The
 * second is `=XX`, a byte written as its hex.
 *
 * Decoded as bytes and then as UTF-8, not character by character: a
 * multi-byte character arrives as several `=XX` pairs and turning each into a
 * separate character produces mojibake rather than an error.
 */
export function decodeQuotedPrintable(input) {
  const withoutSoftBreaks = String(input).replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < withoutSoftBreaks.length; i += 1) {
    const ch = withoutSoftBreaks[i];
    if (ch === '=' && /^[0-9a-f]{2}$/i.test(withoutSoftBreaks.slice(i + 1, i + 3))) {
      bytes.push(parseInt(withoutSoftBreaks.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      // Anything else is already a literal, including the CR and LF of a hard
      // line break, which must survive.
      for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * RFC 2047 encoded words: `=?charset?B|Q?text?=`.
 *
 * Q is quoted-printable with one extra rule -- an underscore is a space --
 * which is the detail that turns "Voicemail from Dana" into
 * "Voicemail_from_Dana" if it is missed.
 */
export function decodeWords(value) {
  return (
    String(value)
      // Whitespace between two adjacent encoded words is folding, not a space,
      // and is dropped. A long subject is split across several of them, and
      // leaving the gaps in puts spaces in the middle of words.
      .replace(/\?=\s+=\?/g, '?==?')
      // Decoded per word rather than after joining, which is correct rather
      // than merely convenient: an encoder may not split a multi-byte
      // character across two words, so each decodes to whole characters.
      .replace(/=\?[^?]+\?([bBqQ])\?([^?]*)\?=/g, (_whole, kind, text) =>
        kind.toLowerCase() === 'b'
          ? Buffer.from(text, 'base64').toString('utf8')
          : decodeQuotedPrintable(text.replace(/_/g, ' ')))
  );
}
