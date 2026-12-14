// FITS reader. Finds the first image HDU and returns its samples as planar
// Float32 normalised to [0, 1], with rows ordered top-down.

import { sanitise } from './stats.js';

const BLOCK = 2880;
const CARD = 80;
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([ED][+-]?\d+)?$/i;

const SAMPLE_FORMATS = {
  8: '8-bit integer',
  16: '16-bit integer',
  32: '32-bit integer',
  64: '64-bit integer',
  '-32': '32-bit float',
  '-64': '64-bit float',
};

function parseCard(card) {
  const name = card.slice(0, 8).trim();
  if (card.slice(8, 10) !== '= ') {
    return { name, value: null, comment: card.slice(8).trim() };
  }
  const body = card.slice(10);
  let value = null;
  let comment = '';
  let text; // a number as the file wrote it, so that it can be written out unchanged
  if (body.trimStart().startsWith("'")) {
    // Quoted string; a doubled quote is an escaped quote.
    let i = body.indexOf("'") + 1;
    let text = '';
    while (i < body.length) {
      if (body[i] === "'") {
        if (body[i + 1] !== "'") break;
        text += "'";
        i += 2;
      } else {
        text += body[i++];
      }
    }
    value = text.trimEnd();
    const slash = body.indexOf('/', i + 1);
    if (slash >= 0) comment = body.slice(slash + 1).trim();
  } else {
    const slash = body.indexOf('/');
    const raw = (slash >= 0 ? body.slice(0, slash) : body).trim();
    if (slash >= 0) comment = body.slice(slash + 1).trim();
    if (raw === 'T') value = true;
    else if (raw === 'F') value = false;
    else if (NUMBER.test(raw)) {
      value = Number(raw.replace(/d/i, 'e'));
      text = raw;
    } else if (raw !== '') value = raw;
  }
  return text === undefined ? { name, value, comment } : { name, value, comment, text };
}

async function readHeader(blob, offset) {
  const decoder = new TextDecoder('latin1');
  const cards = [];
  let pos = offset;
  for (;;) {
    if (pos + BLOCK > blob.size) throw new Error('FITS header is incomplete');
    const text = decoder.decode(await blob.slice(pos, pos + BLOCK).arrayBuffer());
    pos += BLOCK;
    for (let i = 0; i < BLOCK; i += CARD) {
      const card = text.slice(i, i + CARD);
      if (card.slice(0, 8) === 'END     ') return { cards, dataStart: pos };
      if (card.trim() !== '') cards.push(parseCard(card));
    }
  }
}

function swap32(buffer) {
  const u = new Uint32Array(buffer);
  for (let i = 0; i < u.length; i++) {
    const v = u[i];
    u[i] = (v >>> 24) | ((v >>> 8) & 0xff00) | ((v << 8) & 0xff0000) | (v << 24);
  }
}

/** Decode big-endian samples to Float32, applying BSCALE and BZERO. */
function decodeSamples(buffer, bitpix, count, bscale, bzero) {
  if (bitpix === -32) {
    swap32(buffer);
    const data = new Float32Array(buffer, 0, count);
    if (bscale !== 1 || bzero !== 0) {
      for (let i = 0; i < count; i++) data[i] = data[i] * bscale + bzero;
    }
    return data;
  }
  const data = new Float32Array(count);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  switch (bitpix) {
    case 8:
      for (let i = 0; i < count; i++) data[i] = bytes[i] * bscale + bzero;
      break;
    case 16:
      for (let i = 0, j = 0; i < count; i++, j += 2) {
        data[i] = ((((bytes[j] << 8) | bytes[j + 1]) << 16) >> 16) * bscale + bzero;
      }
      break;
    case 32:
      for (let i = 0, j = 0; i < count; i++, j += 4) {
        const v = (bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3];
        data[i] = v * bscale + bzero;
      }
      break;
    case 64:
      for (let i = 0; i < count; i++) data[i] = Number(view.getBigInt64(i * 8)) * bscale + bzero;
      break;
    case -64:
      for (let i = 0; i < count; i++) data[i] = view.getFloat64(i * 8) * bscale + bzero;
      break;
    default:
      throw new Error(`Unsupported FITS BITPIX ${bitpix}`);
  }
  return data;
}

/** Scale samples to [0, 1]. Returns notes describing anything unusual about the data. */
function normalise(data, bitpix) {
  const { min, max, replaced } = sanitise(data);
  let divisor = 1;
  if (bitpix > 0) {
    divisor = 2 ** bitpix - 1;
  } else if (max > 1) {
    // Float data outside [0, 1]: assume a 16-bit range if it fits, else use the data maximum.
    divisor = max <= 65535 ? 65535 : max;
  }
  if (divisor !== 1) {
    const scale = 1 / divisor;
    for (let i = 0; i < data.length; i++) data[i] *= scale;
  }
  const notes = [];
  if (bitpix < 0 && divisor !== 1) notes.push(`Float samples rescaled from [0, ${divisor}] to [0, 1]`);
  if (min < 0) notes.push('Contains negative samples');
  if (replaced > 0) notes.push(`${replaced} non-finite samples set to 0`);
  return notes;
}

function flipRows(data, width, height, channels) {
  const row = new Float32Array(width);
  for (let c = 0; c < channels; c++) {
    const base = c * width * height;
    for (let top = 0, bottom = height - 1; top < bottom; top++, bottom--) {
      const a = base + top * width;
      const b = base + bottom * width;
      row.set(data.subarray(a, a + width));
      data.copyWithin(a, b, b + width);
      data.set(row, b);
    }
  }
}

export async function readFits(blob, progress = () => {}) {
  let offset = 0;
  let sawCompressed = false;
  for (let hdu = 0; ; hdu++) {
    const { cards, dataStart } = await readHeader(blob, offset);
    const header = new Map();
    for (const card of cards) {
      if (card.value !== null && !header.has(card.name)) header.set(card.name, card.value);
    }
    if (hdu === 0 && header.get('SIMPLE') !== true) throw new Error('Not a standard FITS file');

    const bitpix = header.get('BITPIX');
    const naxis = header.get('NAXIS') ?? 0;
    const dims = [];
    for (let i = 1; i <= naxis; i++) dims.push(header.get(`NAXIS${i}`) ?? 0);
    const isImage = hdu === 0 || header.get('XTENSION') === 'IMAGE';
    if (header.get('ZIMAGE') === true) sawCompressed = true;

    if (isImage && naxis >= 2 && dims[0] > 0 && dims[1] > 0) {
      const [width, height] = dims;
      const planes = naxis >= 3 ? dims[2] : 1;
      const channels = planes >= 3 ? 3 : 1;
      const count = width * height * channels;
      const byteLength = count * (Math.abs(bitpix) / 8);
      if (dataStart + byteLength > blob.size) throw new Error('FITS file is truncated');

      const buffer = await blob.slice(dataStart, dataStart + byteLength).arrayBuffer();
      progress('Decoding…');
      const data = decodeSamples(
        buffer, bitpix, count, header.get('BSCALE') ?? 1, header.get('BZERO') ?? 0);
      const notes = normalise(data, bitpix);
      // Rows are taken as top-down unless the file says otherwise (the PixInsight convention).
      if (String(header.get('ROWORDER') ?? '').toUpperCase() === 'BOTTOM-UP') {
        flipRows(data, width, height, channels);
      }
      return {
        format: 'FITS',
        sampleFormat: SAMPLE_FORMATS[bitpix],
        width,
        height,
        channels,
        data,
        keywords: cards,
        notes,
      };
    }

    // Not a usable image: skip this HDU's data and try the next one.
    const elements = naxis > 0 ? dims.reduce((a, b) => a * b, 1) : 0;
    const dataBytes =
      (Math.abs(bitpix) / 8) * (header.get('GCOUNT') ?? 1) * ((header.get('PCOUNT') ?? 0) + elements);
    offset = dataStart + Math.ceil(dataBytes / BLOCK) * BLOCK;
    if (offset >= blob.size) {
      throw new Error(sawCompressed
        ? 'Tile-compressed FITS images are not supported'
        : 'No image found in FITS file');
    }
  }
}
