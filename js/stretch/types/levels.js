// Levels: clip to [black, white], then bend the midtones.

const clamp01 = (v) => Math.min(1, Math.max(0, v));

/** Midtones transfer function: maps m to 0.5 while fixing 0 and 1. */
export function mtf(m, x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  return ((m - 1) * x) / ((2 * m - 1) * x - m);
}

export const levels = {
  id: 'levels',
  name: 'Levels',

  /** `mid` is the midtones balance: the fraction of the black–white range that maps to 0.5. */
  defaults: () => ({ black: 0, mid: 0.5, white: 1 }),

  normalise(params) {
    const number = (value, fallback) => (Number.isFinite(value) ? clamp01(value) : fallback);
    return {
      black: number(params?.black, 0),
      mid: Math.min(1 - 1e-9, Math.max(1e-9, number(params?.mid, 0.5))),
      white: number(params?.white, 1),
    };
  },

  compile({ black, mid, white }) {
    const range = white - black;
    if (!(range > 0)) return (x) => (x >= white ? 1 : 0);
    const a = mid - 1;
    const b = 2 * mid - 1;
    return (x) => {
      const t = (x - black) / range;
      if (t <= 0) return 0;
      if (t >= 1) return 1;
      return (a * t) / (b * t - mid);
    };
  },

  /**
   * Parameters for an automatic stretch of data with the given median and MAD (the
   * PixInsight STF method): clip shadows a few sigma below the median, then choose the
   * midtones balance that puts the median at `targetBackground`.
   */
  auto({ median, mad }, { shadowsClip = -2.8, targetBackground = 0.25 } = {}) {
    const black = clamp01(median + shadowsClip * 1.4826 * mad);
    const level = black < 1 ? (median - black) / (1 - black) : 0;
    // Guard the degenerate case of no signal above the clip point.
    const mid = Math.min(1 - 1e-9, Math.max(1e-9, mtf(targetBackground, level)));
    return { black, mid, white: 1 };
  },
};
