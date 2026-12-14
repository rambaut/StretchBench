// Saving the stretched image. The stack is applied to every pixel exactly, in 64-bit float
// (stretch/apply.js), by a pool of workers; nothing here goes through the display's tables.

import { fitsContainer, tiffContainer, xisfContainer } from './containers.js';

/**
 * The formats on offer. `encoding` is how the workers lay out the pixels:
 *   float32  planar 32-bit floats, in the byte order given by `littleEndian`
 *   uint16   interleaved 16-bit integers
 *   rgba8    8-bit RGBA, drawn to a canvas that the browser then encodes
 */
export const EXPORT_FORMATS = [
  {
    id: 'tiff', label: 'TIFF, 16-bit', description: 'TIFF image', extension: 'tif', mime: 'image/tiff',
    encoding: 'uint16', container: tiffContainer,
  },
  {
    id: 'fits', label: 'FITS, 32-bit float', description: 'FITS image', extension: 'fits', mime: 'application/fits',
    encoding: 'float32', littleEndian: false, container: fitsContainer,
  },
  {
    id: 'xisf', label: 'XISF, 32-bit float', description: 'XISF image', extension: 'xisf', mime: 'application/octet-stream',
    encoding: 'float32', littleEndian: true, container: xisfContainer,
  },
  { id: 'png', label: 'PNG, 8-bit', description: 'PNG image', extension: 'png', mime: 'image/png', encoding: 'rgba8' },
  {
    id: 'jpeg', label: 'JPEG', description: 'JPEG image', extension: 'jpg', mime: 'image/jpeg',
    encoding: 'rgba8', quality: 0.95,
  },
];

const CHUNK_PIXELS = 1 << 20;
const MAX_WORKERS = 8;

/**
 * Render `image` through `layers` (a snapshot of the stack) in the given format.
 * Resolves with a Blob holding the file. `onProgress` is called with a fraction, 0 to 1.
 */
export async function exportImage(image, layers, format, onProgress = () => {}) {
  const { width, height, channels, data } = image;
  const pixels = width * height;
  const rowsPerChunk = Math.max(1, Math.floor(CHUNK_PIXELS / width));
  const chunkCount = Math.ceil(height / rowsPerChunk);

  let canvas = null;
  let context = null;
  if (format.encoding === 'rgba8') {
    canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    context = canvas.getContext('2d');
    if (!context) throw new Error('The image is too large for this browser to encode');
  }
  const results = new Array(chunkCount); // per chunk: the buffers its worker sent back

  const workerCount = Math.min(
    MAX_WORKERS, chunkCount, Math.max(1, (navigator.hardwareConcurrency ?? 4) - 1));
  const workers = Array.from({ length: workerCount },
    () => new Worker(new URL('./export.worker.js', import.meta.url), { type: 'module' }));
  try {
    let next = 0;
    let done = 0;
    await new Promise((resolve, reject) => {
      // Each worker takes the next chunk when it finishes one, so only a few chunks of the
      // image are copied at any moment.
      const give = (worker) => {
        if (next >= chunkCount) return;
        const id = next++;
        const row = id * rowsPerChunk;
        const count = Math.min(rowsPerChunk, height - row) * width;
        const samples = Array.from({ length: channels },
          (_, c) => data.slice(c * pixels + row * width, c * pixels + row * width + count));
        worker.postMessage(
          { id, layers, samples, count, encoding: format.encoding, littleEndian: format.littleEndian },
          samples.map((plane) => plane.buffer));
      };
      for (const worker of workers) {
        worker.onerror = (event) => reject(new Error(event.message || 'The export failed'));
        worker.onmessage = ({ data: message }) => {
          if (message.error) {
            reject(new Error(message.error));
            return;
          }
          if (context) {
            const row = message.id * rowsPerChunk;
            const rows = Math.min(rowsPerChunk, height - row);
            context.putImageData(
              new ImageData(new Uint8ClampedArray(message.parts[0]), width, rows), 0, row);
          } else {
            results[message.id] = message.parts;
          }
          onProgress(++done / chunkCount);
          if (done === chunkCount) resolve();
          else give(worker);
        };
        give(worker);
      }
    });
  } finally {
    for (const worker of workers) worker.terminate();
  }

  if (canvas) {
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, format.mime, format.quality));
    if (!blob) throw new Error('The browser could not encode the image');
    return blob;
  }
  // Planar formats take every chunk of the first channel, then of the next; interleaved
  // ones have a single buffer per chunk.
  const planar = format.encoding === 'float32';
  const body = [];
  for (let c = 0; c < (planar ? channels : 1); c++) for (const parts of results) body.push(parts[c]);
  const dataBytes = body.reduce((sum, part) => sum + part.byteLength, 0);
  const { head, tail } = format.container(image, dataBytes);
  return new Blob([head, ...body, tail], { type: format.mime });
}
