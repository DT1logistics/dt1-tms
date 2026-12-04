// In-memory ticket-image prep for invoice PDFs. Never writes back to disk or the database.
// The built-in PDF writer only embeds 8-bit non-interlaced PNG and JPEG. Images it cannot
// already embed (16-bit PNG, interlaced PNG, odd formats sharp can read) are converted here
// to an 8-bit JPEG, with EXIF orientation applied and a cap on the long edge.
// Already-valid 8-bit JPEG/PNG buffers are left unchanged.
'use strict';

const sharp = require('sharp');
const { parseRasterImage } = require('./simple-pdf');

const MAX_EDGE = 2200;
const JPEG_QUALITY = 85;

function asBuffer(buffer) {
  if (!buffer) return Buffer.alloc(0);
  return Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
}

function isPdf(data) {
  return data.length >= 5 && data.subarray(0, 5).toString() === '%PDF-';
}

async function convertWithSharp(data) {
  let img = sharp(data, { failOn: 'none', limitInputPixels: 50 * 1000 * 1000 }).rotate();
  const meta = await img.metadata();
  const width = meta.width || 0;
  const height = meta.height || 0;
  if (Math.max(width, height) > MAX_EDGE) {
    img = img.resize({
      width: MAX_EDGE,
      height: MAX_EDGE,
      fit: 'inside',
      withoutEnlargement: true
    });
  }
  const out = await img.jpeg({ quality: JPEG_QUALITY, chromaSubsampling: '4:4:4' }).toBuffer();
  const parsed = parseRasterImage(out, 'ticket.jpg');
  if (!parsed) {
    throw new Error('normalized JPEG could not be parsed for PDF embed');
  }
  return { kind: 'raster', buffer: out, parsed, nameHint: 'ticket.jpg' };
}

async function normalizeTicketImage(buffer, nameHint) {
  const name = String(nameHint || '');
  const data = asBuffer(buffer);
  if (!data.length) return null;
  if (isPdf(data)) return { kind: 'pdf', buffer: data, parsed: null, nameHint: name || 'ticket.pdf' };

  const parsed = parseRasterImage(data, name);
  if (parsed) {
    return { kind: 'raster', buffer: data, parsed, nameHint: name };
  }

  try {
    return await convertWithSharp(data);
  } catch (err) {
    const detail = err && err.message ? err.message : String(err);
    console.error(`Ticket image normalize failed${name ? ': ' + name : ''} (${data.length} bytes): ${detail}`);
    return null;
  }
}

module.exports = { normalizeTicketImage, MAX_EDGE, JPEG_QUALITY };
