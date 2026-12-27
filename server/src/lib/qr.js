/**
 * A QR code of a short piece of text, as black squares.
 *
 * Our own, and small, because of what is put in it: the address in a set-up
 * code leads to a phone's password, so it is not sent to a picture service, and
 * a package for one drawing is one more thing to trust with it. Only what that
 * needs is here: bytes, the middle strength of repair (a smear or a reflection
 * over about a seventh of it still reads), and sizes 1 to 20, which is up to
 * 666 letters.
 *
 *   qrModules(text)  -> rows of booleans, true is black
 *   qrPath(text)     -> { size, path }  one SVG path, a unit per square,
 *                       with the four squares of white the standard asks for
 */

// Size by size: repair bytes in each block, and how many blocks.
const REPAIR = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26];
const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16];

/** The squares a size has for data and repair together, which is what the fixed patterns leave. */
function roomBits(version) {
  let bits = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    bits -= (25 * align - 10) * align - 55;
    if (version >= 7) bits -= 36;
  }
  return bits;
}

const roomBytes = (version) => Math.floor(roomBits(version) / 8);
const dataBytes = (version) => roomBytes(version) - REPAIR[version - 1] * BLOCKS[version - 1];

/** Multiplication in the field the repair bytes are worked out in. */
function multiply(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

/** The repair bytes for one block of data. */
function repairFor(data, count) {
  const divisor = new Array(count).fill(0);
  divisor[count - 1] = 1;
  let root = 1;
  for (let i = 0; i < count; i++) {
    for (let j = 0; j < count; j++) {
      divisor[j] = multiply(divisor[j], root);
      if (j + 1 < count) divisor[j] ^= divisor[j + 1];
    }
    root = multiply(root, 2);
  }
  const out = new Array(count).fill(0);
  for (const byte of data) {
    const factor = byte ^ out.shift();
    out.push(0);
    divisor.forEach((d, i) => {
      out[i] ^= multiply(d, factor);
    });
  }
  return out;
}

/** The text as bytes with their length in front, filled up to the size's room. */
function dataFor(bytes, version) {
  const bits = [];
  const put = (value, length) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(4, 4); // bytes, as against digits or letters
  put(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const room = dataBytes(version) * 8;
  put(0, Math.min(4, room - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < room; pad ^= 0xec ^ 0x11) put(pad, 8);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  return out;
}

/** Data and repair cut into blocks and dealt out like cards, so that a smear is shared between them. */
function interleave(data, version) {
  const blocks = BLOCKS[version - 1];
  const repair = REPAIR[version - 1];
  const total = roomBytes(version);
  const short = blocks - (total % blocks);
  const shortData = Math.floor(total / blocks) - repair;
  const parts = [];
  for (let i = 0, at = 0; i < blocks; i++) {
    const part = data.slice(at, at + shortData + (i < short ? 0 : 1));
    at += part.length;
    parts.push({ part, fix: repairFor(part, repair) });
  }
  const out = [];
  for (let i = 0; i <= shortData; i++) for (const p of parts) if (i < p.part.length) out.push(p.part[i]);
  for (let i = 0; i < repair; i++) for (const p of parts) out.push(p.fix[i]);
  return out;
}

/** Where the small alignment squares sit, along one side. */
function alignment(version) {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const size = version * 4 + 17;
  const step = Math.ceil((size - 13) / (count * 2 - 2)) * 2;
  const at = [6];
  for (let pos = size - 7; at.length < count; pos -= step) at.splice(1, 0, pos);
  return at;
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** How hard a drawing is to read, by the standard's four rules. The mask with the least is used. */
function penalty(grid) {
  const n = grid.length;
  let score = 0;
  const lines = [...grid, ...grid.map((_, x) => grid.map((row) => row[x]))];
  for (const line of lines) {
    let run = 1;
    for (let i = 1; i <= n; i++) {
      if (i < n && line[i] === line[i - 1]) run++;
      else {
        if (run >= 5) score += run - 2;
        run = 1;
      }
    }
    // Something that looks like a corner square, with white beside it.
    const text = `0000${line.map((v) => (v ? 1 : 0)).join('')}0000`;
    for (const like of ['00001011101', '10111010000']) {
      for (let at = text.indexOf(like); at >= 0; at = text.indexOf(like, at + 1)) score += 40;
    }
  }
  for (let y = 1; y < n; y++) {
    for (let x = 1; x < n; x++) {
      const c = grid[y][x];
      if (c === grid[y - 1][x] && c === grid[y][x - 1] && c === grid[y - 1][x - 1]) score += 3;
    }
  }
  const black = grid.flat().filter(Boolean).length;
  score += Math.floor(Math.abs((black * 20) / (n * n) - 10)) * 10;
  return score;
}

export function qrModules(text) {
  const bytes = [...Buffer.from(String(text), 'utf8')];
  let version = 1;
  while (version <= 20 && bytes.length > dataBytes(version) - (version < 10 ? 2 : 3)) version++;
  if (version > 20) throw new RangeError('Too much text for a code this writer can draw');

  const size = version * 4 + 17;
  const grid = Array.from({ length: size }, () => new Array(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (x, y, black) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    grid[y][x] = Boolean(black);
    fixed[y][x] = true;
  };

  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const far = Math.max(Math.abs(dx), Math.abs(dy));
        set(cx + dx, cy + dy, far !== 2 && far !== 4);
      }
    }
  }
  const at = alignment(version);
  at.forEach((cx, i) => at.forEach((cy, j) => {
    const corner = (i === 0 && j === 0) || (i === 0 && j === at.length - 1) || (i === at.length - 1 && j === 0);
    if (corner) return;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }));
  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i++) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
    const bits = (version << 12) | rest;
    for (let i = 0; i < 18; i++) {
      const black = (bits >>> i) & 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, black);
      set(b, a, black);
    }
  }
  // The strength of repair and the mask, written twice.
  const format = (mask) => {
    let rest = mask; // the middle strength is written as 0
    for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
    const bits = ((mask << 10) | rest) ^ 0x5412;
    const bit = (i) => (bits >>> i) & 1;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  format(0);

  // The bytes, in the zigzag from the bottom right corner.
  const all = interleave(dataFor(bytes, version), version);
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let v = 0; v < size; v++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? size - 1 - v : v;
        if (!fixed[y][x] && i < all.length * 8) {
          grid[y][x] = ((all[i >>> 3] >>> (7 - (i & 7))) & 1) === 1;
          i++;
        }
      }
    }
  }

  const flip = (mask) => {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fixed[y][x] && MASKS[mask](x, y)) grid[y][x] = !grid[y][x];
  };
  let best = { mask: 0, score: Infinity };
  for (let mask = 0; mask < 8; mask++) {
    flip(mask);
    format(mask);
    const score = penalty(grid);
    if (score < best.score) best = { mask, score };
    flip(mask);
  }
  flip(best.mask);
  format(best.mask);
  return grid;
}

export function qrPath(text) {
  const grid = qrModules(text);
  let path = '';
  grid.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue;
      let to = x;
      while (row[to + 1]) to++;
      path += `M${x + 4} ${y + 4}h${to - x + 1}v1h-${to - x + 1}z`;
      x = to;
    }
  });
  return { size: grid.length + 8, path };
}
