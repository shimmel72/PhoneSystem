import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * How many pages a sent fax is logged as. Telnyx never says, so the count
 * made from the document is the only one there is -- and it was 1 for every
 * PDF that keeps its page list compressed, which is most of them.
 */
process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fax-pages-')), 'db.sqlite');
const { pdfPages } = await import('../src/services/fax-provider.js');

const plain = (n) =>
  Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count ${n} >> endobj\n` +
      Array.from({ length: n }, (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << >> >> >> endobj\n`).join('') + '%%EOF',
    'latin1',
  );

const packed = (n) => {
  const inside = zlib.deflateSync(Buffer.from(`2 0 3 60 << /Count ${n} /Kids [3 0 R] /Type /Pages >> << /Type /Page >>`, 'latin1'));
  return Buffer.concat([
    Buffer.from(`%PDF-1.7\n7 0 obj\n<< /Type /ObjStm /N 2 /First 9 /Filter /FlateDecode /Length ${inside.length} >>\nstream\r\n`, 'latin1'),
    inside,
    Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1'),
  ]);
};

test('a PDF is counted however it was written', () => {
  assert.equal(pdfPages(plain(1)), 1);
  assert.equal(pdfPages(plain(4)), 4);
  assert.equal(pdfPages(packed(12)), 12);
  // What the pages share can sit in the page tree, as a dictionary within it.
  assert.equal(pdfPages(Buffer.from('%PDF-1.4\n2 0 obj << /Type /Pages /Resources << /Font << >> >> /Kids [3 0 R] /Count 7 >> endobj', 'latin1')), 7);
});

test('a PDF that cannot be read is one page, not none and not an error', () => {
  assert.equal(pdfPages(Buffer.from('%PDF-1.7 nothing recognisable')), 1);
  const broken = packed(3);
  broken.fill(0x41, 120, 150);
  assert.equal(pdfPages(broken), 1);
  assert.equal(pdfPages(Buffer.from('%PDF-1.7\n<< /Type /ObjStm >>\nstream\n')), 1);
});

test('a big PDF is still counted to its last stream', () => {
  // Three thousand streams, each with its own end, and the total in the last.
  const filler = zlib.deflateSync(Buffer.from('1 0 << /A 1 >>'));
  const one = Buffer.concat([Buffer.from('<< /Type /ObjStm >>\nstream\n', 'latin1'), filler, Buffer.from('\nendstream\n', 'latin1'), Buffer.alloc(3000, 'x')]);
  assert.equal(pdfPages(Buffer.concat([...Array(3000).fill(one), packed(500)])), 500);
});

test('a PDF made to be slow to count does not hold the portal up', () => {
  // Small in the file, and each opens out to megabytes of nothing: every
  // other request waits while they are read.
  const bomb = zlib.deflateSync(Buffer.alloc(7 * 1024 * 1024, '<< /A <<>> '));
  const stream = Buffer.concat([Buffer.from('<< /Type /ObjStm >>\nstream\n', 'latin1'), bomb, Buffer.from('\nendstream\n', 'latin1')]);
  // Streams that open out to nothing much, but tens of thousands of them.
  const crumb = Buffer.from('<< /Type /ObjStm >>\nstream\nx\nendstream\n', 'latin1');
  // Thousands of streams and one end, at the far side of the file: each reads
  // the rest of it.
  const tiny = Buffer.concat([Buffer.from('<< /Type /ObjStm >>\nstream\n', 'latin1'), zlib.deflateSync(Buffer.from('1 0'))]);
  for (const hostile of [
    Buffer.concat([Buffer.from('%PDF-1.7\n'), ...Array(5000).fill(tiny), Buffer.alloc(11 * 1024 * 1024, 'x'), Buffer.from('\nendstream\n')]),
    Buffer.concat([Buffer.from('%PDF-1.7\n'), ...Array(40).fill(stream)]),
    Buffer.concat([Buffer.from('%PDF-1.7\n'), ...Array(200_000).fill(crumb)]),
    Buffer.from('%PDF-1.7\n' + '<<'.repeat(5_000_000), 'latin1'),
    Buffer.from('%PDF-1.7\n<<' + '<a>'.repeat(3_000_000), 'latin1'),
    Buffer.from('%PDF-1.7\n' + '/Type /ObjStm '.repeat(700_000), 'latin1'),
  ]) {
    const from = process.hrtime.bigint();
    assert.ok(pdfPages(hostile) >= 1);
    const ms = Number(process.hrtime.bigint() - from) / 1e6;
    assert.ok(ms < 1000, `took ${Math.round(ms)} ms`);
  }
});
