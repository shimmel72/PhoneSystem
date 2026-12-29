/**
 * What picture some bytes are, and how large it is drawn, read from the bytes
 * themselves and never from a name: { type, width, height }, or null for
 * anything else, a picture that is cut off included.
 *
 * The four kinds every browser draws and none of which can carry a script. An
 * SVG can, so it is not one of them.
 */
export function pictureIn(buf) {
  try {
    const is = png(buf) ?? gif(buf) ?? webp(buf) ?? jpeg(buf);
    return is && is.width > 0 && is.height > 0 ? is : null;
  } catch {
    // Read past its end.
    return null;
  }
}

function png(b) {
  if (!b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) || b.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { type: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

function gif(b) {
  if (!/^GIF8[79]a$/.test(b.toString('latin1', 0, 6))) return null;
  return { type: 'image/gif', width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
}

function webp(b) {
  if (b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') return null;
  const kind = b.toString('latin1', 12, 16);
  const type = 'image/webp';
  if (kind === 'VP8X') return { type, width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
  if (kind === 'VP8 ') return { type, width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  if (kind === 'VP8L') {
    const bits = b.readUInt32LE(21);
    return { type, width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  return null;
}

function jpeg(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return null;
  let at = 2;
  while (at < b.length) {
    if (b[at] !== 0xff) return null;
    // Any number of these may be put in between.
    while (b[at + 1] === 0xff) at += 1;
    const mark = b[at + 1];
    // Every frame header says the size: C0 to CF without the three that are something else.
    if (mark >= 0xc0 && mark <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(mark)) {
      return { type: 'image/jpeg', width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) };
    }
    // The picture itself begins, and no size was said.
    if (mark === 0xda || mark === 0xd9) return null;
    at += 2 + b.readUInt16BE(at + 2);
  }
  return null;
}
