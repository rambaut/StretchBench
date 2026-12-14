// XISF 1.0 reader (monolithic files). Reads the first image and returns its
// samples as planar Float32 normalised to [0, 1].
//
// Workers have no DOMParser, so the XML header is scanned with regular
// expressions; only the <Image> element and its FITS keywords are needed.

import { decompress, unshuffle } from './decompress.js';
import { sanitise } from './stats.js';

const ATTRIBUTES = `((?:\\s+[\\w:.-]+\\s*=\\s*(?:"[^"]*"|'[^']*'))*)`;
const ATTRIBUTE = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

const SAMPLE_FORMATS = {
  UInt8: { label: '8-bit integer', array: Uint8Array, max: 255 },
  UInt16: { label: '16-bit integer', array: Uint16Array, max: 65535 },
  UInt32: { label: '32-bit integer', array: Uint32Array, max: 4294967295 },
  Float32: { label: '32-bit float', array: Float32Array },
  Float64: { label: '64-bit float', array: Float64Array },
};

function tagPattern(name) {
  return new RegExp(`<${name}${ATTRIBUTES}\\s*(/?)>`, 'g');
}

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] !== '#') return ENTITIES[entity.toLowerCase()] ?? match;
    const code = entity[1].toLowerCase() === 'x'
      ? parseInt(entity.slice(2), 16)
      : parseInt(entity.slice(1), 10);
    return String.fromCodePoint(code);
  });
}

function parseAttributes(text) {
  const attributes = {};
  for (const match of text.matchAll(ATTRIBUTE)) {
    attributes[match[1]] = decodeEntities(match[2] ?? match[3]);
  }
  return attributes;
}

function parseKeywords(xml) {
  const keywords = [];
  for (const match of xml.matchAll(tagPattern('FITSKeyword'))) {
    const { name = '', value = '', comment = '' } = parseAttributes(match[1]);
    const text = value.trim();
    const quoted = /^'(.*)'$/.exec(text);
    let parsed = null;
    if (quoted) parsed = quoted[1].trimEnd();
    else if (text === 'T') parsed = true;
    else if (text === 'F') parsed = false;
    else if (text !== '') parsed = Number.isNaN(Number(text)) ? text : Number(text);
    // A number also keeps its text, so that it can be written out as it was.
    keywords.push(typeof parsed === 'number'
      ? { name, value: parsed, comment, text }
      : { name, value: parsed, comment });
  }
  return keywords;
}

function swapBytes(bytes, itemSize) {
  for (let i = 0; i + itemSize <= bytes.length; i += itemSize) {
    for (let a = i, b = i + itemSize - 1; a < b; a++, b--) {
      const t = bytes[a];
      bytes[a] = bytes[b];
      bytes[b] = t;
    }
  }
}

async function readBlock(blob, attributes) {
  const [kind, position, size] = (attributes.location ?? '').split(':');
  if (kind !== 'attachment') {
    throw new Error(`XISF "${kind || 'missing'}" data blocks are not supported`);
  }
  const start = Number(position);
  const length = Number(size);
  if (start + length > blob.size) throw new Error('XISF file is truncated');
  const buffer = await blob.slice(start, start + length).arrayBuffer();
  if (!attributes.compression) return buffer;

  const [codecName, uncompressedSize, itemSize] = attributes.compression.split(':');
  const shuffled = codecName.endsWith('+sh');
  const codec = codecName.replace('+sh', '').toLowerCase();
  const compressed = new Uint8Array(buffer);
  let bytes;
  if (attributes.subblocks) {
    // Large blocks are compressed as a sequence of "compressedSize,uncompressedSize" subblocks.
    bytes = new Uint8Array(Number(uncompressedSize));
    let from = 0;
    let to = 0;
    for (const item of attributes.subblocks.split(':')) {
      const [compressedLength, length] = item.split(',').map(Number);
      const part = await decompress(compressed.subarray(from, from + compressedLength), codec, length);
      bytes.set(part, to);
      from += compressedLength;
      to += length;
    }
  } else {
    bytes = await decompress(compressed, codec, Number(uncompressedSize));
  }
  if (bytes.length !== Number(uncompressedSize)) throw new Error('XISF compressed block is corrupt');
  if (shuffled && Number(itemSize) > 1) bytes = unshuffle(bytes, Number(itemSize));
  return bytes.buffer;
}

export async function readXisf(blob, progress = () => {}) {
  const preamble = new DataView(await blob.slice(0, 16).arrayBuffer());
  const headerLength = preamble.getUint32(8, true);
  const xml = await blob.slice(16, 16 + headerLength).text();

  const open = tagPattern('Image').exec(xml);
  if (!open) throw new Error('XISF file contains no image');
  const attributes = parseAttributes(open[1]);
  let body = '';
  if (!open[2]) {
    const bodyStart = open.index + open[0].length;
    const bodyEnd = xml.indexOf('</Image>', bodyStart);
    body = xml.slice(bodyStart, bodyEnd < 0 ? undefined : bodyEnd);
  }

  const geometry = (attributes.geometry ?? '').split(':').map(Number);
  if (geometry.length !== 3 || geometry.some((n) => !(n > 0))) {
    throw new Error(`Unsupported XISF image geometry "${attributes.geometry}"`);
  }
  const [width, height, channelCount] = geometry;
  const format = SAMPLE_FORMATS[attributes.sampleFormat];
  if (!format) throw new Error(`Unsupported XISF sample format "${attributes.sampleFormat}"`);
  const colorSpace = attributes.colorSpace ?? 'Gray';
  if (colorSpace !== 'Gray' && colorSpace !== 'RGB') {
    throw new Error(`Unsupported XISF colour space "${colorSpace}"`);
  }
  // Channels beyond the nominal ones (alpha) are ignored.
  const channels = colorSpace === 'RGB' ? 3 : 1;
  if (channelCount < channels) throw new Error('XISF image has too few channels');

  const buffer = await readBlock(blob, attributes);
  progress('Decoding…');
  const itemSize = format.array.BYTES_PER_ELEMENT;
  const pixels = width * height;
  if (buffer.byteLength < pixels * channelCount * itemSize) {
    throw new Error('XISF image data is incomplete');
  }
  if ((attributes.byteOrder ?? 'little').toLowerCase() === 'big' && itemSize > 1) {
    swapBytes(new Uint8Array(buffer), itemSize);
  }
  const source = new format.array(buffer, 0, pixels * channelCount);
  const interleaved = (attributes.pixelStorage ?? 'planar').toLowerCase() === 'normal';
  const isFloat = format.max === undefined;
  const notes = [];

  let lower = 0;
  let upper = format.max ?? 1;
  if (isFloat) {
    const bounds = (attributes.bounds ?? '').split(':').map(Number);
    if (bounds.length === 2 && bounds[1] > bounds[0]) {
      [lower, upper] = bounds;
    } else {
      // No declared bounds: fall back to the data range when it exceeds [0, 1].
      const { max } = sanitise(source);
      if (max > 1) upper = max <= 65535 ? 65535 : max;
    }
    if (lower !== 0 || upper !== 1) {
      notes.push(`Float samples rescaled from [${lower}, ${upper}] to [0, 1]`);
    }
  }

  let data;
  if (source instanceof Float32Array && !interleaved && lower === 0 && upper === 1) {
    data = source.subarray(0, pixels * channels);
  } else {
    data = new Float32Array(pixels * channels);
    const scale = 1 / (upper - lower);
    if (interleaved) {
      for (let c = 0; c < channels; c++) {
        const plane = c * pixels;
        for (let i = 0, j = c; i < pixels; i++, j += channelCount) {
          data[plane + i] = (source[j] - lower) * scale;
        }
      }
    } else {
      for (let i = 0; i < data.length; i++) data[i] = (source[i] - lower) * scale;
    }
  }
  if (isFloat) {
    const { min, replaced } = sanitise(data);
    if (min < 0) notes.push('Contains negative samples');
    if (replaced > 0) notes.push(`${replaced} non-finite samples set to 0`);
  }

  return {
    format: 'XISF',
    sampleFormat: format.label,
    width,
    height,
    channels,
    data,
    keywords: parseKeywords(body),
    notes,
  };
}
