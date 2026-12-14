// Exact evaluation of a stack, pixel by pixel in 64-bit float.
//
// This is the definition of what a stack does. The pipeline's tables and the fragment
// shader reproduce it for display; exporting an image uses it directly.
//
// A layer does one of three things, described by an operation:
//   channels   { fns }: each channel goes through its own curve (the same curve for all
//              when the layer is linked);
//   luminance  { fn, weights }: the curve is applied to the pixel's luminance and all three
//              channels are scaled by the same factor, so the ratios between them (the
//              colour) are kept. If that would push a channel past 1, the pixel is instead
//              scaled so that its brightest channel is exactly 1;
//   mix        { matrixIn, offsetIn, fns, matrixOut, offsetOut }: the pixel is re-expressed
//              as three components (matrixIn · rgb + offsetIn), each component goes through
//              its own curve, and the results are turned back into a pixel
//              (matrixOut · values + offsetOut). Matrices are 3 × 3 in row order.
// Values are clamped to [0, 1] on the way in and after every layer, and so are the
// components of a mix on their way into its curves.

import { layerTypes } from './types/index.js';
import { LUMINANCE_WEIGHTS, weightsOf } from './weights.js';

export { LUMINANCE_WEIGHTS, weightsOf };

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
  if (isLuminance(layer, channels)) {
    return { kind: 'luminance', fn: type.compile(layer.params[0]), weights: weightsOf(layer) };
  }
  const fns = [];
  const keys = [];
  for (let c = 0; c < channels; c++) {
    keys.push(layer.linked ? '' : JSON.stringify(layer.params[c]));
    const twin = keys.indexOf(keys[c]);
    fns.push(twin < c ? fns[twin] : type.compile(layer.params[layer.linked ? 0 : c]));
  }
  return { kind: 'channels', fns };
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

/** Apply the operations in place to `n` pixels held as one Float64Array per channel. */
export function applyOps(ops, planes, n) {
  for (const plane of planes) {
    for (let i = 0; i < n; i++) {
      const x = plane[i];
      plane[i] = x > 0 ? (x < 1 ? x : 1) : 0; // also maps NaN to 0
    }
  }
  for (const op of ops) {
    if (op.kind === 'channels') {
      for (let c = 0; c < planes.length; c++) {
        const plane = planes[c];
        const fn = op.fns[c];
        for (let i = 0; i < n; i++) {
          const y = fn(plane[i]);
          plane[i] = y > 0 ? (y < 1 ? y : 1) : 0;
        }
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
    } else {
      const [r, g, b] = planes;
      const [wr, wg, wb] = op.weights;
      const fn = op.fn;
      for (let i = 0; i < n; i++) {
        const luminance = wr * r[i] + wg * g[i] + wb * b[i];
        let target = fn(luminance);
        target = target > 0 ? (target < 1 ? target : 1) : 0;
        if (luminance > 0) {
          const scale = target / luminance;
          const peak = Math.max(r[i], g[i], b[i]);
          if (peak * scale > 1) {
            // Dividing by the brightest channel leaves it at exactly 1.
            r[i] /= peak;
            g[i] /= peak;
            b[i] /= peak;
          } else {
            r[i] *= scale;
            g[i] *= scale;
            b[i] *= scale;
          }
        } else {
          // A black pixel has no colour to keep.
          r[i] = g[i] = b[i] = target;
        }
      }
    }
  }
}

/** The result of the operations for a single pixel: an array of channel values. */
export function applyToPixel(ops, pixel) {
  const planes = pixel.map((value) => Float64Array.of(value));
  applyOps(ops, planes, 1);
  return planes.map((plane) => plane[0]);
}
