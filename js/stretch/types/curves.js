// Curves: a smooth curve through control points. The interpolant is a monotone piecewise
// cubic (Fritsch–Carlson, as in PCHIP), so it never overshoots between points.

import { LIMIT } from '../domain.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const MIN_POINT_GAP = 1e-9;

function endTangent(h0, h1, d0, d1) {
  const m = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
  if (Math.sign(m) !== Math.sign(d0)) return 0;
  if (Math.sign(d0) !== Math.sign(d1) && Math.abs(m) > 3 * Math.abs(d0)) return 3 * d0;
  return m;
}

/** The slope of the monotone cubic through (xs[i], ys[i]) at each of the points (two at least). */
export function tangents(xs, ys) {
  const n = xs.length;
  const h = [];
  const d = [];
  for (let i = 0; i < n - 1; i++) {
    h.push(xs[i + 1] - xs[i]);
    d.push((ys[i + 1] - ys[i]) / h[i]);
  }
  if (n === 2) return [d[0], d[0]];
  const m = new Array(n);
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1] * d[i] <= 0) {
      m[i] = 0;
    } else {
      const w1 = 2 * h[i] + h[i - 1];
      const w2 = h[i] + 2 * h[i - 1];
      m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
    }
  }
  m[0] = endTangent(h[0], h[1], d[0], d[1]);
  m[n - 1] = endTangent(h[n - 2], h[n - 3], d[n - 2], d[n - 3]);
  return m;
}

/**
 * The monotone cubic through (xs[i], ys[i]), with xs increasing, as a function. Outside
 * the first and last point it is flat, or with `extend` runs on in a straight line with
 * the slope it has there.
 */
export function monotoneCubic(xs, ys, extend = false) {
  if (xs.length === 0) return (x) => x;
  if (xs.length === 1) return () => ys[0];
  const m = tangents(xs, ys);
  const last = xs.length - 1;
  const before = extend ? m[0] : 0;
  const after = extend ? m[last] : 0;
  return (x) => {
    if (x <= xs[0]) return before ? ys[0] + before * (x - xs[0]) : ys[0];
    if (x >= xs[last]) return after ? ys[last] + after * (x - xs[last]) : ys[last];
    let lo = 0;
    let hi = last;
    while (hi - lo > 1) {
      const middle = (lo + hi) >> 1;
      if (xs[middle] <= x) lo = middle;
      else hi = middle;
    }
    const h = xs[hi] - xs[lo];
    const t = (x - xs[lo]) / h;
    const t2 = t * t;
    const t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * ys[lo] + (t3 - 2 * t2 + t) * h * m[lo]
      + (3 * t2 - 2 * t3) * ys[hi] + (t3 - t2) * h * m[hi];
  };
}

/**
 * Sort points by input, clamp their outputs to [0, 1] and their inputs to what a value
 * can be (see domain.js), and drop coincident inputs.
 */
export function normalisePoints(points) {
  const sorted = points
    .map(([x, y]) => [clamp(x, -LIMIT, LIMIT), clamp(y, 0, 1)])
    .sort((p, q) => p[0] - q[0]);
  return sorted.filter((p, i) => i === 0 || p[0] - sorted[i - 1][0] >= MIN_POINT_GAP);
}

export const curves = {
  id: 'curves',
  name: 'Curves',

  /**
   * `points` are [input, output] pairs. Outside the first and last point the curve is flat,
   * unless the layer clips softly: then it runs straight on.
   */
  defaults: () => ({ points: [[0, 0], [1, 1]] }),

  normalise(params) {
    const given = Array.isArray(params?.points) ? params.points : [];
    const points = normalisePoints(given
      .filter((point) => Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1]))
      .map(([x, y]) => [x, y]));
    return points.length >= 2 ? { points } : curves.defaults();
  },

  compile({ points }, soft = false) {
    const pts = normalisePoints(points);
    return monotoneCubic(pts.map((p) => p[0]), pts.map((p) => p[1]), soft);
  },
};
