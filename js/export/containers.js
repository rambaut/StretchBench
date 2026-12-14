// File containers for an exported image: the bytes that go before and after the pixels.
// Each returns { head, tail } (Uint8Arrays) for pixel data of `dataBytes` bytes laid out as
// the format's entry in export.js says.

const encoder = new TextEncoder();

// Keywords that describe how the original file stored its samples, not the image.
const STRUCTURAL = new Set([
  'SIMPLE', 'BITPIX', 'NAXIS', 'NAXIS1', 'NAXIS2', 'NAXIS3', 'EXTEND', 'BZERO', 'BSCALE',
  'ROWORDER', 'PCOUNT', 'GCOUNT', 'XTENSION', 'DATAMIN', 'DATAMAX', 'END',
]);
const HISTORY = 'Stretched with StretchBench';

/** The image's keywords that are worth carrying into a new file. */
function keptKeywords(image) {
  return (image.keywords ?? []).filter(({ name }) => (
    /^[A-Z0-9_-]{0,8}$/.test(name) && !STRUCTURAL.has(name)
  ));
}

const ascii = (text) => String(text).replace(/[^\x20-\x7e]/g, '?');

// A number as FITS writes one: 12, -1.5, 120., 1.0E-7, 2.5D3.
const FITS_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([ED][+-]?\d+)?$/;

/**
 * A keyword's number as text. The source file's own spelling is kept when there is one, so
 * that 120.000 does not come back as the integer 120.
 */
function numberText(value, text) {
  const kept = String(text ?? '').toUpperCase();
  return FITS_NUMBER.test(kept) ? kept : String(value).toUpperCase();
}

// --- FITS -------------------------------------------------------------------

const FITS_BLOCK = 2880;

function fitsValue(value, text) {
  if (typeof value === 'boolean') return (value ? 'T' : 'F').padStart(20);
  if (typeof value === 'number' && Number.isFinite(value)) return numberText(value, text).padStart(20);
  // A string: quotes doubled, at least 8 characters, and short enough to fit on the card.
  let string = ascii(value);
  let quoted;
  do {
    quoted = `'${string.replace(/'/g, "''").padEnd(8)}'`;
    string = string.slice(0, -1);
  } while (quoted.length > 70);
  return quoted.padEnd(20);
}

function fitsCard(name, value, comment = '', text = undefined) {
  let card;
  if (value === null || value === undefined) {
    card = `${name.padEnd(8)}${ascii(comment)}`; // COMMENT, HISTORY and the like
  } else {
    card = `${name.padEnd(8)}= ${fitsValue(value, text)}`;
    if (comment) card += ` / ${ascii(comment)}`;
  }
  return card.slice(0, 80).padEnd(80);
}

/** Planar big-endian 32-bit float samples, rows from the top (as ROWORDER says). */
export function fitsContainer(image, dataBytes) {
  const cards = [
    fitsCard('SIMPLE', true, 'file conforms to the FITS standard'),
    fitsCard('BITPIX', -32, '32-bit floating point'),
    fitsCard('NAXIS', image.channels === 3 ? 3 : 2),
    fitsCard('NAXIS1', image.width),
    fitsCard('NAXIS2', image.height),
  ];
  if (image.channels === 3) cards.push(fitsCard('NAXIS3', 3));
  for (const { name, value, comment, text } of keptKeywords(image)) {
    cards.push(fitsCard(name, value, comment, text));
  }
  cards.push(
    fitsCard('ROWORDER', 'TOP-DOWN', 'rows are stored from the top of the image'),
    fitsCard('HISTORY', null, HISTORY),
    'END'.padEnd(80));
  const text = cards.join('');
  const head = encoder.encode(text.padEnd(Math.ceil(text.length / FITS_BLOCK) * FITS_BLOCK));
  const tail = new Uint8Array((FITS_BLOCK - (dataBytes % FITS_BLOCK)) % FITS_BLOCK);
  return { head, tail };
}

// --- XISF -------------------------------------------------------------------

const XISF_ALIGNMENT = 4096;

const xml = (text) => String(text)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  // eslint-disable-next-line no-control-regex
  .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');

function xisfKeywordValue(value, text) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'T' : 'F';
  if (typeof value === 'number') return numberText(value, text);
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** A monolithic XISF file: planar little-endian 32-bit float samples in one attachment. */
export function xisfContainer(image, dataBytes) {
  const keywords = [
    ...keptKeywords(image),
    { name: 'HISTORY', value: null, comment: HISTORY },
  ].map(({ name, value, comment, text }) => (
    `<FITSKeyword name="${xml(name)}" value="${xml(xisfKeywordValue(value, text))}" comment="${xml(comment ?? '')}"/>`
  ));
  const header = (position) => encoder.encode([
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<xisf version="1.0" xmlns="http://www.pixinsight.com/xisf"'
      + ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"'
      + ' xsi:schemaLocation="http://www.pixinsight.com/xisf http://pixinsight.com/xisf/xisf-1.0.xsd">',
    `<Image geometry="${image.width}:${image.height}:${image.channels}" sampleFormat="Float32"`
      + ` bounds="0:1" colorSpace="${image.channels === 3 ? 'RGB' : 'Gray'}"`
      + ` location="attachment:${position}:${dataBytes}">`,
    ...keywords,
    '</Image>',
    '<Metadata>',
    `<Property id="XISF:CreationTime" type="String">${new Date().toISOString()}</Property>`,
    '<Property id="XISF:CreatorApplication" type="String">StretchBench</Property>',
    '</Metadata>',
    '</xisf>',
  ].join('\n'));

  // The header says where the pixels start, which depends on the header's own length: put
  // them at the first aligned position that leaves room for it.
  let position = XISF_ALIGNMENT;
  while (16 + header(position).length > position) position += XISF_ALIGNMENT;
  const text = header(position);
  const head = new Uint8Array(position);
  head.set(encoder.encode('XISF0100'));
  new DataView(head.buffer).setUint32(8, text.length, true);
  head.set(text, 16);
  return { head, tail: new Uint8Array(0) };
}

// --- TIFF -------------------------------------------------------------------

const SHORT = 3;
const LONG = 4;
const RATIONAL = 5;
const ASCII = 2;

/** A baseline TIFF: one strip of interleaved little-endian 16-bit samples. */
export function tiffContainer(image, dataBytes) {
  const samples = image.channels;
  const software = encoder.encode('StretchBench\0');
  const entries = [
    [256, LONG, [image.width]], // ImageWidth
    [257, LONG, [image.height]], // ImageLength
    [258, SHORT, new Array(samples).fill(16)], // BitsPerSample
    [259, SHORT, [1]], // Compression: none
    [262, SHORT, [samples === 3 ? 2 : 1]], // PhotometricInterpretation: RGB or black is zero
    [273, LONG, null], // StripOffsets, filled in below
    [277, SHORT, [samples]], // SamplesPerPixel
    [278, LONG, [image.height]], // RowsPerStrip
    [279, LONG, [dataBytes]], // StripByteCounts
    [282, RATIONAL, [72, 1]], // XResolution
    [283, RATIONAL, [72, 1]], // YResolution
    [284, SHORT, [1]], // PlanarConfiguration: interleaved
    [296, SHORT, [2]], // ResolutionUnit: inch
    [305, ASCII, software], // Software
    [339, SHORT, new Array(samples).fill(1)], // SampleFormat: unsigned integer
  ];
  const sizeOf = { [SHORT]: 2, [LONG]: 4, [RATIONAL]: 8, [ASCII]: 1 };
  const count = (type, values) => (type === RATIONAL ? values.length / 2 : values.length);
  const directory = 8;
  let extra = directory + 2 + entries.length * 12 + 4; // where values too big for an entry go
  const placed = entries.map(([tag, type, values]) => {
    const bytes = values ? sizeOf[type] * count(type, values) : 4;
    const offset = bytes > 4 ? extra : 0;
    if (bytes > 4) extra += bytes + (bytes % 2);
    return { tag, type, values, offset };
  });
  const dataStart = extra;
  if (dataStart + dataBytes > 0xffffffff) throw new Error('The image is too large for a TIFF file');

  const head = new Uint8Array(dataStart);
  const view = new DataView(head.buffer);
  const write = (position, type, values) => {
    for (const value of values) {
      if (type === SHORT) view.setUint16(position, value, true);
      else if (type === ASCII) view.setUint8(position, value);
      else view.setUint32(position, value, true); // LONG, and each half of a RATIONAL
      position += type === SHORT ? 2 : type === ASCII ? 1 : 4;
    }
  };
  head.set([0x49, 0x49, 42, 0]); // "II": little-endian
  view.setUint32(4, directory, true);
  view.setUint16(directory, entries.length, true);
  placed.forEach(({ tag, type, values, offset }, index) => {
    const position = directory + 2 + index * 12;
    const data = values ?? [dataStart];
    view.setUint16(position, tag, true);
    view.setUint16(position + 2, type, true);
    view.setUint32(position + 4, count(type, data), true);
    if (offset) {
      view.setUint32(position + 8, offset, true);
      write(offset, type, data);
    } else {
      write(position + 8, type, data);
    }
  });
  return { head, tail: new Uint8Array(0) };
}
