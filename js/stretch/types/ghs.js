// Generalised hyperbolic stretch (Payne & Cranfield), following the published equations.
//
// A base curve T(x), chosen by the local intensity b, is applied either side of the
// symmetry point SP: T(x - SP) above it and -T(SP - x) below. Below LP and above HP the
// curve continues as a straight line with matching slope, protecting shadows and
// highlights. The result is rescaled so that 0 maps to 0 and 1 to 1. Those straight lines
// carry the curve on outside [0, 1] as well, so it is the same curve whether its layer
// clips softly or not.

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const identity = (x) => x;

export const GHS_RANGES = {
  stretch: [0, 20], // ln(D + 1)
  intensity: [-5, 15], // b
};

/** The base curve and its derivative, written with log1p/expm1 to stay accurate near zero. */
function baseCurve(b, D) {
  if (Math.abs(b + 1) < 1e-7) {
    return { T: (x) => Math.log1p(D * x), dT: (x) => D / (1 + D * x) };
  }
  if (Math.abs(b) < 1e-7) {
    return { T: (x) => -Math.expm1(-D * x), dT: (x) => D * Math.exp(-D * x) };
  }
  if (b < 0) {
    const exponent = (b + 1) / b;
    const scale = 1 / (D * (b + 1));
    return {
      T: (x) => -Math.expm1(exponent * Math.log1p(-b * D * x)) * scale,
      dT: (x) => Math.exp(Math.log1p(-b * D * x) / b),
    };
  }
  return {
    T: (x) => -Math.expm1(-Math.log1p(b * D * x) / b),
    dT: (x) => D * Math.exp((-(1 + b) / b) * Math.log1p(b * D * x)),
  };
}

export const ghs = {
  id: 'ghs',
  name: 'Generalised hyperbolic (GHS)',
  label: 'Hyperbolic (GHS)',

  /**
   * stretch: ln(D + 1); intensity: b; sp: symmetry point; lp, hp: shadow and highlight
   * protection points. The symmetry point starts at the median of the layer's input.
   */
  defaults: (summary) => ({ stretch: 0, intensity: 0, sp: summary?.median ?? 0, lp: 0, hp: 1 }),

  normalise(params) {
    const number = (value, [lo, hi], fallback) =>
      (Number.isFinite(value) ? Math.min(hi, Math.max(lo, value)) : fallback);
    const sp = number(params?.sp, [0, 1], 0);
    return {
      stretch: number(params?.stretch, GHS_RANGES.stretch, 0),
      intensity: number(params?.intensity, GHS_RANGES.intensity, 0),
      sp,
      lp: Math.min(sp, number(params?.lp, [0, 1], 0)),
      hp: Math.max(sp, number(params?.hp, [0, 1], 1)),
    };
  },

  compile({ stretch, intensity, sp, lp, hp }) {
    const D = Math.expm1(stretch);
    if (!(D > 1e-9)) return identity;
    const SP = clamp01(sp);
    const LP = Math.min(clamp01(lp), SP);
    const HP = Math.max(clamp01(hp), SP);
    const { T, dT } = baseCurve(intensity, D);
    const atLP = -T(SP - LP);
    const slopeLP = dT(SP - LP);
    const atHP = T(HP - SP);
    const slopeHP = dT(HP - SP);
    const q = (x) => {
      if (x < LP) return atLP + slopeLP * (x - LP);
      if (x < SP) return -T(SP - x);
      if (x <= HP) return T(x - SP);
      return atHP + slopeHP * (x - HP);
    };
    const q0 = q(0);
    const range = q(1) - q0;
    if (!(range > 0)) return identity;
    return (x) => (q(x) - q0) / range;
  },
};
