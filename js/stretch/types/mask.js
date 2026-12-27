// Mask: choose the part of the picture that the layers below act on.
//
// The layer changes nothing itself. It looks at the picture as it arrives and gives every
// pixel a weight (see ../mask.js): by its level, by its hue if asked, and softened by a
// blur. The layers below it are applied through that mask, until an Unmask layer
// (unmask.js), which ends it, or the next Mask layer, which replaces it or, if asked to,
// is combined with it: added to it, taken out of it, or intersected with it. A mask that
// selects everything is no mask at all, so a Mask layer left as it comes ends the one
// above too.

import { BLUR_MAX, MASK_COMBINE, selection } from '../mask.js';
import { weightsOf } from '../weights.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const identity = (x) => x;

export const HUE_WIDTH_RANGE = [1, 360]; // degrees of hue selected in full
export const HUE_SOFT_RANGE = [0, 180]; // degrees over which the selection fades, either side

export const mask = {
  id: 'mask',
  name: 'Mask',
  /** One setting for the whole pixel: there is no choice of channels. */
  modes: ['rgb'],
  /** It reads the pixel's luminance, so the choice of luminance applies. */
  readsLuminance: true,
  /** It decides where the layers after it act, and changes nothing itself. */
  setsMask: true,

  /**
   * range: the levels [a, b, c, d] between which the selection rises from 0 (at a) to 1
   * (at b), holds, and falls from 1 (at c) to 0 (at d); hueOn: limit it to a range of hues,
   * `hueWidth` degrees wide about `hue` and fading over `hueSoft` degrees either side, with
   * colours less saturated than `saturation` counting for proportionately less; invert:
   * select everything else instead; blur: sigma of the Gaussian blur, in image pixels;
   * combine: what the mask does with the mask above (one of MASK_COMBINE; see ../mask.js).
   */
  defaults: () => ({
    range: [0, 0, 1, 1],
    hueOn: false,
    hue: 0,
    hueWidth: 60,
    hueSoft: 20,
    saturation: 0.1,
    invert: false,
    blur: 0,
    combine: 'new',
  }),

  normalise(params) {
    const number = (value, [lo, hi], fallback) => (Number.isFinite(value) ? clamp(value, lo, hi) : fallback);
    const given = Array.isArray(params?.range) ? params.range : [];
    const range = [0, 0, 1, 1].map((fallback, i) => number(given[i], [0, 1], fallback));
    for (let i = 1; i < 4; i++) range[i] = Math.max(range[i], range[i - 1]);
    return {
      range,
      hueOn: params?.hueOn === true,
      hue: Number.isFinite(params?.hue) ? ((params.hue % 360) + 360) % 360 : 0,
      hueWidth: number(params?.hueWidth, HUE_WIDTH_RANGE, 60),
      hueSoft: number(params?.hueSoft, HUE_SOFT_RANGE, 20),
      saturation: number(params?.saturation, [0, 1], 0.1),
      invert: params?.invert === true,
      blur: number(params?.blur, [0, BLUR_MAX], 0),
      combine: MASK_COMBINE.includes(params?.combine) ? params.combine : 'new',
    };
  },

  /** The layer is not a curve; see `op`. */
  compile: () => identity,

  /**
   * The operation for apply.js: { kind: 'mask', id, channels, weights, range, hue, invert,
   * sigma, combine, all, select }. `hue` is null unless the mask is limited to hues; `all`
   * says that the layer's own mask selects every pixel in full; `select` is the selection
   * as a function of a pixel.
   */
  op(layer, channels) {
    const params = layer.params[0];
    const hue = channels === 3 && params.hueOn
      ? { centre: params.hue, half: params.hueWidth / 2, soft: params.hueSoft, saturation: params.saturation }
      : null;
    const [a, b, c, d] = params.range;
    const op = {
      kind: 'mask',
      id: layer.id,
      channels,
      weights: channels === 3 ? weightsOf(layer) : [1, 0, 0],
      range: [a, b, c, d],
      hue,
      invert: params.invert,
      sigma: params.blur,
      combine: MASK_COMBINE.includes(params.combine) ? params.combine : 'new',
      all: !hue && !params.invert && b <= 0 && c >= 1,
    };
    op.select = selection(op);
    return op;
  },
};
