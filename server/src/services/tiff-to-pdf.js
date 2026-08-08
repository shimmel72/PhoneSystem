/**
 * Turning a received fax into something the recipient can actually open.
 *
 * ReceiveFax writes TIFF, because that is what fax is: bilevel pages, usually
 * CCITT Group 4. Almost no mail client will preview one, so a fax emailed as
 * a TIFF arrives as an attachment the recipient has to go and find software
 * for -- which, for the person waiting on a purchase order, is barely better
 * than not receiving it.
 *
 * The conversion is a **re-wrap, not a re-encode**. PDF has supported
 * CCITTFaxDecode since 1993 with exactly the parameters fax uses, so a G4
 * page's compressed bytes are copied into the PDF untouched and the viewer
 * decodes them. That means no image library, no quality loss, no decode of
 * a format whose decoders have a long history of memory bugs, and an output
 * roughly the size of the input.
 *
 * Nothing here trusts the input. A TIFF arriving from a switch has been
 * through a phone line and a spool directory; every offset is bounds-checked
 * against the file, and anything unexpected returns null so the caller falls
 * back to attaching the original rather than sending a corrupt PDF.
 */

// ------------------------------------------------------------------ TIFF ---

const TAG = {
  IMAGE_WIDTH: 256,
  IMAGE_LENGTH: 257,
  BITS_PER_SAMPLE: 258,
  COMPRESSION: 259,
  PHOTOMETRIC: 262,
  FILL_ORDER: 266,
  STRIP_OFFSETS: 273,
  SAMPLES_PER_PIXEL: 277,
  ROWS_PER_STRIP: 278,
  STRIP_BYTE_COUNTS: 279,
  T4_OPTIONS: 292,
  T6_OPTIONS: 293,
  X_RESOLUTION: 282,
  Y_RESOLUTION: 283,
};

// Byte width of each TIFF field type, indexed by the type code.
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

/**
 * Reads every page's tags out of a TIFF, following the IFD chain.
 *
 * Returns null rather than throwing on anything malformed: the caller's
 * fallback is to attach the original file, which is always a safe answer.
 */
export function readTiff(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return null;

  const order = buf.toString('ascii', 0, 2);
  if (order !== 'II' && order !== 'MM') return null;
  const le = order === 'II';
  const u16 = (at) => (le ? buf.readUInt16LE(at) : buf.readUInt16BE(at));
  const u32 = (at) => (le ? buf.readUInt32LE(at) : buf.readUInt32BE(at));

  if (u16(2) !== 42) return null; // not a classic TIFF; BigTIFF is not fax

  const pages = [];
  let ifdAt = u32(4);
  // A malformed file can point an IFD at itself. Every offset seen is
  // remembered, so a loop ends rather than running until memory does.
  const seen = new Set();

  while (ifdAt && ifdAt + 2 <= buf.length && !seen.has(ifdAt)) {
    seen.add(ifdAt);
    const count = u16(ifdAt);
    const end = ifdAt + 2 + count * 12;
    if (end + 4 > buf.length) return null;

    const tags = new Map();
    for (let i = 0; i < count; i++) {
      const at = ifdAt + 2 + i * 12;
      const tag = u16(at);
      const type = u16(at + 2);
      const n = u32(at + 4);
      const size = TYPE_SIZE[type];
      if (!size) continue; // unknown type: skip the field, not the file

      const bytes = size * n;
      // Up to four bytes live in the field itself; more, and the field holds
      // an offset to them.
      const from = bytes <= 4 ? at + 8 : u32(at + 8);
      if (from + bytes > buf.length) return null;

      const values = [];
      for (let k = 0; k < n && k < 4096; k++) {
        const p = from + k * size;
        values.push(size === 1 ? buf[p] : size === 2 ? u16(p) : u32(p));
      }
      tags.set(tag, values);
    }

    const first = (tag, fallback) => (tags.has(tag) ? tags.get(tag)[0] : fallback);
    const width = first(TAG.IMAGE_WIDTH, 0);
    const height = first(TAG.IMAGE_LENGTH, 0);
    if (!width || !height) return null;

    const offsets = tags.get(TAG.STRIP_OFFSETS) ?? [];
    const counts = tags.get(TAG.STRIP_BYTE_COUNTS) ?? [];
    if (!offsets.length || offsets.length !== counts.length) return null;
    for (let i = 0; i < offsets.length; i++) {
      if (offsets[i] + counts[i] > buf.length) return null;
    }

    pages.push({
      width,
      height,
      compression: first(TAG.COMPRESSION, 1),
      photometric: first(TAG.PHOTOMETRIC, 0),
      fillOrder: first(TAG.FILL_ORDER, 1),
      bitsPerSample: first(TAG.BITS_PER_SAMPLE, 1),
      samplesPerPixel: first(TAG.SAMPLES_PER_PIXEL, 1),
      rowsPerStrip: first(TAG.ROWS_PER_STRIP, height),
      t4Options: first(TAG.T4_OPTIONS, 0),
      t6Options: first(TAG.T6_OPTIONS, 0),
      xResolution: ratio(tags, TAG.X_RESOLUTION, buf, le) ?? 204,
      yResolution: ratio(tags, TAG.Y_RESOLUTION, buf, le) ?? 196,
      strips: offsets.map((off, i) => buf.subarray(off, off + counts[i])),
    });

    ifdAt = u32(end);
  }

  return pages.length ? pages : null;
}

/** RATIONAL fields are two longs; only the value is wanted. */
function ratio(tags, tag, buf, le) {
  if (!tags.has(tag)) return null;
  const v = tags.get(tag);
  if (v.length < 2 || !v[1]) return null;
  return v[0] / v[1];
}

// ------------------------------------------------------------------- PDF ---

const enc = (s) => Buffer.from(s, 'latin1');

/**
 * Writes a PDF whose pages are the TIFF's, at their real physical size.
 *
 * Fax resolution is asymmetric -- 204x196 dpi for standard, 204x391 for
 * fine -- so a page laid out on pixel counts alone comes out squashed. Both
 * axes are converted through their own resolution, which is why a received
 * fax opens as a page rather than a wide smear.
 */
export function tiffToPdf(input) {
  const pages = readTiff(input);
  if (!pages) return null;

  const objects = [];   // 1-indexed; objects[0] is object 1
  const add = (body) => {
    objects.push(body);
    return objects.length;
  };

  const pagesId = add(null); // reserved: needs the kid ids, filled in below
  const kids = [];

  for (const page of pages) {
    const filter = pdfFilterFor(page);
    if (!filter) return null; // a compression PDF cannot carry natively

    const data = page.strips.length === 1 ? page.strips[0] : Buffer.concat(page.strips);
    // Multi-strip CCITT cannot simply be concatenated -- each strip is coded
    // independently and the decoder would run off the end of the first.
    if (page.strips.length > 1 && filter.name === 'CCITTFaxDecode') return null;

    const imageId = add({
      dict:
        `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} ` +
        `/ColorSpace /DeviceGray /BitsPerComponent 1 ${filter.dict} /Length ${data.length} >>`,
      stream: data,
    });

    // 72pt to the inch, each axis through its own resolution.
    const w = round2((page.width / (page.xResolution || 204)) * 72);
    const h = round2((page.height / (page.yResolution || 196)) * 72);
    const content = enc(`q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q\n`);
    const contentId = add({ dict: `<< /Length ${content.length} >>`, stream: content });

    kids.push(
      add({
        dict:
          `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${w} ${h}] ` +
          `/Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`,
      }),
    );
  }

  objects[pagesId - 1] = {
    dict: `<< /Type /Pages /Count ${kids.length} /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] >>`,
  };
  const catalogId = add({ dict: `<< /Type /Catalog /Pages ${pagesId} 0 R >>` });

  // ---- serialise, recording where each object starts for the xref table ---
  const chunks = [enc('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n')];
  let at = chunks[0].length;
  const offsets = [];

  objects.forEach((obj, i) => {
    offsets[i] = at;
    const head = enc(`${i + 1} 0 obj\n${obj.dict}\n`);
    chunks.push(head);
    at += head.length;
    if (obj.stream) {
      const open = enc('stream\n');
      const close = enc('\nendstream\n');
      chunks.push(open, obj.stream, close);
      at += open.length + obj.stream.length + close.length;
    }
    const tail = enc('endobj\n');
    chunks.push(tail);
    at += tail.length;
  });

  const xrefAt = at;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) xref += `${String(off).padStart(10, '0')} 00000 n \n`;
  xref += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  chunks.push(enc(xref));

  return Buffer.concat(chunks);
}

/**
 * The PDF filter for a TIFF compression, or null if there is not one.
 *
 * `/BlackIs1` is the trap here. TIFF photometric 0 is WhiteIsZero -- a zero
 * bit is white -- while PDF's CCITT decoder defaults to the opposite. Getting
 * this backwards produces a page that is perfectly readable and entirely
 * inverted, which is the kind of bug that ships.
 */
function pdfFilterFor(page) {
  if (page.bitsPerSample !== 1 || page.samplesPerPixel !== 1) return null;
  const blackIs1 = page.photometric === 0 ? 'false' : 'true';

  switch (page.compression) {
    case 1: // uncompressed bilevel
      return { name: 'raw', dict: `/Decode [${page.photometric === 0 ? '1 0' : '0 1'}]` };
    case 3: {
      // Group 3. K < 0 is G4, K = 0 one-dimensional, K > 0 mixed.
      const k = page.t4Options & 1 ? 1 : 0;
      return {
        name: 'CCITTFaxDecode',
        dict:
          `/Filter /CCITTFaxDecode /DecodeParms << /K ${k} /Columns ${page.width} ` +
          `/Rows ${page.height} /BlackIs1 ${blackIs1} /EncodedByteAlign ${page.t4Options & 4 ? 'true' : 'false'} >>`,
      };
    }
    case 4: // Group 4, which is what a fax machine sends
      return {
        name: 'CCITTFaxDecode',
        dict:
          `/Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns ${page.width} ` +
          `/Rows ${page.height} /BlackIs1 ${blackIs1} >>`,
      };
    default:
      // LZW, JPEG, PackBits: real formats, just not ones a fax produces, and
      // re-encoding them would need an image library.
      return null;
  }
}

const round2 = (n) => Math.round(n * 100) / 100;
