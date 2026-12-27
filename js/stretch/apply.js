// Exact evaluation of a stack, pixel by pixel in 64-bit float.
//
// This is the definition of what a stack does. The pipeline's tables and the fragment
// shader reproduce it for display; exporting an image uses it directly.
//
// A layer does one of four things, described by an operation:
//   channels   { fns }: each channel goes through its own curve (the same curve for all
//              when the layer is linked);
//   luminance  { fn, weights }: the curve is applied to the pixel's luminance and all three
//              channels are scaled by the same factor, so the ratios between them (the
//              colour) are kept. If that would push a channel past 1, the pixel is instead
//              scaled so that its brightest channel is exactly 1;
//   mix        { matrixIn, offsetIn, fns, matrixOut, offsetOut }: the pixel is re-expressed
//              as three components (matrixIn · rgb + offsetIn), each component goes through
//              its own curve, and the results are turned back into a pixel
//              (matrixOut · values + offsetOut). Matrices are 3 × 3 in row order;
//   mask       { select, sigma, combine, all, … }: nothing happens to the pixel, but the
//              layers that follow are applied through a mask (see mask.js) until the next
//              mask operation: each leaves a pixel of weight 0 alone and otherwise gives
//              old + weight × (new − old). The operation's own weight is `select` of the
//              pixel as it is now, blurred across the picture if `sigma` is not 0; `all`
//              says that every pixel is selected in full, which is no mask at all. An
//              Unmask layer is such a mask, and nothing else. `combine` says what becomes
//              of the mask already in force: 'new' replaces it, and 'add', 'subtract'
//              and 'intersect' make one mask of the two.
//
// Clipping. The picture is clamped to [0, 1] on the way in. After that each layer clips in
// the way it was asked to (`soft` on its operation):
//   hard   what the layer gives is clamped to [0, 1], and so are the components of a mix
//          on their way into its curves and out of them;
//   soft   nothing is clamped but to [-LIMIT, LIMIT] (see domain.js), so that what goes
//          below black or above white is still there for the layers that follow. The
//          layer's curve runs on in a straight line past its ends (see types/), and a
//          luminance layer scales the pixel whatever that does to its brightest channel.
// No layer clamps what it is given, so a hard layer may bring back what a soft one let
// through. Nothing here clamps the result: whoever wants the finished picture, which is
// always within [0, 1], calls clipPlanes.
//
// A blurred mask is the one thing here that depends on a pixel's neighbours. Wherever
// pixels are handled a few at a time, the weights that such masks give them have to be
// supplied (`blurred` below); buildMasks works them out for a whole image.

import { LIMIT } from './domain.js';
import { layerTypes } from './types/index.js';
import { LUMINANCE_WEIGHTS, weightsOf } from './weights.js';
import { blurMask, combineInto, maskRows, selectInto, wholeEffect } from './mask.js';

export { LUMINANCE_WEIGHTS, weightsOf };

/** Whether the layer clips softly: what it gives outside [0, 1] is kept. */
export const isSoft = (layer) => layer.clip === 'soft';

/** Whether the layer acts on luminance. A mono image has no colour to preserve. */
export const isLuminance = (layer, channels) => layer.mode === 'luminance' && channels === 3;

/**
 * What a layer does to an image with `channels` channels, as an operation (see above), or
 * null if it changes nothing. Channels that share a curve share the function itself, which
 * is how the pipeline knows that they stay alike.
 */
export function layerOp(layer, channels) {
  const type = layerTypes[layer.type];
  if (type.op) return type.op(layer, channels);
  const soft = isSoft(layer);
  if (isLuminance(layer, channels)) {
    return { kind: 'luminance', fn: type.compile(layer.params[0], soft), weights: weightsOf(layer), soft };
  }
  const fns = [];
  const keys = [];
  for (let c = 0; c < channels; c++) {
    keys.push(layer.linked ? '' : JSON.stringify(layer.params[c]));
    const twin = keys.indexOf(keys[c]);
    fns.push(twin < c ? fns[twin] : type.compile(layer.params[layer.linked ? 0 : c], soft));
  }
  return { kind: 'channels', fns, soft };
}

/** The enabled layers as a list of operations. */
export function compileStack(layers, channels) {
  const ops = [];
  for (const layer of layers) {
    if (!layer.enabled) continue;
    const op = layerOp(layer, channels);
    if (op) ops.push(op);
  }
  return ops;
}

/** Whether an operation is a mask that is blurred, whose weights depend on other pixels. */
export const isBlurredMask = (op) => op.kind === 'mask' && !op.all && op.sigma > 0;

/** The blurred masks among the operations, in order. */
export const blurredMasks = (ops) => ops.filter(isBlurredMask);

/** Clamp to [-LIMIT, LIMIT]: all the clipping a soft layer does. Maps NaN to 0. */
const limit = (v) => (v > -LIMIT ? (v < LIMIT ? v : LIMIT) : v <= -LIMIT ? -LIMIT : 0);

/**
 * Apply the operations in place to `n` pixels held as one Float64Array per channel. The
 * pixels are not clamped to [0, 1] at the end (see clipPlanes).
 *
 * `blurred` holds, for each blurred mask among the operations in turn, the weights it
 * gives these pixels (an array of n, which is left as it is): its own, before it is
 * combined with any mask above. A mask whose weights are not given is taken without its
 * blur.
 *
 * Pixels are brought within 0 to 1 first, as those of an image are. `open` says that these
 * are instead as operations that clip softly have left them, and are to be taken as they
 * are: the operations then carry on from where those left off.
 */
export function applyOps(ops, planes, n, blurred = [], open = false) {
  if (!open) {
    for (const plane of planes) {
      for (let i = 0; i < n; i++) {
        const x = plane[i];
        plane[i] = x > 0 ? (x < 1 ? x : 1) : 0; // also maps NaN to 0
      }
    }
  }
  let mask = null; // the weight of each pixel, or null while there is no mask
  let selected = null; // scratch for a mask that is worked out here
  let own = null; // scratch for one that is then combined with the mask above,
  let combined = null; // and for what the two come to
  let held = null; // the pixels as they were before the operation in hand
  let nextBlurred = 0;
  for (const op of ops) {
    if (op.kind === 'mask') {
      const given = isBlurredMask(op) ? blurred[nextBlurred++] : null;
      const whole = wholeEffect(op);
      if (whole === 'none') {
        mask = null;
      } else if (whole === 'same') {
        // Everything, intersected with the mask above, is the mask above.
      } else if (op.combine === 'new' || (!mask && op.combine !== 'subtract')) {
        // The mask stands alone: it replaces the one above, or there is none to join.
        mask = given ?? selectInto(op, planes, n, selected ??= new Float64Array(n));
      } else {
        // The mask above may be in `selected`, and what is given is not ours to change.
        const weights = given ?? selectInto(op, planes, n, own ??= new Float64Array(n));
        mask = combineInto(op.combine, mask, weights, n, combined ??= new Float64Array(n));
      }
      continue;
    }
    if (mask) {
      held ??= planes.map(() => new Float64Array(n));
      planes.forEach((plane, c) => held[c].set(n === plane.length ? plane : plane.subarray(0, n)));
    }
    const soft = op.soft === true;
    if (op.kind === 'channels') {
      for (let c = 0; c < planes.length; c++) {
        const plane = planes[c];
        const fn = op.fns[c];
        if (soft) {
          for (let i = 0; i < n; i++) plane[i] = limit(fn(plane[i]));
        } else {
          for (let i = 0; i < n; i++) {
            const y = fn(plane[i]);
            plane[i] = y > 0 ? (y < 1 ? y : 1) : 0;
          }
        }
      }
    } else if (op.kind === 'mix' && soft) {
      const [r, g, b] = planes;
      const [a0, a1, a2, a3, a4, a5, a6, a7, a8] = op.matrixIn;
      const [o0, o1, o2] = op.offsetIn;
      const [b0, b1, b2, b3, b4, b5, b6, b7, b8] = op.matrixOut;
      const [q0, q1, q2] = op.offsetOut;
      const [f0, f1, f2] = op.fns;
      for (let i = 0; i < n; i++) {
        const pr = r[i];
        const pg = g[i];
        const pb = b[i];
        const c0 = limit(f0(limit(a0 * pr + a1 * pg + a2 * pb + o0)));
        const c1 = limit(f1(limit(a3 * pr + a4 * pg + a5 * pb + o1)));
        const c2 = limit(f2(limit(a6 * pr + a7 * pg + a8 * pb + o2)));
        r[i] = limit(b0 * c0 + b1 * c1 + b2 * c2 + q0);
        g[i] = limit(b3 * c0 + b4 * c1 + b5 * c2 + q1);
        b[i] = limit(b6 * c0 + b7 * c1 + b8 * c2 + q2);
      }
    } else if (op.kind === 'mix') {
      const [r, g, b] = planes;
      const [a0, a1, a2, a3, a4, a5, a6, a7, a8] = op.matrixIn;
      const [o0, o1, o2] = op.offsetIn;
      const [b0, b1, b2, b3, b4, b5, b6, b7, b8] = op.matrixOut;
      const [q0, q1, q2] = op.offsetOut;
      const [f0, f1, f2] = op.fns;
      for (let i = 0; i < n; i++) {
        const pr = r[i];
        const pg = g[i];
        const pb = b[i];
        let c0 = a0 * pr + a1 * pg + a2 * pb + o0;
        let c1 = a3 * pr + a4 * pg + a5 * pb + o1;
        let c2 = a6 * pr + a7 * pg + a8 * pb + o2;
        c0 = f0(c0 > 0 ? (c0 < 1 ? c0 : 1) : 0);
        c1 = f1(c1 > 0 ? (c1 < 1 ? c1 : 1) : 0);
        c2 = f2(c2 > 0 ? (c2 < 1 ? c2 : 1) : 0);
        c0 = c0 > 0 ? (c0 < 1 ? c0 : 1) : 0;
        c1 = c1 > 0 ? (c1 < 1 ? c1 : 1) : 0;
        c2 = c2 > 0 ? (c2 < 1 ? c2 : 1) : 0;
        const x = b0 * c0 + b1 * c1 + b2 * c2 + q0;
        const y = b3 * c0 + b4 * c1 + b5 * c2 + q1;
        const z = b6 * c0 + b7 * c1 + b8 * c2 + q2;
        r[i] = x > 0 ? (x < 1 ? x : 1) : 0;
        g[i] = y > 0 ? (y < 1 ? y : 1) : 0;
        b[i] = z > 0 ? (z < 1 ? z : 1) : 0;
      }
    } else if (soft) {
      const [r, g, b] = planes;
      const [wr, wg, wb] = op.weights;
      const fn = op.fn;
      for (let i = 0; i < n; i++) {
        const luminance = wr * r[i] + wg * g[i] + wb * b[i];
        const target = limit(fn(luminance));
        if (luminance > 0) {
          const scale = target / luminance;
          r[i] = limit(r[i] * scale);
          g[i] = limit(g[i] * scale);
          b[i] = limit(b[i] * scale);
        } else {
          // A pixel that is black, or darker, has no colour to keep.
          r[i] = g[i] = b[i] = target;
        }
      }
    } else {
      const [r, g, b] = planes;
      const [wr, wg, wb] = op.weights;
      const fn = op.fn;
      for (let i = 0; i < n; i++) {
        const luminance = wr * r[i] + wg * g[i] + wb * b[i];
        let target = fn(luminance);
        target = target > 0 ? (target < 1 ? target : 1) : 0;
        let x;
        let y;
        let z;
        if (luminance > 0) {
          const scale = target / luminance;
          const peak = Math.max(r[i], g[i], b[i]);
          if (peak * scale > 1) {
            // Dividing by the brightest channel leaves it at exactly 1.
            x = r[i] / peak;
            y = g[i] / peak;
            z = b[i] / peak;
          } else {
            x = r[i] * scale;
            y = g[i] * scale;
            z = b[i] * scale;
          }
        } else {
          // A black pixel has no colour to keep.
          x = y = z = target;
        }
        // Only a pixel that came in outside [0, 1] can leave outside it.
        r[i] = x > 0 ? (x < 1 ? x : 1) : 0;
        g[i] = y > 0 ? (y < 1 ? y : 1) : 0;
        b[i] = z > 0 ? (z < 1 ? z : 1) : 0;
      }
    }
    if (mask) {
      for (let c = 0; c < planes.length; c++) {
        const plane = planes[c];
        const before = held[c];
        for (let i = 0; i < n; i++) {
          const m = mask[i];
          if (m >= 1) continue;
          const y = m > 0 ? before[i] + m * (plane[i] - before[i]) : before[i];
          plane[i] = soft ? limit(y) : y > 0 ? (y < 1 ? y : 1) : 0;
        }
      }
    }
  }
}

/** Clamp `n` pixels to [0, 1] in place: the last step in making a finished picture. */
export function clipPlanes(planes, n) {
  for (const plane of planes) {
    for (let i = 0; i < n; i++) {
      const x = plane[i];
      plane[i] = x > 0 ? (x < 1 ? x : 1) : 0;
    }
  }
}

const BUILD_CHUNK = 1 << 18; // pixels handled at a time by buildMasks

/**
 * The blurred masks of an image under the operations, in order: for each, the picture is
 * taken as far as the mask, every pixel's selection is found, and the selection is
 * blurred. This is what the display does on the GPU and what export does across its
 * workers; it is here in one piece for checking them, and takes a few seconds an image.
 * Returns blurred masks as mask.js describes them.
 */
export function buildMasks(image, ops) {
  const { width, height, channels, data } = image;
  const pixels = width * height;
  const rowsPerChunk = Math.max(1, Math.floor(BUILD_CHUNK / width));
  const masks = [];
  ops.forEach((op, position) => {
    if (!isBlurredMask(op)) return;
    const above = ops.slice(0, position);
    const selected = new Float32Array(pixels);
    const planes = Array.from({ length: channels }, () => new Float64Array(rowsPerChunk * width));
    for (let row = 0; row < height; row += rowsPerChunk) {
      const rows = Math.min(rowsPerChunk, height - row);
      const count = rows * width;
      planes.forEach((plane, c) => plane.set(data.subarray(c * pixels + row * width, c * pixels + row * width + count)));
      applyOps(above, planes, count, masks.map((mask) => maskRows(mask, width, row, rows)));
      selectInto(op, planes, count, selected.subarray(row * width, row * width + count));
    }
    masks.push(blurMask(selected, width, height, op.sigma));
  });
  return masks;
}

/** The finished result of the operations for a single pixel: an array of channel values. */
export function applyToPixel(ops, pixel) {
  const planes = pixel.map((value) => Float64Array.of(value));
  applyOps(ops, planes, 1);
  clipPlanes(planes, 1);
  return planes.map((plane) => plane[0]);
}
