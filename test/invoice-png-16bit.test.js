// 16-bit PNG ticket photos (DT1-2026-4026) must embed on the customer invoice.
// The PDF writer still rejects them; normalize converts in memory to an 8-bit JPEG.
// Run: node test/invoice-png-16bit.test.js
const assert = require('assert');
const zlib = require('zlib');
const h = require('./helpers/server');
const customerInvoice = require('../lib/customer-invoice');
const customerInvoicePdf = require('../lib/customer-invoice-pdf');
const { parseRasterImage } = require('../lib/simple-pdf');
const { normalizeTicketImage, MAX_EDGE } = require('../lib/normalize-ticket-image');

// 1x1 red JPEG, so the magic-byte check does not need a fixture file.
const TINY_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGdAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/AL//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/AL//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/AL//2Q==',
  'base64'
);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type);
  const body = Buffer.concat([typeBuf, data]);
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  typeBuf.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(body), 8 + data.length);
  return out;
}

// Minimal 16-bit RGB PNG (IHDR bit depth 16, color type 2, non-interlaced).
function makePng16Rgb(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 16;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * 6;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (stride + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const o = row + 1 + x * 6;
      raw.writeUInt16BE(0xffff, o);
      raw.writeUInt16BE(0x0000, o + 2);
      raw.writeUInt16BE(0x0000, o + 4);
    }
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function pdfText(buffer) {
  const raw = Buffer.isBuffer(buffer) ? buffer.toString('latin1') : String(buffer);
  return raw.replace(/\\([()\\])/g, '$1');
}

function imageXObjectCount(buffer) {
  const raw = Buffer.isBuffer(buffer) ? buffer.toString('latin1') : String(buffer);
  const matches = raw.match(/\/Subtype \/Image\b/g);
  return matches ? matches.length : 0;
}

function sampleInvoice(ticketNumber) {
  const load = { load_date: '2026-11-13', ticket_number: ticketNumber, weight_quantity: 23.9, rate: 9.26, destination: 'Gloucester' };
  const line = Object.assign({}, load, customerInvoice.invoiceLineAmounts(load, []));
  const totals = customerInvoice.emptyTotals();
  customerInvoice.addLineToTotals(totals, line);
  return {
    number: 'DT1-2026-4026',
    invoiceDate: '2026-11-16',
    customer_name: 'Synagro',
    project_name: 'West Rock',
    terms: 'Net 30',
    loads: [line],
    totals: customerInvoice.finishTotals(totals)
  };
}

(async () => {
  const { check, results } = h.makeChecker();
  const png16 = makePng16Rgb(2, 2);
  const ihdr = png16.subarray(16, 29);
  assert.strictEqual(ihdr[8], 16, 'IHDR bit depth');
  assert.strictEqual(ihdr[9], 2, 'IHDR color type RGB');
  assert.strictEqual(ihdr[12], 0, 'IHDR non-interlaced');

  await check('parseRasterImage still rejects a 16-bit PNG', () => {
    assert.strictEqual(parseRasterImage(png16, 'IMG_4547.png'), null);
  });

  await check('normalizeTicketImage converts a 16-bit PNG to JPEG without mutating the input', async () => {
    const before = Buffer.from(png16);
    const prepared = await normalizeTicketImage(png16, 'IMG_4547.png');
    assert.ok(prepared);
    assert.strictEqual(prepared.kind, 'raster');
    assert.ok(prepared.parsed);
    assert.ok(prepared.buffer[0] === 0xff && prepared.buffer[1] === 0xd8, 'output is a JPEG');
    assert.notStrictEqual(prepared.buffer, png16);
    assert.ok(png16.equals(before), 'input buffer was mutated');
    assert.strictEqual(prepared.parsed.filter, 'DCTDecode');
  });

  await check('buildCustomerInvoicePdf embeds the 16-bit ticket from DT1-2026-4026', async () => {
    const buf = await customerInvoicePdf.buildCustomerInvoicePdf(sampleInvoice('274754'), {
      settings: customerInvoice.defaultSettings(),
      includeTickets: true,
      tickets: [{ ticket_number: '274754', original_name: 'IMG_4547.png', filename: 'IMG_4547.png', buffer: png16 }]
    });
    const text = pdfText(buf);
    assert.ok(text.includes('DT1-2026-4026'));
    assert.ok(text.includes('Ticket #: 274754'));
    assert.ok(!text.includes('Ticket image could not be attached'));
    assert.strictEqual(imageXObjectCount(buf), 1);
  });

  await check('a tiny JPEG named scan.png still embeds from magic bytes', async () => {
    assert.ok(parseRasterImage(TINY_JPEG, 'scan.png'), 'magic bytes should win over the .png name');
    const same = Buffer.from(TINY_JPEG);
    const prepared = await normalizeTicketImage(TINY_JPEG, 'scan.png');
    assert.strictEqual(prepared.buffer, TINY_JPEG, 'already-valid JPEG must not be recompressed');
    assert.ok(TINY_JPEG.equals(same));
    const buf = await customerInvoicePdf.buildCustomerInvoicePdf(sampleInvoice('274758'), {
      settings: customerInvoice.defaultSettings(),
      includeTickets: true,
      tickets: [{ ticket_number: '274758', original_name: 'scan.png', filename: 'scan.png', buffer: TINY_JPEG }]
    });
    const text = pdfText(buf);
    assert.ok(text.includes('Ticket #: 274758'));
    assert.ok(!text.includes('Ticket image could not be attached'));
    assert.strictEqual(imageXObjectCount(buf), 1);
  });

  await check('unreadable bytes still print the ticket fallback', async () => {
    const broken = Buffer.from('this is not an image');
    const buf = await customerInvoicePdf.buildCustomerInvoicePdf(sampleInvoice('274774'), {
      settings: customerInvoice.defaultSettings(),
      includeTickets: true,
      tickets: [{ ticket_number: '274774', original_name: 'broken.png', filename: 'broken.png', buffer: broken }]
    });
    assert.ok(pdfText(buf).includes('Ticket image could not be attached: broken.png'));
    assert.strictEqual(imageXObjectCount(buf), 0);
  });

  await check('a 16-bit PNG wider than MAX_EDGE is downscaled so the long edge is MAX_EDGE', async () => {
    const wide = makePng16Rgb(MAX_EDGE * 2, 20);
    const prepared = await normalizeTicketImage(wide, 'wide.png');
    assert.ok(prepared && prepared.parsed);
    const longEdge = Math.max(prepared.parsed.width, prepared.parsed.height);
    assert.strictEqual(longEdge, MAX_EDGE);
    assert.ok(prepared.parsed.width <= MAX_EDGE && prepared.parsed.height <= MAX_EDGE);
  });

  console.log(`\n${results.length} invoice-png-16bit checks passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
