// The luminance that luminance layers work on.

export const LUMINANCE_WEIGHTS = {
  rec709: [0.2126, 0.7152, 0.0722],
  equal: [1 / 3, 1 / 3, 1 / 3],
};

/** The weights a layer has chosen. */
export const weightsOf = (layer) => LUMINANCE_WEIGHTS[layer.weights] ?? LUMINANCE_WEIGHTS.rec709;
