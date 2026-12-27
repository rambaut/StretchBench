// What the samples of sample-stretch layers measure.
//
// A sample is a square of image pixels. Its level is the median of those pixels as they
// arrive at its layer, so the pixels are taken from the original image and carried
// through the layers above exactly (apply.js). If one of those layers is a blurred mask,
// the weights it gives the pixels are read from where the mask has been built (the
// viewer). Results go on the layer as `measured`:
//   { samples:   { [id]: [level per channel] },
//     luminance: { [id]: level }               of the pixels' luminance (colour images)
//     noise:     [sigma per channel] | null    pooled over the background samples
//     input:     [{ median, mad } per channel] } of a scattering of pixels across the image
// (see types/samples.js, which turns them into the layer's curve).

import { applyOps, blurredMasks, compileStack } from './apply.js';
import { layerTypes } from './types/index.js';
import { weightsOf } from './weights.js';

const INPUT_PIXELS = 4096; // pixels scattered over the image to describe a layer's input
const scattered = new WeakMap(); // image → their positions

/** Median of values[start..end), which is left partly sorted. */
function medianOf(values, start, end) {
  const k = start + ((end - start - 1) >> 1);
  let lo = start;
  let hi = end - 1;
  while (lo < hi) {
    const pivot = values[(lo + hi) >> 1];
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (values[i] < pivot) i++;
      while (values[j] > pivot) j--;
      if (i <= j) {
        const swap = values[i];
        values[i++] = values[j];
        values[j--] = swap;
      }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else break;
  }
  return values[k];
}

function scatter(image) {
  let positions = scattered.get(image);
  if (!positions) {
    const pixels = image.width * image.height;
    const n = Math.min(INPUT_PIXELS, pixels);
    positions = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      const start = Math.floor((i * pixels) / n);
      const length = Math.max(1, Math.floor(((i + 1) * pixels) / n) - start);
      positions[i] = start + ((Math.imul(i, 0x9e3779b1) >>> 0) % length);
    }
    scattered.set(image, positions);
  }
  return positions;
}

/**
 * Measure one layer's samples at the output of the layers `above` it. `readMask(id,
 * indices)` gives the weights that the blurred mask of layer `id` has at those pixels.
 */
function measure(layer, above, image, readMask) {
  const params = layer.params[0];
  const { width, height, channels, data } = image;
  const pixels = width * height;
  const half = (params.size - 1) >> 1;
  const windows = params.samples.map((sample) => {
    const x = Math.min(width - 1, Math.max(0, Math.round(sample.x)));
    const y = Math.min(height - 1, Math.max(0, Math.round(sample.y)));
    const x0 = Math.max(0, x - half);
    const x1 = Math.min(width - 1, x + half);
    const y0 = Math.max(0, y - half);
    const y1 = Math.min(height - 1, y + half);
    return { sample, x0, y0, columns: x1 - x0 + 1, rows: y1 - y0 + 1 };
  });
  const positions = scatter(image);
  const total = windows.reduce((sum, w) => sum + w.columns * w.rows, 0) + positions.length;

  // Every pixel that is wanted, in one run per channel: the samples, then the scattering.
  const planes = Array.from({ length: channels }, () => new Float64Array(total));
  for (let c = 0; c < channels; c++) {
    const plane = planes[c];
    const base = c * pixels;
    let o = 0;
    for (const { x0, y0, columns, rows } of windows) {
      for (let y = y0; y < y0 + rows; y++) {
        const start = base + y * width + x0;
        plane.set(data.subarray(start, start + columns), o);
        o += columns;
      }
    }
    for (let i = 0; i < positions.length; i++) plane[o + i] = data[base + positions[i]];
  }
  const ops = compileStack(above, channels);
  const masks = readMask ? blurredMasks(ops) : [];
  let blurred = [];
  if (masks.length) {
    // Which pixels of the image these are, in the same order.
    const indices = new Uint32Array(total);
    let o = 0;
    for (const { x0, y0, columns, rows } of windows) {
      for (let y = y0; y < y0 + rows; y++) {
        for (let x = x0; x < x0 + columns; x++) indices[o++] = y * width + x;
      }
    }
    indices.set(positions, o);
    blurred = masks.map((op) => readMask(op.id, indices));
  }
  applyOps(ops, planes, total, blurred);

  const samples = {};
  const noise = [];
  const input = [];
  // The luminance of each sample is the median of its pixels' luminance, which is not
  // quite the luminance of its channels' medians. (The medians below reorder the planes,
  // so this comes first.)
  const luminance = {};
  if (channels === 3) {
    const [wr, wg, wb] = weightsOf(layer);
    const [r, g, b] = planes;
    const scratch = new Float64Array(windows.reduce((most, w) => Math.max(most, w.columns * w.rows), 0));
    let o = 0;
    for (const { sample, columns, rows } of windows) {
      const count = columns * rows;
      for (let i = 0; i < count; i++) scratch[i] = wr * r[o + i] + wg * g[o + i] + wb * b[o + i];
      luminance[sample.id] = medianOf(scratch, 0, count);
      o += count;
    }
  }
  const sky = windows.filter((w) => w.sample.zone === 'background');
  const deviations = new Float64Array(sky.reduce((sum, w) => sum + w.columns * w.rows, 0));
  for (let c = 0; c < channels; c++) {
    const plane = planes[c];
    let o = 0;
    let filled = 0;
    for (const { sample, columns, rows } of windows) {
      const count = columns * rows;
      const level = medianOf(plane, o, o + count);
      (samples[sample.id] ??= [])[c] = level;
      if (sample.zone === 'background') {
        for (let i = 0; i < count; i++) deviations[filled++] = Math.abs(plane[o + i] - level);
      }
      o += count;
    }
    if (filled) noise[c] = 1.4826 * medianOf(deviations, 0, filled);
    const median = medianOf(plane, o, total);
    for (let i = o; i < total; i++) plane[i] = Math.abs(plane[i] - median);
    input[c] = { median, mad: medianOf(plane, o, total) };
  }
  return { samples, luminance, noise: sky.length ? noise : null, input };
}

/**
 * Bring the measurements of layer k up to date, if it is of a type that measures. The
 * masks of the layers above it must have been built by then if `readMask` is to find them.
 */
export function measureLayer(layers, k, image, readMask = null) {
  const layer = layers[k];
  if (layerTypes[layer.type].measures) layer.measured = measure(layer, layers.slice(0, k), image, readMask);
}

/**
 * Bring the measurements of the layers from index `from` onward up to date. Layers before
 * it are unchanged, and so are theirs.
 */
export function measureLayers(layers, image, from = 0, readMask = null) {
  for (let k = Math.max(0, from); k < layers.length; k++) measureLayer(layers, k, image, readMask);
}
