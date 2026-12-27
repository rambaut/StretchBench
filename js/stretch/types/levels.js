// Levels: clip to [black, white], then bend the midtones.

import { LIMIT } from '../domain.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clamp01 = (v) => clamp(v, 0, 1);

/** Midtones transfer function: maps m to 0.5 while fixing 0 and 1. */
export function mtf(m, x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  return ((m - 1) * x) / ((2 * m - 1) * x - m);
}

export const levels = {
  id: 'levels',
  name: 'Levels',

  /**
   * `mid` is the midtones balance: the fraction of the black–white range that maps to 0.5.
   * Black and white may lie outside [0, 1], where a layer above that clips softly may have
   * left something to bring back.
   */
  defaults: () => ({ black: 0, mid: 0.5, white: 1 }),

  normalise(params) {
    const number = (value, lo, hi, fallback) => (Number.isFinite(value) ? clamp(value, lo, hi) : fallback);
    return {
      black: number(params?.black, -LIMIT, LIMIT, 0),
      mid: Math.min(1 - 1e-9, Math.max(1e-9, number(params?.mid, 0, 1, 0.5))),
      white: number(params?.white, -LIMIT, LIMIT, 1),
    };
  },

  compile({ black, mid, white }, soft = false) {
    const range = white - black;
    if (!(range > 0)) return (x) => (x >= white ? 1 : 0);
    const a = mid - 1;
    const b = 2 * mid - 1;
    if (!soft) {
      return (x) => {
        const t = (x - black) / range;
        if (t <= 0) return 0;
        if (t >= 1) return 1;
        return (a * t) / (b * t - mid);
      };
    }
    // Past black and white the curve keeps the slope that it reaches them with.
    const below = (1 - mid) / mid;
    const above = mid / (1 - mid);
    return (x) => {
      const t = (x - black) / range;
      if (t <= 0) return t * below;
      if (t >= 1) return 1 + (t - 1) * above;
      return (a * t) / (b * t - mid);
    };
  },

  /**
   * Parameters for an automatic stretch of data with the given median and MAD (the
   * PixInsight STF method): clip shadows a few sigma below the median, then choose the
   * midtones balance that puts the median at `targetBackground`. The black point is not
   * put below 0 unless the data (its `min`, if given) goes there.
   */
  auto({ median, mad, min = 0 }, { shadowsClip = -2.8, targetBackground = 0.25 } = {}) {
    const black = clamp(median + shadowsClip * 1.4826 * mad, Math.max(-LIMIT, Math.min(0, min)), 1);
    const level = black < 1 ? (median - black) / (1 - black) : 0;
    // Guard the degenerate case of no signal above the clip point.
    const mid = Math.min(1 - 1e-9, Math.max(1e-9, mtf(targetBackground, level)));
    return { black, mid, white: 1 };
  },
};
