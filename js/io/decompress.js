// Decompression codecs used by XISF data blocks.

async function streamDecode(bytes, format, label) {
  let decoder;
  try {
    decoder = new DecompressionStream(format);
  } catch {
    throw new Error(`${label} compression is not supported by this browser`);
  }
  const stream = new Blob([bytes]).stream().pipeThrough(decoder);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function decodeLz4Block(src, size) {
  const dst = new Uint8Array(size);
  const end = src.length;
  let s = 0;
  let d = 0;
  while (s < end) {
    const token = src[s++];
    let literals = token >>> 4;
    if (literals === 15) {
      let b;
      do {
        b = src[s++];
        literals += b;
      } while (b === 255);
    }
    if (s + literals > end || d + literals > size) throw new Error('Corrupt LZ4 data');
    if (literals > 32) {
      dst.set(src.subarray(s, s + literals), d);
      s += literals;
      d += literals;
    } else {
      for (let i = 0; i < literals; i++) dst[d++] = src[s++];
    }
    if (s >= end) break; // the final sequence is literals only

    const offset = src[s] | (src[s + 1] << 8);
    s += 2;
    let length = token & 15;
    if (length === 15) {
      let b;
      do {
        b = src[s++];
        length += b;
      } while (b === 255);
    }
    length += 4;
    let from = d - offset;
    if (offset === 0 || from < 0 || d + length > size) throw new Error('Corrupt LZ4 data');
    if (offset >= length && length > 32) {
      dst.copyWithin(d, from, from + length);
      d += length;
    } else {
      // Overlapping matches must be copied byte by byte.
      for (let i = 0; i < length; i++) dst[d++] = dst[from++];
    }
  }
  if (d !== size) throw new Error('Corrupt LZ4 data');
  return dst;
}

/** Decompress one block with the named XISF codec (zlib, lz4, lz4hc or zstd). */
export async function decompress(bytes, codec, uncompressedSize) {
  switch (codec) {
    case 'zlib':
      return streamDecode(bytes, 'deflate', 'zlib');
    case 'zstd':
      return streamDecode(bytes, 'zstd', 'Zstandard');
    case 'lz4':
    case 'lz4hc':
      return decodeLz4Block(bytes, uncompressedSize);
    default:
      throw new Error(`Unsupported compression codec "${codec}"`);
  }
}

/** Reverse XISF byte shuffling: bytes are stored grouped by their position within each item. */
export function unshuffle(src, itemSize) {
  const items = Math.floor(src.length / itemSize);
  const dst = new Uint8Array(src.length);
  for (let j = 0; j < itemSize; j++) {
    const base = j * items;
    for (let i = 0, o = j; i < items; i++, o += itemSize) dst[o] = src[base + i];
  }
  dst.set(src.subarray(items * itemSize), items * itemSize);
  return dst;
}
